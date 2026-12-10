//! Starting and stopping the host process.

use super::*;

/// 32 random bytes, the shape the host accepts as a credential.
pub(super) fn new_token() -> Result<String, String> {
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "Could not create a local engine credential")?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// Records a host that exited on its own.
pub(super) fn reap(inner: &mut Inner) {
    let Some(running) = inner.running.as_mut() else {
        return;
    };
    if let Ok(Some(status)) = running.child.try_wait() {
        inner.error = Some(format!("The local engine stopped unexpectedly ({status})"));
        inner.running = None;
    }
}

pub(super) fn stop_process(mut running: Running) {
    drop(running.stdin.take());
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline {
        if !matches!(running.child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = running.child.kill();
    let _ = running.child.wait();
}

pub(super) fn append_tail(tail: &Mutex<String>, line: &str) {
    if let Ok(mut tail) = tail.lock() {
        tail.push_str(line);
        tail.push('\n');
        if tail.len() > STDERR_TAIL {
            let cut = tail.len() - STDERR_TAIL;
            let cut = (cut..tail.len())
                .find(|&i| tail.is_char_boundary(i))
                .unwrap_or(tail.len());
            tail.drain(..cut);
        }
    }
}

pub(super) fn spawn(launch: &Launch, token: &str) -> Result<Running, String> {
    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.args)
        .envs(launch.env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::hide_window_console(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start the local engine: {e}"))?;
    let fail = |child: &mut Child, message: String| {
        let _ = child.kill();
        let _ = child.wait();
        Err(message)
    };
    // The credential travels on stdin only: never argv, never the environment.
    let mut stdin = child.stdin.take();
    let sent = stdin
        .as_mut()
        .map(|pipe| {
            pipe.write_all(format!("{token}\n").as_bytes())
                .and_then(|()| pipe.flush())
        })
        .is_some_and(|result| result.is_ok());
    if !sent {
        return fail(&mut child, "Could not start the local engine".into());
    }
    let log = launch
        .log
        .as_ref()
        .and_then(|path| File::create(path).ok())
        .map(|file| Arc::new(Mutex::new(file)));
    let tail = Arc::new(Mutex::new(String::new()));
    let (ready_tx, ready_rx) = mpsc::channel::<String>();
    if let Some(stdout) = child.stdout.take() {
        let log = log.clone();
        std::thread::spawn(move || {
            let mut ready = Some(ready_tx);
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if let Some(rest) = line.strip_prefix(READY_PREFIX) {
                    if let Some(tx) = ready.take() {
                        let _ = tx.send(rest.to_string());
                    }
                }
                if let Some(log) = &log {
                    if let Ok(mut file) = log.lock() {
                        let _ = writeln!(file, "{line}");
                    }
                }
            }
        });
    }
    let stderr = child.stderr.take().map(|stderr| {
        let tail = tail.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                append_tail(&tail, &line);
                if let Some(log) = &log {
                    if let Ok(mut file) = log.lock() {
                        let _ = writeln!(file, "{line}");
                    }
                }
            }
        })
    });
    let ready = ready_rx.recv_timeout(READY_TIMEOUT);
    let parsed = ready.ok().and_then(|line| {
        let value: Value = serde_json::from_str(&line).ok()?;
        let port = value
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port > 0)?;
        let environment_id = value
            .get("environmentId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())?
            .to_string();
        Some((port, environment_id))
    });
    let Some((port, environment_id)) = parsed else {
        let _ = child.kill();
        let _ = child.wait();
        if let Some(handle) = stderr {
            let _ = handle.join();
        }
        let detail = tail
            .lock()
            .map(|tail| tail.trim().to_string())
            .unwrap_or_default();
        return Err(if detail.is_empty() {
            "The local engine did not start".into()
        } else {
            format!("The local engine did not start: {detail}")
        });
    };
    Ok(Running {
        child,
        stdin,
        port,
        environment_id,
        token: token.to_string(),
    })
}

/// Errors worded for a host on this computer rather than over SSH.
pub(super) fn local_error(error: String) -> String {
    if error.starts_with("Machine is unreachable") {
        "The local engine is not responding. It restarts on the next request.".into()
    } else {
        error.replacen(
            "Host rejected request",
            "Local engine rejected the request",
            1,
        )
    }
}
