use super::*;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RelayEvent {
    pub(super) id: String,
    pub(super) action: String,
    pub(super) input: Value,
}

pub(super) fn reply_timeout(action: &str) -> Duration {
    if action == "newChat" {
        LAUNCH_REPLY_TIMEOUT
    } else {
        REPLY_TIMEOUT
    }
}

pub(super) const ENGINE_ACTIONS: [&str; 17] = [
    "overview",
    "session",
    "projects",
    "models",
    "send",
    "approval",
    "answer",
    "stop",
    "setModel",
    "setEffort",
    "setMode",
    "renameChat",
    "forkChat",
    "deleteChat",
    "newChat",
    "worktrees",
    "removeWorktree",
];
pub(super) const ENGINE_PROVIDERS: [&str; 3] = ["claude", "antigravity", "vibe"];
pub(super) const EFFORT_SETTINGS: [&str; 5] = [
    "effort",
    "reasoning",
    "reasoningEffort",
    "thinking",
    "variant",
];

pub(crate) trait EngineRpc {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String>;

    fn free_chat_dir(&mut self) -> Result<String, String> {
        Err("Choose one of your projects.".into())
    }

    fn attachments(&mut self, input: &Value) -> Result<Vec<Value>, String> {
        if input
            .get("files")
            .and_then(Value::as_array)
            .is_some_and(|files| !files.is_empty())
        {
            Err("Attachments need the Irgatos window on this Mac.".into())
        } else {
            Ok(Vec::new())
        }
    }
}

impl<F> EngineRpc for F
where
    F: FnMut(&str, Value) -> Result<Value, String>,
{
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self(method, params)
    }
}

pub(crate) fn store_native_attachment(app: &AppHandle, attachment: Value) {
    let Some(id) = attachment
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return;
    };
    if let Some(host) = app.try_state::<WebAccess>() {
        if let Ok(mut state) = host.inner.lock() {
            state.native_attachments.insert(id, attachment);
        }
    }
}

pub(super) struct LocalEngineRpc<'a> {
    pub(super) app: &'a AppHandle,
}

impl EngineRpc for LocalEngineRpc<'_> {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        crate::local_engine::surface_request(self.app, method, params)
    }

    fn free_chat_dir(&mut self) -> Result<String, String> {
        crate::local_engine::free_chat_dir(self.app)
    }

    fn attachments(&mut self, input: &Value) -> Result<Vec<Value>, String> {
        let host = self.app.state::<WebAccess>();
        let state = host
            .inner
            .lock()
            .map_err(|_| "Browser access unavailable")?;
        input
            .get("files")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|id| {
                let id = id.as_str().ok_or("Invalid attachment")?;
                state
                    .native_attachments
                    .get(id)
                    .cloned()
                    .ok_or_else(|| "A file is missing. Attach it again.".into())
            })
            .collect()
    }
}

pub(super) fn text(input: &Value, key: &str) -> Result<String, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("Missing {key}"))
}

pub(super) fn session_id(input: &Value) -> Result<String, String> {
    input
        .get("sessionId")
        .or_else(|| input.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "Missing sessionId".into())
}

pub(super) fn command(engine: &mut dyn EngineRpc, value: Value) -> Result<Value, String> {
    engine.call("commands.dispatch", value)
}

pub(super) fn session_snapshot(
    engine: &mut dyn EngineRpc,
    session_id: &str,
) -> Result<Value, String> {
    let sync = engine.call("sessions.sync", json!({"sessionId": session_id}))?;
    match sync.get("kind").and_then(Value::as_str) {
        Some("snapshot") => sync
            .get("value")
            .cloned()
            .ok_or_else(|| "Invalid session snapshot".into()),
        Some("chunked") => {
            let transfer = text(&sync, "transfer")?;
            let mut raw = String::new();
            loop {
                let offset = raw.encode_utf16().count();
                let chunk = engine.call(
                    "sessions.syncChunk",
                    json!({"sessionId": session_id, "transfer": transfer, "offset": offset}),
                )?;
                let data = chunk
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or("Invalid session transfer")?;
                if data.is_empty() {
                    return Err("Invalid session transfer".into());
                }
                raw.push_str(data);
                let done = sync
                    .get("length")
                    .and_then(Value::as_u64)
                    .is_some_and(|length| raw.encode_utf16().count() as u64 >= length);
                if done {
                    break;
                }
            }
            let parsed: Value =
                serde_json::from_str(&raw).map_err(|_| "Invalid session transfer".to_string())?;
            parsed
                .get("value")
                .cloned()
                .ok_or_else(|| "Invalid session snapshot".into())
        }
        _ => Err("Invalid session snapshot".into()),
    }
}

pub(crate) fn local_session_snapshot(app: &AppHandle, session_id: &str) -> Result<Value, String> {
    session_snapshot(&mut LocalEngineRpc { app }, session_id)
}

pub(super) fn projects(engine: &mut dyn EngineRpc) -> Result<Vec<Value>, String> {
    engine
        .call("projects.list", json!({}))?
        .as_array()
        .cloned()
        .ok_or_else(|| "Invalid project list".into())
}

pub(super) fn project_name(path: &str) -> String {
    path.rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or("Chat")
        .into()
}

pub(super) fn provider_title(provider: &str) -> &str {
    match provider {
        "claude" => "Claude Code",
        "antigravity" => "Antigravity",
        "vibe" => "Mistral Vibe",
        _ => provider,
    }
}

pub(super) fn effort_setting(model: &Value) -> Option<Value> {
    model
        .get("settings")?
        .as_array()?
        .iter()
        .find(|setting| {
            setting.get("kind").and_then(Value::as_str) == Some("select")
                && setting
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| EFFORT_SETTINGS.contains(&id))
        })
        .cloned()
}

pub(super) fn model_view(model: &Value) -> Value {
    let mut view = json!({
        "id": model.get("id").and_then(Value::as_str).unwrap_or_default(),
        "name": model.get("name").and_then(Value::as_str).unwrap_or_default(),
    });
    if let Some(setting) = effort_setting(model) {
        let options = setting
            .get("options")
            .and_then(Value::as_array)
            .map(|options| {
                options
                    .iter()
                    .filter_map(|option| option.get("value").and_then(Value::as_str))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        view["effort"] = json!({
            "default": setting.get("value").and_then(Value::as_str).unwrap_or_default(),
            "options": options,
        });
    }
    view
}

pub(super) fn catalog(
    engine: &mut dyn EngineRpc,
    project_id: Option<&str>,
) -> Result<Value, String> {
    let params = project_id.map_or(json!({}), |project_id| json!({"projectId": project_id}));
    engine.call("models.list", params)
}

pub(super) fn catalog_models(catalog: &Value) -> Vec<Value> {
    ENGINE_PROVIDERS
        .iter()
        .filter_map(|provider| {
            let models = catalog.get("models")?.get(provider)?.as_array()?;
            Some(json!({
                "harness": provider,
                "title": provider_title(provider),
                "models": models.iter().map(model_view).collect::<Vec<_>>(),
            }))
        })
        .collect()
}

pub(super) fn requests(session: &Value) -> Vec<Value> {
    let mut requests = Vec::new();
    for block in session
        .pointer("/session/blocks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(approval) = block.get("approval") else {
            continue;
        };
        if approval.get("decided").is_some() {
            continue;
        }
        let tool = block.get("tool");
        let label = tool
            .and_then(|tool| {
                tool.get("title")
                    .or_else(|| tool.get("intent"))
                    .or_else(|| tool.get("detail"))
                    .or_else(|| tool.get("kind"))
            })
            .and_then(Value::as_str)
            .or_else(|| block.get("text").and_then(Value::as_str))
            .unwrap_or("Approval");
        let mut request = json!({
            "kind": "approval",
            "requestId": approval.get("requestId").cloned().unwrap_or(Value::Null),
            "label": label,
        });
        if let Some(detail) = tool
            .and_then(|tool| tool.get("detail"))
            .and_then(Value::as_str)
            .filter(|detail| *detail != label)
        {
            request["detail"] = json!(detail);
        }
        if let Some(at) = approval.get("askedAt") {
            request["at"] = at.clone();
        }
        requests.push(request);
    }
    if let Some(prompt) = session
        .pointer("/session/pendingQuestion")
        .filter(|prompt| !prompt.is_null())
    {
        requests.push(json!({
            "kind": "question",
            "requestId": prompt.get("requestId").cloned().unwrap_or(Value::Null),
            "prompt": prompt,
        }));
    }
    requests
}

pub(super) fn web_block(block: &Value) -> Value {
    let role = block
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("system");
    let mut view = json!({
        "id": block.get("id").cloned().unwrap_or(Value::Null),
        "role": role,
        "text": if role == "tool" { "" } else { block.get("text").and_then(Value::as_str).unwrap_or("") },
    });
    for key in ["streaming", "approval", "durationMs"] {
        if let Some(value) = block.get(key) {
            view[key] = value.clone();
        }
    }
    if let Some(at) = block.get("sentAt").or_else(|| block.get("startedAt")) {
        view["at"] = at.clone();
    }
    if let Some(tool) = block.get("tool") {
        let label = tool
            .get("title")
            .or_else(|| tool.get("intent"))
            .or_else(|| tool.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("Tool");
        let mut out = json!({"label": label});
        for key in ["status", "kind", "detail"] {
            if let Some(value) = tool.get(key) {
                out[key] = value.clone();
            }
        }
        if let Some(output) = tool.pointer("/preview/output") {
            out["output"] = output.clone();
        }
        view["tool"] = out;
    }
    if let Some(files) = block.get("attachments").and_then(Value::as_array) {
        let names: Vec<_> = files
            .iter()
            .filter_map(|file| file.get("name").and_then(Value::as_str))
            .collect();
        if !names.is_empty() {
            view["files"] = json!(names);
        }
    }
    view
}

pub(super) fn session_view(snapshot: &Value, limit: usize) -> Value {
    let session = snapshot
        .get("session")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let blocks = session
        .get("blocks")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|block| {
                    block.get("internal") != Some(&Value::Bool(true))
                        && block.get("draft") != Some(&Value::Bool(true))
                        && block.get("irgatSessionCompletion").is_none()
                })
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let omitted = blocks.len().saturating_sub(limit);
    let requests = requests(snapshot);
    let busy = session.get("busy").and_then(Value::as_bool) == Some(true)
        || snapshot.get("status").and_then(Value::as_str) == Some("running");
    let cwd = session
        .get("worktreeCwd")
        .or_else(|| session.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut activity = None;
    if busy {
        activity = blocks.iter().rev().find_map(|block| {
            if block.get("streaming").and_then(Value::as_bool) == Some(true) {
                return Some("Writing a reply".to_string());
            }
            (block.get("role").and_then(Value::as_str) == Some("tool"))
                .then(|| "Working".to_string())
        });
    }
    let mut view = json!({
        "id": session.get("id").cloned().unwrap_or(Value::Null),
        "title": session.get("title").and_then(Value::as_str).unwrap_or("New session"),
        "harness": session.get("harness").and_then(Value::as_str).unwrap_or("claude"),
        "model": session.get("model").and_then(Value::as_str).unwrap_or_default(),
        "modelId": session.get("model").and_then(Value::as_str).unwrap_or_default(),
        "cwd": session.get("cwd").and_then(Value::as_str).unwrap_or_default(),
        "projectLabel": session.get("cwd").and_then(Value::as_str).map(project_name).unwrap_or_else(|| "Chat".into()),
        "busy": busy,
        "requests": requests,
        "omitted": omitted,
        "blocks": blocks.iter().skip(omitted).map(web_block).collect::<Vec<_>>(),
        "deletable": true,
        "runtimeMode": session.get("runtimeMode").and_then(Value::as_str).unwrap_or("supervised"),
    });
    if let Some(branch) = session.get("branch") {
        view["branch"] = branch.clone();
    }
    if let Some(activity) = activity {
        view["activity"] = json!(activity);
    }
    if cwd
        != session
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default()
    {
        view["worktreeCwd"] = json!(cwd);
    }
    view
}

pub(super) fn fleet_entry(snapshot: &Value) -> Option<Value> {
    let session = snapshot.get("session")?;
    let view = session_view(snapshot, 80);
    let listed = view["busy"].as_bool().unwrap_or(false)
        || !view["requests"].as_array().is_none_or(Vec::is_empty)
        || session
            .get("blocks")
            .and_then(Value::as_array)
            .is_some_and(|blocks| {
                blocks.iter().any(|block| {
                    block.get("role").and_then(Value::as_str) == Some("user")
                        && block.get("draft") != Some(&Value::Bool(true))
                })
            });
    if !listed {
        return None;
    }
    let bucket = if !view["requests"].as_array().is_none_or(Vec::is_empty) {
        "needsYou"
    } else if view["busy"].as_bool().unwrap_or(false) {
        "running"
    } else if snapshot.get("status").and_then(Value::as_str) == Some("interrupted") {
        "interrupted"
    } else {
        "idle"
    };
    let mut entry = json!({
        "sessionId": view["id"],
        "bucket": bucket,
        "title": view["title"],
        "harness": view["harness"],
        "project": view["cwd"],
        "projectLabel": view["projectLabel"],
        "worktree": view["worktreeCwd"].is_string(),
        "workCwd": view["worktreeCwd"].as_str().or_else(|| view["cwd"].as_str()).unwrap_or_default(),
        "requests": view["requests"],
        "editedPaths": [],
        "artifacts": 0,
        "unseen": false,
        "turnAt": view["blocks"].as_array().and_then(|blocks| blocks.last()).and_then(|block| block.get("at")).cloned().unwrap_or(json!(0)),
        "at": snapshot.get("updatedAt").cloned().unwrap_or(json!(0)),
    });
    for key in ["branch", "activity"] {
        if let Some(value) = view.get(key) {
            entry[key] = value.clone();
        }
    }
    Some(entry)
}

pub(super) fn all_sessions(engine: &mut dyn EngineRpc) -> Result<Vec<Value>, String> {
    let mut snapshots = Vec::new();
    for project in projects(engine)? {
        let project_id = project
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let listed = engine.call("sessions.list", json!({"projectId": project_id}))?;
        for summary in listed.as_array().into_iter().flatten() {
            if let Some(id) = summary.get("id").and_then(Value::as_str) {
                // A chat deleted between the list and its read is already gone
                // from the next Fleet snapshot, not a reason to fail the Fleet.
                if let Ok(snapshot) = session_snapshot(engine, id) {
                    snapshots.push(snapshot);
                }
            }
        }
    }
    Ok(snapshots)
}

pub(super) fn engine_overview(engine: &mut dyn EngineRpc) -> Result<Value, String> {
    let mut overview = json!({
        "needsYou": [], "running": [], "review": [], "interrupted": [], "idle": [],
        "appearance": {"preference":"system","hue":220,"saturation":0.5,"darkLightness":0.5,"accent":null},
        "owner": "",
        "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
    });
    for snapshot in all_sessions(engine)? {
        let Some(entry) = fleet_entry(&snapshot) else {
            continue;
        };
        let bucket = entry["bucket"].as_str().unwrap_or("idle").to_string();
        overview[bucket].as_array_mut().unwrap().push(entry);
    }
    for bucket in ["needsYou", "running", "interrupted", "idle"] {
        overview[bucket]
            .as_array_mut()
            .unwrap()
            .sort_by_key(|entry| std::cmp::Reverse(entry["at"].as_u64().unwrap_or_default()));
    }
    Ok(overview)
}

pub(super) fn current_model<'a>(
    catalog: &'a Value,
    harness: &str,
    model: &str,
) -> Option<&'a Value> {
    catalog
        .get("models")?
        .get(harness)?
        .as_array()?
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(model))
}

pub(super) fn configure_session(
    engine: &mut dyn EngineRpc,
    snapshot: &Value,
) -> Result<Value, String> {
    let session = snapshot.get("session").ok_or("Invalid session")?;
    command(
        engine,
        json!({
            "type": "configure",
            "commandId": uuid::Uuid::new_v4().to_string(),
            "sessionId": session.get("id"),
            "model": session.get("model").and_then(Value::as_str).unwrap_or_default(),
            "modelSettings": session.get("modelSettings").cloned().unwrap_or(json!({})),
            "runtimeMode": session.get("runtimeMode").and_then(Value::as_str).unwrap_or("supervised"),
        }),
    )
}
