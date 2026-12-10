//! The main window's side of the link: relaying calls and pairing questions.
use super::*;

/// The main window's side of the link.
pub(super) struct WindowBackend {
    pub(super) app: AppHandle,
    pub(super) pending: Pending,
    pub(super) events: broadcast::Sender<Value>,
}

/// Keeps a request in `pending` exactly as long as its answer can still be awaited:
/// it is removed when the wait ends and also when the phone drops the call (it
/// disconnected or gave up) before the window answered.
pub(super) struct PendingEntry {
    pub(super) pending: Pending,
    pub(super) id: String,
}

impl PendingEntry {
    pub(super) fn register(pending: &Pending, id: String) -> (Self, oneshot::Receiver<Value>) {
        let (tx, rx) = oneshot::channel();
        lock(pending).insert(id.clone(), tx);
        let entry = Self {
            pending: pending.clone(),
            id,
        };
        (entry, rx)
    }
}

impl Drop for PendingEntry {
    fn drop(&mut self) {
        lock(&self.pending).remove(&self.id);
    }
}

/// The window's answer to a registered request, or an error the phone can show.
pub(super) async fn await_reply(
    entry: PendingEntry,
    rx: oneshot::Receiver<Value>,
    delivered: bool,
    wait: Duration,
) -> Result<Value, ApiError> {
    let reply = if delivered {
        tokio::time::timeout(wait, rx)
            .await
            .ok()
            .and_then(Result::ok)
    } else {
        None
    };
    drop(entry);
    let Some(reply) = reply else {
        let message = if delivered {
            "Irgatos did not answer in time. Is its window open on the Mac?"
        } else {
            "The Irgatos window is closed on the Mac."
        };
        return Err(ApiError::new(503, message));
    };
    if reply["ok"] == true {
        return Ok(reply["result"].clone());
    }
    let status = reply["status"]
        .as_u64()
        .and_then(|s| u16::try_from(s).ok())
        .unwrap_or(400);
    Err(ApiError::new(
        status,
        reply["error"]
            .as_str()
            .unwrap_or("Irgatos could not do that."),
    ))
}

pub(super) fn use_local_engine<R: tauri::Runtime>(
    app: &AppHandle<R>,
    kind: &str,
    running: bool,
) -> bool {
    app.get_webview_window(WINDOW).is_none() && kind != "pair" && running
}

pub(super) fn native_bot(app: &AppHandle, host: &PhoneLinkHost, bot_id: &str) -> bool {
    if let Some(session_id) = bot_id.strip_prefix("s-") {
        return crate::local_engine::is_surface_session(app, session_id);
    }
    let state = lock(&host.engine.state);
    state.new_chats.contains_key(bot_id) || state.chat_bots.values().any(|mapped| mapped == bot_id)
}

pub(super) fn native_request(app: &AppHandle, host: &PhoneLinkHost, request: &Request) -> bool {
    if request.kind == "catchUp" {
        return true;
    }
    let Some(method) = request.method.as_deref() else {
        return false;
    };
    if matches!(method, "hello" | "history" | "createBot") {
        return true;
    }
    let bot_id = match method {
        "respondPermission" | "respondDecision" => request
            .body
            .get("entryId")
            .and_then(Value::as_str)
            .and_then(|id| id.split('/').next()),
        "send" | "stop" | "upload" | "deleteBot" => {
            request.body.get("botId").and_then(Value::as_str)
        }
        "updateBot" => request
            .body
            .get("id")
            .or_else(|| request.body.get("botId"))
            .and_then(Value::as_str),
        _ => None,
    };
    bot_id.is_some_and(|id| native_bot(app, host, id))
}

impl WindowBackend {
    pub(super) fn ask(
        &self,
        request: Request,
        wait: Duration,
    ) -> BoxFuture<'static, Result<Value, ApiError>> {
        let native = use_local_engine(
            &self.app,
            request.kind,
            crate::local_engine::running(&self.app),
        ) || (crate::web_access::hybrid_phone_active(&self.app)
            && native_request(&self.app, &self.app.state::<PhoneLinkHost>(), &request));
        if !native {
            return self.ask_window(request, wait);
        }
        let app = self.app.clone();
        Box::pin(async move {
            tauri::async_runtime::spawn_blocking(move || {
                let host = app.state::<PhoneLinkHost>();
                engine_request(&host, &mut LocalPhoneActions { app: &app }, request)
            })
            .await
            .map_err(|_| ApiError::new(503, "The local engine did not answer."))?
        })
    }

    /// Hands a request to the main window; its answer, or an error the phone can show.
    pub(super) fn ask_window(
        &self,
        mut request: Request,
        wait: Duration,
    ) -> BoxFuture<'static, Result<Value, ApiError>> {
        let id = uuid::Uuid::new_v4().to_string();
        request.id = id.clone();
        let (entry, rx) = PendingEntry::register(&self.pending, id);
        let delivered = self.app.get_webview_window(WINDOW).is_some()
            && self.app.emit_to(WINDOW, EVENT, request).is_ok();
        Box::pin(await_reply(entry, rx, delivered, wait))
    }
}

pub(super) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Backend for WindowBackend {
    fn call(
        &self,
        device: &Device,
        method: &str,
        body: Value,
    ) -> BoxFuture<'static, Result<Value, ApiError>> {
        let request = Request {
            id: String::new(),
            kind: "call",
            method: Some(method.to_owned()),
            body,
            device: Some(device.into()),
        };
        self.ask(request, CALL_TIMEOUT)
    }

    /// `events`: subscribed to the live events first, then the window's catch-up after
    /// `since`, then live. Duplicates are fine: the app upserts by id and rev.
    fn subscribe(
        &self,
        device: &Device,
        kind: &str,
        body: &Value,
    ) -> Result<BoxStream<'static, Value>, ApiError> {
        if kind != "events" {
            return Err(ApiError::not_found(kind));
        }
        let live = self.events.subscribe();
        let catch_up = self.ask(
            Request {
                id: String::new(),
                kind: "catchUp",
                method: None,
                body: body.clone(),
                device: Some(device.into()),
            },
            CALL_TIMEOUT,
        );
        let tail = futures::stream::unfold(Some(live), |live| async move {
            let mut live = live?;
            match live.recv().await {
                Ok(event) => Some((event, Some(live))),
                // Fell behind: the phone starts over from its last rev.
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    Some((json!({"type": "resync"}), None))
                }
                Err(broadcast::error::RecvError::Closed) => None,
            }
        });
        let mut tail = Some(tail);
        // Without its catch-up (the window closed or slow) the stream ends; the phone retries.
        let stream =
            futures::stream::once(catch_up).flat_map(move |reply| match (reply, tail.take()) {
                (Ok(Value::Array(events)), Some(tail)) => {
                    futures::stream::iter(events).chain(tail).boxed()
                }
                _ => futures::stream::empty().boxed(),
            });
        Ok(stream.boxed())
    }

    fn ask_pairing(&self, q: PairQuestion) -> BoxFuture<'static, bool> {
        let body = json!({"name": q.name, "platform": q.platform, "checkCode": q.check_code, "deviceKey": q.device_key});
        let answer = self.ask(
            Request {
                id: String::new(),
                kind: "pair",
                method: None,
                body,
                device: None,
            },
            PAIR_TIMEOUT,
        );
        Box::pin(async move { answer.await.is_ok_and(|v| v["allow"] == true) })
    }
}
