//! What a phone may do: refresh, upload and call actions against the local engine.
use super::*;

#[derive(Default)]
pub(super) struct PhoneUpload {
    pub(super) name: String,
    pub(super) data: String,
    pub(super) at: u64,
}

#[derive(Default)]
pub(super) struct PhoneState {
    pub(super) projection: Projection,
    pub(super) new_chats: HashMap<String, Value>,
    pub(super) chat_bots: HashMap<String, String>,
    pub(super) uploads: HashMap<String, PhoneUpload>,
}

#[derive(Default)]
pub(super) struct EnginePhone {
    pub(super) state: Mutex<PhoneState>,
    pub(super) refresh_lock: Mutex<()>,
    pub(super) refreshing: AtomicBool,
    pub(super) dirty: AtomicU64,
    pub(super) headless: AtomicBool,
    pub(super) hello: Mutex<Value>,
}

pub(super) trait PhoneActions {
    fn call(&mut self, action: &str, input: Value) -> Result<Value, String>;

    fn upload(&mut self, _id: &str, _name: String, _bytes: Vec<u8>) -> Result<Value, String> {
        Err("Uploads need the Irgatos window on this Mac.".into())
    }
}

impl<F> PhoneActions for F
where
    F: FnMut(&str, Value) -> Result<Value, String>,
{
    fn call(&mut self, action: &str, input: Value) -> Result<Value, String> {
        self(action, input)
    }
}

pub(super) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub(super) struct LocalPhoneActions<'a> {
    pub(super) app: &'a AppHandle,
}

impl PhoneActions for LocalPhoneActions<'_> {
    fn call(&mut self, action: &str, input: Value) -> Result<Value, String> {
        crate::web_access::surface_action(self.app, action, input)
    }

    fn upload(&mut self, id: &str, name: String, bytes: Vec<u8>) -> Result<Value, String> {
        if bytes.is_empty() {
            crate::local_engine::surface_request(
                self.app,
                "attachments.upload",
                json!({"id":id,"data":"","offset":0,"size":0}),
            )?;
        }
        for (index, chunk) in bytes.chunks(384 * 1024).enumerate() {
            crate::local_engine::surface_request(
                self.app,
                "attachments.upload",
                json!({"id":id,"data":base64::engine::general_purpose::STANDARD.encode(chunk),"offset":index * 384 * 1024,"size":bytes.len()}),
            )?;
        }
        let mime = image_mime(&bytes).unwrap_or("application/octet-stream");
        let kind = if image_mime(&bytes).is_some() {
            "image"
        } else {
            "file"
        };
        crate::web_access::store_native_attachment(
            self.app,
            json!({"id":id,"name":name,"mimeType":mime,"kind":kind,"size":bytes.len()}),
        );
        Ok(json!({"id":id,"name":name,"size":bytes.len()}))
    }
}

pub(super) fn perform(
    actions: &mut dyn PhoneActions,
    action: &str,
    input: Value,
) -> Result<Value, ApiError> {
    actions
        .call(action, input)
        .map_err(|error| ApiError::new(422, error))
}

pub(super) fn phone_refresh(
    engine: &EnginePhone,
    actions: &mut dyn PhoneActions,
) -> Result<Vec<Value>, String> {
    let _refresh = lock(&engine.refresh_lock);
    let overview = actions.call("overview", json!({}))?;
    let chat_bots = lock(&engine.state).chat_bots.clone();
    let mut bots = Vec::new();
    let mut entries = Vec::new();
    for bucket in ["needsYou", "running", "review", "interrupted", "idle"] {
        for item in overview
            .get(bucket)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(session_id) = item.get("sessionId").and_then(Value::as_str) else {
                continue;
            };
            let session = actions
                .call("session", json!({"sessionId":session_id,"limit":80}))
                .ok();
            let bot_id = chat_bots
                .get(session_id)
                .cloned()
                .unwrap_or_else(|| format!("s-{session_id}"));
            bots.push(session_bot(item, session.as_ref(), bot_id.clone()));
            if let Some(session) = session {
                entries.extend(session_entries(&bot_id, &session));
            }
        }
    }
    let mut state = lock(&engine.state);
    bots.extend(state.new_chats.values().cloned());
    Ok(state.projection.update(bots, entries))
}

pub(super) fn publish(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
) -> Result<(), ApiError> {
    let events = phone_refresh(&host.engine, actions).map_err(|error| ApiError::new(422, error))?;
    for event in events {
        let _ = host.events.send(event);
    }
    Ok(())
}

/// The access mode a chat started from the phone runs in: the one picked on
/// the phone when it is a valid mode, "auto" otherwise (a phone user cannot
/// sit at the Mac to answer every read, so "supervised" would stall it).
pub(super) fn new_chat_mode(body: &Value) -> &'static str {
    match body.get("mode").and_then(Value::as_str) {
        Some("supervised") => "supervised",
        Some("auto-accept-edits") => "auto-accept-edits",
        Some("full-access") => "full-access",
        _ => "auto",
    }
}

pub(super) fn session_for_bot(state: &PhoneState, bot_id: &str) -> Result<String, ApiError> {
    if let Some(session) = bot_id.strip_prefix("s-") {
        return Ok(session.to_string());
    }
    state
        .chat_bots
        .iter()
        .find(|(_, bot)| bot.as_str() == bot_id)
        .map(|(session, _)| session.clone())
        .ok_or_else(|| ApiError::new(404, "That chat is no longer on this Mac."))
}

pub(super) fn encoded_size(data: &str) -> usize {
    let padding = if data.ends_with("==") {
        2
    } else {
        usize::from(data.ends_with('='))
    };
    (data.len() / 4 * 3).saturating_sub(padding)
}

pub(super) fn phone_upload(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
    body: Value,
) -> Result<Value, ApiError> {
    let id = body
        .get("uploadId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let data = body.get("data").and_then(Value::as_str).unwrap_or_default();
    if id.is_empty()
        || !data
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
    {
        return Err(ApiError::new(400, "The file arrived damaged. Try again."));
    }
    let offset = body
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or_default() as usize;
    let done = body.get("done").and_then(Value::as_bool) == Some(true);
    {
        let mut state = lock(&host.engine.state);
        let timestamp = now();
        state
            .uploads
            .retain(|_, upload| timestamp.saturating_sub(upload.at) <= 3_600_000);
        if offset == 0 {
            if !state.uploads.contains_key(id) && state.uploads.len() >= 50 {
                return Err(ApiError::new(429, "Too many files at once."));
            }
            state.uploads.insert(
                id.to_string(),
                PhoneUpload {
                    name: body
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("file")
                        .chars()
                        .take(200)
                        .collect(),
                    data: String::new(),
                    at: timestamp,
                },
            );
        }
        let upload = state
            .uploads
            .get_mut(id)
            .ok_or_else(|| ApiError::new(400, "The upload expired. Attach it again."))?;
        let current = base64::engine::general_purpose::STANDARD
            .decode(&upload.data)
            .map_err(|_| ApiError::new(400, "The file arrived damaged. Try again."))?
            .len();
        if current != offset {
            return Err(ApiError::new(
                400,
                "A piece of the file went missing. Attach it again.",
            ));
        }
        let additional = encoded_size(data);
        if current + additional > 20 * 1024 * 1024 {
            state.uploads.remove(id);
            return Err(ApiError::new(400, "Files up to 20 MB can be sent."));
        }
        upload.data.push_str(data);
        upload.at = timestamp;
    }
    if !done {
        return Ok(json!({}));
    }
    let upload = lock(&host.engine.state)
        .uploads
        .remove(id)
        .ok_or_else(|| ApiError::new(400, "The upload expired. Attach it again."))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(upload.data)
        .map_err(|_| ApiError::new(400, "The file arrived damaged. Try again."))?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err(ApiError::new(400, "Files up to 20 MB can be sent."));
    }
    let attachment = actions
        .upload(id, upload.name, bytes)
        .map_err(|error| ApiError::new(422, error))?;
    Ok(json!({"attachment":attachment}))
}

pub(super) fn phone_call(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
    method: &str,
    body: Value,
) -> Result<Value, ApiError> {
    match method {
        "hello" => {
            let projects = perform(actions, "projects", json!({}))?;
            let backends = projects
                .get("harnesses")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|choice| {
                    let harness = choice.get("harness").and_then(Value::as_str).unwrap_or_default();
                    json!({"id":harness,"name":choice.get("title").and_then(Value::as_str).unwrap_or(harness),"available":true,"installed":true,"signedIn":true,"command":harness,"installHint":""})
                })
                .collect::<Vec<_>>();
            let state = lock(&host.engine.state);
            let mut hello = lock(&host.engine.hello).clone();
            if !hello.is_object() {
                hello = json!({});
            }
            hello["hostId"] = json!(state.projection.host_id);
            hello["version"] = json!("2.47.0");
            hello["schema"] = json!(1);
            hello["os"] = json!("macos");
            hello["device"] = json!("laptop");
            hello["backends"] = json!(backends);
            hello["rev"] = json!(state.projection.rev);
            hello["autoOrder"] = json!(false);
            hello["canUpdate"] = json!(false);
            hello["canJoinAccount"] = json!(false);
            hello["joinAccount"] = json!(false);
            Ok(hello)
        }
        "history" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let before = body
                .get("beforeSeq")
                .and_then(Value::as_u64)
                .unwrap_or(u64::MAX);
            let limit = body
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .min(200) as usize;
            Ok(json!({"entries":lock(&host.engine.state).projection.history(bot_id,before,limit)}))
        }
        "upload" => phone_upload(host, actions, body),
        "send" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let text = body
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            let files = body
                .get("attachments")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if text.is_empty() && files.is_empty() {
                return Err(ApiError::new(400, "Write a message first."));
            }
            let new_chat = lock(&host.engine.state).new_chats.get(bot_id).cloned();
            let command_id = if let Some(chat) = new_chat {
                let started = perform(
                    actions,
                    "newChat",
                    json!({
                        "text":text,"cwd":chat.get("cwd").and_then(Value::as_str).unwrap_or_default(),
                        "harness":chat.get("backend").and_then(Value::as_str).unwrap_or("claude"),
                        "model":chat.get("model").cloned().unwrap_or(Value::Null),
                        "mode":new_chat_mode(&chat),
                        "files":files,"_native":true,
                    }),
                )?;
                let session_id = started
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::new(500, "Irgatos did not start the chat."))?
                    .to_string();
                let command_id = started
                    .get("commandId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::new(500, "Irgatos did not acknowledge the message."))?
                    .to_string();
                let mut state = lock(&host.engine.state);
                state.new_chats.remove(bot_id);
                state.chat_bots.insert(session_id, bot_id.to_string());
                command_id
            } else {
                let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
                let sent = perform(
                    actions,
                    "send",
                    json!({"sessionId":session_id,"text":text,"files":files}),
                )?;
                sent.get("commandId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ApiError::new(500, "Irgatos did not acknowledge the message."))?
                    .to_string()
            };
            {
                let mut state = lock(&host.engine.state);
                for id in files.iter().filter_map(Value::as_str) {
                    state.uploads.remove(id);
                }
            }
            publish(host, actions)?;
            let state = lock(&host.engine.state);
            let history = state.projection.history(bot_id, u64::MAX, 50);
            let entry_id = format!("{bot_id}/{command_id}");
            let mut sent = if let Some(entry) = history
                .iter()
                .find(|entry| entry.get("id").and_then(Value::as_str) == Some(&entry_id))
                .cloned()
            {
                entry
            } else {
                // A queued host command has no transcript block yet. Acknowledge
                // its exact command instead of naming the previous user turn.
                let (seq, turn) = history
                    .last()
                    .map(|entry| {
                        (
                            entry.get("seq").and_then(Value::as_u64).unwrap_or_default() + 1,
                            entry
                                .get("turn")
                                .and_then(Value::as_u64)
                                .unwrap_or_default()
                                + 1,
                        )
                    })
                    .unwrap_or((0, 1));
                json!({
                    "id":entry_id,"seq":seq,"botId":bot_id,"kind":"user","turn":turn,
                    "data":{"text":text,"queued":true},"createdAt":now(),"updatedAt":now(),
                })
            };
            if let Some(nonce) = body.get("clientNonce") {
                sent["data"]["clientNonce"] = nonce.clone();
            }
            Ok(json!({"entry":sent}))
        }
        "stop" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
            perform(actions, "stop", json!({"sessionId":session_id}))?;
            publish(host, actions)?;
            Ok(json!({}))
        }
        "respondPermission" | "respondDecision" => {
            let entry_id = body
                .get("entryId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let (bot_id, _) = entry_id
                .split_once('/')
                .ok_or_else(|| ApiError::new(404, "That card is no longer in the chat."))?;
            let entry = lock(&host.engine.state)
                .projection
                .entries
                .get(bot_id)
                .and_then(|entries| entries.get(entry_id))
                .map(|kept| kept.value.clone())
                .ok_or_else(|| ApiError::new(404, "That card is no longer in the chat."))?;
            let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
            if method == "respondPermission" {
                let option = body
                    .get("optionId")
                    .and_then(Value::as_str)
                    .unwrap_or("deny");
                let decision = if matches!(option, "allow" | "allowAll") {
                    option
                } else {
                    "deny"
                };
                perform(
                    actions,
                    "approval",
                    json!({"sessionId":session_id,"requestId":entry.pointer("/data/requestId"),"decision":decision}),
                )?;
            } else {
                let option = body
                    .get("option")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let choices = entry
                    .pointer("/data/choices")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let ids = entry
                    .pointer("/data/optionIds")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let question_id = entry
                    .pointer("/data/questionId")
                    .cloned()
                    .unwrap_or(json!(""));
                let index = choices
                    .iter()
                    .position(|choice| choice.as_str() == Some(option));
                let question_id = question_id.as_str().unwrap_or_default();
                let mut answers = json!({});
                let mut custom = json!({});
                if let Some(index) = index {
                    answers[question_id] =
                        json!([ids.get(index).and_then(Value::as_str).unwrap_or_default()]);
                } else {
                    custom[question_id] = json!(option);
                }
                perform(
                    actions,
                    "answer",
                    json!({"sessionId":session_id,"requestId":entry.pointer("/data/requestId"),"answers":answers,"custom":custom}),
                )?;
            }
            publish(host, actions)?;
            Ok(json!({}))
        }
        "createBot" => {
            let projects = perform(actions, "projects", json!({}))?;
            let cwd = body.get("cwd").and_then(Value::as_str).unwrap_or_default();
            let rows = projects
                .get("projects")
                .and_then(Value::as_array)
                .ok_or_else(|| ApiError::new(500, "Invalid projects"))?;
            let place = rows
                .iter()
                .find(|project| project.get("path").and_then(Value::as_str) == Some(cwd))
                .or_else(|| rows.first())
                .ok_or_else(|| ApiError::new(400, "No project is set up on this Mac."))?;
            if cwd
                != place
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            {
                return Err(ApiError::new(400, "Pick one of your projects."));
            }
            let choice = projects
                .get("harnesses")
                .and_then(Value::as_array)
                .and_then(|choices| {
                    let wanted = body.get("backend").and_then(Value::as_str);
                    choices.iter().find(|choice| {
                        wanted.is_some_and(|wanted| {
                            choice.get("harness").and_then(Value::as_str) == Some(wanted)
                        })
                    })
                })
                .or_else(|| place.get("choice"))
                .cloned()
                .unwrap_or(json!({}));
            let harness = choice
                .get("harness")
                .and_then(Value::as_str)
                .ok_or_else(|| ApiError::new(400, "No agent is set up on this Mac."))?;
            let id = format!("n-{}", uuid::Uuid::new_v4());
            let created = now();
            let mut bot = session_bot(
                &json!({"title":body.get("name").and_then(Value::as_str).filter(|name| !name.trim().is_empty()).unwrap_or("New chat"),"harness":harness,"projectLabel":place.get("label").cloned().unwrap_or(json!("Chats")),"workCwd":cwd,"bucket":"idle","at":created}),
                None,
                id.clone(),
            );
            bot["createdAt"] = json!(created);
            bot["lastAt"] = json!(created);
            bot["cwd"] = json!(cwd);
            if let Some(model) = body.get("model") {
                bot["model"] = model.clone();
            }
            bot["mode"] = json!(new_chat_mode(&body));
            lock(&host.engine.state).new_chats.insert(id.clone(), bot);
            publish(host, actions)?;
            Ok(
                json!({"bot":lock(&host.engine.state).projection.bots.get(&id).map(|kept| kept.value.clone()).ok_or_else(|| ApiError::new(500, "Irgatos made the chat but could not show it."))?}),
            )
        }
        "updateBot" => {
            let bot_id = body
                .get("id")
                .or_else(|| body.get("botId"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if lock(&host.engine.state).new_chats.contains_key(bot_id) {
                let mut state = lock(&host.engine.state);
                let chat = state.new_chats.get_mut(bot_id).unwrap();
                if let Some(name) = body.get("name").and_then(Value::as_str) {
                    chat["name"] = json!(name);
                }
                if let Some(backend) = body.get("backend").and_then(Value::as_str) {
                    chat["backend"] = json!(backend);
                }
                if let Some(model) = body.get("model").and_then(Value::as_str) {
                    chat["model"] = json!(model);
                }
                if body.get("mode").is_some() {
                    chat["mode"] = json!(new_chat_mode(&body));
                }
                drop(state);
            } else {
                let session_id = session_for_bot(&lock(&host.engine.state), bot_id)?;
                if let Some(name) = body
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.trim().is_empty())
                {
                    perform(
                        actions,
                        "renameChat",
                        json!({"sessionId":session_id,"title":name}),
                    )?;
                }
                if body.get("backend").is_some() || body.get("model").is_some() {
                    let current = lock(&host.engine.state)
                        .projection
                        .bots
                        .get(bot_id)
                        .map(|kept| kept.value.clone())
                        .unwrap_or(json!({}));
                    perform(
                        actions,
                        "setModel",
                        json!({"sessionId":session_id,"harness":body.get("backend").and_then(Value::as_str).or_else(|| current.get("backend").and_then(Value::as_str)).unwrap_or("claude"),"model":body.get("model").and_then(Value::as_str).or_else(|| current.get("model").and_then(Value::as_str)).unwrap_or("")}),
                    )?;
                }
                if let Some(mode) = body.get("mode").and_then(Value::as_str) {
                    perform(
                        actions,
                        "setMode",
                        json!({"sessionId":session_id,"mode":mode}),
                    )?;
                }
            }
            publish(host, actions)?;
            let bot = lock(&host.engine.state)
                .projection
                .bots
                .get(bot_id)
                .map(|kept| kept.value.clone())
                .ok_or_else(|| ApiError::new(404, "That chat is no longer on this Mac."))?;
            Ok(json!({"bot":bot}))
        }
        "deleteBot" => {
            let bot_id = body
                .get("botId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if lock(&host.engine.state).new_chats.remove(bot_id).is_none() {
                return Err(ApiError::new(403, "Delete this on the Mac."));
            }
            publish(host, actions)?;
            Ok(json!({}))
        }
        "listDirs" => {
            let projects = perform(actions, "projects", json!({}))?;
            let rows = projects
                .get("projects")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|project| {
                    !project
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .is_empty()
                })
                .collect::<Vec<_>>();
            Ok(json!({
                "recent":rows.iter().map(|project| json!({"path":project.get("path"),"usedAt":0})).collect::<Vec<_>>(),
                "ancestors":[],"path":body.get("path").and_then(Value::as_str).unwrap_or(""),"parent":null,"isGit":false,
                "dirs":rows.iter().map(|project| json!({"name":project.get("label"),"path":project.get("path"),"isGit":true})).collect::<Vec<_>>(),
            }))
        }
        "selectWorkspace" => {
            let path = body.get("path").and_then(Value::as_str).unwrap_or_default();
            let projects = perform(actions, "projects", json!({}))?;
            if !projects
                .get("projects")
                .and_then(Value::as_array)
                .is_some_and(|rows| {
                    rows.iter()
                        .any(|project| project.get("path").and_then(Value::as_str) == Some(path))
                })
            {
                return Err(ApiError::new(
                    400,
                    "Pick one of your projects. Add new ones on the Mac.",
                ));
            }
            Ok(json!({"path":path}))
        }
        "agentModels" => {
            let backend = body
                .get("backend")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let models = perform(actions, "models", json!({}))?;
            let found = models
                .get("harnesses")
                .and_then(Value::as_array)
                .and_then(|harnesses| {
                    harnesses.iter().find(|harness| {
                        harness.get("harness").and_then(Value::as_str) == Some(backend)
                    })
                })
                .ok_or_else(|| ApiError::new(404, "That agent isn't set up on this Mac."))?;
            Ok(
                json!({"models":found.get("models").and_then(Value::as_array).into_iter().flatten().map(|model| json!({"id":model.get("id"),"name":model.get("name")})).collect::<Vec<_>>()}),
            )
        }
        "usage" => Ok(json!({"providers":[],"services":[]})),
        "setUsageShown" | "setUsageOrder" | "markRead" | "registerDevice" | "unregisterDevice"
        | "registerActivity" | "refreshBackends" => Ok(json!({})),
        _ => Err(ApiError::new(
            404,
            format!("{method} isn't available on Irgatos without its window."),
        )),
    }
}

pub(super) fn engine_request(
    host: &PhoneLinkHost,
    actions: &mut dyn PhoneActions,
    request: Request,
) -> Result<Value, ApiError> {
    match request.kind {
        "call" => phone_call(
            host,
            actions,
            request.method.as_deref().unwrap_or_default(),
            request.body,
        ),
        "catchUp" => {
            phone_refresh(&host.engine, actions).map_err(|error| ApiError::new(422, error))?;
            let since = request
                .body
                .get("since")
                .and_then(Value::as_u64)
                .unwrap_or_default();
            Ok(json!(lock(&host.engine.state).projection.catch_up(since)))
        }
        _ => Err(ApiError::new(
            503,
            "Pairing needs the Irgatos window on the Mac.",
        )),
    }
}

#[cfg(test)]
mod mode_tests {
    use super::new_chat_mode;
    use serde_json::json;

    #[test]
    fn phone_new_chats_default_to_auto_and_keep_a_picked_mode() {
        assert_eq!(new_chat_mode(&json!({})), "auto");
        assert_eq!(new_chat_mode(&json!({"mode":"bogus"})), "auto");
        assert_eq!(new_chat_mode(&json!({"mode":"full-access"})), "full-access");
        assert_eq!(new_chat_mode(&json!({"mode":"supervised"})), "supervised");
    }
}
