//! The phone-facing projection of sessions: bots, entries and their revisions.
use super::*;

#[derive(Clone)]
pub(super) struct KeptEvent {
    pub(super) json: String,
    pub(super) rev: u64,
    pub(super) value: Value,
}

#[derive(Default)]
pub(super) struct Projection {
    pub(super) host_id: String,
    pub(super) rev: u64,
    pub(super) bots: HashMap<String, KeptEvent>,
    pub(super) entries: HashMap<String, HashMap<String, KeptEvent>>,
    pub(super) deleted: HashMap<String, u64>,
}

impl Projection {
    pub(super) fn next_rev(&mut self) -> u64 {
        self.rev += 1;
        self.rev
    }

    pub(super) fn update(&mut self, bots: Vec<Value>, entries: Vec<Value>) -> Vec<Value> {
        let mut events = Vec::new();
        let shown: std::collections::HashSet<String> = bots
            .iter()
            .filter_map(|bot| bot.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let removed: Vec<String> = self
            .bots
            .keys()
            .filter(|id| !shown.contains(*id))
            .cloned()
            .collect();
        for id in removed {
            self.bots.remove(&id);
            self.entries.remove(&id);
            let rev = self.next_rev();
            self.deleted.insert(id.clone(), rev);
            events.push(json!({"type":"bot","rev":rev,"bot":{"id":id,"deleted":true,"rev":rev}}));
        }
        for bot in bots {
            let Some(id) = bot.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let json = bot.to_string();
            if self.bots.get(&id).is_some_and(|kept| kept.json == json) {
                continue;
            }
            let rev = self.next_rev();
            self.deleted.remove(&id);
            self.bots.insert(
                id.clone(),
                KeptEvent {
                    json,
                    rev,
                    value: bot.clone(),
                },
            );
            let mut changed = bot;
            changed["rev"] = json!(rev);
            events.push(json!({"type":"bot","rev":rev,"bot":changed}));
        }
        for entry in entries {
            let (Some(bot_id), Some(id)) = (
                entry.get("botId").and_then(Value::as_str),
                entry.get("id").and_then(Value::as_str),
            ) else {
                continue;
            };
            if !shown.contains(bot_id) {
                continue;
            }
            let json = entry.to_string();
            let unchanged = self
                .entries
                .get(bot_id)
                .and_then(|entries| entries.get(id))
                .is_some_and(|old| old.json == json);
            if unchanged {
                continue;
            }
            let rev = self.next_rev();
            let kept = self.entries.entry(bot_id.to_string()).or_default();
            kept.insert(
                id.to_string(),
                KeptEvent {
                    json,
                    rev,
                    value: entry.clone(),
                },
            );
            let mut changed = entry;
            changed["rev"] = json!(rev);
            events.push(json!({"type":"entry","rev":rev,"entry":changed}));
        }
        events
    }

    pub(super) fn catch_up(&self, since: u64) -> Vec<Value> {
        let from = if since > self.rev { 0 } else { since };
        let mut events = Vec::new();
        for (id, rev) in &self.deleted {
            if *rev > from {
                events
                    .push(json!({"type":"bot","rev":rev,"bot":{"id":id,"deleted":true,"rev":rev}}));
            }
        }
        for kept in self.bots.values().filter(|kept| kept.rev > from) {
            let mut bot = kept.value.clone();
            bot["rev"] = json!(kept.rev);
            events.push(json!({"type":"bot","rev":kept.rev,"bot":bot}));
        }
        for entries in self.entries.values() {
            let mut newer: Vec<&KeptEvent> =
                entries.values().filter(|kept| kept.rev > from).collect();
            newer.sort_by_key(|kept| {
                kept.value
                    .get("seq")
                    .and_then(Value::as_u64)
                    .unwrap_or_default()
            });
            if from == 0 && newer.len() > 100 {
                newer = newer.split_off(newer.len() - 100);
            }
            for kept in newer {
                let mut entry = kept.value.clone();
                entry["rev"] = json!(kept.rev);
                events.push(json!({"type":"entry","rev":kept.rev,"entry":entry}));
            }
        }
        events.sort_by_key(|event| event.get("rev").and_then(Value::as_u64).unwrap_or_default());
        std::iter::once(json!({
            "type":"hello","hostId":self.host_id,"rev":self.rev,
            "usage":{"providers":[]},"catchUp":events.len(),
        }))
        .chain(events)
        .collect()
    }

    pub(super) fn history(&self, bot_id: &str, before: u64, limit: usize) -> Vec<Value> {
        let mut entries: Vec<&KeptEvent> = self
            .entries
            .get(bot_id)
            .into_iter()
            .flat_map(|entries| entries.values())
            .filter(|kept| {
                kept.value
                    .get("seq")
                    .and_then(Value::as_u64)
                    .unwrap_or_default()
                    < before
            })
            .collect();
        entries.sort_by_key(|kept| {
            kept.value
                .get("seq")
                .and_then(Value::as_u64)
                .unwrap_or_default()
        });
        entries
            .into_iter()
            .rev()
            .take(limit)
            .rev()
            .map(|kept| {
                let mut entry = kept.value.clone();
                entry["rev"] = json!(kept.rev);
                entry
            })
            .collect()
    }
}

pub(super) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn session_bot(entry: &Value, session: Option<&Value>, id: String) -> Value {
    let requests = entry.get("requests").and_then(Value::as_array);
    let status = if requests.is_some_and(|requests| !requests.is_empty()) {
        "needsInput"
    } else if entry.get("bucket").and_then(Value::as_str) == Some("running") {
        "working"
    } else {
        "idle"
    };
    let last = session.and_then(|session| {
        session
            .get("blocks")
            .and_then(Value::as_array)
            .and_then(|blocks| {
                blocks.iter().rev().find(|block| {
                    matches!(
                        block.get("role").and_then(Value::as_str),
                        Some("user" | "assistant")
                    ) && block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty())
                })
            })
    });
    let mut bot = json!({
        "id":id,"kind":"agent","name":entry.get("title").and_then(Value::as_str).unwrap_or("New chat"),
        "description":entry.get("projectLabel").and_then(Value::as_str).unwrap_or(""),
        "avatarColor":"gray","avatarShape":"squircle","backend":entry.get("harness").and_then(Value::as_str).unwrap_or("claude"),
        "cwd":entry.get("workCwd").and_then(Value::as_str).unwrap_or(""),
        "permission":"ask","section":entry.get("projectLabel").and_then(Value::as_str).unwrap_or("Chats"),
        "pinned":false,"hidden":false,"status":status,"activity":session.and_then(|session| session.get("activity").and_then(Value::as_str)).unwrap_or(""),
        "unread":0,"lastAt":last.and_then(|block| block.get("at")).and_then(Value::as_u64).or_else(|| entry.get("at").and_then(Value::as_u64)).unwrap_or(0),
        "createdAt":0,
    });
    if let Some(session) = session {
        if let Some(model) = session.get("modelId") {
            bot["model"] = model.clone();
        }
        if let Some(mode) = session.get("runtimeMode") {
            bot["mode"] = mode.clone();
        }
    }
    if let Some(last) = last {
        bot["lastMessage"] = json!(last
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect::<String>());
        if let Some(at) = last.get("at") {
            bot["lastAt"] = at.clone();
        }
    }
    bot
}

pub(super) fn block_entry(
    bot_id: &str,
    block: &Value,
    seq: usize,
    turn: usize,
    requests: &[Value],
    at: u64,
) -> Option<Value> {
    let id = format!("{bot_id}/{}", block.get("id").and_then(Value::as_str)?);
    let role = block
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let base = json!({"id":id,"seq":seq,"botId":bot_id,"turn":turn,"createdAt":at,"updatedAt":at});
    if let Some(approval) = block.get("approval") {
        let request_id = approval.get("requestId").cloned().unwrap_or(json!(0));
        let open = requests.iter().find(|request| {
            request.get("kind").and_then(Value::as_str) == Some("approval")
                && request.get("requestId") == Some(&request_id)
        });
        let decided = approval.get("decided").and_then(Value::as_str);
        let mut data = json!({
            "requestId":request_id,
            "title":open.and_then(|request| request.get("label")).and_then(Value::as_str).or_else(|| block.get("text").and_then(Value::as_str)).unwrap_or("Approval"),
            "toolKind":block.pointer("/tool/kind").and_then(Value::as_str).unwrap_or("other"),
            "options":[
                {"optionId":"allow","name":"Allow","kind":"allow_once"},
                {"optionId":"allowAll","name":"Allow all in this chat","kind":"allow_always"},
                {"optionId":"deny","name":"Deny","kind":"reject_once"},
            ],
            "status":if decided.is_some() { "answered" } else if open.is_some() { "pending" } else { "expired" },
            "selected":decided.filter(|decided| *decided != "cancelled"),
        });
        if let Some(detail) = open.and_then(|request| request.get("detail")) {
            data["detail"] = detail.clone();
        }
        if decided == Some("cancelled") {
            data["status"] = json!("expired");
        }
        let mut entry = base;
        entry["kind"] = json!("permission");
        entry["data"] = data;
        return Some(entry);
    }
    let (kind, data) = match role {
        "user" => {
            let mut data =
                json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default()});
            if let Some(files) = block.get("files").and_then(Value::as_array) {
                data["attachments"] = json!(files
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|name| json!({"name":name}))
                    .collect::<Vec<_>>());
            }
            ("user", data)
        }
        "assistant" => (
            "agent",
            json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default(),"final":block.get("streaming").and_then(Value::as_bool) != Some(true)}),
        ),
        "reasoning" => (
            "thought",
            json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default()}),
        ),
        "tool" => (
            "tool",
            json!({
                "title":block.pointer("/tool/label").and_then(Value::as_str).unwrap_or("Tool"),
                "toolKind":block.pointer("/tool/kind").and_then(Value::as_str).unwrap_or("other"),
                "status":block.pointer("/tool/status").and_then(Value::as_str).unwrap_or("in_progress"),
                "detail":block.pointer("/tool/detail").cloned().unwrap_or(Value::Null),
                "output":block.pointer("/tool/output").cloned().unwrap_or(Value::Null),
            }),
        ),
        "system" | "handoff"
            if block
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| !text.trim().is_empty()) =>
        {
            (
                "notice",
                json!({"text":block.get("text").and_then(Value::as_str).unwrap_or_default()}),
            )
        }
        _ => return None,
    };
    let mut entry = base;
    entry["kind"] = json!(kind);
    entry["data"] = data;
    Some(entry)
}

pub(super) fn session_entries(bot_id: &str, session: &Value) -> Vec<Value> {
    let requests = session
        .get("requests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let omitted = session
        .get("omitted")
        .and_then(Value::as_u64)
        .unwrap_or_default() as usize;
    let mut entries = Vec::new();
    let mut turn = 0;
    let mut last_at = 0;
    let mut count = omitted;
    for block in session
        .get("blocks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if block.get("role").and_then(Value::as_str) == Some("user") {
            turn += 1;
        }
        let at = block.get("at").and_then(Value::as_u64).unwrap_or(last_at);
        last_at = last_at.max(at);
        if let Some(entry) = block_entry(bot_id, block, count, turn, &requests, at) {
            entries.push(entry);
        }
        count += 1;
    }
    for request in requests
        .iter()
        .filter(|request| request.get("kind").and_then(Value::as_str) == Some("question"))
    {
        let request_id = request.get("requestId").cloned().unwrap_or(json!(0));
        let id = format!(
            "{bot_id}/question-{}",
            request_id.as_u64().unwrap_or_default()
        );
        let prompt = request.get("prompt").cloned().unwrap_or(json!({}));
        let questions = prompt
            .get("questions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let only = (questions.len() == 1).then(|| &questions[0]);
        let data = if let Some(question) = only.filter(|question| {
            !question
                .get("options")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
                && question.get("multiSelect").and_then(Value::as_bool) != Some(true)
        }) {
            let options = question.get("options").and_then(Value::as_array).unwrap();
            json!({
                "decision":true,"question":question.get("prompt").and_then(Value::as_str).unwrap_or(""),
                "text":question.get("prompt").and_then(Value::as_str).unwrap_or(""),
                "choices":options.iter().filter_map(|option| option.get("label").and_then(Value::as_str)).collect::<Vec<_>>(),
                "recommended":options.iter().position(|option| option.get("recommended").and_then(Value::as_bool) == Some(true)),
                "status":"pending","selected":null,"requestId":request_id,
                "questionId":question.get("id").and_then(Value::as_str).unwrap_or_default(),
                "optionIds":options.iter().filter_map(|option| option.get("id").and_then(Value::as_str)).collect::<Vec<_>>(),
            })
        } else {
            json!({"text":format!("{}\n\nAnswer this on the Mac.",questions.iter().filter_map(|question| question.get("prompt").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"))})
        };
        entries.push(json!({"id":id,"seq":count,"botId":bot_id,"kind":"notice","turn":turn,"data":data,"createdAt":last_at,"updatedAt":last_at}));
        count += 1;
    }
    entries
}
