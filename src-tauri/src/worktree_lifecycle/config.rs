use super::*;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_range: Option<[u16; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<String>,
    /// Starts the development environment (a dev server, say). Only ever run
    /// when the user asks for it, in a terminal they can see.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev: Option<String>,
}

impl WorktreeConfig {
    pub(super) fn is_empty(&self) -> bool {
        self.port_range.is_none() && self.setup.is_none() && self.dev.is_none()
    }

    /// Local fields win; an empty local setup turns the shared one off.
    pub(super) fn merged(shared: &Self, local: &Self) -> Self {
        Self {
            port_range: local
                .port_range
                .or(shared.port_range)
                .or(Some(DEFAULT_PORT_RANGE)),
            setup: local
                .setup
                .clone()
                .or_else(|| shared.setup.clone())
                .filter(|setup| !setup.trim().is_empty()),
            dev: local
                .dev
                .clone()
                .or_else(|| shared.dev.clone())
                .filter(|dev| !dev.trim().is_empty()),
        }
    }
}

pub(super) fn port_range_from_value(value: &Value) -> Result<[u16; 2], String> {
    let pair = match value {
        Value::String(text) => {
            let (start, end) = text
                .split_once('-')
                .ok_or_else(|| format!("portRange \"{text}\" should look like \"4100-4199\""))?;
            (
                start.trim().parse::<u64>().ok(),
                end.trim().parse::<u64>().ok(),
            )
        }
        Value::Array(items) if items.len() == 2 => (items[0].as_u64(), items[1].as_u64()),
        Value::Object(map) => (
            map.get("start").and_then(Value::as_u64),
            map.get("end").and_then(Value::as_u64),
        ),
        _ => (None, None),
    };
    match pair {
        (Some(start), Some(end)) => validate_port_range(start, end),
        _ => Err("portRange should be \"4100-4199\", [4100, 4199] or {\"start\", \"end\"}".into()),
    }
}

pub(super) fn validate_port_range(start: u64, end: u64) -> Result<[u16; 2], String> {
    if start == 0 || end > u16::MAX as u64 || start > end {
        return Err(format!("Port range {start}-{end} is not valid"));
    }
    if end - start + 1 > MAX_PORT_RANGE as u64 {
        return Err(format!(
            "Port range {start}-{end} spans more than {MAX_PORT_RANGE} ports"
        ));
    }
    Ok([start as u16, end as u16])
}

pub(super) fn setup_from_value(value: &Value) -> Result<Option<String>, String> {
    command_from_value(value, "setup")
}

pub(super) fn command_from_value(value: &Value, field: &str) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.trim().to_owned())),
        Value::Array(items) => {
            let steps = items
                .iter()
                .map(|item| {
                    item.as_str()
                        .map(|step| step.trim().to_owned())
                        .ok_or_else(|| format!("{field} steps must be strings"))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let steps: Vec<_> = steps.into_iter().filter(|step| !step.is_empty()).collect();
            Ok(Some(steps.join(" && ")))
        }
        _ => Err(format!("{field} should be a command or a list of commands")),
    }
}

pub(crate) fn parse_config(text: &str) -> Result<WorktreeConfig, String> {
    let value: Value = serde_json::from_str(text).map_err(|e| format!("Invalid JSON: {e}"))?;
    let map = value
        .as_object()
        .ok_or("The worktree config should be a JSON object")?;
    Ok(WorktreeConfig {
        port_range: match map.get("portRange") {
            None | Some(Value::Null) => None,
            Some(range) => Some(port_range_from_value(range)?),
        },
        setup: match map.get("setup") {
            None => None,
            Some(setup) => setup_from_value(setup)?,
        },
        dev: match map.get("dev") {
            None => None,
            Some(dev) => command_from_value(dev, "dev")?,
        },
    })
}

/// Where a checkout's Git metadata lives, found without running Git.
#[derive(Debug)]
pub(super) struct GitLocation {
    pub(super) root: PathBuf,
    /// The linked worktree's private Git dir; absent for the main checkout.
    pub(super) worktree_git_dir: Option<PathBuf>,
    pub(super) common_dir: PathBuf,
    /// Absent for worktrees of a bare repository.
    pub(super) main_root: Option<PathBuf>,
}

pub(super) fn locate(path: &Path) -> Option<GitLocation> {
    let start = path.canonicalize().ok()?;
    for dir in start.ancestors() {
        let dot_git = dir.join(".git");
        let Ok(meta) = std::fs::metadata(&dot_git) else {
            continue;
        };
        if meta.is_dir() {
            return Some(GitLocation {
                root: dir.to_path_buf(),
                worktree_git_dir: None,
                common_dir: dot_git,
                main_root: Some(dir.to_path_buf()),
            });
        }
        let text = std::fs::read_to_string(&dot_git).ok()?;
        let git_dir = dir.join(text.trim().strip_prefix("gitdir:")?.trim());
        let git_dir = git_dir.canonicalize().unwrap_or(git_dir);
        // Submodules also use a `.git` file, but only linked worktrees have `commondir`.
        let common = std::fs::read_to_string(git_dir.join("commondir")).ok()?;
        let common_dir = git_dir.join(common.trim());
        let common_dir = common_dir.canonicalize().unwrap_or(common_dir);
        let main_root = (common_dir.file_name()? == ".git")
            .then(|| common_dir.parent().map(Path::to_path_buf))
            .flatten();
        return Some(GitLocation {
            root: dir.to_path_buf(),
            worktree_git_dir: Some(git_dir),
            common_dir,
            main_root,
        });
    }
    None
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSettings {
    pub shared: WorktreeConfig,
    pub shared_path: Option<String>,
    pub shared_error: Option<String>,
    pub local: WorktreeConfig,
    pub effective: WorktreeConfig,
    pub default_port_range: [u16; 2],
    /// SHA-256 of the committed setup command when it is the one new
    /// worktrees would run and this clone has not trusted it.
    pub setup_awaiting_trust: Option<String>,
}

pub(super) fn read_config(path: &Path) -> (WorktreeConfig, Option<String>) {
    match std::fs::read_to_string(path) {
        Ok(text) => match parse_config(&text) {
            Ok(config) => (config, None),
            Err(error) => (WorktreeConfig::default(), Some(error)),
        },
        Err(_) => (WorktreeConfig::default(), None),
    }
}

pub(super) fn settings_for(location: &GitLocation) -> WorktreeSettings {
    let shared_path = location
        .main_root
        .as_ref()
        .map(|root| root.join(SHARED_CONFIG));
    let (shared, shared_error) = shared_path.as_deref().map(read_config).unwrap_or_default();
    let (local, _) = read_config(&location.common_dir.join(LOCAL_CONFIG));
    let effective = WorktreeConfig::merged(&shared, &local);
    let setup_awaiting_trust = effective
        .setup
        .as_deref()
        .filter(|_| local.setup.is_none())
        .map(setup_hash)
        .filter(|sha256| !setup_trusted(location, sha256));
    WorktreeSettings {
        effective,
        setup_awaiting_trust,
        shared,
        shared_path: shared_path.as_deref().map(path_to_js),
        shared_error,
        local,
        default_port_range: DEFAULT_PORT_RANGE,
    }
}

pub(super) fn save_local(
    location: &GitLocation,
    local: WorktreeConfig,
) -> Result<WorktreeSettings, String> {
    let local = WorktreeConfig {
        port_range: match local.port_range {
            Some([start, end]) => Some(validate_port_range(start as u64, end as u64)?),
            None => None,
        },
        setup: local.setup.map(|setup| setup.trim().to_owned()),
        dev: local.dev.map(|dev| dev.trim().to_owned()),
    };
    let path = location.common_dir.join(LOCAL_CONFIG);
    if local.is_empty() {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    } else {
        std::fs::create_dir_all(path.parent().ok_or("Invalid Git directory")?)
            .map_err(|e| e.to_string())?;
        let text = serde_json::to_string_pretty(&local).map_err(|e| e.to_string())?;
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
    }
    Ok(settings_for(location))
}
