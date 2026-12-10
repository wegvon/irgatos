use std::collections::HashSet;

use rusqlite::{params, Connection};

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
        let (due, _) = adopt_runs(&mut conn, "window-2", &live(&["main", "window-2"]), 9).unwrap();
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
