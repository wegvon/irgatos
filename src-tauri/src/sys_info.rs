//! Facts about this computer that several features report: its name and the
//! network addresses phones and browsers can reach it on.

use std::net::IpAddr;
use std::process::{Command, Stdio};

/// Standard output of a command that ran and succeeded.
fn command_stdout(program: &str, args: &[&str]) -> Option<String> {
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// This computer's name as the user set it: the macOS ComputerName, else the
/// host name. `None` when nothing names it.
pub(crate) fn computer_name() -> Option<String> {
    #[cfg(target_os = "macos")]
    let name = command_stdout("/usr/sbin/scutil", &["--get", "ComputerName"])
        .or_else(|| command_stdout("hostname", &[]));
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").ok();
    #[cfg(not(any(target_os = "macos", windows)))]
    let name = std::fs::read_to_string("/etc/hostname")
        .ok()
        .or_else(|| command_stdout("hostname", &[]));
    name.map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
}

/// The interface list from `ifconfig` (macOS), or `ip -o -4 addr` (Linux).
/// Empty when neither runs.
pub(crate) fn interface_listing() -> String {
    ["/sbin/ifconfig", "ifconfig"]
        .iter()
        .find_map(|cmd| command_stdout(cmd, &[]))
        .or_else(|| command_stdout("ip", &["-o", "-4", "addr"]))
        .unwrap_or_default()
}

/// Every `inet` address in an interface listing, in listing order.
pub(crate) fn inet_addresses_in(listing: &str) -> Vec<IpAddr> {
    listing
        .lines()
        .filter_map(|line| {
            let rest = line.trim().split_once("inet ")?.1;
            let address = rest.split_whitespace().next()?.split('/').next()?;
            address.parse().ok()
        })
        .collect()
}

/// An address in the range Tailscale hands out to tailnet devices
/// (100.64.0.0/10 and fd7a:115c:a1e0::/48).
pub(crate) fn tailnet_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 100 && (b & 0xC0) == 64
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
}

/// This computer's Tailscale address, read from the interface list. Not
/// cached; callers that probe often cache it themselves.
pub(crate) fn tailscale_ip() -> Option<String> {
    tailscale_ip_in(&interface_listing())
}

/// A tailnet address on one of Tailscale's `utun` interfaces. The same range
/// on another interface is an ISP's carrier-grade NAT, not a tailnet.
pub(crate) fn tailscale_ip_in(ifconfig: &str) -> Option<String> {
    let mut on_utun = false;
    ifconfig.lines().find_map(|line| {
        if !line.starts_with(char::is_whitespace) {
            on_utun = line.starts_with("utun");
            return None;
        }
        let address = line
            .trim()
            .strip_prefix("inet ")?
            .split_whitespace()
            .next()?;
        let ip: IpAddr = address.parse().ok()?;
        (on_utun && tailnet_address(ip)).then(|| address.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_tailscale_address() {
        let ifconfig = "lo0: flags\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags\n\tinet 192.168.1.20 netmask\nutun4: flags\n\tinet 100.88.7.6 --> 100.88.7.6 netmask 0xffffffff\n";
        assert_eq!(tailscale_ip_in(ifconfig), Some("100.88.7.6".into()));
        assert_eq!(tailscale_ip_in("en0:\n\tinet 10.0.0.1 netmask\n"), None);
    }

    #[test]
    fn reads_inet_addresses_from_ifconfig_and_ip() {
        let ifconfig = "en0: flags\n\tinet 192.168.1.20 netmask 0xffffff00\n\tinet6 fe80::1\n";
        let ip = "2: eth0    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0\n";
        assert_eq!(
            inet_addresses_in(ifconfig),
            ["192.168.1.20".parse::<IpAddr>().unwrap()]
        );
        assert_eq!(
            inet_addresses_in(ip),
            ["10.0.0.5".parse::<IpAddr>().unwrap()]
        );
    }

    #[test]
    fn tailnet_range_is_100_64_slash_10() {
        assert!(tailnet_address("100.64.0.1".parse().unwrap()));
        assert!(tailnet_address("100.127.255.254".parse().unwrap()));
        assert!(!tailnet_address("100.128.0.1".parse().unwrap()));
        assert!(tailnet_address("fd7a:115c:a1e0::1".parse().unwrap()));
    }
}
