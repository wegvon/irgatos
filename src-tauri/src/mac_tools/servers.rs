//! `servers.check` and `servers.health`.

use super::*;

/// An SSH destination as written in ~/.ssh/config or user@host, nothing that
/// ssh would read as an option.
pub fn ssh_host_ok(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 120
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@' | ':'))
}

/// What servers.health runs on the server. It only reads.
pub const HEALTH_SCRIPT: &str = "echo '## host'; hostname; uptime; \
echo '## disk'; df -hP 2>/dev/null | head -25; \
echo '## memory'; (free -m 2>/dev/null || vm_stat 2>/dev/null | head -10); \
echo '## containers'; (docker ps --format '{{.Names}}\t{{.Status}}' 2>/dev/null | head -60 || true); \
echo '## stopped containers'; (docker ps -a --filter status=exited --format '{{.Names}}\t{{.Status}}' 2>/dev/null | head -30 || true); \
echo '## failed services'; (systemctl --failed --no-legend --plain 2>/dev/null | head -20 || true)";

/// `notAfter=Jan  5 12:00:00 2027 GMT` (openssl x509 -enddate) as a Unix time.
pub fn parse_not_after(text: &str) -> Option<i64> {
    let line = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("notAfter="))?;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let month = match parts[0] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day: i64 = parts[1].parse().ok()?;
    let mut clock = parts[2].split(':').map(|p| p.parse::<i64>().ok());
    let (h, m, s) = (clock.next()??, clock.next()??, clock.next()??);
    let year: i64 = parts[3].parse().ok()?;
    if !(1..=31).contains(&day) || year < 1970 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + h * 3600 + m * 60 + s)
}

/// Days since 1970-01-01 for a proleptic Gregorian date.
pub(super) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Host and port of an http(s) URL the agent wants checked.
pub fn check_target(raw: &str) -> Result<(String, String, u16, bool), String> {
    let with_scheme = if raw.contains("://") {
        raw.trim().to_string()
    } else {
        format!("https://{}", raw.trim())
    };
    let url = url::Url::parse(&with_scheme).map_err(|_| format!("{raw} is not a web address"))?;
    let https = match url.scheme() {
        "https" => true,
        "http" => false,
        other => {
            return Err(format!(
                "{raw}: only http and https addresses ({other} given)"
            ))
        }
    };
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("{raw} has no host"))?
        .to_string();
    let port = url
        .port_or_known_default()
        .unwrap_or(if https { 443 } else { 80 });
    Ok((url.to_string(), host, port, https))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct CheckInput {
    urls: Vec<String>,
    #[serde(default)]
    certificates: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct HealthInput {
    host: String,
}

pub(super) fn check_one(raw: &str, certificates: bool) -> Value {
    let (url, host, port, https) = match check_target(raw) {
        Ok(target) => target,
        Err(error) => return json!({"url": raw, "ok": false, "error": error}),
    };
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .redirects(5)
        .user_agent("Irgatos server check")
        .build();
    let started = Instant::now();
    let (status, final_url, error) = match agent.get(&url).call() {
        Ok(response) => (
            Some(response.status()),
            Some(response.get_url().to_string()),
            None,
        ),
        Err(ureq::Error::Status(code, response)) => {
            (Some(code), Some(response.get_url().to_string()), None)
        }
        Err(other) => (None, None, Some(other.to_string())),
    };
    let ms = started.elapsed().as_millis() as u64;
    let mut out = json!({
        "url": url,
        "ok": status.is_some_and(|s| s < 400),
        "status": status,
        "ms": ms,
    });
    if let Some(final_url) = final_url.filter(|f| f != &url) {
        out["finalUrl"] = json!(final_url);
    }
    if let Some(error) = error {
        out["error"] = json!(clip(&error, 300).0);
    }
    if https && certificates {
        match certificate_days(&host, port) {
            Ok(days) => out["certificateDaysLeft"] = json!(days),
            Err(error) => out["certificateError"] = json!(error),
        }
    }
    out
}

/// Days until the server's HTTPS certificate runs out, with the system's
/// openssl.
pub(super) fn certificate_days(host: &str, port: u16) -> Result<i64, String> {
    let openssl = installed("openssl").ok_or("openssl is not installed")?;
    let connect = format!("{host}:{port}");
    let hello = capture(
        &openssl,
        &[
            "s_client".into(),
            "-servername".into(),
            host.into(),
            "-connect".into(),
            connect,
        ],
        None,
        Some(Vec::new()),
        Duration::from_secs(12),
    )?;
    if hello.timed_out || !hello.stdout.contains("BEGIN CERTIFICATE") {
        return Err("could not read the certificate".into());
    }
    let dates = capture(
        &openssl,
        &["x509".into(), "-noout".into(), "-enddate".into()],
        None,
        Some(hello.stdout.into_bytes()),
        Duration::from_secs(5),
    )?;
    let end = parse_not_after(&dates.stdout).ok_or("could not read the certificate's end date")?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    Ok((end - now).div_euclid(86_400))
}

pub(super) fn check(input: &Value) -> Result<Value, String> {
    let input: CheckInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("servers.check: {e}"))?;
    if input.urls.is_empty() || input.urls.len() > 20 {
        return Err("servers.check takes 1-20 urls".into());
    }
    let certificates = input.certificates.unwrap_or(true);
    let handles: Vec<_> = input
        .urls
        .into_iter()
        .map(|url| std::thread::spawn(move || check_one(&url, certificates)))
        .collect();
    let results: Vec<Value> = handles
        .into_iter()
        .map(|h| {
            h.join()
                .unwrap_or_else(|_| json!({"ok": false, "error": "check failed"}))
        })
        .collect();
    let down = results.iter().filter(|r| r["ok"] != json!(true)).count();
    Ok(json!({"results": results, "down": down}))
}

pub(super) fn health(input: &Value) -> Result<Value, String> {
    let input: HealthInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("servers.health: {e}"))?;
    let host = input.host.trim();
    if !ssh_host_ok(host) {
        return Err("host is an SSH name from ~/.ssh/config or user@host".into());
    }
    let ssh = installed("ssh").ok_or("ssh is not installed")?;
    let args: Vec<String> = [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "LogLevel=ERROR",
        "-T",
        host,
        HEALTH_SCRIPT,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let done = capture(&ssh, &args, None, None, Duration::from_secs(30))?;
    let (stdout, _) = clip(&done.stdout, 20_000);
    let (stderr, _) = clip(&done.stderr, 2_000);
    let note = if done.code == Some(255) {
        Some("SSH could not log in without a password prompt (BatchMode). The server needs a key in ~/.ssh/config, or its host key is not known yet; tell the user.")
    } else {
        None
    };
    Ok(json!({
        "host": host,
        "exitCode": done.code,
        "timedOut": done.timed_out,
        "report": stdout,
        "stderr": stderr,
        "note": note,
    }))
}
