//! Finds and runs the Graphify CLI (`uv tool install "graphifyy[mcp]"`).
//!
//! A build is two offline steps, both pointed at the project's store folder
//! through `GRAPHIFY_OUT` so nothing is written inside the project:
//! `graphify extract <root> --code-only` (tree-sitter AST, no LLM) and
//! `graphify cluster-only <root> --graph <out>/graph.json --no-label`
//! (communities, `GRAPH_REPORT.md`, `graph.html`, no LLM naming).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub const PACKAGE: &str = "graphifyy[mcp]";
const TOOL_DIR: &str = ".local/share/uv/tools/graphifyy/bin";
const STEP_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const ERROR_TAIL_CHARS: usize = 600;

/// Folders a Mac install of `uv` or a uv tool lands in, after the login PATH.
pub fn candidates(name: &str, home: Option<&Path>, from_path: Option<PathBuf>) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = from_path.into_iter().collect();
    paths.push(Path::new("/opt/homebrew/bin").join(name));
    if let Some(home) = home {
        paths.push(home.join(".local/bin").join(name));
    }
    paths.push(Path::new("/usr/local/bin").join(name));
    if let Some(home) = home {
        paths.push(home.join(TOOL_DIR).join(name));
    }
    paths
}

fn home() -> Option<PathBuf> {
    crate::dirs_home().map(PathBuf::from)
}

pub fn find(name: &str) -> Option<PathBuf> {
    let home = home();
    candidates(
        name,
        home.as_deref(),
        crate::harness::which_via_login_shell(name),
    )
    .into_iter()
    .find(|path| path.is_file())
}

/// How to start Graphify's stdio MCP server: `graphify-mcp`, or the tool
/// venv's Python running `graphify.serve`.
pub fn mcp_runner() -> Option<(PathBuf, Vec<String>)> {
    if let Some(bin) = find("graphify-mcp") {
        return Some((bin, Vec::new()));
    }
    let python = home()?.join(TOOL_DIR).join("python");
    python
        .is_file()
        .then(|| (python, vec!["-m".into(), "graphify.serve".into()]))
}

/// A Graphify step with no inherited environment: no API key can reach it,
/// so it can never make a paid LLM call, and its output goes to `out`.
pub fn graphify_command(graphify: &Path, out: &Path, args: &[&std::ffi::OsStr]) -> Command {
    let mut cmd = Command::new(graphify);
    cmd.args(args)
        .current_dir(out)
        .env_clear()
        .env(
            "PATH",
            "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
        )
        .env("GRAPHIFY_OUT", out)
        .env("GRAPHIFY_QUERY_LOG_DISABLE", "1")
        .env("LANG", "en_US.UTF-8")
        .env("PYTHONIOENCODING", "utf-8");
    if let Some(home) = home() {
        cmd.env("HOME", home);
    }
    if let Ok(tmp) = std::env::var("TMPDIR") {
        cmd.env("TMPDIR", tmp);
    }
    cmd
}

/// The `extract` then `cluster-only` arguments for one build.
pub fn build_steps(root: &Path, out: &Path, rebuild: bool) -> Vec<Vec<std::ffi::OsString>> {
    let mut extract: Vec<std::ffi::OsString> =
        vec!["extract".into(), root.into(), "--code-only".into()];
    if rebuild {
        extract.push("--force".into());
    }
    let cluster = vec![
        "cluster-only".into(),
        root.into(),
        "--graph".into(),
        out.join(super::config::GRAPH_FILE).into(),
        "--no-label".into(),
    ];
    vec![extract, cluster]
}

/// Runs `cmd` to the end, the timeout or `cancel`. Output goes to `log`;
/// a failure returns its tail.
pub fn run(
    mut cmd: Command,
    log: &Path,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let file = std::fs::File::create(log).map_err(|e| e.to_string())?;
    let err = file.try_clone().map_err(|e| e.to_string())?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::from(file))
        .stderr(Stdio::from(err));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Its own group, so cancel also stops the extractor subprocesses.
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if status.success() {
                return Ok(());
            }
            let tail = log_tail(log);
            return Err(if tail.is_empty() {
                format!("Graphify exited with {status}")
            } else {
                tail
            });
        }
        if cancel.load(Ordering::Acquire) {
            stop(&mut child);
            return Err("Cancelled".into());
        }
        if started.elapsed() > timeout {
            stop(&mut child);
            return Err("Graphify took too long and was stopped".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn stop(child: &mut std::process::Child) {
    // SAFETY: signals the process group this child leads; no memory involved.
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn log_tail(log: &Path) -> String {
    let text = std::fs::read_to_string(log).unwrap_or_default();
    let text = text.trim();
    let start = text
        .char_indices()
        .rev()
        .nth(ERROR_TAIL_CHARS)
        .map_or(0, |(i, _)| i);
    text[start..].trim().to_string()
}

pub fn run_step(
    graphify: &Path,
    out: &Path,
    args: &[std::ffi::OsString],
    cancel: &AtomicBool,
) -> Result<(), String> {
    let refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
    let cmd = graphify_command(graphify, out, &refs);
    run(cmd, &out.join("build.log"), STEP_TIMEOUT, cancel)
}

/// `uv tool install "graphifyy[mcp]"`, logging to `log`.
pub fn install(uv: &Path, log: &Path) -> Result<(), String> {
    let mut cmd = Command::new(uv);
    cmd.args(["tool", "install", "--upgrade", PACKAGE])
        .env("PATH", crate::harness::gui_search_path());
    run(cmd, log, INSTALL_TIMEOUT, &AtomicBool::new(false))
}
