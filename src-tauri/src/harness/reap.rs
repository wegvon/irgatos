use super::*;

pub(super) const KEPT_ENV: &str = "IRGAT_KEPT";

/// Reads a kept agent's output and stderr for this app, and reports its exit
/// once it ends. `stop` hands the agent on to a later app instead. `coalesce`
/// is the spawn's output window: a headless Auto Review asks for a wider one.
#[allow(clippy::too_many_arguments)]
pub(super) fn follow_kept<R: tauri::Runtime>(
    app: AppHandle<R>,
    session_id: String,
    pid: u32,
    files: crate::kept::Files,
    out_from: u64,
    err_from: u64,
    stop: Arc<AtomicBool>,
    coalesce: Duration,
) {
    let stdout_app = app.clone();
    let stdout_id = session_id.clone();
    let (stdout_tx, stdout_drained) = spawn_output_batcher(coalesce, move |lines| {
        let _ = stdout_app.emit(
            STDOUT_EVENT,
            HarnessLines {
                session_id: stdout_id.clone(),
                lines,
            },
        );
    });

    let stderr_app = app.clone();
    let stderr_id = session_id.clone();
    let stderr_files = files.clone();
    let stderr_stop = stop.clone();
    thread::spawn(move || {
        let check = stderr_files.clone();
        crate::kept::follow(
            stderr_files.err(),
            err_from,
            stderr_stop,
            move || crate::kept::ended(&check, pid),
            |line| {
                let _ = stderr_app.emit(
                    STDERR_EVENT,
                    HarnessLine {
                        session_id: stderr_id.clone(),
                        line,
                    },
                );
                true
            },
        );
    });

    thread::spawn(move || {
        let check = files.clone();
        crate::kept::follow(
            files.out(),
            out_from,
            stop.clone(),
            move || crate::kept::ended(&check, pid),
            crate::kept::sender(stdout_tx),
        );
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let _ = stdout_drained.recv_timeout(OUTPUT_DRAIN_WAIT);
        let code = files.exit_code().flatten();
        if let Some(host) = app.try_state::<HarnessHost>() {
            if host.remove_if_pid(&session_id, pid).is_some() {
                host.stop_sse(&session_id);
            }
        }
        // A newer agent for this chat may already own the folder.
        if files.saved_pid() == Some(pid) {
            crate::kept::discard_dir(&files.dir);
        }
        let _ = app.emit(
            EXIT_EVENT,
            HarnessExit {
                session_id,
                code,
                pid,
            },
        );
    });
}

impl HarnessHost {
    pub(super) fn has_child(&self, session_id: &str) -> bool {
        self.lock_inner().children.contains_key(session_id)
    }
}

/// After launch, end the kept chats no window took over (see `kept`).
pub(crate) fn sweep_unclaimed_kept(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(crate::kept::UNCLAIMED_AFTER);
        let Some(host) = app.try_state::<HarnessHost>() else {
            return;
        };
        crate::kept::sweep_unclaimed(&app, |id| host.has_child(id));
    });
}

pub(crate) fn pid_alive(pid: u32) -> bool {
    process_alive(pid)
}

pub(crate) fn terminate_kept(pid: u32) {
    terminate(pid);
}

#[tauri::command(async)]
pub fn harness_kept_list(app: AppHandle) -> Vec<crate::kept::KeptChat> {
    crate::kept::list(&app)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptAttach {
    pub(super) pid: u32,
    /// What the previous app wrote to the agent during this turn.
    pub(super) inputs: Vec<String>,
}

/// The agent as it was started, so the worktree it runs in stays guarded and
/// ending its account ends it too.
pub(super) fn reattached_child(
    resume: &crate::kept::Resume,
    stdin: Box<dyn Write + Send>,
    stop: Arc<AtomicBool>,
) -> LiveChild {
    let (cwd, account) = match &resume.meta {
        Some(meta) => (meta.cwd.clone(), meta.account.clone()),
        // Started by an app that did not record them.
        None => (std::env::current_dir().unwrap_or_default(), None),
    };
    LiveChild {
        cwd,
        stdin: Mutex::new(stdin),
        pid: resume.pid,
        account,
        kept: Some(stop),
    }
}

/// Takes over a Claude chat a previous app left running: its output from the
/// start of the current turn arrives as ordinary harness lines, then live.
#[tauri::command(async)]
pub fn harness_reattach(
    app: AppHandle,
    host: State<'_, HarnessHost>,
    session_id: String,
) -> Result<KeptAttach, String> {
    let resume = crate::kept::resume(&app, &session_id)?;
    let stdin = crate::kept::Input::open(&resume.files)
        .map_err(|e| format!("Could not reach the running chat: {e}"))?;
    let (epoch, kill_all, prev) = host.begin_spawn(&session_id);
    if let Some(prev) = prev {
        if prev.pid != resume.pid {
            terminate(prev.pid);
        } else if let Some(stop) = &prev.kept {
            // The window reloaded under a running app: its readers hand over.
            stop.store(true, Ordering::SeqCst);
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    let live = Arc::new(reattached_child(&resume, Box::new(stdin), stop.clone()));
    if host
        .install_spawn(session_id.clone(), epoch, kill_all, live)
        .is_some()
    {
        return Err(SPAWN_CANCELLED.to_string());
    }
    let err_from = std::fs::metadata(resume.files.err())
        .map(|meta| meta.len())
        .unwrap_or(0);
    follow_kept(
        app,
        session_id,
        resume.pid,
        resume.files,
        resume.out_from,
        err_from,
        stop,
        OUTPUT_COALESCE,
    );
    Ok(KeptAttach {
        pid: resume.pid,
        inputs: resume.inputs,
    })
}

/// Ends a kept chat nothing will take over.
#[tauri::command(async)]
pub fn harness_kept_discard(app: AppHandle, session_id: String) {
    crate::kept::discard(&app, &session_id);
}

/// `async` dispatch keeps kill executable while a sibling `harness_write` is
/// blocked on a wedged child's stdin.
#[tauri::command(async)]
pub fn harness_kill(host: State<'_, HarnessHost>, session_id: String) -> Result<(), String> {
    host.stop_sse(&session_id);
    if let Some(live) = host.kill_session(&session_id) {
        terminate(live.pid);
    }
    Ok(())
}

/// Ends a deleted session's agent and forgets its spawn stamps.
#[tauri::command(async)]
pub fn harness_forget_session(
    host: State<'_, HarnessHost>,
    session_id: String,
) -> Result<(), String> {
    host.stop_sse(&session_id);
    if let Some(live) = host.kill_session(&session_id) {
        terminate(live.pid);
    }
    host.forget_session(&session_id);
    Ok(())
}

/// Off the main thread: `kill_all` waits for the children to die before it
/// returns, and a window close calls this while the app keeps running.
#[tauri::command(async)]
pub fn harness_kill_all(host: State<'_, HarnessHost>) -> Result<(), String> {
    host.kill_all();
    Ok(())
}

pub(super) const KILL_ESCALATE: Duration = Duration::from_secs(2);
/// Quit and `Drop` cannot wait on a detached escalate thread — the process
/// exits first and isolated harness groups stay behind as PID-1 orphans.
#[cfg(not(windows))]
pub(super) const KILL_ALL_GRACE: Duration = Duration::from_millis(300);
#[cfg(not(windows))]
pub(super) const KILL_ALL_KILL_WAIT: Duration = Duration::from_millis(150);
pub(super) const HARNESS_PARENT_ENV: &str = "IRGAT_HARNESS_PARENT";

/// An interactive shell has to source the user's whole rc file; nvm alone can
/// take a second.
#[cfg(not(windows))]
pub(super) const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(5);

/// A spawn that was cancelled mid-fork. The session it was starting is already
/// gone or already replaced, so callers must not register this child.
pub(super) const SPAWN_CANCELLED: &str = "Harness start was cancelled";

pub(super) fn terminate(pid: u32) {
    terminate_after(pid, KILL_ESCALATE);
}

pub(super) fn terminate_after(pid: u32, escalate: Duration) {
    if pid == 0 || pid == 1 {
        return;
    }
    #[cfg(windows)]
    {
        let _ = escalate;
        signal_tree(pid, TreeSignal::Kill);
    }
    #[cfg(not(windows))]
    {
        let strays = stray_descendants(&[pid]);
        signal_tree(pid, TreeSignal::Term);
        signal_strays(&strays, TreeSignal::Term);
        thread::spawn(move || {
            thread::sleep(escalate);
            if tree_alive(pid) {
                signal_tree(pid, TreeSignal::Kill);
            }
            signal_strays(&strays, TreeSignal::Kill);
        });
    }
}

/// Descendants of `roots` running outside their groups. Antigravity starts
/// every command in a group of its own, so signalling the agent's group never
/// reached it: quitting Irgatos left a mail script running. Read before the
/// first signal, because once a parent dies its children are adopted by
/// launchd and the link to the agent is gone.
#[cfg(not(windows))]
pub(super) fn stray_descendants(roots: &[u32]) -> Vec<u32> {
    let Ok(output) = Command::new(tool("ps"))
        .args(["-axo", "pid=,ppid=,pgid="])
        .output()
    else {
        return Vec::new();
    };
    let rows: Vec<(u32, u32, u32)> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace().map(str::parse::<u32>);
            Some((
                fields.next()?.ok()?,
                fields.next()?.ok()?,
                fields.next()?.ok()?,
            ))
        })
        .collect();
    let mut seen: Vec<u32> = roots.to_vec();
    let mut frontier: Vec<u32> = roots.to_vec();
    let mut strays = Vec::new();
    while let Some(parent) = frontier.pop() {
        for &(pid, ppid, pgid) in &rows {
            if ppid != parent || pid <= 1 || seen.contains(&pid) {
                continue;
            }
            seen.push(pid);
            frontier.push(pid);
            if !roots.contains(&pgid) {
                strays.push(pid);
            }
        }
    }
    strays
}

/// Signals each stray and, when it leads one, its group. A pid is a group id
/// only for that group's leader, so the group signal cannot hit a stranger.
#[cfg(not(windows))]
pub(super) fn signal_strays(pids: &[u32], signal: TreeSignal) {
    #[cfg(unix)]
    {
        let sig = match signal {
            TreeSignal::Term => libc::SIGTERM,
            TreeSignal::Kill => libc::SIGKILL,
        };
        for &pid in pids {
            if !tree_alive(pid) {
                continue;
            }
            unsafe {
                libc::kill(-(pid as i32), sig);
                libc::kill(pid as i32, sig);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (pids, signal);
    }
}

/// SIGTERM every tree, then SIGKILL whatever is still standing, before return.
pub(crate) fn terminate_all(pids: &[u32]) {
    let pids: Vec<u32> = pids.iter().copied().filter(|pid| *pid > 1).collect();
    #[cfg(windows)]
    for pid in pids {
        signal_tree(pid, TreeSignal::Kill);
    }
    #[cfg(not(windows))]
    {
        if pids.is_empty() {
            return;
        }
        let strays = stray_descendants(&pids);
        for pid in &pids {
            signal_tree(*pid, TreeSignal::Term);
        }
        signal_strays(&strays, TreeSignal::Term);
        let pids: Vec<u32> = pids.iter().chain(&strays).copied().collect();
        wait_until_dead(&pids, Instant::now() + KILL_ALL_GRACE);
        let remaining: Vec<u32> = pids
            .iter()
            .copied()
            .filter(|pid| tree_alive(*pid))
            .collect();
        if remaining.is_empty() {
            return;
        }
        for pid in &remaining {
            signal_tree(*pid, TreeSignal::Kill);
        }
        wait_until_dead(&remaining, Instant::now() + KILL_ALL_KILL_WAIT);
    }
}

/// The thread that owns each `Child` reaps it, so a killed leader stops
/// answering `kill(pid, 0)` within a poll or two. Reaping here instead would
/// race that thread for the exit status and free the pid while we still signal
/// it.
#[cfg(not(windows))]
pub(super) fn wait_until_dead(pids: &[u32], until: Instant) {
    while Instant::now() < until {
        if pids.iter().all(|pid| !tree_alive(*pid)) {
            return;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

pub(super) enum TreeSignal {
    #[cfg(not(windows))]
    Term,
    Kill,
}

pub(super) fn signal_tree(pid: u32, signal: TreeSignal) {
    #[cfg(unix)]
    {
        let sig = match signal {
            TreeSignal::Term => libc::SIGTERM,
            TreeSignal::Kill => libc::SIGKILL,
        };
        let ipid = pid as i32;
        unsafe {
            // Every child is isolated with process_group(0), so its pid is the
            // stable group id even after the leader exits. Signal the group
            // first; looking it up through a dead leader loses descendants
            // that ignored SIGTERM and prevents the SIGKILL escalation.
            libc::kill(-ipid, sig);
            libc::kill(ipid, sig);
        }
    }
    #[cfg(windows)]
    {
        let _ = signal;
        let mut cmd = Command::new("taskkill");
        crate::hide_window_console(&mut cmd);
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.status();
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = signal;
        let _ = Command::new("kill").arg(pid.to_string()).status();
    }
}

#[cfg(not(windows))]
pub(super) fn tree_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let ipid = pid as i32;
        unsafe { libc::kill(ipid, 0) == 0 || libc::kill(-ipid, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[cfg(unix)]
pub(super) fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[cfg(any(unix, test))]
#[derive(Debug, Clone)]
pub(super) struct ProcessSnapshot {
    pub(super) pid: u32,
    pub(super) ppid: u32,
    pub(super) args: String,
    pub(super) harness_parent: Option<u32>,
}

/// Kill harness trees left behind by a previous Irgatos that exited
/// before SIGKILL ran (crash, force-quit, or the detached escalate thread).
/// Off-thread: the sweep shells out to `ps` and then waits on a SIGKILL, and
/// launch would otherwise hold the first window for both. Nothing this run
/// spawns can be caught by it — our own children carry our pid as the marker.
pub(crate) fn reap_orphaned_harness_processes() {
    #[cfg(unix)]
    {
        let our_pid = std::process::id();
        thread::spawn(move || reap_snapshots(&snapshot_processes(), our_pid));
    }
}

#[cfg(unix)]
pub(super) fn reap_snapshots(rows: &[ProcessSnapshot], our_pid: u32) {
    let pids: Vec<u32> = rows
        .iter()
        .filter(|row| should_reap_process(row, our_pid, process_alive))
        .map(|row| row.pid)
        .collect();
    terminate_all(&pids);
}

#[cfg(any(unix, test))]
pub(super) fn should_reap_process(
    proc: &ProcessSnapshot,
    our_pid: u32,
    parent_alive: impl Fn(u32) -> bool,
) -> bool {
    if proc.pid == our_pid || proc.pid <= 1 || proc.ppid == our_pid {
        return false;
    }
    if let Some(parent) = proc.harness_parent {
        return looks_like_harness_argv(&proc.args) && parent != our_pid && !parent_alive(parent);
    }
    proc.ppid == 1 && is_legacy_orphaned_cursor_acp(&proc.args)
}

/// Pre-marker leftovers: `cursor-agent acp` reparented to launchd.
#[cfg(any(unix, test))]
pub(super) fn is_legacy_orphaned_cursor_acp(args: &str) -> bool {
    if !args.contains("cursor-agent") {
        return false;
    }
    args.split_whitespace().any(|part| part == "acp")
}

/// Argv of an agent CLI we spawned — not a shell, tmux, or `npm start`.
/// Used to decide whose environment is worth opening; the marker still
/// decides what actually dies.
#[cfg(any(unix, test))]
pub(super) fn looks_like_harness_argv(args: &str) -> bool {
    if is_legacy_orphaned_cursor_acp(args) {
        return true;
    }
    let parts: Vec<&str> = args.split_whitespace().collect();
    // `agy` alone is the user's interactive CLI; only `agy acp` is ours.
    let agy_acp = parts.windows(2).any(|pair| {
        pair[1] == "acp"
            && Path::new(pair[0])
                .file_name()
                .is_some_and(|name| name == "agy")
    });
    agy_acp || parts.into_iter().any(is_harness_argv_token)
}

#[cfg(any(unix, test))]
pub(super) fn is_harness_argv_token(part: &str) -> bool {
    let name = Path::new(part)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(part);
    matches!(
        name,
        "cursor-agent"
            | "pi-coding-agent"
            | "claude"
            | "codex"
            | "opencode"
            | "grok"
            | "omp"
            | "fx"
            | "hermes"
            | "devin"
            | "vibe-acp"
            | "agy_acp_server.par"
            | "pi"
            | "worker-server"
            | "app-server"
    )
}

#[cfg(any(all(unix, not(target_os = "linux")), test))]
pub(super) fn parse_ps_row(line: &str) -> Option<ProcessSnapshot> {
    let s = line.trim();
    let pid_end = s.find(char::is_whitespace)?;
    let pid: u32 = s[..pid_end].parse().ok()?;
    let rest = s[pid_end..].trim_start();
    let ppid_end = rest.find(char::is_whitespace)?;
    let ppid: u32 = rest[..ppid_end].parse().ok()?;
    let args = rest[ppid_end..].trim_start();
    if args.is_empty() {
        return None;
    }
    Some(ProcessSnapshot {
        pid,
        ppid,
        args: args.to_string(),
        harness_parent: harness_parent_from_bytes(args.as_bytes()),
    })
}

#[cfg(any(unix, test))]
pub(super) fn harness_parent_from_bytes(buf: &[u8]) -> Option<u32> {
    let mut needle = Vec::with_capacity(HARNESS_PARENT_ENV.len() + 1);
    needle.extend_from_slice(HARNESS_PARENT_ENV.as_bytes());
    needle.push(b'=');
    let pos = buf
        .windows(needle.len())
        .position(|chunk| chunk == needle)?;
    let start = pos + needle.len();
    let digits = buf[start..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count();
    std::str::from_utf8(&buf[start..start + digits])
        .ok()?
        .parse()
        .ok()
}

/// List processes by argv, then open environ only for agent CLIs. Linux
/// orphans sit under `systemd --user`, not pid 1, so the marker (not ppid)
/// is what identifies them.
#[cfg(unix)]
pub(super) fn snapshot_processes() -> Vec<ProcessSnapshot> {
    #[cfg(target_os = "linux")]
    {
        snapshot_from_proc()
    }
    #[cfg(not(target_os = "linux"))]
    {
        snapshot_from_ps()
    }
}

/// `ps -E`/`-e` dumps every process environment; skip that. List argv only,
/// then open environ for agent CLIs. Linux orphans sit under `systemd --user`,
/// not pid 1, so the marker (not ppid) is what identifies them.
#[cfg(all(unix, not(target_os = "linux")))]
pub(super) fn snapshot_from_ps() -> Vec<ProcessSnapshot> {
    let mut cmd = Command::new(tool("ps"));
    #[cfg(target_os = "macos")]
    {
        cmd.args(["-axww", "-o", "pid=", "-o", "ppid=", "-o", "command="]);
    }
    #[cfg(not(target_os = "macos"))]
    {
        cmd.args(["-axww", "-o", "pid=", "-o", "ppid=", "-o", "args="]);
    }
    let Ok(output) = cmd.output() else {
        return Vec::new();
    };
    let mut rows: Vec<ProcessSnapshot> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(parse_ps_row)
        .collect();
    attach_markers_from_env(&mut rows);
    rows
}

#[cfg(target_os = "linux")]
pub(super) fn snapshot_from_proc() -> Vec<ProcessSnapshot> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut rows: Vec<ProcessSnapshot> = entries
        .flatten()
        .filter_map(|entry| {
            let pid: u32 = entry.file_name().to_str()?.parse().ok()?;
            let dir = entry.path();
            let cmdline = std::fs::read(dir.join("cmdline")).ok()?;
            if cmdline.is_empty() {
                return None;
            }
            Some(ProcessSnapshot {
                pid,
                ppid: proc_ppid(&dir)?,
                args: String::from_utf8_lossy(&cmdline).replace('\0', " "),
                harness_parent: None,
            })
        })
        .collect();
    attach_markers_from_env(&mut rows);
    rows
}

#[cfg(unix)]
pub(super) fn attach_markers_from_env(rows: &mut [ProcessSnapshot]) {
    let pids: Vec<u32> = rows
        .iter()
        .filter(|row| row.harness_parent.is_none() && looks_like_harness_argv(&row.args))
        .map(|row| row.pid)
        .collect();
    if pids.is_empty() {
        return;
    }
    let parents = read_harness_parents(&pids);
    for row in rows {
        if row.harness_parent.is_some() {
            continue;
        }
        if let Some(parent) = parents.get(&row.pid).copied() {
            row.harness_parent = Some(parent);
        }
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
pub(super) fn read_harness_parents(pids: &[u32]) -> HashMap<u32, u32> {
    let mut found = HashMap::new();
    if pids.is_empty() {
        return found;
    }
    let list = pids
        .iter()
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let mut cmd = Command::new(tool("ps"));
    #[cfg(target_os = "macos")]
    {
        cmd.args(["-Eww", "-p", &list, "-o", "pid=", "-o", "command="]);
    }
    #[cfg(not(target_os = "macos"))]
    {
        cmd.args(["-eww", "-p", &list, "-o", "pid=", "-o", "args="]);
    }
    let Ok(output) = cmd.output() else {
        return found;
    };
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Some((pid, command)) = parse_ps_pid_command(line) else {
            continue;
        };
        if let Some(parent) = harness_parent_from_bytes(command.as_bytes()) {
            found.insert(pid, parent);
        }
    }
    found
}

#[cfg(any(all(unix, not(target_os = "linux")), test))]
pub(super) fn parse_ps_pid_command(line: &str) -> Option<(u32, String)> {
    let s = line.trim();
    let pid_end = s.find(char::is_whitespace)?;
    let pid: u32 = s[..pid_end].parse().ok()?;
    let command = s[pid_end..].trim_start();
    if command.is_empty() {
        return None;
    }
    Some((pid, command.to_string()))
}

#[cfg(target_os = "linux")]
pub(super) fn read_harness_parents(pids: &[u32]) -> HashMap<u32, u32> {
    pids.iter()
        .filter_map(|pid| {
            let buf = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
            Some((*pid, harness_parent_from_bytes(&buf)?))
        })
        .collect()
}

#[cfg(target_os = "linux")]
pub(super) fn proc_ppid(dir: &Path) -> Option<u32> {
    parse_proc_ppid(&std::fs::read_to_string(dir.join("stat")).ok()?)
}

/// Field 4 of `stat`, counted from the last closing paren: `comm` is unquoted
/// and can hold spaces and parens of its own.
#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_proc_ppid(stat: &str) -> Option<u32> {
    stat.get(stat.rfind(')')? + 1..)?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}
