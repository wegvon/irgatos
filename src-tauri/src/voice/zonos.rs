//! Zonos3-Mini speech: a cloned voice from a `.npy`/`.npz` speaker embedding.
//!
//! The embedding is copied into `<app data>/voices/`, so the original file can
//! be deleted. Zonos keeps registered speakers in memory per session; when it
//! restarts and forgets ours, the embedding is registered again once.
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const BASE: &str = "https://zonos.turel.se";
/// What the status chip probes; requests are built from `BASE`.
pub const ENDPOINT: &str = "https://zonos.turel.se/v2/generate";
const SETTINGS_FILE: &str = "zonos-voice.json";
const VOICES_DIR: &str = "voices";
const MAX_VOICE_BYTES: u64 = 2 * 1024 * 1024;
// Cloudflare refuses requests without a normal User-Agent.
const USER_AGENT: &str = concat!("Irgatos/", env!("CARGO_PKG_VERSION"));

/// The persisted choice, `<app data>/zonos-voice.json`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub voice_file_name: Option<String>,
    pub seed: Option<u64>,
    pub language: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            voice_file_name: None,
            seed: None,
            language: "tr".into(),
        }
    }
}

/// What Settings shows; the stored path stays on this Mac.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    voice_file_name: Option<String>,
    seed: Option<u64>,
    language: String,
}

impl From<Settings> for View {
    fn from(settings: Settings) -> Self {
        Self {
            voice_file_name: settings.voice_file_name,
            seed: settings.seed,
            language: settings.language,
        }
    }
}

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
/// The registered speaker: the voice file it came from and its Zonos id.
static SPEAKER: Mutex<Option<(String, String)>> = Mutex::new(None);

fn session_id() -> &'static str {
    static SESSION: OnceLock<String> = OnceLock::new();
    SESSION.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

/// Remembers the app data folder for speech that runs without an app handle.
pub fn remember_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let _ = DATA_DIR.set(dir.clone());
    Ok(dir)
}

pub fn data_dir() -> Result<&'static Path, String> {
    DATA_DIR
        .get()
        .map(PathBuf::as_path)
        .ok_or_else(|| "Zonos3-Mini settings are not loaded yet".to_string())
}

pub fn load(dir: &Path) -> Settings {
    std::fs::read(dir.join(SETTINGS_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Settings>(&bytes).ok())
        .map(|mut settings| {
            if !valid_language(&settings.language) {
                settings.language = Settings::default().language;
            }
            settings
        })
        .unwrap_or_default()
}

fn save(dir: &Path, settings: &Settings) -> Result<(), String> {
    crate::state_file::write_json_atomic(&dir.join(SETTINGS_FILE), settings, true)
}

fn valid_language(language: &str) -> bool {
    (2..=12).contains(&language.len())
        && language.chars().all(|c| c.is_ascii_lowercase() || c == '_')
}

/// A file name safe to keep in the voices folder, keeping its extension.
fn sanitize(name: &str, extension: &str) -> String {
    let stem = Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stem: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    let stem = stem.trim_matches('_');
    format!(
        "{}.{extension}",
        if stem.is_empty() { "voice" } else { stem }
    )
}

/// The saved voice file, only ever inside `<dir>/voices/`.
fn voice_file(dir: &Path, settings: &Settings) -> Result<Option<(String, PathBuf)>, String> {
    let Some(name) = settings.voice_file_name.as_deref() else {
        return Ok(None);
    };
    let extension = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    if !matches!(extension, "npy" | "npz") || sanitize(name, extension) != name {
        return Err("The saved Zonos voice file name is invalid. Choose it again.".into());
    }
    let path = dir.join(VOICES_DIR).join(name);
    if !path.is_file() {
        return Err(format!(
            "The Zonos voice file {name} is missing. Choose it again."
        ));
    }
    Ok(Some((name.to_string(), path)))
}

fn read_voice(path: &Path) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_VOICE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("Could not read the voice file: {e}"))?;
    if bytes.len() as u64 > MAX_VOICE_BYTES {
        return Err("The voice file is larger than 2 MB".into());
    }
    Ok(bytes)
}

/// Copies a chosen `.npy`/`.npz` embedding into app data and selects it.
pub fn import(dir: &Path, source: &Path) -> Result<Settings, String> {
    let extension = source
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|e| e == "npy" || e == "npz")
        .ok_or("Choose a .npy or .npz voice file")?;
    if !source.is_file() {
        return Err("The voice file could not be found".into());
    }
    let bytes = read_voice(source)?;
    let magic: &[u8] = if extension == "npy" {
        b"\x93NUMPY"
    } else {
        b"PK\x03\x04"
    };
    if !bytes.starts_with(magic) {
        return Err(format!("This is not a valid .{extension} voice file"));
    }
    let name = sanitize(
        &source.file_name().unwrap_or_default().to_string_lossy(),
        &extension,
    );
    let target = dir.join(VOICES_DIR).join(&name);
    crate::state_file::write_atomic(&target, &bytes)?;
    let mut settings = load(dir);
    let previous = settings.voice_file_name.replace(name.clone());
    save(dir, &settings)?;
    if let Some(previous) = previous.filter(|previous| *previous != name) {
        remove_voice(dir, &previous);
    }
    forget_speaker();
    Ok(settings)
}

/// Goes back to the default Zonos voice and deletes the copied file.
pub fn clear(dir: &Path) -> Result<Settings, String> {
    let mut settings = load(dir);
    if let Some(name) = settings.voice_file_name.take() {
        remove_voice(dir, &name);
    }
    save(dir, &settings)?;
    forget_speaker();
    Ok(settings)
}

pub fn set_options(dir: &Path, seed: Option<u64>, language: &str) -> Result<Settings, String> {
    if !valid_language(language) {
        return Err(format!("Unknown Zonos language: {language}"));
    }
    let mut settings = load(dir);
    settings.seed = seed;
    settings.language = language.to_string();
    save(dir, &settings)?;
    Ok(settings)
}

fn remove_voice(dir: &Path, name: &str) {
    let extension = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    // Only names this module wrote, so nothing outside voices/ is touched.
    if sanitize(name, extension) == name {
        let _ = std::fs::remove_file(dir.join(VOICES_DIR).join(name));
    }
}

fn forget_speaker() {
    *SPEAKER.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .redirects(0)
        .user_agent(USER_AGENT)
        .build()
}

/// WAV bytes for `text` from Zonos at `base` (such as `https://zonos.turel.se`).
pub fn wav(base: &str, dir: &Path, text: &str, limit: u64) -> Result<Vec<u8>, String> {
    let settings = load(dir);
    let agent = agent();
    let response = match voice_file(dir, &settings)? {
        None => post(
            &agent,
            &format!("{base}/v1/audio/speech"),
            with_seed(default_body(text), &settings),
        )
        .map_err(failure)?,
        Some((name, path)) => {
            let id = speaker(&agent, base, &name, &path, false)?;
            match generate(&agent, base, &settings, &id, text) {
                // The server restarted and forgot this session's speaker.
                Err(error) if matches!(*error, ureq::Error::Status(400 | 404, _)) => {
                    let id = speaker(&agent, base, &name, &path, true)?;
                    generate(&agent, base, &settings, &id, text).map_err(failure)?
                }
                other => other.map_err(failure)?,
            }
        }
    };
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Zonos3-Mini audio download failed: {e}"))?;
    Ok(bytes)
}

/// The OpenAI-style request for Zonos's own default voice.
pub fn default_body(text: &str) -> serde_json::Value {
    serde_json::json!({ "model": "zonos3", "input": text, "response_format": "wav" })
}

fn with_seed(mut body: serde_json::Value, settings: &Settings) -> serde_json::Value {
    if let Some(seed) = settings.seed {
        body["seed"] = seed.into();
    }
    body
}

/// The error with the server's own explanation, such as a wrong embedding size.
fn failure(error: Box<ureq::Error>) -> String {
    match *error {
        ureq::Error::Status(429, _) => "Zonos3-Mini is busy. Try again shortly.".into(),
        ureq::Error::Status(status, response) => {
            let mut body = Vec::new();
            let _ = response.into_reader().take(300).read_to_end(&mut body);
            let body = String::from_utf8_lossy(&body);
            let detail = serde_json::from_str::<serde_json::Value>(&body)
                .ok()
                .and_then(|json| json.get("detail").cloned())
                .map(|detail| match detail {
                    serde_json::Value::String(text) => text,
                    other => other.to_string(),
                })
                .unwrap_or_else(|| body.into_owned());
            let detail: String = detail.split_whitespace().collect::<Vec<_>>().join(" ");
            let detail: String = detail.chars().take(240).collect();
            if detail.is_empty() {
                format!("Zonos3-Mini: HTTP {status}")
            } else {
                format!("Zonos3-Mini: HTTP {status}: {detail}")
            }
        }
        error => format!("Zonos3-Mini: {error}"),
    }
}

fn post(
    agent: &ureq::Agent,
    url: &str,
    body: serde_json::Value,
) -> Result<ureq::Response, Box<ureq::Error>> {
    agent
        .post(url)
        .set("Content-Type", "application/json")
        .set("X-TTS-Session-ID", session_id())
        .send_string(&body.to_string())
        .map_err(Box::new)
}

fn generate(
    agent: &ureq::Agent,
    base: &str,
    settings: &Settings,
    speaker: &str,
    text: &str,
) -> Result<ureq::Response, Box<ureq::Error>> {
    let body = serde_json::json!({
        "text": text,
        "language": settings.language,
        "speaker_mode": "embedding",
        "speaker_embedding_id": speaker,
        "stream": false,
        "format": "wav",
    });
    post(
        agent,
        &format!("{base}/v2/generate"),
        with_seed(body, settings),
    )
}

/// The Zonos speaker id for this voice file, registering it when needed.
fn speaker(
    agent: &ureq::Agent,
    base: &str,
    name: &str,
    path: &Path,
    fresh: bool,
) -> Result<String, String> {
    if !fresh {
        let cached = SPEAKER.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((_, id)) = cached.as_ref().filter(|(file, _)| file == name) {
            return Ok(id.clone());
        }
    }
    // Not held across the upload: a slow register must not block other speech.
    #[derive(Deserialize)]
    struct Registered {
        id: String,
    }
    let label = Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let registered: Registered = post(
        agent,
        &format!("{base}/v2/speakers"),
        serde_json::json!({
            "label": label,
            "speaker_embedding_base64": STANDARD.encode(read_voice(path)?),
            "speaker_embedding_name": name,
        }),
    )
    .map_err(failure)?
    .into_string()
    .map_err(|e| e.to_string())
    .and_then(|body| serde_json::from_str(&body).map_err(|e| e.to_string()))
    .map_err(|e| format!("Zonos3-Mini did not accept the voice file: {e}"))?;
    *SPEAKER.lock().unwrap_or_else(|p| p.into_inner()) =
        Some((name.to_string(), registered.id.clone()));
    Ok(registered.id)
}

#[tauri::command]
pub fn zonos_voice_get(app: AppHandle) -> Result<View, String> {
    Ok(load(&remember_dir(&app)?).into())
}

#[tauri::command]
pub fn zonos_voice_import(app: AppHandle, path: String) -> Result<View, String> {
    import(&remember_dir(&app)?, Path::new(&path)).map(View::from)
}

#[tauri::command]
pub fn zonos_voice_clear(app: AppHandle) -> Result<View, String> {
    clear(&remember_dir(&app)?).map(View::from)
}

#[tauri::command]
pub fn zonos_voice_save(
    app: AppHandle,
    seed: Option<u64>,
    language: String,
) -> Result<View, String> {
    set_options(&remember_dir(&app)?, seed, &language).map(View::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::mpsc;

    // SPEAKER is process-wide, so tests that register speakers run one at a time.
    static SERIAL: Mutex<()> = Mutex::new(());

    struct Seen {
        path: String,
        headers: String,
        body: serde_json::Value,
    }

    /// Answers each request in turn with `(status, body)` and reports what it got.
    fn server(replies: Vec<(&'static str, Vec<u8>)>) -> (String, mpsc::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for (status, reply) in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let mut received = Vec::new();
                let mut buffer = [0; 65536];
                let end = loop {
                    let n = stream.read(&mut buffer).unwrap();
                    received.extend_from_slice(&buffer[..n]);
                    if let Some(i) = received.windows(4).position(|s| s == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&received[..end]).to_lowercase();
                let length: usize = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .map(|s| s.trim().parse().unwrap())
                    .unwrap_or(0);
                while received.len() - end < length {
                    let n = stream.read(&mut buffer).unwrap();
                    received.extend_from_slice(&buffer[..n]);
                }
                let path = headers.split_whitespace().nth(1).unwrap().to_string();
                tx.send(Seen {
                    path,
                    headers,
                    body: serde_json::from_slice(&received[end..end + length]).unwrap(),
                })
                .unwrap();
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    reply.len()
                )
                .unwrap();
                stream.write_all(&reply).unwrap();
            }
        });
        (base, rx)
    }

    fn npy() -> Vec<u8> {
        let mut bytes = b"\x93NUMPY\x01\x00".to_vec();
        bytes.extend([7; 32]);
        bytes
    }

    fn voice(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn import_rejects_wrong_extension_bad_magic_and_large_files() {
        let data = tempfile::tempdir().unwrap();
        let downloads = tempfile::tempdir().unwrap();
        for (name, bytes, expected) in [
            ("v.wav", npy(), ".npy or .npz"),
            ("v.npy", b"PK\x03\x04data".to_vec(), "not a valid .npy"),
            ("v.npz", npy(), "not a valid .npz"),
            (
                "v.npy",
                {
                    let mut big = npy();
                    big.resize(MAX_VOICE_BYTES as usize + 1, 0);
                    big
                },
                "larger than 2 MB",
            ),
        ] {
            let source = voice(downloads.path(), name, &bytes);
            assert!(import(data.path(), &source).unwrap_err().contains(expected));
        }
        assert!(!data.path().join(VOICES_DIR).exists());
        assert_eq!(load(data.path()), Settings::default());
    }

    #[test]
    fn imported_voice_survives_deleting_the_original_and_clear_removes_it() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let data = tempfile::tempdir().unwrap();
        let downloads = tempfile::tempdir().unwrap();
        let source = voice(downloads.path(), "Türel ses (1).npy", &npy());
        let settings = import(data.path(), &source).unwrap();
        std::fs::remove_file(&source).unwrap();
        assert_eq!(
            settings.voice_file_name.as_deref(),
            Some("T_rel_ses__1.npy")
        );
        let copy = data.path().join(VOICES_DIR).join("T_rel_ses__1.npy");
        assert_eq!(std::fs::read(&copy).unwrap(), npy());
        assert_eq!(load(data.path()), settings);
        // A new voice replaces the old copy.
        let npz = voice(downloads.path(), "turel.npz", b"PK\x03\x04zip");
        import(data.path(), &npz).unwrap();
        assert!(!copy.exists());
        let settings = clear(data.path()).unwrap();
        assert_eq!(settings.voice_file_name, None);
        assert!(!data.path().join(VOICES_DIR).join("turel.npz").exists());
        assert_eq!(load(data.path()).voice_file_name, None);
    }

    #[test]
    fn settings_load_old_and_partial_files_with_turkish_default() {
        let data = tempfile::tempdir().unwrap();
        assert_eq!(load(data.path()).language, "tr");
        std::fs::write(data.path().join(SETTINGS_FILE), r#"{"seed":5}"#).unwrap();
        assert_eq!(
            load(data.path()),
            Settings {
                seed: Some(5),
                ..Settings::default()
            }
        );
        std::fs::write(data.path().join(SETTINGS_FILE), r#"{"language":"../x"}"#).unwrap();
        assert_eq!(load(data.path()).language, "tr");
        let saved = set_options(data.path(), Some(557885487), "en_us").unwrap();
        assert_eq!(load(data.path()), saved);
        assert!(set_options(data.path(), None, "EN").is_err());
        // A name pointing outside voices/ is refused, never read.
        std::fs::write(
            data.path().join(SETTINGS_FILE),
            r#"{"voiceFileName":"../zonos-voice.npy"}"#,
        )
        .unwrap();
        assert!(voice_file(data.path(), &load(data.path())).is_err());
    }

    #[test]
    fn default_voice_uses_the_openai_style_endpoint() {
        let data = tempfile::tempdir().unwrap();
        let (base, seen) = server(vec![("200 OK", b"RIFFwav".to_vec())]);
        assert_eq!(
            wav(&base, data.path(), "Merhaba", 1024).unwrap(),
            b"RIFFwav"
        );
        let request = seen.recv().unwrap();
        assert_eq!(request.path, "/v1/audio/speech");
        assert!(request.headers.contains("user-agent: irgatos/"));
        assert_eq!(
            request.body,
            serde_json::json!({ "model": "zonos3", "input": "Merhaba", "response_format": "wav" })
        );
    }

    #[test]
    fn default_voice_sends_the_saved_seed() {
        let data = tempfile::tempdir().unwrap();
        set_options(data.path(), Some(557885487), "tr").unwrap();
        let (base, seen) = server(vec![("200 OK", b"RIFF".to_vec())]);
        wav(&base, data.path(), "Merhaba", 1024).unwrap();
        assert_eq!(seen.recv().unwrap().body["seed"], 557885487);
        assert!(ENDPOINT.starts_with(BASE));
    }

    #[test]
    fn server_errors_keep_their_explanation() {
        let data = tempfile::tempdir().unwrap();
        let (base, _seen) = server(vec![
            (
                "400 Bad Request",
                br#"{"detail":"Embedding has 128 dims,\n expected 192"}"#.to_vec(),
            ),
            ("500 Internal Server Error", b"  upstream   down ".to_vec()),
            ("503 Service Unavailable", Vec::new()),
        ]);
        for expected in [
            "Zonos3-Mini: HTTP 400: Embedding has 128 dims, expected 192",
            "Zonos3-Mini: HTTP 500: upstream down",
            "Zonos3-Mini: HTTP 503",
        ] {
            assert_eq!(wav(&base, data.path(), "Hi", 1024).unwrap_err(), expected);
        }
    }

    #[test]
    fn custom_voice_registers_once_and_reregisters_after_a_server_restart() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let data = tempfile::tempdir().unwrap();
        let downloads = tempfile::tempdir().unwrap();
        import(data.path(), &voice(downloads.path(), "turel.npy", &npy())).unwrap();
        set_options(data.path(), Some(557885487), "tr").unwrap();
        let (base, seen) = server(vec![
            ("200 OK", br#"{"id":"spk_1","scope":"session"}"#.to_vec()),
            ("200 OK", b"RIFFone".to_vec()),
            ("200 OK", b"RIFFtwo".to_vec()),
            ("404 Not Found", b"{}".to_vec()),
            ("200 OK", br#"{"id":"spk_2"}"#.to_vec()),
            ("200 OK", b"RIFFthree".to_vec()),
        ]);
        assert_eq!(wav(&base, data.path(), "Bir", 1024).unwrap(), b"RIFFone");
        let register = seen.recv().unwrap();
        assert_eq!(register.path, "/v2/speakers");
        let session = format!("x-tts-session-id: {}", session_id());
        assert!(register.headers.contains(&session));
        assert!(register.headers.contains("user-agent: irgatos/"));
        assert_eq!(
            register.body,
            serde_json::json!({
                "label": "turel",
                "speaker_embedding_base64": STANDARD.encode(npy()),
                "speaker_embedding_name": "turel.npy",
            })
        );
        let generate = seen.recv().unwrap();
        assert_eq!(generate.path, "/v2/generate");
        assert!(generate.headers.contains(&session));
        assert_eq!(
            generate.body,
            serde_json::json!({
                "text": "Bir", "language": "tr", "speaker_mode": "embedding",
                "speaker_embedding_id": "spk_1", "seed": 557885487,
                "stream": false, "format": "wav",
            })
        );
        // The cached speaker is reused for the next piece.
        assert_eq!(wav(&base, data.path(), "İki", 1024).unwrap(), b"RIFFtwo");
        assert_eq!(seen.recv().unwrap().path, "/v2/generate");
        // A restarted server forgets it: register again and retry once.
        assert_eq!(wav(&base, data.path(), "Üç", 1024).unwrap(), b"RIFFthree");
        assert_eq!(seen.recv().unwrap().body["speaker_embedding_id"], "spk_1");
        assert_eq!(seen.recv().unwrap().path, "/v2/speakers");
        let retried = seen.recv().unwrap();
        assert_eq!(retried.body["speaker_embedding_id"], "spk_2");
        assert_eq!(retried.body["text"], "Üç");
        forget_speaker();
    }

    #[test]
    fn unset_seed_is_left_out() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let data = tempfile::tempdir().unwrap();
        let downloads = tempfile::tempdir().unwrap();
        import(data.path(), &voice(downloads.path(), "a.npy", &npy())).unwrap();
        let (base, seen) = server(vec![
            ("200 OK", br#"{"id":"spk_a"}"#.to_vec()),
            ("200 OK", b"RIFF".to_vec()),
        ]);
        wav(&base, data.path(), "Hi", 1024).unwrap();
        seen.recv().unwrap();
        let body = seen.recv().unwrap().body;
        assert!(body.get("seed").is_none());
        assert_eq!(body["language"], "tr");
        forget_speaker();
    }
}
