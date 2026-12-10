//! The user's answers on change approval cards.

use super::*;

/// The user's answers on change approvals. In memory only, so a restart asks
/// again.
#[derive(Default)]
pub(super) struct Approvals {
    /// Open cards: approval id -> (chat, tool, command key).
    pub(super) open: HashMap<String, (String, &'static str, String)>,
    /// One run of exactly this command in this chat: (chat, command key).
    pub(super) once: HashSet<(String, String)>,
    /// Every change by this tool for the rest of the chat: (chat, tool).
    pub(super) chat: HashSet<(String, &'static str)>,
    pub(super) running: usize,
}

pub(super) fn approvals() -> &'static Mutex<Approvals> {
    static APPROVALS: OnceLock<Mutex<Approvals>> = OnceLock::new();
    APPROVALS.get_or_init(Default::default)
}

pub(super) fn command_key(tool: &Tool, args: &[String], input: Option<&str>) -> String {
    // The stdin value is part of what was approved, but only as a digest.
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&input, &mut hasher);
    let digest = std::hash::Hasher::finish(&hasher);
    format!("{}\0{}\0{digest:x}", tool.id, args.join("\0"))
}

/// The command as the user reads it on the card.
pub(super) fn shown(tool: &Tool, args: &[String]) -> String {
    let mut line = tool.program.to_string();
    for arg in args {
        line.push(' ');
        if arg.is_empty()
            || arg
                .chars()
                .any(|c| c.is_whitespace() || "'\"\\$`;&|<>(){}*?!#~".contains(c))
        {
            line.push('\'');
            line.push_str(&arg.replace('\'', "'\\''"));
            line.push('\'');
        } else {
            line.push_str(arg);
        }
    }
    line
}

pub(super) enum Gate {
    Go,
    Ask { approval_id: String },
}

/// Takes the user's approval for this change, or opens a card for it.
pub(super) fn gate(
    approvals: &mut Approvals,
    session: &str,
    tool: &'static Tool,
    key: &str,
) -> Gate {
    if approvals.chat.contains(&(session.to_string(), tool.id)) {
        return Gate::Go;
    }
    if approvals
        .once
        .remove(&(session.to_string(), key.to_string()))
    {
        return Gate::Go;
    }
    // A retry while the card is still open points at the same card.
    if let Some((id, _)) = approvals
        .open
        .iter()
        .find(|(_, (s, _, k))| s == session && k == key)
    {
        return Gate::Ask {
            approval_id: id.clone(),
        };
    }
    let id = format!("tool-{}", uuid::Uuid::new_v4().simple());
    approvals
        .open
        .insert(id.clone(), (session.to_string(), tool.id, key.to_string()));
    Gate::Ask { approval_id: id }
}

/// The user's answer on a change approval card.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ToolApprovalInput {
    pub(super) approval_id: String,
    pub(super) session_id: String,
    /// "once", "chat" or "deny".
    pub(super) answer: String,
}

pub(super) fn approve_core(
    approvals: &mut Approvals,
    input: &ToolApprovalInput,
) -> Result<(), String> {
    let (session, tool, key) = approvals
        .open
        .get(&input.approval_id)
        .filter(|(session, _, _)| *session == input.session_id)
        .cloned()
        .ok_or("This approval is no longer open (Irgatos may have restarted). Ask the agent to try again.")?;
    match input.answer.as_str() {
        "once" => {
            approvals.once.insert((session, key));
        }
        "chat" => {
            approvals.chat.insert((session, tool));
        }
        "deny" => {}
        _ => return Err("answer takes once, chat or deny".into()),
    }
    approvals.open.remove(&input.approval_id);
    Ok(())
}

/// Frees a running change's slot however the run ends.
pub(super) struct WriteSlot;

impl Drop for WriteSlot {
    fn drop(&mut self) {
        if let Ok(mut approvals) = approvals().lock() {
            approvals.running = approvals.running.saturating_sub(1);
        }
    }
}
