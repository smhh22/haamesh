//! SFTP access for the sync provider. The user's own server and credentials;
//! no vendor service. Host keys are trusted on first use and pinned per
//! host:port in the app config, so a changed server key fails the connection
//! instead of silently accepting a man-in-the-middle.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use russh::client::{self, AuthResult, Handle};
use russh::keys::{
    HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, decode_secret_key, load_secret_key,
};
use russh_sftp::client::SftpSession;
use tauri::Manager;

const KNOWN_HOSTS_FILE: &str = "sftp_known_hosts.json";

#[derive(Clone)]
pub(crate) struct SftpSessionEntry {
    session: Arc<SftpSession>,
    base: String,
}

pub struct SftpSessions(pub Mutex<HashMap<String, SftpSessionEntry>>);

struct ClientHandler {
    expected: Option<String>,
    observed: Arc<Mutex<Option<String>>>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_public_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        if let Ok(mut slot) = self.observed.lock() {
            *slot = Some(fingerprint.clone());
        }
        Ok(match &self.expected {
            Some(expected) => expected == &fingerprint,
            // Trust on first use: accept and pin after a successful auth.
            None => true,
        })
    }
}

fn known_hosts_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let config = app
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&config).map_err(|error| error.to_string())?;
    Ok(config.join(KNOWN_HOSTS_FILE))
}

fn read_known_hosts(app: &tauri::AppHandle) -> HashMap<String, String> {
    let Ok(path) = known_hosts_path(app) else {
        return HashMap::new();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn host_key(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}

/// Normalize the user-chosen SFTP base: an absolute POSIX path with no `..`.
/// An empty base means the remote root (`/`).
fn normalize_remote_base(base: Option<String>) -> Result<String, String> {
    let raw = base.unwrap_or_default();
    let trimmed = raw.trim();
    let candidate = if trimmed.is_empty() { "/" } else { trimmed };
    if !candidate.starts_with('/') || candidate.contains('\0') || candidate.contains('\\') {
        return Err("remote base must be an absolute POSIX path".into());
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in candidate.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err("remote base must not contain '..'".into()),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        Ok("/".into())
    } else {
        Ok(format!("/{}", parts.join("/")))
    }
}

/// Resolve a path from the webview strictly below the session's normalized
/// base. Absolute inputs, `..`, NUL, and backslashes are rejected; an empty
/// relative path names the base folder itself (used for existence checks).
fn resolve_remote_path(base: &str, relative: &str) -> Result<String, String> {
    if relative.contains('\0') || relative.contains('\\') {
        return Err("invalid remote path".into());
    }
    if relative.starts_with('/') {
        return Err("remote paths must be relative to the configured base".into());
    }
    let mut parts: Vec<&str> = base.split('/').filter(|part| !part.is_empty()).collect();
    for part in relative.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err("remote path must not contain '..'".into()),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        Ok("/".into())
    } else {
        Ok(format!("/{}", parts.join("/")))
    }
}

/// Missing-file detection: the protocol status code when the server is
/// well-behaved, and the status message as a fallback. Some servers report a
/// missing path as a generic failure whose message is "No such file", which
/// used to surface as a sync error from `head()`/`exists`.
fn is_missing(error: &russh_sftp::client::error::Error) -> bool {
    use russh_sftp::protocol::StatusCode;
    if matches!(
        error,
        russh_sftp::client::error::Error::Status(status)
            if status.status_code == StatusCode::NoSuchFile
    ) {
        return true;
    }
    let text = error.to_string().to_lowercase();
    text.contains("no such file") || text.contains("not found") || text.contains("enoent")
}

/// Create one directory if it is not already there. The result is verified by
/// a metadata lookup rather than by matching error text, so permission
/// failures still surface while duplicate/racy creations are tolerated.
async fn ensure_dir(sftp: &SftpSession, path: &str) -> Result<(), String> {
    if sftp.metadata(path.to_string()).await.is_ok() {
        return Ok(());
    }
    match sftp.create_dir(path.to_string()).await {
        Ok(()) => Ok(()),
        Err(error) => {
            if sftp.metadata(path.to_string()).await.is_ok() {
                Ok(())
            } else {
                Err(format!("mkdir {path}: {error}"))
            }
        }
    }
}

async fn lookup_session(
    sessions: &tauri::State<'_, SftpSessions>,
    id: &str,
) -> Result<SftpSessionEntry, String> {
    sessions
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .get(id)
        .cloned()
        .ok_or_else(|| "sftp session not connected".to_string())
}

/// Create (or truncate) `path` and write `data` through one open, so the
/// whole file lands behind a rename. russh-sftp's session-level `write()`
/// opens with the WRITE flag only and fails with SSH_FX_NO_SUCH_FILE on a
/// path that does not exist yet; `create()` is the create-or-truncate open
/// the temp file needs.
async fn write_created(sftp: &SftpSession, path: &str, data: &[u8]) -> Result<(), String> {
    use tokio::io::AsyncWriteExt as _;
    let mut file = sftp.create(path).await.map_err(|error| error.to_string())?;
    let mut failure = file
        .write_all(data)
        .await
        .err()
        .map(|error| error.to_string());
    if let Err(error) = file.close().await
        && failure.is_none()
    {
        failure = Some(error.to_string());
    }
    failure.map_or(Ok(()), Err)
}

/// One atomic file write: write a sibling temp file, then rename it into
/// place. A dropped connection can leave the temp file behind but never a
/// truncated final file. Parent folders are created only when the temp open
/// reports a missing path — the common case (existing folder) is one round
/// trip instead of one metadata lookup per ancestor.
async fn write_remote_file(sftp: &SftpSession, path: &str, data: &[u8]) -> Result<(), String> {
    let unique = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default()
    );
    let temp = format!("{path}.tmp-{unique}");
    if let Err(error) = write_created(sftp, temp.as_str(), data).await {
        // The open failed because an ancestor is missing, not because of the
        // write itself: create the parents and retry once.
        ensure_parents(sftp, path).await?;
        if let Err(error) = write_created(sftp, temp.as_str(), data).await {
            let _ = sftp.remove_file(temp.as_str()).await;
            return Err(format!("write {temp}: {error}"));
        }
    }
    if sftp.rename(temp.as_str(), path).await.is_err() {
        // SFTP v3 servers may refuse to rename over an existing file; fall
        // back to replacing it. The new file is already complete.
        let _ = sftp.remove_file(path).await;
        if let Err(error) = sftp.rename(temp.as_str(), path).await {
            let _ = sftp.remove_file(temp.as_str()).await;
            return Err(format!("rename {temp}: {error}"));
        }
    }
    Ok(())
}

/// Create every missing ancestor of `path` (absolute path components only).
async fn ensure_parents(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let mut prefix = String::new();
    let parts: Vec<&str> = path.split('/').collect();
    for part in &parts[..parts.len().saturating_sub(1)] {
        if part.is_empty() {
            continue;
        }
        prefix = format!("{prefix}/{part}");
        ensure_dir(sftp, &prefix).await?;
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sftp_connect(
    app: tauri::AppHandle,
    sessions: tauri::State<'_, SftpSessions>,
    host: String,
    port: u16,
    username: String,
    password: Option<String>,
    key_path: Option<String>,
    key_data: Option<String>,
    key_passphrase: Option<String>,
    base: Option<String>,
) -> Result<String, String> {
    let host = host.trim().to_string();
    if host.is_empty() || host.contains('/') || host.contains(' ') {
        return Err("invalid host".into());
    }
    if username.trim().is_empty() {
        return Err("username required".into());
    }
    let base = normalize_remote_base(base)?;
    let key = host_key(&host, port);
    let known = read_known_hosts(&app);
    let expected = known.get(&key).cloned();
    let observed = Arc::new(Mutex::new(None));
    let handler = ClientHandler {
        expected: expected.clone(),
        observed: observed.clone(),
    };
    let config = Arc::new(client::Config::default());
    let mut handle: Handle<ClientHandler> = client::connect(config, (host.as_str(), port), handler)
        .await
        .map_err(|error| format!("connect failed: {error}"))?;

    // A picked key file arrives as data (works on Android sandboxes where the
    // app cannot read arbitrary paths); a typed path stays for desktop users.
    // Credentials are tried in order (password, then key) instead of picking
    // exactly one: a stored password that the server no longer accepts must
    // not shadow a perfectly good key.
    let password = password.filter(|value| !value.is_empty());
    let key_data = key_data.filter(|value| !value.trim().is_empty());
    let key_path = key_path.filter(|value| !value.is_empty());
    if password.is_none() && key_data.is_none() && key_path.is_none() {
        return Err("password or private key required".into());
    }

    let mut authenticated = false;
    let mut last_error = "authentication failed".to_string();
    if let Some(password) = password.as_deref() {
        match handle
            .authenticate_password(username.clone(), password)
            .await
        {
            Ok(AuthResult::Success) => authenticated = true,
            Ok(_) => last_error = "password rejected".into(),
            // A server that closes the connection on a failed method ends the
            // flow here; a later attempt would only report another error.
            Err(error) => last_error = format!("password auth failed: {error}"),
        }
    }
    if !authenticated {
        let secret = if let Some(data) = key_data.as_deref() {
            Some(
                decode_secret_key(data, key_passphrase.as_deref())
                    .map_err(|error| format!("cannot parse private key: {error}"))?,
            )
        } else if let Some(path) = key_path.as_deref() {
            Some(
                load_secret_key(PathBuf::from(path), key_passphrase.as_deref())
                    .map_err(|error| format!("cannot read private key: {error}"))?,
            )
        } else {
            None
        };
        if let Some(secret) = secret {
            match handle
                .authenticate_publickey(
                    username.clone(),
                    PrivateKeyWithHashAlg::new(Arc::new(secret), Some(HashAlg::Sha256)),
                )
                .await
            {
                Ok(AuthResult::Success) => authenticated = true,
                Ok(_) => last_error = format!("{last_error}; key rejected"),
                Err(error) => last_error = format!("{last_error}; key auth failed: {error}"),
            }
        }
    }
    if !authenticated {
        return Err(last_error);
    }

    // Pin the host key only after successful authentication.
    if expected.is_none() {
        if let Some(fingerprint) = observed.lock().ok().and_then(|slot| slot.clone()) {
            let mut map = read_known_hosts(&app);
            map.insert(key, fingerprint);
            if let Ok(path) = known_hosts_path(&app) {
                let _ =
                    std::fs::write(path, serde_json::to_string_pretty(&map).unwrap_or_default());
            }
        }
    }

    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| error.to_string())?;
    // The channel must enter the sftp subsystem before the SFTP session
    // starts: without this request the server never sends the version
    // packet and SftpSession::new times out.
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("sftp subsystem request failed: {error}"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("sftp handshake failed: {error}"))?;
    // The chosen remote folder must already exist; every command path is
    // resolved relative to this stored base, so uploads never reach above it.
    match sftp.metadata(base.clone()).await {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err(format!("not a folder: {base}")),
        Err(error) if is_missing(&error) => {
            return Err(format!("remote folder not found: {base}"));
        }
        Err(error) => return Err(format!("cannot check {base}: {error}")),
    }
    let id = format!(
        "sftp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default()
    );
    sessions
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .insert(
            id.clone(),
            SftpSessionEntry {
                session: Arc::new(sftp),
                base,
            },
        );
    Ok(id)
}

#[tauri::command]
pub async fn sftp_read(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
) -> Result<Option<Vec<u8>>, String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    match entry.session.read(path).await {
        Ok(data) => Ok(Some(data)),
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn sftp_write(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
    data: Vec<u8>,
) -> Result<(), String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    if path == entry.base {
        return Err("refusing to write the SFTP base folder".into());
    }
    write_remote_file(&entry.session, &path, &data).await
}

#[tauri::command]
pub async fn sftp_mkdir(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
) -> Result<(), String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    if path == entry.base {
        return Ok(());
    }
    let mut prefix = String::new();
    for part in path.split('/') {
        if part.is_empty() {
            continue;
        }
        prefix = format!("{prefix}/{part}");
        ensure_dir(&entry.session, &prefix).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_exists(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
) -> Result<bool, String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    match entry.session.try_exists(path).await {
        Ok(exists) => Ok(exists),
        Err(error) if is_missing(&error) => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

/// Size of a remote file, or `None` when it does not exist. One metadata
/// round trip, so the sync engine's per-book HEAD probes stay cheap.
#[tauri::command]
pub async fn sftp_size(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
) -> Result<Option<u64>, String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    match entry.session.metadata(path).await {
        Ok(metadata) => Ok(Some(metadata.size.unwrap_or(0))),
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn sftp_remove(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
) -> Result<(), String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    if path == entry.base {
        return Err("refusing to remove the SFTP base folder".into());
    }
    remove_tree(&entry.session, &path).await
}

async fn remove_tree(sftp: &SftpSession, path: &str) -> Result<(), String> {
    match sftp.metadata(path).await {
        Err(error) if is_missing(&error) => return Ok(()),
        Err(error) => return Err(error.to_string()),
        Ok(metadata) => {
            if metadata.is_dir() {
                let entries = sftp
                    .read_dir(path)
                    .await
                    .map_err(|error| error.to_string())?;
                let children: Vec<String> = entries
                    .filter(|entry| entry.file_name() != "." && entry.file_name() != "..")
                    .map(|entry| format!("{path}/{}", entry.file_name()))
                    .collect();
                for child in children {
                    Box::pin(remove_tree(sftp, &child)).await?;
                }
                sftp.remove_dir(path)
                    .await
                    .map_err(|error| error.to_string())
            } else {
                sftp.remove_file(path)
                    .await
                    .map_err(|error| error.to_string())
            }
        }
    }
}

#[tauri::command]
pub async fn sftp_list(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
    path: String,
) -> Result<Vec<String>, String> {
    let entry = lookup_session(&sessions, &session).await?;
    let path = resolve_remote_path(&entry.base, &path)?;
    let entries = match entry.session.read_dir(path).await {
        Ok(entries) => entries,
        Err(error) if is_missing(&error) => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut names: Vec<String> = entries
        .filter(|entry| entry.file_name() != "." && entry.file_name() != "..")
        .map(|entry| entry.file_name())
        .collect();
    names.sort();
    Ok(names)
}

#[tauri::command]
pub fn sftp_disconnect(
    sessions: tauri::State<'_, SftpSessions>,
    session: String,
) -> Result<(), String> {
    sessions
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&session);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_bases_and_resolves_paths_below_them() {
        assert_eq!(normalize_remote_base(None).unwrap(), "/");
        assert_eq!(normalize_remote_base(Some("  ".to_string())).unwrap(), "/");
        assert_eq!(
            normalize_remote_base(Some("/home/user/Hamesh/".to_string())).unwrap(),
            "/home/user/Hamesh"
        );
        assert!(normalize_remote_base(Some("relative/base".to_string())).is_err());
        assert!(normalize_remote_base(Some("/home/../etc".to_string())).is_err());

        assert_eq!(
            resolve_remote_path("/home/user/Hamesh", "Hamesh/index.json").unwrap(),
            "/home/user/Hamesh/Hamesh/index.json"
        );
        assert_eq!(resolve_remote_path("/", "Hamesh/x").unwrap(), "/Hamesh/x");
        assert_eq!(resolve_remote_path("/srv/base", "").unwrap(), "/srv/base");
        assert_eq!(
            resolve_remote_path("/srv/base", "a//b/./c").unwrap(),
            "/srv/base/a/b/c"
        );
        assert!(resolve_remote_path("/srv/base", "../other").is_err());
        assert!(resolve_remote_path("/srv/base", "a/../../other").is_err());
        assert!(resolve_remote_path("/srv/base", "/etc/passwd").is_err());
        assert!(resolve_remote_path("/srv/base", "a\\..\\b").is_err());
    }

    #[test]
    fn host_keys_are_scoped_by_port() {
        assert_eq!(host_key("example.com", 22), "example.com:22");
        assert_ne!(host_key("example.com", 22), host_key("example.com", 2222));
    }

    /// Path of the OpenSSH standalone SFTP server, when this machine has one.
    fn sftp_server_path() -> Option<&'static str> {
        let candidates = [
            "/usr/lib/openssh/sftp-server",
            "/usr/lib/sftp-server",
            "/usr/libexec/sftp-server",
        ];
        candidates
            .into_iter()
            .find(|path| std::path::Path::new(path).is_file())
    }

    /// Run `assertions` against a real OpenSSH sftp-server speaking the
    /// protocol over stdio. The server serves the whole filesystem, so every
    /// test path must stay under the unique scratch directory.
    async fn with_sftp_server(assertions: impl AsyncFnOnce(SftpSession, String)) {
        let Some(server) = sftp_server_path() else {
            eprintln!("skipping: no standalone sftp-server binary on this machine");
            return;
        };
        let scratch = std::env::temp_dir().join(format!(
            "hamesh-sftp-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&scratch).expect("scratch dir");

        let mut child = tokio::process::Command::new(server)
            .arg("-e") // log to stderr, not syslog
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sftp-server");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = child.stdout.take().expect("stdout");
        let (client, server_side) = tokio::io::duplex(64 * 1024);
        let (mut server_read, mut server_write) = tokio::io::split(server_side);
        let downstream = tokio::spawn(async move {
            let _ = tokio::io::copy(&mut server_read, &mut stdin).await;
        });
        let upstream = tokio::spawn(async move {
            let _ = tokio::io::copy(&mut stdout, &mut server_write).await;
        });
        let sftp = SftpSession::new(client)
            .await
            .expect("sftp handshake with sftp-server");

        assertions(sftp, scratch.to_string_lossy().into_owned()).await;

        child.kill().await.ok();
        downstream.abort();
        upstream.abort();
        let _ = tokio::fs::remove_dir_all(&scratch).await;
    }

    #[tokio::test]
    async fn writes_creates_replaces_and_deletes_through_a_real_server() {
        with_sftp_server(async |sftp, scratch| {
            let path = format!("{scratch}/Hamesh/index.json");
            write_remote_file(&sftp, &path, b"first")
                .await
                .expect("fresh write");
            assert_eq!(sftp.read(path.as_str()).await.expect("read back"), b"first");

            // Replacing an existing file exercises the rename fallback.
            write_remote_file(&sftp, &path, b"second version")
                .await
                .expect("replace");
            assert_eq!(
                sftp.read(path.as_str()).await.expect("read back"),
                b"second version"
            );

            // Deep paths get their parents implicitly.
            let deep = format!("{scratch}/Hamesh/books/deadbeef/book.epub");
            write_remote_file(&sftp, &deep, b"book bytes")
                .await
                .expect("deep write");
            assert_eq!(
                sftp.read(deep.as_str()).await.expect("read back"),
                b"book bytes"
            );

            // A missing file reads as absent, not as an error.
            let missing = sftp.read(format!("{scratch}/Hamesh/nope.json")).await;
            assert!(missing.is_err() && is_missing(&missing.unwrap_err()));

            // No temp files are left behind.
            let entries = sftp
                .read_dir(format!("{scratch}/Hamesh"))
                .await
                .expect("list");
            let names: Vec<String> = entries
                .map(|entry| entry.file_name())
                .filter(|n| !n.starts_with('.'))
                .collect();
            assert!(names.contains(&"index.json".to_string()));
            assert!(
                names.iter().all(|name| !name.contains(".tmp-")),
                "leftover temp files: {names:?}"
            );
        })
        .await;
    }
}
