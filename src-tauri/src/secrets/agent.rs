//! Agent-facing `secrets.*` actions: HTTP, run, login, 1Password and MCP use
//! of stored values, with the approval cards for ask-first values.

use super::*;

/// A checked `secrets.http` request, ready to go out. Uses are counted
/// before it is sent, so a value limited to one use cannot be sent twice by
/// two calls racing each other.
pub(super) struct Outgoing {
    prepared: http::Prepared,
    template: http::Template,
    chosen: Vec<SecretMeta>,
    /// The values sent, by name, kept to scrub the answer even when a value
    /// just used up its last use and left the vault. An `op://` reference
    /// among them is read from 1Password by `resolve`.
    values: HashMap<String, Zeroizing<String>>,
    method: String,
    host: String,
    max_chars: usize,
}

impl Outgoing {
    /// Reads `op://` references from 1Password. Called with the vault
    /// unlocked: 1Password may wait for the user.
    pub(super) fn resolve(&mut self) -> Result<(), String> {
        let mut values: Vec<&mut Zeroizing<String>> = self.values.values_mut().collect();
        if one_password::resolve_references(&mut values)? {
            self.prepared = http::prepare(&self.template, &self.values);
        }
        Ok(())
    }
}

/// A checked agent call: ready to go out, or valid but waiting on the user
/// for ask-first values. Refusals are errors, so nothing invalid is ever
/// put to the user for approval.
pub(super) enum Checked<T> {
    Ready(T),
    Approval {
        waiting: Vec<SecretMeta>,
        method: String,
        target: String,
        /// Set when the cards ask to hand the values to this program.
        program: Option<String>,
        /// What a yes on the cards allows.
        binding: Binding,
    },
}

pub(super) fn http_prepare(
    loaded: &mut Loaded,
    session_id: &str,
    input: &Value,
    at: i64,
) -> Result<Checked<Outgoing>, String> {
    let input: http::HttpInput =
        serde_json::from_value(input.clone()).map_err(|e| format!("secrets.http: {e}"))?;
    let template = http::template(input)?;
    let binding = Binding::http(&template);
    let method = template.method.clone();
    let host = template.target.host.clone();
    let mut chosen: Vec<SecretMeta> = Vec::new();
    let mut values: HashMap<String, Zeroizing<String>> = HashMap::new();
    for name in template.uses.keys() {
        let Some((meta, value)) = loaded.visible(session_id, name) else {
            return Err(format!(
                "{name} is not available to this chat: it was never saved, has expired, was revoked or used up. Ask for it with secrets.request."
            ));
        };
        if let Some(reason) = http::refusal(meta, &template, at) {
            let _ = loaded.vault.audit(&audit(
                meta,
                "blocked",
                "secrets.http",
                &method,
                &host,
                &reason,
            ));
            return Err(format!("Blocked: {reason}. Nothing was sent."));
        }
        chosen.push(meta.clone());
        values.insert(name.clone(), value.clone());
    }
    let names: Vec<String> = template.uses.keys().cloned().collect();
    let waiting = loaded.awaiting_approval(session_id, &names, &binding);
    if !waiting.is_empty() {
        return Ok(Checked::Approval {
            waiting,
            method,
            // Plain http is spelled out: the card must show the value
            // crosses the network unencrypted.
            target: format!(
                "{}{}{}",
                if http::is_plain(&template.url) {
                    "http://"
                } else {
                    ""
                },
                http::target_label(&template.target),
                http::path(&template.url)
            ),
            program: None,
            binding,
        });
    }
    let prepared = http::prepare(&template, &values);
    let mut spent = false;
    for meta in &chosen {
        spent |= loaded.vault.record_use(&meta.id)?;
    }
    loaded.spend_grants(session_id, &chosen, &binding);
    if spent {
        loaded.reload(at)?;
    }
    Ok(Checked::Ready(Outgoing {
        prepared,
        max_chars: template.max_chars,
        template,
        chosen,
        values,
        method,
        host,
    }))
}

pub(super) fn http_finish(
    loaded: &mut Loaded,
    outgoing: Outgoing,
    sent: Result<Value, String>,
) -> Result<Value, String> {
    let detail = match &sent {
        Ok(response) => format!(
            "HTTP {}",
            response.get("status").and_then(Value::as_u64).unwrap_or(0)
        ),
        Err(_) => "request failed".into(),
    };
    for meta in &outgoing.chosen {
        let _ = loaded.vault.audit(&audit(
            meta,
            "used",
            "secrets.http",
            &outgoing.method,
            &outgoing.host,
            &detail,
        ));
    }
    let mut plain = loaded.plain_values();
    plain.extend(outgoing.values.values().map(|value| value.as_str()));
    let scrub = |text: &str| redact::all(text, &plain);
    let mut response = sent.map_err(|error| scrub(&error))?;
    redact::json(&mut response, &scrub);
    http::clip_body(&mut response, outgoing.max_chars);
    Ok(response)
}

/// `secrets.http` in one go, the network call passed in so tests can stand
/// in a server that echoes everything back.
#[cfg(test)]
pub(super) fn http_core(
    loaded: &mut Loaded,
    session_id: &str,
    input: &Value,
    at: i64,
    send: &dyn Fn(&http::Prepared) -> Result<Value, String>,
) -> Result<Value, String> {
    let mut outgoing = match http_prepare(loaded, session_id, input, at)? {
        Checked::Ready(outgoing) => outgoing,
        Checked::Approval { waiting, .. } => {
            return Err(format!("{} waits for the user's approval", waiting[0].name))
        }
    };
    outgoing.resolve()?;
    let sent = send(&outgoing.prepared);
    http_finish(loaded, outgoing, sent)
}

/// Whether a narrow project Irgat runs this turn: it uses only the values
/// saved for its own chat, and not the user's 1Password.
fn own_values_only(app: &AppHandle, session_id: &str) -> bool {
    crate::irgat_scope::restricted_scope(app, session_id)
        .is_some_and(|scope| scope.require_tools().is_err())
}

/// The window a login is filled through. A turn without one (headless, the
/// local engine) can still fill Irgatos Chrome, which needs no window of its
/// own; the Browser panel belongs to a chat's window.
fn login_window<'a>(app: &AppHandle, window: &'a str) -> Result<&'a str, String> {
    if !window.is_empty() {
        return Ok(window);
    }
    if crate::browser_agent::chosen_surface(app) == "chrome"
        && app.get_webview_window("main").is_some()
    {
        return Ok("main");
    }
    Err("This turn has no Irgatos window, and agents use the Browser panel; choose Irgatos Chrome in Settings to sign in from here".into())
}

/// `secrets.*` for any agent turn running in Irgatos.
pub(crate) fn agent_action(
    app: &AppHandle,
    session_id: &str,
    window: &str,
    cwd: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let own_only = own_values_only(app, session_id);
    match action {
        "secrets.request" => {
            let card = request_card(session_id, input)?;
            let name = card["name"].as_str().unwrap_or_default().to_string();
            let wanted: Vec<String> =
                serde_json::from_value(card["hosts"].clone()).unwrap_or_default();
            let ready = with_existing(app, None, |loaded| {
                loaded.scope_to(session_id, own_only);
                Ok(loaded
                    .visible(session_id, &name)
                    .filter(|(meta, _)| wanted.iter().all(|h| meta.hosts.contains(h)))
                    .map(|(meta, _)| meta_for_agent(meta)))
            })?;
            if let Some(meta) = ready {
                return Ok(json!({
                    "status": "ready",
                    "secret": meta,
                    "note": "It is already saved. Use the placeholder in app secrets.http.",
                }));
            }
            emit_card(app, window, REQUEST_EVENT, &card)
                .map_err(|_| "Irgatos could not show the request")?;
            Ok(json!({
                "status": "pending",
                "placeholder": format!("{{{{secret:{name}}}}}"),
                "note": "The user sees a masked input card in this chat. End your turn now and do not ask them to paste the value in chat. When they save it Irgatos continues your request; then use the placeholder in app secrets.http. You will never see the value.",
            }))
        }
        "secrets.list" => {
            let mut listed = with_existing(app, list_core_empty(), |loaded| {
                loaded.scope_to(session_id, own_only);
                Ok(list_scoped(loaded, session_id, own_only))
            })?;
            if !own_only && one_password::installed() {
                listed["onePassword"] = json!({
                    "available": true,
                    "note": "The user's 1Password logins can be filled too: open the site's sign-in page, then secrets.login {\"onePassword\":true}. 1Password asks the user to allow it; you never see the values. A one-time code saved in the item is filled too, on the page that asks for it.",
                });
            }
            Ok(listed)
        }
        "secrets.http" => {
            let checked = with_existing(app, None, |loaded| {
                loaded.scope_to(session_id, own_only);
                http_prepare(loaded, session_id, input, now()).map(Some)
            })?
            .ok_or("No secrets are saved. Ask for one with secrets.request first.")?;
            let mut outgoing = match checked {
                Checked::Ready(outgoing) => outgoing,
                Checked::Approval {
                    waiting,
                    method,
                    target,
                    binding,
                    ..
                } => {
                    return ask_approval(
                        app,
                        session_id,
                        window,
                        &waiting,
                        "secrets.http",
                        &method,
                        &target,
                        None,
                        &binding,
                    )
                }
            };
            // The vault stays unlocked while 1Password is read and the
            // request is out, so saving chats and other calls do not wait
            // on the user or a slow server.
            let sent = outgoing
                .resolve()
                .and_then(|()| http::send(&outgoing.prepared));
            let response = with_loaded(app, |loaded| http_finish(loaded, outgoing, sent));
            changed(app);
            response
        }
        "secrets.run" => {
            let template = run::template(
                serde_json::from_value(input.clone()).map_err(|e| format!("secrets.run: {e}"))?,
            )?;
            // A relative PATH entry such as "." would find a file in the
            // agent's folder; only an absolute, real program counts.
            let program = crate::harness::resolve_gui_binary(&template.program)
                .filter(|path| path.is_absolute())
                .and_then(|path| std::fs::canonicalize(path).ok())
                .ok_or_else(|| {
                    format!(
                        "{} is not installed, or not on your terminal's PATH",
                        template.program
                    )
                })?;
            let checked = with_existing(app, None, |loaded| {
                loaded.scope_to(session_id, own_only);
                run_prepare(loaded, session_id, &program, template, now()).map(Some)
            })?
            .ok_or("No secrets are saved. Ask for one with secrets.request first.")?;
            let mut outgoing = match checked {
                Checked::Ready(running) => running,
                Checked::Approval {
                    waiting,
                    method,
                    target,
                    program,
                    binding,
                } => {
                    return ask_approval(
                        app,
                        session_id,
                        window,
                        &waiting,
                        "secrets.run",
                        &method,
                        &target,
                        program.as_deref(),
                        &binding,
                    )
                }
            };
            let finished = outgoing.resolve().and_then(|()| {
                run::run(
                    &program,
                    &outgoing.template,
                    &outgoing.env,
                    outgoing.stdin.as_ref(),
                    Path::new(cwd),
                )
            });
            let response = with_loaded(app, |loaded| run_finish(loaded, outgoing, finished));
            changed(app);
            response
        }
        "secrets.login" => {
            let input: LoginInput =
                serde_json::from_value(input.clone()).map_err(|e| format!("secrets.login: {e}"))?;
            let window = login_window(app, window)?;
            let url = crate::browser_agent::page_url(app, window, false)?;
            let target = page_target(&url)?;
            if let Some(choice) = &input.one_password {
                if own_only {
                    return Err("This Irgat may only use secrets saved for its own chat, not the user's 1Password. Ask the user to sign in themselves, or to give this Irgat tools access.".into());
                }
                let choice = match choice {
                    Value::Bool(true) => None,
                    Value::String(text) if !text.trim().is_empty() => Some(text.as_str()),
                    _ => {
                        return Err("onePassword is true, or a 1Password item's title or id".into())
                    }
                };
                let submit = input.submit.unwrap_or(true);
                return one_password_login(app, window, &target, choice, submit, false);
            }
            let name = input
                .name
                .clone()
                .filter(|n| !n.trim().is_empty())
                .ok_or("secrets.login takes the vault login's \"name\", or \"onePassword\":true for the user's 1Password login for this page")?;
            let checked = with_existing(app, None, |loaded| {
                loaded.scope_to(session_id, own_only);
                login_prepare(
                    loaded,
                    session_id,
                    &name,
                    &target,
                    input.purpose.as_deref(),
                    now(),
                )
                .map(Some)
            })?
            .ok_or("No secrets are saved. The user can add a login in Settings > Vault.")?;
            let mut login = match checked {
                Checked::Ready(login) => login,
                Checked::Approval {
                    waiting,
                    target,
                    binding,
                    ..
                } => {
                    return ask_approval(
                        app,
                        session_id,
                        window,
                        &waiting,
                        "secrets.login",
                        "",
                        &target,
                        None,
                        &binding,
                    )
                }
            };
            let filled =
                one_password::resolve_references(&mut [&mut login.password]).and_then(|_| {
                    crate::browser_agent::fill_login(
                        app,
                        window,
                        crate::browser_agent::LoginFill {
                            username: &login.meta.username,
                            password: &login.password,
                            code: None,
                            hosts: &login.meta.hosts,
                            submit: input.submit.unwrap_or(true),
                            panel: false,
                        },
                    )
                });
            let response = with_loaded(app, |loaded| {
                let detail = match &filled {
                    Ok(result) => result
                        .get("filled")
                        .and_then(Value::as_array)
                        .map(|f| {
                            format!(
                                "filled {}",
                                f.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(" and ")
                            )
                        })
                        .unwrap_or_else(|| "filled".into()),
                    Err(_) => "not filled".into(),
                };
                let _ = loaded.vault.audit(&audit(
                    &login.meta,
                    "used",
                    "secrets.login",
                    "",
                    &target.host,
                    &detail,
                ));
                let mut plain = loaded.plain_values();
                plain.push(login.password.as_str());
                let scrub = |text: &str| redact::all(text, &plain);
                let mut result = filled.map_err(|error| scrub(&error))?;
                redact::json(&mut result, &scrub);
                Ok(result)
            });
            changed(app);
            response
        }
        _ => Err(format!("Unknown action {action}")),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct LoginInput {
    #[serde(default)]
    name: Option<String>,
    /// true for the 1Password login whose sites include the page, or an
    /// item's title or id.
    #[serde(default)]
    one_password: Option<Value>,
    #[serde(default)]
    submit: Option<bool>,
    #[serde(default)]
    purpose: Option<String>,
}

/// `secrets.login` from the user's 1Password. 1Password asks the user to
/// allow access; the values go into the page and are scrubbed from the reply.
pub(super) fn one_password_login(
    app: &AppHandle,
    window: &str,
    target: &http::Target,
    choice: Option<&str>,
    submit: bool,
    panel: bool,
) -> Result<Value, String> {
    let login = one_password::login(choice, target)?;
    let filled = crate::browser_agent::fill_login(
        app,
        window,
        crate::browser_agent::LoginFill {
            username: &login.username,
            password: &login.password,
            code: login.code.as_ref().map(|code| code.as_str()),
            hosts: &login.item.hosts,
            submit,
            panel,
        },
    );
    let entry = AuditEntry {
        at: now(),
        secret_id: format!("1password:{}", login.item.id),
        name: "1PASSWORD".into(),
        session_id: None,
        outcome: if filled.is_ok() { "used" } else { "blocked" }.into(),
        action: "secrets.login".into(),
        method: String::new(),
        host: target.host.clone(),
        detail: clip(
            &format!(
                "1Password \"{}\" ({}){}",
                login.item.title,
                login.item.vault,
                if filled.is_ok() { "" } else { ": not filled" }
            ),
            200,
        ),
    };
    if let Err(error) = db_path(app).and_then(|path| vault::audit_file(&path, &entry)) {
        eprintln!("secrets: could not log a 1Password login: {error}");
    }
    let secret_values = scrub_values(app);
    let mut plain: Vec<&str> = secret_values.iter().map(|v| v.as_str()).collect();
    plain.push(login.password.as_str());
    if let Some(code) = &login.code {
        plain.push(code.as_str());
    }
    let scrub = |text: &str| redact::all(text, &plain);
    let mut result = filled.map_err(|error| scrub(&error))?;
    redact::json(&mut result, &scrub);
    if let Value::Object(map) = &mut result {
        map.insert(
            "onePassword".into(),
            json!({
                "item": login.item.title,
                "vault": login.item.vault,
                "hasOneTimeCode": login.code.is_some(),
            }),
        );
    }
    Ok(result)
}

/// The Browser panel's own "Fill from 1Password" button: the user's login
/// for the page they are on, their one-time code included. Several fitting
/// logins come back as `choices` (titles only) for them to pick from.
#[tauri::command]
pub async fn browser_fill_one_password(
    app: AppHandle,
    window: tauri::WebviewWindow,
    item: Option<String>,
    submit: Option<bool>,
) -> Result<Value, String> {
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let url = crate::browser_agent::page_url(&app, &label, true)?;
        let target = page_target(&url)?;
        let id = match item.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => id.to_string(),
            None => {
                let found = one_password::candidates(&target)?;
                match found.len() {
                    0 => {
                        return Err(format!(
                            "No 1Password login is saved for {}. Add this site to the login's websites in 1Password.",
                            target.host
                        ))
                    }
                    1 => found[0].id.clone(),
                    _ => {
                        let choices: Vec<Value> = found
                            .iter()
                            .map(|item| json!({"id": item.id, "title": item.title, "vault": item.vault}))
                            .collect();
                        return Ok(json!({ "choices": choices }));
                    }
                }
            }
        };
        one_password_login(&app, &label, &target, Some(&id), submit.unwrap_or(true), true)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The Browser page a login would go to, as a host to check.
/// The value of a Vault key for a shared MCP server at `url`, which Irgatos
/// sends upstream itself; agents only talk to the local bridge. Only a key
/// saved for every chat, free to use, without a use limit and bound to the
/// server's host qualifies: the shared server has no chat to ask in.
pub(crate) fn mcp_value(
    app: &AppHandle,
    secret_id: &str,
    url: &str,
) -> Result<Zeroizing<String>, String> {
    let parsed = url::Url::parse(url).map_err(|_| "Invalid MCP server URL")?;
    if parsed.scheme() != "https" {
        return Err("Vault keys are sent to HTTPS servers only".into());
    }
    let target = http::Target {
        host: parsed.host_str().unwrap_or_default().to_ascii_lowercase(),
        port: parsed.port(),
    };
    with_loaded(app, |loaded| {
        let (meta, value) = loaded
            .values
            .iter()
            .find(|(meta, _)| meta.id == secret_id)
            .ok_or("The Vault key for this MCP server is gone")?;
        mcp_refusal(meta, &target).map_or(Ok(value.clone()), Err)
    })
}

pub(super) fn mcp_refusal(meta: &SecretMeta, target: &http::Target) -> Option<String> {
    if !meta.persistent() || meta.kind != "key" {
        return Some(format!("{} is not a key saved in the Vault", meta.name));
    }
    if meta.policy != "free" {
        return Some(format!(
            "{} asks before each use; set it to free in the Vault to share it with agents",
            meta.name
        ));
    }
    if meta.max_uses.is_some() {
        return Some(format!(
            "{} has a use limit; shared servers need one without",
            meta.name
        ));
    }
    if !meta.allow_in.iter().any(|place| place == "header") {
        return Some(format!("{} is not allowed in request headers", meta.name));
    }
    if !http::host_allowed(target, &meta.hosts) {
        return Some(format!(
            "{} is only for {}; add {} to its hosts in the Vault",
            meta.name,
            meta.hosts.join(", "),
            target.host
        ));
    }
    None
}

pub(super) fn page_target(url: &str) -> Result<http::Target, String> {
    let url = url::Url::parse(url).map_err(|_| "The Browser has no page open")?;
    if url.scheme() != "https" {
        return Err(format!(
            "Logins are filled on HTTPS pages only; this page is {}",
            url.scheme()
        ));
    }
    Ok(http::Target {
        host: url.host_str().unwrap_or_default().to_ascii_lowercase(),
        port: url.port(),
    })
}

pub(super) struct Login {
    pub(super) meta: SecretMeta,
    pub(super) password: Zeroizing<String>,
}

pub(super) fn login_prepare(
    loaded: &mut Loaded,
    session_id: &str,
    name: &str,
    target: &http::Target,
    purpose: Option<&str>,
    at: i64,
) -> Result<Checked<Login>, String> {
    let Some((meta, value)) = loaded.visible(session_id, name) else {
        return Err(format!(
            "{name} is not in the vault. The user can add it as a login in Settings > Vault."
        ));
    };
    let (meta, password) = (meta.clone(), value.clone());
    let refusal = if meta.kind != "login" {
        Some(format!("{name} is an API key, not a login"))
    } else if !meta.usable_at(at) {
        Some(format!("{name} has expired or been used up"))
    } else if !http::host_allowed(target, &meta.hosts) {
        Some(format!(
            "{name} is for {}; the Browser is on {}",
            meta.hosts.join(", "),
            target.host
        ))
    } else {
        meta.purpose.as_ref().and_then(|wanted| {
            (!purpose.is_some_and(|p| p.eq_ignore_ascii_case(wanted))).then(|| {
                format!("{name} may only be used for \"{wanted}\"; pass \"purpose\":\"{wanted}\"")
            })
        })
    };
    if let Some(reason) = refusal {
        let _ = loaded.vault.audit(&audit(
            &meta,
            "blocked",
            "secrets.login",
            "",
            &target.host,
            &reason,
        ));
        return Err(format!("Blocked: {reason}. Nothing was filled."));
    }
    let binding = Binding::login(target);
    let waiting = loaded.awaiting_approval(session_id, &[name.to_string()], &binding);
    if !waiting.is_empty() {
        return Ok(Checked::Approval {
            waiting,
            method: String::new(),
            target: target.host.clone(),
            program: None,
            binding,
        });
    }
    if loaded.vault.record_use(&meta.id)? {
        loaded.reload(at)?;
    }
    loaded.spend_grants(session_id, std::slice::from_ref(&meta), &binding);
    Ok(Checked::Ready(Login { meta, password }))
}

/// A checked `secrets.run`, uses counted, ready to start.
pub(super) struct Running {
    pub(super) template: run::Template,
    chosen: Vec<SecretMeta>,
    /// Each value by name, kept to fill `env` again once `op://`
    /// references are read, and to scrub the output.
    values: HashMap<String, Zeroizing<String>>,
    pub(super) env: Vec<(String, Zeroizing<String>)>,
    pub(super) stdin: Option<Zeroizing<String>>,
}

impl Running {
    fn fill(&mut self) -> Result<(), String> {
        let value = |name: &str| self.values.get(name).cloned();
        let mut env = Vec::new();
        for (var, text) in &self.template.env {
            env.push((var.clone(), run::fill(text, &value)?));
        }
        let stdin = self
            .template
            .stdin
            .as_deref()
            .map(|name| value(name).ok_or_else(|| format!("{name} left the vault")))
            .transpose()?;
        self.env = env;
        self.stdin = stdin;
        Ok(())
    }

    /// Reads `op://` references from 1Password, with the vault unlocked.
    pub(super) fn resolve(&mut self) -> Result<(), String> {
        let mut values: Vec<&mut Zeroizing<String>> = self.values.values_mut().collect();
        if one_password::resolve_references(&mut values)? {
            self.fill()?;
        }
        Ok(())
    }
}

/// `program_path` is the resolved program that will run, which a card's
/// approval is bound to along with the arguments.
pub(super) fn run_prepare(
    loaded: &mut Loaded,
    session_id: &str,
    program_path: &Path,
    template: run::Template,
    at: i64,
) -> Result<Checked<Running>, String> {
    let program = template.program.clone();
    let binding = Binding::run(program_path, &template);
    let mut chosen: Vec<SecretMeta> = Vec::new();
    let mut unlisted: Vec<SecretMeta> = Vec::new();
    for name in run::secret_names(&template) {
        let Some((meta, _)) = loaded.visible(session_id, &name) else {
            return Err(format!(
                "{name} is not available to this chat: it was never saved, has expired, was revoked or used up."
            ));
        };
        if let Some(reason) = run::refusal(meta, &template, at) {
            let _ = loaded.vault.audit(&audit(
                meta,
                "blocked",
                "secrets.run",
                "",
                &program,
                &reason,
            ));
            return Err(format!("Blocked: {reason}. Nothing was run."));
        }
        let allowed = run::program_allowed(meta, &program)
            || granted(&loaded.program_grants, &meta.id, session_id, &binding);
        if !allowed && !unlisted.iter().any(|m| m.id == meta.id) {
            unlisted.push(meta.clone());
        }
        if !chosen.iter().any(|m| m.id == meta.id) {
            chosen.push(meta.clone());
        }
    }
    // A program the user has not listed for a value: ask them, rather than
    // send them to Settings. Their answer covers the "ask" approval too.
    if !unlisted.is_empty() {
        return Ok(Checked::Approval {
            waiting: unlisted,
            method: "+program".into(),
            target: run::command_line(&template),
            program: Some(program),
            binding,
        });
    }
    let names = run::secret_names(&template);
    let waiting: Vec<SecretMeta> = loaded
        .awaiting_approval(session_id, &names, &binding)
        .into_iter()
        // A program grant from a card already carries the user's yes.
        .filter(|meta| !granted(&loaded.program_grants, &meta.id, session_id, &binding))
        .collect();
    if !waiting.is_empty() {
        return Ok(Checked::Approval {
            waiting,
            method: String::new(),
            target: run::command_line(&template),
            program: None,
            binding,
        });
    }
    let mut values = HashMap::new();
    for name in &names {
        let (_, value) = loaded
            .visible(session_id, name)
            .ok_or_else(|| format!("{name} left the vault"))?;
        values.insert(name.clone(), value.clone());
    }
    let mut running = Running {
        template,
        chosen: Vec::new(),
        values,
        env: Vec::new(),
        stdin: None,
    };
    running.fill()?;
    let mut spent = false;
    for meta in &chosen {
        spent |= loaded.vault.record_use(&meta.id)?;
    }
    loaded.spend_grants(session_id, &chosen, &binding);
    for meta in &chosen {
        loaded
            .program_grants
            .remove(&grant(&meta.id, session_id, &binding.once));
    }
    if spent {
        loaded.reload(at)?;
    }
    running.chosen = chosen;
    Ok(Checked::Ready(running))
}

pub(super) fn run_finish(
    loaded: &mut Loaded,
    running: Running,
    finished: Result<run::Finished, String>,
) -> Result<Value, String> {
    let detail = match &finished {
        Ok(done) if done.timed_out => "timed out".to_string(),
        Ok(done) => format!("exit {}", done.code.map_or("?".into(), |c| c.to_string())),
        Err(_) => "did not start".into(),
    };
    for meta in &running.chosen {
        let _ = loaded.vault.audit(&audit(
            meta,
            "used",
            "secrets.run",
            "",
            &running.template.program,
            &detail,
        ));
    }
    let mut plain = loaded.plain_values();
    plain.extend(running.env.iter().map(|(_, value)| value.as_str()));
    plain.extend(running.stdin.iter().map(|value| value.as_str()));
    plain.extend(running.values.values().map(|value| value.as_str()));
    let scrub = |text: &str| redact::all(text, &plain);
    // Scrubbed whole, before clipping, so a value cut at the edge cannot
    // slip through as a fragment.
    let mut finished = finished.map_err(|error| scrub(&error))?;
    finished.stdout = scrub(&finished.stdout);
    finished.stderr = scrub(&finished.stderr);
    let mut report = run::report(&running.template, &finished);
    redact::json(&mut report, &scrub);
    Ok(report)
}

/// Puts an approval card in the chat for each value waiting on the user and
/// tells the agent to end its turn; Irgatos continues it once answered.
#[allow(clippy::too_many_arguments)]
pub(super) fn ask_approval(
    app: &AppHandle,
    session_id: &str,
    window: &str,
    waiting: &[SecretMeta],
    action: &str,
    method: &str,
    target: &str,
    program: Option<&str>,
    binding: &Binding,
) -> Result<Value, String> {
    // The cards of one call settle together: the agent hears once, after
    // the last is answered.
    let call_id = uuid::Uuid::new_v4().simple().to_string();
    for meta in waiting {
        let mut card = approval_card(session_id, meta, action, method, target, binding);
        card["callId"] = json!(call_id);
        if let Some(program) = program {
            card["program"] = json!(program);
            card["interpreter"] = json!(run::interpreter(program));
        }
        emit_card(app, window, APPROVAL_EVENT, &card)
            .map_err(|_| "Irgatos could not show the approval")?;
    }
    let names: Vec<&str> = waiting.iter().map(|meta| meta.name.as_str()).collect();
    if let Some(program) = program {
        return Ok(json!({
            "status": "approval_pending",
            "secrets": names,
            "note": format!("{program} is not yet allowed for {}. The user sees a card asking whether to allow it (once, for this chat, or always). End your turn; Irgatos continues you once they answer, and then you retry the same call. Nothing was run.", names.join(", ")),
        }));
    }
    Ok(json!({
        "status": "approval_pending",
        "secrets": names,
        "note": "The user approves each use of these in this chat. They see an approval card now. End your turn; Irgatos continues you once they answer, and then you retry the same call. Nothing was sent.",
    }))
}

/// What an approval card shows: the secret, the action and where it goes.
pub(super) fn approval_card(
    session_id: &str,
    meta: &SecretMeta,
    action: &str,
    method: &str,
    target: &str,
    binding: &Binding,
) -> Value {
    json!({
        "sessionId": session_id,
        "requestId": binding.request_id(),
        "secretId": meta.id,
        "name": meta.name,
        "label": meta.label,
        "kind": meta.kind,
        "action": action,
        "method": method,
        "target": clip(target, 600),
        "chatScope": binding.scope,
    })
}

pub(super) fn list_core_empty() -> Value {
    json!({"secrets": [], "note": "No secrets are saved. Ask for one with secrets.request."})
}
