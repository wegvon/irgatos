use super::*;

/// `http(s)://host[:port][/prefix]`, without a trailing `/v1`. Private,
/// loopback and Tailscale hosts are allowed; plain http only reaches those.
pub(crate) fn base_url(endpoint: &str) -> Result<Url, String> {
    let mut url = Url::parse(endpoint.trim())
        .map_err(|_| "The MemoryBear endpoint is not a valid URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("The MemoryBear endpoint must be an http(s) URL".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("The MemoryBear endpoint must not carry a user name or password".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("The MemoryBear endpoint must not carry a query".into());
    }
    if url.scheme() == "http" && !private_host(&url) {
        return Err(
            "Use https for a MemoryBear endpoint on the internet; plain http only works on this Mac, a private network or Tailscale"
                .into(),
        );
    }
    let path = url.path().trim_end_matches('/');
    let path = path.strip_suffix("/v1").unwrap_or(path).to_string();
    url.set_path(&path);
    Ok(url)
}

/// This Mac, a private LAN, Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48,
/// `*.ts.net`) or a single-label MagicDNS name.
pub(super) fn private_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => private_ip(IpAddr::V4(ip)),
        Some(Host::Ipv6(ip)) => private_ip(IpAddr::V6(ip)),
        Some(Host::Domain(domain)) => {
            let domain = domain.trim_end_matches('.').to_ascii_lowercase();
            domain == "localhost"
                || !domain.contains('.')
                || [".ts.net", ".local", ".internal", ".lan", ".home.arpa"]
                    .iter()
                    .any(|suffix| domain.ends_with(suffix))
        }
        None => false,
    }
}

/// Loopback, RFC 1918, Tailscale's CGNAT range or an IPv6 unique-local address.
pub(super) fn private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            ip.is_loopback() || ip.is_private() || (a == 100 && (b & 0xc0) == 64)
        }
        IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(v4) => private_ip(IpAddr::V4(v4)),
            None => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        },
    }
}

/// A plain-http name only goes where it resolves privately: the key and the
/// memories would otherwise cross the internet in the clear.
pub(super) fn only_private(addrs: Vec<SocketAddr>) -> std::io::Result<Vec<SocketAddr>> {
    if addrs.is_empty() || addrs.iter().any(|addr| !private_ip(addr.ip())) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "the MemoryBear host name resolves to a public address; use https",
        ));
    }
    Ok(addrs)
}

pub(super) fn api(base: &Url, route: &str) -> String {
    format!("{}/v1/{route}", base.as_str().trim_end_matches('/'))
}
