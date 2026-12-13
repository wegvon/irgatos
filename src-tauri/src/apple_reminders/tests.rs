//! Apple Reminders without EventKit: an in-memory Reminders database and an
//! in-memory Irgatos, so filtering, agent actions, scope, capture and
//! mirroring are checked deterministically.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;

use serde_json::{json, Value};

use super::agent::{check_scope, dispatch};
use super::store::{self, InboxTarget, State};
use super::sync::{route, sync_pass, AttentionItem, Linked, SessionReminderRow, SyncHost};
use super::*;
use crate::irgat_scope::{SessionIrgatScope, NO_REMINDERS_ACCESS};

// ------------------------------------------------------------- fakes ----

struct FakeData {
    status: AuthStatus,
    lists: Vec<ReminderList>,
    items: BTreeMap<String, ReminderItem>,
    next: i64,
}

struct Fake(Mutex<FakeData>);

impl Fake {
    fn new() -> Self {
        Self(Mutex::new(FakeData {
            status: AuthStatus::FullAccess,
            lists: vec![ReminderList {
                id: "home".into(),
                title: "Home".into(),
                color: "#ff0000".into(),
                count: 0,
                is_default: true,
            }],
            items: BTreeMap::new(),
            next: 1,
        }))
    }

    fn data(&self) -> std::sync::MutexGuard<'_, FakeData> {
        self.0.lock().unwrap()
    }

    /// What the user adds on iPhone or with Siri.
    fn siri(&self, list: &str, title: &str) -> String {
        let list_id = ensure_list(self, list).unwrap().id;
        self.create(&ReminderDraft {
            title: title.into(),
            list_id,
            ..Default::default()
        })
        .unwrap()
        .id
    }

    fn item(&self, id: &str) -> Option<ReminderItem> {
        self.data().items.get(id).cloned()
    }

    fn complete_on_phone(&self, id: &str) {
        self.update(id, &ReminderPatch::complete(true)).unwrap();
    }

    fn count_in(&self, list_title: &str) -> usize {
        let data = self.data();
        let Some(list) = data.lists.iter().find(|l| l.title == list_title) else {
            return 0;
        };
        data.items.values().filter(|i| i.list_id == list.id).count()
    }
}

impl RemindersBackend for Fake {
    fn status(&self) -> AuthStatus {
        self.data().status
    }
    fn request_access(&self) -> Result<AuthStatus, String> {
        let mut data = self.data();
        if data.status == AuthStatus::NotDetermined {
            data.status = AuthStatus::FullAccess;
        }
        Ok(data.status)
    }
    fn lists(&self) -> Result<Vec<ReminderList>, String> {
        Ok(self.data().lists.clone())
    }
    fn create_list(&self, title: &str) -> Result<ReminderList, String> {
        let mut data = self.data();
        let list = ReminderList {
            id: format!("list-{}", data.next),
            title: title.into(),
            ..Default::default()
        };
        data.next += 1;
        data.lists.push(list.clone());
        Ok(list)
    }
    fn fetch(&self, completed_since: Option<i64>) -> Result<Vec<ReminderItem>, String> {
        Ok(self
            .data()
            .items
            .values()
            .filter(|item| match completed_since {
                None => !item.completed,
                Some(since) => item.completed && item.completed_at.unwrap_or(0) >= since,
            })
            .cloned()
            .collect())
    }
    fn get(&self, id: &str) -> Result<Option<ReminderItem>, String> {
        Ok(self.item(id))
    }
    fn create(&self, draft: &ReminderDraft) -> Result<ReminderItem, String> {
        let mut data = self.data();
        let list = data
            .lists
            .iter()
            .find(|list| list.id == draft.list_id)
            .cloned()
            .ok_or("no list")?;
        let n = data.next;
        data.next += 1;
        let item = ReminderItem {
            id: format!("r{n}"),
            external_id: Some(format!("ext-{n}")),
            title: draft.title.clone(),
            notes: draft.notes.clone(),
            list_id: list.id,
            list_name: list.title,
            list_color: list.color,
            due_at: draft.due_at,
            all_day: draft.all_day,
            priority: draft.priority,
            url: draft.url.clone(),
            created_at: Some(n),
            ..Default::default()
        };
        data.items.insert(item.id.clone(), item.clone());
        Ok(item)
    }
    fn update(&self, id: &str, patch: &ReminderPatch) -> Result<ReminderItem, String> {
        let mut data = self.data();
        let lists = data.lists.clone();
        let item = data.items.get_mut(id).ok_or("No reminder with that id.")?;
        if let Some(title) = &patch.title {
            item.title = title.clone();
        }
        if let Some(list_id) = &patch.list_id {
            let list = lists.iter().find(|l| &l.id == list_id).ok_or("no list")?;
            item.list_id = list.id.clone();
            item.list_name = list.title.clone();
        }
        if let Some(notes) = &patch.notes {
            item.notes = Some(notes.clone()).filter(|n| !n.is_empty());
        }
        if let Some(url) = &patch.url {
            item.url = Some(url.clone()).filter(|u| !u.is_empty());
        }
        if let Some(priority) = patch.priority {
            item.priority = priority;
        }
        match patch.due {
            Some(Due::Clear) => (item.due_at, item.all_day) = (None, false),
            Some(Due::At { at, all_day }) => (item.due_at, item.all_day) = (Some(at), all_day),
            None => {}
        }
        if let Some(done) = patch.completed {
            item.completed = done;
            item.completed_at = done.then_some(1_000);
        }
        Ok(item.clone())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.data()
            .items
            .remove(id)
            .map(|_| ())
            .ok_or("gone".into())
    }
}

#[derive(Default)]
struct HostData {
    sessions: Vec<SessionReminderRow>,
    cleared: Vec<(String, i64)>,
    attention: Vec<AttentionItem>,
    cards: HashMap<String, Linked>,
    filed: Vec<(String, Option<String>)>,
    completed_cards: Vec<String>,
    chief: Option<String>,
    tasks: HashMap<String, Linked>,
    added_tasks: Vec<(String, String)>,
    closed_tasks: Vec<String>,
}

#[derive(Default)]
struct Host(Mutex<HostData>);

impl Host {
    fn data(&self) -> std::sync::MutexGuard<'_, HostData> {
        self.0.lock().unwrap()
    }
}

impl SyncHost for Host {
    fn session_reminders(&self) -> Result<Vec<SessionReminderRow>, String> {
        Ok(self.data().sessions.clone())
    }
    fn clear_session_reminder(&self, session_id: &str, due_at: i64) -> Result<(), String> {
        let mut data = self.data();
        data.sessions
            .retain(|row| !(row.session_id == session_id && row.due_at == due_at));
        data.cleared.push((session_id.into(), due_at));
        Ok(())
    }
    fn attention_items(&self) -> Result<Vec<AttentionItem>, String> {
        Ok(self.data().attention.clone())
    }
    fn file_card(
        &self,
        key: &str,
        _: &ReminderItem,
        assignee: Option<&str>,
    ) -> Result<String, String> {
        let mut data = self.data();
        let id = format!("card-{key}");
        data.cards.insert(id.clone(), Linked::Open);
        data.filed.push((id.clone(), assignee.map(str::to_string)));
        Ok(id)
    }
    fn card_state(&self, card_id: &str) -> Result<Linked, String> {
        Ok(*self.data().cards.get(card_id).unwrap_or(&Linked::Gone))
    }
    fn complete_card(&self, card_id: &str) -> Result<(), String> {
        let mut data = self.data();
        data.cards.insert(card_id.into(), Linked::Done);
        data.completed_cards.push(card_id.into());
        Ok(())
    }
    fn chief_irgat(&self) -> Option<String> {
        self.data().chief.clone()
    }
    fn scrub(&self, text: &str) -> String {
        text.replace("sk-live-123", "[secret]")
    }
    fn add_task(
        &self,
        irgat: &str,
        item: &ReminderItem,
        _: Option<&str>,
    ) -> Result<String, String> {
        let mut data = self.data();
        let id = format!("task-{}", item.id);
        data.tasks.insert(id.clone(), Linked::Open);
        data.added_tasks.push((irgat.into(), id.clone()));
        Ok(id)
    }
    fn task_state(&self, _: &str, task_id: &str) -> Result<Linked, String> {
        Ok(*self.data().tasks.get(task_id).unwrap_or(&Linked::Gone))
    }
    fn close_task(&self, _: &str, task_id: &str) -> Result<(), String> {
        let mut data = self.data();
        data.tasks.insert(task_id.into(), Linked::Done);
        data.closed_tasks.push(task_id.into());
        Ok(())
    }
}

fn enabled() -> State {
    let mut state = State::default();
    state.settings.enabled = true;
    state
}

fn session(id: &str, due_at: i64) -> SessionReminderRow {
    SessionReminderRow {
        session_id: id.into(),
        due_at,
        title: format!("Chat {id}"),
        cwd: "/code/shop".into(),
    }
}

// ------------------------------------------------------------- store ----

#[test]
fn the_store_round_trips_atomically_and_keeps_a_last_good_copy() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(store::FILE);
    let mut state = enabled();
    state.settings.inbox_target = InboxTarget::Both;
    state.inbox_links.insert(
        "r1".into(),
        store::InboxLink {
            card_id: Some("c1".into()),
            ..Default::default()
        },
    );
    store::save_to(&path, &state).unwrap();
    assert_eq!(store::load(&path), state);
    // The JSON keeps the settings at the top level.
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(raw["inboxTarget"], "both");
    assert_eq!(raw["inboxLinks"]["r1"]["cardId"], "c1");
    // A second save keeps the first as the last good copy; a broken file
    // falls back to it.
    state.settings.inbox_list_name = "Work".into();
    store::save_to(&path, &state).unwrap();
    std::fs::write(&path, "{not json").unwrap();
    let recovered = store::load(&path);
    assert!(recovered.settings.enabled);
    assert_eq!(recovered.settings.inbox_target, InboxTarget::Both);
}

#[test]
fn an_older_or_partial_file_loads_with_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(store::FILE);
    // A first version wrote only a few settings and bare links; a newer one
    // may write a target and fields this build does not know.
    std::fs::write(
        &path,
        r#"{"enabled":true,"inboxTarget":"team","mirrorListName":"  ","future":1,
            "sessionReminderLinks":{"s1":{"reminderId":"r9"}}}"#,
    )
    .unwrap();
    let state = store::load(&path);
    assert!(state.settings.enabled);
    assert_eq!(state.settings.inbox_target, InboxTarget::Kanban);
    assert_eq!(state.settings.inbox_list_name, "Irgatos");
    assert_eq!(state.settings.mirror_list_name, "Irgatos");
    assert!(state.settings.inbox_enabled && state.settings.mirror_session_reminders);
    assert_eq!(state.session_reminder_links["s1"].reminder_id, "r9");
    assert_eq!(state.session_reminder_links["s1"].due_at, 0);
    assert_eq!(state.version, store::VERSION);
    // Missing file: everything off until the user connects.
    let fresh = store::load(&dir.path().join("missing.json"));
    assert!(!fresh.settings.enabled);
}

#[test]
fn closed_inbox_links_are_capped_oldest_first() {
    let mut state = State::default();
    for n in 0..store::MAX_CLOSED_INBOX_LINKS + 3 {
        state.inbox_links.insert(
            format!("r{n}"),
            store::InboxLink {
                created_at: n as i64,
                closed: true,
                ..Default::default()
            },
        );
    }
    state
        .inbox_links
        .insert("open".into(), store::InboxLink::default());
    state.prune();
    assert_eq!(state.inbox_links.len(), store::MAX_CLOSED_INBOX_LINKS + 1);
    assert!(state.inbox_links.contains_key("open"));
    assert!(!state.inbox_links.contains_key("r0"));
    assert!(state.inbox_links.contains_key("r3"));
}

// ----------------------------------------------------------- filters ----

#[test]
fn filters_follow_the_local_day() {
    let day = DAY_MS;
    let now = 10 * day + 15 * 3_600_000; // 15:00 UTC
    let item = |id: &str, due: Option<i64>, all_day: bool, done: bool| ReminderItem {
        id: id.into(),
        title: id.into(),
        list_id: "home".into(),
        due_at: due,
        all_day,
        completed: done,
        completed_at: done.then_some(now),
        ..Default::default()
    };
    let items = vec![
        item("morning", Some(10 * day + 9 * 3_600_000), false, false),
        item("tonight", Some(10 * day + 20 * 3_600_000), false, false),
        item("today-all-day", Some(10 * day), true, false),
        item("yesterday", Some(9 * day), true, false),
        item("tomorrow", Some(11 * day + 9 * 3_600_000), false, false),
        item("someday", None, false, false),
        item("done", Some(9 * day), false, true),
    ];
    let ids = |filter: Filter| -> Vec<String> {
        let query = Query {
            filter,
            limit: 50,
            ..Default::default()
        };
        select(items.clone(), &query, now, 0, &HashSet::new())
            .into_iter()
            .map(|i| i.id)
            .collect()
    };
    assert_eq!(
        ids(Filter::Today),
        ["yesterday", "today-all-day", "morning", "tonight"]
    );
    assert_eq!(ids(Filter::Overdue), ["yesterday", "morning"]);
    assert_eq!(ids(Filter::Upcoming), ["tomorrow"]);
    assert_eq!(ids(Filter::All).last().unwrap(), "someday");
    assert_eq!(ids(Filter::Completed), ["done"]);
    // A time zone two hours ahead: 15:00 UTC is 17:00, 20:00 UTC is 22:00.
    let (start, end) = day_bounds(now, 2 * 3_600_000);
    assert_eq!(start, 10 * day - 2 * 3_600_000);
    assert_eq!(end - start, day);
    let query = Query {
        filter: Filter::All,
        text: Some("TONI".into()),
        limit: 1,
        ..Default::default()
    };
    assert_eq!(
        select(items.clone(), &query, now, 0, &HashSet::new()).len(),
        1
    );
    let linked: HashSet<String> = ["someday".to_string()].into();
    let query = Query {
        filter: Filter::Irgatos,
        limit: 10,
        ..Default::default()
    };
    assert_eq!(select(items, &query, now, 0, &linked)[0].id, "someday");
    assert!(Filter::parse("Bogus").is_err());
    assert_eq!(Filter::parse(" TODAY ").unwrap(), Filter::Today);
}

#[test]
fn priorities_map_to_eventkit_and_back() {
    for priority in [
        Priority::None,
        Priority::Low,
        Priority::Medium,
        Priority::High,
    ] {
        assert_eq!(Priority::from_ek(priority.to_ek()), priority);
    }
    assert_eq!(Priority::from_ek(3), Priority::High);
    assert_eq!(Priority::from_ek(7), Priority::Low);
    assert_eq!(Priority::parse("urgent").unwrap(), Priority::High);
    assert!(Priority::parse("asap").is_err());
}

#[test]
fn the_unsupported_backend_explains_itself() {
    let backend = Unsupported;
    assert_eq!(backend.status(), AuthStatus::Unsupported);
    assert!(require_access(&backend)
        .unwrap_err()
        .contains("only on macOS"));
    assert!(backend.lists().is_err());
}

// ------------------------------------------------------ agent actions ----

fn act(fake: &Fake, action: &str, input: Value) -> Result<Value, String> {
    dispatch(fake, action, &input, 10 * DAY_MS, &HashSet::new()).map(|(value, _)| value)
}

#[test]
fn every_agent_action_works_against_the_backend() {
    let fake = Fake::new();
    fake.create_list("Work").unwrap();
    let added = act(
        &fake,
        "reminders.add",
        json!({"title":"  Call   the bank ","listName":"work","dueAt":10 * DAY_MS + 3_600_000,
               "priority":"high","notes":"Ask about fees","url":"https://bank.example"}),
    )
    .unwrap();
    let id = added["reminder"]["id"].as_str().unwrap().to_string();
    assert_eq!(added["reminder"]["title"], "Call the bank");
    assert_eq!(added["reminder"]["listName"], "Work");
    assert_eq!(added["reminder"]["priority"], "high");
    // Without a list it goes to the user's default.
    let plain = act(&fake, "reminders.add", json!({"title":"Milk"})).unwrap();
    assert_eq!(plain["reminder"]["listName"], "Home");

    let lists = act(&fake, "reminders.lists", json!({})).unwrap();
    assert_eq!(lists["lists"][0]["title"], "Home");
    assert_eq!(lists["lists"][0]["isDefault"], true);
    assert_eq!(lists["lists"][1]["count"], 1);

    let listed = act(
        &fake,
        "reminders.list",
        json!({"filter":"today","listName":"Work"}),
    )
    .unwrap();
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["reminders"][0]["id"], id.as_str());

    let updated = act(
        &fake,
        "reminders.update",
        json!({"id": id, "title":"Call the bank today","clearDue":true,"listName":"Home","url":""}),
    )
    .unwrap();
    assert_eq!(updated["reminder"]["title"], "Call the bank today");
    assert_eq!(updated["reminder"]["dueAt"], Value::Null);
    assert_eq!(updated["reminder"]["listName"], "Home");
    assert_eq!(updated["reminder"]["url"], Value::Null);

    let done = act(&fake, "reminders.complete", json!({"id": id})).unwrap();
    assert_eq!(done["reminder"]["completed"], true);
    let completed = act(&fake, "reminders.list", json!({"filter":"completed"})).unwrap();
    assert_eq!(completed["count"], 1);
    let undone = act(
        &fake,
        "reminders.complete",
        json!({"id": id, "completed": false}),
    )
    .unwrap();
    assert_eq!(undone["reminder"]["completed"], false);

    act(&fake, "reminders.delete", json!({"id": id})).unwrap();
    assert!(fake.item(&id).is_none());
    assert!(act(&fake, "reminders.delete", json!({"id": id})).is_err());
}

#[test]
fn agent_input_is_checked() {
    let fake = Fake::new();
    let refused = |input: Value| act(&fake, "reminders.add", input).unwrap_err();
    assert!(refused(json!({"title":"   "})).contains("needs a title"));
    assert!(refused(json!({"title":"x","priority":"asap"})).contains("Unknown priority"));
    assert!(refused(json!({"title":"x","url":"javascript:alert(1)"})).contains("http"));
    assert!(refused(json!({"title":"x","listName":"Nope"})).contains("No reminder list"));
    assert!(refused(json!({"title":"x","bogus":1})).contains("unknown field"));
    assert!(refused(json!({"title":"x","dueAt":-5})).contains("Unix milliseconds"));
    assert!(act(
        &fake,
        "reminders.update",
        json!({"id":"missing","title":"x"})
    )
    .is_err());
    let id = fake.siri("Home", "Plain");
    assert!(act(&fake, "reminders.update", json!({"id": id}))
        .unwrap_err()
        .contains("reminders.update takes"));
    assert!(act(&fake, "reminders.list", json!({"filter":"soon"})).is_err());
    assert!(act(&fake, "reminders.nope", json!({})).is_err());
}

#[test]
fn agent_actions_refuse_until_connected() {
    let fake = Fake::new();
    for status in [
        AuthStatus::NotDetermined,
        AuthStatus::Denied,
        AuthStatus::WriteOnly,
    ] {
        fake.data().status = status;
        let error = act(&fake, "reminders.lists", json!({})).unwrap_err();
        assert!(error.contains("not connected"), "{error}");
    }
    fake.data().status = AuthStatus::Denied;
    assert_eq!(fake.request_access().unwrap(), AuthStatus::Denied);
    fake.data().status = AuthStatus::NotDetermined;
    assert_eq!(fake.request_access().unwrap(), AuthStatus::FullAccess);
}

#[test]
fn asistan_always_may_and_other_irgats_only_when_allowed() {
    assert!(check_scope(None).is_ok(), "a plain chat");
    let mut scope = SessionIrgatScope {
        irgat_id: "shop".into(),
        ..Default::default()
    };
    assert_eq!(check_scope(Some(&scope)).unwrap_err(), NO_REMINDERS_ACCESS);
    scope.allow_reminders = true;
    assert!(check_scope(Some(&scope)).is_ok());
    let chief = SessionIrgatScope {
        irgat_id: "asistan".into(),
        is_chief: true,
        ..Default::default()
    };
    assert!(check_scope(Some(&chief)).is_ok());
}

// -------------------------------------------------------------- sync ----

#[test]
fn nothing_syncs_until_connected_and_enabled() {
    let fake = Fake::new();
    let host = Host::default();
    fake.siri("Irgatos", "Buy stamps");
    let mut state = State::default();
    assert!(sync_pass(&fake, &host, &mut state).skipped.is_some());
    state.settings.enabled = true;
    fake.data().status = AuthStatus::Denied;
    assert!(sync_pass(&fake, &host, &mut state).skipped.is_some());
    assert!(host.data().filed.is_empty());
    assert!(state.inbox_links.is_empty());
}

#[test]
fn siri_capture_files_each_reminder_once_across_polls_and_restarts() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    let first = fake.siri("Irgatos", "Buy stamps");
    fake.siri("Home", "Not the inbox");
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!(report.captured, 1, "{report:?}");
    assert_eq!(host.data().filed, vec![(format!("card-{first}"), None)]);
    // Polling again, or after a restart from the saved file, files nothing.
    assert_eq!(sync_pass(&fake, &host, &mut state).captured, 0);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(store::FILE);
    store::save_to(&path, &state).unwrap();
    let mut reloaded = store::load(&path);
    assert_eq!(sync_pass(&fake, &host, &mut reloaded).captured, 0);
    assert_eq!(host.data().filed.len(), 1);
    // A second capture is filed on the next pass.
    fake.siri("Irgatos", "Book dentist");
    assert_eq!(sync_pass(&fake, &host, &mut reloaded).captured, 1);
    assert_eq!(host.data().filed.len(), 2);
}

#[test]
fn mirrors_and_reminders_made_in_irgatos_are_never_captured_back() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    // Mirror and capture share the "Irgatos" list by default.
    host.data().sessions.push(session("s1", 20 * DAY_MS));
    host.data().attention.push(AttentionItem {
        key: "task:ops:t1".into(),
        irgat_id: "ops".into(),
        task_id: "t1".into(),
        title: "Approve the deploy".into(),
        notes: None,
        session_id: None,
    });
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!(
        (report.sessions_mirrored, report.attention_mirrored),
        (1, 1)
    );
    assert_eq!(fake.count_in("Irgatos"), 2);
    // Even with the links file lost, the irgatos:// marker keeps them out.
    let mut forgetful = enabled();
    forgetful.session_reminder_links = state.session_reminder_links.clone();
    forgetful.attention_links.clear();
    let mut fresh_host = Host::default();
    fresh_host.0.get_mut().unwrap().sessions = host.data().sessions.clone();
    assert_eq!(sync_pass(&fake, &fresh_host, &mut forgetful).captured, 0);
    for _ in 0..3 {
        assert_eq!(sync_pass(&fake, &host, &mut state).captured, 0);
    }
    assert!(host.data().filed.is_empty());
    // A reminder the view or an agent made in the inbox list is skipped too.
    let made = fake.siri("Irgatos", "Typed in Irgatos");
    state.inbox_links.insert(
        made,
        store::InboxLink {
            closed: true,
            ..Default::default()
        },
    );
    assert_eq!(sync_pass(&fake, &host, &mut state).captured, 0);
}

#[test]
fn capture_routes_to_the_board_asistan_or_both() {
    let item = ReminderItem {
        id: "r1".into(),
        title: "Renew passport".into(),
        ..Default::default()
    };
    let host = Host::default();
    // No Asistan yet: the Board keeps it.
    let mut link = store::InboxLink::default();
    route(&host, &item, &mut link, InboxTarget::Asistan, None).unwrap();
    assert_eq!(link.card_id.as_deref(), Some("card-r1"));
    assert!(link.task_id.is_none());

    host.data().chief = Some("asistan".into());
    let mut link = store::InboxLink::default();
    route(&host, &item, &mut link, InboxTarget::Asistan, None).unwrap();
    assert!(link.card_id.is_none());
    assert_eq!(link.irgat_id.as_deref(), Some("asistan"));

    let host = Host::default();
    host.data().chief = Some("asistan".into());
    let mut link = store::InboxLink::default();
    route(&host, &item, &mut link, InboxTarget::Both, None).unwrap();
    assert_eq!(
        host.data().filed,
        vec![("card-r1".into(), Some("asistan".into()))]
    );
    assert_eq!(
        host.data().added_tasks,
        vec![("asistan".into(), "task-r1".into())]
    );
    // Routing again adds nothing; another target adds only what is missing.
    route(&host, &item, &mut link, InboxTarget::Both, None).unwrap();
    assert_eq!(host.data().filed.len(), 1);
    let host = Host::default();
    let mut link = store::InboxLink {
        card_id: Some("card-r1".into()),
        ..Default::default()
    };
    route(&host, &item, &mut link, InboxTarget::Asistan, Some("ops")).unwrap();
    assert!(host.data().filed.is_empty());
    assert_eq!(link.irgat_id.as_deref(), Some("ops"));
}

#[test]
fn finishing_either_side_completes_the_other() {
    let fake = Fake::new();
    let host = Host::default();
    host.data().chief = Some("asistan".into());
    let mut state = enabled();
    state.settings.inbox_target = InboxTarget::Both;
    let on_board = fake.siri("Irgatos", "Pay rent");
    let on_phone = fake.siri("Irgatos", "Water plants");
    sync_pass(&fake, &host, &mut state);
    // The card for "Pay rent" is moved to Done on the Board.
    host.data()
        .cards
        .insert(format!("card-{on_board}"), Linked::Done);
    // "Water plants" is ticked off on the iPhone.
    fake.complete_on_phone(&on_phone);
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!(report.completed_in_reminders, 1, "{report:?}");
    assert_eq!(report.completed_in_irgatos, 1, "{report:?}");
    assert!(fake.item(&on_board).unwrap().completed);
    assert_eq!(
        host.data().completed_cards,
        vec![format!("card-{on_phone}")]
    );
    assert_eq!(host.data().closed_tasks, vec![format!("task-{on_phone}")]);
    assert!(state.inbox_links.values().all(|link| link.closed));
    // Reopening the reminder later files nothing again.
    fake.update(&on_phone, &ReminderPatch::complete(false))
        .unwrap();
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!((report.captured, report.completed_in_irgatos), (0, 0));
}

#[test]
fn an_asistan_task_finishing_completes_the_reminder() {
    let fake = Fake::new();
    let host = Host::default();
    host.data().chief = Some("asistan".into());
    let mut state = enabled();
    state.settings.inbox_target = InboxTarget::Asistan;
    let id = fake.siri("Irgatos", "Find a plumber");
    sync_pass(&fake, &host, &mut state);
    host.data().tasks.insert(format!("task-{id}"), Linked::Done);
    assert_eq!(
        sync_pass(&fake, &host, &mut state).completed_in_reminders,
        1
    );
    assert!(fake.item(&id).unwrap().completed);
}

#[test]
fn chat_reminders_mirror_reschedule_clear_and_complete_back() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    host.data().sessions = vec![session("s1", 20 * DAY_MS), session("s2", 21 * DAY_MS)];
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!(report.sessions_mirrored, 2);
    let s1 = state.session_reminder_links["s1"].reminder_id.clone();
    let s2 = state.session_reminder_links["s2"].reminder_id.clone();
    let mirror = fake.item(&s1).unwrap();
    assert_eq!(mirror.title, "Chat s1");
    assert_eq!(mirror.due_at, Some(20 * DAY_MS));
    assert_eq!(mirror.list_name, "Irgatos");
    assert!(mirror.notes.unwrap().contains("shop"));
    assert!(mirror.url.unwrap().starts_with("irgatos://session/s1"));
    assert_eq!(sync_pass(&fake, &host, &mut state).sessions_mirrored, 0);

    // Rescheduled in Irgatos: the same mirror moves.
    host.data().sessions[0].due_at = 22 * DAY_MS;
    assert_eq!(sync_pass(&fake, &host, &mut state).sessions_updated, 1);
    assert_eq!(fake.item(&s1).unwrap().due_at, Some(22 * DAY_MS));

    // Cleared in Irgatos: the mirror is completed and forgotten.
    host.data().sessions.retain(|row| row.session_id != "s2");
    assert_eq!(
        sync_pass(&fake, &host, &mut state).completed_in_reminders,
        1
    );
    assert!(fake.item(&s2).unwrap().completed);
    assert!(!state.session_reminder_links.contains_key("s2"));

    // Completed on the iPhone: the chat reminder is cleared at that time.
    fake.complete_on_phone(&s1);
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!(report.sessions_cleared, 1);
    assert_eq!(host.data().cleared, vec![("s1".to_string(), 22 * DAY_MS)]);
    assert!(state.session_reminder_links.is_empty());
}

#[test]
fn a_reschedule_wins_over_an_old_completed_mirror() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    host.data().sessions = vec![session("s1", 20 * DAY_MS)];
    sync_pass(&fake, &host, &mut state);
    let mirror = state.session_reminder_links["s1"].reminder_id.clone();
    fake.complete_on_phone(&mirror);
    host.data().sessions[0].due_at = 25 * DAY_MS;
    let report = sync_pass(&fake, &host, &mut state);
    assert_eq!((report.sessions_cleared, report.sessions_updated), (0, 1));
    let item = fake.item(&mirror).unwrap();
    assert!(!item.completed);
    assert_eq!(item.due_at, Some(25 * DAY_MS));
    // Mirroring off: nothing new is mirrored, existing links still settle.
    state.settings.mirror_session_reminders = false;
    host.data().sessions.push(session("s3", 30 * DAY_MS));
    assert_eq!(sync_pass(&fake, &host, &mut state).sessions_mirrored, 0);
}

#[test]
fn items_waiting_for_the_user_mirror_once_and_complete_when_resolved() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    let waiting = |task: &str| AttentionItem {
        key: format!("task:ops:{task}"),
        irgat_id: "ops".into(),
        task_id: task.into(),
        title: format!("Decide {task}"),
        notes: Some("Which plan?".into()),
        session_id: Some("chat-9".into()),
    };
    host.data().attention = vec![waiting("t1"), waiting("t2")];
    assert_eq!(sync_pass(&fake, &host, &mut state).attention_mirrored, 2);
    assert_eq!(sync_pass(&fake, &host, &mut state).attention_mirrored, 0);
    let t1 = state.attention_links["task:ops:t1"].reminder_id.clone();
    assert!(fake
        .item(&t1)
        .unwrap()
        .notes
        .unwrap()
        .contains("Which plan?"));
    assert_eq!(
        state.link_for(&t1).unwrap().session_id.as_deref(),
        Some("chat-9")
    );
    // The Irgat moved on: its mirror is completed.
    host.data().attention.retain(|item| item.task_id != "t1");
    assert_eq!(sync_pass(&fake, &host, &mut state).attention_resolved, 1);
    assert!(fake.item(&t1).unwrap().completed);
    assert!(!state.attention_links.contains_key("task:ops:t1"));
    // A task that came from a captured reminder already has that reminder.
    state.inbox_links.insert(
        "r-captured".into(),
        store::InboxLink {
            task_id: Some("t9".into()),
            irgat_id: Some("ops".into()),
            ..Default::default()
        },
    );
    host.data().attention.push(waiting("t9"));
    assert_eq!(sync_pass(&fake, &host, &mut state).attention_mirrored, 0);
}

#[test]
fn mirrors_bound_for_icloud_are_scrubbed_of_secrets() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    let mut row = session("s1", 20 * DAY_MS);
    row.title = "Rotate sk-live-123".into();
    host.data().sessions.push(row);
    host.data().attention.push(AttentionItem {
        key: "task:ops:t1".into(),
        irgat_id: "ops".into(),
        task_id: "t1".into(),
        title: "Check key".into(),
        notes: Some("The key is sk-live-123".into()),
        session_id: None,
    });
    sync_pass(&fake, &host, &mut state);
    for item in fake.data().items.values() {
        assert!(!item.title.contains("sk-live"), "{}", item.title);
        assert!(!item.notes.clone().unwrap_or_default().contains("sk-live"));
    }
    // The raw title stays in the link, so it is not rewritten every pass.
    assert_eq!(sync_pass(&fake, &host, &mut state).sessions_updated, 0);
}

#[test]
fn a_full_inbox_is_filed_a_batch_at_a_time() {
    let fake = Fake::new();
    let host = Host::default();
    let mut state = enabled();
    for n in 0..sync::MAX_NEW_PER_PASS + 5 {
        fake.siri("Irgatos", &format!("Item {n}"));
    }
    assert_eq!(
        sync_pass(&fake, &host, &mut state).captured,
        sync::MAX_NEW_PER_PASS
    );
    assert_eq!(sync_pass(&fake, &host, &mut state).captured, 5);
    // Capture off: new items wait.
    state.settings.inbox_enabled = false;
    fake.siri("Irgatos", "Later");
    assert_eq!(sync_pass(&fake, &host, &mut state).captured, 0);
}

#[test]
fn a_captured_task_reads_like_one_the_app_wrote() {
    let item = ReminderItem {
        id: "r1".into(),
        title: "Renew passport".into(),
        notes: Some("Photos first".into()),
        list_name: "Irgatos".into(),
        priority: Priority::High,
        due_at: Some(0),
        ..Default::default()
    };
    let task = sync::task_for(&item, Some("card-1"), "t1", 0);
    assert_eq!(task["status"], "active");
    assert_eq!(task["priority"], "high");
    assert_eq!(task["createdAt"], "1970-01-01T00:00:00Z");
    assert!(task["nextStep"].as_str().unwrap().contains("card-1"));
    assert!(task["target"]
        .as_str()
        .unwrap()
        .starts_with("Apple Reminders"));
}
