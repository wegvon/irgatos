//! Which projects and app areas each Irgat's sessions may reach.
//!
//! The page syncs every Irgat's policy and the sessions it owns; Rust checks
//! it on every app action an agent sends, whatever its prompt says. A session
//! with no entry is a normal project chat and keeps working as before. A
//! session an Irgat's chat started (`app-<session>-<request>`) inherits its
//! parent's scope, so spawning a chat never widens what an Irgat can reach.
//!
//! Stored in `<app data>/irgat-scopes.json`, written atomically. Past
//! `MAX_SESSIONS` the least recently bound sessions go, never by id order.
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

const SCOPES_FILE: &str = "irgat-scopes.json";
/// Sessions the file keeps; the least recently bound go first.
const MAX_SESSIONS: usize = 2_000;
const MAX_ID_CHARS: usize = 512;
const MAX_PROJECTS: usize = 200;

pub const NO_PROJECT_ACCESS: &str =
    "You do not have access to that project. Use app projects.list and projects.requestAccess.";
pub const NO_FEED_ACCESS: &str = "This Irgat does not have Feed access. The user can turn on Feed under App access in its Settings, or make it the Feed's collector.";
pub const NO_TOOLS_ACCESS: &str =
    "This Irgat does not have access to the server and account tools. The user can turn on Server and account tools under App access in its Settings, or hand the job to Asistan.";
pub const NO_REMINDERS_ACCESS: &str = "This Irgat does not have Apple Reminders access. The user can turn on Apple Reminders under App access in its Settings, or hand the job to Asistan.";

/// What one session may reach, as it is enforced now.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionIrgatScope {
    pub irgat_id: String,
    /// True ONLY for the user's Chief/Main Assistant (Asistan) which coordinates all projects.
    pub is_chief: bool,
    /// Normalized absolute/remote project paths this Irgat is allowed to access.
    pub projects: Vec<String>,
    /// Whether this Irgat may call tools.*/servers.* (Coolify, Cloudflare, Stripe, SSH health, etc.).
    pub allow_tools: bool,
    /// Whether this Irgat may call feed.* actions (chief or configured feed collector).
    pub allow_feed: bool,
    /// Whether this Irgat may call reminders.* (Apple Reminders); the chief always may.
    pub allow_reminders: bool,
    /// Its own `<app data>/irgats/<id>/workspace`, normalized; empty if unknown.
    pub own_workspace: String,
    /// Which Vault secrets it may use; unset follows `allow_tools`.
    #[serde(deserialize_with = "lenient_secret_access")]
    pub secret_access: Option<SecretAccess>,
    /// Whether it may fill the user's 1Password logins; unset follows `allow_tools`.
    pub allow_one_password: Option<bool>,
    /// A Team Portal staff chat. Sticky: once set, no later bind or sync
    /// clears it, so a staff chat never regains Boss's reach.
    pub staff: Option<StaffLimit>,
    pub updated_at_ms: u64,
}

/// What a staff member's chat is held to, whatever its Irgat may do.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StaffLimit {
    pub member_id: String,
    /// `read_only` access: nothing that changes anything.
    pub read_only: bool,
}

pub const STAFF_REFUSED: &str = "This chat belongs to a staff member through the Team Portal. That action needs Boss; tell the staff member to ask Boss.";

/// Read actions a read-only staff chat may still call.
const STAFF_READ_SUFFIXES: [&str; 14] = [
    "list",
    "lists",
    "read",
    "search",
    "boards",
    "state",
    "find",
    "screenshot",
    "tabs",
    "check",
    "health",
    "abilities",
    "interests",
    "accounts",
];

/// Areas no staff chat may touch: the Vault, Boss's mail and chats, the
/// Mac itself, other Irgats, backups and the Irgat's own soul and rules.
const STAFF_BLOCKED_PREFIXES: [&str; 14] = [
    "secrets.",
    "mail.",
    "sessions.",
    "claude.",
    "computer.",
    "backups.",
    "folders.",
    "widgets.",
    "habits.",
    // Boss's signed-in browser: webmail, banks and admin pages.
    "browser.",
    // The task ledger; only `tasks.list` reads it.
    "tasks.",
    // Boss's servers and accounts (Coolify, Cloudflare, Stripe, SSH).
    "tools.",
    "servers.",
    // The Irgat's private memory.
    "memory.",
];
const STAFF_BLOCKED: [&str; 10] = [
    "soul.read",
    "soul.update",
    "state.read",
    "state.update",
    "state.patch",
    "playbook.update",
    "irgats.send",
    "irgats.propose",
    "irgats.suggest",
    "projects.requestAccess",
];

impl StaffLimit {
    /// Why a staff chat may not run `action` in `namespace`, if it may not.
    pub fn refusal(&self, namespace: &str, action: &str) -> Option<&'static str> {
        if namespace != "app" {
            return Some(STAFF_REFUSED);
        }
        let blocked = action != "tasks.list"
            && (STAFF_BLOCKED.contains(&action)
                || STAFF_BLOCKED_PREFIXES.iter().any(|p| action.starts_with(p)));
        let writes = self.read_only
            && action != "code.search"
            && !action
                .rsplit_once('.')
                .is_some_and(|(_, verb)| STAFF_READ_SUFFIXES.contains(&verb));
        (blocked || writes).then_some(STAFF_REFUSED)
    }
}

/// Vault access set in an Irgat's Settings: `"all"`, `"none"`, or the names
/// of the secrets it may use (without case).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SecretAccess {
    Mode(SecretAccessMode),
    Names(Vec<String>),
}

/// A value it cannot read fails closed (`"none"`) rather than failing the
/// whole sync, which would stop every Irgat turn, or opening the Vault.
/// Only an absent or null field keeps the old rule (`allow_tools`).
fn lenient_secret_access<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<SecretAccess>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    if value.is_null() {
        return Ok(None);
    }
    Ok(Some(
        serde_json::from_value(value).unwrap_or(SecretAccess::Mode(SecretAccessMode::None)),
    ))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SecretAccessMode {
    All,
    None,
}

/// One Irgat's policy; every session it owns follows it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IrgatScopePolicy {
    pub is_chief: bool,
    pub projects: Vec<String>,
    pub allow_tools: bool,
    pub allow_feed: bool,
    pub allow_reminders: bool,
    pub own_workspace: String,
    #[serde(deserialize_with = "lenient_secret_access")]
    pub secret_access: Option<SecretAccess>,
    pub allow_one_password: Option<bool>,
    /// The chats it owns as of the last sync. Resolved from here too, so a
    /// session entry that was evicted or never written still fails closed.
    pub session_ids: Vec<String>,
}

/// One Irgat as the page syncs it: its policy and the sessions it owns now.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IrgatScopeEntry {
    pub irgat_id: String,
    pub is_chief: bool,
    pub projects: Vec<String>,
    pub allow_tools: bool,
    pub allow_feed: bool,
    pub allow_reminders: bool,
    pub own_workspace: String,
    #[serde(deserialize_with = "lenient_secret_access")]
    pub secret_access: Option<SecretAccess>,
    pub allow_one_password: Option<bool>,
    pub session_ids: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Store {
    irgats: HashMap<String, IrgatScopePolicy>,
    sessions: HashMap<String, SessionIrgatScope>,
}

/// The loaded store and the file it came from.
static STATE: Mutex<Option<(PathBuf, Store)>> = Mutex::new(None);

impl SessionIrgatScope {
    /// Whether `path` is one of its projects or inside one, or inside its
    /// own workspace folder.
    pub fn allows_path(&self, path: &str) -> bool {
        let Some(path) = normalize_project(path) else {
            return false;
        };
        self.projects
            .iter()
            .chain((!self.own_workspace.is_empty()).then_some(&self.own_workspace))
            .any(|project| path_within(&path, project))
    }

    /// `tools.*` and `servers.*` reach every account and server the user has.
    pub fn require_tools(&self) -> Result<(), String> {
        if self.is_chief || self.allow_tools {
            Ok(())
        } else {
            Err(NO_TOOLS_ACCESS.into())
        }
    }

    /// Whether it may use the Vault secret `name`. Unset keeps the old rule:
    /// the chief and Irgats with the server and account tools see the whole
    /// Vault, others only what was saved in their own chat.
    pub fn allows_secret(&self, name: &str) -> bool {
        if self.is_chief {
            return true;
        }
        match &self.secret_access {
            None => self.allow_tools,
            Some(SecretAccess::Mode(SecretAccessMode::All)) => true,
            Some(SecretAccess::Mode(SecretAccessMode::None)) => false,
            Some(SecretAccess::Names(names)) => {
                let name = name.trim();
                !name.is_empty() && names.iter().any(|n| n.trim().eq_ignore_ascii_case(name))
            }
        }
    }

    /// Whether it may fill the user's 1Password logins; unset follows the
    /// server and account tools switch.
    pub fn allows_one_password(&self) -> bool {
        self.is_chief || self.allow_one_password.unwrap_or(self.allow_tools)
    }

    fn with_policy(mut self, policy: &IrgatScopePolicy) -> Self {
        self.is_chief = policy.is_chief;
        self.projects = policy.projects.clone();
        self.allow_tools = policy.allow_tools;
        self.allow_feed = policy.allow_feed;
        self.allow_reminders = policy.allow_reminders;
        self.secret_access = policy.secret_access.clone();
        self.allow_one_password = policy.allow_one_password;
        if !policy.own_workspace.is_empty() {
            self.own_workspace = policy.own_workspace.clone();
        }
        self
    }

    /// A staff chat never runs as the chief, never opens the Vault or
    /// 1Password, and read-only reaches no tools, Feed or Reminders.
    fn staff_limited(mut self) -> Self {
        let Some(staff) = &self.staff else {
            return self;
        };
        self.is_chief = false;
        self.secret_access = Some(SecretAccess::Mode(SecretAccessMode::None));
        self.allow_one_password = Some(false);
        self.allow_tools = false;
        if staff.read_only {
            self.allow_feed = false;
            self.allow_reminders = false;
        }
        self
    }

    fn normalized(mut self) -> Self {
        self.irgat_id = self.irgat_id.trim().chars().take(MAX_ID_CHARS).collect();
        self.projects = normalize_projects(&self.projects);
        self.own_workspace = normalize_project(&self.own_workspace).unwrap_or_default();
        self
    }
}

impl IrgatScopePolicy {
    fn normalized(mut self) -> Self {
        self.projects = normalize_projects(&self.projects);
        self.own_workspace = normalize_project(&self.own_workspace).unwrap_or_default();
        self
    }
}

/// A project path in the one form scopes compare: `~` expanded, `.` and `..`
/// resolved, no trailing slash. None for an empty one.
pub fn normalize_project(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let expanded = if trimmed == "~" || trimmed.starts_with("~/") {
        let home = std::env::var("HOME").unwrap_or_default();
        format!("{}{}", home.trim_end_matches('/'), &trimmed[1..])
    } else {
        trimmed.to_string()
    };
    if !expanded.starts_with('/') {
        // A remote project (`host:/path`, `ssh://…`) is compared as written.
        let kept = expanded.trim_end_matches('/');
        return (!kept.is_empty()).then(|| kept.to_string());
    }
    let mut parts: Vec<String> = Vec::new();
    for component in Path::new(&expanded).components() {
        match component {
            Component::ParentDir => {
                parts.pop();
            }
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            _ => {}
        }
    }
    Some(format!("/{}", parts.join("/")))
}

fn normalize_projects(projects: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for project in projects.iter().take(MAX_PROJECTS) {
        if let Some(path) = normalize_project(project) {
            if !out.iter().any(|known| known.eq_ignore_ascii_case(&path)) {
                out.push(path);
            }
        }
    }
    out
}

/// `path` is `root` or inside it, or in its `<root>-worktrees` folder (as
/// `worktrees.rs` names it). Without case: macOS folders are
/// case-insensitive, so `/Code/App` and `/code/app` are one project.
fn path_within(path: &str, root: &str) -> bool {
    if root.is_empty() || root == "/" {
        return false;
    }
    let path = path.to_lowercase();
    let root = root.to_lowercase();
    let worktrees = format!("{root}-worktrees");
    [&root, &worktrees]
        .iter()
        .any(|base| path == **base || path.starts_with(&format!("{base}/")))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// The chat that started `id` (`app-<parent>-<request>`, nested up to 8 deep
/// as `app-app-...`): the nearest generation that has a match, and there the
/// longest parent, so a parent id that contains dashes is never cut short and
/// an evicted middle generation still reaches the chat above it. Mail access
/// and the page (`irgatThatStarted`) resolve the same way.
pub(crate) fn started_by<'a, I: Iterator<Item = &'a str>>(
    id: &str,
    parents: impl Fn() -> I,
) -> Option<&'a str> {
    let mut cursor = id;
    for _ in 0..8 {
        let rest = cursor.strip_prefix("app-")?;
        let parent = parents()
            .filter(|parent| {
                rest.len() > parent.len()
                    && rest.starts_with(parent)
                    && rest[parent.len()..].starts_with('-')
            })
            .max_by_key(|parent| parent.len());
        if parent.is_some() {
            return parent;
        }
        cursor = rest;
    }
    None
}

/// The thread a provider child (`<session>#<n>`) belongs to.
fn owning_session(session_id: &str) -> &str {
    session_id
        .split_once('#')
        .map_or(session_id, |(session, _)| session)
}

impl Store {
    /// The scope `session_id` runs under: its own entry, or the one of the
    /// chat that started it, with its Irgat's current policy on top.
    fn resolve(&self, session_id: &str) -> Option<SessionIrgatScope> {
        self.resolve_unlimited(session_id)
            .map(SessionIrgatScope::staff_limited)
    }

    fn resolve_unlimited(&self, session_id: &str) -> Option<SessionIrgatScope> {
        let id = owning_session(session_id.trim());
        if let Some(scope) = self.sessions.get(id) {
            return Some(self.current(scope.clone()));
        }
        if let Some(scope) = self.owned_by_roster(id) {
            return Some(scope);
        }
        let parent = started_by(id, || {
            self.sessions.keys().map(String::as_str).chain(
                self.irgats
                    .values()
                    .flat_map(|policy| policy.session_ids.iter().map(String::as_str)),
            )
        })?;
        match self.sessions.get(parent) {
            Some(scope) => Some(self.current(scope.clone())),
            None => self.owned_by_roster(parent),
        }
    }

    /// A stored scope with its Irgat's current policy on top.
    fn current(&self, scope: SessionIrgatScope) -> SessionIrgatScope {
        match self.irgats.get(&scope.irgat_id) {
            Some(policy) => scope.with_policy(policy),
            None => scope,
        }
    }

    /// The scope of a chat the last sync listed under an Irgat.
    fn owned_by_roster(&self, id: &str) -> Option<SessionIrgatScope> {
        let (irgat_id, policy) = self
            .irgats
            .iter()
            .find(|(_, policy)| policy.session_ids.iter().any(|owned| owned == id))?;
        Some(
            SessionIrgatScope {
                irgat_id: irgat_id.clone(),
                ..Default::default()
            }
            .with_policy(policy),
        )
    }

    fn set_session(&mut self, session_id: &str, scope: SessionIrgatScope, now: u64) {
        let id = session_id.trim();
        if id.is_empty() || id.len() > MAX_ID_CHARS {
            return;
        }
        let mut scope = scope.normalized();
        if scope.irgat_id.is_empty() {
            return;
        }
        if let Some(policy) = self.irgats.get(&scope.irgat_id) {
            scope = scope.with_policy(policy);
        }
        if scope.staff.is_none() {
            scope.staff = self.sessions.get(id).and_then(|old| old.staff.clone());
        }
        scope.updated_at_ms = now;
        self.sessions.insert(id.to_string(), scope);
        self.evict();
    }

    /// The roster as the page has it now. Irgats it no longer lists lose
    /// their policy; their sessions keep the scope they last had, so a
    /// leftover session never gains access.
    fn sync(&mut self, entries: Vec<IrgatScopeEntry>, now: u64) {
        let mut irgats = HashMap::new();
        let mut owned: Vec<(String, String)> = Vec::new();
        for entry in entries {
            let irgat_id = entry.irgat_id.trim().to_string();
            if irgat_id.is_empty() || irgat_id.len() > MAX_ID_CHARS {
                continue;
            }
            let session_ids: Vec<String> = entry
                .session_ids
                .iter()
                .map(|session| session.trim().to_string())
                .filter(|session| !session.is_empty() && session.len() <= MAX_ID_CHARS)
                .collect();
            let policy = IrgatScopePolicy {
                is_chief: entry.is_chief,
                projects: entry.projects,
                allow_tools: entry.allow_tools,
                allow_feed: entry.allow_feed,
                allow_reminders: entry.allow_reminders,
                own_workspace: entry.own_workspace,
                secret_access: entry.secret_access,
                allow_one_password: entry.allow_one_password,
                session_ids: session_ids.clone(),
            }
            .normalized();
            owned.extend(
                session_ids
                    .into_iter()
                    .map(|session| (session, irgat_id.clone())),
            );
            irgats.insert(irgat_id, policy);
        }
        self.irgats = irgats;
        for scope in self.sessions.values_mut() {
            if let Some(policy) = self.irgats.get(&scope.irgat_id) {
                *scope = scope.clone().with_policy(policy);
            }
        }
        for (session, irgat_id) in owned {
            let scope = SessionIrgatScope {
                irgat_id,
                ..Default::default()
            };
            self.set_session(&session, scope, now);
        }
    }

    fn remove_session(&mut self, session_id: &str) -> bool {
        self.sessions.remove(session_id.trim()).is_some()
    }

    /// Past the cap the sessions bound longest ago go; never a chat the
    /// roster owns, which resolves from its Irgat's policy in any case.
    fn evict(&mut self) {
        if self.sessions.len() <= MAX_SESSIONS {
            return;
        }
        let mut by_age: Vec<(u64, String)> = self
            .sessions
            .iter()
            .filter(|(id, _)| self.owned_by_roster(id).is_none())
            .map(|(id, scope)| (scope.updated_at_ms, id.clone()))
            .collect();
        by_age.sort();
        let excess = (self.sessions.len() - MAX_SESSIONS).min(by_age.len());
        for (_, id) in by_age.into_iter().take(excess) {
            self.sessions.remove(&id);
        }
    }
}

fn scopes_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(SCOPES_FILE))
}

/// An unreadable file is moved aside and the last good copy restored; when
/// nothing can be read every session starts as a normal chat again.
fn load(path: &Path) -> Store {
    crate::state_file::read_json_or_recover::<Store>(path)
        .ok()
        .and_then(|(store, _)| store)
        .unwrap_or_default()
}

/// Runs `work` on the loaded store, saving it when `work` says it changed.
fn with_store<R: Runtime, T>(
    app: &AppHandle<R>,
    work: impl FnOnce(&mut Store) -> (T, bool),
) -> Result<T, String> {
    let path = scopes_path(app).ok_or("The app data folder is unavailable")?;
    let mut state = STATE.lock().unwrap_or_else(|error| error.into_inner());
    if state.as_ref().is_none_or(|(loaded, _)| loaded != &path) {
        *state = Some((path.clone(), load(&path)));
    }
    let (_, store) = state.as_mut().expect("store loaded above");
    let (result, changed) = work(store);
    if changed {
        crate::state_file::write_json_atomic(&path, store, false)?;
    }
    Ok(result)
}

/// The scope a session runs under. None for a normal project chat, which
/// keeps everything it could do before Irgats had a scope.
pub fn scope_for_session<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
) -> Option<SessionIrgatScope> {
    with_store(app, |store| (store.resolve(session_id), false))
        .ok()
        .flatten()
}

/// The scope to enforce: None for a normal chat and for the chief, which
/// coordinates every project.
pub fn restricted_scope<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
) -> Option<SessionIrgatScope> {
    scope_for_session(app, session_id).filter(|scope| !scope.is_chief)
}

/// The user's Asistan, as the page last synced the roster.
pub fn chief_irgat_id<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    with_store(app, |store| {
        let mut chiefs: Vec<&String> = store
            .irgats
            .iter()
            .filter(|(_, policy)| policy.is_chief)
            .map(|(id, _)| id)
            .collect();
        chiefs.sort();
        (chiefs.first().map(|id| id.to_string()), false)
    })
    .ok()
    .flatten()
}

/// Refuses what a Team Portal staff chat (or a chat it started) may not do.
pub fn staff_gate<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    namespace: &str,
    action: &str,
) -> Result<(), String> {
    match scope_for_session(app, session_id).and_then(|scope| scope.staff) {
        Some(staff) => staff
            .refusal(namespace, action)
            .map_or(Ok(()), |error| Err(error.into())),
        None => Ok(()),
    }
}

/// Whether a session belongs to an Irgat, so a missing grant elsewhere must
/// fail closed rather than open.
pub fn is_irgat_session<R: Runtime>(app: &AppHandle<R>, session_id: &str) -> bool {
    scope_for_session(app, session_id).is_some()
}

/// Every Irgat and the sessions it owns, whenever the roster changes.
#[tauri::command]
pub async fn irgat_scope_sync(app: AppHandle, entries: Vec<IrgatScopeEntry>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_store(&app, |store| {
            store.sync(entries, now_ms());
            ((), true)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Binds one session (a habit run, a task, a group seat, a started chat)
/// right before its turn reaches the provider.
#[tauri::command]
pub async fn irgat_scope_set_session(
    app: AppHandle,
    session_id: String,
    scope: SessionIrgatScope,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_store(&app, |store| {
            store.set_session(&session_id, scope, now_ms());
            ((), true)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Forgets a session that is gone, so the file never grows without end.
#[tauri::command]
pub async fn irgat_scope_remove_session(app: AppHandle, session_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_store(&app, |store| {
            let removed = store.remove_session(&session_id);
            ((), removed)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, projects: &[&str], sessions: &[&str]) -> IrgatScopeEntry {
        IrgatScopeEntry {
            irgat_id: id.into(),
            projects: projects.iter().map(|p| p.to_string()).collect(),
            session_ids: sessions.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    fn staff_bind(store: &mut Store, id: &str, read_only: bool) {
        store.set_session(
            id,
            SessionIrgatScope {
                irgat_id: "chief".into(),
                staff: Some(StaffLimit {
                    member_id: "m1".into(),
                    read_only,
                }),
                ..Default::default()
            },
            2,
        );
    }

    #[test]
    fn a_staff_chat_stays_staff_and_never_opens_the_vault() {
        let mut store = Store::default();
        let mut chief = entry("chief", &[], &["staff-1"]);
        chief.is_chief = true;
        chief.allow_tools = true;
        store.sync(vec![chief.clone()], 1);
        staff_bind(&mut store, "staff-1", false);
        // A later bind before a turn and a roster sync both keep the limit.
        store.set_session(
            "staff-1",
            SessionIrgatScope {
                irgat_id: "chief".into(),
                ..Default::default()
            },
            3,
        );
        store.sync(vec![chief], 4);
        let scope = store.resolve("staff-1").unwrap();
        assert!(!scope.is_chief);
        assert!(!scope.allows_secret("STRIPE_KEY"));
        assert!(!scope.allows_one_password());
        assert!(!scope.allow_tools);
        // A chat it started inherits the limit.
        assert!(store.resolve("app-staff-1-r1").unwrap().staff.is_some());
    }

    #[test]
    fn read_only_staff_reach_no_tools() {
        let mut store = Store::default();
        let mut ops = entry("chief", &[], &["staff-2"]);
        ops.allow_tools = true;
        ops.allow_feed = true;
        store.sync(vec![ops], 1);
        staff_bind(&mut store, "staff-2", true);
        let scope = store.resolve("staff-2").unwrap();
        assert!(!scope.allow_tools && !scope.allow_feed && !scope.allow_reminders);
    }

    #[test]
    fn staff_refusals_follow_access_level() {
        let standard = StaffLimit {
            member_id: "m".into(),
            read_only: false,
        };
        let read_only = StaffLimit {
            read_only: true,
            ..standard.clone()
        };
        for action in [
            "secrets.list",
            "mail.read",
            "sessions.read",
            "playbook.update",
            "soul.update",
            "habits.add",
            "memory.add",
            "irgats.send",
            "tasks.add",
            "tasks.done",
            "tasks.cancel",
            "browser.read",
            "browser.screenshot",
            "browser.click",
            "tools.run",
            "tools.list",
            "servers.health",
            "memory.read",
            "memory.search",
            "state.read",
            "soul.read",
        ] {
            assert!(standard.refusal("app", action).is_some(), "{action}");
        }
        assert!(standard.refusal("control", "sessions.list").is_some());
        for action in ["notes.write", "kanban.add", "playbook.read"] {
            assert!(standard.refusal("app", action).is_none(), "{action}");
        }
        for action in ["notes.write", "kanban.add", "tools.run", "browser.click"] {
            assert!(read_only.refusal("app", action).is_some(), "{action}");
        }
        for action in [
            "notes.read",
            "kanban.list",
            "code.search",
            "playbook.read",
            "tasks.list",
        ] {
            assert!(read_only.refusal("app", action).is_none(), "{action}");
        }
    }

    #[test]
    fn a_normal_chat_has_no_scope() {
        let mut store = Store::default();
        store.sync(vec![entry("a", &["/code/app"], &["s1"])], 1);
        assert!(store.resolve("plain-chat").is_none());
        assert!(store.resolve("app-plain-chat-1").is_none());
    }

    #[test]
    fn sessions_follow_their_irgats_current_policy() {
        let mut store = Store::default();
        store.sync(vec![entry("a", &["/code/app/"], &["s1"])], 1);
        store.set_session(
            "habit-run",
            SessionIrgatScope {
                irgat_id: "a".into(),
                ..Default::default()
            },
            2,
        );
        let scope = store.resolve("habit-run").unwrap();
        assert_eq!(scope.projects, vec!["/code/app"]);
        store.sync(vec![entry("a", &["/code/other"], &["s1"])], 3);
        assert_eq!(
            store.resolve("habit-run").unwrap().projects,
            vec!["/code/other"]
        );
        assert_eq!(store.resolve("s1#2").unwrap().irgat_id, "a");
    }

    #[test]
    fn started_sessions_inherit_their_parent_scope() {
        let mut store = Store::default();
        store.sync(
            vec![
                entry("a", &["/code/a"], &["chat-1"]),
                entry("b", &["/code/b"], &["chat-1-x"]),
            ],
            1,
        );
        assert_eq!(store.resolve("app-chat-1-req9").unwrap().irgat_id, "a");
        // The longest parent wins, so `chat-1-x` is not read as `chat-1`.
        assert_eq!(store.resolve("app-chat-1-x-req9").unwrap().irgat_id, "b");
        assert!(store.resolve("app-chat-1").is_none());
    }

    #[test]
    fn nested_started_sessions_reach_the_root_chat() {
        let mut store = Store::default();
        store.sync(
            vec![
                entry("a", &["/code/a"], &["chat-1"]),
                entry("b", &["/code/b"], &["chat-1-x"]),
            ],
            1,
        );
        // The middle generation `app-chat-1-x-r1` was never bound.
        assert_eq!(
            store.resolve("app-app-chat-1-x-r1-r2").unwrap().irgat_id,
            "b"
        );
        assert_eq!(
            store.resolve("app-app-chat-1-r1-r2#3").unwrap().irgat_id,
            "a"
        );
        assert!(store.resolve("app-app-chat-1").is_none());
        assert!(store.resolve("app-app-plain-r1-r2").is_none());
    }

    #[test]
    fn a_removed_irgats_sessions_keep_their_last_scope() {
        let mut store = Store::default();
        store.sync(vec![entry("a", &["/code/a"], &["s1"])], 1);
        store.sync(Vec::new(), 2);
        let scope = store.resolve("s1").unwrap();
        assert_eq!(scope.projects, vec!["/code/a"]);
        assert!(!scope.is_chief);
    }

    #[test]
    fn eviction_drops_the_least_recently_bound_not_the_lowest_id() {
        let mut store = Store::default();
        for n in 0..MAX_SESSIONS {
            store.set_session(
                &format!("z-{n:05}"),
                SessionIrgatScope {
                    irgat_id: "x".into(),
                    ..Default::default()
                },
                10 + n as u64,
            );
        }
        // An old-looking id bound last stays; the oldest binding goes.
        store.set_session(
            "a-real-irgat",
            SessionIrgatScope {
                irgat_id: "x".into(),
                ..Default::default()
            },
            u64::MAX,
        );
        assert_eq!(store.sessions.len(), MAX_SESSIONS);
        assert!(store.sessions.contains_key("a-real-irgat"));
        assert!(!store.sessions.contains_key("z-00000"));
        assert!(store.sessions.contains_key("z-00001"));
    }

    #[test]
    fn a_roster_chat_without_an_entry_still_fails_closed() {
        let mut store = Store::default();
        store.sync(vec![entry("a", &["/code/a"], &["s1"])], 1);
        // Lost to eviction or never written: the roster still knows it.
        store.sessions.clear();
        assert_eq!(store.resolve("s1").unwrap().projects, vec!["/code/a"]);
        assert_eq!(store.resolve("app-s1-req").unwrap().irgat_id, "a");
        for n in 0..MAX_SESSIONS + 5 {
            store.set_session(
                &format!("run-{n:05}"),
                SessionIrgatScope {
                    irgat_id: "a".into(),
                    ..Default::default()
                },
                10 + n as u64,
            );
        }
        store.sync(vec![entry("a", &["/code/a"], &["s1"])], u64::MAX);
        assert!(store.sessions.contains_key("s1"));
    }

    #[test]
    fn remove_forgets_a_session() {
        let mut store = Store::default();
        store.sync(vec![entry("a", &[], &["s1"])], 1);
        let run = SessionIrgatScope {
            irgat_id: "a".into(),
            ..Default::default()
        };
        store.set_session("habit-run", run, 2);
        assert!(store.remove_session("habit-run"));
        assert!(!store.remove_session("habit-run"));
        assert!(store.resolve("habit-run").is_none());
        // A chat the roster owns stays scoped through its Irgat.
        assert!(store.remove_session("s1"));
        assert!(store.resolve("s1").is_some());
    }

    #[test]
    fn an_irgats_own_workspace_is_inside_its_scope() {
        let mut store = Store::default();
        let mut a = entry("a", &["/code/a"], &["s1"]);
        a.own_workspace = "/data/irgats/a/workspace/".into();
        store.sync(vec![a], 1);
        let scope = store.resolve("app-s1-r1").unwrap();
        assert!(scope.allows_path("/data/irgats/a/workspace/notes.md"));
        assert!(scope.allows_path("/code/a/src"));
        assert!(!scope.allows_path("/data/irgats/b/workspace"));
        assert!(!SessionIrgatScope::default().allows_path("/data/irgats/a/workspace"));
    }

    #[test]
    fn paths_are_compared_inside_projects_only() {
        let scope = SessionIrgatScope {
            irgat_id: "a".into(),
            projects: normalize_projects(&["/Code/App/".into(), "host:/srv/site".into()]),
            ..Default::default()
        };
        assert!(scope.allows_path("/code/app"));
        assert!(scope.allows_path("/Code/App/src/main.rs"));
        assert!(!scope.allows_path("/Code/AppOther"));
        assert!(!scope.allows_path("/Code/App/../Other"));
        assert!(scope.allows_path("host:/srv/site/"));
        assert!(!scope.allows_path(""));
        let root = SessionIrgatScope {
            projects: vec!["/".into()],
            ..Default::default()
        };
        assert!(!root.allows_path("/etc"));
    }

    #[test]
    fn reminders_access_follows_the_irgats_current_policy() {
        let mut store = Store::default();
        let mut shop = entry("shop", &["/code/shop"], &["s1"]);
        store.sync(vec![shop.clone()], 1);
        store.set_session(
            "habit-run",
            SessionIrgatScope {
                irgat_id: "shop".into(),
                allow_reminders: true,
                ..Default::default()
            },
            2,
        );
        // The page's policy wins over what a bound session once claimed.
        assert!(!store.resolve("habit-run").unwrap().allow_reminders);
        shop.allow_reminders = true;
        store.sync(vec![shop], 3);
        assert!(store.resolve("habit-run").unwrap().allow_reminders);
        assert!(store.resolve("app-s1-r1").unwrap().allow_reminders);
        // A file from before the switch existed reads as off.
        let old: SessionIrgatScope =
            serde_json::from_str(r#"{"irgatId":"a","allowFeed":true}"#).unwrap();
        assert!(!old.allow_reminders);
    }

    #[test]
    fn a_projects_worktrees_folder_is_inside_it() {
        let scope = SessionIrgatScope {
            irgat_id: "a".into(),
            projects: normalize_projects(&["/Code/App".into()]),
            ..Default::default()
        };
        assert!(scope.allows_path("/code/app-worktrees"));
        assert!(scope.allows_path("/Code/App-worktrees/irgat-1/src/main.rs"));
        assert!(!scope.allows_path("/Code/App-worktreesX"));
        assert!(!scope.allows_path("/Code/Other-worktrees/x"));
    }

    #[test]
    fn secret_access_defaults_to_the_old_rule() {
        // A file from before the fields existed.
        let old: SessionIrgatScope =
            serde_json::from_str(r#"{"irgatId":"a","allowTools":false}"#).unwrap();
        assert_eq!(old.secret_access, None);
        assert_eq!(old.allow_one_password, None);
        assert!(!old.allows_secret("STRIPE_KEY"));
        assert!(!old.allows_one_password());
        let ops = SessionIrgatScope {
            allow_tools: true,
            ..Default::default()
        };
        assert!(ops.allows_secret("ANY") && ops.allows_one_password());
        let chief = SessionIrgatScope {
            is_chief: true,
            secret_access: Some(SecretAccess::Mode(SecretAccessMode::None)),
            allow_one_password: Some(false),
            ..Default::default()
        };
        assert!(chief.allows_secret("ANY") && chief.allows_one_password());
    }

    #[test]
    fn secret_access_lists_names_without_case() {
        let scope: SessionIrgatScope = serde_json::from_str(
            r#"{"irgatId":"infra","secretAccess":["OVH_TOKEN"," ssh_pass "],"allowOnePassword":true}"#,
        )
        .unwrap();
        assert!(scope.allows_secret("ovh_token"));
        assert!(scope.allows_secret("SSH_PASS"));
        assert!(!scope.allows_secret("STRIPE_KEY"));
        assert!(!scope.allows_secret(""));
        assert!(scope.allows_one_password());
        assert!(!scope.allow_tools);
        let all: SessionIrgatScope = serde_json::from_str(
            r#"{"secretAccess":"all","allowOnePassword":false,"allowTools":true}"#,
        )
        .unwrap();
        assert!(all.allows_secret("X"));
        assert!(!all.allows_one_password());
        let none: SessionIrgatScope =
            serde_json::from_str(r#"{"secretAccess":"none","allowTools":true}"#).unwrap();
        assert!(!none.allows_secret("X"));
        // Round-trips in the same shape.
        let text = serde_json::to_string(&scope).unwrap();
        assert!(text.contains(r#""secretAccess":["OVH_TOKEN"," ssh_pass "]"#));
        assert_eq!(
            serde_json::from_str::<SessionIrgatScope>(&text).unwrap(),
            scope
        );
    }

    #[test]
    fn a_malformed_secret_access_fails_closed() {
        let entries: Vec<IrgatScopeEntry> = serde_json::from_str(
            r#"[{"irgatId":"a","secretAccess":"some","allowTools":true},{"irgatId":"b","secretAccess":[1,2]},{"irgatId":"c","secretAccess":"invalid"},{"irgatId":"d","secretAccess":"NONE"}]"#,
        )
        .unwrap();
        let closed = Some(SecretAccess::Mode(SecretAccessMode::None));
        assert!(entries.iter().all(|entry| entry.secret_access == closed));
        // Even with the tools switch on, a garbled value opens nothing.
        let scope: SessionIrgatScope =
            serde_json::from_str(r#"{"secretAccess":"invalid","allowTools":true}"#).unwrap();
        assert!(!scope.allows_secret("X"));
        let scope: SessionIrgatScope =
            serde_json::from_str(r#"{"secretAccess":"none","allowTools":true}"#).unwrap();
        assert!(!scope.allows_secret("X"));
        // Absent or null keeps the old rule.
        let scope: SessionIrgatScope = serde_json::from_str(r#"{"allowTools":true}"#).unwrap();
        assert!(scope.secret_access.is_none() && scope.allows_secret("X"));
        let scope: SessionIrgatScope =
            serde_json::from_str(r#"{"secretAccess":null,"allowTools":true}"#).unwrap();
        assert!(scope.secret_access.is_none() && scope.allows_secret("X"));
    }

    #[test]
    fn secret_access_follows_the_irgats_current_policy() {
        let mut store = Store::default();
        let mut infra = entry("infra", &["/code/infra"], &["s1"]);
        store.sync(vec![infra.clone()], 1);
        assert!(!store.resolve("app-s1-r1").unwrap().allows_secret("OVH"));
        infra.secret_access = Some(SecretAccess::Names(vec!["OVH".into()]));
        infra.allow_one_password = Some(true);
        store.sync(vec![infra], 2);
        let scope = store.resolve("app-s1-r1").unwrap();
        assert!(scope.allows_secret("ovh") && scope.allows_one_password());
        assert!(scope.require_tools().is_err());
        // The page sends the entry as JSON.
        let synced: IrgatScopeEntry =
            serde_json::from_str(r#"{"irgatId":"b","secretAccess":"none"}"#).unwrap();
        assert_eq!(
            synced.secret_access,
            Some(SecretAccess::Mode(SecretAccessMode::None))
        );
    }

    #[test]
    fn tools_need_chief_or_a_grant() {
        let mut scope = SessionIrgatScope::default();
        assert_eq!(scope.require_tools().unwrap_err(), NO_TOOLS_ACCESS);
        scope.allow_tools = true;
        assert!(scope.require_tools().is_ok());
        scope.allow_tools = false;
        scope.is_chief = true;
        assert!(scope.require_tools().is_ok());
    }

    #[test]
    fn the_store_round_trips_through_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SCOPES_FILE);
        let mut store = Store::default();
        store.sync(vec![entry("a", &["/code/a"], &["s1"])], 1);
        crate::state_file::write_json_atomic(&path, &store, false).unwrap();
        let loaded = load(&path);
        assert_eq!(loaded.resolve("s1").unwrap().projects, vec!["/code/a"]);
        std::fs::write(&path, "{not json").unwrap();
        // A broken file falls back to its last good copy or to empty.
        let _ = load(&path);
    }
}
