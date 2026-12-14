//! The Mac side of remote work: per-project deploy & sync settings
//! (`deploy-configs.json`), links between remote projects and local repos,
//! non-destructive fast-forward syncs of a local repo, and approved deploys.
//!
//! A remote agent can only name a target (`prod` / `staging` / `status`);
//! the command that runs is always the one the user saved here, and its
//! output is scrubbed of vault values before it goes anywhere.
use crate::state_file;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

pub(crate) mod local_status;

const FILE: &str = "deploy-configs.json";
const MAX_COMMAND: usize = 2000;
const DEPLOY_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Output kept while a deploy runs; only the last `OUTPUT_TAIL` leaves the Mac.
const OUTPUT_KEEP: usize = 64 * 1024;
const OUTPUT_TAIL: usize = 8 * 1024;
const MAX_URLS: usize = 10;
const PROGRESS: &str = "irgat:remote-deploy-progress";
const GIT_TIMEOUT: Duration = Duration::from_secs(90);

/// `auto_sync` defaults to off: nothing is pushed or pulled until the user opts in.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeployConfig {
    pub auto_sync: bool,
    pub prod_command: String,
    pub staging_command: Option<String>,
    pub status_command: Option<String>,
}

impl DeployConfig {
    /// The saved command for a named target; never anything a caller sends.
    fn command(&self, target: &str) -> Option<&str> {
        let command = match target {
            "prod" => Some(self.prod_command.as_str()),
            "staging" => self.staging_command.as_deref(),
            "status" => self.status_command.as_deref(),
            _ => None,
        }?;
        let command = command.trim();
        (!command.is_empty()).then_some(command)
    }
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct ConfigFile {
    version: u32,
    /// Keyed by canonical local project path.
    projects: BTreeMap<String, DeployConfig>,
    /// `remote://<env>/<path>` project key → local project path.
    links: BTreeMap<String, String>,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(FILE))
}

static FILE_LOCK: Mutex<()> = Mutex::new(());

fn load(path: &Path) -> Result<ConfigFile, String> {
    Ok(state_file::read_json_or_recover::<ConfigFile>(path)?
        .0
        .unwrap_or_default())
}

fn update<T>(path: &Path, change: impl FnOnce(&mut ConfigFile) -> T) -> Result<T, String> {
    let _guard = FILE_LOCK.lock().map_err(|e| e.to_string())?;
    let mut file = load(path)?;
    let value = change(&mut file);
    file.version = 1;
    state_file::write_json_atomic(path, &file, true)?;
    Ok(value)
}

fn canonical(path: &str) -> String {
    Path::new(path)
        .canonicalize()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.trim_end_matches('/').to_string())
}

fn check_command(value: &str) -> Result<(), String> {
    if value.len() > MAX_COMMAND || value.contains('\0') {
        return Err("Deploy commands must be text up to 2000 characters".into());
    }
    Ok(())
}

fn check_config(config: &DeployConfig) -> Result<(), String> {
    check_command(&config.prod_command)?;
    for command in [&config.staging_command, &config.status_command]
        .into_iter()
        .flatten()
    {
        check_command(command)?;
    }
    Ok(())
}

fn config_for(file: &ConfigFile, local_path: &str) -> DeployConfig {
    file.projects
        .get(&canonical(local_path))
        .cloned()
        .unwrap_or_default()
}

/// `git@github.com:o/r.git`, `ssh://git@github.com/o/r` and
/// `https://user:tok@github.com/o/r/` all become `github.com/o/r`.
pub(crate) fn normalize_git_url(url: &str) -> String {
    let url = url.trim();
    let rest = match url.split_once("://") {
        Some((_, rest)) => rest.to_string(),
        // scp-like syntax: `user@host:path`.
        None => url.replacen(':', "/", 1),
    };
    let rest = rest
        .rsplit_once('@')
        .map_or(rest.as_str(), |(_, host)| host);
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let host = host.split(':').next().unwrap_or(host);
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    format!("{host}/{path}").to_ascii_lowercase()
}

static NEVER: AtomicBool = AtomicBool::new(false);

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    git_until(dir, args, &NEVER)
}

/// Runs git with no prompts (HTTPS or SSH), stopping it at `GIT_TIMEOUT` or
/// as soon as `cancel` is set, so an unreachable remote never hangs a sync.
fn git_until(dir: &Path, args: &[&str], cancel: &AtomicBool) -> Result<String, String> {
    git_within(dir, args, cancel, GIT_TIMEOUT)
}

fn git_within(
    dir: &Path,
    args: &[&str],
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<String, String> {
    let mut command = Command::new(crate::harness::tool("git"));
    crate::hide_window_console(&mut command);
    let mut child = command
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env(
            "GIT_SSH_COMMAND",
            std::env::var("GIT_SSH_COMMAND").unwrap_or_else(|_| "ssh -o BatchMode=yes".into()),
        )
        .env("PATH", crate::harness::gui_search_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run git: {e}"))?;
    let pipe = |stream: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(mut stream) = stream {
                let _ = stream.read_to_string(&mut text);
            }
            text
        })
    };
    let stdout = pipe(
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let stderr = pipe(
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    );
    let started = Instant::now();
    let stopped = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break Ok(status);
        }
        if cancel.load(Ordering::SeqCst) {
            break Err("Cancelled on the Mac.".to_string());
        }
        if started.elapsed() > timeout {
            break Err(format!(
                "git {} took longer than {} seconds (remote unreachable?)",
                args.first().unwrap_or(&""),
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    if stopped.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    match stopped? {
        status if status.success() => Ok(stdout.trim().to_string()),
        _ => Err(stderr.trim().to_string()),
    }
}

fn git_ok(dir: &Path, args: &[&str]) -> Option<String> {
    git(dir, args).ok().filter(|text| !text.is_empty())
}

fn origin_of(dir: &Path) -> Option<String> {
    git_ok(dir, &["remote", "get-url", "origin"])
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSync {
    /// "up_to_date" | "updated" | "dirty" | "other_branch" | "diverged"
    outcome: &'static str,
    branch: Option<String>,
    head: Option<String>,
    behind: u32,
    /// Mac commits on no remote branch: sync never pushes them for the user.
    ahead: u32,
}

/// Fetches, then fast-forwards `root` when it is clean and on `branch` (or
/// on whatever branch it has, when none is named). Never resets, merges,
/// stashes or switches branches.
fn sync_local(root: &Path, branch: Option<&str>) -> Result<LocalSync, String> {
    sync_local_until(root, branch, &NEVER)
}

fn sync_local_until(
    root: &Path,
    branch: Option<&str>,
    cancel: &AtomicBool,
) -> Result<LocalSync, String> {
    git_until(root, &["fetch", "--prune", "--quiet"], cancel)
        .map_err(|e| format!("Could not fetch on this Mac: {e}"))?;
    let current = git_ok(root, &["symbolic-ref", "--short", "-q", "HEAD"]);
    let head = || git_ok(root, &["rev-parse", "HEAD"]);
    let result = |outcome, behind| LocalSync {
        outcome,
        branch: current.clone(),
        head: head(),
        behind,
        ahead: git_ok(root, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
            .and_then(|n| n.parse().ok())
            .unwrap_or(0),
    };
    let wanted = branch.filter(|branch| !branch.is_empty());
    let Some(on) = current.as_deref() else {
        return Ok(result("other_branch", 0));
    };
    if wanted.is_some_and(|wanted| wanted != on) {
        return Ok(result("other_branch", 0));
    }
    let upstream = git_ok(
        root,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )
    .or_else(|| {
        let tracking = format!("origin/{on}");
        git_ok(root, &["rev-parse", "--verify", "-q", &tracking]).map(|_| tracking)
    });
    let Some(upstream) = upstream else {
        return Ok(result("up_to_date", 0));
    };
    let count = |range: String| {
        git_ok(root, &["rev-list", "--count", &range])
            .and_then(|n| n.parse::<u32>().ok())
            .unwrap_or(0)
    };
    let behind = count(format!("HEAD..{upstream}"));
    if behind == 0 {
        return Ok(result("up_to_date", 0));
    }
    if git_ok(root, &["status", "--porcelain"]).is_some() {
        return Ok(result("dirty", behind));
    }
    if count(format!("{upstream}..HEAD")) > 0
        || git(root, &["merge", "--ff-only", "--quiet", &upstream]).is_err()
    {
        return Ok(result("diverged", behind));
    }
    Ok(result("updated", 0))
}

#[derive(Default)]
pub struct DeployRuns(Mutex<HashMap<String, Arc<AtomicBool>>>);

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeployOutcome {
    /// "succeeded" | "failed"
    status: &'static str,
    exit_code: Option<i32>,
    urls: Vec<String>,
    output: String,
    /// "repo" when it ran in the project folder, "worktree" for a temporary copy.
    ran_in: &'static str,
    command: String,
}

/// `https://…` links in deploy output, in order, without duplicates.
fn extract_urls(text: &str) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    for (start, _) in text.match_indices("https://") {
        let url: String = text[start..]
            .chars()
            .take_while(|c| !c.is_whitespace() && !"\"'<>`|\\^{}".contains(*c))
            .collect();
        let url = url
            .trim_end_matches(['.', ',', ';', ':', ')', ']', '!', '?'])
            .to_string();
        if url.len() > "https://".len() && url.len() <= 500 && !urls.contains(&url) {
            urls.push(url);
            if urls.len() == MAX_URLS {
                break;
            }
        }
    }
    urls
}

fn tail_text(text: &str, max: usize) -> String {
    let start = text.len().saturating_sub(max);
    let start = (start..=text.len())
        .find(|i| text.is_char_boundary(*i))
        .unwrap_or(0);
    text[start..].to_string()
}

/// Scrubbed, then trimmed: a value cut in half by the trim would slip past.
fn scrubbed_tail(scrub: &dyn Fn(String) -> String, raw: &str) -> String {
    tail_text(&scrub(raw.to_string()), OUTPUT_TAIL)
}

fn app_scrubber(app: &AppHandle) -> impl Fn(String) -> String + '_ {
    move |text| {
        let mut value = Value::String(text);
        crate::secrets::scrub_for_model(app, &mut value);
        value.as_str().unwrap_or_default().to_string()
    }
}

#[cfg(unix)]
fn kill_group(child: &Child, signal: i32) {
    // The shell leads its own process group, so its tools stop with it.
    unsafe {
        libc::kill(-(child.id() as i32), signal);
    }
}

#[cfg(not(unix))]
fn kill_group(_child: &Child, _signal: i32) {}

#[cfg(unix)]
const SIGTERM: i32 = libc::SIGTERM;
#[cfg(unix)]
const SIGKILL: i32 = libc::SIGKILL;
#[cfg(not(unix))]
const SIGTERM: i32 = 15;
#[cfg(not(unix))]
const SIGKILL: i32 = 9;
/// After SIGTERM, how long a deploy gets before SIGKILL.
const KILL_GRACE: Duration = Duration::from_secs(3);
/// After the shell exits, how long to wait for output still in its pipes
/// (a backgrounded tool can hold them open forever).
const DRAIN_WAIT: Duration = Duration::from_secs(2);

struct Ran {
    exit_code: Option<i32>,
    output: String,
    timed_out: bool,
    cancelled: bool,
}

/// The user's own shell (`$SHELL`, e.g. zsh), so `-l` reads their profile;
/// `/bin/sh` when it is unset or not an absolute path.
fn login_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|shell| shell.starts_with('/') && Path::new(shell).is_file())
        .unwrap_or_else(|| "/bin/sh".into())
}

/// Runs `command` with the login shell's PATH, collecting stdout + stderr.
fn run_shell(
    cwd: &Path,
    command: &str,
    timeout: Duration,
    cancel: &AtomicBool,
    mut progress: impl FnMut(&str),
) -> Result<Ran, String> {
    let mut shell = Command::new(login_shell());
    shell
        .arg("-lc")
        .arg(command)
        .current_dir(cwd)
        .env("PATH", crate::harness::gui_search_path())
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        shell.process_group(0);
    }
    let mut child = shell
        .spawn()
        .map_err(|e| format!("Could not start the deploy command: {e}"))?;
    let buffer = Arc::new(Mutex::new(String::new()));
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let readers: Vec<_> = [
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    .map(|mut stream| {
        let buffer = buffer.clone();
        let done = done_tx.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(read) = stream.read(&mut chunk) {
                if read == 0 {
                    break;
                }
                let mut text = buffer.lock().unwrap_or_else(|e| e.into_inner());
                text.push_str(&String::from_utf8_lossy(&chunk[..read]));
                if text.len() > OUTPUT_KEEP * 2 {
                    *text = tail_text(&text, OUTPUT_KEEP);
                }
            }
            let _ = done.send(());
        })
    })
    .collect();
    let started = Instant::now();
    let mut last_progress = Instant::now();
    let (mut timed_out, mut cancelled) = (false, false);
    let mut terminated: Option<Instant> = None;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if terminated.is_none() {
            timed_out = started.elapsed() > timeout;
            cancelled = cancel.load(Ordering::SeqCst);
            if timed_out || cancelled {
                kill_group(&child, SIGTERM);
                terminated = Some(Instant::now());
            }
        } else if terminated.is_some_and(|at| at.elapsed() > KILL_GRACE) {
            // It ignored SIGTERM.
            kill_group(&child, SIGKILL);
            let _ = child.kill();
        }
        if last_progress.elapsed() > Duration::from_secs(2) {
            last_progress = Instant::now();
            let text = buffer.lock().unwrap_or_else(|e| e.into_inner()).clone();
            progress(&text);
        }
        std::thread::sleep(Duration::from_millis(150));
    };
    if terminated.is_some() {
        // Leftover tools of a stopped deploy go too, so they free the pipes.
        kill_group(&child, SIGKILL);
    }
    let deadline = Instant::now() + DRAIN_WAIT;
    let mut finished = 0;
    while finished < readers.len() {
        let left = deadline.saturating_duration_since(Instant::now());
        if done_rx.recv_timeout(left).is_err() {
            break;
        }
        finished += 1;
    }
    // Readers still blocked on a pipe a background tool holds are left to
    // end on their own; the deploy reports what it has.
    drop(readers);
    let output = tail_text(
        &buffer.lock().unwrap_or_else(|e| e.into_inner()),
        OUTPUT_KEEP,
    );
    Ok(Ran {
        exit_code: status.code(),
        output,
        timed_out,
        cancelled,
    })
}

/// Where the deploy runs: the repo itself when it is clean, on `branch` and
/// lands exactly on `commit` after a fast-forward; else a temporary detached
/// worktree of `commit`, so local work is never touched.
enum Checkout {
    Repo(PathBuf),
    Worktree {
        repo: PathBuf,
        dir: tempfile::TempDir,
    },
}

impl Checkout {
    fn path(&self) -> &Path {
        match self {
            Checkout::Repo(path) => path,
            Checkout::Worktree { dir, .. } => dir.path(),
        }
    }
}

impl Drop for Checkout {
    fn drop(&mut self) {
        if let Checkout::Worktree { repo, dir } = self {
            let path = dir.path().to_string_lossy().into_owned();
            let _ = git(repo, &["worktree", "remove", "--force", &path]);
            let _ = git(repo, &["worktree", "prune"]);
        }
    }
}

fn prepare_checkout(
    root: &Path,
    branch: Option<&str>,
    commit: Option<&str>,
    cancel: &AtomicBool,
) -> Result<Checkout, String> {
    let sync = sync_local_until(root, branch, cancel)?;
    let commit = match commit.filter(|c| !c.is_empty()) {
        Some(commit) => commit.to_string(),
        None => {
            let reference = branch.map_or("HEAD".to_string(), |b| format!("origin/{b}"));
            git(root, &["rev-parse", &reference])
                .map_err(|_| format!("{reference} is not on this Mac's remote"))?
        }
    };
    if !commit.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid commit".into());
    }
    git(root, &["cat-file", "-e", &format!("{commit}^{{commit}}")]).map_err(|_| {
        format!(
            "Commit {} is not on this Mac after fetching. Push it from the remote machine first.",
            &commit[..commit.len().min(8)]
        )
    })?;
    let clean_here = matches!(sync.outcome, "up_to_date" | "updated")
        && git_ok(root, &["status", "--porcelain"]).is_none()
        && git_ok(root, &["rev-parse", "HEAD"])
            .is_some_and(|head| head.starts_with(&commit) || commit.starts_with(&head));
    if clean_here {
        return Ok(Checkout::Repo(root.to_path_buf()));
    }
    let dir = tempfile::Builder::new()
        .prefix("irgat-deploy-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let path = dir.path().to_string_lossy().into_owned();
    // `worktree add` wants to create the folder itself.
    std::fs::remove_dir(dir.path()).map_err(|e| e.to_string())?;
    git(
        root,
        &["worktree", "add", "--detach", "--quiet", &path, &commit],
    )
    .map_err(|e| format!("Could not prepare a clean copy for the deploy: {e}"))?;
    Ok(Checkout::Worktree {
        repo: root.to_path_buf(),
        dir,
    })
}

#[allow(clippy::too_many_arguments)]
fn deploy(
    root: &Path,
    command: &str,
    branch: Option<&str>,
    commit: Option<&str>,
    timeout: Duration,
    cancel: &AtomicBool,
    scrub: &dyn Fn(String) -> String,
    mut progress: impl FnMut(&str, Option<String>),
) -> Result<DeployOutcome, String> {
    progress("syncing", None);
    let checkout = prepare_checkout(root, branch, commit, cancel)?;
    if cancel.load(Ordering::SeqCst) {
        return Err("Cancelled on the Mac before the command started.".into());
    }
    progress("running", None);
    let ran = run_shell(checkout.path(), command, timeout, cancel, |text| {
        progress("running", Some(scrubbed_tail(scrub, text)))
    })?;
    let ran_in = match checkout {
        Checkout::Repo(_) => "repo",
        Checkout::Worktree { .. } => "worktree",
    };
    drop(checkout);
    let mut output = ran.output;
    if ran.timed_out {
        output.push_str("\n[Irgatos] The deploy was stopped after 10 minutes.");
    } else if ran.cancelled {
        output.push_str("\n[Irgatos] The deploy was cancelled on the Mac.");
    }
    let output = scrub(output);
    Ok(DeployOutcome {
        status: if ran.exit_code == Some(0) && !ran.timed_out && !ran.cancelled {
            "succeeded"
        } else {
            "failed"
        },
        exit_code: ran.exit_code,
        urls: extract_urls(&output),
        output: tail_text(&output, OUTPUT_TAIL),
        ran_in,
        command: command.to_string(),
    })
}

#[tauri::command(async)]
pub fn remote_deploy_config_get(
    app: AppHandle,
    local_path: String,
) -> Result<DeployConfig, String> {
    Ok(config_for(&load(&config_path(&app)?)?, &local_path))
}

#[tauri::command(async)]
pub fn remote_deploy_config_set(
    app: AppHandle,
    local_path: String,
    config: DeployConfig,
) -> Result<(), String> {
    check_config(&config)?;
    let key = canonical(&local_path);
    update(&config_path(&app)?, |file| {
        file.projects.insert(key, config);
    })
}

/// The local repo behind a remote project: its saved link, else the first
/// candidate whose `origin` matches `remote_url`.
#[tauri::command(async)]
pub fn remote_deploy_link(
    app: AppHandle,
    remote_key: String,
    remote_url: Option<String>,
    candidates: Vec<String>,
) -> Result<Option<String>, String> {
    let file = load(&config_path(&app)?)?;
    Ok(resolve_link(
        &file,
        &remote_key,
        remote_url.as_deref(),
        &candidates,
    ))
}

fn resolve_link(
    file: &ConfigFile,
    remote_key: &str,
    remote_url: Option<&str>,
    candidates: &[String],
) -> Option<String> {
    if let Some(saved) = file.links.get(remote_key) {
        if Path::new(saved).is_dir() {
            return Some(saved.clone());
        }
    }
    let wanted = normalize_git_url(remote_url.filter(|url| !url.is_empty())?);
    candidates
        .iter()
        .filter(|path| !path.starts_with("remote://"))
        .find(|path| {
            origin_of(Path::new(path)).is_some_and(|url| normalize_git_url(&url) == wanted)
        })
        .cloned()
}

#[tauri::command(async)]
pub fn remote_deploy_link_save(
    app: AppHandle,
    remote_key: String,
    local_path: String,
) -> Result<(), String> {
    let local = canonical(&local_path);
    update(&config_path(&app)?, |file| {
        file.links.insert(remote_key, local);
    })
}

#[tauri::command(async)]
pub fn remote_sync_local_repo(
    local_path: String,
    branch: Option<String>,
) -> Result<LocalSync, String> {
    let root = Path::new(&local_path)
        .canonicalize()
        .map_err(|_| "The local project folder could not be read")?;
    sync_local(&root, branch.as_deref())
}

/// Runs the saved command for `target` after the user approved it.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn remote_deploy_run(
    app: AppHandle,
    runs: State<'_, DeployRuns>,
    run_id: String,
    local_path: String,
    target: String,
    branch: Option<String>,
    commit: Option<String>,
) -> Result<DeployOutcome, String> {
    let config = config_for(&load(&config_path(&app)?)?, &local_path);
    let command = config
        .command(&target)
        .ok_or("No Mac command is set for this target. Add one in Deploy & Sync…")?
        .to_string();
    let root = Path::new(&local_path)
        .canonicalize()
        .map_err(|_| "The local project folder could not be read")?;
    let cancel = Arc::new(AtomicBool::new(false));
    runs.0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(run_id.clone(), cancel.clone());
    let scrub = app_scrubber(&app);
    let result = deploy(
        &root,
        &command,
        branch.as_deref(),
        commit.as_deref(),
        DEPLOY_TIMEOUT,
        &cancel,
        &scrub,
        |stage, output| {
            let _ = app.emit(
                PROGRESS,
                json!({ "runId": run_id, "stage": stage, "output": output }),
            );
        },
    );
    if let Ok(mut runs) = runs.0.lock() {
        runs.remove(&run_id);
    }
    // Git errors can echo a remote URL; they go back to the agent too.
    result.map_err(&scrub)
}

#[tauri::command]
pub fn remote_deploy_cancel(runs: State<'_, DeployRuns>, run_id: String) -> bool {
    runs.0
        .lock()
        .ok()
        .and_then(|runs| runs.get(&run_id).cloned())
        .map(|flag| flag.store(true, Ordering::SeqCst))
        .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    pub(super) fn run(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    pub(super) fn commit(dir: &Path, file: &str, text: &str) {
        fs::write(dir.join(file), text).unwrap();
        run(dir, &["add", "."]);
        run(dir, &["commit", "-q", "-m", file]);
    }

    /// A bare origin, a "remote machine" clone and a "Mac" clone.
    pub(super) fn repos() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let origin = tmp.path().join("origin.git");
        fs::create_dir(&origin).unwrap();
        run(&origin, &["init", "-q", "--bare", "-b", "main"]);
        let remote = tmp.path().join("remote");
        let mac = tmp.path().join("mac");
        run(
            tmp.path(),
            &["clone", "-q", origin.to_str().unwrap(), "remote"],
        );
        commit(&remote, "a.txt", "1");
        run(&remote, &["push", "-q", "-u", "origin", "main"]);
        run(
            tmp.path(),
            &["clone", "-q", origin.to_str().unwrap(), "mac"],
        );
        (tmp, origin, remote, mac)
    }

    #[test]
    fn git_urls_match_across_schemes_and_credentials() {
        let want = "github.com/o/r";
        for url in [
            "git@github.com:o/r.git",
            "https://github.com/o/r",
            "https://user:tok@github.com/O/R.git/",
            "ssh://git@github.com:22/o/r.git",
        ] {
            assert_eq!(normalize_git_url(url), want, "{url}");
        }
        assert_ne!(normalize_git_url("git@github.com:o/other.git"), want);
    }

    #[test]
    fn config_file_reads_old_and_partial_json_and_writes_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        // A file from an older version: no links, a config missing fields.
        fs::write(
            &path,
            r#"{"projects":{"/p":{"prodCommand":"vercel --prod"}}}"#,
        )
        .unwrap();
        let file = load(&path).unwrap();
        let config = file.projects.get("/p").unwrap();
        assert!(!config.auto_sync, "autoSync is opt-in");
        assert_eq!(config.prod_command, "vercel --prod");
        assert!(file.links.is_empty());
        update(&path, |file| {
            file.links.insert("remote://e/x".into(), "/p".into());
        })
        .unwrap();
        let again = load(&path).unwrap();
        assert_eq!(again.version, 1);
        assert_eq!(
            again.links.get("remote://e/x").map(String::as_str),
            Some("/p")
        );
        assert_eq!(
            again.projects.get("/p").unwrap().prod_command,
            "vercel --prod"
        );
        // No temporary files are left behind.
        let names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(names.is_empty(), "{names:?}");
        // Unknown future fields are ignored rather than failing the read.
        fs::write(
            &path,
            r#"{"version":9,"projects":{},"links":{},"later":true}"#,
        )
        .unwrap();
        assert!(load(&path).is_ok());
    }

    #[test]
    fn only_saved_commands_run_for_named_targets() {
        let config = DeployConfig {
            prod_command: " vercel --prod ".into(),
            staging_command: Some("  ".into()),
            ..Default::default()
        };
        assert_eq!(config.command("prod"), Some("vercel --prod"));
        assert_eq!(config.command("staging"), None);
        assert_eq!(config.command("status"), None);
        assert_eq!(config.command("rm -rf /"), None);
        assert!(check_config(&DeployConfig {
            prod_command: "x".repeat(MAX_COMMAND + 1),
            ..Default::default()
        })
        .is_err());
    }

    #[test]
    fn links_prefer_saved_then_matching_origin() {
        let (_tmp, origin, _remote, mac) = repos();
        let mac_path = mac.to_string_lossy().into_owned();
        let mut file = ConfigFile::default();
        let url = origin.to_string_lossy().into_owned();
        assert_eq!(
            resolve_link(
                &file,
                "remote://e/x",
                Some(&url),
                std::slice::from_ref(&mac_path)
            ),
            Some(mac_path.clone())
        );
        assert_eq!(
            resolve_link(
                &file,
                "remote://e/x",
                Some("https://example.com/other"),
                std::slice::from_ref(&mac_path)
            ),
            None
        );
        file.links.insert("remote://e/x".into(), mac_path.clone());
        assert_eq!(
            resolve_link(&file, "remote://e/x", None, &[]),
            Some(mac_path)
        );
    }

    #[test]
    fn local_sync_fast_forwards_clean_repos_and_never_touches_work() {
        let (_tmp, _origin, remote, mac) = repos();
        assert_eq!(
            sync_local(&mac, Some("main")).unwrap().outcome,
            "up_to_date"
        );
        commit(&remote, "b.txt", "2");
        run(&remote, &["push", "-q"]);
        // Dirty: left alone.
        fs::write(mac.join("a.txt"), "mine").unwrap();
        let dirty = sync_local(&mac, Some("main")).unwrap();
        assert_eq!((dirty.outcome, dirty.behind), ("dirty", 1));
        assert_eq!(fs::read_to_string(mac.join("a.txt")).unwrap(), "mine");
        run(&mac, &["checkout", "--", "a.txt"]);
        // Another branch: left alone.
        assert_eq!(
            sync_local(&mac, Some("feature")).unwrap().outcome,
            "other_branch"
        );
        assert!(!mac.join("b.txt").exists());
        assert_eq!(sync_local(&mac, Some("main")).unwrap().outcome, "updated");
        assert!(mac.join("b.txt").exists());
        // Diverged: left alone.
        commit(&remote, "c.txt", "3");
        run(&remote, &["push", "-q"]);
        commit(&mac, "d.txt", "4");
        let head = run(&mac, &["rev-parse", "HEAD"]);
        assert_eq!(sync_local(&mac, None).unwrap().outcome, "diverged");
        assert_eq!(run(&mac, &["rev-parse", "HEAD"]), head);
    }

    #[cfg(unix)]
    #[test]
    fn deploys_run_in_a_clean_repo_or_a_temporary_worktree() {
        let (_tmp, _origin, remote, mac) = repos();
        commit(&remote, "b.txt", "2");
        run(&remote, &["push", "-q"]);
        let commit_id = run(&remote, &["rev-parse", "HEAD"]);
        let never = AtomicBool::new(false);
        let scrub = |text: String| {
            let mut value = Value::String(text);
            crate::secrets::scrub_with(&mut value, &["s3cr3t-value"]);
            value.as_str().unwrap().to_string()
        };
        let command = "ls b.txt && echo 'Deployed to https://app.example.com/x.' && echo token=s3cr3t-value >&2";
        // Clean and on main: fast-forwarded and run in place.
        let out = deploy(
            &mac,
            command,
            Some("main"),
            Some(&commit_id),
            Duration::from_secs(30),
            &never,
            &scrub,
            |_, _| {},
        )
        .unwrap();
        assert_eq!((out.status, out.ran_in), ("succeeded", "repo"));
        assert_eq!(out.urls, vec!["https://app.example.com/x"]);
        assert!(!out.output.contains("s3cr3t-value"), "{}", out.output);

        // Dirty Mac: a temporary worktree of the exact commit, cleaned up after.
        commit(&remote, "c.txt", "3");
        run(&remote, &["push", "-q"]);
        let commit_id = run(&remote, &["rev-parse", "HEAD"]);
        fs::write(mac.join("a.txt"), "mine").unwrap();
        let out = deploy(
            &mac,
            "ls c.txt && pwd",
            Some("main"),
            Some(&commit_id),
            Duration::from_secs(30),
            &never,
            &scrub,
            |_, _| {},
        )
        .unwrap();
        assert_eq!(
            (out.status, out.ran_in),
            ("succeeded", "worktree"),
            "{}",
            out.output
        );
        assert_eq!(fs::read_to_string(mac.join("a.txt")).unwrap(), "mine");
        assert!(!mac.join("c.txt").exists());
        let worktrees = run(&mac, &["worktree", "list"]);
        assert_eq!(worktrees.lines().count(), 1, "{worktrees}");

        // A failing command reports its exit code.
        let out = deploy(
            &mac,
            "exit 3",
            Some("main"),
            Some(&commit_id),
            Duration::from_secs(30),
            &never,
            &scrub,
            |_, _| {},
        )
        .unwrap();
        assert_eq!((out.status, out.exit_code), ("failed", Some(3)));
        // A commit that never reached origin is refused.
        let err = deploy(
            &mac,
            "true",
            Some("main"),
            Some("deadbeefdeadbeef"),
            Duration::from_secs(30),
            &never,
            &scrub,
            |_, _| {},
        )
        .unwrap_err();
        assert!(err.contains("Push it"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn long_deploys_stop_at_the_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let never = AtomicBool::new(false);
        let started = Instant::now();
        let ran = run_shell(
            dir.path(),
            "echo start; sleep 30",
            Duration::from_millis(300),
            &never,
            |_| {},
        )
        .unwrap();
        assert!(ran.timed_out && started.elapsed() < Duration::from_secs(10));
        assert!(ran.output.contains("start"));
        let cancel = AtomicBool::new(true);
        let ran = run_shell(
            dir.path(),
            "sleep 30",
            Duration::from_secs(60),
            &cancel,
            |_| {},
        )
        .unwrap();
        assert!(ran.cancelled);
    }

    #[cfg(unix)]
    #[test]
    fn stubborn_or_backgrounded_tools_never_hang_a_deploy() {
        let dir = tempfile::tempdir().unwrap();
        let never = AtomicBool::new(false);
        // Ignores SIGTERM: SIGKILL follows after the grace period.
        let started = Instant::now();
        let ran = run_shell(
            dir.path(),
            "trap '' TERM; echo stubborn; sleep 30",
            Duration::from_millis(300),
            &never,
            |_| {},
        )
        .unwrap();
        assert!(ran.timed_out && ran.output.contains("stubborn"));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "{:?}",
            started.elapsed()
        );
        // A background tool keeps the pipe open after the shell exits.
        let started = Instant::now();
        let ran = run_shell(
            dir.path(),
            "sleep 30 & echo deployed",
            Duration::from_secs(60),
            &never,
            |_| {},
        )
        .unwrap();
        assert_eq!(ran.exit_code, Some(0));
        assert!(ran.output.contains("deployed"));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn a_cancelled_deploy_stops_before_running_and_git_is_bounded() {
        let (_tmp, _origin, _remote, mac) = repos();
        let cancel = AtomicBool::new(true);
        let ran = AtomicBool::new(false);
        let err = deploy(
            &mac,
            "touch ran",
            Some("main"),
            None,
            Duration::from_secs(30),
            &cancel,
            &|text| text,
            |stage, _| ran.store(stage == "running", Ordering::SeqCst),
        )
        .unwrap_err();
        assert!(err.contains("Cancelled"), "{err}");
        assert!(!ran.load(Ordering::SeqCst) && !mac.join("ran").exists());
        // An SSH remote never prompts: BatchMode fails fast instead.
        run(
            &mac,
            &[
                "remote",
                "set-url",
                "origin",
                "ssh://nobody@127.0.0.1:1/x.git",
            ],
        );
        let started = Instant::now();
        assert!(sync_local(&mac, None).is_err());
        assert!(started.elapsed() < GIT_TIMEOUT);
    }

    #[test]
    fn urls_and_tails() {
        assert_eq!(
            extract_urls("see https://a.vercel.app, and (https://b.dev/x) https://a.vercel.app"),
            vec!["https://a.vercel.app", "https://b.dev/x"]
        );
        assert_eq!(tail_text("héllo", 4), "llo");
    }
}
