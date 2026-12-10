use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::dirs_home;

/// The Cloud Code backend the Antigravity CLI reads its own quota from. Not a
/// documented API: `agy /usage` is the documented way, and this is what it
/// calls. Several open-source quota monitors use the same request.
const API_BASE: &str = "https://daily-cloudcode-pa.googleapis.com/v1internal";
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const PLAN_TIMEOUT: Duration = Duration::from_secs(6);
/// `agy` keeps its login with go-keyring: service "gemini", account
/// "antigravity", written through `/usr/bin/security`, so reading it back
/// through the same tool normally needs no prompt.
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "gemini";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "antigravity";
#[cfg(target_os = "macos")]
const KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(5);
/// The backend answers only the CLI's User-Agent family; this is the newest
/// version a monitor was verified against when the CLI's own is unknown.
const FALLBACK_CLI_VERSION: &str = "1.5.3";
const SIGN_IN_HINT: &str = "Antigravity is not signed in. Run `agy` once in Terminal to sign in.";
const EXPIRED_HINT: &str =
    "Antigravity sign-in has expired. It renews the next time Antigravity runs.";

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityBucket {
    pub id: String,
    pub label: Option<String>,
    /// "session" (5 hours), "weekly", or "other" when the window is unknown.
    pub window: String,
    /// Remaining share, 0–1.
    pub remaining_fraction: f64,
    pub resets_at: Option<i64>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityGroup {
    pub id: String,
    pub label: String,
    pub buckets: Vec<AntigravityBucket>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsage {
    pub plan: Option<String>,
    pub groups: Vec<AntigravityGroup>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageFetch {
    pub status: String,
    /// "not-signed-in" with `status: "unavailable"`.
    pub reason: Option<String>,
    pub http_status: Option<u16>,
    pub usage: Option<AntigravityUsage>,
    pub error: Option<String>,
}

/// Read the 5-hour and weekly quota of the account `agy` is signed in to.
/// The token never leaves this process except to Google.
#[tauri::command]
pub async fn fetch_antigravity_usage(
    cli_version: Option<String>,
) -> Result<AntigravityUsageFetch, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_sync(cli_version.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

fn outcome(
    status: &str,
    reason: Option<&str>,
    http_status: Option<u16>,
    usage: Option<AntigravityUsage>,
    error: Option<&str>,
) -> AntigravityUsageFetch {
    AntigravityUsageFetch {
        status: status.into(),
        reason: reason.map(String::from),
        http_status,
        usage,
        error: error.map(String::from),
    }
}

// ureq::Error is large; the closure only forwards it.
#[allow(clippy::result_large_err)]
fn fetch_sync(cli_version: Option<&str>) -> AntigravityUsageFetch {
    let Some(credential) = read_credential() else {
        return outcome(
            "unavailable",
            Some("not-signed-in"),
            None,
            None,
            Some(SIGN_IN_HINT),
        );
    };
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let user_agent = user_agent(cli_version);
    let agent = ureq::AgentBuilder::new()
        .timeout(HTTP_TIMEOUT)
        .https_only(true)
        .build();
    let post = |method: &str, body: &Value, timeout: Duration| {
        agent
            .post(&format!("{API_BASE}:{method}"))
            .timeout(timeout)
            .set(
                "Authorization",
                &format!("Bearer {}", credential.access_token),
            )
            .set("Content-Type", "application/json")
            .set("User-Agent", &user_agent)
            .send_string(&body.to_string())
    };

    // The plan label and, when the CLI has not cached one, the project the
    // quota belongs to. Neither is required for the quota itself.
    let mut project = read_cached_project();
    let mut plan = None;
    if let Ok(response) = post(
        "loadCodeAssist",
        &json!({ "metadata": { "ideType": "ANTIGRAVITY" } }),
        PLAN_TIMEOUT,
    ) {
        if let Some(value) = response
            .into_string()
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        {
            plan = plan_name(&value);
            if project.is_none() {
                project = project_id(&value);
            }
        }
    }

    let body = match &project {
        Some(project) => json!({ "project": project }),
        None => json!({}),
    };
    match post("retrieveUserQuotaSummary", &body, HTTP_TIMEOUT) {
        Ok(response) => {
            let http_status = response.status();
            let text = response.into_string().unwrap_or_default();
            match serde_json::from_str::<Value>(&text)
                .ok()
                .map(|value| parse_summary(&value))
            {
                Some(groups) if !groups.is_empty() => outcome(
                    "ok",
                    None,
                    Some(http_status),
                    Some(AntigravityUsage { plan, groups }),
                    None,
                ),
                _ => outcome(
                    "error",
                    None,
                    Some(http_status),
                    None,
                    Some("Antigravity usage response was unexpected"),
                ),
            }
        }
        Err(ureq::Error::Status(status, response)) => {
            let _ = response.into_string();
            let message = if status == 401 {
                if credential.expires_at.is_some_and(|at| at <= now) {
                    EXPIRED_HINT.to_string()
                } else {
                    "Antigravity rejected the saved sign-in. Run `agy` once in Terminal.".into()
                }
            } else {
                format!("Antigravity usage request failed ({status})")
            };
            outcome("error", None, Some(status), None, Some(&message))
        }
        Err(error) => outcome(
            "error",
            None,
            None,
            None,
            Some(&format!("Antigravity usage request failed: {error}")),
        ),
    }
}

fn user_agent(cli_version: Option<&str>) -> String {
    let version = cli_version
        .map(str::trim)
        .filter(|v| valid_version(v))
        .unwrap_or(FALLBACK_CLI_VERSION);
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        other => other,
    };
    format!("antigravity/cli/{version} (irgatos; os_type={os}; arch={arch}; auth_method=consumer)")
}

fn valid_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 40
        && value.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'+'))
}

#[derive(Debug, PartialEq)]
struct Credential {
    access_token: String,
    expires_at: Option<i64>,
}

fn read_credential() -> Option<Credential> {
    #[cfg(target_os = "macos")]
    if let Some(credential) = read_keychain().as_deref().and_then(parse_credential) {
        return Some(credential);
    }
    token_files()
        .into_iter()
        .find_map(|path| parse_credential(&std::fs::read_to_string(path).ok()?))
}

/// Where `agy` falls back to a file when no keyring is available.
fn token_files() -> Vec<PathBuf> {
    let Some(home) = dirs_home().map(PathBuf::from) else {
        return Vec::new();
    };
    ["antigravity-cli", "antigravity-acp", "antigravity"]
        .into_iter()
        .map(|dir| {
            home.join(".gemini")
                .join(dir)
                .join("antigravity-oauth-token")
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn read_keychain() -> Option<String> {
    let args = [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
    ]
    .map(String::from);
    let output =
        crate::harness::exec_output("/usr/bin/security", &args, None, KEYCHAIN_TIMEOUT).ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// go-keyring stores values that are not plain ASCII behind a prefix.
fn decode_keyring_value(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if let Some(encoded) = raw.strip_prefix("go-keyring-base64:") {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded.trim())
            .ok()?;
        return String::from_utf8(bytes).ok();
    }
    if let Some(encoded) = raw.strip_prefix("go-keyring-encoded:") {
        let encoded = encoded.trim();
        if encoded.len() % 2 != 0 {
            return None;
        }
        let bytes = (0..encoded.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(encoded.get(i..i + 2)?, 16).ok())
            .collect::<Option<Vec<u8>>>()?;
        return String::from_utf8(bytes).ok();
    }
    Some(raw.to_string())
}

/// `{"token": {"access_token", "expiry", …}, "auth_method", "id_token"}`.
fn parse_credential(raw: &str) -> Option<Credential> {
    let text = decode_keyring_value(raw)?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let token = value.get("token").unwrap_or(&value);
    let access_token = token
        .get("access_token")
        .or_else(|| token.get("accessToken"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())?
        .to_string();
    let expires_at = token.get("expiry").and_then(timestamp_seconds);
    Some(Credential {
        access_token,
        expires_at,
    })
}

fn read_cached_project() -> Option<String> {
    let home = PathBuf::from(dirs_home()?);
    ["antigravity-cli", "antigravity-acp"]
        .into_iter()
        .find_map(|dir| {
            let path = home
                .join(".gemini")
                .join(dir)
                .join("cache")
                .join("default_project_id.txt");
            let text = std::fs::read_to_string(path).ok()?;
            let id = text.trim();
            valid_project(id).then(|| id.to_string())
        })
}

fn valid_project(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn project_id(value: &Value) -> Option<String> {
    let project = value.get("cloudaicompanionProject")?;
    let id = project
        .as_str()
        .or_else(|| project.get("id").and_then(Value::as_str))?
        .trim();
    valid_project(id).then(|| id.to_string())
}

fn plan_name(value: &Value) -> Option<String> {
    ["paidTier", "currentTier"].into_iter().find_map(|key| {
        let tier = value.get(key)?;
        let name = tier.get("name").and_then(Value::as_str).map(str::trim);
        let label = match tier.get("id").and_then(Value::as_str) {
            Some("free-tier") => Some("Free"),
            Some("standard-tier") => Some("Standard"),
            Some("g1-pro-tier") => Some("Pro"),
            Some("g1-ultra-tier") => Some("Ultra"),
            _ => None,
        };
        label
            .map(String::from)
            .or_else(|| name.filter(|n| !n.is_empty()).map(String::from))
    })
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// RFC 3339, or epoch seconds / milliseconds (13+ digits).
fn timestamp_seconds(value: &Value) -> Option<i64> {
    if let Some(text) = value.as_str() {
        let text = text.trim();
        if let Ok(parsed) = OffsetDateTime::parse(text, &Rfc3339) {
            return Some(parsed.unix_timestamp());
        }
    }
    let n = number(value)?;
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    Some(if n >= 1e12 {
        (n / 1000.0) as i64
    } else {
        n as i64
    })
}

/// "5h" / "18000s" / "weekly" / "604800s" and the like, read from the
/// bucket's window, then its id and label.
fn classify_window(bucket: &Value) -> &'static str {
    let fields = ["window", "bucketId", "displayName"];
    for key in fields {
        let Some(raw) = bucket.get(key) else { continue };
        if let Some(seconds) = raw
            .as_str()
            .and_then(|s| s.trim().strip_suffix('s'))
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| raw.get("seconds").and_then(number))
        {
            let hours = seconds / 3600.0;
            if (4.0..=6.0).contains(&hours) {
                return "session";
            }
            if (24.0 * 6.0..=24.0 * 8.0).contains(&hours) {
                return "weekly";
            }
        }
        let Some(text) = raw.as_str() else { continue };
        let lower = text.to_ascii_lowercase();
        if lower.contains("week") || lower.contains("7d") || lower.contains("7-day") {
            return "weekly";
        }
        if lower.contains("5h")
            || lower.contains("5-hour")
            || lower.contains("5 hour")
            || lower.contains("five")
        {
            return "session";
        }
    }
    "other"
}

/// `{"groups": [{"displayName", "buckets": [{"bucketId", "displayName",
/// "window", "remainingFraction", "resetTime"}]}]}`.
fn parse_summary(value: &Value) -> Vec<AntigravityGroup> {
    let Some(groups) = value.get("groups").and_then(Value::as_array) else {
        return Vec::new();
    };
    groups
        .iter()
        .enumerate()
        .filter_map(|(index, group)| {
            let label = text(group, "displayName")
                .or_else(|| text(group, "groupId"))
                .unwrap_or_else(|| format!("Group {}", index + 1));
            let id = text(group, "groupId")
                .or_else(|| text(group, "id"))
                .unwrap_or_else(|| label.clone());
            let buckets: Vec<AntigravityBucket> = group
                .get("buckets")
                .and_then(Value::as_array)
                .map(|buckets| buckets.iter().filter_map(parse_bucket).collect())
                .unwrap_or_default();
            (!buckets.is_empty()).then_some(AntigravityGroup { id, label, buckets })
        })
        .collect()
}

fn parse_bucket(bucket: &Value) -> Option<AntigravityBucket> {
    let resets_at = bucket
        .get("resetTime")
        .and_then(timestamp_seconds)
        .map(|seconds| seconds * 1000);
    // Proto3 JSON omits zero values: a bucket that names its reset but no
    // remaining share has none left. Without either it says nothing.
    let remaining = match bucket.get("remainingFraction").and_then(number) {
        Some(fraction) if fraction.is_finite() => fraction.clamp(0.0, 1.0),
        Some(_) => return None,
        None if resets_at.is_some() => 0.0,
        None => return None,
    };
    let label = text(bucket, "displayName");
    let id = text(bucket, "bucketId")
        .or_else(|| label.clone())
        .unwrap_or_else(|| "bucket".into());
    Some(AntigravityBucket {
        id,
        label,
        window: classify_window(bucket).into(),
        remaining_fraction: remaining,
        resets_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_keyring_json_plain_and_encoded() {
        let json = r#"{"token":{"access_token":"ya29.x","token_type":"Bearer","refresh_token":"r","expiry":"2026-11-30T01:02:03.123456789Z"},"auth_method":"consumer"}"#;
        let expected = Credential {
            access_token: "ya29.x".into(),
            expires_at: Some(
                OffsetDateTime::parse("2026-11-30T01:02:03Z", &Rfc3339)
                    .unwrap()
                    .unix_timestamp(),
            ),
        };
        assert_eq!(parse_credential(json), Some(expected));
        let b64 = format!(
            "go-keyring-base64:{}",
            base64::engine::general_purpose::STANDARD.encode(json)
        );
        assert_eq!(parse_credential(&b64).unwrap().access_token, "ya29.x");
        let hex: String = json.bytes().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            parse_credential(&format!("go-keyring-encoded:{hex}"))
                .unwrap()
                .access_token,
            "ya29.x"
        );
        assert_eq!(parse_credential(r#"{"token":{}}"#), None);
        assert_eq!(parse_credential("not json"), None);
    }

    #[test]
    fn parses_groups_and_windows() {
        let value = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {"bucketId": "gemini-5h", "displayName": "5-hour limit", "window": "18000s",
                         "remainingFraction": 0.75, "resetTime": "2026-11-30T05:00:00Z"},
                        {"bucketId": "gemini-weekly", "displayName": "Weekly", "window": "WEEKLY",
                         "remainingFraction": "0.5", "resetTime": "2026-12-03T00:00:00Z"}
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        {"bucketId": "3p-5h", "resetTime": "2026-11-30T04:00:00Z"},
                        {"bucketId": "3p-weekly", "remainingFraction": 1}
                    ]
                },
                {"displayName": "Empty", "buckets": []}
            ]
        });
        let groups = parse_summary(&value);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].label, "Gemini Models");
        assert_eq!(groups[0].buckets[0].window, "session");
        assert_eq!(groups[0].buckets[0].remaining_fraction, 0.75);
        assert_eq!(
            groups[0].buckets[0].resets_at,
            Some(
                OffsetDateTime::parse("2026-11-30T05:00:00Z", &Rfc3339)
                    .unwrap()
                    .unix_timestamp()
                    * 1000
            )
        );
        assert_eq!(groups[0].buckets[1].window, "weekly");
        assert_eq!(groups[0].buckets[1].remaining_fraction, 0.5);
        // Omitted zero with a reset time: exhausted.
        assert_eq!(groups[1].buckets[0].window, "session");
        assert_eq!(groups[1].buckets[0].remaining_fraction, 0.0);
        assert_eq!(groups[1].buckets[1].window, "weekly");
        assert!(parse_summary(&json!({})).is_empty());
    }

    #[test]
    fn plan_and_project_from_load_code_assist() {
        let value = json!({
            "currentTier": {"id": "standard-tier", "name": "Gemini Code Assist"},
            "paidTier": {"id": "g1-pro-tier", "name": "Google AI Pro"},
            "cloudaicompanionProject": "fine-thing-123"
        });
        assert_eq!(plan_name(&value).as_deref(), Some("Pro"));
        assert_eq!(project_id(&value).as_deref(), Some("fine-thing-123"));
        let nested =
            json!({"cloudaicompanionProject": {"id": "p-1"}, "currentTier": {"name": "Odd"}});
        assert_eq!(project_id(&nested).as_deref(), Some("p-1"));
        assert_eq!(plan_name(&nested).as_deref(), Some("Odd"));
        assert_eq!(
            project_id(&json!({"cloudaicompanionProject": "bad id/../"})),
            None
        );
    }

    /// Asks Google with this Mac's own `agy` sign-in and the fallback version.
    /// `cargo test --lib antigravity_usage -- --ignored --nocapture`
    #[test]
    #[ignore = "live: needs agy signed in and the network"]
    fn live_quota_accepts_the_fallback_user_agent() {
        let fetched = fetch_sync(None);
        println!(
            "status={} http={:?} error={:?}",
            fetched.status, fetched.http_status, fetched.error
        );
        for group in fetched.usage.iter().flat_map(|usage| &usage.groups) {
            for bucket in &group.buckets {
                println!(
                    "{} / {} [{}]: {:.0}% left",
                    group.label,
                    bucket.label.as_deref().unwrap_or(&bucket.id),
                    bucket.window,
                    bucket.remaining_fraction * 100.0
                );
            }
        }
        assert_eq!(fetched.status, "ok");
    }

    #[test]
    fn user_agent_uses_the_cli_family() {
        assert!(user_agent(Some("1.6.0")).starts_with("antigravity/cli/1.6.0 (irgatos; os_type="));
        assert!(user_agent(Some("evil; x")).starts_with("antigravity/cli/1.5.3 "));
        assert!(user_agent(None).contains("auth_method=consumer"));
    }
}
