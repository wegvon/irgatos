//! Running an installed tool without a shell, with a deadline.

use super::*;

pub struct Captured {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

pub(super) const READ_LIMIT: u64 = 1024 * 1024;

/// Sign-in variables a tool reads from the user's terminal profile. An app
/// opened from Finder never sees them, so the tool would look signed out.
pub(super) fn terminal_sign_in(program: &str) -> &'static [&'static str] {
    match program {
        "wrangler" | "cloudflared" | "cf" | "cloudflare" => &[
            "CLOUDFLARE_API_TOKEN",
            "CLOUDFLARE_ACCOUNT_ID",
            "CLOUDFLARE_API_KEY",
            "CLOUDFLARE_EMAIL",
        ],
        "op" => &[
            "OP_SERVICE_ACCOUNT_TOKEN",
            "OP_ACCOUNT",
            "OP_VAULT",
            "OP_CONNECT_HOST",
            "OP_CONNECT_TOKEN",
            "OP_CONFIG_DIR",
        ],
        _ => &[],
    }
}

/// Runs a program without a shell, with the user's terminal environment,
/// optional input, and a deadline that stops everything it started.
pub fn capture(
    program: &Path,
    args: &[String],
    cwd: Option<&Path>,
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<Captured, String> {
    let mut command = Command::new(program);
    crate::harness::apply_gui_env(&mut command);
    let name = program
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    // Forwarded tokens and keys, taken out of whatever the tool prints.
    let mut hidden: Vec<String> = Vec::new();
    for key in terminal_sign_in(name) {
        let value = match std::env::var(key) {
            Ok(value) => value,
            Err(_) => {
                let Some(value) = crate::harness::login_shell_env(key) else {
                    continue;
                };
                command.env(key, &value);
                value
            }
        };
        if (key.ends_with("_TOKEN") || key.ends_with("_KEY")) && value.len() >= 8 {
            hidden.push(value);
        }
    }
    command
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = cwd.filter(|c| c.is_dir()) {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let name = program
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start {name}: {e}"))?;
    if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
        });
    }
    let drain = |stream: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut stream) = stream {
                let _ = (&mut stream).take(READ_LIMIT).read_to_end(&mut bytes);
                let _ = std::io::copy(&mut stream, &mut std::io::sink());
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let stdout = drain(
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let stderr = drain(
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let started = Instant::now();
    let (code, timed_out) = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break (status.code(), false);
        }
        if started.elapsed() >= timeout {
            #[cfg(unix)]
            if let Ok(pid) = i32::try_from(child.id()) {
                // SAFETY: signals the group this child leads; no memory involved.
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            break (None, true);
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let clean = |mut text: String| {
        for value in &hidden {
            if text.contains(value.as_str()) {
                text = text.replace(value.as_str(), "[hidden]");
            }
        }
        text
    };
    Ok(Captured {
        code,
        timed_out,
        stdout: clean(stdout.join().unwrap_or_default()),
        stderr: clean(stderr.join().unwrap_or_default()),
    })
}

/// The end of a long output, which usually says how it went.
pub fn clip(text: &str, max: usize) -> (String, bool) {
    let count = text.chars().count();
    if count <= max {
        return (text.to_string(), false);
    }
    (text.chars().skip(count - max).collect(), true)
}

/// An installed program, found the way the user's terminal finds it.
pub fn installed(program: &str) -> Option<PathBuf> {
    crate::harness::resolve_gui_binary(program)
        .filter(|path| path.is_absolute())
        .and_then(|path| std::fs::canonicalize(path).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn op_gets_its_terminal_sign_in() {
        for key in [
            "OP_SERVICE_ACCOUNT_TOKEN",
            "OP_ACCOUNT",
            "OP_VAULT",
            "OP_CONNECT_HOST",
            "OP_CONNECT_TOKEN",
            "OP_CONFIG_DIR",
        ] {
            assert!(terminal_sign_in("op").contains(&key), "{key}");
        }
    }

    #[test]
    fn every_forwarded_sign_in_is_read_from_the_login_shell() {
        for program in ["op", "wrangler", "cloudflared", "cf"] {
            for key in terminal_sign_in(program) {
                assert!(
                    crate::harness::LOGIN_SHELL_KEYS.contains(key),
                    "{program}: {key} is never read from ~/.zshrc"
                );
            }
        }
    }
}
