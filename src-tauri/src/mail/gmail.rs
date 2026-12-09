//! Gmail API shapes as Irgatos shows them: thread summaries, readable
//! message bodies and the RFC 822 reply a draft carries. Pure, so the wire
//! parsing is tested without Executor or Google.

use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::Serialize;
use serde_json::Value;

use super::html_text::{decode_entities, html_text};
use super::quoted::split_quoted;
use crate::untrusted_text::{clean_text, strip_controls, HiddenPart};

/// Bodies longer than this are cut for the view and for agents.
pub const MAX_BODY_CHARS: usize = 40_000;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: String,
    pub subject: String,
    /// Sender of the latest message.
    pub from: String,
    pub snippet: String,
    /// Milliseconds since the epoch of the latest message.
    pub date: i64,
    pub unread: bool,
    pub in_inbox: bool,
    pub message_count: usize,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentItem {
    /// The message the attachment belongs to; a download needs both ids.
    pub message_id: String,
    pub attachment_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub from: String,
    pub to: String,
    pub cc: String,
    pub date: i64,
    pub subject: String,
    /// What the sender wrote in this message.
    pub body: String,
    /// The earlier conversation the message quotes under `body`; empty
    /// when it quotes nothing.
    pub quoted: String,
    pub unread: bool,
    pub attachments: Vec<String>,
    /// The same attachments with the ids a download needs. `attachments`
    /// stays the plain names the view already reads.
    #[serde(default, rename = "attachmentItems")]
    pub attachment_items: Vec<AttachmentItem>,
    /// Text in the mail a person cannot see; never part of `body`.
    pub hidden: Vec<HiddenPart>,
    /// The `Date` header as the sender wrote it, for a forward to quote.
    #[serde(skip)]
    pub date_header: String,
    #[serde(skip)]
    pub message_id_header: String,
    #[serde(skip)]
    pub references: String,
    #[serde(skip)]
    pub reply_to: String,
}

impl Message {
    /// The body as sent, quote included.
    pub fn full_body(&self) -> String {
        if self.quoted.is_empty() {
            self.body.clone()
        } else {
            format!("{}\n\n{}", self.body, self.quoted)
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub to: String,
    pub body: String,
    pub updated: i64,
    /// The draft's own Cc and Bcc lines, so editing it keeps them.
    #[serde(default)]
    pub cc: String,
    #[serde(default)]
    pub bcc: String,
    #[serde(default)]
    pub subject: String,
    /// The thread the draft lives in; empty for one Gmail has not answered
    /// about yet.
    #[serde(default)]
    pub thread_id: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: String,
    pub subject: String,
    pub unread: bool,
    pub in_inbox: bool,
    pub messages: Vec<Message>,
    pub drafts: Vec<Draft>,
    /// The mailbox's own address, so the view can tell sent from received.
    pub me: String,
}

fn header_value(headers: &[Value], name: &str) -> String {
    headers
        .iter()
        .find(|h| {
            h.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| n.eq_ignore_ascii_case(name))
        })
        .and_then(|h| h.get("value"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn header(message: &Value, name: &str) -> String {
    message
        .pointer("/payload/headers")
        .and_then(Value::as_array)
        .map(|headers| header_value(headers, name))
        .unwrap_or_default()
}

/// A header of one MIME part, which keeps its own `headers` list.
fn part_header(part: &Value, name: &str) -> String {
    part.get("headers")
        .and_then(Value::as_array)
        .map(|headers| header_value(headers, name))
        .unwrap_or_default()
}

/// A list row's single line: no line breaks, no bidi or invisible
/// characters a sender could use to make "safe" read as "pay".
fn one_line(text: &str) -> String {
    strip_controls(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn labels(message: &Value) -> Vec<&str> {
    message
        .get("labelIds")
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

fn internal_date(message: &Value) -> i64 {
    match message.get("internalDate") {
        Some(Value::String(raw)) => raw.parse().unwrap_or(0),
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        _ => 0,
    }
}

fn messages(thread: &Value) -> Vec<&Value> {
    thread
        .get("messages")
        .and_then(Value::as_array)
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}

fn without_drafts<'a>(list: &[&'a Value]) -> Vec<&'a Value> {
    list.iter()
        .copied()
        .filter(|m| !labels(m).contains(&"DRAFT"))
        .collect()
}

fn has_label(list: &[&Value], label: &str) -> bool {
    list.iter().any(|m| labels(m).contains(&label))
}

/// A list row from a `users.threads.get` answer (any format with headers).
pub fn summary(thread: &Value) -> Option<ThreadSummary> {
    let id = thread.get("id")?.as_str()?.to_string();
    let all = messages(thread);
    let sent = without_drafts(&all);
    let list = if sent.is_empty() { all } else { sent };
    let first = list.first()?;
    let last = list.last()?;
    let subject = one_line(&header(first, "Subject"));
    Some(ThreadSummary {
        id,
        subject: if subject.is_empty() {
            "(no subject)".into()
        } else {
            subject
        },
        from: one_line(&header(last, "From")),
        snippet: one_line(&decode_entities(
            last.get("snippet").and_then(Value::as_str).unwrap_or(""),
        )),
        date: internal_date(last),
        unread: has_label(&list, "UNREAD"),
        in_inbox: has_label(&list, "INBOX"),
        message_count: list.len(),
    })
}

/// A whole thread from a `users.threads.get` answer in `full` format.
pub fn thread(thread: &Value, drafts: Vec<Draft>, me: &str) -> Option<Thread> {
    let id = thread.get("id")?.as_str()?.to_string();
    // Drafts live in the thread too; they are shown as drafts, not messages.
    let sent = without_drafts(&messages(thread));
    let messages: Vec<Message> = sent.iter().map(|m| message(m)).collect();
    let subject = messages
        .first()
        .map(|m| m.subject.clone())
        .filter(|s| !s.is_empty())
        // A standalone draft Irgatos just wrote has no message of its own
        // yet: its thread holds nothing but the draft, so the subject comes
        // from there and clicking it still opens a readable thread.
        .or_else(|| {
            drafts
                .iter()
                .rev()
                .map(|d| d.subject.trim().to_string())
                .find(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "(no subject)".into());
    Some(Thread {
        id,
        subject,
        unread: has_label(&sent, "UNREAD"),
        in_inbox: has_label(&sent, "INBOX"),
        messages,
        drafts,
        me: me.to_string(),
    })
}

pub fn message(m: &Value) -> Message {
    let id = m
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mut attachments = Vec::new();
    let mut attachment_items = Vec::new();
    if let Some(payload) = m.get("payload") {
        collect_attachments(payload, &id, &mut attachments, &mut attachment_items);
    }
    let mut hidden = Vec::new();
    let subject = clean_text(&header(m, "Subject"), &mut hidden);
    let text = m
        .get("payload")
        .map(|payload| body(payload, &mut hidden))
        .unwrap_or_default();
    let (text, quoted) = split_quoted(&text);
    Message {
        id,
        from: header(m, "From"),
        to: header(m, "To"),
        cc: header(m, "Cc"),
        date: internal_date(m),
        subject,
        body: text,
        quoted,
        unread: labels(m).contains(&"UNREAD"),
        attachments,
        attachment_items,
        hidden,
        date_header: header(m, "Date"),
        message_id_header: header(m, "Message-ID"),
        references: header(m, "References"),
        reply_to: header(m, "Reply-To"),
    }
}

/// A draft from a `users.drafts.get` answer in `full` format.
pub fn draft(value: &Value) -> Option<Draft> {
    let id = value.get("id")?.as_str()?.to_string();
    let m = value.get("message")?;
    Some(Draft {
        id,
        to: header(m, "To"),
        body: m.get("payload").map(draft_body).unwrap_or_default(),
        updated: internal_date(m),
        cc: header(m, "Cc"),
        bcc: header(m, "Bcc"),
        subject: header(m, "Subject"),
        thread_id: m
            .get("threadId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

fn collect_attachments(
    part: &Value,
    message_id: &str,
    names: &mut Vec<String>,
    items: &mut Vec<AttachmentItem>,
) {
    let name = part
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !name.is_empty() {
        names.push(name.to_string());
        items.push(AttachmentItem {
            message_id: message_id.to_string(),
            attachment_id: part
                .pointer("/body/attachmentId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            filename: name.to_string(),
            mime_type: part
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            size: part
                .pointer("/body/size")
                .and_then(Value::as_u64)
                .unwrap_or_default(),
        });
    }
    for child in part
        .get("parts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        collect_attachments(child, message_id, names, items);
    }
}

fn part_text(part: &Value, mime: &str) -> Option<String> {
    let kind = part.get("mimeType").and_then(Value::as_str).unwrap_or("");
    let is_attachment = part
        .get("filename")
        .and_then(Value::as_str)
        .is_some_and(|name| !name.is_empty());
    if kind.eq_ignore_ascii_case(mime) && !is_attachment {
        if let Some(data) = part.pointer("/body/data").and_then(Value::as_str) {
            return decode_part(part, data);
        }
    }
    part.get("parts")
        .and_then(Value::as_array)?
        .iter()
        .find_map(|child| part_text(child, mime))
}

/// The `charset=` a part's Content-Type names, lowercased.
fn charset_of(part: &Value) -> String {
    part_header(part, "Content-Type")
        .split(';')
        .filter_map(|param| param.split_once('='))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("charset"))
        .map(|(_, value)| {
            value
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .to_ascii_lowercase()
        })
        .unwrap_or_default()
}

/// A part's body as text, read in the charset its Content-Type names. Gmail
/// hands over bytes; treating Turkish Windows-1254 as UTF-8 turns "ı" and
/// "ş" into replacement characters.
fn decode_part(part: &Value, data: &str) -> Option<String> {
    let bytes = decode_base64url_bytes(data)?;
    let text = decode_charset(&bytes, &charset_of(part))
        .unwrap_or_else(|| String::from_utf8_lossy(&bytes).into_owned());
    Some(text.replace("\r\n", "\n"))
}

/// The readable text of a payload: plain text when the sender wrote any,
/// otherwise what a person sees of the HTML. An empty (or whitespace-only)
/// `text/plain` part is not what the sender meant to say, so the HTML part
/// is used instead. What a person cannot see (comments, invisible styles
/// and characters, base64 text) goes to `hidden` instead.
pub fn body(payload: &Value, hidden: &mut Vec<HiddenPart>) -> String {
    let plain = part_text(payload, "text/plain").filter(|text| !text.trim().is_empty());
    let text = match plain {
        Some(text) => text,
        None => part_text(payload, "text/html")
            .map(|html| {
                let (text, found) = html_text(&html);
                hidden.extend(found);
                text
            })
            .unwrap_or_default(),
    };
    let text = clean_text(&text, hidden);
    hidden.truncate(crate::untrusted_text::MAX_PARTS);
    truncate(text.trim(), MAX_BODY_CHARS)
}

/// A draft's own text. The user wrote it, so base64-looking runs are left
/// as typed: stripping them would corrupt an id they meant to send.
fn draft_body(payload: &Value) -> String {
    let text = part_text(payload, "text/plain")
        .filter(|text| !text.trim().is_empty())
        .or_else(|| part_text(payload, "text/html").map(|html| html_text(&html).0))
        .unwrap_or_default();
    truncate(text.trim(), MAX_BODY_CHARS)
}

pub fn truncate(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}\n[…truncated]", &text[..at]),
        None => text.to_string(),
    }
}

fn decode_base64url_bytes(data: &str) -> Option<Vec<u8>> {
    let clean: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    URL_SAFE_NO_PAD
        .decode(clean.trim_end_matches('='))
        .or_else(|_| URL_SAFE.decode(&clean))
        .ok()
}

/// Non-UTF-8 mail is written in a single-byte charset; these are the ones
/// Turkish and German senders use. Each byte is one character, so a small
/// table replaces `String::from_utf8_lossy`'s ``.
fn decode_charset(bytes: &[u8], charset: &str) -> Option<String> {
    let table: fn(u8) -> char = match charset {
        "iso-8859-1" | "iso8859-1" | "iso_8859-1" | "latin1" | "latin-1" | "l1" | "cp819" => latin1,
        "windows-1252" | "cp1252" | "cp-1252" | "ansi" => windows_1252,
        "windows-1254" | "cp1254" | "cp-1254" => windows_1254,
        "iso-8859-9" | "iso8859-9" | "iso_8859-9" | "latin5" | "latin-5" | "l5" => latin5,
        _ => return None,
    };
    Some(bytes.iter().map(|&byte| table(byte)).collect())
}

/// ISO-8859-1: every byte is its own code point.
fn latin1(byte: u8) -> char {
    char::from(byte)
}

/// The 0x80..=0x9F block Windows-1252 replaces with punctuation. The few
/// undefined bytes stay C1 controls, as Windows leaves them.
const CP1252_HIGH: [char; 32] = [
    '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8D}', 'Ž', '\u{8F}',
    '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9D}', 'ž', 'Ÿ',
];

fn windows_1252(byte: u8) -> char {
    if (0x80..=0x9F).contains(&byte) {
        CP1252_HIGH[usize::from(byte - 0x80)]
    } else {
        char::from(byte)
    }
}

/// Windows-1254 is Windows-1252 with the Turkish letters in place.
fn windows_1254(byte: u8) -> char {
    match byte {
        0xD0 => 'Ğ',
        0xDD => 'İ',
        0xDE => 'Ş',
        0xF0 => 'ğ',
        0xFD => 'ı',
        0xFE => 'ş',
        _ => windows_1252(byte),
    }
}

/// ISO-8859-9 (Latin-5) is ISO-8859-1 with the same six Turkish letters.
fn latin5(byte: u8) -> char {
    match byte {
        0xD0 => 'Ğ',
        0xDD => 'İ',
        0xDE => 'Ş',
        0xF0 => 'ğ',
        0xFD => 'ı',
        0xFE => 'ş',
        _ => latin1(byte),
    }
}

/// The bare address in `Name <a@b>` (or the whole value when it has none).
pub fn address(value: &str) -> String {
    match (value.rfind('<'), value.rfind('>')) {
        (Some(start), Some(end)) if start < end => value[start + 1..end].trim().to_lowercase(),
        _ => value.trim().to_lowercase(),
    }
}

/// Who a reply goes to: the latest message someone else sent, by its
/// Reply-To when present. Falls back to the latest recipient of a thread
/// the user started.
pub fn reply_recipient(messages: &[Message], me: &str) -> String {
    let me = me.trim().to_lowercase();
    if let Some(m) = messages.iter().rev().find(|m| address(&m.from) != me) {
        return if m.reply_to.is_empty() {
            m.from.clone()
        } else {
            m.reply_to.clone()
        };
    }
    messages.last().map(|m| m.to.clone()).unwrap_or_default()
}

/// The addresses in a header value, split on the commas outside angles and
/// quotes: `"Yılmaz, Ayşe" <ayse@example.com>, bob@example.com` is two.
pub fn split_addresses(value: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut depth = 0usize;
    let mut quoted = false;
    for c in value.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                current.push(c);
            }
            '<' if !quoted => {
                depth += 1;
                current.push(c);
            }
            '>' if !quoted => {
                depth = depth.saturating_sub(1);
                current.push(c);
            }
            ',' if !quoted && depth == 0 => out.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    out.push(current);
    out.into_iter()
        .map(|address| address.trim().to_string())
        .filter(|address| !address.is_empty() && address != "\"\"")
        .collect()
}

/// Reply All's two lists: the one person a reply goes to, and everyone else
/// the latest message reached. The user's own address and the primary
/// recipient are never in `cc`, however they are spelled.
pub fn reply_all_recipients(messages: &[Message], me: &str) -> (String, String) {
    let to = reply_recipient(messages, me);
    let Some(latest) = messages.last() else {
        return (to, String::new());
    };
    let mut seen = vec![address(me), address(&to)];
    let mut cc: Vec<String> = Vec::new();
    let others = split_addresses(&latest.to)
        .into_iter()
        .chain(split_addresses(&latest.cc));
    for value in others {
        let bare = address(&value);
        if bare.is_empty() || seen.contains(&bare) {
            continue;
        }
        seen.push(bare);
        cc.push(value);
    }
    (to, cc.join(", "))
}

/// An RFC 2047 encoded header value. Non-ASCII text is cut into encoded
/// words of at most 75 characters, joined by a CRLF and a space: one long
/// encoded word is rejected or wrapped by mail servers, a chunk is not.
fn encode_header(value: &str) -> String {
    let value = value.replace(['\r', '\n'], " ");
    if value.is_ascii() {
        return value;
    }
    // `=?UTF-8?B?` and `?=` take 12 characters, leaving 63 for base64: 45
    // whole bytes, so a letter is never split across two encoded words.
    const MAX_BYTES: usize = 45;
    let mut words: Vec<String> = Vec::new();
    let mut chunk = String::new();
    for c in value.chars() {
        if chunk.len() + c.len_utf8() > MAX_BYTES {
            words.push(std::mem::take(&mut chunk));
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(chunk);
    }
    words
        .iter()
        .map(|word| format!("=?UTF-8?B?{}?=", STANDARD.encode(word.as_bytes())))
        .collect::<Vec<_>>()
        .join("\r\n ")
}

/// `Ayşe Yılmaz <ayse@example.com>` with only the display name encoded; the
/// address itself stays ASCII so the SMTP envelope still reads it.
fn encode_address(value: &str) -> String {
    let value = value.replace(['\r', '\n'], " ");
    match (value.rfind('<'), value.rfind('>')) {
        (Some(start), Some(end)) if start < end => {
            let address = &value[start..=end];
            let name = value[..start].trim();
            if name.is_empty() {
                address.to_string()
            } else {
                format!("{} {address}", encode_header(name))
            }
        }
        _ => encode_header(value.trim()),
    }
}

pub fn reply_subject(subject: &str) -> String {
    let trimmed = subject.trim();
    let lower = trimmed.to_lowercase();
    if lower.starts_with("re:") || lower.starts_with("ynt:") {
        trimmed.to_string()
    } else {
        format!("Re: {trimmed}")
    }
}

/// A forwarded mail's subject, prefixed once: forwarding a forward keeps
/// its single `Fwd:` rather than stacking another.
pub fn forward_subject(subject: &str) -> String {
    let trimmed = subject.trim();
    let lower = trimmed.to_lowercase();
    if lower.starts_with("fwd:") || lower.starts_with("fw:") {
        trimmed.to_string()
    } else if trimmed.is_empty() {
        "Fwd:".to_string()
    } else {
        format!("Fwd: {trimmed}")
    }
}

/// `value` as a Cc or Bcc header: every address in it, with only the
/// display names encoded, on one line. Nothing when there are none.
fn push_cc(mime: &mut String, name: &str, value: &str) {
    let value = value.replace(['\r', '\n'], " ");
    let value = value.trim();
    if !value.is_empty() {
        mime.push_str(&format!("{name}: {}\r\n", encode_address_list(value)));
    }
}

/// Every address in `value`, each as `Name <a@b>` with only its display name
/// encoded. A line break inside one becomes a space, so it cannot add
/// headers of its own.
fn encode_address_list(value: &str) -> String {
    split_addresses(&value.replace(['\r', '\n'], " "))
        .iter()
        .map(|address| encode_address(address))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The MIME headers and the body as base64, wrapped in 76-character lines.
fn push_body(mime: &mut String, body: &str) {
    mime.push_str("MIME-Version: 1.0\r\n");
    mime.push_str("Content-Type: text/plain; charset=\"UTF-8\"\r\n");
    mime.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
    let encoded = STANDARD.encode(body.replace("\r\n", "\n").replace('\n', "\r\n").as_bytes());
    for chunk in encoded.as_bytes().chunks(76) {
        mime.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        mime.push_str("\r\n");
    }
}

/// A brand-new message as an RFC 822 draft: the same clean UTF-8 base64
/// body a reply carries, with the recipient the user typed.
pub fn compose_mime(
    me: &str,
    to: &str,
    cc: &str,
    bcc: &str,
    subject: &str,
    body: &str,
) -> Result<String, String> {
    let to = to.replace(['\r', '\n'], " ");
    if to.trim().is_empty() {
        return Err("A new email needs a recipient".into());
    }
    let mut mime = String::new();
    let me = me.replace(['\r', '\n'], " ");
    if !me.trim().is_empty() {
        mime.push_str(&format!("From: {}\r\n", encode_address(me.trim())));
    }
    mime.push_str(&format!("To: {}\r\n", encode_address_list(to.trim())));
    push_cc(&mut mime, "Cc", cc);
    push_cc(&mut mime, "Bcc", bcc);
    mime.push_str(&format!("Subject: {}\r\n", encode_header(subject.trim())));
    push_body(&mut mime, body);
    Ok(mime)
}

/// The reply as Gmail's `raw` field: the RFC 822 message, base64url.
/// Only the tests need the encoded form; the app saves the MIME itself.
#[cfg(test)]
pub fn reply_raw(thread: &Thread, to: &str, body: &str) -> Result<String, String> {
    Ok(URL_SAFE.encode(reply_mime(thread, to, body)?.as_bytes()))
}

/// The reply as an RFC 822 message from the mailbox's own address.
pub fn reply_mime(thread: &Thread, to: &str, body: &str) -> Result<String, String> {
    reply_mime_with_cc(thread, to, "", body)
}

/// The reply, with the people Reply All keeps on the Cc line.
pub fn reply_mime_with_cc(
    thread: &Thread,
    to: &str,
    cc: &str,
    body: &str,
) -> Result<String, String> {
    let to = to.replace(['\r', '\n'], " ");
    if to.trim().is_empty() {
        return Err("This thread has no one to reply to".into());
    }
    let last = thread.messages.last();
    // Message-IDs are written by the sender's mail server, or by anyone who
    // sends the user a mail. A line break in one would add headers of its
    // own (a Bcc, say) to the reply, so it is folded to a single line.
    let in_reply_to = last
        .map(|m| m.message_id_header.replace(['\r', '\n'], " "))
        .unwrap_or_default();
    let in_reply_to = in_reply_to.trim();
    let references = last
        .map(|m| {
            let mut ids: Vec<&str> = m.references.split_whitespace().collect();
            // The message being answered belongs at the end, once.
            if !in_reply_to.is_empty() && !ids.contains(&in_reply_to) {
                ids.push(in_reply_to);
            }
            ids.join(" ")
        })
        .unwrap_or_default();
    let mut mime = String::new();
    let me = thread.me.replace(['\r', '\n'], " ");
    if !me.trim().is_empty() {
        mime.push_str(&format!("From: {}\r\n", encode_address(me.trim())));
    }
    mime.push_str(&format!("To: {}\r\n", encode_address_list(to.trim())));
    push_cc(&mut mime, "Cc", cc);
    mime.push_str(&format!(
        "Subject: {}\r\n",
        encode_header(&reply_subject(&thread.subject))
    ));
    if !in_reply_to.is_empty() {
        mime.push_str(&format!("In-Reply-To: {in_reply_to}\r\n"));
    }
    if !references.is_empty() {
        mime.push_str(&format!("References: {references}\r\n"));
    }
    push_body(&mut mime, body);
    Ok(mime)
}

/// The forwarded message: the user's note, then the latest mail under one
/// plain separator. A sender's own header line breaks are folded away, so
/// the block cannot add headers of its own.
fn forward_body(thread: &Thread, note: &str) -> String {
    let mut text = String::new();
    let note = note.trim().replace("\r\n", "\n");
    if !note.is_empty() {
        text.push_str(&note);
        text.push_str("\n\n");
    }
    text.push_str("---------- Forwarded message ----------");
    if let Some(message) = thread.messages.last() {
        for (name, value) in [
            ("From", &message.from),
            ("Date", &message.date_header),
            ("Subject", &message.subject),
            ("To", &message.to),
        ] {
            let value = one_line(value);
            if !value.is_empty() {
                text.push_str(&format!("\n{name}: {value}"));
            }
        }
        text.push_str("\n\n");
        text.push_str(message.body.trim());
    }
    text
}

/// A forward as an RFC 822 draft, with the recipient the user typed. It
/// starts its own conversation, so it carries no In-Reply-To.
pub fn forward_mime(thread: &Thread, to: &str, cc: &str, note: &str) -> Result<String, String> {
    let to = to.replace(['\r', '\n'], " ");
    if to.trim().is_empty() {
        return Err("A forward needs a recipient".into());
    }
    let mut mime = String::new();
    let me = thread.me.replace(['\r', '\n'], " ");
    if !me.trim().is_empty() {
        mime.push_str(&format!("From: {}\r\n", encode_address(me.trim())));
    }
    mime.push_str(&format!("To: {}\r\n", encode_address_list(to.trim())));
    push_cc(&mut mime, "Cc", cc);
    mime.push_str(&format!(
        "Subject: {}\r\n",
        encode_header(&forward_subject(&thread.subject))
    ));
    push_body(&mut mime, &forward_body(thread, note));
    Ok(mime)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn b64(text: &str) -> String {
        URL_SAFE_NO_PAD.encode(text.as_bytes())
    }

    fn sample_thread() -> Value {
        json!({
            "id": "t1",
            "messages": [
                {
                    "id": "m1",
                    "labelIds": ["INBOX"],
                    "internalDate": "1000",
                    "snippet": "Merhaba &amp; selam",
                    "payload": {
                        "mimeType": "multipart/alternative",
                        "headers": [
                            {"name": "From", "value": "Ayşe <ayse@example.com>"},
                            {"name": "To", "value": "turel@example.com"},
                            {"name": "Subject", "value": "Fatura"},
                            {"name": "Message-ID", "value": "<a1@example.com>"}
                        ],
                        "parts": [
                            {"mimeType": "text/plain", "body": {"data": b64("Faturayı\r\ngönderir misin?")}},
                            {"mimeType": "text/html", "body": {"data": b64("<p>ignored</p>")}},
                            {"mimeType": "application/pdf", "filename": "fatura.pdf", "body": {"attachmentId": "x"}}
                        ]
                    }
                },
                {
                    "id": "m2",
                    "labelIds": ["INBOX", "UNREAD"],
                    "internalDate": "2000",
                    "snippet": "Hatırlatma",
                    "payload": {
                        "mimeType": "text/html",
                        "headers": [
                            {"name": "from", "value": "Ayşe <ayse@example.com>"},
                            {"name": "Reply-To", "value": "muhasebe@example.com"},
                            {"name": "Message-ID", "value": "<a2@example.com>"},
                            {"name": "References", "value": "<a1@example.com>"}
                        ],
                        "body": {"data": b64("<html><head><style>p{}</style></head><body><p>Hatırlatma</p><br>Teşekkürler&nbsp;&#x21;</body></html>")}
                    }
                },
                {
                    "id": "d1",
                    "labelIds": ["DRAFT"],
                    "internalDate": "3000",
                    "payload": {"mimeType": "text/plain", "headers": [], "body": {"data": b64("taslak")}}
                }
            ]
        })
    }

    #[test]
    fn folds_the_quoted_conversation_out_of_the_body() {
        let html = "<div dir=\"ltr\">Sounds good.<br>Turel</div><br><div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">On Fri, Oct 16, 2026 at 12:04 Ayşe &lt;ayse@example.com&gt; wrote:<br></div><blockquote class=\"gmail_quote\">Can you send it?</blockquote></div>";
        let m = message(&json!({
            "id": "m3",
            "payload": {
                "mimeType": "text/html",
                "headers": [{"name": "From", "value": "Turel <turel@example.com>"}],
                "body": {"data": b64(html)}
            }
        }));
        assert_eq!(m.body, "Sounds good.\nTurel");
        assert!(
            m.quoted.starts_with("On Fri, Oct 16, 2026"),
            "{:?}",
            m.quoted
        );
        assert!(m.quoted.contains("Can you send it?"));
        assert!(m.full_body().starts_with("Sounds good.\nTurel\n\nOn Fri"));
    }

    #[test]
    fn summarizes_a_thread() {
        let s = summary(&sample_thread()).unwrap();
        assert_eq!(s.subject, "Fatura");
        assert_eq!(s.from, "Ayşe <ayse@example.com>");
        assert_eq!(s.snippet, "Hatırlatma");
        assert!(s.unread);
        assert!(s.in_inbox);
        assert_eq!(s.message_count, 2, "a draft is not a message");
        assert_eq!(s.date, 2000);
    }

    #[test]
    fn reads_plain_text_first_and_html_otherwise() {
        let t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
        assert_eq!(t.messages.len(), 2, "drafts are not messages");
        assert_eq!(t.messages[0].body, "Faturayı\ngönderir misin?");
        assert_eq!(t.messages[0].attachments, vec!["fatura.pdf"]);
        assert_eq!(t.messages[1].body, "Hatırlatma\n\nTeşekkürler !");
        assert!(!t.messages[0].unread && t.messages[1].unread);
        assert!(t.unread);
    }

    #[test]
    fn replies_to_reply_to_of_latest_other_sender() {
        let t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
        assert_eq!(
            reply_recipient(&t.messages, "Turel@Example.com"),
            "muhasebe@example.com"
        );
        let mine = vec![Message {
            from: "Turel <turel@example.com>".into(),
            to: "bob@example.com".into(),
            ..t.messages[0].clone()
        }];
        assert_eq!(
            reply_recipient(&mine, "turel@example.com"),
            "bob@example.com"
        );
    }

    #[test]
    fn builds_a_threaded_utf8_reply() {
        let t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
        let raw = reply_raw(&t, "muhasebe@example.com", "Tamam,\ngönderiyorum.").unwrap();
        let mime = String::from_utf8(URL_SAFE.decode(raw).unwrap()).unwrap();
        assert!(mime.starts_with("From: turel@example.com\r\nTo: muhasebe@example.com\r\n"));
        assert!(mime.contains("Subject: Re: Fatura\r\n"));
        assert!(mime.contains("In-Reply-To: <a2@example.com>\r\n"));
        assert!(mime.contains("References: <a1@example.com> <a2@example.com>\r\n"));
        let body = mime.split("\r\n\r\n").nth(1).unwrap().replace("\r\n", "");
        assert_eq!(
            String::from_utf8(STANDARD.decode(body).unwrap()).unwrap(),
            "Tamam,\r\ngönderiyorum."
        );
    }

    #[test]
    fn encodes_non_ascii_subjects_and_drops_header_breaks() {
        assert_eq!(encode_header("a\r\nBcc: x"), "a  Bcc: x");
        assert!(encode_header("Ödeme").starts_with("=?UTF-8?B?"));
        assert_eq!(reply_subject("RE: x"), "RE: x");
        assert_eq!(reply_subject("Ynt: x"), "Ynt: x");
    }

    #[test]
    fn rejects_a_reply_without_recipient() {
        let t = thread(&sample_thread(), vec![], "me@x").unwrap();
        assert!(reply_raw(&t, "  ", "x").is_err());
    }

    #[test]
    fn reads_a_draft() {
        let d = draft(&json!({
            "id": "r1",
            "message": {"threadId": "t9", "internalDate": "5", "payload": {"mimeType": "text/plain", "headers": [
                {"name": "To", "value": "a@b"},
                {"name": "Cc", "value": "c@d"},
                {"name": "Bcc", "value": "e@f"},
                {"name": "Subject", "value": "Fatura"}
            ], "body": {"data": b64("hi")}}}
        }))
        .unwrap();
        assert_eq!(
            d,
            Draft {
                id: "r1".into(),
                to: "a@b".into(),
                body: "hi".into(),
                updated: 5,
                cc: "c@d".into(),
                bcc: "e@f".into(),
                subject: "Fatura".into(),
                thread_id: "t9".into(),
            }
        );
        // A draft Gmail answered without those parts still reads.
        let bare = draft(&json!({
            "id": "r2",
            "message": {"payload": {"mimeType": "text/plain", "headers": [], "body": {"data": b64("x")}}}
        }))
        .unwrap();
        assert!(bare.cc.is_empty() && bare.bcc.is_empty() && bare.thread_id.is_empty());
    }

    #[test]
    fn a_thread_holding_only_a_draft_still_opens() {
        let raw = json!({
            "id": "t1",
            "messages": [{
                "id": "d1",
                "labelIds": ["DRAFT"],
                "internalDate": "3000",
                "payload": {"mimeType": "text/plain", "headers": [
                    {"name": "To", "value": "ayse@example.com"},
                    {"name": "Subject", "value": "Yeni konu"}
                ], "body": {"data": b64("merhaba")}}
            }]
        });
        let drafts = vec![draft(&json!({
            "id": "r1",
            "message": {"internalDate": "3000", "payload": {"mimeType": "text/plain", "headers": [
                {"name": "To", "value": "ayse@example.com"},
                {"name": "Subject", "value": "Yeni konu"}
            ], "body": {"data": b64("merhaba")}}}
        }))
        .unwrap()];
        let opened = thread(&raw, drafts, "me@x").unwrap();
        assert_eq!(opened.id, "t1");
        assert_eq!(opened.subject, "Yeni konu");
        assert!(opened.messages.is_empty(), "a draft is not a message");
        assert_eq!(opened.drafts.len(), 1);
        // A draft with no subject is still a readable thread.
        let empty = json!({"id": "t2", "messages": []});
        let no_subject = thread(
            &empty,
            vec![Draft {
                id: "r2".into(),
                to: "a@b".into(),
                body: "x".into(),
                updated: 0,
                cc: String::new(),
                bcc: String::new(),
                subject: "   ".into(),
                thread_id: "t2".into(),
            }],
            "me@x",
        )
        .unwrap();
        assert_eq!(no_subject.subject, "(no subject)");
    }

    #[test]
    fn truncates_by_characters() {
        assert_eq!(truncate("çok", 2), "ço\n[…truncated]");
        assert_eq!(truncate("ok", 2), "ok");
        assert_eq!(
            decode_entities("&gt; &gt; Türel Bey &amp; ekip"),
            "> > Türel Bey & ekip"
        );
        assert_eq!(decode_entities("&ü çok"), "&ü çok");
    }

    #[test]
    fn attachments_carry_the_ids_a_download_needs() {
        let t = thread(&sample_thread(), vec![], "me@x").unwrap();
        let message = &t.messages[0];
        assert_eq!(message.attachments, vec!["fatura.pdf"]);
        assert_eq!(
            message.attachment_items,
            vec![AttachmentItem {
                message_id: "m1".into(),
                attachment_id: "x".into(),
                filename: "fatura.pdf".into(),
                mime_type: "application/pdf".into(),
                size: 0,
            }]
        );
    }

    #[test]
    fn falls_back_to_html_when_plain_text_is_empty() {
        let payload = json!({
            "mimeType": "multipart/alternative",
            "parts": [
                {"mimeType": "text/plain", "body": {"data": b64("  \r\n \t ")}},
                {"mimeType": "text/html", "body": {"data": b64("<p>Fatura ekte</p>")}}
            ]
        });
        let mut hidden = Vec::new();
        assert_eq!(body(&payload, &mut hidden), "Fatura ekte");
        // An empty part with no HTML sibling is still nothing, not a panic.
        let empty = json!({"mimeType": "text/plain", "body": {"data": b64("   ")}});
        assert_eq!(body(&empty, &mut Vec::new()), "");
    }

    /// The bytes of `text` in a Windows-1254 style single-byte charset.
    fn single_byte(text: &str, windows: bool) -> Vec<u8> {
        text.chars()
            .map(|c| match c {
                'ğ' => 0xF0,
                'Ğ' => 0xD0,
                'ı' => 0xFD,
                'İ' => 0xDD,
                'ş' => 0xFE,
                'Ş' => 0xDE,
                'ç' => 0xE7,
                'Ç' => 0xC7,
                'ö' => 0xF6,
                'Ö' => 0xD6,
                'ü' => 0xFC,
                'Ü' => 0xDC,
                'é' => 0xE9,
                '€' if windows => 0x80,
                c => c as u8,
            })
            .collect()
    }

    fn part_in_charset(text: &str, charset: &str, windows: bool) -> Value {
        json!({
            "mimeType": "text/plain",
            "headers": [{"name": "Content-Type", "value": format!("text/plain; charset=\"{charset}\"")}],
            "body": {"data": URL_SAFE_NO_PAD.encode(single_byte(text, windows))}
        })
    }

    #[test]
    fn decodes_turkish_and_latin_single_byte_charsets() {
        let turkish = "Faturanız hazır: şirketimiz ödeme bekliyor, ığüşöç";
        for charset in ["windows-1254", "iso-8859-9"] {
            let mut hidden = Vec::new();
            assert_eq!(
                body(&part_in_charset(turkish, charset, true), &mut hidden),
                turkish,
                "{charset}"
            );
        }
        let latin = "Café crème, €5, déjà vu";
        let mut hidden = Vec::new();
        assert_eq!(
            body(&part_in_charset(latin, "windows-1252", true), &mut hidden),
            latin
        );
        assert_eq!(
            body(
                &part_in_charset("Café crème", "iso-8859-1", false),
                &mut Vec::new()
            ),
            "Café crème"
        );
        // An unknown charset still falls back to UTF-8 rather than failing.
        assert_eq!(
            body(
                &part_in_charset("Fatura", "x-unknown", false),
                &mut Vec::new()
            ),
            "Fatura"
        );
    }

    #[test]
    fn a_draft_keeps_its_base64_looking_text() {
        let encoded = STANDARD.encode("Sayın yetkili, ekteki belge için teşekkürler.");
        let d = draft(&json!({
            "id": "r2",
            "message": {
                "internalDate": "5",
                "payload": {"mimeType": "text/plain", "headers": [], "body": {"data": b64(&encoded)}}
            }
        }))
        .unwrap();
        assert_eq!(d.body, encoded);
    }

    #[test]
    fn summaries_have_no_bidi_or_invisible_characters() {
        let thread = json!({
            "id": "t",
            "messages": [{
                "id": "m",
                "labelIds": ["INBOX"],
                "internalDate": "1",
                "snippet": "Fatura\u{202E}fdp.exe\u{202C} hazır\u{200B}",
                "payload": {"headers": [
                    {"name": "Subject", "value": "\u{202E}Fatura\u{202C} \u{200B}ekte"},
                    {"name": "From", "value": "Ayşe\nBoşluk <ayse@example.com>"}
                ]}
            }]
        });
        let s = summary(&thread).unwrap();
        assert_eq!(s.subject, "Fatura ekte");
        assert_eq!(s.snippet, "Faturafdp.exe hazır");
        assert_eq!(s.from, "Ayşe Boşluk <ayse@example.com>");
    }

    #[test]
    fn a_message_id_cannot_add_headers_to_the_reply() {
        let mut t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
        t.messages.last_mut().unwrap().message_id_header =
            "<a2@example.com>\r\nBcc: attacker@example.com".into();
        let mime = reply_mime(&t, "muhasebe@example.com", "x").unwrap();
        assert!(
            !mime
                .lines()
                .any(|line| line.trim_start().to_ascii_lowercase().starts_with("bcc:")),
            "{mime}"
        );
        // The break becomes a space on the same line: one header, no Bcc.
        assert!(
            mime.lines().any(|line| line.starts_with("References:")
                && line.contains("<a1@example.com>")
                && line.contains("<a2@example.com>")
                && line.contains("Bcc: attacker@example.com")),
            "{mime:?}"
        );
    }

    #[test]
    fn references_do_not_repeat_a_message_id() {
        let mut t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
        let last = t.messages.last_mut().unwrap();
        last.references = "<a1@example.com> <a2@example.com>".into();
        let mime = reply_mime(&t, "a@b", "x").unwrap();
        assert!(mime.contains("References: <a1@example.com> <a2@example.com>\r\n"));
        assert_eq!(mime.matches("<a2@example.com>").count(), 2);
    }

    #[test]
    fn encodes_long_headers_in_encoded_word_chunks() {
        let long = "Ödeme hatırlatması: fatura ve sözleşme bilgileri güncellendi. ".repeat(3);
        let encoded = encode_header(&long);
        assert!(encoded.contains("\r\n "), "{encoded}");
        for word in encoded.split("\r\n ") {
            assert!(word.starts_with("=?UTF-8?B?"), "{word}");
            assert!(word.ends_with("?="), "{word}");
            assert!(word.len() <= 75, "{}: {word}", word.len());
        }
        let decoded: String = encoded
            .split("\r\n ")
            .map(|word| {
                let body = word.trim_start_matches("=?UTF-8?B?").trim_end_matches("?=");
                String::from_utf8(STANDARD.decode(body).unwrap()).unwrap()
            })
            .collect();
        assert_eq!(decoded, long);
        // ASCII stays as it is, with breaks folded away.
        assert_eq!(encode_header("a\r\nBcc: x"), "a  Bcc: x");
    }

    #[test]
    fn encodes_non_ascii_display_names_but_keeps_the_address() {
        let encoded = encode_address("Ayşe Yılmaz <ayse@example.com>");
        assert!(encoded.starts_with("=?UTF-8?B?"), "{encoded}");
        assert!(encoded.ends_with(" <ayse@example.com>"), "{encoded}");
        assert_eq!(encode_address("bob@example.com"), "bob@example.com");
        assert_eq!(encode_address("<bob@example.com>"), "<bob@example.com>");
        let mut t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
        t.me = "Türel <turel@example.com>".into();
        let mime = reply_mime(&t, "Ayşe <ayse@example.com>", "x").unwrap();
        assert!(mime.starts_with("From: =?UTF-8?B?"), "{mime}");
        assert!(
            mime.contains("<turel@example.com>\r\nTo: =?UTF-8?B?"),
            "{mime}"
        );
        assert!(mime.contains(" <ayse@example.com>\r\nSubject:"), "{mime}");
    }

    /// The body of a MIME message as the recipient's mail app reads it, with
    /// its line breaks as `\n` so a test reads one way.
    fn mime_body(mime: &str) -> String {
        let encoded = mime
            .split("\r\n\r\n")
            .nth(1)
            .unwrap_or_default()
            .replace("\r\n", "");
        String::from_utf8(STANDARD.decode(encoded).unwrap())
            .unwrap()
            .replace("\r\n", "\n")
    }

    /// The sample thread as a conversation with more than two people in it.
    fn group_thread() -> Thread {
        let mut t = thread(&sample_thread(), vec![], "Turel <turel@example.com>").unwrap();
        let latest = t.messages.last_mut().unwrap();
        latest.to = "Turel <Turel@Example.com>, Bob <bob@example.com>".into();
        latest.cc = "Carol <carol@example.com>, bob@example.com, dave@example.com".into();
        latest.subject = "Re: Fatura".into();
        latest.reply_to = String::new();
        t
    }

    #[test]
    fn splits_addresses_on_the_commas_between_them_only() {
        assert_eq!(
            split_addresses("\"Yılmaz, Ayşe\" <ayse@example.com>, bob@example.com"),
            ["\"Yılmaz, Ayşe\" <ayse@example.com>", "bob@example.com"]
        );
        assert_eq!(split_addresses(" a@b , , c@d "), ["a@b", "c@d"]);
        assert_eq!(split_addresses("").len(), 0);
        assert_eq!(split_addresses("a@b"), ["a@b"]);
    }

    #[test]
    fn reply_all_keeps_everyone_else_on_cc() {
        let t = group_thread();
        let (to, cc) = reply_all_recipients(&t.messages, &t.me);
        assert_eq!(to, "Ayşe <ayse@example.com>");
        // The user, the primary recipient and Bob's second spelling are out.
        assert_eq!(
            cc,
            "Bob <bob@example.com>, Carol <carol@example.com>, dave@example.com"
        );
        // Case never makes one person two entries.
        assert_eq!(cc.matches("bob@example.com").count(), 1);
        assert!(!cc.to_lowercase().contains("turel@example.com"));
        assert!(!cc.to_lowercase().contains("ayse@example.com"));
        // A thread with nothing in it has nobody to send to.
        assert_eq!(
            reply_all_recipients(&[], "me@x"),
            (String::new(), String::new())
        );
    }

    #[test]
    fn reply_all_skips_the_primary_recipient_when_it_is_also_on_cc() {
        let mut t = group_thread();
        let latest = t.messages.last_mut().unwrap();
        latest.cc = "Ayşe <AYSE@example.com>, carol@example.com".into();
        let (to, cc) = reply_all_recipients(&t.messages, &t.me);
        assert_eq!(to, "Ayşe <ayse@example.com>");
        assert_eq!(cc, "Bob <bob@example.com>, carol@example.com");
    }

    #[test]
    fn composes_a_new_utf8_message() {
        let mime = compose_mime(
            "Türel <turel@example.com>",
            "Ayşe <ayse@example.com>",
            "carol@example.com",
            "bcc@example.com",
            "Ödeme hatırlatması",
            "Merhaba,\nDünya.",
        )
        .unwrap();
        assert!(mime.starts_with("From: =?UTF-8?B?"), "{mime}");
        assert!(
            mime.contains("<turel@example.com>\r\nTo: =?UTF-8?B?"),
            "{mime}"
        );
        assert!(mime.contains("<ayse@example.com>\r\n"), "{mime}");
        assert!(mime.contains("Cc: carol@example.com\r\n"), "{mime}");
        assert!(mime.contains("Bcc: bcc@example.com\r\n"), "{mime}");
        assert!(mime.contains("Subject: =?UTF-8?B?"), "{mime}");
        assert!(mime.contains("MIME-Version: 1.0\r\n"), "{mime}");
        assert!(
            mime.contains("Content-Transfer-Encoding: base64\r\n"),
            "{mime}"
        );
        assert_eq!(mime_body(&mime), "Merhaba,\nDünya.");
        // ASCII names, no Cc and no Bcc: only the headers that are used.
        let plain = compose_mime("me@x", "bob@example.com", "", "", "Hello", "Hi").unwrap();
        assert!(
            plain.starts_with("From: me@x\r\nTo: bob@example.com\r\n"),
            "{plain}"
        );
        assert!(!plain.contains("Cc:"), "{plain}");
        assert!(!plain.contains("Bcc:"), "{plain}");
        assert!(plain.contains("Subject: Hello\r\n"), "{plain}");
        assert_eq!(mime_body(&plain), "Hi");
    }

    #[test]
    fn a_composed_message_needs_a_recipient_and_folds_header_breaks() {
        let t = compose_mime("me@x", "  \r\n ", "", "", "s", "b");
        assert!(t.unwrap_err().contains("recipient"));
        let mime = compose_mime(
            "me@x",
            "bob@example.com",
            "carol@example.com\r\nBcc: attacker@example.com",
            "",
            "Hello\r\nBcc: attacker@example.com",
            "body",
        )
        .unwrap();
        for line in mime.lines() {
            assert!(
                !line.trim_start().to_ascii_lowercase().starts_with("bcc:"),
                "{mime}"
            );
        }
        // One folded Cc line and one folded subject line, nothing more.
        assert_eq!(mime.matches("\r\nCc:").count(), 1, "{mime}");
        assert_eq!(mime.matches("\r\nSubject:").count(), 1, "{mime}");
    }

    #[test]
    fn replies_can_carry_a_cc_line() {
        let t = group_thread();
        let mime =
            reply_mime_with_cc(&t, "ayse@example.com", "Bob <bob@example.com>", "Tamam").unwrap();
        assert!(
            mime.contains(
                "To: ayse@example.com\r\nCc: Bob <bob@example.com>\r\nSubject: Re: Fatura\r\n"
            ),
            "{mime}"
        );
        assert_eq!(mime_body(&mime), "Tamam");
        // No Cc is the plain reply, byte for byte.
        let plain = reply_mime(&t, "ayse@example.com", "Tamam").unwrap();
        let with_empty = reply_mime_with_cc(&t, "ayse@example.com", " ", "Tamam").unwrap();
        assert!(!with_empty.contains("Cc:"), "{with_empty}");
        assert_eq!(with_empty, plain);
        // A non-ASCII name on Cc is encoded and stays on one line.
        let encoded = reply_mime_with_cc(
            &t,
            "ayse@example.com",
            "Ayşe Yılmaz <ayse@example.com>\r\nBcc: x@y",
            "x",
        )
        .unwrap();
        assert!(encoded.contains("\r\nCc: =?UTF-8?B?"), "{encoded}");
        assert!(!encoded
            .lines()
            .any(|line| { line.trim_start().to_ascii_lowercase().starts_with("bcc:") }));
    }

    #[test]
    fn forwards_quote_the_latest_message_under_the_separator() {
        let t = group_thread();
        let mime = forward_mime(&t, "carol@example.com", "", "Bilginize,\nTürel").unwrap();
        assert!(mime.contains("Subject: Fwd: Fatura\r\n"), "{mime}");
        // A forward starts its own conversation.
        assert!(!mime.contains("In-Reply-To:"), "{mime}");
        assert!(!mime.contains("References:"), "{mime}");
        assert_eq!(
            mime_body(&mime),
            "Bilginize,\nTürel\n\n---------- Forwarded message ----------\n\
             From: Ayşe <ayse@example.com>\n\
             Subject: Re: Fatura\n\
             To: Turel <Turel@Example.com>, Bob <bob@example.com>\n\
             \n\
             Hatırlatma\n\nTeşekkürler !"
        );
        // A note is optional; the separator is not.
        let bare = forward_mime(&t, "carol@example.com", "", "  ").unwrap();
        assert!(
            mime_body(&bare).starts_with("---------- Forwarded message ----------"),
            "{bare}"
        );
        // A subject already marked forward is not marked twice.
        let mut forwarded = t.clone();
        forwarded.subject = "Fwd: Fatura".into();
        assert!(forward_mime(&forwarded, "carol@example.com", "", "")
            .unwrap()
            .contains("Subject: Fwd: Fatura\r\n"));
        forwarded.subject = "FW: Fatura".into();
        assert_eq!(forward_subject(&forwarded.subject), "FW: Fatura");
        assert_eq!(forward_subject("  "), "Fwd:");
    }

    #[test]
    fn a_forward_needs_a_recipient_and_keeps_its_cc() {
        let t = group_thread();
        assert!(forward_mime(&t, " ", "", "").is_err());
        let mime = forward_mime(
            &t,
            "bob@example.com",
            "Ayşe Yılmaz <ayse@example.com>\r\nBcc: attacker@example.com",
            "note",
        )
        .unwrap();
        assert!(mime.contains("\r\nCc: =?UTF-8?B?"), "{mime}");
        assert!(!mime
            .lines()
            .any(|line| line.trim_start().to_ascii_lowercase().starts_with("bcc:")));
        // The forwarded headers are one line each, whatever the sender wrote.
        let mut hostile = t.clone();
        let latest = hostile.messages.last_mut().unwrap();
        latest.from = "Ayşe <ayse@example.com>\r\nBcc: attacker@example.com".into();
        latest.date_header = "Tue, 2 Jan 2026\r\nBcc: attacker@example.com".into();
        let body = mime_body(&forward_mime(&hostile, "bob@example.com", "", "").unwrap());
        assert!(
            body.contains("From: Ayşe <ayse@example.com> Bcc: attacker@example.com"),
            "{body}"
        );
        assert!(
            body.contains("\nDate: Tue, 2 Jan 2026 Bcc: attacker@example.com"),
            "{body}"
        );
    }
}
