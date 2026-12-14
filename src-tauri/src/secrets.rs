//! Secret input for agents. The user types a password, API key or token into
//! a masked card; the agent only ever sees its name and uses it as a
//! `{{secret:NAME}}` placeholder in `secrets.http`, where Irgatos fills the
//! value in for a host the user bound it to. The value never enters the
//! model's context, the chat, the agent's environment or a log:
//!
//! - it is stored AES-256-GCM encrypted (`vault`), with the key in the macOS
//!   Keychain;
//! - it is bound to one chat with a TTL by default, ends when the chat is
//!   archived or deleted, and can be limited to a purpose and a number of
//!   uses;
//! - every app action's output, and every saved chat, is scrubbed for the
//!   values and for well-known secret formats (`redact`);
//! - each use or refusal is audited by name, chat, action and host.
//!
//! Settings > Vault is where the user keeps values for every chat: API keys
//! and logins (a password with its username). A saved value set to "ask"
//! waits for the user's approval in the chat before each use, once or for
//! the rest of that chat.

mod agent;
mod commands;
mod http;
mod one_password;
mod redact;
mod run;
#[cfg(test)]
mod tests;
mod vault;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use zeroize::Zeroizing;

use vault::{AuditEntry, NewSecret, SecretMeta, Vault};

// Globs so the `#[tauri::command]` macros travel with their functions.
pub use agent::*;
pub use commands::*;

const DB_FILE: &str = "secrets.db";
const KEYCHAIN_SERVICE: &str = "com.irgatos.desktop.secrets";
const KEYCHAIN_ACCOUNT: &str = "vault-key";
pub const REQUEST_EVENT: &str = "secrets:request";
pub const CHANGED_EVENT: &str = "secrets:changed";
pub const APPROVAL_EVENT: &str = "secrets:approval";
const KINDS: [&str; 2] = ["key", "login"];
const POLICIES: [&str; 2] = ["free", "ask"];
pub const DEFAULT_TTL_HOURS: u32 = 24;
const MAX_TTL_HOURS: u32 = 24 * 7;
const MAX_VALUE_CHARS: usize = 16_384;
const MAX_HOSTS: usize = 8;

pub const AGENT_ACTIONS: [&str; 5] = [
    "secrets.request",
    "secrets.list",
    "secrets.http",
    "secrets.run",
    "secrets.login",
];

/// The open vault and the values in use, decrypted once so output can be
/// scrubbed without asking the Keychain again.
struct Loaded {
    vault: Vault,
    values: Vec<(SecretMeta, Zeroizing<String>)>,
    /// Approvals the user gave for "ask" values, by (secret id, chat,
    /// binding digest): a `Binding::once` digest for one use of exactly that
    /// action, a `Binding::chat` digest for its scope for the rest of the
    /// chat. "For this chat" ones are also saved in the vault file, so a
    /// restart does not ask again; one-use ones live in memory only.
    grants: HashSet<Grant>,
    /// Programs the user let `secrets.run` hand a value to from its card,
    /// keyed the same way. "Always" goes into the secret's commands instead.
    program_grants: HashSet<Grant>,
    /// One-use approvals by the agent call whose cards gave them, so a "deny"
    /// on one card of a call takes back its siblings; `None` marks a call
    /// already denied. Bounded: only the latest calls matter.
    calls: VecDeque<(String, Option<(bool, Grant)>)>,
    /// Rows this key cannot open, kept on disk (never deleted) and logged once.
    unreadable: HashSet<String>,
    /// Irgat chats and the Vault access their Irgat's Settings give them;
    /// a chat not here (a normal chat, the chief) sees every value.
    limits: HashMap<String, crate::irgat_scope::SessionIrgatScope>,
    /// When each "for this chat" yes was given, by (program, grant): it
    /// lapses after `CHAT_GRANT_TTL_MS`, in memory and in the file.
    chat_since: HashMap<(bool, Grant), i64>,
}

/// A "for this chat" yes lasts as long as a value saved for one chat.
const CHAT_GRANT_TTL_MS: i64 = DEFAULT_TTL_HOURS as i64 * 3_600_000;

const KEPT_CALLS: usize = 256;

/// (secret id, chat, binding digest).
type Grant = (String, String, String);

/// What a yes on an approval card covers, as digests of the action: `once`
/// the exact action the card was shown for, `chat` the scope a "for this
/// chat" answer allows (a request's host and whether it reads or writes, a
/// run's program and where it points, a login's site). The card carries both in its request id and
/// hands them back with the answer, so a yes for one action can never be
/// spent on another. Digests are keyed by a secret derived from the vault
/// key: an agent cannot predict them, and they stay the same across
/// restarts, so a card answered after one still allows what it showed.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Binding {
    once: String,
    chat: String,
    /// What a "for this chat" yes covers, in words for the card; empty for
    /// a binding read back from a card.
    scope: String,
}

const NONCE_HEX: usize = 8;
const DIGEST_HEX: usize = 24;
const STALE_CARD: &str = "card from an earlier version; nothing allowed";
pub(super) const EXPIRED_CARD: &str = "This approval card has expired (it is from an earlier version of Irgatos). Nothing was allowed; deny it and let the agent ask again.";

static BINDING_KEY: OnceLock<[u8; 32]> = OnceLock::new();

/// The key approval digests are made with: derived from the vault key once
/// it is open, so it survives a restart; a random one until then (tests).
fn binding_key() -> &'static [u8; 32] {
    BINDING_KEY.get_or_init(|| {
        let mut key = [0u8; 32];
        key[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        key[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        key
    })
}

fn set_binding_key(vault_key: &[u8; 32]) {
    let mut hasher = Sha256::new();
    hasher.update(b"irgatos-approval-binding\0");
    hasher.update(vault_key);
    let derived: [u8; 32] = hasher.finalize().into();
    let _ = BINDING_KEY.set(derived);
}

fn digest(scope: &str, action: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(binding_key());
    hasher.update(scope.as_bytes());
    hasher.update([0]);
    hasher.update(action.to_string().as_bytes());
    hasher.finalize()[..DIGEST_HEX / 2]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

impl Binding {
    fn new(once: Value, chat: Value) -> Self {
        Self {
            once: digest("once", &once),
            chat: digest("chat", &chat),
            scope: String::new(),
        }
    }

    fn described(mut self, scope: String) -> Self {
        self.scope = scope;
        self
    }

    /// A request: all of it as written (method, host, URL with its query,
    /// headers and body, placeholders unfilled) and where each value goes;
    /// for the chat, its host and the kind of method: reads (GET, HEAD),
    /// writes (POST, PUT), and PATCH and DELETE each on their own, so a yes
    /// to read or to create never allows a DELETE.
    fn http(template: &http::Template) -> Self {
        let (group, words) = match template.method.as_str() {
            "GET" | "HEAD" => ("read", "reads (GET, HEAD) from"),
            "POST" | "PUT" => ("write", "writes (POST, PUT) to"),
            "PATCH" => ("PATCH", "PATCH requests to"),
            _ => ("DELETE", "DELETE requests to"),
        };
        let host = http::target_label(&template.target);
        let places: Vec<Value> = template
            .uses
            .iter()
            .map(|(name, places)| json!([name, places]))
            .collect();
        Self::new(
            json!([
                "secrets.http",
                template.method,
                host,
                template.url.trim(),
                template.headers,
                template.body,
                template.body_is_json,
                places
            ]),
            // A yes over https never covers the same host in the clear.
            if http::is_plain(&template.url) {
                json!(["secrets.http", host, group, "http"])
            } else {
                json!(["secrets.http", host, group])
            },
        )
        .described(format!("{words} {host}"))
    }

    /// A run: the resolved program, its exact arguments, which value goes
    /// into which variable and which one to stdin; for the chat, the program,
    /// where it points and what it is told to do (`ssh box uptime`, `gh api
    /// user`), with further plain options (`-h`) allowed, so a yes for one
    /// command never covers another command or host. Any further other
    /// argument (`sudo reboot`), or one a remote shell could read as another
    /// command (`;`, `|`, `$(…)`), needs the exact arguments again, and so
    /// does a shell or interpreter, whose arguments are the script it runs.
    fn run(program: &Path, template: &run::Template) -> Self {
        let path = program.to_string_lossy();
        let prefix = run::command_prefix(&template.args);
        let kept: &[String] = if run::interpreter(&template.program)
            || template.args[prefix.len()..]
                .iter()
                .any(|arg| !arg.starts_with('-') || run::shell_like(arg))
        {
            &template.args
        } else {
            prefix
        };
        let chat = json!(["secrets.run", path, kept]);
        let mut words = vec![template.program.clone()];
        words.extend(kept.iter().cloned());
        let scope = if kept.len() == template.args.len() {
            format!("`{}` exactly", words.join(" "))
        } else {
            format!("`{} …` with further plain options", words.join(" "))
        };
        Self::new(
            json!([
                "secrets.run",
                path,
                template.args,
                template.env,
                template.stdin
            ]),
            chat,
        )
        .described(scope)
    }

    /// A login: the site it is filled on.
    fn login(target: &http::Target) -> Self {
        let label = http::target_label(target);
        let site = json!(["secrets.login", label]);
        Self::new(site.clone(), site).described(format!("sign-ins on {label}"))
    }

    /// The card's request id: a nonce, so every card differs, then both
    /// digests.
    fn request_id(&self) -> String {
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        format!("{}{}{}", &nonce[..NONCE_HEX], self.once, self.chat)
    }

    fn from_request_id(id: &str) -> Option<Self> {
        (id.len() == NONCE_HEX + 2 * DIGEST_HEX && id.bytes().all(|b| b.is_ascii_hexdigit())).then(
            || Self {
                once: id[NONCE_HEX..NONCE_HEX + DIGEST_HEX].to_ascii_lowercase(),
                chat: id[NONCE_HEX + DIGEST_HEX..].to_ascii_lowercase(),
                scope: String::new(),
            },
        )
    }
}

/// The chat a session id belongs to: a provider's child (`chat#2`) shares
/// its parent's values and approvals.
fn owning_chat(session_id: &str) -> &str {
    let session_id = session_id.trim();
    session_id
        .split_once('#')
        .map_or(session_id, |(chat, _)| chat)
}

fn grant(secret_id: &str, session_id: &str, digest: &str) -> Grant {
    (
        secret_id.to_string(),
        owning_chat(session_id).to_string(),
        digest.to_string(),
    )
}

/// Whether the user allowed this action, once or by its scope for the chat.
fn granted(grants: &HashSet<Grant>, secret_id: &str, session_id: &str, binding: &Binding) -> bool {
    [&binding.once, &binding.chat]
        .iter()
        .any(|digest| grants.contains(&grant(secret_id, session_id, digest)))
}

impl Loaded {
    fn new(vault: Vault, now: i64) -> Result<Self, String> {
        let mut loaded = Self {
            vault,
            values: Vec::new(),
            grants: HashSet::new(),
            program_grants: HashSet::new(),
            calls: VecDeque::new(),
            unreadable: HashSet::new(),
            limits: HashMap::new(),
            chat_since: HashMap::new(),
        };
        let since = now.max(self::now()) - CHAT_GRANT_TTL_MS;
        for (kind, secret_id, chat, digest, at) in loaded.vault.grants(since)? {
            let held = grant(&secret_id, &chat, &digest);
            let program = kind == "program";
            loaded.chat_since.insert((program, held.clone()), at);
            if program {
                loaded.program_grants.insert(held);
            } else {
                loaded.grants.insert(held);
            }
        }
        loaded.reload(now)?;
        Ok(loaded)
    }

    fn reload(&mut self, now: i64) -> Result<(), String> {
        let mut values = Vec::new();
        let mut unreadable = HashSet::new();
        for meta in self.vault.active(now)? {
            match self.vault.reveal(&meta.id) {
                Ok(value) => values.push((meta, value)),
                // Never deleted: a busy file or another key may be why, and
                // the user's value must outlive both. It is left out of use.
                Err(error) => {
                    if !self.unreadable.contains(&meta.id) {
                        eprintln!(
                            "secrets: {} could not be opened and is kept unused: {error}",
                            meta.name
                        );
                    }
                    unreadable.insert(meta.id);
                }
            }
        }
        self.values = values;
        self.unreadable = unreadable;
        self.lapse_chat_grants(now);
        Ok(())
    }

    /// Drops "for this chat" yeses older than `CHAT_GRANT_TTL_MS`.
    fn lapse_chat_grants(&mut self, now: i64) {
        let since = now - CHAT_GRANT_TTL_MS;
        let lapsed: Vec<(bool, Grant)> = self
            .chat_since
            .iter()
            .filter(|(_, at)| **at < since)
            .map(|(key, _)| key.clone())
            .collect();
        if lapsed.is_empty() {
            return;
        }
        for key in lapsed {
            self.chat_since.remove(&key);
            let (program, held) = key;
            if program {
                self.program_grants.remove(&held);
            } else {
                self.grants.remove(&held);
            }
        }
        if let Err(error) = self.vault.drop_grants_before(since) {
            eprintln!("secrets: could not drop lapsed approvals: {error}");
        }
    }

    /// Holds `session_id` to its Irgat's Vault access (`None` lifts it):
    /// values saved for its own chat, the saved ones `allows_secret` names,
    /// and `op://` references only with 1Password access.
    fn scope_to(
        &mut self,
        session_id: &str,
        scope: Option<&crate::irgat_scope::SessionIrgatScope>,
    ) {
        let chat = owning_chat(session_id).to_string();
        match scope {
            Some(scope) => {
                self.limits.insert(chat, scope.clone());
            }
            None => {
                self.limits.remove(&chat);
            }
        }
    }

    /// Records a yes, saved in the vault file when it is for the chat.
    fn allow(&mut self, program: bool, held: Grant, for_chat: bool, call: Option<&str>) {
        if for_chat {
            let kind = if program { "program" } else { "ask" };
            let at = now();
            if let Err(error) = self.vault.add_grant(kind, &held.0, &held.1, &held.2, at) {
                eprintln!("secrets: could not keep an approval: {error}");
            }
            self.chat_since.insert((program, held.clone()), at);
        } else if let Some(call) = call {
            self.calls
                .push_back((call.to_string(), Some((program, held.clone()))));
            while self.calls.len() > KEPT_CALLS {
                self.calls.pop_front();
            }
        }
        if program {
            self.program_grants.insert(held);
        } else {
            self.grants.insert(held);
        }
    }

    /// Whether a card of this agent call was denied already.
    fn call_denied(&self, call: Option<&str>) -> bool {
        call.is_some_and(|call| {
            self.calls
                .iter()
                .any(|(id, held)| id == call && held.is_none())
        })
    }

    /// A card of a call was denied: its one-use siblings go too.
    fn deny_call(&mut self, call: &str) {
        let mut kept = VecDeque::new();
        for (id, held) in std::mem::take(&mut self.calls) {
            match held {
                Some((program, held)) if id == call => {
                    if program {
                        self.program_grants.remove(&held);
                    } else {
                        self.grants.remove(&held);
                    }
                }
                other => kept.push_back((id, other)),
            }
        }
        kept.push_back((call.to_string(), None));
        while kept.len() > KEPT_CALLS {
            kept.pop_front();
        }
        self.calls = kept;
    }

    /// The saved values among `names` that wait for the user's approval
    /// before this chat may use them for the action `binding` names.
    fn awaiting_approval(
        &self,
        session_id: &str,
        names: &[String],
        binding: &Binding,
    ) -> Vec<SecretMeta> {
        names
            .iter()
            .filter_map(|name| self.visible(session_id, name))
            .map(|(meta, _)| meta)
            .filter(|meta| {
                meta.persistent()
                    && meta.policy == "ask"
                    && !granted(&self.grants, &meta.id, session_id, binding)
            })
            .cloned()
            .collect()
    }

    /// Spends one-use approvals once a value has gone out.
    fn spend_grants(&mut self, session_id: &str, used: &[SecretMeta], binding: &Binding) {
        for meta in used {
            self.grants
                .remove(&grant(&meta.id, session_id, &binding.once));
        }
    }

    fn plain_values(&self) -> Vec<&str> {
        self.values
            .iter()
            .map(|(_, value)| value.as_str())
            .collect()
    }

    /// The secret this chat means by `name` (in any case): its own first,
    /// then one saved for every chat unless the chat is limited to its own.
    fn visible(&self, session_id: &str, name: &str) -> Option<&(SecretMeta, Zeroizing<String>)> {
        let chat = owning_chat(session_id);
        let all: Vec<_> = self
            .values
            .iter()
            .filter(|(meta, _)| meta.name.eq_ignore_ascii_case(name))
            .collect();
        let own = all
            .iter()
            .find(|(meta, _)| meta.session_id.as_deref().map(owning_chat) == Some(chat));
        let found = own
            .or_else(|| all.iter().find(|(meta, _)| meta.persistent()))
            .copied()?;
        let Some(limit) = self.limits.get(chat) else {
            return Some(found);
        };
        let allowed = (own.is_some() || limit.allows_secret(&found.0.name))
            && (limit.allows_one_password() || !one_password::is_reference(&found.1));
        allowed.then_some(found)
    }
}

static STATE: Mutex<Option<Loaded>> = Mutex::new(None);
static NOTHING_STORED: AtomicBool = AtomicBool::new(false);
/// Until when (epoch ms) background work (scrubbing every chat save, agent
/// actions) leaves the Keychain alone after it did not hand over the vault
/// key, so one refusal is not followed by a prompt per chat. Never for the
/// rest of the launch: a locked Keychain (overnight, say) is tried again
/// soon, an explicit Deny a little later, and the user's own Vault actions
/// (Settings, an approval card) ask again at once.
static KEYCHAIN_RETRY_AT: AtomicI64 = AtomicI64::new(0);
/// After the user chose Deny or Cancel on the Keychain prompt.
const KEYCHAIN_DENIED_BACKOFF_MS: i64 = 10 * 60_000;
/// After a locked or busy Keychain.
const KEYCHAIN_BUSY_BACKOFF_MS: i64 = 45_000;
const KEYCHAIN_DENIED: &str = "The Keychain refused access to the vault key";

/// The user acted in Settings > Vault: asking the Keychain again is theirs.
fn retry_keychain() {
    KEYCHAIN_RETRY_AT.store(0, Ordering::Release);
}

/// How long to leave the Keychain alone after `error`.
fn keychain_backoff(error: &str) -> i64 {
    if error == KEYCHAIN_DENIED {
        KEYCHAIN_DENIED_BACKOFF_MS
    } else {
        KEYCHAIN_BUSY_BACKOFF_MS
    }
}

/// Whether a Keychain error is the user saying no (Deny or Cancel on the
/// prompt) rather than a locked or busy Keychain.
fn user_refused(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("cancel") || lower.contains("-128") || lower.contains("denied")
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(DB_FILE))
}

pub(super) const KEY_MISSING: &str = "Vault key missing from Keychain while secrets exist. Irgatos did not replace it, so your saved values are untouched: restore the \"com.irgatos.desktop.secrets\" item in Keychain Access (or from a backup) and try again.";

/// The vault key, created on first use and kept only in the Keychain. A new
/// one is made only for a vault with nothing in it: rows sealed with a key
/// the Keychain no longer shows must never be overwritten or wiped.
fn keychain_key(db: &Path) -> Result<[u8; 32], String> {
    use base64::Engine;
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
        .map_err(|_| "Could not open the Keychain")?;
    let decode = |text: &str| -> Option<[u8; 32]> {
        let bytes = Zeroizing::new(
            base64::engine::general_purpose::STANDARD
                .decode(text)
                .ok()?,
        );
        bytes.as_slice().try_into().ok()
    };
    match entry.get_password() {
        Ok(text) => {
            let text = Zeroizing::new(text);
            decode(&text).ok_or_else(|| "The Keychain holds a damaged vault key".into())
        }
        Err(keyring::Error::NoEntry) => {
            may_make_key(db)?;
            use ring::rand::SecureRandom;
            let mut key = [0u8; 32];
            ring::rand::SystemRandom::new()
                .fill(&mut key)
                .map_err(|_| "Could not create a vault key")?;
            let text = Zeroizing::new(base64::engine::general_purpose::STANDARD.encode(key));
            entry
                .set_password(&text)
                .map_err(|_| "Could not save the vault key in the Keychain")?;
            Ok(key)
        }
        Err(error) if user_refused(&error.to_string()) => Err(KEYCHAIN_DENIED.into()),
        Err(error) => Err(format!(
            "The Keychain could not give the vault key right now ({error}); Irgatos tries again shortly"
        )),
    }
}

/// Whether a new vault key may be made: only for a vault holding nothing.
fn may_make_key(db: &Path) -> Result<(), String> {
    match vault::stored_rows(db) {
        Ok(0) => Ok(()),
        Ok(_) => Err(KEY_MISSING.into()),
        Err(error) => Err(format!(
            "Could not check the vault before making a key ({error}); nothing was changed"
        )),
    }
}

/// Runs `work` against the loaded vault, opening it (and asking the Keychain
/// for the key) the first time.
fn with_loaded<T>(
    app: &AppHandle,
    work: impl FnOnce(&mut Loaded) -> Result<T, String>,
) -> Result<T, String> {
    let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if state.is_none() {
        if now() < KEYCHAIN_RETRY_AT.load(Ordering::Acquire) {
            return Err("The Keychain did not give the vault key a moment ago; Irgatos tries again shortly, or at once from Settings > Vault".into());
        }
        let path = db_path(app)?;
        let mut key = match keychain_key(&path) {
            Ok(key) => key,
            Err(error) => {
                KEYCHAIN_RETRY_AT.store(now() + keychain_backoff(&error), Ordering::Release);
                return Err(error);
            }
        };
        set_binding_key(&key);
        let opened = Vault::open(&path, &key);
        zeroize::Zeroize::zeroize(&mut key);
        *state = Some(Loaded::new(opened?, now())?);
    }
    work(state.as_mut().expect("vault loaded"))
}

/// Like `with_loaded`, but only when there is anything stored: an empty or
/// missing vault needs no key, so nothing asks the Keychain.
fn with_existing<T>(
    app: &AppHandle,
    empty: T,
    work: impl FnOnce(&mut Loaded) -> Result<T, String>,
) -> Result<T, String> {
    let loaded = STATE.lock().unwrap_or_else(|e| e.into_inner()).is_some();
    // Only a save adds values, and a save opens the vault, so an empty file
    // stays empty until then; chats are saved often, so do not reopen it.
    if !loaded && (NOTHING_STORED.load(Ordering::Acquire) || !vault::has_secrets(&db_path(app)?)) {
        NOTHING_STORED.store(true, Ordering::Release);
        return Ok(empty);
    }
    with_loaded(app, work)
}

/// The values to scrub for, decrypted only if any exist.
fn scrub_values(app: &AppHandle) -> Vec<Zeroizing<String>> {
    with_existing(app, Vec::new(), |loaded| {
        Ok(loaded
            .values
            .iter()
            .map(|(_, value)| value.clone())
            .collect())
    })
    .unwrap_or_else(|error| {
        eprintln!("secrets: could not load values to scrub: {error}");
        Vec::new()
    })
}

/// Scrubs a response going back to an agent: values the user saved and
/// well-known secret formats.
pub fn scrub_for_model(app: &AppHandle, value: &mut Value) {
    let values = scrub_values(app);
    let plain: Vec<&str> = values.iter().map(|v| v.as_str()).collect();
    scrub_with(value, &plain);
}

/// What [`scrub_for_model`] does, given the saved values.
pub(crate) fn scrub_with(value: &mut Value, saved: &[&str]) {
    redact::json(value, &|text| redact::all(text, saved));
}

/// Scrubs a chat before it is saved: the values the user saved, in case one
/// reached it some other way (pasted, say).
pub fn scrub_saved(app: &AppHandle, value: &mut Value) {
    let values = scrub_values(app);
    if values.is_empty() {
        return;
    }
    let plain: Vec<&str> = values.iter().map(|v| v.as_str()).collect();
    redact::json(value, &|text| redact::values(text, &plain));
}

fn changed(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

/// Puts a card in the chat's window, or in every window for a turn with
/// none (a headless or local-engine run), so it is never dropped.
pub(crate) fn emit_card(
    app: &AppHandle,
    window: &str,
    event: &str,
    card: &Value,
) -> tauri::Result<()> {
    if window.is_empty() {
        app.emit(event, card)
    } else {
        app.emit_to(window, event, card)
    }
}

/// Sweeps lapsed values every minute, without the key when the vault is not
/// open yet.
pub fn init(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || loop {
        let lapsed = {
            let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
            match state.as_mut() {
                Some(loaded) => {
                    let before = loaded.values.len();
                    let _ = loaded.reload(now());
                    loaded.values.len() != before
                }
                None => {
                    if let Ok(path) = db_path(&app) {
                        if let Err(error) = vault::purge_file(&path, now()) {
                            eprintln!("secrets: sweep failed: {error}");
                        }
                    }
                    false
                }
            }
        };
        if lapsed {
            changed(&app);
        }
        std::thread::sleep(Duration::from_secs(60));
    });
}

/// Moves the values typed into a hidden run's relayed cards to the chat
/// the cards were shown in (its Irgat's), so they outlive the run.
fn keep_core(loaded: &mut Loaded, run_id: &str, chat_id: &str, at: i64) -> Result<usize, String> {
    let (run_id, chat_id) = (run_id.trim(), chat_id.trim());
    if run_id.is_empty() || chat_id.is_empty() || run_id == chat_id {
        return Ok(0);
    }
    let moved = loaded.vault.move_session(run_id, chat_id)?;
    for meta in &moved {
        let _ = loaded.vault.audit(&audit(
            meta,
            "kept",
            "",
            "",
            "",
            "hidden run ended; kept for its Irgat's chat",
        ));
    }
    loaded.reload(at)?;
    Ok(moved.len())
}

/// A chat was archived or deleted: its values end with it.
pub fn end_session(app: &AppHandle, session_id: &str) {
    let result = with_existing(app, false, |loaded| {
        loaded.grants.retain(|(_, chat, _)| chat != session_id);
        loaded
            .program_grants
            .retain(|(_, chat, _)| chat != session_id);
        loaded.limits.remove(session_id);
        loaded
            .chat_since
            .retain(|(_, (_, chat, _)), _| chat != session_id);
        let gone = loaded.vault.end_session(session_id)?;
        for meta in &gone {
            let _ = loaded
                .vault
                .audit(&audit(meta, "ended", "", "", "", "chat ended"));
        }
        loaded.reload(now())?;
        Ok(!gone.is_empty())
    });
    match result {
        Ok(true) => changed(app),
        Ok(false) => {}
        Err(error) => eprintln!("secrets: could not end a chat's values: {error}"),
    }
}

fn audit(
    meta: &SecretMeta,
    outcome: &str,
    action: &str,
    method: &str,
    host: &str,
    detail: &str,
) -> AuditEntry {
    AuditEntry {
        at: now(),
        secret_id: meta.id.clone(),
        name: meta.name.clone(),
        session_id: meta.session_id.clone(),
        outcome: outcome.into(),
        action: action.into(),
        method: method.into(),
        host: host.into(),
        detail: detail.into(),
    }
}

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn clip(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

fn hosts(input: &[String]) -> Result<Vec<String>, String> {
    if input.is_empty() || input.len() > MAX_HOSTS {
        return Err(format!("Name 1-{MAX_HOSTS} hosts the value may be sent to"));
    }
    let mut out = Vec::new();
    for host in input {
        let host = http::normalize_host(host)?;
        if !out.contains(&host) {
            out.push(host);
        }
    }
    Ok(out)
}

/// Hosts for a saved value: one it is only handed to programs may have none.
fn hosts_unless_commands(input: &[String], commands: &[String]) -> Result<Vec<String>, String> {
    if input.is_empty() && !commands.is_empty() {
        return Ok(Vec::new());
    }
    hosts(input)
}

fn programs(input: &[String]) -> Result<Vec<String>, String> {
    if input.len() > run::MAX_COMMANDS {
        return Err(format!("Name at most {} programs", run::MAX_COMMANDS));
    }
    let mut out: Vec<String> = Vec::new();
    for program in input {
        let program = program.trim();
        if !run::valid_program(program) {
            return Err(format!(
                "{program} is not a program name: give bare names such as gh or psql"
            ));
        }
        if run::interpreter(program) {
            return Err(format!(
                "{program} runs any script it is given, so it cannot hold a secret"
            ));
        }
        if !out.iter().any(|p| p == program) {
            out.push(program.to_string());
        }
    }
    Ok(out)
}

fn places(input: Option<&[String]>) -> Result<Vec<String>, String> {
    let Some(input) = input.filter(|list| !list.is_empty()) else {
        return Ok(vec!["header".into()]);
    };
    let mut out: Vec<String> = Vec::new();
    for place in input {
        let place = place.trim().to_ascii_lowercase();
        if !http::PLACES.contains(&place.as_str()) {
            return Err(format!("allowIn takes {}", http::PLACES.join(", ")));
        }
        if !out.contains(&place) {
            out.push(place);
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RequestInput {
    name: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    description: Option<String>,
    hosts: Vec<String>,
    #[serde(default)]
    allow_in: Option<Vec<String>>,
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default)]
    once: bool,
}

/// What a `secrets.request` asks the user, sent to the chat as a card.
fn request_card(session_id: &str, input: &Value) -> Result<Value, String> {
    let mut input: RequestInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("secrets.request: {e}"))?;
    if !valid_name(&input.name) {
        return Err("name must look like STRIPE_KEY: letters, digits and _".into());
    }
    input.name = input.name.to_ascii_uppercase();
    let label = input
        .label
        .as_deref()
        .map(|l| clip(l, 80))
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| input.name.clone());
    Ok(json!({
        "sessionId": session_id,
        "requestId": uuid::Uuid::new_v4().simple().to_string(),
        "name": input.name,
        "label": label,
        "description": clip(input.description.as_deref().unwrap_or(""), 300),
        "hosts": hosts(&input.hosts)?,
        "allowIn": places(input.allow_in.as_deref())?,
        "purpose": input.purpose.as_deref().map(|p| clip(p, 60)).filter(|p| !p.is_empty()),
        "once": input.once,
    }))
}

fn meta_for_agent(meta: &SecretMeta) -> Value {
    json!({
        "name": meta.name,
        "placeholder": format!("{{{{secret:{}}}}}", meta.name),
        "label": meta.label,
        "description": meta.description,
        "kind": meta.kind,
        "username": (meta.kind == "login").then_some(meta.username.as_str()),
        "access": if meta.persistent() && meta.policy == "ask" {
            "the user approves each use in this chat"
        } else {
            "free within its limits"
        },
        "hosts": meta.hosts,
        "allowIn": meta.allow_in,
        "commands": meta.commands,
        "purpose": meta.purpose,
        "usesLeft": meta.max_uses.map(|max| max.saturating_sub(meta.uses)),
        "expiresAt": meta.expires_at,
        "scope": if meta.persistent() { "saved" } else { "this chat" },
    })
}

/// `secrets.list` for one chat: names only, never values.
/// An Irgat chat sees only what its Vault access allows (`scope_to`), never
/// the inventory of every company's vault.
fn list_core(loaded: &Loaded, session_id: &str) -> Value {
    let mut names: Vec<String> = loaded
        .values
        .iter()
        .map(|(m, _)| m.name.to_ascii_uppercase())
        .collect();
    names.sort();
    names.dedup();
    let secrets: Vec<Value> = names
        .into_iter()
        .filter_map(|name| loaded.visible(session_id, &name))
        .map(|(meta, _)| meta_for_agent(meta))
        .collect();
    json!({
        "secrets": secrets,
        "note": "Use a secret only as its placeholder: in app secrets.http for its hosts, or in the env (or stdin) of app secrets.run. A program not in its commands is not refused: secrets.run asks the user with a card, so call it rather than telling them to change Settings. For sudo on another machine, pipe the value: {\"command\":[\"ssh\",\"host\",\"sudo\",\"-S\",\"-p\",\"\",\"poweroff\"],\"stdin\":\"{{secret:NAME}}\"}. You cannot read values; ask for a missing one with secrets.request.",
    })
}
