use super::*;
use crate::irgat_scope::SessionIrgatScope;

/// The board a window opens: no archived cards.
fn load_board(conn: &mut Connection, project: &str) -> Result<KanbanBoard, String> {
    load_board_with(conn, project, false)
}

fn input(id: &str, title: &str) -> KanbanCardInput {
    KanbanCardInput {
        id: id.into(),
        title: title.into(),
        notes: String::new(),
        labels: Vec::new(),
        assignee_irgat_id: None,
        priority: None,
        due_at: None,
        checklist: None,
        archived: None,
    }
}

fn titles(column: &KanbanColumn) -> Vec<&str> {
    column
        .cards
        .iter()
        .map(|card| card.title.as_str())
        .collect()
}

#[test]
fn a_board_starts_with_the_default_columns_once() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let first = load_board(&mut conn, "/work/app/").unwrap();
    assert_eq!(first.project, "/work/app");
    assert_eq!(
        first
            .columns
            .iter()
            .map(|column| column.title.as_str())
            .collect::<Vec<_>>(),
        DEFAULT_COLUMNS
    );
    let again = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(again.id, first.id);
    assert_eq!(again.columns.len(), 4);
    assert!(load_board(&mut conn, "  ").is_err());
}

#[test]
fn boards_are_scoped_per_project() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let app = load_board(&mut conn, "/work/app").unwrap();
    let api = load_board(&mut conn, "/work/api").unwrap();
    assert_ne!(app.id, api.id);
    create_card(&mut conn, &app.columns[0].id, &input("c1", "Ship"), None, 1).unwrap();
    assert_eq!(
        load_board(&mut conn, "/work/app").unwrap().columns[0]
            .cards
            .len(),
        1
    );
    assert!(load_board(&mut conn, "/work/api").unwrap().columns[0]
        .cards
        .is_empty());
    // Moving across boards transfers the card cleanly to the target column.
    move_card(&mut conn, "c1", &api.columns[1].id, 0, 2).unwrap();
    assert!(load_board(&mut conn, "/work/app").unwrap().columns[0]
        .cards
        .is_empty());
    assert_eq!(
        load_board(&mut conn, "/work/api").unwrap().columns[1].cards[0].id,
        "c1"
    );
}

#[test]
fn cards_are_created_in_place_and_normalized() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let backlog = &board.columns[0].id;
    create_card(&mut conn, backlog, &input("a", "First"), None, 1).unwrap();
    create_card(&mut conn, backlog, &input("b", "Second"), None, 1).unwrap();
    let top = create_card(
        &mut conn,
        backlog,
        &KanbanCardInput {
            id: "c".into(),
            title: "  Fix\nlogin   flow ".into(),
            notes: "line\r\nnext".into(),
            labels: vec![
                "Bug".into(),
                "#bug".into(),
                "needs review".into(),
                "p1".into(),
                "extra".into(),
            ],
            ..input("c", "")
        },
        Some(0),
        5,
    )
    .unwrap();
    assert_eq!(top.title, "Fix login flow");
    assert_eq!(top.notes, "line\nnext");
    assert_eq!(top.labels, vec!["bug", "needs-review", "p1"]);
    assert_eq!((top.created_at, top.updated_at), (5, 5));
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(
        titles(&board.columns[0]),
        vec!["Fix login flow", "First", "Second"]
    );
    assert!(create_card(&mut conn, "missing", &input("d", "Lost"), None, 1).is_err());
    assert!(create_card(&mut conn, backlog, &input("bad id", "Nope"), None, 1).is_err());
}

#[test]
fn updates_only_touch_the_timestamp_when_something_changed() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    create_card(
        &mut conn,
        &board.columns[0].id,
        &input("a", "Plan"),
        None,
        10,
    )
    .unwrap();
    let same = update_card(&conn, &input("a", "Plan"), 20).unwrap();
    assert_eq!(same.updated_at, 10);
    let edited = update_card(
        &conn,
        &KanbanCardInput {
            notes: "## Steps".into(),
            ..input("a", "")
        },
        30,
    )
    .unwrap();
    assert_eq!(edited.title, "Untitled");
    assert_eq!(edited.notes, "## Steps");
    assert_eq!((edited.created_at, edited.updated_at), (10, 30));
    assert!(update_card(&conn, &input("gone", "x"), 40).is_err());
    let huge = KanbanCardInput {
        notes: "x".repeat(NOTES_MAX + 1),
        ..input("a", "Plan")
    };
    assert!(update_card(&conn, &huge, 50).is_err());
}

#[test]
fn moving_cards_renumbers_both_columns() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let (backlog, doing) = (&board.columns[0].id, &board.columns[1].id);
    for (id, title) in [("a", "A"), ("b", "B"), ("c", "C")] {
        create_card(&mut conn, backlog, &input(id, title), None, 1).unwrap();
    }
    move_card(&mut conn, "c", backlog, 0, 2).unwrap();
    let board_now = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(titles(&board_now.columns[0]), vec!["C", "A", "B"]);
    assert_eq!(board_now.columns[0].cards[0].updated_at, 1);

    move_card(&mut conn, "a", doing, 99, 3).unwrap();
    move_card(&mut conn, "b", doing, 0, 4).unwrap();
    let board_now = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(titles(&board_now.columns[0]), vec!["C"]);
    assert_eq!(titles(&board_now.columns[1]), vec!["B", "A"]);
    assert_eq!(board_now.columns[1].cards[1].updated_at, 3);
    let positions: Vec<i64> = conn
        .prepare("SELECT position FROM kanban_cards WHERE column_id = ?1 ORDER BY position")
        .unwrap()
        .query_map([doing], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(positions, vec![0, 1]);
}

#[test]
fn a_deleted_card_restores_with_its_identity_and_place() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let backlog = &board.columns[0].id;
    for (id, title) in [("a", "A"), ("b", "B"), ("c", "C")] {
        create_card(&mut conn, backlog, &input(id, title), None, 7).unwrap();
    }
    let deleted = load_board(&mut conn, "/work/app").unwrap().columns[0].cards[1].clone();
    delete_card(&mut conn, "b").unwrap();
    delete_card(&mut conn, "b").unwrap();
    assert_eq!(
        titles(&load_board(&mut conn, "/work/app").unwrap().columns[0]),
        vec!["A", "C"]
    );
    let restored = restore_card(&mut conn, &deleted, 1).unwrap();
    assert_eq!(restored.created_at, 7);
    assert_eq!(
        titles(&load_board(&mut conn, "/work/app").unwrap().columns[0]),
        vec!["A", "B", "C"]
    );
    assert!(restore_card(&mut conn, &deleted, 1).is_err());
}

#[test]
fn deleting_a_column_takes_its_cards_and_undo_brings_both_back() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let review = board.columns[2].id.clone();
    create_card(&mut conn, &review, &input("a", "A"), None, 1).unwrap();
    create_card(&mut conn, &review, &input("b", "B"), None, 1).unwrap();
    let snapshot = load_board(&mut conn, "/work/app").unwrap().columns[2].clone();
    delete_column(&mut conn, &review).unwrap();
    let after = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(after.columns.len(), 3);
    let orphans: i64 = conn
        .query_row("SELECT COUNT(*) FROM kanban_cards", [], |row| row.get(0))
        .unwrap();
    assert_eq!(orphans, 0);

    restore_column(&mut conn, &board.id, &snapshot, 2).unwrap();
    let restored = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(restored.columns[2].title, "Review");
    assert_eq!(titles(&restored.columns[2]), vec!["A", "B"]);
    assert_eq!(restored.columns[3].title, "Done");
}

#[test]
fn columns_can_be_added_renamed_and_reordered() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let blocked = create_column(&mut conn, &board.id, "blocked", " Blocked ", 3).unwrap();
    assert_eq!(blocked.title, "Blocked");
    move_column(&mut conn, "blocked", 1).unwrap();
    rename_column(&conn, "blocked", "Waiting", 4).unwrap();
    assert!(rename_column(&conn, "blocked", "   ", 5).is_err());
    assert!(rename_column(&conn, "missing", "Name", 5).is_err());
    let names: Vec<String> = load_board(&mut conn, "/work/app")
        .unwrap()
        .columns
        .into_iter()
        .map(|column| column.title)
        .collect();
    assert_eq!(
        names,
        vec!["Backlog", "Waiting", "In progress", "Review", "Done"]
    );
    for index in names.len()..COLUMNS_MAX {
        create_column(&mut conn, &board.id, &format!("col-{index}"), "More", 6).unwrap();
    }
    assert!(create_column(&mut conn, &board.id, "one-too-many", "More", 7).is_err());
}

#[test]
fn the_board_survives_reopening_the_database() {
    let path = std::env::temp_dir().join(format!(
        "irgat-kanban-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let board_id = {
        let store = SessionStore::open(path.join("test.db")).unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        create_card(
            &mut conn,
            &board.columns[1].id,
            &input("a", "Kept"),
            None,
            1,
        )
        .unwrap();
        board.id
    };
    {
        let store = SessionStore::open(path.join("test.db")).unwrap();
        let mut conn = store.lock_conn().unwrap();
        let board = load_board(&mut conn, "/work/app").unwrap();
        assert_eq!(board.id, board_id);
        assert_eq!(titles(&board.columns[1]), vec!["Kept"]);
    }
    std::fs::remove_dir_all(path).unwrap();
}

fn save_session(conn: &Connection, id: &str, title: &str, blocks: serde_json::Value) {
    conn.execute(
        "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, blocks_json, created_at, updated_at)
         VALUES (?1, '/work/app', 'claude', 'default', 'default', ?2, ?3, 1, 1)",
        params![id, title, blocks.to_string()],
    )
    .unwrap();
}

#[test]
fn status_comes_from_the_last_sent_turn() {
    let turn = |extra: serde_json::Value| {
        let mut blocks = vec![
            serde_json::json!({ "id": "u0", "role": "user", "text": "first" }),
            serde_json::json!({ "id": "e0", "role": "system", "notice": "error", "text": "old" }),
            serde_json::json!({ "id": "u1", "role": "user", "text": "again" }),
        ];
        if !extra.is_null() {
            blocks.push(extra);
        }
        serde_json::Value::Array(blocks).to_string()
    };
    assert_eq!(status_from_blocks("[]"), "draft");
    assert_eq!(
        status_from_blocks(
            &serde_json::json!([{ "id": "d", "role": "user", "draft": true }]).to_string()
        ),
        "draft"
    );
    assert_eq!(
        status_from_blocks(&turn(serde_json::Value::Null)),
        "finished"
    );
    assert_eq!(
        status_from_blocks(&turn(
            serde_json::json!({ "id": "e1", "role": "system", "notice": "error" })
        )),
        "failed"
    );
    assert_eq!(
        status_from_blocks(&turn(
            serde_json::json!({ "id": "i1", "role": "system", "notice": "interrupt" })
        )),
        "stopped"
    );
    assert_eq!(status_from_blocks("not json"), "draft");
}

#[test]
fn cards_link_to_sessions_and_read_their_titles() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    create_card(
        &mut conn,
        &board.columns[0].id,
        &input("a", "Fix login"),
        None,
        1,
    )
    .unwrap();
    save_session(
        &conn,
        "s1",
        "Login redirect",
        serde_json::json!([
            { "id": "u", "role": "user", "text": "fix it" },
            { "id": "e", "role": "system", "notice": "error", "text": "boom" }
        ]),
    );

    let linked = link_session(&conn, "a", Some("s1"), 5).unwrap();
    assert_eq!(
        linked.session,
        Some(KanbanCardSession {
            id: "s1".into(),
            status: Some("failed".into()),
            title: Some("Login redirect".into()),
            harness: Some("claude".into()),
            saved: true,
        })
    );
    assert_eq!(linked.updated_at, 5);

    let draft = link_session(&conn, "a", Some("unsaved"), 6).unwrap();
    let session = draft.session.unwrap();
    assert_eq!(session.status.as_deref(), Some("draft"));
    assert!(!session.saved);
    assert_eq!(session.title, None);

    let cleared = link_session(&conn, "a", None, 7).unwrap();
    assert_eq!(cleared.session, None);
    assert!(link_session(&conn, "a", Some("bad id!"), 8).is_err());
    assert!(link_session(&conn, "missing", Some("s1"), 8).is_err());
}

#[test]
fn session_status_updates_every_linked_card_once() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let app = load_board(&mut conn, "/work/app").unwrap();
    let api = load_board(&mut conn, "/work/api").unwrap();
    create_card(&mut conn, &app.columns[0].id, &input("a", "One"), None, 1).unwrap();
    create_card(&mut conn, &api.columns[0].id, &input("b", "Two"), None, 1).unwrap();
    create_card(&mut conn, &api.columns[1].id, &input("c", "Other"), None, 1).unwrap();
    link_session(&conn, "a", Some("s1"), 2).unwrap();
    link_session(&conn, "b", Some("s1"), 2).unwrap();
    link_session(&conn, "c", Some("s2"), 2).unwrap();

    let mut changed = record_session_status(&conn, "s1", "running").unwrap();
    changed.sort();
    assert_eq!(changed, vec!["/work/api", "/work/app"]);
    assert!(record_session_status(&conn, "s1", "running")
        .unwrap()
        .is_empty());
    assert!(record_session_status(&conn, "s1", "exploded").is_err());
    assert_eq!(
        get_card(&conn, "a")
            .unwrap()
            .session
            .unwrap()
            .status
            .as_deref(),
        Some("running")
    );
    assert_eq!(get_card(&conn, "a").unwrap().updated_at, 2);
    assert_eq!(
        get_card(&conn, "c")
            .unwrap()
            .session
            .unwrap()
            .status
            .as_deref(),
        Some("draft")
    );

    let links = session_links(&conn).unwrap();
    assert_eq!(
        links
            .iter()
            .map(|link| (
                link.session_id.as_str(),
                link.card_id.as_str(),
                link.project.as_str()
            ))
            .collect::<Vec<_>>(),
        vec![
            ("s1", "b", "/work/api"),
            ("s2", "c", "/work/api"),
            ("s1", "a", "/work/app")
        ]
    );
}

#[test]
fn restoring_a_card_or_column_keeps_its_session() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let column = board.columns[0].id.clone();
    create_card(&mut conn, &column, &input("a", "Linked"), None, 1).unwrap();
    let card = link_session(&conn, "a", Some("s1"), 2).unwrap();
    record_session_status(&conn, "s1", "finished").unwrap();
    let card = KanbanCard {
        session: get_card(&conn, "a").unwrap().session,
        ..card
    };
    delete_card(&mut conn, "a").unwrap();
    let restored = restore_card(&mut conn, &card, 0).unwrap();
    assert_eq!(restored.session, card.session);

    let full = load_board(&mut conn, "/work/app").unwrap().columns[0].clone();
    delete_column(&mut conn, &column).unwrap();
    restore_column(&mut conn, &board.id, &full, 0).unwrap();
    let again = get_card(&conn, "a").unwrap();
    assert_eq!(again.session.unwrap().status.as_deref(), Some("finished"));
}

fn live(id: &str, title: &str, status: &str) -> KanbanSessionSync {
    KanbanSessionSync {
        session_id: id.into(),
        title: title.into(),
        status: Some(status.into()),
        backfill: false,
        force: false,
    }
}

fn saved(id: &str, title: &str) -> KanbanSessionSync {
    KanbanSessionSync {
        status: None,
        backfill: true,
        ..live(id, title, "draft")
    }
}

fn column_of(board: &KanbanBoard, session_id: &str) -> Option<String> {
    board.columns.iter().find_map(|column| {
        column
            .cards
            .iter()
            .any(|card| card.session.as_ref().map(|s| s.id.as_str()) == Some(session_id))
            .then(|| column.title.clone())
    })
}

fn card_for(board: &KanbanBoard, session_id: &str) -> KanbanCard {
    board
        .columns
        .iter()
        .flat_map(|column| &column.cards)
        .find(|card| card.session.as_ref().map(|s| s.id.as_str()) == Some(session_id))
        .cloned()
        .unwrap()
}

#[test]
fn sessions_land_in_the_column_for_their_state() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let changed = sync_sessions(
        &mut conn,
        "/work/app/",
        &[
            live("draft", "Plan it", "draft"),
            live("run", "Build it", "running"),
            live("ask", "Ask first", "needs-input"),
            live("done", "Shipped", "finished"),
            live("boom", "Broke", "failed"),
            live("newer", "Also asking", "needs-input"),
        ],
        10,
    )
    .unwrap();
    assert_eq!(changed, vec!["/work/app"]);
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(titles(&board.columns[0]), vec!["Plan it"]);
    assert_eq!(titles(&board.columns[1]), vec!["Build it"]);
    assert_eq!(
        titles(&board.columns[2]),
        vec!["Also asking", "Broke", "Ask first"]
    );
    assert_eq!(titles(&board.columns[3]), vec!["Shipped"]);
    let card = card_for(&board, "ask");
    assert_eq!(card.auto_title.as_deref(), Some("Ask first"));
    assert_eq!(card.session.unwrap().status.as_deref(), Some("needs-input"));

    let again = sync_sessions(
        &mut conn,
        "/work/app",
        &[live("ask", "Ask first", "needs-input")],
        11,
    )
    .unwrap();
    assert!(again.is_empty());
    assert!(sync_sessions(&mut conn, "/work/app", &[live("x", "X", "exploded")], 12).is_err());
}

#[test]
fn cards_follow_state_changes_but_keep_a_manual_place_until_the_next_one() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Fix login", "running")],
        1,
    )
    .unwrap();
    let review = load_board(&mut conn, "/work/app").unwrap().columns[2]
        .id
        .clone();
    create_card(&mut conn, &review, &input("manual", "Read docs"), None, 1).unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Fix login", "needs-input")],
        2,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(titles(&board.columns[2]), vec!["Fix login", "Read docs"]);
    assert_eq!(card_for(&board, "s1").updated_at, 2);

    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Fix login", "finished")],
        3,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "s1").as_deref(), Some("Done"));

    let card = card_for(&board, "s1");
    move_card(&mut conn, &card.id, &board.columns[0].id, 0, 4).unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Fix login", "finished")],
        5,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "s1").as_deref(), Some("Backlog"));

    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Fix login", "running")],
        6,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "s1").as_deref(), Some("In progress"));
}

#[test]
fn renamed_and_missing_columns_still_sync() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    rename_column(&conn, &board.columns[1].id, "Doing", 1).unwrap();
    delete_column(&mut conn, &board.columns[2].id).unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[
            live("run", "Run", "running"),
            live("ask", "Ask", "needs-input"),
        ],
        2,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "run").as_deref(), Some("Doing"));
    assert_eq!(column_of(&board, "ask").as_deref(), Some("Backlog"));
    // With no Review column the card stays where it is.
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("run", "Run", "needs-input")],
        3,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "run").as_deref(), Some("Doing"));
}

#[test]
fn an_auto_title_follows_the_session_until_the_user_edits_it() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "New session", "running")],
        1,
    )
    .unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Fix the login redirect", "running")],
        2,
    )
    .unwrap();
    let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
    assert_eq!(card.title, "Fix the login redirect");
    update_card(&conn, &input(&card.id, "Login (mine)"), 3).unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Something else", "finished")],
        4,
    )
    .unwrap();
    let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
    assert_eq!(card.title, "Login (mine)");
}

#[test]
fn a_dismissed_session_stays_off_until_it_needs_attention_again() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "running")], 1).unwrap();
    let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
    delete_card(&mut conn, &card.id).unwrap();

    let still = sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "running")], 2).unwrap();
    assert!(still.is_empty());
    sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "finished")], 3).unwrap();
    assert_eq!(
        column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1"),
        None
    );

    sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "running")], 4).unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "s1").as_deref(), Some("In progress"));

    // Undo brings the card back and forgets the dismissal.
    let card = card_for(&board, "s1");
    delete_card(&mut conn, &card.id).unwrap();
    restore_card(&mut conn, &card, 0).unwrap();
    delete_card(&mut conn, &card.id).unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Task", "needs-input")],
        5,
    )
    .unwrap();
    assert_eq!(
        column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1").as_deref(),
        Some("Review")
    );
}

#[test]
fn asking_for_a_dismissed_session_files_it_again() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "finished")], 1).unwrap();
    let card = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
    link_session(&conn, &card.id, None, 2).unwrap();
    sync_sessions(&mut conn, "/work/app", &[live("s1", "Task", "finished")], 3).unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "s1"), None);
    assert_eq!(card_count(&board), 1);

    let forced = KanbanSessionSync {
        force: true,
        ..live("s1", "Task", "finished")
    };
    sync_sessions(&mut conn, "/work/app", &[forced], 4).unwrap();
    assert_eq!(
        column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1").as_deref(),
        Some("Done")
    );
}

fn card_count(board: &KanbanBoard) -> usize {
    board.columns.iter().map(|column| column.cards.len()).sum()
}

#[test]
fn saved_sessions_backfill_without_moving_or_reviving_anything() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let finished = serde_json::json!([{ "id": "u", "role": "user", "text": "go" }]);
    save_session(&conn, "old", "Old work", finished.clone());
    save_session(&conn, "live", "Live work", finished.clone());
    save_session(&conn, "gone", "Dismissed", finished);
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("live", "Live work", "running")],
        1,
    )
    .unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("gone", "Dismissed", "finished")],
        1,
    )
    .unwrap();
    let gone = card_for(&load_board(&mut conn, "/work/app").unwrap(), "gone");
    delete_card(&mut conn, &gone.id).unwrap();

    sync_sessions(
        &mut conn,
        "/work/app",
        &[
            saved("old", "Old work"),
            saved("live", "Live work"),
            saved("gone", "Dismissed"),
            saved("unsaved", "Never saved"),
        ],
        2,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(column_of(&board, "old").as_deref(), Some("Done"));
    assert_eq!(column_of(&board, "live").as_deref(), Some("In progress"));
    assert_eq!(column_of(&board, "gone"), None);
    assert_eq!(column_of(&board, "unsaved"), None);
    // A backfill never touches the dismissal, so a still-finished session stays off.
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("gone", "Dismissed", "finished")],
        3,
    )
    .unwrap();
    assert_eq!(
        column_of(&load_board(&mut conn, "/work/app").unwrap(), "gone"),
        None
    );
}

#[test]
fn linking_a_session_absorbs_its_untouched_auto_card() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Auto", "running"), live("s2", "Kept", "running")],
        1,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let kept = card_for(&board, "s2");
    update_card(
        &conn,
        &KanbanCardInput {
            notes: "my notes".into(),
            ..input(&kept.id, "Kept")
        },
        2,
    )
    .unwrap();
    create_card(
        &mut conn,
        &board.columns[0].id,
        &input("mine", "Mine"),
        None,
        2,
    )
    .unwrap();
    link_session(&conn, "mine", Some("s1"), 3).unwrap();
    assert_eq!(
        absorb_auto_cards(&conn, "s1", "mine").unwrap(),
        vec!["/work/app"]
    );
    sync_sessions(&mut conn, "/work/app", &[live("s1", "Auto", "running")], 4).unwrap();
    link_session(&conn, "mine", Some("s2"), 5).unwrap();
    assert!(absorb_auto_cards(&conn, "s2", "mine").unwrap().is_empty());
    let board = load_board(&mut conn, "/work/app").unwrap();
    assert_eq!(titles(&board.columns[1]), vec!["Mine", "Kept"]);
    assert_eq!(card_for(&board, "s2").title, "Mine");
    // Relinking "mine" away from s1 dismissed it, so it is not filed again.
    sync_sessions(&mut conn, "/work/app", &[live("s1", "Auto", "running")], 6).unwrap();
    assert_eq!(
        column_of(&load_board(&mut conn, "/work/app").unwrap(), "s1"),
        None
    );
}

#[test]
fn deleting_a_column_dismisses_its_sessions_and_undo_restores_them() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Done work", "finished")],
        1,
    )
    .unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let done = board.columns[3].clone();
    delete_column(&mut conn, &done.id).unwrap();
    sync_sessions(
        &mut conn,
        "/work/app",
        &[live("s1", "Done work", "finished")],
        2,
    )
    .unwrap();
    assert_eq!(card_count(&load_board(&mut conn, "/work/app").unwrap()), 0);
    restore_column(&mut conn, &board.id, &done, 3).unwrap();
    let restored = card_for(&load_board(&mut conn, "/work/app").unwrap(), "s1");
    assert_eq!(restored.auto_title.as_deref(), Some("Done work"));
    let dismissals: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM kanban_session_dismissals",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(dismissals, 0);
}

#[test]
fn an_existing_board_table_gains_the_session_columns() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE kanban_cards (
           id TEXT PRIMARY KEY, column_id TEXT NOT NULL, title TEXT NOT NULL,
           notes TEXT NOT NULL DEFAULT '', labels_json TEXT NOT NULL DEFAULT '[]',
           position INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
         );
         INSERT INTO kanban_cards VALUES ('a', 'col', 'Old', '', '[]', 0, 1, 1);",
    )
    .unwrap();
    ensure_tables(&conn).unwrap();
    ensure_tables(&conn).unwrap();
    let session: Option<String> = conn
        .query_row(
            "SELECT session_id FROM kanban_cards WHERE id = 'a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(session, None);
    let auto: Option<String> = conn
        .query_row(
            "SELECT auto_title FROM kanban_cards WHERE id = 'a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(auto, None);
}

#[test]
fn a_card_takes_a_parent_and_blockers_on_its_own_board() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let other = load_board(&mut conn, "/work/other").unwrap();
    let column = board.columns[0].id.clone();
    for id in ["parent", "child", "first", "second"] {
        create_card(&mut conn, &column, &input(id, id), None, 1).unwrap();
    }
    create_card(
        &mut conn,
        &other.columns[0].id,
        &input("far", "far"),
        None,
        1,
    )
    .unwrap();

    let child = relate_card(
        &conn,
        "child",
        Some("parent"),
        &[
            "first".into(),
            "second".into(),
            "first".into(),
            "child".into(),
        ],
        5,
    )
    .unwrap();
    assert_eq!(child.parent_id.as_deref(), Some("parent"));
    assert_eq!(child.blocked_by, vec!["first", "second"]);
    assert_eq!(child.updated_at, 5);
    let read = load_board(&mut conn, "/work/app").unwrap();
    let again = read.columns[0]
        .cards
        .iter()
        .find(|card| card.id == "child")
        .unwrap();
    assert_eq!(again.blocked_by, vec!["first", "second"]);

    assert!(relate_card(&conn, "child", Some("child"), &[], 6).is_err());
    assert!(relate_card(&conn, "parent", Some("child"), &[], 6).is_err());
    assert!(relate_card(&conn, "child", Some("far"), &[], 6).is_err());
    assert!(relate_card(&conn, "child", None, &["far".into()], 6).is_err());
    assert!(relate_card(&conn, "child", None, &["missing".into()], 6).is_err());

    let cleared = relate_card(&conn, "child", None, &[], 7).unwrap();
    assert_eq!(cleared.parent_id, None);
    assert!(cleared.blocked_by.is_empty());
}

#[test]
fn a_brief_is_a_json_object_and_survives_undo() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = load_board(&mut conn, "/work/app").unwrap();
    let column = board.columns[0].id.clone();
    create_card(&mut conn, &column, &input("a", "A"), None, 1).unwrap();
    create_card(&mut conn, &column, &input("b", "B"), None, 1).unwrap();
    assert!(set_card_brief(&conn, "a", Some("[1]"), 2).is_err());
    assert!(set_card_brief(&conn, "a", Some("not json"), 2).is_err());
    let card = set_card_brief(&conn, "a", Some(r#"{"goal":"Ship it"}"#), 3).unwrap();
    assert_eq!(card.brief.as_deref(), Some(r#"{"goal":"Ship it"}"#));
    let card = relate_card(&conn, "a", None, &["b".into()], 4).unwrap();

    delete_card(&mut conn, "a").unwrap();
    let restored = restore_card(&mut conn, &card, 0).unwrap();
    assert_eq!(restored.brief, card.brief);
    assert_eq!(restored.blocked_by, vec!["b"]);

    let cleared = set_card_brief(&conn, "a", Some("{}"), 5).unwrap();
    assert_eq!(cleared.brief, None);
}

#[test]
fn old_boards_gain_the_new_card_columns() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE kanban_cards (
           id TEXT PRIMARY KEY,
           column_id TEXT NOT NULL,
           title TEXT NOT NULL,
           notes TEXT NOT NULL DEFAULT '',
           labels_json TEXT NOT NULL DEFAULT '[]',
           position INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         INSERT INTO kanban_cards VALUES ('a', 'c', 'Kept', 'note', '[]', 0, 1, 1);",
    )
    .unwrap();
    ensure_tables(&conn).unwrap();
    ensure_tables(&conn).unwrap();
    let (title, parent, blockers, brief): (String, Option<String>, Option<String>, Option<String>) =
        conn.query_row(
            "SELECT title, parent_id, blocked_by_json, brief FROM kanban_cards WHERE id = 'a'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(title, "Kept");
    assert_eq!((parent, blockers, brief), (None, None, None));
}

#[test]
fn a_scoped_irgat_reaches_only_its_boards_and_cards() {
    let app = tauri::test::mock_app();
    app.manage(SessionStore::open_in_memory().unwrap());
    let handle = app.handle();
    let run = |scope: Option<&SessionIrgatScope>,
               session: &str,
               request: &str,
               action: &str,
               input: Value| {
        kanban_dispatch(
            handle,
            scope,
            session,
            "/home/none",
            request,
            action,
            &input,
        )
    };
    let add =
        |request: &str, input: Value| run(None, "user", request, "kanban.add", input).unwrap();
    let mine = add("r1", json!({"title": "App task", "board": "/work/app"}));
    let secret = add(
        "r2",
        json!({"title": "Secret task", "board": "/work/secret"}),
    );
    let assigned = add(
        "r3",
        json!({"title": "Help", "board": "/work/secret", "assigneeIrgatId": "irgat-a"}),
    );
    let scope = SessionIrgatScope {
        irgat_id: "irgat-a".into(),
        projects: vec!["/work/app".into()],
        ..Default::default()
    };
    let scoped = |action: &str, input: Value| run(Some(&scope), "irgat-s", "q1", action, input);
    let id = |card: &Value| {
        card["card"]["id"]
            .as_str()
            .or(card["id"].as_str())
            .unwrap()
            .to_string()
    };
    let refused = crate::irgat_scope::NO_PROJECT_ACCESS;

    let boards = scoped("kanban.boards", json!({})).unwrap().to_string();
    assert!(boards.contains("/work/app"));
    assert!(!boards.contains("/work/secret"));
    for input in [json!({}), json!({"board": "*"})] {
        let listed = scoped("kanban.list", input).unwrap().to_string();
        assert!(listed.contains("App task"));
        assert!(!listed.contains("Secret task"));
    }
    assert_eq!(
        scoped("kanban.list", json!({"board": "/work/secret"})).unwrap_err(),
        refused
    );
    assert_eq!(
        scoped("kanban.list", json!({"board": "secret"})).unwrap_err(),
        refused
    );

    assert!(scoped("kanban.read", json!({"cardId": id(&mine)})).is_ok());
    assert!(scoped("kanban.read", json!({"cardId": id(&assigned)})).is_ok());
    for action in ["kanban.read", "kanban.done", "kanban.delete"] {
        assert_eq!(
            scoped(action, json!({"cardId": id(&secret)})).unwrap_err(),
            refused
        );
    }
    assert_eq!(
        scoped(
            "kanban.update",
            json!({"cardId": id(&secret), "title": "x"})
        )
        .unwrap_err(),
        refused
    );
    assert_eq!(
        scoped(
            "kanban.move",
            json!({"cardId": id(&mine), "column": "Done", "board": "/work/secret"})
        )
        .unwrap_err(),
        refused
    );
    assert_eq!(
        scoped("kanban.add", json!({"title": "x", "board": "/work/secret"})).unwrap_err(),
        refused
    );
    // On its own board but filed by someone else: not its to delete.
    assert!(scoped("kanban.delete", json!({"cardId": id(&mine)})).is_err());
    let own = scoped("kanban.add", json!({"title": "Own", "board": "/work/app"})).unwrap();
    assert!(scoped("kanban.delete", json!({"cardId": id(&own)})).is_ok());
}
