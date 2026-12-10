use super::*;

pub(super) fn normalize_heading(heading: &str) -> String {
    let first = heading.lines().next().unwrap_or_default();
    let trimmed = first.trim().trim_start_matches('#').trim();
    let sliced: String = trimmed.chars().take(HEADING_MAX).collect();
    sliced.trim().to_string()
}

pub(super) fn is_heading_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    if indent > 3 {
        return false;
    }
    let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
    (1..=6).contains(&hashes) && trimmed.chars().nth(hashes) == Some(' ')
}

/// Markdown reduced to the words it shows: images dropped, links kept by their
/// label, emphasis and code markers removed.
pub(super) fn unwrap_markdown(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '*' | '_' | '`' => continue,
            '!' if chars.peek() == Some(&'[') => {
                chars.next();
                let mut alt = String::new();
                for inner in chars.by_ref() {
                    if inner == ']' {
                        break;
                    }
                    alt.push(inner);
                }
                if chars.peek() == Some(&'(') {
                    skip_parens(&mut chars);
                }
                out.push_str(&alt);
            }
            '[' => {
                let mut label = String::new();
                for inner in chars.by_ref() {
                    if inner == ']' {
                        break;
                    }
                    label.push(inner);
                }
                if chars.peek() == Some(&'(') {
                    skip_parens(&mut chars);
                }
                out.push_str(&label);
            }
            _ => out.push(ch),
        }
    }
    out.trim().to_string()
}

pub(super) fn skip_parens(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    let mut depth = 0usize;
    for ch in chars.by_ref() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return;
                }
            }
            _ => {}
        }
    }
}

/// The line a note is named after when an agent writes one without a title:
/// its first heading, else its first line of prose.
pub(super) fn note_title_from_body(body: &str) -> String {
    let heading = body.lines().find_map(|line| {
        let trimmed = line.trim_start();
        let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
        (1..=6)
            .contains(&hashes)
            .then(|| unwrap_markdown(&trimmed[hashes..]))
            .filter(|title| !title.is_empty())
    });
    if let Some(title) = heading {
        return title.chars().take(TITLE_MAX).collect();
    }
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }
        let title = unwrap_markdown(trimmed);
        if !title.is_empty() {
            return title.chars().take(TITLE_MAX).collect();
        }
    }
    "Untitled".into()
}

/// The two or three lines a list row shows, with headings and code left out.
pub(super) fn note_preview(body: &str, title: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut in_fence = false;
    for line in body.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || is_heading_line(line) {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }
        let text = unwrap_markdown(trimmed.trim_start_matches(['-', '*', '+']).trim_start());
        if text.is_empty() || text == title {
            continue;
        }
        parts.push(text);
        if parts.join(" ").chars().count() >= PREVIEW_MAX {
            break;
        }
    }
    let preview = parts.join(" ");
    if preview.chars().count() <= PREVIEW_MAX {
        return preview;
    }
    let clipped: String = preview.chars().take(PREVIEW_MAX - 1).collect();
    format!("{}…", clipped.trim_end())
}
