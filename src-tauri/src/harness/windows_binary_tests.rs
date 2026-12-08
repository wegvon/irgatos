use super::*;

#[test]
fn configured_binary_path_accepts_windows_shim_extension() {
    let dir = std::env::temp_dir().join(format!(
        "irgat-configured-windows-binary-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let shim = dir.join("codex.cmd");
    std::fs::write(&shim, b"@echo off\r\necho codex-cli 0.156.1\r\n").unwrap();
    let shim_path = shim.to_string_lossy().into_owned();

    assert_eq!(
        resolve_harness_binary_override("codex", &shim_path),
        Ok(shim.clone())
    );
    assert!(is_resolved_harness_binary(
        &shim_path,
        Some("codex"),
        Some(&shim_path)
    ));

    std::fs::remove_dir_all(dir).unwrap();
}
