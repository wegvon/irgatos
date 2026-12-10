use super::*;

pub(super) fn server_message(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    ["msg", "message", "detail", "error"]
        .iter()
        .find_map(|field| value.get(field).and_then(Value::as_str))
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(|message| clip(message, MAX_ERROR_CHARS))
}

pub(super) const TIMED_OUT: &str = "MemoryBear did not answer in time";

/// Whose memory a recall reads.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Scope {
    Own,
    OwnAndTeam,
    Team,
}

pub(super) struct Client {
    pub(super) base: Url,
    pub(super) key: String,
    pub(super) key_tag: String,
    pub(super) agent: ureq::Agent,
}

impl Client {
    pub(super) fn new(endpoint: &str, key: &str) -> Result<Self, String> {
        let key = key.trim();
        if key.is_empty() {
            return Err("Add a MemoryBear API key first".into());
        }
        let base = base_url(endpoint)?;
        // A redirect could carry the key to another host.
        let mut agent = ureq::AgentBuilder::new().redirects(0);
        if base.scheme() == "http" && matches!(base.host(), Some(Host::Domain(_))) {
            // Checked on the addresses actually connected to, so a name that
            // looks private but resolves publicly never gets the key.
            agent =
                agent.resolver(|netloc: &str| only_private(netloc.to_socket_addrs()?.collect()));
        }
        Ok(Self {
            base,
            key: key.to_string(),
            key_tag: key_fingerprint(key),
            agent: agent.build(),
        })
    }

    /// One `/v1` call; returns the reply's `data`.
    pub(super) fn post(
        &self,
        route: &str,
        body: &Value,
        deadline: Instant,
    ) -> Result<Value, String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(TIMED_OUT.into());
        }
        let response = self
            .agent
            .post(&api(&self.base, route))
            .timeout(remaining)
            .set("Authorization", &format!("Bearer {}", self.key))
            .set("Content-Type", "application/json")
            .set("Accept", "application/json")
            // MemoryBear labels entities and summaries in Chinese without it.
            .set("X-Language-Type", "en")
            .send_string(&body.to_string());
        let raw = match response {
            Ok(response) if response.status() >= 300 => {
                return Err(format!(
                    "MemoryBear answered {} instead of a reply; use its final address",
                    response.status()
                ))
            }
            Ok(response) => response
                .into_string()
                .map_err(|_| "MemoryBear sent an unreadable reply".to_string())?,
            Err(ureq::Error::Status(401 | 403, _)) => {
                return Err("MemoryBear rejected the API key".into())
            }
            Err(ureq::Error::Status(code, response)) => {
                let detail = server_message(&response.into_string().unwrap_or_default());
                return Err(match detail {
                    Some(detail) => format!("MemoryBear answered {code}: {detail}"),
                    None => format!("MemoryBear answered {code}"),
                });
            }
            Err(ureq::Error::Transport(error)) => {
                return Err(
                    if Instant::now() >= deadline || error.to_string().contains("timed out") {
                        TIMED_OUT.into()
                    } else {
                        format!("Could not reach MemoryBear ({})", error.kind())
                    },
                )
            }
        };
        envelope(&raw)
    }

    /// The MemoryBear end user for `other_id`, created on first use.
    pub(super) fn end_user(
        &self,
        other_id: &str,
        name: &str,
        deadline: Instant,
    ) -> Result<String, String> {
        if let Some(id) = cached_end_user(self, other_id) {
            return Ok(id);
        }
        let data = self.post(
            "end_user/create",
            &json!({"other_id": other_id, "other_name": name}),
            deadline,
        )?;
        let id = ["end_user_id", "id"]
            .iter()
            .find_map(|field| data.get(field).and_then(Value::as_str))
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or("MemoryBear did not return an end user id")?
            .to_string();
        remember_end_user(self, other_id, &id);
        Ok(id)
    }

    /// Runs `call` with `other_id`'s end user. A cached id the server no
    /// longer knows is dropped and created again, once.
    pub(super) fn with_end_user<T>(
        &self,
        other: (&str, &str),
        deadline: Instant,
        call: impl Fn(&str) -> Result<T, String>,
    ) -> Result<T, String> {
        let was_cached = cached_end_user(self, other.0).is_some();
        let id = self.end_user(other.0, other.1, deadline)?;
        match call(&id) {
            Err(error) if was_cached && missing_end_user(&error) => {
                forget_end_user(self, other.0);
                let id = self.end_user(other.0, other.1, deadline)?;
                call(&id)
            }
            result => result,
        }
    }

    /// One end user's recall, attributed to `source` alone.
    pub(super) fn read_one(
        &self,
        other: (&str, &str),
        query: &str,
        strategy: &str,
        rerank: bool,
        deadline: Instant,
    ) -> Result<(Option<String>, Vec<Value>), String> {
        self.with_end_user(other, deadline, |id| {
            let data = self.post(
                "memory/read/sync",
                &json!({
                    "message": query,
                    "search_switch": strategy,
                    "end_user_id": id,
                    "enable_rerank": rerank,
                }),
                deadline,
            )?;
            Ok(parse_part(&data, id))
        })
    }

    /// The memories `scope` asks for, each read on its own so nothing from
    /// `irgat:team` is ever labelled as the Irgat's, and a team-only search
    /// never depends on the Irgat's own end user.
    pub(super) fn recall(
        &self,
        irgat: (&str, &str),
        scope: Scope,
        query: &str,
        strategy: &str,
        rerank: bool,
        deadline: Instant,
    ) -> Result<MemoryBearRecallResult, String> {
        let started = Instant::now();
        let none = || (None, Vec::new());
        let own = match scope {
            Scope::Team => none(),
            _ => self.read_one(irgat, query, strategy, rerank, deadline)?,
        };
        let team = match scope {
            Scope::Own => none(),
            _ => self.read_one(
                (TEAM_OTHER_ID, TEAM_NAME),
                query,
                strategy,
                rerank,
                deadline,
            )?,
        };
        let mut result = combine_recall(own, team);
        result.latency_ms = started.elapsed().as_millis() as u64;
        Ok(result)
    }

    pub(super) fn ingest(
        &self,
        end_user: (&str, &str),
        conversation_id: &str,
        messages: &[OutgoingMessage],
        deadline: Instant,
    ) -> Result<(), String> {
        self.with_end_user(end_user, deadline, |id| {
            self.post(
                "memory/write",
                &json!({
                    "end_user_id": id,
                    "conversation_id": conversation_id,
                    "messages": messages,
                }),
                deadline,
            )
            .map(|_| ())
        })
    }
}

/// `{"code":0,"data":…}`: the data, or the server's message for another code.
pub(super) fn envelope(raw: &str) -> Result<Value, String> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|_| "MemoryBear sent a reply that is not JSON".to_string())?;
    let code = value.get("code").and_then(Value::as_i64).unwrap_or(0);
    if code != 0 {
        return Err(match server_message(raw) {
            Some(message) => format!("MemoryBear refused the request ({code}): {message}"),
            None => format!("MemoryBear refused the request ({code})"),
        });
    }
    Ok(value.get("data").cloned().unwrap_or(value))
}
