use super::*;
use crate::session_store::SessionStore;

/// A save that only names an id, title and body; each test adds what it
/// changes.
fn note_input(id: &str, title: &str, body: &str) -> NoteUpsert {
    NoteUpsert {
        id: id.into(),
        title: title.into(),
        body: body.into(),
        tags: Vec::new(),
        source_session_id: None,
        source_cwd: None,
        finalize_slug: false,
        pinned: None,
        expected_updated_at: None,
        clear_source_cwd: false,
    }
}

fn upsert(store: &SessionStore, id: &str, title: &str, body: &str) -> Note {
    let conn = store.lock_conn().unwrap();
    upsert_note(
        &conn,
        &NoteUpsert {
            finalize_slug: true,
            ..note_input(id, title, body)
        },
    )
    .unwrap()
}

#[test]
fn migrate_creates_notes_table() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let table: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'notes'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(table, 1);
    let version: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM schema_migrations WHERE version = 13",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, 1);
}

#[test]
fn artifacts_stay_out_of_notes_and_cannot_be_reclassified() {
    let store = SessionStore::open_in_memory().unwrap();
    upsert(&store, "note-1", "Personal note", "Keep this in Notes");
    let conn = store.lock_conn().unwrap();
    let input = NoteUpsert {
        title: "PR report".into(),
        body: "# Report\n\nDetailed review".into(),
        source_session_id: Some("irgat-1".into()),
        ..note_input("doc-1", "", "")
    };
    upsert_content(&conn, &input, "artifact", Some("document")).unwrap();
    assert_eq!(list_notes(&conn).unwrap().len(), 1);
    assert_eq!(list_notes(&conn).unwrap()[0].id, "note-1");
    assert!(get_note(&conn, "doc-1").unwrap().is_none());
    assert!(get_content(&conn, "note-1", "artifact").unwrap().is_none());
    assert_eq!(list_content(&conn, "artifact").unwrap()[0].id, "doc-1");
    assert!(upsert_content(&conn, &input, "artifact", Some("code")).is_err());
    assert!(upsert_note(&conn, &input).is_err());
    assert!(upsert_content(
        &conn,
        &NoteUpsert {
            id: "note-1".into(),
            ..input.clone()
        },
        "artifact",
        Some("document"),
    )
    .is_err());
    delete_note(&conn, "doc-1").unwrap();
    assert!(get_content(&conn, "doc-1", "artifact").unwrap().is_some());
    upsert_content(
        &conn,
        &NoteUpsert {
            body: "Revised report".into(),
            ..input
        },
        "artifact",
        Some("document"),
    )
    .unwrap();
    assert_eq!(
        get_content(&conn, "doc-1", "artifact")
            .unwrap()
            .unwrap()
            .body,
        "Revised report"
    );
}

#[test]
fn content_kind_migration_keeps_existing_rows_as_notes() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE notes (
           id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
           body TEXT NOT NULL DEFAULT '', source_session_id TEXT, source_cwd TEXT,
           created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
         );
         INSERT INTO notes VALUES ('old', 'personal', 'Personal', 'Kept', NULL, NULL, 1, 2);",
    )
    .unwrap();
    ensure_notes_table(&conn).unwrap();
    ensure_notes_table(&conn).unwrap();
    assert_eq!(list_notes(&conn).unwrap()[0].body, "Kept");
    assert!(list_content(&conn, "artifact").unwrap().is_empty());
}

#[test]
fn ensure_table_adds_tags_to_an_existing_notes_database() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE notes (
           id TEXT PRIMARY KEY,
           slug TEXT NOT NULL UNIQUE,
           title TEXT NOT NULL,
           body TEXT NOT NULL DEFAULT '',
           source_session_id TEXT,
           source_cwd TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         INSERT INTO notes (id, slug, title, body, source_cwd, created_at, updated_at)
           VALUES ('old', 'untitled', 'Untitled', 'kept', '/repo', 1, 2);",
    )
    .unwrap();

    ensure_notes_table(&conn).unwrap();
    ensure_notes_table(&conn).unwrap();

    let tags_column: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'tags_json'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tags_column, 1);
    let note = get_note(&conn, "old").unwrap().unwrap();
    assert_eq!(note.slug, "untitled");
    assert_eq!(note.title, "Untitled");
    assert_eq!(note.body, "kept");
    assert_eq!(note.source_cwd.as_deref(), Some("/repo"));
    assert!(note.tags.is_empty());
    assert!(!note.slug_pending);
    assert_eq!((note.created_at, note.updated_at), (1, 2));
}

#[test]
fn insert_update_and_list_newest_first() {
    let store = SessionStore::open_in_memory().unwrap();
    let first = upsert(&store, "n1", "Alpha", "one");
    std::thread::sleep(std::time::Duration::from_millis(5));
    let second = upsert(&store, "n2", "Beta", "two");
    assert_eq!(first.slug, "alpha");
    assert_eq!(second.slug, "beta");

    let conn = store.lock_conn().unwrap();
    let listed = list_notes(&conn).unwrap();
    assert_eq!(
        listed
            .iter()
            .map(|note| note.id.as_str())
            .collect::<Vec<_>>(),
        vec!["n2", "n1"]
    );

    std::thread::sleep(std::time::Duration::from_millis(5));
    let updated = upsert_note(
        &conn,
        &NoteUpsert {
            title: "Alpha renamed".into(),
            body: "changed".into(),
            tags: vec!["Ideas".into(), "project docs".into(), "ideas".into()],
            source_session_id: Some("sess-1".into()),
            source_cwd: Some("/tmp/a".into()),
            ..note_input("n1", "", "")
        },
    )
    .unwrap();
    assert_eq!(updated.slug, "alpha");
    assert_eq!(updated.title, "Alpha renamed");
    assert_eq!(updated.body, "changed");
    assert_eq!(updated.tags, vec!["ideas", "project-docs"]);
    assert_eq!(updated.created_at, first.created_at);
    assert!(updated.updated_at > first.updated_at);
    // Keep the source session when changing the note's project.
    assert_eq!(updated.source_session_id, None);
    assert_eq!(updated.source_cwd.as_deref(), Some("/tmp/a"));
    assert_eq!(
        get_note(&conn, "n1")
            .unwrap()
            .unwrap()
            .source_cwd
            .as_deref(),
        Some("/tmp/a")
    );

    drop(conn);
    let edited = upsert(&store, "n1", "Alpha renamed", "another edit");
    assert_eq!(edited.source_cwd.as_deref(), Some("/tmp/a"));
}

#[test]
fn changing_only_project_preserves_note_order() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let mut input = NoteUpsert {
        title: "Plan".into(),
        body: "Keep this text.".into(),
        tags: vec!["ideas".into()],
        source_session_id: Some("original-session".into()),
        source_cwd: Some("/work/Edefyn".into()),
        ..note_input("older", "", "")
    };
    let original = upsert_note(&conn, &input).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    upsert_note(
        &conn,
        &NoteUpsert {
            title: "Newer note".into(),
            body: "Another note.".into(),
            finalize_slug: true,
            ..note_input("newer", "", "")
        },
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));

    input.source_cwd = Some("/work/portognjeeen".into());
    let moved = upsert_note(&conn, &input).unwrap();
    assert_eq!(moved.updated_at, original.updated_at);
    assert_eq!(moved.source_cwd.as_deref(), Some("/work/portognjeeen"));
    assert_eq!(moved.source_session_id, original.source_session_id);
    assert_eq!(moved.slug, original.slug);
    assert_eq!(moved.created_at, original.created_at);

    let listed = list_notes(&conn).unwrap();
    assert_eq!(listed[0].id, "newer");
    assert_eq!(listed[1].id, "older");
    assert_eq!(listed[1].updated_at, original.updated_at);
    assert_eq!(listed[1].source_cwd, moved.source_cwd);

    input.title = "Updated plan".into();
    input.source_cwd = Some("/work/Edefyn".into());
    let edited = upsert_note(&conn, &input).unwrap();
    assert!(edited.updated_at > original.updated_at);
    assert_eq!(list_notes(&conn).unwrap()[0].id, "older");
}

#[test]
fn slug_collisions_get_a_numeric_suffix() {
    let store = SessionStore::open_in_memory().unwrap();
    let first = upsert(&store, "n1", "Auth approach", "a");
    let second = upsert(&store, "n2", "Auth approach", "b");
    assert_eq!(first.slug, "auth-approach");
    assert_eq!(second.slug, "auth-approach-2");
}

fn save(store: &SessionStore, id: &str, title: &str, finalize_slug: bool) -> Note {
    let conn = store.lock_conn().unwrap();
    upsert_note(
        &conn,
        &NoteUpsert {
            title: title.into(),
            finalize_slug,
            ..note_input(id, "", "")
        },
    )
    .unwrap()
}

#[test]
fn only_a_blank_title_creates_a_pending_slug() {
    let store = SessionStore::open_in_memory().unwrap();
    let blank = save(&store, "blank", "  ", false);
    assert_eq!(
        (blank.title.as_str(), blank.slug.as_str()),
        ("Untitled", "untitled")
    );
    assert!(blank.slug_pending);
    for (id, title, slug) in [
        ("typed", "Untitled", "untitled-2"),
        ("numbered", "Untitled 2", "untitled-2-2"),
        ("named", "Plan", "plan"),
    ] {
        let created = save(&store, id, title, false);
        assert_eq!(created.slug, slug);
        assert!(!created.slug_pending);
        let finalized = save(&store, id, "Release notes", true);
        assert_eq!(finalized.slug, slug);
        assert!(!finalized.slug_pending);
    }
}

#[test]
fn pending_slug_survives_debounced_saves_and_finalizes_once() {
    let store = SessionStore::open_in_memory().unwrap();
    save(&store, "n1", "", false);
    save(&store, "n1", "This i", false);
    let typed = save(&store, "n1", "This is my first note", false);
    assert_eq!(typed.slug, "untitled");
    let reopened = get_note(&store.lock_conn().unwrap(), "n1")
        .unwrap()
        .unwrap();
    assert_eq!(reopened.title, "This is my first note");
    assert!(reopened.slug_pending);

    let finalized = save(&store, "n1", "This is my first note", true);
    assert_eq!(finalized.slug, "this-is-my-first-note");
    assert!(!finalized.slug_pending);

    // Renaming or clearing an established note never makes it pending.
    for title in ["Renamed", "", "Another name"] {
        let renamed = save(&store, "n1", title, true);
        assert_eq!(renamed.slug, "this-is-my-first-note");
        assert!(!renamed.slug_pending);
    }
}

#[test]
fn pending_slug_waits_for_a_real_title() {
    let store = SessionStore::open_in_memory().unwrap();
    save(&store, "n1", "", false);
    for title in ["Untitled", "   ", "Untitled 2"] {
        let saved = save(&store, "n1", title, true);
        assert_eq!(saved.slug, "untitled");
        assert!(saved.slug_pending);
    }
    assert_eq!(
        save(&store, "n1", "Auth approach", true).slug,
        "auth-approach"
    );
}

#[test]
fn finalizing_a_pending_slug_avoids_collisions() {
    let store = SessionStore::open_in_memory().unwrap();
    save(&store, "n1", "Plan", false);
    save(&store, "n2", "", false);
    let second_blank = save(&store, "n3", "", false);
    assert_eq!(second_blank.slug, "untitled-2");
    assert_eq!(save(&store, "n2", "Plan", true).slug, "plan-2");
    assert_eq!(save(&store, "n3", "Plan", true).slug, "plan-3");
}

#[test]
fn notes_from_before_slug_pending_keep_their_slugs() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE notes (
           id TEXT PRIMARY KEY,
           slug TEXT NOT NULL UNIQUE,
           title TEXT NOT NULL,
           body TEXT NOT NULL DEFAULT '',
           tags_json TEXT NOT NULL DEFAULT '[]',
           source_session_id TEXT,
           source_cwd TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         INSERT INTO notes (id, slug, title, created_at, updated_at)
           VALUES ('blank', 'untitled', 'Untitled', 0, 0),
                  ('named-later', 'untitled-2', 'Auth approach', 0, 0),
                  ('numbered', 'untitled-3', 'Untitled 3', 0, 0),
                  ('titled', 'plan', 'Plan', 0, 0),
                  ('cleared', 'roadmap', 'Untitled', 0, 0);",
    )
    .unwrap();

    ensure_notes_table(&conn).unwrap();
    ensure_notes_table(&conn).unwrap();

    let rows = [
        ("blank", "untitled"),
        ("named-later", "untitled-2"),
        ("numbered", "untitled-3"),
        ("titled", "plan"),
        ("cleared", "roadmap"),
    ];
    for (id, slug) in rows {
        let note = get_note(&conn, id).unwrap().unwrap();
        assert_eq!(note.slug, slug);
        assert!(!note.slug_pending);
        for finalize_slug in [false, true] {
            let saved = upsert_note(
                &conn,
                &NoteUpsert {
                    title: "Release notes".into(),
                    body: "edited".into(),
                    finalize_slug,
                    ..note_input(id, "", "")
                },
            )
            .unwrap();
            assert_eq!(saved.slug, slug);
            assert!(!saved.slug_pending);
        }
        let resolved: String = conn
            .query_row(
                "SELECT id FROM notes WHERE slug = ?1",
                params![slug],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(resolved, id);
    }
}

#[test]
fn placeholder_title_detection() {
    assert!(is_placeholder_title("Untitled"));
    assert!(is_placeholder_title("untitled 2"));
    assert!(is_placeholder_title("Untitled-137"));
    assert!(!is_placeholder_title("Untitled draft"));
    assert!(!is_placeholder_title("Untitled2"));
    assert!(!is_placeholder_title("My untitled"));
    // The slug cuts off at 48 chars; the meaningful suffix still counts.
    let long = format!("Untitled {} draft", "1".repeat(40));
    assert!(slugify(&long).len() <= 48);
    assert!(!is_placeholder_title(&long));
    assert!(is_placeholder_title(&format!(
        "Untitled {}",
        "1".repeat(60)
    )));
}

#[test]
fn real_title_past_the_slug_cutoff_finalizes() {
    let store = SessionStore::open_in_memory().unwrap();
    save(&store, "n1", "", false);
    let title = format!("Untitled {} draft", "1".repeat(40));
    let finalized = save(&store, "n1", &title, true);
    assert!(!finalized.slug_pending);
    assert_eq!(finalized.slug, slugify(&title));
}

#[test]
fn empty_title_becomes_untitled() {
    let store = SessionStore::open_in_memory().unwrap();
    let note = upsert(&store, "n1", "   ", "");
    assert_eq!(note.title, "Untitled");
    assert_eq!(note.slug, "untitled");
}

#[test]
fn note_image_names_are_safe_and_keep_supported_extensions() {
    assert_eq!(
        note_image_names(Path::new("/tmp/Architecture draft [2].PNG")).unwrap(),
        (
            "Architecture draft [2].PNG".into(),
            "Architecture-draft--2.png".into()
        )
    );
    assert!(note_image_names(Path::new("/tmp/archive.zip")).is_err());
}

#[test]
fn note_asset_paths_cannot_escape_app_data() {
    assert_eq!(
        validate_note_asset_path("/note-assets/note-1/123-image.png").unwrap(),
        PathBuf::from("note-assets/note-1/123-image.png")
    );
    assert!(validate_note_asset_path("/note-assets/note-1/../secret.png").is_err());
    assert!(validate_note_asset_path("/other/note-1/image.png").is_err());
}

#[test]
fn delete_removes_the_row() {
    let store = SessionStore::open_in_memory().unwrap();
    upsert(&store, "n1", "Gone", "bye");
    let conn = store.lock_conn().unwrap();
    delete_note(&conn, "n1").unwrap();
    assert!(get_note(&conn, "n1").unwrap().is_none());
    assert!(list_notes(&conn).unwrap().is_empty());
}

#[test]
fn slugify_strips_punctuation() {
    assert_eq!(slugify("Hello, World!"), "hello-world");
    assert_eq!(slugify("***"), "note");
    assert_eq!(slugify("Ä"), "a");
}

fn pause() {
    std::thread::sleep(std::time::Duration::from_millis(5));
}

#[test]
fn pinned_is_optional_in_both_directions() {
    let input: NoteUpsert =
        serde_json::from_value(json!({"id": "n1", "title": "T", "body": "B"})).unwrap();
    assert_eq!(input.pinned, None);
    assert_eq!(input.expected_updated_at, None);
    assert!(!input.clear_source_cwd);
    let parsed: NoteUpsert = serde_json::from_value(json!({
        "id": "n1",
        "title": "T",
        "body": "B",
        "pinned": true,
        "expectedUpdatedAt": 7,
        "clearSourceCwd": true,
    }))
    .unwrap();
    assert_eq!(parsed.pinned, Some(true));
    assert_eq!(parsed.expected_updated_at, Some(7));
    assert!(parsed.clear_source_cwd);
    let note: Note = serde_json::from_value(json!({
        "id": "n1",
        "slug": "t",
        "title": "T",
        "body": "B",
        "tags": [],
        "slugPending": false,
        "createdAt": 1,
        "updatedAt": 2,
    }))
    .unwrap();
    assert!(!note.pinned);
}

#[test]
fn pinned_column_migrates_onto_an_existing_notes_database() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE notes (
           id TEXT PRIMARY KEY,
           slug TEXT NOT NULL UNIQUE,
           title TEXT NOT NULL,
           body TEXT NOT NULL DEFAULT '',
           tags_json TEXT NOT NULL DEFAULT '[]',
           source_session_id TEXT,
           source_cwd TEXT,
           slug_pending INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         INSERT INTO notes (id, slug, title, body, created_at, updated_at)
           VALUES ('old', 'kept', 'Kept', 'text', 1, 2);",
    )
    .unwrap();

    ensure_notes_table(&conn).unwrap();
    ensure_notes_table(&conn).unwrap();

    let column: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'pinned'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(column, 1);
    let note = get_note(&conn, "old").unwrap().unwrap();
    assert!(!note.pinned);
    assert_eq!(note.body, "text");
    assert_eq!((note.created_at, note.updated_at), (1, 2));
}

#[test]
fn pinned_notes_sort_above_newer_ones() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let first = upsert_note(&conn, &note_input("n1", "Alpha", "one")).unwrap();
    pause();
    upsert_note(&conn, &note_input("n2", "Beta", "two")).unwrap();
    let ids = |conn: &Connection| {
        list_notes(conn)
            .unwrap()
            .iter()
            .map(|note| note.id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&conn), vec!["n2", "n1"]);

    let pinned = upsert_note(
        &conn,
        &NoteUpsert {
            pinned: Some(true),
            ..note_input("n1", "Alpha", "one")
        },
    )
    .unwrap();
    assert!(pinned.pinned);
    // Pinning alone does not make the note look freshly written.
    assert_eq!(pinned.updated_at, first.updated_at);
    assert_eq!(ids(&conn), vec!["n1", "n2"]);

    // A save that says nothing about pinning keeps it.
    let kept = upsert_note(
        &conn,
        &NoteUpsert {
            pinned: None,
            ..note_input("n1", "Alpha", "one")
        },
    )
    .unwrap();
    assert!(kept.pinned);

    upsert_note(
        &conn,
        &NoteUpsert {
            pinned: Some(false),
            ..note_input("n1", "Alpha", "one")
        },
    )
    .unwrap();
    assert_eq!(ids(&conn), vec!["n2", "n1"]);
}

#[test]
fn a_stale_save_is_refused_instead_of_overwriting() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let first = upsert_note(&conn, &note_input("n1", "Plan", "one")).unwrap();
    pause();
    let second = upsert_note(
        &conn,
        &NoteUpsert {
            body: "two".into(),
            ..note_input("n1", "Plan", "")
        },
    )
    .unwrap();
    assert!(second.updated_at > first.updated_at);

    // The editor still holds the first version: its save must not win.
    let stale = upsert_note(
        &conn,
        &NoteUpsert {
            body: "stale edit".into(),
            expected_updated_at: Some(first.updated_at),
            ..note_input("n1", "Plan", "")
        },
    )
    .unwrap_err();
    assert_eq!(save_error(stale), CONFLICT);
    assert_eq!(get_note(&conn, "n1").unwrap().unwrap().body, "two");

    // The version the editor actually loaded is accepted.
    let accepted = upsert_note(
        &conn,
        &NoteUpsert {
            body: "three".into(),
            expected_updated_at: Some(second.updated_at),
            ..note_input("n1", "Plan", "")
        },
    )
    .unwrap();
    assert_eq!(accepted.body, "three");
    // Without an expectation nothing is compared.
    assert!(upsert_note(&conn, &note_input("n1", "Plan", "four")).is_ok());
    // A note that does not exist is still created, expectation or not.
    assert!(upsert_note(
        &conn,
        &NoteUpsert {
            expected_updated_at: Some(1),
            ..note_input("n2", "New", "body")
        }
    )
    .is_ok());
}

#[test]
fn clearing_a_notes_project_leaves_its_text_alone() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let created = upsert_note(
        &conn,
        &NoteUpsert {
            source_cwd: Some("/work/Edefyn".into()),
            ..note_input("n1", "Plan", "body")
        },
    )
    .unwrap();
    assert_eq!(created.source_cwd.as_deref(), Some("/work/Edefyn"));

    let kept = upsert_note(&conn, &note_input("n1", "Plan", "body")).unwrap();
    assert_eq!(kept.source_cwd.as_deref(), Some("/work/Edefyn"));

    let cleared = upsert_note(
        &conn,
        &NoteUpsert {
            clear_source_cwd: true,
            ..note_input("n1", "Plan", "body")
        },
    )
    .unwrap();
    assert_eq!(cleared.source_cwd, None);
    assert_eq!(cleared.body, "body");
    assert_eq!(cleared.updated_at, created.updated_at);
    assert_eq!(get_note(&conn, "n1").unwrap().unwrap().source_cwd, None);

    // A detached note can be given a project again.
    let reattached = upsert_note(
        &conn,
        &NoteUpsert {
            source_cwd: Some("/work/Other".into()),
            ..note_input("n1", "Plan", "body")
        },
    )
    .unwrap();
    assert_eq!(reattached.source_cwd.as_deref(), Some("/work/Other"));
}

#[test]
fn turkish_and_accented_titles_become_readable_slugs() {
    assert_eq!(slugify("Şifreler"), "sifreler");
    assert_eq!(slugify("İdeal Hosting"), "ideal-hosting");
    assert_eq!(slugify("Çalışma Planı"), "calisma-plani");
    assert_eq!(slugify("Görev Ürünleri Özeti"), "gorev-urunleri-ozeti");
    assert_eq!(slugify("Café Àla Ñandú"), "cafe-ala-nandu");
    assert_eq!(slug_words("Şifreler ve Ğörev"), "sifreler-ve-gorev");

    let store = SessionStore::open_in_memory().unwrap();
    assert_eq!(upsert(&store, "n1", "Şifreler", "").slug, "sifreler");
    assert_eq!(
        upsert(&store, "n2", "İdeal Hosting", "").slug,
        "ideal-hosting"
    );
    assert_eq!(
        upsert(&store, "n3", "Çalışma Planı", "").slug,
        "calisma-plani"
    );
    // The slug still resolves the note a chat mentions.
    let conn = store.lock_conn().unwrap();
    assert_eq!(
        get_note_by_slug(&conn, "sifreler").unwrap().unwrap().id,
        "n1"
    );
    assert_eq!(
        get_note_by_slug(&conn, "calisma-plani")
            .unwrap()
            .unwrap()
            .id,
        "n3"
    );
}

#[test]
fn slug_fallback_stays_unique_when_every_candidate_is_taken() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    for (id, slug) in [("n1", "plan"), ("n2", "plan-2")] {
        conn.execute(
            "INSERT INTO notes (id, slug, title, created_at, updated_at)
             VALUES (?1, ?2, 'Plan', 0, 0)",
            params![id, slug],
        )
        .unwrap();
    }
    // Two attempts are already used, so the timestamp names the slug.
    let first = available_slug(&conn, "plan", 2).unwrap();
    assert_ne!(first, "plan");
    assert_ne!(first, "plan-2");
    assert!(first.starts_with("plan-"));
    conn.execute(
        "INSERT INTO notes (id, slug, title, created_at, updated_at)
         VALUES ('n3', ?1, 'Plan', 0, 0)",
        params![first],
    )
    .unwrap();
    // A second insert in the same millisecond still gets a free slug.
    let second = available_slug(&conn, "plan", 2).unwrap();
    assert_ne!(second, first);
    assert!(get_note_by_slug(&conn, &second).unwrap().is_none());
    conn.execute(
        "INSERT INTO notes (id, slug, title, created_at, updated_at)
         VALUES ('n4', ?1, 'Plan', 0, 0)",
        params![second],
    )
    .unwrap();
    // …and the normal path is unaffected.
    assert_eq!(available_slug(&conn, "roadmap", 2).unwrap(), "roadmap");
}

#[test]
fn screenshots_and_photos_are_accepted_as_notes_images() {
    for (name, stored) in [
        ("Screenshot.HEIC", "Screenshot.heic"),
        ("photo.heif", "photo.heif"),
        ("graphic.avif", "graphic.avif"),
        ("scan.BMP", "scan.bmp"),
    ] {
        let source = Path::new("/tmp").join(name);
        assert_eq!(
            note_image_names(&source).unwrap(),
            (name.to_string(), stored.to_string())
        );
    }
    for extension in ["png", "JPG", "jpeg", "gif", "webp", "svg", "heic", "avif"] {
        assert!(IMAGE_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()));
        assert!(validate_image_extension(extension).is_ok());
    }
    assert_eq!(validate_image_extension("Heic").unwrap(), "heic");
    assert_eq!(validate_image_extension(".png").unwrap(), "png");
    assert!(validate_image_extension("zip").is_err());
    assert!(validate_image_extension("").is_err());
    let error = note_image_names(Path::new("/tmp/archive.zip")).unwrap_err();
    assert!(error.contains("HEIC"), "{error}");
}

#[test]
fn pasted_images_land_in_the_notes_asset_folder() {
    let dir = tempfile::tempdir().unwrap();
    let stored = write_pasted_image(dir.path(), "PNG", b"png-bytes", 42).unwrap();
    assert_eq!(stored, "42-pasted.png");
    assert_eq!(
        std::fs::read(dir.path().join(&stored)).unwrap(),
        b"png-bytes"
    );
    // Written atomically: only the image is left, no temporary beside it.
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    assert_eq!(pasted_image_name(None), "Pasted image");
    assert_eq!(pasted_image_name(Some("  Screen\nshot  ")), "Screen shot");
    assert!(write_pasted_image(dir.path(), "zip", b"x", 1).is_err());
    assert!(write_pasted_image(dir.path(), "png", b"", 1).is_err());
    let too_big = vec![0u8; (IMAGE_MAX_BYTES + 1) as usize];
    let error = write_pasted_image(dir.path(), "png", &too_big, 2).unwrap_err();
    assert!(error.contains("too large"), "{error}");
}

#[test]
fn images_need_a_note_that_exists() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    upsert_note(&conn, &note_input("note-1", "Plan", "body")).unwrap();
    upsert_content(
        &conn,
        &NoteUpsert {
            title: "Report".into(),
            ..note_input("doc-1", "", "")
        },
        "artifact",
        Some("document"),
    )
    .unwrap();
    assert!(require_note(&conn, "note-1").is_ok());
    assert_eq!(
        require_note(&conn, "missing").unwrap_err(),
        "Note was not found"
    );
    // An artifact is not a note, so it cannot own note images either.
    assert!(require_note(&conn, "doc-1").is_err());
}

#[test]
fn note_images_resolve_inside_the_asset_folder() {
    let body = "![a](/note-assets/note-1/1-a.png)\n\
                ![b](/note-assets/note-2/2-b.webp)\n\
                ![x](/note-assets/note-1/../secret.png)\n\
                again /note-assets/note-1/1-a.png";
    assert_eq!(
        asset_references(body),
        vec![
            "/note-assets/note-1/1-a.png".to_string(),
            "/note-assets/note-2/2-b.webp".to_string()
        ]
    );
    assert!(asset_references("no images here").is_empty());
    assert!(asset_references("/note-assets/note-1/").is_empty());

    let dir = tempfile::tempdir().unwrap();
    let note_dir = dir.path().join(NOTE_ASSET_DIR).join("note-1");
    std::fs::create_dir_all(&note_dir).unwrap();
    std::fs::write(note_dir.join("1-a.png"), b"x").unwrap();
    let paths = resolve_asset_paths(dir.path(), body);
    assert_eq!(paths.len(), 1);
    assert!(paths[0].ends_with("note-assets/note-1/1-a.png"));
    assert!(paths[0].starts_with(dir.path().to_str().unwrap()));
}

#[test]
fn append_adds_a_section_and_keeps_the_rest() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let original = upsert_note(
        &conn,
        &NoteUpsert {
            pinned: Some(true),
            ..note_input("n1", "Plan", "First line")
        },
    )
    .unwrap();
    pause();
    let appended = append_note(&conn, "n1", "Second line", None, None).unwrap();
    assert_eq!(appended.body, "First line\n\nSecond line");
    assert!(appended.updated_at > original.updated_at);
    assert!(appended.pinned);
    assert_eq!(appended.slug, original.slug);
    assert_eq!(appended.title, "Plan");

    let with_heading = append_note(&conn, "n1", "Third\r\nline", Some("## Notlar"), None).unwrap();
    assert_eq!(
        with_heading.body,
        "First line\n\nSecond line\n\n## Notlar\nThird\nline"
    );
    assert_eq!(
        get_note(&conn, "n1").unwrap().unwrap().body,
        with_heading.body
    );

    // An empty note takes the addition without a leading blank line.
    upsert_note(&conn, &note_input("n2", "Empty", "")).unwrap();
    assert_eq!(
        append_note(&conn, "n2", "Only text", None, None)
            .unwrap()
            .body,
        "Only text"
    );
    assert_eq!(
        append_note(&conn, "missing", "x", None, None).unwrap_err(),
        "Note was not found"
    );
    assert_eq!(
        append_note(&conn, "n1", "   ", None, None).unwrap_err(),
        "Nothing to append"
    );
    // A heading alone is still a section.
    assert!(append_note(&conn, "n1", "", Some("Empty section"), None)
        .unwrap()
        .body
        .ends_with("## Empty section\n"));
}

#[test]
fn append_refuses_a_stale_or_oversized_write() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    let created = upsert_note(&conn, &note_input("n1", "Plan", "First")).unwrap();
    pause();
    let edited = append_note(&conn, "n1", "Second", None, None).unwrap();
    let stale = append_note(&conn, "n1", "Stale", None, Some(created.updated_at)).unwrap_err();
    assert_eq!(stale, CONFLICT);
    assert_eq!(get_note(&conn, "n1").unwrap().unwrap().body, edited.body);
    // The version the writer loaded is accepted.
    assert!(append_note(&conn, "n1", "Third", None, Some(edited.updated_at)).is_ok());

    // An append past BODY_MAX changes nothing at all.
    let body = "x".repeat(BODY_MAX - 10);
    upsert_note(
        &conn,
        &NoteUpsert {
            body: body.clone(),
            ..note_input("n2", "Big", "")
        },
    )
    .unwrap();
    let too_much = "y".repeat(100);
    assert_eq!(
        append_note(&conn, "n2", &too_much, None, None).unwrap_err(),
        "Content is too large"
    );
    assert_eq!(get_note(&conn, "n2").unwrap().unwrap().body, body);
    // One that fits exactly is kept.
    let fits = "y".repeat(8);
    assert_eq!(
        append_note(&conn, "n2", &fits, None, None)
            .unwrap()
            .body
            .len(),
        BODY_MAX
    );
}

fn seed_search_notes(conn: &Connection) {
    upsert_note(
        conn,
        &NoteUpsert {
            title: "Şifreler".into(),
            body: "Sunucu notları burada".into(),
            tags: vec!["Güvenlik".into()],
            source_cwd: Some("/work/Edefyn".into()),
            ..note_input("n1", "", "")
        },
    )
    .unwrap();
    upsert_note(
        conn,
        &NoteUpsert {
            title: "Alışveriş".into(),
            body: "Market listesi".into(),
            tags: vec!["idea".into()],
            source_cwd: Some("/work/Edefyn/src".into()),
            ..note_input("n2", "", "")
        },
    )
    .unwrap();
    upsert_note(
        conn,
        &NoteUpsert {
            title: "Personal".into(),
            body: "Ev".into(),
            source_cwd: Some("/Users/a/Portognjeeen".into()),
            ..note_input("n3", "", "")
        },
    )
    .unwrap();
}

#[test]
fn search_matches_title_body_and_tags_in_turkish() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    seed_search_notes(&conn);
    for query in ["sifre", "ŞİFRELER", "şifre", "Şifre"] {
        let (total, notes) = search_notes(&conn, Some(query), None, None, 10, 0).unwrap();
        assert_eq!(total, 1, "{query}");
        assert_eq!(notes[0].id, "n1");
    }
    // A body hit, and a tag hit typed without its Turkish letters.
    assert_eq!(
        search_notes(&conn, Some("market"), None, None, 10, 0)
            .unwrap()
            .1[0]
            .id,
        "n2"
    );
    assert_eq!(
        search_notes(&conn, Some("GUVENLIK"), None, None, 10, 0)
            .unwrap()
            .0,
        1
    );
    assert_eq!(
        search_notes(&conn, Some("nothing here"), None, None, 10, 0)
            .unwrap()
            .0,
        0
    );
    // An empty query lists everything.
    assert_eq!(
        search_notes(&conn, Some("   "), None, None, 10, 0)
            .unwrap()
            .0,
        3
    );
}

#[test]
fn search_filters_by_tag_and_project() {
    let store = SessionStore::open_in_memory().unwrap();
    let conn = store.lock_conn().unwrap();
    seed_search_notes(&conn);
    assert_eq!(
        search_notes(&conn, None, Some("#Idea"), None, 10, 0)
            .unwrap()
            .0,
        1
    );
    assert_eq!(
        search_notes(&conn, None, Some("guvenlik"), None, 10, 0)
            .unwrap()
            .1[0]
            .id,
        "n1"
    );
    // The exact path, the folder name, and a note saved in a subfolder.
    for project in ["/work/Edefyn", "edefyn", "/work/edefyn/"] {
        assert_eq!(
            search_notes(&conn, None, None, Some(project), 10, 0)
                .unwrap()
                .0,
            2,
            "{project}"
        );
    }
    assert_eq!(
        search_notes(&conn, None, None, Some("Portognjeeen"), 10, 0)
            .unwrap()
            .1[0]
            .id,
        "n3"
    );
    assert_eq!(
        search_notes(&conn, None, None, Some("/work/Nowhere"), 10, 0)
            .unwrap()
            .0,
        0
    );
    // Filters combine, and the page is taken after counting.
    assert_eq!(
        search_notes(&conn, Some("notları"), None, Some("Edefyn"), 10, 0)
            .unwrap()
            .0,
        1
    );
    let (total, page) = search_notes(&conn, None, None, None, 2, 1).unwrap();
    assert_eq!(total, 3);
    assert_eq!(page.len(), 2);
    assert_eq!(
        search_notes(&conn, None, None, None, 10, 3)
            .unwrap()
            .1
            .len(),
        0
    );
}

mod agent;
