//! Fault-isolated live watcher for incoming Bloop.email messages.
//!
//! Spawns a dedicated daemon thread that streams `bloop watch inbox --json`
//! when Bloop CLI is installed and has connected accounts. On each incoming
//! message it invalidates Irgatos's unread badge cache and emits
//! `mail:incoming` so the sidebar badge, Mail view and Fleet update
//! immediately instead of waiting for periodic polling.
//!
//! Failures or restarts of `bloop watch` are absorbed with exponential
//! backoff so this watcher can never stall or crash the 24/7 duty core.

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use super::bloop::{self, parse_date_ms};
use super::{data_dir, forget_unread};
use crate::untrusted_text::strip_controls;

pub(crate) const INCOMING_MAIL_EVENT: &str = "mail:incoming";

const INITIAL_BACKOFF: Duration = Duration::from_secs(5);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const IDLE_RECHECK: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IncomingMailEvent {
    pub id: String,
    pub account: String,
    pub from: String,
    pub subject: String,
    pub preview: String,
    pub date: i64,
    pub category: String,
    pub unread: bool,
}

/// Parses one NDJSON line emitted by `bloop watch inbox --json`.
pub(super) fn parse_watch_line(line: &str) -> Option<IncomingMailEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    let id = value.get("id").and_then(Value::as_str)?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    Some(IncomingMailEvent {
        id,
        account: value
            .get("account")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        from: strip_controls(
            value
                .get("from")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string(),
        subject: strip_controls(
            value
                .get("subject")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string(),
        preview: strip_controls(
            value
                .get("preview")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
        .trim()
        .to_string(),
        date: value
            .get("date")
            .and_then(Value::as_str)
            .map(parse_date_ms)
            .unwrap_or(0),
        category: value
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        unread: value
            .get("unread")
            .and_then(Value::as_bool)
            .unwrap_or(true),
    })
}

/// Starts the background `bloop watch` daemon thread. Safe to call once on app
/// startup; never panics or blocks startup.
pub(crate) fn init(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("bloop-mail-watch".into())
        .spawn(move || run_loop(app));
}

fn run_loop(app: AppHandle) {
    // Let the desktop shell finish booting before probing Bloop.
    std::thread::sleep(Duration::from_secs(5));
    let mut backoff = INITIAL_BACKOFF;

    loop {
        let Ok(dir) = data_dir(&app) else {
            std::thread::sleep(IDLE_RECHECK);
            continue;
        };
        let Some(bloop) = bloop::find(&dir) else {
            std::thread::sleep(IDLE_RECHECK);
            continue;
        };
        if bloop.accounts().map(|a| a.is_empty()).unwrap_or(true) {
            std::thread::sleep(IDLE_RECHECK);
            continue;
        }

        let started = std::time::Instant::now();
        let spawned = Command::new(bloop.path())
            .args(["watch", "inbox", "--json"])
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();

        let Ok(mut child) = spawned else {
            std::thread::sleep(backoff);
            backoff = (backoff * 2).min(MAX_BACKOFF);
            continue;
        };

        if let Some(stdout) = child.stdout.take() {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else {
                    break;
                };
                if let Some(event) = parse_watch_line(&line) {
                    forget_unread();
                    let _ = app.emit(INCOMING_MAIL_EVENT, &event);
                }
            }
        }

        let _ = child.kill();
        let _ = child.wait();

        // Reset backoff if the watcher stayed healthy for a while.
        if started.elapsed() >= MAX_BACKOFF {
            backoff = INITIAL_BACKOFF;
        }
        std::thread::sleep(backoff);
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bloop_watch_ndjson_line() {
        let line = r#"{"id":"FB9F6FF3.1.2.SU5CT1g","account":"boss@gmail.com","from":"OVH <alerts@ovh.net>","subject":"Disk warning","preview":"SMART alert on node-3","date":"2026-12-17T01:00:00Z","category":"updates","unread":true}"#;
        let event = parse_watch_line(line).unwrap();
        assert_eq!(event.id, "FB9F6FF3.1.2.SU5CT1g");
        assert_eq!(event.account, "boss@gmail.com");
        assert_eq!(event.from, "OVH <alerts@ovh.net>");
        assert_eq!(event.subject, "Disk warning");
        assert_eq!(event.preview, "SMART alert on node-3");
        assert!(event.unread);
        assert!(event.date > 0);
    }

    #[test]
    fn ignores_non_json_or_empty_watch_lines() {
        assert!(parse_watch_line("").is_none());
        assert!(parse_watch_line("watching inbox...").is_none());
        assert!(parse_watch_line("{}").is_none());
        assert!(parse_watch_line(r#"{"id":""}"#).is_none());
    }
}
