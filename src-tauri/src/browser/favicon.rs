//! Fetching a page's icon for its tab.

use super::*;

pub(super) const FAVICON_SCRIPT: &str = r#"(() => {
  const links = [...document.querySelectorAll('link[rel~="icon" i], link[rel="shortcut icon" i]')];
  const link = links.find((l) => l.href && !/mask/i.test(l.rel)) || null;
  return new URL(link ? link.getAttribute("href") : "/favicon.ico", document.baseURI).href;
})()"#;
pub(super) const FAVICON_MAX_BYTES: u64 = 256 * 1024;
pub(super) const FAVICON_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);

pub(super) fn fetch_icon(url: &Url) -> Option<String> {
    use base64::Engine;
    use std::io::Read;
    let response = ureq::AgentBuilder::new()
        .timeout(FAVICON_TIMEOUT)
        .build()
        .get(url.as_str())
        .call()
        .ok()?;
    let mime = icon_mime(response.content_type(), url.path())?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(FAVICON_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() as u64 > FAVICON_MAX_BYTES {
        return None;
    }
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{data}"))
}

/// Only images go back to the app, whatever the server claims to send.
pub(super) fn icon_mime(content_type: &str, path: &str) -> Option<&'static str> {
    let mime = match content_type.trim().to_ascii_lowercase().as_str() {
        "image/png" => "image/png",
        "image/x-icon" | "image/vnd.microsoft.icon" | "image/ico" => "image/x-icon",
        "image/svg+xml" => "image/svg+xml",
        "image/gif" => "image/gif",
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/webp" => "image/webp",
        // Some servers send icons as octet-stream or text/plain.
        "" | "application/octet-stream" | "text/plain" => {
            let path = path.to_ascii_lowercase();
            if path.ends_with(".ico") {
                "image/x-icon"
            } else if path.ends_with(".png") {
                "image/png"
            } else {
                return None;
            }
        }
        _ => return None,
    };
    Some(mime)
}
