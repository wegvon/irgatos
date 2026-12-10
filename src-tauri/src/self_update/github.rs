use super::*;

// ---------------------------------------------------------------------------
// Repositories

pub(super) fn valid_slug_part(part: &str) -> bool {
    !part.is_empty()
        && part != "."
        && part != ".."
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `owner/repo` from a slug, an https/ssh GitHub URL, or an scp-style remote.
pub(super) fn normalize_slug(input: &str) -> Option<String> {
    let text = input.trim().trim_end_matches('/');
    let rest = if let Some(rest) = text.strip_prefix("git@github.com:") {
        rest
    } else if let Some(index) = text.find("github.com/") {
        &text[index + "github.com/".len()..]
    } else if text.contains(':') || text.contains('@') {
        return None;
    } else {
        text
    };
    let mut parts = rest.split('/');
    let owner = parts.next()?;
    let repo = parts.next()?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    // A bare slug must be exactly two segments; URLs may carry more (`/tree/…`).
    if rest == text && parts.next().is_some() {
        return None;
    }
    (valid_slug_part(owner) && valid_slug_part(repo)).then(|| format!("{owner}/{repo}"))
}

pub(super) fn is_blocked(slug: &str) -> bool {
    let owner = slug.split('/').next().unwrap_or_default();
    BLOCKED_OWNERS
        .iter()
        .any(|blocked| owner.eq_ignore_ascii_case(blocked))
}

/// Override, then `IRGATOS_UPDATE_REPO`, then the defaults, then whatever the
/// checkout's remote points at — deduplicated, with the blocked upstream gone.
pub(super) fn candidate_repos(
    configured: Option<&str>,
    env: Option<&str>,
    remote: Option<&str>,
) -> Vec<String> {
    let mut repos: Vec<String> = Vec::new();
    let defaults = DEFAULT_REPOS.iter().map(|repo| Some(*repo));
    for slug in [configured, env]
        .into_iter()
        .chain(defaults)
        .chain([remote])
        .flatten()
        .filter_map(normalize_slug)
    {
        if is_blocked(&slug) || repos.iter().any(|repo| repo.eq_ignore_ascii_case(&slug)) {
            continue;
        }
        repos.push(slug);
    }
    repos
}

/// A download URL must belong to the release the check found, so the
/// frontend cannot be talked into installing an arbitrary bundle.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn is_release_download(url: &str, repo: &str) -> bool {
    let Some(repo) = normalize_slug(repo) else {
        return false;
    };
    if is_blocked(&repo) {
        return false;
    }
    let prefix = format!("https://github.com/{repo}/releases/download/");
    url.len() > prefix.len() && url[..prefix.len()].eq_ignore_ascii_case(&prefix)
}

// ---------------------------------------------------------------------------
// GitHub

pub(super) fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(60))
        .user_agent(USER_AGENT)
        .build()
}

/// Optional: unauthenticated calls work for public repos, a token only lifts
/// the 60-requests-per-hour limit and opens private ones.
pub(super) fn github_token() -> Option<String> {
    for key in ["IRGATOS_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] {
        if let Some(value) = std::env::var(key).ok().filter(|v| !v.trim().is_empty()) {
            return Some(value.trim().to_string());
        }
    }
    let gh = crate::harness::resolve_gui_binary("gh")?;
    let mut cmd = Command::new(gh);
    cmd.args(["auth", "token", "--hostname", "github.com"])
        .env("GH_PROMPT_DISABLED", "1");
    crate::harness::apply_gui_env(&mut cmd);
    let output = output_with_timeout(cmd, Duration::from_secs(5)).ok()?;
    if !output.success {
        return None;
    }
    let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!token.is_empty()).then_some(token)
}

pub(super) fn api_get(
    agent: &ureq::Agent,
    token: Option<&str>,
    path: &str,
) -> Result<Option<Value>, String> {
    let mut request = agent
        .get(&format!("{API_BASE}{path}"))
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28");
    if let Some(token) = token {
        request = request.set("Authorization", &format!("Bearer {token}"));
    }
    match request.call() {
        Ok(response) => {
            let text = response
                .into_string()
                .map_err(|error| format!("GitHub response unreadable: {error}"))?;
            serde_json::from_str(&text)
                .map(Some)
                .map_err(|error| format!("GitHub returned invalid JSON: {error}"))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(ureq::Error::Status(status @ (403 | 429), response)) => {
            let reset = response
                .header("x-ratelimit-remaining")
                .filter(|remaining| *remaining == "0")
                .map(|_| " (rate limit reached; sign in with `gh auth login` to raise it)")
                .unwrap_or_default();
            Err(format!("GitHub refused the request ({status}){reset}"))
        }
        Err(ureq::Error::Status(status, _)) => Err(format!("GitHub returned HTTP {status}")),
        Err(error) => Err(format!("Couldn't reach GitHub: {error}")),
    }
}

pub(super) fn is_commit_sha(text: &str) -> bool {
    text.len() == 40 && text.chars().all(|c| c.is_ascii_hexdigit())
}

/// The release workflow writes `Commit: <sha>` into the notes; a release
/// targeting a SHA directly carries it in `target_commitish`.
pub(super) fn release_commit(body: &Value) -> Option<String> {
    let commitish = body.get("target_commitish").and_then(Value::as_str);
    if let Some(sha) = commitish.filter(|sha| is_commit_sha(sha)) {
        return Some(sha.to_ascii_lowercase());
    }
    body.get("body")
        .and_then(Value::as_str)?
        .lines()
        .filter_map(|line| {
            let line = line.trim().trim_start_matches(['-', '*', ' ']);
            let rest = line.strip_prefix("Commit:")?;
            Some(
                rest.trim_start_matches('*')
                    .trim()
                    .trim_matches('`')
                    .to_string(),
            )
        })
        .find(|sha| is_commit_sha(sha))
        .map(|sha| sha.to_ascii_lowercase())
}

pub(super) fn arch_tokens(arch: &str) -> (&'static [&'static str], &'static [&'static str]) {
    if arch == "aarch64" {
        (&["aarch64", "arm64"], &["x64", "x86_64", "intel"])
    } else {
        (&["x64", "x86_64", "intel"], &["aarch64", "arm64"])
    }
}

/// Prefer the updater archive (no disk image to mount), then the DMG. A
/// `universal` build fits either machine; an unsuffixed name is the legacy
/// Apple Silicon naming (`Irgatos.app.tar.gz`).
pub(super) fn select_mac_asset(assets: &[ReleaseAsset], arch: &str) -> Option<ReleaseAsset> {
    let (mine, others) = arch_tokens(arch);
    for kind in [AssetKind::AppArchive, AssetKind::Dmg] {
        let of_kind: Vec<&ReleaseAsset> = assets.iter().filter(|a| a.kind == kind).collect();
        let lower = |asset: &&ReleaseAsset| asset.name.to_ascii_lowercase();
        if let Some(asset) = of_kind
            .iter()
            .find(|a| mine.iter().any(|token| lower(a).contains(token)))
            .or_else(|| of_kind.iter().find(|a| lower(a).contains("universal")))
            .or_else(|| {
                (arch == "aarch64")
                    .then(|| {
                        of_kind
                            .iter()
                            .find(|a| !others.iter().any(|token| lower(a).contains(token)))
                    })
                    .flatten()
            })
        {
            return Some((*asset).clone());
        }
    }
    None
}

pub(super) fn release_assets(body: &Value) -> Vec<ReleaseAsset> {
    body.get("assets")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|asset| {
            let name = asset.get("name")?.as_str()?.to_string();
            let url = asset.get("browser_download_url")?.as_str()?.to_string();
            let size = asset.get("size").and_then(Value::as_u64).unwrap_or(0);
            let lower = name.to_ascii_lowercase();
            let kind = if lower.ends_with(".app.tar.gz") {
                AssetKind::AppArchive
            } else if lower.ends_with(".dmg") {
                AssetKind::Dmg
            } else {
                return None;
            };
            Some(ReleaseAsset {
                name,
                url,
                size,
                kind,
            })
        })
        .collect()
}

pub(super) fn parse_release(queried: &str, body: &Value, arch: &str) -> Option<ReleaseInfo> {
    if body.get("draft").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let tag = body.get("tag_name")?.as_str()?.trim().to_string();
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    parse_version(&version)?;
    let html_url = body
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    // A renamed repo answers under its new name; report that one.
    let repo = normalize_slug(&html_url)
        .filter(|slug| !is_blocked(slug))
        .unwrap_or_else(|| queried.to_string());
    let text = |key: &str| {
        body.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    Some(ReleaseInfo {
        repo,
        version,
        name: text("name"),
        notes: text("body"),
        published_at: text("published_at"),
        commit: release_commit(body),
        asset: select_mac_asset(&release_assets(body), arch),
        html_url,
        tag,
    })
}

pub(super) fn latest_release(
    agent: &ureq::Agent,
    token: Option<&str>,
    repo: &str,
    arch: &str,
) -> Result<Option<ReleaseInfo>, String> {
    let Some(body) = api_get(agent, token, &format!("/repos/{repo}/releases/latest"))? else {
        return Ok(None);
    };
    Ok(parse_release(repo, &body, arch))
}

/// `ahead` when `head` contains `base` plus more commits.
pub(super) fn compare_commits(
    agent: &ureq::Agent,
    token: Option<&str>,
    repo: &str,
    base: &str,
    head: &str,
) -> Result<Option<(String, u32)>, String> {
    let Some(body) = api_get(
        agent,
        token,
        &format!("/repos/{repo}/compare/{base}...{head}"),
    )?
    else {
        return Ok(None);
    };
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let ahead = body.get("ahead_by").and_then(Value::as_u64).unwrap_or(0);
    Ok(Some((status, u32::try_from(ahead).unwrap_or(u32::MAX))))
}

pub(super) fn release_is_newer(
    release: &mut ReleaseInfo,
    current_version: &str,
    build_commit: Option<&str>,
    agent: &ureq::Agent,
    token: Option<&str>,
) -> bool {
    use std::cmp::Ordering;
    match compare_versions(&release.version, current_version) {
        Some(Ordering::Greater) => true,
        Some(Ordering::Equal) => {
            let Some(build) = build_commit else {
                return false;
            };
            if release.commit.is_none() {
                release.commit = api_get(
                    agent,
                    token,
                    &format!("/repos/{}/commits/{}", release.repo, release.tag),
                )
                .ok()
                .flatten()
                .and_then(|body| body.get("sha")?.as_str().map(str::to_string));
            }
            let Some(commit) = release.commit.as_deref() else {
                return false;
            };
            if commit.eq_ignore_ascii_case(build) {
                return false;
            }
            matches!(
                compare_commits(agent, token, &release.repo, build, commit),
                Ok(Some((status, _))) if status == "ahead"
            )
        }
        _ => false,
    }
}
