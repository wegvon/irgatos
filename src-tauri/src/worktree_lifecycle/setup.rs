use super::*;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SetupStatus {
    Running,
    Succeeded,
    Failed,
    /// Waiting for the user to trust the repository's setup command.
    #[serde(rename = "needs_trust")]
    NeedsTrust,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupEvent {
    pub path: String,
    pub command: String,
    pub status: SetupStatus,
    pub exit_code: Option<i32>,
    pub output: String,
    pub log_path: Option<String>,
    pub port: Option<u16>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    /// SHA-256 of `command`, set when it waits to be trusted.
    pub sha256: Option<String>,
}

pub(super) static SETUP_RUNS: Mutex<Option<HashMap<String, SetupEvent>>> = Mutex::new(None);

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

pub(super) fn record_setup(event: &SetupEvent) {
    let mut runs = SETUP_RUNS.lock().unwrap_or_else(|e| e.into_inner());
    runs.get_or_insert_with(HashMap::new)
        .insert(event.path.clone(), event.clone());
}

/// Setup commands running now, so removing their worktree or quitting the
/// app can stop them.
pub(super) static RUNNING_SETUPS: Mutex<Vec<(PathBuf, Arc<AtomicBool>)>> = Mutex::new(Vec::new());

pub(super) struct RunningSetup(pub(super) Arc<AtomicBool>);

impl RunningSetup {
    fn register(root: &Path) -> Self {
        let cancel = Arc::new(AtomicBool::new(false));
        RUNNING_SETUPS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((root.to_path_buf(), Arc::clone(&cancel)));
        Self(cancel)
    }
}

impl Drop for RunningSetup {
    fn drop(&mut self) {
        RUNNING_SETUPS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(_, cancel)| !Arc::ptr_eq(cancel, &self.0));
    }
}

/// Asks the setups running inside `within` (all of them for `None`) to
/// stop. Returns whether there were any.
pub(super) fn cancel_setups(within: Option<&Path>) -> bool {
    let running = RUNNING_SETUPS.lock().unwrap_or_else(|e| e.into_inner());
    let mut any = false;
    for (root, cancel) in running.iter() {
        if within.is_none_or(|path| contains_working_dir(path, root)) {
            cancel.store(true, Ordering::SeqCst);
            any = true;
        }
    }
    any
}

/// Stops every setup command before the app exits.
pub(crate) fn stop_all_setups() {
    if !cancel_setups(None) {
        return;
    }
    let deadline = Instant::now() + SETUP_STOP_WAIT;
    while Instant::now() < deadline
        && !RUNNING_SETUPS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    {
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub(super) fn setup_shell(command: &str) -> Command {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C").arg(command);
        crate::hide_window_console(&mut cmd);
        cmd
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::process::CommandExt;
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(command);
        // Its own group, so a timeout also stops the installers it started.
        cmd.process_group(0);
        cmd
    }
}

pub(super) fn stop_setup(child: &mut std::process::Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub(super) fn log_tail(path: &Path) -> String {
    let Ok(mut file) = std::fs::File::open(path) else {
        return String::new();
    };
    let len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let _ = file.seek(SeekFrom::Start(len.saturating_sub(SETUP_OUTPUT_TAIL)));
    let mut bytes = Vec::new();
    let _ = file.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).trim().to_owned()
}

/// Run the setup command to completion inside the worktree, logging to its Git dir.
pub(super) fn run_setup(
    location: &GitLocation,
    command: &str,
    port: Option<u16>,
    timeout: Duration,
) -> SetupEvent {
    let started_at = now_ms();
    let log_path = location
        .worktree_git_dir
        .as_ref()
        .map(|dir| dir.join(SETUP_LOG))
        .unwrap_or_else(|| {
            std::env::temp_dir().join(format!("irgatos-setup-{}.log", uuid::Uuid::new_v4()))
        });
    let finish = |status, exit_code, output: String| SetupEvent {
        path: path_to_js(&location.root),
        command: command.to_owned(),
        status,
        exit_code,
        output,
        log_path: Some(path_to_js(&log_path)),
        port,
        started_at,
        finished_at: Some(now_ms()),
        sha256: None,
    };
    let log = match std::fs::File::create(&log_path) {
        Ok(log) => log,
        Err(error) => {
            return finish(
                SetupStatus::Failed,
                None,
                format!("Cannot write the setup log: {error}"),
            )
        }
    };
    let stderr = match log.try_clone() {
        Ok(stderr) => stderr,
        Err(error) => return finish(SetupStatus::Failed, None, error.to_string()),
    };
    let mut cmd = setup_shell(command);
    crate::harness::apply_gui_env(&mut cmd);
    cmd.current_dir(&location.root)
        .env("PATH", crate::harness::gui_search_path())
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(stderr);
    for (key, value) in session_env_at(location, port) {
        cmd.env(key, value);
    }
    crate::send_guard::configure_child(&mut cmd);
    let running = RunningSetup::register(&location.root);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return finish(
                SetupStatus::Failed,
                None,
                format!("Failed to start setup: {error}"),
            )
        }
    };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = log_tail(&log_path);
                return if status.success() {
                    finish(SetupStatus::Succeeded, status.code(), output)
                } else {
                    finish(SetupStatus::Failed, status.code(), output)
                };
            }
            Ok(None) if running.0.load(Ordering::SeqCst) => {
                stop_setup(&mut child);
                let output = log_tail(&log_path);
                return finish(
                    SetupStatus::Failed,
                    None,
                    format!(
                        "{output}\nStopped: the worktree is being removed or Irgatos is quitting."
                    )
                    .trim()
                    .to_owned(),
                );
            }
            Ok(None) if Instant::now() >= deadline => {
                stop_setup(&mut child);
                let output = log_tail(&log_path);
                return finish(
                    SetupStatus::Failed,
                    None,
                    format!(
                        "{output}\nStopped after {} minutes.",
                        timeout.as_secs() / 60
                    )
                    .trim()
                    .to_owned(),
                );
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(error) => {
                stop_setup(&mut child);
                return finish(SetupStatus::Failed, None, error.to_string());
            }
        }
    }
}

pub(super) fn session_env_at(
    location: &GitLocation,
    port: Option<u16>,
) -> Vec<(&'static str, String)> {
    let mut env = vec![("IRGATOS_WORKTREE", path_to_js(&location.root))];
    if let Some(main) = &location.main_root {
        env.push(("IRGATOS_MAIN_WORKTREE", path_to_js(main)));
    }
    if let Some(port) = port {
        env.push(("PORT", port.to_string()));
        env.push(("IRGATOS_PORT", port.to_string()));
    }
    env
}

/// Start the project's setup command in a new worktree on a background thread.
/// Progress arrives as `worktree-setup` events. Returns the command once it
/// runs; a committed command not yet trusted reports `needs_trust` instead.
/// `trust` is the hash of the command the user agreed to run.
pub(crate) fn start_setup(app: AppHandle, path: &Path, trust: Option<&str>) -> Option<String> {
    let location = locate(path)?;
    location.worktree_git_dir.as_ref()?;
    let port = ensure_port_at(&location, port_is_free);
    let event = |command: &str, status, output: String| SetupEvent {
        path: path_to_js(&location.root),
        command: command.to_owned(),
        status,
        exit_code: None,
        output,
        log_path: None,
        port,
        started_at: now_ms(),
        finished_at: None,
        sha256: None,
    };
    let command = match setup_gate(&location, trust) {
        Ok(Some(SetupGate::Run(command))) => command,
        Ok(Some(SetupGate::NeedsTrust { command, sha256 })) => {
            let waiting = SetupEvent {
                sha256: Some(sha256),
                ..event(&command, SetupStatus::NeedsTrust, String::new())
            };
            if let Some(marker) = pending_marker(&location) {
                let _ = std::fs::write(marker, &command);
            }
            record_setup(&waiting);
            let _ = app.emit(SETUP_EVENT, &waiting);
            return None;
        }
        Ok(None) => return None,
        Err(error) => {
            let failed = event("", SetupStatus::Failed, error);
            record_setup(&failed);
            let _ = app.emit(SETUP_EVENT, &failed);
            return None;
        }
    };
    if let Some(marker) = pending_marker(&location) {
        let _ = std::fs::remove_file(marker);
    }
    let running = event(&command, SetupStatus::Running, String::new());
    {
        let mut runs = SETUP_RUNS.lock().unwrap_or_else(|e| e.into_inner());
        let runs = runs.get_or_insert_with(HashMap::new);
        if runs
            .get(&running.path)
            .is_some_and(|run| run.status == SetupStatus::Running)
        {
            return Some(command);
        }
        runs.insert(running.path.clone(), running.clone());
    }
    // Held for the whole run, so the worktree is not removed under it.
    let reservation = match reserve_spawn(&location.root) {
        Ok(reservation) => reservation,
        Err(error) => {
            let failed = SetupEvent {
                finished_at: Some(now_ms()),
                ..event(&command, SetupStatus::Failed, error)
            };
            record_setup(&failed);
            let _ = app.emit(SETUP_EVENT, &failed);
            return None;
        }
    };
    let _ = app.emit(SETUP_EVENT, &running);
    let job = command.clone();
    std::thread::spawn(move || {
        let done = run_setup(&location, &job, port, SETUP_TIMEOUT);
        drop(reservation);
        record_setup(&done);
        let _ = app.emit(SETUP_EVENT, &done);
    });
    Some(command)
}
