use super::*;
use std::cmp::Ordering;

#[test]
#[cfg(target_os = "macos")]
#[ignore = "Requires the approved persistent local signing identity in Keychain"]
fn live_stable_signature_accepts_new_code_and_rejects_ad_hoc_updates() {
    let identity = std::fs::read_to_string(
        Path::new(&std::env::var("HOME").unwrap()).join(".irgatos/macos-signing-identity"),
    )
    .unwrap();
    let root = tempfile::tempdir().unwrap();
    let identifier = "com.irgatos.signing-test";
    let make_bundle = |name: &str, executable: &str, signer: &str| {
        let bundle = root.path().join(format!("{name}.app"));
        let contents = bundle.join("Contents");
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        std::fs::write(contents.join("Info.plist"), format!(
            "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>{identifier}</string><key>CFBundleExecutable</key><string>probe</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"
        )).unwrap();
        std::fs::copy(executable, contents.join("MacOS/probe")).unwrap();
        let signed = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", signer, "--timestamp=none"])
            .arg(&bundle)
            .output()
            .unwrap();
        assert!(
            signed.status.success(),
            "{}",
            String::from_utf8_lossy(&signed.stderr)
        );
        bundle
    };
    let current = make_bundle("current", "/usr/bin/true", identity.trim());
    let update = make_bundle("update", "/usr/bin/false", identity.trim());
    let requirement = |bundle: &Path| {
        let output = Command::new("/usr/bin/codesign")
            .args(["--display", "-r-"])
            .arg(bundle)
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    };
    assert_eq!(requirement(&current), requirement(&update));
    prepare_bundle_for_update(identifier, &update, Some(&current)).unwrap();
    let ad_hoc = make_bundle("ad-hoc", "/usr/bin/true", "-");
    assert!(prepare_bundle_for_update(identifier, &ad_hoc, Some(&current)).is_err());
    prepare_bundle_for_update(identifier, &update, Some(&ad_hoc)).unwrap();
    std::fs::write(update.join("Contents/MacOS/probe"), "tampered").unwrap();
    assert!(prepare_bundle_for_update(identifier, &update, Some(&current)).is_err());
}

#[test]
#[cfg(target_os = "macos")]
fn source_rebuild_preserves_the_configured_signer_and_rejects_ad_hoc() {
    let config: Value =
        serde_json::from_str(&source_build_config(Some("  certificate-id\n")).unwrap()).unwrap();
    assert_eq!(
        config["bundle"]["macOS"]["signingIdentity"],
        "certificate-id"
    );
    assert_eq!(config["bundle"]["createUpdaterArtifacts"], false);
    assert!(source_build_config(Some("-")).is_err());
    assert!(source_build_config(Some(" ")).is_err());
    let legacy: Value = serde_json::from_str(&source_build_config(None).unwrap()).unwrap();
    assert!(legacy["bundle"].get("macOS").is_none());
}

#[test]
fn versions_compare_semantically() {
    assert_eq!(compare_versions("0.2.0", "0.1.9"), Some(Ordering::Greater));
    assert_eq!(
        compare_versions("v0.10.0", "0.9.0"),
        Some(Ordering::Greater)
    );
    assert_eq!(compare_versions("0.1", "0.1.0"), Some(Ordering::Equal));
    assert_eq!(
        compare_versions("v0.1.0", "0.1.0+abc"),
        Some(Ordering::Equal)
    );
    assert_eq!(
        compare_versions("0.1.0", "0.1.0-beta.2"),
        Some(Ordering::Greater)
    );
    assert_eq!(
        compare_versions("0.1.0-beta.10", "0.1.0-beta.2"),
        Some(Ordering::Greater)
    );
    assert_eq!(
        compare_versions("0.1.0-alpha", "0.1.0-1"),
        Some(Ordering::Greater)
    );
    assert_eq!(compare_versions("nightly", "0.1.0"), None);
    assert_eq!(compare_versions("0.1.0.4", "0.1.0"), None);
}

#[test]
fn slugs_come_from_urls_remotes_and_plain_text() {
    for (input, expected) in [
        ("wegvon/irgatos", Some("wegvon/irgatos")),
        (" wegvon/irgatos ", Some("wegvon/irgatos")),
        (
            "https://github.com/turel/irgatos-fork.git",
            Some("turel/irgatos-fork"),
        ),
        (
            "https://x-access-token:abc@github.com/wegvon/irgatos",
            Some("wegvon/irgatos"),
        ),
        ("git@github.com:wegvon/irgatos.git", Some("wegvon/irgatos")),
        (
            "ssh://git@github.com/wegvon/irgatos.git",
            Some("wegvon/irgatos"),
        ),
        (
            "https://github.com/wegvon/irgatos/releases/tag/v0.2.0",
            Some("wegvon/irgatos"),
        ),
        ("https://gitlab.com/wegvon/irgatos.git", None),
        ("wegvon/irgatos/extra", None),
        ("wegvon", None),
        ("../etc", None),
    ] {
        assert_eq!(normalize_slug(input).as_deref(), expected, "{input}");
    }
}

#[test]
fn the_upstream_is_never_a_candidate() {
    let repos = candidate_repos(
        Some("cretou/irgatos"),
        Some("CRETOU/irgatos"),
        Some("git@github.com:hardbeat920/irgatos.git"),
    );
    assert_eq!(repos, vec!["wegvon/irgatos"]);
    assert!(repos
        .iter()
        .all(|repo| !repo.to_ascii_lowercase().contains("cretou")));
    assert!(!is_release_download(
        "https://github.com/cretou/irgatos/releases/download/v1.0.0/Irgatos.app.tar.gz",
        "cretou/irgatos"
    ));
}

#[test]
fn candidates_put_overrides_first_and_dedupe() {
    assert_eq!(
        candidate_repos(
            Some("turel/irgatos-fork"),
            None,
            Some("https://github.com/wegvon/irgatos.git")
        ),
        vec!["turel/irgatos-fork", "wegvon/irgatos"]
    );
    assert_eq!(
        candidate_repos(None, None, Some("git@github.com:someone/else.git")),
        vec!["wegvon/irgatos", "someone/else"]
    );
    assert_eq!(candidate_repos(None, None, None), DEFAULT_REPOS.to_vec());
}

#[test]
fn downloads_must_come_from_the_checked_release() {
    let url = "https://github.com/wegvon/irgatos/releases/download/v0.2.0/Irgatos_0.2.0_aarch64.app.tar.gz";
    assert!(is_release_download(url, "wegvon/irgatos"));
    assert!(is_release_download(url, "WEGVON/Irgatos"));
    assert!(!is_release_download(url, "wegvon/irgatos-old"));
    assert!(!is_release_download(
        "https://evil.example/Irgatos.app.tar.gz",
        "wegvon/irgatos"
    ));
    assert!(!is_release_download(
        "https://github.com/wegvon/irgatos/releases/download/",
        "wegvon/irgatos"
    ));
}

fn asset(name: &str) -> ReleaseAsset {
    let kind = if name.ends_with(".dmg") {
        AssetKind::Dmg
    } else {
        AssetKind::AppArchive
    };
    ReleaseAsset {
        name: name.into(),
        url: format!("https://github.com/wegvon/irgatos/releases/download/v0.2.0/{name}"),
        size: 1,
        kind,
    }
}

#[test]
fn picks_the_archive_for_this_architecture() {
    let assets = [
        asset("Irgatos_0.2.0_aarch64.dmg"),
        asset("Irgatos_0.2.0_x64.dmg"),
        asset("Irgatos_0.2.0_x64.app.tar.gz"),
        asset("Irgatos_0.2.0_aarch64.app.tar.gz"),
    ];
    assert_eq!(
        select_mac_asset(&assets, "aarch64").unwrap().name,
        "Irgatos_0.2.0_aarch64.app.tar.gz"
    );
    assert_eq!(
        select_mac_asset(&assets, "x86_64").unwrap().name,
        "Irgatos_0.2.0_x64.app.tar.gz"
    );
}

#[test]
fn falls_back_to_dmg_universal_and_legacy_names() {
    let dmg_only = [
        asset("Irgatos_0.2.0_x64.dmg"),
        asset("Irgatos_0.2.0_aarch64.dmg"),
    ];
    assert_eq!(
        select_mac_asset(&dmg_only, "aarch64").unwrap().name,
        "Irgatos_0.2.0_aarch64.dmg"
    );
    let legacy = [asset("Irgatos.app.tar.gz"), asset("Irgatos_x64.app.tar.gz")];
    assert_eq!(
        select_mac_asset(&legacy, "aarch64").unwrap().name,
        "Irgatos.app.tar.gz"
    );
    assert_eq!(
        select_mac_asset(&legacy, "x86_64").unwrap().name,
        "Irgatos_x64.app.tar.gz"
    );
    let universal = [asset("Irgatos_0.2.0_universal.dmg")];
    assert!(select_mac_asset(&universal, "x86_64").is_some());
    let arm_only = [asset("Irgatos.app.tar.gz")];
    assert!(select_mac_asset(&arm_only, "x86_64").is_none());
}

#[test]
fn parses_a_github_release() {
    let body = serde_json::json!({
        "tag_name": "v0.2.0",
        "name": "Irgatos 0.2.0",
        "body": "Notes\n\nCommit: 89B88053A1966EAE8B984D21441372041F5A7B63\n",
        "html_url": "https://github.com/wegvon/irgatos/releases/tag/v0.2.0",
        "target_commitish": "main",
        "draft": false,
        "published_at": "2026-10-14T00:00:00Z",
        "assets": [
            { "name": "Irgatos_0.2.0_aarch64.app.tar.gz", "size": 42,
              "browser_download_url": "https://github.com/wegvon/irgatos/releases/download/v0.2.0/Irgatos_0.2.0_aarch64.app.tar.gz" },
            { "name": "Irgatos_0.2.0_aarch64.app.tar.gz.sig", "size": 1,
              "browser_download_url": "https://github.com/wegvon/irgatos/releases/download/v0.2.0/Irgatos_0.2.0_aarch64.app.tar.gz.sig" },
            { "name": "latest.json", "size": 1,
              "browser_download_url": "https://github.com/wegvon/irgatos/releases/download/v0.2.0/latest.json" }
        ]
    });
    // Queried under a former name; GitHub answered for the renamed repo.
    let release = parse_release("wegvon/irgat", &body, "aarch64").unwrap();
    assert_eq!(release.repo, "wegvon/irgatos");
    assert_eq!(release.version, "0.2.0");
    assert_eq!(
        release.commit.as_deref(),
        Some("89b88053a1966eae8b984d21441372041f5a7b63")
    );
    let asset = release.asset.unwrap();
    assert_eq!(asset.kind, AssetKind::AppArchive);
    assert_eq!(asset.size, 42);
    assert!(is_release_download(&asset.url, &release.repo));
}

#[test]
fn ignores_drafts_and_non_version_tags() {
    let draft = serde_json::json!({ "tag_name": "v0.2.0", "draft": true });
    assert!(parse_release("wegvon/irgatos", &draft, "aarch64").is_none());
    let nightly = serde_json::json!({ "tag_name": "nightly" });
    assert!(parse_release("wegvon/irgatos", &nightly, "aarch64").is_none());
}

#[test]
fn installs_in_place_only_from_an_applications_folder() {
    let home = Path::new("/Users/turel");
    assert_eq!(
        install_target(
            Some(Path::new("/Applications/Irgatos.app")),
            "Irgatos",
            Some(home)
        ),
        PathBuf::from("/Applications/Irgatos.app")
    );
    assert_eq!(
        install_target(
            Some(Path::new("/Users/turel/Applications/Irgatos.app")),
            "Irgatos",
            Some(home)
        ),
        PathBuf::from("/Users/turel/Applications/Irgatos.app")
    );
    for elsewhere in [
        "/Volumes/Irgatos/Irgatos.app",
        "/private/var/folders/x/AppTranslocation/1/d/Irgatos.app",
        "/Users/turel/src/irgatos/target/release/bundle/macos/Irgatos.app",
    ] {
        assert_eq!(
            install_target(Some(Path::new(elsewhere)), "Irgatos", Some(home)),
            PathBuf::from("/Applications/Irgatos.app"),
            "{elsewhere}"
        );
    }
    assert_eq!(
        install_target(None, "Irgatos", None),
        PathBuf::from("/Applications/Irgatos.app")
    );
}

// The swap script is a macOS shell script; Windows paths would use `\`.
#[cfg(unix)]
#[test]
fn quoting_survives_hostile_paths() {
    assert_eq!(shell_quote("/tmp/it's here"), r"'/tmp/it'\''s here'");
    assert_eq!(applescript_string(r#"echo "a\b""#), r#""echo \"a\\b\"""#);
    let script = swap_script(
        Path::new("/tmp/x/Irgatos.app"),
        Path::new("/Applications/Irgatos.app"),
    );
    assert!(script.starts_with("set -e;"));
    assert!(script
        .contains("/usr/bin/ditto '/tmp/x/Irgatos.app' '/Applications/.Irgatos.app.incoming-"));
    assert!(script.contains("mv '/Applications/Irgatos.app' '/Applications/.Irgatos.app.previous-"));
}

#[cfg(unix)]
#[test]
fn swap_script_replaces_and_keeps_nothing_behind() {
    let root = std::env::temp_dir().join(format!("irgatos-swap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let source = root.join("new/Irgatos.app/Contents");
    let target = root.join("apps/Irgatos.app");
    std::fs::create_dir_all(&source).unwrap();
    std::fs::write(source.join("marker"), "new").unwrap();
    std::fs::create_dir_all(target.join("Contents")).unwrap();
    std::fs::write(target.join("Contents/marker"), "old").unwrap();
    // ditto is macOS-only; cp -R stands in for it to exercise the renames.
    let script =
        swap_script(&root.join("new/Irgatos.app"), &target).replace("/usr/bin/ditto", "cp -R");
    let status = Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .status()
        .unwrap();
    assert!(status.success());
    assert_eq!(
        std::fs::read_to_string(target.join("Contents/marker")).unwrap(),
        "new"
    );
    let leftovers: Vec<_> = std::fs::read_dir(root.join("apps"))
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(leftovers, vec!["Irgatos.app"]);
    let _ = std::fs::remove_dir_all(&root);
}

fn run(dir: &Path, args: &[&str]) -> String {
    let output = Command::new(crate::harness::tool("git"))
        .args([
            "-c",
            "user.name=Irgatos",
            "-c",
            "user.email=irgatos@example.com",
        ])
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git");
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn commit(dir: &Path, version: &str) -> String {
    std::fs::write(
        dir.join("package.json"),
        format!("{{\"name\":\"irgat-desktop\",\"version\":\"{version}\"}}\n"),
    )
    .unwrap();
    run(dir, &["add", "-A"]);
    run(dir, &["commit", "-q", "-m", &format!("v{version}")]);
    run(dir, &["rev-parse", "HEAD"])
}

#[test]
fn source_state_sees_upstream_commits_and_local_rebuilds() {
    let root = std::env::temp_dir().join(format!("irgatos-source-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let origin = root.join("origin");
    let checkout = root.join("checkout");
    std::fs::create_dir_all(origin.join("src-tauri")).unwrap();
    std::fs::write(origin.join("src-tauri/tauri.conf.json"), "{}").unwrap();
    run(&origin, &["init", "-q"]);
    let built = commit(&origin, "0.1.0");
    run(
        &root,
        &[
            "clone",
            "-q",
            origin.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    assert!(is_irgatos_checkout(&checkout));

    let state = source_state(&checkout, Some(&built), true).unwrap();
    assert_eq!(state.branch, "main");
    assert_eq!(state.upstream.as_deref(), Some("origin/main"));
    assert_eq!((state.new_commits, state.behind, state.ahead), (0, 0, 0));
    assert!(!state.dirty);

    let newer = commit(&origin, "0.2.0");
    let state = source_state(&checkout, Some(&built), true).unwrap();
    assert!(state.fetch_error.is_none());
    assert_eq!((state.new_commits, state.behind, state.ahead), (1, 1, 0));
    assert_eq!(state.target, newer);
    assert_eq!(state.version.as_deref(), Some("0.2.0"));
    assert!(!state.diverged);

    // Pulled but not rebuilt: nothing upstream, yet the build is behind.
    run(&checkout, &["merge", "-q", "--ff-only", "origin/main"]);
    let state = source_state(&checkout, Some(&built), false).unwrap();
    assert_eq!((state.new_commits, state.behind), (1, 0));
    assert_eq!(state.target, newer);

    // An unknown build commit (CI build) falls back to upstream distance.
    let state = source_state(&checkout, Some(&"0".repeat(40)), false).unwrap();
    assert_eq!(state.new_commits, 0);

    commit(&origin, "0.3.0");
    commit(&checkout, "0.2.1-local");
    let state = source_state(&checkout, Some(&built), true).unwrap();
    assert!(state.diverged);
    assert_eq!(state.target, state.head);

    std::fs::write(checkout.join("package.json"), "{}").unwrap();
    assert!(source_state(&checkout, None, false).unwrap().dirty);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn release_commit_reads_notes_or_target() {
    let sha = "89b88053a1966eae8b984d21441372041f5a7b63";
    let targeted = serde_json::json!({ "target_commitish": sha });
    assert_eq!(release_commit(&targeted).as_deref(), Some(sha));
    let noted =
        serde_json::json!({ "target_commitish": "main", "body": format!("- **Commit:** `{sha}`") });
    assert_eq!(release_commit(&noted).as_deref(), Some(sha));
    let none = serde_json::json!({ "target_commitish": "main", "body": "Commit: abc" });
    assert_eq!(release_commit(&none), None);
}

#[test]
fn package_version_reads_package_json() {
    assert_eq!(
        package_version(r#"{"version":"0.2.0"}"#).as_deref(),
        Some("0.2.0")
    );
    assert_eq!(package_version("{}"), None);
}
