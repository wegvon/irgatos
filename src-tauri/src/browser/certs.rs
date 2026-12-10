//! Trust for self-signed HTTPS certificates the user accepted.

use super::*;

/// File under the app data folder listing the `host:port` servers whose
/// self-signed certificates the user chose to trust.
pub(super) const TRUSTED_CERTS_FILE: &str = "browser-trusted-certs.json";

/// The trusted set and the file it lives in, loaded on first use.
pub(super) static TRUSTED_CERTS: std::sync::Mutex<Option<(PathBuf, BTreeSet<String>)>> =
    std::sync::Mutex::new(None);

/// The trust key for an address or bare `host[:port]`: `lowercase_host:port`,
/// with HTTPS's 443 when no port is given. Only HTTPS servers have
/// certificates, and wildcards or credentials are refused.
pub(super) fn cert_trust_key(value: &str) -> Result<String, String> {
    let value = value.trim();
    let invalid = || format!("\"{value}\" isn't a server address");
    if value.is_empty() || value.contains('*') {
        return Err(invalid());
    }
    let address = if value.contains("://") {
        value.to_string()
    } else {
        format!("https://{value}")
    };
    let url = Url::parse(&address).map_err(|_| invalid())?;
    if url.scheme() != "https" {
        return Err("Only HTTPS servers have certificates to trust".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid());
    }
    let host = url
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or_else(invalid)?;
    let port = url.port_or_known_default().ok_or_else(invalid)?;
    Ok(format!("{}:{port}", host.to_ascii_lowercase()))
}

/// The trust key for a TLS challenge's host and port.
#[cfg(any(target_os = "macos", test))]
pub(super) fn space_key(host: &str, port: isize) -> Option<String> {
    let port = u16::try_from(port)
        .ok()
        .filter(|port| *port > 0)
        .unwrap_or(443);
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    cert_trust_key(&format!("{host}:{port}")).ok()
}

pub(super) fn with_trusted_certs<T>(
    app: &tauri::AppHandle,
    task: impl FnOnce(&mut BTreeSet<String>, &Path) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = TRUSTED_CERTS.lock().map_err(|e| e.to_string())?;
    if guard.is_none() {
        let path = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join(TRUSTED_CERTS_FILE);
        let set = load_trusted_certs(&path)?;
        *guard = Some((path, set));
    }
    let (path, set) = guard.as_mut().ok_or("Trusted certificates unavailable")?;
    task(set, path)
}

pub(super) fn load_trusted_certs(path: &Path) -> Result<BTreeSet<String>, String> {
    let (saved, _) = crate::state_file::read_json_or_recover::<Vec<String>>(path)?;
    // Keys are re-checked so a hand-edited file can't widen trust.
    Ok(saved
        .unwrap_or_default()
        .iter()
        .filter_map(|key| cert_trust_key(key).ok())
        .collect())
}

pub(super) fn save_trusted_certs(set: &BTreeSet<String>, path: &Path) -> Result<(), String> {
    crate::state_file::write_json_atomic(path, &set.iter().collect::<Vec<_>>(), true)
}

/// Whether the user trusted the self-signed certificate of `key`.
#[cfg(target_os = "macos")]
pub(super) fn cert_trusted(app: &tauri::AppHandle, key: &str) -> bool {
    with_trusted_certs(app, |set, _| Ok(set.contains(key))).unwrap_or(false)
}
