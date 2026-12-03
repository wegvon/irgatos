//! Small file helpers: private (0600) atomic writes.

use anyhow::{Context, Result};
use std::path::Path;

/// Writes `path` readable by this user only, through a temporary file and a rename.
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write as _;
    let tmp = path.with_extension("tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp).with_context(|| format!("creating {}", tmp.display()))?;
    #[cfg(unix)]
    {
        // `mode` only applies to new files: a leftover tmp keeps its old permissions.
        use std::os::unix::fs::PermissionsExt as _;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
}

#[cfg(test)]
pub fn temp_dir(tag: &str) -> std::path::PathBuf {
    let n = crate::crypto::b64(&crate::crypto::random::<8>());
    let dir = std::env::temp_dir().join(format!("irgatos-phone-{tag}-{n}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
