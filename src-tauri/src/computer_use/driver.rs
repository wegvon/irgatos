//! Finding the Cua Driver binary, running it, and reaching its daemon.

use super::*;

/// The app bundle comes first: macOS ties Accessibility and Screen Recording
/// grants to its stable `com.trycua.driver` identity, so they survive driver
/// updates and Irgatos rebuilds.
pub(super) fn candidates(home: Option<&Path>, from_shell: Option<PathBuf>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if cfg!(target_os = "macos") {
        paths.push(Path::new("/Applications").join(APP_BUNDLE));
        if let Some(home) = home {
            paths.push(home.join("Applications").join(APP_BUNDLE));
        }
        paths = paths
            .into_iter()
            .map(|app| app.join("Contents/MacOS").join(BINARY))
            .collect();
    }
    paths.extend(from_shell);
    if let Some(home) = home {
        paths.push(home.join(".local/bin").join(BINARY));
    }
    paths.push(PathBuf::from("/opt/homebrew/bin").join(BINARY));
    paths.push(PathBuf::from("/usr/local/bin").join(BINARY));
    paths
}

pub(super) fn resolve_binary() -> Option<PathBuf> {
    let home = dirs_home().map(PathBuf::from);
    first_binary(candidates(home.as_deref(), which_via_login_shell(BINARY)))
}

pub(super) fn inside_app_bundle(path: &Path) -> bool {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    resolved
        .components()
        .any(|part| part.as_os_str() == APP_BUNDLE)
}

pub(super) fn run(binary: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let output = exec_output(&binary.to_string_lossy(), &args, None, timeout)?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if output.status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(format!("{} {}", stderr.trim(), stdout).trim().to_owned())
}

pub(super) fn parse_version(output: &str) -> Option<String> {
    let line = output.lines().next()?.trim();
    let version = line.strip_prefix(BINARY).unwrap_or(line).trim();
    (!version.is_empty()).then(|| version.to_owned())
}

pub(super) fn parse_telemetry(output: &str) -> (Option<bool>, Option<String>) {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return (None, None);
    };
    (
        value.get("enabled").and_then(Value::as_bool),
        value
            .get("source")
            .and_then(Value::as_str)
            .map(str::to_owned),
    )
}

/// `permissions status --json` only reports booleans when the driver's own
/// daemon answers; otherwise it returns `status: "unknown"` with a reason.
pub(super) fn parse_permissions(output: &str) -> ComputerUsePermissions {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return ComputerUsePermissions {
            detail: Some("Could not read the permission status.".into()),
            ..Default::default()
        };
    };
    ComputerUsePermissions {
        accessibility: value.get("accessibility").and_then(Value::as_bool),
        screen_recording: value.get("screen_recording").and_then(Value::as_bool),
        detail: value
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_owned),
    }
}

pub(super) fn status() -> ComputerUseStatus {
    let Some(binary) = resolve_binary() else {
        return ComputerUseStatus::default();
    };
    let quick = Duration::from_secs(5);
    let version = run(&binary, &["--version"], quick)
        .ok()
        .and_then(|output| parse_version(&output));
    let (telemetry_enabled, telemetry_source) =
        run(&binary, &["telemetry", "status", "--json"], quick)
            .map(|output| parse_telemetry(&output))
            .unwrap_or((None, None));
    let permissions = cfg!(target_os = "macos").then(|| {
        match run(
            &binary,
            &["permissions", "status", "--json"],
            Duration::from_secs(10),
        ) {
            Ok(output) => parse_permissions(&output),
            Err(error) => ComputerUsePermissions {
                detail: Some(error),
                ..Default::default()
            },
        }
    });
    ComputerUseStatus {
        app_bundle: inside_app_bundle(&binary),
        binary_path: Some(binary.to_string_lossy().into_owned()),
        version,
        telemetry_enabled,
        telemetry_source,
        permissions,
    }
}

pub(super) fn require_binary() -> Result<PathBuf, String> {
    resolve_binary().ok_or_else(|| "Cua Driver is not installed".to_owned())
}

pub(super) fn daemon_not_running(error: &str) -> bool {
    error.contains("daemon is not running")
}

pub(super) fn app_bundle_of(binary: &Path) -> Option<PathBuf> {
    let resolved = std::fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
    resolved
        .ancestors()
        .find(|path| path.file_name().is_some_and(|name| name == APP_BUNDLE))
        .map(Path::to_path_buf)
}

/// One-shot `call` needs the driver's daemon, which stops on logout, restart
/// or a driver update. Start it the way the driver's own `mcp` adapter does:
/// through LaunchServices, so it keeps CuaDriver.app's Accessibility and
/// Screen Recording grants. The lock keeps parallel calls from starting two.
pub(super) fn call_starting_daemon(
    binary: &Path,
    call: impl Fn() -> Result<String, String>,
) -> Result<String, String> {
    static STARTING: Mutex<()> = Mutex::new(());
    let first = call();
    let Err(error) = &first else { return first };
    if !cfg!(target_os = "macos") || !daemon_not_running(error) {
        return first;
    }
    let Some(app) = app_bundle_of(binary) else {
        return Err("Cua Driver is not running. Open CuaDriver.app once".into());
    };
    let _starting = STARTING.lock().map_err(|e| e.to_string())?;
    match call() {
        Err(error) if daemon_not_running(&error) => {}
        other => return other,
    }
    let app = app.to_string_lossy().into_owned();
    run(
        Path::new("/usr/bin/open"),
        &["-n", "-g", &app, "--args", "serve"],
        Duration::from_secs(10),
    )
    .map_err(|e| format!("Could not start Cua Driver: {e}"))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        std::thread::sleep(Duration::from_millis(250));
        match call() {
            Err(error) if daemon_not_running(&error) && std::time::Instant::now() < deadline => {}
            Err(error) if daemon_not_running(&error) => {
                return Err("Cua Driver did not start".into())
            }
            other => return other,
        }
    }
}

pub(super) fn call_driver(tool: &str, args: Value) -> Result<Value, String> {
    let binary = require_binary()?;
    let encoded = args.to_string();
    let output = call_starting_daemon(&binary, || {
        run(&binary, &["call", tool, &encoded], Duration::from_secs(30))
    })?;
    let value: Value = serde_json::from_str(&output)
        .map_err(|_| "Cua Driver returned an unreadable response".to_owned())?;
    if value.get("isError").and_then(Value::as_bool) == Some(true) || value.get("error").is_some() {
        return Err(value.to_string());
    }
    Ok(value)
}
