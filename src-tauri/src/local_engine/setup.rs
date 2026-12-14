//! What the host needs on disk and how it is launched.

use super::*;

pub(super) fn parse_node_major(version: &str) -> Option<u32> {
    version
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

pub(super) fn node_binary() -> Result<PathBuf, String> {
    const MISSING: &str =
        "The local engine needs Node.js 24 or newer. Install it, then turn the local engine on again.";
    let node = crate::harness::resolve_gui_binary("node").ok_or(MISSING)?;
    let output = Command::new(&node)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .map_err(|_| MISSING)?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    match parse_node_major(&version) {
        Some(major) if major >= MIN_NODE_MAJOR => Ok(node),
        Some(_) => Err(format!(
            "The local engine needs Node.js 24 or newer; {} has {version}.",
            node.display()
        )),
        None => Err(MISSING.into()),
    }
}

/// The host code built into this app; a debug build without it uses the
/// checkout's `npm run host:build` output.
pub(super) fn host_bundle() -> Result<std::borrow::Cow<'static, [u8]>, String> {
    if !crate::remote_ssh::HOST_BUNDLE.is_empty() {
        return Ok(crate::remote_ssh::HOST_BUNDLE.into());
    }
    if cfg!(debug_assertions) {
        let built = Path::new(env!("CARGO_MANIFEST_DIR")).join("../build/host/irgat-host.mjs");
        if let Ok(bytes) = std::fs::read(built) {
            if !bytes.is_empty() {
                return Ok(bytes.into());
            }
        }
    }
    Err("This Irgatos build does not include the host. Rebuild the app with `npm run host:build` first.".into())
}

pub(super) fn write_if_changed(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if std::fs::read(path).ok().as_deref() == Some(bytes) {
        return Ok(());
    }
    crate::state_file::write_atomic(path, bytes)
}

pub(super) fn private_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The servers the user shares with every agent (Settings > MCP), where the
/// engine's providers read them. Rewritten before each command, so a server
/// shared after the engine started reaches the next chat.
pub(super) fn write_shared_mcp(app: &AppHandle) -> Result<PathBuf, String> {
    let path = base_dir(app)?.join("shared-mcp.json");
    let specs = serde_json::to_vec(&crate::shared_mcp::specs(app)).map_err(|e| e.to_string())?;
    write_if_changed(&path, &specs)?;
    Ok(path)
}

pub(super) fn launch(app: &AppHandle) -> Result<Launch, String> {
    let base = base_dir(app)?;
    let runtime = base.join("runtime");
    private_dir(&base)?;
    private_dir(&runtime)?;
    let entry = runtime.join("host.mjs");
    write_if_changed(&entry, &host_bundle()?)?;
    write_if_changed(
        &runtime.join("provider-guard.mjs"),
        crate::remote_ssh::PROVIDER_GUARD,
    )?;
    let program = node_binary()?;
    let mut env = vec![("PATH".to_string(), crate::harness::gui_search_path())];
    if let Some((endpoint, token)) = crate::control::local_engine_grant(app) {
        env.push(("IRGAT_HOST_CONTROL_ENDPOINT".into(), endpoint.clone()));
        env.push(("IRGAT_HOST_CONTROL_TOKEN".into(), token.clone()));
        env.push(("IRGAT_HOST_APP_ENDPOINT".into(), endpoint));
        env.push(("IRGAT_HOST_APP_TOKEN".into(), token));
    }
    if let Ok(file) = write_shared_mcp(app) {
        env.push((
            "IRGAT_HOST_SHARED_MCP_FILE".into(),
            file.to_string_lossy().into_owned(),
        ));
    }
    // Local-engine sessions get the desktop's own code graphs (read only).
    if let Ok(data) = app.path().app_data_dir() {
        env.push((
            "IRGAT_HOST_CODE_GRAPH_DIR".into(),
            data.to_string_lossy().into_owned(),
        ));
    }
    if let Some(hooks) = crate::commit_guard::hooks_dir(app) {
        env.push((
            "IRGAT_HOST_COMMIT_GUARD_HOOKS".into(),
            hooks.to_string_lossy().into_owned(),
        ));
    }
    Ok(Launch {
        program,
        args: vec![
            entry.into_os_string(),
            "serve".into(),
            "--data-dir".into(),
            base.join("host").into_os_string(),
            "--port".into(),
            "0".into(),
            "--local-token-stdin".into(),
        ],
        env,
        log: Some(base.join("host.log")),
    })
}
