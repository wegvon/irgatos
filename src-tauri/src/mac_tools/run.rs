//! `tools.list` and `tools.run`.

use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct RunInput {
    tool: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    timeout_seconds: Option<u64>,
    #[serde(default)]
    max_chars: Option<usize>,
    /// What the program reads on stdin, for an approved change only (the
    /// value of `wrangler secret put`). Never shown on the card or in output.
    #[serde(default)]
    input: Option<String>,
}

/// How long an approved change may run, and how many at once: each holds
/// one of the control service's few threads.
pub(super) const WRITE_TIMEOUT: u64 = 180;
pub(super) const MAX_WRITES: usize = 2;
pub(super) const MAX_INPUT_CHARS: usize = 16_384;
/// The command line the card shows; longer ones are refused, so the user
/// always sees all of what they approve.
pub(super) const MAX_SHOWN: usize = 600;

pub(super) fn list() -> Value {
    let tools: Vec<Value> = TOOLS
        .iter()
        .map(|tool| {
            json!({
                "tool": tool.id,
                "label": tool.label,
                "installed": installed(tool.program).is_some(),
                "what": tool.what,
                "reads": tool.read,
                "changesWithApproval": tool.approve,
                "example": {"tool": tool.id, "args": tool.example},
            })
        })
        .collect();
    json!({
        "tools": tools,
        "note": "tools.run runs an installed tool with arguments that only read. Tools with changesWithApproval (wrangler, cloudflared, cf) also run changes (deploy, secret put, KV/R2/D1 writes, DNS records, deletes, tunnel create/route/delete) once the user approves the exact command on a card in the chat: the first call returns approval_pending, you end your turn, and retry the same call after they answer. For Cloudflare, cf covers its whole API (zones, DNS records, rules, cache, settings: `cf cli search <task>` finds the command, `cf <command> --help` its options), wrangler the Workers projects with a wrangler config, and cloudflared tunnels: use these, never the Cloudflare dashboard in a browser, and never ask the user for an API token. Signed-in state is the tool's own; if a call says it is not logged in, tell the user which tool to sign in to. servers.check checks websites, servers.health looks at a server over SSH.",
    })
}

pub(super) fn run_tool(
    app: &AppHandle,
    session: &str,
    window: &str,
    cwd: &str,
    input: &Value,
) -> Result<Value, String> {
    let input: RunInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("tools.run: {e}"))?;
    let tool = tool(&input.tool).ok_or_else(|| {
        format!(
            "{} is not one of the tools: {}",
            input.tool,
            TOOLS.iter().map(|t| t.id).collect::<Vec<_>>().join(", ")
        )
    })?;
    let access = access(tool, &input.args)
        .map_err(|reason| format!("Refused: {reason} Nothing was run."))?;
    let program = installed(tool.program).ok_or_else(|| {
        format!(
            "{} ({}) is not installed on this Mac",
            tool.label, tool.program
        )
    })?;
    let max = input.max_chars.unwrap_or(20_000).clamp(200, 60_000);
    let (timeout, stdin, _slot) = match &access {
        Access::Read => {
            if input.input.is_some() {
                return Err(
                    "Refused: input is only for a change the user approves. Nothing was run."
                        .into(),
                );
            }
            (
                Duration::from_secs(input.timeout_seconds.unwrap_or(30).clamp(1, 35)),
                None,
                None,
            )
        }
        Access::Write(_) => {
            let stdin = input.input.as_deref();
            if stdin.is_some_and(|text| text.chars().count() > MAX_INPUT_CHARS) {
                return Err(format!(
                    "Refused: input holds at most {MAX_INPUT_CHARS} characters. Nothing was run."
                ));
            }
            let lower: Vec<String> = input.args.iter().map(|a| a.to_ascii_lowercase()).collect();
            let has = |word: &str| lower.iter().any(|a| a == word);
            if tool.id == "wrangler"
                && has("secret")
                && has("put")
                && stdin.is_none_or(str::is_empty)
            {
                return Err("Refused: wrangler secret put reads the value from stdin; give it as \"input\". Nothing was run.".into());
            }
            let line = shown(tool, &input.args);
            if line.chars().count() > MAX_SHOWN {
                return Err(format!("Refused: a change is shown to the user in full, so its command line holds at most {MAX_SHOWN} characters. Nothing was run."));
            }
            let key = command_key(tool, &input.args, stdin);
            let slot = {
                let mut approvals = approvals().lock().map_err(|_| "Approvals unavailable")?;
                match gate(&mut approvals, session, tool, &key) {
                    Gate::Ask { approval_id } => {
                        drop(approvals);
                        return ask_approval(
                            app,
                            session,
                            window,
                            tool,
                            &approval_id,
                            &line,
                            stdin,
                        );
                    }
                    Gate::Go => {
                        if approvals.running >= MAX_WRITES {
                            // The approval stands for the retry.
                            approvals.once.insert((session.to_string(), key));
                            return Err(format!("{MAX_WRITES} approved changes are already running. Wait for them, then retry this same call. Nothing was run."));
                        }
                        approvals.running += 1;
                        WriteSlot
                    }
                }
            };
            let seconds = input.timeout_seconds.unwrap_or(120).clamp(1, WRITE_TIMEOUT);
            (
                Duration::from_secs(seconds),
                stdin.map(|t| t.as_bytes().to_vec()),
                Some(slot),
            )
        }
    };
    let done = capture(&program, &input.args, Some(Path::new(cwd)), stdin, timeout)?;
    let (mut stdout, a) = clip(&done.stdout, max);
    let (mut stderr, b) = clip(&done.stderr, max / 4);
    // The value given on stdin never comes back.
    if let Some(value) = input.input.as_deref().filter(|v| v.chars().count() >= 4) {
        stdout = stdout.replace(value, "[REDACTED]");
        stderr = stderr.replace(value, "[REDACTED]");
    }
    let mut out = json!({
        "tool": tool.id,
        "exitCode": done.code,
        "timedOut": done.timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "clipped": a || b,
    });
    if let Access::Write(_) = access {
        out["changed"] = json!(true);
        out["note"] = json!("This was a change the user approved. Tell them what it did.");
    }
    Ok(out)
}

/// Puts the change on a card in the chat and tells the agent to wait.
pub(super) fn ask_approval(
    app: &AppHandle,
    session: &str,
    window: &str,
    tool: &Tool,
    approval_id: &str,
    line: &str,
    stdin: Option<&str>,
) -> Result<Value, String> {
    let method = if stdin.is_some() { "+stdin" } else { "" };
    let card = json!({
        "sessionId": session,
        "requestId": uuid::Uuid::new_v4().simple().to_string(),
        "secretId": approval_id,
        "name": tool.id,
        "label": tool.label,
        "kind": "key",
        "action": "tools.run",
        "method": method,
        "target": line,
        "callId": approval_id,
    });
    crate::secrets::emit_card(app, window, crate::secrets::APPROVAL_EVENT, &card)
        .map_err(|_| "Irgatos could not show the approval")?;
    Ok(json!({
        "status": "approval_pending",
        "command": line,
        "note": "This command changes something, so the user approves it first. They see an approval card in this chat now. End your turn; Irgatos continues you once they answer, and then you retry the same call with the same arguments. Nothing was run.",
    }))
}
