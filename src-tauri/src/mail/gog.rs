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
/// Drafts read per page, and how many pages: Gmail lists drafts newest
/// first, so an old thread's draft can sit far past the first page.
const DRAFT_PAGE: usize = 100;
const DRAFT_PAGES: usize = 5;
/// The variable that makes gog refuse to send, removed only for the Send
/// button's own command.
const NO_SEND_ENV: &str = "GOG_GMAIL_NO_SEND";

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
    forget_accounts();
    if let Ok(mut missing) = MISSING_SINCE.lock() {
        *missing = None;
    }
}

/// Forgets the cached accounts only: a command that failed may mean a
/// Google sign-in was added, removed or expired since they were read.
fn forget_accounts() {
    if let Ok(mut accounts) = ACCOUNTS.lock() {
        *accounts = None;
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
    let text = if stderr.trim().is_empty() {
        stdout
    } else {
        stderr
    };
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
        if accounts
            .iter()
            .any(|a| a.email.eq_ignore_ascii_case(&email))
        {
            continue;
        }
        accounts.push(Account {
            id: email.clone(),
            email,
            provider: "gmail".into(),
        });
    }
    accounts.sort_by_key(|a| a.email.to_lowercase());
    accounts
}

/// Labels added and removed for a Mail page action. Trash is Gmail's Trash
/// label, which Gmail empties after 30 days; nothing deletes permanently.
/// Undo adds Inbox back, so the thread returns where it was, not just to
/// All Mail.
pub fn action_labels(action: &str) -> Result<(Labels, Labels), String> {
    const NONE: Labels = &[];
    const INBOX: Labels = &["INBOX"];
    match action {
        "read" => Ok((NONE, &["UNREAD"])),
        "unread" => Ok((&["UNREAD"], NONE)),
        "archive" => Ok((NONE, &["INBOX"])),
        "trash" => Ok((&["TRASH"], NONE)),
        "untrash" => Ok((INBOX, &["TRASH"])),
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

/// One account's page when nothing in it could be read.
fn failed_page(account: &str, error: String) -> Value {
    json!({ "account": account, "threads": [], "next": null, "error": error })
}

/// The page token saved for `account`, whatever its case: the page comes
/// back keyed by the address gog used, and a mailbox is one mailbox in any
/// case.
fn account_page_token<'a>(
    page_tokens: &'a HashMap<String, String>,
    account: &str,
) -> Option<&'a str> {
    page_tokens
        .get(account)
        .or_else(|| {
            page_tokens
                .iter()
                .find(|(id, _)| id.eq_ignore_ascii_case(account))
                .map(|(_, token)| token)
        })
        .map(String::as_str)
        .filter(|token| !token.is_empty())
}

/// The thread a listed draft belongs to: gog hands it over flat, Gmail's own
/// shape nests it under `message`.
fn draft_thread(draft: &Value) -> Option<&str> {
    draft
        .get("threadId")
        .or_else(|| draft.pointer("/message/threadId"))
        .and_then(Value::as_str)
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
        // The Send button's command is the one that may send, so a
        // GOG_GMAIL_NO_SEND inherited from the login shell must not refuse it.
        let unset: &[&str] = if may_send { &[NO_SEND_ENV] } else { &[] };
        let output = crate::harness::exec_output_env_removing(
            &self.binary.to_string_lossy(),
            &all,
            None,
            // Raw JSON as Gmail returns it: Irgatos fences mail for agents itself.
            &[("GOG_WRAP_UNTRUSTED", "0"), ("NO_COLOR", "1")],
            unset,
            TIMEOUT,
        )?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        if !output.status.success() {
            // A sign-in may have expired or been removed: read them again.
            forget_accounts();
            return Err(explain(&String::from_utf8_lossy(&output.stderr), &stdout));
        }
        if stdout.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&stdout).map_err(|_| {
            forget_accounts();
            "gog returned an unreadable answer".to_string()
        })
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
        let answer = self.run(
            Some(account),
            &["gmail", "thread", "get", "--", thread_id],
            false,
        )?;
        answer
            .get("thread")
            .cloned()
            .filter(|t| !t.is_null())
            .ok_or_else(|| "Gmail did not return this thread".into())
    }

    /// One account's page in the shape `merge_pages` reads.
    fn page(&self, account: &str, query: &str, max: usize, page_token: Option<&str>) -> Value {
        let query = if query.trim().is_empty() {
            ALL_MAIL
        } else {
            query.trim()
        };
        let listed = match self.search(account, query, max, page_token, true) {
            Ok(listed) => listed,
            // gog before 0.48 has no `--ids-only`; the plain search lists the
            // same threads, only with a detail fetch of its own.
            Err(error) if error.to_ascii_lowercase().contains("flag") => {
                match self.search(account, query, max, page_token, false) {
                    Ok(listed) => listed,
                    Err(error) => return failed_page(account, error),
                }
            }
            Err(error) => return failed_page(account, error),
        };
        let ids: Vec<String> = listed
            .get("threads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut threads = Vec::new();
        let mut failures = Vec::new();
        for result in parallel(&ids, PARALLEL, |id| self.thread(account, id)) {
            match result {
                Ok(thread) => threads.push(thread),
                Err(error) => failures.push(error),
            }
        }
        // A thread Gmail would not hand over is left out, not fatal: the
        // account only fails when every thread in the page did.
        if !ids.is_empty() && threads.is_empty() {
            let error = failures
                .into_iter()
                .next()
                .unwrap_or_else(|| "gog returned no thread".to_string());
            return failed_page(account, error);
        }
        let next = listed
            .get("nextPageToken")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty());
        json!({ "account": account, "threads": threads, "next": next })
    }

    /// One page of `gmail search`: only the thread ids when `ids_only`.
    fn search(
        &self,
        account: &str,
        query: &str,
        max: usize,
        page_token: Option<&str>,
        ids_only: bool,
    ) -> Result<Value, String> {
        let max = max.to_string();
        let mut args = vec!["gmail", "search", "--max", max.as_str()];
        if ids_only {
            args.push("--ids-only");
        }
        if let Some(token) = page_token {
            args.extend(["--page", token]);
        }
        args.extend(["--", query]);
        self.run(Some(account), &args, false)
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
            let token = account_page_token(page_tokens, account);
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

    /// The ids of `thread_id`'s drafts, up to `DRAFT_PAGES` pages deep.
    fn list_drafts(&self, account: &str, thread_id: &str) -> Result<Vec<String>, String> {
        let mut ids = Vec::new();
        let mut page_token: Option<String> = None;
        for _ in 0..DRAFT_PAGES {
            let max = DRAFT_PAGE.to_string();
            let mut args = vec!["gmail", "drafts", "list", "--max", max.as_str()];
            if let Some(token) = page_token.as_deref() {
                args.extend(["--page", token]);
            }
            let listed = self.run(Some(account), &args, false)?;
            for draft in listed
                .get("drafts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|d| draft_thread(d) == Some(thread_id))
            {
                if let Some(id) = draft.get("id").and_then(Value::as_str) {
                    ids.push(id.to_string());
                }
            }
            match listed
                .get("nextPageToken")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
            {
                Some(next) => page_token = Some(next.to_string()),
                None => break,
            }
        }
        Ok(ids)
    }

    /// The thread, the mailbox address and the drafts that belong to it.
    pub fn read(&self, account: &str, thread_id: &str) -> Result<Value, String> {
        let thread = self.thread(account, thread_id)?;
        let mine = self.list_drafts(account, thread_id)?;
        let mut drafts = Vec::new();
        for draft in parallel(&mine, PARALLEL, |id| self.draft(account, id)) {
            drafts.push(draft?);
        }
        Ok(json!({ "thread": thread, "me": account, "drafts": drafts }))
    }

    fn draft(&self, account: &str, draft_id: &str) -> Result<Value, String> {
        let answer = self.run(
            Some(account),
            &["gmail", "drafts", "get", "--", draft_id],
            false,
        )?;
        answer
            .get("draft")
            .cloned()
            .filter(|d| !d.is_null())
            .ok_or_else(|| "Gmail did not return the draft".into())
    }

    /// Saves `mime` (an RFC 822 message) as a draft, replacing `draft_id`
    /// when given, and returns the saved draft. `thread_id` is the thread a
    /// reply belongs to; None is a standalone draft of its own, which is
    /// what Compose and Forward write.
    pub fn save_draft(
        &self,
        account: &str,
        thread_id: Option<&str>,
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
        let args = save_args(&path, thread_id, draft_id);
        let saved = self.run(Some(account), &args, false)?;
        let id = draft_id_or(&saved, draft_id).ok_or("Gmail did not return the draft")?;
        self.draft(account, &id)
    }

    /// Deletes a draft Gmail holds. Never a message: only the draft the user
    /// asked to throw away leaves the mailbox, unsent.
    pub fn delete_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        self.run(Some(account), &delete_args(draft_id), false)?;
        Ok(())
    }

    pub fn send_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        self.run(
            Some(account),
            &["gmail", "drafts", "send", "--", draft_id],
            true,
        )?;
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

    /// Saves one attachment of a message into `dir` and returns its path. The
    /// name is one path segment, and an existing file is never overwritten.
    pub fn download_attachment(
        &self,
        account: &str,
        message_id: &str,
        attachment_id: &str,
        filename: &str,
        dir: &Path,
    ) -> Result<String, String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = unique_path(dir, &safe_filename(filename));
        let out = path.to_string_lossy().into_owned();
        let answer = self.run(
            Some(account),
            &[
                "gmail",
                "attachment",
                "--out",
                out.as_str(),
                "--",
                message_id,
                attachment_id,
            ],
            false,
        )?;
        let saved = answer
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or(&out)
            .to_string();
        if !Path::new(&saved).is_file() {
            return Err("gog did not save the attachment".into());
        }
        Ok(saved)
    }
}

/// `name` as one path segment: no directory part, no control characters and
/// no leading dot, so a download cannot land outside the folder it is for.
fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '\0' | ':'))
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim();
    let name: String = cleaned.chars().take(120).collect();
    if name.trim().is_empty() {
        "attachment".to_string()
    } else {
        name
    }
}

/// `dir/name`, with `-2`, `-3`… before the extension until it names a file
/// that does not exist yet.
fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() && !extension.is_empty() => {
            (stem, format!(".{extension}"))
        }
        _ => (name, String::new()),
    };
    let mut path = dir.join(name);
    let mut n = 2;
    while path.exists() && n <= 500 {
        path = dir.join(format!("{stem}-{n}{extension}"));
        n += 1;
    }
    if path.exists() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or_default();
        path = dir.join(format!("{stem}-{stamp}{extension}"));
    }
    path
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

/// The `gog gmail drafts` arguments that save the MIME file at `path`:
/// update when `draft_id` names one, create otherwise, and `--thread-id`
/// only for a draft that belongs to a thread. A standalone draft — one
/// Compose or Forward wrote — carries no thread of its own.
fn save_args<'a>(
    path: &'a str,
    thread_id: Option<&'a str>,
    draft_id: Option<&'a str>,
) -> Vec<&'a str> {
    let mut args = vec![
        "gmail",
        "drafts",
        if draft_id.is_some() {
            "update"
        } else {
            "create"
        },
        "--raw-file",
        path,
    ];
    if let Some(thread_id) = thread_id.map(str::trim).filter(|id| !id.is_empty()) {
        args.extend(["--thread-id", thread_id]);
    }
    if let Some(draft_id) = draft_id {
        args.extend(["--", draft_id]);
    }
    args
}

/// The `gog gmail drafts delete` arguments for one draft.
fn delete_args(draft_id: &str) -> Vec<&str> {
    vec!["gmail", "drafts", "delete", "--", draft_id]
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
        let (add, remove) = action_labels("unread").unwrap();
        assert_eq!(add, ["UNREAD"]);
        assert!(remove.is_empty());
        assert_eq!(action_labels("archive").unwrap().1, ["INBOX"]);
        let (add, remove) = action_labels("trash").unwrap();
        assert_eq!(add, ["TRASH"]);
        assert!(remove.is_empty());
        // Undo puts the thread back in Inbox, where its mail was.
        let (add, remove) = action_labels("untrash").unwrap();
        assert_eq!(add, ["INBOX"]);
        assert_eq!(remove, ["TRASH"]);
        assert!(action_labels("delete").is_err());
    }

    #[test]
    fn finds_a_page_token_in_any_case() {
        let tokens = HashMap::from([
            ("Turel@Gmail.com".to_string(), "p1".to_string()),
            ("empty@x".to_string(), String::new()),
        ]);
        assert_eq!(account_page_token(&tokens, "Turel@Gmail.com"), Some("p1"));
        assert_eq!(account_page_token(&tokens, "turel@gmail.com"), Some("p1"));
        // An empty token is no token: the account has no next page.
        assert_eq!(account_page_token(&tokens, "empty@x"), None);
        assert_eq!(account_page_token(&tokens, "other@x"), None);
    }

    #[test]
    fn reads_the_thread_of_a_listed_draft_in_either_shape() {
        assert_eq!(
            draft_thread(&json!({"id": "d", "threadId": "t1"})),
            Some("t1")
        );
        assert_eq!(
            draft_thread(&json!({"id": "d", "message": {"threadId": "t2"}})),
            Some("t2")
        );
        assert_eq!(draft_thread(&json!({"id": "d"})), None);
    }

    #[test]
    fn keeps_downloaded_names_to_one_segment() {
        assert_eq!(safe_filename("Fatura.pdf"), "Fatura.pdf");
        assert_eq!(safe_filename("../../etc/passwd"), "passwd");
        assert_eq!(safe_filename("C:\\Windows\\evil.exe"), "evil.exe");
        assert_eq!(safe_filename(" .hidden "), "hidden");
        assert_eq!(safe_filename("a\r\nb.pdf"), "ab.pdf");
        assert_eq!(safe_filename("   "), "attachment");
        assert_eq!(safe_filename(&"F".repeat(400)).chars().count(), 120);
    }

    #[test]
    fn never_overwrites_a_downloaded_file() {
        let dir = tempfile::tempdir().unwrap();
        let first = unique_path(dir.path(), "Fatura.pdf");
        assert_eq!(first, dir.path().join("Fatura.pdf"));
        std::fs::write(&first, b"one").unwrap();
        let second = unique_path(dir.path(), "Fatura.pdf");
        assert_eq!(second, dir.path().join("Fatura-2.pdf"));
        std::fs::write(&second, b"two").unwrap();
        assert_eq!(
            unique_path(dir.path(), "Fatura.pdf"),
            dir.path().join("Fatura-3.pdf")
        );
        // A name without an extension keeps all of it.
        let plain = unique_path(dir.path(), "notes");
        assert_eq!(plain, dir.path().join("notes"));
    }

    #[test]
    fn finds_the_saved_draft_id() {
        assert_eq!(draft_id(&json!({"draftId": "r1"})).as_deref(), Some("r1"));
        assert_eq!(
            draft_id(&json!({"result": {"draftId": "r2"}})).as_deref(),
            Some("r2")
        );
        assert_eq!(draft_id_or(&json!({}), Some("old")).as_deref(), Some("old"));
    }

    #[test]
    fn a_standalone_draft_carries_no_thread_id() {
        // Compose and Forward: `gog gmail drafts create --raw-file <path>`.
        assert_eq!(
            save_args("/tmp/m.eml", None, None),
            ["gmail", "drafts", "create", "--raw-file", "/tmp/m.eml"]
        );
        // An empty thread id is no thread id at all.
        assert_eq!(
            save_args("/tmp/m.eml", Some("  "), None),
            ["gmail", "drafts", "create", "--raw-file", "/tmp/m.eml"]
        );
        // A reply belongs to its thread.
        assert_eq!(
            save_args("/tmp/m.eml", Some("t1"), None),
            [
                "gmail",
                "drafts",
                "create",
                "--raw-file",
                "/tmp/m.eml",
                "--thread-id",
                "t1"
            ]
        );
        // Editing the draft the thread already has.
        assert_eq!(
            save_args("/tmp/m.eml", Some("t1"), Some("r1")),
            [
                "gmail",
                "drafts",
                "update",
                "--raw-file",
                "/tmp/m.eml",
                "--thread-id",
                "t1",
                "--",
                "r1"
            ]
        );
        // Editing a standalone draft keeps it standalone.
        assert_eq!(
            save_args("/tmp/m.eml", None, Some("r1")),
            [
                "gmail",
                "drafts",
                "update",
                "--raw-file",
                "/tmp/m.eml",
                "--",
                "r1"
            ]
        );
    }

    #[test]
    fn deleting_a_draft_names_exactly_one_draft() {
        assert_eq!(delete_args("r1"), ["gmail", "drafts", "delete", "--", "r1"]);
        // The id is the only value after `--`, so a flag-shaped one is a
        // value and not a new option.
        assert_eq!(
            delete_args("--thread-id"),
            ["gmail", "drafts", "delete", "--", "--thread-id"]
        );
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
        assert_eq!(
            parallel(&items, 3, |n| n * 2),
            (0..10).map(|n| n * 2).collect::<Vec<_>>()
        );
    }
}
