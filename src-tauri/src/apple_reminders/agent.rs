//! `reminders.*`: Apple Reminders for agents, answered in Rust so a 24/7
//! background run or habit with no window can keep the user's reminders.
//! Asistan always may; another Irgat only with App access > Apple Reminders.

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use super::{
    clean_line, clean_url, default_list, find_list, require_access, Due, Filter, Priority, Query,
    ReminderDraft, ReminderInput, ReminderItem, ReminderPatch, RemindersBackend, CHANGED,
    NOTES_MAX, TITLE_MAX,
};
use crate::irgat_scope::SessionIrgatScope;
use crate::session_store::now_millis;

pub const AGENT_ACTIONS: [&str; 6] = [
    "reminders.lists",
    "reminders.list",
    "reminders.add",
    "reminders.update",
    "reminders.complete",
    "reminders.delete",
];

const LIST_USAGE: &str = r#"reminders.list takes {"filter":"today|overdue|upcoming|all|completed|irgatos","listId":"...","listName":"...","query":"...","limit":50}"#;
const ADD_USAGE: &str = r#"reminders.add takes {"title":"...","listName":"...","listId":"...","notes":"...","dueAt":1767225600000,"allDay":false,"priority":"none|low|medium|high","url":"https://..."}"#;
const UPDATE_USAGE: &str = r#"reminders.update takes {"id":"...","title":"...","listName":"...","notes":"...","dueAt":1767225600000,"clearDue":true,"allDay":false,"priority":"high","url":"","completed":true}"#;
const COMPLETE_USAGE: &str = r#"reminders.complete takes {"id":"...","completed":true}"#;
const DELETE_USAGE: &str = r#"reminders.delete takes {"id":"..."}"#;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListsInput {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListInput {
    #[serde(default)]
    filter: Option<String>,
    #[serde(default)]
    list_id: Option<String>,
    #[serde(default)]
    list_name: Option<String>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddInput {
    title: String,
    #[serde(default)]
    list_id: Option<String>,
    #[serde(default)]
    list_name: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    due_at: Option<i64>,
    #[serde(default)]
    all_day: Option<bool>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateInput {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    list_id: Option<String>,
    #[serde(default)]
    list_name: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    due_at: Option<i64>,
    #[serde(default)]
    clear_due: Option<bool>,
    #[serde(default)]
    all_day: Option<bool>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    completed: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompleteInput {
    id: String,
    #[serde(default)]
    completed: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteInput {
    id: String,
}

fn parse<T: serde::de::DeserializeOwned>(input: &Value, usage: &str) -> Result<T, String> {
    if !input.is_object() {
        return Err(usage.into());
    }
    serde_json::from_value(input.clone()).map_err(|error| format!("{usage}: {error}"))
}

/// Asistan, and a chat that belongs to no Irgat, always may; any other
/// Irgat only once the user turned Apple Reminders on in its App access.
pub(crate) fn check_scope(scope: Option<&SessionIrgatScope>) -> Result<(), String> {
    match scope {
        Some(scope) if !scope.is_chief && !scope.allow_reminders => {
            Err(crate::irgat_scope::NO_REMINDERS_ACCESS.into())
        }
        _ => Ok(()),
    }
}

/// `reminders.*` for the agent of `session_id`. Everything it sends is
/// scrubbed of saved secret values first: a reminder syncs to iCloud.
pub(crate) fn agent_action(
    app: &AppHandle,
    session_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    if !AGENT_ACTIONS.contains(&action) {
        return Err(format!("Unknown reminders action: {action}"));
    }
    check_scope(crate::irgat_scope::scope_for_session(app, session_id).as_ref())?;
    let mut scrubbed = input.clone();
    crate::secrets::scrub_saved(app, &mut scrubbed);
    let linked = super::store::snapshot(app)?.linked_ids();
    let run = || dispatch(super::backend(), action, &scrubbed, now_millis(), &linked);
    let result = if action == "reminders.add" {
        super::sync::create_remembered(app, run)?
    } else {
        run()?.0
    };
    if !matches!(action, "reminders.lists" | "reminders.list") {
        super::nudge();
        let _ = app.emit(CHANGED, ());
    }
    Ok(result)
}

/// The action itself, over any backend. Answers with the reminder it made
/// too, so the caller can keep capture from filing it back.
pub(crate) fn dispatch(
    backend: &dyn RemindersBackend,
    action: &str,
    input: &Value,
    now: i64,
    linked: &std::collections::HashSet<String>,
) -> Result<(Value, Option<ReminderItem>), String> {
    require_access(backend)?;
    match action {
        "reminders.lists" => {
            let _: ListsInput = parse(input, "reminders.lists takes {}")?;
            let lists = super::lists_with_counts(backend)?;
            Ok((json!({ "lists": lists }), None))
        }
        "reminders.list" => {
            let input: ListInput = parse(input, LIST_USAGE)?;
            let filter = match input.filter.as_deref() {
                Some(filter) => Filter::parse(filter)?,
                None => Filter::All,
            };
            let list_id = if input.list_id.is_some() || input.list_name.is_some() {
                let lists = backend.lists()?;
                find_list(&lists, input.list_id.as_deref(), input.list_name.as_deref())?
                    .map(|list| list.id.clone())
            } else {
                None
            };
            let query = Query {
                filter,
                list_id,
                text: input.query,
                limit: input.limit.unwrap_or(50),
            };
            let reminders = super::query(backend, &query, now, linked)?;
            Ok((
                json!({ "filter": filter, "count": reminders.len(), "reminders": reminders }),
                None,
            ))
        }
        "reminders.add" => {
            let input: AddInput = parse(input, ADD_USAGE)?;
            let item = create(
                backend,
                &ReminderInput {
                    title: Some(input.title),
                    list_id: input.list_id,
                    list_name: input.list_name,
                    notes: input.notes,
                    due_at: input.due_at,
                    all_day: input.all_day,
                    priority: input.priority,
                    url: input.url,
                    ..Default::default()
                },
            )?;
            Ok((json!({ "reminder": item }), Some(item)))
        }
        "reminders.update" => {
            let input: UpdateInput = parse(input, UPDATE_USAGE)?;
            let item = update(
                backend,
                &input.id,
                &ReminderInput {
                    title: input.title,
                    list_id: input.list_id,
                    list_name: input.list_name,
                    notes: input.notes,
                    due_at: input.due_at,
                    clear_due: input.clear_due,
                    all_day: input.all_day,
                    priority: input.priority,
                    url: input.url,
                    completed: input.completed,
                },
            )?;
            Ok((json!({ "reminder": item }), None))
        }
        "reminders.complete" => {
            let input: CompleteInput = parse(input, COMPLETE_USAGE)?;
            let id = known_id(&input.id)?;
            let item = backend.update(
                id,
                &ReminderPatch::complete(input.completed.unwrap_or(true)),
            )?;
            Ok((json!({ "reminder": item }), None))
        }
        "reminders.delete" => {
            let input: DeleteInput = parse(input, DELETE_USAGE)?;
            let id = known_id(&input.id)?;
            if backend.get(id)?.is_none() {
                return Err("No reminder with that id; run reminders.list".into());
            }
            backend.delete(id)?;
            Ok((json!({ "deleted": id }), None))
        }
        _ => Err(format!("Unknown reminders action: {action}")),
    }
}

fn known_id(id: &str) -> Result<&str, String> {
    let id = id.trim();
    if id.is_empty() || id.len() > 512 || id.chars().any(char::is_control) {
        return Err("Pass the reminder's id from reminders.list".into());
    }
    Ok(id)
}

fn due_of(input: &ReminderInput) -> Result<Option<Due>, String> {
    if input.clear_due == Some(true) {
        return Ok(Some(Due::Clear));
    }
    match input.due_at {
        // 0 clears it, like kanban's dueAt.
        Some(0) => Ok(Some(Due::Clear)),
        Some(at) if (1..8_640_000_000_000_000).contains(&at) => Ok(Some(Due::At {
            at,
            all_day: input.all_day.unwrap_or(false),
        })),
        Some(_) => Err("dueAt is a time in Unix milliseconds".into()),
        None => Ok(None),
    }
}

fn notes_of(notes: &str) -> Result<String, String> {
    let notes = notes.trim();
    if notes.chars().count() > NOTES_MAX {
        return Err(format!("Notes are limited to {NOTES_MAX} characters"));
    }
    Ok(notes.to_string())
}

/// A new reminder from the view or an agent: in the named list, else the
/// user's default list.
pub(crate) fn create(
    backend: &dyn RemindersBackend,
    input: &ReminderInput,
) -> Result<ReminderItem, String> {
    require_access(backend)?;
    let title = clean_line(input.title.as_deref().unwrap_or_default(), TITLE_MAX);
    if title.is_empty() {
        return Err("A reminder needs a title".into());
    }
    let lists = backend.lists()?;
    let list = match find_list(&lists, input.list_id.as_deref(), input.list_name.as_deref())? {
        Some(list) => list,
        None => default_list(&lists)?,
    };
    let (due_at, all_day) = match due_of(input)? {
        Some(Due::At { at, all_day }) => (Some(at), all_day),
        _ => (None, false),
    };
    let draft = ReminderDraft {
        title,
        list_id: list.id.clone(),
        notes: match input.notes.as_deref() {
            Some(notes) => Some(notes_of(notes)?).filter(|notes| !notes.is_empty()),
            None => None,
        },
        due_at,
        all_day,
        priority: Priority::parse(input.priority.as_deref().unwrap_or_default())?,
        url: clean_url(input.url.as_deref().unwrap_or_default())?,
    };
    backend.create(&draft)
}

/// Changes what `input` names and leaves the rest.
pub(crate) fn update(
    backend: &dyn RemindersBackend,
    id: &str,
    input: &ReminderInput,
) -> Result<ReminderItem, String> {
    require_access(backend)?;
    let id = known_id(id)?;
    if backend.get(id)?.is_none() {
        return Err("No reminder with that id; run reminders.list".into());
    }
    let title = match input.title.as_deref() {
        Some(title) => {
            let title = clean_line(title, TITLE_MAX);
            if title.is_empty() {
                return Err("A reminder needs a title".into());
            }
            Some(title)
        }
        None => None,
    };
    let list_id = if input.list_id.is_some() || input.list_name.is_some() {
        let lists = backend.lists()?;
        find_list(&lists, input.list_id.as_deref(), input.list_name.as_deref())?
            .map(|list| list.id.clone())
    } else {
        None
    };
    let patch = ReminderPatch {
        title,
        list_id,
        notes: input.notes.as_deref().map(notes_of).transpose()?,
        due: due_of(input)?,
        priority: input.priority.as_deref().map(Priority::parse).transpose()?,
        url: match input.url.as_deref() {
            Some(url) => Some(clean_url(url)?.unwrap_or_default()),
            None => None,
        },
        completed: input.completed,
    };
    if patch == ReminderPatch::default() {
        return Err(UPDATE_USAGE.into());
    }
    backend.update(id, &patch)
}
