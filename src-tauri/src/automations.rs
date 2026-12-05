use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::session_store::{now_millis, validate_id, SessionStore};

pub(crate) const CHANGED: &str = "irgat:automations-changed";

const MAX_NAME: usize = 200;
const MAX_PROMPT: usize = 1_000_000;
const MAX_TRIGGERS: usize = 20;
const MAX_RUNS_PER_AUTOMATION: i64 = 100;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    id: String,
    name: String,
    prompt: String,
    harness: String,
    model: String,
    #[serde(default)]
    model_settings: HashMap<String, String>,
    cwd: String,
    workspace_mode: String,
    #[serde(default)]
    worktree_cwd: String,
    #[serde(default)]
    session_folder_id: String,
    reuse_session: bool,
    runtime_mode: String,
    #[serde(default = "default_trigger_kind")]
    trigger_kind: String,
    #[serde(default)]
    trigger_event: String,
    schedule_kind: String,
    minute: i64,
    time: String,
    day_of_week: i64,
    #[serde(default)]
    triggers: Option<Vec<AutomationTrigger>>,
    missed_run_grace_minutes: i64,
    enabled: bool,
    next_run_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_run_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_session_id: Option<String>,
    created_at: i64,
    updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationUpsert {
    id: String,
    name: String,
    prompt: String,
    harness: String,
    model: String,
    #[serde(default)]
    model_settings: HashMap<String, String>,
    cwd: String,
    workspace_mode: String,
    #[serde(default)]
    worktree_cwd: String,
    #[serde(default)]
    session_folder_id: String,
    #[serde(default)]
    reuse_session: bool,
    runtime_mode: String,
    #[serde(default = "default_trigger_kind")]
    trigger_kind: String,
    #[serde(default)]
    trigger_event: String,
    schedule_kind: String,
    minute: i64,
    time: String,
    day_of_week: i64,
    #[serde(default)]
    triggers: Option<Vec<AutomationTrigger>>,
    missed_run_grace_minutes: i64,
    #[serde(default = "default_true")]
    enabled: bool,
    next_run_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    id: String,
    automation_id: String,
    trigger: String,
    scheduled_for: i64,
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<i64>,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt: Option<String>,
    /// Label of the window that claimed this run and alone may execute it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTrigger {
    #[serde(default)]
    id: String,
    kind: String,
    #[serde(default)]
    event: String,
    #[serde(default = "default_schedule_kind")]
    schedule_kind: String,
    #[serde(default)]
    minute: i64,
    #[serde(default = "default_time")]
    time: String,
    #[serde(default = "default_day_of_week")]
    day_of_week: i64,
    #[serde(default)]
    repos: Vec<String>,
    #[serde(default)]
    repo: String,
    #[serde(default)]
    branch: String,
    #[serde(default = "default_actor")]
    actor: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DueAutomationRun {
    automation: Automation,
    run: AutomationRun,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationEventClaim {
    event_key: String,
    event_kind: String,
    event: String,
    scheduled_for: i64,
    prompt: String,
}

fn default_true() -> bool {
    true
}

fn default_trigger_kind() -> String {
    "time".into()
}

fn default_schedule_kind() -> String {
    "weekdays".into()
}

fn default_time() -> String {
    "09:00".into()
}

fn default_day_of_week() -> i64 {
    1
}

fn default_actor() -> String {
    "anyone".into()
}

pub(crate) fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS automations (
           id TEXT PRIMARY KEY,
           definition_json TEXT NOT NULL,
           enabled INTEGER NOT NULL,
           next_run_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS automations_due_idx
           ON automations (enabled, next_run_at);
         CREATE TABLE IF NOT EXISTS automation_runs (
           id TEXT PRIMARY KEY,
           automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
           created_at INTEGER NOT NULL,
           run_json TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS automation_runs_history_idx
           ON automation_runs (automation_id, created_at DESC);
         CREATE TABLE IF NOT EXISTS automation_event_claims (
           automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
           event_key TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           PRIMARY KEY (automation_id, event_key)
         );",
    )?;

    // Backfill claims from pre-ledger run history. Invalid legacy rows should not
    // prevent the session store from opening.
    let mut statement =
        conn.prepare("SELECT automation_id, created_at, run_json FROM automation_runs")?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut claims = Vec::new();
    for row in rows {
        let (automation_id, created_at, raw) = row?;
        if let Ok(run) = serde_json::from_str::<AutomationRun>(&raw) {
            if let Some(event_key) = run.event_key {
                claims.push((automation_id, event_key, created_at));
            }
        }
    }
    drop(statement);
    for (automation_id, event_key, created_at) in claims {
        conn.execute(
            "INSERT OR IGNORE INTO automation_event_claims
             (automation_id, event_key, created_at) VALUES (?1, ?2, ?3)",
            params![automation_id, event_key, created_at],
        )?;
    }
    Ok(())
}

fn validate_upsert(input: &AutomationUpsert, now: i64) -> Result<(), String> {
    validate_id(&input.id, "automation")?;
    if input.name.trim().is_empty() || input.name.len() > MAX_NAME {
        return Err("Automation name is required and must be under 200 characters.".into());
    }
    if input.prompt.trim().is_empty() || input.prompt.len() > MAX_PROMPT {
        return Err("Automation prompt is required.".into());
    }
    if input.cwd.trim().is_empty() {
        return Err("Choose a project for this automation.".into());
    }
    if !matches!(
        input.workspace_mode.as_str(),
        "current" | "worktree" | "existing"
    ) {
        return Err("Invalid automation workspace mode.".into());
    }
    if input.workspace_mode == "existing" {
        let path = input.worktree_cwd.trim();
        if path.is_empty() || path.len() > 1_000 {
            return Err("Choose an existing worktree for this automation.".into());
        }
    }
    if input.session_folder_id.len() > 80 {
        return Err("Invalid automation session folder.".into());
    }
    if !matches!(
        input.runtime_mode.as_str(),
        "supervised" | "auto-accept-edits" | "auto" | "full-access"
    ) {
        return Err("Invalid automation run mode.".into());
    }
    if !matches!(
        input.trigger_kind.as_str(),
        "time" | "github" | "linear" | "jira" | "gitlab" | "azuredevops"
    ) {
        return Err("Invalid automation trigger.".into());
    }
    if input.trigger_event.len() > 200 {
        return Err("Invalid automation trigger event.".into());
    }
    if !matches!(
        input.schedule_kind.as_str(),
        "hourly" | "daily" | "weekdays" | "weekly"
    ) {
        return Err("Invalid automation schedule.".into());
    }
    if !(0..=59).contains(&input.minute)
        || !(0..=6).contains(&input.day_of_week)
        || !valid_time(&input.time)
    {
        return Err("Invalid automation time.".into());
    }
    if !(0..=43_200).contains(&input.missed_run_grace_minutes) {
        return Err("Invalid missed-run grace period.".into());
    }
    if input.next_run_at <= now {
        return Err("The next automation run must be in the future.".into());
    }
    if let Some(triggers) = &input.triggers {
        if triggers.is_empty() {
            return Err("Add at least one trigger to this automation.".into());
        }
        if triggers.len() > MAX_TRIGGERS {
            return Err("Too many automation triggers.".into());
        }
        for trigger in triggers {
            validate_trigger(trigger)?;
        }
    }
    Ok(())
}

fn validate_trigger(trigger: &AutomationTrigger) -> Result<(), String> {
    if !matches!(
        trigger.kind.as_str(),
        "time" | "github" | "linear" | "jira" | "gitlab" | "azuredevops"
    ) {
        return Err("Invalid automation trigger.".into());
    }
    if trigger.event.len() > 200
        || trigger.repo.len() > 400
        || trigger.branch.len() > 400
        || trigger.actor.len() > 200
        || trigger.repos.len() > 50
        || trigger.repos.iter().any(|repo| repo.len() > 400)
    {
        return Err("Invalid automation trigger event.".into());
    }
    if !matches!(
        trigger.schedule_kind.as_str(),
        "hourly" | "daily" | "weekdays" | "weekly"
    ) {
        return Err("Invalid automation schedule.".into());
    }
    if !(0..=59).contains(&trigger.minute)
        || !(0..=6).contains(&trigger.day_of_week)
        || !valid_time(&trigger.time)
    {
        return Err("Invalid automation time.".into());
    }
    Ok(())
}

fn hydrate_triggers(automation: &mut Automation) {
    if automation.triggers.is_some() {
        return;
    }
    automation.triggers = Some(vec![legacy_trigger(automation)]);
}

fn legacy_trigger(automation: &Automation) -> AutomationTrigger {
    trigger_from_fields(
        &automation.id,
        &automation.trigger_kind,
        &automation.trigger_event,
        &automation.schedule_kind,
        automation.minute,
        &automation.time,
        automation.day_of_week,
    )
}

fn has_time_trigger(automation: &Automation) -> bool {
    match &automation.triggers {
        Some(triggers) => triggers.iter().any(|trigger| trigger.kind == "time"),
        None => automation.trigger_kind == "time",
    }
}

fn normalize_triggers(input: &AutomationUpsert) -> Vec<AutomationTrigger> {
    let mut triggers = input.triggers.clone().unwrap_or_else(|| {
        vec![trigger_from_fields(
            &input.id,
            &input.trigger_kind,
            &input.trigger_event,
            &input.schedule_kind,
            input.minute,
            &input.time,
            input.day_of_week,
        )]
    });
    for trigger in &mut triggers {
        if trigger.id.trim().is_empty() {
            trigger.id = Uuid::new_v4().to_string();
        }
        trigger.event = trigger.event.trim().to_string();
        trigger.repo = trigger.repo.trim().to_string();
        trigger.branch = trigger.branch.trim().to_string();
        trigger.actor = trigger.actor.trim().to_string();
        if trigger.actor.is_empty() {
            trigger.actor = default_actor();
        }
        trigger.repos = trigger
            .repos
            .iter()
            .map(|repo| repo.trim().to_string())
            .filter(|repo| !repo.is_empty())
            .collect();
    }
    triggers
}

fn trigger_from_fields(
    id: &str,
    kind: &str,
    event: &str,
    schedule_kind: &str,
    minute: i64,
    time: &str,
    day_of_week: i64,
) -> AutomationTrigger {
    AutomationTrigger {
        id: format!("{id}:legacy"),
        kind: kind.to_string(),
        event: if event.is_empty() {
            schedule_kind.to_string()
        } else {
            event.to_string()
        },
        schedule_kind: schedule_kind.to_string(),
        minute,
        time: time.to_string(),
        day_of_week,
        repos: Vec::new(),
        repo: String::new(),
        branch: String::new(),
        actor: default_actor(),
    }
}

fn parse_automation(value: String) -> Result<Automation, String> {
    let mut automation: Automation =
        serde_json::from_str(&value).map_err(|error| error.to_string())?;
    hydrate_triggers(&mut automation);
    Ok(automation)
}

fn valid_time(value: &str) -> bool {
    let Some((hour, minute)) = value.split_once(':') else {
        return false;
    };
    hour.len() == 2
        && minute.len() == 2
        && hour.parse::<u8>().is_ok_and(|value| value < 24)
        && minute.parse::<u8>().is_ok_and(|value| value < 60)
}

fn list(conn: &Connection) -> Result<Vec<Automation>, String> {
    let mut statement = conn
        .prepare("SELECT definition_json FROM automations ORDER BY updated_at DESC, id")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    rows.map(|row| {
        let value = row.map_err(|error| error.to_string())?;
        parse_automation(value)
    })
    .collect()
}

fn get(conn: &Connection, id: &str) -> Result<Option<Automation>, String> {
    let raw = conn
        .query_row(
            "SELECT definition_json FROM automations WHERE id = ?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    raw.map(parse_automation).transpose()
}

fn write_automation(conn: &Connection, automation: &Automation) -> Result<(), String> {
    let raw = serde_json::to_string(automation).map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           definition_json = excluded.definition_json,
           enabled = excluded.enabled,
           next_run_at = excluded.next_run_at,
           updated_at = excluded.updated_at",
        params![
            automation.id,
            raw,
            automation.enabled,
            automation.next_run_at,
            automation.updated_at
        ],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn write_run(conn: &Connection, run: &AutomationRun) -> Result<(), String> {
    let raw = serde_json::to_string(run).map_err(|error| error.to_string())?;
    conn.execute(
        "INSERT INTO automation_runs (id, automation_id, created_at, run_json)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET run_json = excluded.run_json",
        params![run.id, run.automation_id, run.created_at, raw],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

fn new_run(
    automation_id: &str,
    trigger: &str,
    scheduled_for: i64,
    now: i64,
    prompt: &str,
) -> AutomationRun {
    AutomationRun {
        id: Uuid::new_v4().to_string(),
        automation_id: automation_id.to_string(),
        trigger: trigger.to_string(),
        scheduled_for,
        created_at: now,
        started_at: None,
        completed_at: None,
        status: "pending".into(),
        session_id: None,
        error: None,
        event_key: None,
        event_kind: None,
        event: None,
        prompt: Some(prompt.to_string()),
        owner: None,
    }
}

fn new_event_run(
    automation_id: &str,
    event_key: &str,
    event_kind: &str,
    event: &str,
    scheduled_for: i64,
    now: i64,
    prompt: &str,
) -> AutomationRun {
    let mut run = new_run(automation_id, "event", scheduled_for, now, prompt);
    run.event_key = Some(event_key.to_string());
    run.event_kind = Some(event_kind.to_string());
    run.event = Some(event.to_string());
    run
}

fn validate_event_key(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 400
        || !value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'/' | b'.')
        })
    {
        return Err("Invalid automation event key.".into());
    }
    Ok(())
}

fn has_event_trigger(automation: &Automation, kind: &str, event: &str) -> bool {
    match &automation.triggers {
        Some(triggers) => triggers
            .iter()
            .any(|trigger| trigger.kind == kind && trigger.event == event),
        None => automation.trigger_kind == kind && automation.trigger_event == event,
    }
}

fn list_runs(conn: &Connection, automation_id: &str) -> Result<Vec<AutomationRun>, String> {
    let mut statement = conn
        .prepare(
            "SELECT run_json FROM automation_runs WHERE automation_id = ?1
             ORDER BY created_at DESC LIMIT 100",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([automation_id], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    rows.map(|row| {
        let value = row.map_err(|error| error.to_string())?;
        serde_json::from_str(&value).map_err(|error| error.to_string())
    })
    .collect()
}

fn trim_history(conn: &Connection, automation_id: &str) -> Result<(), String> {
    let mut statement = conn
        .prepare(
            "SELECT id, run_json FROM automation_runs WHERE automation_id = ?1
             ORDER BY created_at DESC, id DESC",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([automation_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?;
    let mut delete_ids = Vec::new();
    for (index, row) in rows.enumerate() {
        let (id, raw) = row.map_err(|error| error.to_string())?;
        if index < MAX_RUNS_PER_AUTOMATION as usize {
            continue;
        }
        let run: AutomationRun = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        if matches!(
            run.status.as_str(),
            "succeeded" | "failed" | "skipped" | "cancelled"
        ) {
            delete_ids.push(id);
        }
    }
    drop(statement);
    for id in delete_ids {
        conn.execute("DELETE FROM automation_runs WHERE id = ?1", [id])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn apply_run_summary(automation: &mut Automation, run: &AutomationRun) {
    if automation
        .last_run_at
        .is_none_or(|last_run_at| run.created_at >= last_run_at)
    {
        automation.last_run_at = Some(run.created_at);
        automation.last_run_status = Some(run.status.clone());
        automation.last_run_error = run.error.clone();
        if run.session_id.is_some() {
            automation.last_session_id = run.session_id.clone();
        }
    }
}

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
fn cancel_waiting_runs(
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

const TERMINAL: [&str; 4] = ["succeeded", "failed", "skipped", "cancelled"];

fn is_terminal(status: &str) -> bool {
    TERMINAL.contains(&status)
}

fn unfinished_runs(conn: &Connection) -> Result<Vec<AutomationRun>, String> {
    let mut statement = conn
        .prepare("SELECT run_json FROM automation_runs ORDER BY created_at, id")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    let mut runs = Vec::new();
    for row in rows {
        let raw = row.map_err(|error| error.to_string())?;
        let run: AutomationRun = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        if !is_terminal(&run.status) {
            runs.push(run);
        }
    }
    Ok(runs)
}

fn finish_run(
    conn: &Connection,
    automation: &mut Automation,
    run: &mut AutomationRun,
    status: &str,
    error: &str,
    now: i64,
) -> Result<(), String> {
    run.status = status.into();
    run.completed_at = Some(now);
    run.error = Some(error.into());
    apply_run_summary(automation, run);
    write_run(conn, run)?;
    write_automation(conn, automation)?;
    trim_history(conn, &run.automation_id)
}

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
fn adopt_runs(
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

fn live_windows(app: &AppHandle) -> HashSet<String> {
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
fn start_run(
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

fn get_run(conn: &Connection, run_id: &str) -> Result<Option<AutomationRun>, String> {
    conn.query_row(
        "SELECT run_json FROM automation_runs WHERE id = ?1",
        [run_id],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|error| error.to_string())?
    .map(|raw| serde_json::from_str(&raw).map_err(|error| error.to_string()))
    .transpose()
}

/// Which status changes a caller may make. Terminal states are final, so a
/// late callback cannot reopen or relabel a finished run, and only `start`
/// moves a run from pending to running.
fn valid_transition(from: &str, to: &str) -> bool {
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

struct RunUpdate {
    status: String,
    session_id: Option<String>,
    error: Option<String>,
}

fn update_run(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_time_fields() {
        assert!(valid_time("09:30"));
        assert!(valid_time("23:59"));
        assert!(!valid_time("24:00"));
        assert!(!valid_time("9:30"));
    }

    #[test]
    fn existing_automations_default_to_time_triggers() {
        let automation = Automation {
            id: "automation-id".into(),
            name: "Audit".into(),
            prompt: "Review the repository".into(),
            harness: "codex".into(),
            model: "model".into(),
            model_settings: HashMap::new(),
            cwd: "/tmp".into(),
            workspace_mode: "worktree".into(),
            worktree_cwd: String::new(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "auto".into(),
            trigger_kind: "github".into(),
            trigger_event: "pull_request_opened".into(),
            schedule_kind: "weekdays".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 720,
            enabled: true,
            next_run_at: 1,
            last_run_at: None,
            last_run_status: None,
            last_run_error: None,
            last_session_id: None,
            created_at: 1,
            updated_at: 1,
        };
        let mut stored = serde_json::to_value(automation).unwrap();
        stored
            .as_object_mut()
            .unwrap()
            .remove("triggerKind")
            .unwrap();
        stored
            .as_object_mut()
            .unwrap()
            .remove("triggerEvent")
            .unwrap();

        let restored: Automation = serde_json::from_value(stored).unwrap();
        assert_eq!(restored.trigger_kind, "time");
        assert!(restored.trigger_event.is_empty());
    }

    #[test]
    fn missing_triggers_hydrate_from_legacy_fields() {
        let automation = Automation {
            id: "automation-id".into(),
            name: "Audit".into(),
            prompt: "Review the repository".into(),
            harness: "codex".into(),
            model: "model".into(),
            model_settings: HashMap::new(),
            cwd: "/tmp".into(),
            workspace_mode: "worktree".into(),
            worktree_cwd: String::new(),
            session_folder_id: String::new(),
            reuse_session: false,
            runtime_mode: "auto".into(),
            trigger_kind: "gitlab".into(),
            trigger_event: "merge_request_opened".into(),
            schedule_kind: "weekdays".into(),
            minute: 0,
            time: "09:00".into(),
            day_of_week: 1,
            triggers: None,
            missed_run_grace_minutes: 720,
            enabled: true,
            next_run_at: 1,
            last_run_at: None,
            last_run_status: None,
            last_run_error: None,
            last_session_id: None,
            created_at: 1,
            updated_at: 1,
        };
        let mut stored = serde_json::to_value(&automation).unwrap();
        stored.as_object_mut().unwrap().remove("triggers");
        let mut restored: Automation = serde_json::from_value(stored).unwrap();
        assert!(restored.triggers.is_none());
        hydrate_triggers(&mut restored);
        let triggers = restored.triggers.as_ref().unwrap();
        assert_eq!(triggers.len(), 1);
        assert_eq!(triggers[0].kind, "gitlab");
        assert_eq!(triggers[0].event, "merge_request_opened");
    }

    #[test]
    fn empty_triggers_stay_empty() {
        let mut restored: Automation = serde_json::from_value(serde_json::json!({
            "id": "automation-id",
            "name": "Audit",
            "prompt": "Review the repository",
            "harness": "codex",
            "model": "model",
            "cwd": "/tmp",
            "workspaceMode": "worktree",
            "reuseSession": false,
            "runtimeMode": "auto",
            "triggerKind": "time",
            "triggerEvent": "",
            "scheduleKind": "weekdays",
            "minute": 0,
            "time": "09:00",
            "dayOfWeek": 1,
            "triggers": [],
            "missedRunGraceMinutes": 720,
            "enabled": true,
            "nextRunAt": 1,
            "createdAt": 1,
            "updatedAt": 1
        }))
        .unwrap();
        hydrate_triggers(&mut restored);
        assert!(restored.triggers.as_ref().unwrap().is_empty());
    }

    #[test]
    fn trims_run_history_to_the_configured_limit() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
             VALUES ('automation-id', '{}', 1, 1, 1)",
            [],
        )
        .unwrap();
        for index in 0..=MAX_RUNS_PER_AUTOMATION {
            let run = AutomationRun {
                id: format!("run-{index}"),
                automation_id: "automation-id".into(),
                trigger: "manual".into(),
                scheduled_for: index,
                created_at: index,
                started_at: None,
                completed_at: Some(index),
                status: "succeeded".into(),
                session_id: None,
                error: None,
                event_key: None,
                event_kind: None,
                event: None,
                prompt: Some("Run the automation".into()),
                owner: None,
            };
            write_run(&conn, &run).unwrap();
        }

        trim_history(&conn, "automation-id").unwrap();

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id = 'automation-id'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, MAX_RUNS_PER_AUTOMATION);
    }

    #[test]
    fn trim_history_preserves_nonterminal_runs() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
             VALUES ('automation-id', '{}', 1, 1, 1)",
            [],
        )
        .unwrap();
        for index in 0..=MAX_RUNS_PER_AUTOMATION {
            let run = AutomationRun {
                id: format!("run-{index}"),
                automation_id: "automation-id".into(),
                trigger: "manual".into(),
                scheduled_for: index,
                created_at: index,
                started_at: None,
                completed_at: None,
                status: "pending".into(),
                session_id: None,
                error: None,
                event_key: None,
                event_kind: None,
                event: None,
                prompt: Some("Run the automation".into()),
                owner: None,
            };
            write_run(&conn, &run).unwrap();
        }

        trim_history(&conn, "automation-id").unwrap();

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM automation_runs WHERE automation_id = 'automation-id'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, MAX_RUNS_PER_AUTOMATION + 1);
    }

    #[test]
    fn accepts_inbox_event_keys() {
        assert!(validate_event_key("github:pr:acme/web:12").is_ok());
        assert!(validate_event_key("linear:issue:eng-12").is_ok());
        assert!(validate_event_key("jira:issue:10042").is_ok());
        assert!(validate_event_key("azuredevops:pr:acme/web:12").is_ok());
        assert!(validate_event_key("").is_err());
        assert!(validate_event_key("github:pr:acme web:12").is_err());
    }

    #[test]
    fn accepts_jira_triggers() {
        let trigger = trigger_from_fields(
            "jira-trigger",
            "jira",
            "issue_created",
            "weekdays",
            0,
            "09:00",
            1,
        );
        assert!(validate_trigger(&trigger).is_ok());
    }

    #[test]
    fn accepts_azure_devops_triggers() {
        let trigger = trigger_from_fields(
            "trigger-id",
            "azuredevops",
            "pull_request_appeared",
            "weekdays",
            0,
            "09:00",
            1,
        );
        assert!(validate_trigger(&trigger).is_ok());
    }

    #[test]
    fn refuses_an_automation_with_no_triggers() {
        let base = serde_json::json!({
            "id": "automation-id",
            "name": "Audit",
            "prompt": "Review the repository",
            "harness": "codex",
            "model": "model",
            "cwd": "/tmp",
            "workspaceMode": "worktree",
            "runtimeMode": "auto",
            "triggerKind": "time",
            "triggerEvent": "",
            "scheduleKind": "weekdays",
            "minute": 0,
            "time": "09:00",
            "dayOfWeek": 1,
            "missedRunGraceMinutes": 720,
            "enabled": true,
            "nextRunAt": 2_000
        });
        let mut without = base.clone();
        without["triggers"] = serde_json::json!([]);
        let input: AutomationUpsert = serde_json::from_value(without).unwrap();
        assert_eq!(
            validate_upsert(&input, 1_000).unwrap_err(),
            "Add at least one trigger to this automation."
        );
        // Leaving the field out still falls back to the legacy trigger fields.
        let legacy: AutomationUpsert = serde_json::from_value(base).unwrap();
        assert!(validate_upsert(&legacy, 1_000).is_ok());
    }

    #[test]
    fn claims_each_event_key_once() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations (id, definition_json, enabled, next_run_at, updated_at)
             VALUES ('automation-id', '{}', 1, 1, 1)",
            [],
        )
        .unwrap();
        let claim = || {
            conn.execute(
                "INSERT OR IGNORE INTO automation_event_claims
                 (automation_id, event_key, created_at) VALUES (?1, ?2, ?3)",
                params!["automation-id", "github:pr:acme/web:12", 1],
            )
            .unwrap()
        };

        assert_eq!(claim(), 1);
        assert_eq!(claim(), 0);
    }

    mod ownership {
        use super::*;

        fn automation(id: &str) -> Automation {
            Automation {
                id: id.into(),
                name: "Audit".into(),
                prompt: "Review the repository".into(),
                harness: "codex".into(),
                model: "model".into(),
                model_settings: HashMap::new(),
                cwd: "/tmp".into(),
                workspace_mode: "current".into(),
                worktree_cwd: String::new(),
                session_folder_id: String::new(),
                reuse_session: false,
                runtime_mode: "auto".into(),
                trigger_kind: "time".into(),
                trigger_event: String::new(),
                schedule_kind: "daily".into(),
                minute: 0,
                time: "09:00".into(),
                day_of_week: 1,
                triggers: None,
                missed_run_grace_minutes: 720,
                enabled: true,
                next_run_at: 10,
                last_run_at: None,
                last_run_status: None,
                last_run_error: None,
                last_session_id: None,
                created_at: 1,
                updated_at: 1,
            }
        }

        fn setup() -> Connection {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            ensure_tables(&conn).unwrap();
            write_automation(&conn, &automation("audit")).unwrap();
            conn
        }

        fn run(conn: &Connection, owner: &str, status: &str) -> String {
            let mut run = new_run("audit", "scheduled", 5, 5, "Review");
            run.owner = Some(owner.into());
            run.status = status.into();
            write_run(conn, &run).unwrap();
            run.id
        }

        fn status(conn: &Connection, id: &str) -> (String, Option<String>) {
            let run = get_run(conn, id).unwrap().unwrap();
            (run.status, run.owner)
        }

        fn live(labels: &[&str]) -> HashSet<String> {
            labels.iter().map(|label| label.to_string()).collect()
        }

        #[test]
        fn opening_another_window_leaves_live_runs_alone() {
            let mut conn = setup();
            let running = run(&conn, "main", "running");
            let held = run(&conn, "main", "pending");
            let (due, _) =
                adopt_runs(&mut conn, "window-2", &live(&["main", "window-2"]), 9).unwrap();
            assert!(due.is_empty());
            assert_eq!(
                status(&conn, &running),
                ("running".into(), Some("main".into()))
            );
            assert_eq!(
                status(&conn, &held),
                ("pending".into(), Some("main".into()))
            );
        }

        #[test]
        fn a_closed_windows_runs_move_to_one_live_window() {
            let mut conn = setup();
            let running = run(&conn, "main", "running");
            let held = run(&conn, "main", "pending");
            let windows = live(&["window-2", "window-3"]);
            let (due, _) = adopt_runs(&mut conn, "window-2", &windows, 9).unwrap();
            assert_eq!(due.len(), 1);
            assert_eq!(
                status(&conn, &held),
                ("pending".into(), Some("window-2".into()))
            );
            assert_eq!(status(&conn, &running).0, "cancelled");
            // The next window finds nothing left to take.
            let (again, _) = adopt_runs(&mut conn, "window-3", &windows, 9).unwrap();
            assert!(again.is_empty());
        }

        #[test]
        fn a_pending_run_starts_once() {
            let mut conn = setup();
            let id = run(&conn, "main", "pending");
            let windows = live(&["main", "window-2"]);
            assert!(start_run(&mut conn, &id, "window-2", &windows, 9)
                .unwrap()
                .is_none());
            assert!(start_run(&mut conn, &id, "main", &windows, 9)
                .unwrap()
                .is_some());
            assert!(start_run(&mut conn, &id, "main", &windows, 9)
                .unwrap()
                .is_none());
            assert_eq!(status(&conn, &id).0, "running");
        }

        #[test]
        fn stale_callbacks_cannot_rewrite_a_finished_run() {
            let mut conn = setup();
            let id = run(&conn, "main", "running");
            let windows = live(&["main"]);
            let update = |status: &str| RunUpdate {
                status: status.into(),
                session_id: None,
                error: None,
            };
            update_run(&mut conn, &id, "main", &windows, update("cancelled"), 9).unwrap();
            assert!(update_run(&mut conn, &id, "main", &windows, update("succeeded"), 10).is_err());
            assert!(update_run(&mut conn, &id, "main", &windows, update("running"), 10).is_err());
            assert_eq!(status(&conn, &id).0, "cancelled");

            let pending = run(&conn, "main", "pending");
            assert!(update_run(
                &mut conn,
                &pending,
                "main",
                &windows,
                update("succeeded"),
                9
            )
            .is_err());
            let other = run(&conn, "main", "running");
            assert!(update_run(
                &mut conn,
                &other,
                "window-2",
                &live(&["main", "window-2"]),
                update("failed"),
                9
            )
            .is_err());
        }

        #[test]
        fn turning_an_automation_off_stops_its_held_run() {
            let mut conn = setup();
            let held = run(&conn, "main", "pending");
            let mut manual = new_run("audit", "manual", 5, 5, "Review");
            manual.owner = Some("main".into());
            write_run(&conn, &manual).unwrap();

            let mut off = automation("audit");
            off.enabled = false;
            write_automation(&conn, &off).unwrap();
            cancel_waiting_runs(&conn, &mut off, 9).unwrap();
            assert_eq!(status(&conn, &held).0, "cancelled");
            assert_eq!(status(&conn, &manual.id).0, "pending");
            // Even a run the cancel missed is checked again when it starts.
            let late = run(&conn, "main", "pending");
            assert!(start_run(&mut conn, &late, "main", &live(&["main"]), 9)
                .unwrap()
                .is_none());
            assert_eq!(status(&conn, &late).0, "cancelled");
        }

        #[test]
        fn a_run_starts_with_the_automations_current_settings() {
            let mut conn = setup();
            let id = run(&conn, "main", "pending");
            let mut edited = automation("audit");
            edited.model = "newer".into();
            write_automation(&conn, &edited).unwrap();
            let started = start_run(&mut conn, &id, "main", &live(&["main"]), 9)
                .unwrap()
                .unwrap();
            assert_eq!(started.automation.model, "newer");
        }

        #[test]
        fn restart_recovery_cancels_running_and_frees_pending_runs() {
            let mut conn = setup();
            let running = run(&conn, "main", "running");
            let pending = run(&conn, "main", "pending");
            recover_after_restart(&mut conn, 9).unwrap();
            assert_eq!(status(&conn, &running).0, "cancelled");
            assert_eq!(status(&conn, &pending), ("pending".into(), None));
        }
    }
}
