//! One-time pairing codes (memory only), their attempt limits, and the QR link (spec §4.1).
//! Same rules as Codync's `api/devices.rs`: 10 minutes, at most 5 live codes, 3 attempts a
//! minute per source and 10 in all.

use crate::crypto;
use crate::identity::Identity;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use std::time::{Duration, Instant};

const CODE_TTL_MS: i64 = 10 * 60 * 1000;
const MAX_CODES: usize = 5;
const PER_SOURCE_PER_MINUTE: usize = 3;
const TOTAL_PER_MINUTE: usize = 10;
const MINUTE: Duration = Duration::from_secs(60);

pub fn now_ms() -> i64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

struct Code {
    code: [u8; 16],
    expires_at: i64,
}

#[derive(Default)]
pub struct Codes {
    codes: Vec<Code>,
    attempts: Vec<(String, Instant)>,
}

/// A code just issued, for the QR.
#[derive(Clone, Debug)]
pub struct Issued {
    pub code: String,
    pub expires_at: i64,
}

impl Codes {
    fn prune(&mut self, now: i64) {
        self.codes.retain(|c| c.expires_at > now);
    }

    /// A new code; the oldest goes beyond five.
    pub fn issue(&mut self) -> Issued {
        let now = now_ms();
        self.prune(now);
        if self.codes.len() >= MAX_CODES {
            self.codes.remove(0);
        }
        let code = crypto::random::<16>();
        let expires_at = now + CODE_TTL_MS;
        self.codes.push(Code { code, expires_at });
        Issued { code: crypto::b64(&code), expires_at }
    }

    /// The live codes as relay ACL offers: `(offerId, expiresAt)`.
    pub fn offers(&mut self) -> Vec<(String, i64)> {
        self.prune(now_ms());
        self.codes.iter().map(|c| (crypto::offer_id(&c.code), c.expires_at)).collect()
    }

    /// Whether any code is unused and unexpired.
    pub fn open(&mut self) -> bool {
        self.prune(now_ms());
        !self.codes.is_empty()
    }

    /// Counts a `pair` attempt from `source`; false when over the limit.
    pub fn attempt(&mut self, source: &str) -> bool {
        let now = Instant::now();
        self.attempts.retain(|(_, t)| now.duration_since(*t) < MINUTE);
        let from_source = self.attempts.iter().filter(|(s, _)| s == source).count();
        if from_source >= PER_SOURCE_PER_MINUTE || self.attempts.len() >= TOTAL_PER_MINUTE {
            return false;
        }
        self.attempts.push((source.to_owned(), now));
        true
    }

    pub fn valid(&mut self, code: &str) -> bool {
        self.find(code).is_some()
    }

    /// Uses up `code` if it is valid.
    pub fn redeem(&mut self, code: &str) -> bool {
        self.find(code).map(|i| self.codes.remove(i)).is_some()
    }

    /// Constant time over every live code.
    fn find(&mut self, code: &str) -> Option<usize> {
        self.prune(now_ms());
        let given = crypto::unb64_n::<16>(code).ok()?;
        let mut found = None;
        for (i, c) in self.codes.iter().enumerate() {
            if crypto::ct_eq(&c.code, &given) {
                found = Some(i);
            }
        }
        found
    }
}

/// Characters left as they are in a query value; everything else is percent-encoded.
const QUERY: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'~');

/// The pairing link the QR carries: `<scheme>://pair?v=3&…` (spec §4.1). `scheme` is the
/// iPhone app's URL scheme; `urls` are the direct addresses, best first.
pub fn link(scheme: &str, identity: &Identity, name: &str, code: &str, urls: &[String], cloud: Option<&str>) -> String {
    let enc = |s: &str| utf8_percent_encode(s, QUERY).to_string();
    let mut link = format!(
        "{scheme}://pair?v=3&name={}&id={}&sk={}&bk={}&code={}&urls={}",
        enc(name),
        identity.computer_id(),
        identity.sign_pub_b64(),
        identity.box_pub_b64(),
        code,
        enc(&urls.join(",")),
    );
    if let Some(cloud) = cloud {
        link.push_str(&format!("&cloud={}", enc(cloud)));
    }
    link
}

/// The pairing link as a QR code, an SVG the settings page can show as an image.
pub fn qr_svg(link: &str) -> Option<String> {
    let code = qrcode::QrCode::with_error_correction_level(link, qrcode::EcLevel::M).ok()?;
    Some(code.render::<qrcode::render::svg::Color<'_>>().min_dimensions(240, 240).quiet_zone(true).build())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_one_time_and_capped() {
        let mut codes = Codes::default();
        assert!(!codes.open());
        let first = codes.issue();
        assert!(codes.open());
        assert!(codes.valid(&first.code));
        assert!(codes.redeem(&first.code));
        assert!(!codes.redeem(&first.code));
        let issued: Vec<Issued> = (0..6).map(|_| codes.issue()).collect();
        assert!(!codes.valid(&issued[0].code), "the oldest goes beyond five");
        assert!(codes.valid(&issued[5].code));
        assert!(!codes.valid("not a code"));
    }

    #[test]
    fn attempts_are_limited() {
        let mut codes = Codes::default();
        assert!((0..3).all(|_| codes.attempt("10.0.0.2")));
        assert!(!codes.attempt("10.0.0.2"));
        assert!((0..7).all(|i| codes.attempt(&format!("10.0.1.{i}"))));
        assert!(!codes.attempt("10.0.2.1"), "ten in all");
    }

    #[test]
    fn link_has_what_the_app_checks() {
        let dir = crate::files::temp_dir("link");
        let id = Identity::load_or_create(&dir).unwrap();
        let urls = vec!["http://100.64.0.5:19223".to_owned(), "http://192.168.1.4:19223".to_owned()];
        let l = link("irgatos", &id, "Turel's Mac", "AAAAAAAAAAAAAAAAAAAAAA", &urls, None);
        assert!(l.starts_with("irgatos://pair?v=3&name=Turel%27s%20Mac&id="));
        assert!(l.contains(&format!("&sk={}&bk={}", id.sign_pub_b64(), id.box_pub_b64())));
        assert!(l.contains("&urls=http%3A%2F%2F100.64.0.5%3A19223%2Chttp%3A%2F%2F192.168.1.4%3A19223"));
        assert!(!l.contains("cloud="));
        assert!(qr_svg(&l).is_some_and(|svg| svg.starts_with("<?xml") && svg.contains("<svg")));
    }
}
