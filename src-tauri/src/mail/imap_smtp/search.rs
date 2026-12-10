use super::*;

/// One `LIST` answer: a folder's name and the attributes the server gave it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FolderEntry {
    pub name: String,
    pub attributes: Vec<String>,
}

impl FolderEntry {
    fn has(&self, attribute: &str) -> bool {
        self.attributes
            .iter()
            .any(|own| own.eq_ignore_ascii_case(attribute))
    }
}

/// The folders Irgatos writes to, by the names this server uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folders {
    pub sent: String,
    pub drafts: String,
    pub trash: String,
    pub archive: String,
}

impl Default for Folders {
    fn default() -> Self {
        Folders {
            sent: "Sent".into(),
            drafts: "Drafts".into(),
            trash: "Trash".into(),
            archive: "Archive".into(),
        }
    }
}

/// The names servers use when they do not mark a special-use folder.
pub(super) const SENT_NAMES: [&str; 5] = [
    "Sent",
    "Sent Items",
    "Sent Messages",
    "INBOX.Sent",
    "Sent Mail",
];
pub(super) const DRAFT_NAMES: [&str; 3] = ["Drafts", "INBOX.Drafts", "Draft"];
pub(super) const TRASH_NAMES: [&str; 5] = [
    "Trash",
    "Deleted",
    "Deleted Items",
    "Deleted Messages",
    "INBOX.Trash",
];
pub(super) const ARCHIVE_NAMES: [&str; 4] = ["Archive", "Archives", "INBOX.Archive", "All Mail"];

/// Which folder holds what: `\Sent` and friends when the server marks them
/// (RFC 6154), else the name people and servers use.
pub fn resolve_special_folders(entries: &[FolderEntry]) -> Folders {
    let mut folders = Folders::default();
    let mut found = [false; 4];
    let slots = ["sent", "drafts", "trash", "archive"];
    for (at, slot) in slots.iter().enumerate() {
        // A marked folder wins over any name, and an unselectable one is not
        // a folder a message can be moved into.
        if let Some(entry) = entries
            .iter()
            .find(|entry| entry.has(slot) && !entry.has("noselect"))
        {
            found[at] = true;
            set(&mut folders, at, &entry.name);
        }
    }
    let groups: [&[&str]; 4] = [&SENT_NAMES, &DRAFT_NAMES, &TRASH_NAMES, &ARCHIVE_NAMES];
    for (at, names) in groups.into_iter().enumerate() {
        if found[at] {
            continue;
        }
        let named = names.iter().find_map(|want| {
            entries
                .iter()
                .find(|entry| entry.name.eq_ignore_ascii_case(want) && !entry.has("noselect"))
                .map(|entry| entry.name.clone())
        });
        if let Some(name) = named {
            set(&mut folders, at, &name);
        }
    }
    folders
}

pub(super) fn set(folders: &mut Folders, at: usize, name: &str) {
    match at {
        0 => folders.sent = name.to_string(),
        1 => folders.drafts = name.to_string(),
        2 => folders.trash = name.to_string(),
        _ => folders.archive = name.to_string(),
    }
}

/// A query as one IMAP `UID SEARCH`: the folder it runs in and its keys.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchPlan {
    pub folder: String,
    pub criteria: Vec<String>,
}

/// The words of a query, with a quoted run kept together: `subject:"fatura
/// ödemesi"` is one token.
pub(super) fn query_tokens(query: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in query.chars() {
        if c == '"' {
            quoted = !quoted;
        } else if c.is_whitespace() && !quoted {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(c);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// The operators Irgatos understands; anything else is free text, so a mail
/// that mentions "Re: fatura" is still searched for those words.
pub(super) fn is_operator(operator: &str) -> bool {
    matches!(
        operator.to_ascii_lowercase().as_str(),
        "in" | "label" | "is" | "has" | "from" | "to" | "cc" | "bcc" | "subject"
    )
}

pub(super) fn is_key(value: &str) -> Option<&'static str> {
    match value.to_ascii_lowercase().as_str() {
        "unread" => Some("UNSEEN"),
        "read" => Some("SEEN"),
        "starred" | "flagged" => Some("FLAGGED"),
        "answered" | "replied" => Some("ANSWERED"),
        "draft" => Some("DRAFT"),
        _ => None,
    }
}

/// The folder an `in:` or `label:` names, as this server spells it. IMAP
/// searches one folder at a time, so a query that names none reads INBOX.
pub(super) fn folder_named_by(value: &str, folders: &Folders) -> String {
    match value.to_ascii_lowercase().as_str() {
        "inbox" | "all" | "anywhere" => INBOX.to_string(),
        "sent" => folders.sent.clone(),
        "drafts" | "draft" => folders.drafts.clone(),
        "trash" => folders.trash.clone(),
        "archive" => folders.archive.clone(),
        "spam" | "junk" => "Junk".to_string(),
        _ => value.to_string(),
    }
}

/// `value` as an IMAP quoted string: its own quotes and backslashes escaped
/// so it cannot end the string early, and no control characters.
pub(super) fn quote_search(value: &str) -> String {
    let cleaned: String = value.chars().filter(|c| !c.is_control()).collect();
    format!("\"{}\"", cleaned.replace('\\', "\\\\").replace('"', "\\\""))
}

pub(super) fn with_not(negated: bool, criterion: String) -> String {
    if negated {
        format!("NOT {criterion}")
    } else {
        criterion
    }
}

/// An Irgatos query (Gmail's `in:inbox is:unread` shape, plus free text) as
/// one IMAP search.
pub fn translate_query(query: &str, folders: &Folders) -> SearchPlan {
    let mut plan = SearchPlan {
        folder: INBOX.to_string(),
        criteria: Vec::new(),
    };
    let mut named = false;
    for raw in query_tokens(query) {
        let (negated, token) = match raw.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, raw.as_str()),
        };
        if let Some((operator, value)) = token.split_once(':') {
            let value = value.trim();
            if is_operator(operator) && !value.is_empty() {
                match operator.to_ascii_lowercase().as_str() {
                    // `-in:trash` says which folders Gmail covers; one folder
                    // is searched at a time here, so only the positive form
                    // picks one.
                    "in" | "label" => {
                        if !negated && !named {
                            plan.folder = folder_named_by(value, folders);
                            named = true;
                        }
                    }
                    "is" => {
                        if let Some(key) = is_key(value) {
                            plan.criteria.push(with_not(negated, key.to_string()));
                        }
                    }
                    "from" | "to" | "cc" | "bcc" | "subject" => {
                        let key = operator.to_ascii_uppercase();
                        plan.criteria
                            .push(with_not(negated, format!("{key} {}", quote_search(value))));
                    }
                    // Gmail's `has:` and unknown operators shape nothing here.
                    _ => {}
                }
                continue;
            }
        }
        if !token.trim().is_empty() {
            plan.criteria
                .push(with_not(negated, format!("TEXT {}", quote_search(token))));
        }
    }
    plan
}
