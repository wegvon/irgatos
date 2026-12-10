use super::*;

// ---------------------------------------------------------------------------
// Processes

pub(super) struct Captured {
    pub(super) success: bool,
    pub(super) stdout: Vec<u8>,
    pub(super) stderr: Vec<u8>,
}

pub(super) fn spawn_reader<R: Read + Send + 'static>(mut pipe: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = pipe.read_to_end(&mut buffer);
        buffer
    })
}

pub(super) fn output_with_timeout(mut cmd: Command, timeout: Duration) -> Result<Captured, String> {
    let program = cmd.get_program().to_string_lossy().into_owned();
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("Failed to run {program}: {error}"))?;
    let stdout = child.stdout.take().map(spawn_reader);
    let stderr = child.stderr.take().map(spawn_reader);
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{program} timed out"));
            }
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(error) => return Err(format!("Failed to wait for {program}: {error}")),
        }
    };
    let join = |handle: Option<thread::JoinHandle<Vec<u8>>>| {
        handle.and_then(|h| h.join().ok()).unwrap_or_default()
    };
    Ok(Captured {
        success: status.success(),
        stdout: join(stdout),
        stderr: join(stderr),
    })
}

/// Runs `cmd`, handing each output line to `on_line`, and returns the last
/// lines as the error when it fails.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn run_streaming(
    mut cmd: Command,
    timeout: Duration,
    mut on_line: impl FnMut(&str),
) -> Result<(), String> {
    let program = cmd.get_program().to_string_lossy().into_owned();
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("Failed to run {program}: {error}"))?;
    let (tx, rx) = mpsc::channel::<String>();
    let mut readers = Vec::new();
    for pipe in [
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let tx = tx.clone();
        readers.push(thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        }));
    }
    drop(tx);
    let deadline = Instant::now() + timeout;
    let mut tail: Vec<String> = Vec::new();
    let mut remember = |line: String, on_line: &mut dyn FnMut(&str)| {
        let line = line.trim_end().to_string();
        if line.trim().is_empty() {
            return;
        }
        on_line(&line);
        tail.push(line);
        if tail.len() > 25 {
            tail.remove(0);
        }
    };
    let status = loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(line) => remember(line, &mut on_line),
            Err(mpsc::RecvTimeoutError::Disconnected) => break child.wait(),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{program} timed out"));
        }
    };
    for reader in readers {
        let _ = reader.join();
    }
    while let Ok(line) = rx.try_recv() {
        remember(line, &mut on_line);
    }
    match status {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("{program} failed ({status}):\n{}", tail.join("\n"))),
        Err(error) => Err(format!("Failed to wait for {program}: {error}")),
    }
}

pub(super) fn git_program() -> PathBuf {
    crate::harness::resolve_gui_binary("git").unwrap_or_else(|| PathBuf::from("git"))
}

pub(super) fn git_command(dir: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(git_program());
    cmd.arg("-C").arg(dir).args(args);
    crate::harness::apply_gui_env(&mut cmd);
    // Never stop for credentials: a background check has nobody to answer.
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
        .env("GCM_INTERACTIVE", "never")
        .env("LC_ALL", "C");
    cmd
}

pub(super) fn git_with_timeout(
    dir: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<String, String> {
    let output = output_with_timeout(git_command(dir, args), timeout)?;
    if output.success {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        format!("git {} failed", args.join(" "))
    } else {
        stderr
    })
}

pub(super) fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    git_with_timeout(dir, args, GIT_TIMEOUT)
}
