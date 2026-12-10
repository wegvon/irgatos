//! The link's saved settings and the addresses phones reach this Mac on.
use super::*;

pub(super) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

pub(super) fn write_config(dir: &Path, config: &Config) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::state_file::write_json_atomic(&dir.join(CONFIG_FILE), config, true)
}

/// The relay this Mac uses, with its token; `None` until both are set.
pub(super) fn relay_config(dir: &Path, config: &Config) -> Option<RelayConfig> {
    let url = config.relay_url.clone()?;
    let token = std::fs::read_to_string(dir.join(RELAY_TOKEN_FILE))
        .ok()?
        .trim()
        .to_owned();
    (!token.is_empty()).then(|| RelayConfig {
        url,
        token,
        platform: std::env::consts::OS.replace("darwin", "macos"),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    })
}

pub(super) fn read_config(dir: &Path) -> Config {
    std::fs::read_to_string(dir.join(CONFIG_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// This computer's name as phones show it.
pub(super) fn computer_name() -> String {
    crate::sys_info::computer_name()
        .or_else(|| std::env::var("HOSTNAME").ok().filter(|n| !n.is_empty()))
        .unwrap_or_else(|| "My computer".into())
}

/// Tailscale (100.64.0.0/10) before the private LAN ranges.
pub(super) fn rank(ip: IpAddr) -> Option<u8> {
    let IpAddr::V4(v4) = ip else { return None };
    let [a, b, ..] = v4.octets();
    match (a, b) {
        (100, 64..=127) => Some(0),
        (192, 168) => Some(1),
        (10, _) => Some(2),
        (172, 16..=31) => Some(3),
        _ => None,
    }
}

/// Direct addresses for phones, best first.
pub(super) fn direct_urls() -> Vec<String> {
    ranked_urls(&crate::sys_info::inet_addresses_in(
        &crate::sys_info::interface_listing(),
    ))
}

pub(super) fn ranked_urls(ips: &[IpAddr]) -> Vec<String> {
    let mut ranked: Vec<(u8, IpAddr)> = ips
        .iter()
        .filter_map(|ip| rank(*ip).map(|r| (r, *ip)))
        .collect();
    ranked.sort_by_key(|(r, _)| *r);
    ranked.dedup_by_key(|(_, ip)| *ip);
    ranked
        .into_iter()
        .map(|(_, ip)| format!("http://{ip}:{PORT}"))
        .collect()
}
