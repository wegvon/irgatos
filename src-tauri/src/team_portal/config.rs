//! Team Portal settings as Boss's UI reads and saves them.

use serde::{Deserialize, Serialize};

use super::store::{self, Config};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigView {
    pub enabled: bool,
    pub port: u16,
    public_url: String,
    auto_start_tunnel: bool,
    has_tunnel_token: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigInput {
    pub enabled: Option<bool>,
    pub port: Option<u16>,
    pub public_url: Option<String>,
    pub auto_start_tunnel: Option<bool>,
    pub tunnel_token: Option<String>,
    #[serde(default)]
    pub clear_tunnel_token: bool,
}

pub(super) fn config_view(dir: &std::path::Path) -> ConfigView {
    let config = store::read_config(dir);
    ConfigView {
        enabled: config.enabled,
        port: config.port,
        public_url: config.public_url,
        auto_start_tunnel: config.auto_start_tunnel,
        has_tunnel_token: store::has_tunnel_token(dir),
    }
}

/// Saves `input` over the current settings; the token is written as its
/// own 0600 file and never read back out.
pub(super) fn save_config(dir: &std::path::Path, input: ConfigInput) -> Result<Config, String> {
    let mut config = store::read_config(dir);
    if let Some(enabled) = input.enabled {
        config.enabled = enabled;
    }
    if let Some(port) = input.port {
        config.port = port;
    }
    if let Some(url) = input.public_url {
        config.public_url = url.trim().trim_end_matches('/').to_string();
    }
    if let Some(auto) = input.auto_start_tunnel {
        config.auto_start_tunnel = auto;
    }
    // Everything is checked before anything is written.
    let token = input.tunnel_token.filter(|t| !t.trim().is_empty());
    if token.as_deref().is_some_and(|t| {
        t.trim()
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    }) {
        return Err("The tunnel token cannot contain spaces".into());
    }
    store::validate_config(&config)?;
    store::write_config(dir, &config)?;
    if input.clear_tunnel_token {
        crate::voice::store_secret(&store::token_path(dir), "")?;
    } else if let Some(token) = token {
        crate::voice::store_secret(&store::token_path(dir), &token)?;
    }
    Ok(config)
}
