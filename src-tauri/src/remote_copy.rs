//! Copies a local project to a connected machine: a Git clone (or
//! fast-forward update) there when the project has an `origin`, otherwise, or
//! when that clone fails, a clean `.tar.gz` sent from this Mac. Hosts that do
//! not answer `projects.copy*` yet get the same steps over SSH. `.env`
//! contents are only ever streamed; never logged or put in a message.
use crate::remote::{self, RemoteConnections};
use crate::remote_ssh::{self, SshTarget};
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

/// Generated or heavy folders never sent, at any depth.
const EXCLUDED_DIRS: &[&str] = &[
    "node_modules",
    "target",
    ".next",
    ".nuxt",
    ".svelte-kit",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".gradle",
    "DerivedData",
];
const MAX_ENV_DEPTH: usize = 3;
const MAX_ENV_FILES: usize = 50;
const CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;
const PROGRESS: &str = "irgat:remote-copy-progress";
const GIT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const CHUNK_RETRIES: u32 = 2;
const CHUNK_TIMEOUT: Duration = Duration::from_secs(120);
const FINISH_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    name: String,
    is_git: bool,
    origin_url: Option<String>,
    branch: Option<String>,
    /// Relative paths of local `.env` / `.env.*` files (never their contents).
    env_files: Vec<String>,
    /// More `.env` files exist than `env_files` lists.
    env_files_truncated: bool,
    /// Uncommitted or unpushed work a Git clone on the machine would not get.
    unsynced_changes: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CopyResult {
    project: Value,
    outcome: String,
    message: Option<String>,
    /// "host" when the host did the work, "ssh" for the older-host fallback.
    via: &'static str,
}

fn is_env_file(name: &str) -> bool {
    (name == ".env" || name.starts_with(".env."))
        && ![".example", ".sample", ".template"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

fn git_output(dir: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new(crate::harness::tool("git"));
    crate::hide_window_console(&mut command);
    let output = command
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8(output.stdout).ok()?.trim().to_string();
    (output.status.success() && !text.is_empty()).then_some(text)
}

/// Drops a password or token embedded in a remote URL (any scheme), and the
/// user name of an HTTP(S) one, so neither is copied onto another machine.
/// `ssh://git@host/…` keeps its user, which is not a secret.
fn public_remote_url(url: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(url) else {
        return url.to_string();
    };
    let http = parsed.scheme().starts_with("http");
    if parsed.password().is_none() && !(http && !parsed.username().is_empty()) {
        return url.to_string();
    }
    let _ = parsed.set_password(None);
    if http {
        let _ = parsed.set_username("");
    }
    parsed.to_string()
}

fn path_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn find_env_files(root: &Path, rel: &Path, depth: usize, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(root.join(rel)) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        // One past the cap tells `inspect` the list was cut short.
        if out.len() > MAX_ENV_FILES {
            return;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let rel_path = rel.join(&name);
        if kind.is_dir() {
            if depth < MAX_ENV_DEPTH && name != ".git" && !EXCLUDED_DIRS.contains(&name.as_str()) {
                find_env_files(root, &rel_path, depth + 1, out);
            }
        } else if kind.is_file() && is_env_file(&name) {
            out.push(rel_path.to_string_lossy().replace('\\', "/"));
        }
    }
}

fn inspect(root: &Path) -> Result<Inspection, String> {
    let root = root
        .canonicalize()
        .map_err(|_| "The project folder could not be read")?;
    if !root.is_dir() {
        return Err("The project folder could not be read".into());
    }
    // A folder inside a larger repository is copied as a plain folder.
    let is_git = git_output(&root, &["rev-parse", "--show-toplevel"])
        .and_then(|top| Path::new(&top).canonicalize().ok())
        .is_some_and(|top| top == root);
    let (origin_url, branch) = if is_git {
        (
            git_output(&root, &["remote", "get-url", "origin"]).map(|url| public_remote_url(&url)),
            git_output(&root, &["symbolic-ref", "--short", "-q", "HEAD"]),
        )
    } else {
        (None, None)
    };
    let unsynced_changes = is_git && has_unsynced_work(&root, branch.as_deref());
    let mut env_files = Vec::new();
    find_env_files(&root, Path::new(""), 0, &mut env_files);
    let env_files_truncated = env_files.len() > MAX_ENV_FILES;
    env_files.truncate(MAX_ENV_FILES);
    Ok(Inspection {
        name: path_name(&root),
        is_git,
        origin_url,
        branch,
        env_files,
        env_files_truncated,
        unsynced_changes,
    })
}

/// Uncommitted files, commits on no remote-tracking branch (with or without
/// an upstream), or a branch `origin` does not have.
fn has_unsynced_work(root: &Path, branch: Option<&str>) -> bool {
    if git_output(root, &["status", "--porcelain"]).is_some() {
        return true;
    }
    if git_output(root, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
        .is_some_and(|ahead| ahead != "0")
    {
        return true;
    }
    branch.is_some_and(|branch| {
        git_output(root, &["rev-parse", "--verify", "-q", "HEAD"]).is_some()
            && git_output(
                root,
                &[
                    "rev-parse",
                    "--verify",
                    "-q",
                    &format!("refs/remotes/origin/{branch}"),
                ],
            )
            .is_none()
    })
}

/// Whether a symlink at `rel` (relative to the project) points inside it.
fn link_stays_inside(rel: &Path, target: &Path) -> bool {
    if target.is_absolute() {
        return false;
    }
    let mut depth = rel.parent().map_or(0, |parent| parent.components().count()) as isize;
    for component in target.components() {
        match component {
            Component::ParentDir => depth -= 1,
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            _ => return false,
        }
        if depth < 0 {
            return false;
        }
    }
    true
}

/// The project's files to send, relative to `root`: no generated folders,
/// logs, `.env` files or links that leave the project.
fn collect(
    root: &Path,
    rel: &Path,
    include_git: bool,
    out: &mut Vec<PathBuf>,
) -> Result<(), String> {
    let mut entries: Vec<_> = std::fs::read_dir(root.join(rel))
        .map_err(|e| format!("Could not read {}: {e}", rel.display()))?
        .flatten()
        .collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel_path = rel.join(entry.file_name());
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            let inside = std::fs::read_link(root.join(&rel_path))
                .is_ok_and(|target| link_stays_inside(&rel_path, &target));
            if inside {
                out.push(rel_path);
            }
        } else if kind.is_dir() {
            if EXCLUDED_DIRS.contains(&name.as_str())
                || (name == ".git" && !include_git)
                // Local-only Git state; hooks would also run on the machine.
                || [".git/hooks", ".git/lost-found", ".git/worktrees"]
                    .iter()
                    .any(|skip| rel_path == Path::new(skip))
            {
                continue;
            }
            out.push(rel_path.clone());
            collect(root, &rel_path, include_git, out)?;
        } else if kind.is_file()
            // Sent only through `sanitized_git_config`.
            && rel_path != Path::new(".git/config")
            && name != ".DS_Store"
            && !name.ends_with(".log")
            && !is_env_file(&name)
            // direnv files usually export secrets too.
            && name != ".envrc"
        {
            out.push(rel_path);
        }
    }
    Ok(())
}

fn path_bytes(path: &Path) -> Vec<u8> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().to_vec()
    }
    #[cfg(not(unix))]
    {
        path.to_string_lossy().replace('\\', "/").into_bytes()
    }
}

fn run_tar(root: &Path, args: impl FnOnce(&mut Command)) -> Result<(), String> {
    let mut command = Command::new("tar");
    crate::hide_window_console(&mut command);
    command.current_dir(root).env("COPYFILE_DISABLE", "1");
    args(&mut command);
    let output = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .output()
        .map_err(|e| format!("Could not start tar: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "Could not pack the project: {}",
            tail(&output.stderr)
        ))
    }
}

/// A `.git/config` safe to copy: remote URLs lose embedded passwords and
/// tokens, and `extraHeader` lines (often `Authorization: …`) are dropped.
fn sanitized_git_config(text: &str) -> String {
    let mut out = String::new();
    // Git continues a value onto the next line after a trailing backslash.
    let mut dropping = false;
    for line in text.lines() {
        if dropping {
            dropping = line.trim_end().ends_with('\\');
            continue;
        }
        let trimmed = line.trim_start();
        // `[url "https://user:tok@host/"]` sections (insteadOf rewrites).
        if let Some(header) = url_section_header(trimmed) {
            let indent = &line[..line.len() - trimmed.len()];
            out.push_str(indent);
            out.push_str(&header);
            out.push('\n');
            continue;
        }
        let (key, value) = trimmed.split_once('=').unwrap_or((trimmed, ""));
        let key = key.trim().to_ascii_lowercase();
        if key == "extraheader" {
            dropping = line.trim_end().ends_with('\\');
            continue;
        }
        if key == "url" || key == "pushurl" {
            let indent = &line[..line.len() - trimmed.len()];
            out.push_str(&format!(
                "{indent}{key} = {}\n",
                public_remote_url(value.trim())
            ));
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// A `[url "…"]` / `[pushurl "…"]` section header with its URL cleaned.
fn url_section_header(trimmed: &str) -> Option<String> {
    let inner = trimmed.strip_prefix('[')?;
    let (name, rest) = inner.split_once(char::is_whitespace)?;
    let name_lower = name.to_ascii_lowercase();
    if name_lower != "url" && name_lower != "pushurl" {
        return None;
    }
    let rest = rest.trim_start().strip_prefix('"')?;
    let (url, after) = rest.split_once('"')?;
    Some(format!("[{name} \"{}\"{after}", public_remote_url(url)))
}

/// A scratch folder holding the sanitized `.git/config` of `root`.
fn git_config_overlay(root: &Path) -> Result<Option<tempfile::TempDir>, String> {
    let Ok(text) = std::fs::read_to_string(root.join(".git/config")) else {
        return Ok(None);
    };
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    std::fs::create_dir(dir.path().join(".git")).map_err(|e| e.to_string())?;
    std::fs::write(dir.path().join(".git/config"), sanitized_git_config(&text))
        .map_err(|e| e.to_string())?;
    Ok(Some(dir))
}

/// Packs exactly `entries` (no recursion) into a temporary `.tar.gz`, plus
/// `.git/config` from `overlay` when given.
fn pack(
    root: &Path,
    entries: &[PathBuf],
    overlay: Option<&Path>,
) -> Result<tempfile::NamedTempFile, String> {
    let mut list = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
    for entry in entries {
        list.write_all(&path_bytes(entry))
            .and_then(|_| list.write_all(b"\0"))
            .map_err(|e| e.to_string())?;
    }
    list.flush().map_err(|e| e.to_string())?;
    let archive = tempfile::Builder::new()
        .prefix("irgat-copy-")
        .suffix(".tar.gz")
        .tempfile()
        .map_err(|e| e.to_string())?;
    // bsdtar reads `-T` after every `-C`, so the sanitized `.git/config` is
    // added in a second pass that takes the project from a plain tar (`@`).
    let inner = match overlay {
        Some(_) => Some(tempfile::NamedTempFile::new().map_err(|e| e.to_string())?),
        None => None,
    };
    let first = inner.as_ref().map_or(archive.path(), |inner| inner.path());
    run_tar(root, |command| {
        command
            .arg(if inner.is_some() { "-cf" } else { "-czf" })
            .arg(first)
            .args(["--no-recursion", "--no-xattrs", "--null", "-T"])
            .arg(list.path());
    })?;
    if let (Some(overlay), Some(inner)) = (overlay, &inner) {
        run_tar(root, |command| {
            command
                .arg("-czf")
                .arg(archive.path())
                .args(["--no-xattrs", "-C"])
                .arg(overlay)
                .arg(".git/config")
                .arg(format!("@{}", inner.path().display()));
        })?;
    }
    let size = archive
        .as_file()
        .metadata()
        .map_err(|e| e.to_string())?
        .len();
    if size > MAX_ARCHIVE_BYTES {
        return Err("The project is larger than 1 GB after excluding generated folders".into());
    }
    Ok(archive)
}

fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let text = text.trim();
    let start = text.len().saturating_sub(500);
    let start = (start..=text.len())
        .find(|i| text.is_char_boundary(*i))
        .unwrap_or(0);
    text[start..].to_string()
}

fn check_target(parent_dir: &str, name: &str) -> Result<String, String> {
    if parent_dir.is_empty()
        || parent_dir.len() > 4096
        || parent_dir.contains('\0')
        || !parent_dir.starts_with('/')
        || parent_dir.split('/').any(|part| part == "..")
    {
        return Err("Choose an absolute destination folder".into());
    }
    if name.is_empty()
        || name.len() > 255
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0'])
    {
        return Err("Invalid project folder name".into());
    }
    Ok(format!("{}/{name}", parent_dir.trim_end_matches('/')))
}

fn dirty_message(reason: &str) -> &'static str {
    match reason {
        "notEmpty" => "The folder already exists and is not empty, so nothing was copied over it.",
        "notRepo" => "The folder already exists and is not a Git repository, so it was left unchanged.",
        "fetch" => "Could not fetch from the remote on this machine (no access?), so the folder was left unchanged.",
        "diverged" => "The folder's history has diverged and cannot fast-forward, so it was left unchanged.",
        _ => "The folder on this machine has uncommitted changes, so it was left unchanged.",
    }
}

/// Positional arguments: parent, name, url, branch. Prints one
/// `IRGAT_OUTCOME <code>` line; never resets or overwrites local work.
const GIT_SCRIPT: &str = r#"set -u
parent=$1; name=$2; url=$3; branch=$4; dest="$parent/$name"
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}"
# An empty folder is free to clone into.
[ -d "$dest" ] && [ -z "$(ls -A "$dest" 2>/dev/null)" ] && rmdir "$dest" 2>/dev/null
if [ -e "$dest" ]; then
  git -C "$dest" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "IRGAT_OUTCOME dirty:notRepo"; exit 0; }
  [ -z "$(git -C "$dest" status --porcelain 2>/dev/null)" ] || { echo "IRGAT_OUTCOME dirty:changes"; exit 0; }
  git -C "$dest" fetch --quiet >/dev/null 2>&1 || { echo "IRGAT_OUTCOME dirty:fetch"; exit 0; }
  git -C "$dest" pull --ff-only --quiet >/dev/null 2>&1 || { echo "IRGAT_OUTCOME dirty:diverged"; exit 0; }
  echo "IRGAT_OUTCOME updated"; exit 0
fi
mkdir -p "$parent" || exit 1
if [ -n "$branch" ] && git ls-remote --exit-code --heads "$url" "refs/heads/$branch" >/dev/null 2>&1; then
  git clone --quiet --branch "$branch" -- "$url" "$dest" >/dev/null 2>&1 && { echo "IRGAT_OUTCOME cloned"; exit 0; }
else
  git clone --quiet -- "$url" "$dest" >/dev/null 2>&1 && { echo "IRGAT_OUTCOME cloned"; exit 0; }
fi
rm -rf -- "$dest"
echo "IRGAT_OUTCOME cloneFailed"
"#;

/// Positional arguments: parent, name, mode ("project" | "env"), then the
/// `.env` paths to lock to 0600. The `.tar.gz` arrives on stdin.
const ARCHIVE_SCRIPT: &str = r#"set -u
parent=$1; name=$2; mode=$3; shift 3; dest="$parent/$name"
# Project files only go into a missing or empty folder. Exiting without
# reading stdin stops the upload early.
if [ "$mode" = project ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then
  echo "IRGAT_OUTCOME dirty:notEmpty"; exit 0
fi
existed=0; [ -e "$dest" ] && existed=1
mkdir -p "$dest" || exit 1
[ "$mode" = env ] && umask 077
tar -xzf - --no-same-owner -C "$dest" || exit 1
for file in "$@"; do chmod 600 "$dest/$file" || exit 1; done
if [ "$mode" = env ] || [ "$existed" = 1 ]; then echo "IRGAT_OUTCOME updated"; else echo "IRGAT_OUTCOME uploaded"; fi
"#;

/// The ssh remote command for `script` with `args` as `$1…`: every value is
/// single-quoted, never interpolated.
fn remote_command(script: &str, args: &[&str]) -> String {
    let mut command = format!("sh -c {} sh", remote_ssh::shell_quote(script));
    for arg in args {
        command.push(' ');
        command.push_str(&remote_ssh::shell_quote(arg));
    }
    command
}

fn parse_outcome(stdout: &[u8]) -> Option<(String, Option<String>)> {
    let text = String::from_utf8_lossy(stdout);
    let code = text
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("IRGAT_OUTCOME "))?
        .trim();
    Some(match code.strip_prefix("dirty:") {
        Some(reason) => ("dirty".into(), Some(dirty_message(reason).into())),
        None => (code.to_string(), None),
    })
}

fn run_script(
    mut command: Command,
    stdin: Option<&Path>,
) -> Result<(String, Option<String>), String> {
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start OpenSSH: {e}"))?;
    let input = child.stdin.take();
    let writer = match (stdin, input) {
        (Some(path), Some(mut input)) => {
            let path = path.to_path_buf();
            Some(std::thread::spawn(move || {
                File::open(path).and_then(|mut file| std::io::copy(&mut file, &mut input))
            }))
        }
        _ => None,
    };
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    match parse_outcome(&output.stdout) {
        Some(outcome) if output.status.success() => Ok(outcome),
        _ => Err(format!(
            "The copy over SSH failed: {}",
            tail(&output.stderr)
        )),
    }
}

fn ssh_script(
    target: &SshTarget,
    script: &str,
    args: &[&str],
    stdin: Option<&Path>,
) -> Result<(String, Option<String>), String> {
    let mut command = remote_ssh::command(target, false);
    command.args(["--", &target.target, &remote_command(script, args)]);
    run_script(command, stdin)
}

/// How the copy reaches the machine.
enum Via<'a> {
    Host,
    Ssh(&'a SshTarget),
}

struct Copy<'a> {
    app: &'a AppHandle,
    state: &'a RemoteConnections,
    machine_id: &'a str,
    copy_id: &'a str,
    parent: &'a str,
    name: &'a str,
    dest: String,
}

impl Copy<'_> {
    fn stage(&self, stage: &str) {
        let _ = self
            .app
            .emit(PROGRESS, json!({ "copyId": self.copy_id, "stage": stage }));
    }

    fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        remote::request_timeout(
            self.app,
            self.state,
            self.machine_id,
            method,
            params,
            timeout,
        )
    }

    fn host_outcome(value: Value) -> (String, Option<String>, Option<Value>) {
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
        (
            text("outcome").unwrap_or_default(),
            text("message"),
            value.get("project").cloned(),
        )
    }

    fn git(
        &self,
        via: &Via,
        url: &str,
        branch: &str,
    ) -> Result<(String, Option<String>, Option<Value>), String> {
        match via {
            Via::Host => self
                .call(
                    "projects.copyGit",
                    json!({ "parentDir": self.parent, "name": self.name, "remoteUrl": url, "branch": branch }),
                    GIT_TIMEOUT,
                )
                .map(Self::host_outcome),
            Via::Ssh(target) => ssh_script(target, GIT_SCRIPT, &[self.parent, self.name, url, branch], None)
                .map(|(outcome, message)| (outcome, message, None)),
        }
    }

    fn archive(
        &self,
        via: &Via,
        archive: &Path,
        mode: &str,
        env_files: &[String],
    ) -> Result<(String, Option<String>, Option<Value>), String> {
        if let Via::Ssh(target) = via {
            let mut args = vec![self.parent, self.name, mode];
            args.extend(env_files.iter().map(String::as_str));
            return ssh_script(target, ARCHIVE_SCRIPT, &args, Some(archive))
                .map(|(outcome, message)| (outcome, message, None));
        }
        let mut file = File::open(archive).map_err(|e| e.to_string())?;
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        let begin = self.call(
            "projects.copyArchiveBegin",
            json!({ "parentDir": self.parent, "name": self.name, "mode": mode, "size": size }),
            CHUNK_TIMEOUT,
        )?;
        let transfer = begin
            .get("transfer")
            .and_then(Value::as_str)
            .ok_or("Invalid host response")?
            .to_string();
        let mut offset = 0u64;
        loop {
            let mut chunk = Vec::with_capacity(CHUNK_BYTES as usize);
            (&mut file)
                .take(CHUNK_BYTES)
                .read_to_end(&mut chunk)
                .map_err(|e| e.to_string())?;
            if chunk.is_empty() {
                break;
            }
            let data = base64::engine::general_purpose::STANDARD.encode(&chunk);
            let params = json!({ "transfer": transfer, "offset": offset, "data": data });
            // The host accepts a repeated offset, so a lost response is safe to retry.
            let mut attempt = 0;
            while let Err(error) =
                self.call("projects.copyArchiveChunk", params.clone(), CHUNK_TIMEOUT)
            {
                attempt += 1;
                if attempt > CHUNK_RETRIES {
                    return Err(error);
                }
                std::thread::sleep(Duration::from_secs(2));
            }
            offset += chunk.len() as u64;
        }
        self.call(
            "projects.copyArchiveFinish",
            json!({ "transfer": transfer }),
            FINISH_TIMEOUT,
        )
        .map(Self::host_outcome)
    }

    fn exists(&self) -> bool {
        self.call(
            "projects.browse",
            json!({ "path": self.dest }),
            Duration::from_secs(30),
        )
        .is_ok()
    }
}

/// `None` when the host copies by itself; else the SSH address to fall back
/// to, for a host too old to answer `projects.copy*`.
fn ssh_fallback(
    describe: &Value,
    machine_ssh: impl FnOnce() -> Result<Option<SshTarget>, String>,
) -> Result<Option<SshTarget>, String> {
    // shortcut: POSIX hosts only (macOS + Linux scope); a Windows copy path is out of scope.
    if describe.get("platform").and_then(Value::as_str) == Some("win32") {
        return Err("Copying projects to Windows machines is not supported.".into());
    }
    let capable = describe
        .get("capabilities")
        .and_then(Value::as_array)
        .is_some_and(|caps| caps.iter().any(|cap| cap.as_str() == Some("projects.copy")));
    if capable {
        return Ok(None);
    }
    machine_ssh()?.map(Some).ok_or_else(|| {
        "This machine runs an older Irgatos Host. Update it in Settings → Connections to copy projects to it.".into()
    })
}

fn copy_project(
    copy: &Copy,
    root: &Path,
    info: &Inspection,
    env_files: &[String],
) -> Result<CopyResult, String> {
    copy.stage("preparing");
    let describe = copy.call("environment.describe", json!({}), Duration::from_secs(30))?;
    let ssh = ssh_fallback(&describe, || {
        remote::machine_ssh(copy.app, copy.state, copy.machine_id)
    })?;
    let via = ssh.as_ref().map_or(Via::Host, Via::Ssh);

    let mut result = None;
    if let Some(url) = &info.origin_url {
        copy.stage(if copy.exists() { "updating" } else { "cloning" });
        let outcome = copy.git(&via, url, info.branch.as_deref().unwrap_or(""))?;
        if outcome.0 != "cloneFailed" {
            result = Some(outcome);
        }
    }
    let (outcome, mut message, mut project) = match result {
        Some(result) => result,
        None => {
            copy.stage("transferring");
            let mut entries = Vec::new();
            collect(root, Path::new(""), info.is_git, &mut entries)?;
            let overlay = if info.is_git {
                git_config_overlay(root)?
            } else {
                None
            };
            let archive = pack(root, &entries, overlay.as_ref().map(|dir| dir.path()))?;
            copy.archive(&via, archive.path(), "project", &[])?
        }
    };
    if info.origin_url.is_some() && info.unsynced_changes && outcome != "uploaded" {
        let note = "Uncommitted or unpushed changes on this Mac were not copied: the machine got the project from its Git remote.";
        message = Some(match message {
            Some(message) => format!("{message} {note}"),
            None => note.into(),
        });
    }
    if !env_files.is_empty() {
        if outcome == "dirty" {
            message = Some(format!(
                "{} The .env files were not copied.",
                message.unwrap_or_default()
            ));
        } else {
            copy.stage("env");
            let entries: Vec<PathBuf> = env_files.iter().map(PathBuf::from).collect();
            // The project is already there: a failed .env step is reported, not fatal.
            match pack(root, &entries, None)
                .and_then(|archive| copy.archive(&via, archive.path(), "env", env_files))
            {
                Ok(env) => project = env.2.or(project),
                Err(error) => {
                    let note = format!("The .env files were not copied: {error}");
                    message = Some(match message {
                        Some(message) => format!("{message} {note}"),
                        None => note,
                    });
                }
            }
        }
    }
    copy.stage("opening");
    let project = match project {
        Some(project) => project,
        None => copy.call(
            "projects.open",
            json!({ "cwd": copy.dest }),
            Duration::from_secs(30),
        )?,
    };
    Ok(CopyResult {
        project,
        outcome,
        message,
        via: if ssh.is_some() { "ssh" } else { "host" },
    })
}

#[tauri::command(async)]
pub fn remote_copy_inspect(path: String) -> Result<Inspection, String> {
    inspect(Path::new(&path))
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn remote_copy_project(
    app: AppHandle,
    state: State<'_, RemoteConnections>,
    copy_id: String,
    machine_id: String,
    path: String,
    parent_dir: String,
    env_files: Vec<String>,
) -> Result<CopyResult, String> {
    let root = Path::new(&path)
        .canonicalize()
        .map_err(|_| "The project folder could not be read")?;
    let info = inspect(&root)?;
    let dest = check_target(&parent_dir, &info.name)?;
    // Only files the inspection found may be sent as `.env` files.
    if env_files.iter().any(|file| !info.env_files.contains(file)) {
        return Err("Choose .env files from the project".into());
    }
    let copy = Copy {
        app: &app,
        state: &state,
        machine_id: &machine_id,
        copy_id: &copy_id,
        parent: &parent_dir,
        name: &info.name,
        dest,
    };
    copy_project(&copy, &root, &info, &env_files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn local_script(script: &str, args: &[&str], stdin: Option<&Path>) -> (String, Option<String>) {
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg(script)
            .arg("sh")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        run_script(command, stdin).unwrap()
    }

    fn project() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/x")).unwrap();
        fs::create_dir_all(root.join("apps/web")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(root.join("node_modules/x/index.js"), "").unwrap();
        fs::write(root.join("debug.log"), "").unwrap();
        fs::write(root.join(".env"), "SECRET=1").unwrap();
        fs::write(root.join(".env.example"), "SECRET=").unwrap();
        fs::write(root.join("apps/web/.env.local"), "TOKEN=2").unwrap();
        dir
    }

    #[test]
    fn env_files_skip_examples() {
        assert!(is_env_file(".env"));
        assert!(is_env_file(".env.production"));
        assert!(!is_env_file(".env.example"));
        assert!(!is_env_file(".env.sample"));
        assert!(!is_env_file(".env.template"));
        assert!(!is_env_file(".envrc"));
    }

    #[test]
    fn links_must_stay_inside_the_project() {
        assert!(link_stays_inside(Path::new("a/link"), Path::new("../b")));
        assert!(!link_stays_inside(
            Path::new("link"),
            Path::new("../outside")
        ));
        assert!(!link_stays_inside(
            Path::new("a/link"),
            Path::new("../../x")
        ));
        assert!(!link_stays_inside(
            Path::new("link"),
            Path::new("/etc/passwd")
        ));
    }

    #[test]
    fn targets_reject_traversal_and_separators() {
        assert_eq!(
            check_target("/home/me/code/", "app").unwrap(),
            "/home/me/code/app"
        );
        assert!(check_target("relative", "app").is_err());
        assert!(check_target("/home/../etc", "app").is_err());
        assert!(check_target("/home", "..").is_err());
        assert!(check_target("/home", "a/b").is_err());
        assert!(check_target("/home", "a\0b").is_err());
    }

    #[test]
    fn embedded_credentials_never_leave_the_mac() {
        assert_eq!(
            public_remote_url("https://user:tok@github.com/o/r.git"),
            "https://github.com/o/r.git"
        );
        assert_eq!(
            public_remote_url("git@github.com:o/r.git"),
            "git@github.com:o/r.git"
        );
        assert_eq!(
            public_remote_url("ssh://git:tok@host/o/r.git"),
            "ssh://git@host/o/r.git"
        );
        assert_eq!(
            public_remote_url("ssh://git@host/o/r.git"),
            "ssh://git@host/o/r.git"
        );
    }

    #[test]
    fn inspection_finds_git_origin_branch_and_env_files() {
        let dir = project();
        let root = dir.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(
            root,
            &[
                "remote",
                "add",
                "origin",
                "https://x:secret@example.com/o/r.git",
            ],
        );
        let info = inspect(root).unwrap();
        assert!(info.is_git);
        assert_eq!(
            info.origin_url.as_deref(),
            Some("https://example.com/o/r.git")
        );
        assert_eq!(info.branch.as_deref(), Some("main"));
        assert_eq!(info.env_files, vec![".env", "apps/web/.env.local"]);
        let sub = inspect(&root.join("src")).unwrap();
        assert!(!sub.is_git && sub.origin_url.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn archives_exclude_generated_files_secrets_and_escaping_links() {
        let dir = project();
        let root = dir.path();
        std::os::unix::fs::symlink("/etc/hosts", root.join("outside")).unwrap();
        std::os::unix::fs::symlink("main.rs", root.join("src/inside")).unwrap();
        let mut entries = Vec::new();
        collect(root, Path::new(""), false, &mut entries).unwrap();
        let names: Vec<String> = entries
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert!(names.contains(&"src/main.rs".to_string()));
        assert!(names.contains(&"src/inside".to_string()));
        assert!(names.contains(&".env.example".to_string()));
        for absent in [
            "node_modules",
            "debug.log",
            ".env",
            "apps/web/.env.local",
            "outside",
        ] {
            assert!(!names.contains(&absent.to_string()), "{absent}");
        }
        let archive = pack(root, &entries, None).unwrap();
        let listed = Command::new("tar")
            .arg("-tzf")
            .arg(archive.path())
            .output()
            .unwrap();
        let listed = String::from_utf8_lossy(&listed.stdout);
        assert!(listed.contains("src/main.rs") && !listed.contains("node_modules"));
    }

    #[cfg(unix)]
    #[test]
    fn archive_script_keeps_unrelated_folders_and_locks_env_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = project();
        let root = dir.path();
        let parent = tempfile::tempdir().unwrap();
        let parent_path = parent.path().to_str().unwrap();
        fs::create_dir_all(parent.path().join("app")).unwrap();
        fs::write(parent.path().join("app/keep.txt"), "mine").unwrap();
        let mut entries = Vec::new();
        collect(root, Path::new(""), false, &mut entries).unwrap();
        let archive = pack(root, &entries, None).unwrap();
        // An existing, non-empty folder that is not a clone is never written over.
        let (outcome, message) = local_script(
            ARCHIVE_SCRIPT,
            &[parent_path, "app", "project"],
            Some(archive.path()),
        );
        assert_eq!(outcome, "dirty");
        assert!(message.unwrap().contains("not empty"));
        assert!(!parent.path().join("app/src/main.rs").exists());
        assert_eq!(
            fs::read_to_string(parent.path().join("app/keep.txt")).unwrap(),
            "mine"
        );
        // Nor over an existing clean clone, which only the Git path may update.
        let clone = parent.path().join("clone");
        fs::create_dir_all(&clone).unwrap();
        git(&clone, &["init", "-q"]);
        let (outcome, _) = local_script(
            ARCHIVE_SCRIPT,
            &[parent_path, "clone", "project"],
            Some(archive.path()),
        );
        assert_eq!(outcome, "dirty");
        assert!(!clone.join("src/main.rs").exists());
        let (outcome, _) = local_script(
            ARCHIVE_SCRIPT,
            &[parent_path, "fresh", "project"],
            Some(archive.path()),
        );
        assert_eq!(outcome, "uploaded");
        assert!(parent.path().join("fresh/src/main.rs").exists());
        assert!(!parent.path().join("fresh/.env").exists());

        let env = [".env".to_string(), "apps/web/.env.local".to_string()];
        let env_archive = pack(
            root,
            &env.iter().map(PathBuf::from).collect::<Vec<_>>(),
            None,
        )
        .unwrap();
        let mut args = vec![parent_path, "fresh", "env"];
        args.extend(env.iter().map(String::as_str));
        local_script(ARCHIVE_SCRIPT, &args, Some(env_archive.path()));
        let mode = fs::metadata(parent.path().join("fresh/apps/web/.env.local"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn git_config_loses_tokens_before_packing() {
        let config = "[remote \"origin\"]\n\turl = https://u:tok@github.com/o/r.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[http]\n\textraHeader = AUTHORIZATION: \\\nbasic abc\n\tsslVerify = true\n";
        let clean = sanitized_git_config(config);
        assert!(!clean.contains("tok") && !clean.contains("AUTHORIZATION"));
        assert!(clean.contains("\turl = https://github.com/o/r.git"));
        assert!(clean.contains("fetch = +refs/heads/*"));
        assert!(!clean.contains("basic abc") && clean.contains("sslVerify = true"));

        let dir = project();
        let root = dir.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(
            root,
            &[
                "remote",
                "add",
                "origin",
                "https://u:tok@example.com/o/r.git",
            ],
        );
        let mut entries = Vec::new();
        collect(root, Path::new(""), true, &mut entries).unwrap();
        assert!(!entries.contains(&PathBuf::from(".git/config")));
        let overlay = git_config_overlay(root).unwrap().unwrap();
        let archive = pack(root, &entries, Some(overlay.path())).unwrap();
        let out = tempfile::tempdir().unwrap();
        let status = Command::new("tar")
            .arg("-xzf")
            .arg(archive.path())
            .arg("-C")
            .arg(out.path())
            .status()
            .unwrap();
        assert!(status.success());
        let packed = fs::read_to_string(out.path().join(".git/config")).unwrap();
        assert!(packed.contains("https://example.com/o/r.git") && !packed.contains("tok"));
        assert!(out.path().join(".git/HEAD").exists());
    }

    #[test]
    fn url_section_headers_lose_credentials() {
        let config = "[url \"https://user:tok@github.com/\"]\n\tinsteadOf = https://github.com/\n[pushurl \"https://a:b@x.com/\"]\n[core]\n\tbare = false\n";
        let clean = sanitized_git_config(config);
        assert!(!clean.contains("tok") && !clean.contains("a:b"), "{clean}");
        assert!(clean.contains("[url \"https://github.com/\"]"));
        assert!(clean.contains("[pushurl \"https://x.com/\"]"));
        assert!(clean.contains("insteadOf = https://github.com/") && clean.contains("[core]"));
    }

    #[test]
    fn branches_without_upstream_count_as_unsynced() {
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "-q", "-b", "main"]);
        fs::write(origin.path().join("a.txt"), "1").unwrap();
        git(origin.path(), &["add", "."]);
        git(origin.path(), &["commit", "-q", "-m", "one"]);
        let parent = tempfile::tempdir().unwrap();
        let clone = parent.path().join("c");
        git(
            parent.path(),
            &["clone", "-q", origin.path().to_str().unwrap(), "c"],
        );
        assert!(!inspect(&clone).unwrap().unsynced_changes);
        // A new branch with no upstream and no new commits: origin lacks it.
        git(&clone, &["checkout", "-q", "-b", "feature"]);
        assert!(inspect(&clone).unwrap().unsynced_changes);
        // A local commit on it is unsynced too.
        fs::write(clone.join("b.txt"), "2").unwrap();
        git(&clone, &["add", "."]);
        git(&clone, &["commit", "-q", "-m", "two"]);
        assert!(inspect(&clone).unwrap().unsynced_changes);
        // Back on a synced branch, what a clone would get is up to date.
        git(&clone, &["checkout", "-q", "main"]);
        assert!(!inspect(&clone).unwrap().unsynced_changes);
    }

    #[test]
    fn envrc_is_never_uploaded() {
        let dir = project();
        fs::write(dir.path().join(".envrc"), "export TOKEN=x").unwrap();
        let mut entries = Vec::new();
        collect(dir.path(), Path::new(""), false, &mut entries).unwrap();
        assert!(!entries.contains(&PathBuf::from(".envrc")));
    }

    #[test]
    fn older_hosts_fall_back_to_ssh_and_windows_is_refused() {
        let target = || SshTarget {
            target: "me@box".into(),
            port: None,
            remote_port: 7878,
        };
        let new_host =
            json!({ "platform": "linux", "capabilities": ["sessions", "projects.copy"] });
        let old_host = json!({ "platform": "linux", "capabilities": ["sessions"] });
        assert!(ssh_fallback(&new_host, || panic!("not needed"))
            .unwrap()
            .is_none());
        let via = ssh_fallback(&old_host, || Ok(Some(target()))).unwrap();
        assert_eq!(via.unwrap().target, "me@box");
        let err = ssh_fallback(&old_host, || Ok(None)).unwrap_err();
        assert!(err.contains("older Irgatos Host"));
        let windows = json!({ "platform": "win32", "capabilities": ["projects.copy"] });
        assert!(ssh_fallback(&windows, || Ok(None))
            .unwrap_err()
            .contains("Windows"));
    }

    #[cfg(unix)]
    #[test]
    fn git_uploads_skip_hooks_and_local_only_state_and_flag_unsynced_work() {
        let dir = project();
        let root = dir.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(
            root,
            &["remote", "add", "origin", "https://example.com/o/r.git"],
        );
        fs::create_dir_all(root.join(".git/worktrees/x")).unwrap();
        fs::create_dir_all(root.join(".git/hooks")).unwrap();
        fs::write(root.join(".git/hooks/pre-commit"), "#!/bin/sh").unwrap();
        let mut entries = Vec::new();
        collect(root, Path::new(""), true, &mut entries).unwrap();
        assert!(entries.contains(&PathBuf::from(".git/HEAD")));
        assert!(!entries
            .iter()
            .any(|entry| entry.starts_with(".git/hooks") || entry.starts_with(".git/worktrees")));
        assert!(inspect(root).unwrap().unsynced_changes);
    }

    #[test]
    fn env_file_lists_report_truncation() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..=MAX_ENV_FILES {
            fs::write(dir.path().join(format!(".env.{i:03}")), "").unwrap();
        }
        let info = inspect(dir.path()).unwrap();
        assert_eq!(info.env_files.len(), MAX_ENV_FILES);
        assert!(info.env_files_truncated);
    }

    #[test]
    fn git_script_clones_updates_and_never_overwrites_local_work() {
        let origin = tempfile::tempdir().unwrap();
        git(origin.path(), &["init", "-q", "-b", "main"]);
        fs::write(origin.path().join("a.txt"), "1").unwrap();
        git(origin.path(), &["add", "."]);
        git(origin.path(), &["commit", "-q", "-m", "one"]);
        let url = origin.path().to_str().unwrap();
        let parent = tempfile::tempdir().unwrap();
        let parent_path = parent.path().join("nested");
        let parent_path = parent_path.to_str().unwrap();
        let run = || local_script(GIT_SCRIPT, &[parent_path, "repo", url, "main"], None);
        // An empty, pre-made folder is cloned into rather than reported.
        fs::create_dir_all(Path::new(parent_path).join("repo")).unwrap();
        assert_eq!(run().0, "cloned");
        fs::write(origin.path().join("b.txt"), "2").unwrap();
        git(origin.path(), &["add", "."]);
        git(origin.path(), &["commit", "-q", "-m", "two"]);
        assert_eq!(run().0, "updated");
        let clone = Path::new(parent_path).join("repo");
        assert!(clone.join("b.txt").exists());
        fs::write(clone.join("a.txt"), "local edit").unwrap();
        let (outcome, message) = run();
        assert_eq!(outcome, "dirty");
        assert!(message.unwrap().contains("uncommitted"));
        assert_eq!(
            fs::read_to_string(clone.join("a.txt")).unwrap(),
            "local edit"
        );
        let missing = local_script(
            GIT_SCRIPT,
            &[parent_path, "gone", "/nonexistent/repo", ""],
            None,
        );
        assert_eq!(missing.0, "cloneFailed");
        assert!(!Path::new(parent_path).join("gone").exists());
    }

    #[test]
    fn remote_commands_quote_every_argument() {
        let command = remote_command("echo \"$1\"", &["a'b; rm -rf /"]);
        assert_eq!(command, "sh -c 'echo \"$1\"' sh 'a'\\''b; rm -rf /'");
    }
}
