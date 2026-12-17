//! The Mail page: Gmail threads read and answered through gog (gogcli) on
//! this Mac, which keeps every Google sign-in in the macOS Keychain. When
//! gog is not set up yet, an Executor connection saved earlier is used
//! instead; its API key stays in the app data folder and never reaches the
//! webview. Mailboxes that are not Gmail are read over IMAP and sent over
//! SMTP, with their passwords in the same Keychain; `imap_smtp` owns those.
//!
//! Every backend answers the same questions, so the page, the Fleet drafts
//! and the `mail.*` actions below do not care which one a mailbox belongs
//! to: [`Router`] picks it from the account id.
//!
//! A chat started from a thread is linked to it, and only that chat's agent
//! turns can read the thread or save a reply draft (`mail.read`,
//! `mail.draft` in the app CLI). Nothing an agent runs can send: a draft
//! goes out only from the Send button on the Mail page, on every backend.

mod agent;
mod bloop;
mod executor;
mod gmail;
mod gog;
mod html_text;
mod imap_smtp;
mod quoted;
mod router;
mod store;
mod watch;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use executor::{Account, Executor};
pub use gmail::{Draft, Thread, ThreadSummary};
use imap_smtp::{ImapAccountConfig, ImapAccountInput, ImapAccountView, TestResult};
use router::{bloop_status, gog_status, Conn, Router};
use store::{
    agent_drafts_changed, clip, forget_agent_draft, link_of, load_agent_drafts, load_links,
    mail_access, now_millis, record_access, record_agent_draft, record_session_access,
    remove_session_access, thread_sessions,
};

pub(crate) use agent::agent_action;
pub use agent::AGENT_ACTIONS;
pub use bloop::FollowUp;

/// Starts Mail's fault-isolated background watcher (Bloop.email live inbox
/// stream). Safe to call unconditionally on app startup.
pub fn init(app: &AppHandle) {
    watch::init(app);
}

const CONFIG_FILE: &str = "mail.json";
const KEY_FILE: &str = "mail-executor-key";
const LINKS_FILE: &str = "mail-sessions.json";
/// The drafts Irgats saved that wait for the user's approval in Fleet.
const AGENT_DRAFTS_FILE: &str = "mail-agent-drafts.json";
/// Which mailboxes each chat may reach, by session.
const ACCESS_FILE: &str = "mail-access.json";
const AGENT_DRAFTS_EVENT: &str = "mail:agent-drafts-changed";
const MAX_QUERY_CHARS: usize = 500;
const MAX_DRAFT_CHARS: usize = 50_000;
/// Drafts the Fleet list keeps; older ones fall off rather than growing the
/// file forever.
const MAX_AGENT_DRAFTS: usize = 50;
/// What a `mail.list` or `mail.search` returns without a limit of its own.
const DEFAULT_AGENT_LIMIT: usize = 10;
const MAX_AGENT_LIMIT: usize = 25;
/// Sessions the access file keeps a policy for; past this the ones recorded
/// longest ago go, so the file cannot grow forever.
const MAX_ACCESS_ENTRIES: usize = 500;
/// An Irgat allowed no mailbox hears this, whatever action it tried.
const NO_MAIL_ACCESS: &str =
    "This Irgat does not have mail access. Allow a mailbox in its Settings.";
/// An Irgat whose allowed mailboxes are not connected hears this.
const NO_ALLOWED_MAILBOXES: &str = "This Irgat has no allowed mailboxes connected.";

/// Serializes read-modify-write of the links file.
static LINKS: Mutex<()> = Mutex::new(());
/// Serializes read-modify-write of the pending agent drafts file.
static AGENT_DRAFTS: Mutex<()> = Mutex::new(());
/// Serializes read-modify-write of the mail access file.
static ACCESS: Mutex<()> = Mutex::new(());
/// The unread summary, and when it was counted, so a page that redraws asks
/// the servers once.
static UNREAD: Mutex<Option<(Instant, MailUnreadSummary)>> = Mutex::new(None);

/// How long the unread summary is trusted: long enough that a page does not
/// hammer a server, short enough that new mail shows up while reading.
const UNREAD_TTL: Duration = Duration::from_secs(45);
/// Unread threads one Gmail account counts. Gmail answers no count over gog,
/// so a badge reads one page per account.
const UNREAD_PAGE: usize = 25;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    endpoint: String,
}

/// Which of the user's mailboxes one Irgat may reach. The page shows it in
/// the Irgat's Settings; this side enforces it, whatever the Irgat's prompt
/// says.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MailAccessPolicy {
    /// "all", "none" or "selected"; empty or unknown counts as "all".
    mode: String,
    /// The mailboxes a "selected" policy allows, by id or address.
    accounts: Vec<String>,
    /// When this entry was last recorded, in Unix ms: the access file drops
    /// the stalest entries past its cap, never by session id order.
    #[serde(skip_serializing_if = "is_zero")]
    at: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

impl MailAccessPolicy {
    fn all() -> Self {
        MailAccessPolicy {
            mode: "all".into(),
            accounts: Vec::new(),
            at: 0,
        }
    }

    fn none() -> Self {
        MailAccessPolicy {
            mode: "none".into(),
            accounts: Vec::new(),
            at: 0,
        }
    }

    /// The mode as the app knows it, so "None" or " " still mean something.
    fn mode(&self) -> &str {
        let mode = self.mode.trim();
        if mode.eq_ignore_ascii_case("none") {
            "none"
        } else if mode.eq_ignore_ascii_case("selected") {
            "selected"
        } else {
            "all"
        }
    }

    /// Whether an Irgat may touch the mailbox with this id and address. Both
    /// are matched, since gog names a mailbox by its address and Executor by
    /// its connection.
    fn allows(&self, account_id: &str, email: &str) -> bool {
        match self.mode() {
            "none" => false,
            "selected" => self.accounts.iter().any(|allowed| {
                let allowed = allowed.trim();
                !allowed.is_empty()
                    && (allowed.eq_ignore_ascii_case(account_id)
                        || allowed.eq_ignore_ascii_case(email))
            }),
            _ => true,
        }
    }

    /// The policy as it is stored: a known mode, and each allowed mailbox
    /// once, trimmed.
    fn normalized(self) -> Self {
        let mode = self.mode().to_string();
        let mut seen = HashSet::new();
        let accounts = self
            .accounts
            .into_iter()
            .map(|account| account.trim().to_string())
            .filter(|account| !account.is_empty() && seen.insert(account.to_lowercase()))
            .collect();
        MailAccessPolicy {
            mode,
            accounts,
            at: 0,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSettings {
    endpoint: String,
    has_key: bool,
    /// What Mail reads through now: "bloop", "gog", "executor", "imap",
    /// "multi" when multiple backends are set up, or "" when none is.
    backend: &'static str,
    bloop: BloopStatus,
    gog: GogStatus,
    /// The IMAP/SMTP mailboxes, without their passwords.
    imap_accounts: Vec<ImapAccountView>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BloopStatus {
    /// Where `bloop` CLI is installed; empty when it is not.
    path: String,
    /// Mailboxes connected inside Bloop.email.
    accounts: Vec<Account>,
    /// Why Bloop's accounts could not be read.
    error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GogStatus {
    /// Where gog is installed; empty when it is not.
    path: String,
    /// Google accounts signed in to gog with Gmail.
    accounts: Vec<Account>,
    /// Why gog's accounts could not be read.
    error: Option<String>,
}

/// What the Mail page's unread badge shows.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MailUnreadSummary {
    /// Every unread thread of every connected mailbox.
    total: u32,
    /// Per account id; a mailbox with nothing unread is left out.
    by_account: HashMap<String, u32>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MailLink {
    /// Empty in links saved before accounts existed: the first account.
    account: String,
    thread_id: String,
    subject: String,
    /// Milliseconds since the epoch, so the chats of a thread have one real
    /// order; links written before this field existed are 0, i.e. oldest.
    created_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRow {
    account: String,
    #[serde(flatten)]
    thread: ThreadSummary,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountError {
    account: String,
    message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailPage {
    /// Newest first, across the accounts asked for.
    threads: Vec<MailRow>,
    /// Per account; empty when every account is at its end.
    next_page_tokens: HashMap<String, String>,
    errors: Vec<AccountError>,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn load_config(dir: &Path) -> Config {
    std::fs::read_to_string(dir.join(CONFIG_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn settings(dir: &Path) -> Result<MailSettings, String> {
    let endpoint = load_config(dir).endpoint;
    let has_key = crate::voice::read_secret(&dir.join(KEY_FILE))?.is_some();
    let (_, bloop) = bloop_status(dir);
    let (_, gog) = gog_status();
    let primary = if !bloop.accounts.is_empty() {
        "bloop"
    } else if !gog.accounts.is_empty() {
        "gog"
    } else if !endpoint.is_empty() && has_key {
        "executor"
    } else {
        ""
    };
    let imap_accounts = imap_smtp::views(&imap_smtp::load(dir)?);
    let extra_imap = imap_accounts.iter().any(|imap| {
        !bloop
            .accounts
            .iter()
            .any(|b| b.email.eq_ignore_ascii_case(&imap.email))
    });
    Ok(MailSettings {
        endpoint,
        has_key,
        backend: backend_of(primary, extra_imap),
        bloop,
        gog,
        imap_accounts,
    })
}

/// What the page calls the mail it can read: one name per backend, "multi"
/// when both are set up, "" when none is. A mailbox is set up whether the
/// page has Bloop, Gmail or IMAP, so `mailConnected()` in the page agrees.
fn backend_of(primary: &str, has_imap: bool) -> &'static str {
    match (primary, has_imap) {
        (_, true) if !primary.is_empty() => "multi",
        ("bloop", _) => "bloop",
        ("gog", _) => "gog",
        ("executor", _) => "executor",
        (_, true) => "imap",
        _ => "",
    }
}

/// The saved Executor URL, whether or not Mail uses it now.
fn executor_endpoint(app: &AppHandle) -> Option<String> {
    let endpoint = load_config(&data_dir(app).ok()?).endpoint;
    (!endpoint.is_empty()).then_some(endpoint)
}

/// The Executor URL while Mail reads through it, for the service status
/// chip. None once Bloop or gog has an account: both run locally on this Mac,
/// so there is no server to watch.
pub(crate) fn status_endpoint(app: &AppHandle) -> Option<String> {
    if let Ok(dir) = data_dir(app) {
        if !bloop_status(&dir).1.accounts.is_empty() {
            return None;
        }
    }
    if !gog_status().1.accounts.is_empty() {
        return None;
    }
    executor_endpoint(app)
}

/// The Executor API key Mail signs in with, for the shared MCP server that
/// points at the same Executor. It stays in the app.
pub(crate) fn executor_key(app: &AppHandle) -> Result<Option<String>, String> {
    crate::voice::read_secret(&data_dir(app)?.join(KEY_FILE))
}

/// Executor's MCP endpoint once Mail is connected.
pub(crate) fn executor_mcp_url(app: &AppHandle) -> Option<String> {
    let endpoint = executor_endpoint(app)?;
    executor_key(app).ok().flatten()?;
    Some(format!("{}/mcp", endpoint.trim_end_matches('/')))
}

/// gog once it has a Gmail account; until then the Executor saved earlier.
fn connect_gmail(dir: &Path) -> Result<Conn, String> {
    let (gog, status) = gog_status();
    if let (Some(gog), false) = (gog, status.accounts.is_empty()) {
        return Ok(Conn::Gog(gog));
    }
    let endpoint = load_config(dir).endpoint;
    let key = crate::voice::read_secret(&dir.join(KEY_FILE))?;
    match (endpoint.is_empty(), key) {
        (false, Some(key)) => Ok(Conn::Executor(Executor { endpoint, key })),
        _ => Err("Set up gog on the Mail page first".into()),
    }
}

/// Every mailbox the Mail page reaches: Bloop.email when it has connected
/// accounts, otherwise Gmail (gog / Executor), plus each IMAP/SMTP mailbox
/// whose password the Keychain holds.
fn connect(dir: &Path) -> Result<Router, String> {
    let imap = imap_smtp::load(dir)?;
    let (bloop, bloop_state) = bloop_status(dir);
    if let (Some(bloop), false) = (bloop, bloop_state.accounts.is_empty()) {
        return Ok(Router {
            bloop: Some(bloop),
            gmail: None,
            imap,
        });
    }
    let gmail = match connect_gmail(dir) {
        Ok(gmail) => Some(gmail),
        // A mailbox the page can still read must not fail because Gmail is
        // not set up; with no IMAP mailbox either, the reason is worth saying.
        Err(error) if imap.is_empty() => return Err(error),
        Err(_) => None,
    };
    Ok(Router {
        bloop: None,
        gmail,
        imap,
    })
}

/// Runs blocking Executor work off the async runtime.
async fn blocking<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(&data_dir(&app)?))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mail_settings(app: AppHandle, fresh: Option<bool>) -> Result<MailSettings, String> {
    if fresh.unwrap_or(false) {
        bloop::forget();
        gog::forget();
    }
    blocking(app, settings).await
}

/// `key`: None keeps the stored key, "" removes it. With both an endpoint
/// and a key, the connection is checked by reading the Gmail profile.
#[tauri::command]
pub async fn mail_save_settings(
    app: AppHandle,
    endpoint: String,
    key: Option<String>,
) -> Result<MailSettings, String> {
    blocking(app, move |dir| {
        let endpoint = executor::normalize_endpoint(&endpoint)?;
        let stored = crate::voice::read_secret(&dir.join(KEY_FILE))?;
        let key = match key {
            Some(key) => Some(key.trim().to_string()).filter(|k| !k.is_empty()),
            None => stored,
        };
        executor::forget_connection();
        if let (false, Some(key)) = (endpoint.is_empty(), key.as_ref()) {
            Executor {
                endpoint: endpoint.clone(),
                key: key.clone(),
            }
            .accounts()?;
        }
        crate::voice::store_secret(&dir.join(KEY_FILE), key.as_deref().unwrap_or(""))?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), &Config { endpoint }, true)?;
        settings(dir)
    })
    .await
}

#[tauri::command]
pub async fn mail_accounts(app: AppHandle, fresh: bool) -> Result<Vec<Account>, String> {
    if fresh {
        executor::forget_connection();
        bloop::forget();
        gog::forget();
    }
    blocking(app, move |dir| connect(dir)?.accounts()).await
}

/// The saved IMAP/SMTP mailboxes, without their passwords.
#[tauri::command]
pub async fn mail_imap_list(app: AppHandle) -> Result<Vec<ImapAccountView>, String> {
    blocking(app, move |dir| Ok(imap_smtp::views(&imap_smtp::load(dir)?))).await
}

/// Tries a mailbox before it is saved: an IMAP sign-in and folder list, then
/// an SMTP sign-in, so one that can read but not send is caught while the
/// form is still open.
#[tauri::command]
pub async fn mail_imap_test(
    app: AppHandle,
    account: ImapAccountInput,
) -> Result<TestResult, String> {
    blocking(app, move |_| imap_smtp::test_connection(&account)).await
}

/// Saves one mailbox: a new one, or the one its id names. A password left out
/// keeps the one in the Keychain, which is the only place it is ever written.
#[tauri::command]
pub async fn mail_imap_save(
    app: AppHandle,
    account: ImapAccountInput,
) -> Result<MailSettings, String> {
    blocking(app, move |dir| {
        imap_smtp::save(dir, &account)?;
        // A mailbox the page just added is not in the count it showed.
        forget_unread();
        settings(dir)
    })
    .await
}

/// Forgets one mailbox and its passwords, and answers what the page shows
/// now: `backend` stops naming IMAP once the last one is gone.
#[tauri::command]
pub async fn mail_imap_remove(app: AppHandle, account: String) -> Result<MailSettings, String> {
    blocking(app, move |dir| {
        imap_smtp::remove(dir, &account)?;
        forget_unread();
        settings(dir)
    })
    .await
}

/// The unread summary from the cache, when it is still fresh.
fn cached_unread() -> Option<MailUnreadSummary> {
    let (at, summary) = UNREAD.lock().ok()?.clone()?;
    (at.elapsed() < UNREAD_TTL).then_some(summary)
}

fn store_unread(summary: &MailUnreadSummary) {
    if let Ok(mut cached) = UNREAD.lock() {
        *cached = Some((Instant::now(), summary.clone()));
    }
}

/// Drops the cached count: whatever the page shows next is counted again.
fn forget_unread() {
    if let Ok(mut cached) = UNREAD.lock() {
        *cached = None;
    }
}

/// What the Mail page's unread badge shows: each connected mailbox's unread
/// mail, counted at most once per [`UNREAD_TTL`] whichever page asks. `fresh`
/// counts again, for the page the user just opened.
#[tauri::command]
pub async fn mail_unread_summary(
    app: AppHandle,
    fresh: Option<bool>,
) -> Result<MailUnreadSummary, String> {
    blocking(app, move |dir| {
        if fresh.unwrap_or(false) {
            forget_unread();
        }
        if let Some(summary) = cached_unread() {
            return Ok(summary);
        }
        let router = connect(dir)?;
        let ids: Vec<String> = router
            .accounts()?
            .into_iter()
            .map(|account| account.id)
            .collect();
        let summary = router.unread(&ids);
        store_unread(&summary);
        Ok(summary)
    })
    .await
}

/// `accounts`: the ids to read, all when empty. `page_tokens`: the previous
/// page's tokens to continue; then only accounts with one are read.
#[tauri::command]
pub async fn mail_list(
    app: AppHandle,
    query: String,
    accounts: Vec<String>,
    page_tokens: Option<HashMap<String, String>>,
) -> Result<MailPage, String> {
    let query = query.trim().to_string();
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!(
            "Search is longer than {MAX_QUERY_CHARS} characters"
        ));
    }
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let wanted = wanted_accounts(&router, &accounts)?;
        let paged = page_tokens.is_some();
        let per_account = if wanted.len() > 1 { 15 } else { 25 };
        router.list(
            &query,
            &wanted,
            page_tokens.unwrap_or_default(),
            paged,
            per_account,
        )
    })
    .await
}

/// The labels (Gmail's folders) of `accounts`, all when empty: each name
/// once, sorted.
#[tauri::command]
pub async fn mail_labels(app: AppHandle, accounts: Vec<String>) -> Result<Vec<String>, String> {
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let wanted = wanted_accounts(&router, &accounts)?;
        Ok(router.labels(&wanted))
    })
    .await
}

/// The names, each once, sorted. Two spellings of one name compare equal
/// after folding, so the plain string breaks the tie: the list does not
/// depend on the order the accounts came back in.
fn unique_labels(names: Vec<String>) -> Vec<String> {
    let mut names: Vec<String> = names
        .into_iter()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .collect();
    names.sort_by_cached_key(|n| (folded(n), n.clone()));
    names.dedup_by(|a, b| folded(a) == folded(b));
    names
}

/// A name as it compares: lowercased and with the combining dot Turkish "İ"
/// leaves behind, so "Şirket" and "şirket" (and "İŞ" and "iş") are one label.
fn folded(name: &str) -> String {
    name.to_lowercase().replace('\u{0307}', "")
}

/// The ids of `accounts` (all when empty), each once: one mailbox typed in
/// another case must not be read twice.
fn wanted_accounts(router: &Router, accounts: &[String]) -> Result<Vec<String>, String> {
    let ids: Vec<String> = if accounts.is_empty() {
        router.accounts()?.into_iter().map(|a| a.id).collect()
    } else {
        accounts
            .iter()
            .map(|id| router.account(id))
            .collect::<Result<_, _>>()?
    };
    Ok(unique_ids(ids))
}

/// The ids, each once whatever its case: one mailbox typed in another case
/// must not be read twice.
fn unique_ids(ids: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.into_iter()
        .filter(|id| seen.insert(id.to_lowercase()))
        .collect()
}

/// One newest-first list from each account's page.
fn merge_pages(answer: &Value) -> MailPage {
    let mut page = MailPage {
        threads: Vec::new(),
        next_page_tokens: HashMap::new(),
        errors: Vec::new(),
    };
    for part in answer.as_array().into_iter().flatten() {
        let account = part
            .get("account")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if let Some(message) = part.get("error").and_then(Value::as_str) {
            page.errors.push(AccountError {
                account: account.clone(),
                message: message.to_string(),
            });
        }
        if let Some(next) = part.get("next").and_then(Value::as_str) {
            page.next_page_tokens
                .insert(account.clone(), next.to_string());
        }
        for thread in part
            .get("threads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(gmail::summary)
        {
            page.threads.push(MailRow {
                account: account.clone(),
                thread,
            });
        }
    }
    page.threads
        .sort_by_key(|row| std::cmp::Reverse(row.thread.date));
    page
}

fn read_gmail_thread(conn: &Conn, account: &str, thread_id: &str) -> Result<Thread, String> {
    let answer = conn.read(account, thread_id)?;
    let mut drafts: Vec<Draft> = answer
        .get("drafts")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(gmail::draft).collect())
        .unwrap_or_default();
    drafts.sort_by_key(|d| d.updated);
    let me = answer.get("me").and_then(Value::as_str).unwrap_or_default();
    answer
        .get("thread")
        .and_then(|thread| gmail::thread(thread, drafts, me))
        .ok_or_else(|| "Gmail did not return this thread".into())
}

fn valid_id(id: &str) -> Result<String, String> {
    let id = id.trim();
    if id.is_empty()
        || id.len() > 128
        || id.starts_with('.')
        || id.ends_with('.')
        || id.contains("..")
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
    {
        return Err("Invalid mail id".into());
    }
    Ok(id.to_string())
}

#[tauri::command]
pub async fn mail_thread(
    app: AppHandle,
    account: String,
    thread_id: String,
) -> Result<Thread, String> {
    let thread_id = valid_id(&thread_id)?;
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        router.read(&account, &thread_id)
    })
    .await
}

/// What the Mail page asks a draft to be: a reply on the thread, a
/// reply-all, a forward, or the one draft a thread that holds only a draft
/// already has.
#[derive(Clone, Copy, Default)]
struct DraftOptions<'a> {
    cc: Option<&'a str>,
    reply_all: bool,
    forward_to: Option<&'a str>,
    draft_id: Option<&'a str>,
    to: Option<&'a str>,
    subject: Option<&'a str>,
}

/// A body the Mail page will save: something to say, and not more than a
/// draft should hold.
fn check_body(body: &str, what: &str) -> Result<(), String> {
    if body.trim().is_empty() {
        return Err(format!("The {what} is empty"));
    }
    if body.chars().count() > MAX_DRAFT_CHARS {
        return Err(format!(
            "The {what} is longer than {MAX_DRAFT_CHARS} characters"
        ));
    }
    Ok(())
}

/// Writes `body` into the thread's latest draft, or a new one: a reply, a
/// reply-all, a forward, or the mail a draft-only thread already holds.
fn save_draft(
    router: &Router,
    account: &str,
    thread_id: &str,
    body: &str,
    options: DraftOptions<'_>,
) -> Result<Draft, String> {
    check_body(body, "reply")?;
    let thread = router.read(account, thread_id)?;
    let cc = clean_option(options.cc);
    let forward_to = clean_option(options.forward_to);
    let existing = thread.drafts.last().cloned();
    // The draft this edit replaces: the one the caller named, else the
    // thread's newest.
    let replace =
        clean_option(options.draft_id).or_else(|| existing.as_ref().map(|draft| draft.id.clone()));
    let saved = if let Some(forward_to) = forward_to.as_deref() {
        // A forward starts its own conversation in Gmail.
        let mime = gmail::forward_mime(&thread, forward_to, cc.as_deref().unwrap_or(""), body)?;
        router.save_draft(account, None, replace.as_deref(), &mime)?
    } else if !thread.messages.is_empty() {
        let (to, cc) = if options.reply_all && cc.is_none() {
            gmail::reply_all_recipients(&thread.messages, &thread.me)
        } else {
            (
                gmail::reply_recipient(&thread.messages, &thread.me),
                cc.clone().unwrap_or_default(),
            )
        };
        let mime = if cc.is_empty() {
            gmail::reply_mime(&thread, &to, body)?
        } else {
            gmail::reply_mime_with_cc(&thread, &to, &cc, body)?
        };
        router.save_draft(account, Some(thread_id), replace.as_deref(), &mime)?
    } else {
        // A thread holding only a draft: the user is editing that draft, so
        // it keeps its own recipient and subject unless they changed them.
        let to = clean_option(options.to)
            .or_else(|| existing.as_ref().map(|draft| draft.to.clone()))
            .unwrap_or_default();
        if to.trim().is_empty() {
            return Err("This draft has no recipient yet".into());
        }
        let subject = clean_option(options.subject)
            .or_else(|| existing.as_ref().map(|draft| draft.subject.clone()))
            .unwrap_or_default();
        let cc = cc
            .or_else(|| existing.as_ref().map(|draft| draft.cc.clone()))
            .unwrap_or_default();
        let bcc = existing
            .as_ref()
            .map(|draft| draft.bcc.clone())
            .unwrap_or_default();
        let mime = gmail::compose_mime(&thread.me, &to, &cc, &bcc, &subject, body)?;
        router.save_draft(account, Some(thread_id), replace.as_deref(), &mime)?
    };
    Ok(saved)
}

/// A caller's text, trimmed, when there is any.
fn clean_option(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Creates or edits a standalone draft: the Compose window's own mail, with
/// no thread of its own until it is sent.
#[allow(clippy::too_many_arguments)]
fn compose_draft(
    router: &Router,
    account: &str,
    to: &str,
    cc: &str,
    bcc: &str,
    subject: &str,
    body: &str,
    draft_id: Option<&str>,
) -> Result<Draft, String> {
    check_body(body, "draft")?;
    let mime = gmail::compose_mime(&router.address_of(account), to, cc, bcc, subject, body)?;
    router.save_draft(account, None, draft_id, &mime)
}

/// `cc`, `replyAll`, `forwardTo` and `draftId` are all optional, so a
/// caller that only sends `{ account, threadId, body }` keeps the plain
/// reply it always got.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mail_save_draft(
    app: AppHandle,
    account: String,
    thread_id: String,
    body: String,
    cc: Option<String>,
    reply_all: Option<bool>,
    forward_to: Option<String>,
    draft_id: Option<String>,
    to: Option<String>,
    subject: Option<String>,
) -> Result<Draft, String> {
    let thread_id = valid_id(&thread_id)?;
    let draft_id = draft_id.map(|id| valid_id(&id)).transpose()?;
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        save_draft(
            &router,
            &account,
            &thread_id,
            &body,
            DraftOptions {
                cc: cc.as_deref(),
                reply_all: reply_all.unwrap_or(false),
                forward_to: forward_to.as_deref(),
                draft_id: draft_id.as_deref(),
                to: to.as_deref(),
                subject: subject.as_deref(),
            },
        )
    })
    .await
}

/// Saves a new mail as a Gmail draft, or rewrites the one `draft_id` names.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mail_compose_draft(
    app: AppHandle,
    account: String,
    to: String,
    cc: String,
    bcc: String,
    subject: String,
    body: String,
    draft_id: Option<String>,
) -> Result<Draft, String> {
    let draft_id = draft_id.map(|id| valid_id(&id)).transpose()?;
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        compose_draft(
            &router,
            &account,
            &to,
            &cc,
            &bcc,
            &subject,
            &body,
            draft_id.as_deref(),
        )
    })
    .await
}

/// Deletes a draft from Gmail and from the Fleet list in one step. Only the
/// draft: no message in the mailbox is touched, and nothing is sent.
#[tauri::command]
pub async fn mail_delete_draft(
    app: AppHandle,
    account: String,
    draft_id: String,
) -> Result<(), String> {
    let draft_id = valid_id(&draft_id)?;
    blocking(app.clone(), move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        router.delete_draft(&account, &draft_id)?;
        // A deleted draft must not wait for approval any more.
        let _ = forget_agent_draft(dir, &draft_id);
        Ok(())
    })
    .await?;
    agent_drafts_changed(&app);
    Ok(())
}

/// Sends a draft. Only the Mail page's Send button and Fleet's Approve call
/// this, after the user confirms; agents have no way to reach it.
#[tauri::command]
pub async fn mail_send_draft(
    app: AppHandle,
    account: String,
    draft_id: String,
) -> Result<(), String> {
    let draft_id = valid_id(&draft_id)?;
    blocking(app.clone(), move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        router.send_draft(&account, &draft_id)?;
        // Sent, so the draft stops waiting for approval.
        let _ = forget_agent_draft(dir, &draft_id);
        forget_unread();
        Ok(())
    })
    .await?;
    agent_drafts_changed(&app);
    Ok(())
}

/// The script and its input for a `mail_modify` action.
fn modify_script(action: &str, thread_id: &str) -> Result<(&'static str, Value), String> {
    let remove = |label: &str| json!({ "threadId": thread_id, "remove": [label] });
    let add = |label: &str| json!({ "threadId": thread_id, "add": [label] });
    match action {
        "read" => Ok((executor::MODIFY, remove("UNREAD"))),
        "unread" => Ok((executor::MODIFY, add("UNREAD"))),
        "archive" => Ok((executor::MODIFY, remove("INBOX"))),
        "trash" => Ok((executor::TRASH, json!({ "threadId": thread_id }))),
        "untrash" => Ok((executor::UNTRASH, json!({ "threadId": thread_id }))),
        _ => Err("Unknown mail action".into()),
    }
}

/// `action`: "read" marks the thread read, "unread" marks it unread again,
/// "archive" takes it out of Inbox, "trash" moves it to Trash and "untrash"
/// brings it back. Only the Mail page calls this; agents have no way to
/// reach it.
#[tauri::command]
pub async fn mail_modify(
    app: AppHandle,
    account: String,
    thread_id: String,
    action: String,
) -> Result<(), String> {
    let thread_id = valid_id(&thread_id)?;
    // Unknown actions fail before anything runs.
    modify_script(&action, &thread_id)?;
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        router.modify(&account, &thread_id, &action)?;
        // Read, unread, archived and trashed all move the unread badge.
        forget_unread();
        Ok(())
    })
    .await
}

/// Where a downloaded attachment goes: the user's Downloads folder, or a
/// downloads folder of the app when there is none.
fn downloads_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .download_dir()
        .or_else(|_| {
            app.path()
                .app_local_data_dir()
                .map(|dir| dir.join("downloads"))
        })
        .unwrap_or_else(|_| std::env::temp_dir().join("irgatos-downloads"))
}

/// Gmail's attachment and message ids for a download. They are long
/// base64url tokens, so the 128-character rule for thread ids does not fit.
fn valid_attachment_id(id: &str) -> Result<String, String> {
    let id = id.trim();
    if id.is_empty()
        || id.len() > 512
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'='))
    {
        return Err("Invalid Gmail id".into());
    }
    Ok(id.to_string())
}

/// Saves one attachment of a message into Downloads and returns the file's
/// path. The file name is sanitized by gog's side of this call and an
/// existing file is never overwritten.
#[tauri::command]
pub async fn mail_download_attachment(
    app: AppHandle,
    account: String,
    message_id: String,
    attachment_id: String,
    filename: String,
) -> Result<String, String> {
    let message_id = valid_attachment_id(&message_id)?;
    let attachment_id = valid_attachment_id(&attachment_id)?;
    let downloads = downloads_dir(&app);
    blocking(app, move |dir| {
        let router = connect(dir)?;
        let account = router.account(&account)?;
        router.download_attachment(&account, &message_id, &attachment_id, &filename, &downloads)
    })
    .await
}

/// `entries`: every session an Irgat owns, with the mailboxes it may reach.
/// The page calls this when its roster changes, so the policy Rust enforces
/// is always the one the user last saw.
#[tauri::command]
pub async fn mail_sync_access(
    app: AppHandle,
    entries: HashMap<String, MailAccessPolicy>,
) -> Result<(), String> {
    blocking(app, move |dir| record_access(dir, entries)).await
}

/// One session's policy, set right before its turn reaches the provider.
#[tauri::command]
pub async fn mail_set_session_access(
    app: AppHandle,
    session_id: String,
    policy: MailAccessPolicy,
) -> Result<(), String> {
    blocking(app, move |dir| {
        record_session_access(dir, &session_id, policy)
    })
    .await
}

/// Drops one session's policy, when its chat is deleted.
#[tauri::command]
pub async fn mail_remove_session_access(app: AppHandle, session_id: String) -> Result<(), String> {
    blocking(app, move |dir| remove_session_access(dir, &session_id)).await
}

/// A draft an Irgat saved, waiting for the user's own approval in Fleet.
/// Nothing here can send: the entry only names a Gmail draft that a person
/// still has to approve.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PendingAgentDraft {
    draft_id: String,
    account: String,
    thread_id: String,
    to: String,
    cc: String,
    subject: String,
    body: String,
    /// What the Irgat said the draft is for.
    note: String,
    session_id: String,
    created_at: u64,
    updated_at: u64,
}

/// The drafts agents saved, newest first. Reads the ledger only: Fleet asks
/// this while a chat runs, so it never waits on gog.
#[tauri::command(async)]
pub fn mail_pending_agent_drafts(app: AppHandle) -> Result<Vec<PendingAgentDraft>, String> {
    let mut drafts = load_agent_drafts(&data_dir(&app)?)?;
    drafts.sort_by_key(|draft| std::cmp::Reverse(draft.updated_at));
    Ok(drafts)
}

/// Takes a draft off the Fleet list without touching Gmail: it stays in the
/// mailbox's Drafts folder until the user sends or deletes it there.
#[tauri::command(async)]
pub fn mail_dismiss_agent_draft(app: AppHandle, draft_id: String) -> Result<(), String> {
    let draft_id = valid_id(&draft_id)?;
    forget_agent_draft(&data_dir(&app)?, &draft_id)?;
    agent_drafts_changed(&app);
    Ok(())
}

/// Remembers that `session_id` was started for `thread_id`; from then on that
/// chat's agent may read the thread and save its reply draft.
#[tauri::command(async)]
pub fn mail_link_session(
    app: AppHandle,
    session_id: String,
    account: String,
    thread_id: String,
    subject: String,
) -> Result<(), String> {
    let thread_id = valid_id(&thread_id)?;
    if session_id.trim().is_empty() || session_id.len() > 128 {
        return Err("Invalid session".into());
    }
    let dir = data_dir(&app)?;
    let _guard = LINKS.lock().map_err(|_| "Mail links are unavailable")?;
    let mut links = load_links(&dir)?;
    links.insert(
        session_id,
        MailLink {
            account: clip(&account, 200),
            thread_id,
            subject: clip(&subject, 200),
            created_at: now_millis(),
        },
    );
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(LINKS_FILE), &links, false)
}

/// The thread a chat was started for, if any.
#[tauri::command(async)]
pub fn mail_session_link(app: AppHandle, session_id: String) -> Result<Option<MailLink>, String> {
    Ok(load_links(&data_dir(&app)?)?.remove(&session_id))
}

/// Whether the chat was started from an email thread.
pub(crate) fn is_mail_session(app: &AppHandle, session_id: &str) -> bool {
    data_dir(app)
        .is_ok_and(|dir| load_links(&dir).is_ok_and(|links| links.contains_key(session_id)))
}

#[tauri::command(async)]
pub fn mail_thread_sessions(
    app: AppHandle,
    account: String,
    thread_id: String,
) -> Result<Vec<String>, String> {
    Ok(thread_sessions(
        load_links(&data_dir(&app)?)?,
        &account,
        &thread_id,
    ))
}

/// Sent emails Bloop.email flagged as still waiting for a reply. Returns an
/// empty list quietly when Bloop is not connected so Fleet stays noise-free.
#[tauri::command]
pub async fn mail_follow_ups(app: AppHandle, limit: Option<usize>) -> Result<Vec<FollowUp>, String> {
    let limit = limit.unwrap_or(15).clamp(1, 50);
    blocking(app, move |dir| {
        let Some(bloop) = bloop::find(dir) else {
            return Ok(Vec::new());
        };
        if bloop.accounts().map(|a| a.is_empty()).unwrap_or(true) {
            return Ok(Vec::new());
        }
        Ok(bloop.follow_ups(limit).unwrap_or_default())
    })
    .await
}

/// Marks a Waiting-for-Reply email as done in Bloop.email so it leaves Fleet.
#[tauri::command]
pub async fn mail_mark_follow_up_done(app: AppHandle, id: String) -> Result<(), String> {
    let id = valid_id(&id)?;
    blocking(app, move |dir| {
        let bloop = bloop::find(dir).ok_or_else(|| "Bloop.email CLI is not installed".to_string())?;
        bloop.mark_follow_up_done(&id)
    })
    .await
}

#[cfg(test)]
mod tests;
