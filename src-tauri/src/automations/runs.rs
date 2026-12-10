use std::collections::HashSet;

use rusqlite::Connection;
use tauri::{AppHandle, Emitter, Manager, State};

use super::*;
use crate::session_store::{now_millis, validate_id, SessionStore};

/// Once per app start, before any window exists: a run still marked
/// running was cut off with the previous process, and no pending run has a
/// live owner any more. Window start-up never does this, so opening a
/// window cannot touch runs another window is executing.
pub(crate) fn recover_after_restart(conn: &mut Connection, now: i64) -> Result<(), String> {
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    for mut run in unfinished_runs(&tx)? {
        let Some(mut automation) = get(&tx, &run.automation_id)? else {
            continue;
        };
        if run.status == "running" {
            finish_run(
                &tx,
                &mut automation,
                &mut run,
                "cancelled",
                "Interrupted when Irgatos last stopped.",
                now,
            )?;
        } else if run.owner.take().is_some() {
            write_run(&tx, &run)?;
        }
    }
    tx.commit().map_err(|error| error.to_string())
}

pub(crate) fn init(app: &AppHandle) {
    let store = app.state::<SessionStore>();
    let Ok(mut conn) = store.lock_conn() else {
        return;
    };
    if let Err(error) = recover_after_restart(&mut conn, now_millis()) {
        eprintln!("automation recovery failed: {error}");
    }
}

/// Runs whose owner window is gone: a pending one is taken over by `owner`
/// (and returned to launch), a running one is cancelled because its turn
/// went with that window. Runs owned by a live window are left to it.
pub(super) fn adopt_runs(
    conn: &mut Connection,
    owner: &str,
    live: &HashSet<String>,
    now: i64,
) -> Result<(Vec<DueAutomationRun>, bool), String> {
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut due = Vec::new();
    let mut changed = false;
    for mut run in unfinished_runs(&tx)? {
        if run.owner.as_ref().is_some_and(|label| live.contains(label)) {
            continue;
        }
        let Some(mut automation) = get(&tx, &run.automation_id)? else {
            continue;
        };
        changed = true;
        if run.status == "running" {
            let reason = if run.owner.is_some() {
                "The window running this automation was closed."
            } else {
                "Interrupted when Irgatos last stopped."
            };
            finish_run(&tx, &mut automation, &mut run, "cancelled", reason, now)?;
            continue;
        }
        if run.trigger == "event"
            && run
                .prompt
                .as_deref()
                .is_none_or(|prompt| prompt.trim().is_empty())
        {
            finish_run(
                &tx,
                &mut automation,
                &mut run,
                "failed",
                "The Inbox event prompt was not available after restart.",
                now,
            )?;
            continue;
        }
        run.owner = Some(owner.to_string());
        write_run(&tx, &run)?;
        due.push(DueAutomationRun { automation, run });
    }
    tx.commit().map_err(|error| error.to_string())?;
    Ok((due, changed))
}

pub(super) fn live_windows(app: &AppHandle) -> HashSet<String> {
    app.webview_windows().into_keys().collect()
}

#[tauri::command(async)]
pub fn automation_runs_adopt(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    now: i64,
) -> Result<Vec<DueAutomationRun>, String> {
    let live = live_windows(&app);
    let mut conn = store.lock_conn()?;
    let (due, changed) = adopt_runs(&mut conn, window.label(), &live, now)?;
    drop(conn);
    if changed {
        let _ = app.emit(CHANGED, ());
    }
    Ok(due)
}

/// Atomically turns a pending run this window owns into a running one. The
/// automation is read again here: a run whose automation was deleted, or
/// turned off while it waited (a manual run excepted), is cancelled instead.
/// `None` means the run must not execute (someone else has it, or it ended).
pub(super) fn start_run(
    conn: &mut Connection,
    run_id: &str,
    owner: &str,
    live: &HashSet<String>,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let Some(mut run) = get_run(&tx, run_id)? else {
        return Ok(None);
    };
    let taken = run
        .owner
        .as_deref()
        .is_some_and(|label| label != owner && live.contains(label));
    if run.status != "pending" || taken {
        return Ok(None);
    }
    let Some(mut automation) = get(&tx, &run.automation_id)? else {
        return Ok(None);
    };
    if !automation.enabled && run.trigger != "manual" {
        finish_run(
            &tx,
            &mut automation,
            &mut run,
            "cancelled",
            "The automation was turned off before this run started.",
            now,
        )?;
        tx.commit().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    run.status = "running".into();
    run.started_at = Some(now);
    run.owner = Some(owner.to_string());
    run.error = None;
    apply_run_summary(&mut automation, &run);
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(Some(DueAutomationRun { automation, run }))
}

#[tauri::command(async)]
pub fn automation_run_start(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    run_id: String,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    validate_id(&run_id, "automation run")?;
    let live = live_windows(&app);
    let mut conn = store.lock_conn()?;
    let started = start_run(&mut conn, &run_id, window.label(), &live, now)?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(started)
}

/// Which status changes a caller may make. Terminal states are final, so a
/// late callback cannot reopen or relabel a finished run, and only `start`
/// moves a run from pending to running.
pub(super) fn valid_transition(from: &str, to: &str) -> bool {
    match from {
        "pending" => matches!(to, "failed" | "skipped" | "cancelled"),
        "running" => matches!(
            to,
            "running" | "succeeded" | "failed" | "skipped" | "cancelled"
        ),
        _ => false,
    }
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn automation_run_update(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    run_id: String,
    status: String,
    session_id: Option<String>,
    error: Option<String>,
    now: i64,
) -> Result<AutomationRun, String> {
    validate_id(&run_id, "automation run")?;
    if let Some(session_id) = session_id.as_deref() {
        validate_id(session_id, "session")?;
    }
    if !matches!(
        status.as_str(),
        "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled"
    ) {
        return Err("Invalid automation run status.".into());
    }
    let live = live_windows(&app);
    let mut conn = store.lock_conn()?;
    let run = update_run(
        &mut conn,
        &run_id,
        window.label(),
        &live,
        RunUpdate {
            status,
            session_id,
            error,
        },
        now,
    )?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(run)
}

pub(super) struct RunUpdate {
    pub(super) status: String,
    pub(super) session_id: Option<String>,
    pub(super) error: Option<String>,
}

pub(super) fn update_run(
    conn: &mut Connection,
    run_id: &str,
    caller: &str,
    live: &HashSet<String>,
    update: RunUpdate,
    now: i64,
) -> Result<AutomationRun, String> {
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut run = get_run(&tx, run_id)?.ok_or_else(|| "Automation run not found.".to_string())?;
    if !valid_transition(&run.status, &update.status) {
        return Err(format!(
            "Automation run is {} and cannot become {}.",
            run.status, update.status
        ));
    }
    if run
        .owner
        .as_deref()
        .is_some_and(|label| label != caller && live.contains(label))
    {
        return Err("Another window is running this automation.".into());
    }
    run.status = update.status;
    if is_terminal(&run.status) {
        run.completed_at = Some(now);
    }
    if update.session_id.is_some() {
        run.session_id = update.session_id;
    }
    run.error = update.error.filter(|value| !value.trim().is_empty());
    let mut automation =
        get(&tx, &run.automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    apply_run_summary(&mut automation, &run);
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &run.automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(run)
}
