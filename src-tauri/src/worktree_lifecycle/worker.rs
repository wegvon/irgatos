use super::*;

/// What the app prepared in a worker checkout before the worker's first turn.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerEnvironment {
    /// Ignored dependency folders cloned from the lead checkout.
    pub dependencies: Vec<String>,
    /// Small ignored configuration files copied from the lead checkout.
    pub config: Vec<String>,
    /// The project's worktree setup command, when it has one.
    pub setup_command: Option<String>,
    pub port: Option<u16>,
}

/// Lives in the worker's own Git dir, so a retained checkout is not prepared twice.
pub(super) const WORKER_ENV_FILE: &str = "irgatos-worker-env.json";
pub(super) const DEPENDENCY_DIRS: &[&str] = &["node_modules", ".venv", "venv"];
pub(super) const MAX_CONFIG_FILE_BYTES: u64 = 1024 * 1024;
pub(super) const MAX_CONFIG_FILES: usize = 200;

/// Ignored paths in a checkout; a fully ignored folder is one `dir/` entry.
pub(super) fn ignored_entries(root: &Path) -> Result<Vec<String>, String> {
    let mut cmd = Command::new(crate::harness::tool("git"));
    crate::hide_window_console(&mut cmd);
    let output = cmd
        .arg("-C")
        .arg(root)
        .args([
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("PATH", crate::harness::gui_search_path())
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
        .map(|entry| String::from_utf8_lossy(entry).into_owned())
        .filter(|entry| !entry.split('/').any(|part| part == ".." || part == ".git"))
        .collect())
}

/// Copy-on-write where the volume supports it, so a large `node_modules`
/// costs seconds and no extra space on APFS.
pub(super) fn clone_dir(from: &Path, to: &Path) -> Result<(), String> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let attempts: &[&[&str]] = if cfg!(target_os = "macos") {
        &[&["-cpR"], &["-pR"]]
    } else {
        &[&["-pR"]]
    };
    let mut error = String::new();
    for flags in attempts {
        let output = Command::new("cp")
            .args(*flags)
            .arg(from)
            .arg(to)
            .output()
            .map_err(|e| e.to_string())?;
        if output.status.success() {
            return Ok(());
        }
        error = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let _ = std::fs::remove_dir_all(to);
    }
    Err(error)
}

/// Refuses a copy whose way into either checkout goes through a symbolic
/// link (a committed `packages -> /elsewhere`, say), or whose destination
/// folder resolves outside the worker checkout.
pub(super) fn contained_copy(lead: &Path, worker: &Path, relative: &str) -> Result<(), String> {
    let escapes = || format!("Cannot prepare {relative}: its path goes through a symbolic link");
    let parent = relative.rsplit_once('/').map(|(parent, _)| parent);
    if parent.is_some_and(|parent| path_contains_symlink(lead, parent))
        || path_contains_symlink(worker, relative)
    {
        return Err(escapes());
    }
    let to = worker.join(relative);
    let folder = to.parent().ok_or_else(escapes)?;
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let inside = worker
        .canonicalize()
        .and_then(|root| folder.canonicalize().map(|folder| folder.starts_with(root)))
        .unwrap_or(false);
    if inside {
        Ok(())
    } else {
        Err(escapes())
    }
}

pub(super) fn provision_from_lead(lead: &Path, worker: &Path) -> Result<WorkerEnvironment, String> {
    let mut env = WorkerEnvironment::default();
    for entry in ignored_entries(lead)? {
        let relative = entry.trim_end_matches('/');
        let from = lead.join(relative);
        let to = worker.join(relative);
        if to.symlink_metadata().is_ok() {
            continue;
        }
        let Ok(meta) = from.symlink_metadata() else {
            continue;
        };
        let name = relative.rsplit('/').next().unwrap_or(relative);
        if meta.is_dir() {
            if DEPENDENCY_DIRS.contains(&name) {
                contained_copy(lead, worker, relative)?;
                clone_dir(&from, &to)
                    .map_err(|error| format!("Could not prepare {relative}: {error}"))?;
                env.dependencies.push(relative.to_owned());
            }
        } else if meta.is_file()
            && meta.len() <= MAX_CONFIG_FILE_BYTES
            && env.config.len() < MAX_CONFIG_FILES
        {
            contained_copy(lead, worker, relative)?;
            std::fs::copy(&from, &to).map_err(|e| format!("Could not copy {relative}: {e}"))?;
            env.config.push(relative.to_owned());
        }
    }
    Ok(env)
}

/// Make a fresh worker checkout runnable before the worker starts: ignored
/// dependencies and configuration come from the lead checkout, then the
/// project's own setup command runs to completion. A failure is returned
/// with the setup output, so the lead sees why the worker never started.
pub(crate) fn prepare_worker(
    lead: &Path,
    worker: &Path,
    timeout: Duration,
) -> Result<WorkerEnvironment, String> {
    let location = locate(worker)
        .filter(|location| location.worktree_git_dir.is_some())
        .ok_or("Worker environments are only prepared in linked worktrees")?;
    let marker = location
        .worktree_git_dir
        .as_ref()
        .unwrap()
        .join(WORKER_ENV_FILE);
    if let Some(env) = std::fs::read(&marker)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<WorkerEnvironment>(&bytes).ok())
    {
        return Ok(env);
    }
    let lead = locate(lead).ok_or("The lead checkout is not a Git repository")?;
    let mut env = provision_from_lead(&lead.root, &location.root)?;
    env.port = ensure_port_at(&location, port_is_free);
    let command = match setup_gate(&location, None)? {
        Some(SetupGate::Run(command)) => Some(command),
        Some(SetupGate::NeedsTrust { command, sha256 }) => {
            record_setup(&SetupEvent {
                path: path_to_js(&location.root),
                command: command.clone(),
                status: SetupStatus::NeedsTrust,
                exit_code: None,
                output: String::new(),
                log_path: None,
                port: env.port,
                started_at: now_ms(),
                finished_at: None,
                sha256: Some(sha256),
            });
            return Err(format!(
                "Worker environment setup `{command}` comes from the repository's {SHARED_CONFIG} and is not trusted in this clone yet. The user can review and trust it in Project Settings > Worktree environment (or set this clone's own setup command there), then try again."
            ));
        }
        None => None,
    };
    if let Some(command) = command {
        let done = run_setup(&location, &command, env.port, timeout);
        record_setup(&done);
        if done.status != SetupStatus::Succeeded {
            let exit = done
                .exit_code
                .map(|code| format!(" exited with {code}"))
                .unwrap_or_else(|| " failed".into());
            return Err(format!(
                "Worker environment setup `{command}`{exit}.{}{}",
                if done.output.is_empty() {
                    String::new()
                } else {
                    format!("\n{}", done.output)
                },
                done.log_path
                    .map(|path| format!("\nLog: {path}"))
                    .unwrap_or_default()
            ));
        }
        env.setup_command = Some(command);
    }
    let text = serde_json::to_vec(&env).map_err(|e| e.to_string())?;
    std::fs::write(&marker, text).map_err(|e| e.to_string())?;
    Ok(env)
}
