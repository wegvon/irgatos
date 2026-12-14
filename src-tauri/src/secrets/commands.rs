//! Tauri commands behind Settings > Vault and the masked request card.

use super::*;

/// What the masked card hands over. No `Debug`: the value must not end up
/// in a log by accident.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SaveInput {
    #[serde(default)]
    session_id: Option<String>,
    name: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    hosts: Vec<String>,
    #[serde(default)]
    allow_in: Vec<String>,
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default)]
    once: bool,
    #[serde(default)]
    persistent: bool,
    #[serde(default)]
    ttl_hours: Option<u32>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    username: String,
    #[serde(default)]
    policy: Option<String>,
    #[serde(default)]
    commands: Vec<String>,
    /// From the vault screen's Add: refuse a name already saved rather than
    /// replace its value, as asking again in a chat does.
    #[serde(default)]
    create_only: bool,
    value: Zeroizing<String>,
}

pub(super) fn kind(input: Option<&str>) -> Result<String, String> {
    let kind = input.unwrap_or("key");
    KINDS
        .contains(&kind)
        .then(|| kind.to_string())
        .ok_or_else(|| format!("kind takes {}", KINDS.join(", ")))
}

pub(super) fn policy(input: Option<&str>) -> Result<String, String> {
    let policy = input.unwrap_or("free");
    POLICIES
        .contains(&policy)
        .then(|| policy.to_string())
        .ok_or_else(|| format!("policy takes {}", POLICIES.join(", ")))
}

/// A value as the vault takes it: trimmed, and within its size.
pub(super) fn checked_value(value: &str) -> Result<Zeroizing<String>, String> {
    let value = Zeroizing::new(value.trim().to_string());
    let chars = value.chars().count();
    if !(redact::MIN_VALUE_CHARS..=MAX_VALUE_CHARS).contains(&chars) || value.contains('\0') {
        return Err(format!(
            "The value must be {}-{MAX_VALUE_CHARS} characters",
            redact::MIN_VALUE_CHARS
        ));
    }
    Ok(value)
}

pub(super) fn save_core(
    loaded: &mut Loaded,
    input: SaveInput,
    at: i64,
) -> Result<SecretMeta, String> {
    if !valid_name(&input.name) {
        return Err("The name must look like STRIPE_KEY".into());
    }
    let mut input = input;
    input.name = input.name.to_ascii_uppercase();
    let value = checked_value(&input.value)?;
    if input.create_only
        && input.persistent
        && loaded
            .values
            .iter()
            .any(|(meta, _)| meta.persistent() && meta.name.eq_ignore_ascii_case(&input.name))
    {
        return Err(format!(
            "{} is already in the vault. Edit it, or pick another name.",
            input.name
        ));
    }
    let session_id = match (input.persistent, input.session_id) {
        (true, _) => None,
        (false, Some(id)) if !id.trim().is_empty() => Some(owning_chat(&id).to_string()),
        (false, _) => return Err("A value not saved for every chat needs its chat".into()),
    };
    let commands = programs(&input.commands)?;
    let ttl = input
        .ttl_hours
        .unwrap_or(DEFAULT_TTL_HOURS)
        .clamp(1, MAX_TTL_HOURS);
    let secret = NewSecret {
        label: Some(clip(&input.label, 80))
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| input.name.clone()),
        name: input.name,
        description: clip(&input.description, 300),
        session_id,
        hosts: hosts_unless_commands(&input.hosts, &commands)?,
        allow_in: places(Some(&input.allow_in))?,
        purpose: input
            .purpose
            .map(|p| clip(&p, 60))
            .filter(|p| !p.is_empty()),
        max_uses: input.once.then_some(1),
        expires_at: (!input.persistent).then(|| at + i64::from(ttl) * 3_600_000),
        kind: kind(input.kind.as_deref())?,
        username: clip(&input.username, 200),
        policy: policy(input.policy.as_deref())?,
        commands,
    };
    let meta = loaded.vault.insert(&secret, &value, at)?;
    let _ = loaded.vault.audit(&audit(&meta, "saved", "", "", "", ""));
    loaded.reload(at)?;
    Ok(meta)
}

#[tauri::command(async)]
pub fn secrets_save(app: AppHandle, input: SaveInput) -> Result<SecretMeta, String> {
    retry_keychain();
    let meta = with_loaded(&app, |loaded| save_core(loaded, input, now()))?;
    changed(&app);
    Ok(meta)
}

/// An edit from the vault screen. `value` is left out to keep the current
/// one. No `Debug`, as with `SaveInput`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UpdateInput {
    id: String,
    name: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    hosts: Vec<String>,
    #[serde(default)]
    allow_in: Vec<String>,
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    username: String,
    #[serde(default)]
    policy: Option<String>,
    #[serde(default)]
    commands: Vec<String>,
    #[serde(default)]
    value: Option<Zeroizing<String>>,
}

pub(super) fn update_core(
    loaded: &mut Loaded,
    input: UpdateInput,
    at: i64,
) -> Result<SecretMeta, String> {
    if !valid_name(&input.name) {
        return Err("The name must look like STRIPE_KEY".into());
    }
    let mut input = input;
    input.name = input.name.to_ascii_uppercase();
    let current = loaded
        .vault
        .get(&input.id)?
        .ok_or("The secret is no longer available")?;
    let value = input
        .value
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(|value| checked_value(value))
        .transpose()?;
    let commands = programs(&input.commands)?;
    let secret = NewSecret {
        label: Some(clip(&input.label, 80))
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| input.name.clone()),
        name: input.name,
        description: clip(&input.description, 300),
        session_id: current.session_id.clone(),
        hosts: hosts_unless_commands(&input.hosts, &commands)?,
        allow_in: places(Some(&input.allow_in))?,
        purpose: input
            .purpose
            .map(|p| clip(&p, 60))
            .filter(|p| !p.is_empty()),
        max_uses: current.max_uses,
        expires_at: current.expires_at,
        kind: kind(input.kind.as_deref())?,
        username: clip(&input.username, 200),
        policy: policy(input.policy.as_deref())?,
        commands,
    };
    let meta = loaded
        .vault
        .update(&input.id, &secret, value.as_deref().map(String::as_str), at)?;
    let detail = if value.is_some() {
        "value replaced"
    } else {
        ""
    };
    let _ = loaded
        .vault
        .audit(&audit(&meta, "edited", "", "", "", detail));
    loaded.reload(at)?;
    Ok(meta)
}

#[tauri::command(async)]
pub fn secrets_update(app: AppHandle, input: UpdateInput) -> Result<SecretMeta, String> {
    retry_keychain();
    let meta = with_loaded(&app, |loaded| update_core(loaded, input, now()))?;
    changed(&app);
    Ok(meta)
}

/// The user's answer on an approval card.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ApprovalInput {
    pub(super) secret_id: String,
    pub(super) session_id: String,
    /// "once", "chat", "deny", or "always" for a program.
    pub(super) answer: String,
    /// The card's request id, which names the action it was shown for.
    pub(super) request_id: String,
    /// Set when the card asked to hand the value to this program.
    #[serde(default)]
    pub(super) program: Option<String>,
    /// The agent call the card belongs to; a "deny" on one of its cards
    /// takes back the one-use yeses given on the others.
    #[serde(default)]
    pub(super) call_id: Option<String>,
}

pub(super) fn approve_core(loaded: &mut Loaded, input: ApprovalInput) -> Result<(), String> {
    let meta = loaded
        .vault
        .get(&input.secret_id)?
        .ok_or("The secret is no longer in the vault")?;
    let mut input = input;
    input.session_id = owning_chat(&input.session_id).to_string();
    // A card saved before approvals named their action allows nothing: say
    // so, rather than settle it as if the yes had counted. Deny still clears it.
    if ["once", "chat", "always"].contains(&input.answer.as_str())
        && Binding::from_request_id(&input.request_id).is_none()
    {
        let target = input.program.as_deref().unwrap_or_default();
        let mut entry = audit(&meta, "expired", "", "", target, STALE_CARD);
        entry.session_id = Some(input.session_id);
        let _ = loaded.vault.audit(&entry);
        return Err(EXPIRED_CARD.into());
    }
    let call = input.call_id.as_deref().filter(|id| !id.is_empty());
    if input.answer == "deny" {
        if let Some(call) = call {
            loaded.deny_call(call);
        }
    } else if loaded.call_denied(call) {
        // Another card of the same call was denied: that call is off.
        return Ok(());
    }
    if let Some(program) = input.program.clone() {
        return approve_program(loaded, meta, input, &program);
    }
    let binding = || Binding::from_request_id(&input.request_id).ok_or(STALE_CARD);
    let (outcome, detail) = match input.answer.as_str() {
        "once" => {
            let held = grant(&meta.id, &input.session_id, &binding()?.once);
            loaded.allow(false, held, false, call);
            ("approved", "once")
        }
        "chat" => {
            let held = grant(&meta.id, &input.session_id, &binding()?.chat);
            loaded.allow(false, held, true, call);
            ("approved", "for this chat")
        }
        // Takes back everything this value was allowed in the chat.
        "deny" => {
            loaded
                .grants
                .retain(|(id, chat, _)| !(id == &meta.id && chat == &input.session_id));
            loaded
                .vault
                .remove_grants("ask", &meta.id, &input.session_id)?;
            ("denied", "")
        }
        _ => return Err("answer takes once, chat or deny".into()),
    };
    let mut entry = audit(&meta, outcome, "", "", "", detail);
    entry.session_id = Some(input.session_id);
    let _ = loaded.vault.audit(&entry);
    Ok(())
}

/// The answer on a card asking to hand a value to a program it is not yet
/// listed for. "always" adds the program to the secret; shells and
/// interpreters run any script they are given, so they are only ever
/// allowed per chat.
pub(super) fn approve_program(
    loaded: &mut Loaded,
    meta: SecretMeta,
    input: ApprovalInput,
    program: &str,
) -> Result<(), String> {
    if !run::valid_program(program) {
        return Err(format!("{program} is not a program name"));
    }
    let session_id = input.session_id;
    let call = input.call_id.as_deref().filter(|id| !id.is_empty());
    let binding = || Binding::from_request_id(&input.request_id).ok_or(STALE_CARD);
    let detail = match input.answer.as_str() {
        "once" => {
            let held = grant(&meta.id, &session_id, &binding()?.once);
            loaded.allow(true, held, false, call);
            format!("{program} once")
        }
        "chat" => {
            let held = grant(&meta.id, &session_id, &binding()?.chat);
            loaded.allow(true, held, true, call);
            format!("{program} for this chat")
        }
        "always" => {
            let binding = binding()?;
            if run::interpreter(program) {
                return Err(format!(
                    "{program} runs any script it is given, so it can only be allowed once or for this chat"
                ));
            }
            if meta.commands.len() >= run::MAX_COMMANDS {
                return Err(format!(
                    "{} already has {} programs",
                    meta.name,
                    run::MAX_COMMANDS
                ));
            }
            let mut commands = meta.commands.clone();
            if !commands.iter().any(|c| c == program) {
                commands.push(program.to_string());
            }
            let secret = NewSecret {
                name: meta.name.clone(),
                label: meta.label.clone(),
                description: meta.description.clone(),
                session_id: meta.session_id.clone(),
                hosts: meta.hosts.clone(),
                allow_in: meta.allow_in.clone(),
                purpose: meta.purpose.clone(),
                max_uses: meta.max_uses,
                expires_at: meta.expires_at,
                kind: meta.kind.clone(),
                username: meta.username.clone(),
                policy: meta.policy.clone(),
                commands,
            };
            let updated = loaded.vault.update(&meta.id, &secret, None, now())?;
            for (held, _) in loaded.values.iter_mut().filter(|(m, _)| m.id == updated.id) {
                *held = updated.clone();
            }
            // This run goes ahead, and an "ask" value does not ask again
            // for this program in this chat; other chats still ask.
            loaded.allow(
                true,
                grant(&meta.id, &session_id, &binding.once),
                false,
                call,
            );
            if meta.policy == "ask" {
                loaded.allow(
                    false,
                    grant(&meta.id, &session_id, &binding.chat),
                    true,
                    call,
                );
            }
            format!("{program} always")
        }
        "deny" => {
            loaded
                .program_grants
                .retain(|(id, chat, _)| !(id == &meta.id && chat == &session_id));
            loaded
                .vault
                .remove_grants("program", &meta.id, &session_id)?;
            let mut entry = audit(&meta, "denied", "secrets.run", "", program, "");
            entry.session_id = Some(session_id);
            let _ = loaded.vault.audit(&entry);
            return Ok(());
        }
        _ => return Err("answer takes once, chat, always or deny".into()),
    };
    let mut entry = audit(&meta, "approved", "secrets.run", "", program, &detail);
    entry.session_id = Some(session_id);
    let _ = loaded.vault.audit(&entry);
    Ok(())
}

#[tauri::command(async)]
pub fn secrets_approve(app: AppHandle, input: ApprovalInput) -> Result<(), String> {
    retry_keychain();
    with_existing(&app, (), |loaded| approve_core(loaded, input))?;
    changed(&app);
    Ok(())
}

/// A hidden habit or task run ends: what the user saved on its cards in
/// the Irgat's chat stays with that chat instead of ending with the run.
#[tauri::command(async)]
pub fn secrets_keep_for_chat(
    app: AppHandle,
    run_id: String,
    chat_id: String,
) -> Result<(), String> {
    if with_existing(&app, 0, |loaded| {
        keep_core(loaded, &run_id, &chat_id, now())
    })? > 0
    {
        changed(&app);
    }
    Ok(())
}

#[tauri::command(async)]
pub fn secrets_list(app: AppHandle) -> Result<Vec<SecretMeta>, String> {
    retry_keychain();
    with_existing(&app, Vec::new(), |loaded| list_all(loaded, now()))
}

/// Every value for Settings, with the rows this key cannot open marked
/// rather than hidden, so a restored or wrong key does not look like an
/// empty vault.
pub(super) fn list_all(loaded: &mut Loaded, at: i64) -> Result<Vec<SecretMeta>, String> {
    loaded.reload(at)?;
    let mut list: Vec<SecretMeta> = loaded.values.iter().map(|(meta, _)| meta.clone()).collect();
    let mut unreadable: Vec<&String> = loaded.unreadable.iter().collect();
    unreadable.sort();
    for id in unreadable {
        if let Some(mut meta) = loaded.vault.get(id)? {
            meta.unreadable = true;
            list.push(meta);
        }
    }
    Ok(list)
}

#[tauri::command(async)]
pub fn secrets_revoke(app: AppHandle, id: String) -> Result<(), String> {
    retry_keychain();
    with_existing(&app, (), |loaded| {
        if let Some(meta) = loaded.vault.get(&id)? {
            loaded.vault.delete(&id)?;
            let _ = loaded.vault.audit(&audit(&meta, "revoked", "", "", "", ""));
        }
        loaded.reload(now())
    })?;
    changed(&app);
    Ok(())
}

#[tauri::command(async)]
pub fn secrets_audit(app: AppHandle, limit: Option<u32>) -> Result<Vec<AuditEntry>, String> {
    retry_keychain();
    let path = db_path(&app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    with_loaded(&app, |loaded| loaded.vault.audit_list(limit.unwrap_or(50)))
}
