use super::*;

#[test]
fn npm_shell_shim_does_not_hide_windows_launcher() {
    let dir = std::env::temp_dir().join(format!("irgat-launcher-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let bare = dir.join("agent");
    let cmd = dir.join("agent.cmd");
    std::fs::write(&bare, b"#!/bin/sh\n").unwrap();
    std::fs::write(&cmd, b"@echo off\n").unwrap();
    assert_eq!(existing_binary(bare.clone()), Some(cmd.clone()));
    std::fs::remove_file(&cmd).unwrap();
    assert_eq!(existing_binary(bare.clone()), None);
    std::fs::remove_file(bare).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
