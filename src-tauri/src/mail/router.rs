use super::*;

/// Where Mail reads and writes Gmail.
pub(super) enum Conn {
    Gog(gog::Gog),
    Executor(Executor),
}

pub(super) fn bloop_status(dir: &Path) -> (Option<bloop::Bloop>, BloopStatus) {
    let Some(bloop) = bloop::find(dir) else {
        return (None, BloopStatus::default());
    };
    let mut status = BloopStatus {
        path: bloop.path(),
        ..BloopStatus::default()
    };
    match bloop.accounts() {
        Ok(accounts) => status.accounts = accounts,
        Err(error) => status.error = Some(error),
    }
    (Some(bloop), status)
}

pub(super) fn gog_status() -> (Option<gog::Gog>, GogStatus) {
    let Some(gog) = gog::find() else {
        return (None, GogStatus::default());
    };
    let mut status = GogStatus {
        path: gog.path(),
        ..GogStatus::default()
    };
    match gog.accounts() {
        Ok(accounts) => status.accounts = accounts,
        Err(error) => status.error = Some(error),
    }
    (Some(gog), status)
}

impl Conn {
    pub(super) fn accounts(&self) -> Result<Vec<Account>, String> {
        match self {
            Conn::Gog(gog) => gog.accounts(),
            Conn::Executor(executor) => executor.accounts(),
        }
    }

    pub(super) fn account(&self, id: &str) -> Result<String, String> {
        match self {
            Conn::Gog(gog) => gog.account(id),
            Conn::Executor(executor) => executor.account(id),
        }
    }

    pub(super) fn list(
        &self,
        query: &str,
        wanted: &[String],
        page_tokens: HashMap<String, String>,
        paged: bool,
        per_account: usize,
    ) -> Result<Value, String> {
        match self {
            Conn::Gog(gog) => Ok(gog.list(query, wanted, &page_tokens, paged, per_account)),
            Conn::Executor(executor) => executor.run(
                executor::LIST,
                "",
                json!({
                    "query": query,
                    "accounts": wanted,
                    "pageTokens": page_tokens,
                    "paged": paged,
                    "perAccount": per_account,
                }),
            ),
        }
    }

    /// `{ thread, me, drafts }` with Gmail's own shapes.
    pub(super) fn read(&self, account: &str, thread_id: &str) -> Result<Value, String> {
        match self {
            Conn::Gog(gog) => gog.read(account, thread_id),
            Conn::Executor(executor) => {
                executor.run(executor::READ, account, json!({ "threadId": thread_id }))
            }
        }
    }

    pub(super) fn save_draft(
        &self,
        account: &str,
        thread_id: Option<&str>,
        draft_id: Option<&str>,
        mime: &str,
    ) -> Result<Value, String> {
        match self {
            Conn::Gog(gog) => gog.save_draft(account, thread_id, draft_id, mime),
            Conn::Executor(executor) => {
                use base64::Engine;
                let raw = base64::engine::general_purpose::URL_SAFE.encode(mime.as_bytes());
                let mut input = json!({ "draftId": draft_id, "raw": raw });
                // A standalone draft has no thread: a null threadId is not
                // what Gmail's API takes.
                if let Some(thread_id) = thread_id {
                    input["threadId"] = json!(thread_id);
                }
                executor.run(executor::SAVE_DRAFT, account, input)
            }
        }
    }

    pub(super) fn delete_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        match self {
            Conn::Gog(gog) => gog.delete_draft(account, draft_id),
            Conn::Executor(executor) => {
                executor.run(
                    executor::DELETE_DRAFT,
                    account,
                    json!({ "draftId": draft_id }),
                )?;
                Ok(())
            }
        }
    }

    /// The address `id` names, as people write it. gog's account id is the
    /// address itself; Executor's is a connection prefix only it knows.
    pub(super) fn address_of(&self, id: &str) -> String {
        self.accounts()
            .ok()
            .and_then(|accounts| {
                accounts
                    .into_iter()
                    .find(|account| account.id.eq_ignore_ascii_case(id))
                    .map(|account| account.email)
                    .filter(|email| !email.is_empty())
            })
            .unwrap_or_else(|| id.to_string())
    }

    pub(super) fn send_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        match self {
            Conn::Gog(gog) => gog.send_draft(account, draft_id),
            Conn::Executor(executor) => {
                executor.run(
                    executor::SEND_DRAFT,
                    account,
                    json!({ "draftId": draft_id }),
                )?;
                Ok(())
            }
        }
    }

    pub(super) fn labels(&self, accounts: &[String]) -> Result<Vec<String>, String> {
        match self {
            Conn::Gog(gog) => Ok(gog.labels(accounts)),
            Conn::Executor(executor) => {
                let found = executor.run(executor::LABELS, "", json!({ "accounts": accounts }))?;
                Ok(found
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect())
            }
        }
    }

    pub(super) fn modify(
        &self,
        account: &str,
        thread_id: &str,
        action: &str,
    ) -> Result<(), String> {
        match self {
            Conn::Gog(gog) => gog.modify(account, thread_id, action),
            Conn::Executor(executor) => {
                let (script, input) = modify_script(action, thread_id)?;
                executor.run(script, account, input)?;
                Ok(())
            }
        }
    }

    /// Saves an attachment from a message into `dir` and returns the file.
    pub(super) fn download_attachment(
        &self,
        account: &str,
        message_id: &str,
        attachment_id: &str,
        filename: &str,
        dir: &Path,
    ) -> Result<String, String> {
        match self {
            Conn::Gog(gog) => {
                gog.download_attachment(account, message_id, attachment_id, filename, dir)
            }
            // Executor's Gmail tools return attachment content, not files.
            Conn::Executor(_) => Err("Attachment download requires gog on this Mac".into()),
        }
    }
}

/// Every mailbox the Mail page reaches, behind one door: Gmail through gog or
/// Executor, and each mailbox Irgatos reads over IMAP. An id that starts with
/// `imap:` is an IMAP mailbox; anything else belongs to Gmail, so a call
/// routes on the account it names and the page never has to know which
/// backend it is talking to.
pub(super) struct Router {
    /// Bloop.email CLI when installed with at least one connected account.
    pub(super) bloop: Option<bloop::Bloop>,
    /// None when Bloop is active, or when gog has no account and no Executor was saved.
    pub(super) gmail: Option<Conn>,
    pub(super) imap: Vec<ImapAccountConfig>,
}

impl Router {
    /// The IMAP mailbox `id` names, by saved id or by address.
    pub(super) fn imap_config(&self, id: &str) -> Option<&ImapAccountConfig> {
        let id = id.trim();
        self.imap.iter().find(|account| {
            account.id.eq_ignore_ascii_case(id) || account.email.eq_ignore_ascii_case(id)
        })
    }

    /// The Gmail connection, or why there is none.
    pub(super) fn gmail_conn(&self) -> Result<&Conn, String> {
        self.gmail
            .as_ref()
            .ok_or_else(|| "This mailbox is no longer connected".to_string())
    }

    /// Every connected mailbox: Bloop's (when active), else Gmail's, plus any
    /// standalone IMAP mailboxes not already covered, each once.
    pub(super) fn accounts(&self) -> Result<Vec<Account>, String> {
        let mut accounts: Vec<Account> = Vec::new();
        if let Some(bloop) = &self.bloop {
            match bloop.accounts() {
                Ok(found) => accounts.extend(found),
                Err(error) if self.imap.is_empty() && self.gmail.is_none() => return Err(error),
                Err(_) => {}
            }
        }
        if let Some(conn) = &self.gmail {
            match conn.accounts() {
                Ok(found) => accounts.extend(found),
                // A Gmail sign-in that broke must not hide the IMAP mailboxes.
                Err(error) if self.imap.is_empty() && accounts.is_empty() => return Err(error),
                Err(_) => {}
            }
        }
        for imap in &self.imap {
            // If Bloop already manages this email address, avoid showing a duplicate.
            let covered_by_bloop = self.bloop.is_some()
                && accounts
                    .iter()
                    .any(|a| a.email.eq_ignore_ascii_case(&imap.email));
            if !covered_by_bloop {
                accounts.push(imap_smtp::account(imap));
            }
        }
        // One mailbox typed in another case must not be listed twice.
        let mut seen = HashSet::new();
        accounts.retain(|account| seen.insert(account.id.to_lowercase()));
        Ok(accounts)
    }

    /// The account `id` names, as its own backend spells it. Nothing named is
    /// the first Bloop/Gmail account, else the first IMAP one.
    pub(super) fn account(&self, id: &str) -> Result<String, String> {
        let id = id.trim();
        if !id.is_empty() {
            if imap_smtp::is_imap_id(id) {
                return self
                    .imap_config(id)
                    .map(|account| account.id.clone())
                    .ok_or_else(|| "This IMAP mailbox is no longer saved".into());
            }
            if let Some(bloop) = &self.bloop {
                if let Ok(found) = bloop.account(id) {
                    return Ok(found);
                }
            }
            if let Some(account) = self.imap_config(id) {
                return Ok(account.id.clone());
            }
            if let Some(conn) = &self.gmail {
                return conn.account(id);
            }
            if let Some(bloop) = &self.bloop {
                return bloop.account(id);
            }
            return Err("This mailbox is no longer connected".into());
        }
        if let Some(bloop) = &self.bloop {
            if let Ok(account) = bloop.account("") {
                return Ok(account);
            }
        }
        if let Some(conn) = &self.gmail {
            if let Ok(account) = conn.account("") {
                return Ok(account);
            }
        }
        self.imap
            .first()
            .map(|account| account.id.clone())
            .ok_or_else(|| "This mailbox is no longer connected".into())
    }

    /// The address `id` names, as people write it.
    pub(super) fn address_of(&self, id: &str) -> String {
        if imap_smtp::is_imap_id(id) {
            if let Some(account) = self.imap_config(id) {
                return account.email.clone();
            }
        }
        if self.bloop.is_some() {
            return id.to_string();
        }
        match self.imap_config(id) {
            Some(account) => account.email.clone(),
            None => match &self.gmail {
                Some(conn) => conn.address_of(id),
                None => id.to_string(),
            },
        }
    }

    /// The account a thread link belongs to. Links saved while Mail used
    /// Executor name a connection gog does not know; then the account that
    /// has the thread is the one.
    pub(super) fn link_account(&self, link: &MailLink) -> Result<String, String> {
        if let Ok(account) = self.account(&link.account) {
            return Ok(account);
        }
        if self.gmail.is_some() && !link.account.contains('@') {
            for account in self.accounts()? {
                if self.read(&account.id, &link.thread_id).is_ok() {
                    return Ok(account.id);
                }
            }
        }
        Err("This mailbox is no longer connected".into())
    }

    /// Every account's newest page, merged newest-first. `wanted` is already
    /// resolved; with `paged` only accounts holding a token are read.
    pub(super) fn list(
        &self,
        query: &str,
        wanted: &[String],
        page_tokens: HashMap<String, String>,
        paged: bool,
        per_account: usize,
    ) -> Result<MailPage, String> {
        let mut page = MailPage {
            threads: Vec::new(),
            next_page_tokens: HashMap::new(),
            errors: Vec::new(),
        };
        let primary: Vec<String> = wanted
            .iter()
            .filter(|id| !imap_smtp::is_imap_id(id) && (self.bloop.is_some() || self.imap_config(id).is_none()))
            .cloned()
            .collect();
        let imap_asked = wanted.iter().any(|id| {
            imap_smtp::is_imap_id(id) || (self.bloop.is_none() && self.imap_config(id).is_some())
        });
        if let (Some(bloop), false) = (&self.bloop, primary.is_empty()) {
            match bloop.list(query, &primary, &page_tokens, paged, per_account) {
                Ok(found) => {
                    page.threads.extend(found.threads);
                    page.next_page_tokens.extend(found.next_page_tokens);
                    page.errors.extend(found.errors);
                }
                Err(error) if !imap_asked => return Err(error),
                Err(error) => page.errors.extend(primary.iter().map(|account| AccountError {
                    account: account.clone(),
                    message: error.clone(),
                })),
            }
        } else if let (Some(conn), false) = (&self.gmail, primary.is_empty()) {
            match conn.list(query, &primary, page_tokens.clone(), paged, per_account) {
                Ok(answer) => {
                    let found = merge_pages(&answer);
                    page.threads.extend(found.threads);
                    page.next_page_tokens.extend(found.next_page_tokens);
                    page.errors.extend(found.errors);
                }
                // A Gmail sign-in that broke must not hide the IMAP mailboxes.
                Err(error) if !imap_asked => return Err(error),
                // Each mailbox asked for says why it came back empty.
                Err(error) => page.errors.extend(primary.iter().map(|account| AccountError {
                    account: account.clone(),
                    message: error.clone(),
                })),
            }
        }
        // Each IMAP mailbox is its own server, so they are read side by side.
        let imap: Vec<(&ImapAccountConfig, Option<String>)> = wanted
            .iter()
            .filter(|id| imap_smtp::is_imap_id(id) || self.bloop.is_none())
            .filter_map(|id| {
                let account = self.imap_config(id)?;
                let token = page_tokens.get(&account.id).cloned();
                if paged && token.is_none() {
                    return None;
                }
                Some((account, token))
            })
            .collect();
        let results = std::thread::scope(|scope| {
            let handles: Vec<_> = imap
                .iter()
                .map(|(account, token)| {
                    scope.spawn(move || {
                        imap_smtp::list(account, query, per_account, token.as_deref())
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| {
                    handle
                        .join()
                        .unwrap_or_else(|_| Err("This mailbox could not be read".to_string()))
                })
                .collect::<Vec<_>>()
        });
        for ((account, _), result) in imap.iter().zip(results) {
            match result {
                Ok(found) => {
                    if let Some(next) = found.next {
                        page.next_page_tokens.insert(account.id.clone(), next);
                    }
                    page.threads
                        .extend(found.threads.into_iter().map(|thread| MailRow {
                            account: account.id.clone(),
                            thread,
                        }));
                }
                Err(message) => page.errors.push(AccountError {
                    account: account.id.clone(),
                    message,
                }),
            }
        }
        page.threads
            .sort_by_key(|row| std::cmp::Reverse(row.thread.date));
        Ok(page)
    }

    /// Every account's own folders, each name once, sorted.
    pub(super) fn labels(&self, accounts: &[String]) -> Vec<String> {
        let mut names: Vec<String> = Vec::new();
        if let Some(bloop) = &self.bloop {
            if let Ok(found) = bloop.labels() {
                names.extend(found);
            }
        } else if let Some(conn) = &self.gmail {
            let gmail: Vec<String> = accounts
                .iter()
                .filter(|id| self.imap_config(id).is_none())
                .cloned()
                .collect();
            if !gmail.is_empty() {
                // A Gmail sign-in that broke must not hide the IMAP folders.
                if let Ok(found) = conn.labels(&gmail) {
                    names.extend(found);
                }
            }
        }
        for account in accounts
            .iter()
            .filter(|id| imap_smtp::is_imap_id(id) || self.bloop.is_none())
            .filter_map(|id| self.imap_config(id))
        {
            // A mailbox that cannot be listed adds no folder, the way a
            // broken gog account does.
            if let Ok(found) = imap_smtp::labels(account) {
                names.extend(found);
            }
        }
        unique_labels(names)
    }

    pub(super) fn read(&self, account: &str, thread_id: &str) -> Result<Thread, String> {
        if imap_smtp::is_imap_id(account) {
            if let Some(config) = self.imap_config(account) {
                return imap_smtp::read(config, thread_id);
            }
        }
        if let Some(bloop) = &self.bloop {
            return bloop.read(account, thread_id);
        }
        match self.imap_config(account) {
            Some(config) => imap_smtp::read(config, thread_id),
            None => read_gmail_thread(self.gmail_conn()?, account, thread_id),
        }
    }

    pub(super) fn save_draft(
        &self,
        account: &str,
        thread_id: Option<&str>,
        draft_id: Option<&str>,
        mime: &str,
    ) -> Result<Draft, String> {
        if imap_smtp::is_imap_id(account) {
            if let Some(config) = self.imap_config(account) {
                return imap_smtp::save_draft(config, thread_id, draft_id, mime);
            }
        }
        if let Some(bloop) = &self.bloop {
            return bloop.save_draft(account, thread_id, draft_id, mime);
        }
        match self.imap_config(account) {
            Some(config) => imap_smtp::save_draft(config, thread_id, draft_id, mime),
            None => {
                let saved = self
                    .gmail_conn()?
                    .save_draft(account, thread_id, draft_id, mime)?;
                gmail::draft(&saved).ok_or_else(|| "Gmail did not return the draft".into())
            }
        }
    }

    pub(super) fn delete_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        if imap_smtp::is_imap_id(account) {
            if let Some(config) = self.imap_config(account) {
                return imap_smtp::delete_draft(config, draft_id);
            }
        }
        if let Some(bloop) = &self.bloop {
            return bloop.delete_draft(account, draft_id);
        }
        match self.imap_config(account) {
            Some(config) => imap_smtp::delete_draft(config, draft_id),
            None => self.gmail_conn()?.delete_draft(account, draft_id),
        }
    }

    pub(super) fn send_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        if imap_smtp::is_imap_id(account) {
            if let Some(config) = self.imap_config(account) {
                return imap_smtp::send_draft(config, draft_id);
            }
        }
        if let Some(bloop) = &self.bloop {
            return bloop.send_draft(account, draft_id);
        }
        match self.imap_config(account) {
            Some(config) => imap_smtp::send_draft(config, draft_id),
            None => self.gmail_conn()?.send_draft(account, draft_id),
        }
    }

    pub(super) fn modify(
        &self,
        account: &str,
        thread_id: &str,
        action: &str,
    ) -> Result<(), String> {
        if imap_smtp::is_imap_id(account) {
            if let Some(config) = self.imap_config(account) {
                return imap_smtp::modify(config, thread_id, action);
            }
        }
        if let Some(bloop) = &self.bloop {
            return bloop.modify(account, thread_id, action);
        }
        match self.imap_config(account) {
            Some(config) => imap_smtp::modify(config, thread_id, action),
            None => self.gmail_conn()?.modify(account, thread_id, action),
        }
    }

    /// Saves an attachment from a message into `dir` and returns the file.
    pub(super) fn download_attachment(
        &self,
        account: &str,
        message_id: &str,
        attachment_id: &str,
        filename: &str,
        dir: &Path,
    ) -> Result<String, String> {
        if imap_smtp::is_imap_id(account) {
            if let Some(config) = self.imap_config(account) {
                return imap_smtp::download_attachment(
                    config,
                    message_id,
                    attachment_id,
                    filename,
                    dir,
                );
            }
        }
        if let Some(bloop) = &self.bloop {
            return bloop.download_attachment(account, message_id, attachment_id, filename, dir);
        }
        match self.imap_config(account) {
            Some(config) => {
                imap_smtp::download_attachment(config, message_id, attachment_id, filename, dir)
            }
            None => self.gmail_conn()?.download_attachment(
                account,
                message_id,
                attachment_id,
                filename,
                dir,
            ),
        }
    }

    /// The unread mail of each mailbox: Bloop and IMAP answer exactly, Gmail
    /// by the first unread page since gog has no count call.
    pub(super) fn unread(&self, accounts: &[String]) -> MailUnreadSummary {
        let mut summary = MailUnreadSummary::default();
        if let Some(bloop) = &self.bloop {
            let bloop_ids: Vec<String> = accounts
                .iter()
                .filter(|id| !imap_smtp::is_imap_id(id))
                .cloned()
                .collect();
            if !bloop_ids.is_empty() {
                let bloop_summary = bloop.unread(&bloop_ids);
                summary.total = summary.total.saturating_add(bloop_summary.total);
                summary.by_account.extend(bloop_summary.by_account);
            }
        }
        for id in accounts {
            if self.bloop.is_some() && !imap_smtp::is_imap_id(id) {
                continue;
            }
            let count = match self.imap_config(id) {
                Some(config) => imap_smtp::unread_count(config).unwrap_or_default(),
                None => match self.gmail_conn() {
                    Ok(conn) => conn
                        .list(
                            "is:unread",
                            std::slice::from_ref(id),
                            HashMap::new(),
                            false,
                            UNREAD_PAGE,
                        )
                        .ok()
                        .and_then(|answer| {
                            answer.as_array().and_then(|parts| parts.first()).cloned()
                        })
                        .and_then(|part| {
                            part.get("threads").and_then(Value::as_array).map(Vec::len)
                        })
                        .unwrap_or_default() as u32,
                    Err(_) => 0,
                },
            };
            if count > 0 {
                summary.total = summary.total.saturating_add(count);
                summary.by_account.insert(id.clone(), count);
            }
        }
        summary
    }
}
