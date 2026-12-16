//! URL checks shared by every place that sends a request to an address it
//! was handed: the OpenCode bridge on loopback and remote hosts. URLs are parsed, never matched by prefix, so user info
//! (`http://127.0.0.1:x@169.254.169.254/`) or a look-alike host
//! (`http://localhost.attacker.example/`) cannot pass for loopback.

use url::{Host, Url};

fn parse(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| format!("Invalid URL: {raw}"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("URLs with a user name or password are refused".into());
    }
    Ok(url)
}

/// `localhost` or any loopback IP, as a remote host forwarded over SSH may
/// use.
pub fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// An `http://` URL on this machine only: `localhost`, `127.0.0.1` or
/// `::1`, with no user info.
pub fn validate_loopback_http(raw: &str) -> Result<Url, String> {
    let url = parse(raw)?;
    let local = match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
        Some(Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
        None => false,
    };
    if url.scheme() != "http" || !local {
        return Err("Only http://localhost, http://127.0.0.1 or http://[::1] is allowed".into());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPOOFS: [&str; 9] = [
        "http://127.0.0.1:x@169.254.169.254/",
        "http://localhost:x@evil.example/",
        "http://localhost.attacker.example/",
        "http://127.0.0.1.attacker.example/",
        "http://user@127.0.0.1:3774/",
        "http://127.0.0.2:3774/",
        "http://[::ffff:127.0.0.1]:3774/",
        "https://127.0.0.1:3774/",
        "file:///etc/passwd",
    ];

    #[test]
    fn loopback_http_is_this_machine_only() {
        for ok in [
            "http://127.0.0.1:3774",
            "http://localhost:8080/x",
            "http://LOCALHOST/",
            "http://[::1]:4096/event",
        ] {
            assert!(validate_loopback_http(ok).is_ok(), "{ok}");
        }
        for bad in SPOOFS {
            assert!(validate_loopback_http(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn loopback_host_covers_every_loopback_address() {
        for (raw, loopback) in [
            ("http://localhost:1/", true),
            ("http://127.0.0.2:1/", true),
            ("http://[::1]:1/", true),
            ("http://localhost.attacker.example/", false),
            ("http://10.0.0.1/", false),
        ] {
            assert_eq!(
                is_loopback_host(&Url::parse(raw).unwrap()),
                loopback,
                "{raw}"
            );
        }
    }
}
