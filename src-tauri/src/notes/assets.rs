use super::*;

pub(super) fn note_assets_dir<R: tauri::Runtime>(
    app: &AppHandle<R>,
    note_id: &str,
) -> Result<PathBuf, String> {
    validate_id(note_id, "note")?;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(NOTE_ASSET_DIR)
        .join(note_id))
}

/// The image belongs to a note, so refuse before creating its folder: a note
/// deleted while the copy was queued would otherwise leave assets behind.
pub(super) fn ensure_note_exists<R: tauri::Runtime>(
    app: &AppHandle<R>,
    note_id: &str,
) -> Result<(), String> {
    let store = note_store(app)?;
    let conn = store.lock_conn()?;
    require_note(&conn, note_id)
}

pub(super) fn require_note(conn: &Connection, note_id: &str) -> Result<(), String> {
    match get_note(conn, note_id) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err("Note was not found".into()),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn save_note_image_sync(
    app: &AppHandle,
    note_id: &str,
    source_path: &str,
) -> Result<NoteImageAsset, String> {
    let source = expand_home(source_path);
    let meta = std::fs::metadata(&source).map_err(|e| format!("{}: {e}", source.display()))?;
    if !meta.is_file() {
        return Err("Not a file".into());
    }
    if meta.len() > IMAGE_MAX_BYTES {
        return Err(image_size_error());
    }

    let (display_name, safe_name) = note_image_names(&source)?;
    ensure_note_exists(app, note_id)?;
    let dir = note_assets_dir(app, note_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stored_name = format!("{stamp}-{safe_name}");
    let destination = dir.join(&stored_name);
    std::fs::copy(&source, &destination).map_err(|e| format!("{}: {e}", destination.display()))?;

    Ok(NoteImageAsset {
        name: display_name,
        markdown_path: format!("/{NOTE_ASSET_DIR}/{note_id}/{stored_name}"),
    })
}

pub(super) fn save_note_image_bytes_sync(
    app: &AppHandle,
    note_id: &str,
    bytes: &[u8],
    extension: &str,
    alt: Option<&str>,
) -> Result<NoteImageAsset, String> {
    validate_id(note_id, "note")?;
    let extension = validate_image_extension(extension)?;
    if bytes.len() as u64 > IMAGE_MAX_BYTES {
        return Err(image_size_error());
    }
    ensure_note_exists(app, note_id)?;
    let dir = note_assets_dir(app, note_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stored_name = write_pasted_image(&dir, &extension, bytes, stamp)?;

    Ok(NoteImageAsset {
        name: pasted_image_name(alt),
        markdown_path: format!("/{NOTE_ASSET_DIR}/{note_id}/{stored_name}"),
    })
}

pub(super) fn image_size_error() -> String {
    format!(
        "Image is too large (maximum {} MB).",
        IMAGE_MAX_BYTES / 1024 / 1024
    )
}

pub(super) fn validate_image_extension(extension: &str) -> Result<String, String> {
    let extension = extension
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if !IMAGE_EXTENSIONS.contains(&extension.as_str()) {
        return Err(IMAGE_HINT.into());
    }
    Ok(extension)
}

/// Writes pasted bytes as `<stamp>-pasted.<ext>` and returns the stored name.
pub(super) fn write_pasted_image(
    dir: &Path,
    extension: &str,
    bytes: &[u8],
    stamp: u128,
) -> Result<String, String> {
    let extension = validate_image_extension(extension)?;
    if bytes.is_empty() {
        return Err("The pasted image is empty.".into());
    }
    if bytes.len() as u64 > IMAGE_MAX_BYTES {
        return Err(image_size_error());
    }
    let stored_name = format!("{stamp}-pasted.{extension}");
    let destination = dir.join(&stored_name);
    crate::state_file::write_atomic(&destination, bytes)?;
    Ok(stored_name)
}

/// The alt text an agent or the editor sees for a pasted image.
pub(super) fn pasted_image_name(alt: Option<&str>) -> String {
    alt.map(|alt| alt.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|alt| !alt.is_empty())
        .map(|alt| alt.chars().take(TITLE_MAX).collect::<String>())
        .unwrap_or_else(|| "Pasted image".into())
}

pub(super) fn note_image_names(source: &Path) -> Result<(String, String), String> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let extension = validate_image_extension(extension)?;
    let display_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("image")
        .to_string();
    let stem = source
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    let mut safe_stem: String = stem
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .take(80)
        .collect();
    safe_stem = safe_stem.trim_matches('-').to_string();
    if safe_stem.is_empty() {
        safe_stem = "image".into();
    }
    Ok((display_name, format!("{safe_stem}.{extension}")))
}

/// Every `/note-assets/<note>/<file>` reference in a Markdown body, in order
/// and without repeats. Anything that is not exactly that shape — a `..`, an
/// absolute path, another folder — is left out.
pub(super) fn asset_references(body: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut rest = body;
    while let Some(index) = rest.find(NOTE_ASSET_PREFIX) {
        rest = &rest[index..];
        let end = rest
            .char_indices()
            .find(|(_, ch)| is_asset_delimiter(*ch))
            .map(|(at, _)| at)
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        if validate_note_asset_path(candidate).is_ok()
            && !found.iter().any(|seen| seen == candidate)
        {
            found.push(candidate.to_string());
        }
        rest = &rest[end..];
    }
    found
}

pub(super) fn is_asset_delimiter(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, ')' | ']' | '>' | '"' | '\'' | '<' | '(' | '[' | '`')
}

/// Absolute paths of the images a note body refers to and that are on disk.
pub(super) fn resolve_asset_paths(base: &Path, body: &str) -> Vec<String> {
    asset_references(body)
        .into_iter()
        .filter_map(|reference| {
            let relative = validate_note_asset_path(&reference).ok()?;
            let path = base.join(relative);
            path.is_file().then(|| path.to_string_lossy().into_owned())
        })
        .collect()
}

/// The images a note shows, so an Irgat can open what the user dropped in.
pub(super) fn resolve_note_asset_paths<R: tauri::Runtime>(
    app: &AppHandle<R>,
    body: &str,
) -> Vec<String> {
    let Ok(base) = app.path().app_data_dir() else {
        return Vec::new();
    };
    resolve_asset_paths(&base, body)
}

pub(super) fn validate_note_asset_path(asset: &str) -> Result<PathBuf, String> {
    let relative = asset
        .strip_prefix('/')
        .ok_or_else(|| "Invalid note image path".to_string())?;
    let path = Path::new(relative);
    let parts = path
        .components()
        .map(|part| match part {
            Component::Normal(value) => value.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "Invalid note image path".to_string())?;
    if parts.len() != 3 || parts[0] != NOTE_ASSET_DIR {
        return Err("Invalid note image path".into());
    }
    validate_id(&parts[1], "note")?;
    if parts[2].is_empty()
        || !parts[2]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("Invalid note image path".into());
    }
    Ok(path.to_path_buf())
}

pub(super) fn remove_note_assets<R: tauri::Runtime>(
    app: &AppHandle<R>,
    note_id: &str,
) -> Result<(), String> {
    let dir = note_assets_dir(app, note_id)?;
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}
