//! Gmail through gog (gogcli) on this Mac. Google sign-ins stay in the
//! macOS Keychain under gog, so Irgatos holds no mail credential and no
//! server sits between the Mac and Gmail. Each call runs one fixed gog
//! command with `--json`; values are separate arguments, never a shell line.
//!
//! Every command except sending runs with `--gmail-no-send`, so gog itself
//! refuses to send even if a command were wrong. Sending is only reachable
//! from the Mail page's Send button.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::executor::Account;

const BINARY: &str = "gog";
const TIMEOUT: Duration = Duration::from_secs(60);
/// Threads of one account fetched at once; each is its own gog run.
const PARALLEL: usize = 6;
/// Gmail's own list without a search: everything but Spam and Trash.
const ALL_MAIL: &str = "-in:spam -in:trash";

/// Where gog was found last time.
static BINARY_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
/// When gog was last looked for and not found; the login shell is not
/// asked again for a minute.
static MISSING_SINCE: Mutex<Option<Instant>> = Mutex::new(None);
const MISSING_RECHECK: Duration = Duration::from_secs(60);
/// The Gmail accounts found last time, so calls skip `gog auth list`.
static ACCOUNTS: Mutex<Option<Vec<Account>>> = Mutex::new(None);

/// Forgets the cached binary and accounts: the next call looks again.
pub fn forget() {
    if let Ok(mut path) = BINARY_PATH.lock() {
        *path = None;
    }
    if let Ok(mut accounts) = ACCOUNTS.lock() {
        *accounts = None;
    }
    if let Ok(mut missing) = MISSING_SINCE.lock() {
        *missing = None;
    }
}

pub struct Gog {
    binary: PathBuf,
}

fn candidates(home: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = vec![
        PathBuf::from("/opt/homebrew/bin").join(BINARY),
        PathBuf::from("/usr/local/bin").join(BINARY),
    ];
    if let Some(home) = home {
        paths.push(home.join("go/bin").join(BINARY));
        paths.push(home.join(".local/bin").join(BINARY));
    }
    paths
}

/// gog, when it is installed.
pub fn find() -> Option<Gog> {
    if let Some(binary) = BINARY_PATH.lock().ok().and_then(|p| p.clone()) {
        if binary.is_file() {
            return Some(Gog { binary });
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
    Some(Gog { binary })
}

/// The first useful line of what gog printed on failure.
fn explain(stderr: &str, stdout: &str) -> String {
    let text = if stderr.trim().is_empty() { stdout } else { stderr };
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("gog failed");
    let line = line.trim_start_matches("Error:").trim();
    let short: String = line.chars().take(300).collect();
    format!("gog: {short}")
}

/// The draft id in a create or update answer.
fn draft_id(answer: &Value) -> Option<String> {
    [answer, answer.get("result").unwrap_or(&Value::Null)]
        .iter()
        .find_map(|v| {
            v.get("draftId")
                .or_else(|| v.get("draft_id"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
}

/// Accounts from `gog auth list --json` that can read Gmail, one per address.
pub fn parse_accounts(listed: &Value) -> Vec<Account> {
    let mut accounts: Vec<Account> = Vec::new();
    for item in listed
        .get("accounts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let email = item
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        if email.is_empty() {
            continue;
        }
        // Accounts signed in only for other Google services are left out.
        let services: Vec<&str> = item
            .get("services")
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if !services.is_empty() && !services.iter().any(|s| s.eq_ignore_ascii_case("gmail")) {
            continue;
        }
        if accounts.iter().any(|a| a.email.eq_ignore_ascii_case(&email)) {
            continue;
        }
        accounts.push(Account {
            id: email.clone(),
            email,
        });
    }
    accounts.sort_by_key(|a| a.email.to_lowercase());
    accounts
}

/// Labels added and removed for a Mail page action. Trash is Gmail's Trash
/// label, which Gmail empties after 30 days; nothing deletes permanently.
pub fn action_labels(action: &str) -> Result<(Labels, Labels), String> {
    const NONE: Labels = &[];
    match action {
        "read" => Ok((NONE, &["UNREAD"])),
        "archive" => Ok((NONE, &["INBOX"])),
        "trash" => Ok((&["TRASH"], NONE)),
        "untrash" => Ok((NONE, &["TRASH"])),
        _ => Err("Unknown mail action".into()),
    }
}

type Labels = &'static [&'static str];

/// `f` over `items`, at most `limit` at a time, results in order.
fn parallel<T: Sync, R: Send>(items: &[T], limit: usize, f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let mut out = Vec::with_capacity(items.len());
    for chunk in items.chunks(limit.max(1)) {
        std::thread::scope(|scope| {
            let handles: Vec<_> = chunk.iter().map(|item| scope.spawn(|| f(item))).collect();
            for handle in handles {
                if let Ok(result) = handle.join() {
                    out.push(result);
                }
            }
        });
    }
    out
}

impl Gog {
    pub fn path(&self) -> String {
        self.binary.to_string_lossy().into_owned()
    }

    /// One gog command for `account`. `may_send` is only true for the Send
    /// button's command; everything else runs with `--gmail-no-send`.
    fn run(&self, account: Option<&str>, args: &[&str], may_send: bool) -> Result<Value, String> {
        let mut all: Vec<String> = ["--json", "--no-input", "--color", "never"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        if !may_send {
            all.push("--gmail-no-send".into());
        }
        if let Some(account) = account {
            all.push("--account".into());
            all.push(account.to_string());
        }
        all.extend(args.iter().map(|s| s.to_string()));
        let output = crate::harness::exec_output_env(
            &self.binary.to_string_lossy(),
            &all,
            None,
            // Raw JSON as Gmail returns it: Irgatos fences mail for agents itself.
            &[("GOG_WRAP_UNTRUSTED", "0"), ("NO_COLOR", "1")],
            TIMEOUT,
        )?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !output.status.success() {
            return Err(explain(&String::from_utf8_lossy(&output.stderr), &stdout));
        }
        if stdout.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&stdout).map_err(|_| "gog returned an unreadable answer".into())
    }

    /// Every Google account signed in to gog with Gmail.
    pub fn accounts(&self) -> Result<Vec<Account>, String> {
        if let Some(known) = ACCOUNTS.lock().ok().and_then(|a| a.clone()) {
            return Ok(known);
        }
        let accounts = parse_accounts(&self.run(None, &["auth", "list"], false)?);
        if accounts.is_empty() {
            return Err("gog has no Google account with Gmail yet".into());
        }
        if let Ok(mut known) = ACCOUNTS.lock() {
            *known = Some(accounts.clone());
        }
        Ok(accounts)
    }

    /// The address when `id` is one of the accounts; the first one for "".
    pub fn account(&self, id: &str) -> Result<String, String> {
        let accounts = self.accounts()?;
        if id.is_empty() {
            return accounts
                .first()
                .map(|a| a.id.clone())
                .ok_or_else(|| "gog has no Gmail account".into());
        }
        accounts
            .iter()
            .find(|a| a.id.eq_ignore_ascii_case(id))
            .map(|a| a.id.clone())
            .ok_or_else(|| "This Gmail account is no longer signed in to gog".into())
    }

    /// A whole thread as Gmail's `users.threads.get` (format full) gives it.
    fn thread(&self, account: &str, thread_id: &str) -> Result<Value, String> {
        let answer = self.run(Some(account), &["gmail", "thread", "get", "--", thread_id], false)?;
        answer
            .get("thread")
            .cloned()
            .filter(|t| !t.is_null())
            .ok_or_else(|| "Gmail did not return this thread".into())
    }

    /// One account's page in the shape `merge_pages` reads.
    fn page(&self, account: &str, query: &str, max: usize, page_token: Option<&str>) -> Value {
        let query = if query.trim().is_empty() { ALL_MAIL } else { query.trim() };
        let max = max.to_string();
        // Only the ids are used. `--ids-only` would skip gog's own detail
        // fetch, but released gog (0.47.1) does not have it yet.
        let mut args = vec!["gmail", "search", "--max", max.as_str()];
        if let Some(token) = page_token {
            args.extend(["--page", token]);
        }
        args.extend(["--", query]);
        let listed = match self.run(Some(account), &args, false) {
            Ok(listed) => listed,
            Err(error) => {
                return json!({ "account": account, "threads": [], "next": null, "error": error })
            }
        };
        let ids: Vec<String> = listed
            .get("threads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut threads = Vec::new();
        for result in parallel(&ids, PARALLEL, |id| self.thread(account, id)) {
            match result {
                Ok(thread) => threads.push(thread),
                Err(error) => {
                    return json!({ "account": account, "threads": [], "next": null, "error": error })
                }
            }
        }
        let next = listed
            .get("nextPageToken")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty());
        json!({ "account": account, "threads": threads, "next": next })
    }

    /// Threads of several accounts. With `paged`, only accounts that have a
    /// next page are read. One account failing does not hide the others.
    pub fn list(
        &self,
        query: &str,
        accounts: &[String],
        page_tokens: &HashMap<String, String>,
        paged: bool,
        per_account: usize,
    ) -> Value {
        let parts = parallel(accounts, accounts.len(), |account| {
            let token = page_tokens.get(account).map(String::as_str);
            if paged && token.is_none() {
                return json!({ "account": account, "threads": [], "next": null });
            }
            self.page(account, query, per_account, token)
        });
        Value::Array(parts)
    }

    /// The user's own labels (Gmail's folders) of several accounts, by name.
    /// An account that cannot be read adds none.
    pub fn labels(&self, accounts: &[String]) -> Vec<String> {
        parallel(accounts, accounts.len(), |account| {
            self.run(Some(account), &["gmail", "labels", "list"], false)
                .map(|listed| user_labels(&listed))
                .unwrap_or_default()
        })
        .into_iter()
        .flatten()
        .collect()
    }

    /// The thread, the mailbox address and the drafts that belong to it.
    pub fn read(&self, account: &str, thread_id: &str) -> Result<Value, String> {
        let thread = self.thread(account, thread_id)?;
        let listed = self.run(Some(account), &["gmail", "drafts", "list", "--max", "100"], false)?;
        let mine: Vec<String> = listed
            .get("drafts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|d| d.get("threadId").and_then(Value::as_str) == Some(thread_id))
            .filter_map(|d| d.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut drafts = Vec::new();
        for draft in parallel(&mine, PARALLEL, |id| self.draft(account, id)) {
            drafts.push(draft?);
        }
        Ok(json!({ "thread": thread, "me": account, "drafts": drafts }))
    }

    fn draft(&self, account: &str, draft_id: &str) -> Result<Value, String> {
        let answer = self.run(Some(account), &["gmail", "drafts", "get", "--", draft_id], false)?;
        answer
            .get("draft")
            .cloned()
            .filter(|d| !d.is_null())
            .ok_or_else(|| "Gmail did not return the draft".into())
    }

    /// Saves `mime` (an RFC 822 message) as the thread's draft, replacing
    /// `draft_id` when given, and returns the saved draft.
    pub fn save_draft(
        &self,
        account: &str,
        thread_id: &str,
        draft_id: Option<&str>,
        mime: &str,
    ) -> Result<Value, String> {
        let mut file = tempfile::Builder::new()
            .prefix("irgatos-mail-")
            .suffix(".eml")
            .tempfile()
            .map_err(|e| e.to_string())?;
        file.write_all(mime.as_bytes()).map_err(|e| e.to_string())?;
        file.flush().map_err(|e| e.to_string())?;
        let path = file.path().to_string_lossy().into_owned();
        let mut args = vec!["gmail", "drafts"];
        match draft_id {
            Some(id) => args.extend(["update", "--raw-file", path.as_str(), "--thread-id", thread_id, "--", id]),
            None => args.extend(["create", "--raw-file", path.as_str(), "--thread-id", thread_id]),
        }
        let saved = self.run(Some(account), &args, false)?;
        let id = draft_id_or(&saved, draft_id).ok_or("Gmail did not return the draft")?;
        self.draft(account, &id)
    }

    pub fn send_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        self.run(Some(account), &["gmail", "drafts", "send", "--", draft_id], true)?;
        Ok(())
    }

    pub fn modify(&self, account: &str, thread_id: &str, action: &str) -> Result<(), String> {
        let (add, remove) = action_labels(action)?;
        let mut args = vec!["gmail", "thread", "modify"];
        for label in add {
            args.extend(["--add-label", *label]);
        }
        for label in remove {
            args.extend(["--remove-label", *label]);
        }
        args.extend(["--", thread_id]);
        self.run(Some(account), &args, false)?;
        Ok(())
    }
}

/// Names of the user's own labels in a `labels list` answer.
pub fn user_labels(listed: &Value) -> Vec<String> {
    listed
        .get("labels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|l| l.get("type").and_then(Value::as_str) == Some("user"))
        .filter_map(|l| l.get("name").and_then(Value::as_str).map(str::to_string))
        .collect()
}

fn draft_id_or(saved: &Value, fallback: Option<&str>) -> Option<String> {
    draft_id(saved).or_else(|| fallback.map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_gmail_accounts_once_sorted() {
        let listed = json!({"accounts": [
            {"email": "turel@work.com", "services": ["gmail", "calendar"], "auth": "oauth"},
            {"email": "Turel@Gmail.com", "auth": "oauth"},
            {"email": "turel@gmail.com", "services": ["gmail"]},
            {"email": "drive-only@x.com", "services": ["drive"]},
            {"email": ""}
        ]});
        let emails: Vec<String> = parse_accounts(&listed).into_iter().map(|a| a.id).collect();
        assert_eq!(emails, ["Turel@Gmail.com", "turel@work.com"]);
        assert!(parse_accounts(&json!({})).is_empty());
    }

    #[test]
    fn actions_map_to_labels_and_never_delete() {
        let (add, remove) = action_labels("read").unwrap();
        assert!(add.is_empty());
        assert_eq!(remove, ["UNREAD"]);
        assert_eq!(action_labels("archive").unwrap().1, ["INBOX"]);
        let (add, remove) = action_labels("trash").unwrap();
        assert_eq!(add, ["TRASH"]);
        assert!(remove.is_empty());
        assert_eq!(action_labels("untrash").unwrap().1, ["TRASH"]);
        assert!(action_labels("delete").is_err());
    }

    #[test]
    fn finds_the_saved_draft_id() {
        assert_eq!(draft_id(&json!({"draftId": "r1"})).as_deref(), Some("r1"));
        assert_eq!(draft_id(&json!({"result": {"draftId": "r2"}})).as_deref(), Some("r2"));
        assert_eq!(draft_id_or(&json!({}), Some("old")).as_deref(), Some("old"));
    }

    #[test]
    fn keeps_only_the_users_own_labels() {
        let listed = json!({"labels": [
            {"id": "INBOX", "name": "INBOX", "type": "system"},
            {"id": "Label_1", "name": "Faturalar", "type": "user"},
            {"id": "Label_2", "name": "İş/Müşteriler", "type": "user"}
        ]});
        assert_eq!(user_labels(&listed), ["Faturalar", "İş/Müşteriler"]);
        assert!(user_labels(&json!({})).is_empty());
    }

    #[test]
    fn explains_failures_in_one_line() {
        assert_eq!(
            explain("\nError: invalid_grant: token expired\nmore", ""),
            "gog: invalid_grant: token expired"
        );
        assert_eq!(explain("", ""), "gog: gog failed");
    }

    #[test]
    fn runs_in_bounded_parallel_in_order() {
        let items: Vec<usize> = (0..10).collect();
        assert_eq!(parallel(&items, 3, |n| n * 2), (0..10).map(|n| n * 2).collect::<Vec<_>>());
    }
}
