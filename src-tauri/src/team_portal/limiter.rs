//! Login rate limits: per client, per network and for everyone together.

use std::collections::{HashMap, VecDeque};

/// Failed logins one client may make per window before it is turned away.
pub(super) const MAX_FAILURES: usize = 5;
/// Failed logins from everyone together per window, against a spread-out guess.
/// Failed logins from one network (/24 or /64) per window: a guesser who
/// rotates addresses within it is held up without blocking anyone else.
pub(super) const MAX_SUBNET_FAILURES: usize = 20;
/// Failed logins from everyone together per window. High, so one visitor
/// cannot cheaply lock every staff member out; the per-code entropy (60
/// bits) is what stops a distributed guess.
pub(super) const MAX_GLOBAL_FAILURES: usize = 1000;
pub(super) const FAILURE_WINDOW_MS: u64 = 60_000;
/// Clients whose failures are tracked at once.
const MAX_TRACKED_CLIENTS: usize = 10_000;

/// The network a client address belongs to: its /24, or /64 for IPv6.
pub(super) fn subnet(client: &str) -> String {
    match client.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            let [a, b, c, _] = ip.octets();
            format!("{a}.{b}.{c}.0/24")
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            let s = ip.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
        Err(_) => client.to_string(),
    }
}

#[derive(Default)]
pub(super) struct Limiter {
    clients: HashMap<String, VecDeque<u64>>,
    global: VecDeque<u64>,
}

impl Limiter {
    fn prune(times: &mut VecDeque<u64>, now: u64) {
        while times
            .front()
            .is_some_and(|at| now.saturating_sub(*at) >= FAILURE_WINDOW_MS)
        {
            times.pop_front();
        }
    }

    /// Seconds to wait, when `client` or everyone has failed too often.
    pub fn blocked(&mut self, client: &str, now: u64) -> Option<u64> {
        Self::prune(&mut self.global, now);
        let wait = |oldest: Option<&u64>| {
            oldest.map(|at| {
                (FAILURE_WINDOW_MS - now.saturating_sub(*at))
                    .div_ceil(1000)
                    .max(1)
            })
        };
        if self.global.len() >= MAX_GLOBAL_FAILURES {
            return wait(self.global.front());
        }
        for (key, max) in [
            (subnet(client), MAX_SUBNET_FAILURES),
            (client.to_string(), MAX_FAILURES),
        ] {
            if let Some(times) = self.clients.get_mut(&key) {
                Self::prune(times, now);
                if times.len() >= max {
                    return wait(times.front());
                }
            }
        }
        None
    }

    pub fn fail(&mut self, client: &str, now: u64) {
        if self.clients.len() >= MAX_TRACKED_CLIENTS {
            self.clients.retain(|_, times| {
                Self::prune(times, now);
                !times.is_empty()
            });
        }
        let mut keys = vec![client.to_string(), subnet(client)];
        keys.dedup();
        for key in keys {
            self.clients.entry(key).or_default().push_back(now);
        }
        self.global.push_back(now);
    }
}
