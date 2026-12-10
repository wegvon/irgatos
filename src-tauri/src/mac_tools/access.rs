//! Whether a command line only reads, changes something, or cannot run.

use super::*;

pub(super) const MAX_ARGS: usize = 32;
pub(super) const MAX_ARG_CHARS: usize = 300;

/// Why these arguments are not a plain read, if they are not. A change the
/// user may approve counts too: it does not run without them.
#[cfg(test)]
pub fn refusal(tool: &Tool, args: &[String]) -> Option<String> {
    match access(tool, args) {
        Ok(Access::Read) => None,
        Ok(Access::Write(word)) => Some(format!(
            "\"{word}\" changes something; it runs only after the user approves it in the chat"
        )),
        Err(reason) => Some(reason),
    }
}

/// Whether these arguments read or change, or why they cannot run at all.
pub fn access(tool: &Tool, args: &[String]) -> Result<Access, String> {
    if args.len() > MAX_ARGS || args.iter().any(|a| a.chars().count() > MAX_ARG_CHARS) {
        return Err(format!(
            "At most {MAX_ARGS} arguments of {MAX_ARG_CHARS} characters"
        ));
    }
    if args
        .iter()
        .any(|a| a.chars().any(|c| c == '\0' || c == '\n' || c == '\r'))
    {
        return Err("Arguments cannot hold line breaks".into());
    }
    if tool.id == CF {
        let leading: Vec<&str> = args
            .iter()
            .take_while(|a| !a.starts_with('-'))
            .map(String::as_str)
            .collect();
        if let Some(never) = CF_NEVER.iter().find(|never| leading.starts_with(never)) {
            return Err(format!(
                "\"cf {}\" keeps running, waits for a browser sign-in or changes the CLI itself, so tools.run never runs it. Ask the user to run it in their own terminal.",
                never.join(" ")
            ));
        }
        return Ok(cf_access(args, &cf_commands()));
    }
    let help = args
        .iter()
        .any(|a| matches!(a.as_str(), "--help" | "-h" | "help" | "--version" | "-v"));
    for arg in args.iter().filter(|a| a.starts_with('-')) {
        let flag = arg.split('=').next().unwrap_or(arg);
        if tool.blocked_flags.contains(&flag) {
            return Err(format!("{flag} is not allowed in tools.run"));
        }
    }
    // The command itself: the words before the first flag, so a flag's
    // value (`--env dev`) is not taken for a command.
    let leading: Vec<String> = args
        .iter()
        .take_while(|a| !a.starts_with('-'))
        .take(2)
        .map(|a| a.to_ascii_lowercase())
        .collect();
    if let Some(word) = leading.iter().find(|w| tool.never.contains(&w.as_str())) {
        return Err(format!(
            "\"{word}\" keeps running or waits for a browser sign-in, so tools.run never runs it. Ask the user to run it in their own terminal."
        ));
    }
    let words: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| a.to_ascii_lowercase())
        .collect();
    if tool.approve {
        if help {
            return Ok(Access::Read);
        }
        if let Some(word) = words.iter().find(|w| tool.blocked.contains(&w.as_str())) {
            return Ok(Access::Write(word.clone()));
        }
        if words.iter().any(|w| tool.read.contains(&w.as_str())) {
            return Ok(Access::Read);
        }
        let word = words
            .first()
            .cloned()
            .unwrap_or_else(|| tool.id.to_string());
        return Ok(Access::Write(word));
    }
    if let Some(word) = words.iter().find(|w| tool.blocked.contains(&w.as_str())) {
        return Err(format!(
            "\"{word}\" changes something or shows a secret, so tools.run does not run it. tools.run only reads ({}). If the user wants this done, ask them in this chat first and run it in your own shell, where they approve it.",
            tool.read.join(", ")
        ));
    }
    if help || words.iter().any(|w| tool.read.contains(&w.as_str())) {
        return Ok(Access::Read);
    }
    Err(format!(
        "tools.run only reads: the command must include one of {}, or --help.",
        tool.read.join(", ")
    ))
}

/// Cloudflare's own CLI. Its commands are generated from the API, thousands
/// of them, so what reads comes from the list the CLI ships, not from words.
pub const CF: &str = "cf";

/// Commands that keep running, wait for a browser or change the CLI itself.
pub(super) const CF_NEVER: [&[&str]; 22] = [
    &["dev"],
    &["complete"],
    &["update"],
    &["init"],
    &["migrate"],
    &["access"],
    &["auth", "login"],
    &["auth", "logout"],
    &["auth", "create"],
    &["auth", "delete"],
    &["auth", "activate"],
    &["auth", "deactivate"],
    &["cli", "telemetry"],
    &["containers", "ssh"],
    &["containers", "build"],
    &["containers", "push"],
    &["observability", "tail"],
    &["tunnels", "run"],
    &["tunnels", "login"],
    &["tunnels", "tail"],
    &["tunnels", "quick-start"],
    &["tunnels", "diag"],
];

/// Words in a reading command that mean its answer is a secret or a file.
pub(super) const CF_GUARDED: [&str; 7] = [
    "token",
    "secrets",
    "credentials",
    "keys",
    "download",
    "export",
    "curl",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CfCommand {
    full_path: Vec<String>,
    category: String,
    #[serde(default)]
    http_method: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CfCommands {
    commands: Vec<CfCommand>,
}

/// Every cf command that only reads, by its words ("dns records list").
pub(super) type CfReads = HashSet<String>;

pub(super) fn cf_reads(json: &str) -> CfReads {
    let Ok(list) = serde_json::from_str::<CfCommands>(json) else {
        return CfReads::new();
    };
    list.commands
        .into_iter()
        .filter(|c| match c.http_method.as_deref() {
            Some(method) => method == "GET",
            None => c.category == "read",
        })
        .filter(|c| {
            let kv = c
                .full_path
                .first()
                .is_some_and(|w| w == "kv" || w == "tags");
            !c.full_path
                .iter()
                .any(|w| CF_GUARDED.contains(&w.as_str()) && !(kv && w == "keys"))
        })
        .map(|c| c.full_path.join(" "))
        .collect()
}

/// The reading commands of the installed cf, read again when it is updated.
/// Empty when cf is missing or its list is: every command then asks first.
pub(super) fn cf_commands() -> std::sync::Arc<CfReads> {
    type Cached = Option<(
        PathBuf,
        Option<std::time::SystemTime>,
        std::sync::Arc<CfReads>,
    )>;
    static CACHE: Mutex<Cached> = Mutex::new(None);
    let Some(list) = installed(CF)
        .and_then(|bin| Some(bin.parent()?.parent()?.join("dist/_meta/commands.json")))
    else {
        return Default::default();
    };
    let changed = std::fs::metadata(&list).and_then(|m| m.modified()).ok();
    let Ok(mut cache) = CACHE.lock() else {
        return Default::default();
    };
    if let Some((path, at, reads)) = cache.as_ref() {
        if path == &list && at == &changed {
            return reads.clone();
        }
    }
    let reads = std::sync::Arc::new(
        std::fs::read_to_string(&list)
            .map(|json| cf_reads(&json))
            .unwrap_or_default(),
    );
    *cache = Some((list, changed, reads.clone()));
    reads
}

/// A cf command reads when the words before its first flag start with one
/// of the reading commands. Anything else waits for the user.
pub(super) fn cf_access(args: &[String], reads: &CfReads) -> Access {
    let leading: Vec<&str> = args
        .iter()
        .take_while(|a| !a.starts_with('-'))
        .map(String::as_str)
        .collect();
    let help = args
        .iter()
        .any(|a| matches!(a.as_str(), "--help" | "-h" | "--version"));
    if help && !args.iter().any(|a| a == "--") {
        return Access::Read;
    }
    let read = (1..=leading.len()).any(|n| reads.contains(&leading[..n].join(" ")));
    if read {
        Access::Read
    } else {
        Access::Write(leading.last().copied().unwrap_or(CF).to_string())
    }
}
