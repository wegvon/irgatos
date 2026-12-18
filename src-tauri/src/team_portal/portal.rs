//! The portal's core, free of Tauri so it can be tested on its own: staff
//! members, signed-in browser sessions, login rate limits, daily quotas and
//! each member's event streams.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};

use super::store::{self, Member, MemberInput, MemberView};

/// Failed logins one client may make per window before it is turned away.
pub(super) const MAX_FAILURES: usize = 5;
/// Failed logins from everyone together per window, against a spread-out guess.
pub(super) const MAX_GLOBAL_FAILURES: usize = 50;
pub(super) const FAILURE_WINDOW_MS: u64 = 60_000;
/// Signed-in browsers kept at once; the oldest goes first.
const MAX_SESSIONS: usize = 1000;
/// Clients whose failures are tracked at once.
const MAX_TRACKED_CLIENTS: usize = 10_000;

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Debug)]
pub(super) struct MemberSession {
    pub member_id: String,
    pub created_at: u64,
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

#[derive(Default)]
struct Limiter {
    clients: HashMap<String, VecDeque<u64>>,
    global: VecDeque<u64>,
}

impl Limiter {
    fn prune(times: &mut VecDeque<u64>, now: u64) {
        while times
            .front()
            .is_some_and(|at| now.saturating_sub(*at) >= FAILURE_WINDOW_MS)
        {
            times.pop_front();
        }
    }

    /// Seconds to wait, when `client` or everyone has failed too often.
    fn blocked(&mut self, client: &str, now: u64) -> Option<u64> {
        Self::prune(&mut self.global, now);
        let wait = |oldest: Option<&u64>| {
            oldest.map(|at| {
                (FAILURE_WINDOW_MS - now.saturating_sub(*at))
                    .div_ceil(1000)
                    .max(1)
            })
        };
        if self.global.len() >= MAX_GLOBAL_FAILURES {
            return wait(self.global.front());
        }
        let times = self.clients.get_mut(client)?;
        Self::prune(times, now);
        (times.len() >= MAX_FAILURES)
            .then(|| wait(times.front()))
            .flatten()
    }

    fn fail(&mut self, client: &str, now: u64) {
        if self.clients.len() >= MAX_TRACKED_CLIENTS {
            self.clients.retain(|_, times| {
                Self::prune(times, now);
                !times.is_empty()
            });
        }
        self.clients
            .entry(client.to_string())
            .or_default()
            .push_back(now);
        self.global.push_back(now);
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

pub(super) struct Portal {
    pub dir: PathBuf,
    pub uploads: PathBuf,
    members: Mutex<Vec<Member>>,
    /// Set when the members file could not be read: nothing is saved over it.
    load_error: Option<String>,
    sessions: Mutex<HashMap<String, MemberSession>>,
    limiter: Mutex<Limiter>,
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
        let code = store::new_code();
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
        let code = store::new_code();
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
        Ok(())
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
        let matched = lock(&self.members)
            .iter()
            .filter(|member| store::verify_code(code, &member.code_hash))
            .collect::<Vec<_>>()
            .into_iter()
            .find(|member| member.active(now))
            .map(|member| member.id.clone());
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
        let token = store::new_session_token();
        let mut sessions = lock(&self.sessions);
        if sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, session)| session.created_at)
                .map(|(token, _)| token.clone())
            {
                sessions.remove(&oldest);
            }
        }
        sessions.insert(
            token.clone(),
            MemberSession {
                member_id,
                created_at: now,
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
        let session = lock(&self.sessions)
            .get(token)
            .cloned()
            .ok_or_else(unauthorized)?;
        match self.member(&session.member_id) {
            Some(member) if member.active(self.now()) => Ok(member),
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
            }
            Ok(())
        })
    }
}
