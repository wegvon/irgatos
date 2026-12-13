//! EventKit on macOS behind [`RemindersBackend`].
//!
//! Every call runs on one worker thread that owns the only `EKEventStore`,
//! and only after the running bundle is checked for the Reminders usage
//! descriptions: TCC aborts the process instead of answering when they are
//! missing (a dev build without the plist, `cargo test`). An Objective-C
//! exception or a panic inside a call fails that call alone.

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObjectProtocol};
use objc2::sel;
use objc2_app_kit::NSColorSpace;
use objc2_event_kit::{
    EKAlarm, EKAuthorizationStatus, EKCalendar, EKEntityType, EKEventStore, EKReminder,
};
use objc2_foundation::{
    NSArray, NSBundle, NSCalendar, NSCalendarUnit, NSDate, NSDateComponentUndefined,
    NSDateComponents, NSError, NSString, NSURL,
};

use super::{
    AuthStatus, Due, Priority, ReminderDraft, ReminderItem, ReminderList, ReminderPatch,
    RemindersBackend,
};

const USAGE_KEYS: [&str; 2] = [
    "NSRemindersFullAccessUsageDescription",
    "NSRemindersUsageDescription",
];
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
/// The user may take a while to answer the macOS prompt.
const PROMPT_TIMEOUT: Duration = Duration::from_secs(300);

pub(super) struct EventKit;

/// Whether this bundle can ask for Reminders without TCC killing it.
fn usage_descriptions_present() -> bool {
    let bundle = NSBundle::mainBundle();
    USAGE_KEYS.iter().all(|key| {
        bundle
            .objectForInfoDictionaryKey(&NSString::from_str(key))
            .and_then(|value| value.downcast_ref::<NSString>().map(|v| v.to_string()))
            .is_some_and(|value| !value.trim().is_empty())
    })
}

/// What a worker job hands back: whether to drop the store afterwards.
type Job = Box<dyn FnOnce(&EKEventStore) -> bool + Send>;

fn worker() -> Result<Sender<Job>, String> {
    static WORKER: OnceLock<Mutex<Option<Sender<Job>>>> = OnceLock::new();
    WORKER
        .get_or_init(|| Mutex::new(spawn_worker()))
        .lock()
        .map_err(|_| "Apple Reminders is unavailable right now.".to_string())?
        .clone()
        .ok_or_else(|| "Apple Reminders could not start.".into())
}

fn spawn_worker() -> Option<Sender<Job>> {
    let (tx, rx) = mpsc::channel::<Job>();
    std::thread::Builder::new()
        .name("irgat-eventkit".into())
        .spawn(move || {
            let mut store: Option<Retained<EKEventStore>> = None;
            for job in rx {
                let current = store
                    .get_or_insert_with(|| unsafe { EKEventStore::new() })
                    .clone();
                let outcome = objc2::exception::catch(AssertUnwindSafe(|| {
                    catch_unwind(AssertUnwindSafe(|| job(&current)))
                }));
                match outcome {
                    Ok(Ok(false)) => {}
                    Ok(Ok(true)) => store = None,
                    Ok(Err(_)) => {
                        eprintln!("[apple-reminders] an EventKit call panicked");
                        store = None;
                    }
                    Err(exception) => {
                        eprintln!("[apple-reminders] EventKit raised {exception:?}");
                        store = None;
                    }
                }
            }
        })
        .ok()?;
    Some(tx)
}

/// Refuses before any EventKit call when the bundle lacks the descriptions.
fn guard(present: bool) -> Result<(), String> {
    if present {
        Ok(())
    } else {
        Err(AuthStatus::MissingUsageDescription.message().into())
    }
}

/// Runs `work` on the EventKit thread and waits for its answer.
fn run<T: Send + 'static>(
    work: impl FnOnce(&EKEventStore) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    guard(usage_descriptions_present())?;
    let (tx, rx) = mpsc::channel();
    worker()?
        .send(Box::new(move |store| {
            let _ = tx.send(work(store));
            false
        }))
        .map_err(|_| "Apple Reminders is unavailable right now.".to_string())?;
    rx.recv_timeout(CALL_TIMEOUT)
        .map_err(|_| "Apple Reminders did not answer. Try again in a moment.".to_string())?
}

/// A fresh store on the next call, so it sees access granted just now.
fn reset_store() {
    if let Ok(worker) = worker() {
        let _ = worker.send(Box::new(|_| true));
    }
}

fn ns(text: &str) -> Retained<NSString> {
    NSString::from_str(text)
}

fn error_text(error: Retained<NSError>) -> String {
    error.localizedDescription().to_string()
}

fn date(ms: i64) -> Retained<NSDate> {
    NSDate::dateWithTimeIntervalSince1970(ms as f64 / 1000.0)
}

fn ms(date: &NSDate) -> i64 {
    (date.timeIntervalSince1970() * 1000.0).round() as i64
}

fn color_hex(calendar: &EKCalendar) -> String {
    let color = unsafe { calendar.color() };
    color
        .colorUsingColorSpace(&NSColorSpace::sRGBColorSpace())
        .map(|color| {
            let byte = |value: f64| (value.clamp(0.0, 1.0) * 255.0).round() as u8;
            format!(
                "#{:02x}{:02x}{:02x}",
                byte(color.redComponent()),
                byte(color.greenComponent()),
                byte(color.blueComponent())
            )
        })
        .unwrap_or_default()
}

fn list_of(calendar: &EKCalendar, default_id: Option<&str>) -> ReminderList {
    let id = unsafe { calendar.calendarIdentifier() }.to_string();
    ReminderList {
        is_default: default_id == Some(id.as_str()),
        title: unsafe { calendar.title() }.to_string(),
        color: color_hex(calendar),
        count: 0,
        id,
    }
}

fn calendars(store: &EKEventStore) -> Retained<NSArray<EKCalendar>> {
    unsafe { store.calendarsForEntityType(EKEntityType::Reminder) }
}

/// Each list's name and colour by id, read on the worker for the fetch.
fn list_meta(store: &EKEventStore) -> HashMap<String, (String, String)> {
    calendars(store)
        .iter()
        .map(|calendar| {
            let list = list_of(&calendar, None);
            (list.id, (list.title, list.color))
        })
        .collect()
}

/// Due date components as epoch ms and whether it has no time of day.
fn due_of(components: &NSDateComponents) -> (Option<i64>, bool) {
    let all_day = components.hour() == NSDateComponentUndefined;
    let at = NSCalendar::currentCalendar()
        .dateFromComponents(components)
        .map(|date| ms(&date));
    (at, all_day)
}

fn components_for(at: i64, all_day: bool) -> Retained<NSDateComponents> {
    let mut units = NSCalendarUnit::Year | NSCalendarUnit::Month | NSCalendarUnit::Day;
    if !all_day {
        units |= NSCalendarUnit::Hour | NSCalendarUnit::Minute;
    }
    NSCalendar::currentCalendar().components_fromDate(units, &date(at))
}

fn text_of(value: Option<Retained<NSString>>) -> Option<String> {
    value
        .map(|value| value.to_string())
        .filter(|value| !value.trim().is_empty())
}

fn item_of(reminder: &EKReminder, lists: &HashMap<String, (String, String)>) -> ReminderItem {
    unsafe {
        let list_id = reminder
            .calendar()
            .map(|calendar| calendar.calendarIdentifier().to_string())
            .unwrap_or_default();
        let (list_name, list_color) = lists.get(&list_id).cloned().unwrap_or_default();
        let (due_at, all_day) = reminder
            .dueDateComponents()
            .map(|components| due_of(&components))
            .unwrap_or((None, false));
        ReminderItem {
            id: reminder.calendarItemIdentifier().to_string(),
            external_id: text_of(reminder.calendarItemExternalIdentifier()),
            title: reminder.title().to_string(),
            notes: text_of(reminder.notes()),
            list_id,
            list_name,
            list_color,
            due_at,
            all_day,
            priority: Priority::from_ek(reminder.priority()),
            completed: reminder.isCompleted(),
            completed_at: reminder.completionDate().map(|date| ms(&date)),
            url: text_of(reminder.URL().and_then(|url| url.absoluteString())),
            created_at: reminder.creationDate().map(|date| ms(&date)),
            updated_at: reminder.lastModifiedDate().map(|date| ms(&date)),
        }
    }
}

fn find(store: &EKEventStore, id: &str) -> Option<Retained<EKReminder>> {
    unsafe { store.calendarItemWithIdentifier(&ns(id)) }
        .and_then(|item| item.downcast::<EKReminder>().ok())
}

fn calendar(store: &EKEventStore, list_id: &str) -> Result<Retained<EKCalendar>, String> {
    unsafe { store.calendarWithIdentifier(&ns(list_id)) }
        .ok_or_else(|| "That reminder list no longer exists.".into())
}

/// A timed reminder also gets an alarm, so the iPhone and Watch ring. A
/// mirror stays quiet: Irgatos already rings on this Mac for its own chat
/// reminders, and a second banner would only be noise.
fn set_due(reminder: &EKReminder, due: Due) {
    let mirror = unsafe { reminder.URL() }
        .and_then(|url| url.absoluteString())
        .is_some_and(|url| url.to_string().starts_with(super::LINK_SCHEME));
    unsafe {
        // The alarm at the old due time moves with it; any other alarm the
        // user set on the iPhone stays.
        let previous = reminder
            .dueDateComponents()
            .and_then(|components| due_of(&components).0);
        for alarm in reminder.alarms().map(|a| a.to_vec()).unwrap_or_default() {
            let at_old_due = alarm
                .absoluteDate()
                .is_some_and(|date| Some(ms(&date)) == previous);
            if matches!(due, Due::Clear) || at_old_due {
                reminder.removeAlarm(&alarm);
            }
        }
        match due {
            Due::Clear => reminder.setDueDateComponents(None),
            Due::At { at, all_day } => {
                reminder.setDueDateComponents(Some(&components_for(at, all_day)));
                if !all_day && !mirror {
                    reminder.addAlarm(&EKAlarm::alarmWithAbsoluteDate(&date(at)));
                }
            }
        }
    }
}

fn set_notes(reminder: &EKReminder, notes: &str) {
    let notes = notes.trim();
    unsafe { reminder.setNotes((!notes.is_empty()).then(|| ns(notes)).as_deref()) };
}

fn set_url(reminder: &EKReminder, url: &str) {
    let url = url.trim();
    let url = (!url.is_empty())
        .then(|| NSURL::URLWithString(&ns(url)))
        .flatten();
    unsafe { reminder.setURL(url.as_deref()) };
}

fn save(store: &EKEventStore, reminder: &EKReminder) -> Result<ReminderItem, String> {
    unsafe { store.saveReminder_commit_error(reminder, true) }.map_err(error_text)?;
    Ok(item_of(reminder, &list_meta(store)))
}

impl RemindersBackend for EventKit {
    fn status(&self) -> AuthStatus {
        if guard(usage_descriptions_present()).is_err() {
            return AuthStatus::MissingUsageDescription;
        }
        let status =
            unsafe { EKEventStore::authorizationStatusForEntityType(EKEntityType::Reminder) };
        if status == EKAuthorizationStatus::FullAccess {
            AuthStatus::FullAccess
        } else if status == EKAuthorizationStatus::NotDetermined {
            AuthStatus::NotDetermined
        } else if status == EKAuthorizationStatus::Restricted {
            AuthStatus::Restricted
        } else if status == EKAuthorizationStatus::WriteOnly {
            AuthStatus::WriteOnly
        } else {
            AuthStatus::Denied
        }
    }

    fn request_access(&self) -> Result<AuthStatus, String> {
        match self.status() {
            AuthStatus::NotDetermined | AuthStatus::WriteOnly => {}
            status => return Ok(status),
        }
        let (tx, rx) = mpsc::channel::<()>();
        run(move |store| {
            let handler = RcBlock::new(move |_granted: Bool, _error: *mut NSError| {
                let _ = tx.send(());
            });
            unsafe {
                // macOS 14 asks for full access by name; older ones by type.
                if store.respondsToSelector(sel!(requestFullAccessToRemindersWithCompletion:)) {
                    store.requestFullAccessToRemindersWithCompletion(RcBlock::as_ptr(&handler));
                } else {
                    #[allow(deprecated)]
                    store.requestAccessToEntityType_completion(
                        EKEntityType::Reminder,
                        RcBlock::as_ptr(&handler),
                    );
                }
            }
            Ok(())
        })?;
        let _ = rx.recv_timeout(PROMPT_TIMEOUT);
        reset_store();
        Ok(self.status())
    }

    fn lists(&self) -> Result<Vec<ReminderList>, String> {
        run(|store| {
            let default_id = unsafe { store.defaultCalendarForNewReminders() }
                .map(|calendar| unsafe { calendar.calendarIdentifier() }.to_string());
            Ok(calendars(store)
                .iter()
                .map(|calendar| list_of(&calendar, default_id.as_deref()))
                .collect())
        })
    }

    fn create_list(&self, title: &str) -> Result<ReminderList, String> {
        let title = title.to_string();
        run(move |store| unsafe {
            let source = store
                .defaultCalendarForNewReminders()
                .and_then(|calendar| calendar.source())
                .ok_or("There is no Reminders account on this Mac to add a list to.")?;
            let calendar =
                EKCalendar::calendarForEntityType_eventStore(EKEntityType::Reminder, store);
            calendar.setTitle(&ns(&title));
            calendar.setSource(Some(&source));
            store
                .saveCalendar_commit_error(&calendar, true)
                .map_err(error_text)?;
            Ok(list_of(&calendar, None))
        })
    }

    fn fetch(&self, completed_since: Option<i64>) -> Result<Vec<ReminderItem>, String> {
        run(move |store| unsafe {
            let lists = list_meta(store);
            let predicate = match completed_since {
                None => store.predicateForIncompleteRemindersWithDueDateStarting_ending_calendars(
                    None, None, None,
                ),
                Some(since) => store
                    .predicateForCompletedRemindersWithCompletionDateStarting_ending_calendars(
                        Some(&date(since)),
                        None,
                        None,
                    ),
            };
            let (tx, rx) = mpsc::channel::<Vec<ReminderItem>>();
            // Called once, on an EventKit queue; plain data crosses back.
            let handler = RcBlock::new(move |found: *mut NSArray<EKReminder>| {
                let items = found
                    .as_ref()
                    .map(|found| found.iter().map(|r| item_of(&r, &lists)).collect())
                    .unwrap_or_default();
                let _ = tx.send(items);
            });
            let _request = store.fetchRemindersMatchingPredicate_completion(&predicate, &handler);
            rx.recv_timeout(FETCH_TIMEOUT)
                .map_err(|_| "Apple Reminders took too long to answer.".to_string())
        })
    }

    fn get(&self, id: &str) -> Result<Option<ReminderItem>, String> {
        let id = id.to_string();
        run(move |store| Ok(find(store, &id).map(|reminder| item_of(&reminder, &list_meta(store)))))
    }

    fn create(&self, draft: &ReminderDraft) -> Result<ReminderItem, String> {
        let draft = draft.clone();
        run(move |store| {
            let list = calendar(store, &draft.list_id)?;
            let reminder = unsafe { EKReminder::reminderWithEventStore(store) };
            unsafe {
                reminder.setCalendar(Some(&list));
                reminder.setTitle(Some(&ns(&draft.title)));
                reminder.setPriority(draft.priority.to_ek());
            }
            set_notes(&reminder, draft.notes.as_deref().unwrap_or_default());
            set_url(&reminder, draft.url.as_deref().unwrap_or_default());
            if let Some(at) = draft.due_at {
                set_due(
                    &reminder,
                    Due::At {
                        at,
                        all_day: draft.all_day,
                    },
                );
            }
            save(store, &reminder)
        })
    }

    fn update(&self, id: &str, patch: &ReminderPatch) -> Result<ReminderItem, String> {
        let (id, patch) = (id.to_string(), patch.clone());
        run(move |store| {
            let reminder = find(store, &id).ok_or("No reminder with that id.")?;
            if let Some(list_id) = patch.list_id.as_deref() {
                let list = calendar(store, list_id)?;
                unsafe { reminder.setCalendar(Some(&list)) };
            }
            if let Some(title) = patch.title.as_deref() {
                unsafe { reminder.setTitle(Some(&ns(title))) };
            }
            if let Some(notes) = patch.notes.as_deref() {
                set_notes(&reminder, notes);
            }
            if let Some(url) = patch.url.as_deref() {
                set_url(&reminder, url);
            }
            if let Some(priority) = patch.priority {
                unsafe { reminder.setPriority(priority.to_ek()) };
            }
            if let Some(due) = patch.due {
                set_due(&reminder, due);
            }
            if let Some(done) = patch.completed {
                unsafe { reminder.setCompleted(done) };
            }
            save(store, &reminder)
        })
    }

    fn delete(&self, id: &str) -> Result<(), String> {
        let id = id.to_string();
        run(move |store| {
            let reminder = find(store, &id).ok_or("No reminder with that id.")?;
            unsafe { store.removeReminder_commit_error(&reminder, true) }.map_err(error_text)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// TCC aborts instead of answering when a description is missing: the
    /// guard refuses first, with a plain message, before any EventKit call.
    #[test]
    fn a_bundle_without_the_descriptions_never_reaches_tcc() {
        let error = guard(false).unwrap_err();
        assert!(error.contains("permission text"), "{error}");
        assert!(guard(true).is_ok());
        // Reading this binary's own Info dictionary is always safe.
        let _ = usage_descriptions_present();
    }

    /// The bundle Irgatos ships carries both keys, non-empty.
    #[test]
    fn the_app_plist_has_both_reminders_descriptions() {
        let plist = include_str!("../../Info.plist");
        for key in USAGE_KEYS {
            let at = plist.find(&format!("<key>{key}</key>")).expect(key);
            let value = plist[at..].split("<string>").nth(1).unwrap();
            assert!(
                value.split("</string>").next().unwrap().trim().len() > 20,
                "{key}"
            );
        }
    }
}
