//! Mailboxes Irgatos reads itself, over IMAP and SMTP: the account list in
//! `mail-imap.json`, the passwords in the macOS Keychain, and the
//! conversations in the mailbox itself.
//!
//! Nothing here is reachable by an agent. Listing, reading and saving a
//! draft go through `mail.rs`, which holds the access policy, and only the
//! Mail page's Send button (or the user's approval in Fleet) reaches
//! [`send_draft`]. A password never leaves this module: it is read from the
//! Keychain for exactly one connection and never written to a file, an
//! error message or a Tauri return value.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use imap::types::{Fetch, Flag};
use imap::{ClientBuilder, ConnectionMode};
use imap_proto::NameAttribute;
use lettre::address::{Address as SmtpAddress, Envelope};
use lettre::transport::smtp::authentication::Credentials as SmtpCredentials;
use lettre::{SmtpTransport, Transport};
use mail_parser::{Message, MessageParser, MimeHeaders, PartType};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::executor::Account;
use super::gmail::{
    AttachmentItem, Draft, Message as MailMessage, Thread, ThreadSummary, MAX_BODY_CHARS,
};
use super::html_text::html_text;
use super::quoted::split_quoted;
use crate::untrusted_text::{clean_text, strip_controls, HiddenPart, MAX_PARTS};

mod accounts;
mod parse;
mod search;

pub use accounts::*;
use parse::*;
pub use search::*;

const CONFIG_FILE: &str = "mail-imap.json";
/// The Keychain service every saved mailbox password lives under; each
/// account is `"<id>:imap"` and, when it has its own, `"<id>:smtp"`.
const KEYCHAIN_SERVICE: &str = "com.irgatos.desktop.mail.imap";
const IMAP_KEY: &str = "imap";
const SMTP_KEY: &str = "smtp";
/// An IMAP account's id, so it cannot be mistaken for a Gmail connection.
pub const ACCOUNT_PREFIX: &str = "imap:";
const INBOX: &str = "INBOX";
const SECURITY_TLS: &str = "tls";
const SECURITY_STARTTLS: &str = "starttls";
const DEFAULT_IMAP_PORT: u16 = 993;
const DEFAULT_SMTP_PORT: u16 = 465;
/// `valid_id` in `mail.rs` refuses a longer id, so an encoded folder has to
/// fit in this.
const MAX_ID_CHARS: usize = 128;
/// Threads one page of a mailbox holds at most.
const MAX_PAGE: usize = 100;
/// The text a list row reads for its snippet.
const SNIPPET_CHARS: usize = 160;
/// Drafts looked at in `\Drafts` for one thread.
const MAX_DRAFTS: usize = 5;
const SMTP_TIMEOUT: Duration = Duration::from_secs(30);
/// The fetch that makes one list row: who sent what, when, and the start of
/// the text. `BODY.PEEK` never marks the message read.
const ROW_QUERY: &str =
    "(UID FLAGS INTERNALDATE ENVELOPE BODY.PEEK[HEADER] BODY.PEEK[TEXT]<0.4096>)";
/// One whole message, read read-only: a thread can be read without the
/// server's `\Seen` flag appearing behind the user's back.
const MESSAGE_QUERY: &str = "(UID FLAGS INTERNALDATE BODY.PEEK[])";
const THREAD_PREFIX: &str = "imap_";
const DRAFT_PREFIX: &str = "imapd_";

/// `text` cut to at most `max` characters, with no marker.
fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => text[..at].trim_end().to_string(),
        None => text.to_string(),
    }
}

/// `text` on one line, without the invisible or direction characters a
/// sender could use to make "safe" read as "pay".
fn one_line(text: &str) -> String {
    strip_controls(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// `text` shortened for an error message: one line, and no message body.
fn short(text: &str) -> String {
    let text = one_line(text);
    match text.char_indices().nth(200) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text,
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

/// `imap_<base64url(folder)>_<uid>` (or `imapd_` for a draft): ASCII that
/// `valid_id` accepts, and the folder comes back exactly as the server
/// spelled it.
fn encode_thread_id(prefix: &str, folder: &str, uid: u32) -> Result<String, String> {
    let id = format!(
        "{prefix}{}_{uid}",
        URL_SAFE_NO_PAD.encode(folder.as_bytes())
    );
    if id.len() > MAX_ID_CHARS {
        return Err(format!(
            "The folder \"{}\" has a name too long for a mail id",
            short(folder)
        ));
    }
    Ok(id)
}

/// The folder and UID an id names, and whether it is a draft. A uid of 0 is
/// not a message, so such an id is not one either.
fn parse_thread_id(id: &str) -> Option<(String, u32, bool)> {
    let (rest, draft) = match id.strip_prefix(DRAFT_PREFIX) {
        Some(rest) => (rest, true),
        None => (id.strip_prefix(THREAD_PREFIX)?, false),
    };
    // A base64url folder may hold `_` itself, so the split is from the right.
    let (folder, uid) = rest.rsplit_once('_')?;
    let uid: u32 = uid.parse().ok()?;
    if uid == 0 {
        return None;
    }
    let folder = String::from_utf8(URL_SAFE_NO_PAD.decode(folder).ok()?).ok()?;
    if folder.is_empty() {
        return None;
    }
    Some((folder, uid, draft))
}

type Session = imap::Session<imap::Connection>;

/// Opens an IMAP session, over TLS or STARTTLS as the account asks.
fn open(config: &ImapAccountConfig, password: &str) -> Result<Session, String> {
    let mode = if config.imap_security == SECURITY_STARTTLS {
        ConnectionMode::StartTls
    } else {
        ConnectionMode::Tls
    };
    let client = ClientBuilder::new(config.imap_host.as_str(), config.imap_port)
        .mode(mode)
        .connect()
        .map_err(|error| {
            format!(
                "could not reach {}:{} ({})",
                config.imap_host,
                config.imap_port,
                short(&error.to_string())
            )
        })?;
    client
        .login(config.username.as_str(), password)
        .map_err(|_| {
            format!(
                "the IMAP server rejected the sign-in of {}",
                config.username
            )
        })
}

/// Runs one piece of work on a fresh session, and closes it afterwards even
/// when the work failed.
fn with_session<T>(
    config: &ImapAccountConfig,
    work: impl FnOnce(&mut Session) -> Result<T, String>,
) -> Result<T, String> {
    let password = read_password(&config.id, IMAP_KEY)?.ok_or_else(|| {
        format!(
            "The password for {} is not in the Keychain. Save the account again.",
            config.email
        )
    })?;
    let mut session = open(config, &password).map_err(|error| format!("IMAP: {error}"))?;
    let answer = work(&mut session);
    let _ = session.logout();
    answer
}

fn open_folder(session: &mut Session, folder: &str, read_only: bool) -> Result<(), String> {
    let opened = if read_only {
        session.examine(folder)
    } else {
        session.select(folder)
    };
    opened.map(|_| ()).map_err(|error| {
        format!(
            "The IMAP server has no {} folder: {}",
            short(folder),
            short(&error.to_string())
        )
    })
}

/// Every folder the server lists, with the attributes it gave each.
fn list_folders(session: &mut Session) -> Result<Vec<FolderEntry>, String> {
    let names = session.list(None, Some("*")).map_err(|error| {
        format!(
            "IMAP: could not list the folders: {}",
            short(&error.to_string())
        )
    })?;
    Ok(names
        .iter()
        .map(|name| FolderEntry {
            name: name.name().to_string(),
            attributes: name
                .attributes()
                .iter()
                .filter_map(attribute_of)
                .map(|attribute| attribute.to_string())
                .collect(),
        })
        .collect())
}

/// A name attribute as the word `resolve_special_folders` compares, without
/// its leading backslash.
fn attribute_of(attribute: &NameAttribute<'_>) -> Option<&'static str> {
    match attribute {
        NameAttribute::Sent => Some("sent"),
        NameAttribute::Drafts => Some("drafts"),
        NameAttribute::Trash => Some("trash"),
        NameAttribute::Archive => Some("archive"),
        NameAttribute::Junk => Some("junk"),
        NameAttribute::All => Some("all"),
        NameAttribute::Flagged => Some("flagged"),
        NameAttribute::NoSelect => Some("noselect"),
        NameAttribute::NoInferiors => Some("noinferiors"),
        NameAttribute::Marked => Some("marked"),
        NameAttribute::Unmarked => Some("unmarked"),
        _ => None,
    }
}

fn special_folders(session: &mut Session) -> Result<Folders, String> {
    Ok(resolve_special_folders(&list_folders(session)?))
}

/// The UIDs a search matches, oldest first. A search a server cannot run in
/// UTF-8 is retried without the charset rather than failing.
fn search(session: &mut Session, criteria: &[String]) -> Result<Vec<u32>, String> {
    let query = match criteria.join(" ").trim() {
        "" => "ALL".to_string(),
        query => query.to_string(),
    };
    let found = if query.is_ascii() {
        session.uid_search(&query)
    } else {
        match session.uid_search(format!("CHARSET UTF-8 {query}")) {
            Ok(found) => Ok(found),
            Err(_) => session.uid_search(&query),
        }
    };
    let mut uids: Vec<u32> = found
        .map_err(|error| {
            format!(
                "The IMAP server did not search: {}",
                short(&error.to_string())
            )
        })?
        .into_iter()
        .collect();
    uids.sort_unstable();
    Ok(uids)
}

/// A draft from its raw bytes: the `imapd_` id the Mail page saves back
/// through, and the text the user typed.
fn draft_of(
    raw: &[u8],
    folder: &str,
    uid: u32,
    thread_id: &str,
    date: i64,
) -> Result<Draft, String> {
    let message = MessageParser::default()
        .parse(raw)
        .ok_or("This draft could not be read")?;
    Ok(Draft {
        id: encode_thread_id(DRAFT_PREFIX, folder, uid)?,
        to: address_line(message.to()),
        body: super::gmail::truncate(&draft_text(&message), MAX_BODY_CHARS),
        updated: date,
        cc: address_line(message.cc()),
        bcc: address_line(message.bcc()),
        subject: one_line(message.subject().unwrap_or_default()),
        thread_id: thread_id.to_string(),
    })
}

/// One message read on its own: its bytes, when it arrived and whether it
/// was already read.
struct Fetched {
    raw: Vec<u8>,
    date: i64,
    unread: bool,
}

/// A message's whole bytes, read with `EXAMINE` and `BODY.PEEK[]` so reading
/// it never sets `\Seen`.
fn fetch_message(session: &mut Session, folder: &str, uid: u32) -> Result<Fetched, String> {
    open_folder(session, folder, true)?;
    let fetched = session
        .uid_fetch(uid.to_string(), MESSAGE_QUERY)
        .map_err(|error| {
            format!(
                "The IMAP server did not answer: {}",
                short(&error.to_string())
            )
        })?;
    let Some(fetch) = fetched.iter().next() else {
        return Err("This mail is no longer in the mailbox".into());
    };
    Ok(Fetched {
        raw: fetch.body().unwrap_or_default().to_vec(),
        date: fetch_date(fetch),
        unread: is_unread(fetch.flags()),
    })
}

fn matching_drafts(
    session: &mut Session,
    folders: &Folders,
    message_id: &str,
    subject: &str,
    thread_id: &str,
) -> Result<Vec<Draft>, String> {
    let criteria = draft_criteria(message_id, subject);
    if criteria.is_empty() {
        return Ok(Vec::new());
    }
    open_folder(session, &folders.drafts, true)?;
    let mut drafts = Vec::new();
    for uid in search(session, &criteria)?
        .into_iter()
        .rev()
        .take(MAX_DRAFTS)
    {
        let fetched = fetch_message(session, &folders.drafts, uid)?;
        let Some(draft) = MessageParser::default().parse(&fetched.raw) else {
            continue;
        };
        if !belongs_to(&draft, message_id, subject) {
            continue;
        }
        drafts.push(draft_of(
            &fetched.raw,
            &folders.drafts,
            uid,
            thread_id,
            fetched.date,
        )?);
    }
    drafts.sort_by_key(|draft| draft.updated);
    Ok(drafts)
}

/// One account's page in the shape `mail.rs` merges.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Page {
    pub threads: Vec<ThreadSummary>,
    pub next: Option<String>,
}

/// One newest-first page of a mailbox, with a UID cursor for the next one.
pub fn list(
    config: &ImapAccountConfig,
    query: &str,
    max: usize,
    page_token: Option<&str>,
) -> Result<Page, String> {
    let max = max.clamp(1, MAX_PAGE);
    let before = match page_token.map(str::trim).filter(|token| !token.is_empty()) {
        Some(token) => Some(
            token
                .parse::<u32>()
                .map_err(|_| "Invalid page token".to_string())?,
        ),
        None => None,
    };
    with_session(config, |session| {
        let folders = special_folders(session)?;
        let plan = translate_query(query, &folders);
        open_folder(session, &plan.folder, true)?;
        let mut uids: Vec<u32> = search(session, &plan.criteria)?
            .into_iter()
            .rev()
            .filter(|uid| before.is_none_or(|cursor| *uid < cursor))
            .collect();
        let more = uids.len() > max;
        uids.truncate(max);
        let next = if more {
            uids.last().map(u32::to_string)
        } else {
            None
        };
        Ok(Page {
            threads: rows(session, &uids, &plan.folder)?,
            next,
        })
    })
}

fn rows(session: &mut Session, uids: &[u32], folder: &str) -> Result<Vec<ThreadSummary>, String> {
    if uids.is_empty() {
        return Ok(Vec::new());
    }
    let in_inbox = folder.eq_ignore_ascii_case(INBOX);
    let fetched = session
        .uid_fetch(sequence(uids), ROW_QUERY)
        .map_err(|error| {
            format!(
                "The IMAP server did not answer: {}",
                short(&error.to_string())
            )
        })?;
    let mut rows = Vec::with_capacity(fetched.len());
    for fetch in fetched.iter() {
        let Some(uid) = fetch.uid else {
            continue;
        };
        let (subject, from, snippet) = summarize(fetch);
        rows.push(ThreadSummary {
            id: encode_thread_id(THREAD_PREFIX, folder, uid)?,
            subject: if subject.is_empty() {
                "(no subject)".into()
            } else {
                subject
            },
            from,
            snippet,
            date: fetch_date(fetch),
            unread: is_unread(fetch.flags()),
            in_inbox,
            message_count: 1,
        });
    }
    Ok(rows)
}

/// The user's own folders, without the ones a server reserves.
pub fn labels(config: &ImapAccountConfig) -> Result<Vec<String>, String> {
    with_session(config, |session| {
        let entries = list_folders(session)?;
        let folders = resolve_special_folders(&entries);
        Ok(entries
            .iter()
            .filter(|entry| !is_system_folder(entry, &folders))
            .map(|entry| entry.name.clone())
            .collect())
    })
}

fn is_system_folder(entry: &FolderEntry, folders: &Folders) -> bool {
    const RESERVED: [&str; 10] = [
        "noselect",
        "noinferiors",
        "sent",
        "drafts",
        "trash",
        "junk",
        "all",
        "archive",
        "flagged",
        "marked",
    ];
    if entry
        .attributes
        .iter()
        .any(|attribute| RESERVED.contains(&attribute.as_str()))
    {
        return true;
    }
    let name = entry.name.trim();
    if name.eq_ignore_ascii_case(INBOX) {
        return true;
    }
    let named = [
        folders.sent.as_str(),
        folders.drafts.as_str(),
        folders.trash.as_str(),
        folders.archive.as_str(),
    ];
    if named.iter().any(|folder| name.eq_ignore_ascii_case(folder)) {
        return true;
    }
    // A server that nests its folders says `INBOX.Junk` rather than `Junk`.
    let last = name.rsplit(['.', '/']).next().unwrap_or(name);
    [
        "sent",
        "sent items",
        "sent messages",
        "sent mail",
        "drafts",
        "draft",
        "trash",
        "deleted",
        "deleted items",
        "deleted messages",
        "junk",
        "spam",
        "archive",
        "archives",
        "all mail",
    ]
    .iter()
    .any(|system| last.eq_ignore_ascii_case(system))
}

/// One thread as the Mail page reads it. An `imapd_` id opens the draft
/// itself: a mail being written has no message of its own yet.
pub fn read(config: &ImapAccountConfig, thread_id: &str) -> Result<Thread, String> {
    let Some((folder, uid, draft)) = parse_thread_id(thread_id) else {
        return Err("Invalid mail id".into());
    };
    with_session(config, |session| {
        let folders = special_folders(session)?;
        let fetched = fetch_message(session, &folder, uid)?;
        if fetched.raw.is_empty() {
            return Err("This mail is no longer in the mailbox".into());
        }
        if draft {
            let draft = draft_of(&fetched.raw, &folder, uid, thread_id, fetched.date)?;
            return Ok(Thread {
                id: thread_id.to_string(),
                subject: if draft.subject.is_empty() {
                    "(no subject)".into()
                } else {
                    draft.subject.clone()
                },
                unread: false,
                in_inbox: false,
                messages: Vec::new(),
                drafts: vec![draft],
                me: config.email.clone(),
            });
        }
        let message = message_of(&fetched.raw, thread_id, fetched.date, fetched.unread)
            .ok_or("This mail could not be read")?;
        let subject = message.subject.clone();
        let drafts = matching_drafts(
            session,
            &folders,
            &message.message_id_header,
            &subject,
            thread_id,
        )?;
        Ok(Thread {
            id: thread_id.to_string(),
            subject: if subject.trim().is_empty() {
                "(no subject)".into()
            } else {
                subject
            },
            unread: fetched.unread,
            in_inbox: folder.eq_ignore_ascii_case(INBOX),
            messages: vec![message],
            drafts,
            me: config.email.clone(),
        })
    })
}

/// Marks one message `\Deleted`, then expunges just it when the server can
/// (`UIDPLUS`), so no other flagged mail disappears with it.
fn delete_uid(session: &mut Session, folder: &str, uid: u32) -> Result<(), String> {
    open_folder(session, folder, false)?;
    session
        .uid_store(uid.to_string(), "+FLAGS (\\Deleted)")
        .map_err(|error| {
            format!(
                "The IMAP server could not delete this mail: {}",
                short(&error.to_string())
            )
        })?;
    if session.uid_expunge(uid.to_string()).is_err() {
        session.expunge().map_err(|error| {
            format!(
                "The IMAP server could not expunge this mail: {}",
                short(&error.to_string())
            )
        })?;
    }
    Ok(())
}

/// Adds `raw` to `folder` and answers the UID it got.
fn append(
    session: &mut Session,
    folder: &str,
    raw: &[u8],
    flags: &[Flag<'_>],
) -> Result<u32, String> {
    // The message about to be appended takes the UID the server names next.
    let expected = session
        .status(folder, "(UIDNEXT)")
        .ok()
        .and_then(|mailbox| mailbox.uid_next);
    session
        .append(folder, raw)
        .flags(flags.iter().cloned())
        .finish()
        .map_err(|error| {
            format!(
                "The IMAP server could not save to {}: {}",
                short(folder),
                short(&error.to_string())
            )
        })?;
    if let Some(uid) = expected {
        if open_folder(session, folder, true).is_ok()
            && session
                .uid_fetch(uid.to_string(), "(UID)")
                .is_ok_and(|fetched| !fetched.is_empty())
        {
            return Ok(uid);
        }
    }
    // A server that did not name the next UID: the message just saved carries
    // the highest one in the folder.
    open_folder(session, folder, true)?;
    search(session, &["ALL".to_string()])?
        .pop()
        .ok_or_else(|| format!("The IMAP server did not list the mail saved in {folder}"))
}

/// Saves `mime` in `\Drafts`, marked as a draft and read, and answers it in
/// the Mail page's own shape. Editing a draft deletes the one it replaces.
pub fn save_draft(
    config: &ImapAccountConfig,
    thread_id: Option<&str>,
    draft_id: Option<&str>,
    mime: &str,
) -> Result<Draft, String> {
    if mime.trim().is_empty() {
        return Err("The draft is empty".into());
    }
    with_session(config, |session| {
        let folders = special_folders(session)?;
        if let Some(draft_id) = draft_id {
            let Some((folder, uid, _)) = parse_thread_id(draft_id) else {
                return Err("Invalid draft id".into());
            };
            delete_uid(session, &folder, uid)?;
        }
        let uid = append(
            session,
            &folders.drafts,
            mime.as_bytes(),
            &[Flag::Draft, Flag::Seen],
        )?;
        let id = encode_thread_id(DRAFT_PREFIX, &folders.drafts, uid)?;
        let thread_id = thread_id.unwrap_or(&id).to_string();
        draft_of(
            mime.as_bytes(),
            &folders.drafts,
            uid,
            &thread_id,
            now_millis(),
        )
    })
}

/// Throws one draft away, unsent, and nothing else.
pub fn delete_draft(config: &ImapAccountConfig, draft_id: &str) -> Result<(), String> {
    let Some((folder, uid, _)) = parse_thread_id(draft_id) else {
        return Err("Invalid draft id".into());
    };
    with_session(config, |session| delete_uid(session, &folder, uid))
}

fn smtp_transport(config: &ImapAccountConfig, password: &str) -> Result<SmtpTransport, String> {
    let builder = if config.smtp_security == SECURITY_STARTTLS {
        SmtpTransport::starttls_relay(&config.smtp_host)
    } else {
        SmtpTransport::relay(&config.smtp_host)
    }
    .map_err(|error| {
        format!(
            "SMTP: could not prepare a connection to {}: {}",
            config.smtp_host,
            short(&error.to_string())
        )
    })?;
    Ok(builder
        .port(config.smtp_port)
        .credentials(SmtpCredentials::new(
            config.smtp_username.clone(),
            password.to_string(),
        ))
        .timeout(Some(SMTP_TIMEOUT))
        .build())
}

/// The addresses a message goes to: every To, Cc and Bcc it carries.
fn recipients(message: &Message<'_>) -> Result<Vec<SmtpAddress>, String> {
    let mut addresses: Vec<SmtpAddress> = Vec::new();
    for header in [message.to(), message.cc(), message.bcc()]
        .into_iter()
        .flatten()
    {
        for address in header.iter() {
            let parsed = address
                .address()
                .and_then(|email| email.trim().parse::<SmtpAddress>().ok());
            if let Some(parsed) = parsed {
                addresses.push(parsed);
            }
        }
    }
    if addresses.is_empty() {
        return Err("This draft has no one to send to".into());
    }
    Ok(addresses)
}

/// Sends one draft and keeps the mailbox tidy: the sent copy lands in
/// `\Sent`, and the draft is deleted only once the SMTP server took it.
/// Only the Mail page's Send button and Fleet's approval reach this.
pub fn send_draft(config: &ImapAccountConfig, draft_id: &str) -> Result<(), String> {
    let Some((folder, uid, _)) = parse_thread_id(draft_id) else {
        return Err("Invalid draft id".into());
    };
    let imap = read_password(&config.id, IMAP_KEY)?.ok_or_else(|| {
        format!(
            "The password for {} is not in the Keychain. Save the account again.",
            config.email
        )
    })?;
    let password = smtp_password(&config.id, &imap)?;
    with_session(config, |session| {
        let folders = special_folders(session)?;
        let fetched = fetch_message(session, &folder, uid)?;
        if fetched.raw.is_empty() {
            return Err("This draft is no longer in the mailbox".into());
        }
        let message = MessageParser::default()
            .parse(&fetched.raw)
            .ok_or("This draft could not be read")?;
        let to = recipients(&message)?;
        let from = message
            .from()
            .and_then(|address| address.first())
            .and_then(|address| address.address())
            .and_then(|address| address.trim().parse::<SmtpAddress>().ok())
            .or_else(|| config.email.parse::<SmtpAddress>().ok());
        let envelope =
            Envelope::new(from, to).map_err(|_| "This draft has no one to send to".to_string())?;
        smtp_transport(config, &password)?
            .send_raw(&envelope, &fetched.raw)
            .map_err(|error| format!("SMTP: {}", short(&error.to_string())))?;
        // Sent: a copy stays in \Sent, and only then does the draft go.
        append(session, &folders.sent, &fetched.raw, &[Flag::Seen])?;
        delete_uid(session, &folder, uid)
    })
}

/// `read`, `unread`, `archive`, `trash` or `untrash` on one message. Nothing
/// deletes permanently: `trash` moves the mail to the server's Trash.
pub fn modify(config: &ImapAccountConfig, thread_id: &str, action: &str) -> Result<(), String> {
    let Some((folder, uid, _)) = parse_thread_id(thread_id) else {
        return Err("Invalid mail id".into());
    };
    with_session(config, |session| {
        let folders = special_folders(session)?;
        match action {
            "read" | "unread" => {
                let store = if action == "read" {
                    "+FLAGS (\\Seen)"
                } else {
                    "-FLAGS (\\Seen)"
                };
                open_folder(session, &folder, false)?;
                session.uid_store(uid.to_string(), store).map_err(|error| {
                    format!(
                        "The IMAP server could not change this mail: {}",
                        short(&error.to_string())
                    )
                })?;
                Ok(())
            }
            "archive" | "trash" | "untrash" => {
                let target = match action {
                    "archive" => folders.archive.clone(),
                    "trash" => folders.trash.clone(),
                    _ => INBOX.to_string(),
                };
                if target.eq_ignore_ascii_case(&folder) {
                    return Ok(());
                }
                open_folder(session, &folder, false)?;
                session
                    .uid_copy(uid.to_string(), &target)
                    .map_err(|error| {
                        format!(
                            "The IMAP server could not move this mail to {}: {}",
                            short(&target),
                            short(&error.to_string())
                        )
                    })?;
                delete_uid(session, &folder, uid)
            }
            _ => Err("Unknown mail action".into()),
        }
    })
}

/// `name` as one path segment: no directory part, no control characters and
/// no leading dot, so a download cannot land outside the folder it is for.
fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '\0' | ':'))
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim();
    let name: String = cleaned.chars().take(120).collect();
    if name.trim().is_empty() {
        "attachment".to_string()
    } else {
        name
    }
}

/// `dir/name`, with `-2`, `-3`… before the extension until it names a file
/// that does not exist yet.
fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() && !extension.is_empty() => {
            (stem, format!(".{extension}"))
        }
        _ => (name, String::new()),
    };
    let mut path = dir.join(name);
    let mut n = 2;
    while path.exists() && n <= 500 {
        path = dir.join(format!("{stem}-{n}{extension}"));
        n += 1;
    }
    if path.exists() {
        let stamp = now_millis();
        path = dir.join(format!("{stem}-{stamp}{extension}"));
    }
    path
}

/// One attachment of a message: its name, its type and its bytes.
struct AttachmentPart {
    filename: String,
    mime_type: String,
    data: Vec<u8>,
}

fn attachment_part(raw: &[u8], index: usize) -> Option<AttachmentPart> {
    let message = MessageParser::default().parse(raw)?;
    let part = message.attachments().nth(index)?;
    Some(AttachmentPart {
        filename: one_line(part.attachment_name().unwrap_or_default()),
        mime_type: content_type_of(part),
        data: part.contents().to_vec(),
    })
}

/// The extension a file gets when the server sent no name: the types people
/// open from a mail, so a saved attachment still opens in the right app.
fn extension_of(mime_type: &str) -> &'static str {
    match mime_type.split(';').next().unwrap_or_default().trim() {
        "application/pdf" => "pdf",
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/heic" => "heic",
        "text/plain" => "txt",
        "text/csv" => "csv",
        "text/html" => "html",
        "application/zip" => "zip",
        _ => "",
    }
}

/// Saves one attachment of a message into `dir` and answers the file's path.
/// The name is one path segment and an existing file is never overwritten.
pub fn download_attachment(
    config: &ImapAccountConfig,
    message_id: &str,
    attachment_id: &str,
    filename: &str,
    dir: &Path,
) -> Result<String, String> {
    let Some((folder, uid, _)) = parse_thread_id(message_id) else {
        return Err("Invalid mail id".into());
    };
    let index: usize = attachment_id
        .trim()
        .parse()
        .map_err(|_| "Invalid attachment id".to_string())?;
    let raw = with_session(config, |session| {
        Ok(fetch_message(session, &folder, uid)?.raw)
    })?;
    let part = attachment_part(&raw, index).ok_or("This mail has no such attachment")?;
    let name = match part.filename.trim() {
        "" => filename,
        name => name,
    };
    let mut name = safe_filename(name);
    // A part the server named nothing saves with no extension; its type is
    // the only thing left that says what it is.
    if !name
        .rsplit_once('.')
        .is_some_and(|(_, extension)| !extension.is_empty())
    {
        match extension_of(&part.mime_type) {
            "" => {}
            extension => name = format!("{name}.{extension}"),
        }
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let path = unique_path(dir, &name);
    std::fs::write(&path, &part.data).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// How much unread mail a mailbox holds, without opening it.
pub fn unread_count(config: &ImapAccountConfig) -> Result<u32, String> {
    with_session(config, |session| {
        let mailbox = session.status(INBOX, "(UNSEEN)").map_err(|error| {
            format!(
                "The IMAP server did not answer: {}",
                short(&error.to_string())
            )
        })?;
        Ok(mailbox.unseen.unwrap_or_default())
    })
}

/// Tries the whole account: an IMAP sign-in and folder list, then an SMTP
/// sign-in, so a mailbox that can read but not send is fixed before it is
/// saved. A failure says which of the two halves it was.
pub fn test_connection(input: &ImapAccountInput) -> Result<TestResult, String> {
    let config = normalize(input)?;
    // A password left out of the form is the one already in the Keychain, so
    // editing a label does not ask for it again.
    let saved = |kind: &str| read_password(&config.id, kind).ok().flatten();
    let imap = match given_password(input.password.as_deref()) {
        Some(password) => password,
        None => saved(IMAP_KEY).ok_or("Enter the IMAP password to test this account")?,
    };
    let smtp = match given_password(input.smtp_password.as_deref()) {
        Some(password) => password,
        None => match saved(SMTP_KEY) {
            Some(password) => password,
            None => imap.clone(),
        },
    };
    let mut session = open(&config, &imap).map_err(|error| format!("IMAP: {error}"))?;
    let counted = list_folders(&mut session)
        .map(|entries| entries.len())
        .map_err(|error| format!("IMAP: {error}"));
    let _ = session.logout();
    let folders = counted?;
    smtp_transport(&config, &smtp)?
        .test_connection()
        .map_err(|error| format!("SMTP: {}", short(&error.to_string())))?;
    Ok(TestResult {
        ok: true,
        folders,
        message: format!(
            "{folders} folders, and {} can send through {}",
            config.email, config.smtp_host
        ),
    })
}

#[cfg(test)]
mod tests;
