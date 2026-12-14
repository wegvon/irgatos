use super::*;

/// "Allow all in this chat" from the phone or the web: allow this request and
/// give the chat full access. Only the answered request is allowed here; when
/// the mode switches live, the provider settles its other waiting requests
/// itself, except messages to other people.
fn allow_all(
    engine: &mut dyn EngineRpc,
    mut snapshot: Value,
    run_id: Value,
    request_id: u64,
) -> Result<Value, String> {
    let session_id = snapshot
        .pointer("/session/id")
        .cloned()
        .ok_or("Invalid session")?;
    command(
        engine,
        json!({"type":"approve","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":run_id,"requestId":request_id,"decision":"allow"}),
    )?;
    let running = snapshot.get("status").and_then(Value::as_str) == Some("running");
    if let Some(session) = snapshot.get_mut("session").and_then(Value::as_object_mut) {
        session.insert("runtimeMode".into(), json!("full-access"));
    }
    // The host switches a running Claude, Antigravity or Mistral Vibe live;
    // other providers refuse mid-turn. The allow above still stands, and the
    // reply says the chat kept its mode so the client can tell the user.
    match configure_session(engine, &snapshot) {
        Ok(_) => Ok(json!({"decided":"allow","mode":"full-access"})),
        // An error, so every client's existing error toast shows it rather
        // than a "won't ask again" confirmation that would not be true.
        Err(_) if running => {
            Err("This request is allowed, but this agent cannot switch to full access mid-turn. It may ask again; switch the chat to full access when the turn ends.".into())
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn engine_action(
    engine: &mut dyn EngineRpc,
    action: &str,
    input: Value,
) -> Result<Value, String> {
    match action {
        "overview" => engine_overview(engine),
        "session" => {
            let id = session_id(&input)?;
            let limit = input
                .get("limit")
                .and_then(|limit| {
                    limit
                        .as_u64()
                        .or_else(|| limit.as_str()?.parse::<u64>().ok())
                })
                .filter(|&limit| limit > 0)
                .map(|limit| limit.min(2_000) as usize)
                .unwrap_or(80);
            Ok(session_view(&session_snapshot(engine, &id)?, limit))
        }
        "models" => {
            let catalog = catalog(engine, None)?;
            Ok(json!({"harnesses": catalog_models(&catalog)}))
        }
        "projects" => {
            let catalog = catalog(engine, None)?;
            let harnesses = catalog_models(&catalog);
            let choice = |harness: &Value| {
                json!({
                    "harness": harness["harness"],
                    "title": harness["title"],
                    "model": harness["models"].as_array().and_then(|models| models.first()).and_then(|model| model["id"].as_str()).unwrap_or_default(),
                    "modelName": harness["models"].as_array().and_then(|models| models.first()).and_then(|model| model["name"].as_str()).unwrap_or_default(),
                })
            };
            let first = harnesses.first().map(choice).unwrap_or(
                json!({"harness":"claude","title":"Claude Code","model":"","modelName":""}),
            );
            let mut rows = vec![json!({"path":"","label":"Chat","choice":first})];
            for project in projects(engine)?.into_iter().take(200) {
                rows.push(json!({
                    "path": project.get("cwd").and_then(Value::as_str).unwrap_or_default(),
                    "label": project.get("name").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| project_name(project.get("cwd").and_then(Value::as_str).unwrap_or_default())),
                    "choice": first,
                }));
            }
            Ok(
                json!({"projects":rows,"mode":"supervised","harnesses":harnesses.iter().map(choice).collect::<Vec<_>>()}),
            )
        }
        "newChat" => {
            let prompt = input
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let attachments = engine.attachments(&input)?;
            if prompt.is_empty() && attachments.is_empty() {
                return Err("Write what the chat should do.".into());
            }
            let cwd = input.get("cwd").and_then(Value::as_str).unwrap_or_default();
            let listed = projects(engine)?;
            let project = if cwd.is_empty() {
                let free = engine.free_chat_dir()?;
                match listed
                    .iter()
                    .find(|project| project.get("cwd").and_then(Value::as_str) == Some(&free))
                {
                    Some(project) => project.clone(),
                    None => engine.call("projects.open", json!({"cwd":free}))?,
                }
            } else {
                listed
                    .iter()
                    .find(|project| project.get("cwd").and_then(Value::as_str) == Some(cwd))
                    .cloned()
                    .ok_or("Pick one of your projects.")?
            };
            let project_id = project
                .get("id")
                .and_then(Value::as_str)
                .ok_or("Invalid project")?;
            let catalog = catalog(engine, Some(project_id))?;
            let harnesses = catalog_models(&catalog);
            let asked = input
                .get("harness")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let selected = if asked.is_empty() {
                harnesses.first()
            } else {
                harnesses
                    .iter()
                    .find(|entry| entry["harness"].as_str() == Some(asked))
            }
            .ok_or("That provider is not available on your Mac.")?;
            let model = input
                .get("model")
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    selected["models"]
                        .as_array()
                        .and_then(|models| models.first())
                        .and_then(|model| model["id"].as_str())
                        .map(str::to_string)
                })
                .ok_or("No model is available for this provider.")?;
            if selected["models"]
                .as_array()
                .is_some_and(|models| !models.is_empty())
                && !selected["models"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| entry["id"].as_str() == Some(&model))
            {
                return Err("That model is not available on your Mac.".into());
            }
            let mode = input
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("supervised");
            let harness = selected["harness"].as_str().unwrap_or_default();
            let mut model_settings = json!({});
            if let Some(effort) = input
                .get("effort")
                .and_then(Value::as_str)
                .filter(|effort| !effort.is_empty())
            {
                let setting = current_model(&catalog, harness, &model)
                    .and_then(effort_setting)
                    .ok_or("This model has no effort levels to choose from.")?;
                let id = setting
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let valid = setting
                    .get("options")
                    .and_then(Value::as_array)
                    .is_some_and(|options| {
                        options.iter().any(|option| {
                            option.get("value").and_then(Value::as_str) == Some(effort)
                        })
                    });
                if !valid {
                    return Err("This model has no such effort level.".into());
                }
                model_settings[id] = json!(effort);
            }
            let project_cwd = project
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mut execution_cwd = project_cwd.to_string();
            let mut worktree_cwd = None;
            let mut auto_branch = None;
            let workspace = input
                .get("worktree")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !workspace.is_empty() && workspace != "current" {
                let branches = engine.call(
                    "git.branches",
                    json!({"projectId":project_id,"cwd":project_cwd}),
                )?;
                let current = branches
                    .get("current")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let base = match workspace {
                    "auto" => current,
                    "HEAD" => "HEAD",
                    named => named,
                };
                // Automatic isolation is a no-op for a non-git project. Every
                // explicit worktree request still goes through host validation.
                if workspace != "auto" || !base.is_empty() {
                    let branch =
                        format!("irgat/{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                    let tree = engine.call(
                        "git.worktreeCreate",
                        json!({"projectId":project_id,"cwd":project_cwd,"branch":branch,"base":base,"existing":false}),
                    )?;
                    execution_cwd = tree
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or("Invalid worktree")?
                        .to_string();
                    worktree_cwd = Some(execution_cwd.clone());
                    auto_branch = tree.get("branch").cloned();
                }
            }
            let mut create = json!({
                "type":"create","commandId":uuid::Uuid::new_v4().to_string(),"projectId":project_id,
                "harness":selected["harness"],"model":model,"modelSettings":model_settings,"runtimeMode":mode,
            });
            if let Some(cwd) = worktree_cwd {
                create["worktreeCwd"] = json!(cwd);
            }
            if let Some(branch) = auto_branch {
                create["autoWorktreeBranch"] = branch;
            }
            let created = command(engine, create)?;
            let session_id = created
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or("Invalid create receipt")?;
            let command_id = uuid::Uuid::new_v4().to_string();
            let mut send = json!({
                "type":"send","commandId":command_id,"sessionId":session_id,"text":prompt,
                "attachments":attachments,"cwd":execution_cwd,
                "appAccess":input.get("appAccess").and_then(Value::as_bool).unwrap_or(false),
            });
            if input.get("plan").and_then(Value::as_bool) == Some(true) {
                send["intent"] = json!("plan");
            }
            command(engine, send)?;
            Ok(json!({"sessionId":session_id,"commandId":command_id}))
        }
        "send" => {
            let session_id = session_id(&input)?;
            let message = input
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let attachments = engine.attachments(&input)?;
            if message.is_empty() && attachments.is_empty() {
                return Err("Write a message first.".into());
            }
            let snapshot = session_snapshot(engine, &session_id)?;
            let running = snapshot.get("status").and_then(Value::as_str) == Some("running");
            let plan = input.get("plan").and_then(Value::as_bool) == Some(true);
            let command_id = uuid::Uuid::new_v4().to_string();
            let mut call = json!({
                "type":if running && !plan { "steer" } else if running { "queue" } else { "send" },
                "commandId":command_id,"sessionId":session_id,"text":message,"attachments":attachments,
                "cwd":snapshot.pointer("/session/cwd").and_then(Value::as_str).unwrap_or_default(),
                "appAccess":input.get("appAccess").and_then(Value::as_bool).unwrap_or(false),
            });
            if running && !plan {
                call["runId"] = snapshot
                    .get("runId")
                    .cloned()
                    .ok_or("This turn is not ready for a message.")?;
            }
            if plan {
                call["intent"] = json!("plan");
            }
            command(engine, call)?;
            Ok(json!({"sent":true,"commandId":command_id}))
        }
        "approval" | "answer" => {
            let session_id = session_id(&input)?;
            let snapshot = session_snapshot(engine, &session_id)?;
            let run_id = snapshot
                .get("runId")
                .cloned()
                .ok_or("This request belongs to a finished turn.")?;
            let request_id = input
                .get("requestId")
                .and_then(Value::as_u64)
                .ok_or("Invalid request ID")?;
            if action == "approval" {
                let decision = input
                    .get("decision")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if decision == "allowAll" {
                    return allow_all(engine, snapshot, run_id, request_id);
                }
                if !matches!(decision, "allow" | "deny") {
                    return Err("Decision must be allow or deny".into());
                }
                command(
                    engine,
                    json!({"type":"approve","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":run_id,"requestId":request_id,"decision":decision}),
                )?;
                Ok(json!({"decided":decision}))
            } else {
                let reply = if input.get("skip").and_then(Value::as_bool) == Some(true) {
                    json!({"kind":"skipped"})
                } else {
                    let answers = input.get("answers").cloned().unwrap_or(json!({}));
                    let custom = input.get("custom").cloned().unwrap_or(json!({}));
                    if answers.as_object().is_none_or(serde_json::Map::is_empty)
                        && custom.as_object().is_none_or(serde_json::Map::is_empty)
                    {
                        return Err("Answer the question or skip it.".into());
                    }
                    json!({"kind":"answered","answers":answers,"custom":custom})
                };
                let kind = reply["kind"].as_str().unwrap_or("answered").to_string();
                command(
                    engine,
                    json!({"type":"answer","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":run_id,"requestId":request_id,"reply":reply}),
                )?;
                Ok(json!({"answered":kind}))
            }
        }
        "stop" => {
            let session_id = session_id(&input)?;
            let snapshot = session_snapshot(engine, &session_id)?;
            let running = snapshot.get("status").and_then(Value::as_str) == Some("running");
            if running {
                command(
                    engine,
                    json!({"type":"cancel","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,"runId":snapshot.get("runId").cloned().ok_or("Missing run ID")?}),
                )?;
            }
            Ok(json!({"stopped":running}))
        }
        "setModel" | "setEffort" | "setMode" => {
            let session_id = session_id(&input)?;
            let mut snapshot = session_snapshot(engine, &session_id)?;
            let project_id = snapshot
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let session = snapshot
                .get_mut("session")
                .and_then(Value::as_object_mut)
                .ok_or("Invalid session")?;
            if action == "setMode" {
                let mode = input
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !matches!(
                    mode,
                    "supervised" | "auto-accept-edits" | "auto" | "full-access"
                ) {
                    return Err("Pick one of the access modes.".into());
                }
                session.insert("runtimeMode".into(), json!(mode));
            } else {
                let catalog = catalog(engine, Some(&project_id))?;
                let harness = session
                    .get("harness")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if action == "setModel" {
                    let asked_harness = input
                        .get("harness")
                        .and_then(Value::as_str)
                        .unwrap_or(&harness);
                    if asked_harness != harness {
                        return Err("A local engine chat keeps its provider.".into());
                    }
                    let model = text(&input, "model")?;
                    let found = current_model(&catalog, &harness, &model).cloned();
                    if catalog
                        .get("models")
                        .and_then(|models| models.get(&harness))
                        .and_then(Value::as_array)
                        .is_some_and(|models| !models.is_empty())
                        && found.is_none()
                    {
                        return Err("That model is not available on your Mac.".into());
                    }
                    session.insert("model".into(), json!(model));
                    if let Some(effort) = input.get("effort").and_then(Value::as_str) {
                        let setting = found
                            .as_ref()
                            .and_then(effort_setting)
                            .ok_or("This model has no effort levels to choose from.")?;
                        let id = setting
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let valid = setting
                            .get("options")
                            .and_then(Value::as_array)
                            .is_some_and(|options| {
                                options.iter().any(|option| {
                                    option.get("value").and_then(Value::as_str) == Some(effort)
                                })
                            });
                        if !valid {
                            return Err("This model has no such effort level.".into());
                        }
                        session
                            .entry("modelSettings")
                            .or_insert(json!({}))
                            .as_object_mut()
                            .unwrap()
                            .insert(id.into(), json!(effort));
                    }
                } else {
                    let value = text(&input, "value")?;
                    let model = session
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let setting = current_model(&catalog, &harness, model)
                        .and_then(effort_setting)
                        .ok_or("This model has no effort levels to choose from.")?;
                    let id = setting
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let valid = setting
                        .get("options")
                        .and_then(Value::as_array)
                        .is_some_and(|options| {
                            options.iter().any(|option| {
                                option.get("value").and_then(Value::as_str) == Some(&value)
                            })
                        });
                    if !valid {
                        return Err("This model has no such effort level.".into());
                    }
                    session
                        .entry("modelSettings")
                        .or_insert(json!({}))
                        .as_object_mut()
                        .unwrap()
                        .insert(id.into(), json!(value));
                }
            }
            configure_session(engine, &snapshot)?;
            Ok(match action {
                "setMode" => json!({"mode":input.get("mode")}),
                "setEffort" => json!({"effort":input.get("value")}),
                _ => json!({"model":input.get("model"),"effort":input.get("effort")}),
            })
        }
        "forkChat" => {
            let session_id = session_id(&input)?;
            let mut fork = json!({
                "type":"fork","commandId":uuid::Uuid::new_v4().to_string(),"sessionId":session_id,
            });
            if let Some(block_id) = input.get("blockId").and_then(Value::as_str) {
                fork["throughBlockId"] = json!(block_id);
            }
            let receipt = command(engine, fork)?;
            Ok(json!({"sessionId":receipt["sessionId"]}))
        }
        "renameChat" | "deleteChat" => {
            let session_id = session_id(&input)?;
            let snapshot = session_snapshot(engine, &session_id)?;
            let project_id = snapshot
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or("Invalid project")?;
            if action == "renameChat" {
                let title = text(&input, "title")?.trim().to_string();
                if title.is_empty() {
                    return Err("Give the chat a name.".into());
                }
                engine.call(
                    "sessions.update",
                    json!({"sessionId":session_id,"projectId":project_id,"title":title}),
                )?;
                Ok(json!({"renamed":true}))
            } else {
                engine.call(
                    "sessions.delete",
                    json!({"sessionId":session_id,"projectId":project_id}),
                )?;
                Ok(json!({"deleted":true}))
            }
        }
        "worktrees" | "removeWorktree" => {
            let cwd = text(&input, "cwd")?;
            let project = projects(engine)?
                .into_iter()
                .find(|project| project.get("cwd").and_then(Value::as_str) == Some(&cwd))
                .ok_or("Pick one of your projects.")?;
            let project_id = project
                .get("id")
                .and_then(Value::as_str)
                .ok_or("Invalid project")?;
            if action == "worktrees" {
                let found = engine.call("git.worktrees", json!({"projectId":project_id}))?;
                Ok(json!({"worktrees":found}))
            } else {
                let path = text(&input, "path")?;
                engine.call("git.worktreeRemove", json!({"projectId":project_id,"path":path,"force":input.get("force").and_then(Value::as_bool).unwrap_or(false)}))?;
                Ok(json!({"removed":true}))
            }
        }
        _ => Err("This action needs the Irgatos window on this Mac.".into()),
    }
}

pub(crate) fn local_action(app: &AppHandle, action: &str, input: Value) -> Result<Value, String> {
    let result = engine_action(&mut LocalEngineRpc { app }, action, input.clone());
    if let Ok(value) = &result {
        let session_id = if matches!(action, "newChat" | "forkChat") {
            value.get("sessionId").and_then(Value::as_str)
        } else {
            input
                .get("sessionId")
                .or_else(|| input.get("id"))
                .and_then(Value::as_str)
        };
        if let Some(session_id) = session_id {
            crate::local_engine::mark_surface_session(app, session_id);
        }
    }
    if result.is_ok()
        && matches!(action, "send" | "newChat")
        && app.get_webview_window(WINDOW).is_some()
        && input
            .get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| !files.is_empty())
    {
        let host = app.state::<WebAccess>();
        let _ = relay_window(
            app,
            &host.inner,
            "upload".into(),
            json!({"release":true,"files":input.get("files").cloned().unwrap_or_default()}),
        );
    }
    result
}

pub(crate) fn local_engine_event<R: tauri::Runtime>(app: &AppHandle<R>, session_id: Option<&str>) {
    let Some(host) = app.try_state::<WebAccess>() else {
        return;
    };
    let session = session_id.map(|session_id| WebEvent {
        kind: WebEventKind::Session,
        session_id: Some(session_id.to_string()),
    });
    let overview = WebEvent {
        kind: WebEventKind::Overview,
        session_id: None,
    };
    let events = session
        .into_iter()
        .chain(std::iter::once(overview))
        .collect::<Vec<_>>();
    broadcast(&host.events, &events);
}

pub(super) fn use_local_engine<R: tauri::Runtime>(
    app: &AppHandle<R>,
    action: &str,
    running: bool,
) -> bool {
    app.get_webview_window(WINDOW).is_none() && ENGINE_ACTIONS.contains(&action) && running
}

/// Hands one API call to the main window and waits for its answer.
pub(super) fn relay_window(
    app: &AppHandle,
    inner: &Arc<Mutex<Inner>>,
    action: String,
    input: Value,
) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    if let Ok(mut state) = inner.lock() {
        state.pending.insert(id.clone(), tx);
    }
    let timeout = reply_timeout(&action);
    let delivered = app.get_webview_window(WINDOW).is_some()
        && app
            .emit_to(
                WINDOW,
                EVENT,
                RelayEvent {
                    id: id.clone(),
                    action,
                    input,
                },
            )
            .is_ok();
    let reply = if delivered {
        rx.recv_timeout(timeout).unwrap_or_else(|_| {
            json!({"ok": false, "error": "Irgatos did not answer in time. Is its window open on the Mac?"})
        })
    } else {
        json!({"ok": false, "error": "The Irgatos window is closed on the Mac."})
    };
    if let Ok(mut state) = inner.lock() {
        state.pending.remove(&id);
    }
    reply
}

pub(super) fn native_envelope(result: Result<Value, String>) -> Value {
    match result {
        Ok(result) => json!({"ok":true,"result":result}),
        Err(error) => json!({"ok":false,"error":error}),
    }
}

pub(crate) fn hybrid_phone_active(app: &AppHandle) -> bool {
    app.get_webview_window(WINDOW).is_some()
        && crate::local_engine::running(app)
        && crate::local_engine::has_surface_sessions(app)
}

pub(super) fn merge_overviews(
    window: Value,
    native: Value,
    surface_sessions: &std::collections::HashSet<String>,
) -> Value {
    let mut native = native;
    for bucket in ["needsYou", "running", "review", "interrupted", "idle"] {
        if let Some(entries) = native["result"][bucket].as_array_mut() {
            entries.retain(|entry| {
                entry["sessionId"]
                    .as_str()
                    .is_some_and(|id| surface_sessions.contains(id))
            });
        }
    }
    let native_ids: std::collections::HashSet<String> =
        ["needsYou", "running", "interrupted", "idle"]
            .into_iter()
            .flat_map(|bucket| {
                native["result"][bucket]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|entry| entry["sessionId"].as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            })
            .collect();
    let mut merged = window;
    for bucket in ["needsYou", "running", "review", "interrupted", "idle"] {
        let native_entries = native["result"][bucket]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let entries = merged["result"][bucket].as_array_mut().unwrap();
        entries.retain(|entry| {
            entry["sessionId"]
                .as_str()
                .is_none_or(|id| !native_ids.contains(id))
        });
        entries.extend(native_entries);
    }
    merged["result"]["at"] = native["result"]["at"].clone();
    merged
}

pub(super) fn relay(
    app: &AppHandle,
    inner: &Arc<Mutex<Inner>>,
    action: String,
    input: Value,
) -> Value {
    let running = crate::local_engine::running(app);
    let forced_native = input.get("_native").and_then(Value::as_bool) == Some(true);
    let native_target = input
        .get("sessionId")
        .or_else(|| input.get("id"))
        .and_then(Value::as_str)
        .is_some_and(|id| crate::local_engine::is_surface_session(app, id));
    if ENGINE_ACTIONS.contains(&action.as_str())
        && ((use_local_engine(app, &action, running))
            || (running && (native_target || forced_native)))
    {
        return native_envelope(local_action(app, &action, input));
    }
    if action == "overview" && hybrid_phone_active(app) {
        let window = relay_window(app, inner, action, input);
        if window["ok"] != true {
            return window;
        }
        let native = native_envelope(local_action(app, "overview", json!({})));
        if native["ok"] != true {
            return native;
        }
        return merge_overviews(
            window,
            native,
            &crate::local_engine::surface_session_ids(app),
        );
    }
    relay_window(app, inner, action, input)
}

pub(crate) fn surface_action(app: &AppHandle, action: &str, input: Value) -> Result<Value, String> {
    let host = app.state::<WebAccess>();
    let reply = relay(app, &host.inner, action.to_string(), input);
    if reply["ok"] == true {
        Ok(reply["result"].clone())
    } else {
        Err(reply["error"]
            .as_str()
            .unwrap_or("Irgatos could not do that.")
            .to_string())
    }
}

/// A browser upload has no chat ID yet. Mirror it into both stores under the
/// same ID so either the window or an engine-owned chat can consume it later.
pub(super) fn hybrid_upload(app: &AppHandle, inner: &Arc<Mutex<Inner>>, input: Value) -> Value {
    let reply = relay_window(app, inner, "upload".into(), input.clone());
    if reply["ok"] != true {
        return reply;
    }
    let Some(id) = reply["result"]["uploadId"].as_str().map(str::to_string) else {
        return json!({"ok":false,"error":"Invalid upload response"});
    };
    let last = input.get("last").and_then(Value::as_bool) == Some(true);
    {
        let Ok(mut state) = inner.lock() else {
            return json!({"ok":false,"error":"Browser access unavailable"});
        };
        let upload = state.native_uploads.entry(id.clone()).or_default();
        upload.data.push_str(
            input
                .get("chunk")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        if let Some(mime) = input.get("type").and_then(Value::as_str) {
            upload.mime_type = mime.to_string();
        }
    }
    if !last {
        return reply;
    }
    let upload = inner
        .lock()
        .ok()
        .and_then(|mut state| state.native_uploads.remove(&id));
    let Some(upload) = upload else {
        return json!({"ok":false,"error":"The upload expired. Attach it again."});
    };
    let bytes = base64::engine::general_purpose::STANDARD.decode(upload.data);
    let Ok(bytes) = bytes else {
        return json!({"ok":false,"error":"The file arrived damaged. Try again."});
    };
    if bytes.is_empty() {
        if let Err(error) = crate::local_engine::surface_request(
            app,
            "attachments.upload",
            json!({"id":id,"data":"","offset":0,"size":0}),
        ) {
            return json!({"ok":false,"error":error});
        }
    }
    for (offset, chunk) in bytes.chunks(384 * 1024).enumerate() {
        let data = base64::engine::general_purpose::STANDARD.encode(chunk);
        let uploaded = crate::local_engine::surface_request(
            app,
            "attachments.upload",
            json!({"id":id,"data":data,"offset":offset * 384 * 1024,"size":bytes.len()}),
        );
        if let Err(error) = uploaded {
            return json!({"ok":false,"error":error});
        }
    }
    let attachment = json!({
        "id":id,
        "name":reply["result"]["name"].as_str().unwrap_or("file"),
        "mimeType":if upload.mime_type.is_empty() { "application/octet-stream" } else { &upload.mime_type },
        "kind":reply["result"]["kind"].as_str().unwrap_or("file"),
        "size":bytes.len(),
    });
    if let Ok(mut state) = inner.lock() {
        state.native_attachments.insert(id, attachment);
    }
    reply
}

#[cfg(test)]
mod allow_all_tests {
    use super::*;

    struct Engine {
        running: bool,
        calls: Vec<Value>,
    }

    impl EngineRpc for Engine {
        fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
            match method {
                "sessions.sync" => Ok(json!({"kind":"snapshot","value":{
                    "projectId":"p1","revision":1,"runId":"run-1",
                    "status":if self.running { "running" } else { "idle" },
                    "session":{"id":"s1","cwd":"/repo","harness":"claude","model":"m","runtimeMode":"auto",
                        "blocks":[{"id":"a1","role":"tool","approval":{"requestId":7}}]},
                }})),
                "commands.dispatch" => {
                    if self.running && params["type"] == "configure" {
                        return Err("Wait for the current turn before changing settings".into());
                    }
                    self.calls.push(params.clone());
                    Ok(json!({"commandId":params["commandId"],"revision":2}))
                }
                _ => Err(format!("unexpected {method}")),
            }
        }
        fn free_chat_dir(&mut self) -> Result<String, String> {
            Ok("/repo".into())
        }
        fn attachments(&mut self, _: &Value) -> Result<Vec<Value>, String> {
            Ok(Vec::new())
        }
    }

    #[test]
    fn allow_all_allows_the_request_and_switches_to_full_access() {
        for running in [false, true] {
            let mut engine = Engine {
                running,
                calls: Vec::new(),
            };
            let reply = engine_action(
                &mut engine,
                "approval",
                json!({"sessionId":"s1","requestId":7,"decision":"allowAll"}),
            );
            // The request is allowed either way.
            assert_eq!(engine.calls[0]["type"], "approve");
            assert_eq!(engine.calls[0]["decision"], "allow");
            assert_eq!(engine.calls[0]["requestId"], 7);
            if running {
                // Mode refused mid-turn: the client is told, not shown "done".
                let note = reply.unwrap_err();
                assert!(note.contains("cannot switch to full access mid-turn"));
                assert_eq!(engine.calls.len(), 1);
            } else {
                let reply = reply.unwrap();
                assert_eq!(reply["decided"], "allow");
                assert_eq!(reply["mode"], "full-access");
                assert_eq!(engine.calls[1]["type"], "configure");
                assert_eq!(engine.calls[1]["runtimeMode"], "full-access");
            }
        }
    }
}
