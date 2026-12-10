//! Reading a shared window and acting on it, with delivery checks.

use super::*;

/// Chromium and Electron nest their web content deep under the window, so a
/// shallow walk ends before the page's own fields and buttons.
pub(super) const READ_MAX_DEPTH: u32 = 40;
pub(super) const READ_MAX_ELEMENTS: u32 = 500;
/// Chromium-based apps build their tree only after an assistive client asks,
/// so a first read can hold little more than the title bar.
pub(super) const SPARSE_TREE: usize = 15;
pub(super) const SPARSE_TREE_WAIT: Duration = Duration::from_millis(700);

pub(super) const FOREGROUND_RETRY_NOTE: &str = "Background input was not delivered, so Irgatos repeated this action once with delivery_mode \"foreground\" (the window came to the front briefly). Read the window again to check the result.";
pub(super) const UNCONFIRMED_NOTE: &str = "The driver could not confirm this action took effect. It may have applied anyway: read the window again and check before anything else, and never repeat an action that may already have applied (a send, a submit, a delete). If nothing changed, retry it once with delivery_mode \"foreground\".";
pub(super) const SPARSE_TREE_NOTE: &str = "The accessibility tree is nearly empty for this app. Find controls in the screenshot and act on their x,y (click a text field first to focus it, then type), or try computer.read with a query naming the control.";

#[derive(Debug, PartialEq)]
pub(super) enum Delivery {
    /// Nothing reached the app; repeating cannot double the effect.
    NotDelivered {
        foreground: bool,
    },
    /// It may have applied; repeating could do it twice.
    Unconfirmed,
    Other,
}

/// The driver's verdict can sit at the top level, in MCP `structuredContent`,
/// or as JSON text in `content`.
pub(super) fn result_documents(value: &Value) -> Vec<Value> {
    let mut docs = vec![value.clone()];
    if let Some(structured) = value.get("structuredContent") {
        docs.push(structured.clone());
    }
    for item in value
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(parsed) = item
            .get("text")
            .and_then(Value::as_str)
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
        {
            docs.push(parsed);
        }
    }
    docs
}

pub(super) fn delivery_of(value: &Value) -> Delivery {
    let docs = result_documents(value);
    let effect = docs
        .iter()
        .find_map(|doc| doc.get("effect").and_then(Value::as_str));
    let foreground = docs.iter().any(|doc| {
        let escalation = &doc["escalation"];
        escalation.as_str() == Some("foreground")
            || ["recommended", "target", "rung"]
                .iter()
                .any(|key| escalation[*key].as_str() == Some("foreground"))
    });
    let failed = value.to_string().contains("delivery_failed");
    if failed || effect == Some("refused") {
        return Delivery::NotDelivered { foreground };
    }
    match effect {
        Some("unverifiable" | "suspected_noop" | "partial") => Delivery::Unconfirmed,
        _ => Delivery::Other,
    }
}

pub(super) fn with_note(mut value: Value, retried: bool) -> Value {
    let note = match (retried, delivery_of(&value)) {
        (_, Delivery::Unconfirmed) if retried => {
            format!("{FOREGROUND_RETRY_NOTE} {UNCONFIRMED_NOTE}")
        }
        (_, Delivery::Unconfirmed) => UNCONFIRMED_NOTE.to_owned(),
        (true, _) => FOREGROUND_RETRY_NOTE.to_owned(),
        (false, _) => return value,
    };
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "irgatos".into(),
            json!({"retried_in_foreground": retried, "note": note}),
        );
    }
    value
}

/// Repeats an action in the foreground only when the driver says it never
/// reached the app and recommends the foreground; an unconfirmed action is
/// left to the agent to check, since repeating it could apply it twice.
pub(super) fn act_with_fallback(
    args: Value,
    call: impl Fn(Value) -> Result<Value, String>,
    still_shared: impl Fn() -> bool,
) -> Result<Value, String> {
    let first = call(args.clone());
    let delivery = match &first {
        Ok(value) => delivery_of(value),
        Err(error) => serde_json::from_str::<Value>(error)
            .map(|value| delivery_of(&value))
            .unwrap_or(Delivery::Other),
    };
    let chose_mode = args.get("delivery_mode").is_some();
    if delivery == (Delivery::NotDelivered { foreground: true }) && !chose_mode && still_shared() {
        let mut retry = args;
        retry["delivery_mode"] = json!("foreground");
        return call(retry).map(|value| with_note(value, true));
    }
    first.map(|value| with_note(value, false))
}

/// Counts the tree in any format: the `elements` array, the driver's own
/// counts (the default markdown format has no array), or the `[N]` rows of
/// `tree_markdown`, at the top level or in `structuredContent`.
pub(super) fn element_count(value: &Value) -> usize {
    [Some(value), value.get("structuredContent")]
        .into_iter()
        .flatten()
        .find_map(|doc| {
            doc.get("elements")
                .and_then(Value::as_array)
                .map(Vec::len)
                .or_else(|| {
                    [
                        "returned_element_count",
                        "element_count",
                        "total_element_count",
                    ]
                    .iter()
                    .find_map(|key| doc.get(*key).and_then(Value::as_u64))
                    .map(|count| count as usize)
                })
                .or_else(|| {
                    doc.get("tree_markdown")
                        .and_then(Value::as_str)
                        .map(markdown_rows)
                })
        })
        .unwrap_or(0)
}

pub(super) fn markdown_rows(tree: &str) -> usize {
    tree.lines()
        .filter_map(|line| line.trim_start().strip_prefix("- [")?.split_once(']'))
        .filter(|(row, _)| !row.is_empty() && row.bytes().all(|b| b.is_ascii_digit()))
        .count()
}

/// A nearly empty tree is read once more after a short wait, since
/// Chromium-based apps fill theirs in the background; a filtered or diff
/// read is expected to be small and is returned as it is.
pub(super) fn read_window(
    args: Value,
    wait: Duration,
    call: impl Fn(Value) -> Result<Value, String>,
) -> Result<Value, String> {
    let filtered = args.get("query").is_some() || args.get("since").is_some();
    let first = call(args.clone())?;
    if filtered || element_count(&first) >= SPARSE_TREE {
        return Ok(first);
    }
    std::thread::sleep(wait);
    let mut latest = call(args)?;
    if element_count(&latest) < SPARSE_TREE {
        if let Some(object) = latest.as_object_mut() {
            object.insert("irgatos".into(), json!({"note": SPARSE_TREE_NOTE}));
        }
    }
    Ok(latest)
}
