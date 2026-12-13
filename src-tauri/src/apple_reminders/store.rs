//! `<app data>/apple-reminders.json`: the integration's settings and the
//! links that keep capture and mirroring from ever filing or creating the
//! same thing twice, across polls and restarts.
//!
//! Written atomically (temp file + rename, last good copy kept). Every field
//! has a default, so an older or partial file still loads; a broken one is
//! moved aside and the last good copy restored.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Deserializer, Serialize};
use tauri::{AppHandle, Manager, Runtime};

pub(super) const FILE: &str = "apple-reminders.json";
pub(super) const VERSION: u32 = 1;
/// Closed inbox links kept so a reopened reminder is never filed again;
/// past this many the oldest go.
pub(super) const MAX_CLOSED_INBOX_LINKS: usize = 2_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InboxTarget {
    /// A card on the Board, where the user follows all work.
    #[default]
    Kanban,
    /// A task in Asistan's ledger, which it sees on its next turn.
    Asistan,
    Both,
}

impl InboxTarget {
    pub fn card(self) -> bool {
        matches!(self, Self::Kanban | Self::Both)
    }

    pub fn task(self) -> bool {
        matches!(self, Self::Asistan | Self::Both)
    }
}

/// An unknown target (a newer build's) reads as the default, never as a
/// broken file.
fn lenient_target<'de, D: Deserializer<'de>>(deserializer: D) -> Result<InboxTarget, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Turned on when the user connects; the sync does nothing until then.
    pub enabled: bool,
    /// The list watched for what the user captures with Siri or on iPhone.
    pub inbox_list_name: String,
    pub inbox_enabled: bool,
    #[serde(deserialize_with = "lenient_target")]
    pub inbox_target: InboxTarget,
    pub mirror_session_reminders: bool,
    pub mirror_attention_items: bool,
    pub mirror_list_name: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            inbox_list_name: "Irgatos".into(),
            inbox_enabled: true,
            inbox_target: InboxTarget::Kanban,
            mirror_session_reminders: true,
            mirror_attention_items: true,
            mirror_list_name: "Irgatos".into(),
        }
    }
}

impl Settings {
    /// Names trimmed and never empty.
    pub fn normalized(mut self) -> Self {
        let defaults = Self::default();
        self.inbox_list_name = super::clean_line(&self.inbox_list_name, 120);
        if self.inbox_list_name.is_empty() {
            self.inbox_list_name = defaults.inbox_list_name;
        }
        self.mirror_list_name = super::clean_line(&self.mirror_list_name, 120);
        if self.mirror_list_name.is_empty() {
            self.mirror_list_name = defaults.mirror_list_name;
        }
        self
    }
}

/// A reminder captured from the inbox list, or filed from the view.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InboxLink {
    pub external_id: Option<String>,
    pub title: String,
    pub card_id: Option<String>,
    pub irgat_id: Option<String>,
    pub task_id: Option<String>,
    pub created_at: i64,
    /// Done on one side and carried over, or made by Irgatos itself: never
    /// filed or completed again.
    pub closed: bool,
}

/// A chat reminder mirrored into Apple Reminders; keyed by session id.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionLink {
    pub reminder_id: String,
    pub external_id: Option<String>,
    /// The time it mirrors, so a rescheduled chat reminder is not cleared by
    /// the old one being completed.
    pub due_at: i64,
    pub title: String,
}

/// An item waiting for the user, mirrored; keyed by its stable key.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AttentionLink {
    pub reminder_id: String,
    pub external_id: Option<String>,
    pub title: String,
    pub session_id: Option<String>,
    pub irgat_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub version: u32,
    #[serde(flatten)]
    pub settings: Settings,
    /// By reminder id.
    pub inbox_links: BTreeMap<String, InboxLink>,
    /// By session id.
    pub session_reminder_links: BTreeMap<String, SessionLink>,
    /// By attention key (`task:<irgat>:<task>`).
    pub attention_links: BTreeMap<String, AttentionLink>,
    pub last_sync_at: Option<i64>,
    pub last_sync_error: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            version: VERSION,
            settings: Settings::default(),
            inbox_links: BTreeMap::new(),
            session_reminder_links: BTreeMap::new(),
            attention_links: BTreeMap::new(),
            last_sync_at: None,
            last_sync_error: None,
        }
    }
}

/// Where a reminder came from in Irgatos, for the view's "Open chat" and
/// "From Irgatos".
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkView {
    pub kind: &'static str,
    pub session_id: Option<String>,
    pub card_id: Option<String>,
    pub irgat_id: Option<String>,
    pub task_id: Option<String>,
}

impl State {
    /// Reminders Irgatos made as mirrors.
    pub fn mirrored_ids(&self) -> HashSet<String> {
        self.session_reminder_links
            .values()
            .map(|link| link.reminder_id.clone())
            .chain(
                self.attention_links
                    .values()
                    .map(|link| link.reminder_id.clone()),
            )
            .collect()
    }

    /// Mirrors plus reminders filed to the Board or an Irgat: "From Irgatos".
    pub fn linked_ids(&self) -> HashSet<String> {
        let mut ids = self.mirrored_ids();
        ids.extend(
            self.inbox_links
                .iter()
                .filter(|(_, link)| link.card_id.is_some() || link.task_id.is_some())
                .map(|(id, _)| id.clone()),
        );
        ids
    }

    pub fn link_for(&self, reminder_id: &str) -> Option<LinkView> {
        if let Some((session, _)) = self
            .session_reminder_links
            .iter()
            .find(|(_, link)| link.reminder_id == reminder_id)
        {
            return Some(LinkView {
                kind: "session",
                session_id: Some(session.clone()),
                card_id: None,
                irgat_id: None,
                task_id: None,
            });
        }
        if let Some(link) = self
            .attention_links
            .values()
            .find(|link| link.reminder_id == reminder_id)
        {
            return Some(LinkView {
                kind: "attention",
                session_id: link.session_id.clone(),
                card_id: None,
                irgat_id: Some(link.irgat_id.clone()),
                task_id: None,
            });
        }
        self.inbox_links
            .get(reminder_id)
            .filter(|link| link.card_id.is_some() || link.task_id.is_some())
            .map(|link| LinkView {
                kind: "inbox",
                session_id: None,
                card_id: link.card_id.clone(),
                irgat_id: link.irgat_id.clone(),
                task_id: link.task_id.clone(),
            })
    }

    /// Past the cap the oldest closed inbox links go; open ones always stay.
    pub fn prune(&mut self) {
        let mut closed: Vec<(i64, String)> = self
            .inbox_links
            .iter()
            .filter(|(_, link)| link.closed)
            .map(|(id, link)| (link.created_at, id.clone()))
            .collect();
        let excess = closed.len().saturating_sub(MAX_CLOSED_INBOX_LINKS);
        closed.sort();
        for (_, id) in closed.into_iter().take(excess) {
            self.inbox_links.remove(&id);
        }
    }
}

/// The loaded state and the file it came from.
static STATE: Mutex<Option<(PathBuf, State)>> = Mutex::new(None);

fn path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(FILE))
        .map_err(|error| error.to_string())
}

/// Reads the file; a missing or unreadable one starts fresh.
pub(super) fn load(path: &Path) -> State {
    let mut state = crate::state_file::read_json_or_recover::<State>(path)
        .ok()
        .and_then(|(state, _)| state)
        .unwrap_or_default();
    state.settings = state.settings.normalized();
    state.version = VERSION;
    state
}

pub(super) fn save_to(path: &Path, state: &State) -> Result<(), String> {
    crate::state_file::write_json_atomic(path, state, true)
}

/// A copy of the current state.
pub(super) fn snapshot<R: Runtime>(app: &AppHandle<R>) -> Result<State, String> {
    let path = path(app)?;
    let mut slot = STATE.lock().unwrap_or_else(|error| error.into_inner());
    if slot.as_ref().is_none_or(|(loaded, _)| loaded != &path) {
        *slot = Some((path.clone(), load(&path)));
    }
    Ok(slot
        .as_ref()
        .map(|(_, state)| state.clone())
        .unwrap_or_default())
}

/// Saves `state` to disk first, then makes it current.
pub(super) fn save<R: Runtime>(app: &AppHandle<R>, state: &State) -> Result<(), String> {
    let path = path(app)?;
    let mut slot = STATE.lock().unwrap_or_else(|error| error.into_inner());
    save_to(&path, state)?;
    *slot = Some((path, state.clone()));
    Ok(())
}
