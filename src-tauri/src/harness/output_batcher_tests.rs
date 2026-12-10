use super::*;

type Batches = Arc<Mutex<Vec<Vec<String>>>>;

fn collect() -> (mpsc::Sender<String>, mpsc::Receiver<()>, Batches) {
    let batches = Arc::new(Mutex::new(Vec::new()));
    let sink = batches.clone();
    let (tx, drained) = spawn_output_batcher(OUTPUT_COALESCE, move |batch| {
        sink.lock().unwrap().push(batch)
    });
    (tx, drained, batches)
}

#[test]
fn an_idle_stream_sends_its_first_line_at_once() {
    let (tx, _drained, batches) = collect();
    tx.send("first".into()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while batches.lock().unwrap().is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(*batches.lock().unwrap(), vec![vec!["first".to_string()]]);
}

#[test]
fn a_burst_shares_one_event_and_drains_before_done() {
    let (tx, drained, batches) = collect();
    tx.send("lead".into()).unwrap();
    while batches.lock().unwrap().is_empty() {
        thread::sleep(Duration::from_millis(1));
    }
    for i in 0..100 {
        tx.send(format!("line {i}")).unwrap();
    }
    drop(tx);
    drained.recv_timeout(Duration::from_secs(5)).unwrap();
    let batches = batches.lock().unwrap();
    assert!(batches.len() <= 3, "{} batches", batches.len());
    let lines: Vec<String> = batches.iter().flatten().cloned().collect();
    let expected: Vec<String> = std::iter::once("lead".to_string())
        .chain((0..100).map(|i| format!("line {i}")))
        .collect();
    assert_eq!(lines, expected);
}

#[test]
fn a_large_line_closes_its_batch() {
    let (tx, drained, batches) = collect();
    tx.send("x".repeat(OUTPUT_BATCH_BYTES)).unwrap();
    tx.send("after".into()).unwrap();
    drop(tx);
    drained.recv_timeout(Duration::from_secs(5)).unwrap();
    let batches = batches.lock().unwrap();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[1], vec!["after".to_string()]);
}

#[test]
fn a_requested_window_is_clamped_and_defaults_to_one_frame() {
    assert_eq!(output_coalesce(None), OUTPUT_COALESCE);
    assert_eq!(output_coalesce(Some(200)), Duration::from_millis(200));
    assert_eq!(output_coalesce(Some(0)), Duration::from_millis(16));
    assert_eq!(output_coalesce(Some(60_000)), Duration::from_millis(500));
}

#[test]
fn a_wider_window_folds_a_slow_trickle_into_fewer_events() {
    let batches: Batches = Arc::new(Mutex::new(Vec::new()));
    let sink = batches.clone();
    let (tx, drained) = spawn_output_batcher(output_coalesce(Some(200)), move |batch| {
        sink.lock().unwrap().push(batch)
    });
    // One line every 20ms for ~300ms: a 16ms window would emit each one.
    for i in 0..15 {
        tx.send(format!("token {i}")).unwrap();
        thread::sleep(Duration::from_millis(20));
    }
    drop(tx);
    drained.recv_timeout(Duration::from_secs(5)).unwrap();
    let batches = batches.lock().unwrap();
    assert!(batches.len() <= 4, "{} batches", batches.len());
    assert_eq!(batches.iter().flatten().count(), 15);
}

#[test]
fn sse_events_split_on_blank_lines() {
    let stream = ": ping\ndata: one\n\ndata: two\ndata: lines\n\n";
    let mut events = Vec::new();
    read_sse(stream.as_bytes(), &AtomicBool::new(false), |data| {
        events.push(data)
    });
    assert_eq!(events, vec!["one".to_string(), "two\nlines".to_string()]);
}

/// A kept (macOS Claude) agent must honour the spawn's window too: a headless
/// Auto Review reviewer asked for 200ms but used to stream at one hop per line.
#[cfg(unix)]
#[test]
fn a_kept_agent_uses_the_requested_window() {
    use tauri::Listener;

    let dir = std::env::temp_dir().join(format!("irgat-kept-batch-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let files = crate::kept::Files { dir: dir.clone() };
    std::fs::write(files.out(), "").unwrap();
    std::fs::write(files.err(), "").unwrap();

    let app = tauri::test::mock_app();
    let emits = Arc::new(Mutex::new(Vec::<usize>::new()));
    let sink = emits.clone();
    app.listen(STDOUT_EVENT, move |event| {
        let payload: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
        sink.lock()
            .unwrap()
            .push(payload["lines"].as_array().unwrap().len());
    });

    follow_kept(
        app.handle().clone(),
        "kept-batch".into(),
        std::process::id(),
        crate::kept::Files { dir: dir.clone() },
        0,
        0,
        Arc::new(AtomicBool::new(false)),
        output_coalesce(Some(200)),
    );
    // One token line every 20ms for ~300ms, like `--include-partial-messages`.
    let mut out = std::fs::OpenOptions::new()
        .append(true)
        .open(files.out())
        .unwrap();
    for i in 0..15 {
        writeln!(out, "token {i}").unwrap();
        out.flush().unwrap();
        thread::sleep(Duration::from_millis(20));
    }
    std::fs::write(files.exit(), "0").unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while emits.lock().unwrap().iter().sum::<usize>() < 15 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    let emits = emits.lock().unwrap();
    assert_eq!(emits.iter().sum::<usize>(), 15);
    assert!(emits.len() <= 4, "{} emits", emits.len());
    let _ = std::fs::remove_dir_all(&dir);
}
