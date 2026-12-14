use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::dirs_home;

/// Antigravity's terms allow its OAuth sign-in only inside the official
/// runtime, so the quota comes from the unmodified `agy` CLI in headless mode:
/// `/usage` answers locally with no conversation, turns or tokens.
const USAGE_ARGS: [&str; 4] = ["-p", "/usage", "--output-format", "json"];
const CLI_TIMEOUT: Duration = Duration::from_secs(15);
const NOT_INSTALLED_HINT: &str =
    "Antigravity CLI (`agy`) not found. Install Antigravity, then run `agy` once in Terminal.";
const SIGN_IN_HINT: &str = "Antigravity is not signed in. Run `agy` once in Terminal to sign in.";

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

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageFetch {
    pub status: String,
    /// "not-installed" or "not-signed-in" with `status: "unavailable"`.
    pub reason: Option<String>,
    /// Kept for the frontend's shape; the CLI reports no HTTP status.
    pub http_status: Option<u16>,
    pub usage: Option<AntigravityUsage>,
    pub error: Option<String>,
}

/// Read the 5-hour and weekly quota of the account `agy` is signed in to,
/// by asking `agy` itself.
#[tauri::command]
pub async fn fetch_antigravity_usage() -> Result<AntigravityUsageFetch, String> {
    tauri::async_runtime::spawn_blocking(fetch_sync)
        .await
        .map_err(|e| e.to_string())
}

fn outcome(
    status: &str,
    reason: Option<&str>,
    usage: Option<AntigravityUsage>,
    error: Option<&str>,
) -> AntigravityUsageFetch {
    AntigravityUsageFetch {
        status: status.into(),
        reason: reason.map(String::from),
        http_status: None,
        usage,
        error: error.map(String::from),
    }
}

fn fetch_sync() -> AntigravityUsageFetch {
    let Some(binary) = resolve_agy() else {
        return outcome(
            "unavailable",
            Some("not-installed"),
            None,
            Some(NOT_INSTALLED_HINT),
        );
    };
    let args = USAGE_ARGS.map(String::from);
    // exec_output closes stdin, so a prompt can never hold the call open.
    match crate::harness::exec_output(&binary.to_string_lossy(), &args, None, CLI_TIMEOUT) {
        Ok(output) => classify(
            output.status.success(),
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
        ),
        Err(error) => outcome(
            "error",
            None,
            None,
            Some(&format!("Antigravity usage check failed: {error}")),
        ),
    }
}

/// The `agy` CLI, not the ACP server (`agy_acp_server.par`) the harness runs.
fn resolve_agy() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(home) = dirs_home().map(PathBuf::from) {
        candidates.push(home.join(".local/bin/agy"));
    }
    candidates.push(PathBuf::from("/opt/homebrew/bin/agy"));
    candidates.push(PathBuf::from("/usr/local/bin/agy"));
    if let Some(from_shell) = crate::harness::which_via_login_shell("agy") {
        candidates.push(from_shell);
    }
    crate::harness::first_binary(candidates)
}

/// Turn one `agy -p /usage --output-format json` run into a fetch result.
fn classify(exit_ok: bool, stdout: &str, stderr: &str) -> AntigravityUsageFetch {
    let value = parse_json_output(stdout);
    if let Some(value) = &value {
        let succeeded = value
            .get("status")
            .and_then(Value::as_str)
            .is_none_or(|status| status.eq_ignore_ascii_case("success"));
        let data = value.pointer("/command/data");
        let groups = data.map(parse_groups).unwrap_or_default();
        if succeeded && !groups.is_empty() {
            let plan = data.and_then(|data| text(data, "plan"));
            return outcome("ok", None, Some(AntigravityUsage { plan, groups }), None);
        }
    }
    let reported = value
        .as_ref()
        .and_then(|value| text(value, "error").or_else(|| text(value, "response")));
    let detail = [reported.as_deref().unwrap_or(""), stderr.trim()].join("\n");
    if mentions_sign_in(&detail) {
        return outcome(
            "unavailable",
            Some("not-signed-in"),
            None,
            Some(SIGN_IN_HINT),
        );
    }
    let first_line = detail
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(200).collect::<String>());
    let message = match (first_line, value.is_some(), exit_ok) {
        (Some(line), _, _) => format!("Antigravity usage check failed: {line}"),
        (None, true, _) => "Antigravity usage response was unexpected".into(),
        (None, false, true) => "Antigravity usage output was not JSON".into(),
        (None, false, false) => "Antigravity usage check failed".into(),
    };
    outcome("error", None, None, Some(&message))
}

/// The whole of stdout, or else its last line that is a JSON object, in case
/// a log line leaks around it.
fn parse_json_output(stdout: &str) -> Option<Value> {
    let parsed = |text: &str| {
        serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object)
    };
    parsed(stdout.trim()).or_else(|| {
        stdout
            .lines()
            .rev()
            .map(str::trim)
            .filter(|line| line.starts_with('{'))
            .find_map(parsed)
    })
}

fn mentions_sign_in(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "not signed in",
        "sign in",
        "sign-in",
        "signed out",
        "not logged in",
        "log in",
        "login",
        "unauthenticated",
        "not authenticated",
        "authentication",
        "oauth",
        "credentials",
        "401",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn first_text(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| text(value, key))
}

fn first_field<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|key| value.get(key))
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// RFC 3339, or epoch seconds / milliseconds (13+ digits). The epoch itself
/// (`1970-01-01T00:00:00Z`, sent for an unused bucket) is no reset time.
fn timestamp_seconds(value: &Value) -> Option<i64> {
    let rfc3339 = value
        .as_str()
        .and_then(|text| OffsetDateTime::parse(text.trim(), &Rfc3339).ok());
    let seconds = match rfc3339 {
        Some(parsed) => parsed.unix_timestamp(),
        None => {
            let n = number(value).filter(|n| n.is_finite())?;
            if n >= 1e12 {
                (n / 1000.0) as i64
            } else {
                n as i64
            }
        }
    };
    (seconds > 0).then_some(seconds)
}

/// "5h" / "18000s" / "weekly" / "604800s" and the like, read from the
/// bucket's window, then its id and label.
fn classify_window(bucket: &Value) -> &'static str {
    let fields = ["window", "id", "bucketId", "name", "displayName"];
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

/// `command.data`: `{"groups": [{"name", "buckets": [{"id", "name", "window",
/// "remaining_fraction", "reset_time"}]}]}`, camelCase accepted too.
fn parse_groups(data: &Value) -> Vec<AntigravityGroup> {
    let Some(groups) = data.get("groups").and_then(Value::as_array) else {
        return Vec::new();
    };
    groups
        .iter()
        .enumerate()
        .filter_map(|(index, group)| {
            let label = first_text(group, &["name", "displayName", "groupId", "id"])
                .unwrap_or_else(|| format!("Group {}", index + 1));
            let id = first_text(group, &["id", "groupId"]).unwrap_or_else(|| label.clone());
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
    let resets_at = first_field(bucket, &["reset_time", "resetTime"])
        .and_then(timestamp_seconds)
        .map(|seconds| seconds * 1000);
    // A zero may be left out: a bucket that names its reset but no remaining
    // share has none left. Without either it says nothing.
    let remaining =
        match first_field(bucket, &["remaining_fraction", "remainingFraction"]).and_then(number) {
            Some(fraction) if fraction.is_finite() => fraction.clamp(0.0, 1.0),
            Some(_) => return None,
            None if resets_at.is_some() => 0.0,
            None => return None,
        };
    let label = first_text(bucket, &["name", "displayName"]);
    let id = first_text(bucket, &["id", "bucketId"])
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

    /// What `agy -p "/usage" --output-format json` printed with agy 1.5.20.
    const REAL_OUTPUT: &str = r#"{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t95%\t2026-12-20T03:53:28Z\n","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"description":"Within each group...","groups":[{"name":"Gemini Models","description":"Models within this group: ...","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"...","window":"weekly","remaining_fraction":0.9511546492576599,"reset_time":"2026-12-20T03:53:28Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.8191822171211243,"reset_time":"2026-12-14T03:08:33Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.6405401825904846,"reset_time":"2026-12-17T02:23:40Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}"#;

    fn ms(rfc3339: &str) -> Option<i64> {
        Some(
            OffsetDateTime::parse(rfc3339, &Rfc3339)
                .unwrap()
                .unix_timestamp()
                * 1000,
        )
    }

    #[test]
    fn parses_the_real_usage_payload() {
        let fetched = classify(true, REAL_OUTPUT, "");
        assert_eq!(fetched.status, "ok");
        assert_eq!(fetched.reason, None);
        let usage = fetched.usage.unwrap();
        assert_eq!(usage.plan, None);
        assert_eq!(usage.groups.len(), 2);

        let gemini = &usage.groups[0];
        assert_eq!(gemini.label, "Gemini Models");
        assert_eq!(gemini.id, "Gemini Models");
        assert_eq!(gemini.buckets[0].id, "gemini-weekly");
        assert_eq!(
            gemini.buckets[0].label.as_deref(),
            Some("Weekly Limit Remaining")
        );
        assert_eq!(gemini.buckets[0].window, "weekly");
        assert!((gemini.buckets[0].remaining_fraction - 0.9511546).abs() < 1e-6);
        assert_eq!(gemini.buckets[0].resets_at, ms("2026-12-20T03:53:28Z"));
        assert_eq!(gemini.buckets[1].window, "session");
        assert_eq!(gemini.buckets[1].resets_at, ms("2026-12-14T03:08:33Z"));

        let third_party = &usage.groups[1];
        assert_eq!(third_party.label, "Claude and GPT models");
        assert_eq!(third_party.buckets[0].window, "weekly");
        assert_eq!(third_party.buckets[1].id, "3p-5h");
        assert_eq!(third_party.buckets[1].window, "session");
        assert_eq!(third_party.buckets[1].remaining_fraction, 1.0);
        // The epoch marks an unused bucket: no reset time, never Some(0).
        assert_eq!(third_party.buckets[1].resets_at, None);
    }

    #[test]
    fn accepts_camel_case_and_omitted_zero() {
        let data = serde_json::json!({"groups": [{"displayName": "G", "groupId": "g", "buckets": [
            {"bucketId": "b-5h", "displayName": "5-hour limit", "window": "18000s",
             "remainingFraction": "0.25", "resetTime": "2026-12-14T05:00:00Z"},
            {"bucketId": "b-week", "resetTime": "2026-12-20T00:00:00Z"},
            {"bucketId": "nothing"}
        ]}, {"name": "Empty", "buckets": []}]});
        let groups = parse_groups(&data);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].id, "g");
        assert_eq!(groups[0].label, "G");
        assert_eq!(groups[0].buckets.len(), 2);
        assert_eq!(groups[0].buckets[0].window, "session");
        assert_eq!(groups[0].buckets[0].remaining_fraction, 0.25);
        assert_eq!(groups[0].buckets[1].window, "weekly");
        assert_eq!(groups[0].buckets[1].remaining_fraction, 0.0);
    }

    #[test]
    fn epoch_and_bad_times_are_no_reset() {
        assert_eq!(timestamp_seconds(&"1970-01-01T00:00:00Z".into()), None);
        assert_eq!(timestamp_seconds(&0.into()), None);
        assert_eq!(timestamp_seconds(&"soon".into()), None);
        assert_eq!(
            timestamp_seconds(&1_800_000_000_000_i64.into()),
            Some(1_800_000_000)
        );
    }

    #[test]
    fn finds_json_among_leaked_log_lines() {
        let noisy = format!("I1214 starting agy\n{REAL_OUTPUT}\n");
        assert_eq!(classify(true, &noisy, "").status, "ok");
    }

    #[test]
    fn sign_in_errors_are_not_signed_in() {
        let from_stderr = classify(
            false,
            "",
            "Error: you are not logged in. Run agy to sign in.",
        );
        assert_eq!(from_stderr.status, "unavailable");
        assert_eq!(from_stderr.reason.as_deref(), Some("not-signed-in"));
        assert_eq!(from_stderr.error.as_deref(), Some(SIGN_IN_HINT));

        let from_json = classify(
            false,
            r#"{"status":"ERROR","response":"Authentication required: please sign in"}"#,
            "",
        );
        assert_eq!(from_json.reason.as_deref(), Some("not-signed-in"));
    }

    #[test]
    fn other_failures_stay_errors() {
        let crashed = classify(false, "", "panic: something broke\nstack...");
        assert_eq!(crashed.status, "error");
        assert_eq!(crashed.reason, None);
        assert_eq!(
            crashed.error.as_deref(),
            Some("Antigravity usage check failed: panic: something broke")
        );

        let garbage = classify(true, "not json at all", "");
        assert_eq!(garbage.status, "error");
        assert!(garbage.usage.is_none());

        let empty = classify(
            true,
            r#"{"status":"SUCCESS","command":{"data":{"groups":[]}}}"#,
            "",
        );
        assert_eq!(empty.status, "error");
        assert_eq!(
            empty.error.as_deref(),
            Some("Antigravity usage response was unexpected")
        );

        let failed = classify(
            false,
            r#"{"status":"ERROR","error":"quota service down"}"#,
            "",
        );
        assert_eq!(
            failed.error.as_deref(),
            Some("Antigravity usage check failed: quota service down")
        );
    }

    #[test]
    fn not_installed_shape() {
        let fetched = outcome(
            "unavailable",
            Some("not-installed"),
            None,
            Some(NOT_INSTALLED_HINT),
        );
        let json = serde_json::to_value(&fetched).unwrap();
        assert_eq!(json["status"], "unavailable");
        assert_eq!(json["reason"], "not-installed");
        assert_eq!(json["httpStatus"], Value::Null);
    }

    /// Runs this Mac's own `agy`.
    /// `cargo test --lib antigravity_usage -- --ignored --nocapture`
    #[test]
    #[ignore = "live: needs agy installed and signed in"]
    fn live_agy_usage() {
        let fetched = fetch_sync();
        println!(
            "status={} reason={:?} error={:?}",
            fetched.status, fetched.reason, fetched.error
        );
        for group in fetched.usage.iter().flat_map(|usage| &usage.groups) {
            for bucket in &group.buckets {
                println!(
                    "{} / {} [{}]: {:.0}% left, resets {:?}",
                    group.label,
                    bucket.label.as_deref().unwrap_or(&bucket.id),
                    bucket.window,
                    bucket.remaining_fraction * 100.0,
                    bucket.resets_at
                );
            }
        }
        assert_eq!(fetched.status, "ok");
    }
}
