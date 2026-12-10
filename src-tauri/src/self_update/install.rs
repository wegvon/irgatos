use super::*;

// ---------------------------------------------------------------------------
// Install (macOS)

pub(super) fn running_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    exe.ancestors()
        .find(|path| path.extension().is_some_and(|ext| ext == "app"))
        .map(Path::to_path_buf)
}

/// Update in place when the app already lives in an Applications folder;
/// anything else (a DMG, a translocated download, a dev build) installs into
/// `/Applications` so the next launch from the Dock gets the new version.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn install_target(
    running: Option<&Path>,
    product: &str,
    home: Option<&Path>,
) -> PathBuf {
    if let Some(bundle) = running {
        let in_applications = bundle.parent().is_some_and(|parent| {
            parent == Path::new("/Applications")
                || home.is_some_and(|home| parent == home.join("Applications"))
        });
        if in_applications {
            return bundle.to_path_buf();
        }
    }
    PathBuf::from("/Applications").join(format!("{product}.app"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn applescript_string(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', r"\\").replace('"', "\\\""))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn swap_script(source: &Path, target: &Path) -> String {
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Irgatos.app".into());
    let parent = target.parent().unwrap_or(Path::new("/Applications"));
    let pid = std::process::id();
    let staged = parent.join(format!(".{name}.incoming-{pid}"));
    let backup = parent.join(format!(".{name}.previous-{pid}"));
    let [source, target, staged, backup] = [source, target, staged.as_path(), backup.as_path()]
        .map(|p| shell_quote(&p.to_string_lossy()));
    format!(
        "set -e; rm -rf {staged} {backup}; /usr/bin/ditto {source} {staged}; \
         if [ -e {target} ]; then mv {target} {backup}; fi; \
         if ! mv {staged} {target}; then [ -e {backup} ] && mv {backup} {target}; exit 1; fi; \
         rm -rf {backup}"
    )
}

/// Copy `source` next to `target` first so the final swap is two renames on
/// one volume; a running app keeps executing from the renamed-away bundle.
#[cfg(target_os = "macos")]
pub(super) fn swap_bundle(source: &Path, target: &Path) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let script = swap_script(source, target);
    let direct = Command::new("/bin/sh").arg("-c").arg(&script).output();
    match direct {
        Ok(output) if output.status.success() => return Ok(()),
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if !stderr.contains("Permission denied") && !stderr.contains("Operation not permitted")
            {
                return Err(format!(
                    "Couldn't replace {}: {}",
                    target.display(),
                    stderr.trim()
                ));
            }
        }
        Err(error) => return Err(format!("Couldn't run the installer: {error}")),
    }
    // /Applications is admin-writable; a standard account needs a password.
    let apple = format!(
        "do shell script {} with administrator privileges",
        applescript_string(&script)
    );
    let output = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(apple)
        .output()
        .map_err(|error| format!("Couldn't ask for administrator rights: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "Couldn't replace {}: {}",
            target.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(target_os = "macos")]
pub(super) fn bundle_identifier(bundle: &Path) -> Option<String> {
    let plist = bundle.join("Contents").join("Info.plist");
    let output = Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print :CFBundleIdentifier"])
        .arg(plist)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(target_os = "macos")]
pub(super) fn certificate_requirement(bundle: &Path) -> Result<Option<String>, String> {
    let output = Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose=2", "-r-"])
        .arg(bundle)
        .output()
        .map_err(|e| format!("Couldn't inspect the installed signature: {e}"))?;
    if !output.status.success() {
        return Err("Couldn't inspect the installed signing identity; update cancelled".into());
    }
    let details = String::from_utf8_lossy(&output.stderr);
    if details.lines().any(|line| line == "Signature=adhoc") {
        return Ok(None);
    }
    let requirements = String::from_utf8_lossy(&output.stdout);
    requirements
        .lines()
        .find_map(|line| line.trim_start_matches("# ").strip_prefix("designated => "))
        .filter(|requirement| !requirement.is_empty())
        .map(|requirement| Some(requirement.to_owned()))
        .ok_or_else(|| "The installed app has no readable signing requirement".into())
}

/// Keep a certificate-signed installation's identity; only legacy ad-hoc
/// installations may use the ad-hoc repair path.
#[cfg(target_os = "macos")]
pub(super) fn prepare_bundle(app: &AppHandle, bundle: &Path) -> Result<(), String> {
    prepare_bundle_for_update(
        &app.config().identifier,
        bundle,
        running_bundle().as_deref(),
    )
}

#[cfg(target_os = "macos")]
pub(super) fn prepare_bundle_for_update(
    expected: &str,
    bundle: &Path,
    current: Option<&Path>,
) -> Result<(), String> {
    match bundle_identifier(bundle) {
        Some(found) if found == expected => {}
        Some(found) => {
            return Err(format!(
                "The update is {found}, not {expected}; refusing to install it"
            ))
        }
        None => return Err(format!("{} is not an app bundle", bundle.display())),
    }
    let _ = Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(bundle)
        .status();
    let requirement = current.map(certificate_requirement).transpose()?.flatten();
    let mut verify = Command::new("/usr/bin/codesign");
    verify.args(["--verify", "--deep", "--strict"]);
    if let Some(requirement) = &requirement {
        verify.args(["--test-requirement", &format!("={requirement}")]);
    }
    let verified = verify
        .arg(bundle)
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !verified {
        if requirement.is_some() {
            return Err("The update's signature is invalid or uses a different signing identity. Rebuild with this installation's signing certificate; the installed app was kept.".into());
        }
        let signed = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(bundle)
            .status()
            .is_ok_and(|status| status.success());
        if !signed {
            return Err("The update's code signature is broken and re-signing failed".into());
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn find_app(dir: &Path) -> Option<PathBuf> {
    let entries: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .collect();
    let is_app =
        |path: &&PathBuf| path.is_dir() && path.extension().is_some_and(|ext| ext == "app");
    entries.iter().find(is_app).cloned().or_else(|| {
        entries
            .iter()
            .filter(|path| path.is_dir())
            .find_map(|path| find_app(path))
    })
}

#[cfg(target_os = "macos")]
pub(super) fn download(app: &AppHandle, asset: &ReleaseAsset, dest: &Path) -> Result<(), String> {
    use std::io::Write;
    let response = agent()
        .get(&asset.url)
        .call()
        .map_err(|error| format!("Download failed: {error}"))?;
    let total = response
        .header("Content-Length")
        .and_then(|value| value.parse::<u64>().ok())
        .or((asset.size > 0).then_some(asset.size));
    let mut reader = response.into_reader();
    let mut file = std::fs::File::create(dest)
        .map_err(|error| format!("Couldn't create {}: {error}", dest.display()))?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut written: u64 = 0;
    let mut last_percent = -1.0;
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("Download interrupted: {error}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|error| format!("Couldn't write the download: {error}"))?;
        written += read as u64;
        if let Some(total) = total.filter(|total| *total > 0) {
            let percent = ((written as f64 / total as f64) * 100.0).min(100.0).floor();
            if percent > last_percent {
                last_percent = percent;
                emit(
                    app,
                    "downloading",
                    format!("Downloading {}", asset.name),
                    Some(percent),
                );
            }
        }
    }
    if let Some(total) = total.filter(|total| *total > 0) {
        if written != total {
            return Err(format!(
                "Download was cut short ({written} of {total} bytes)"
            ));
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn unpack(asset: &ReleaseAsset, file: &Path, work: &Path) -> Result<PathBuf, String> {
    let extracted = work.join("extracted");
    std::fs::create_dir_all(&extracted).map_err(|error| error.to_string())?;
    match asset.kind {
        AssetKind::AppArchive => {
            let status = Command::new("/usr/bin/tar")
                .arg("-xzf")
                .arg(file)
                .arg("-C")
                .arg(&extracted)
                .status()
                .map_err(|error| format!("Couldn't unpack the update: {error}"))?;
            if !status.success() {
                return Err("Couldn't unpack the update archive".into());
            }
            find_app(&extracted).ok_or_else(|| "The update archive has no .app inside".into())
        }
        AssetKind::Dmg => {
            let mount = work.join("mount");
            std::fs::create_dir_all(&mount).map_err(|error| error.to_string())?;
            let attached = Command::new("/usr/bin/hdiutil")
                .args([
                    "attach",
                    "-nobrowse",
                    "-readonly",
                    "-noautoopen",
                    "-mountpoint",
                ])
                .arg(&mount)
                .arg(file)
                .output()
                .map_err(|error| format!("Couldn't open the disk image: {error}"))?;
            if !attached.status.success() {
                return Err(format!(
                    "Couldn't open the disk image: {}",
                    String::from_utf8_lossy(&attached.stderr).trim()
                ));
            }
            let copied = find_app(&mount)
                .ok_or_else(|| "The disk image has no .app inside".to_string())
                .and_then(|app| {
                    let dest = extracted.join(app.file_name().unwrap_or_default());
                    let status = Command::new("/usr/bin/ditto")
                        .arg(&app)
                        .arg(&dest)
                        .status()
                        .map_err(|error| error.to_string())?;
                    if status.success() {
                        Ok(dest)
                    } else {
                        Err("Couldn't copy the app out of the disk image".into())
                    }
                });
            let _ = Command::new("/usr/bin/hdiutil")
                .args(["detach", "-force"])
                .arg(&mount)
                .status();
            copied
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn work_dir() -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default();
    let dir = std::env::temp_dir().join(format!("irgatos-update-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("Couldn't create a work folder: {error}"))?;
    Ok(dir)
}

#[cfg(target_os = "macos")]
pub(super) fn product_name(app: &AppHandle) -> String {
    app.config()
        .product_name
        .clone()
        .unwrap_or_else(|| "Irgatos".into())
}

#[cfg(target_os = "macos")]
pub(super) fn install_bundle(app: &AppHandle, bundle: &Path) -> Result<PathBuf, String> {
    prepare_bundle(app, bundle)?;
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let target = install_target(
        running_bundle().as_deref(),
        &product_name(app),
        home.as_deref(),
    );
    emit(
        app,
        "installing",
        format!("Installing into {}", target.display()),
        None,
    );
    swap_bundle(bundle, &target)?;
    // The copy may have picked quarantine back up from the staging folder.
    let _ = Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(&target)
        .status();
    Ok(target)
}

#[cfg(target_os = "macos")]
pub(super) fn install_release(
    app: &AppHandle,
    repo: &str,
    asset: &ReleaseAsset,
) -> Result<PathBuf, String> {
    if !is_release_download(&asset.url, repo) {
        return Err(format!(
            "{} is not a release download from {repo}",
            asset.url
        ));
    }
    let work = work_dir()?;
    let result = (|| {
        let file = work.join(&asset.name);
        emit(
            app,
            "downloading",
            format!("Downloading {}", asset.name),
            Some(0.0),
        );
        download(app, asset, &file)?;
        emit(app, "installing", "Unpacking the update", None);
        let bundle = unpack(asset, &file, &work)?;
        install_bundle(app, &bundle)
    })();
    let _ = std::fs::remove_dir_all(&work);
    result
}

#[cfg(target_os = "macos")]
pub(super) fn built_bundle(dir: &Path, product: &str) -> Option<PathBuf> {
    let bundle = dir
        .join("target")
        .join("release")
        .join("bundle")
        .join("macos")
        .join(format!("{product}.app"));
    bundle.is_dir().then_some(bundle)
}

#[cfg(target_os = "macos")]
pub(super) fn source_build_config(identity: Option<&str>) -> Result<String, String> {
    let mut config = serde_json::json!({"bundle":{"createUpdaterArtifacts":false}});
    if let Some(identity) = identity {
        let identity = identity.trim();
        if identity.is_empty() || identity == "-" {
            return Err("Configure a persistent code-signing identity; ad-hoc signing would reset macOS permissions".into());
        }
        config["bundle"]["macOS"] = serde_json::json!({"signingIdentity":identity});
    }
    Ok(config.to_string())
}

#[cfg(target_os = "macos")]
pub(super) fn local_signing_identity() -> Result<Option<String>, String> {
    if let Ok(identity) = std::env::var("APPLE_SIGNING_IDENTITY") {
        return Ok(Some(identity));
    }
    let Some(home) = std::env::var_os("HOME") else {
        return Ok(None);
    };
    match std::fs::read_to_string(PathBuf::from(home).join(".irgatos/macos-signing-identity")) {
        Ok(identity) => Ok(Some(identity)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Couldn't read the local signing identity: {error}")),
    }
}

#[cfg(target_os = "macos")]
pub(super) fn install_source(app: &AppHandle, configured: Option<&str>) -> Result<PathBuf, String> {
    let identity = local_signing_identity()?;
    let build_config = source_build_config(identity.as_deref())?;
    if identity.is_none()
        && running_bundle()
            .map(|bundle| certificate_requirement(&bundle))
            .transpose()?
            .flatten()
            .is_some()
    {
        return Err("Set APPLE_SIGNING_IDENTITY to this installation's signing certificate before rebuilding".into());
    }
    let dir = resolve_source_dir(configured)
        .ok_or_else(|| "No Irgatos source checkout found on this Mac".to_string())?;
    emit(app, "pulling", format!("Fetching {}", dir.display()), None);
    let state = source_state(&dir, BUILD_COMMIT, true)?;
    if let Some(error) = &state.fetch_error {
        emit(
            app,
            "pulling",
            format!("Fetch failed, building local commits: {error}"),
            None,
        );
    }
    if state.diverged {
        return Err(format!(
            "{} has {} local commit(s) that {} doesn't, and is {} behind it. Merge or rebase it in a terminal first.",
            state.branch,
            state.ahead,
            state.upstream.as_deref().unwrap_or("its upstream"),
            state.behind
        ));
    }
    if let (true, Some(upstream)) = (state.behind > 0, state.upstream.as_deref()) {
        emit(
            app,
            "pulling",
            format!("Fast-forwarding {} to {upstream}", state.branch),
            None,
        );
        // --autostash keeps uncommitted edits (and Cargo's lockfile touch-ups).
        git_with_timeout(
            &dir,
            &["merge", "--ff-only", "--autostash", upstream],
            Duration::from_secs(120),
        )
        .map_err(|error| format!("Couldn't fast-forward {}: {error}", state.branch))?;
    }
    let head = git(&dir, &["rev-parse", "HEAD"])?;
    let lock_changed = head != state.head
        && git(
            &dir,
            &[
                "diff",
                "--name-only",
                &state.head,
                &head,
                "--",
                "package-lock.json",
            ],
        )
        .is_ok_and(|changed| !changed.is_empty());
    let npm = crate::harness::resolve_gui_binary("npm")
        .ok_or_else(|| "npm isn't installed or isn't on your login shell's PATH".to_string())?;
    let npm_command = |args: &[&str]| {
        let mut cmd = Command::new(&npm);
        cmd.args(args).current_dir(&dir);
        crate::harness::apply_gui_env(&mut cmd);
        cmd
    };
    if lock_changed || !dir.join("node_modules").is_dir() {
        emit(app, "building", "Installing npm dependencies", None);
        run_streaming(npm_command(&["ci"]), NPM_CI_TIMEOUT, |line| {
            emit(app, "building", line, None)
        })?;
    }
    emit(
        app,
        "building",
        "Building Irgatos (this takes a few minutes)",
        None,
    );
    // Preserve the local certificate without requiring a separate updater key.
    run_streaming(
        npm_command(&[
            "run",
            "tauri",
            "--",
            "build",
            "--bundles",
            "app",
            "--config",
            &build_config,
        ]),
        BUILD_TIMEOUT,
        |line| emit(app, "building", line, None),
    )?;
    let product = product_name(app);
    let bundle = built_bundle(&dir, &product).ok_or_else(|| {
        format!(
            "The build finished but {} wasn't produced",
            dir.join("target/release/bundle/macos")
                .join(format!("{product}.app"))
                .display()
        )
    })?;
    install_bundle(app, &bundle)
}

#[cfg(target_os = "macos")]
pub(super) fn schedule_relaunch(bundle: &Path) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(r#"while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; sleep 0.5; exec /usr/bin/open "$2""#)
        .arg("irgatos-relaunch")
        .arg(std::process::id().to_string())
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    cmd.spawn()
        .map(|_| ())
        .map_err(|error| format!("Couldn't schedule the relaunch: {error}"))
}
