//! The 24/7 duty heartbeat. WebKit throttles `setInterval` in hidden windows
//! and App Nap stretches it further, so overnight habits and timed task
//! wake-ups would fire late or not at all. A native timer pings every window
//! instead, and an activity token keeps App Nap away while still letting the
//! Mac sleep when it is idle or the lid closes.
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub const DUTY_TICK_EVENT: &str = "irgat:duty-tick";
const TICK_INTERVAL: Duration = Duration::from_secs(30);

static ACTIVE: AtomicBool = AtomicBool::new(false);
static LAST_TICK_MS: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DutyStatus {
    pub active: bool,
    pub last_tick_ms: u64,
    pub app_nap_disabled: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Starts the heartbeat once; later calls are no-ops.
pub fn init(app: &AppHandle) {
    if ACTIVE.swap(true, Ordering::SeqCst) {
        return;
    }
    #[cfg(target_os = "macos")]
    app_nap::hold();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(TICK_INTERVAL);
        // After a sleep, one catch-up tick is enough: the schedulers read the
        // clock themselves, so a burst would only repeat the same check.
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let at = now_ms();
            LAST_TICK_MS.store(at, Ordering::SeqCst);
            let _ = app.emit(DUTY_TICK_EVENT, at);
        }
    });
}

/// Stops or allows idle system sleep, for browser access; a no-op off macOS.
pub fn keep_awake(on: bool) {
    #[cfg(target_os = "macos")]
    app_nap::keep_awake(on);
    #[cfg(not(target_os = "macos"))]
    let _ = on;
}

fn status() -> DutyStatus {
    DutyStatus {
        active: ACTIVE.load(Ordering::SeqCst),
        last_tick_ms: LAST_TICK_MS.load(Ordering::SeqCst),
        #[cfg(target_os = "macos")]
        app_nap_disabled: app_nap::held(),
        #[cfg(not(target_os = "macos"))]
        app_nap_disabled: false,
    }
}

#[tauri::command]
pub fn duty_status() -> DutyStatus {
    status()
}

#[cfg(target_os = "macos")]
mod app_nap {
    use std::sync::Mutex;

    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

    const REASON: &str = "Irgatos runs scheduled habits and task wake-ups around the clock";

    /// An `NSProcessInfo` activity. App Nap stays off while it lives; idle
    /// display and system sleep are still allowed.
    pub struct Activity(Retained<ProtocolObject<dyn NSObjectProtocol>>);

    // SAFETY: the token is an opaque object that `NSProcessInfo` accepts back
    // from any thread; it is only ever handed to `endActivity:`.
    unsafe impl Send for Activity {}

    impl Activity {
        pub fn begin(reason: &str) -> Self {
            Self::begin_with(NSActivityOptions::UserInitiatedAllowingIdleSystemSleep, reason)
        }

        fn begin_with(options: NSActivityOptions, reason: &str) -> Self {
            let token = NSProcessInfo::processInfo()
                .beginActivityWithOptions_reason(options, &NSString::from_str(reason));
            Self(token)
        }
    }

    impl Drop for Activity {
        fn drop(&mut self) {
            // SAFETY: the token came from `beginActivityWithOptions:reason:`.
            unsafe { NSProcessInfo::processInfo().endActivity(&self.0) };
        }
    }

    /// Held for the life of the process.
    static HELD: Mutex<Option<Activity>> = Mutex::new(None);

    pub fn hold() {
        let mut slot = HELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_none() {
            *slot = Some(Activity::begin(REASON));
        }
    }

    /// Held while browser access serves other devices: they cannot wake a
    /// sleeping Mac. The display may still sleep; a closed lid still sleeps.
    static AWAKE: Mutex<Option<Activity>> = Mutex::new(None);

    pub fn keep_awake(on: bool) {
        let mut slot = AWAKE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !on {
            *slot = None;
        } else if slot.is_none() {
            *slot = Some(Activity::begin_with(
                NSActivityOptions::UserInitiated,
                "Irgatos browser access keeps this Mac reachable from your other devices",
            ));
        }
    }

    pub fn held() -> bool {
        HELD.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn allows_idle_system_sleep_but_is_user_initiated() {
            let options = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep;
            assert!(!options.contains(NSActivityOptions::IdleDisplaySleepDisabled));
            assert!(!options.contains(NSActivityOptions::IdleSystemSleepDisabled));
            assert!(options.contains(NSActivityOptions::SuddenTerminationDisabled));
        }

        #[test]
        fn an_activity_begins_and_ends_without_panicking() {
            let first = Activity::begin("irgatos test activity");
            let second = Activity::begin("irgatos test activity, nested");
            drop(first);
            drop(second);
        }

        #[test]
        fn keeping_awake_blocks_idle_system_sleep_and_lets_go() {
            assert!(NSActivityOptions::UserInitiated
                .contains(NSActivityOptions::IdleSystemSleepDisabled));
            keep_awake(true);
            keep_awake(true);
            assert!(AWAKE.lock().unwrap().is_some());
            keep_awake(false);
            assert!(AWAKE.lock().unwrap().is_none());
        }

        #[test]
        fn the_process_activity_is_held_once() {
            hold();
            hold();
            assert!(held());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_reports_camel_case_fields() {
        let json = serde_json::to_value(DutyStatus {
            active: true,
            last_tick_ms: 42,
            app_nap_disabled: true,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "active": true, "lastTickMs": 42, "appNapDisabled": true })
        );
    }

    #[test]
    fn the_clock_is_epoch_millis() {
        assert!(now_ms() > 1_600_000_000_000);
    }
}
