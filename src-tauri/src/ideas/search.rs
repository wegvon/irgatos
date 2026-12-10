use super::*;

pub(super) fn search(
    app: &AppHandle,
    query: &str,
    limit: usize,
) -> Result<IdeaSearchResult, String> {
    let cards = {
        let store = app.state::<SessionStore>();
        let mut conn = store.lock_conn()?;
        all_cards(&mut conn)?
    };
    let query = query.trim();
    if query.is_empty() {
        return Ok(IdeaSearchResult {
            hits: Vec::new(),
            semantic: "off",
            note: None,
        });
    }
    let words = word_ranking(&cards, query);
    let (semantic, ranked, note) = match crate::semantic_index::rank_documents(
        app,
        IDEAS_CORPUS,
        IDEAS_SCOPE,
        &scrub_text(app, query),
        limit * 2,
    ) {
        Ok(Some(ranked)) => ("on", ranked, None),
        Ok(None) => ("off", Vec::new(), None),
        Err(error) => (
            "unavailable",
            Vec::new(),
            Some(format!(
                "Search by meaning is unavailable ({error}); showing word matches only."
            )),
        ),
    };
    Ok(IdeaSearchResult {
        hits: fuse(&cards, &words, &ranked, limit),
        semantic,
        note,
    })
}

// ---- semantic index ----------------------------------------------------

pub(crate) const IDEAS_CORPUS: &str = "ideas";
pub(crate) const IDEAS_SCOPE: &str = "all";

/// Brings the ideas' vectors up to date in the background.
pub(super) fn reindex(app: &AppHandle) {
    let store = app.state::<SessionStore>();
    let Ok(mut conn) = store.lock_conn() else {
        return;
    };
    let Ok(state) = load_state(&mut conn) else {
        return;
    };
    drop(conn);
    reindex_state(app, &state);
}

/// Saved secret values never leave for the embedding endpoint.
pub(super) fn reindex_state(app: &AppHandle, state: &IdeasState) {
    let documents = documents(state)
        .into_iter()
        .map(|(id, text)| (id, scrub_text(app, &text)))
        .collect();
    crate::semantic_index::sync_documents(app, IDEAS_CORPUS, IDEAS_SCOPE, documents);
}

pub(super) fn scrub_text(app: &AppHandle, text: &str) -> String {
    let mut value = Value::String(text.to_string());
    crate::secrets::scrub_saved(app, &mut value);
    match value {
        Value::String(text) => text,
        _ => text.to_string(),
    }
}

/// The text a card is embedded as: what it says, plus its labels and project.
pub(crate) fn documents(state: &IdeasState) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for board in &state.boards {
        let labels: HashMap<&str, &str> = board
            .labels
            .iter()
            .map(|label| (label.id.as_str(), label.name.as_str()))
            .collect();
        for list in &board.lists {
            for card in &list.cards {
                out.push((card.id.clone(), card_text(card, &labels)));
            }
        }
    }
    out
}

pub(super) fn card_text(card: &IdeaCard, labels: &HashMap<&str, &str>) -> String {
    let mut text = card.title.clone();
    if !card.description.trim().is_empty() {
        text.push_str("\n\n");
        text.push_str(card.description.trim());
    }
    let tasks: Vec<&str> = card.tasks.iter().map(|task| task.text.as_str()).collect();
    if !tasks.is_empty() {
        text.push_str("\n\n");
        text.push_str(&tasks.join("\n"));
    }
    let names: Vec<&str> = card
        .label_ids
        .iter()
        .filter_map(|id| labels.get(id.as_str()).copied())
        .collect();
    if !names.is_empty() {
        text.push_str("\n\nLabels: ");
        text.push_str(&names.join(", "));
    }
    if let Some(project) = card.project.as_deref() {
        text.push_str("\nProject: ");
        text.push_str(crate::semantic_index::last_path_segment(project));
    }
    text
}

/// Lowercased words, Turkish dotted/dotless i folded. Single letters stay:
/// "X" or "C" can be the whole point of a query.
pub(super) fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(fold)
        .collect()
}

/// A one-letter term matches only a whole word, or "a" would match every card.
pub(super) fn term_in(term: &str, haystack: &str, haystack_words: &[String]) -> bool {
    if term.chars().count() == 1 {
        haystack_words.iter().any(|word| word == term)
    } else {
        haystack.contains(term)
    }
}

pub(super) fn fold(word: &str) -> String {
    word.chars()
        .flat_map(|c| match c {
            'İ' | 'I' | 'ı' => vec!['i'],
            _ => c.to_lowercase().collect(),
        })
        .collect()
}

/// Cards that contain query words, best first: more distinct words, then a
/// title hit, then a whole-phrase hit.
pub(super) fn word_ranking(cards: &[(IdeaCard, String)], query: &str) -> Vec<(String, f64)> {
    let terms = {
        let mut terms = words(query);
        terms.sort();
        terms.dedup();
        terms
    };
    if terms.is_empty() {
        return Vec::new();
    }
    let phrase = fold(query.trim());
    let mut scored: Vec<(String, f64)> = cards
        .iter()
        .filter_map(|(card, text)| {
            let haystack = fold(text);
            let haystack_words = words(text);
            let title = fold(&card.title);
            let title_words = words(&card.title);
            let hits = terms
                .iter()
                .filter(|term| term_in(term, &haystack, &haystack_words))
                .count();
            if hits == 0 {
                return None;
            }
            let in_title = terms
                .iter()
                .filter(|term| term_in(term, &title, &title_words))
                .count();
            let whole = if haystack.contains(&phrase) { 1.0 } else { 0.0 };
            Some((
                card.id.clone(),
                hits as f64 / terms.len() as f64
                    + 0.25 * in_title as f64 / terms.len() as f64
                    + 0.5 * whole,
            ))
        })
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored
}

/// Reciprocal rank fusion of word matches and meaning. Meaning alone is
/// trusted only above a floor and within a band of the best match, or every
/// card would match every query and weak neighbours would crowd the top.
pub(super) fn fuse(
    cards: &[(IdeaCard, String)],
    words: &[(String, f64)],
    meaning: &[(String, f32)],
    limit: usize,
) -> Vec<IdeaSearchHit> {
    const K: f64 = 60.0;
    const MEANING_FLOOR: f32 = 0.35;
    const MEANING_BAND: f32 = 0.15;
    let known: HashMap<&str, ()> = cards
        .iter()
        .map(|(card, _)| (card.id.as_str(), ()))
        .collect();
    let best = meaning
        .iter()
        .filter(|(id, _)| known.contains_key(id.as_str()))
        .map(|(_, cosine)| *cosine)
        .fold(f32::MIN, f32::max);
    let cutoff = MEANING_FLOOR.max(best - MEANING_BAND);
    let mut scores: HashMap<String, (f64, bool)> = HashMap::new();
    for (rank, (id, _)) in words.iter().enumerate() {
        let entry = scores.entry(id.clone()).or_insert((0.0, false));
        entry.0 += 1.0 / (K + rank as f64 + 1.0);
        entry.1 = true;
    }
    for (rank, (id, cosine)) in meaning.iter().enumerate() {
        if !known.contains_key(id.as_str()) {
            continue;
        }
        let matched = scores.get(id).is_some_and(|(_, word)| *word);
        if !matched && *cosine < cutoff {
            continue;
        }
        let entry = scores.entry(id.clone()).or_insert((0.0, false));
        entry.0 += 1.0 / (K + rank as f64 + 1.0);
    }
    let mut hits: Vec<IdeaSearchHit> = scores
        .into_iter()
        .map(|(card_id, (score, word))| IdeaSearchHit {
            card_id,
            score,
            semantic_only: !word,
        })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.card_id.cmp(&b.card_id))
    });
    hits.truncate(limit);
    hits
}
