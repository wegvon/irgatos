//! Claude Code chats that outlive the app.
//!
//! An ordinary agent is the app's child and talks to it over pipes, so a
//! restart (an update, a crash) ends its turn. A kept agent is started through
//! a small shell that reads the agent's input from a FIFO and writes its
//! output to files. The app writes to the FIFO and reads the files, and when
//! it goes away nothing the agent holds breaks: it keeps working, and the next
//! app finds it here, reads what it said meanwhile and carries on.
//!
//! Each chat has a folder under the app's data:
//!   in        FIFO the agent reads its input from
//!   input     every line the app wrote to it
//!   out, err  what the agent printed
//!   turn      where the current turn began in `out` and `input`
//!   exit      the agent's exit code, once it has ended
//!   pid       the shell's pid (the agent's process group)
//!   token     the app-access credential the agent was started with
//!   access    present while the current turn may use app actions
//!   meta      the folder and provider account the agent was started with

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// The shell that owns the agent. It opens the FIFO read-write, so the agent
/// never reads end-of-file when the app that writes to it goes away, and it
/// records the exit code, which the next app cannot wait for itself.
const WRAPPER: &str = r#"exec 0<>"$1" 1>>"$2" 2>>"$3"
exit_file=$4
shift 4
"$@"
code=$?
printf '%s' "$code" > "$exit_file.tmp" && mv "$exit_file.tmp" "$exit_file"
"#;

/// How often a reader looks for more output. Lines are batched for the
/// window anyway, and this is a file read, not a process.
const POLL: Duration = Duration::from_millis(20);

pub(crate) fn root(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("kept"))
}

/// Session ids are UUIDs; anything else never names a folder.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn dir(app: &AppHandle, session_id: &str) -> Option<PathBuf> {
    valid_id(session_id)
        .then(|| root(app).map(|root| root.join(session_id)))
        .flatten()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct Meta {
    pub cwd: PathBuf,
    pub account: Option<crate::harness::HarnessAccount>,
}

#[derive(Clone)]
pub(crate) struct Files {
    pub dir: PathBuf,
}

impl Files {
    pub fn fifo(&self) -> PathBuf {
        self.dir.join("in")
    }
    pub fn input(&self) -> PathBuf {
        self.dir.join("input")
    }
    pub fn out(&self) -> PathBuf {
        self.dir.join("out")
    }
    pub fn err(&self) -> PathBuf {
        self.dir.join("err")
    }
    pub fn exit(&self) -> PathBuf {
        self.dir.join("exit")
    }
    fn turn(&self) -> PathBuf {
        self.dir.join("turn")
    }
    fn pid(&self) -> PathBuf {
        self.dir.join("pid")
    }
    fn token(&self) -> PathBuf {
        self.dir.join("token")
    }
    fn access(&self) -> PathBuf {
        self.dir.join("access")
    }
    fn meta(&self) -> PathBuf {
        self.dir.join("meta")
    }

    /// Records where the agent runs and which account it uses, so a later app
    /// still guards its worktree and ends it with its account.
    pub fn save_meta(&self, meta: &Meta) -> io::Result<()> {
        write_private(&self.meta(), &serde_json::to_vec(meta)?)
    }

    pub fn saved_meta(&self) -> Option<Meta> {
        serde_json::from_slice(&fs::read(self.meta()).ok()?).ok()
    }

    pub fn exit_code(&self) -> Option<Option<i32>> {
        let text = fs::read_to_string(self.exit()).ok()?;
        Some(text.trim().parse().ok())
    }

    pub fn saved_pid(&self) -> Option<u32> {
        fs::read_to_string(self.pid()).ok()?.trim().parse().ok()
    }

    pub fn save_pid(&self, pid: u32) {
        let _ = write_private(&self.pid(), pid.to_string().as_bytes());
    }

    pub fn save_token(&self, token: &str) {
        let _ = write_private(&self.token(), token.as_bytes());
    }

    pub fn saved_token(&self) -> Option<String> {
        let token = fs::read_to_string(self.token()).ok()?;
        let token = token.trim();
        (!token.is_empty()).then(|| token.to_string())
    }

    /// Where the current turn began: (output offset, input offset).
    fn turn_start(&self) -> (u64, u64) {
        fs::read_to_string(self.turn())
            .ok()
            .and_then(|text| {
                let (out, input) = text.trim().split_once(' ')?;
                Some((out.parse().ok()?, input.parse().ok()?))
            })
            .unwrap_or((0, 0))
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
    }
    fs::rename(tmp, path)
}

fn len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// A fresh folder for a new agent, replacing what an earlier one left.
#[cfg(unix)]
pub(crate) fn prepare(app: &AppHandle, session_id: &str) -> Result<Files, String> {
    let dir = dir(app, session_id).ok_or("This chat cannot be kept running")?;
    discard_dir(&dir);
    let mut builder = fs::DirBuilder::new();
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.recursive(true).mode(0o700);
    }
    builder.create(&dir).map_err(|e| e.to_string())?;
    let files = Files { dir };
    let fifo = std::ffi::CString::new(files.fifo().as_os_str().as_encoded_bytes())
        .map_err(|e| e.to_string())?;
    if unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) } != 0 {
        return Err(format!(
            "Could not prepare the chat's input: {}",
            io::Error::last_os_error()
        ));
    }
    for path in [files.out(), files.err(), files.input()] {
        write_private(&path, b"").map_err(|e| e.to_string())?;
    }
    Ok(files)
}

/// The shell that starts `program` with the agent's arguments appended by
/// the caller. Everything else (environment, folder) is set on the result.
pub(crate) fn command(files: &Files, program: &str) -> Command {
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(WRAPPER)
        .arg("irgat-kept")
        .arg(files.fifo())
        .arg(files.out())
        .arg(files.err())
        .arg(files.exit())
        .arg(program);
    cmd
}

/// Writes to the agent and remembers what was written, so a later app knows
/// which of the agent's requests were already answered.
pub(crate) struct Input {
    fifo: File,
    log: File,
}

impl Input {
    pub fn open(files: &Files) -> io::Result<Self> {
        // Read-write: opening never waits for a reader, and the FIFO stays
        // open even before the shell has opened its end.
        let fifo = OpenOptions::new()
            .read(true)
            .write(true)
            .open(files.fifo())?;
        let log = OpenOptions::new().append(true).open(files.input())?;
        Ok(Self { fifo, log })
    }
}

/// The most written to the FIFO at once. On macOS a single write of the
/// pipe's whole buffer (16 KiB) or more to a FIFO the writer also holds open
/// for reading never completes and the agent is never woken: a turn with a
/// long prompt hung before it reached Claude. Smaller writes go through.
const FIFO_CHUNK: usize = 4096;

impl Write for Input {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let chunk = &buf[..buf.len().min(FIFO_CHUNK)];
        let written = self.fifo.write(chunk)?;
        self.log.write_all(&buf[..written])?;
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.fifo.flush()?;
        self.log.flush()
    }
}

/// A turn is starting: remember where its output and input begin, and
/// whether it may use app actions, which a takeover grants again.
pub(crate) fn mark_turn(app: &AppHandle, session_id: &str, app_allowed: bool) {
    let Some(dir) = dir(app, session_id) else {
        return;
    };
    if !dir.is_dir() {
        return;
    }
    let files = Files { dir };
    let at = format!("{} {}", len(&files.out()), len(&files.input()));
    let _ = write_private(&files.turn(), at.as_bytes());
    if app_allowed {
        let _ = write_private(&files.access(), b"1");
    } else {
        let _ = fs::remove_file(files.access());
    }
}

/// Whether the turn being taken over was allowed app actions.
pub(crate) fn turn_had_access(app: &AppHandle, session_id: &str) -> bool {
    dir(app, session_id).is_some_and(|dir| Files { dir }.access().exists())
}

/// How long after launch a kept chat may wait for a window to take it over.
/// A window restores its chats within seconds; one nobody claims (its chat
/// was closed, or belonged to a window that is gone) would otherwise wait
/// for input forever.
pub(crate) const UNCLAIMED_AFTER: Duration = Duration::from_secs(120);

/// Ends the kept chats no window took over since launch.
pub(crate) fn sweep_unclaimed(app: &AppHandle, claimed: impl Fn(&str) -> bool) {
    for chat in list(app) {
        if !claimed(&chat.session_id) {
            discard(app, &chat.session_id);
        }
    }
}

/// Hands every complete line of `path`, from `offset` on, to `send`, until
/// `ended` says the writer is gone (then the rest is read and it returns) or
/// `stop` is set.
pub(crate) fn follow(
    path: PathBuf,
    offset: u64,
    stop: Arc<AtomicBool>,
    ended: impl Fn() -> bool,
    mut send: impl FnMut(String) -> bool,
) {
    let Ok(mut file) = File::open(&path) else {
        return;
    };
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return;
    }
    let mut pending: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    // Set once the writer is gone: read to the end, then stop.
    let mut draining = false;
    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let read = match file.read(&mut chunk) {
            Ok(read) => read,
            Err(_) => return,
        };
        if read > 0 {
            pending.extend_from_slice(&chunk[..read]);
            while let Some(end) = pending.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = pending.drain(..=end).collect();
                let text = String::from_utf8_lossy(&line[..line.len() - 1])
                    .trim_end_matches('\r')
                    .to_string();
                if !send(text) {
                    return;
                }
            }
            continue;
        }
        if draining {
            if !pending.is_empty() {
                send(String::from_utf8_lossy(&pending).to_string());
            }
            return;
        }
        if ended() {
            // The last lines may have landed just before the exit.
            draining = true;
            continue;
        }
        thread::sleep(POLL);
    }
}

/// True once the agent has ended: its exit code is written, or its shell is
/// gone without one (killed outright).
pub(crate) fn ended(files: &Files, pid: u32) -> bool {
    files.exit().exists() || !crate::harness::pid_alive(pid)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KeptChat {
    pub session_id: String,
    /// False once the agent has ended; its output can still be read.
    pub running: bool,
}

/// Chats a previous app left running, or that ended while it was away.
pub(crate) fn list(app: &AppHandle) -> Vec<KeptChat> {
    let Some(root) = root(app) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut chats = Vec::new();
    for entry in entries.flatten() {
        let Some(id) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !valid_id(&id) {
            continue;
        }
        let files = Files { dir: entry.path() };
        let running = files
            .saved_pid()
            .is_some_and(|pid| !ended(&files, pid));
        if !running && files.exit_code().is_none() && files.saved_pid().is_some() {
            // Killed without a trace and nothing to read back.
            if len(&files.out()) == files.turn_start().0 {
                discard_dir(&files.dir);
                continue;
            }
        }
        chats.push(KeptChat {
            session_id: id,
            running,
        });
    }
    chats
}

/// Kept agents still running that no live harness in this app has claimed.
/// Reads only; unlike [`list`] it never discards a directory.
pub(crate) fn unclaimed_running(app: &AppHandle, claimed: impl Fn(&str) -> bool) -> usize {
    let Some(entries) = root(app).and_then(|root| fs::read_dir(root).ok()) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                return false;
            };
            let files = Files { dir: entry.path() };
            valid_id(&id)
                && !claimed(&id)
                && files.saved_pid().is_some_and(|pid| !ended(&files, pid))
        })
        .count()
}

/// What a reattaching app needs: where to read from and what it already sent.
pub(crate) struct Resume {
    pub files: Files,
    pub pid: u32,
    pub out_from: u64,
    /// Lines the previous app wrote during this turn.
    pub inputs: Vec<String>,
    /// Absent for an agent started by an app that did not record it.
    pub meta: Option<Meta>,
}

pub(crate) fn resume(app: &AppHandle, session_id: &str) -> Result<Resume, String> {
    let dir = dir(app, session_id).ok_or("This chat was not kept running")?;
    resume_files(Files { dir })
}

pub(crate) fn resume_files(files: Files) -> Result<Resume, String> {
    let pid = files
        .saved_pid()
        .ok_or("This chat was not kept running")?;
    let (out_from, input_from) = files.turn_start();
    let mut inputs = Vec::new();
    if let Ok(mut file) = File::open(files.input()) {
        let mut text = String::new();
        if file.seek(SeekFrom::Start(input_from)).is_ok() && file.read_to_string(&mut text).is_ok()
        {
            inputs = text.lines().map(str::to_string).collect();
        }
    }
    let meta = files.saved_meta();
    Ok(Resume {
        files,
        pid,
        out_from,
        inputs,
        meta,
    })
}

pub(crate) fn discard_dir(dir: &Path) {
    let _ = fs::remove_dir_all(dir);
}

/// Ends a kept agent that nothing will reattach to, and forgets it.
pub(crate) fn discard(app: &AppHandle, session_id: &str) {
    let Some(dir) = dir(app, session_id) else {
        return;
    };
    let files = Files { dir };
    if let Some(pid) = files.saved_pid() {
        if !files.exit().exists() {
            crate::harness::terminate_kept(pid);
        }
    }
    discard_dir(&files.dir);
}

/// Credentials the kept agents were started with, so they still work in
/// this app: session id -> token.
pub(crate) fn saved_tokens(app: &AppHandle) -> Vec<(String, String)> {
    let Some(root) = root(app) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let id = entry.file_name().to_str()?.to_string();
            valid_id(&id).then_some(())?;
            Some((id, Files { dir: entry.path() }.saved_token()?))
        })
        .collect()
}

/// Lines from a channel handed on in order; used to feed the window batcher.
pub(crate) fn sender(tx: mpsc::Sender<String>) -> impl FnMut(String) -> bool {
    move |line| tx.send(line).is_ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::Instant;

    fn files() -> Files {
        let dir = std::env::temp_dir().join(format!("irgat-kept-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let files = Files { dir };
        let fifo = std::ffi::CString::new(files.fifo().as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        for path in [files.out(), files.err(), files.input()] {
            write_private(&path, b"").unwrap();
        }
        files
    }

    fn collect(files: &Files, pid: u32, from: u64) -> Vec<String> {
        let mut lines = Vec::new();
        let check = files.clone();
        follow(
            files.out(),
            from,
            Arc::new(AtomicBool::new(false)),
            move || ended(&check, pid),
            |line| {
                lines.push(line);
                true
            },
        );
        lines
    }

    #[test]
    fn the_agent_outlives_its_writer_and_its_output_is_read_back() {
        let files = files();
        // A stand-in agent: echoes each line it reads and stops at "bye".
        let mut cmd = command(&files, "/bin/sh");
        cmd.arg("-c")
            .arg(r#"while read -r line; do [ "$line" = bye ] && exit 3; echo "got:$line"; done"#)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();

        let mut input = Input::open(&files).unwrap();
        writeln!(input, "one").unwrap();
        // The app holds its end open for the agent's whole life, so the
        // shell has long opened its own by the time the app goes away.
        let opened = Instant::now();
        while len(&files.out()) == 0 && opened.elapsed() < Duration::from_secs(5) {
            thread::sleep(Duration::from_millis(10));
        }
        // The app goes away: its end of the FIFO closes.
        drop(input);
        thread::sleep(Duration::from_millis(200));
        assert!(!files.exit().exists(), "the agent must not see end-of-input");

        // A later app writes again and reads everything from the start.
        let mut input = Input::open(&files).unwrap();
        writeln!(input, "two").unwrap();
        writeln!(input, "bye").unwrap();
        let started = Instant::now();
        let lines = collect(&files, pid, 0);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(lines, ["got:one", "got:two"]);
        let _ = child.wait();
        assert_eq!(files.exit_code(), Some(Some(3)));
        assert_eq!(
            fs::read_to_string(files.input()).unwrap(),
            "one\ntwo\nbye\n"
        );
        discard_dir(&files.dir);
    }

    /// Claude Code waits for its input with kqueue, like this stand-in; a
    /// reader that blocks in read() never showed the hang.
    #[cfg(target_os = "macos")]
    const KQUEUE_READER: &str = r#"
import os, selectors
sel = selectors.KqueueSelector()
sel.register(0, selectors.EVENT_READ)
buf = b""
while True:
    sel.select()
    data = os.read(0, 65536)
    if not data:
        break
    buf += data
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        print(len(line), flush=True)
"#;

    #[cfg(target_os = "macos")]
    #[test]
    fn a_line_longer_than_the_pipe_buffer_reaches_the_agent() {
        let files = files();
        // A stand-in agent: prints the length of each line it reads.
        let mut cmd = command(&files, "/usr/bin/python3");
        cmd.arg("-I")
            .arg("-c")
            .arg(KQUEUE_READER)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();

        let mut input = Input::open(&files).unwrap();
        writeln!(input, "init").unwrap();
        let opened = Instant::now();
        while len(&files.out()) == 0 && opened.elapsed() < Duration::from_secs(5) {
            thread::sleep(Duration::from_millis(10));
        }
        // Written from another thread, so a hang fails the test instead of
        // stopping it.
        let (done_tx, done_rx) = mpsc::channel();
        let writer = thread::spawn(move || {
            let long = "y".repeat(300_000);
            writeln!(input, "{long}").unwrap();
            let _ = done_tx.send(());
            input
        });
        assert!(
            done_rx.recv_timeout(Duration::from_secs(10)).is_ok(),
            "a long line must not hang the writer"
        );
        drop(writer.join().unwrap());
        let started = Instant::now();
        while !fs::read_to_string(files.out()).unwrap().contains("300000")
            && started.elapsed() < Duration::from_secs(5)
        {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(fs::read_to_string(files.out()).unwrap(), "4\n300000\n");
        crate::harness::terminate_kept(pid);
        let _ = child.wait();
        discard_dir(&files.dir);
    }

    #[test]
    fn a_turn_is_read_back_from_where_it_began() {
        let files = files();
        fs::write(files.out(), "old\n").unwrap();
        fs::write(files.input(), "old-in\n").unwrap();
        let at = format!("{} {}", len(&files.out()), len(&files.input()));
        write_private(&files.turn(), at.as_bytes()).unwrap();
        fs::OpenOptions::new()
            .append(true)
            .open(files.out())
            .unwrap()
            .write_all(b"new\npartial")
            .unwrap();
        fs::OpenOptions::new()
            .append(true)
            .open(files.input())
            .unwrap()
            .write_all(b"answer\n")
            .unwrap();
        fs::write(files.exit(), "0").unwrap();
        let (out_from, input_from) = files.turn_start();
        assert_eq!((out_from, input_from), (4, 7));
        assert_eq!(collect(&files, 0, out_from), ["new", "partial"]);
        discard_dir(&files.dir);
    }

    #[test]
    fn only_session_ids_name_folders() {
        assert!(valid_id("2b1f6a0e-9c1d-4f7e-8a51-0d2b3c4e5f60"));
        assert!(!valid_id("../x"));
        assert!(!valid_id(""));
        assert!(!valid_id("a/b"));
    }
}
