use super::*;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrustedSetups {
    #[serde(default)]
    pub(super) commands: Vec<TrustedSetup>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrustedSetup {
    pub(super) sha256: String,
    pub(super) command: String,
    pub(super) trusted_at: u64,
}

pub(super) fn setup_hash(command: &str) -> String {
    Sha256::digest(command.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(super) fn read_trusted(location: &GitLocation) -> TrustedSetups {
    std::fs::read(location.common_dir.join(TRUST_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub(super) fn setup_trusted(location: &GitLocation, sha256: &str) -> bool {
    read_trusted(location)
        .commands
        .iter()
        .any(|trusted| trusted.sha256 == sha256)
}

pub(super) fn trust_setup(location: &GitLocation, command: &str) -> Result<(), String> {
    let sha256 = setup_hash(command);
    let mut trusted = read_trusted(location);
    trusted.commands.retain(|entry| entry.sha256 != sha256);
    trusted.commands.push(TrustedSetup {
        sha256,
        command: command.to_owned(),
        trusted_at: now_ms(),
    });
    let excess = trusted.commands.len().saturating_sub(MAX_TRUSTED_SETUPS);
    trusted.commands.drain(..excess);
    let path = location.common_dir.join(TRUST_FILE);
    std::fs::create_dir_all(path.parent().ok_or("Invalid Git directory")?)
        .map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&path, &trusted, true)
}

/// Whether the setup command may run in this clone.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum SetupGate {
    Run(String),
    /// From the repository's committed `.irgatos/worktree.json`, and not
    /// trusted in this clone in this exact form.
    NeedsTrust {
        command: String,
        sha256: String,
    },
}

/// The setup command a new worktree may run. This clone's own settings are
/// the user's and always run; the committed file's command runs once the
/// user trusted its exact text. `trust` is the hash of the command the user
/// was shown and agreed to: it runs that command only, so one changed in
/// between (a pull, a new local override) is not run in its place.
pub(super) fn setup_gate(
    location: &GitLocation,
    trust: Option<&str>,
) -> Result<Option<SetupGate>, String> {
    let settings = settings_for(location);
    let Some(command) = settings.effective.setup else {
        return Ok(None);
    };
    let sha256 = setup_hash(&command);
    let committed = settings.local.setup.is_none();
    match trust {
        Some(shown) if shown != sha256 => {
            if committed {
                Ok(Some(SetupGate::NeedsTrust { command, sha256 }))
            } else {
                Err("The setup command changed since it was shown. Nothing ran.".into())
            }
        }
        Some(_) => {
            if committed {
                trust_setup(location, &command)?;
            }
            Ok(Some(SetupGate::Run(command)))
        }
        None if committed && !setup_trusted(location, &sha256) => {
            Ok(Some(SetupGate::NeedsTrust { command, sha256 }))
        }
        None => Ok(Some(SetupGate::Run(command))),
    }
}

pub(super) fn pending_marker(location: &GitLocation) -> Option<PathBuf> {
    location
        .worktree_git_dir
        .as_ref()
        .map(|dir| dir.join(SETUP_PENDING))
}

/// The ask for a worktree created while its committed setup was untrusted,
/// checked against the current command: gone once it no longer waits.
pub(super) fn pending_setup(location: &GitLocation) -> Option<SetupEvent> {
    let marker = pending_marker(location)?;
    if !marker.exists() {
        return None;
    }
    match setup_gate(location, None) {
        Ok(Some(SetupGate::NeedsTrust { command, sha256 })) => Some(SetupEvent {
            path: path_to_js(&location.root),
            command,
            status: SetupStatus::NeedsTrust,
            exit_code: None,
            output: String::new(),
            log_path: None,
            port: location
                .worktree_git_dir
                .as_ref()
                .and_then(|dir| read_port(&dir.join(PORT_FILE))),
            started_at: now_ms(),
            finished_at: None,
            sha256: Some(sha256),
        }),
        _ => {
            let _ = std::fs::remove_file(marker);
            None
        }
    }
}
