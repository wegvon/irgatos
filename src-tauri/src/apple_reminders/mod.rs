//! Apple Reminders as the user's daily hub: EventKit on macOS (synced to
//! iPhone and Apple Watch through iCloud), the `reminders.*` agent actions,
//! Siri/iPhone capture into the Board or Asistan, and mirroring of chat
//! reminders and items waiting for the user.
//!
//! Everything that touches EventKit goes through [`RemindersBackend`], so
//! filtering, routing, sync and persistence are tested without the live
//! Reminders database. The sync runs on its own thread and only ever records
//! a failure: it never blocks or crashes the 24/7 agent core.

mod agent;
#[cfg(target_os = "macos")]
mod eventkit;
mod store;
mod sync;
#[cfg(test)]
mod tests;

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::session_store::now_millis;

pub(crate) use agent::agent_action;
pub use agent::AGENT_ACTIONS;
pub(crate) use sync::{init, nudge};

/// Emitted whenever reminders, links or sync status change.
pub const CHANGED: &str = "apple-reminders:changed";
const PRIVACY_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders";
/// Reminders Irgatos mirrors carry a link with this scheme, so inbox capture
/// never files them back into Irgatos, even when the links file is lost.
pub(crate) const LINK_SCHEME: &str = "irgatos://";
/// How far back the Completed filter looks.
const COMPLETED_WINDOW_MS: i64 = 30 * DAY_MS;
pub(crate) const DAY_MS: i64 = 86_400_000;
pub(crate) const TITLE_MAX: usize = 500;
pub(crate) const NOTES_MAX: usize = 8_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthStatus {
    NotDetermined,
    Denied,
    Restricted,
    FullAccess,
    WriteOnly,
    MissingUsageDescription,
    /// Not macOS: built so every other platform still compiles.
    #[cfg_attr(all(target_os = "macos", not(test)), allow(dead_code))]
    Unsupported,
}

impl AuthStatus {
    pub fn message(self) -> &'static str {
        match self {
            Self::NotDetermined => "Irgatos has not asked for Apple Reminders yet. Connect it to see your reminders here.",
            Self::Denied => "Apple Reminders access is off. Turn on Irgatos under System Settings > Privacy & Security > Reminders.",
            Self::Restricted => "Apple Reminders is restricted on this Mac by Screen Time or a device profile.",
            Self::FullAccess => "Connected to Apple Reminders.",
            Self::WriteOnly => "Irgatos can only add reminders, not read them. Allow full access under System Settings > Privacy & Security > Reminders.",
            Self::MissingUsageDescription => "This copy of Irgatos was built without the Reminders permission text. Install a freshly built Irgatos app to connect Apple Reminders.",
            Self::Unsupported => "Apple Reminders works only on macOS.",
        }
    }
}

/// Refuses with a plain explanation unless Irgatos can read and write.
pub(crate) fn require_access(backend: &dyn RemindersBackend) -> Result<(), String> {
    match backend.status() {
        AuthStatus::FullAccess => Ok(()),
        status => Err(format!(
            "Apple Reminders is not connected. {} The user connects it from Reminders in Irgatos.",
            status.message()
        )),
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Priority {
    #[default]
    None,
    Low,
    Medium,
    High,
}

impl Priority {
    /// EventKit: 0 none, 1-4 high, 5 medium, 6-9 low.
    pub fn from_ek(value: usize) -> Self {
        match value {
            0 => Self::None,
            1..=4 => Self::High,
            5 => Self::Medium,
            _ => Self::Low,
        }
    }

    pub fn to_ek(self) -> usize {
        match self {
            Self::None => 0,
            Self::High => 1,
            Self::Medium => 5,
            Self::Low => 9,
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "" | "none" => Ok(Self::None),
            "low" => Ok(Self::Low),
            "medium" | "normal" => Ok(Self::Medium),
            "high" | "urgent" => Ok(Self::High),
            other => Err(format!(
                "Unknown priority {other:?}; use none, low, medium or high"
            )),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderList {
    pub id: String,
    pub title: String,
    /// `#rrggbb`, or "" when EventKit has none.
    pub color: String,
    /// Open reminders in it.
    pub count: usize,
    pub is_default: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderItem {
    /// This Mac's identifier (`calendarItemIdentifier`).
    pub id: String,
    /// The identifier iCloud shares across devices, when known.
    pub external_id: Option<String>,
    pub title: String,
    pub notes: Option<String>,
    pub list_id: String,
    pub list_name: String,
    pub list_color: String,
    /// Epoch ms; local midnight for a reminder due on a day without a time.
    pub due_at: Option<i64>,
    pub all_day: bool,
    pub priority: Priority,
    pub completed: bool,
    pub completed_at: Option<i64>,
    pub url: Option<String>,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
}

impl ReminderItem {
    /// Made by Irgatos as a mirror, whatever the links file says.
    pub fn is_mirror(&self) -> bool {
        self.url
            .as_deref()
            .is_some_and(|url| url.starts_with(LINK_SCHEME))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReminderDraft {
    pub title: String,
    pub list_id: String,
    pub notes: Option<String>,
    pub due_at: Option<i64>,
    pub all_day: bool,
    pub priority: Priority,
    pub url: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Due {
    Clear,
    At { at: i64, all_day: bool },
}

/// Omitted fields stay as they are; an empty `notes` or `url` clears it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReminderPatch {
    pub title: Option<String>,
    pub list_id: Option<String>,
    pub notes: Option<String>,
    pub due: Option<Due>,
    pub priority: Option<Priority>,
    pub url: Option<String>,
    pub completed: Option<bool>,
}

impl ReminderPatch {
    pub fn complete(done: bool) -> Self {
        Self {
            completed: Some(done),
            ..Default::default()
        }
    }
}

/// The Reminders database. EventKit on macOS; an in-memory fake in tests.
pub trait RemindersBackend: Send + Sync {
    fn status(&self) -> AuthStatus;
    /// Shows the macOS prompt once; answers with the status afterwards.
    fn request_access(&self) -> Result<AuthStatus, String>;
    /// Every reminder list, without counts.
    fn lists(&self) -> Result<Vec<ReminderList>, String>;
    fn create_list(&self, title: &str) -> Result<ReminderList, String>;
    /// Every open reminder, or with `Some(since)` those completed since then.
    fn fetch(&self, completed_since: Option<i64>) -> Result<Vec<ReminderItem>, String>;
    /// None when it was deleted.
    fn get(&self, id: &str) -> Result<Option<ReminderItem>, String>;
    fn create(&self, draft: &ReminderDraft) -> Result<ReminderItem, String>;
    fn update(&self, id: &str, patch: &ReminderPatch) -> Result<ReminderItem, String>;
    fn delete(&self, id: &str) -> Result<(), String>;
}

/// Anywhere but macOS: every call says so instead of failing to build.
#[cfg(any(not(target_os = "macos"), test))]
pub(crate) struct Unsupported;

#[cfg(any(not(target_os = "macos"), test))]
impl RemindersBackend for Unsupported {
    fn status(&self) -> AuthStatus {
        AuthStatus::Unsupported
    }
    fn request_access(&self) -> Result<AuthStatus, String> {
        Ok(AuthStatus::Unsupported)
    }
    fn lists(&self) -> Result<Vec<ReminderList>, String> {
        Err(AuthStatus::Unsupported.message().into())
    }
    fn create_list(&self, _: &str) -> Result<ReminderList, String> {
        Err(AuthStatus::Unsupported.message().into())
    }
    fn fetch(&self, _: Option<i64>) -> Result<Vec<ReminderItem>, String> {
        Err(AuthStatus::Unsupported.message().into())
    }
    fn get(&self, _: &str) -> Result<Option<ReminderItem>, String> {
        Err(AuthStatus::Unsupported.message().into())
    }
    fn create(&self, _: &ReminderDraft) -> Result<ReminderItem, String> {
        Err(AuthStatus::Unsupported.message().into())
    }
    fn update(&self, _: &str, _: &ReminderPatch) -> Result<ReminderItem, String> {
        Err(AuthStatus::Unsupported.message().into())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Err(AuthStatus::Unsupported.message().into())
    }
}

/// The live backend for this platform.
pub(crate) fn backend() -> &'static dyn RemindersBackend {
    #[cfg(target_os = "macos")]
    {
        &eventkit::EventKit
    }
    #[cfg(not(target_os = "macos"))]
    {
        &Unsupported
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Filter {
    Today,
    Overdue,
    Upcoming,
    #[default]
    All,
    Completed,
    /// Mirrored chat reminders and items waiting for the user.
    Irgatos,
}

impl Filter {
    pub fn parse(value: &str) -> Result<Self, String> {
        serde_json::from_value(serde_json::Value::String(value.trim().to_ascii_lowercase()))
            .map_err(|_| format!("Unknown filter {value:?}; use today, overdue, upcoming, all, completed or irgatos"))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Query {
    pub filter: Filter,
    pub list_id: Option<String>,
    pub text: Option<String>,
    pub limit: usize,
}

/// The offset of local time from UTC at `at_ms`, for "today".
pub(crate) fn local_offset_ms(at_ms: i64) -> i64 {
    #[cfg(unix)]
    {
        let seconds = (at_ms / 1000) as libc::time_t;
        // SAFETY: `localtime_r` writes only into the zeroed `tm` we own.
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        if unsafe { libc::localtime_r(&seconds, &mut tm) }.is_null() {
            return 0;
        }
        tm.tm_gmtoff as i64 * 1000
    }
    #[cfg(not(unix))]
    {
        let _ = at_ms;
        0
    }
}

/// Start and end of the local day `now` falls in.
pub(crate) fn day_bounds(now: i64, offset: i64) -> (i64, i64) {
    let local = now + offset;
    let start = local - local.rem_euclid(DAY_MS) - offset;
    (start, start + DAY_MS)
}

/// Past due: before now, or before today for one due on a day.
pub(crate) fn is_overdue(item: &ReminderItem, now: i64, day_start: i64) -> bool {
    match item.due_at {
        Some(due) if !item.completed => {
            if item.all_day {
                due < day_start
            } else {
                due < now
            }
        }
        _ => false,
    }
}

/// The reminders a query shows, in the order a person works through them.
pub(crate) fn select(
    items: Vec<ReminderItem>,
    query: &Query,
    now: i64,
    offset: i64,
    linked: &HashSet<String>,
) -> Vec<ReminderItem> {
    let (day_start, day_end) = day_bounds(now, offset);
    let text = query
        .text
        .as_deref()
        .map(|text| text.trim().to_lowercase())
        .filter(|text| !text.is_empty());
    let mut chosen: Vec<ReminderItem> = items
        .into_iter()
        .filter(|item| query.list_id.as_deref().is_none_or(|id| item.list_id == id))
        .filter(|item| match query.filter {
            Filter::Completed => item.completed,
            Filter::All => !item.completed,
            Filter::Today => !item.completed && item.due_at.is_some_and(|due| due < day_end),
            Filter::Overdue => is_overdue(item, now, day_start),
            Filter::Upcoming => !item.completed && item.due_at.is_some_and(|due| due >= day_end),
            Filter::Irgatos => !item.completed && (linked.contains(&item.id) || item.is_mirror()),
        })
        .filter(|item| {
            text.as_deref().is_none_or(|text| {
                item.title.to_lowercase().contains(text)
                    || item
                        .notes
                        .as_deref()
                        .is_some_and(|notes| notes.to_lowercase().contains(text))
            })
        })
        .collect();
    if query.filter == Filter::Completed {
        chosen.sort_by_key(|item| std::cmp::Reverse(item.completed_at.unwrap_or(0)));
    } else {
        chosen.sort_by(|a, b| {
            (
                a.due_at.is_none(),
                a.due_at,
                std::cmp::Reverse(a.priority.to_ek() == 1),
            )
                .cmp(&(
                    b.due_at.is_none(),
                    b.due_at,
                    std::cmp::Reverse(b.priority.to_ek() == 1),
                ))
                .then_with(|| a.created_at.cmp(&b.created_at))
                .then_with(|| a.id.cmp(&b.id))
        });
    }
    chosen.truncate(query.limit.clamp(1, 500));
    chosen
}

/// Runs a query against the backend.
pub(crate) fn query(
    backend: &dyn RemindersBackend,
    query: &Query,
    now: i64,
    linked: &HashSet<String>,
) -> Result<Vec<ReminderItem>, String> {
    require_access(backend)?;
    let items = if query.filter == Filter::Completed {
        backend.fetch(Some(now - COMPLETED_WINDOW_MS))?
    } else {
        backend.fetch(None)?
    };
    Ok(select(items, query, now, local_offset_ms(now), linked))
}

/// Every list with how many open reminders it holds.
pub(crate) fn lists_with_counts(
    backend: &dyn RemindersBackend,
) -> Result<Vec<ReminderList>, String> {
    require_access(backend)?;
    let open = backend.fetch(None)?;
    let mut lists = backend.lists()?;
    for list in &mut lists {
        list.count = open.iter().filter(|item| item.list_id == list.id).count();
    }
    lists.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.title.cmp(&b.title)));
    Ok(lists)
}

/// A list by id, else by name without case. Errors on a name that is not there.
pub(crate) fn find_list<'a>(
    lists: &'a [ReminderList],
    id: Option<&str>,
    name: Option<&str>,
) -> Result<Option<&'a ReminderList>, String> {
    if let Some(id) = id.map(str::trim).filter(|id| !id.is_empty()) {
        return lists
            .iter()
            .find(|list| list.id == id)
            .map(Some)
            .ok_or_else(|| "No reminder list with that id; run reminders.lists".into());
    }
    if let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) {
        return lists
            .iter()
            .find(|list| list.title.trim().eq_ignore_ascii_case(name))
            .map(Some)
            .ok_or_else(|| format!("No reminder list named {name:?}; run reminders.lists"));
    }
    Ok(None)
}

/// The list named `name`, made when there is none.
pub(crate) fn ensure_list(
    backend: &dyn RemindersBackend,
    name: &str,
) -> Result<ReminderList, String> {
    let name = clean_line(name, 120);
    if name.is_empty() {
        return Err("A list needs a name".into());
    }
    let lists = backend.lists()?;
    if let Some(found) = lists
        .iter()
        .find(|list| list.title.trim().eq_ignore_ascii_case(&name))
    {
        return Ok(found.clone());
    }
    backend.create_list(&name)
}

/// The list new reminders go to when none is named.
pub(crate) fn default_list(lists: &[ReminderList]) -> Result<&ReminderList, String> {
    lists
        .iter()
        .find(|list| list.is_default)
        .or_else(|| lists.first())
        .ok_or_else(|| "There is no Apple Reminders list to add to yet.".into())
}

/// One line, trimmed and capped.
pub(crate) fn clean_line(text: &str, max: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect()
}

/// A link a reminder may carry: http(s) only, or Irgatos' own marker.
pub(crate) fn clean_url(url: &str) -> Result<Option<String>, String> {
    let url = url.trim();
    if url.is_empty() {
        return Ok(None);
    }
    let parsed = url::Url::parse(url).map_err(|_| format!("Not a link: {url}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("A reminder link must start with http:// or https://".into());
    }
    Ok(Some(url.to_string()))
}

// --------------------------------------------------------------- commands --

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusView {
    status: AuthStatus,
    message: &'static str,
    settings: store::Settings,
    last_sync_at: Option<i64>,
    last_sync_error: Option<String>,
}

/// A reminder as the Reminders view shows it: where it came from in Irgatos.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderView {
    #[serde(flatten)]
    item: ReminderItem,
    link: Option<store::LinkView>,
}

fn status_view(app: &AppHandle) -> Result<StatusView, String> {
    let state = store::snapshot(app)?;
    let status = backend().status();
    Ok(StatusView {
        status,
        message: status.message(),
        settings: state.settings,
        last_sync_at: state.last_sync_at,
        last_sync_error: state.last_sync_error,
    })
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn apple_reminders_status(app: AppHandle) -> Result<StatusView, String> {
    blocking(move || status_view(&app)).await
}

/// Asks macOS for access, then turns the integration on and makes the
/// capture and mirror lists, so Siri can file into "Irgatos" right away.
#[tauri::command]
pub async fn apple_reminders_request_access(app: AppHandle) -> Result<StatusView, String> {
    blocking(move || {
        let status = backend().request_access()?;
        if status == AuthStatus::FullAccess {
            sync::connect(&app)?;
        }
        status_view(&app)
    })
    .await
}

#[tauri::command]
pub fn apple_reminders_open_settings() -> Result<(), String> {
    open::that(PRIVACY_SETTINGS_URL).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn apple_reminders_lists() -> Result<Vec<ReminderList>, String> {
    blocking(move || lists_with_counts(backend())).await
}

#[tauri::command]
pub async fn apple_reminders_create_list(
    app: AppHandle,
    title: String,
) -> Result<ReminderList, String> {
    blocking(move || {
        require_access(backend())?;
        let list = ensure_list(backend(), &title)?;
        let _ = app.emit(CHANGED, ());
        Ok(list)
    })
    .await
}

#[tauri::command]
pub async fn apple_reminders_list(
    app: AppHandle,
    filter: Filter,
    list_id: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<ReminderView>, String> {
    blocking(move || {
        let state = store::snapshot(&app)?;
        let linked = state.linked_ids();
        let items = self::query(
            backend(),
            &Query {
                filter,
                list_id,
                text: query,
                limit: limit.unwrap_or(300),
            },
            now_millis(),
            &linked,
        )?;
        Ok(items
            .into_iter()
            .map(|item| ReminderView {
                link: state.link_for(&item.id),
                item,
            })
            .collect())
    })
    .await
}

/// The fields the view and agents send for a new or changed reminder.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReminderInput {
    pub title: Option<String>,
    pub list_id: Option<String>,
    pub list_name: Option<String>,
    pub notes: Option<String>,
    pub due_at: Option<i64>,
    pub clear_due: Option<bool>,
    pub all_day: Option<bool>,
    pub priority: Option<String>,
    pub url: Option<String>,
    pub completed: Option<bool>,
}

/// Everything bound for iCloud is scrubbed of saved secret values first.
fn scrub_input(app: &AppHandle, input: ReminderInput) -> ReminderInput {
    let Ok(mut value) = serde_json::to_value(&input) else {
        return input;
    };
    crate::secrets::scrub_saved(app, &mut value);
    serde_json::from_value(value).unwrap_or(input)
}

#[tauri::command]
pub async fn apple_reminders_create(
    app: AppHandle,
    input: ReminderInput,
) -> Result<ReminderItem, String> {
    blocking(move || {
        let input = scrub_input(&app, input);
        let item = sync::create_remembered(&app, || {
            let item = agent::create(backend(), &input)?;
            Ok((item.clone(), Some(item)))
        })?;
        let _ = app.emit(CHANGED, ());
        Ok(item)
    })
    .await
}

#[tauri::command]
pub async fn apple_reminders_update(
    app: AppHandle,
    id: String,
    input: ReminderInput,
) -> Result<ReminderItem, String> {
    blocking(move || {
        let input = scrub_input(&app, input);
        let item = agent::update(backend(), &id, &input)?;
        nudge();
        let _ = app.emit(CHANGED, ());
        Ok(item)
    })
    .await
}

#[tauri::command]
pub async fn apple_reminders_delete(app: AppHandle, id: String) -> Result<(), String> {
    blocking(move || {
        require_access(backend())?;
        backend().delete(&id)?;
        nudge();
        let _ = app.emit(CHANGED, ());
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn apple_reminders_save_settings(
    app: AppHandle,
    settings: store::Settings,
) -> Result<StatusView, String> {
    blocking(move || {
        sync::save_settings(&app, settings)?;
        nudge();
        status_view(&app)
    })
    .await
}

/// Runs one sync pass now and answers with what it did.
#[tauri::command]
pub async fn apple_reminders_sync_now(app: AppHandle) -> Result<sync::SyncReport, String> {
    blocking(move || sync::sync_now(&app)).await
}

/// "Send to Board" / "Hand to Asistan": files one reminder like a Siri
/// capture, linked so completing either side completes the other.
#[tauri::command]
pub async fn apple_reminders_route(
    app: AppHandle,
    id: String,
    target: store::InboxTarget,
    irgat_id: Option<String>,
) -> Result<store::LinkView, String> {
    blocking(move || sync::route_one(&app, &id, target, irgat_id.as_deref())).await
}
