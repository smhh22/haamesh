use rusqlite::params_from_iter;
use rusqlite::types::ValueRef;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

mod media;
mod sftp;
use std::sync::Arc;
use std::sync::Mutex;
use tauri::Emitter;
use tauri::Manager;

struct DbState(Mutex<rusqlite::Connection>);

/// User-chosen sync folder root. All sync fs commands resolve strictly below
/// it; set only through the native folder picker flow.
struct SyncRootState(std::sync::Mutex<Option<PathBuf>>);

fn to_sql_value(value: &Value) -> rusqlite::types::Value {
    match value {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(boolean) => rusqlite::types::Value::Integer(i64::from(*boolean)),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                rusqlite::types::Value::Integer(integer)
            } else if let Some(real) = number.as_f64() {
                rusqlite::types::Value::Real(real)
            } else {
                rusqlite::types::Value::Null
            }
        }
        Value::String(string) => rusqlite::types::Value::Text(string.clone()),
        Value::Array(items) => rusqlite::types::Value::Blob(
            items
                .iter()
                .filter_map(|item| item.as_u64().map(|byte| byte as u8))
                .collect(),
        ),
        Value::Object(_) => rusqlite::types::Value::Text(value.to_string()),
    }
}

/// Resolve a relative path below a trusted base. Absolute paths, parent
/// traversal, and prefixes are rejected, and existing path components must not
/// be symlinks, so a link planted inside the data directory cannot redirect
/// reads, writes, or removals elsewhere.
pub(crate) fn resolve_beneath(base: &Path, relative: &str) -> Result<PathBuf, String> {
    // An empty path resolves to the base itself; removing it would wipe the
    // database, books, and covers.
    if relative.trim().is_empty() {
        return Err("invalid data path".into());
    }
    let mut resolved = base.to_path_buf();
    for component in Path::new(relative).components() {
        let Component::Normal(name) = component else {
            return Err("invalid data path".into());
        };
        resolved.push(name);
        match fs::symlink_metadata(&resolved) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("data path must not contain symlinks".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(resolved)
}

/// Top-level app-data entries the webview may address via `data_*`.
/// The SQLite database and app config are never webview-writable paths.
const DATA_ROOTS: &[&str] = &["books", "covers", "downloads", "library.json", "device-id"];

fn validate_data_relative(relative: &str) -> Result<(), String> {
    if relative.trim().is_empty() {
        return Err("invalid data path".into());
    }
    if relative.split('/').any(|part| part == "..") {
        return Err("invalid data path".into());
    }
    let first = relative.split('/').next().unwrap_or("");
    if !DATA_ROOTS.contains(&first) {
        return Err(format!("data path outside allowed roots: {first}"));
    }
    Ok(())
}

fn resolve_data_path(app: &tauri::AppHandle, relative: &str) -> Result<PathBuf, String> {
    validate_data_relative(relative)?;
    let base = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    resolve_beneath(&base, relative)
}

#[tauri::command]
fn data_read(app: tauri::AppHandle, relative: String) -> Result<Option<Vec<u8>>, String> {
    let path = resolve_data_path(&app, &relative)?;
    if !path.exists() {
        return Ok(None);
    }
    fs::read(path).map(Some).map_err(|error| error.to_string())
}

#[tauri::command]
fn data_write(app: tauri::AppHandle, relative: String, data: Vec<u8>) -> Result<(), String> {
    let path = resolve_data_path(&app, &relative)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(path, data).map_err(|error| error.to_string())
}

#[tauri::command]
fn data_remove(app: tauri::AppHandle, relative: String) -> Result<(), String> {
    let path = resolve_data_path(&app, &relative)?;
    let base = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    if path == base {
        return Err("refusing to remove the data root".into());
    }
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|error| error.to_string())
    } else if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())
    } else {
        Ok(())
    }
}

#[tauri::command]
fn data_list(app: tauri::AppHandle, relative: String) -> Result<Vec<String>, String> {
    let path = resolve_data_path(&app, &relative)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(path).map_err(|error| error.to_string())?;
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}

/// What this build can do. Local-folder and SFTP sync need a desktop shell
/// (a native folder picker, long-lived SSH sessions); the web build and the
/// mobile apps report false so the UI never offers them.
#[derive(serde::Serialize)]
struct PlatformCaps {
    desktop_sync: bool,
}

#[tauri::command]
fn platform_caps() -> PlatformCaps {
    PlatformCaps {
        desktop_sync: !cfg!(any(target_os = "android", target_os = "ios")),
    }
}

/// Start (or report) the loopback media server (ADR-0023). Returns the
/// token-gated URL prefix the player builds video URLs from.
#[tauri::command]
fn media_server_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, media::MediaState>,
) -> Result<String, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    media::start(base, &state)
}

#[tauri::command]
fn initial_book_path() -> Option<String> {
    std::env::args().skip(1).find(|arg| {
        let lower = arg.to_lowercase();
        lower.ends_with(".epub") || lower.ends_with(".pdf")
    })
}

#[tauri::command]
fn read_external_file(path: String) -> Result<Vec<u8>, String> {
    const MAX_BOOK_BYTES: u64 = 512 * 1024 * 1024;
    let lower = path.to_lowercase();
    if !lower.ends_with(".epub") && !lower.ends_with(".pdf") {
        return Err("only epub and pdf files are supported".into());
    }
    let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("not a file".into());
    }
    if metadata.len() > MAX_BOOK_BYTES {
        return Err("file is too large".into());
    }
    fs::read(path).map_err(|error| error.to_string())
}

#[tauri::command]
fn db_execute(
    state: tauri::State<'_, DbState>,
    sql: String,
    params: Vec<Value>,
) -> Result<(), String> {
    let connection = state
        .0
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let values: Vec<rusqlite::types::Value> = params.iter().map(to_sql_value).collect();
    connection
        .execute(&sql, params_from_iter(values))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn db_execute_batch(state: tauri::State<'_, DbState>, sql: String) -> Result<(), String> {
    let connection = state
        .0
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    connection
        .execute_batch(&sql)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn db_select(
    state: tauri::State<'_, DbState>,
    sql: String,
    params: Vec<Value>,
) -> Result<Vec<Map<String, Value>>, String> {
    let connection = state
        .0
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let mut statement = connection
        .prepare(&sql)
        .map_err(|error| error.to_string())?;
    let columns: Vec<String> = statement
        .column_names()
        .map(|name| name.to_string())
        .collect();
    let values: Vec<rusqlite::types::Value> = params.iter().map(to_sql_value).collect();
    let mut rows = statement
        .query(params_from_iter(values))
        .map_err(|error| error.to_string())?;
    let mut output = Vec::new();

    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let mut object = Map::new();
        for (index, name) in columns.iter().enumerate() {
            let value = match row.get_ref(index).map_err(|error| error.to_string())? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(integer) => Value::from(integer),
                ValueRef::Real(real) => Value::from(real),
                ValueRef::Text(text) => Value::from(String::from_utf8_lossy(text).into_owned()),
                ValueRef::Blob(blob) => {
                    Value::Array(blob.iter().map(|byte| Value::from(*byte)).collect())
                }
            };
            object.insert(name.clone(), value);
        }
        output.push(object);
    }

    Ok(output)
}

/// Resolve a sync path below the stored root. Absolute paths and non-normal
/// components are rejected, and existing path components must not be symlinks,
/// so a link inside the sync folder cannot redirect reads or writes elsewhere.
fn resolve_sync_path(root_state: &SyncRootState, relative: &str) -> Result<PathBuf, String> {
    if relative.trim().is_empty() {
        return Err("invalid sync path".into());
    }
    let root = root_state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .clone()
        .ok_or_else(|| "no sync folder selected".to_string())?;
    let relative_path = Path::new(relative);
    let mut resolved = root;
    for component in relative_path.components() {
        let Component::Normal(name) = component else {
            return Err("invalid sync path".into());
        };
        resolved.push(name);
        match fs::symlink_metadata(&resolved) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("sync path must not contain symlinks".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(resolved)
}

const SYNC_ROOT_FILE: &str = "sync_root";

/// Persist the chosen sync root next to the app's data so a restart can
/// restore it without the webview ever supplying a path.
#[cfg(desktop)]
fn persist_sync_root(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    let config = app
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&config).map_err(|error| error.to_string())?;
    fs::write(
        config.join(SYNC_ROOT_FILE),
        path.to_string_lossy().as_bytes(),
    )
    .map_err(|error| error.to_string())
}

fn read_persisted_sync_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    let config = app.path().app_config_dir().ok()?;
    let raw = fs::read_to_string(config.join(SYNC_ROOT_FILE)).ok()?;
    let path = PathBuf::from(raw.trim());
    if path.is_dir() { Some(path) } else { None }
}

/// Pick the sync folder with the native dialog and set the root in Rust. The
/// webview never supplies the path, so an injected script cannot widen the
/// filesystem scope of the sync_fs_* commands.
#[tauri::command]
async fn sync_pick_root(
    app: tauri::AppHandle,
    state: tauri::State<'_, SyncRootState>,
) -> Result<Option<String>, String> {
    // The dialog plugin only offers folder picking on desktop; mobile builds
    // must still compile, and local-folder sync is a desktop feature.
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        let picked = app.dialog().file().blocking_pick_folder();
        let Some(file_path) = picked else {
            return Ok(None);
        };
        let candidate = file_path
            .into_path()
            .map_err(|error| error.to_string())?
            .canonicalize()
            .map_err(|error| format!("cannot open folder: {error}"))?;
        if !candidate.is_dir() {
            return Err("not a directory".into());
        }
        persist_sync_root(&app, &candidate)?;
        let display = candidate.to_string_lossy().into_owned();
        *state.0.lock().map_err(|error| error.to_string())? = Some(candidate);
        return Ok(Some(display));
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, state);
        Err("choosing a sync folder is not supported on this platform".into())
    }
}

/// Restore the previously picked sync root (path comes from disk, not IPC).
#[tauri::command]
fn sync_restore_root(
    app: tauri::AppHandle,
    state: tauri::State<'_, SyncRootState>,
) -> Result<Option<String>, String> {
    let Some(candidate) = read_persisted_sync_root(&app) else {
        return Ok(None);
    };
    let display = candidate.to_string_lossy().into_owned();
    *state.0.lock().map_err(|error| error.to_string())? = Some(candidate);
    Ok(Some(display))
}

#[tauri::command]
fn sync_root(state: tauri::State<'_, SyncRootState>) -> Option<String> {
    state
        .0
        .lock()
        .ok()
        .and_then(|root| root.clone())
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
fn sync_fs_read(
    state: tauri::State<'_, SyncRootState>,
    relative: String,
) -> Result<Option<Vec<u8>>, String> {
    let path = resolve_sync_path(&state, &relative)?;
    if !path.exists() {
        return Ok(None);
    }
    fs::read(path).map(Some).map_err(|error| error.to_string())
}

#[tauri::command]
fn sync_fs_write(
    state: tauri::State<'_, SyncRootState>,
    relative: String,
    data: Vec<u8>,
) -> Result<(), String> {
    let path = resolve_sync_path(&state, &relative)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    // Temp file in the same directory, then rename: an interrupted write must
    // not truncate the existing index or book metadata.
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("file");
    let temp = path.with_file_name(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default()
    ));
    fs::write(&temp, &data).map_err(|error| error.to_string())?;
    fs::rename(&temp, &path).map_err(|error| {
        let _ = fs::remove_file(&temp);
        error.to_string()
    })
}

#[tauri::command]
fn sync_fs_exists(
    state: tauri::State<'_, SyncRootState>,
    relative: String,
) -> Result<bool, String> {
    let path = resolve_sync_path(&state, &relative)?;
    Ok(path.exists())
}

/// Size-only stat for sync `head`: avoids reading a whole book (ADR-0030 D13).
#[tauri::command]
fn sync_fs_stat(
    state: tauri::State<'_, SyncRootState>,
    relative: String,
) -> Result<Option<u64>, String> {
    let path = resolve_sync_path(&state, &relative)?;
    match fs::metadata(path) {
        Ok(metadata) => Ok(Some(metadata.len())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn sync_fs_mkdir(state: tauri::State<'_, SyncRootState>, relative: String) -> Result<(), String> {
    let path = resolve_sync_path(&state, &relative)?;
    fs::create_dir_all(path).map_err(|error| error.to_string())
}

#[tauri::command]
fn sync_fs_remove(state: tauri::State<'_, SyncRootState>, relative: String) -> Result<(), String> {
    let path = resolve_sync_path(&state, &relative)?;
    let root = state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .clone()
        .ok_or_else(|| "no sync folder selected".to_string())?;
    if path == root {
        return Err("refusing to remove the sync root".into());
    }
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|error| error.to_string())
    } else if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())
    } else {
        Ok(())
    }
}

#[tauri::command]
fn sync_fs_list(
    state: tauri::State<'_, SyncRootState>,
    relative: String,
) -> Result<Vec<String>, String> {
    let path = resolve_sync_path(&state, &relative)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(path).map_err(|error| error.to_string())?;
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}

const KEYCHAIN_SERVICE: &str = "app.hamesh.reader";

/// Android uses the Keystore-backed native store through keyring-core (the
/// keyring v1 Entry refuses Android). Tauri initialises ndk-context on
/// Android, which Store::new reads for its application context.
#[cfg(target_os = "android")]
fn android_keyring_store() -> Result<(), String> {
    use std::sync::OnceLock;
    static INIT: OnceLock<Result<(), String>> = OnceLock::new();
    INIT.get_or_init(|| {
        let store =
            android_native_keyring_store::Store::new().map_err(|error| error.to_string())?;
        keyring_core::set_default_store(store);
        Ok(())
    })
    .clone()
}

#[cfg(target_os = "android")]
fn keychain_entry(key: &str) -> Result<keyring_core::Entry, String> {
    android_keyring_store()?;
    keyring_core::Entry::new(KEYCHAIN_SERVICE, key).map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
fn keychain_entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|error| error.to_string())
}

#[tauri::command]
fn keychain_set(key: String, value: String) -> Result<(), String> {
    let entry = keychain_entry(&key)?;
    entry
        .set_password(&value)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn keychain_get(key: String) -> Result<Option<String>, String> {
    let entry = keychain_entry(&key)?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn keychain_delete(key: String) -> Result<(), String> {
    let entry = keychain_entry(&key)?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

/// Which package kind is running: AppImage, deb, rpm-family, Windows, Android,
/// or unknown.
#[tauri::command]
fn install_kind() -> String {
    if cfg!(target_os = "android") {
        return "android".into();
    }
    if std::env::var_os("APPIMAGE").is_some() {
        return "appimage".into();
    }
    if cfg!(target_os = "windows") {
        return "windows".into();
    }
    if Path::new("/usr/bin/hamesh").exists() {
        // deb and rpm both install this binary; only Debian-family systems can
        // use the apt one-click path.
        if Path::new("/usr/bin/apt-get").exists() {
            return "deb".into();
        }
        return "package".into();
    }
    "unknown".into()
}

/// Download a .deb from our own GitHub release and install it via
/// `pkexec apt-get install`, which resolves dependencies and asks for the
/// admin password in a system dialog. The caller relaunches afterwards.
fn base64_to_string(value: &str) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(value.trim())
        .map_err(|error| format!("invalid base64: {error}"))?;
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

/// Verify a Tauri updater signature (minisign) against the embedded public
/// key before letting a downloaded package reach pkexec. Mirrors the updater
/// plugin: both the key and the signature are base64-wrapped, and the signed
/// trusted comment must name this version (a tampered manifest could
/// otherwise pair a new version with an older signed artifact).
fn verify_update_signature(
    data: &[u8],
    signature_b64: &str,
    pubkey_b64: &str,
    version: &str,
) -> Result<(), String> {
    let public_key_text = base64_to_string(pubkey_b64)?;
    let signature_text = base64_to_string(signature_b64)?;
    let public_key = minisign_verify::PublicKey::decode(&public_key_text)
        .map_err(|error| format!("invalid updater public key: {error}"))?;
    let signature = minisign_verify::Signature::decode(&signature_text)
        .map_err(|error| format!("invalid update signature: {error}"))?;
    public_key
        .verify(data, &signature, true)
        .map_err(|error| format!("update signature does not match: {error}"))?;
    let version_token = format!("version:{version}");
    if !signature
        .trusted_comment()
        .split_whitespace()
        .any(|token| token == version_token)
    {
        return Err("update signature is for a different version".into());
    }
    Ok(())
}

#[tauri::command]
async fn install_deb_update(
    app: tauri::AppHandle,
    url: String,
    version: String,
    proxy: Option<String>,
) -> Result<(), String> {
    const PREFIX: &str = "https://github.com/smhh22/haamesh/releases/download/";
    if version.is_empty()
        || version.len() > 32
        || !version.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '+' | '_')
        })
    {
        return Err("invalid version".into());
    }
    // Exact URL (no query, fragment, or path tricks) for the requested tag.
    let expected_url = format!("{PREFIX}v{version}/Hamesh_{version}_amd64.deb");
    if url != expected_url {
        return Err("unexpected update URL".into());
    }
    // A manifest cannot pair a newer version number with an older signed
    // artifact: reject anything not newer than the running build.
    let requested = semver::Version::parse(&version).map_err(|_| "invalid version".to_string())?;
    let installed = app.package_info().version.clone();
    if requested <= installed {
        return Err("update is not newer than the installed version".into());
    }
    // A private, unpredictable temp dir: a predictable path under /tmp can be
    // pre-created by another local user (symlink/TOCTOU).
    let unique = format!(
        "hamesh-update-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default()
    );
    let dir = std::env::temp_dir().join(unique);
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }
    let file = dir.join(format!("hamesh_{version}_amd64.deb"));

    // The app-level proxy (sanctioned networks) applies here too: this path
    // bypasses the updater plugin, and GitHub is often unreachable otherwise.
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .redirect(reqwest::redirect::Policy::limited(5));
    if let Some(proxy_url) = proxy.filter(|value| !value.is_empty()) {
        builder =
            builder.proxy(reqwest::Proxy::all(&proxy_url).map_err(|error| error.to_string())?);
    }
    let client = builder.build().map_err(|error| error.to_string())?;

    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("download failed: HTTP {}", response.status()));
    }
    // Stream with a hard cap instead of buffering an unbounded body.
    const MAX_DEB_BYTES: usize = 512 * 1024 * 1024;
    let mut response = response;
    if response.content_length().unwrap_or(0) > MAX_DEB_BYTES as u64 {
        return Err("update file is too large".into());
    }
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if bytes.len() + chunk.len() > MAX_DEB_BYTES {
            return Err("update file is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }

    // The deb path bypasses the Tauri updater, so it must verify the published
    // signature itself; apt installs whatever file it is given.
    let pubkey = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|plugin| plugin.get("pubkey"))
        .and_then(|value| value.as_str())
        .ok_or_else(|| "updater signing key is not configured".to_string())?
        .to_string();
    let signature_url = format!("{url}.sig");
    let mut signature_response = client
        .get(&signature_url)
        .send()
        .await
        .map_err(|error| format!("signature download failed: {error}"))?;
    if !signature_response.status().is_success() {
        return Err(format!(
            "signature download failed: HTTP {}",
            signature_response.status()
        ));
    }
    const MAX_SIGNATURE_BYTES: usize = 16 * 1024;
    if signature_response.content_length().unwrap_or(0) > MAX_SIGNATURE_BYTES as u64 {
        return Err("update signature is too large".into());
    }
    let mut signature_bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = signature_response
        .chunk()
        .await
        .map_err(|error| format!("signature download failed: {error}"))?
    {
        if signature_bytes.len() + chunk.len() > MAX_SIGNATURE_BYTES {
            return Err("update signature is too large".into());
        }
        signature_bytes.extend_from_slice(&chunk);
    }
    let signature_text = String::from_utf8(signature_bytes)
        .map_err(|_| "update signature is not UTF-8".to_string())?;
    verify_update_signature(&bytes, &signature_text, &pubkey, &version)?;

    fs::write(&file, &bytes).map_err(|error| error.to_string())?;

    let status = std::process::Command::new("pkexec")
        .args(["apt-get", "install", "-y"])
        .arg(&file)
        .status()
        .map_err(|error| format!("pkexec unavailable: {error}"))?;
    if !status.success() {
        return Err(format!(
            "installer exited with {status}; install manually: sudo apt install {}",
            file.display()
        ));
    }
    Ok(())
}

/// Response envelope for the Rust-side HTTP bridge.
#[derive(serde::Serialize)]
struct HttpResult {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

/// The bridge's hard ceiling for any response it buffers into memory.
const MAX_BRIDGE_RESPONSE_BYTES: u64 = 1024 * 1024 * 1024;
/// No redirect chain is legitimately longer than this.
const MAX_REDIRECTS: usize = 5;

/// Validate one URL the bridge is about to request. `previous` is the URL of
/// the hop that led here (None for the caller's own URL). Hops must keep the
/// scheme class, never downgrade https to http, and never carry credentials.
fn check_bridge_url(
    url: &reqwest::Url,
    previous: Option<&reqwest::Url>,
) -> Result<(), &'static str> {
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("only http(s) URLs are supported"),
    }
    if !url.username().is_empty() || url.password().is_some_and(|secret| !secret.is_empty()) {
        return Err("credentials in URLs are not allowed");
    }
    if let Some(from) = previous {
        if from.scheme() == "https" && url.scheme() == "http" {
            return Err("redirect from https to http is not allowed");
        }
    }
    Ok(())
}

/// Redirect policy shared by every bridge request (ADR-0026 URL rules): at
/// most five hops, and each hop is checked like the original URL. reqwest's
/// own `limited()` follows a downgrade or a credentialed hop otherwise.
fn bridge_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("too many redirects");
        }
        if let Err(reason) = check_bridge_url(attempt.url(), attempt.previous().last()) {
            return attempt.error(reason);
        }
        attempt.follow()
    })
}

/// Perform an HTTP(S) request for the sync providers, optionally through an
/// HTTP or SOCKS5 proxy (sanctioned networks). Restricted to http/https so the
/// bridge cannot be used for other schemes. `max_bytes` lets a caller lower
/// the response ceiling; it is enforced while the body streams.
#[tauri::command]
async fn http_request(
    method: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
    body: Option<Vec<u8>>,
    proxy: Option<String>,
    max_bytes: Option<u64>,
) -> Result<HttpResult, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("only http(s) URLs are supported".into());
    }
    let cap = max_bytes
        .filter(|limit| *limit > 0)
        .unwrap_or(MAX_BRIDGE_RESPONSE_BYTES)
        .min(MAX_BRIDGE_RESPONSE_BYTES);
    let mut builder = reqwest::Client::builder()
        // Book transfers can be large and links slow; 10 minutes bounds a
        // hung request without cutting off a legitimate upload/download.
        .timeout(std::time::Duration::from_secs(600))
        .connect_timeout(std::time::Duration::from_secs(30))
        .redirect(bridge_redirect_policy());
    if let Some(proxy_url) = proxy.filter(|value| !value.is_empty()) {
        builder =
            builder.proxy(reqwest::Proxy::all(&proxy_url).map_err(|error| error.to_string())?);
    }
    let client = builder.build().map_err(|error| error.to_string())?;

    let request_method =
        reqwest::Method::from_bytes(method.as_bytes()).map_err(|error| error.to_string())?;
    let mut request = client.request(request_method, &url);
    for (name, value) in headers {
        request = request.header(name, value);
    }
    if let Some(bytes) = body {
        request = request.body(bytes);
    }
    let mut response = request.send().await.map_err(|error| error.to_string())?;

    let status = response.status().as_u16();
    let response_headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                value.to_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    if response.content_length().unwrap_or(0) > cap {
        return Err("response too large".into());
    }
    // Stream so the cap bites before the whole body sits in memory.
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if body.len() as u64 + chunk.len() as u64 > cap {
            return Err("response too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(HttpResult {
        status,
        headers: response_headers,
        body,
    })
}

/// Cancellation flags for in-flight link downloads, keyed by a JS token.
struct LinkDownloads(Mutex<HashMap<String, Arc<AtomicBool>>>);

#[derive(serde::Serialize)]
struct LinkDownloadResult {
    sha256: String,
    bytes: u64,
    /// The response's Content-Type, for callers that name the file from it.
    content_type: Option<String>,
}

/// Stream a link-only book's bytes to the app data directory while hashing
/// them (ADR-0026). Progress is emitted as `link-download-progress` events;
/// cancellation comes through `link_cancel`. The caller decides what to do
/// with the file once the digest is known (materialize or dedupe).
#[tauri::command]
async fn link_download(
    app: tauri::AppHandle,
    state: tauri::State<'_, LinkDownloads>,
    url: String,
    relative: String,
    proxy: Option<String>,
    token: String,
    max_bytes: u64,
) -> Result<LinkDownloadResult, String> {
    // Book links get the full policy up front: http(s) and no credentials.
    let target = reqwest::Url::parse(&url).map_err(|_| "invalid URL".to_string())?;
    check_bridge_url(&target, None).map_err(str::to_string)?;
    if !relative.starts_with("downloads/") {
        return Err("link downloads must target downloads/".into());
    }
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut downloads = state.0.lock().map_err(|error| error.to_string())?;
        downloads.insert(token.clone(), flag.clone());
    }

    let result = stream_link_download(&app, &url, &relative, proxy, &token, max_bytes, &flag).await;

    if let Ok(mut downloads) = state.0.lock() {
        downloads.remove(&token);
    }
    result
}

async fn stream_link_download(
    app: &tauri::AppHandle,
    url: &str,
    relative: &str,
    proxy: Option<String>,
    token: &str,
    max_bytes: u64,
    flag: &AtomicBool,
) -> Result<LinkDownloadResult, String> {
    let mut builder = reqwest::Client::builder()
        // No total timeout: course videos can take a while. The connect
        // timeout bounds a dead endpoint, the read timeout a stalled stream
        // (every chunk must arrive within a minute), and the cancel token
        // bounds the rest.
        .connect_timeout(std::time::Duration::from_secs(30))
        .read_timeout(std::time::Duration::from_secs(60))
        .redirect(bridge_redirect_policy());
    if let Some(proxy_url) = proxy.filter(|value| !value.is_empty()) {
        builder =
            builder.proxy(reqwest::Proxy::all(&proxy_url).map_err(|error| error.to_string())?);
    }
    let client = builder.build().map_err(|error| error.to_string())?;

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("download failed: HTTP {status}"));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let total = response.content_length();
    if max_bytes > 0 && total.is_some_and(|length| length > max_bytes) {
        return Err("download-too-large".into());
    }

    let path = resolve_data_path(app, relative)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut file = fs::File::create(&path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = std::time::Instant::now();

    let outcome: Result<(), String> = loop {
        if flag.load(Ordering::Relaxed) {
            break Err("cancelled".into());
        }
        match response.chunk().await {
            Ok(Some(chunk)) => {
                received += chunk.len() as u64;
                if max_bytes > 0 && received > max_bytes {
                    break Err("download-too-large".into());
                }
                use std::io::Write;
                if let Err(error) = file.write_all(&chunk) {
                    break Err(error.to_string());
                }
                hasher.update(&chunk);
                if last_emit.elapsed() >= std::time::Duration::from_millis(250) {
                    last_emit = std::time::Instant::now();
                    let _ = app.emit(
                        "link-download-progress",
                        serde_json::json!({
                            "token": token,
                            "received": received,
                            "total": total,
                        }),
                    );
                }
            }
            Ok(None) => break Ok(()),
            Err(error) => break Err(error.to_string()),
        }
    };
    drop(file);

    if let Err(error) = outcome {
        let _ = fs::remove_file(&path);
        return Err(error);
    }

    let digest = hasher.finalize();
    let sha256 = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let _ = app.emit(
        "link-download-progress",
        serde_json::json!({ "token": token, "received": received, "total": received }),
    );
    Ok(LinkDownloadResult {
        sha256,
        bytes: received,
        content_type,
    })
}

#[tauri::command]
fn link_cancel(state: tauri::State<'_, LinkDownloads>, token: String) -> Result<(), String> {
    if let Some(flag) = state
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .get(&token)
    {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

const ANDROID_UPDATE_MAX_BYTES: u64 = 300 * 1024 * 1024;

/// Stable `major.minor.patch` only; release assets use this exact shape.
fn parse_stable_version(value: &str) -> Option<(u64, u64, u64)> {
    let trimmed = value.strip_prefix('v').unwrap_or(value);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Whitelisted release asset; the version is validated before this is called.
fn android_apk_url(version: &str) -> String {
    format!(
        "https://github.com/smhh22/haamesh/releases/download/v{version}/Hamesh_{version}_universal.apk"
    )
}

#[derive(serde::Serialize)]
struct AndroidUpdateResult {
    ok: bool,
    code: Option<String>,
}

impl AndroidUpdateResult {
    fn failure(code: &str) -> Self {
        Self {
            ok: false,
            code: Some(code.to_string()),
        }
    }
}

#[cfg(target_os = "android")]
struct AndroidUpdateState(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct MobileInstallResponse {
    ok: bool,
    code: Option<String>,
}

/// Registers the app-local Kotlin installer plugin on Android. The Rust command
/// verifies the version/URL/size; Kotlin verifies package name, signer, and
/// versionCode against the installed app before opening the system installer.
fn android_update_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::<tauri::Wry>::new("hamesh-android-update")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin("app.hamesh.reader", "UpdatePlugin")?;
                app.manage(AndroidUpdateState(handle));
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, api);
            }
            Ok(())
        })
        .build()
}

#[tauri::command]
async fn android_update_install(
    app: tauri::AppHandle,
    version: String,
    proxy: Option<String>,
) -> Result<AndroidUpdateResult, String> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, version, proxy);
        Ok(AndroidUpdateResult::failure("unsupported_platform"))
    }
    #[cfg(target_os = "android")]
    {
        let Some(candidate) = parse_stable_version(&version) else {
            return Ok(AndroidUpdateResult::failure("invalid_version"));
        };
        let current_text = app.package_info().version.to_string();
        let Some(current) = parse_stable_version(&current_text) else {
            return Ok(AndroidUpdateResult::failure("invalid_version"));
        };
        if candidate <= current {
            return Ok(AndroidUpdateResult::failure("not_newer"));
        }
        let Ok(cache) = app.path().app_cache_dir() else {
            return Ok(AndroidUpdateResult::failure("storage_failed"));
        };
        let updates_dir = cache.join("updates");
        if fs::create_dir_all(&updates_dir).is_err() {
            return Ok(AndroidUpdateResult::failure("storage_failed"));
        }
        let final_path = updates_dir.join(format!("Hamesh-{version}.apk"));
        let temp_path = updates_dir.join(format!("Hamesh-{version}.apk.tmp"));
        let _ = fs::remove_file(&temp_path);

        let redirects = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("too many redirects");
            }
            if attempt.url().scheme() == "https" {
                attempt.follow()
            } else {
                attempt.error("updates must stay on https")
            }
        });
        let mut builder = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(30))
            .timeout(std::time::Duration::from_secs(600))
            .redirect(redirects);
        if let Some(proxy_url) = proxy.filter(|value| !value.is_empty()) {
            let Ok(proxy) = reqwest::Proxy::all(&proxy_url) else {
                return Ok(AndroidUpdateResult::failure("download_failed"));
            };
            builder = builder.proxy(proxy);
        }
        let Ok(client) = builder.build() else {
            return Ok(AndroidUpdateResult::failure("download_failed"));
        };
        let url = android_apk_url(&version);
        let mut response = match client.get(&url).send().await {
            Ok(response) if response.status().is_success() => response,
            _ => return Ok(AndroidUpdateResult::failure("download_failed")),
        };
        if response
            .content_length()
            .is_some_and(|length| length > ANDROID_UPDATE_MAX_BYTES)
        {
            return Ok(AndroidUpdateResult::failure("too_large"));
        }
        let Ok(mut file) = fs::File::create(&temp_path) else {
            return Ok(AndroidUpdateResult::failure("storage_failed"));
        };
        use std::io::Write;
        let mut received: u64 = 0;
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    received += chunk.len() as u64;
                    if received > ANDROID_UPDATE_MAX_BYTES {
                        drop(file);
                        let _ = fs::remove_file(&temp_path);
                        return Ok(AndroidUpdateResult::failure("too_large"));
                    }
                    if file.write_all(&chunk).is_err() {
                        drop(file);
                        let _ = fs::remove_file(&temp_path);
                        return Ok(AndroidUpdateResult::failure("storage_failed"));
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    drop(file);
                    let _ = fs::remove_file(&temp_path);
                    return Ok(AndroidUpdateResult::failure("download_failed"));
                }
            }
        }
        drop(file);
        if received == 0 || fs::rename(&temp_path, &final_path).is_err() {
            let _ = fs::remove_file(&temp_path);
            return Ok(AndroidUpdateResult::failure("download_failed"));
        }
        // Only the newest downloaded APK needs to stay in cache.
        if let Ok(entries) = fs::read_dir(&updates_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path != final_path
                    && path.extension().and_then(|ext| ext.to_str()) == Some("apk")
                {
                    let _ = fs::remove_file(path);
                }
            }
        }
        let state = app.state::<AndroidUpdateState>();
        #[derive(serde::Serialize)]
        struct InstallArgs {
            path: String,
            version: String,
        }
        match state.0.run_mobile_plugin::<MobileInstallResponse>(
            "installApk",
            InstallArgs {
                path: final_path.to_string_lossy().into_owned(),
                version,
            },
        ) {
            Ok(response) => Ok(AndroidUpdateResult {
                ok: response.ok,
                code: response.code,
            }),
            Err(_) => Ok(AndroidUpdateResult::failure("install_failed")),
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(android_update_plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            data_read,
            data_write,
            data_remove,
            data_list,
            media_server_start,
            platform_caps,
            initial_book_path,
            read_external_file,
            db_execute,
            db_execute_batch,
            db_select,
            sync_pick_root,
            sync_restore_root,
            sftp::sftp_connect,
            sftp::sftp_read,
            sftp::sftp_write,
            sftp::sftp_mkdir,
            sftp::sftp_exists,
            sftp::sftp_size,
            sftp::sftp_remove,
            sftp::sftp_list,
            sftp::sftp_disconnect,
            sync_root,
            sync_fs_read,
            sync_fs_write,
            sync_fs_exists,
            sync_fs_stat,
            sync_fs_mkdir,
            sync_fs_remove,
            sync_fs_list,
            keychain_set,
            keychain_get,
            keychain_delete,
            install_kind,
            install_deb_update,
            android_update_install,
            http_request,
            link_download,
            link_cancel
        ])
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            fs::create_dir_all(&data_dir)?;
            let connection = rusqlite::Connection::open(data_dir.join("hamesh.db"))?;
            app.manage(DbState(Mutex::new(connection)));
            app.manage(media::MediaState {
                base_url: Mutex::new(None),
            });
            app.manage(SyncRootState(Mutex::new(None)));
            app.manage(LinkDownloads(Mutex::new(HashMap::new())));
            app.manage(sftp::SftpSessions(Mutex::new(
                std::collections::HashMap::new(),
            )));

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Hāmesh");
}

#[cfg(test)]
mod tests {
    use super::{check_bridge_url, resolve_beneath, verify_update_signature};
    use std::fs;
    use std::path::{Path, PathBuf};

    fn temp_dir(name: &str) -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("hamesh-path-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn rejects_empty_absolute_and_parent_paths() {
        let base = temp_dir("invalid");
        let absolute = base.join("outside");
        let cases = [
            "".to_string(),
            "   ".to_string(),
            absolute.to_string_lossy().into_owned(),
            "../outside".to_string(),
            "books/../../outside".to_string(),
        ];
        for case in cases {
            assert!(
                resolve_beneath(&base, &case).is_err(),
                "accepted invalid path {case:?}"
            );
        }
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn limits_data_paths_to_known_roots() {
        for allowed in [
            "books/book.epub",
            "covers/cover.jpg",
            "downloads/temp.epub",
            "library.json",
            "device-id",
        ] {
            assert!(super::validate_data_relative(allowed).is_ok(), "{allowed}");
        }
        for denied in [
            "",
            "hamesh.db",
            "hamesh.db-wal",
            "../secret",
            "sync_root",
            "books/../../x",
        ] {
            assert!(super::validate_data_relative(denied).is_err(), "{denied}");
        }
    }

    #[test]
    fn resolves_missing_nested_paths() {
        let base = temp_dir("nested");
        let resolved = resolve_beneath(&base, "books/abc.epub").unwrap();
        assert_eq!(resolved, base.join("books").join("abc.epub"));
        let _ = fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_components() {
        let base = temp_dir("symlink");
        let outside = temp_dir("outside");
        std::os::unix::fs::symlink(&outside, base.join("books")).unwrap();
        let error = resolve_beneath(&base, "books/book.epub").unwrap_err();
        assert!(error.contains("symlink"), "unexpected error: {error}");
        let _ = fs::remove_dir_all(base);
        let _ = fs::remove_dir_all(outside);
    }

    #[test]
    fn rejects_malformed_update_signatures() {
        assert!(verify_update_signature(b"payload", "not-base64!", "also-not!", "1.0.0").is_err());
    }

    #[test]
    fn bridge_urls_must_be_http_s_without_credentials() {
        let url = |value: &str| reqwest::Url::parse(value).expect("parse");
        assert_eq!(
            check_bridge_url(&url("https://example.com/a.epub"), None),
            Ok(())
        );
        assert_eq!(
            check_bridge_url(&url("http://example.com/a.epub"), None),
            Ok(())
        );
        assert_eq!(
            check_bridge_url(&url("http://127.0.0.1:8787/v1/health"), None),
            Ok(())
        );
        assert!(check_bridge_url(&url("ftp://example.com/a.epub"), None).is_err());
        assert!(check_bridge_url(&url("file:///etc/passwd"), None).is_err());
        assert!(check_bridge_url(&url("https://user:pass@example.com/a"), None).is_err());
        assert!(check_bridge_url(&url("https://user@example.com/a"), None).is_err());
    }

    #[test]
    fn bridge_redirects_never_downgrade_or_add_credentials() {
        let url = |value: &str| reqwest::Url::parse(value).expect("parse");
        let https = url("https://example.com/start");
        let http = url("http://example.com/start");
        assert_eq!(
            check_bridge_url(&url("https://cdn.example.com/a"), Some(&https)),
            Ok(())
        );
        assert_eq!(
            check_bridge_url(&url("http://other.example.com/a"), Some(&http)),
            Ok(())
        );
        // A secure origin may not be led onto a cleartext one.
        assert!(check_bridge_url(&url("http://example.com/a"), Some(&https)).is_err());
        // Whatever the origin, a hop never carries credentials.
        assert!(check_bridge_url(&url("http://u:p@example.com/a"), Some(&http)).is_err());
        assert!(check_bridge_url(&url("ftp://example.com/a"), Some(&https)).is_err());
    }

    #[test]
    fn parses_only_stable_versions_and_builds_the_pinned_apk_url() {
        assert_eq!(super::parse_stable_version("2.15.1"), Some((2, 15, 1)));
        assert_eq!(super::parse_stable_version("v0.1.2"), Some((0, 1, 2)));
        assert!(super::parse_stable_version("2.16").is_none());
        assert!(super::parse_stable_version("2.16.0-rc1").is_none());
        assert!(super::parse_stable_version("../2.16.0").is_none());
        assert_eq!(
            super::android_apk_url("2.16.0"),
            "https://github.com/smhh22/haamesh/releases/download/v2.16.0/Hamesh_2.16.0_universal.apk"
        );
        assert!(super::parse_stable_version("2.16.0") > super::parse_stable_version("2.15.9"));
        assert!(super::parse_stable_version("2.15.9") < super::parse_stable_version("2.16.0"));
    }

    /// Verifies the real release artifacts when the paths are supplied:
    /// HAMESH_UPDATE_DEB, HAMESH_UPDATE_SIG, HAMESH_UPDATE_PUBKEY and
    /// HAMESH_UPDATE_VERSION. No-op on CI where they are absent.
    #[test]
    fn verifies_a_real_release_when_artifacts_are_provided() {
        let (Ok(deb_path), Ok(sig_path), Ok(pubkey_path)) = (
            std::env::var("HAMESH_UPDATE_DEB"),
            std::env::var("HAMESH_UPDATE_SIG"),
            std::env::var("HAMESH_UPDATE_PUBKEY"),
        ) else {
            return;
        };
        let version = std::env::var("HAMESH_UPDATE_VERSION").unwrap_or_default();
        let data = fs::read(deb_path).unwrap();
        let signature = fs::read_to_string(sig_path).unwrap();
        let pubkey = fs::read_to_string(pubkey_path).unwrap();

        verify_update_signature(&data, &signature, &pubkey, &version)
            .expect("a published signature must verify");

        let mut tampered = data.clone();
        tampered[0] ^= 0xff;
        assert!(verify_update_signature(&tampered, &signature, &pubkey, &version).is_err());
        assert!(verify_update_signature(&data, &signature, &pubkey, "0.0.1").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn allows_a_symlinked_base() {
        let real = temp_dir("real-base");
        let link = temp_dir("link-parent").join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let resolved = resolve_beneath(&link, "books/book.epub").unwrap();
        assert_eq!(resolved, Path::new(&link).join("books").join("book.epub"));
        let _ = fs::remove_dir_all(real);
        let _ = fs::remove_dir_all(link.parent().unwrap());
    }
}
