//! Feed sources Irgatos reads itself, with no agent and no tokens: RSS and
//! Atom feeds (blogs, Substack, YouTube channels, Reddit, advisories) and
//! Hacker News's front page. Also what the user brings by hand: a pasted
//! link, and an export of their X bookmarks.
//!
//! Every address is fetched through `link_preview`'s fetcher, which checks
//! each hop for local and private hosts. What a feed says is data only: it
//! becomes posts, never instructions.

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};

use super::store::{now_ms, Store};
use super::PostInput;

pub const HN_FRONT_PAGE: &str =
    "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30";
const MAX_FEED_BYTES: usize = 3 * 1024 * 1024;
/// Newest entries taken from one feed per refresh.
pub const MAX_PER_SOURCE: usize = 40;
const MAX_SOURCES: i64 = 100;
pub const MAX_IMPORT: usize = 5_000;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub id: String,
    /// "rss" or "hn".
    pub kind: String,
    pub name: String,
    pub url: String,
    pub enabled: bool,
    pub last_fetched_at: Option<i64>,
    pub last_error: Option<String>,
    pub created_at: i64,
}

fn source_row(r: &rusqlite::Row) -> rusqlite::Result<Source> {
    Ok(Source {
        id: r.get(0)?,
        kind: r.get(1)?,
        name: r.get(2)?,
        url: r.get(3)?,
        enabled: r.get(4)?,
        last_fetched_at: r.get(5)?,
        last_error: r.get(6)?,
        created_at: r.get(7)?,
    })
}

const SOURCE_COLUMNS: &str =
    "id, kind, name, url, enabled, last_fetched_at, last_error, created_at";

pub fn list(store: &Store) -> Result<Vec<Source>, String> {
    let mut stmt = store
        .conn()
        .prepare(&format!(
            "SELECT {SOURCE_COLUMNS} FROM feed_sources ORDER BY created_at"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], source_row).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn get(store: &Store, id: &str) -> Result<Option<Source>, String> {
    store
        .conn()
        .query_row(
            &format!("SELECT {SOURCE_COLUMNS} FROM feed_sources WHERE id = ?1"),
            [id],
            source_row,
        )
        .optional()
        .map_err(|e| e.to_string())
}

/// Checks a new source's kind and address; the address is fetched later.
pub fn clean_new(kind: &str, url: &str, name: &str) -> Result<(String, String, String), String> {
    let kind = kind.trim().to_lowercase();
    let url = match kind.as_str() {
        "hn" if url.trim().is_empty() => HN_FRONT_PAGE.to_string(),
        "hn" => {
            let parsed = url::Url::parse(url.trim()).map_err(|_| "That is not a web address")?;
            if parsed.host_str() != Some("hn.algolia.com") || parsed.scheme() != "https" {
                return Err("Hacker News sources read hn.algolia.com".into());
            }
            parsed.to_string()
        }
        "rss" => {
            let url = url.trim();
            if !super::http_url(url) {
                return Err("Paste the feed's full web address, starting with https://".into());
            }
            url.to_string()
        }
        _ => return Err("A source is an RSS feed or Hacker News".into()),
    };
    let name = name.trim();
    let name = if name.is_empty() {
        match kind.as_str() {
            "hn" => "Hacker News".to_string(),
            _ => url::Url::parse(&url)
                .ok()
                .and_then(|u| {
                    u.host_str()
                        .map(|h| h.trim_start_matches("www.").to_string())
                })
                .unwrap_or_else(|| "Feed".into()),
        }
    } else {
        super::clip(name, 80)
    };
    Ok((kind, url, name))
}

pub fn add(store: &Store, kind: &str, url: &str, name: &str) -> Result<Source, String> {
    let (kind, url, name) = clean_new(kind, url, name)?;
    let count: i64 = store
        .conn()
        .query_row("SELECT COUNT(*) FROM feed_sources", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if count >= MAX_SOURCES {
        return Err(format!("The Feed reads at most {MAX_SOURCES} sources"));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let added = store
        .conn()
        .execute(
            "INSERT OR IGNORE INTO feed_sources (id, kind, name, url, enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, 1, ?5)",
            params![id, kind, name, url, now_ms()],
        )
        .map_err(|e| e.to_string())?;
    if added == 0 {
        return Err("That feed is already a source".into());
    }
    get(store, &id)?.ok_or_else(|| "The source was not saved".into())
}

pub fn set_enabled(store: &Store, id: &str, enabled: bool) -> Result<(), String> {
    store
        .conn()
        .execute(
            "UPDATE feed_sources SET enabled = ?2 WHERE id = ?1",
            params![id, enabled],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn delete(store: &Store, id: &str) -> Result<(), String> {
    store
        .conn()
        .execute("DELETE FROM feed_sources WHERE id = ?1", [id])
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Notes a fetch: when, any error, and the feed's own title for a source
/// still named after its host.
pub fn record(
    store: &Store,
    id: &str,
    error: Option<&str>,
    title: Option<&str>,
) -> Result<(), String> {
    store
        .conn()
        .execute(
            "UPDATE feed_sources SET last_fetched_at = ?2, last_error = ?3 WHERE id = ?1",
            params![id, now_ms(), error],
        )
        .map_err(|e| e.to_string())?;
    if let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) {
        store
            .conn()
            .execute(
                "UPDATE feed_sources SET name = ?2
                 WHERE id = ?1 AND kind = 'rss' AND instr(url, name) > 0",
                params![id, super::clip(title, 80)],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ---- fetching ----

/// Reads one source: its posts and, for a feed, its own title.
pub fn fetch(source: &Source) -> Result<(Vec<PostInput>, Option<String>), String> {
    let url = crate::link_preview::parse_public_url(&source.url).map_err(friendly)?;
    let accept = if source.kind == "hn" {
        "application/json"
    } else {
        "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5"
    };
    let page =
        crate::link_preview::fetch_resource(url, accept, MAX_FEED_BYTES).map_err(friendly)?;
    let body = String::from_utf8_lossy(&page.bytes);
    if source.kind == "hn" {
        return Ok((parse_hn(&body)?, None));
    }
    let entries = parse_feed(&body);
    if entries.is_empty() && !looks_like_feed(&body) {
        return Err("This address is not an RSS or Atom feed".into());
    }
    let posts = entries
        .into_iter()
        .take(MAX_PER_SOURCE)
        .map(|entry| entry.into_post())
        .collect();
    Ok((posts, feed_title(&body)))
}

fn friendly(error: String) -> String {
    error.replacen("Link preview", "The source", 1)
}

fn looks_like_feed(body: &str) -> bool {
    let head: String = body.chars().take(2_000).collect::<String>().to_lowercase();
    head.contains("<rss") || head.contains("<feed") || head.contains("<rdf")
}

// ---- RSS and Atom ----

#[derive(Debug, Default, PartialEq)]
pub struct Entry {
    pub id: String,
    pub url: String,
    pub title: String,
    pub excerpt: String,
    pub author: String,
    pub published: Option<String>,
    pub image: Option<String>,
}

impl Entry {
    fn into_post(self) -> PostInput {
        let text = match (self.title.is_empty(), self.excerpt.is_empty()) {
            (false, false) if !self.excerpt.starts_with(&self.title) => {
                format!("{}\n\n{}", self.title, super::clip(&self.excerpt, 1_200))
            }
            (false, _) => self.title,
            (true, _) => super::clip(&self.excerpt, 1_200),
        };
        PostInput {
            source: "rss".into(),
            id: if self.id.is_empty() {
                self.url.clone()
            } else {
                super::clip(&self.id, 190)
            },
            url: self.url,
            text,
            author: String::new(),
            author_name: self.author,
            summary: String::new(),
            published_at: self.published.map(Value::String),
            interest: String::new(),
            metrics: None,
            media: self
                .image
                .into_iter()
                .filter(|m| super::https_media(m))
                .collect(),
        }
    }
}

/// The entries of an RSS 2.0, RSS 1.0 or Atom document, in feed order.
pub fn parse_feed(xml: &str) -> Vec<Entry> {
    let mut entries: Vec<Entry> = blocks(xml, "item")
        .into_iter()
        .chain(blocks(xml, "entry"))
        .filter_map(parse_entry)
        .collect();
    entries.dedup_by(|a, b| a.url == b.url);
    entries
}

/// The channel's or feed's own title.
pub fn feed_title(xml: &str) -> Option<String> {
    let head = match [xml.find("<item"), xml.find("<entry")]
        .into_iter()
        .flatten()
        .min()
    {
        Some(end) => &xml[..end],
        None => xml,
    };
    element(head, "title")
        .and_then(|(_, inner)| inner)
        .map(node_text)
        .filter(|t| !t.is_empty())
}

fn parse_entry(block: &str) -> Option<Entry> {
    let text_of = |names: &[&str]| {
        names.iter().find_map(|name| {
            element(block, name)
                .and_then(|(_, inner)| inner)
                .map(node_text)
                .filter(|t| !t.is_empty())
        })
    };
    let raw_of = |names: &[&str]| {
        names.iter().find_map(|name| {
            element(block, name)
                .and_then(|(_, inner)| inner)
                .map(node_html)
                .filter(|t| !t.trim().is_empty())
        })
    };
    let title = text_of(&["title", "media:title"]).unwrap_or_default();
    let url = entry_link(block)?;
    let id = text_of(&["guid", "id", "yt:videoId"]).unwrap_or_else(|| url.clone());
    let html = raw_of(&[
        "content:encoded",
        "content",
        "description",
        "summary",
        "media:description",
    ])
    .unwrap_or_default();
    let excerpt = plain_text(&html);
    let author = element(block, "author")
        .and_then(|(_, inner)| inner)
        .map(|inner| {
            element(inner, "name")
                .and_then(|(_, n)| n)
                .map(node_text)
                .unwrap_or_else(|| node_text(inner))
        })
        .filter(|a| !a.is_empty())
        .or_else(|| text_of(&["dc:creator"]))
        .map(|author| author_name(&author))
        .unwrap_or_default();
    let published = text_of(&["pubDate", "published", "updated", "dc:date"]);
    let image = entry_image(block, &html);
    if title.is_empty() && excerpt.is_empty() {
        return None;
    }
    Some(Entry {
        id,
        url,
        title,
        excerpt,
        author,
        published,
        image,
    })
}

/// "jo@example.com (Jo Doe)" → "Jo Doe".
fn author_name(author: &str) -> String {
    match (author.find('('), author.rfind(')')) {
        (Some(open), Some(close)) if open < close && author.contains('@') => {
            author[open + 1..close].trim().to_string()
        }
        _ => super::clip(author, 120),
    }
}

fn entry_link(block: &str) -> Option<String> {
    // Atom: <link rel="alternate" href="..."/>, possibly beside others.
    let mut fallback: Option<String> = None;
    for (open, inner) in elements(block, "link") {
        if let Some(href) = attribute(open, "href") {
            let rel = attribute(open, "rel").unwrap_or_default();
            if rel.is_empty() || rel == "alternate" {
                return Some(href);
            }
            fallback.get_or_insert(href);
        } else if let Some(text) = inner.map(node_text).filter(|t| t.starts_with("http")) {
            return Some(text);
        }
    }
    fallback.or_else(|| {
        element(block, "guid")
            .and_then(|(_, inner)| inner)
            .map(node_text)
            .filter(|t| t.starts_with("http"))
    })
}

fn entry_image(block: &str, html: &str) -> Option<String> {
    for (open, _) in elements(block, "media:thumbnail") {
        if let Some(url) = attribute(open, "url") {
            return Some(url);
        }
    }
    for (open, _) in elements(block, "media:content")
        .into_iter()
        .chain(elements(block, "enclosure"))
    {
        let kind = attribute(open, "type")
            .or_else(|| attribute(open, "medium"))
            .unwrap_or_default();
        if kind.starts_with("image") {
            if let Some(url) = attribute(open, "url") {
                return Some(url);
            }
        }
    }
    if let Some(href) = element(block, "itunes:image").and_then(|(open, _)| attribute(open, "href"))
    {
        return Some(href);
    }
    let start = html.find("<img")?;
    attribute(&html[start..start + html[start..].find('>')? + 1], "src")
}

/// Each `<name ...>...</name>` block.
fn blocks<'a>(xml: &'a str, name: &str) -> Vec<&'a str> {
    elements(xml, name)
        .into_iter()
        .filter_map(|(_, inner)| inner)
        .collect()
}

/// Every `<name ...>` element: its opening tag, and its content unless it
/// closes itself.
fn elements<'a>(xml: &'a str, name: &str) -> Vec<(&'a str, Option<&'a str>)> {
    let mut found = Vec::new();
    let mut rest = xml;
    while let Some((open, inner, after)) = next_element(rest, name) {
        found.push((open, inner));
        rest = after;
    }
    found
}

fn element<'a>(xml: &'a str, name: &str) -> Option<(&'a str, Option<&'a str>)> {
    next_element(xml, name).map(|(open, inner, _)| (open, inner))
}

fn next_element<'a>(xml: &'a str, name: &str) -> Option<(&'a str, Option<&'a str>, &'a str)> {
    let marker = format!("<{name}");
    let close = format!("</{name}>");
    let mut from = 0;
    loop {
        let start = from + xml[from..].find(&marker)?;
        let after_name = start + marker.len();
        // `<link` must not match `<linkedin`; `<p` not `<path`.
        match xml[after_name..].chars().next() {
            Some(c) if c.is_whitespace() || c == '>' || c == '/' => {}
            _ => {
                from = after_name;
                continue;
            }
        }
        let open_end = after_name + xml[after_name..].find('>')?;
        let open = &xml[start..=open_end];
        if open.ends_with("/>") {
            return Some((open, None, &xml[open_end + 1..]));
        }
        let body = &xml[open_end + 1..];
        return match body.find(&close) {
            Some(end) => Some((open, Some(&body[..end]), &body[end + close.len()..])),
            None => Some((open, Some(body), "")),
        };
    }
}

/// An attribute's decoded value in an opening tag.
fn attribute(tag: &str, name: &str) -> Option<String> {
    let mut rest = tag;
    loop {
        let at = rest.find(name)?;
        let before = rest[..at].chars().next_back();
        let after = &rest[at + name.len()..];
        let after_trim = after.trim_start();
        if before.is_some_and(char::is_whitespace) && after_trim.starts_with('=') {
            let value = after_trim[1..].trim_start();
            let quote = value.chars().next()?;
            if quote == '"' || quote == '\'' {
                let body = &value[1..];
                return Some(
                    decode_entities(&body[..body.find(quote)?])
                        .trim()
                        .to_string(),
                );
            }
            return None;
        }
        rest = after;
    }
}

/// An XML node's content as HTML: CDATA kept as written, the rest decoded.
fn node_html(raw: &str) -> String {
    let mut html = String::new();
    let mut rest = raw;
    while let Some(start) = rest.find("<![CDATA[") {
        html.push_str(&decode_entities(&rest[..start]));
        let body = &rest[start + 9..];
        let end = body.find("]]>").unwrap_or(body.len());
        html.push_str(&body[..end]);
        rest = body.get(end + 3..).unwrap_or("");
    }
    html.push_str(&decode_entities(rest));
    html
}

fn node_text(raw: &str) -> String {
    plain_text(&node_html(raw))
}

/// Text of an HTML fragment: tags, scripts and styles dropped, entities
/// decoded, blocks kept as lines and spaces collapsed.
pub fn plain_text(html: &str) -> String {
    let mut text = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find('<') {
        text.push_str(&rest[..start]);
        let tag = &rest[start..];
        let Some(end) = tag.find('>') else {
            rest = "";
            break;
        };
        let name: String = tag[1..end]
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_lowercase();
        rest = &tag[end + 1..];
        if matches!(name.as_str(), "script" | "style") && !tag.starts_with("</") {
            let close = format!("</{name}");
            let lower = rest.to_lowercase();
            rest = match lower.find(&close) {
                Some(at) => &rest[at..],
                None => "",
            };
            continue;
        }
        if matches!(
            name.as_str(),
            "br" | "p" | "div" | "li" | "h1" | "h2" | "h3" | "h4" | "blockquote" | "tr"
        ) {
            text.push('\n');
        } else {
            text.push(' ');
        }
    }
    text.push_str(rest);
    decode_entities(&text)
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// HTML entities, named and numeric, decoded once.
pub fn decode_entities(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(index) = rest.find('&') {
        result.push_str(&rest[..index]);
        let after = &rest[index + 1..];
        let Some(end) = after.find(';').filter(|end| *end > 0 && *end <= 10) else {
            result.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            "hellip" => Some('…'),
            "mdash" => Some('—'),
            "ndash" => Some('–'),
            "lsquo" => Some('‘'),
            "rsquo" => Some('’'),
            "ldquo" => Some('“'),
            "rdquo" => Some('”'),
            "laquo" => Some('«'),
            "raquo" => Some('»'),
            "middot" => Some('·'),
            "bull" => Some('•'),
            "copy" => Some('©'),
            "reg" => Some('®'),
            "trade" => Some('™'),
            "euro" => Some('€'),
            "times" => Some('×'),
            "deg" => Some('°'),
            e if e.starts_with("#x") || e.starts_with("#X") => u32::from_str_radix(&e[2..], 16)
                .ok()
                .and_then(char::from_u32),
            e if e.starts_with('#') => e[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(c) => result.push(c),
            None => {
                result.push('&');
                result.push_str(entity);
                result.push(';');
            }
        }
        rest = &after[end + 1..];
    }
    result.push_str(rest);
    result
}

// ---- Hacker News ----

/// The front page from HN's Algolia search API.
pub fn parse_hn(json: &str) -> Result<Vec<PostInput>, String> {
    let value: Value =
        serde_json::from_str(json).map_err(|_| "Hacker News answered with something unexpected")?;
    let hits = value
        .get("hits")
        .and_then(Value::as_array)
        .ok_or("Hacker News answered with something unexpected")?;
    Ok(hits
        .iter()
        .filter_map(|hit| {
            let id = hit.get("objectID")?.as_str()?.to_string();
            let title = hit.get("title")?.as_str()?.trim().to_string();
            if title.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let discussion = format!("https://news.ycombinator.com/item?id={id}");
            let points = hit.get("points").and_then(Value::as_i64).unwrap_or(0);
            let comments = hit.get("num_comments").and_then(Value::as_i64).unwrap_or(0);
            let url = hit
                .get("url")
                .and_then(Value::as_str)
                .filter(|u| super::http_url(u))
                .map(str::to_string)
                .unwrap_or_else(|| discussion.clone());
            let mut metrics = Map::new();
            metrics.insert("points".into(), points.into());
            metrics.insert("comments".into(), comments.into());
            Some(PostInput {
                source: "hn".into(),
                id,
                url,
                text: title,
                author: hit
                    .get("author")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                author_name: String::new(),
                summary: format!("{points} points · {comments} comments · {discussion}"),
                published_at: hit.get("created_at_i").cloned(),
                interest: String::new(),
                metrics: Some(metrics),
                media: Vec::new(),
            })
        })
        .collect())
}

// ---- a pasted link ----

/// The id of an X post in its link: x.com/<handle>/status/<id>.
fn x_status(url: &url::Url) -> Option<(String, String)> {
    if url.host_str() != Some("x.com") {
        return None;
    }
    let mut parts = url.path_segments()?;
    let handle = parts.next()?.to_string();
    if parts.next()? != "status" {
        return None;
    }
    let id = parts.next()?.to_string();
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then_some((handle, id))
}

/// A link the user pasted, as a post. `title` comes from the page when the
/// user gave none and `fetched_title` finds one.
pub fn pasted_post(
    url: &str,
    title: &str,
    note: &str,
    fetched_title: impl FnOnce(&str) -> Option<String>,
) -> Result<PostInput, String> {
    let url = super::canonical_url(url.trim());
    if !super::http_url(&url) {
        return Err("Paste a full web address, starting with https://".into());
    }
    let parsed = url::Url::parse(&url).map_err(|_| "That is not a web address")?;
    let (source, id, author) = match x_status(&parsed) {
        Some((handle, id)) => ("x", id, if handle == "i" { String::new() } else { handle }),
        None => ("web", url.clone(), String::new()),
    };
    let title = match title.trim() {
        "" if source == "web" => fetched_title(&url).unwrap_or_default(),
        given => given.to_string(),
    };
    let note = note.trim();
    let text = [title.as_str(), note]
        .into_iter()
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    Ok(PostInput {
        source: source.into(),
        id,
        text: if text.is_empty() { url.clone() } else { text },
        url,
        author,
        author_name: String::new(),
        summary: String::new(),
        published_at: None,
        interest: String::new(),
        metrics: None,
        media: Vec::new(),
    })
}

// ---- X bookmarks ----

/// Posts from an X bookmarks export: the archive's `bookmarks.js`, a JSON
/// array (twitter-web-exporter, Dewey and the like) or a CSV file.
pub fn parse_bookmarks(content: &str) -> Result<Vec<PostInput>, String> {
    let content = content.trim_start_matches('\u{feff}').trim();
    if content.is_empty() {
        return Err("The file is empty".into());
    }
    let records: Vec<Value> = if content.starts_with("window.") {
        let start = content
            .find('=')
            .map(|eq| eq + 1)
            .ok_or("This bookmarks.js file looks different than expected")?;
        json_records(content[start..].trim().trim_end_matches(';'))?
    } else if content.starts_with('[') || content.starts_with('{') {
        json_records(content)?
    } else {
        csv_records(content)?
    };
    if records.len() > MAX_IMPORT {
        return Err(format!("Import at most {MAX_IMPORT} bookmarks at a time"));
    }
    Ok(records.iter().filter_map(bookmark).collect())
}

fn json_records(json: &str) -> Result<Vec<Value>, String> {
    let value: Value = serde_json::from_str(json)
        .map_err(|_| "This file is not a bookmarks export Irgatos can read")?;
    Ok(match value {
        Value::Array(items) => items,
        Value::Object(map) => {
            match ["data", "bookmarks", "tweets", "items"]
                .iter()
                .find_map(|key| map.get(*key).and_then(Value::as_array))
            {
                Some(items) => items.clone(),
                None => vec![Value::Object(map)],
            }
        }
        _ => Vec::new(),
    })
}

/// Rows of a CSV file as objects keyed by its lower-cased header.
fn csv_records(csv: &str) -> Result<Vec<Value>, String> {
    let mut rows = csv_rows(csv).into_iter();
    let header: Vec<String> = rows
        .next()
        .ok_or("The file is empty")?
        .into_iter()
        .map(|h| h.trim().to_lowercase().replace([' ', '-'], "_"))
        .collect();
    if !header.iter().any(|h| {
        matches!(
            h.as_str(),
            "url" | "tweet_url" | "link" | "id" | "id_str" | "tweet_id" | "full_text" | "text"
        )
    }) {
        return Err("This file is not a bookmarks export Irgatos can read".into());
    }
    Ok(rows
        .map(|row| {
            Value::Object(
                header
                    .iter()
                    .zip(row)
                    .map(|(key, value)| (key.clone(), Value::String(value)))
                    .collect(),
            )
        })
        .collect())
}

fn csv_rows(csv: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = csv.chars().peekable();
    while let Some(c) = chars.next() {
        match (quoted, c) {
            (true, '"') if chars.peek() == Some(&'"') => {
                chars.next();
                field.push('"');
            }
            (true, '"') => quoted = false,
            (true, c) => field.push(c),
            (false, '"') if field.is_empty() => quoted = true,
            (false, ',') => row.push(std::mem::take(&mut field)),
            (false, '\r') => {}
            (false, '\n') => {
                row.push(std::mem::take(&mut field));
                if row.iter().any(|f| !f.is_empty()) {
                    rows.push(std::mem::take(&mut row));
                }
                row.clear();
            }
            (false, c) => field.push(c),
        }
    }
    row.push(field);
    if row.iter().any(|f| !f.is_empty()) {
        rows.push(row);
    }
    rows
}

fn string_of(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| match value.get(*key)? {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    })
}

fn number_of(value: &Value, key: &str) -> Option<i64> {
    match value.get(key)? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().replace(',', "").parse().ok(),
        _ => None,
    }
}

/// One bookmark record as a post; None when it names neither a post nor a
/// link.
fn bookmark(record: &Value) -> Option<PostInput> {
    let mut record = record;
    for wrapper in ["bookmark", "tweet"] {
        if let Some(inner) = record.get(wrapper).filter(|v| v.is_object()) {
            record = inner;
        }
    }
    let person = ["user", "author", "core"]
        .iter()
        .find_map(|key| record.get(*key).filter(|v| v.is_object()));
    let author = string_of(
        record,
        &["screen_name", "username", "handle", "author", "user"],
    )
    .or_else(|| person.and_then(|p| string_of(p, &["screen_name", "username", "handle"])))
    .map(|a| a.trim_start_matches('@').to_string())
    .unwrap_or_default();
    let author_name = string_of(record, &["name", "author_name", "user_name"])
        .or_else(|| person.and_then(|p| string_of(p, &["name"])))
        .unwrap_or_default();
    let mut id = string_of(record, &["id_str", "tweetId", "tweet_id", "rest_id", "id"]);
    let mut url = string_of(record, &["tweet_url", "url", "link", "expanded_url"])
        .filter(|u| u.starts_with("http"))
        .map(|u| super::canonical_url(&u));
    if let Some(found) = url.as_deref().and_then(|u| url::Url::parse(u).ok()) {
        if let Some((_, status)) = x_status(&found) {
            id.get_or_insert(status);
        }
    }
    let id = id.filter(|i| i.len() <= 64);
    if url.is_none() {
        let status = id
            .as_ref()
            .filter(|i| i.bytes().all(|b| b.is_ascii_digit()))?;
        let handle = if author.is_empty() {
            "i"
        } else {
            author.as_str()
        };
        url = Some(format!("https://x.com/{handle}/status/{status}"));
    }
    let url = url?;
    let is_x = url::Url::parse(&url).is_ok_and(|u| u.host_str() == Some("x.com"));
    let mut metrics = Map::new();
    for (key, name) in [
        ("favorite_count", "likes"),
        ("retweet_count", "reposts"),
        ("reply_count", "replies"),
        ("quote_count", "quotes"),
        ("views_count", "views"),
        ("bookmark_count", "bookmarks"),
    ] {
        if let Some(n) = number_of(record, key) {
            metrics.insert(name.into(), n.into());
        }
    }
    let media: Vec<String> = record
        .get("media")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| match m {
                    Value::String(s) => Some(s.clone()),
                    other => string_of(other, &["media_url_https", "thumbnail", "original", "url"]),
                })
                .filter(|m| super::https_media(m))
                .take(4)
                .collect()
        })
        .unwrap_or_default();
    Some(PostInput {
        source: if is_x { "x" } else { "web" }.into(),
        id: id.unwrap_or_else(|| url.clone()),
        text: string_of(
            record,
            &[
                "full_text",
                "text",
                "tweet_text",
                "content",
                "note",
                "title",
            ],
        )
        .unwrap_or_else(|| "Bookmarked post".into()),
        url,
        author,
        author_name,
        summary: String::new(),
        published_at: string_of(record, &["created_at", "createdAt", "date", "timestamp"])
            .map(Value::String),
        interest: String::new(),
        metrics: (!metrics.is_empty()).then_some(metrics),
        media,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const RSS: &str = r#"<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">
<channel>
  <title>Example &amp; Co Blog</title>
  <link>https://blog.example.com</link>
  <item>
    <title>Rust 2.0 &#8212; what&rsquo;s new</title>
    <link>https://blog.example.com/rust-2?utm_source=rss</link>
    <guid isPermaLink="false">post-1</guid>
    <pubDate>Thu, 15 Oct 2026 09:30:00 +0000</pubDate>
    <dc:creator><![CDATA[Jo Doe]]></dc:creator>
    <description>&lt;p&gt;Faster &lt;b&gt;builds&lt;/b&gt;&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;p&gt;Better errors &amp;amp; more&lt;/p&gt;</description>
    <media:thumbnail url="https://cdn.example.com/a.jpg" width="120"/>
  </item>
  <item>
    <title>Second</title>
    <link>https://blog.example.com/two</link>
    <content:encoded><![CDATA[<p>Hello <img src="https://cdn.example.com/b.png"> world</p>]]></content:encoded>
    <author>jo@example.com (Jo Doe)</author>
  </item>
</channel>
</rss>"#;

    const ATOM: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Some Channel</title>
 <link rel="self" href="https://www.youtube.com/feeds/videos.xml?channel_id=UC1"/>
 <entry>
  <id>yt:video:abc</id>
  <yt:videoId>abc</yt:videoId>
  <title>A video</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=abc"/>
  <author><name>Some Channel</name></author>
  <published>2026-10-15T09:30:00+00:00</published>
  <media:group>
   <media:title>A video</media:title>
   <media:thumbnail url="https://i1.ytimg.com/vi/abc/hqdefault.jpg" width="480" height="360"/>
   <media:description>What it covers</media:description>
  </media:group>
 </entry>
</feed>"#;

    #[test]
    fn reads_rss_items() {
        let entries = parse_feed(RSS);
        assert_eq!(entries.len(), 2);
        let first = &entries[0];
        assert_eq!(first.title, "Rust 2.0 — what’s new");
        assert_eq!(first.url, "https://blog.example.com/rust-2?utm_source=rss");
        assert_eq!(first.id, "post-1");
        assert_eq!(first.author, "Jo Doe");
        assert_eq!(first.excerpt, "Faster builds\nBetter errors & more");
        assert_eq!(
            first.image.as_deref(),
            Some("https://cdn.example.com/a.jpg")
        );
        assert_eq!(
            first.published.as_deref(),
            Some("Thu, 15 Oct 2026 09:30:00 +0000")
        );
        let second = &entries[1];
        assert_eq!(second.excerpt, "Hello world");
        assert_eq!(second.author, "Jo Doe");
        assert_eq!(
            second.image.as_deref(),
            Some("https://cdn.example.com/b.png")
        );
        assert_eq!(feed_title(RSS).as_deref(), Some("Example & Co Blog"));

        let post = super::super::post(parse_feed(RSS).remove(0).into_post(), "source:s").unwrap();
        assert_eq!(post.source, "rss");
        assert_eq!(post.url, "https://blog.example.com/rust-2");
        assert_eq!(post.published_at, Some(1_792_056_600_000));
        assert!(post
            .text
            .starts_with("Rust 2.0 — what’s new\n\nFaster builds"));
    }

    #[test]
    fn reads_atom_and_youtube_entries() {
        let entries = parse_feed(ATOM);
        assert_eq!(entries.len(), 1);
        let video = &entries[0];
        assert_eq!(video.url, "https://www.youtube.com/watch?v=abc");
        assert_eq!(video.id, "yt:video:abc");
        assert_eq!(video.author, "Some Channel");
        assert_eq!(video.excerpt, "What it covers");
        assert_eq!(
            video.image.as_deref(),
            Some("https://i1.ytimg.com/vi/abc/hqdefault.jpg")
        );
        assert_eq!(feed_title(ATOM).as_deref(), Some("Some Channel"));
        assert!(parse_feed("<html><body>no feed</body></html>").is_empty());
        assert!(!looks_like_feed("<html></html>"));
    }

    #[test]
    fn plain_text_drops_tags_and_decodes_once() {
        assert_eq!(
            plain_text("<p>a &amp;lt;b&amp;gt; <path d='x'/>c</p><style>p{}</style>d"),
            "a &lt;b&gt; c\nd"
        );
        assert_eq!(
            decode_entities("&hellip;&#x41;&#66;&bogus;&"),
            "…AB&bogus;&"
        );
    }

    #[test]
    fn reads_the_hacker_news_front_page() {
        let json = r#"{"hits":[
            {"objectID":"1","title":"Show HN: A thing","url":"https://thing.example/?ref=hn","author":"pg","points":120,"num_comments":45,"created_at_i":1792056600},
            {"objectID":"2","title":"Ask HN: Why?","url":null,"author":"dang","points":3,"num_comments":1,"created_at_i":1792056600},
            {"objectID":"3","title":"Local","url":"http://127.0.0.1/x","author":"a","points":1,"num_comments":0},
            {"objectID":"x","title":"Bad id"}
        ]}"#;
        let posts = parse_hn(json).unwrap();
        assert_eq!(posts.len(), 3);
        assert_eq!(posts[0].url, "https://thing.example/?ref=hn");
        assert!(posts[0].summary.contains("120 points · 45 comments"));
        assert_eq!(posts[1].url, "https://news.ycombinator.com/item?id=2");
        // A local link falls back to the discussion.
        assert_eq!(posts[2].url, "https://news.ycombinator.com/item?id=3");
        assert!(parse_hn("[]").is_err());
    }

    #[test]
    fn a_pasted_link_becomes_a_post() {
        let x = pasted_post(
            "https://mobile.twitter.com/jack/status/20?s=20&t=abc",
            "",
            "",
            |_| panic!("X links are not fetched"),
        )
        .unwrap();
        assert_eq!(
            (x.source.as_str(), x.id.as_str(), x.author.as_str()),
            ("x", "20", "jack")
        );
        assert_eq!(x.url, "https://x.com/jack/status/20");
        let web = pasted_post(
            "https://example.com/a?utm_source=x",
            "",
            "Read later",
            |_| Some("Example".into()),
        )
        .unwrap();
        assert_eq!(web.source, "web");
        assert_eq!(web.url, "https://example.com/a");
        assert_eq!(web.text, "Example\n\nRead later");
        assert!(pasted_post("http://localhost:3000", "", "", |_| None).is_err());
        assert!(pasted_post("https://user:pw@example.com", "", "", |_| None).is_err());
    }

    #[test]
    fn reads_bookmark_exports() {
        let archive = r#"window.YTD.bookmarks.part0 = [
            {"bookmark": {"tweetId": "123"}},
            {"bookmark": {"tweetId": "456", "full_text": "Hi", "screen_name": "sam"}}
        ]"#;
        let posts = parse_bookmarks(archive).unwrap();
        assert_eq!(posts.len(), 2);
        assert_eq!(posts[0].url, "https://x.com/i/status/123");
        assert_eq!(posts[0].text, "Bookmarked post");
        assert_eq!(posts[1].url, "https://x.com/sam/status/456");

        let exporter = r#"[{"id":"789","created_at":"Wed Oct 10 20:19:24 +0000 2018",
            "full_text":"Thread","screen_name":"amy","name":"Amy","favorite_count":12,
            "url":"https://twitter.com/amy/status/789?s=46",
            "media":[{"media_url_https":"https://pbs.twimg.com/media/a.jpg"},{"url":"http://insecure.example/a.jpg"}]}]"#;
        let post = &parse_bookmarks(exporter).unwrap()[0];
        assert_eq!(post.url, "https://x.com/amy/status/789");
        assert_eq!(post.author_name, "Amy");
        assert_eq!(
            post.media,
            vec!["https://pbs.twimg.com/media/a.jpg".to_string()]
        );
        assert_eq!(post.metrics.as_ref().unwrap()["likes"], 12);
        let stored =
            super::super::post(parse_bookmarks(exporter).unwrap().remove(0), "import").unwrap();
        assert_eq!(stored.published_at, Some(1_539_202_764_000));

        let nested = r#"{"data":[{"tweet":{"id_str":"5","text":"Nested","user":{"screen_name":"bo","name":"Bo"}}}]}"#;
        let post = &parse_bookmarks(nested).unwrap()[0];
        assert_eq!(
            (post.author.as_str(), post.author_name.as_str()),
            ("bo", "Bo")
        );

        let csv = "Tweet URL,Full_Text,Screen_Name\n\"https://x.com/cy/status/9\",\"Hello, \"\"world\"\"\nline two\",cy\n";
        let post = &parse_bookmarks(csv).unwrap()[0];
        assert_eq!(post.text, "Hello, \"world\"\nline two");
        assert_eq!(post.id, "9");
        assert!(parse_bookmarks("a,b\n1,2").is_err());
        assert!(parse_bookmarks("").is_err());
    }

    #[test]
    fn keeps_sources() {
        let store = Store::open_in_memory().unwrap();
        let rss = add(&store, "rss", "https://blog.example.com/feed", "").unwrap();
        assert_eq!(rss.name, "blog.example.com");
        assert!(add(&store, "rss", "https://blog.example.com/feed", "").is_err());
        assert!(add(&store, "rss", "http://192.168.1.2/feed", "").is_err());
        assert!(add(&store, "ftp", "https://a.example", "").is_err());
        let hn = add(&store, "hn", "", "").unwrap();
        assert_eq!(
            (hn.url.as_str(), hn.name.as_str()),
            (HN_FRONT_PAGE, "Hacker News")
        );
        assert!(add(&store, "hn", "https://evil.example/api", "").is_err());
        record(&store, &rss.id, Some("down"), Some("Example Blog")).unwrap();
        let saved = get(&store, &rss.id).unwrap().unwrap();
        assert_eq!(saved.name, "Example Blog");
        assert_eq!(saved.last_error.as_deref(), Some("down"));
        set_enabled(&store, &rss.id, false).unwrap();
        assert!(!get(&store, &rss.id).unwrap().unwrap().enabled);
        delete(&store, &hn.id).unwrap();
        assert_eq!(list(&store).unwrap().len(), 1);
    }
}
