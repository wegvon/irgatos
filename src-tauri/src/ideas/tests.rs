use super::*;

fn input(id: &str, title: &str) -> IdeaCardInput {
    IdeaCardInput {
        id: id.into(),
        title: title.into(),
        description: String::new(),
        label_ids: Vec::new(),
        project: None,
        ..Default::default()
    }
}

fn titles(list: &IdeaList) -> Vec<&str> {
    list.cards.iter().map(|card| card.title.as_str()).collect()
}

fn first_board(conn: &mut Connection) -> IdeaBoard {
    load_state(conn).unwrap().boards.remove(0)
}

#[test]
fn the_first_load_seeds_one_board_with_default_lists() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let state = load_state(&mut conn).unwrap();
    assert_eq!(state.boards.len(), 1);
    assert_eq!(state.boards[0].title, DEFAULT_BOARD);
    assert_eq!(
        state.boards[0]
            .lists
            .iter()
            .map(|l| l.title.as_str())
            .collect::<Vec<_>>(),
        DEFAULT_LISTS
    );
    let again = load_state(&mut conn).unwrap();
    assert_eq!(again.boards.len(), 1);
    assert_eq!(again.boards[0].id, state.boards[0].id);
}

#[test]
fn cards_are_created_at_an_index_and_moved_between_lists() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    let inbox = &board.lists[0].id;
    let next = &board.lists[2].id;
    create_card(&mut conn, inbox, &input("a", "Voice notes"), None, 1).unwrap();
    create_card(
        &mut conn,
        inbox,
        &input("b", "Dark  mode\nfor mail"),
        None,
        2,
    )
    .unwrap();
    create_card(&mut conn, inbox, &input("c", ""), Some(0), 3).unwrap();
    let board = first_board(&mut conn);
    assert_eq!(
        titles(&board.lists[0]),
        ["Untitled idea", "Voice notes", "Dark mode for mail"]
    );

    move_card(&mut conn, "a", next, 0, 4).unwrap();
    move_card(&mut conn, "c", inbox, 9, 5).unwrap();
    let board = first_board(&mut conn);
    assert_eq!(
        titles(&board.lists[0]),
        ["Dark mode for mail", "Untitled idea"]
    );
    assert_eq!(titles(&board.lists[2]), ["Voice notes"]);
    assert_eq!(board.lists[2].cards[0].list_id, *next);
}

#[test]
fn a_deleted_card_can_be_restored_in_place() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    let inbox = &board.lists[0].id;
    for (id, title) in [("a", "One"), ("b", "Two"), ("c", "Three")] {
        create_card(&mut conn, inbox, &input(id, title), None, 1).unwrap();
    }
    let card = get_card(&conn, "b").unwrap();
    delete_card(&mut conn, "b").unwrap();
    assert_eq!(titles(&first_board(&mut conn).lists[0]), ["One", "Three"]);
    restore_card(&mut conn, &card, 1).unwrap();
    assert_eq!(
        titles(&first_board(&mut conn).lists[0]),
        ["One", "Two", "Three"]
    );
    assert!(restore_card(&mut conn, &card, 1).is_err());
}

#[test]
fn updates_keep_only_the_boards_labels_and_clean_checklists() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    let inbox = board.lists[0].id.clone();
    let label = IdeaLabel {
        id: "l1".into(),
        name: "  side   project ".into(),
        color: "teal".into(),
    };
    assert_eq!(
        save_label(&mut conn, &board.id, &label, 1).unwrap().name,
        "side project"
    );
    assert!(save_label(
        &mut conn,
        &board.id,
        &IdeaLabel {
            color: "neon".into(),
            ..label.clone()
        },
        1
    )
    .is_err());
    create_card(&mut conn, &inbox, &input("a", "Idea"), None, 1).unwrap();
    let card = update_card(
        &mut conn,
        &IdeaCardInput {
            label_ids: vec!["l1".into(), "ghost".into(), "l1".into()],
            project: Some("/work/irgatos/".into()),
            tasks: vec![
                IdeaTask {
                    id: "t1".into(),
                    text: "  sketch it ".into(),
                    done: true,
                },
                IdeaTask {
                    id: "t2".into(),
                    text: "   ".into(),
                    done: false,
                },
            ],
            due_at: Some(99),
            ..input("a", "Idea")
        },
        2,
    )
    .unwrap();
    assert_eq!(card.label_ids, ["l1"]);
    assert_eq!(card.project.as_deref(), Some("/work/irgatos"));
    assert_eq!(card.tasks.len(), 1);
    assert_eq!(card.tasks[0].text, "sketch it");
    assert_eq!(card.due_at, Some(99));
    assert_eq!(card.updated_at, 2);

    delete_label(&mut conn, "l1").unwrap();
    assert!(get_card(&conn, "a").unwrap().label_ids.is_empty());
}

#[test]
fn moving_to_another_board_drops_labels() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    save_label(
        &mut conn,
        &board.id,
        &IdeaLabel {
            id: "l1".into(),
            name: "app".into(),
            color: "red".into(),
        },
        1,
    )
    .unwrap();
    create_card(
        &mut conn,
        &board.lists[0].id,
        &IdeaCardInput {
            label_ids: vec!["l1".into()],
            ..input("a", "Idea")
        },
        None,
        1,
    )
    .unwrap();
    create_board(&mut conn, "second", "Personal", 2).unwrap();
    let other = load_state(&mut conn)
        .unwrap()
        .boards
        .into_iter()
        .find(|b| b.id == "second")
        .unwrap();
    move_card(&mut conn, "a", &other.lists[1].id, 0, 3).unwrap();
    assert!(get_card(&conn, "a").unwrap().label_ids.is_empty());
}

#[test]
fn lists_and_boards_keep_one_each() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    assert!(delete_board(&mut conn, &board.id).is_err());
    let ids: Vec<String> = board.lists.iter().map(|l| l.id.clone()).collect();
    create_card(
        &mut conn,
        &ids[0],
        &input("a", "Gone with its list"),
        None,
        1,
    )
    .unwrap();
    for id in &ids[..3] {
        delete_list(&mut conn, id).unwrap();
    }
    assert!(delete_list(&mut conn, &ids[3]).is_err());
    assert!(get_card(&conn, "a").is_err());

    create_list(&mut conn, &board.id, "new", "Later", 1).unwrap();
    move_list(&mut conn, "new", 0).unwrap();
    let board = first_board(&mut conn);
    assert_eq!(
        board
            .lists
            .iter()
            .map(|l| l.title.as_str())
            .collect::<Vec<_>>(),
        ["Later", "Parked"]
    );
    create_board(&mut conn, "b2", "Other", 2).unwrap();
    delete_board(&mut conn, &board.id).unwrap();
    let state = load_state(&mut conn).unwrap();
    assert_eq!(state.boards.len(), 1);
    assert_eq!(state.boards[0].id, "b2");
}

fn searchable(id: &str, title: &str, description: &str) -> (IdeaCard, String) {
    let card = IdeaCard {
        id: id.into(),
        list_id: "l".into(),
        title: title.into(),
        description: description.into(),
        label_ids: Vec::new(),
        project: None,
        tasks: Vec::new(),
        due_at: None,
        created_at: 0,
        updated_at: 0,
        source_type: None,
        source_url: None,
        source_author: None,
        assigned_irgat_id: None,
        session_id: None,
        archived: false,
    };
    let text = card_text(&card, &HashMap::new());
    (card, text)
}

#[test]
fn word_search_folds_turkish_case_and_prefers_titles() {
    let cards = vec![
        searchable("a", "Sesli not", "İstanbul gezisi için fikir"),
        searchable("b", "İstanbul rehberi", ""),
        searchable("c", "Kahve", "nothing here"),
    ];
    let ranked = word_ranking(&cards, "istanbul");
    assert_eq!(
        ranked.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(),
        ["b", "a"]
    );
    assert!(word_ranking(&cards, " ? ").is_empty());
}

#[test]
fn fusion_keeps_strong_meaning_matches_and_drops_weak_ones() {
    let cards = vec![
        searchable("a", "Sesli not", ""),
        searchable("b", "Podcast kaydı", ""),
        searchable("c", "Kahve", ""),
    ];
    let words = word_ranking(&cards, "sesli");
    let meaning = vec![
        ("b".to_string(), 0.62f32),
        ("a".to_string(), 0.58),
        ("c".to_string(), 0.10),
        ("gone".to_string(), 0.9),
    ];
    let hits = fuse(&cards, &words, &meaning, 10);
    let ids: Vec<&str> = hits.iter().map(|hit| hit.card_id.as_str()).collect();
    assert_eq!(ids, ["a", "b"]);
    assert!(!hits[0].semantic_only);
    assert!(hits[1].semantic_only);
}

#[test]
fn documents_carry_labels_tasks_and_project() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    save_label(
        &mut conn,
        &board.id,
        &IdeaLabel {
            id: "l1".into(),
            name: "voice".into(),
            color: "blue".into(),
        },
        1,
    )
    .unwrap();
    create_card(
        &mut conn,
        &board.lists[0].id,
        &IdeaCardInput {
            description: "Read replies aloud".into(),
            label_ids: vec!["l1".into()],
            project: Some("/Users/t/irgatos".into()),
            tasks: vec![IdeaTask {
                id: "t".into(),
                text: "try Kahya".into(),
                done: false,
            }],
            ..input("a", "Summaries")
        },
        None,
        1,
    )
    .unwrap();
    let docs = documents(&load_state(&mut conn).unwrap());
    assert_eq!(docs.len(), 1);
    assert_eq!(
        docs[0].1,
        "Summaries\n\nRead replies aloud\n\ntry Kahya\n\nLabels: voice\nProject: irgatos"
    );
}

#[test]
fn older_databases_gain_the_new_card_columns() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE idea_cards (id TEXT PRIMARY KEY, list_id TEXT NOT NULL,
               title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
               label_ids_json TEXT NOT NULL DEFAULT '[]', project TEXT,
               tasks_json TEXT NOT NULL DEFAULT '[]', due_at INTEGER,
               position INTEGER NOT NULL, created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL);
             INSERT INTO idea_cards (id, list_id, title, position, created_at, updated_at)
               VALUES ('old', 'l', 'Old idea', 0, 1, 1);",
    )
    .unwrap();
    ensure_tables(&conn).unwrap();
    ensure_tables(&conn).unwrap();
    let card = get_card(&conn, "old").unwrap();
    assert!(!card.archived);
    assert_eq!(card.source_type, None);
}

#[test]
fn provenance_and_links_are_kept_cleared_and_checked() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    let inbox = board.lists[0].id.clone();
    create_card(
        &mut conn,
        &inbox,
        &IdeaCardInput {
            source_type: Some("Feed".into()),
            source_url: Some("https://example.com/post".into()),
            source_author: Some("  Ada  ".into()),
            ..input("a", "Idea")
        },
        None,
        1,
    )
    .unwrap();
    let card = get_card(&conn, "a").unwrap();
    assert_eq!(card.source_type.as_deref(), Some("feed"));
    assert_eq!(card.source_author.as_deref(), Some("Ada"));
    // An update that leaves the links out keeps them.
    let card = update_card(
        &mut conn,
        &IdeaCardInput {
            assigned_irgat_id: Some("infra".into()),
            session_id: Some("s-1".into()),
            ..input("a", "Renamed")
        },
        2,
    )
    .unwrap();
    assert_eq!(card.source_url.as_deref(), Some("https://example.com/post"));
    assert_eq!(card.assigned_irgat_id.as_deref(), Some("infra"));
    let card = update_card(
        &mut conn,
        &IdeaCardInput {
            source_url: Some(String::new()),
            archived: Some(true),
            ..input("a", "Renamed")
        },
        3,
    )
    .unwrap();
    assert_eq!(card.source_url, None);
    assert!(card.archived);
    for bad in [
        IdeaCardInput {
            source_url: Some("javascript:alert(1)".into()),
            ..input("a", "x")
        },
        IdeaCardInput {
            source_type: Some("rumor".into()),
            ..input("a", "x")
        },
        IdeaCardInput {
            session_id: Some("../etc".into()),
            ..input("a", "x")
        },
    ] {
        assert!(update_card(&mut conn, &bad, 4).is_err());
    }
    assert_eq!(get_card(&conn, "a").unwrap().title, "Renamed");
}

#[test]
fn moving_reports_a_board_change() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let board = first_board(&mut conn);
    create_card(&mut conn, &board.lists[0].id, &input("a", "Idea"), None, 1).unwrap();
    assert!(!move_card(&mut conn, "a", &board.lists[1].id, 0, 2).unwrap());
    create_board(&mut conn, "b2", "Other", 3).unwrap();
    let other = load_state(&mut conn)
        .unwrap()
        .boards
        .into_iter()
        .find(|b| b.id == "b2")
        .unwrap();
    assert!(move_card(&mut conn, "a", &other.lists[0].id, 0, 4).unwrap());
}

#[test]
fn single_letter_terms_match_whole_words_only() {
    let cards = vec![
        searchable("a", "Post to X", ""),
        searchable("b", "Xylophone", ""),
    ];
    let ranked = word_ranking(&cards, "X");
    assert_eq!(
        ranked.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(),
        ["a"]
    );
    // Repeated words count once, wherever they are.
    let twice = word_ranking(&cards, "post x post");
    assert_eq!(twice.len(), 1);
}

#[test]
fn meaning_matches_far_below_the_best_one_are_dropped() {
    let cards = vec![
        searchable("a", "One", ""),
        searchable("b", "Two", ""),
        searchable("c", "Three", ""),
    ];
    let meaning = vec![
        ("a".to_string(), 0.9f32),
        ("b".to_string(), 0.8),
        ("c".to_string(), 0.5),
    ];
    let hits = fuse(&cards, &[], &meaning, 10);
    let ids: Vec<&str> = hits.iter().map(|hit| hit.card_id.as_str()).collect();
    assert_eq!(ids, ["a", "b"]);
}

fn agent(conn: &mut Connection, action: &str, input: Value) -> (Value, bool) {
    agent_dispatch(conn, None, "sess-1", "req-1", action, &input, 10).unwrap()
}

#[test]
fn agents_file_ideas_once_per_request_and_keep_them() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let (boards, changed) = agent(&mut conn, "ideas.boards", json!({}));
    assert!(!changed);
    assert_eq!(boards["boards"][0]["lists"][0]["title"], "Inbox");

    let add = json!({
        "title": "Dark mode for mail",
        "description": "Seen on the feed",
        "list": "exploring",
        "labels": ["UI", "ui"],
        "tasks": ["sketch", {"text": "ask", "done": true}],
        "sourceType": "feed",
        "sourceUrl": "https://news.example/item",
        "assignedIrgatId": "asistan",
        "requestId": "triage-7",
    });
    let (card, changed) = agent(&mut conn, "ideas.add", add.clone());
    assert!(changed);
    assert_eq!(card["list"]["title"], "Exploring");
    assert_eq!(card["labels"], json!(["UI"]));
    assert_eq!(card["sourceType"], "feed");
    assert_eq!(card["tasks"].as_array().unwrap().len(), 2);
    let (again, changed) = agent(&mut conn, "ideas.add", add);
    assert!(!changed);
    assert_eq!(again["id"], card["id"]);
    let id = card["id"].as_str().unwrap().to_string();

    let (listed, _) = agent(
        &mut conn,
        "ideas.list",
        json!({"label": "ui", "irgat": "asistan"}),
    );
    assert_eq!(listed["total"], 1);
    let (none, _) = agent(&mut conn, "ideas.list", json!({"irgat": "infra"}));
    assert_eq!(none["total"], 0);

    let (updated, changed) = agent(
        &mut conn,
        "ideas.update",
        json!({"id": id, "title": "Dark mode", "sessionId": "chat-9"}),
    );
    assert!(changed);
    assert_eq!(updated["title"], "Dark mode");
    assert_eq!(updated["sessionId"], "chat-9");
    assert_eq!(updated["description"], "Seen on the feed");
    assert_eq!(updated["labels"], json!(["UI"]));

    let (moved, _) = agent(&mut conn, "ideas.move", json!({"id": id, "list": "Parked"}));
    assert_eq!(moved["list"]["title"], "Parked");
    assert!(agent_dispatch(
        &mut conn,
        None,
        "s",
        "r",
        "ideas.move",
        &json!({"id": id}),
        11
    )
    .is_err());

    let (archived, _) = agent(&mut conn, "ideas.archive", json!({"id": id}));
    assert_eq!(archived["archived"], true);
    let (shown, _) = agent(&mut conn, "ideas.list", json!({}));
    assert_eq!(shown["total"], 0);
    let (hidden, _) = agent(&mut conn, "ideas.list", json!({"archived": true}));
    assert_eq!(hidden["total"], 1);
    let (restored, _) = agent(
        &mut conn,
        "ideas.archive",
        json!({"cardId": id, "archived": false}),
    );
    assert_eq!(restored["archived"], false);

    let (read, _) = agent(&mut conn, "ideas.read", json!({"id": id}));
    assert_eq!(read["sourceUrl"], "https://news.example/item");
    assert!(agent_dispatch(
        &mut conn,
        None,
        "s",
        "r",
        "ideas.add",
        &json!({"title": "x", "nope": 1}),
        12
    )
    .is_err());
    assert!(agent_dispatch(
        &mut conn,
        None,
        "s",
        "r",
        "ideas.add",
        &json!({"title": "  "}),
        12
    )
    .is_err());
}

#[test]
fn a_scoped_irgat_sees_only_ideas_it_may_reach() {
    let store = SessionStore::open_in_memory().unwrap();
    let mut conn = store.lock_conn().unwrap();
    let add = |conn: &mut Connection, request: &str, input: Value| {
        agent_dispatch(conn, None, "user", request, "ideas.add", &input, 10)
            .unwrap()
            .0
    };
    let mine = add(
        &mut conn,
        "r1",
        json!({"title": "Mine", "project": "/work/app"}),
    );
    let secret = add(
        &mut conn,
        "r2",
        json!({"title": "Secret", "project": "/work/secret"}),
    );
    let assigned = add(
        &mut conn,
        "r3",
        json!({"title": "Assigned", "project": "/work/secret", "assignedIrgatId": "irgat-a"}),
    );
    let loose = add(&mut conn, "r4", json!({"title": "Loose"}));
    let scope = crate::irgat_scope::SessionIrgatScope {
        irgat_id: "irgat-a".into(),
        projects: vec!["/work/app".into()],
        ..Default::default()
    };
    let mut scoped = |action: &str, input: Value| {
        agent_dispatch(&mut conn, Some(&scope), "s", "q", action, &input, 11)
    };
    let listed = scoped("ideas.list", json!({})).unwrap().0.to_string();
    assert!(listed.contains("Mine") && listed.contains("Assigned") && listed.contains("Loose"));
    assert!(!listed.contains("Secret"));
    let id = |card: &Value| card["id"].as_str().unwrap().to_string();
    let refused = crate::irgat_scope::NO_PROJECT_ACCESS;
    for action in ["ideas.read", "ideas.archive"] {
        assert_eq!(
            scoped(action, json!({"id": id(&secret)})).unwrap_err(),
            refused
        );
    }
    assert!(scoped("ideas.read", json!({"id": id(&mine)})).is_ok());
    assert!(scoped("ideas.read", json!({"id": id(&assigned)})).is_ok());
    assert!(scoped("ideas.read", json!({"id": id(&loose)})).is_ok());
    assert_eq!(
        scoped(
            "ideas.update",
            json!({"id": id(&mine), "project": "/work/secret"})
        )
        .unwrap_err(),
        refused
    );
    assert_eq!(
        scoped(
            "ideas.add",
            json!({"title": "X", "project": "/work/secret"})
        )
        .unwrap_err(),
        refused
    );
}
