use super::*;

/// A probe result reused for `TAILSCALE_TTL`. Probes run outside any lock
/// the request path takes.
pub(super) struct Cached<T> {
    value: Mutex<Option<(Instant, T)>>,
}

impl<T: Clone> Cached<T> {
    const fn new() -> Self {
        Self {
            value: Mutex::new(None),
        }
    }

    fn get(&self, probe: impl FnOnce() -> T) -> T {
        if let Some((at, value)) = &*self.value.lock().unwrap_or_else(|e| e.into_inner()) {
            if at.elapsed() < TAILSCALE_TTL {
                return value.clone();
            }
        }
        let value = probe();
        *self.value.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((Instant::now(), value.clone()));
        value
    }
}

pub(super) static TAILSCALE_IP: Cached<Option<String>> = Cached::new();
pub(super) static TAILSCALE_HTTPS: Cached<Option<String>> = Cached::new();

/// This Mac's Tailscale IPv4 address, read from the interface list.
pub(super) fn tailscale_ip() -> Option<String> {
    TAILSCALE_IP.get(crate::sys_info::tailscale_ip)
}

/// Tailscale CLIs to try: a GUI app's PATH misses Homebrew and /usr/local.
pub(super) const TAILSCALE_CLIS: [&str; 4] = [
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "tailscale",
];

/// The `https://…ts.net/` address when Tailscale Serve forwards to this
/// page. Phones need it: browsers offer Web Push only on a secure page.
pub(super) fn tailscale_https_url() -> Option<String> {
    TAILSCALE_HTTPS.get(|| {
        TAILSCALE_CLIS.iter().find_map(|cli| {
            let output = std::process::Command::new(cli)
                .args(["serve", "status", "--json"])
                .output()
                .ok()?;
            serve_url_in(&String::from_utf8_lossy(&output.stdout))
        })
    })
}

pub(super) fn serve_url_in(status_json: &str) -> Option<String> {
    let status: Value = serde_json::from_str(status_json).ok()?;
    let port = format!(":{PORT}");
    status
        .get("Web")?
        .as_object()?
        .iter()
        .find_map(|(host, web)| {
            let proxies_here = web.get("Handlers")?.as_object()?.values().any(|handler| {
                handler
                    .get("Proxy")
                    .and_then(Value::as_str)
                    .is_some_and(|proxy| proxy.trim_end_matches('/').ends_with(&port))
            });
            let host = host.strip_suffix(":443").unwrap_or(host);
            proxies_here.then(|| format!("https://{host}/"))
        })
}
