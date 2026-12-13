//! One reconciliation pass between Apple Reminders and Irgatos, run on its
//! own thread every minute and whenever something changes:
//!
//! - **Capture**: a new open reminder in the inbox list (Siri, iPhone) that
//!   Irgatos did not make becomes a Board card and/or a task for Asistan,
//!   once; finishing either side completes the other.
//! - **Chat reminders**: every pending chat reminder has one mirrored
//!   reminder; clearing it in Irgatos completes the mirror, and completing
//!   the mirror on iPhone clears the chat reminder.
//! - **Waiting for you**: tasks an Irgat marked as needing the user are
//!   mirrored, and completed once the Irgat moves on.
//!
//! Everything runs against [`RemindersBackend`] and [`SyncHost`], so it is
//! tested without EventKit or the app. A failure is recorded per item and
//! the pass goes on; nothing here can stall or crash the agent core.

use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use super::store::{self, AttentionLink, InboxLink, InboxTarget, LinkView, SessionLink, State};
use super::{
    backend, ensure_list, AuthStatus, Due, Priority, ReminderDraft, ReminderItem, ReminderPatch,
    RemindersBackend, CHANGED, LINK_SCHEME,
};
use crate::session_store::{now_millis, SessionStore};

/// At most this many captures or mirrors are made in one pass, so a full
/// list never floods the Board.
pub(crate) const MAX_NEW_PER_PASS: usize = 20;
const POLL: Duration = Duration::from_secs(60);
const FIRST_PASS_DELAY: Duration = Duration::from_secs(15);

/// One pass, settings change or routing at a time: the links stay whole.
static SYNC_LOCK: Mutex<()> = Mutex::new(());
static WAKE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

#[derive(Clone)]
pub(crate) struct SessionReminderRow {
    pub session_id: String,
    pub due_at: i64,
    pub title: String,
    pub cwd: String,
}

#[derive(Clone)]
pub(crate) struct AttentionItem {
    pub key: String,
    pub irgat_id: String,
    pub task_id: String,
    pub title: String,
    pub notes: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Linked {
    Open,
    Done,
    Gone,
}

/// The parts of Irgatos a pass reads and changes.
pub(crate) trait SyncHost {
    fn session_reminders(&self) -> Result<Vec<SessionReminderRow>, String>;
    /// Only the reminder for `due_at`: a rescheduled one stays.
    fn clear_session_reminder(&self, session_id: &str, due_at: i64) -> Result<(), String>;
    fn attention_items(&self) -> Result<Vec<AttentionItem>, String>;
    /// Files the card once per `key`; answers its id.
    fn file_card(
        &self,
        key: &str,
        item: &ReminderItem,
        assignee: Option<&str>,
    ) -> Result<String, String>;
    fn card_state(&self, card_id: &str) -> Result<Linked, String>;
    fn complete_card(&self, card_id: &str) -> Result<(), String>;
    fn chief_irgat(&self) -> Option<String>;
    /// Saved secret values out of text bound for iCloud.
    fn scrub(&self, text: &str) -> String {
        text.to_string()
    }
    fn add_task(
        &self,
        irgat_id: &str,
        item: &ReminderItem,
        card_id: Option<&str>,
    ) -> Result<String, String>;
    fn task_state(&self, irgat_id: &str, task_id: &str) -> Result<Linked, String>;
    fn close_task(&self, irgat_id: &str, task_id: &str) -> Result<(), String>;
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub skipped: Option<String>,
    pub captured: usize,
    pub sessions_mirrored: usize,
    pub sessions_updated: usize,
    pub sessions_cleared: usize,
    pub attention_mirrored: usize,
    pub attention_resolved: usize,
    pub completed_in_reminders: usize,
    pub completed_in_irgatos: usize,
    pub errors: Vec<String>,
}

impl SyncReport {
    fn skipped(reason: &str) -> Self {
        Self {
            skipped: Some(reason.into()),
            ..Default::default()
        }
    }

    pub fn changed(&self) -> bool {
        self.captured
            + self.sessions_mirrored
            + self.sessions_updated
            + self.sessions_cleared
            + self.attention_mirrored
            + self.attention_resolved
            + self.completed_in_reminders
            + self.completed_in_irgatos
            > 0
    }

    fn fail(&mut self, what: &str, error: String) {
        if self.errors.len() < 10 {
            self.errors.push(format!("{what}: {error}"));
        }
    }
}

/// The open reminders of this pass by id, with single lookups for the rest.
struct Snapshot<'a> {
    backend: &'a dyn RemindersBackend,
    open: HashMap<String, ReminderItem>,
}

impl Snapshot<'_> {
    /// None when deleted; a completed one is looked up on its own.
    fn find(&self, id: &str) -> Result<Option<ReminderItem>, String> {
        match self.open.get(id) {
            Some(item) => Ok(Some(item.clone())),
            None => self.backend.get(id),
        }
    }
}

pub(crate) fn mirror_url(kind: &str, id: &str) -> String {
    let id: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
        .collect();
    format!("{LINK_SCHEME}{kind}/{id}")
}

fn project_name(cwd: &str) -> String {
    cwd.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or("Irgatos")
        .to_string()
}

/// One pass over everything. Changes `state` in place; the caller saves it.
pub(crate) fn sync_pass(
    backend: &dyn RemindersBackend,
    host: &dyn SyncHost,
    state: &mut State,
) -> SyncReport {
    if !state.settings.enabled {
        return SyncReport::skipped("Apple Reminders is off.");
    }
    let status = backend.status();
    if status != AuthStatus::FullAccess {
        return SyncReport::skipped(status.message());
    }
    let mut report = SyncReport::default();
    let open = match backend.fetch(None) {
        Ok(open) => open,
        Err(error) => {
            report.fail("Reading reminders", error);
            return report;
        }
    };
    let snapshot = Snapshot {
        backend,
        open: open
            .into_iter()
            .map(|item| (item.id.clone(), item))
            .collect(),
    };
    let mut mirror_list: Option<String> = None;
    sync_sessions(&snapshot, host, state, &mut mirror_list, &mut report);
    sync_attention(&snapshot, host, state, &mut mirror_list, &mut report);
    capture_inbox(&snapshot, host, state, &mut report);
    settle_inbox(&snapshot, host, state, &mut report);
    state.prune();
    report
}

/// The mirror list's id, made once per pass when something needs it.
fn mirror_list_id(
    backend: &dyn RemindersBackend,
    state: &State,
    cached: &mut Option<String>,
) -> Result<String, String> {
    if let Some(id) = cached {
        return Ok(id.clone());
    }
    let list = ensure_list(backend, &state.settings.mirror_list_name)?;
    *cached = Some(list.id.clone());
    Ok(list.id)
}

fn sync_sessions(
    snapshot: &Snapshot,
    host: &dyn SyncHost,
    state: &mut State,
    mirror_list: &mut Option<String>,
    report: &mut SyncReport,
) {
    let rows = match host.session_reminders() {
        Ok(rows) => rows,
        Err(error) => return report.fail("Reading chat reminders", error),
    };
    let by_id: HashMap<&str, &SessionReminderRow> = rows
        .iter()
        .map(|row| (row.session_id.as_str(), row))
        .collect();
    let mut settled: HashSet<String> = HashSet::new();
    for (session_id, link) in state.session_reminder_links.clone() {
        let mirror = match snapshot.find(&link.reminder_id) {
            Ok(mirror) => mirror,
            Err(error) => {
                report.fail("Reading a mirrored chat reminder", error);
                settled.insert(session_id);
                continue;
            }
        };
        let Some(row) = by_id.get(session_id.as_str()) else {
            // Cleared in Irgatos: complete the mirror.
            if let Some(mirror) = mirror.filter(|mirror| !mirror.completed) {
                match snapshot
                    .backend
                    .update(&mirror.id, &ReminderPatch::complete(true))
                {
                    Ok(_) => report.completed_in_reminders += 1,
                    Err(error) => {
                        report.fail("Completing a chat reminder", error);
                        continue;
                    }
                }
            }
            state.session_reminder_links.remove(&session_id);
            continue;
        };
        settled.insert(session_id.clone());
        let done_there = mirror.as_ref().is_none_or(|mirror| mirror.completed);
        if done_there && row.due_at == link.due_at {
            // Completed or deleted on iPhone/Mac: the chat reminder is done.
            match host.clear_session_reminder(&session_id, row.due_at) {
                Ok(()) => {
                    report.sessions_cleared += 1;
                    state.session_reminder_links.remove(&session_id);
                }
                Err(error) => report.fail("Clearing a chat reminder", error),
            }
            continue;
        }
        let title = session_title(row);
        let Some(mirror) = mirror else {
            // Deleted there, then rescheduled here: mirror it afresh below.
            state.session_reminder_links.remove(&session_id);
            settled.remove(&session_id);
            continue;
        };
        if row.due_at != link.due_at || title != link.title || mirror.completed {
            let patch = ReminderPatch {
                title: Some(host.scrub(&title)),
                due: Some(Due::At {
                    at: row.due_at,
                    all_day: false,
                }),
                completed: Some(false),
                ..Default::default()
            };
            match snapshot.backend.update(&mirror.id, &patch) {
                Ok(_) => {
                    report.sessions_updated += 1;
                    if let Some(link) = state.session_reminder_links.get_mut(&session_id) {
                        link.due_at = row.due_at;
                        link.title = title;
                    }
                }
                Err(error) => report.fail("Updating a chat reminder", error),
            }
        }
    }
    if !state.settings.mirror_session_reminders {
        return;
    }
    let mut made = 0;
    for row in &rows {
        if settled.contains(&row.session_id)
            || state.session_reminder_links.contains_key(&row.session_id)
        {
            continue;
        }
        if made >= MAX_NEW_PER_PASS {
            break;
        }
        let list_id = match mirror_list_id(snapshot.backend, state, mirror_list) {
            Ok(id) => id,
            Err(error) => return report.fail("Making the mirror list", error),
        };
        let title = session_title(row);
        let draft = ReminderDraft {
            title: host.scrub(&title),
            list_id,
            notes: Some(host.scrub(&format!(
                "Irgatos chat reminder · {}\nOpen Reminders in Irgatos and choose Open chat to continue.",
                project_name(&row.cwd)
            ))),
            due_at: Some(row.due_at),
            all_day: false,
            priority: Priority::None,
            url: Some(mirror_url("session", &row.session_id)),
        };
        match snapshot.backend.create(&draft) {
            Ok(item) => {
                made += 1;
                report.sessions_mirrored += 1;
                state.session_reminder_links.insert(
                    row.session_id.clone(),
                    SessionLink {
                        reminder_id: item.id,
                        external_id: item.external_id,
                        due_at: row.due_at,
                        title,
                    },
                );
            }
            Err(error) => report.fail("Mirroring a chat reminder", error),
        }
    }
}

fn session_title(row: &SessionReminderRow) -> String {
    let title = super::clean_line(&row.title, 200);
    if title.is_empty() {
        "Continue an Irgatos chat".into()
    } else {
        title
    }
}

fn sync_attention(
    snapshot: &Snapshot,
    host: &dyn SyncHost,
    state: &mut State,
    mirror_list: &mut Option<String>,
    report: &mut SyncReport,
) {
    let items = match host.attention_items() {
        Ok(items) => items,
        Err(error) => return report.fail("Reading items waiting for you", error),
    };
    // A task filed from a captured reminder already has that reminder.
    let captured_tasks: HashSet<&str> = state
        .inbox_links
        .values()
        .filter_map(|link| link.task_id.as_deref())
        .collect();
    let wanted: HashMap<&str, &AttentionItem> = items
        .iter()
        .filter(|item| !captured_tasks.contains(item.task_id.as_str()))
        .map(|item| (item.key.as_str(), item))
        .collect();
    for (key, link) in state.attention_links.clone() {
        if wanted.contains_key(key.as_str()) {
            continue;
        }
        // Resolved in Irgatos: complete the mirror if it is still open.
        match snapshot.find(&link.reminder_id) {
            Ok(Some(mirror)) if !mirror.completed => {
                if let Err(error) = snapshot
                    .backend
                    .update(&mirror.id, &ReminderPatch::complete(true))
                {
                    report.fail("Completing an item waiting for you", error);
                    continue;
                }
                report.attention_resolved += 1;
            }
            Ok(_) => {}
            Err(error) => {
                report.fail("Reading an item waiting for you", error);
                continue;
            }
        }
        state.attention_links.remove(&key);
    }
    if !state.settings.mirror_attention_items {
        return;
    }
    let mut made = 0;
    for item in items
        .iter()
        .filter(|item| wanted.contains_key(item.key.as_str()))
    {
        if state.attention_links.contains_key(&item.key) {
            continue;
        }
        if made >= MAX_NEW_PER_PASS {
            break;
        }
        let list_id = match mirror_list_id(snapshot.backend, state, mirror_list) {
            Ok(id) => id,
            Err(error) => return report.fail("Making the mirror list", error),
        };
        let title = super::clean_line(&item.title, 200);
        let mut notes = format!("Waiting for you in Irgatos · {}", item.irgat_id);
        if let Some(extra) = item
            .notes
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
        {
            notes.push('\n');
            notes.push_str(&extra.chars().take(1_000).collect::<String>());
        }
        let draft = ReminderDraft {
            title: host.scrub(&title),
            list_id,
            notes: Some(host.scrub(&notes)),
            due_at: None,
            all_day: false,
            priority: Priority::None,
            url: Some(mirror_url("attention", &item.key)),
        };
        match snapshot.backend.create(&draft) {
            Ok(created) => {
                made += 1;
                report.attention_mirrored += 1;
                state.attention_links.insert(
                    item.key.clone(),
                    AttentionLink {
                        reminder_id: created.id,
                        external_id: created.external_id,
                        title,
                        session_id: item.session_id.clone(),
                        irgat_id: item.irgat_id.clone(),
                    },
                );
            }
            Err(error) => report.fail("Mirroring an item waiting for you", error),
        }
    }
}

fn capture_inbox(
    snapshot: &Snapshot,
    host: &dyn SyncHost,
    state: &mut State,
    report: &mut SyncReport,
) {
    if !state.settings.inbox_enabled {
        return;
    }
    let inbox = match ensure_list(snapshot.backend, &state.settings.inbox_list_name) {
        Ok(list) => list,
        Err(error) => return report.fail("Finding the capture list", error),
    };
    let mirrored = state.mirrored_ids();
    let mut fresh: Vec<&ReminderItem> = snapshot
        .open
        .values()
        .filter(|item| item.list_id == inbox.id && !item.completed)
        .filter(|item| {
            !state.inbox_links.contains_key(&item.id)
                && !mirrored.contains(&item.id)
                && !item.is_mirror()
        })
        .collect();
    fresh.sort_by_key(|item| (item.created_at, item.id.clone()));
    for item in fresh.into_iter().take(MAX_NEW_PER_PASS) {
        let mut link = InboxLink {
            external_id: item.external_id.clone(),
            title: item.title.clone(),
            created_at: item.created_at.unwrap_or_default(),
            ..Default::default()
        };
        match route(host, item, &mut link, state.settings.inbox_target, None) {
            Ok(()) => {
                report.captured += 1;
                state.inbox_links.insert(item.id.clone(), link);
            }
            Err(error) => {
                // Whatever was filed stays linked, so a retry adds the rest.
                if link.card_id.is_some() || link.task_id.is_some() {
                    state.inbox_links.insert(item.id.clone(), link);
                }
                report.fail("Filing a captured reminder", error);
            }
        }
    }
}

/// Files `item` where `target` says, adding only what `link` lacks.
pub(crate) fn route(
    host: &dyn SyncHost,
    item: &ReminderItem,
    link: &mut InboxLink,
    target: InboxTarget,
    irgat_id: Option<&str>,
) -> Result<(), String> {
    let irgat = match irgat_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => Some(id.to_string()),
        None => host.chief_irgat(),
    };
    // Without an Asistan to hand it to, the Board still keeps it.
    let wants_task = target.task() && irgat.is_some();
    let wants_card = target.card() || !wants_task;
    if wants_card && link.card_id.is_none() {
        let assignee = if wants_task { irgat.as_deref() } else { None };
        link.card_id = Some(host.file_card(&item.id, item, assignee)?);
    }
    if let (true, None, Some(irgat)) = (wants_task, &link.task_id, irgat) {
        link.task_id = Some(host.add_task(&irgat, item, link.card_id.as_deref())?);
        link.irgat_id = Some(irgat);
    }
    link.closed = false;
    Ok(())
}

fn settle_inbox(
    snapshot: &Snapshot,
    host: &dyn SyncHost,
    state: &mut State,
    report: &mut SyncReport,
) {
    for (id, link) in state
        .inbox_links
        .iter_mut()
        .filter(|(_, link)| !link.closed)
    {
        let reminder = match snapshot.find(id) {
            Ok(reminder) => reminder,
            Err(error) => {
                report.fail("Reading a captured reminder", error);
                continue;
            }
        };
        let card = match link
            .card_id
            .as_deref()
            .map(|card| host.card_state(card))
            .transpose()
        {
            Ok(card) => card,
            Err(error) => {
                report.fail("Reading a Board card", error);
                continue;
            }
        };
        let task = match (link.irgat_id.as_deref(), link.task_id.as_deref()) {
            (Some(irgat), Some(task)) => match host.task_state(irgat, task) {
                Ok(task) => Some(task),
                Err(error) => {
                    report.fail("Reading an Asistan task", error);
                    continue;
                }
            },
            _ => None,
        };
        match reminder {
            // Deleted there: nothing to complete; stop following it.
            None => link.closed = true,
            Some(reminder) if reminder.completed => {
                let mut ok = true;
                if let (Some(card_id), Some(Linked::Open)) = (link.card_id.as_deref(), card) {
                    if let Err(error) = host.complete_card(card_id) {
                        report.fail("Completing a Board card", error);
                        ok = false;
                    }
                }
                if let (Some(irgat), Some(task_id), Some(Linked::Open)) =
                    (link.irgat_id.as_deref(), link.task_id.as_deref(), task)
                {
                    if let Err(error) = host.close_task(irgat, task_id) {
                        report.fail("Closing an Asistan task", error);
                        ok = false;
                    }
                }
                if ok {
                    report.completed_in_irgatos += 1;
                    link.closed = true;
                }
            }
            Some(reminder) => {
                let states: Vec<Linked> = card.into_iter().chain(task).collect();
                if states.contains(&Linked::Done) {
                    match snapshot
                        .backend
                        .update(&reminder.id, &ReminderPatch::complete(true))
                    {
                        Ok(_) => {
                            report.completed_in_reminders += 1;
                            link.closed = true;
                        }
                        Err(error) => report.fail("Completing a captured reminder", error),
                    }
                } else if !states.is_empty() && states.iter().all(|s| *s == Linked::Gone) {
                    // The card and task were deleted: leave the reminder be.
                    link.closed = true;
                }
            }
        }
    }
}

// ------------------------------------------------------------ app wiring --

/// Wakes the sync thread now, after a change on either side.
pub(crate) fn nudge() {
    let (flag, signal) = &WAKE;
    *flag.lock().unwrap_or_else(|error| error.into_inner()) = true;
    signal.notify_all();
}

fn wait(timeout: Duration) {
    let (flag, signal) = &WAKE;
    let guard = flag.lock().unwrap_or_else(|error| error.into_inner());
    let (mut woken, _) = signal
        .wait_timeout_while(guard, timeout, |woken| !*woken)
        .unwrap_or_else(|error| error.into_inner());
    *woken = false;
}

/// Starts the background sync. A failing or panicking pass is logged and
/// retried on the next tick; it never takes anything else down.
pub(crate) fn init(app: &AppHandle) {
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("apple-reminders-sync".into())
        .spawn(move || {
            wait(FIRST_PASS_DELAY);
            loop {
                match catch_unwind(AssertUnwindSafe(|| sync_now(&app))) {
                    Ok(Err(error)) => eprintln!("[apple-reminders] sync failed: {error}"),
                    Err(_) => eprintln!("[apple-reminders] sync panicked; retrying later"),
                    Ok(Ok(_)) => {}
                }
                wait(POLL);
            }
        });
    if let Err(error) = spawned {
        eprintln!("[apple-reminders] could not start the sync: {error}");
    }
}

fn lock() -> std::sync::MutexGuard<'static, ()> {
    SYNC_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

pub(crate) fn sync_now(app: &AppHandle) -> Result<SyncReport, String> {
    let _guard = lock();
    let mut state = store::snapshot(app)?;
    if !state.settings.enabled {
        return Ok(SyncReport::skipped("Apple Reminders is off."));
    }
    let backend = backend();
    if backend.status() != AuthStatus::FullAccess {
        return Ok(SyncReport::skipped(backend.status().message()));
    }
    let now = now_millis();
    let report = sync_pass(backend, &AppHost { app }, &mut state);
    let error = report.errors.first().cloned();
    let news = report.changed() || error != state.last_sync_error;
    state.last_sync_at = Some(now);
    state.last_sync_error = error;
    store::save(app, &state)?;
    if news {
        let _ = app.emit(CHANGED, ());
    }
    if report.sessions_cleared > 0 {
        let _ = app.emit(crate::reminders::CHANGED, ());
    }
    Ok(report)
}

/// Access was just granted: turn the integration on and make the lists.
pub(crate) fn connect(app: &AppHandle) -> Result<(), String> {
    {
        let _guard = lock();
        let mut state = store::snapshot(app)?;
        state.settings.enabled = true;
        store::save(app, &state)?;
        let backend = backend();
        ensure_list(backend, &state.settings.inbox_list_name)?;
        ensure_list(backend, &state.settings.mirror_list_name)?;
    }
    nudge();
    let _ = app.emit(CHANGED, ());
    Ok(())
}

pub(crate) fn save_settings(app: &AppHandle, settings: store::Settings) -> Result<(), String> {
    let _guard = lock();
    let mut state = store::snapshot(app)?;
    state.settings = settings.normalized();
    store::save(app, &state)?;
    let _ = app.emit(CHANGED, ());
    Ok(())
}

/// Runs `create` and records what it made under the sync lock, so a pass
/// can never see the new reminder before its link and capture it back.
pub(crate) fn create_remembered<T>(
    app: &AppHandle,
    create: impl FnOnce() -> Result<(T, Option<ReminderItem>), String>,
) -> Result<T, String> {
    let _guard = lock();
    let (result, made) = create()?;
    if let Some(item) = made {
        remember_created(app, &item);
    }
    Ok(result)
}

/// Made in Irgatos (the view or an agent): never captured back. The caller
/// holds the sync lock.
fn remember_created(app: &AppHandle, item: &ReminderItem) {
    let Ok(mut state) = store::snapshot(app) else {
        return;
    };
    state
        .inbox_links
        .entry(item.id.clone())
        .or_insert(InboxLink {
            external_id: item.external_id.clone(),
            title: item.title.clone(),
            created_at: item.created_at.unwrap_or_else(now_millis),
            closed: true,
            ..Default::default()
        });
    if let Err(error) = store::save(app, &state) {
        eprintln!("[apple-reminders] could not save a link: {error}");
    }
}

pub(crate) fn route_one(
    app: &AppHandle,
    id: &str,
    target: InboxTarget,
    irgat_id: Option<&str>,
) -> Result<LinkView, String> {
    let backend = backend();
    super::require_access(backend)?;
    let _guard = lock();
    let mut state = store::snapshot(app)?;
    let item = backend
        .get(id)?
        .ok_or("That reminder no longer exists in Apple Reminders.")?;
    if state.mirrored_ids().contains(&item.id) || item.is_mirror() {
        return Err("This reminder already comes from Irgatos.".into());
    }
    let mut link = state
        .inbox_links
        .get(&item.id)
        .cloned()
        .unwrap_or(InboxLink {
            external_id: item.external_id.clone(),
            title: item.title.clone(),
            created_at: item.created_at.unwrap_or_else(now_millis),
            ..Default::default()
        });
    let routed = route(&AppHost { app }, &item, &mut link, target, irgat_id);
    if link.card_id.is_some() || link.task_id.is_some() {
        state.inbox_links.insert(item.id.clone(), link);
        store::save(app, &state)?;
    }
    routed?;
    let _ = app.emit(CHANGED, ());
    state
        .link_for(&item.id)
        .ok_or_else(|| "The reminder could not be filed.".into())
}

/// Irgatos itself: the session database, the Board and Irgat task ledgers.
struct AppHost<'a> {
    app: &'a AppHandle,
}

const SOURCE: &str = "Apple Reminders";

fn kanban_priority(priority: Priority) -> Option<&'static str> {
    match priority {
        Priority::None => None,
        Priority::Low => Some("low"),
        Priority::Medium => Some("normal"),
        Priority::High => Some("high"),
    }
}

fn iso(ms: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_default()
}

/// The task a captured reminder becomes in an Irgat's ledger.
pub(crate) fn task_for(item: &ReminderItem, card_id: Option<&str>, id: &str, now: i64) -> Value {
    let at = iso(now);
    let mut step = item
        .notes
        .as_deref()
        .map(str::trim)
        .filter(|notes| !notes.is_empty())
        .map(|notes| notes.chars().take(900).collect::<String>())
        .unwrap_or_else(|| "Decide the next step and do it, or ask the user.".into());
    if let Some(card) = card_id {
        step.push_str(&format!(" (Board card {card})"));
    }
    let mut task = json!({
        "id": id,
        "title": super::clean_line(&item.title, 160),
        "status": "active",
        "priority": match item.priority { Priority::High => "high", Priority::Low => "low", _ => "normal" },
        "target": format!("{SOURCE}: {}", item.list_name).chars().take(200).collect::<String>(),
        "nextStep": step,
        "lastNote": "The user captured this in Apple Reminders. Finishing this task completes the reminder.",
        "createdAt": at,
        "updatedAt": at,
    });
    if let Some(due) = item.due_at {
        task["lastNote"] = json!(format!(
            "The user captured this in Apple Reminders, due {}. Finishing this task completes the reminder.",
            iso(due)
        ));
    }
    task
}

const DONE_COLUMNS: [&str; 4] = ["done", "finished", "complete", "completed"];
const OPEN_TASK: [&str; 4] = ["active", "waiting_time", "waiting_user", "waiting_session"];

impl SyncHost for AppHost<'_> {
    fn session_reminders(&self) -> Result<Vec<SessionReminderRow>, String> {
        let store = tauri::Manager::try_state::<SessionStore>(self.app)
            .ok_or("The session database is not open")?;
        let conn = store.lock_conn()?;
        let mut statement = conn
            .prepare(
                "SELECT r.session_id, r.due_at, s.title, s.cwd
                 FROM session_reminders r JOIN sessions s ON s.id = r.session_id
                 ORDER BY r.due_at, r.session_id",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok(SessionReminderRow {
                    session_id: row.get(0)?,
                    due_at: row.get(1)?,
                    title: row.get(2)?,
                    cwd: row.get(3)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|error| error.to_string())
    }

    fn clear_session_reminder(&self, session_id: &str, due_at: i64) -> Result<(), String> {
        let store = tauri::Manager::try_state::<SessionStore>(self.app)
            .ok_or("The session database is not open")?;
        let mut conn = store.lock_conn()?;
        crate::reminders::clear(&mut conn, &[session_id.to_string()], Some(due_at))
    }

    fn attention_items(&self) -> Result<Vec<AttentionItem>, String> {
        let mut items = Vec::new();
        for (irgat_id, tasks) in crate::irgat::task_ledgers(self.app)? {
            for task in tasks {
                if task.get("status").and_then(Value::as_str) != Some("waiting_user") {
                    continue;
                }
                let text = |key: &str| {
                    task.get(key)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string)
                };
                let (Some(task_id), Some(title)) = (text("id"), text("title")) else {
                    continue;
                };
                items.push(AttentionItem {
                    key: format!("task:{irgat_id}:{task_id}"),
                    irgat_id: irgat_id.clone(),
                    task_id,
                    title,
                    notes: text("lastNote"),
                    session_id: text("sourceSessionId"),
                });
            }
        }
        Ok(items)
    }

    fn file_card(
        &self,
        key: &str,
        item: &ReminderItem,
        assignee: Option<&str>,
    ) -> Result<String, String> {
        let mut notes = item.notes.clone().unwrap_or_default();
        if !notes.is_empty() {
            notes.push_str("\n\n");
        }
        notes.push_str(&format!("From {SOURCE} ({}).", item.list_name));
        let mut input = json!({
            "title": super::clean_line(&item.title, 200),
            "notes": notes,
            "labels": ["apple-reminders"],
        });
        if let Some(priority) = kanban_priority(item.priority) {
            input["priority"] = json!(priority);
        }
        if let Some(due) = item.due_at {
            input["dueAt"] = json!(due);
        }
        if let Some(assignee) = assignee {
            input["assigneeIrgatId"] = json!(assignee);
        }
        let request: String = format!("apple-reminder-{key}").chars().take(64).collect();
        let card = crate::kanban::system_action(self.app, &request, "kanban.add", &input)?;
        card.get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| "The Board did not return the card".into())
    }

    fn card_state(&self, card_id: &str) -> Result<Linked, String> {
        match crate::kanban::system_action(
            self.app,
            "apple-reminders",
            "kanban.read",
            &json!({ "cardId": card_id }),
        ) {
            Ok(card) => {
                if card.get("archived").and_then(Value::as_bool) == Some(true) {
                    return Ok(Linked::Gone);
                }
                let column = card
                    .get("columnTitle")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_lowercase();
                Ok(if DONE_COLUMNS.contains(&column.as_str()) {
                    Linked::Done
                } else {
                    Linked::Open
                })
            }
            Err(error) if error.contains("no longer exists") => Ok(Linked::Gone),
            Err(error) => Err(error),
        }
    }

    fn complete_card(&self, card_id: &str) -> Result<(), String> {
        crate::kanban::system_action(
            self.app,
            "apple-reminders",
            "kanban.done",
            &json!({ "cardId": card_id, "note": "Completed in Apple Reminders." }),
        )
        .map(|_| ())
    }

    fn chief_irgat(&self) -> Option<String> {
        crate::irgat_scope::chief_irgat_id(self.app)
    }

    fn scrub(&self, text: &str) -> String {
        let mut value = Value::String(text.to_string());
        crate::secrets::scrub_saved(self.app, &mut value);
        value.as_str().unwrap_or_default().to_string()
    }

    fn add_task(
        &self,
        irgat_id: &str,
        item: &ReminderItem,
        card_id: Option<&str>,
    ) -> Result<String, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let task = task_for(item, card_id, &id, now_millis());
        crate::irgat::edit_tasks(self.app, irgat_id, |tasks| {
            tasks.push(task.clone());
            Ok(())
        })?;
        Ok(id)
    }

    fn task_state(&self, irgat_id: &str, task_id: &str) -> Result<Linked, String> {
        let ledgers = crate::irgat::task_ledgers(self.app)?;
        let task = ledgers
            .iter()
            .filter(|(id, _)| id == irgat_id)
            .flat_map(|(_, tasks)| tasks)
            .find(|task| task.get("id").and_then(Value::as_str) == Some(task_id));
        Ok(
            match task
                .and_then(|task| task.get("status"))
                .and_then(Value::as_str)
            {
                None => Linked::Gone,
                Some(status) if OPEN_TASK.contains(&status) => Linked::Open,
                Some(_) => Linked::Done,
            },
        )
    }

    fn close_task(&self, irgat_id: &str, task_id: &str) -> Result<(), String> {
        let at = iso(now_millis());
        crate::irgat::edit_tasks(self.app, irgat_id, |tasks| {
            if let Some(task) = tasks
                .iter_mut()
                .find(|task| task.get("id").and_then(Value::as_str) == Some(task_id))
            {
                task["status"] = json!("done");
                task["doneAt"] = json!(at);
                task["updatedAt"] = json!(at);
                task["lastNote"] = json!("The user completed it in Apple Reminders.");
            }
            Ok(())
        })
    }
}
