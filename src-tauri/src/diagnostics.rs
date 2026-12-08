//! Settings › Diagnostics: a read-only look at what this app is running and
//! storing, and a plain-text report to paste into an issue.
//!
//! It only counts and reads status. No token, password, key or path is read
//! into it, and everything it returns, the report included, still goes
//! through `secrets::scrub_for_model` in case an error message carries one.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Processes {
    /// Agent CLIs this window supervises.
    pub harness_children: usize,
    pub ptys: usize,
    /// Agents kept running across a restart, waiting to be claimed.
    pub kept_sessions: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEngine {
    pub enabled: bool,
    pub state: String,
    pub port: Option<u64>,
    pub pid: Option<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Database {
    /// `irgat.db`, absent when it does not exist yet.
    pub size_bytes: Option<u64>,
    pub wal_bytes: Option<u64>,
    /// Unix milliseconds of the newest rolling snapshot.
    pub last_snapshot_at: Option<i64>,
    pub snapshots: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    /// Machines paired in Settings › Connections.
    pub machines: usize,
    pub ssh_tunnels: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebAccess {
    pub running: bool,
    pub port: u16,
    pub streams: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relay {
    pub registered: bool,
    pub connected: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneLink {
    pub enabled: bool,
    pub running: bool,
    /// A phone has its event stream open.
    pub listening: bool,
    pub devices: usize,
    /// Absent when no relay is set.
    pub relay: Option<Relay>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    /// Unix milliseconds.
    pub generated_at: i64,
    pub version: String,
    pub platform: String,
    pub processes: Processes,
    pub local_engine: LocalEngine,
    pub database: Database,
    pub remote: Remote,
    pub web_access: WebAccess,
    pub phone_link: PhoneLink,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

fn file_size(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|meta| meta.len())
}

fn snapshot_millis(path: &Path) -> Option<i64> {
    path.file_stem()?.to_str()?.parse().ok()
}

/// Sizes of `db` and its write-ahead log, and its rolling snapshots.
pub fn database(db: &Path) -> Database {
    let mut wal = db.as_os_str().to_os_string();
    wal.push("-wal");
    let snapshots = crate::session_snapshots::snapshots(db);
    Database {
        size_bytes: file_size(db),
        wal_bytes: file_size(Path::new(&wal)),
        last_snapshot_at: snapshots.last().and_then(|path| snapshot_millis(path)),
        snapshots: snapshots.len(),
    }
}

/// A status the command already serializes for the renderer, read as JSON so
/// this module sees only its public fields.
fn as_json(value: impl Serialize) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn local_engine(status: &Value) -> LocalEngine {
    LocalEngine {
        enabled: flag(status, "enabled"),
        state: text(status, "state").unwrap_or_else(|| "unknown".into()),
        port: status.get("port").and_then(Value::as_u64),
        pid: status.get("pid").and_then(Value::as_u64),
        error: text(status, "error"),
    }
}

fn phone_link(status: &Value, listening: bool) -> PhoneLink {
    PhoneLink {
        enabled: flag(status, "enabled"),
        running: flag(status, "running"),
        listening,
        devices: status
            .get("devices")
            .and_then(Value::as_array)
            .map_or(0, Vec::len),
        relay: status
            .get("relay")
            .filter(|relay| relay.is_object())
            .map(|relay| Relay {
                registered: flag(relay, "registered"),
                connected: flag(relay, "connected"),
            }),
        error: text(status, "error"),
    }
}

/// Everything that is read without waiting on the async runtime.
fn collect_blocking(app: &AppHandle) -> Diagnostics {
    let processes = Processes {
        harness_children: app
            .try_state::<crate::harness::HarnessHost>()
            .map_or(0, |host| host.live_count()),
        ptys: app
            .try_state::<crate::pty::PtyHost>()
            .map_or(0, |host| host.live_count()),
        kept_sessions: crate::kept::list(app).len(),
    };
    let local_engine = app
        .try_state::<crate::local_engine::LocalEngine>()
        .map(|state| {
            local_engine(&as_json(crate::local_engine::local_engine_status(
                app.clone(),
                state,
            )))
        })
        .unwrap_or_default();
    let database = app
        .path()
        .app_data_dir()
        .map(|dir| database(&dir.join(crate::session_store::DB_FILE)))
        .unwrap_or_default();
    let remote = app
        .try_state::<crate::remote::RemoteConnections>()
        .map(|state| Remote {
            ssh_tunnels: state.active_tunnels(),
            machines: crate::remote::remote_machines(app.clone(), state)
                .map_or(0, |machines| machines.len()),
        })
        .unwrap_or_default();
    let web_access = app
        .try_state::<crate::web_access::WebAccess>()
        .map(|host| {
            let (running, port, streams) = host.diagnostics();
            WebAccess {
                running,
                port,
                streams,
            }
        })
        .unwrap_or_default();
    Diagnostics {
        generated_at: now_millis(),
        version: app.package_info().version.to_string(),
        platform: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        processes,
        local_engine,
        database,
        remote,
        web_access,
        phone_link: PhoneLink::default(),
    }
}

fn yes(on: bool) -> &'static str {
    if on {
        "yes"
    } else {
        "no"
    }
}

fn bytes(size: Option<u64>) -> String {
    let Some(size) = size else {
        return "none".into();
    };
    const UNITS: [&str; 4] = ["B", "KB", "MB", "GB"];
    let mut value = size as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{size} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn utc(millis: i64) -> String {
    let Ok(at) = time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000)
    else {
        return millis.to_string();
    };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02} UTC",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second()
    )
}

fn optional<T: std::fmt::Display>(value: Option<T>) -> String {
    value.map_or_else(|| "none".into(), |value| value.to_string())
}

/// The report Copy Diagnostics Report puts on the clipboard.
pub fn report(diagnostics: &Diagnostics) -> String {
    let Diagnostics {
        generated_at,
        version,
        platform,
        processes,
        local_engine,
        database,
        remote,
        web_access,
        phone_link,
    } = diagnostics;
    let relay = match &phone_link.relay {
        None => "not set".to_string(),
        Some(relay) => format!(
            "registered {}, connected {}",
            yes(relay.registered),
            yes(relay.connected)
        ),
    };
    let mut lines = vec![
        "Irgatos diagnostics".to_string(),
        format!("Generated: {}", utc(*generated_at)),
        format!("Version: {version} ({platform})"),
        String::new(),
        "Processes".into(),
        format!("  Agent processes: {}", processes.harness_children),
        format!("  Terminals: {}", processes.ptys),
        format!("  Kept sessions: {}", processes.kept_sessions),
        String::new(),
        "Local engine".into(),
        format!("  Enabled: {}", yes(local_engine.enabled)),
        format!("  State: {}", local_engine.state),
        format!("  Port: {}", optional(local_engine.port)),
        format!("  PID: {}", optional(local_engine.pid)),
    ];
    if let Some(error) = &local_engine.error {
        lines.push(format!("  Error: {error}"));
    }
    lines.extend([
        String::new(),
        "Session database".into(),
        format!("  irgat.db: {}", bytes(database.size_bytes)),
        format!("  WAL: {}", bytes(database.wal_bytes)),
        format!(
            "  Last snapshot: {} ({} kept)",
            database.last_snapshot_at.map_or_else(|| "none".into(), utc),
            database.snapshots
        ),
        String::new(),
        "Remote".into(),
        format!("  Paired machines: {}", remote.machines),
        format!("  SSH tunnels: {}", remote.ssh_tunnels),
        String::new(),
        "Browser access".into(),
        format!("  Running: {}", yes(web_access.running)),
        format!("  Port: {}", web_access.port),
        format!("  Event streams: {}", web_access.streams),
        String::new(),
        "Phone link".into(),
        format!("  Enabled: {}", yes(phone_link.enabled)),
        format!("  Running: {}", yes(phone_link.running)),
        format!("  Phone listening: {}", yes(phone_link.listening)),
        format!("  Paired phones: {}", phone_link.devices),
        format!("  Relay: {relay}"),
    ]);
    if let Some(error) = &phone_link.error {
        lines.push(format!("  Error: {error}"));
    }
    lines.join("\n") + "\n"
}

/// The diagnostics with their report, as the renderer receives them, after
/// `scrub` has gone over every string.
pub fn finish(diagnostics: &Diagnostics, scrub: impl FnOnce(&mut Value)) -> Value {
    let mut value = as_json(diagnostics);
    if let Value::Object(map) = &mut value {
        map.insert("report".into(), Value::String(report(diagnostics)));
    }
    scrub(&mut value);
    value
}

#[tauri::command(async)]
pub async fn app_diagnostics(app: AppHandle) -> Result<Value, String> {
    let handle = app.clone();
    let mut diagnostics = tauri::async_runtime::spawn_blocking(move || collect_blocking(&handle))
        .await
        .map_err(|e| e.to_string())?;
    if let Some(host) = app.try_state::<crate::phone_link::PhoneLinkHost>() {
        let listening = crate::phone_link::phone_link_listening(host.clone());
        let status = crate::phone_link::phone_link_status(app.clone(), host)
            .await
            .map(as_json)
            .unwrap_or(Value::Null);
        diagnostics.phone_link = phone_link(&status, listening);
    }
    Ok(finish(&diagnostics, |value| {
        crate::secrets::scrub_for_model(&app, value)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Fake values only; none of these is a real credential.
    const SAVED: &str = "Zx9-FAKE-saved-vault-value-42";
    const GITHUB: &str = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE0000";

    fn sample() -> Diagnostics {
        Diagnostics {
            generated_at: 1_765_000_000_000,
            version: "0.5.3".into(),
            platform: "macos aarch64".into(),
            processes: Processes {
                harness_children: 2,
                ptys: 1,
                kept_sessions: 3,
            },
            local_engine: LocalEngine {
                enabled: true,
                state: "failed".into(),
                port: Some(52_100),
                pid: Some(4_242),
                error: Some(format!("host said: token {SAVED} rejected")),
            },
            database: Database {
                size_bytes: Some(3 * 1024 * 1024),
                wal_bytes: Some(512),
                last_snapshot_at: Some(1_764_999_000_000),
                snapshots: 2,
            },
            remote: Remote {
                machines: 1,
                ssh_tunnels: 1,
            },
            web_access: WebAccess {
                running: true,
                port: 7_420,
                streams: 2,
            },
            phone_link: PhoneLink {
                enabled: true,
                running: true,
                listening: false,
                devices: 1,
                relay: Some(Relay {
                    registered: true,
                    connected: false,
                }),
                error: Some(format!("relay refused GITHUB_TOKEN={GITHUB}")),
            },
        }
    }

    #[test]
    fn the_report_lists_every_part() {
        let report = report(&sample());
        for line in [
            "Version: 0.5.3 (macos aarch64)",
            "Generated: 2025-12-06 05:46:40 UTC",
            "  Agent processes: 2",
            "  Terminals: 1",
            "  Kept sessions: 3",
            "  State: failed",
            "  Port: 52100",
            "  PID: 4242",
            "  irgat.db: 3.0 MB",
            "  WAL: 512 B",
            "  Last snapshot: 2025-12-06 05:30:00 UTC (2 kept)",
            "  Paired machines: 1",
            "  SSH tunnels: 1",
            "  Event streams: 2",
            "  Paired phones: 1",
            "  Relay: registered yes, connected no",
        ] {
            assert!(
                report.lines().any(|entry| entry == line),
                "{line}\n{report}"
            );
        }
    }

    #[test]
    fn nothing_secret_survives_the_scrub() {
        let value = finish(&sample(), |value| {
            crate::secrets::scrub_with(value, &[SAVED])
        });
        let all = value.to_string();
        assert!(!all.contains(SAVED), "{all}");
        assert!(!all.contains(GITHUB), "{all}");
        let report = value["report"].as_str().unwrap();
        assert!(
            !report.contains(SAVED) && !report.contains(GITHUB),
            "{report}"
        );
        assert!(report.contains("[REDACTED]"), "{report}");
        assert_eq!(value["processes"]["harnessChildren"], 2);
        assert_eq!(value["webAccess"]["streams"], 2);
    }

    #[test]
    fn statuses_keep_only_their_public_fields() {
        let engine = local_engine(&json!({
            "enabled": true,
            "state": "running",
            "port": 52100,
            "pid": 7,
            "environmentId": "env-1",
        }));
        assert_eq!(engine.port, Some(52_100));
        assert_eq!(engine.error, None);
        let link = phone_link(
            &json!({
                "enabled": true,
                "running": true,
                "devices": [{"id": "a"}, {"id": "b"}],
                "computerId": "c-1",
                "relay": {"url": "https://relay.example", "registered": true, "connected": true},
            }),
            true,
        );
        assert_eq!(link.devices, 2);
        assert_eq!(
            link.relay,
            Some(Relay {
                registered: true,
                connected: true
            })
        );
        let report = report(&Diagnostics {
            phone_link: link,
            ..sample()
        });
        assert!(!report.contains("relay.example"), "{report}");
        assert!(!report.contains("c-1"), "{report}");
        assert_eq!(phone_link(&Value::Null, false), PhoneLink::default());
    }

    #[test]
    fn database_reads_sizes_and_the_newest_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("irgat.db");
        assert_eq!(database(&db), Database::default());
        std::fs::write(&db, vec![0u8; 2048]).unwrap();
        std::fs::write(dir.path().join("irgat.db-wal"), b"wal").unwrap();
        let snapshots = crate::session_snapshots::snapshot_dir(&db);
        std::fs::create_dir_all(&snapshots).unwrap();
        for stamp in ["1000", "3000", "2000"] {
            std::fs::write(snapshots.join(format!("{stamp}.sqlite3")), b"").unwrap();
        }
        assert_eq!(
            database(&db),
            Database {
                size_bytes: Some(2048),
                wal_bytes: Some(3),
                last_snapshot_at: Some(3000),
                snapshots: 3,
            }
        );
    }
}
