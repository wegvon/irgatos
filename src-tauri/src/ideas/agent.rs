use super::*;

// ---- agent actions -----------------------------------------------------

/// The `ideas.*` actions the app answers itself, against SQLite, for any agent
/// turn started in Irgatos — a 24/7 habit run with no window included.
pub const AGENT_ACTIONS: [&str; 8] = [
    "ideas.boards",
    "ideas.list",
    "ideas.search",
    "ideas.read",
    "ideas.add",
    "ideas.update",
    "ideas.move",
    "ideas.archive",
];

pub(super) const AGENT_LIST_DEFAULT: usize = 50;
pub(super) const AGENT_LIST_MAX: usize = 200;
pub(super) const PREVIEW_MAX: usize = 200;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentListInput {
    board: Option<String>,
    list: Option<String>,
    label: Option<String>,
    project: Option<String>,
    irgat: Option<String>,
    archived: Option<bool>,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentSearchInput {
    query: String,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentReadInput {
    #[serde(alias = "cardId")]
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(super) enum AgentTask {
    Text(String),
    Item {
        #[serde(default)]
        id: Option<String>,
        text: String,
        #[serde(default)]
        done: bool,
    },
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentAddInput {
    board: Option<String>,
    list: Option<String>,
    title: String,
    description: Option<String>,
    labels: Option<Vec<String>>,
    project: Option<String>,
    tasks: Option<Vec<AgentTask>>,
    source_type: Option<String>,
    source_url: Option<String>,
    source_author: Option<String>,
    assigned_irgat_id: Option<String>,
    session_id: Option<String>,
    request_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentUpdateInput {
    #[serde(alias = "cardId")]
    id: String,
    title: Option<String>,
    description: Option<String>,
    labels: Option<Vec<String>>,
    project: Option<String>,
    tasks: Option<Vec<AgentTask>>,
    source_type: Option<String>,
    source_url: Option<String>,
    source_author: Option<String>,
    assigned_irgat_id: Option<String>,
    session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentMoveInput {
    #[serde(alias = "cardId")]
    id: String,
    board: Option<String>,
    list: Option<String>,
    index: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AgentArchiveInput {
    #[serde(alias = "cardId")]
    id: String,
    archived: Option<bool>,
}

pub(super) fn agent_input<T: serde::de::DeserializeOwned>(
    input: &Value,
    action: &str,
) -> Result<T, String> {
    let input = if input.is_null() {
        json!({})
    } else {
        input.clone()
    };
    if !input.is_object() {
        return Err(format!(
            "{action} takes a JSON object; see `irgat app --help`."
        ));
    }
    serde_json::from_value(input).map_err(|error| format!("{action}: {error}"))
}

/// `ideas.*` for the agent of `session_id`. What the agent sends is scrubbed
/// of saved secret values before it can reach SQLite or the embedding
/// endpoint, so a title, description or checklist item never stores one.
pub(crate) fn agent_action(
    app: &AppHandle,
    session_id: &str,
    _cwd: &str,
    request_id: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    if !AGENT_ACTIONS.contains(&action) {
        return Err(format!("Unknown ideas action: {action}"));
    }
    let mut scrubbed = input.clone();
    crate::secrets::scrub_saved(app, &mut scrubbed);
    let store = app
        .try_state::<SessionStore>()
        .ok_or_else(|| "The ideas database is not open".to_string())?;
    let scope = crate::irgat_scope::restricted_scope(app, session_id);
    if action == "ideas.search" {
        let input: AgentSearchInput = agent_input(&scrubbed, action)?;
        let limit = input.limit.unwrap_or(20).clamp(1, 100);
        let result = search(app, &input.query, limit)?;
        let state = load_state(&mut *store.lock_conn()?)?;
        let hits: Vec<Value> = result
            .hits
            .iter()
            .filter_map(|hit| {
                let (board, list, card) = locate(&state, &hit.card_id)?;
                if !idea_allowed(scope.as_ref(), card) {
                    return None;
                }
                let mut row = card_row(board, list, card);
                row["score"] = json!(hit.score);
                row["semanticOnly"] = json!(hit.semantic_only);
                Some(row)
            })
            .collect();
        return Ok(json!({ "hits": hits, "semantic": result.semantic, "note": result.note }));
    }
    let (value, changed) = {
        let mut conn = store.lock_conn()?;
        agent_dispatch(
            &mut conn,
            scope.as_ref(),
            session_id,
            request_id,
            action,
            &scrubbed,
            now_millis(),
        )?
    };
    if changed {
        notify(app, true);
    }
    Ok(value)
}

/// Whether a scoped Irgat may see an idea: one with no project, one for its
/// projects, or one assigned to it. Everyone else sees every idea.
pub(super) fn idea_allowed(
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
    card: &IdeaCard,
) -> bool {
    let Some(scope) = scope else {
        return true;
    };
    card.assigned_irgat_id.as_deref() == Some(scope.irgat_id.as_str())
        || project_allowed(Some(scope), card.project.as_deref())
}

pub(super) fn project_allowed(
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
    project: Option<&str>,
) -> bool {
    match (scope, project.map(str::trim).filter(|p| !p.is_empty())) {
        (Some(scope), Some(project)) => scope.allows_path(project),
        _ => true,
    }
}

/// Every action but search, on a connection: the answer and whether ideas
/// changed.
pub(super) fn agent_dispatch(
    conn: &mut Connection,
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
    session_id: &str,
    request_id: &str,
    action: &str,
    input: &Value,
    now: i64,
) -> Result<(Value, bool), String> {
    if scope.is_some() {
        let id = input
            .get("id")
            .or_else(|| input.get("cardId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty());
        if let (Some(id), "ideas.read" | "ideas.update" | "ideas.move" | "ideas.archive") =
            (id, action)
        {
            if !idea_allowed(scope, &get_card(conn, id)?) {
                return Err(crate::irgat_scope::NO_PROJECT_ACCESS.into());
            }
        }
        if matches!(action, "ideas.add" | "ideas.update")
            && !project_allowed(scope, input.get("project").and_then(Value::as_str))
        {
            return Err(crate::irgat_scope::NO_PROJECT_ACCESS.into());
        }
    }
    match action {
        "ideas.boards" => {
            let _: AgentListInput = agent_input(&json!({}), action)?;
            let state = load_state(conn)?;
            let boards: Vec<Value> = state.boards.iter().map(board_row).collect();
            Ok((json!({ "boards": boards }), false))
        }
        "ideas.list" => {
            let input: AgentListInput = agent_input(input, action)?;
            Ok((list_cards(&load_state(conn)?, &input, scope)?, false))
        }
        "ideas.read" => {
            let input: AgentReadInput = agent_input(input, action)?;
            Ok((read_value(conn, input.id.trim())?, false))
        }
        "ideas.add" => {
            let input: AgentAddInput = agent_input(input, action)?;
            agent_add(conn, session_id, request_id, input, now)
        }
        "ideas.update" => {
            let input: AgentUpdateInput = agent_input(input, action)?;
            agent_update(conn, input, now)
        }
        "ideas.move" => {
            let input: AgentMoveInput = agent_input(input, action)?;
            let card = get_card(conn, input.id.trim())?;
            let state = load_state(conn)?;
            let (from, _, _) = locate(&state, &card.id)
                .ok_or_else(|| "This idea no longer exists.".to_string())?;
            let board = match input.board.as_deref() {
                Some(name) => find_board(&state, Some(name))?,
                None => from,
            };
            let list = match input.list.as_deref() {
                Some(name) => find_list(board, Some(name))?,
                None if board.id != from.id => find_list(board, None)?,
                None => return Err("Name the list to move the idea to.".into()),
            };
            let list_id = list.id.clone();
            move_card(
                conn,
                &card.id,
                &list_id,
                input.index.unwrap_or(usize::MAX),
                now,
            )?;
            Ok((read_value(conn, &card.id)?, true))
        }
        "ideas.archive" => {
            let input: AgentArchiveInput = agent_input(input, action)?;
            let card = get_card(conn, input.id.trim())?;
            let archived = input.archived.unwrap_or(true);
            let next = IdeaCardInput {
                archived: Some(archived),
                ..input_of(&card)
            };
            let saved = update_card(conn, &next, now)?;
            Ok((read_value(conn, &saved.id)?, saved != card))
        }
        _ => Err(format!("Unknown ideas action: {action}")),
    }
}

pub(super) fn agent_add(
    conn: &mut Connection,
    session_id: &str,
    request_id: &str,
    input: AgentAddInput,
    now: i64,
) -> Result<(Value, bool), String> {
    if input.title.trim().is_empty() {
        return Err("Give the idea a title.".into());
    }
    let request = input
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(request_id);
    let id = agent_card_id(session_id, request);
    // A retried request finds the idea it already filed.
    if get_card(conn, &id).is_ok() {
        return Ok((read_value(conn, &id)?, false));
    }
    let state = load_state(conn)?;
    let board = find_board(&state, input.board.as_deref())?.clone();
    let list_id = find_list(&board, input.list.as_deref())?.id.clone();
    let label_ids = label_ids_for(
        conn,
        &board,
        input.labels.as_deref().unwrap_or_default(),
        now,
    )?;
    let card = IdeaCardInput {
        id: id.clone(),
        title: input.title,
        description: input.description.unwrap_or_default(),
        label_ids,
        project: input.project,
        tasks: agent_tasks(input.tasks.unwrap_or_default()),
        due_at: None,
        source_type: Some(input.source_type.unwrap_or_else(|| "agent".into())),
        source_url: input.source_url,
        source_author: input.source_author,
        assigned_irgat_id: input.assigned_irgat_id,
        session_id: input.session_id,
        archived: None,
    };
    create_card(conn, &list_id, &card, None, now)?;
    Ok((read_value(conn, &id)?, true))
}

pub(super) fn agent_update(
    conn: &mut Connection,
    input: AgentUpdateInput,
    now: i64,
) -> Result<(Value, bool), String> {
    let card = get_card(conn, input.id.trim())?;
    let label_ids = match input.labels.as_deref() {
        Some(names) => {
            let state = load_state(conn)?;
            let (board, _, _) = locate(&state, &card.id)
                .ok_or_else(|| "This idea no longer exists.".to_string())?;
            let board = board.clone();
            label_ids_for(conn, &board, names, now)?
        }
        None => card.label_ids.clone(),
    };
    let base = input_of(&card);
    let next = IdeaCardInput {
        title: input.title.unwrap_or(base.title.clone()),
        description: input.description.unwrap_or(base.description.clone()),
        label_ids,
        project: input.project.or(base.project.clone()),
        tasks: input.tasks.map(agent_tasks).unwrap_or(base.tasks.clone()),
        source_type: input.source_type,
        source_url: input.source_url,
        source_author: input.source_author,
        assigned_irgat_id: input.assigned_irgat_id,
        session_id: input.session_id,
        archived: None,
        ..base
    };
    let saved = update_card(conn, &next, now)?;
    Ok((read_value(conn, &saved.id)?, saved != card))
}

/// What a card holds now, as an update that changes nothing.
pub(super) fn input_of(card: &IdeaCard) -> IdeaCardInput {
    IdeaCardInput {
        id: card.id.clone(),
        title: card.title.clone(),
        description: card.description.clone(),
        label_ids: card.label_ids.clone(),
        project: card.project.clone(),
        tasks: card.tasks.clone(),
        due_at: card.due_at,
        ..Default::default()
    }
}

pub(super) fn agent_tasks(tasks: Vec<AgentTask>) -> Vec<IdeaTask> {
    tasks
        .into_iter()
        .map(|task| match task {
            AgentTask::Text(text) => (None, text, false),
            AgentTask::Item { id, text, done } => (id, text, done),
        })
        .map(|(id, text, done)| IdeaTask {
            id: id
                .filter(|id| validate_id(id, "task").is_ok())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            text,
            done,
        })
        .collect()
}

/// The id an agent's idea is filed under: the same request always reaches the
/// same card, so a retry never files a second one.
pub(super) fn agent_card_id(session_id: &str, request_id: &str) -> String {
    let clean = |text: &str, max: usize| -> String {
        text.chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(max)
            .collect()
    };
    let random = || uuid::Uuid::new_v4().simple().to_string();
    let session = Some(clean(session_id, 48))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(random);
    let request = Some(clean(request_id, 64))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(random);
    format!("idea-{session}-{request}")
}

/// Board labels for `names`, by name without case; a name the board does not
/// have yet becomes a new label.
pub(super) fn label_ids_for(
    conn: &mut Connection,
    board: &IdeaBoard,
    names: &[String],
    now: i64,
) -> Result<Vec<String>, String> {
    let mut labels = board.labels.clone();
    let mut out = Vec::new();
    for name in names {
        let name = one_line(name, NAME_MAX);
        if name.is_empty() {
            continue;
        }
        let id = match labels
            .iter()
            .find(|label| label.id == name || fold(&label.name) == fold(&name))
        {
            Some(label) => label.id.clone(),
            None => {
                let label = save_label(
                    conn,
                    &board.id,
                    &IdeaLabel {
                        id: uuid::Uuid::new_v4().to_string(),
                        name: name.clone(),
                        color: LABEL_COLORS[(labels.len() * 2) % LABEL_COLORS.len()].into(),
                    },
                    now,
                )?;
                labels.push(label.clone());
                label.id
            }
        };
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

pub(super) fn same_name(a: &str, b: &str) -> bool {
    fold(a.trim()) == fold(b.trim())
}

/// A board by id or title, without case; the first board when none is named.
pub(super) fn find_board<'a>(
    state: &'a IdeasState,
    name: Option<&str>,
) -> Result<&'a IdeaBoard, String> {
    match name.map(str::trim).filter(|n| !n.is_empty()) {
        None => state
            .boards
            .first()
            .ok_or_else(|| "There is no ideas board yet.".to_string()),
        Some(name) => state
            .boards
            .iter()
            .find(|board| board.id == name || same_name(&board.title, name))
            .ok_or_else(|| format!("No ideas board called \"{name}\"; see ideas.boards.")),
    }
}

/// A list of `board` by id or title, without case; the first when none is named.
pub(super) fn find_list<'a>(
    board: &'a IdeaBoard,
    name: Option<&str>,
) -> Result<&'a IdeaList, String> {
    match name.map(str::trim).filter(|n| !n.is_empty()) {
        None => board
            .lists
            .first()
            .ok_or_else(|| "This board has no lists.".to_string()),
        Some(name) => board
            .lists
            .iter()
            .find(|list| list.id == name || same_name(&list.title, name))
            .ok_or_else(|| {
                format!(
                    "No list called \"{name}\" on {}; see ideas.boards.",
                    board.title
                )
            }),
    }
}

pub(super) fn locate<'a>(
    state: &'a IdeasState,
    card_id: &str,
) -> Option<(&'a IdeaBoard, &'a IdeaList, &'a IdeaCard)> {
    state.boards.iter().find_map(|board| {
        board.lists.iter().find_map(|list| {
            list.cards
                .iter()
                .find(|card| card.id == card_id)
                .map(|card| (board, list, card))
        })
    })
}

pub(super) fn board_row(board: &IdeaBoard) -> Value {
    json!({
        "id": board.id,
        "title": board.title,
        "labels": board.labels,
        "lists": board.lists.iter().map(|list| json!({
            "id": list.id,
            "title": list.title,
            "cardCount": list.cards.iter().filter(|c| !c.archived).count(),
            "archivedCount": list.cards.iter().filter(|c| c.archived).count(),
        })).collect::<Vec<_>>(),
    })
}

pub(super) fn label_names(board: &IdeaBoard, card: &IdeaCard) -> Vec<String> {
    card.label_ids
        .iter()
        .filter_map(|id| board.labels.iter().find(|label| &label.id == id))
        .map(|label| label.name.clone())
        .collect()
}

/// One idea as an agent lists it: everything but the full text.
pub(super) fn card_row(board: &IdeaBoard, list: &IdeaList, card: &IdeaCard) -> Value {
    let preview: String = card
        .description
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(PREVIEW_MAX)
        .collect();
    json!({
        "id": card.id,
        "title": card.title,
        "preview": preview,
        "board": { "id": board.id, "title": board.title },
        "list": { "id": list.id, "title": list.title },
        "labels": label_names(board, card),
        "project": card.project,
        "tasks": {
            "done": card.tasks.iter().filter(|t| t.done).count(),
            "total": card.tasks.len(),
        },
        "dueAt": card.due_at,
        "sourceType": card.source_type.as_deref().unwrap_or("manual"),
        "sourceUrl": card.source_url,
        "sourceAuthor": card.source_author,
        "assignedIrgatId": card.assigned_irgat_id,
        "sessionId": card.session_id,
        "archived": card.archived,
        "updatedAt": card.updated_at,
    })
}

pub(super) fn read_value(conn: &mut Connection, id: &str) -> Result<Value, String> {
    validate_id(id, "idea")?;
    let state = load_state(conn)?;
    let (board, list, card) =
        locate(&state, id).ok_or_else(|| "This idea no longer exists.".to_string())?;
    let mut row = card_row(board, list, card);
    row["description"] = json!(card.description);
    row["tasks"] = json!(card.tasks);
    row["createdAt"] = json!(card.created_at);
    Ok(row)
}

pub(super) fn list_cards(
    state: &IdeasState,
    input: &AgentListInput,
    scope: Option<&crate::irgat_scope::SessionIrgatScope>,
) -> Result<Value, String> {
    let boards: Vec<&IdeaBoard> = match input.board.as_deref() {
        Some(name) => vec![find_board(state, Some(name))?],
        None => state.boards.iter().collect(),
    };
    let archived = input.archived.unwrap_or(false);
    let limit = input
        .limit
        .unwrap_or(AGENT_LIST_DEFAULT)
        .clamp(1, AGENT_LIST_MAX);
    fn wanted(value: &Option<String>) -> Option<&str> {
        value.as_deref().map(str::trim).filter(|v| !v.is_empty())
    }
    let mut rows = Vec::new();
    let mut total = 0;
    for board in boards {
        let lists: Vec<&IdeaList> = match wanted(&input.list) {
            Some(name) => vec![find_list(board, Some(name))?],
            None => board.lists.iter().collect(),
        };
        for list in lists {
            for card in &list.cards {
                if card.archived != archived || !idea_allowed(scope, card) {
                    continue;
                }
                if let Some(label) = wanted(&input.label) {
                    if !board.labels.iter().any(|l| {
                        (l.id == label || same_name(&l.name, label))
                            && card.label_ids.contains(&l.id)
                    }) {
                        continue;
                    }
                }
                if let Some(project) = wanted(&input.project) {
                    let matches = card.project.as_deref().is_some_and(|p| {
                        p == project
                            || same_name(crate::semantic_index::last_path_segment(p), project)
                    });
                    if !matches {
                        continue;
                    }
                }
                if let Some(irgat) = wanted(&input.irgat) {
                    if card.assigned_irgat_id.as_deref() != Some(irgat) {
                        continue;
                    }
                }
                total += 1;
                if rows.len() < limit {
                    rows.push(card_row(board, list, card));
                }
            }
        }
    }
    Ok(json!({ "cards": rows, "total": total }))
}
