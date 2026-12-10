//! The engine's state: the running host, its requests and event streams.

use super::*;

impl LocalEngine {
    pub(super) fn status(&self, enabled: bool) -> Status {
        let Ok(mut inner) = self.inner.lock() else {
            return Status {
                enabled,
                state: "failed",
                port: None,
                environment_id: None,
                pid: None,
                error: Some("The local engine is unavailable".into()),
            };
        };
        reap(&mut inner);
        let running = inner.running.as_ref();
        Status {
            enabled,
            state: if running.is_some() {
                "running"
            } else if inner.starting {
                "starting"
            } else if inner.error.is_some() && enabled {
                "failed"
            } else {
                "stopped"
            },
            port: running.map(|r| r.port),
            environment_id: running.map(|r| r.environment_id.clone()),
            pid: running.map(|r| r.child.id()),
            error: if running.is_none() && enabled {
                inner.error.clone()
            } else {
                None
            },
        }
    }

    pub(super) fn current(&self) -> Result<Option<Connection>, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "The local engine is unavailable")?;
        if inner.closed {
            return Err(QUITTING.into());
        }
        reap(&mut inner);
        Ok(inner.running.as_ref().map(Running::connection))
    }

    /// The running host, started first when there is none.
    pub(super) fn connection(
        &self,
        launch: &dyn Fn() -> Result<Launch, String>,
    ) -> Result<Connection, String> {
        if let Some(connection) = self.current()? {
            return Ok(connection);
        }
        let _start = self
            .start
            .lock()
            .map_err(|_| "The local engine is unavailable")?;
        if let Some(connection) = self.current()? {
            return Ok(connection);
        }
        let epoch = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "The local engine is unavailable")?;
            inner.starting = true;
            inner.error = None;
            inner.epoch
        };
        let started = launch().and_then(|launch| spawn(&launch, &new_token()?));
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "The local engine is unavailable")?;
        inner.starting = false;
        match started {
            Ok(running) if inner.epoch != epoch || inner.closed => {
                drop(inner);
                stop_process(running);
                Err(TURNED_OFF.into())
            }
            Ok(running) => {
                let connection = running.connection();
                inner.running = Some(running);
                Ok(connection)
            }
            Err(error) => {
                inner.error = Some(error.clone());
                Err(error)
            }
        }
    }

    /// Stops the host and its event streams. `close` keeps it from starting
    /// again, for the app's exit.
    pub(super) fn stop(&self, close: bool) {
        if let Ok(mut streams) = self.streams.lock() {
            for (_, stream) in streams.drain() {
                if let Ok(mut ended) = stream.ended.lock() {
                    *ended = Some(if close { QUITTING } else { TURNED_OFF });
                }
                stream.stop.store(true, Ordering::SeqCst);
            }
        }
        if let Some(stream) = self
            .surface_stream
            .lock()
            .ok()
            .and_then(|mut stream| stream.take())
        {
            stream.stop.store(true, Ordering::SeqCst);
        }
        let running = self.inner.lock().ok().and_then(|mut inner| {
            inner.epoch += 1;
            inner.closed |= close;
            inner.error = None;
            inner.running.take()
        });
        if let Some(running) = running {
            stop_process(running);
        }
    }

    pub fn shutdown(&self) {
        self.stop(true);
    }

    /// Drops a host that refused a connection, so the next request restarts
    /// it. Another thread may have replaced it meanwhile; that one is kept.
    pub(super) fn forget(&self, connection: &Connection) {
        let stale = self.inner.lock().ok().and_then(|mut inner| {
            let same = inner
                .running
                .as_ref()
                .is_some_and(|running| running.token == connection.token);
            same.then(|| inner.running.take()).flatten()
        });
        if let Some(running) = stale {
            stop_process(running);
        }
    }

    pub(super) fn request(
        &self,
        launch: &dyn Fn() -> Result<Launch, String>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let connection = self.connection(launch)?;
        let call = |connection: &Connection, params: Value| {
            remote::rpc(
                &connection.endpoint,
                &connection.token,
                Some(&connection.environment_id),
                method,
                params,
            )
        };
        match call(&connection, params.clone()) {
            // A refused connection never reached the host, so retrying on a
            // restarted one cannot apply a command twice.
            Err(error) if error.starts_with("Machine is unreachable") => {
                self.forget(&connection);
                call(&self.connection(launch)?, params).map_err(local_error)
            }
            result => result.map_err(local_error),
        }
    }

    pub(super) fn register_stream(
        &self,
        stream_id: &str,
        owner: &str,
    ) -> Result<(u64, Arc<AtomicBool>, StreamEnd), String> {
        let stop = Arc::new(AtomicBool::new(false));
        let ended: StreamEnd = Arc::new(Mutex::new(None));
        let generation = self.stream_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let mut streams = self
            .streams
            .lock()
            .map_err(|_| "Event streams are unavailable")?;
        if let Some(old) = streams.insert(
            stream_id.to_string(),
            EventStream {
                generation,
                stop: stop.clone(),
                ended: ended.clone(),
                owner: owner.to_string(),
            },
        ) {
            old.stop.store(true, Ordering::SeqCst);
        }
        Ok((generation, stop, ended))
    }

    /// Whether this reader still owns `stream_id`; removes it when it does.
    pub(super) fn finish_stream(&self, stream_id: &str, generation: u64) -> bool {
        let Ok(mut streams) = self.streams.lock() else {
            return false;
        };
        if streams.get(stream_id).map(|s| s.generation) != Some(generation) {
            return false;
        }
        streams.remove(stream_id);
        true
    }

    pub(super) fn close_stream(&self, stream_id: &str) {
        if let Some(stream) = self
            .streams
            .lock()
            .ok()
            .and_then(|mut s| s.remove(stream_id))
        {
            stream.stop.store(true, Ordering::SeqCst);
        }
    }

    pub(super) fn close_window_streams(&self, label: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            streams.retain(|_, stream| {
                let owned = stream.owner == label;
                if owned {
                    stream.stop.store(true, Ordering::SeqCst);
                }
                !owned
            });
        }
    }

    /// One host event reader for every surface, owned by no webview. A short
    /// interruption reconnects while this is still the same host process.
    pub(super) fn ensure_surface_stream(&self, app: &AppHandle) {
        let Ok(Some(connection)) = self.current() else {
            return;
        };
        let generation = self.stream_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let stop = Arc::new(AtomicBool::new(false));
        {
            let Ok(mut current) = self.surface_stream.lock() else {
                return;
            };
            if current.is_some() {
                return;
            }
            *current = Some(SurfaceStream {
                generation,
                stop: stop.clone(),
            });
        }
        let app = app.clone();
        std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let Ok(url) = remote::events_url(
                    &connection.endpoint,
                    &connection.environment_id,
                    None,
                    None,
                ) else {
                    break;
                };
                match remote::open_events(&url, &connection.token) {
                    Ok(response) => {
                        let _ = remote::pump_events(
                            response.into_reader(),
                            &stop,
                            remote::EVENTS_IDLE_LIMIT,
                            |event, data| surface_event(&app, event, data),
                        );
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(250)),
                }
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let same_host = app
                    .try_state::<LocalEngine>()
                    .and_then(|state| state.current().ok().flatten())
                    .is_some_and(|current| current.token == connection.token);
                if !same_host {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            let superseded = app
                .try_state::<LocalEngine>()
                .and_then(|state| {
                    state.surface_stream.lock().ok().map(|mut current| {
                        let generation_now = current.as_ref().map(|stream| stream.generation);
                        if generation_now == Some(generation) {
                            *current = None;
                        }
                        generation_now.is_some_and(|current| current != generation)
                    })
                })
                .unwrap_or(false);
            if !superseded {
                crate::control::local_engine_stopped(&app);
            }
        });
    }
}
