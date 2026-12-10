//! The few read-only numbers Settings › Diagnostics › System health needs
//! that `app_diagnostics` does not carry: this process's resident memory, the
//! duty heartbeat and how MemoryBear's last recall went.
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallOutcome {
    pub at_ms: u64,
    pub latency_ms: Option<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemHealth {
    /// Resident memory of the app process; None where it cannot be read.
    rss_bytes: Option<u64>,
    duty: crate::duty::DutyStatus,
    /// None until the first recall since launch.
    last_recall: Option<RecallOutcome>,
}

static LAST_RECALL: Mutex<Option<RecallOutcome>> = Mutex::new(None);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Called by `memory_bear_recall` with its latency or its error.
pub fn record_recall(outcome: Result<u64, &str>) {
    let (latency_ms, error) = match outcome {
        Ok(latency) => (Some(latency), None),
        Err(error) => (None, Some(error.to_owned())),
    };
    *LAST_RECALL.lock().unwrap_or_else(PoisonError::into_inner) = Some(RecallOutcome {
        at_ms: now_ms(),
        latency_ms,
        error,
    });
}

fn last_recall() -> Option<RecallOutcome> {
    LAST_RECALL
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

#[cfg(target_os = "macos")]
fn rss_bytes() -> Option<u64> {
    let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    // SAFETY: `info` is a writable buffer of exactly `size` bytes.
    let written = unsafe {
        libc::proc_pidinfo(
            std::process::id() as libc::c_int,
            libc::PROC_PIDTASKINFO,
            0,
            (&mut info as *mut libc::proc_taskinfo).cast(),
            size,
        )
    };
    (written == size).then_some(info.pti_resident_size)
}

#[cfg(not(target_os = "macos"))]
fn rss_bytes() -> Option<u64> {
    None
}

#[tauri::command]
pub fn system_health() -> SystemHealth {
    SystemHealth {
        rss_bytes: rss_bytes(),
        duty: crate::duty::duty_status(),
        last_recall: last_recall(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_the_latest_recall_and_serializes_camel_case() {
        record_recall(Err("timed out"));
        let failed = last_recall().unwrap();
        assert_eq!(failed.error.as_deref(), Some("timed out"));
        assert_eq!(failed.latency_ms, None);

        record_recall(Ok(320));
        let health = system_health();
        let value = serde_json::to_value(&health).unwrap();
        assert_eq!(value["lastRecall"]["latencyMs"], 320);
        assert!(value["lastRecall"]["error"].is_null());
        assert!(value["duty"].get("lastTickMs").is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_this_process_memory() {
        assert!(rss_bytes().is_some_and(|bytes| bytes > 1024 * 1024));
    }
}
