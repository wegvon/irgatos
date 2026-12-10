//! A fake host for surface tests in other modules.

use super::*;
use std::io::Read;
use std::net::{TcpListener, TcpStream};

pub(crate) static LISTENING: Mutex<()> = Mutex::new(());

pub(crate) struct FakeSurfaceHost {
    pub(crate) port: u16,
    state: Arc<Mutex<FakeState>>,
    stop: Arc<AtomicBool>,
    listener: Option<std::thread::JoinHandle<()>>,
}

struct FakeState {
    sessions: HashMap<String, Value>,
    revision: u64,
    last_session: String,
    queue_steer: bool,
}

fn snapshot() -> Value {
    json!({
        "projectId":"p1","revision":4,"runId":"run-1","status":"running","updatedAt":50,
        "session":{
            "id":"s1","cwd":"/repo","harness":"claude","model":"claude:test","modelSettings":{"effort":"low"},
            "runtimeMode":"supervised","title":"Fix the bug","busy":true,
            "blocks":[
                {"id":"u1","role":"user","text":"Fix it","startedAt":10},
                {"id":"a1","role":"tool","text":"Run tests","startedAt":11,"tool":{"title":"Run tests","kind":"shell","status":"pending","detail":"npm test"},"approval":{"requestId":7,"askedAt":12}},
            ],
            "pendingQuestion":{"requestId":8,"questions":[{"id":"q","prompt":"Continue?","multiSelect":false,"options":[{"id":"yes","label":"Yes"}]}]},
        },
    })
}

impl FakeSurfaceHost {
    pub(crate) fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let state = Arc::new(Mutex::new(FakeState {
            sessions: HashMap::from([("s1".to_string(), snapshot())]),
            revision: 0,
            last_session: "s1".into(),
            queue_steer: false,
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_state = state.clone();
        let thread_stop = stop.clone();
        let handle = std::thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let state = thread_state.clone();
                        let stop = thread_stop.clone();
                        std::thread::spawn(move || serve(stream, state, stop));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            port,
            state,
            stop,
            listener: Some(handle),
        }
    }

    pub(crate) fn queue_steer(&self) {
        self.state.lock().unwrap().queue_steer = true;
    }

    pub(crate) fn session(&self, id: &str) -> Value {
        self.state.lock().unwrap().sessions[id].clone()
    }

    pub(crate) fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        remote::rpc(
            &format!("http://127.0.0.1:{}", self.port),
            "test-token",
            Some("env-test"),
            method,
            params,
        )
    }
}

impl Drop for FakeSurfaceHost {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Some(listener) = self.listener.take() {
            let _ = listener.join();
        }
    }
}

fn response(mut stream: TcpStream, status: u16, value: Value) {
    let body = value.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn serve(mut stream: TcpStream, state: Arc<Mutex<FakeState>>, stop: Arc<AtomicBool>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut first = String::new();
    if reader.read_line(&mut first).unwrap_or(0) == 0 {
        return;
    }
    let mut length = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
            break;
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
    }
    if first.starts_with("GET /events") {
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: connected\n\n"
        );
        let mut sent = u64::MAX;
        while !stop.load(Ordering::SeqCst) {
            let (revision, session) = {
                let state = state.lock().unwrap();
                (state.revision, state.last_session.clone())
            };
            let frame = if sent != revision {
                sent = revision;
                format!("event: session\ndata: {{\"sessionId\":\"{session}\"}}\n\n")
            } else {
                ": keepalive\n\n".into()
            };
            if stream
                .write_all(frame.as_bytes())
                .and_then(|()| stream.flush())
                .is_err()
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        return;
    }
    let mut body = vec![0; length];
    if reader.read_exact(&mut body).is_err() {
        return;
    }
    let request: Value = serde_json::from_slice(&body).unwrap();
    let method = request["method"].as_str().unwrap();
    let params = request["params"].clone();
    let result = rpc(&state, method, params);
    match result {
        Ok(result) => response(stream, 200, json!({"result":result})),
        Err(error) => response(stream, 400, json!({"error":error})),
    }
}

fn rpc(state: &Arc<Mutex<FakeState>>, method: &str, params: Value) -> Result<Value, String> {
    if method == "projects.list" {
        return Ok(json!([{"id":"p1","cwd":"/repo","name":"Repo"}]));
    }
    if method == "models.list" {
        return Ok(json!({"models":{
            "claude":[{"id":"claude:test","name":"Test Claude","settings":[{"id":"effort","kind":"select","value":"low","options":[{"value":"low"},{"value":"high"}]}]}],
            "antigravity":[{"id":"antigravity:test","name":"Test Antigravity"}],
            "vibe":[{"id":"vibe:test","name":"Test Vibe"}],
        },"errors":{}}));
    }
    if method == "git.worktrees" {
        return Ok(json!([{"path":"/repo-copy","branch":"feature","isMain":false}]));
    }
    if method == "git.worktreeRemove" {
        return Ok(json!({"removed":true}));
    }
    let mut state = state.lock().unwrap();
    match method {
        "sessions.list" => {
            let project = params["projectId"].as_str().unwrap_or_default();
            Ok(json!(state
                .sessions
                .values()
                .filter(|session| session["projectId"] == project)
                .map(|session| json!({"id":session["session"]["id"]}))
                .collect::<Vec<_>>()))
        }
        "sessions.sync" => state
            .sessions
            .get(params["sessionId"].as_str().unwrap_or_default())
            .cloned()
            .map(|value| json!({"kind":"snapshot","value":value}))
            .ok_or_else(|| "Unknown session".into()),
        "sessions.update" => {
            let session = state
                .sessions
                .get_mut(params["sessionId"].as_str().unwrap_or_default())
                .ok_or("Unknown session")?;
            if let Some(title) = params.get("title") {
                session["session"]["title"] = title.clone();
            }
            let updated = session.clone();
            state.revision += 1;
            Ok(updated)
        }
        "sessions.delete" => {
            let id = params["sessionId"].as_str().unwrap_or_default();
            state.sessions.remove(id).ok_or("Unknown session")?;
            state.revision += 1;
            state.last_session = id.into();
            Ok(json!({"deleted":true}))
        }
        "commands.dispatch" => {
            let kind = params["type"].as_str().unwrap_or_default();
            let id = if kind == "create" {
                "created-1".to_string()
            } else {
                params["sessionId"].as_str().unwrap_or_default().to_string()
            };
            if kind == "create" {
                let mut created = snapshot();
                created["session"] = json!({
                    "id":id,"cwd":"/repo","harness":params["harness"],"model":params["model"],
                    "modelSettings":{},"runtimeMode":params["runtimeMode"],"title":"New remote session","blocks":[],
                });
                created["status"] = json!("idle");
                created["runId"] = Value::Null;
                state.sessions.insert(id.clone(), created);
            }
            let queue_steer = state.queue_steer;
            let session = state.sessions.get_mut(&id).ok_or("Unknown session")?;
            match kind {
                "steer" if queue_steer => {}
                "send" | "steer" => {
                    let command_id = params["commandId"].clone();
                    session["session"]["blocks"].as_array_mut().unwrap().push(
                        json!({"id":command_id,"role":"user","text":params["text"],"startedAt":60}),
                    );
                    session["status"] = json!("running");
                    session["runId"] = json!("run-1");
                    session["session"]["busy"] = json!(true);
                }
                "approve" => {
                    for block in session["session"]["blocks"].as_array_mut().unwrap() {
                        if block.pointer("/approval/requestId") == params.get("requestId") {
                            block["approval"]["decided"] = params["decision"].clone();
                        }
                    }
                }
                "answer" => session["session"]["pendingQuestion"] = Value::Null,
                "cancel" => {
                    session["status"] = json!("idle");
                    session["runId"] = Value::Null;
                    session["session"]["busy"] = json!(false);
                }
                "configure" => {
                    session["session"]["model"] = params["model"].clone();
                    session["session"]["modelSettings"] = params["modelSettings"].clone();
                    session["session"]["runtimeMode"] = params["runtimeMode"].clone();
                }
                _ => {}
            }
            session["revision"] = json!(session["revision"].as_u64().unwrap_or_default() + 1);
            let revision = session["revision"].clone();
            state.revision += 1;
            state.last_session = id.clone();
            Ok(json!({"commandId":params["commandId"],"sessionId":id,"revision":revision}))
        }
        _ => Err(format!("unexpected {method}")),
    }
}
