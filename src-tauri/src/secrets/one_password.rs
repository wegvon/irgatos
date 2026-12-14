//! `secrets.login` with `"onePassword"`: a login from the user's 1Password,
//! through the 1Password CLI (`op`) and its link to the 1Password app, so
//! 1Password itself asks the user to allow access (Touch ID or the app's
//! password). The username and password go straight into the page; the agent
//! only learns which item was used. A login fills only on the sites saved in
//! its 1Password item.
//!
//! A Vault entry may also hold an `op://vault/item/field` reference instead
//! of a value: `secrets.http` and `secrets.run` apply the entry's hosts,
//! programs and approvals first, then read the value from 1Password just
//! before it goes out, and scrub it from the reply.
//!
//! `OP_ACCOUNT` (read by `op` itself) picks the account, and `OP_VAULT`
//! limits the logins offered to one vault; both come from the user's
//! terminal profile.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;
use zeroize::Zeroizing;

use super::http::{host_allowed, Target};

/// How long `op` may wait, mostly for the user to approve in 1Password. Two
/// calls fit in the app CLI's 90 seconds for `secrets.*`.
const OP_TIMEOUT: Duration = Duration::from_secs(40);
/// `op item list` (titles, ids, vaults and sites; never a value) is reused
/// this long, so one sign-in does not ask 1Password twice.
const LIST_TTL: Duration = Duration::from_secs(60);
pub const REF_PREFIX: &str = "op://";
/// All `op://` reads of one call share this: with a request's own 35 s it
/// stays inside the app CLI's 90 s wait, however many references there are.
const REFERENCES_BUDGET: Duration = Duration::from_secs(50);

/// A login item as `op item list` shows it: no values.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub id: String,
    pub title: String,
    pub vault: String,
    pub hosts: Vec<String>,
}

pub struct Login {
    pub item: Item,
    pub username: Zeroizing<String>,
    pub password: Zeroizing<String>,
    /// The item's current one-time code, when it has one saved.
    pub code: Option<Zeroizing<String>>,
}

/// The site patterns a 1Password URL stands for: its host (with its port, if
/// it names one), its subdomains, and the bare domain of a `www.` host.
pub fn hosts_of(href: &str) -> Vec<String> {
    let href = href.trim();
    if href.is_empty() {
        return Vec::new();
    }
    let with_scheme = if href.contains("://") {
        href.to_string()
    } else {
        format!("https://{href}")
    };
    let Ok(url) = url::Url::parse(&with_scheme) else {
        return Vec::new();
    };
    let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) else {
        return Vec::new();
    };
    if host.is_empty() {
        return Vec::new();
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let mut out = vec![format!("{host}{port}"), format!("*.{host}{port}")];
    if let Some(bare) = host.strip_prefix("www.").filter(|bare| bare.contains('.')) {
        out.push(format!("{bare}{port}"));
        out.push(format!("*.{bare}{port}"));
    }
    out
}

fn urls_of(entry: &Value) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    let hrefs = entry
        .get("urls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|u| u.get("href").and_then(Value::as_str));
    for href in hrefs {
        for host in hosts_of(href) {
            if !hosts.contains(&host) {
                hosts.push(host);
            }
        }
    }
    hosts
}

fn item_of(entry: &Value) -> Option<Item> {
    Some(Item {
        id: entry.get("id")?.as_str()?.to_string(),
        title: entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        vault: entry
            .pointer("/vault/name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        hosts: urls_of(entry),
    })
}

/// The login items of `op item list --format json` whose sites include the
/// page.
pub fn matching(list: &Value, target: &Target) -> Vec<Item> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(item_of)
        .filter(|item| host_allowed(target, &item.hosts))
        .collect()
}

/// Username and password of `op item get --reveal --format json`.
pub fn credentials(item: &Value) -> Option<(Zeroizing<String>, Zeroizing<String>)> {
    let fields = item.get("fields")?.as_array()?;
    let pick = |purpose: &str, label: &str| {
        fields
            .iter()
            .find(|f| f.get("purpose").and_then(Value::as_str) == Some(purpose))
            .or_else(|| {
                fields.iter().find(|f| {
                    f.get("label")
                        .and_then(Value::as_str)
                        .is_some_and(|l| l.eq_ignore_ascii_case(label))
                })
            })
            .and_then(|f| f.get("value").and_then(Value::as_str))
            .filter(|v| !v.is_empty())
            .map(|v| Zeroizing::new(v.to_string()))
    };
    let password = pick("PASSWORD", "password")?;
    let username = ["username", "email", "e-mail", "login", "user"]
        .iter()
        .find_map(|label| pick("USERNAME", label))
        .unwrap_or_else(|| Zeroizing::new(String::new()));
    Some((username, password))
}

/// The current one-time code of an item, which `op item get` works out for
/// its one-time password field.
pub fn one_time_code(item: &Value) -> Option<Zeroizing<String>> {
    item.get("fields")?
        .as_array()?
        .iter()
        .filter(|f| f.get("type").and_then(Value::as_str) == Some("OTP"))
        .find_map(|f| f.get("totp").and_then(Value::as_str))
        .filter(|code| !code.is_empty() && code.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(|code| Zeroizing::new(code.to_string()))
}

/// What the user should do when `op` says no.
fn explain(stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    let first = stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("1Password did not answer");
    if lower.contains("not signed in")
        || lower.contains("no accounts")
        || lower.contains("account is not signed in")
        || lower.contains("connecting to desktop app")
    {
        return format!("1Password is not connected: {first}. In the 1Password app, turn on Settings > Developer > \"Integrate with 1Password CLI\" and unlock it, then try again.");
    }
    if lower.contains("dismissed") || lower.contains("authorization") || lower.contains("canceled")
    {
        return format!("1Password access was not allowed: {first}. Ask the user to approve the 1Password prompt, then try again.");
    }
    format!("1Password: {first}")
}

fn op() -> Result<PathBuf, String> {
    crate::mac_tools::installed("op")
        .ok_or_else(|| "The 1Password CLI (op) is not installed on this Mac".to_string())
}

fn run_op(args: &[&str]) -> Result<Zeroizing<String>, String> {
    run_op_within(args, OP_TIMEOUT)
}

fn run_op_within(args: &[&str], timeout: Duration) -> Result<Zeroizing<String>, String> {
    let program = op()?;
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    let done = crate::mac_tools::capture(&program, &args, None, None, timeout)?;
    if done.timed_out {
        return Err(format!("1Password did not answer in {} seconds; the user may not have approved its prompt yet. Ask them, then try again.", timeout.as_secs()));
    }
    if done.code != Some(0) {
        return Err(explain(&done.stderr));
    }
    Ok(Zeroizing::new(done.stdout))
}

pub fn installed() -> bool {
    op().is_ok()
}

/// The vault the user limited logins to, if any.
fn chosen_vault() -> Option<String> {
    std::env::var("OP_VAULT")
        .ok()
        .or_else(|| crate::harness::login_shell_env("OP_VAULT"))
        .map(|vault| vault.trim().to_string())
        .filter(|vault| !vault.is_empty())
}

type ListCache = HashMap<Option<String>, (Instant, Value)>;

fn list_cache() -> &'static Mutex<ListCache> {
    static CACHE: std::sync::OnceLock<Mutex<ListCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `op item list` for logins, reused for `LIST_TTL`. It holds titles, ids,
/// vaults and sites only.
fn login_list() -> Result<Value, String> {
    let vault = chosen_vault();
    if let Some((at, list)) = list_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&vault)
    {
        if at.elapsed() < LIST_TTL {
            return Ok(list.clone());
        }
    }
    let mut args = vec!["item", "list", "--categories", "Login", "--format", "json"];
    if let Some(vault) = &vault {
        args.extend(["--vault", vault.as_str()]);
    }
    let listed = run_op(&args)?;
    let list: Value = serde_json::from_str(&listed)
        .map_err(|_| "1Password gave a list Irgatos could not read")?;
    list_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(vault, (Instant::now(), list.clone()));
    Ok(list)
}

/// The 1Password logins whose sites include the page: titles, no values.
pub fn candidates(target: &Target) -> Result<Vec<Item>, String> {
    Ok(matching(&login_list()?, target))
}

/// The vault of a login named by id or title, from the list, so `op item
/// get` looks in that vault only.
fn vault_of(list: &Value, choice: &str) -> Option<String> {
    let items: Vec<Item> = list.as_array()?.iter().filter_map(item_of).collect();
    items
        .iter()
        .find(|item| item.id == choice)
        .or_else(|| items.iter().find(|item| item.title == choice))
        .map(|item| item.vault.clone())
        .filter(|vault| !vault.is_empty())
}

/// Whether a Vault value is an `op://vault/item/field` reference.
pub fn is_reference(value: &str) -> bool {
    value.starts_with(REF_PREFIX) && value.len() > REF_PREFIX.len()
}

/// Replaces each `op://` reference among `values` with the value 1Password
/// holds for it. True when any was read.
pub fn resolve_references(values: &mut [&mut Zeroizing<String>]) -> Result<bool, String> {
    let mut read = false;
    let deadline = Instant::now() + REFERENCES_BUDGET;
    for value in values.iter_mut() {
        if !is_reference(value) {
            continue;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("1Password took too long to give the values; nothing was sent. Try again once its prompt is approved.".into());
        }
        let reference = value.to_string();
        let found = run_op_within(&["read", "--no-newline", &reference], left.min(OP_TIMEOUT))?;
        if found.is_empty() {
            return Err(format!("1Password has no value at {reference}"));
        }
        **value = found;
        read = true;
    }
    Ok(read)
}

/// The login for the page: the named item (title or id), or the one whose
/// sites include the page. Several matches come back as a choice.
pub fn login(choice: Option<&str>, target: &Target) -> Result<Login, String> {
    let (id, vault) = match choice.map(str::trim).filter(|c| !c.is_empty()) {
        // The list is only metadata; when it cannot be read the item is
        // still looked up by id or title.
        Some(choice) => (
            choice.to_string(),
            login_list().ok().and_then(|list| vault_of(&list, choice)),
        ),
        None => {
            let found = candidates(target)?;
            match found.len() {
                0 => {
                    return Err(format!(
                        "No 1Password login is saved for {}. Ask the user to sign in themselves, or to save the login with this site in 1Password.",
                        target.host
                    ))
                }
                1 => (
                    found[0].id.clone(),
                    Some(found[0].vault.clone()).filter(|v| !v.is_empty()),
                ),
                _ => {
                    let options: Vec<String> = found
                        .iter()
                        .map(|item| format!("\"{}\" ({}, id {})", item.title, item.vault, item.id))
                        .collect();
                    return Err(format!(
                        "Several 1Password logins fit {}: {}. Ask the user which one, then call again with \"onePassword\":\"<id>\".",
                        target.host,
                        options.join("; ")
                    ));
                }
            }
        }
    };
    let mut args = vec!["item", "get", id.as_str(), "--reveal", "--format", "json"];
    if let Some(vault) = &vault {
        args.extend(["--vault", vault.as_str()]);
    }
    let raw = run_op(&args)?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|_| "1Password gave an item Irgatos could not read")?;
    let item = item_of(&value).ok_or("That 1Password item has no id")?;
    if !host_allowed(target, &item.hosts) {
        let sites = if item.hosts.is_empty() {
            "no website".to_string()
        } else {
            item.hosts
                .iter()
                .filter(|h| !h.starts_with("*."))
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        };
        return Err(format!(
            "Blocked: the 1Password item \"{}\" is for {sites}; the browser is on {}. Nothing was filled.",
            item.title, target.host
        ));
    }
    let (username, password) = credentials(&value)
        .ok_or_else(|| format!("The 1Password item \"{}\" has no password", item.title))?;
    Ok(Login {
        item,
        username,
        password,
        code: one_time_code(&value),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn target(host: &str) -> Target {
        Target {
            host: host.into(),
            port: None,
        }
    }

    #[test]
    fn the_one_time_code_comes_from_the_otp_field() {
        let item = json!({"fields": [
            {"id": "password", "type": "CONCEALED", "purpose": "PASSWORD", "value": "p"},
            {"id": "TOTP_1", "type": "OTP", "value": "otpauth://totp/x?secret=ABC", "totp": "123456"}
        ]});
        assert_eq!(one_time_code(&item).unwrap().as_str(), "123456");
        let none = json!({"fields": [{"type": "CONCEALED", "value": "p", "totp": "1"}]});
        assert!(one_time_code(&none).is_none());
        let odd = json!({"fields": [{"type": "OTP", "totp": "12 34\"); x("}]});
        assert!(one_time_code(&odd).is_none());
    }

    #[test]
    fn hosts_cover_subdomains_and_www() {
        assert_eq!(
            hosts_of("https://www.coolify.io/login"),
            vec![
                "www.coolify.io",
                "*.www.coolify.io",
                "coolify.io",
                "*.coolify.io"
            ]
        );
        assert_eq!(
            hosts_of("www.localhost"),
            vec!["www.localhost", "*.www.localhost"]
        );
        assert_eq!(
            hosts_of("panel.example.com"),
            vec!["panel.example.com", "*.panel.example.com"]
        );
        assert_eq!(
            hosts_of("https://panel.example.com:8443"),
            vec!["panel.example.com:8443", "*.panel.example.com:8443"]
        );
        assert!(hosts_of("").is_empty());
    }

    #[test]
    fn finds_the_logins_for_the_page_only() {
        let list = json!([
            {"id": "a1", "title": "Cloudflare", "vault": {"name": "Private"},
             "urls": [{"href": "https://dash.cloudflare.com"}]},
            {"id": "b2", "title": "Google", "vault": {"name": "Private"},
             "urls": [{"href": "google.com", "primary": true}]},
            {"id": "c3", "title": "No site", "vault": {"name": "Private"}}
        ]);
        let found = matching(&list, &target("dash.cloudflare.com"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, "a1");
        let found = matching(&list, &target("accounts.google.com"));
        assert_eq!(found[0].title, "Google");
        assert!(matching(&list, &target("evil-cloudflare.com")).is_empty());
        assert!(matching(&list, &target("cloudflare.com.evil.io")).is_empty());
    }

    #[test]
    fn reads_username_and_password_by_purpose() {
        let item = json!({"id": "a1", "fields": [
            {"id": "notes", "label": "notesPlain", "value": "hello"},
            {"id": "username", "label": "username", "purpose": "USERNAME", "value": "turel"},
            {"id": "password", "label": "password", "purpose": "PASSWORD", "value": "s3cret!"}
        ]});
        let (user, pass) = credentials(&item).unwrap();
        assert_eq!(user.as_str(), "turel");
        assert_eq!(pass.as_str(), "s3cret!");
        assert!(credentials(&json!({"fields": []})).is_none());
        // Logins saved with an email or login field instead of "username".
        for label in ["email", "E-mail", "login", "user"] {
            let item = json!({"fields": [
                {"label": label, "value": "me@example.com"},
                {"label": "password", "value": "s3cret!"}
            ]});
            assert_eq!(
                credentials(&item).unwrap().0.as_str(),
                "me@example.com",
                "{label}"
            );
        }
    }

    #[test]
    fn picks_the_vault_of_a_chosen_login_and_knows_references() {
        let list = json!([
            {"id": "a1", "title": "Cloudflare", "vault": {"name": "Work"}},
            {"id": "b2", "title": "Google", "vault": {"name": "Private"}}
        ]);
        assert_eq!(vault_of(&list, "a1").as_deref(), Some("Work"));
        assert_eq!(vault_of(&list, "Google").as_deref(), Some("Private"));
        assert!(vault_of(&list, "zz").is_none());
        assert!(is_reference("op://Private/Stripe/credential"));
        assert!(!is_reference("op://"));
        assert!(!is_reference("sk_live_x op://a/b/c"));
        let mut plain = Zeroizing::new("plain-value".to_string());
        assert!(
            !resolve_references(&mut [&mut plain]).unwrap(),
            "no op call for plain values"
        );
    }

    #[test]
    fn explains_a_missing_app_link() {
        assert!(
            explain("[ERROR] account is not signed in").contains("Integrate with 1Password CLI")
        );
        assert!(explain("authorization prompt dismissed").contains("approve"));
    }
}
