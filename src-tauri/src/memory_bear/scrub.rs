use super::*;

/// Credentials written out in prose ("password: hunter2", "şifre = …"),
/// which the well-known formats in `secrets` do not cover.
pub(super) fn strip_credentials(text: &str) -> String {
    static LABELLED: OnceLock<Regex> = OnceLock::new();
    let labelled = LABELLED.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(passwords?|passwd|passphrase|pwd|parola(?:sı)?|şifre(?:si)?|sifre(?:si)?|tokens?|api[ _-]?keys?|secrets?|access[ _-]?keys?|private[ _-]?keys?|client[ _-]?secret)(\s*(?:[:=]|\bis\b|\bwas\b)\s*)("[^"\r\n]+"|'[^'\r\n]+'|“[^”\r\n]+”|‘[^’\r\n]+’|«[^»\r\n]+»|[^\s,;]+)"#,
        )
        .expect("valid credential pattern")
    });
    labelled.replace_all(text, "$1$2[REDACTED]").into_owned()
}

/// What goes over the network: scrubbed of saved and well-known secrets and
/// of labelled credentials, and short enough for MemoryBear.
pub(super) fn prepare_messages(
    messages: Vec<IngestMessage>,
    scrub: &dyn Fn(&mut Value),
) -> Result<Vec<OutgoingMessage>, String> {
    if messages.len() > MAX_MESSAGES {
        return Err(format!("At most {MAX_MESSAGES} messages go in one write"));
    }
    let now = time::OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(messages.len());
    for message in messages {
        if !matches!(message.role.as_str(), "user" | "assistant") {
            return Err("A message's role must be user or assistant".into());
        }
        let mut content = Value::String(message.content);
        scrub(&mut content);
        let content = strip_credentials(content.as_str().unwrap_or_default());
        let content = clip(content.trim(), MAX_MESSAGE_CHARS);
        if content.is_empty() {
            continue;
        }
        let dialog_at = message
            .dialog_at
            .as_deref()
            .and_then(|at| time::OffsetDateTime::parse(at.trim(), &Rfc3339).ok())
            .and_then(|at| at.to_offset(time::UtcOffset::UTC).format(&Rfc3339).ok())
            .unwrap_or_else(|| now.clone());
        out.push(OutgoingMessage {
            role: message.role,
            content,
            dialog_at,
        });
    }
    Ok(out)
}

pub(super) fn scrub_text(text: &str, scrub: &dyn Fn(&mut Value)) -> String {
    let mut value = Value::String(text.to_string());
    scrub(&mut value);
    strip_credentials(value.as_str().unwrap_or_default())
}

pub(super) fn scrub_recall(result: &mut MemoryBearRecallResult, scrub: &dyn Fn(&mut Value)) {
    for answer in [&mut result.answer, &mut result.team_answer]
        .into_iter()
        .flatten()
    {
        *answer = scrub_text(answer, scrub);
    }
    for item in &mut result.items {
        scrub(&mut item.value);
        strip_credentials_in(&mut item.value);
    }
}

/// `strip_credentials` on every string inside a recalled item.
pub(super) fn strip_credentials_in(value: &mut Value) {
    match value {
        Value::String(text) => *text = strip_credentials(text),
        Value::Array(items) => items.iter_mut().for_each(strip_credentials_in),
        Value::Object(map) => map.values_mut().for_each(strip_credentials_in),
        _ => {}
    }
}
