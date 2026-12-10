//! Moving Chrome sign-ins into the browser's cookie store, and keeping
//! session cookies across restarts.

use super::*;

/// How long Browser's cookie store may take to confirm an import.
#[cfg(target_os = "macos")]
pub(super) const COOKIE_STORE_TIMEOUT: Duration = Duration::from_secs(30);

/// Makes Browser's cookies for every imported site match Chrome's.
///
/// Merging is what kept sites signed out after an import: cookies Browser
/// already held for a site (an old session, a signed-out marker, a host-only
/// copy of a domain cookie) stayed beside Chrome's, and the site saw the old
/// state. So each site's existing cookies are deleted first, then Chrome's are
/// written, and every WebKit write is confirmed before open pages reload. A
/// cookie only counts as imported once WebKit has confirmed it.
#[cfg(target_os = "macos")]
pub(super) async fn replace_site_cookies(
    window: WebviewWindow,
    id: String,
    cookies: Vec<ChromeCookie>,
) -> Result<(usize, usize), String> {
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use std::{
        collections::HashSet,
        ptr::NonNull,
        sync::{mpsc, Arc},
        time::Instant,
    };

    let deadline = Instant::now() + COOKIE_STORE_TIMEOUT;
    let sites: Arc<HashSet<String>> = Arc::new(
        cookies
            .iter()
            .map(|cookie| cookie_host(&cookie.domain))
            .filter(|host| !host.is_empty())
            .collect(),
    );

    // 1. Delete what Browser already holds for those sites.
    let (planned_tx, planned_rx) = mpsc::channel::<usize>();
    let (deleted_tx, deleted_rx) = mpsc::channel::<()>();
    let view_id = id.clone();
    on_main(window.clone(), move |window| {
        let store = cookie_store(&window, &view_id)?;
        let target = store.clone();
        let block = RcBlock::new(move |all: NonNull<NSArray<NSHTTPCookie>>| {
            let stale: Vec<_> = unsafe { all.as_ref() }
                .to_vec()
                .into_iter()
                .filter(|cookie| covered_by(&sites, &cookie_host(&cookie.domain().to_string())))
                .collect();
            let _ = planned_tx.send(stale.len());
            for cookie in stale {
                let done = deleted_tx.clone();
                unsafe {
                    target.deleteCookie_completionHandler(
                        &cookie,
                        Some(&RcBlock::new(move || {
                            let _ = done.send(());
                        })),
                    );
                }
            }
        });
        unsafe { store.getAllCookies(&block) };
        Ok(())
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        let planned = planned_rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| import_error())?;
        wait_for(&deleted_rx, planned, deadline);
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| import_error())??;

    // 2. Write Chrome's cookies and wait until WebKit has stored each one.
    let (set_tx, set_rx) = mpsc::channel::<()>();
    let view_id = id.clone();
    let (planned, unusable) = on_main(window.clone(), move |window| {
        let store = cookie_store(&window, &view_id)?;
        let (mut planned, mut unusable) = (0, 0);
        for source in &cookies {
            let Some(cookie) = ns_cookie(source) else {
                unusable += 1;
                continue;
            };
            let done = set_tx.clone();
            unsafe {
                store.setCookie_completionHandler(
                    &cookie,
                    Some(&RcBlock::new(move || {
                        let _ = done.send(());
                    })),
                );
            }
            planned += 1;
        }
        Ok((planned, unusable))
    })
    .await?;
    let stored = tauri::async_runtime::spawn_blocking(move || wait_for(&set_rx, planned, deadline))
        .await
        .map_err(|_| import_error())?;

    // 3. Pages already open still show the state they loaded with.
    on_main(window, |window| {
        reload_pages(&window);
        Ok(())
    })
    .await?;

    Ok((stored, unusable + (planned - stored)))
}

/// The cookie store shared by every Browser view (one pinned data store).
#[cfg(target_os = "macos")]
pub(super) fn cookie_store(
    window: &WebviewWindow,
    id: &str,
) -> Result<objc2::rc::Retained<objc2_web_kit::WKHTTPCookieStore>, String> {
    use wry::WebViewExtMacOS;
    VIEWS.with(|views| {
        let views = views.try_borrow().map_err(|_| import_error())?;
        let view = views
            .get(&(window.label().to_string(), id.to_string()))
            .ok_or("Open the browser panel, then try the import again.")?;
        Ok(unsafe {
            view.webview()
                .configuration()
                .websiteDataStore()
                .httpCookieStore()
        })
    })
}

/// Reloads this window's Browser tabs that show a web page. A tab that has
/// not loaded anything yet, such as the hidden view an import prepares, has
/// no URL (see `current_url`) and is left alone.
#[cfg(target_os = "macos")]
pub(super) fn reload_pages(window: &WebviewWindow) {
    let label = window.label();
    VIEWS.with(|views| {
        let Ok(views) = views.try_borrow() else {
            return;
        };
        for ((owner, _), view) in views.iter() {
            if owner != label {
                continue;
            }
            let shows_page = current_url(view)
                .is_some_and(|url| url.starts_with("http:") || url.starts_with("https:"));
            if shows_page {
                let _ = view.reload();
            }
        }
    });
}

/// Builds the WebKit cookie for one Chrome cookie.
///
/// Chrome writes subdomain-wide cookies with a leading dot ("`.x.com`") and
/// host-only ones without; `NSHTTPCookie` reads the domain the same way, so
/// it is passed through unchanged. (Wry's `set_cookie` drops the dot, which
/// turned domain cookies host-only and left sites with two `ct0` values.)
#[cfg(target_os = "macos")]
pub(super) fn ns_cookie(
    source: &ChromeCookie,
) -> Option<objc2::rc::Retained<objc2_foundation::NSHTTPCookie>> {
    let same_site = match source.same_site {
        1 => Some("lax"),
        2 => Some("strict"),
        _ => None,
    };
    web_cookie(WebCookie {
        name: &source.name,
        value: &source.value,
        domain: &source.domain,
        path: &source.path,
        // A session cookie gets an end date, or WebKit drops it at quit.
        expires: source.expires.map_or_else(kept_until, |at| at as f64),
        secure: source.secure,
        http_only: source.http_only,
        same_site,
    })
}

/// How long a sign-in that a site meant to end with the browser is kept.
///
/// WebKit forgets cookies without an end date when the app quits, and the
/// sign-in of many sites is exactly such a cookie (Apple's `myacinfo`), so an
/// update or a restart signed the user out. Chrome keeps them across
/// restarts; so does Browser, for this long.
#[cfg(target_os = "macos")]
pub(super) const SESSION_KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[cfg(target_os = "macos")]
pub(super) fn kept_until() -> f64 {
    (std::time::SystemTime::now() + SESSION_KEPT)
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |at| at.as_secs_f64())
}

#[cfg(target_os = "macos")]
pub(super) struct WebCookie<'a> {
    name: &'a str,
    value: &'a str,
    domain: &'a str,
    path: &'a str,
    /// Seconds since 1970.
    expires: f64,
    secure: bool,
    http_only: bool,
    same_site: Option<&'a str>,
}

#[cfg(target_os = "macos")]
pub(super) fn web_cookie(
    source: WebCookie,
) -> Option<objc2::rc::Retained<objc2_foundation::NSHTTPCookie>> {
    use objc2::runtime::AnyObject;
    use objc2_foundation::{
        NSDate, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieExpires, NSHTTPCookieName,
        NSHTTPCookiePath, NSHTTPCookiePropertyKey, NSHTTPCookieSecure, NSHTTPCookieValue,
        NSMutableDictionary, NSString,
    };

    let name = source.name.trim();
    let domain = source.domain.trim();
    if name.is_empty() || domain.trim_start_matches('.').is_empty() {
        return None;
    }
    let name = NSString::from_str(name);
    let value = NSString::from_str(source.value);
    let path = NSString::from_str(if source.path.is_empty() {
        "/"
    } else {
        source.path
    });
    let domain = NSString::from_str(domain);
    let on = NSString::from_str("TRUE");
    unsafe {
        let properties: objc2::rc::Retained<
            NSMutableDictionary<NSHTTPCookiePropertyKey, AnyObject>,
        > = NSMutableDictionary::from_slices(
            &[
                NSHTTPCookieName,
                NSHTTPCookieValue,
                NSHTTPCookiePath,
                NSHTTPCookieDomain,
            ],
            &[&*name, &*value, &*path, &*domain],
        );
        let expires = NSDate::dateWithTimeIntervalSince1970(source.expires);
        properties.insert(NSHTTPCookieExpires, &*expires);
        // Flags are only added when set, so "FALSE" is never read as set.
        if source.secure {
            properties.insert(NSHTTPCookieSecure, &*on);
        }
        if source.http_only {
            properties.insert(&*NSString::from_str("HttpOnly"), &*on);
        }
        if let Some(same_site) = source.same_site {
            properties.insert(
                &*NSString::from_str("SameSite"),
                &*NSString::from_str(same_site),
            );
        }
        NSHTTPCookie::cookieWithProperties(&properties)
    }
}

/// Gives the loaded site's cookies without an end date one, so the sign-ins
/// made in Browser itself outlive a restart too. Runs on the main thread
/// after a page loads, at most once a minute per site, and only touches the
/// cookies of the page's site, its sibling hosts included (a sign-in kept by
/// `api.x.com` for a page on `app.x.com`); a cookie is rewritten once,
/// since it has an end date from then on.
#[cfg(target_os = "macos")]
pub(super) fn keep_session_cookies(window: &WebviewWindow, id: &str, url: &str) {
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use std::{ptr::NonNull, sync::Mutex, time::Instant};

    static LAST: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
    const EVERY: Duration = Duration::from_secs(60);
    const MAX_SITES: usize = 256;
    let Some(host) = page_host(url) else { return };
    let site = site_of(&host).to_string();
    {
        let Ok(mut last) = LAST.lock() else { return };
        let last = last.get_or_insert_with(HashMap::new);
        if last.get(&site).is_some_and(|at| at.elapsed() < EVERY) {
            return;
        }
        if last.len() >= MAX_SITES {
            last.retain(|_, at| at.elapsed() < EVERY);
        }
        last.insert(site.clone(), Instant::now());
    }
    let Ok(store) = cookie_store(window, id) else {
        return;
    };
    let target = store.clone();
    let block = RcBlock::new(move |all: NonNull<NSArray<NSHTTPCookie>>| {
        let until = kept_until();
        for cookie in unsafe { all.as_ref() }.to_vec() {
            if !cookie.isSessionOnly()
                || !in_site(&site, &cookie_host(&cookie.domain().to_string()))
            {
                continue;
            }
            let same_site = cookie
                .sameSitePolicy()
                .map(|policy| policy.to_string().to_lowercase());
            let kept = web_cookie(WebCookie {
                name: &cookie.name().to_string(),
                value: &cookie.value().to_string(),
                domain: &cookie.domain().to_string(),
                path: &cookie.path().to_string(),
                expires: until,
                secure: cookie.isSecure(),
                http_only: cookie.isHTTPOnly(),
                same_site: same_site
                    .as_deref()
                    .filter(|policy| matches!(*policy, "lax" | "strict")),
            });
            if let Some(kept) = kept {
                unsafe { target.setCookie_completionHandler(&kept, None) };
            }
        }
    });
    unsafe { store.getAllCookies(&block) };
}

/// A cookie domain as a bare lowercase host (`.X.com` → `x.com`).
#[cfg(any(target_os = "macos", test))]
pub(super) fn cookie_host(domain: &str) -> String {
    domain.trim().trim_start_matches('.').to_ascii_lowercase()
}

/// The lowercase host of a loaded web page, or `None` for other addresses.
#[cfg(any(target_os = "macos", test))]
pub(super) fn page_host(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.host_str()
        .filter(|host| !host.is_empty())
        .map(str::to_ascii_lowercase)
}

/// The site `host` belongs to: roughly its registrable domain, the last two
/// labels, or three under a country's public second level such as `co.uk`.
/// IP addresses and single-label hosts are their own site. WebKit blocks
/// third-party cookies, so the cookies a site's pages use are its own.
#[cfg(any(target_os = "macos", test))]
pub(super) fn site_of(host: &str) -> &str {
    const PUBLIC_SECOND_LEVEL: [&str; 12] = [
        "ac", "co", "com", "edu", "gob", "go", "gov", "mil", "ne", "net", "or", "org",
    ];
    if host
        .trim_matches(['[', ']'])
        .parse::<std::net::IpAddr>()
        .is_ok()
    {
        return host;
    }
    let labels: Vec<&str> = host.split('.').collect();
    let keep = match labels.as_slice() {
        [.., second, top] if top.len() == 2 && PUBLIC_SECOND_LEVEL.contains(second) => 3,
        _ => 2,
    };
    if labels.len() <= keep {
        return host;
    }
    let cut: usize = labels[..labels.len() - keep]
        .iter()
        .map(|label| label.len() + 1)
        .sum();
    &host[cut..]
}

/// Whether a cookie for `domain` (a bare host, see `cookie_host`) belongs to
/// `site`: the site itself or any host under it.
#[cfg(any(target_os = "macos", test))]
pub(super) fn in_site(site: &str, domain: &str) -> bool {
    !site.is_empty()
        && (domain == site
            || domain
                .strip_suffix(site)
                .is_some_and(|rest| rest.ends_with('.')))
}

/// Whether `host` is one of `sites` or a subdomain of one.
#[cfg(any(target_os = "macos", test))]
pub(super) fn covered_by(sites: &std::collections::HashSet<String>, host: &str) -> bool {
    let mut rest = host;
    loop {
        if sites.contains(rest) {
            return true;
        }
        match rest.split_once('.') {
            Some((_, parent)) if !parent.is_empty() => rest = parent,
            _ => return false,
        }
    }
}

/// Counts confirmations until `count` arrive, the deadline passes, or every
/// sender is gone. Returns how many arrived.
#[cfg(any(target_os = "macos", test))]
pub(super) fn wait_for(
    rx: &std::sync::mpsc::Receiver<()>,
    count: usize,
    deadline: std::time::Instant,
) -> usize {
    let mut done = 0;
    while done < count {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if rx.recv_timeout(left).is_err() {
            break;
        }
        done += 1;
    }
    done
}
