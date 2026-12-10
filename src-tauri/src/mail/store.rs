use super::*;

/// The saved links. A file that cannot be read is an error, never an empty
/// map: writing that map back would silently forget every linked chat.
pub(super) fn load_links(dir: &Path) -> Result<HashMap<String, MailLink>, String> {
    let path = dir.join(LINKS_FILE);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    };
    serde_json::from_str(&raw).map_err(|error| format!("{}: {error}", path.display()))
}

pub(super) fn link_of(dir: &Path, session_id: &str) -> Option<MailLink> {
    load_links(dir).ok()?.remove(session_id)
}

pub(super) fn access_path(dir: &Path) -> PathBuf {
    dir.join(ACCESS_FILE)
}

/// Every chat's mailbox policy. A file that cannot be read is an error, never
/// an empty map: writing that map back would grant every chat every mailbox.
pub(super) fn load_access(dir: &Path) -> Result<HashMap<String, MailAccessPolicy>, String> {
    let path = access_path(dir);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    };
    if raw.trim().is_empty() {
        return Ok(HashMap::new());
    }
    serde_json::from_str(&raw).map_err(|error| format!("{}: {error}", path.display()))
}

/// One chat's policy. A chat an Irgat's chat started (`app-<parent>-<id>`)
/// has its parent's. A plain chat that was never given one may use every
/// mailbox, which is how Mail worked before Irgats had a policy; an Irgat's
/// session without one fails closed and reaches none.
pub(super) fn access_of(
    dir: &Path,
    session_id: &str,
    irgat_session: bool,
) -> Result<MailAccessPolicy, String> {
    let access = load_access(dir)?;
    let id = session_id.trim();
    let id = id.split_once('#').map_or(id, |(session, _)| session);
    // Its own entry, else its nearest parent's, as `irgat_scope` resolves.
    // `record_access` hands a parent's new policy down to the chats it
    // started, so an own entry is never staler than its parent's.
    let own = access
        .get(id)
        .or_else(|| parent_key(&access, id).and_then(|parent| access.get(parent)))
        .cloned();
    let policy = own.unwrap_or_else(|| {
        if irgat_session {
            MailAccessPolicy::none()
        } else {
            MailAccessPolicy::all()
        }
    });
    Ok(MailAccessPolicy { at: 0, ..policy })
}

/// The entry of the chat that started `id`, as `irgat_scope` resolves it.
fn parent_key<'a>(access: &'a HashMap<String, MailAccessPolicy>, id: &str) -> Option<&'a str> {
    crate::irgat_scope::started_by(id, || access.keys().map(String::as_str))
}

/// The policy a `mail.*` action runs under, refused outright when the Irgat
/// was allowed no mailbox at all.
pub(super) fn mail_access(
    dir: &Path,
    session_id: &str,
    action: &str,
    irgat_session: bool,
) -> Result<MailAccessPolicy, String> {
    let policy = access_of(dir, session_id, irgat_session)?;
    if action.starts_with("mail.") && policy.mode() == "none" {
        return Err(NO_MAIL_ACCESS.into());
    }
    Ok(policy)
}

/// Records `entries`, keeping every other chat's policy.
pub(super) fn record_access(
    dir: &Path,
    entries: impl IntoIterator<Item = (String, MailAccessPolicy)>,
) -> Result<(), String> {
    let _guard = ACCESS.lock().map_err(|error| error.to_string())?;
    let mut access = load_access(dir)?;
    let now = now_millis();
    let mut changed = HashSet::new();
    for (session_id, policy) in entries {
        let session_id = session_id.trim();
        if session_id.is_empty() || session_id.len() > 512 {
            continue;
        }
        let policy = MailAccessPolicy {
            at: now,
            ..policy.normalized()
        };
        access.insert(session_id.to_string(), policy);
        changed.insert(session_id.to_string());
    }
    // The chats those started (`app-<parent>-<req>`, any depth) take the new
    // policy too, parents first, so tightening reaches them at once. A chat
    // recorded in this same call keeps its own.
    let explicit = changed.clone();
    let mut started: Vec<String> = access
        .keys()
        .filter(|id| id.starts_with("app-") && !explicit.contains(*id))
        .cloned()
        .collect();
    started.sort_by_key(|id| id.len());
    for id in started {
        let Some(parent) = parent_key(&access, &id).map(str::to_string) else {
            continue;
        };
        if changed.contains(&parent) {
            let policy = access[&parent].clone();
            access.insert(id.clone(), policy);
            changed.insert(id);
        }
    }
    // Past the cap the entries recorded longest ago go (the roster is
    // re-recorded on every sync, so a live Irgat's never does), oldest id
    // first only among ties, so which ones fall off never depends on the
    // order of a HashMap.
    if access.len() > MAX_ACCESS_ENTRIES {
        let mut ids: Vec<(u64, String)> = access
            .iter()
            .map(|(id, policy)| (policy.at, id.clone()))
            .collect();
        ids.sort();
        for (_, id) in ids.into_iter().take(access.len() - MAX_ACCESS_ENTRIES) {
            access.remove(&id);
        }
    }
    crate::state_file::write_json_atomic(&access_path(dir), &access, false)
}

/// Sets one chat's policy, for a chat that is starting now.
pub(super) fn record_session_access(
    dir: &Path,
    session_id: &str,
    policy: MailAccessPolicy,
) -> Result<(), String> {
    record_access(dir, [(session_id.to_string(), policy)])
}

/// Forgets one chat's policy, for a chat that is gone. A session with no
/// entry leaves the file untouched.
pub(super) fn remove_session_access(dir: &Path, session_id: &str) -> Result<(), String> {
    let _guard = ACCESS.lock().map_err(|error| error.to_string())?;
    let mut access = load_access(dir)?;
    if access.remove(session_id.trim()).is_none() {
        return Ok(());
    }
    crate::state_file::write_json_atomic(&access_path(dir), &access, false)
}

pub(super) fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// `text` cut to at most `max` characters, with no marker: this labels a
/// chat, it is not a body that has to say it was shortened.
pub(super) fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(max) {
        Some((at, _)) => text[..at].trim_end().to_string(),
        None => text.to_string(),
    }
}

pub(super) fn agent_drafts_path(dir: &Path) -> PathBuf {
    dir.join(AGENT_DRAFTS_FILE)
}

/// The drafts agents saved. A file that cannot be read is an error, never
/// an empty list: writing that back would forget every draft waiting for
/// approval.
pub(super) fn load_agent_drafts(dir: &Path) -> Result<Vec<PendingAgentDraft>, String> {
    let path = agent_drafts_path(dir);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    };
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&raw).map_err(|error| format!("{}: {error}", path.display()))
}

/// Writes the ledger atomically, newest first by `updated_at`, keeping the
/// newest `MAX_AGENT_DRAFTS`.
pub(super) fn write_agent_drafts(
    dir: &Path,
    drafts: &mut Vec<PendingAgentDraft>,
) -> Result<(), String> {
    drafts.sort_by_key(|draft| std::cmp::Reverse(draft.updated_at));
    drafts.truncate(MAX_AGENT_DRAFTS);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&agent_drafts_path(dir), drafts, true)
}

/// Adds `entry` to the ledger, or replaces the entry its draft id names.
pub(super) fn record_agent_draft(dir: &Path, entry: PendingAgentDraft) -> Result<(), String> {
    let _guard = AGENT_DRAFTS
        .lock()
        .map_err(|_| "Mail drafts are unavailable")?;
    let mut drafts = load_agent_drafts(dir)?;
    match drafts
        .iter()
        .position(|draft| draft.draft_id == entry.draft_id)
    {
        Some(at) => {
            // A draft rewritten again keeps the day it first appeared.
            let created_at = drafts[at].created_at;
            drafts[at] = PendingAgentDraft {
                created_at: if created_at == 0 {
                    entry.created_at
                } else {
                    created_at
                },
                ..entry
            };
        }
        None => drafts.push(entry),
    }
    write_agent_drafts(dir, &mut drafts)
}

/// Drops the entry the draft id names, and says whether there was one.
pub(super) fn forget_agent_draft(dir: &Path, draft_id: &str) -> Result<bool, String> {
    let _guard = AGENT_DRAFTS
        .lock()
        .map_err(|_| "Mail drafts are unavailable")?;
    let mut drafts = load_agent_drafts(dir)?;
    let before = drafts.len();
    drafts.retain(|draft| draft.draft_id != draft_id);
    if drafts.len() == before {
        return Ok(false);
    }
    write_agent_drafts(dir, &mut drafts)?;
    Ok(true)
}

/// Fleet Home reads the ledger again the moment this lands.
pub(super) fn agent_drafts_changed(app: &AppHandle) {
    let _ = app.emit(AGENT_DRAFTS_EVENT, ());
}

/// Chats started for a thread, oldest first: the links' own timestamps make
/// the order the same on every read, unlike the map's.
pub(super) fn thread_sessions(
    links: HashMap<String, MailLink>,
    account: &str,
    thread_id: &str,
) -> Vec<String> {
    let mut sessions: Vec<(u64, String)> = links
        .into_iter()
        .filter(|(_, link)| {
            link.thread_id == thread_id
                && (link.account.is_empty()
                    || link.account.eq_ignore_ascii_case(account)
                    // Saved while Mail used Executor: any account.
                    || !link.account.contains('@'))
        })
        .map(|(session, link)| (link.created_at, session))
        .collect();
    sessions.sort();
    sessions.into_iter().map(|(_, session)| session).collect()
}
