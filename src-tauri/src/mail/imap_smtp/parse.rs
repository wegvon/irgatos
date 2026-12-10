use super::*;

pub(super) fn sequence(uids: &[u32]) -> String {
    uids.iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

pub(super) fn is_unread(flags: &[Flag<'_>]) -> bool {
    !flags.iter().any(|flag| matches!(flag, Flag::Seen))
}

/// When the mail arrived, which is what the Mail page sorts by.
pub(super) fn fetch_date(fetch: &Fetch<'_>) -> i64 {
    fetch
        .internal_date()
        .map(|date| date.timestamp_millis())
        .unwrap_or_default()
}

pub(super) fn envelope_subject(fetch: &Fetch<'_>) -> Option<String> {
    let subject = fetch.envelope()?.subject.as_deref()?;
    let subject = one_line(&String::from_utf8_lossy(subject));
    (!subject.is_empty()).then_some(subject)
}

pub(super) fn envelope_text(value: Option<&std::borrow::Cow<'_, [u8]>>) -> String {
    value
        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
        .unwrap_or_default()
}

pub(super) fn envelope_from(fetch: &Fetch<'_>) -> Option<String> {
    let first = fetch.envelope()?.from.as_ref()?.first()?;
    let mailbox = envelope_text(first.mailbox.as_ref());
    let host = envelope_text(first.host.as_ref());
    let address = match (mailbox.trim(), host.trim()) {
        ("", _) => String::new(),
        (mailbox, "") => mailbox.to_string(),
        (mailbox, host) => format!("{mailbox}@{host}"),
    };
    let name = envelope_text(first.name.as_ref());
    let line = match (name.trim(), address.trim()) {
        ("", "") => String::new(),
        ("", address) => address.to_string(),
        (name, "") => name.to_string(),
        (name, address) => format!("{name} <{address}>"),
    };
    let line = one_line(&line);
    (!line.is_empty()).then_some(line)
}

/// The subject, sender and snippet of one list row: the headers the server
/// gave, with the start of the text read by the same RFC 822 parser a whole
/// message uses.
pub(super) fn summarize(fetch: &Fetch<'_>) -> (String, String, String) {
    let mut raw = Vec::new();
    if let Some(header) = fetch.header() {
        raw.extend_from_slice(header);
    }
    if let Some(text) = fetch.text() {
        raw.extend_from_slice(text);
    }
    let parsed = MessageParser::default().parse(&raw);
    let subject = parsed
        .as_ref()
        .and_then(Message::subject)
        .map(one_line)
        .filter(|subject| !subject.is_empty())
        .or_else(|| envelope_subject(fetch))
        .unwrap_or_default();
    let from = parsed
        .as_ref()
        .and_then(Message::from)
        .map(|address| one_line(&address_line(Some(address))))
        .filter(|from| !from.is_empty())
        .or_else(|| envelope_from(fetch))
        .unwrap_or_default();
    let snippet = parsed
        .as_ref()
        .map(|message| clip(&one_line(&visible_text(message)), SNIPPET_CHARS))
        .unwrap_or_default();
    (subject, from, snippet)
}

/// The addresses of a header as people write them, `Name <a@b>, c@d`.
pub(super) fn address_line(list: Option<&mail_parser::Address<'_>>) -> String {
    let Some(list) = list else {
        return String::new();
    };
    list.iter()
        .map(|address| match (address.name(), address.address()) {
            (Some(name), Some(email)) => format!("{} <{email}>", one_line(name)),
            (None, Some(email)) => email.to_string(),
            (Some(name), None) => one_line(name),
            (None, None) => String::new(),
        })
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) fn raw_header(message: &Message<'_>, name: &str) -> String {
    message
        .header_raw(name)
        .map(|value| one_line(value).trim().to_string())
        .unwrap_or_default()
}

pub(super) fn content_type_of(part: &mail_parser::MessagePart<'_>) -> String {
    let Some(content_type) = part.content_type() else {
        return String::new();
    };
    match content_type.subtype() {
        Some(subtype) => format!("{}/{}", content_type.ctype(), subtype),
        None => content_type.ctype().to_string(),
    }
}

/// The body a person reads: what the sender wrote in plain text, else what
/// is left of their HTML. Text a person cannot see is taken out and kept in
/// `hidden`, never handed back as the body.
pub(super) fn readable_body(message: &Message<'_>, hidden: &mut Vec<HiddenPart>) -> String {
    // `body_text` flattens an HTML part on its own, which would hand back the
    // comments and the hidden-styled text this reads the HTML for in the
    // first place: the part's own type decides instead.
    let plain = message
        .text_part(0)
        .filter(|part| matches!(part.body, PartType::Text(_)))
        .and_then(|_| message.body_text(0))
        .filter(|text| !text.trim().is_empty());
    let text = match plain {
        Some(text) => text.into_owned(),
        None => match message.body_html(0) {
            Some(html) => {
                let (text, found) = html_text(&html);
                hidden.extend(found);
                text
            }
            None => String::new(),
        },
    };
    clean_text(&text, hidden)
}

/// The text of a message as a person reads it, with nothing they cannot see
/// and nothing reported: what one list row shows of it.
pub(super) fn visible_text(message: &Message<'_>) -> String {
    let mut hidden: Vec<HiddenPart> = Vec::new();
    readable_body(message, &mut hidden)
}

/// A draft's own text: the user wrote it, so nothing is decoded out of it.
pub(super) fn draft_text(message: &Message<'_>) -> String {
    let text = message
        .body_text(0)
        .map(|text| text.into_owned())
        .filter(|text| !text.trim().is_empty())
        .or_else(|| message.body_html(0).map(|html| html_text(&html).0))
        .unwrap_or_default();
    text.trim().to_string()
}

pub(super) fn attachment_items(message: &Message<'_>, message_id: &str) -> Vec<AttachmentItem> {
    message
        .attachments()
        .enumerate()
        .map(|(index, part)| AttachmentItem {
            message_id: message_id.to_string(),
            // A part's place in the message is what a download asks for; IMAP
            // has no attachment id of its own.
            attachment_id: index.to_string(),
            filename: one_line(part.attachment_name().unwrap_or_default()),
            mime_type: content_type_of(part),
            size: part.contents().len() as u64,
        })
        .collect()
}

/// One whole message as the Mail page shows it.
pub(super) fn message_of(raw: &[u8], id: &str, date: i64, unread: bool) -> Option<MailMessage> {
    let message = MessageParser::default().parse(raw)?;
    let mut hidden: Vec<HiddenPart> = Vec::new();
    let subject = clean_text(message.subject().unwrap_or_default(), &mut hidden);
    let text = readable_body(&message, &mut hidden);
    hidden.truncate(MAX_PARTS);
    let (body, quoted) = split_quoted(&text);
    let attachments = message
        .attachments()
        .filter_map(|part| {
            let name = one_line(part.attachment_name().unwrap_or_default());
            (!name.is_empty()).then_some(name)
        })
        .collect();
    Some(MailMessage {
        id: id.to_string(),
        from: address_line(message.from()),
        to: address_line(message.to()),
        cc: address_line(message.cc()),
        date,
        subject,
        body: crate::mail::gmail::truncate(body.trim(), MAX_BODY_CHARS),
        quoted,
        unread,
        attachments,
        attachment_items: attachment_items(&message, id),
        hidden,
        date_header: raw_header(&message, "Date"),
        message_id_header: raw_header(&message, "Message-ID"),
        references: raw_header(&message, "References"),
        reply_to: address_line(message.reply_to()),
    })
}

/// A subject with every reply and forward prefix taken off, folded so
/// "Re: Fatura" and "fatura" are one subject.
pub(super) fn bare_subject(subject: &str) -> String {
    let mut text = subject.trim().to_lowercase().replace('\u{0307}', "");
    loop {
        let stripped = ["re:", "fwd:", "fw:", "ynt:", "ilt:", "atb:"]
            .iter()
            .find_map(|prefix| text.trim_start().strip_prefix(prefix))
            .map(|rest| rest.trim().to_string());
        match stripped {
            Some(rest) => text = rest,
            None => break,
        }
    }
    text.trim().to_string()
}

/// Whether a draft in `\Drafts` belongs to this conversation: it replies to
/// the message, or it carries the same subject.
pub(super) fn belongs_to(draft: &Message<'_>, message_id: &str, subject: &str) -> bool {
    let replies = [
        raw_header(draft, "In-Reply-To"),
        raw_header(draft, "References"),
    ]
    .join(" ");
    if !message_id.is_empty() && replies.contains(message_id) {
        return true;
    }
    let bare = bare_subject(subject);
    !bare.is_empty() && bare_subject(&raw_header(draft, "Subject")) == bare
}

/// The search that finds a thread's drafts: by the message they answer, and
/// by their subject.
pub(super) fn draft_criteria(message_id: &str, subject: &str) -> Vec<String> {
    let mut criteria = Vec::new();
    if !message_id.trim().is_empty() {
        criteria.push(format!(
            "HEADER {} {}",
            quote_search("In-Reply-To"),
            quote_search(message_id.trim())
        ));
    }
    let bare = bare_subject(subject);
    if !bare.is_empty() {
        criteria.push(format!("SUBJECT {}", quote_search(&bare)));
    }
    match criteria.len() {
        2 => vec![format!("OR {} {}", criteria[0], criteria[1])],
        _ => criteria,
    }
}
