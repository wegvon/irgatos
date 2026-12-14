//! `secrets.run`: runs one program the user allowed, with a vault value in
//! an environment variable of that process only. The agent names the value
//! as `{{secret:NAME}}` in `env`; it never appears in the command line,
//! which other processes can read, and the program's output comes back
//! scrubbed. A value may instead go to the program's stdin (`sudo -S`
//! over `ssh`, say), followed by a newline.
//!
//! A program not yet allowed for the secret is not refused: the user is
//! asked in the chat (once, for the chat, or always).
//!
//! The program is a bare name looked up on the user's terminal PATH, never a
//! path, so a script the agent writes in its folder cannot stand in for it.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::vault::SecretMeta;

const MAX_ARGS: usize = 64;
const MAX_ARG_CHARS: usize = 4_096;
const MAX_ENV: usize = 8;
pub const MAX_COMMANDS: usize = 12;
const DEFAULT_TIMEOUT: u64 = 30;
const MAX_TIMEOUT: u64 = 35;
const DEFAULT_CHARS: usize = 20_000;
const MAX_CHARS: usize = 100_000;
/// Output read from each stream before the rest is dropped.
const READ_LIMIT: u64 = 1024 * 1024;

/// Variables a program or its shell would run code from, or that decide
/// which program runs; a value never goes in one.
const BLOCKED_VARS: [&str; 26] = [
    "PATH",
    "HOME",
    "USER",
    "SHELL",
    "TMPDIR",
    "PWD",
    "IFS",
    "ENV",
    "BASH_ENV",
    "ZDOTDIR",
    "PROMPT_COMMAND",
    "NODE_OPTIONS",
    "NODE_PATH",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PERL5OPT",
    "PERL5LIB",
    "RUBYOPT",
    "RUBYLIB",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_EXEC_PATH",
    "EDITOR",
    "VISUAL",
    "PAGER",
];
const BLOCKED_PREFIXES: [&str; 3] = ["DYLD_", "LD_", "IRGAT_"];

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RunInput {
    command: Vec<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    /// One `{{secret:NAME}}` written to the program's stdin.
    #[serde(default)]
    stdin: Option<String>,
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default)]
    timeout_seconds: Option<u64>,
    #[serde(default)]
    max_chars: Option<usize>,
}

/// A checked `secrets.run`, before any value is looked up.
pub struct Template {
    pub program: String,
    pub args: Vec<String>,
    /// (variable, its text with `{{secret:NAME}}` placeholders), sorted by
    /// variable: one placeholder alone, or within other text such as
    /// `postgres://app:{{secret:DB_PASS}}@db/app`.
    pub env: Vec<(String, String)>,
    /// The secret written to stdin, if any.
    pub stdin: Option<String>,
    pub purpose: Option<String>,
    pub timeout: Duration,
    pub max_chars: usize,
}

fn placeholder() -> Regex {
    Regex::new(r"\{\{\s*secret:").expect("valid regex")
}

/// Shells and interpreters run whatever their arguments say, so handing one
/// a value hands it to any script the agent writes.
const INTERPRETERS: [&str; 27] = [
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ksh",
    "csh",
    "tcsh",
    "env",
    "xargs",
    "node",
    "deno",
    "bun",
    "python",
    "python3",
    "perl",
    "ruby",
    "php",
    "osascript",
    "lua",
    "tclsh",
    "awk",
    "cmd",
    "powershell",
    "pwsh",
    "wscript",
    "cscript",
];

/// macOS finds `BASH` as `bash`, so names compare without case.
pub fn interpreter(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    INTERPRETERS.contains(&name.as_str())
}

/// A program as the vault lists it: a bare name such as `gh` or `psql`.
pub fn valid_program(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
}

fn valid_var(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_uppercase() || c == '_')
        && name.len() <= 64
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

pub fn template(input: RunInput) -> Result<Template, String> {
    let mut command = input.command.into_iter();
    let program = command
        .next()
        .ok_or("command takes the program and its arguments, as [\"gh\",\"api\",\"user\"]")?;
    if !valid_program(&program) {
        return Err(format!(
            "{program} is not a program name. Give a bare name such as gh; paths are refused"
        ));
    }
    let args: Vec<String> = command.collect();
    if args.len() > MAX_ARGS || args.iter().any(|arg| arg.chars().count() > MAX_ARG_CHARS) {
        return Err(format!(
            "At most {MAX_ARGS} arguments of {MAX_ARG_CHARS} characters"
        ));
    }
    let marker = placeholder();
    if marker.is_match(&program) || args.iter().any(|arg| marker.is_match(arg)) {
        return Err(
            "A secret goes in env only, never in the command line: {\"env\":{\"GH_TOKEN\":\"{{secret:GH_TOKEN}}\"}}"
                .into(),
        );
    }
    if (input.env.is_empty() && input.stdin.is_none()) || input.env.len() > MAX_ENV {
        return Err(format!(
            "env names 1-{MAX_ENV} variables, each set to one {{{{secret:NAME}}}}, or stdin is one {{{{secret:NAME}}}}"
        ));
    }
    let whole =
        Regex::new(r"^\{\{\s*secret:([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$").expect("valid regex");
    let stdin = match &input.stdin {
        None => None,
        Some(value) => Some(
            whole
                .captures(value.trim())
                .map(|c| c[1].to_string())
                .ok_or("stdin must be exactly one {{secret:NAME}}")?,
        ),
    };
    let mut env = Vec::new();
    for (var, value) in input.env {
        if !valid_var(&var) {
            return Err(format!(
                "{var} is not a variable name: capitals, digits and _"
            ));
        }
        if BLOCKED_VARS.contains(&var.as_str())
            || BLOCKED_PREFIXES
                .iter()
                .any(|prefix| var.starts_with(prefix))
        {
            return Err(format!("{var} cannot carry a secret"));
        }
        let text = match whole.captures(value.trim()) {
            Some(c) => format!("{{{{secret:{}}}}}", &c[1]),
            None => {
                let rest = super::http::placeholder().replace_all(&value, "");
                if super::http::names_in(&value).is_empty()
                    || super::http::has_placeholder(&rest)
                    || value.chars().count() > MAX_ARG_CHARS
                    || value.contains('\0')
                {
                    return Err(format!(
                        "{var} must hold a {{{{secret:NAME}}}}, alone or within its text, such as postgres://app:{{{{secret:DB_PASS}}}}@db/app"
                    ));
                }
                value
            }
        };
        env.push((var, text));
    }
    env.sort();
    Ok(Template {
        program,
        args,
        env,
        stdin,
        purpose: input.purpose.filter(|p| !p.trim().is_empty()),
        timeout: Duration::from_secs(
            input
                .timeout_seconds
                .unwrap_or(DEFAULT_TIMEOUT)
                .clamp(1, MAX_TIMEOUT),
        ),
        max_chars: input
            .max_chars
            .unwrap_or(DEFAULT_CHARS)
            .clamp(200, MAX_CHARS),
    })
}

/// Whether the user listed this program for the secret. One not listed is
/// not refused: the caller asks the user.
pub fn program_allowed(meta: &SecretMeta, program: &str) -> bool {
    meta.commands.iter().any(|c| c == program)
}

/// The secret names this run hands out: env first, then stdin.
pub fn secret_names(template: &Template) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let found = template
        .env
        .iter()
        .flat_map(|(_, text)| super::http::names_in(text))
        .chain(template.stdin.iter().cloned());
    for name in found {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// Where a command points: its leading options (an option without `=` takes
/// the next word as its value) and the first other argument. `ssh -p 22 box
/// uptime` gives `-p 22 box`. When unsure it keeps more, never less.
pub fn destination(args: &[String]) -> &[String] {
    let mut at = 0;
    while at < args.len() {
        let arg = &args[at];
        if !arg.starts_with('-') {
            return &args[..=at];
        }
        let takes_value =
            !arg.contains('=') && args.get(at + 1).is_some_and(|next| !next.starts_with('-'));
        at += if takes_value { 2 } else { 1 };
    }
    args
}

/// Where a command points and what it is told to do: `destination`, then
/// any options, then the next other argument. `ssh box uptime -h` gives
/// `box uptime`; `gh api user` gives `api user`.
pub fn command_prefix(args: &[String]) -> &[String] {
    let start = destination(args).len();
    match args[start..].iter().position(|arg| !arg.starts_with('-')) {
        Some(at) => &args[..=start + at],
        None => args,
    }
}

/// An argument a shell would read as more than a plain word: a remote
/// command over `ssh` is run by a shell, so `uptime ';' rm -rf /` must
/// never ride on a yes for `uptime`.
pub fn shell_like(arg: &str) -> bool {
    arg.chars()
        .any(|c| ";&|$`<>(){}[]*?~!#'\"\\\n\r".contains(c))
        || arg.contains(char::is_whitespace)
}

/// An env text with its placeholders filled in.
pub fn fill(
    text: &str,
    value: &dyn Fn(&str) -> Option<Zeroizing<String>>,
) -> Result<Zeroizing<String>, String> {
    let mut missing = None;
    let filled =
        super::http::placeholder().replace_all(text, |c: &regex::Captures<'_>| {
            match value(&c[1]) {
                Some(found) => found.to_string(),
                None => {
                    missing = Some(c[1].to_string());
                    String::new()
                }
            }
        });
    match missing {
        Some(name) => Err(format!("{name} left the vault")),
        None => Ok(Zeroizing::new(filled.into_owned())),
    }
}

/// The command as the approval card shows it: env names, the program and
/// its arguments quoted the way a shell would read them, and stdin.
pub fn command_line(template: &Template) -> String {
    let quote = |word: &str| {
        if !word.is_empty()
            && word
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_./:=@,+%".contains(c))
        {
            word.to_string()
        } else {
            format!("'{}'", word.replace('\'', "'\\''"))
        }
    };
    let mut parts: Vec<String> = template
        .env
        .iter()
        .map(|(var, text)| format!("{var}={text}"))
        .collect();
    parts.push(quote(&template.program));
    parts.extend(template.args.iter().map(|arg| quote(arg.as_str())));
    let mut line = parts.join(" ");
    if let Some(name) = &template.stdin {
        line.push_str(&format!(" <<< {{{{secret:{name}}}}}"));
    }
    line
}

/// Why this value may not go out in this run, if it may not. Whether the
/// program is allowed is `program_allowed`'s question.
pub fn refusal(meta: &SecretMeta, template: &Template, now: i64) -> Option<String> {
    let name = &meta.name;
    if !meta.usable_at(now) {
        return Some(format!("{name} has expired or been used up"));
    }
    if let Some(purpose) = &meta.purpose {
        if !template
            .purpose
            .as_deref()
            .is_some_and(|p| p.eq_ignore_ascii_case(purpose))
        {
            return Some(format!(
                "{name} may only be used for \"{purpose}\"; pass \"purpose\":\"{purpose}\" when that is what this command does"
            ));
        }
    }
    None
}

pub struct Finished {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs the program with only `env` added to the user's terminal
/// environment, `stdin` (plus a newline) or no input, and a deadline.
pub fn run(
    program: &Path,
    template: &Template,
    env: &[(String, Zeroizing<String>)],
    stdin: Option<&Zeroizing<String>>,
    cwd: &Path,
) -> Result<Finished, String> {
    let mut command = Command::new(program);
    crate::harness::apply_gui_env(&mut command);
    command
        .args(&template.args)
        .current_dir(cwd)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (var, value) in env {
        command.env(var, value.as_str());
    }
    // Set last, so no variable the agent names can turn the guard off.
    crate::send_guard::configure_child(&mut command);
    // Its own process group, so a deadline stops what it started too.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", template.program))?;
    if let (Some(value), Some(mut pipe)) = (stdin, child.stdin.take()) {
        let mut text = Zeroizing::new(String::with_capacity(value.len() + 1));
        text.push_str(value);
        text.push('\n');
        // Written from a thread, so a program that never reads its input
        // cannot hold this one past the deadline. Dropping the pipe closes it.
        std::thread::spawn(move || {
            use std::io::Write;
            let _ = pipe.write_all(text.as_bytes());
        });
    }
    let drain = |stream: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut stream) = stream {
                let _ = (&mut stream).take(READ_LIMIT).read_to_end(&mut bytes);
                // Keep the pipe open and drained, so a chatty program is
                // clipped rather than killed by a broken pipe.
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
        if started.elapsed() >= template.timeout {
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
    Ok(Finished {
        code,
        timed_out,
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
    })
}

fn clip(text: &str, max: usize) -> (String, bool) {
    if text.chars().count() <= max {
        return (text.to_string(), false);
    }
    // The end of a long output usually says how it went.
    let tail: String = text
        .chars()
        .rev()
        .take(max)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    (tail, true)
}

/// What the agent gets back, already scrubbed by the caller.
pub fn report(template: &Template, finished: &Finished) -> Value {
    let (stdout, out_clipped) = clip(&finished.stdout, template.max_chars);
    let (stderr, err_clipped) = clip(&finished.stderr, template.max_chars / 2);
    json!({
        "exitCode": finished.code,
        "timedOut": finished.timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "clipped": out_clipped || err_clipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(value: Value) -> Result<Template, String> {
        template(serde_json::from_value(value).map_err(|e| e.to_string())?)
    }

    #[test]
    fn values_go_in_env_only_and_programs_are_bare_names() {
        let ok = input(
            json!({"command": ["gh", "api", "user"], "env": {"GH_TOKEN": "{{secret:GH_TOKEN}}"}}),
        )
        .unwrap();
        assert_eq!(ok.program, "gh");
        assert_eq!(
            ok.env,
            vec![("GH_TOKEN".into(), "{{secret:GH_TOKEN}}".into())]
        );
        // A value may sit within other text, and still never in the command line.
        let url = input(json!({"command": ["psql"], "env": {"DATABASE_URL": "postgres://app:{{secret:DB_PASS}}@db/app?x={{ secret:DB_HOST }}"}}))
            .unwrap();
        assert_eq!(secret_names(&url), vec!["DB_PASS", "DB_HOST"]);
        let values = |name: &str| {
            (name == "DB_PASS" || name == "DB_HOST").then(|| Zeroizing::new(format!("v-{name}")))
        };
        assert_eq!(
            fill(&url.env[0].1, &values).unwrap().as_str(),
            "postgres://app:v-DB_PASS@db/app?x=v-DB_HOST"
        );
        assert!(fill("{{secret:NOPE}}", &values).is_err());
        let words = |line: &str| line.split(' ').map(str::to_string).collect::<Vec<_>>();
        for (line, kept) in [
            ("box uptime", "box"),
            ("-p 22 box uptime", "-p 22 box"),
            ("--port=22 box df -h", "--port=22 box"),
            ("-v box uptime", "-v box uptime"),
            ("api user", "api"),
        ] {
            assert_eq!(destination(&words(line)), words(kept).as_slice(), "{line}");
        }
        assert!(destination(&[]).is_empty());
        for (line, kept) in [
            ("box uptime -h", "box uptime"),
            ("box df -h", "box df"),
            ("api user", "api user"),
            ("-p 22 box sudo reboot", "-p 22 box sudo"),
            ("box", "box"),
        ] {
            assert_eq!(
                command_prefix(&words(line)),
                words(kept).as_slice(),
                "{line}"
            );
        }
        assert!(shell_like(";") && shell_like("$(id)") && shell_like("a b") && shell_like("x|y"));
        assert!(!shell_like("-h") && !shell_like("--json") && !shell_like("/var/log"));
        let piped = input(json!({"command": ["ssh", "hawk", "sudo", "-S", "poweroff"], "stdin": "{{secret:HAWK_SUDO}}"})).unwrap();
        assert_eq!(piped.stdin.as_deref(), Some("HAWK_SUDO"));
        assert!(piped.env.is_empty());
        assert_eq!(
            command_line(&piped),
            "ssh hawk sudo -S poweroff <<< {{secret:HAWK_SUDO}}"
        );
        let quoted =
            input(json!({"command": ["bash", "-c", "echo 'hi' $X"], "env": {"X": "{{secret:X}}"}}))
                .unwrap();
        assert_eq!(
            command_line(&quoted),
            "X={{secret:X}} bash -c 'echo '\\''hi'\\'' $X'"
        );
        for bad in [
            json!({"command": ["/bin/sh", "-c", "env"], "env": {"A": "{{secret:A}}"}}),
            json!({"command": ["./gh"], "env": {"A": "{{secret:A}}"}}),
            json!({"command": ["gh", "--token={{secret:GH_TOKEN}}"], "env": {"A": "{{secret:A}}"}}),
            json!({"command": ["gh"], "env": {}}),
            json!({"command": ["gh"], "stdin": "x{{secret:A}}"}),
            json!({"command": ["gh"], "env": {"PATH": "{{secret:A}}"}}),
            json!({"command": ["gh"], "env": {"DYLD_INSERT_LIBRARIES": "{{secret:A}}"}}),
            json!({"command": ["gh"], "env": {"A": "x{{secret:bad name}}"}}),
            json!({"command": ["gh"], "env": {"A": "{{secret:A}} {{ secret: }}"}}),
            json!({"command": ["gh"], "env": {"A": "no placeholder"}}),
            json!({"command": ["gh"], "env": {"lower": "{{secret:A}}"}}),
            json!({"command": [], "env": {"A": "{{secret:A}}"}}),
        ] {
            assert!(input(bad.clone()).is_err(), "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn runs_with_the_value_in_env_and_stops_at_the_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let t = input(
            json!({"command": ["sh", "-c", "printf %s \"$TOKEN\" | wc -c; echo oops >&2"],
            "env": {"TOKEN": "{{secret:A}}"}}),
        )
        .unwrap();
        let env = vec![(
            "TOKEN".to_string(),
            Zeroizing::new("FAKE-12345".to_string()),
        )];
        let done = run(Path::new("/bin/sh"), &t, &env, None, dir.path()).unwrap();
        assert_eq!(done.code, Some(0));
        assert_eq!(done.stdout.trim(), "10");
        assert_eq!(done.stderr.trim(), "oops");

        let slow = input(
            json!({"command": ["sh", "-c", "sleep 5"], "env": {"TOKEN": "{{secret:A}}"},
            "timeoutSeconds": 1}),
        )
        .unwrap();
        let started = Instant::now();
        let done = run(Path::new("/bin/sh"), &slow, &env, None, dir.path()).unwrap();
        assert!(done.timed_out);
        assert!(started.elapsed() < Duration::from_secs(4));

        // A value on stdin arrives with a newline; it is not in env.
        let piped = input(json!({"command": ["sh", "-c", "read -r line; printf %s \"$line\" | wc -c; printenv TOKEN || echo none"],
            "stdin": "{{secret:A}}"}))
        .unwrap();
        let value = Zeroizing::new("FAKE-12345".to_string());
        let done = run(Path::new("/bin/sh"), &piped, &[], Some(&value), dir.path()).unwrap();
        assert_eq!(
            done.stdout.split_whitespace().collect::<Vec<_>>(),
            vec!["10", "none"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_program_cannot_send_mail() {
        let dir = tempfile::tempdir().unwrap();
        let t = input(
            json!({"command": ["sh", "-c", "printenv GOG_GMAIL_NO_SEND"],
            "env": {"TOKEN": "{{secret:A}}"}}),
        )
        .unwrap();
        let env = vec![(
            "TOKEN".to_string(),
            Zeroizing::new("FAKE-12345".to_string()),
        )];
        let done = run(Path::new("/bin/sh"), &t, &env, None, dir.path()).unwrap();
        assert_eq!(done.stdout.trim(), "1");
    }
}
