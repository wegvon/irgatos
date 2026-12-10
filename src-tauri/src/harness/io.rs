use super::*;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct HarnessLine {
    pub(super) session_id: String,
    pub(super) line: String,
}

/// Stdout lines in arrival order; one event carries every line from a window.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct HarnessLines {
    pub(super) session_id: String,
    pub(super) lines: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct HarnessExit {
    pub(super) session_id: String,
    pub(super) code: Option<i32>,
    pub(super) pid: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct HarnessSseBatch {
    pub(super) session_id: String,
    pub(super) events: Vec<String>,
}

/// Each `emit` is a JS eval in every window, and a streaming agent prints a
/// line per token. Coalesce to about one hop per frame, like `pty-data`.
pub(super) const OUTPUT_COALESCE: Duration = Duration::from_millis(16);
/// Headless runs (Auto Review) may ask for a calmer window; clamped to this.
pub(super) const OUTPUT_COALESCE_RANGE_MS: std::ops::RangeInclusive<u64> = 16..=500;

/// The batching window a spawn asked for, defaulting to `OUTPUT_COALESCE`.
pub(super) fn output_coalesce(requested_ms: Option<u64>) -> Duration {
    requested_ms.map_or(OUTPUT_COALESCE, |ms| {
        Duration::from_millis(ms.clamp(
            *OUTPUT_COALESCE_RANGE_MS.start(),
            *OUTPUT_COALESCE_RANGE_MS.end(),
        ))
    })
}
/// A huge tool result shouldn't hold back the lines queued behind it.
pub(super) const OUTPUT_BATCH_BYTES: usize = 1 << 20;
/// How long an exit waits for its last output. A grandchild that inherited
/// stdout can hold the pipe open after the agent itself has gone.
pub(super) const OUTPUT_DRAIN_WAIT: Duration = Duration::from_millis(500);

/// Hands `emit` batches of the items sent on the returned channel. After an
/// idle stretch the first item goes out at once; a burst then waits out the
/// rest of the window. The receiver fires once everything sent has gone out.
pub(super) fn spawn_output_batcher<F>(
    window: Duration,
    mut emit: F,
) -> (mpsc::Sender<String>, mpsc::Receiver<()>)
where
    F: FnMut(Vec<String>) + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<String>();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let mut last_emit: Option<Instant> = None;
        while let Ok(first) = rx.recv() {
            let mut bytes = first.len();
            let mut batch = vec![first];
            if let Some(deadline) = last_emit.map(|at| at + window) {
                while bytes < OUTPUT_BATCH_BYTES {
                    let Some(wait) = deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    match rx.recv_timeout(wait) {
                        Ok(item) => {
                            bytes += item.len();
                            batch.push(item);
                        }
                        Err(_) => break,
                    }
                }
            }
            while bytes < OUTPUT_BATCH_BYTES {
                let Ok(item) = rx.try_recv() else { break };
                bytes += item.len();
                batch.push(item);
            }
            emit(batch);
            last_emit = Some(Instant::now());
        }
        let _ = done_tx.send(());
    });
    (tx, done_rx)
}

/// A child that stops draining stdin can block `write_all` for minutes, so the
/// write runs on the blocking pool — never on an async worker or the IPC path,
/// where it would starve `harness_kill` and make the wedged child unrecoverable.
#[tauri::command]
pub async fn harness_write(
    host: State<'_, HarnessHost>,
    session_id: String,
    line: String,
) -> Result<(), String> {
    let live = host
        .get(&session_id)
        .ok_or_else(|| "Harness process is not running".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut stdin = live.stdin.lock().unwrap_or_else(|e| e.into_inner());
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Failed to write to harness: {e}"))
    })
    .await
    .map_err(|e| format!("Harness write task failed: {e}"))?
}
