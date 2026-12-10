use super::*;

/// Serializes read-modify-write of the account file.
pub(super) static CONFIG: Mutex<()> = Mutex::new(());

/// One saved mailbox, as stored: no password, ever.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ImapAccountConfig {
    pub id: String,
    pub label: String,
    pub email: String,
    pub username: String,
    pub imap_host: String,
    pub imap_port: u16,
    /// "tls" (IMAPS, usually 993) or "starttls" (usually 143).
    pub imap_security: String,
    pub smtp_host: String,
    pub smtp_port: u16,
    /// "tls" (SMTPS, usually 465) or "starttls" (usually 587).
    pub smtp_security: String,
    pub smtp_username: String,
}

/// A mailbox as the Mail page sees it: the same fields without the
/// password, plus whether one is in the Keychain.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImapAccountView {
    pub id: String,
    pub label: String,
    pub email: String,
    pub username: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_security: String,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_security: String,
    pub smtp_username: String,
    pub has_password: bool,
}

/// What the Mail page sends when it saves or tests a mailbox. The password
/// is optional: one left out keeps the one already in the Keychain.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImapAccountInput {
    pub id: Option<String>,
    pub label: String,
    pub email: String,
    pub username: String,
    pub imap_host: String,
    pub imap_port: Option<u16>,
    pub imap_security: String,
    pub smtp_host: String,
    pub smtp_port: Option<u16>,
    pub smtp_security: String,
    pub smtp_username: String,
    pub password: Option<String>,
    pub smtp_password: Option<String>,
}

/// What a connection test found.
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    /// Folders the IMAP side listed.
    pub folders: usize,
    pub message: String,
}

pub(super) fn config_path(dir: &Path) -> PathBuf {
    dir.join(CONFIG_FILE)
}

/// The saved mailboxes. A file that cannot be read is an error, never an
/// empty list: writing that back would forget every account.
pub fn load(dir: &Path) -> Result<Vec<ImapAccountConfig>, String> {
    let path = config_path(dir);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    };
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&raw).map_err(|error| format!("{}: {error}", path.display()))
}

/// Writes the list atomically, sorted so the file does not depend on the
/// order accounts were added in.
pub(super) fn store(dir: &Path, accounts: &mut Vec<ImapAccountConfig>) -> Result<(), String> {
    accounts.sort_by_cached_key(|account| account.id.to_lowercase());
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&config_path(dir), accounts, true)
}

/// Every saved mailbox with whether its password is in the Keychain.
pub fn views(accounts: &[ImapAccountConfig]) -> Vec<ImapAccountView> {
    accounts.iter().map(view).collect()
}

pub(super) fn view(config: &ImapAccountConfig) -> ImapAccountView {
    ImapAccountView {
        id: config.id.clone(),
        label: config.label.clone(),
        email: config.email.clone(),
        username: config.username.clone(),
        imap_host: config.imap_host.clone(),
        imap_port: config.imap_port,
        imap_security: config.imap_security.clone(),
        smtp_host: config.smtp_host.clone(),
        smtp_port: config.smtp_port,
        smtp_security: config.smtp_security.clone(),
        smtp_username: config.smtp_username.clone(),
        has_password: has_password(&config.id),
    }
}

/// The mailbox as a connected account, so the Mail page and every `mail.*`
/// action treat it exactly like a Gmail one.
pub fn account(config: &ImapAccountConfig) -> Account {
    Account {
        id: config.id.clone(),
        email: config.email.clone(),
        provider: "imap".into(),
    }
}

/// Whether `id` names a mailbox Irgatos reads over IMAP.
pub fn is_imap_id(id: &str) -> bool {
    id.trim().to_ascii_lowercase().starts_with(ACCOUNT_PREFIX)
}

pub(super) fn key(id: &str, kind: &str) -> String {
    format!("{id}:{kind}")
}

pub(super) fn entry(id: &str, kind: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, &key(id, kind))
        .map_err(|_| "Could not reach the Keychain".to_string())
}

pub(super) fn read_password(id: &str, kind: &str) -> Result<Option<Zeroizing<String>>, String> {
    match entry(id, kind)?.get_password() {
        Ok(password) => Ok(Some(Zeroizing::new(password))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("Could not read the saved password from the Keychain".into()),
    }
}

pub(super) fn write_password(id: &str, kind: &str, password: &str) -> Result<(), String> {
    entry(id, kind)?
        .set_password(password)
        .map_err(|_| "Could not save the password in the Keychain".to_string())
}

/// Removes one saved password; not having one is not an error.
pub(super) fn delete_password(id: &str, kind: &str) -> Result<(), String> {
    match entry(id, kind)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("Could not remove the saved password from the Keychain".into()),
    }
}

pub(super) fn has_password(id: &str) -> bool {
    read_password(id, IMAP_KEY).ok().flatten().is_some()
}

/// The SMTP password of a mailbox: its own when it has one, else the IMAP
/// one, which is what most servers ask for.
pub(super) fn smtp_password(
    id: &str,
    imap: &Zeroizing<String>,
) -> Result<Zeroizing<String>, String> {
    Ok(read_password(id, SMTP_KEY)?.unwrap_or_else(|| imap.clone()))
}

pub(super) fn given_password(password: Option<&str>) -> Option<Zeroizing<String>> {
    password
        .map(str::trim)
        .filter(|password| !password.is_empty())
        .map(|password| Zeroizing::new(password.to_string()))
}

/// Saves one mailbox: a new one, or the one `id` names. A password left out
/// keeps the one already saved, so editing a label does not ask for it
/// again.
pub fn save(dir: &Path, input: &ImapAccountInput) -> Result<Vec<ImapAccountConfig>, String> {
    let config = normalize(input)?;
    let _guard = CONFIG.lock().map_err(|_| "Mail accounts are unavailable")?;
    let mut accounts = load(dir)?;
    match accounts
        .iter()
        .position(|account| account.id.eq_ignore_ascii_case(&config.id))
    {
        Some(at) => accounts[at] = config.clone(),
        None => accounts.push(config.clone()),
    }
    store(dir, &mut accounts)?;
    if let Some(password) = given_password(input.password.as_deref()) {
        write_password(&config.id, IMAP_KEY, &password)?;
    }
    match input.smtp_password.as_deref().map(str::trim) {
        // An empty SMTP password is how the page says "use the IMAP one".
        Some("") => delete_password(&config.id, SMTP_KEY)?,
        Some(password) => write_password(&config.id, SMTP_KEY, password)?,
        None => {}
    }
    Ok(accounts)
}

/// Forgets one mailbox and its passwords, in that order: a Keychain entry
/// left behind is better than an account with no password.
pub fn remove(dir: &Path, id: &str) -> Result<Vec<ImapAccountConfig>, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("An IMAP account needs an id".into());
    }
    let _guard = CONFIG.lock().map_err(|_| "Mail accounts are unavailable")?;
    let mut accounts = load(dir)?;
    let removed: Vec<String> = accounts
        .iter()
        .filter(|account| {
            account.id.eq_ignore_ascii_case(id) || account.email.eq_ignore_ascii_case(id)
        })
        .map(|account| account.id.clone())
        .collect();
    if removed.is_empty() {
        return Ok(accounts);
    }
    accounts.retain(|account| !removed.contains(&account.id));
    store(dir, &mut accounts)?;
    for id in removed {
        delete_password(&id, IMAP_KEY)?;
        delete_password(&id, SMTP_KEY)?;
    }
    Ok(accounts)
}

/// A value Irgatos is willing to put in an IMAP or SMTP command: a line
/// break there would let it add a command of its own.
pub(super) fn check_line(value: &str, what: &str) -> Result<(), String> {
    if value.chars().any(char::is_control) {
        return Err(format!("{what} cannot contain line breaks"));
    }
    Ok(())
}

pub(super) fn check_host(value: &str, what: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{what} is empty"));
    }
    if value.chars().any(char::is_control) {
        return Err(format!("{what} cannot contain line breaks"));
    }
    if value.chars().any(char::is_whitespace) {
        return Err(format!("{what} cannot contain spaces"));
    }
    Ok(())
}

pub(super) fn security_of(value: &str, what: &str) -> Result<String, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "" | SECURITY_TLS => Ok(SECURITY_TLS.to_string()),
        SECURITY_STARTTLS => Ok(SECURITY_STARTTLS.to_string()),
        other => Err(format!(
            "{what} is \"tls\" or \"starttls\", not \"{}\"",
            short(other)
        )),
    }
}

pub(super) fn port_of(port: Option<u16>, default: u16, what: &str) -> Result<u16, String> {
    match port.unwrap_or(default) {
        0 => Err(format!("The {what} port must be between 1 and 65535")),
        port => Ok(port),
    }
}

pub(super) fn clean_id(given: Option<&str>, email: &str) -> Result<String, String> {
    if let Some(given) = given.map(str::trim).filter(|id| !id.is_empty()) {
        check_line(given, "The account id")?;
        if given.len() <= 200 && given.starts_with(ACCOUNT_PREFIX) {
            return Ok(given.to_string());
        }
        return Err("An IMAP account id starts with imap:".into());
    }
    Ok(format!("{ACCOUNT_PREFIX}{}", email.to_ascii_lowercase()))
}

/// `input` as a mailbox that can be saved and connected with: every default
/// filled in, and nothing that would corrupt an IMAP or SMTP command.
pub fn normalize(input: &ImapAccountInput) -> Result<ImapAccountConfig, String> {
    let email = input.email.trim().to_string();
    if email.is_empty() {
        return Err("An IMAP account needs an email address".into());
    }
    check_line(&email, "The email address")?;
    let (name, host) = match email.split_once('@') {
        Some((name, host)) => (name, host),
        None => return Err("The email address needs an @, such as support@serverhop.net".into()),
    };
    if name.is_empty()
        || host.is_empty()
        || host.contains('@')
        || email.contains(char::is_whitespace)
    {
        return Err("Enter a full email address, such as support@serverhop.net".into());
    }
    let imap_host = input.imap_host.trim().to_string();
    check_host(&imap_host, "The IMAP server")?;
    let smtp_host = input.smtp_host.trim().to_string();
    check_host(&smtp_host, "The SMTP server")?;
    let username = match input.username.trim() {
        "" => email.clone(),
        username => username.to_string(),
    };
    check_line(&username, "The IMAP username")?;
    let smtp_username = match input.smtp_username.trim() {
        "" => username.clone(),
        smtp_username => smtp_username.to_string(),
    };
    check_line(&smtp_username, "The SMTP username")?;
    let label = match input.label.trim() {
        "" => email.clone(),
        label => label.to_string(),
    };
    Ok(ImapAccountConfig {
        id: clean_id(input.id.as_deref(), &email)?,
        label: clip(&label, 120),
        email,
        username,
        imap_host,
        imap_port: port_of(input.imap_port, DEFAULT_IMAP_PORT, "IMAP")?,
        imap_security: security_of(&input.imap_security, "IMAP security")?,
        smtp_host,
        smtp_port: port_of(input.smtp_port, DEFAULT_SMTP_PORT, "SMTP")?,
        smtp_security: security_of(&input.smtp_security, "SMTP security")?,
        smtp_username,
    })
}
