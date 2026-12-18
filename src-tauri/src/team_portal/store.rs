//! Team Portal settings and staff members, persisted with `state_file`.
//!
//! A member's access code is never stored: only `v1:<salt>:<sha256>` of its
//! canonical form. The plaintext is handed back once, by create and rotate.

use std::path::{Path, PathBuf};

use ring::rand::SecureRandom;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(super) const CONFIG_FILE: &str = "team_portal.json";
pub(super) const MEMBERS_FILE: &str = "team_portal_members.json";
pub(super) const TUNNEL_TOKEN_FILE: &str = "team_portal_tunnel.token";
pub(super) const DEFAULT_PORT: u16 = 47624;
pub(super) const DEFAULT_DAILY_LIMIT: u32 = 50;
const NAME_MAX: usize = 80;
const IRGAT_ID_MAX: usize = 128;
const ALLOWED_IRGATS_MAX: usize = 100;
/// Crockford base32: no I, L, O or U, so a code read aloud is unambiguous.
const CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// 12 characters of 5 bits each: 60 bits.
const CODE_CHARS: usize = 12;
const CODE_PREFIX: &str = "IRG";

fn default_port() -> u16 {
    DEFAULT_PORT
}

fn default_limit() -> u32 {
    DEFAULT_DAILY_LIMIT
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub public_url: String,
    #[serde(default)]
    pub auto_start_tunnel: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            public_url: String::new(),
            auto_start_tunnel: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamAccessLevel {
    #[default]
    ReadOnly,
    Standard,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamApprovalPolicy {
    #[default]
    AskBoss,
    AutoDeny,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub code_hash: String,
    #[serde(default)]
    pub code_hint: String,
    #[serde(default)]
    pub allowed_irgat_ids: Vec<String>,
    #[serde(default)]
    pub access_level: TeamAccessLevel,
    #[serde(default)]
    pub approval_policy: TeamApprovalPolicy,
    #[serde(default = "default_limit")]
    pub daily_message_limit: u32,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub revoked: bool,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub last_seen_at: Option<u64>,
    #[serde(default)]
    pub messages_today: u32,
    #[serde(default)]
    pub messages_today_date: String,
    #[serde(default)]
    pub session_ids: Vec<String>,
}

/// A member as Boss's UI and the bridge see it: everything but the hash.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberView {
    pub id: String,
    pub name: String,
    pub code_hint: String,
    pub allowed_irgat_ids: Vec<String>,
    pub access_level: TeamAccessLevel,
    pub approval_policy: TeamApprovalPolicy,
    pub daily_message_limit: u32,
    pub expires_at: Option<u64>,
    pub revoked: bool,
    pub created_at: u64,
    pub last_seen_at: Option<u64>,
    pub messages_today: u32,
    pub messages_today_date: String,
    pub session_ids: Vec<String>,
}

impl Member {
    pub fn view(&self) -> MemberView {
        MemberView {
            id: self.id.clone(),
            name: self.name.clone(),
            code_hint: self.code_hint.clone(),
            allowed_irgat_ids: self.allowed_irgat_ids.clone(),
            access_level: self.access_level,
            approval_policy: self.approval_policy,
            daily_message_limit: self.daily_message_limit,
            expires_at: self.expires_at,
            revoked: self.revoked,
            created_at: self.created_at,
            last_seen_at: self.last_seen_at,
            messages_today: self.messages_today,
            messages_today_date: self.messages_today_date.clone(),
            session_ids: self.session_ids.clone(),
        }
    }

    /// Not revoked and not past its expiry.
    pub fn active(&self, now: u64) -> bool {
        !self.revoked && self.expires_at.is_none_or(|at| now < at)
    }

    /// Today's count, zero once the date has moved on.
    pub fn used_today(&self, today: &str) -> u32 {
        if self.messages_today_date == today {
            self.messages_today
        } else {
            0
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct MembersFile {
    #[serde(default)]
    pub members: Vec<Member>,
}

/// What Boss sets for a member; create and update share it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberInput {
    pub name: String,
    #[serde(default)]
    pub allowed_irgat_ids: Vec<String>,
    #[serde(default)]
    pub access_level: TeamAccessLevel,
    #[serde(default)]
    pub approval_policy: TeamApprovalPolicy,
    #[serde(default = "default_limit")]
    pub daily_message_limit: u32,
    #[serde(default)]
    pub expires_at: Option<u64>,
}

impl MemberInput {
    /// The trimmed name and a deduplicated, bounded Irgat list.
    pub fn validated(mut self) -> Result<Self, String> {
        self.name = self.name.trim().to_string();
        let chars = self.name.chars().count();
        if chars == 0 || chars > NAME_MAX {
            return Err(format!("Name must be 1 to {NAME_MAX} characters"));
        }
        if self.name.chars().any(char::is_control) {
            return Err("Name cannot contain control characters".into());
        }
        let mut ids: Vec<String> = Vec::new();
        for id in self.allowed_irgat_ids.iter().map(|id| id.trim()) {
            if id.is_empty() || id.len() > IRGAT_ID_MAX || id.chars().any(char::is_control) {
                return Err("Invalid Irgat id".into());
            }
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_string());
            }
        }
        if ids.len() > ALLOWED_IRGATS_MAX {
            return Err(format!("At most {ALLOWED_IRGATS_MAX} Irgats per member"));
        }
        self.allowed_irgat_ids = ids;
        Ok(self)
    }

    pub fn apply(self, member: &mut Member) {
        member.name = self.name;
        member.allowed_irgat_ids = self.allowed_irgat_ids;
        member.access_level = self.access_level;
        member.approval_policy = self.approval_policy;
        member.daily_message_limit = self.daily_message_limit;
        member.expires_at = self.expires_at;
    }
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

/// The UTC date as `YYYY-MM-DD`, the day the daily quota counts against.
pub(super) fn utc_date(ms: u64) -> String {
    let date = time::OffsetDateTime::from_unix_timestamp((ms / 1000) as i64)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH)
        .date();
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

pub(super) fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .expect("the system random source failed");
    bytes
}

pub(super) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

/// Constant-time equality, so timing says nothing about how much matched.
pub(super) fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A 256-bit random token for a browser session cookie.
pub(super) fn new_session_token() -> String {
    hex(&random_bytes::<32>())
}

/// `IRG-XXXX-XXXX-XXXX`, 60 random bits.
pub fn new_code() -> String {
    let bytes = random_bytes::<CODE_CHARS>();
    let body: String = bytes
        .iter()
        .map(|b| CODE_ALPHABET[(b & 31) as usize] as char)
        .collect();
    format!(
        "{CODE_PREFIX}-{}-{}-{}",
        &body[0..4],
        &body[4..8],
        &body[8..12]
    )
}

/// The 12 code characters, however the person typed them: any case, with
/// or without dashes, spaces or the `IRG` prefix, and O/I/L read as 0/1/1.
pub(super) fn canonical_code(typed: &str) -> Option<String> {
    let mut body: String = typed
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if body.len() == CODE_CHARS + CODE_PREFIX.len() && body.starts_with(CODE_PREFIX) {
        body.drain(..CODE_PREFIX.len());
    }
    let body: String = body
        .chars()
        .map(|c| match c {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        })
        .collect();
    (body.len() == CODE_CHARS && body.bytes().all(|b| CODE_ALPHABET.contains(&b))).then_some(body)
}

fn digest(salt: &[u8], canonical: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(salt);
    hasher.update(canonical.as_bytes());
    hasher.finalize().into()
}

pub fn hash_code(code: &str) -> Result<String, String> {
    let canonical = canonical_code(code).ok_or("Invalid access code")?;
    let salt = random_bytes::<16>();
    Ok(format!(
        "v1:{}:{}",
        hex(&salt),
        hex(&digest(&salt, &canonical))
    ))
}

pub fn verify_code(code: &str, stored: &str) -> bool {
    let mut parts = stored.split(':');
    let (Some("v1"), Some(salt), Some(expected), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let (Some(salt), Some(expected), Some(canonical)) =
        (unhex(salt), unhex(expected), canonical_code(code))
    else {
        return false;
    };
    same_bytes(&digest(&salt, &canonical), &expected)
}

/// The first group only, so Boss can tell codes apart.
pub fn code_hint(code: &str) -> String {
    format!("{}…", code.chars().take(8).collect::<String>())
}

pub(super) fn valid_public_url(text: &str) -> bool {
    text.is_empty()
        || url::Url::parse(text)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.host().is_some())
}

pub(super) fn validate_config(config: &Config) -> Result<(), String> {
    if config.port == crate::web_access::PORT {
        return Err(format!(
            "Port {} belongs to Web Access; choose another",
            config.port
        ));
    }
    if config.port < 1024 {
        return Err("Choose a port from 1024 up".into());
    }
    if !valid_public_url(&config.public_url) {
        return Err("Public URL must start with http:// or https://".into());
    }
    Ok(())
}

pub(super) fn read_config(dir: &Path) -> Config {
    crate::state_file::read_json_or_recover::<Config>(&dir.join(CONFIG_FILE))
        .ok()
        .and_then(|(config, _)| config)
        .unwrap_or_default()
}

pub(super) fn write_config(dir: &Path, config: &Config) -> Result<(), String> {
    validate_config(config)?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), config, true)
}

pub(super) fn read_members(dir: &Path) -> Result<Vec<Member>, String> {
    Ok(
        crate::state_file::read_json_or_recover::<MembersFile>(&dir.join(MEMBERS_FILE))?
            .0
            .unwrap_or_default()
            .members,
    )
}

pub(super) fn write_members(dir: &Path, members: &[Member]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = MembersFile {
        members: members.to_vec(),
    };
    crate::state_file::write_json_atomic(&dir.join(MEMBERS_FILE), &file, true)
}

pub(super) fn token_path(dir: &Path) -> PathBuf {
    dir.join(TUNNEL_TOKEN_FILE)
}

pub(super) fn has_tunnel_token(dir: &Path) -> bool {
    crate::voice::read_secret(&token_path(dir)).is_ok_and(|token| token.is_some())
}
