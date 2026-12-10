use super::*;

pub(super) fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => text[..end].to_string(),
        None => text.to_string(),
    }
}

pub(super) fn irgat_other_id(irgat_id: &str) -> Result<String, String> {
    let id = irgat_id.trim();
    let valid = !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if !valid {
        return Err("Not a Irgat id".into());
    }
    Ok(format!("irgat:{id}"))
}

pub(super) fn display_name(name: &str, fallback: &str) -> String {
    let name = clip(name.trim(), 100);
    if name.is_empty() {
        fallback.to_string()
    } else {
        name
    }
}

pub(super) fn strategy_or(strategy: Option<&str>, fallback: &str) -> Result<String, String> {
    let strategy = strategy
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_ascii_lowercase();
    if STRATEGIES.contains(&strategy.as_str()) {
        Ok(strategy)
    } else {
        Err(format!(
            "The recall strategy must be one of {}",
            STRATEGIES.join(", ")
        ))
    }
}
