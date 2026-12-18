//! The portal's core, free of Tauri so it can be tested on its own: staff
//! members, signed-in browser sessions, login rate limits, daily quotas and
//! each member's event streams.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};

use super::limiter::Limiter;
#[cfg(test)]
pub(super) use super::limiter::{subnet, FAILURE_WINDOW_MS, MAX_FAILURES, MAX_SUBNET_FAILURES};
use super::store::{self, Member, MemberInput, MemberView};

/// Signed-in browsers kept at once; the oldest goes first.
const MAX_SESSIONS: usize = 1000;
/// Signed-in browsers per member; a new login past this ends their oldest.
pub(super) const MAX_MEMBER_SESSIONS: usize = 5;
/// Chats a member owns; past it the oldest drop out of their list.
pub(super) const MAX_MEMBER_CHATS: usize = 500;
/// A session unused this long ends.
pub(super) const SESSION_IDLE_MS: u64 = 12 * 60 * 60 * 1000;
/// A session ends this long after login, however busy.
pub(super) const SESSION_MAX_MS: u64 = 7 * 24 * 60 * 60 * 1000;

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Debug)]
pub(super) struct MemberSession {
    pub member_id: String,
    pub created_at: u64,
    pub last_used: u64,
}

impl MemberSession {
    fn live(&self, now: u64) -> bool {
        now.saturating_sub(self.last_used) < SESSION_IDLE_MS
            && now.saturating_sub(self.created_at) < SESSION_MAX_MS
    }
}

/// Why a request was refused, as an HTTP status and a short message.
#[derive(Debug, PartialEq)]
pub(super) struct Refusal {
    pub status: u16,
    pub error: String,
    pub retry_after: Option<u64>,
}

impl Refusal {
    pub fn new(status: u16, error: impl Into<String>) -> Self {
        Self {
            status,
            error: error.into(),
            retry_after: None,
        }
    }
}

/// A stream's id, its member and its channel.
type Client = (u64, String, mpsc::Sender<Arc<str>>);

/// Open event streams, each tied to the member that opened it.
#[derive(Default)]
pub(super) struct Events {
    clients: Mutex<Vec<Client>>,
    next: AtomicU64,
}

pub(super) struct Subscription<'a> {
    events: &'a Events,
    id: u64,
    pub rx: mpsc::Receiver<Arc<str>>,
}

impl Drop for Subscription<'_> {
    fn drop(&mut self) {
        lock(&self.events.clients).retain(|(id, _, _)| *id != self.id);
    }
}

impl Events {
    pub fn subscribe(&self, member_id: &str) -> Subscription<'_> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        lock(&self.clients).push((id, member_id.to_string(), tx));
        Subscription {
            events: self,
            id,
            rx,
        }
    }

    /// Sends `message` only to the streams of `member_ids`; how many got it.
    pub fn notify(&self, member_ids: &[String], message: &str) -> usize {
        let message: Arc<str> = message.into();
        let mut sent = 0;
        lock(&self.clients).retain(|(_, member, tx)| {
            if !member_ids.contains(member) {
                return true;
            }
            let alive = tx.send(Arc::clone(&message)).is_ok();
            sent += usize::from(alive);
            alive
        });
        sent
    }

    /// Ends a member's streams: their channel closes and the stream returns.
    pub fn close_member(&self, member_id: &str) {
        lock(&self.clients).retain(|(_, member, _)| member != member_id);
    }

    pub fn open(&self) -> usize {
        lock(&self.clients).len()
    }
}

/// Concurrent calls and event streams one member may hold.
pub(super) const MEMBER_CALLS: usize = 4;
pub(super) const MEMBER_STREAMS: usize = 4;
/// Logins hashing at once across everyone, so they never take every core.
pub(super) const LOGINS_AT_ONCE: usize = 2;

pub(super) struct MemberSlot<'a> {
    portal: &'a Portal,
    key: (String, bool),
}

impl Drop for MemberSlot<'_> {
    fn drop(&mut self) {
        let mut busy = lock(&self.portal.busy);
        if let Some(count) = busy.get_mut(&self.key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                busy.remove(&self.key);
            }
        }
    }
}

pub(super) struct Portal {
    pub dir: PathBuf,
    pub uploads: PathBuf,
    members: Mutex<Vec<Member>>,
    /// Set when the members file could not be read: nothing is saved over it.
    load_error: Option<String>,
    sessions: Mutex<HashMap<String, MemberSession>>,
    limiter: Mutex<Limiter>,
    /// Calls and streams in progress per (member, is_stream).
    busy: Mutex<HashMap<(String, bool), usize>>,
    pub events: Events,
    /// A fixed clock for tests; 0 reads the system clock.
    clock: AtomicU64,
}

impl Portal {
    pub fn open(dir: PathBuf) -> Self {
        let (members, load_error) = match store::read_members(&dir) {
            Ok(members) => (members, None),
            Err(error) => (Vec::new(), Some(error)),
        };
        Self {
            uploads: dir.join("team-portal-uploads"),
            dir,
            members: Mutex::new(members),
            load_error,
            sessions: Mutex::default(),
            limiter: Mutex::default(),
            busy: Mutex::default(),
            events: Events::default(),
            clock: AtomicU64::new(0),
        }
    }

    pub fn now(&self) -> u64 {
        match self.clock.load(Ordering::SeqCst) {
            0 => store::now_ms(),
            fixed => fixed,
        }
    }

    #[cfg(test)]
    pub fn set_clock(&self, ms: u64) {
        self.clock.store(ms, Ordering::SeqCst);
    }

    /// Changes the members and saves them; memory only changes once the
    /// file has, so a failed write leaves both as they were.
    fn edit<T>(
        &self,
        change: impl FnOnce(&mut Vec<Member>) -> Result<T, String>,
    ) -> Result<T, String> {
        if let Some(error) = &self.load_error {
            return Err(format!("Team members could not be read: {error}"));
        }
        let mut members = lock(&self.members);
        let mut next = members.clone();
        let out = change(&mut next)?;
        store::write_members(&self.dir, &next)?;
        *members = next;
        Ok(out)
    }

    fn edit_member<T>(
        &self,
        id: &str,
        change: impl FnOnce(&mut Member) -> Result<T, String>,
    ) -> Result<T, String> {
        self.edit(|members| {
            let member = members
                .iter_mut()
                .find(|member| member.id == id)
                .ok_or("No such team member")?;
            change(member)
        })
    }

    pub fn member(&self, id: &str) -> Option<Member> {
        lock(&self.members).iter().find(|m| m.id == id).cloned()
    }

    pub fn list(&self) -> Vec<MemberView> {
        lock(&self.members).iter().map(Member::view).collect()
    }

    pub fn create(&self, input: MemberInput) -> Result<(MemberView, String), String> {
        let input = input.validated()?;
        let code = store::new_code()?;
        let mut member = Member {
            id: uuid::Uuid::new_v4().to_string(),
            name: String::new(),
            code_hash: store::hash_code(&code)?,
            code_hint: store::code_hint(&code),
            allowed_irgat_ids: Vec::new(),
            access_level: Default::default(),
            approval_policy: Default::default(),
            daily_message_limit: store::DEFAULT_DAILY_LIMIT,
            expires_at: None,
            revoked: false,
            created_at: self.now(),
            last_seen_at: None,
            messages_today: 0,
            messages_today_date: String::new(),
            session_ids: Vec::new(),
        };
        input.apply(&mut member);
        let view = member.view();
        self.edit(|members| {
            members.push(member);
            Ok(())
        })?;
        Ok((view, code))
    }

    pub fn update(&self, id: &str, input: MemberInput) -> Result<MemberView, String> {
        let input = input.validated()?;
        self.edit_member(id, |member| {
            input.apply(member);
            Ok(member.view())
        })
    }

    /// A new code; the old one and every browser signed in with it stop working.
    pub fn rotate(&self, id: &str) -> Result<(MemberView, String), String> {
        let code = store::new_code()?;
        let hash = store::hash_code(&code)?;
        let view = self.edit_member(id, |member| {
            member.code_hash = hash;
            member.code_hint = store::code_hint(&code);
            Ok(member.view())
        })?;
        self.sign_out_member(id);
        Ok((view, code))
    }

    pub fn revoke(&self, id: &str) -> Result<MemberView, String> {
        let view = self.edit_member(id, |member| {
            member.revoked = true;
            Ok(member.view())
        })?;
        self.sign_out_member(id);
        self.remove_uploads(id);
        Ok(view)
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.edit(|members| {
            let before = members.len();
            members.retain(|member| member.id != id);
            if members.len() == before {
                return Err("No such team member".into());
            }
            Ok(())
        })?;
        self.sign_out_member(id);
        self.remove_uploads(id);
        Ok(())
    }

    /// A member who can no longer sign in has no use for their files.
    fn remove_uploads(&self, id: &str) {
        if let Some(dir) = super::api::member_dir(&self.uploads, id) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// The one login a client may have in progress, within a small total:
    /// a login hashes every member's code, so it is the costly anonymous call.
    pub fn login_slot(&self, client: &str) -> Option<(MemberSlot<'_>, MemberSlot<'_>)> {
        let all = self.counted(String::from("login:*"), false, LOGINS_AT_ONCE)?;
        let own = self.counted(format!("login:{client}"), false, 1)?;
        Some((all, own))
    }

    fn counted(&self, key: String, stream: bool, max: usize) -> Option<MemberSlot<'_>> {
        let key = (key, stream);
        let mut busy = lock(&self.busy);
        let count = busy.entry(key.clone()).or_default();
        if *count >= max {
            return None;
        }
        *count += 1;
        Some(MemberSlot { portal: self, key })
    }

    /// Whether a session still holds, without counting as use: an open
    /// event stream must not keep an idle session alive.
    pub fn still_valid(&self, token: &str) -> bool {
        let now = self.now();
        let member_id = match lock(&self.sessions).get(token) {
            Some(session) if session.live(now) => session.member_id.clone(),
            _ => return false,
        };
        self.member(&member_id)
            .is_some_and(|member| member.active(now))
    }

    /// One of a member's few concurrent calls (or streams), so one member
    /// cannot take every server slot; `None` when theirs are all in use.
    pub fn member_slot(&self, id: &str, stream: bool) -> Option<MemberSlot<'_>> {
        let max = if stream { MEMBER_STREAMS } else { MEMBER_CALLS };
        self.counted(id.to_string(), stream, max)
    }

    pub fn sign_out_member(&self, id: &str) {
        lock(&self.sessions).retain(|_, session| session.member_id != id);
        self.events.close_member(id);
    }

    pub fn session_count(&self) -> usize {
        lock(&self.sessions).len()
    }

    /// Checks `code` for `client`; on success a new session token and its member.
    pub fn login(&self, client: &str, code: &str) -> Result<(String, Member), Refusal> {
        let now = self.now();
        if let Some(wait) = lock(&self.limiter).blocked(client, now) {
            return Err(Refusal {
                status: 429,
                error: "Too many attempts. Try again shortly.".into(),
                retry_after: Some(wait),
            });
        }
        // Every hash is checked, so timing does not depend on where a match sits.
        // Hashes are slow by design: check them on a copy, not under the lock.
        let candidates: Vec<(String, String, bool)> = lock(&self.members)
            .iter()
            .map(|m| (m.id.clone(), m.code_hash.clone(), m.active(now)))
            .collect();
        let matched = candidates
            .into_iter()
            .filter(|(_, hash, _)| store::verify_code(code, hash))
            .collect::<Vec<_>>()
            .into_iter()
            .find(|(_, _, active)| *active)
            .map(|(id, _, _)| id);
        let Some(member_id) = matched else {
            lock(&self.limiter).fail(client, now);
            return Err(Refusal::new(401, "That access code is not valid."));
        };
        let member = self
            .edit_member(&member_id, |member| {
                member.last_seen_at = Some(now);
                Ok(member.clone())
            })
            .map_err(|error| Refusal::new(500, error))?;
        let token = store::new_session_token().map_err(|e| Refusal::new(500, e))?;
        let mut sessions = lock(&self.sessions);
        sessions.retain(|_, session| session.live(now));
        let oldest = |sessions: &HashMap<String, MemberSession>, member: Option<&str>| {
            sessions
                .iter()
                .filter(|(_, s)| member.is_none_or(|id| s.member_id == id))
                .min_by_key(|(_, s)| s.created_at)
                .map(|(token, _)| token.clone())
        };
        let own = sessions
            .values()
            .filter(|s| s.member_id == member_id)
            .count();
        let evict = if own >= MAX_MEMBER_SESSIONS {
            oldest(&sessions, Some(&member_id))
        } else if sessions.len() >= MAX_SESSIONS {
            oldest(&sessions, None)
        } else {
            None
        };
        if let Some(token) = evict {
            sessions.remove(&token);
        }
        sessions.insert(
            token.clone(),
            MemberSession {
                member_id,
                created_at: now,
                last_used: now,
            },
        );
        Ok((token, member))
    }

    pub fn logout(&self, token: &str) {
        lock(&self.sessions).remove(token);
    }

    /// The member behind a session cookie, re-checked on every request: a
    /// revoked, expired or deleted member's session ends here.
    pub fn authenticate(&self, token: Option<&str>) -> Result<Member, Refusal> {
        let unauthorized = || Refusal::new(401, "Sign in with your access code.");
        let token = token.ok_or_else(unauthorized)?;
        let now = self.now();
        let session = {
            let mut sessions = lock(&self.sessions);
            let live = sessions.get(token).is_some_and(|s| s.live(now));
            if !live {
                sessions.remove(token);
                return Err(unauthorized());
            }
            let session = sessions.get_mut(token).ok_or_else(unauthorized)?;
            session.last_used = now;
            session.clone()
        };
        match self.member(&session.member_id) {
            Some(member) if member.active(now) => Ok(member),
            Some(_) => {
                self.logout(token);
                Err(Refusal::new(
                    403,
                    "Your access has ended. Ask for a new code.",
                ))
            }
            None => {
                self.logout(token);
                Err(unauthorized())
            }
        }
    }

    /// Counts one message against today's limit before it is sent; the date
    /// it counted on, for a rollback.
    pub fn reserve(&self, id: &str) -> Result<String, Refusal> {
        let today = store::utc_date(self.now());
        let reserved = self.edit_member(id, |member| {
            let used = member.used_today(&today);
            if member.daily_message_limit > 0 && used >= member.daily_message_limit {
                return Ok(false);
            }
            member.messages_today = used + 1;
            member.messages_today_date = today.clone();
            Ok(true)
        });
        match reserved {
            Ok(true) => Ok(today),
            Ok(false) => Err(Refusal::new(429, "Today's message limit is reached.")),
            Err(error) => Err(Refusal::new(500, error)),
        }
    }

    /// Gives back a reservation whose message never went out.
    pub fn rollback(&self, id: &str, date: &str) {
        let _ = self.edit_member(id, |member| {
            if member.messages_today_date == date && member.messages_today > 0 {
                member.messages_today -= 1;
            }
            Ok(())
        });
    }

    /// Records a chat as this member's, the only chats they may open.
    pub fn add_session(&self, id: &str, session_id: &str) -> Result<(), String> {
        self.edit_member(id, |member| {
            if !member.session_ids.iter().any(|known| known == session_id) {
                member.session_ids.push(session_id.to_string());
                // The oldest chats go first, so the file and the owned() scan stay bounded.
                let excess = member.session_ids.len().saturating_sub(MAX_MEMBER_CHATS);
                member.session_ids.drain(..excess);
            }
            Ok(())
        })
    }
}
