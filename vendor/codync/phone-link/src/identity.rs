//! This computer's long-term keys: an Ed25519 signing key (its identity; the computer id
//! is derived from it) and an X25519 box key (offline mailbox). Same file format as
//! Codync's `host/src/remote/identity.rs` (spec §3.1), kept in `identity.json` (0600).

use crate::crypto::{self, b64};
use anyhow::{Context, Result, bail};
use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use x25519_dalek::StaticSecret;

const FILE: &str = "identity.json";

pub struct Identity {
    sign: SigningKey,
    box_secret: StaticSecret,
}

#[derive(Serialize, Deserialize)]
struct File {
    v: u32,
    sign: String,
    #[serde(rename = "box")]
    box_key: String,
}

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

impl Identity {
    /// Reads `identity.json`; `None` when this computer has none yet. A damaged file is an
    /// error, never silently replaced: that would make this a different computer.
    pub fn load(dir: &Path) -> Result<Option<Self>> {
        let p = path(dir);
        let text = match std::fs::read_to_string(&p) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).with_context(|| format!("reading {}", p.display())),
        };
        let parse = || -> Result<Self> {
            let f: File = serde_json::from_str(&text)?;
            if f.v != 1 {
                bail!("unsupported version {}", f.v);
            }
            Ok(Self {
                sign: SigningKey::from_bytes(&crypto::unb64_n(&f.sign)?),
                box_secret: StaticSecret::from(crypto::unb64_n::<32>(&f.box_key)?),
            })
        };
        parse().map(Some).with_context(|| {
            format!(
                "{} is damaged; restore it, or delete it to become a new computer (every phone pairs again)",
                p.display()
            )
        })
    }

    pub fn load_or_create(dir: &Path) -> Result<Self> {
        if let Some(id) = Self::load(dir)? {
            return Ok(id);
        }
        std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        let id = Self {
            sign: SigningKey::from_bytes(&crypto::random()),
            box_secret: StaticSecret::from(crypto::random::<32>()),
        };
        let file = File { v: 1, sign: b64(id.sign.as_bytes()), box_key: b64(id.box_secret.as_bytes()) };
        crate::files::write_private_atomic(&path(dir), serde_json::to_string(&file)?.as_bytes())?;
        Ok(id)
    }

    pub fn sign_pub(&self) -> [u8; 32] {
        self.sign.verifying_key().to_bytes()
    }

    pub fn box_pub(&self) -> [u8; 32] {
        crypto::x25519_pub(&self.box_secret)
    }

    pub fn sign_pub_b64(&self) -> String {
        b64(&self.sign_pub())
    }

    pub fn box_pub_b64(&self) -> String {
        b64(&self.box_pub())
    }

    pub fn cid_raw(&self) -> [u8; 16] {
        crypto::computer_id_raw(&self.sign_pub())
    }

    pub fn computer_id(&self) -> String {
        crypto::computer_id(&self.sign_pub())
    }

    pub fn sign(&self, msg: &[u8]) -> [u8; 64] {
        crypto::sign(&self.sign, msg)
    }

    /// `Codync-Sig` for a request to `authority` (lowercase host, with a non-default port).
    pub fn sign_request(&self, method: &str, authority: &str, path_query: &str, body: &[u8]) -> String {
        let ts = crate::pairing::now_ms();
        let nonce = b64(&crypto::random::<16>());
        let input = crypto::request_sig_input(method, authority, path_query, ts, &nonce, body);
        crypto::request_sig_header(&self.sign, ts, &nonce, &input)
    }

    /// For opening mailbox blobs.
    pub fn box_secret(&self) -> &StaticSecret {
        &self.box_secret
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn created_once_private_and_stable() {
        let dir = crate::files::temp_dir("id");
        assert!(Identity::load(&dir).unwrap().is_none());
        let a = Identity::load_or_create(&dir).unwrap();
        let b = Identity::load_or_create(&dir).unwrap();
        assert_eq!(a.computer_id(), b.computer_id());
        assert_eq!(a.box_pub(), b.box_pub());
        assert_eq!(a.computer_id().len(), 22);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(dir.join(FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn damaged_file_is_an_error_not_a_new_identity() {
        let dir = crate::files::temp_dir("id");
        std::fs::write(dir.join(FILE), "{\"v\":1,\"sign\":\"nope\"}").unwrap();
        assert!(Identity::load_or_create(&dir).is_err());
        assert_eq!(std::fs::read_to_string(dir.join(FILE)).unwrap(), "{\"v\":1,\"sign\":\"nope\"}");
    }
}
