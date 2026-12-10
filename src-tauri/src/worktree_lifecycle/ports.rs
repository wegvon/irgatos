use super::*;

/// Stable 32-bit FNV-1a, so a worktree path lands on the same first choice
/// across runs and machines.
pub(super) fn fnv1a(text: &str) -> u32 {
    text.bytes().fold(0x811c_9dc5u32, |hash, byte| {
        (hash ^ byte as u32).wrapping_mul(0x0100_0193)
    })
}

/// Start at the seed's slot and probe forward, wrapping once round the range.
pub(crate) fn pick_port(
    range: [u16; 2],
    taken: &HashSet<u16>,
    seed: &str,
    is_free: impl Fn(u16) -> bool,
) -> Option<u16> {
    let [start, end] = range;
    if start > end {
        return None;
    }
    let size = end as u32 - start as u32 + 1;
    let offset = fnv1a(seed) % size;
    (0..size)
        .map(|step| start + ((offset + step) % size) as u16)
        .find(|port| !taken.contains(port) && is_free(*port))
}

/// The project's development command and the checkout it belongs to.
pub(crate) fn dev_command(path: &Path) -> Option<(PathBuf, String)> {
    let location = locate(path)?;
    let command = settings_for(&location).effective.dev?;
    Some((location.root, command))
}

/// Something is serving on this port.
pub(crate) fn port_in_use(port: u16) -> bool {
    !port_is_free(port)
}

/// Nothing answers on loopback and the port can be bound. Connecting catches
/// servers on 0.0.0.0, which a loopback bind alone can miss on macOS.
pub(super) fn port_is_free(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(50)).is_err()
        && TcpListener::bind(addr).is_ok()
}

pub(super) fn read_port(path: &Path) -> Option<u16> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

pub(super) fn sibling_ports(common_dir: &Path, own: &Path) -> HashSet<u16> {
    let Ok(entries) = std::fs::read_dir(common_dir.join("worktrees")) else {
        return HashSet::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|dir| dir.canonicalize().unwrap_or_else(|_| dir.clone()) != own)
        .filter_map(|dir| read_port(&dir.join(PORT_FILE)))
        .collect()
}

pub(super) static PORT_ASSIGNMENT: Mutex<()> = Mutex::new(());

pub(super) fn ensure_port_at(location: &GitLocation, is_free: impl Fn(u16) -> bool) -> Option<u16> {
    let git_dir = location.worktree_git_dir.as_ref()?;
    let range = settings_for(location).effective.port_range?;
    let _guard = PORT_ASSIGNMENT.lock().unwrap_or_else(|e| e.into_inner());
    let file = git_dir.join(PORT_FILE);
    // A kept port may be busy with this worktree's own server; never re-probe it.
    if let Some(port) = read_port(&file).filter(|port| (range[0]..=range[1]).contains(port)) {
        return Some(port);
    }
    let taken = sibling_ports(&location.common_dir, git_dir);
    let port = pick_port(range, &taken, &path_to_js(&location.root), is_free)?;
    std::fs::write(&file, port.to_string()).ok()?;
    Some(port)
}

/// The port this linked worktree owns, assigned on first use.
pub(crate) fn ensure_port(path: &Path) -> Option<u16> {
    ensure_port_at(&locate(path)?, port_is_free)
}

/// Variables every process started inside a linked worktree receives.
pub(crate) fn session_env(workdir: &Path) -> Vec<(&'static str, String)> {
    let Some(location) = locate(workdir) else {
        return Vec::new();
    };
    if location.worktree_git_dir.is_none() {
        return Vec::new();
    }
    let port = ensure_port_at(&location, port_is_free);
    session_env_at(&location, port)
}

/// Recorded port for a listed worktree. Listing never assigns one.
pub(crate) fn assigned_port(path: &Path) -> Option<u16> {
    read_port(&locate(path)?.worktree_git_dir?.join(PORT_FILE))
}
