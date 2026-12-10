//! Keeping CuaDriver.app current with its own updater.

use super::*;

pub(super) const UPDATE_CHECK_EVERY: Duration = Duration::from_secs(20 * 60 * 60);

pub(super) fn version_field(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(|version| version.trim_start_matches('v').to_owned())
}

/// `check-update --json` reports `update_available` and the versions.
pub(super) fn parse_update_check(output: &str) -> Option<(bool, Option<String>)> {
    let value: Value = serde_json::from_str(output).ok()?;
    let available = value.get("update_available").and_then(Value::as_bool)?;
    let latest = version_field(
        &value,
        &[
            "latest_version",
            "latest",
            "available_version",
            "remote_version",
        ],
    );
    Some((available, latest))
}

pub(super) fn sharing_active() -> bool {
    selections()
        .lock()
        .map(|selections| {
            selections
                .values()
                .any(|grant| !grant.revoked.load(Ordering::SeqCst))
        })
        .unwrap_or(true)
}

/// Keeps CuaDriver.app current with the driver's own updater, which runs the
/// same installer as the first install; macOS keeps the app's Accessibility
/// and Screen Recording approvals across its signed updates. Only the app
/// bundle is updated (Homebrew and other installs have their own updater),
/// never while a window is shared, at most once per 20 hours unless asked.
pub(super) fn update_driver(forced: bool) -> Result<DriverUpdate, String> {
    static LAST_CHECK: Mutex<Option<std::time::Instant>> = Mutex::new(None);
    static UPDATING: Mutex<()> = Mutex::new(());
    let Ok(_updating) = UPDATING.try_lock() else {
        return Ok(DriverUpdate::new("throttled"));
    };
    {
        let mut last = LAST_CHECK.lock().map_err(|e| e.to_string())?;
        if !forced && last.is_some_and(|at| at.elapsed() < UPDATE_CHECK_EVERY) {
            return Ok(DriverUpdate::new("throttled"));
        }
        *last = Some(std::time::Instant::now());
    }
    let binary = require_binary()?;
    if !inside_app_bundle(&binary) {
        return Ok(DriverUpdate {
            detail: Some(
                "This driver is not CuaDriver.app; update it the way it was installed.".into(),
            ),
            ..DriverUpdate::new("skipped")
        });
    }
    let quick = Duration::from_secs(10);
    let from = run(&binary, &["--version"], quick)
        .ok()
        .and_then(|output| parse_version(&output));
    let mut check = vec!["check-update", "--json"];
    if forced {
        check.push("--no-cache");
    }
    let output = run(&binary, &check, Duration::from_secs(30))?;
    let (available, latest) =
        parse_update_check(&output).ok_or("Cua Driver returned an unreadable update check")?;
    if !available {
        return Ok(DriverUpdate {
            from,
            ..DriverUpdate::new("upToDate")
        });
    }
    if sharing_active() {
        return Ok(DriverUpdate {
            from,
            to: latest,
            detail: Some(
                "A window is shared with a chat; the update waits until sharing stops.".into(),
            ),
            ..DriverUpdate::new("skipped")
        });
    }
    run(&binary, &["update", "--apply"], Duration::from_secs(5 * 60))
        .map_err(|e| format!("Cua Driver update failed: {e}"))?;
    // The old daemon keeps running the previous build; the next window action
    // starts the new one through CuaDriver.app (call_starting_daemon).
    let _ = run(&binary, &["stop"], quick);
    let binary = require_binary()?;
    let to = run(&binary, &["--version"], quick)
        .ok()
        .and_then(|output| parse_version(&output))
        .or(latest);
    Ok(DriverUpdate {
        from,
        to,
        ..DriverUpdate::new("updated")
    })
}
