//! Phones allowed on this computer, kept in `devices.json` (0600). Every phone is paired in
//! person (QR); there are no accounts, leases or cloud grants.

use crate::files::write_private_atomic;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tokio::sync::watch;

const FILE: &str = "devices.json";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// The phone's Ed25519 public key, b64url: its identity.
    pub key: String,
    pub name: String,
    /// `ios`, `android` or `macos`.
    pub platform: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
}

pub struct Devices {
    path: PathBuf,
    map: Mutex<BTreeMap<String, Device>>,
    /// Bumped whenever a device is removed, so open channels re-check theirs.
    changed: watch::Sender<u64>,
}

#[derive(Serialize, Deserialize, Default)]
struct File {
    devices: Vec<Device>,
}

impl Devices {
    pub fn open(dir: &Path) -> Result<Self> {
        let path = dir.join(FILE);
        let map = match std::fs::read_to_string(&path) {
            Ok(text) => {
                let f: File = serde_json::from_str(&text).with_context(|| format!("{} is damaged", path.display()))?;
                f.devices.into_iter().map(|d| (d.key.clone(), d)).collect()
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        Ok(Self { path, map: Mutex::new(map), changed: watch::channel(0).0 })
    }

    pub fn get(&self, key: &str) -> Option<Device> {
        self.lock().get(key).cloned()
    }

    pub fn list(&self) -> Vec<Device> {
        self.lock().values().cloned().collect()
    }

    pub fn put(&self, device: Device) -> Result<()> {
        let mut map = self.lock();
        map.insert(device.key.clone(), device);
        self.save(&map)
    }

    /// Removes a phone; its open channels close (`revoked`).
    pub fn remove(&self, key: &str) -> Result<bool> {
        let mut map = self.lock();
        let removed = map.remove(key).is_some();
        if removed {
            self.save(&map)?;
            self.changed.send_modify(|n| *n += 1);
        }
        Ok(removed)
    }

    /// Records that `key` just connected. Not worth failing a channel over.
    pub fn touch(&self, key: &str, now: i64) {
        let mut map = self.lock();
        if let Some(d) = map.get_mut(key) {
            d.last_seen_at = Some(now);
            let _ = self.save(&map);
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Device>> {
        self.map.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn save(&self, map: &BTreeMap<String, Device>) -> Result<()> {
        let f = File { devices: map.values().cloned().collect() };
        write_private_atomic(&self.path, serde_json::to_string_pretty(&f)?.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phone(key: &str) -> Device {
        Device { key: key.into(), name: "iPhone".into(), platform: "ios".into(), created_at: 1, last_seen_at: None }
    }

    #[test]
    fn kept_across_opens_and_removal_is_announced() {
        let dir = crate::files::temp_dir("dev");
        let devices = Devices::open(&dir).unwrap();
        devices.put(phone("a")).unwrap();
        devices.put(phone("b")).unwrap();
        let changed = devices.subscribe();
        assert!(devices.remove("a").unwrap());
        assert!(changed.has_changed().unwrap());
        assert!(!devices.remove("a").unwrap());
        let again = Devices::open(&dir).unwrap();
        assert_eq!(again.list(), vec![phone("b")]);
    }
}
