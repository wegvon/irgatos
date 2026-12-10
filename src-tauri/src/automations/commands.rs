use rusqlite::{params, Connection};
use tauri::{AppHandle, Emitter, State};

use super::*;
use crate::session_store::{now_millis, validate_id, SessionStore};

#[tauri::command(async)]
pub fn automations_list(store: State<'_, SessionStore>) -> Result<Vec<Automation>, String> {
    let conn = store.lock_conn()?;
    list(&conn)
}

#[tauri::command(async)]
pub fn automations_upsert(
    app: AppHandle,
    store: State<'_, SessionStore>,
    automation: AutomationUpsert,
) -> Result<Automation, String> {
    let now = now_millis();
    validate_upsert(&automation, now)?;
    let triggers = Some(normalize_triggers(&automation));
    let conn = store.lock_conn()?;
    let previous = get(&conn, &automation.id)?;
    let created_at = previous
        .as_ref()
        .map(|value| value.created_at)
        .unwrap_or(now);
    let worktree_cwd = if automation.workspace_mode == "existing" {
        automation.worktree_cwd.trim().to_string()
    } else {
        String::new()
    };
    let saved = Automation {
        id: automation.id,
        name: automation.name.trim().to_string(),
        prompt: automation.prompt,
        harness: automation.harness,
        model: automation.model,
        model_settings: automation.model_settings,
        cwd: automation.cwd,
        workspace_mode: automation.workspace_mode,
        worktree_cwd,
        session_folder_id: automation.session_folder_id.trim().to_string(),
        reuse_session: automation.reuse_session,
        runtime_mode: automation.runtime_mode,
        trigger_kind: automation.trigger_kind,
        trigger_event: automation.trigger_event.trim().to_string(),
        schedule_kind: automation.schedule_kind,
        minute: automation.minute,
        time: automation.time,
        day_of_week: automation.day_of_week,
        triggers,
        missed_run_grace_minutes: automation.missed_run_grace_minutes,
        enabled: automation.enabled,
        next_run_at: automation.next_run_at,
        last_run_at: previous.as_ref().and_then(|value| value.last_run_at),
        last_run_status: previous
            .as_ref()
            .and_then(|value| value.last_run_status.clone()),
        last_run_error: previous
            .as_ref()
            .and_then(|value| value.last_run_error.clone()),
        last_session_id: previous.and_then(|value| value.last_session_id),
        created_at,
        updated_at: now,
    };
    write_automation(&conn, &saved)?;
    let mut saved = saved;
    if !saved.enabled {
        cancel_waiting_runs(&conn, &mut saved, now)?;
    }
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(saved)
}

/// Turning an automation off also stops its runs that have not started,
/// such as one held for a provider's usage reset. A manual run was asked
/// for explicitly and stays.
pub(super) fn cancel_waiting_runs(
    conn: &Connection,
    automation: &mut Automation,
    now: i64,
) -> Result<(), String> {
    for mut run in unfinished_runs(conn)? {
        if run.automation_id != automation.id || run.status != "pending" || run.trigger == "manual"
        {
            continue;
        }
        finish_run(
            conn,
            automation,
            &mut run,
            "cancelled",
            "The automation was turned off before this run started.",
            now,
        )?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn automations_delete(
    app: AppHandle,
    store: State<'_, SessionStore>,
    id: String,
) -> Result<(), String> {
    validate_id(&id, "automation")?;
    let conn = store.lock_conn()?;
    conn.execute("DELETE FROM automations WHERE id = ?1", [id])
        .map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command(async)]
pub fn automation_runs_list(
    store: State<'_, SessionStore>,
    automation_id: String,
) -> Result<Vec<AutomationRun>, String> {
    validate_id(&automation_id, "automation")?;
    let conn = store.lock_conn()?;
    let mut runs = list_runs(&conn, &automation_id)?;
    // Launch prompts can be large and are only needed by restart recovery, not
    // by the run-history surface.
    for run in &mut runs {
        run.prompt = None;
    }
    Ok(runs)
}

#[tauri::command(async)]
pub fn automation_run_now(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    automation_id: String,
    now: i64,
) -> Result<AutomationRun, String> {
    validate_id(&automation_id, "automation")?;
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut automation =
        get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    let mut run = new_run(&automation_id, "manual", now, now, &automation.prompt);
    run.owner = Some(window.label().to_string());
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = None;
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(run)
}

#[tauri::command(async)]
pub fn automations_claim_due(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    automation_id: String,
    expected_next_run_at: i64,
    next_run_at: i64,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    validate_id(&automation_id, "automation")?;
    if next_run_at <= expected_next_run_at {
        return Err("The following automation occurrence must advance the schedule.".into());
    }
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let current = get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    if !has_time_trigger(&current) {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let claimed = tx
        .execute(
            "UPDATE automations SET next_run_at = ?1
             WHERE id = ?2 AND enabled = 1 AND next_run_at = ?3 AND next_run_at <= ?4",
            params![next_run_at, automation_id, expected_next_run_at, now],
        )
        .map_err(|error| error.to_string())?;
    if claimed == 0 {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let mut automation =
        get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    automation.next_run_at = next_run_at;
    let mut run = new_run(
        &automation_id,
        "scheduled",
        expected_next_run_at,
        now,
        &automation.prompt,
    );
    run.owner = Some(window.label().to_string());
    let grace_ms = automation.missed_run_grace_minutes.saturating_mul(60_000);
    let missed = now.saturating_sub(expected_next_run_at);
    let dispatch = missed <= grace_ms;
    if !dispatch {
        run.status = "skipped".into();
        run.completed_at = Some(now);
        run.error = Some("Missed the scheduled run beyond its grace period.".into());
    }
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = run.error.clone();
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(Some(DueAutomationRun { automation, run }))
}

#[tauri::command(async)]
pub fn automations_claim_event(
    app: AppHandle,
    window: tauri::Window,
    store: State<'_, SessionStore>,
    automation_id: String,
    claim: AutomationEventClaim,
    now: i64,
) -> Result<Option<DueAutomationRun>, String> {
    validate_id(&automation_id, "automation")?;
    validate_event_key(&claim.event_key)?;
    if !matches!(
        claim.event_kind.as_str(),
        "github" | "linear" | "jira" | "gitlab" | "azuredevops"
    ) {
        return Err("Invalid automation trigger.".into());
    }
    if claim.event.is_empty() || claim.event.len() > 200 {
        return Err("Invalid automation trigger event.".into());
    }
    if claim.prompt.trim().is_empty() || claim.prompt.len() > MAX_PROMPT + 10_000 {
        return Err("Invalid automation run prompt.".into());
    }
    let scheduled_for = if claim.scheduled_for > 0 {
        claim.scheduled_for
    } else {
        now
    };
    let mut conn = store.lock_conn()?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let mut automation =
        get(&tx, &automation_id)?.ok_or_else(|| "Automation not found.".to_string())?;
    if !automation.enabled || !has_event_trigger(&automation, &claim.event_kind, &claim.event) {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let claimed = tx
        .execute(
            "INSERT OR IGNORE INTO automation_event_claims
             (automation_id, event_key, created_at) VALUES (?1, ?2, ?3)",
            params![automation_id, claim.event_key, now],
        )
        .map_err(|error| error.to_string())?;
    if claimed == 0 {
        tx.rollback().map_err(|error| error.to_string())?;
        return Ok(None);
    }
    let mut run = new_event_run(
        &automation_id,
        &claim.event_key,
        &claim.event_kind,
        &claim.event,
        scheduled_for,
        now,
        &claim.prompt,
    );
    run.owner = Some(window.label().to_string());
    automation.last_run_at = Some(now);
    automation.last_run_status = Some(run.status.clone());
    automation.last_run_error = None;
    write_run(&tx, &run)?;
    write_automation(&tx, &automation)?;
    trim_history(&tx, &automation_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    drop(conn);
    let _ = app.emit(CHANGED, ());
    Ok(Some(DueAutomationRun { automation, run }))
}
