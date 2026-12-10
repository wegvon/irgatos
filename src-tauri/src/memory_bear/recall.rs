use super::*;

pub(super) fn clip_strings(value: &mut Value) {
    match value {
        Value::String(text) => {
            if text.chars().count() > MAX_ITEM_CHARS {
                *text = format!("{}…", clip(text, MAX_ITEM_CHARS));
            }
        }
        Value::Array(items) => items.iter_mut().for_each(clip_strings),
        Value::Object(map) => map.values_mut().for_each(clip_strings),
        _ => {}
    }
}

/// A negative synthesis ("no relevant memory found", "I don't have
/// information about …"): saying nothing beats injecting a non-answer.
pub(super) fn non_answer(answer: &str) -> bool {
    const NEGATIVE: [&str; 14] = [
        "no relevant memor",
        "no relevant information",
        "no relevant data",
        "no memories found",
        "no memory found",
        "no related memor",
        "no information available",
        "no information about",
        "nothing relevant",
        "don't have information",
        "don't have any information",
        "do not have information",
        "do not have any information",
        "there is no information",
    ];
    let text = answer.to_lowercase().replace('\u{2019}', "'");
    let text = text.trim();
    text.is_empty()
        || text == "none"
        || text == "n/a"
        || text.contains("没有相关")
        || (text.chars().count() <= MAX_NON_ANSWER_CHARS
            && NEGATIVE.iter().any(|phrase| text.contains(phrase)))
}

/// An item whose `score` / `rerank_score` / `relevance_score` is below the
/// floor; items without a score are kept.
pub(super) fn low_relevance(item: &Value) -> bool {
    ["rerank_score", "relevance_score", "score"]
        .iter()
        .find_map(|field| item.get(field).and_then(Value::as_f64))
        .is_some_and(|score| score < MIN_ITEM_SCORE)
}

/// One end user's `{answer, intermediate_outputs}`. A reply keyed by the end
/// user id is unwrapped; anything else is that user's alone, because only
/// that user was asked.
pub(super) fn parse_part(data: &Value, id: &str) -> (Option<String>, Vec<Value>) {
    let data = data.get(id).unwrap_or(data);
    let answer = data
        .get("answer")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|answer| !non_answer(answer))
        .map(str::to_string);
    let items = data
        .get("intermediate_outputs")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| !low_relevance(item))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    (answer, items)
}

pub(super) fn combine_recall(
    own: (Option<String>, Vec<Value>),
    team: (Option<String>, Vec<Value>),
) -> MemoryBearRecallResult {
    let items = own
        .1
        .into_iter()
        .map(|value| ("irgat", value))
        .chain(team.1.into_iter().map(|value| ("team", value)))
        .take(MAX_ITEMS)
        .map(|(source, mut value)| {
            clip_strings(&mut value);
            RecallItem { source, value }
        })
        .collect();
    MemoryBearRecallResult {
        answer: own.0,
        team_answer: team.0,
        items,
        latency_ms: 0,
    }
}
