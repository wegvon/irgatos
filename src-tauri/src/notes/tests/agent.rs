use super::*;
use crate::irgat_scope::SessionIrgatScope;

#[test]
fn notes_are_summarised_without_their_body() {
    let note = Note {
        id: "n1".into(),
        slug: "plan".into(),
        title: "Plan".into(),
        body: "# Plan\n\nShip the release.\n\n```sh\ncargo test\n```\n- **Done** when green".into(),
        tags: vec!["work".into()],
        pinned: true,
        source_session_id: None,
        source_cwd: Some("/work/Edefyn".into()),
        slug_pending: false,
        created_at: 1,
        updated_at: 2,
    };
    let summary = note_summary(&note);
    assert_eq!(summary["id"], "n1");
    assert_eq!(summary["slug"], "plan");
    assert_eq!(summary["tags"][0], "work");
    assert_eq!(summary["pinned"], json!(true));
    assert_eq!(summary["sourceCwd"], "/work/Edefyn");
    assert_eq!(summary["updatedAt"], json!(2));
    assert_eq!(
        summary["preview"],
        "Ship the release. Done when green".to_string()
    );
    assert!(summary.get("body").is_none());
    assert_eq!(note_preview("# Plan\n\n---\n", "Plan"), "");
    let long = format!("{}\n\n{}", "a".repeat(100), "b".repeat(100));
    assert_eq!(note_preview(&long, "Plan").chars().count(), PREVIEW_MAX);
}

#[test]
fn a_note_without_a_title_is_named_from_its_body() {
    assert_eq!(
        note_title_from_body("# Release **notes**\n\nmore"),
        "Release notes"
    );
    assert_eq!(
        note_title_from_body("```\nnot a title\n```\n\nReal line"),
        "Real line"
    );
    assert_eq!(
        note_title_from_body("[Link](https://x.test) text"),
        "Link text"
    );
    assert_eq!(
        note_title_from_body("![image](/note-assets/a/b.png)"),
        "image"
    );
    assert_eq!(note_title_from_body(""), "Untitled");
    assert!(
        note_title_from_body(&"x".repeat(TITLE_MAX + 50))
            .chars()
            .count()
            <= TITLE_MAX
    );
}

#[test]
fn note_slugs_accept_the_mention_syntax_only() {
    assert_eq!(note_slug("plan").unwrap(), "plan");
    assert_eq!(note_slug("@note/plan").unwrap(), "plan");
    assert_eq!(note_slug("note/plan-2").unwrap(), "plan-2");
    assert_eq!(note_slug("  sifreler  ").unwrap(), "sifreler");
    for bad in ["", "  ", "../plan", "plan/extra", "plan twe", "plän"] {
        assert!(note_slug(bad).is_err(), "{bad}");
    }
}

fn agent_app() -> tauri::App<tauri::test::MockRuntime> {
    let app = tauri::test::mock_app();
    app.manage(SessionStore::open_in_memory().unwrap());
    app
}

fn agent<R: tauri::Runtime>(
    app: &AppHandle<R>,
    request: &str,
    action: &str,
    input: Value,
) -> Result<Value, String> {
    notes_dispatch(
        app,
        None,
        "session-1",
        "/work/Edefyn",
        request,
        action,
        &input,
    )
}

#[test]
fn agent_action_names_stay_in_sync_with_the_dispatch() {
    assert_eq!(NOTES_CHANGED_EVENT, "notes:changed");
    assert_eq!(AGENT_ACTIONS.len(), 6);
    let app = agent_app();
    let handle = app.handle();
    for (action, input) in [
        ("notes.list", json!({})),
        ("notes.search", json!({"query": "x"})),
        ("notes.read", json!({"id": "missing"})),
        ("notes.write", json!({"title": "T", "body": "B"})),
        ("notes.append", json!({"id": "missing", "text": "x"})),
        ("notes.delete", json!({"id": "missing"})),
    ] {
        assert!(AGENT_ACTIONS.contains(&action), "{action}");
        if let Err(error) = agent(handle, "req-contract", action, input) {
            assert!(!error.contains("Unknown notes action"), "{action}: {error}");
        }
    }
    assert!(agent(handle, "req-unknown", "notes.unknown", json!({}))
        .unwrap_err()
        .contains("Unknown notes action"));
}

#[test]
fn agent_notes_round_trip_through_sqlite() {
    let app = agent_app();
    let handle = app.handle();
    let note = agent(
        handle,
        "req-1",
        "notes.write",
        json!({
            "title": "Şifreler",
            "body": "# Şifreler\n\nSunucu notu",
            "tags": ["Work"],
            "project": "Edefyn",
        }),
    )
    .unwrap();
    assert_eq!(note["id"], "app-session-1-req-1");
    assert_eq!(note["slug"], "sifreler");
    assert_eq!(note["tags"][0], "work");
    assert_eq!(note["sourceCwd"], "/work/Edefyn");
    assert_eq!(note["sourceSessionId"], "session-1");
    assert_eq!(note["pinned"], json!(false));

    // A retried create under the same request ID returns the same note…
    let again = agent(
        handle,
        "req-1",
        "notes.write",
        json!({
            "title": "Şifreler",
            "body": "# Şifreler\n\nSunucu notu",
            "tags": ["Work"],
            "project": "Edefyn",
        }),
    )
    .unwrap();
    assert_eq!(again["id"], note["id"]);
    assert_eq!(again["updatedAt"], note["updatedAt"]);
    // …and different content is refused instead of overwriting it.
    let reused = agent(handle, "req-1", "notes.write", json!({"body": "Başka"})).unwrap_err();
    assert!(reused.contains("already used"), "{reused}");

    let listed = agent(handle, "req-2", "notes.list", json!({})).unwrap();
    assert_eq!(listed["total"], json!(1));
    assert_eq!(listed["offset"], json!(0));
    assert_eq!(listed["notes"][0]["slug"], "sifreler");
    assert_eq!(listed["notes"][0]["preview"], "Sunucu notu");
    assert_eq!(listed["notes"][0]["pinned"], json!(false));
    assert_eq!(listed["notes"][0]["sourceCwd"], "/work/Edefyn");
    assert!(listed["notes"][0].get("body").is_none());

    // A chat hands over @note/<slug>; the note opens by it too.
    let read = agent(
        handle,
        "req-3",
        "notes.read",
        json!({"slug": "@note/sifreler"}),
    )
    .unwrap();
    assert_eq!(read["id"], note["id"]);
    assert_eq!(read["body"], "# Şifreler\n\nSunucu notu");
    assert!(read["assetPaths"].as_array().unwrap().is_empty());

    let found = agent(handle, "req-4", "notes.search", json!({"query": "SUNUCU"})).unwrap();
    assert_eq!(found["total"], json!(1));
    assert!(agent(handle, "req-5", "notes.search", json!({"query": "   "})).is_err());

    let appended = agent(
        handle,
        "req-6",
        "notes.append",
        json!({"id": note["id"], "text": "Eklendi", "heading": "Notlar"}),
    )
    .unwrap();
    assert!(appended["body"]
        .as_str()
        .unwrap()
        .ends_with("## Notlar\nEklendi"));

    let deleted = agent(handle, "req-7", "notes.delete", json!({"id": note["id"]})).unwrap();
    assert_eq!(deleted["deleted"], json!(true));
    assert_eq!(deleted["id"], note["id"]);
    let listed = agent(handle, "req-8", "notes.list", json!({})).unwrap();
    assert_eq!(listed["total"], json!(0));
}

#[test]
fn agents_only_delete_the_notes_they_created() {
    let app = agent_app();
    let handle = app.handle();
    let store = note_store(handle).unwrap();
    {
        let conn = store.lock_conn().unwrap();
        upsert_note(&conn, &note_input("user-note", "Personal", "kept")).unwrap();
        upsert_note(
            &conn,
            &NoteUpsert {
                source_session_id: Some("session-1".into()),
                ..note_input("session-note", "Shared", "mine")
            },
        )
        .unwrap();
    }
    let refused = agent(handle, "req-1", "notes.delete", json!({"id": "user-note"})).unwrap_err();
    assert!(
        refused.contains("Agents can only delete notes they created"),
        "{refused}"
    );
    {
        let conn = store.lock_conn().unwrap();
        assert!(get_note(&conn, "user-note").unwrap().is_some());
    }
    // A note this session wrote is the agent's to delete.
    assert_eq!(
        agent(
            handle,
            "req-2",
            "notes.delete",
            json!({"id": "session-note"})
        )
        .unwrap()["deleted"],
        json!(true)
    );
    // An agent-created note belongs to the agents, whichever chat asks.
    let created = agent(
        handle,
        "req-3",
        "notes.write",
        json!({"title": "Helper", "body": "x"}),
    )
    .unwrap();
    let elsewhere = notes_dispatch(
        handle,
        None,
        "session-2",
        "/work/Edefyn",
        "req-4",
        "notes.delete",
        &json!({"id": created["id"]}),
    )
    .unwrap();
    assert_eq!(elsewhere["deleted"], json!(true));
}

#[test]
fn agent_writes_link_a_project_and_respect_a_shared_edit() {
    let app = agent_app();
    let handle = app.handle();
    let created = agent(
        handle,
        "r1",
        "notes.write",
        json!({
            "title": "Plan",
            "body": "Body",
            "project": "/work/Other",
            "pinned": true,
        }),
    )
    .unwrap();
    assert_eq!(created["sourceCwd"], "/work/Other");
    assert_eq!(created["pinned"], json!(true));
    let id = created["id"].clone();
    let updated_at = created["updatedAt"].clone();
    pause();

    let edited = agent(
        handle,
        "r2",
        "notes.write",
        json!({"id": id, "body": "Edited", "expectedUpdatedAt": updated_at}),
    )
    .unwrap();
    assert_eq!(edited["body"], "Edited");
    // An expectation the note has moved past is refused, not applied.
    let stale = agent(
        handle,
        "r3",
        "notes.write",
        json!({"id": id, "body": "Stale", "expectedUpdatedAt": updated_at}),
    )
    .unwrap_err();
    assert!(stale.contains(CONFLICT), "{stale}");
    let read = agent(handle, "r4", "notes.read", json!({"id": id})).unwrap();
    assert_eq!(read["body"], "Edited");
    // A note keeps its project when a later write does not name one.
    assert_eq!(read["sourceCwd"], "/work/Other");
    assert_eq!(read["pinned"], json!(true));

    let plain = agent(
        handle,
        "r5",
        "notes.write",
        json!({"id": id, "body": "No expectation"}),
    )
    .unwrap();
    assert_eq!(plain["body"], "No expectation");
    let appended = agent(
        handle,
        "r6",
        "notes.append",
        json!({"id": id, "text": "More", "expectedUpdatedAt": updated_at}),
    )
    .unwrap_err();
    assert!(appended.contains(CONFLICT), "{appended}");
}

#[test]
fn agent_note_inputs_are_checked_before_anything_is_written() {
    let app = agent_app();
    let handle = app.handle();
    assert!(agent(handle, "r", "notes.list", json!({"bogus": 1}))
        .unwrap_err()
        .contains("unknown field"));
    assert!(agent(
        handle,
        "r",
        "notes.search",
        json!({"query": "x", "limit": 0})
    )
    .unwrap_err()
    .contains("limit must be an integer from 1 to 100"));
    assert!(agent(handle, "r", "notes.list", json!({"offset": -1})).is_err());
    assert!(agent(handle, "r", "notes.read", json!({}))
        .unwrap_err()
        .contains("notes.read takes"));
    assert!(agent(handle, "r", "notes.read", json!({"slug": "../etc"}))
        .unwrap_err()
        .contains("Invalid note slug"));
    assert!(agent(handle, "r", "notes.read", json!({"id": "missing"}))
        .unwrap_err()
        .contains("Note was not found"));
    assert!(agent(handle, "r", "notes.append", json!({"id": "n1"})).is_err());
    assert!(agent(handle, "r", "notes.write", json!({"id": "n1"}))
        .unwrap_err()
        .contains("Supply a title or body"));
    assert!(agent(
        handle,
        "r",
        "notes.write",
        json!({"body": "x", "project": "Nowhere"})
    )
    .unwrap_err()
    .contains("Unknown project"));
    // A note exists now, so an update with nothing to change is refused.
    let created = agent(
        handle,
        "r2",
        "notes.write",
        json!({"title": "Plan", "body": "Body"}),
    )
    .unwrap();
    assert!(
        agent(handle, "r3", "notes.write", json!({"id": created["id"]}))
            .unwrap_err()
            .contains("Supply title, body, tags, project or pinned")
    );
    assert_eq!(
        agent(handle, "r4", "notes.list", json!({})).unwrap()["total"],
        json!(1)
    );
}

#[test]
fn a_scoped_irgat_reaches_only_its_projects_notes() {
    let app = agent_app();
    let handle = app.handle();
    let write = |session: &str, cwd: &str, request: &str, title: &str| {
        notes_dispatch(
            handle,
            None,
            session,
            cwd,
            request,
            "notes.write",
            &json!({"title": title, "body": "x"}),
        )
        .unwrap()
    };
    let mine = write("user-chat", "/work/Edefyn", "a1", "Edefyn plan");
    let secret = write("user-chat", "/work/Secret", "a2", "Secret plan");
    let scope = SessionIrgatScope {
        irgat_id: "irgat-a".into(),
        projects: vec!["/work/Edefyn".into()],
        ..Default::default()
    };
    let scoped = |action: &str, input: Value| {
        notes_dispatch(
            handle,
            Some(&scope),
            "irgat-s",
            "/home/me",
            "r",
            action,
            &input,
        )
    };
    let listed = scoped("notes.list", json!({})).unwrap();
    assert_eq!(listed["total"], json!(1));
    assert!(!listed.to_string().contains("Secret plan"));
    let searched = scoped("notes.search", json!({"query": "plan"})).unwrap();
    assert_eq!(searched["total"], json!(1));
    assert!(scoped("notes.read", json!({"id": mine["id"]})).is_ok());
    let refused = crate::irgat_scope::NO_PROJECT_ACCESS;
    assert_eq!(
        scoped("notes.read", json!({"id": secret["id"]})).unwrap_err(),
        refused
    );
    assert_eq!(
        scoped("notes.append", json!({"id": secret["id"], "text": "y"})).unwrap_err(),
        refused
    );
    assert_eq!(
        scoped("notes.write", json!({"id": secret["id"], "body": "y"})).unwrap_err(),
        refused
    );
    assert_eq!(
        scoped("notes.list", json!({"project": "/work/Secret"})).unwrap_err(),
        refused
    );
    assert_eq!(
        scoped(
            "notes.write",
            json!({"body": "y", "project": "/work/Secret"})
        )
        .unwrap_err(),
        refused
    );
    // Visible is not owned: another chat's note in its project stays.
    assert!(scoped("notes.delete", json!({"id": mine["id"]})).is_err());
    let own = scoped("notes.write", json!({"title": "Own", "body": "z"})).unwrap();
    assert!(scoped("notes.read", json!({"id": own["id"]})).is_ok());
    assert_eq!(
        scoped("notes.delete", json!({"id": own["id"]})).unwrap()["deleted"],
        json!(true)
    );
}
