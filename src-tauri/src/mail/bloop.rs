//! Every mailbox through Bloop.email (`bloop` CLI) on this Mac.
//!
//! Bloop holds the user's Gmail, Outlook, iCloud and IMAP connections in its
//! own native macOS app and local store. Irgatos talks to it over fixed
//! `bloop call <tool> <json> --json` invocations (separate arguments, never a
//! shell line). Drafts created by Irgats or the Mail page are stored
//! atomically in `bloop-drafts.json` so background Irgat drafts never pop up
//! compose windows and stay reviewable in Fleet / iPhone; sending happens
//! exclusively through `send_draft` when the user clicks Send / Approve.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use mail_parser::{Address, HeaderValue, MessageParser};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use super::executor::Account;
use super::gmail::{truncate, AttachmentItem, Draft, Message, Thread, ThreadSummary, MAX_BODY_CHARS};
use super::quoted::split_quoted;
use super::store::now_millis;
use super::{AccountError, MailPage, MailRow, MailUnreadSummary};
use crate::untrusted_text::{clean_text, strip_controls};

const BINARY: &str = "bloop";
const TIMEOUT: Duration = Duration::from_secs(60);
const DRAFTS_FILE: &str = "bloop-drafts.json";
const LOCAL_DRAFT_PREFIX: &str = "bloop-draft-";

/// Where `bloop` was found last time.
static BINARY_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
/// When `bloop` was last looked for and not found; the login shell is not
/// asked again for a minute.
static MISSING_SINCE: Mutex<Option<Instant>> = Mutex::new(None);
const MISSING_RECHECK: Duration = Duration::from_secs(60);
/// Cached accounts from `list_accounts`, cleared on refresh or CLI error.
static ACCOUNTS: Mutex<Option<Vec<BloopAccount>>> = Mutex::new(None);
/// Serializes read-modify-write of `bloop-drafts.json`.
static DRAFTS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug)]
struct BloopAccount {
    account: Account,
    unread_in_inbox: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
struct LocalDraft {
    id: String,
    account: String,
    thread_id: String,
    to: String,
    cc: String,
    bcc: String,
    subject: String,
    body: String,
    updated: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DraftStore {
    drafts: Vec<LocalDraft>,
}

/// Forgets the cached binary and accounts: the next call looks again.
pub fn forget() {
    if let Ok(mut path) = BINARY_PATH.lock() {
        *path = None;
    }
    forget_accounts();
    if let Ok(mut missing) = MISSING_SINCE.lock() {
        *missing = None;
    }
}

fn forget_accounts() {
    if let Ok(mut accounts) = ACCOUNTS.lock() {
        *accounts = None;
    }
}

#[derive(Clone, Debug)]
pub struct Bloop {
    binary: PathBuf,
    data_dir: PathBuf,
}

fn candidates(home: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = home {
        paths.push(home.join(".local/bin").join(BINARY));
    }
    paths.push(PathBuf::from(
        "/Applications/Bloop.email.app/Contents/Helpers/bloop",
    ));
    paths.push(PathBuf::from("/opt/homebrew/bin").join(BINARY));
    paths.push(PathBuf::from("/usr/local/bin").join(BINARY));
    paths
}

/// Returns a [`Bloop`] handle when the `bloop` CLI binary is installed.
pub fn find(data_dir: &Path) -> Option<Bloop> {
    if let Some(binary) = BINARY_PATH.lock().ok().and_then(|p| p.clone()) {
        if binary.is_file() {
            return Some(Bloop {
                binary,
                data_dir: data_dir.to_path_buf(),
            });
        }
    }
    let home = crate::dirs_home().map(PathBuf::from);
    let mut binary = crate::harness::first_binary(candidates(home.as_deref()));
    if binary.is_none() {
        let recent = MISSING_SINCE
            .lock()
            .ok()
            .and_then(|m| *m)
            .is_some_and(|at| at.elapsed() < MISSING_RECHECK);
        if !recent {
            binary = crate::harness::which_via_login_shell(BINARY);
        }
    }
    let Some(binary) = binary else {
        if let Ok(mut missing) = MISSING_SINCE.lock() {
            missing.get_or_insert_with(Instant::now);
        }
        return None;
    };
    if let Ok(mut path) = BINARY_PATH.lock() {
        *path = Some(binary.clone());
    }
    Some(Bloop {
        binary,
        data_dir: data_dir.to_path_buf(),
    })
}

fn explain(stderr: &str, stdout: &str) -> String {
    let text = if stderr.trim().is_empty() {
        stdout
    } else {
        stderr
    };
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Bloop CLI failed")
        .to_string()
}

/// Parses an ISO-8601 / RFC 3339 timestamp string into Unix milliseconds.
pub(super) fn parse_date_ms(raw: &str) -> i64 {
    let raw = raw.trim();
    if raw.is_empty() {
        return 0;
    }
    OffsetDateTime::parse(raw, &Rfc3339)
        .map(|dt| (dt.unix_timestamp_nanos() / 1_000_000) as i64)
        .unwrap_or(0)
}

fn parse_accounts_raw(listed: &Value) -> Vec<BloopAccount> {
    let mut accounts: Vec<BloopAccount> = Vec::new();
    for item in listed.as_array().into_iter().flatten() {
        let email = item
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        if email.is_empty() {
            continue;
        }
        if accounts
            .iter()
            .any(|a| a.account.email.eq_ignore_ascii_case(&email))
        {
            continue;
        }
        let unread_in_inbox = item
            .get("unread_in_inbox")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(u32::MAX as u64) as u32;
        accounts.push(BloopAccount {
            account: Account {
                id: email.clone(),
                email,
                provider: "bloop".into(),
            },
            unread_in_inbox,
        });
    }
    accounts.sort_by_key(|a| a.account.email.to_lowercase());
    accounts
}

#[derive(Debug, PartialEq, Eq)]
enum BloopQuery<'a> {
    Mailbox {
        mailbox: &'static str,
        unread_only: bool,
    },
    Search(&'a str),
}

/// Maps Irgatos's Gmail-style folder/search query to a Bloop tool query.
fn parse_query(raw: &str) -> BloopQuery<'_> {
    let q = raw.trim();
    if q.is_empty() || q.eq_ignore_ascii_case("-in:spam -in:trash") {
        return BloopQuery::Mailbox {
            mailbox: "all",
            unread_only: false,
        };
    }
    if q.eq_ignore_ascii_case("in:inbox") {
        return BloopQuery::Mailbox {
            mailbox: "inbox",
            unread_only: false,
        };
    }
    if q.eq_ignore_ascii_case("is:unread") {
        return BloopQuery::Mailbox {
            mailbox: "inbox",
            unread_only: true,
        };
    }
    if q.eq_ignore_ascii_case("in:sent") {
        return BloopQuery::Mailbox {
            mailbox: "sent",
            unread_only: false,
        };
    }
    if q.eq_ignore_ascii_case("in:drafts") {
        return BloopQuery::Mailbox {
            mailbox: "drafts",
            unread_only: false,
        };
    }
    if q.eq_ignore_ascii_case("in:spam") {
        return BloopQuery::Mailbox {
            mailbox: "spam",
            unread_only: false,
        };
    }
    if let Some(rest) = q.strip_prefix("label:").or_else(|| q.strip_prefix("LABEL:")) {
        let unquoted = rest.trim().trim_matches('"');
        if !unquoted.is_empty() {
            return BloopQuery::Search(unquoted);
        }
    }
    BloopQuery::Search(q)
}

fn join_addresses(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Some(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    }
}

fn parse_summary(item: &Value) -> Option<(String, ThreadSummary)> {
    let id = item.get("id").and_then(Value::as_str)?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let account = item
        .get("account")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let subject = strip_controls(
        item.get("subject")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
    .trim()
    .to_string();
    let from = strip_controls(item.get("from").and_then(Value::as_str).unwrap_or_default())
        .trim()
        .to_string();
    let snippet = strip_controls(
        item.get("preview")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
    .trim()
    .to_string();
    let date = item
        .get("date")
        .and_then(Value::as_str)
        .map(parse_date_ms)
        .unwrap_or(0);
    let unread = item.get("unread").and_then(Value::as_bool).unwrap_or(false);
    let mailbox = item
        .get("mailbox")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let in_inbox = mailbox.eq_ignore_ascii_case("inbox");
    Some((
        account,
        ThreadSummary {
            id,
            subject,
            from,
            snippet,
            date,
            unread,
            in_inbox,
            message_count: 1,
        },
    ))
}

fn parse_attachments(message_id: &str, value: Option<&Value>) -> (Vec<String>, Vec<AttachmentItem>) {
    let mut names = Vec::new();
    let mut items = Vec::new();
    for entry in value.and_then(Value::as_array).into_iter().flatten() {
        let filename = match entry {
            Value::String(s) => s.trim().to_string(),
            Value::Object(_) => entry
                .get("name")
                .or_else(|| entry.get("filename"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string(),
            _ => String::new(),
        };
        if filename.is_empty() {
            continue;
        }
        let mime_type = entry
            .get("mime_type")
            .or_else(|| entry.get("mimeType"))
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream")
            .to_string();
        let size = entry.get("size").and_then(Value::as_u64).unwrap_or(0);
        names.push(filename.clone());
        items.push(AttachmentItem {
            message_id: message_id.to_string(),
            attachment_id: filename.clone(),
            filename,
            mime_type,
            size,
        });
    }
    (names, items)
}

fn parse_thread(
    raw: &Value,
    thread_id: &str,
    account: &str,
    drafts: Vec<Draft>,
) -> Result<Thread, String> {
    let emails = raw
        .get("emails")
        .and_then(Value::as_array)
        .ok_or_else(|| "Bloop did not return this thread".to_string())?;
    let mut messages = Vec::with_capacity(emails.len());
    let mut subject = String::new();
    let mut any_unread = false;
    let mut in_inbox = false;

    for email in emails {
        let id = email
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(thread_id)
            .trim()
            .to_string();
        let from = strip_controls(
            email
                .get("from")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string();
        let to = strip_controls(&join_addresses(email.get("to")));
        let cc = strip_controls(&join_addresses(email.get("cc")));
        let date_raw = email
            .get("date")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let date = parse_date_ms(date_raw);
        let msg_subject = strip_controls(
            email
                .get("subject")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string();
        if subject.is_empty() && !msg_subject.is_empty() {
            subject = msg_subject.clone();
        }
        let unread = email
            .get("unread")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if unread {
            any_unread = true;
        }
        if email
            .get("mailbox")
            .and_then(Value::as_str)
            .is_some_and(|m| m.eq_ignore_ascii_case("inbox"))
        {
            in_inbox = true;
        }
        let raw_text = email
            .get("text")
            .or_else(|| email.get("body"))
            .or_else(|| email.get("preview"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut hidden = Vec::new();
        let cleaned = clean_text(raw_text, &mut hidden);
        let (body, quoted) = split_quoted(&cleaned);
        let (attachments, attachment_items) = parse_attachments(&id, email.get("attachments"));

        messages.push(Message {
            id,
            from,
            to,
            cc,
            date,
            subject: msg_subject,
            body: truncate(body.trim(), MAX_BODY_CHARS),
            quoted: truncate(quoted.trim(), MAX_BODY_CHARS),
            unread,
            attachments,
            attachment_items,
            hidden,
            date_header: date_raw.to_string(),
            message_id_header: String::new(),
            references: String::new(),
            reply_to: String::new(),
        });
    }

    messages.sort_by_key(|m| m.date);
    if let Some(last) = messages.last() {
        if subject.is_empty() {
            subject = last.subject.clone();
        }
    }

    Ok(Thread {
        id: thread_id.to_string(),
        subject,
        unread: any_unread,
        in_inbox,
        messages,
        drafts,
        me: account.to_string(),
    })
}

fn format_header_addresses(value: Option<&Address<'_>>) -> String {
    let Some(address) = value else {
        return String::new();
    };
    address
        .iter()
        .filter_map(|addr| {
            let email = addr.address()?.trim();
            if email.is_empty() {
                return None;
            }
            match addr.name().map(str::trim).filter(|n| !n.is_empty()) {
                Some(name) => Some(format!("{name} <{email}>")),
                None => Some(email.to_string()),
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn parse_mime_fields(mime: &str) -> (String, String, String, String, String) {
    let Some(parsed) = MessageParser::default().parse(mime.as_bytes()) else {
        return (
            String::new(),
            String::new(),
            String::new(),
            String::new(),
            mime.trim().to_string(),
        );
    };
    let to = format_header_addresses(parsed.to());
    let cc = format_header_addresses(parsed.cc());
    let bcc = format_header_addresses(parsed.bcc());
    let subject = match parsed.header("Subject") {
        Some(HeaderValue::Text(text)) => text.trim().to_string(),
        _ => parsed.subject().unwrap_or_default().trim().to_string(),
    };
    let body = parsed
        .body_text(0)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    (to, cc, bcc, subject, body)
}

fn load_drafts(dir: &Path) -> Result<Vec<LocalDraft>, String> {
    let path = dir.join(DRAFTS_FILE);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(Vec::new());
    };
    serde_json::from_str::<DraftStore>(&raw)
        .map(|store| store.drafts)
        .map_err(|e| format!("Could not read saved Bloop drafts: {e}"))
}

fn save_drafts(dir: &Path, drafts: &[LocalDraft]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(
        &dir.join(DRAFTS_FILE),
        &DraftStore {
            drafts: drafts.to_vec(),
        },
        true,
    )
}

impl From<&LocalDraft> for Draft {
    fn from(d: &LocalDraft) -> Self {
        Draft {
            id: d.id.clone(),
            to: d.to.clone(),
            body: d.body.clone(),
            updated: d.updated,
            cc: d.cc.clone(),
            bcc: d.bcc.clone(),
            subject: d.subject.clone(),
            thread_id: d.thread_id.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowUp {
    pub id: String,
    pub account: String,
    pub subject: String,
    pub to: String,
    pub preview: String,
    pub waiting_since: i64,
    pub date: i64,
}

fn parse_follow_ups(value: &Value) -> Vec<FollowUp> {
    let mut items = Vec::new();
    for entry in value.as_array().into_iter().flatten() {
        let Some(id) = entry.get("id").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let account = entry
            .get("account")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let subject = strip_controls(
            entry
                .get("subject")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string();
        let to = strip_controls(&join_addresses(entry.get("to")));
        let preview = strip_controls(
            entry
                .get("preview")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string();
        let date = entry
            .get("date")
            .and_then(Value::as_str)
            .map(parse_date_ms)
            .unwrap_or(0);
        let waiting_since = entry
            .get("waiting_since")
            .and_then(Value::as_str)
            .map(parse_date_ms)
            .filter(|ms| *ms > 0)
            .unwrap_or(date);
        items.push(FollowUp {
            id: id.to_string(),
            account,
            subject,
            to,
            preview,
            waiting_since,
            date,
        });
    }
    items.sort_by_key(|item| std::cmp::Reverse(item.waiting_since));
    items
}

impl Bloop {
    pub fn path(&self) -> String {
        self.binary.to_string_lossy().into_owned()
    }

    fn call_tool(&self, tool: &str, payload: &Value) -> Result<Value, String> {
        let json_arg = serde_json::to_string(payload).map_err(|e| e.to_string())?;
        let args = vec![
            "call".to_string(),
            tool.to_string(),
            json_arg,
            "--json".to_string(),
        ];
        let output = crate::harness::exec_output_env_removing(
            &self.binary.to_string_lossy(),
            &args,
            None,
            &[("NO_COLOR", "1")],
            &[],
            TIMEOUT,
        )?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !output.status.success() {
            forget_accounts();
            return Err(explain(&String::from_utf8_lossy(&output.stderr), &stdout));
        }
        if stdout.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&stdout).map_err(|_| {
            forget_accounts();
            "Bloop returned an unreadable answer".to_string()
        })
    }

    fn load_accounts_cached(&self) -> Result<Vec<BloopAccount>, String> {
        if let Some(known) = ACCOUNTS.lock().ok().and_then(|a| a.clone()) {
            return Ok(known);
        }
        let listed = self.call_tool("list_accounts", &json!({}))?;
        let accounts = parse_accounts_raw(&listed);
        if accounts.is_empty() {
            return Err("Bloop.email has no connected email accounts yet".into());
        }
        if let Ok(mut known) = ACCOUNTS.lock() {
            *known = Some(accounts.clone());
        }
        Ok(accounts)
    }

    pub fn accounts(&self) -> Result<Vec<Account>, String> {
        Ok(self
            .load_accounts_cached()?
            .into_iter()
            .map(|a| a.account)
            .collect())
    }

    pub fn account(&self, id: &str) -> Result<String, String> {
        let accounts = self.accounts()?;
        let id = id.trim();
        if id.is_empty() {
            return accounts
                .into_iter()
                .next()
                .map(|a| a.id)
                .ok_or_else(|| "Bloop.email has no connected email accounts yet".into());
        }
        accounts
            .into_iter()
            .find(|a| a.id.eq_ignore_ascii_case(id) || a.email.eq_ignore_ascii_case(id))
            .map(|a| a.id)
            .ok_or_else(|| format!("Mailbox {id} is not connected in Bloop.email"))
    }

    pub fn unread(&self, wanted: &[String]) -> MailUnreadSummary {
        let mut summary = MailUnreadSummary::default();
        // Fresh read from Bloop so the unread badge reflects recent changes.
        let listed = match self.call_tool("list_accounts", &json!({})) {
            Ok(v) => parse_accounts_raw(&v),
            Err(_) => return summary,
        };
        for item in listed {
            let matches = wanted
                .iter()
                .any(|w| w.eq_ignore_ascii_case(&item.account.id));
            if matches && item.unread_in_inbox > 0 {
                summary.total = summary.total.saturating_add(item.unread_in_inbox);
                summary
                    .by_account
                    .insert(item.account.id, item.unread_in_inbox);
            }
        }
        summary
    }

    pub fn list(
        &self,
        query: &str,
        wanted: &[String],
        page_tokens: &HashMap<String, String>,
        paged: bool,
        per_account: usize,
    ) -> Result<MailPage, String> {
        let mut page = MailPage {
            threads: Vec::new(),
            next_page_tokens: HashMap::new(),
            errors: Vec::new(),
        };
        let limit = per_account.clamp(1, 50);

        match parse_query(query) {
            BloopQuery::Mailbox {
                mailbox,
                unread_only,
            } => {
                for account in wanted {
                    let offset = match page_tokens.get(account) {
                        Some(tok) => tok.parse::<usize>().unwrap_or(0),
                        None if paged => continue,
                        None => 0,
                    };
                    let mut payload = json!({
                        "account": account,
                        "mailbox": mailbox,
                        "limit": limit,
                        "offset": offset,
                    });
                    if unread_only {
                        payload["unread_only"] = json!(true);
                    }
                    match self.call_tool("list_emails", &payload) {
                        Ok(value) => {
                            let items = value.as_array().cloned().unwrap_or_default();
                            let count = items.len();
                            for item in &items {
                                if let Some((acc, thread)) = parse_summary(item) {
                                    let row_account = if acc.is_empty() {
                                        account.clone()
                                    } else {
                                        acc
                                    };
                                    page.threads.push(MailRow {
                                        account: row_account,
                                        thread,
                                    });
                                }
                            }
                            if count >= limit {
                                page.next_page_tokens
                                    .insert(account.clone(), (offset + count).to_string());
                            }
                        }
                        Err(message) => page.errors.push(AccountError {
                            account: account.clone(),
                            message,
                        }),
                    }
                }
                if mailbox == "drafts" && !paged {
                    if let Ok(local) = self.local_drafts_for(wanted) {
                        for d in local {
                            let thread_id = if d.thread_id.is_empty() {
                                d.id.clone()
                            } else {
                                d.thread_id.clone()
                            };
                            if page.threads.iter().any(|r| r.thread.id == thread_id) {
                                continue;
                            }
                            page.threads.push(MailRow {
                                account: d.account.clone(),
                                thread: ThreadSummary {
                                    id: thread_id,
                                    subject: d.subject.clone(),
                                    from: d.account.clone(),
                                    snippet: truncate(&d.body, 200),
                                    date: d.updated,
                                    unread: false,
                                    in_inbox: false,
                                    message_count: 1,
                                },
                            });
                        }
                    }
                }
            }
            BloopQuery::Search(q) => {
                let offset = wanted
                    .first()
                    .and_then(|a| page_tokens.get(a))
                    .and_then(|t| t.parse::<usize>().ok())
                    .unwrap_or(0);
                if paged && offset == 0 {
                    return Ok(page);
                }
                let search_limit = (limit * wanted.len().max(1)).clamp(1, 50);
                let payload = json!({
                    "query": q,
                    "limit": search_limit,
                    "offset": offset,
                });
                let value = self.call_tool("search_emails", &payload)?;
                let items = value.as_array().cloned().unwrap_or_default();
                let count = items.len();
                for item in &items {
                    if let Some((acc, thread)) = parse_summary(item) {
                        if wanted.is_empty()
                            || wanted.iter().any(|w| w.eq_ignore_ascii_case(&acc))
                        {
                            page.threads.push(MailRow {
                                account: acc,
                                thread,
                            });
                        }
                    }
                }
                if count >= search_limit {
                    if let Some(first) = wanted.first() {
                        page.next_page_tokens
                            .insert(first.clone(), (offset + count).to_string());
                    }
                }
            }
        }

        page.threads
            .sort_by_key(|row| std::cmp::Reverse(row.thread.date));
        Ok(page)
    }

    pub fn labels(&self) -> Result<Vec<String>, String> {
        let value = self.call_tool("list_labels", &json!({}))?;
        Ok(value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect())
    }

    pub fn follow_ups(&self, limit: usize) -> Result<Vec<FollowUp>, String> {
        let limit = limit.clamp(1, 50);
        let value = self.call_tool("list_follow_ups", &json!({ "limit": limit }))?;
        Ok(parse_follow_ups(&value))
    }

    pub fn mark_follow_up_done(&self, id: &str) -> Result<(), String> {
        self.call_tool("mark_follow_up_done", &json!({ "ids": id }))?;
        Ok(())
    }

    fn local_drafts_for(&self, accounts: &[String]) -> Result<Vec<LocalDraft>, String> {
        let _guard = DRAFTS_LOCK.lock().map_err(|_| "Draft store lock poisoned")?;
        let drafts = load_drafts(&self.data_dir)?;
        Ok(drafts
            .into_iter()
            .filter(|d| {
                accounts.is_empty()
                    || accounts.iter().any(|a| a.eq_ignore_ascii_case(&d.account))
            })
            .collect())
    }

    pub fn read(&self, account: &str, thread_id: &str) -> Result<Thread, String> {
        let local_drafts = {
            let _guard = DRAFTS_LOCK.lock().map_err(|_| "Draft store lock poisoned")?;
            load_drafts(&self.data_dir).unwrap_or_default()
        };

        // A standalone local draft created in Compose or by an Irgat.
        if thread_id.starts_with(LOCAL_DRAFT_PREFIX) {
            if let Some(d) = local_drafts.iter().find(|d| d.id == thread_id) {
                return Ok(Thread {
                    id: d.id.clone(),
                    subject: d.subject.clone(),
                    unread: false,
                    in_inbox: false,
                    messages: Vec::new(),
                    drafts: vec![Draft::from(d)],
                    me: account.to_string(),
                });
            }
        }

        let raw = self.call_tool("read_thread", &json!({ "id": thread_id }))?;
        let mut thread_drafts: Vec<Draft> = local_drafts
            .iter()
            .filter(|d| {
                d.thread_id == thread_id && d.account.eq_ignore_ascii_case(account)
            })
            .map(Draft::from)
            .collect();
        thread_drafts.sort_by_key(|d| d.updated);
        parse_thread(&raw, thread_id, account, thread_drafts)
    }

    pub fn save_draft(
        &self,
        account: &str,
        thread_id: Option<&str>,
        draft_id: Option<&str>,
        mime: &str,
    ) -> Result<Draft, String> {
        let (to, cc, bcc, subject, body) = parse_mime_fields(mime);
        let now = now_millis() as i64;
        let _guard = DRAFTS_LOCK.lock().map_err(|_| "Draft store lock poisoned")?;
        let mut drafts = load_drafts(&self.data_dir)?;
        let id = draft_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{LOCAL_DRAFT_PREFIX}{}", uuid::Uuid::new_v4().simple()));

        let entry = LocalDraft {
            id: id.clone(),
            account: account.to_string(),
            thread_id: thread_id.unwrap_or_default().to_string(),
            to,
            cc,
            bcc,
            subject,
            body,
            updated: now,
        };
        if let Some(slot) = drafts.iter_mut().find(|d| d.id == id) {
            *slot = entry.clone();
        } else {
            drafts.push(entry.clone());
        }
        save_drafts(&self.data_dir, &drafts)?;
        Ok(Draft::from(&entry))
    }

    pub fn delete_draft(&self, _account: &str, draft_id: &str) -> Result<(), String> {
        let _guard = DRAFTS_LOCK.lock().map_err(|_| "Draft store lock poisoned")?;
        let mut drafts = load_drafts(&self.data_dir)?;
        let before = drafts.len();
        drafts.retain(|d| d.id != draft_id);
        if drafts.len() != before {
            save_drafts(&self.data_dir, &drafts)?;
            return Ok(());
        }
        drop(_guard);
        if !draft_id.starts_with(LOCAL_DRAFT_PREFIX) {
            self.call_tool("trash_emails", &json!({ "ids": draft_id }))?;
        }
        Ok(())
    }

    pub fn send_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        let draft = {
            let _guard = DRAFTS_LOCK.lock().map_err(|_| "Draft store lock poisoned")?;
            load_drafts(&self.data_dir)?
                .into_iter()
                .find(|d| d.id == draft_id)
                .ok_or_else(|| "This draft is no longer saved".to_string())?
        };

        if !draft.thread_id.is_empty() && !draft.thread_id.starts_with(LOCAL_DRAFT_PREFIX) {
            let mut payload = json!({
                "id": draft.thread_id,
                "from": account,
                "body": draft.body,
            });
            if !draft.cc.trim().is_empty() {
                payload["cc"] = json!(draft.cc);
            }
            self.call_tool("reply_to_email", &payload)?;
        } else {
            let mut payload = json!({
                "from": account,
                "to": draft.to,
                "subject": draft.subject,
                "body": draft.body,
            });
            if !draft.cc.trim().is_empty() {
                payload["cc"] = json!(draft.cc);
            }
            if !draft.bcc.trim().is_empty() {
                payload["bcc"] = json!(draft.bcc);
            }
            self.call_tool("send_email", &payload)?;
        }

        let _guard = DRAFTS_LOCK.lock().map_err(|_| "Draft store lock poisoned")?;
        let mut drafts = load_drafts(&self.data_dir)?;
        drafts.retain(|d| d.id != draft_id);
        save_drafts(&self.data_dir, &drafts)?;
        Ok(())
    }

    pub fn modify(&self, _account: &str, thread_id: &str, action: &str) -> Result<(), String> {
        match action {
            "read" => {
                self.call_tool("mark_emails", &json!({ "ids": thread_id, "as": "read" }))?;
            }
            "unread" => {
                self.call_tool("mark_emails", &json!({ "ids": thread_id, "as": "unread" }))?;
            }
            "archive" => {
                self.call_tool("archive_emails", &json!({ "ids": thread_id }))?;
            }
            "trash" => {
                self.call_tool("trash_emails", &json!({ "ids": thread_id }))?;
            }
            "untrash" => {
                self.call_tool(
                    "move_emails",
                    &json!({ "ids": thread_id, "folder": "Inbox" }),
                )?;
            }
            _ => return Err("Unknown mail action".into()),
        }
        Ok(())
    }

    pub fn download_attachment(
        &self,
        _account: &str,
        message_id: &str,
        _attachment_id: &str,
        filename: &str,
        dir: &Path,
    ) -> Result<String, String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut args = vec!["save".to_string(), message_id.to_string()];
        if !filename.trim().is_empty() {
            args.push(filename.to_string());
        }
        args.push("--to".to_string());
        args.push(dir.to_string_lossy().into_owned());
        let output = crate::harness::exec_output_env_removing(
            &self.binary.to_string_lossy(),
            &args,
            None,
            &[("NO_COLOR", "1")],
            &[],
            TIMEOUT,
        )?;
        if !output.status.success() {
            return Err(explain(
                &String::from_utf8_lossy(&output.stderr),
                &String::from_utf8_lossy(&output.stdout),
            ));
        }
        let target = dir.join(filename);
        if target.is_file() {
            return Ok(target.to_string_lossy().into_owned());
        }
        Ok(dir.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bloop_accounts_sorted_and_deduplicated() {
        let raw = json!([
            { "email": "ops@serverhop.net", "provider": "IMAP", "unread_in_inbox": 4 },
            { "email": "boss@gmail.com", "provider": "Gmail", "unread_in_inbox": 2 },
            { "email": "BOSS@gmail.com", "provider": "Gmail", "unread_in_inbox": 9 }
        ]);
        let parsed = parse_accounts_raw(&raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].account.id, "boss@gmail.com");
        assert_eq!(parsed[0].account.provider, "bloop");
        assert_eq!(parsed[0].unread_in_inbox, 2);
        assert_eq!(parsed[1].account.id, "ops@serverhop.net");
        assert_eq!(parsed[1].unread_in_inbox, 4);
    }

    #[test]
    fn maps_gmail_folder_queries_to_bloop() {
        assert_eq!(
            parse_query("in:inbox"),
            BloopQuery::Mailbox {
                mailbox: "inbox",
                unread_only: false
            }
        );
        assert_eq!(
            parse_query("is:unread"),
            BloopQuery::Mailbox {
                mailbox: "inbox",
                unread_only: true
            }
        );
        assert_eq!(
            parse_query("in:sent"),
            BloopQuery::Mailbox {
                mailbox: "sent",
                unread_only: false
            }
        );
        assert_eq!(
            parse_query("in:drafts"),
            BloopQuery::Mailbox {
                mailbox: "drafts",
                unread_only: false
            }
        );
        assert_eq!(
            parse_query("-in:spam -in:trash"),
            BloopQuery::Mailbox {
                mailbox: "all",
                unread_only: false
            }
        );
        assert_eq!(parse_query("label:\"Receipts\""), BloopQuery::Search("Receipts"));
        assert_eq!(
            parse_query("invoice from Stripe"),
            BloopQuery::Search("invoice from Stripe")
        );
    }

    #[test]
    fn parses_rfc3339_dates_to_millis() {
        assert_eq!(parse_date_ms("2026-12-14T21:13:53Z"), 1_797_282_833_000);
        assert_eq!(parse_date_ms(""), 0);
        assert_eq!(parse_date_ms("not-a-date"), 0);
    }

    #[test]
    fn parses_bloop_thread_and_attachments() {
        let raw = json!({
            "emails": [
                {
                    "id": "FB9F6FF3.1.2.SU5CT1g",
                    "account": "boss@gmail.com",
                    "from": "Alice <alice@example.com>",
                    "to": ["boss@gmail.com"],
                    "cc": ["team@example.com"],
                    "date": "2026-12-14T21:13:53Z",
                    "subject": "Server invoice",
                    "mailbox": "inbox",
                    "unread": true,
                    "text": "Hi Boss,\n\nAttached is the invoice.",
                    "attachments": [
                        { "name": "invoice.pdf", "mime_type": "application/pdf", "size": 2048 }
                    ]
                }
            ]
        });
        let thread = parse_thread(&raw, "FB9F6FF3.1.2.SU5CT1g", "boss@gmail.com", vec![]).unwrap();
        assert_eq!(thread.subject, "Server invoice");
        assert!(thread.unread);
        assert!(thread.in_inbox);
        assert_eq!(thread.messages.len(), 1);
        assert_eq!(thread.messages[0].attachments, vec!["invoice.pdf"]);
        assert_eq!(thread.messages[0].attachment_items[0].size, 2048);
        assert_eq!(thread.messages[0].body, "Hi Boss,\n\nAttached is the invoice.");
    }

    #[test]
    fn local_draft_store_roundtrips_and_handles_legacy_partial_json() {
        let tmp = std::env::temp_dir().join(format!(
            "irgatos-bloop-drafts-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp).unwrap();

        // Backwards-compatibility: missing optional fields default cleanly.
        std::fs::write(
            tmp.join(DRAFTS_FILE),
            r#"{"drafts":[{"id":"bloop-draft-1","account":"a@b.com","body":"Hello"}]}"#,
        )
        .unwrap();
        let loaded = load_drafts(&tmp).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "bloop-draft-1");
        assert_eq!(loaded[0].thread_id, "");
        assert_eq!(loaded[0].body, "Hello");

        // Atomic write + MIME parsing round-trip.
        let mime = "From: a@b.com\r\nTo: Alice <alice@example.com>\r\nCc: ops@example.com\r\nSubject: Re: Status\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nAll systems green.";
        let (to, cc, bcc, subject, body) = parse_mime_fields(mime);
        assert_eq!(to, "Alice <alice@example.com>");
        assert_eq!(cc, "ops@example.com");
        assert_eq!(bcc, "");
        assert_eq!(subject, "Re: Status");
        assert_eq!(body, "All systems green.");

        let bloop = Bloop {
            binary: PathBuf::from("/usr/bin/true"),
            data_dir: tmp.clone(),
        };
        let saved = bloop
            .save_draft("a@b.com", Some("FB9F6FF3.1.2.SU5CT1g"), None, mime)
            .unwrap();
        assert!(saved.id.starts_with(LOCAL_DRAFT_PREFIX));
        assert_eq!(saved.subject, "Re: Status");
        assert_eq!(saved.body, "All systems green.");

        let updated = bloop
            .save_draft(
                "a@b.com",
                Some("FB9F6FF3.1.2.SU5CT1g"),
                Some(&saved.id),
                mime,
            )
            .unwrap();
        assert_eq!(updated.id, saved.id);

        bloop.delete_draft("a@b.com", &saved.id).unwrap();
        let remaining = load_drafts(&tmp).unwrap();
        assert_eq!(remaining.len(), 1); // only bloop-draft-1 left

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_bloop_follow_ups_newest_first() {
        let raw = json!([
            {
                "id": "FB9F6FF3.1.1.U2VudA",
                "account": "boss@gmail.com",
                "to": ["vendor@example.com"],
                "subject": "Quote request",
                "preview": "Could you send the updated quote?",
                "date": "2026-12-08T10:00:00Z",
                "waiting_since": "2026-12-08T10:00:00Z"
            },
            {
                "id": "FB9F6FF3.1.2.U2VudA",
                "account": "boss@gmail.com",
                "to": ["client@example.com"],
                "subject": "Migration window",
                "preview": "Does Sunday 02:00 UTC work?",
                "date": "2026-12-12T10:00:00Z",
                "waiting_since": "2026-12-12T10:00:00Z"
            }
        ]);
        let parsed = parse_follow_ups(&raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "FB9F6FF3.1.2.U2VudA");
        assert_eq!(parsed[0].to, "client@example.com");
        assert_eq!(parsed[1].id, "FB9F6FF3.1.1.U2VudA");
        assert!(parsed[0].waiting_since > parsed[1].waiting_since);
    }
}
