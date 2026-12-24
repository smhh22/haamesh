//! Business logic for the Hāmesh server: accounts, devices, invites, key
//! bundles, encrypted object storage, and device pairing. The HTTP layer is a
//! thin adapter over these methods; CLI admin commands call them directly.

use crate::config::Config;
use crate::db;
use crate::util::*;
use argon2::password_hash::phc::PasswordHash;
use argon2::{Argon2, PasswordHasher, PasswordVerifier};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

pub const MAX_JSON_BODY_BYTES: usize = 64 * 1024;
pub const MAX_KEY_BUNDLE_BYTES: usize = 8 * 1024;
pub const MAX_LIST_LIMIT: u64 = 1000;
pub const DEFAULT_LIST_LIMIT: u64 = 100;
pub const PAIRING_KEY_CT_BYTES: usize = 48;
pub const PAIRING_NONCE_BYTES: usize = 12;
pub const PAIRING_PUBKEY_BYTES: usize = 65;
pub const CONCURRENT_DEVICE_LAST_SEEN_MS: i64 = 5 * 60 * 1000;
pub const SWEEP_MIN_AGE_MS: i64 = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    pub current_version: Option<i64>,
    pub retry_after: Option<u64>,
}

impl ApiError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            current_version: None,
            retry_after: None,
        }
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(400, "invalid_request", message)
    }

    pub fn invalid_path() -> Self {
        Self::new(400, "invalid_path", "object path is not valid")
    }

    pub fn unauthorized() -> Self {
        Self::new(401, "unauthorized", "authentication required")
    }

    pub fn invalid_credentials() -> Self {
        Self::new(401, "invalid_credentials", "invalid username or password")
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(403, "forbidden", message)
    }

    pub fn not_found() -> Self {
        Self::new(404, "not_found", "not found")
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(409, "conflict", message)
    }

    pub fn precondition_failed() -> Self {
        Self::new(412, "precondition_failed", "precondition failed")
    }

    pub fn too_large(message: impl Into<String>) -> Self {
        Self::new(413, "too_large", message)
    }

    pub fn quota_exceeded() -> Self {
        Self::new(413, "quota_exceeded", "storage quota exceeded")
    }

    pub fn rate_limited(retry_after: u64) -> Self {
        let mut error = Self::new(429, "rate_limited", "too many requests; try again later");
        error.retry_after = Some(retry_after.max(1));
        error
    }

    pub fn pairing_expired() -> Self {
        Self::new(410, "pairing_expired", "pairing session has expired")
    }

    pub fn pairing_pending() -> Self {
        Self::new(
            409,
            "pairing_pending",
            "pairing session is not approved yet",
        )
    }

    pub fn invalid_pairing() -> Self {
        Self::new(403, "invalid_pairing", "pairing session or code is invalid")
    }

    pub fn invalid_invite() -> Self {
        Self::new(403, "invalid_invite", "invite code is invalid or expired")
    }

    pub fn internal(detail: impl Into<String>) -> Self {
        eprintln!("[hamesh-server] internal error: {}", detail.into());
        Self::new(500, "internal", "internal server error")
    }

    pub fn to_json(&self) -> Value {
        let mut object = json!({
            "code": self.code,
            "message": self.message,
        });
        if let Some(version) = self.current_version {
            object["currentVersion"] = json!(version);
        }
        json!({ "error": object })
    }
}

fn db_err(error: rusqlite::Error) -> ApiError {
    ApiError::internal(format!("database error: {error}"))
}

fn io_err(context: &str, error: std::io::Error) -> ApiError {
    ApiError::internal(format!("{context}: {error}"))
}

// ---------------------------------------------------------------------------
// Request / response shapes
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupRequest {
    pub setup_code: String,
    pub username: String,
    pub password: String,
    pub device_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
    pub device_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemRequest {
    pub code: String,
    pub username: String,
    pub password: String,
    pub device_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryKeyPutRequest {
    pub base_version: i64,
    pub bundle: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCreateRequest {
    pub public_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingJoinRequest {
    pub code: String,
    pub device_name: String,
    pub public_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingApproveRequest {
    pub encrypted_key: String,
    pub nonce: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingClaimRequest {
    pub code: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub token: String,
    pub device_id: String,
    pub username: String,
}

#[derive(Debug, Clone)]
pub struct Auth {
    pub user_id: String,
    pub username: String,
    pub device_id: String,
    pub device_name: String,
}

#[derive(Debug, Clone)]
pub struct UploadLimits {
    pub allowed: u64,
    pub capped_by_quota: bool,
}

impl UploadLimits {
    /// Error for an upload that reached past `allowed`. Distinguishes the
    /// per-object cap from the per-user quota when the size is at most the cap.
    pub fn exceeded(&self, max_object_bytes: u64, observed: u64) -> ApiError {
        if self.capped_by_quota && observed <= max_object_bytes {
            ApiError::quota_exceeded()
        } else {
            ApiError::too_large("object exceeds the maximum size")
        }
    }
}

pub struct ObjectMeta {
    pub size: u64,
    pub etag: String,
    pub sha256: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectEntry {
    pub path: String,
    pub size: u64,
    pub etag: String,
    pub last_modified: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectListResponse {
    pub entries: Vec<ObjectEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeviceRecord {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct InviteCreated {
    pub id: String,
    pub code: String,
    pub expires_at: i64,
    pub bound_username: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InviteRow {
    pub id: String,
    pub bound_username: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub used_at: Option<i64>,
    pub used_by: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UserRow {
    pub id: String,
    pub username: String,
    pub disabled: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatusInfo {
    pub users: i64,
    pub active_devices: i64,
    pub objects: i64,
    pub object_bytes: i64,
    pub unused_invites: i64,
    pub key_bundles: i64,
}

// ---------------------------------------------------------------------------
// Argon2 password hashing
// ---------------------------------------------------------------------------

fn dummy_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| {
        Argon2::default()
            .hash_password(b"hamesh-timing-equalizer")
            .map(|hash| hash.to_string())
            .unwrap_or_default()
    })
}

pub fn hash_password(password: &str) -> Result<String, ApiError> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|error| ApiError::internal(format!("argon2 hash failed: {error}")))
}

pub fn verify_password(password: &str, phc: &str) -> bool {
    match PasswordHash::new(phc) {
        Ok(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory; per process)
// ---------------------------------------------------------------------------

const AUTH_REQUESTS_PER_MINUTE: u32 = 120;
const LOGIN_FAILURE_LIMIT: u32 = 8;
const LOGIN_LOCK_MS: i64 = 10 * 60 * 1000;
const RATE_MAP_CAP: usize = 4096;

#[derive(Default)]
struct Window {
    count: u32,
    reset_at: i64,
}

#[derive(Default)]
struct Failure {
    count: u32,
    last: i64,
    locked_until: i64,
}

#[derive(Default)]
struct RateLimiter {
    requests: HashMap<String, Window>,
    failures: HashMap<String, Failure>,
}

impl RateLimiter {
    fn prune(&mut self, now: i64) {
        if self.requests.len() > RATE_MAP_CAP {
            self.requests.retain(|_, window| window.reset_at > now);
        }
        if self.failures.len() > RATE_MAP_CAP {
            self.failures.retain(|_, failure| {
                failure.locked_until > now || now - failure.last < LOGIN_LOCK_MS
            });
        }
    }

    fn check_request(&mut self, addr: &str, now: i64) -> Result<(), u64> {
        self.prune(now);
        let window = self
            .requests
            .entry(addr.to_string())
            .or_insert_with(|| Window {
                count: 0,
                reset_at: now + 60_000,
            });
        if now >= window.reset_at {
            window.count = 0;
            window.reset_at = now + 60_000;
        }
        if window.count >= AUTH_REQUESTS_PER_MINUTE {
            return Err(((window.reset_at - now + 999) / 1000).max(1) as u64);
        }
        window.count += 1;
        Ok(())
    }

    fn login_locked(&mut self, addr: &str, username: &str, now: i64) -> Option<u64> {
        let key = format!("{addr}\n{username}");
        let failure = self.failures.get(&key)?;
        if failure.locked_until > now {
            Some(((failure.locked_until - now + 999) / 1000).max(1) as u64)
        } else {
            None
        }
    }

    fn login_failed(&mut self, addr: &str, username: &str, now: i64) {
        self.prune(now);
        let key = format!("{addr}\n{username}");
        let failure = self.failures.entry(key).or_default();
        if now - failure.last > LOGIN_LOCK_MS {
            failure.count = 0;
            failure.locked_until = 0;
        }
        failure.last = now;
        failure.count = failure.count.saturating_add(1);
        if failure.count >= LOGIN_FAILURE_LIMIT {
            failure.locked_until = now + LOGIN_LOCK_MS;
        }
    }

    fn login_ok(&mut self, addr: &str, username: &str) {
        self.failures.remove(&format!("{addr}\n{username}"));
    }
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

fn restrict_dir(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn restrict_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn create_private_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    restrict_file(path);
    Ok(file)
}

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------

pub struct App {
    pub config: Config,
    conn: Mutex<Connection>,
    rate: Mutex<RateLimiter>,
}

fn token_hash(token: &str) -> String {
    sha256_hex(token.as_bytes())
}

fn normalize_code(code: &str) -> String {
    code.trim().to_string()
}

fn validate_device_name_or_error(raw: &str) -> Result<String, ApiError> {
    valid_device_name(raw).ok_or_else(|| ApiError::invalid_request("invalid device name"))
}

fn validate_password_or_error(raw: &str) -> Result<(), ApiError> {
    if valid_password(raw) {
        Ok(())
    } else {
        Err(ApiError::invalid_request(
            "password must be between 8 and 1024 bytes",
        ))
    }
}

fn validate_username_or_error(raw: &str) -> Result<String, ApiError> {
    canonical_username(raw).ok_or_else(|| ApiError::invalid_request("invalid username"))
}

fn insert_device(
    conn: &Connection,
    user_id: &str,
    name: &str,
    now: i64,
) -> Result<(String, String), ApiError> {
    let device_id = random_b64url(12).map_err(ApiError::internal)?;
    let token = random_b64url(32).map_err(ApiError::internal)?;
    conn.execute(
        "INSERT INTO devices(id, user_id, name, token_hash, created_at, last_seen_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?5)",
        params![device_id, user_id, name, token_hash(&token), now],
    )
    .map_err(db_err)?;
    Ok((device_id, token))
}

impl App {
    pub fn open(config: Config) -> Result<Self, String> {
        fs::create_dir_all(&config.data_dir)
            .map_err(|error| format!("cannot create data directory: {error}"))?;
        restrict_dir(&config.data_dir);
        let blobs_dir = config.blobs_dir();
        fs::create_dir_all(blobs_dir.join(".tmp"))
            .map_err(|error| format!("cannot create blobs directory: {error}"))?;
        restrict_dir(&blobs_dir);
        restrict_dir(&blobs_dir.join(".tmp"));
        let conn = db::open(&config.db_path())
            .map_err(|error| format!("cannot open database: {error}"))?;
        db::migrate(&conn).map_err(|error| format!("cannot migrate database: {error}"))?;
        restrict_file(&config.db_path());
        Ok(Self {
            config,
            conn: Mutex::new(conn),
            rate: Mutex::new(RateLimiter::default()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn rate(&self) -> MutexGuard<'_, RateLimiter> {
        self.rate.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Remove old temp files and unreferenced blobs. Only run at server start.
    pub fn sweep_blobs(&self) -> Result<(), String> {
        let now = now_ms();
        let referenced: std::collections::HashSet<String> = {
            let conn = self.lock();
            let mut stmt = conn
                .prepare("SELECT blob_id FROM objects")
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?;
            let mut set = std::collections::HashSet::new();
            for row in rows {
                set.insert(row.map_err(|error| error.to_string())?);
            }
            set
        };
        let blobs_dir = self.config.blobs_dir();
        if let Ok(entries) = fs::read_dir(&blobs_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    continue;
                }
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if referenced.contains(name) {
                    continue;
                }
                let age_ok = entry
                    .metadata()
                    .ok()
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| now - duration.as_millis() as i64 > SWEEP_MIN_AGE_MS)
                    .unwrap_or(false);
                if age_ok {
                    let _ = fs::remove_file(path);
                }
            }
        }
        let tmp_dir = blobs_dir.join(".tmp");
        if let Ok(entries) = fs::read_dir(&tmp_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let age_ok = entry
                    .metadata()
                    .ok()
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| now - duration.as_millis() as i64 > SWEEP_MIN_AGE_MS)
                    .unwrap_or(false);
                if age_ok {
                    let _ = fs::remove_file(path);
                }
            }
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Setup
    // -----------------------------------------------------------------------

    /// While no user exists, generate a fresh setup code, store its hash, and
    /// return the code for printing. Clears the code once a user exists.
    pub fn prepare_setup_code(&self) -> Result<Option<String>, ApiError> {
        let conn = self.lock();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .map_err(db_err)?;
        if count > 0 {
            let _ = db::delete_meta(&conn, "setup_code_hash");
            return Ok(None);
        }
        let code = random_b64url(20).map_err(ApiError::internal)?;
        db::set_meta(&conn, "setup_code_hash", &token_hash(&code)).map_err(db_err)?;
        Ok(Some(code))
    }

    pub fn setup_available(&self) -> Result<bool, ApiError> {
        let conn = self.lock();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .map_err(db_err)?;
        Ok(count == 0)
    }

    pub fn setup(
        &self,
        peer_loopback: bool,
        addr: &str,
        request: SetupRequest,
    ) -> Result<LoginResponse, ApiError> {
        if !peer_loopback {
            return Err(ApiError::forbidden(
                "first-run setup is only available from localhost",
            ));
        }
        let now = now_ms();
        self.rate()
            .check_request(addr, now)
            .map_err(ApiError::rate_limited)?;
        let username = validate_username_or_error(&request.username)?;
        validate_password_or_error(&request.password)?;
        let device_name = validate_device_name_or_error(&request.device_name)?;
        let password_hash = hash_password(&request.password)?;
        let code = normalize_code(&request.setup_code);
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .map_err(db_err)?;
        if count > 0 {
            return Err(ApiError::forbidden("setup has already been completed"));
        }
        let stored = db::get_meta(&tx, "setup_code_hash")
            .map_err(db_err)?
            .unwrap_or_default();
        if stored.is_empty() || token_hash(&code) != stored {
            return Err(ApiError::forbidden("invalid setup code"));
        }
        let user_id = random_b64url(16).map_err(ApiError::internal)?;
        tx.execute(
            "INSERT INTO users(id, username, password_hash, disabled, created_at, updated_at)
             VALUES(?1, ?2, ?3, 0, ?4, ?4)",
            params![user_id, username, password_hash, now],
        )
        .map_err(db_err)?;
        db::delete_meta(&tx, "setup_code_hash").map_err(db_err)?;
        let (device_id, token) = insert_device(&tx, &user_id, &device_name, now)?;
        tx.commit().map_err(db_err)?;
        Ok(LoginResponse {
            token,
            device_id,
            username,
        })
    }

    // -----------------------------------------------------------------------
    // Login / sessions
    // -----------------------------------------------------------------------

    pub fn login(&self, addr: &str, request: LoginRequest) -> Result<LoginResponse, ApiError> {
        let now = now_ms();
        self.rate()
            .check_request(addr, now)
            .map_err(ApiError::rate_limited)?;
        let device_name = validate_device_name_or_error(&request.device_name)?;
        let canonical = canonical_username(&request.username);
        let limiter_key = canonical
            .clone()
            .unwrap_or_else(|| request.username.trim().to_ascii_lowercase());
        if let Some(retry) = self.rate().login_locked(addr, &limiter_key, now) {
            return Err(ApiError::rate_limited(retry));
        }
        let record: Option<(String, String, i64)> = {
            let conn = self.lock();
            match canonical {
                Some(ref name) => conn
                    .query_row(
                        "SELECT id, password_hash, disabled FROM users WHERE username = ?1",
                        params![name],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()
                    .map_err(db_err)?,
                None => None,
            }
        };
        let valid = match &record {
            Some((_, hash, _)) => verify_password(&request.password, hash),
            None => {
                let _ = verify_password(&request.password, dummy_hash());
                false
            }
        };
        let allowed = valid && record.as_ref().map(|r| r.2 == 0).unwrap_or(false);
        if !allowed {
            self.rate().login_failed(addr, &limiter_key, now);
            return Err(ApiError::invalid_credentials());
        }
        let (user_id, username) = {
            let (id, _, _) = record.expect("checked above");
            (id, canonical.expect("checked above"))
        };
        self.rate().login_ok(addr, &limiter_key);
        let conn = self.lock();
        let (device_id, token) = insert_device(&conn, &user_id, &device_name, now)?;
        Ok(LoginResponse {
            token,
            device_id,
            username,
        })
    }

    pub fn authenticate(&self, token: &str) -> Result<Auth, ApiError> {
        if token.len() < 20 || token.len() > 200 {
            return Err(ApiError::unauthorized());
        }
        let conn = self.lock();
        let now = now_ms();
        let row: Option<(String, String, String, String, i64, i64)> = conn
            .query_row(
                "SELECT d.id, d.name, d.user_id, u.username, u.disabled, COALESCE(d.last_seen_at, 0)
                 FROM devices d JOIN users u ON u.id = d.user_id
                 WHERE d.token_hash = ?1 AND d.revoked_at IS NULL",
                params![token_hash(token)],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()
            .map_err(db_err)?;
        let Some((device_id, device_name, user_id, username, disabled, last_seen)) = row else {
            return Err(ApiError::unauthorized());
        };
        if disabled != 0 {
            return Err(ApiError::unauthorized());
        }
        if now - last_seen > CONCURRENT_DEVICE_LAST_SEEN_MS {
            let _ = conn.execute(
                "UPDATE devices SET last_seen_at = ?1 WHERE id = ?2",
                params![now, device_id],
            );
        }
        Ok(Auth {
            user_id,
            username,
            device_id,
            device_name,
        })
    }

    pub fn me(&self, auth: &Auth) -> Value {
        json!({
            "username": auth.username,
            "deviceId": auth.device_id,
            "deviceName": auth.device_name,
        })
    }

    // -----------------------------------------------------------------------
    // Invites
    // -----------------------------------------------------------------------

    pub fn redeem_invite(
        &self,
        addr: &str,
        request: RedeemRequest,
    ) -> Result<LoginResponse, ApiError> {
        let now = now_ms();
        self.rate()
            .check_request(addr, now)
            .map_err(ApiError::rate_limited)?;
        let device_name = validate_device_name_or_error(&request.device_name)?;
        validate_password_or_error(&request.password)?;
        let code = normalize_code(&request.code);
        if code.is_empty() {
            return Err(ApiError::invalid_invite());
        }
        let password_hash = hash_password(&request.password)?;
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let invite: Option<(String, Option<String>, i64)> = tx
            .query_row(
                "SELECT id, bound_username, expires_at FROM invites
                 WHERE code_hash = ?1 AND used_at IS NULL",
                params![token_hash(&code)],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((invite_id, bound_username, expires_at)) = invite else {
            return Err(ApiError::invalid_invite());
        };
        if expires_at <= now {
            return Err(ApiError::invalid_invite());
        }
        let username = match bound_username {
            Some(bound) => {
                let provided = request.username.trim();
                if !provided.is_empty()
                    && canonical_username(provided).as_deref() != Some(bound.as_str())
                {
                    return Err(ApiError::invalid_request(
                        "username does not match this invite",
                    ));
                }
                bound
            }
            None => validate_username_or_error(&request.username)?,
        };
        let taken: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM users WHERE username = ?1",
                params![username],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        if taken.is_some() {
            return Err(ApiError::new(
                409,
                "username_taken",
                "username is already taken",
            ));
        }
        let user_id = random_b64url(16).map_err(ApiError::internal)?;
        tx.execute(
            "INSERT INTO users(id, username, password_hash, disabled, created_at, updated_at)
             VALUES(?1, ?2, ?3, 0, ?4, ?4)",
            params![user_id, username, password_hash, now],
        )
        .map_err(db_err)?;
        tx.execute(
            "UPDATE invites SET used_at = ?1, used_by = ?2 WHERE id = ?3",
            params![now, user_id, invite_id],
        )
        .map_err(db_err)?;
        let (device_id, token) = insert_device(&tx, &user_id, &device_name, now)?;
        tx.commit().map_err(db_err)?;
        Ok(LoginResponse {
            token,
            device_id,
            username,
        })
    }

    pub fn create_invite(
        &self,
        bound_username: Option<&str>,
        ttl_hours: u64,
    ) -> Result<InviteCreated, String> {
        if !(1..=720).contains(&ttl_hours) {
            return Err("ttl must be between 1 and 720 hours".into());
        }
        let bound = match bound_username {
            Some(raw) => {
                let name = canonical_username(raw).ok_or_else(|| {
                    "invalid username (3-32 chars, lowercase letters, digits, . _ -)".to_string()
                })?;
                let conn = self.lock();
                let exists: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM users WHERE username = ?1",
                        params![name],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|error| error.to_string())?;
                if exists.is_some() {
                    return Err(format!("user {name} already exists"));
                }
                Some(name)
            }
            None => None,
        };
        let id = random_b64url(12)?;
        let code = random_b64url(24)?;
        let now = now_ms();
        let expires_at = now + (ttl_hours as i64) * 3_600_000;
        let conn = self.lock();
        conn.execute(
            "INSERT INTO invites(id, code_hash, bound_username, created_at, expires_at)
             VALUES(?1, ?2, ?3, ?4, ?5)",
            params![id, token_hash(&code), bound, now, expires_at],
        )
        .map_err(|error| format!("database error: {error}"))?;
        Ok(InviteCreated {
            id,
            code,
            expires_at,
            bound_username: bound,
        })
    }

    pub fn list_invites(&self) -> Result<Vec<InviteRow>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, bound_username, created_at, expires_at, used_at, used_by
                 FROM invites ORDER BY created_at DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(InviteRow {
                    id: row.get(0)?,
                    bound_username: row.get(1)?,
                    created_at: row.get(2)?,
                    expires_at: row.get(3)?,
                    used_at: row.get(4)?,
                    used_by: row.get(5)?,
                })
            })
            .map_err(|error| error.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|error| error.to_string())?);
        }
        Ok(out)
    }

    pub fn revoke_invite(&self, id: &str) -> Result<bool, String> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "DELETE FROM invites WHERE id = ?1 AND used_at IS NULL",
                params![id],
            )
            .map_err(|error| error.to_string())?;
        Ok(changed > 0)
    }

    // -----------------------------------------------------------------------
    // Admin user/device actions
    // -----------------------------------------------------------------------

    pub fn cli_admin_setup(&self, username: &str, password: &str) -> Result<String, String> {
        let username = canonical_username(username).ok_or_else(|| {
            "invalid username (3-32 chars, lowercase letters, digits, . _ -)".to_string()
        })?;
        if !valid_password(password) {
            return Err("password must be between 8 and 1024 bytes".into());
        }
        let password_hash = hash_password(password).map_err(|error| error.message)?;
        let now = now_ms();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if count > 0 {
            return Err("a user already exists; use `user passwd` or the app instead".into());
        }
        let user_id = random_b64url(16)?;
        tx.execute(
            "INSERT INTO users(id, username, password_hash, disabled, created_at, updated_at)
             VALUES(?1, ?2, ?3, 0, ?4, ?4)",
            params![user_id, username, password_hash, now],
        )
        .map_err(|error| error.to_string())?;
        db::delete_meta(&tx, "setup_code_hash").map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(username)
    }

    pub fn list_users(&self) -> Result<Vec<UserRow>, String> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT id, username, disabled, created_at FROM users ORDER BY username")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(UserRow {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    disabled: row.get::<_, i64>(2)? != 0,
                    created_at: row.get(3)?,
                })
            })
            .map_err(|error| error.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|error| error.to_string())?);
        }
        Ok(out)
    }

    fn user_id_by_name(conn: &Connection, username: &str) -> Result<String, String> {
        let canonical =
            canonical_username(username).unwrap_or_else(|| username.trim().to_ascii_lowercase());
        let id: Option<String> = conn
            .query_row(
                "SELECT id FROM users WHERE username = ?1",
                params![canonical],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        id.ok_or_else(|| format!("unknown user: {username}"))
    }

    pub fn set_user_disabled(&self, username: &str, disabled: bool) -> Result<(), String> {
        let now = now_ms();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let user_id = Self::user_id_by_name(&tx, username)?;
        tx.execute(
            "UPDATE users SET disabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![if disabled { 1 } else { 0 }, now, user_id],
        )
        .map_err(|error| error.to_string())?;
        if disabled {
            tx.execute(
                "UPDATE devices SET revoked_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL",
                params![now, user_id],
            )
            .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn admin_reset_password(&self, username: &str, new_password: &str) -> Result<(), String> {
        if !valid_password(new_password) {
            return Err("password must be between 8 and 1024 bytes".into());
        }
        let password_hash = hash_password(new_password).map_err(|error| error.message)?;
        let now = now_ms();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let user_id = Self::user_id_by_name(&tx, username)?;
        tx.execute(
            "UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
            params![password_hash, now, user_id],
        )
        .map_err(|error| error.to_string())?;
        tx.execute(
            "UPDATE devices SET revoked_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL",
            params![now, user_id],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn admin_devices(&self, username: &str) -> Result<Vec<DeviceRecord>, String> {
        let conn = self.lock();
        let user_id = Self::user_id_by_name(&conn, username)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, created_at, last_seen_at, revoked_at
                 FROM devices WHERE user_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![user_id], |row| {
                Ok(DeviceRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                    last_seen_at: row.get(3)?,
                    revoked_at: row.get(4)?,
                })
            })
            .map_err(|error| error.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|error| error.to_string())?);
        }
        Ok(out)
    }

    pub fn admin_revoke_devices(
        &self,
        username: &str,
        device_id: Option<&str>,
    ) -> Result<usize, String> {
        let now = now_ms();
        let conn = self.lock();
        let user_id = Self::user_id_by_name(&conn, username)?;
        let changed = match device_id {
            Some(id) => conn
                .execute(
                    "UPDATE devices SET revoked_at = ?1
                     WHERE user_id = ?2 AND id = ?3 AND revoked_at IS NULL",
                    params![now, user_id, id],
                )
                .map_err(|error| error.to_string())?,
            None => conn
                .execute(
                    "UPDATE devices SET revoked_at = ?1
                     WHERE user_id = ?2 AND revoked_at IS NULL",
                    params![now, user_id],
                )
                .map_err(|error| error.to_string())?,
        };
        Ok(changed)
    }

    pub fn status(&self) -> Result<StatusInfo, String> {
        let conn = self.lock();
        let count = |sql: &str| -> Result<i64, String> {
            conn.query_row(sql, [], |row| row.get(0))
                .map_err(|error| error.to_string())
        };
        Ok(StatusInfo {
            users: count("SELECT COUNT(*) FROM users")?,
            active_devices: count("SELECT COUNT(*) FROM devices WHERE revoked_at IS NULL")?,
            objects: count("SELECT COUNT(*) FROM objects")?,
            object_bytes: count("SELECT COALESCE(SUM(size), 0) FROM objects")?,
            unused_invites: count("SELECT COUNT(*) FROM invites WHERE used_at IS NULL")?,
            key_bundles: count("SELECT COUNT(*) FROM library_keys")?,
        })
    }

    // -----------------------------------------------------------------------
    // Device self-management
    // -----------------------------------------------------------------------

    pub fn list_devices(&self, auth: &Auth) -> Result<Vec<DeviceView>, ApiError> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, name, created_at, last_seen_at FROM devices
                 WHERE user_id = ?1 AND revoked_at IS NULL
                 ORDER BY created_at DESC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![auth.user_id], |row| {
                let id: String = row.get(0)?;
                Ok(DeviceView {
                    current: id == auth.device_id,
                    id,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                    last_seen_at: row.get(3)?,
                })
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    pub fn revoke_device(&self, auth: &Auth, device_id: &str) -> Result<(), ApiError> {
        let now = now_ms();
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE devices SET revoked_at = ?1
                 WHERE id = ?2 AND user_id = ?3 AND revoked_at IS NULL",
                params![now, device_id, auth.user_id],
            )
            .map_err(db_err)?;
        if changed == 0 {
            return Err(ApiError::not_found());
        }
        Ok(())
    }

    pub fn change_password(
        &self,
        auth: &Auth,
        request: ChangePasswordRequest,
    ) -> Result<(), ApiError> {
        validate_password_or_error(&request.new_password)?;
        let stored: String = {
            let conn = self.lock();
            conn.query_row(
                "SELECT password_hash FROM users WHERE id = ?1",
                params![auth.user_id],
                |row| row.get(0),
            )
            .map_err(db_err)?
        };
        if !verify_password(&request.current_password, &stored) {
            return Err(ApiError::forbidden("current password is incorrect"));
        }
        let new_hash = hash_password(&request.new_password)?;
        let now = now_ms();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        tx.execute(
            "UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
            params![new_hash, now, auth.user_id],
        )
        .map_err(db_err)?;
        tx.execute(
            "UPDATE devices SET revoked_at = ?1
             WHERE user_id = ?2 AND id != ?3 AND revoked_at IS NULL",
            params![now, auth.user_id, auth.device_id],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Library key bundle
    // -----------------------------------------------------------------------

    pub fn get_library_key(&self, auth: &Auth) -> Result<Value, ApiError> {
        let conn = self.lock();
        let row: Option<(i64, String)> = conn
            .query_row(
                "SELECT version, bundle_json FROM library_keys WHERE user_id = ?1",
                params![auth.user_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_err)?;
        match row {
            Some((version, text)) => {
                let bundle: Value = serde_json::from_str(&text)
                    .map_err(|error| ApiError::internal(format!("stored key bundle: {error}")))?;
                Ok(json!({ "version": version, "bundle": bundle }))
            }
            None => Err(ApiError::not_found()),
        }
    }

    pub fn put_library_key(
        &self,
        auth: &Auth,
        request: LibraryKeyPutRequest,
    ) -> Result<Value, ApiError> {
        if !request.bundle.is_object() {
            return Err(ApiError::invalid_request("bundle must be a JSON object"));
        }
        if request.base_version < 0 {
            return Err(ApiError::invalid_request("baseVersion must be >= 0"));
        }
        let text = serde_json::to_string(&request.bundle)
            .map_err(|error| ApiError::invalid_request(format!("invalid bundle: {error}")))?;
        if text.len() > MAX_KEY_BUNDLE_BYTES {
            return Err(ApiError::too_large("key bundle is too large"));
        }
        let now = now_ms();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let current: Option<i64> = tx
            .query_row(
                "SELECT version FROM library_keys WHERE user_id = ?1",
                params![auth.user_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        let next_version = match current {
            None => {
                if request.base_version != 0 {
                    let mut error = ApiError::conflict("library key changed; refresh and retry");
                    error.current_version = Some(0);
                    return Err(error);
                }
                tx.execute(
                    "INSERT INTO library_keys(user_id, version, bundle_json, updated_at)
                     VALUES(?1, 1, ?2, ?3)",
                    params![auth.user_id, text, now],
                )
                .map_err(db_err)?;
                1
            }
            Some(version) => {
                if request.base_version != version {
                    let mut error = ApiError::conflict("library key changed; refresh and retry");
                    error.current_version = Some(version);
                    return Err(error);
                }
                tx.execute(
                    "UPDATE library_keys SET version = ?1, bundle_json = ?2, updated_at = ?3
                     WHERE user_id = ?4",
                    params![version + 1, text, now, auth.user_id],
                )
                .map_err(db_err)?;
                version + 1
            }
        };
        tx.commit().map_err(db_err)?;
        Ok(json!({ "version": next_version }))
    }

    // -----------------------------------------------------------------------
    // Objects
    // -----------------------------------------------------------------------

    pub fn object_head(&self, auth: &Auth, path: &str) -> Result<Option<ObjectMeta>, ApiError> {
        if !valid_object_path(path) {
            return Err(ApiError::invalid_path());
        }
        let conn = self.lock();
        conn.query_row(
            "SELECT size, etag, sha256, created_at, updated_at FROM objects
             WHERE user_id = ?1 AND path = ?2",
            params![auth.user_id, path],
            |row| {
                Ok(ObjectMeta {
                    size: row.get::<_, i64>(0)? as u64,
                    etag: row.get(1)?,
                    sha256: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(db_err)
    }

    pub fn object_get(
        &self,
        auth: &Auth,
        path: &str,
    ) -> Result<Option<(ObjectMeta, File)>, ApiError> {
        if !valid_object_path(path) {
            return Err(ApiError::invalid_path());
        }
        let conn = self.lock();
        let row: Option<(ObjectMeta, String)> = conn
            .query_row(
                "SELECT size, etag, sha256, created_at, updated_at, blob_id FROM objects
                 WHERE user_id = ?1 AND path = ?2",
                params![auth.user_id, path],
                |row| {
                    Ok((
                        ObjectMeta {
                            size: row.get::<_, i64>(0)? as u64,
                            etag: row.get(1)?,
                            sha256: row.get(2)?,
                            created_at: row.get(3)?,
                            updated_at: row.get(4)?,
                        },
                        row.get(5)?,
                    ))
                },
            )
            .optional()
            .map_err(db_err)?;
        let Some((meta, blob_id)) = row else {
            return Ok(None);
        };
        let file = File::open(self.config.blobs_dir().join(&blob_id))
            .map_err(|error| io_err("open blob", error))?;
        Ok(Some((meta, file)))
    }

    /// Upper bound for one object upload: the smaller of the max object size
    /// and the remaining per-user quota (with the replaced object's size
    /// credited). Rechecked atomically at commit.
    pub fn object_upload_limits(&self, auth: &Auth, path: &str) -> Result<UploadLimits, ApiError> {
        if !valid_object_path(path) {
            return Err(ApiError::invalid_path());
        }
        let max = self.config.max_object_bytes;
        let quota = self.config.default_quota_bytes;
        let conn = self.lock();
        let old_size: Option<i64> = conn
            .query_row(
                "SELECT size FROM objects WHERE user_id = ?1 AND path = ?2",
                params![auth.user_id, path],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        let total: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(size), 0) FROM objects WHERE user_id = ?1",
                params![auth.user_id],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        let old_size = old_size.unwrap_or(0).max(0) as u64;
        let total = total.max(0) as u64;
        let remaining = if quota == 0 {
            u64::MAX
        } else {
            quota.saturating_sub(total.saturating_sub(old_size))
        };
        Ok(UploadLimits {
            allowed: max.min(remaining),
            capped_by_quota: remaining < max,
        })
    }

    /// Create a private temp file in the data directory's upload scratch dir.
    /// The caller streams the body into it and passes it to `commit_object_upload`.
    pub fn create_upload_temp(&self) -> Result<(PathBuf, File), ApiError> {
        let path = self.config.blobs_dir().join(".tmp").join(format!(
            "{}.part",
            random_hex(16).map_err(ApiError::internal)?
        ));
        let file = create_private_file(&path).map_err(|error| io_err("create temp blob", error))?;
        Ok((path, file))
    }

    /// Commit a streamed temp file as the object body: check preconditions and
    /// quota atomically, move the blob into place, update the row, and unlink
    /// the replaced blob after the commit.
    pub fn commit_object_upload(
        &self,
        auth: &Auth,
        path: &str,
        if_match: Option<&str>,
        if_none_match: Option<&str>,
        size: u64,
        sha256: &str,
        temp_path: &Path,
    ) -> Result<(ObjectMeta, bool), ApiError> {
        let cleanup_fail = |error: ApiError| -> Result<(ObjectMeta, bool), ApiError> {
            let _ = fs::remove_file(temp_path);
            Err(error)
        };
        if !valid_object_path(path) {
            return cleanup_fail(ApiError::invalid_path());
        }
        let create_only = match if_none_match {
            Some("*") => true,
            Some(_) => {
                return cleanup_fail(ApiError::invalid_request("If-None-Match only supports *"));
            }
            None => false,
        };
        if create_only && if_match.is_some() {
            return cleanup_fail(ApiError::invalid_request(
                "If-Match and If-None-Match cannot be combined",
            ));
        }
        let quota = self.config.default_quota_bytes;
        let now = now_ms();
        let etag = format!("\"{sha256}\"");
        let mut conn = self.lock();
        let existing: Option<(String, i64, String, i64)> = match conn
            .query_row(
                "SELECT blob_id, size, etag, created_at FROM objects
                 WHERE user_id = ?1 AND path = ?2",
                params![auth.user_id, path],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
        {
            Ok(row) => row,
            Err(error) => return cleanup_fail(db_err(error)),
        };
        if create_only && existing.is_some() {
            return cleanup_fail(ApiError::precondition_failed());
        }
        if let Some(expected) = if_match {
            let matches = existing
                .as_ref()
                .map(|(_, _, current_etag, _)| current_etag == expected)
                .unwrap_or(false);
            if !matches {
                return cleanup_fail(ApiError::precondition_failed());
            }
        }
        let tx = match conn.transaction() {
            Ok(tx) => tx,
            Err(error) => return cleanup_fail(db_err(error)),
        };
        let total: i64 = match tx.query_row(
            "SELECT COALESCE(SUM(size), 0) FROM objects WHERE user_id = ?1",
            params![auth.user_id],
            |row| row.get(0),
        ) {
            Ok(total) => total,
            Err(error) => return cleanup_fail(db_err(error)),
        };
        let old_size = existing
            .as_ref()
            .map(|row| row.1.max(0) as u64)
            .unwrap_or(0);
        if quota != 0
            && (total.max(0) as u64)
                .saturating_sub(old_size)
                .saturating_add(size)
                > quota
        {
            return cleanup_fail(ApiError::quota_exceeded());
        }
        let blob_id = match random_hex(16) {
            Ok(id) => id,
            Err(message) => return cleanup_fail(ApiError::internal(message)),
        };
        let final_path = self.config.blobs_dir().join(&blob_id);
        if let Err(error) = fs::rename(temp_path, &final_path) {
            return cleanup_fail(io_err("commit blob", error));
        }
        let insert = tx.execute(
            "INSERT INTO objects(user_id, path, blob_id, size, sha256, etag, created_at, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(user_id, path) DO UPDATE SET
               blob_id = excluded.blob_id,
               size = excluded.size,
               sha256 = excluded.sha256,
               etag = excluded.etag,
               updated_at = excluded.updated_at",
            params![
                auth.user_id,
                path,
                blob_id,
                size as i64,
                sha256,
                etag,
                now
            ],
        );
        if let Err(error) = insert {
            drop(tx);
            let _ = fs::remove_file(&final_path);
            return Err(db_err(error));
        }
        if let Err(error) = tx.commit() {
            // The commit may or may not have landed; keep the blob so a
            // committed row is never left pointing at a deleted file. An
            // uncommitted blob is removed by the startup orphan sweep.
            return Err(db_err(error));
        }
        let created = existing.is_none();
        let created_at = existing.as_ref().map(|row| row.3).unwrap_or(now);
        if let Some((old_blob_id, _, _, _)) = existing {
            if old_blob_id != blob_id {
                let _ = fs::remove_file(self.config.blobs_dir().join(old_blob_id));
            }
        }
        Ok((
            ObjectMeta {
                size,
                etag,
                sha256: sha256.to_string(),
                created_at,
                updated_at: now,
            },
            created,
        ))
    }

    pub fn object_delete(&self, auth: &Auth, path: &str) -> Result<(), ApiError> {
        if !valid_object_path(path) {
            return Err(ApiError::invalid_path());
        }
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let blob_id: Option<String> = tx
            .query_row(
                "SELECT blob_id FROM objects WHERE user_id = ?1 AND path = ?2",
                params![auth.user_id, path],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        if let Some(blob_id) = &blob_id {
            tx.execute(
                "DELETE FROM objects WHERE user_id = ?1 AND path = ?2",
                params![auth.user_id, path],
            )
            .map_err(db_err)?;
            let _ = blob_id;
        }
        tx.commit().map_err(db_err)?;
        if let Some(blob_id) = blob_id {
            let _ = fs::remove_file(self.config.blobs_dir().join(blob_id));
        }
        Ok(())
    }

    pub fn object_list(
        &self,
        auth: &Auth,
        prefix: &str,
        limit: Option<u64>,
        cursor: Option<&str>,
    ) -> Result<ObjectListResponse, ApiError> {
        if !valid_list_prefix(prefix) {
            return Err(ApiError::invalid_path());
        }
        if let Some(cursor) = cursor {
            if !valid_object_path(cursor) {
                return Err(ApiError::invalid_path());
            }
        }
        let limit = limit.unwrap_or(DEFAULT_LIST_LIMIT).clamp(1, MAX_LIST_LIMIT) as i64;
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT path, size, etag, updated_at FROM objects
                 WHERE user_id = ?1
                   AND substr(path, 1, length(?2)) = ?2
                   AND (?3 IS NULL OR path > ?3)
                 ORDER BY path ASC LIMIT ?4",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![auth.user_id, prefix, cursor, limit + 1], |row| {
                Ok(ObjectEntry {
                    path: row.get(0)?,
                    size: row.get::<_, i64>(1)? as u64,
                    etag: row.get(2)?,
                    last_modified: row.get(3)?,
                })
            })
            .map_err(db_err)?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row.map_err(db_err)?);
        }
        let next_cursor = if entries.len() as i64 > limit {
            entries.truncate(limit as usize);
            entries.last().map(|entry| entry.path.clone())
        } else {
            None
        };
        Ok(ObjectListResponse {
            entries,
            next_cursor,
        })
    }

    // -----------------------------------------------------------------------
    // Pairing
    // -----------------------------------------------------------------------

    fn delete_expired_pairing(conn: &Connection, now: i64) -> Result<(), ApiError> {
        conn.execute(
            "DELETE FROM pairing_sessions WHERE expires_at <= ?1",
            params![now],
        )
        .map_err(db_err)?;
        Ok(())
    }

    pub fn pairing_create(
        &self,
        auth: &Auth,
        request: PairingCreateRequest,
    ) -> Result<Value, ApiError> {
        let public_key = parse_pairing_pubkey(request.public_key.trim())
            .ok_or_else(|| ApiError::invalid_request("invalid pairing public key"))?;
        let now = now_ms();
        let expires_at = now + (self.config.pairing_ttl_secs as i64) * 1000;
        let id = random_b64url(12).map_err(ApiError::internal)?;
        let code = random_b64url(32).map_err(ApiError::internal)?;
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        Self::delete_expired_pairing(&tx, now)?;
        // Starting a new pairing supersedes this device's earlier unfinished
        // sessions, but never an approved session still waiting to be claimed.
        tx.execute(
            "DELETE FROM pairing_sessions
             WHERE user_id = ?1 AND initiator_device_id = ?2 AND state != 'approved'",
            params![auth.user_id, auth.device_id],
        )
        .map_err(db_err)?;
        tx.execute(
            "INSERT INTO pairing_sessions(
               id, user_id, initiator_device_id, code_hash, initiator_pubkey, state,
               created_at, expires_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, 'waiting', ?6, ?7)",
            params![
                id,
                auth.user_id,
                auth.device_id,
                token_hash(&code),
                public_key,
                now,
                expires_at
            ],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(json!({ "id": id, "code": code, "expiresAt": expires_at }))
    }

    pub fn pairing_join(
        &self,
        addr: &str,
        id: &str,
        request: PairingJoinRequest,
    ) -> Result<Value, ApiError> {
        let now = now_ms();
        self.rate()
            .check_request(addr, now)
            .map_err(ApiError::rate_limited)?;
        let device_name = validate_device_name_or_error(&request.device_name)?;
        let public_key = parse_pairing_pubkey(request.public_key.trim())
            .ok_or_else(|| ApiError::invalid_request("invalid pairing public key"))?;
        let code = normalize_code(&request.code);
        if code.is_empty() || id.is_empty() || id.len() > 128 {
            return Err(ApiError::invalid_pairing());
        }
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let session: Option<(String, i64, String, String)> = tx
            .query_row(
                "SELECT code_hash, expires_at, state, initiator_pubkey
                 FROM pairing_sessions WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((code_hash, expires_at, state, initiator_pubkey)) = session else {
            return Err(ApiError::invalid_pairing());
        };
        if expires_at <= now {
            let _ = tx.execute("DELETE FROM pairing_sessions WHERE id = ?1", params![id]);
            let _ = tx.commit();
            return Err(ApiError::pairing_expired());
        }
        if state != "waiting" || token_hash(&code) != code_hash {
            return Err(ApiError::invalid_pairing());
        }
        tx.execute(
            "UPDATE pairing_sessions
             SET joiner_pubkey = ?1, joiner_device_name = ?2, state = 'joined'
             WHERE id = ?3",
            params![public_key, device_name, id],
        )
        .map_err(db_err)?;
        Self::delete_expired_pairing(&tx, now)?;
        tx.commit().map_err(db_err)?;
        Ok(json!({ "state": "joined", "initiatorPublicKey": initiator_pubkey }))
    }

    pub fn pairing_get(&self, auth: &Auth, id: &str) -> Result<Value, ApiError> {
        let now = now_ms();
        let conn = self.lock();
        let row: Option<(String, String, String, i64, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT user_id, initiator_device_id, state, expires_at,
                        joiner_pubkey, joiner_device_name
                 FROM pairing_sessions WHERE id = ?1",
                params![id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()
            .map_err(db_err)?;
        let Some((user_id, initiator_device_id, state, expires_at, joiner_pubkey, joiner_name)) =
            row
        else {
            return Err(ApiError::not_found());
        };
        if user_id != auth.user_id || initiator_device_id != auth.device_id {
            return Err(ApiError::not_found());
        }
        if expires_at <= now {
            conn.execute("DELETE FROM pairing_sessions WHERE id = ?1", params![id])
                .map_err(db_err)?;
            return Err(ApiError::pairing_expired());
        }
        let mut response = json!({ "state": state, "expiresAt": expires_at });
        if let (Some(pubkey), Some(name)) = (joiner_pubkey, joiner_name) {
            response["joiner"] = json!({ "deviceName": name, "publicKey": pubkey });
        }
        Ok(response)
    }

    pub fn pairing_approve(
        &self,
        auth: &Auth,
        id: &str,
        request: PairingApproveRequest,
    ) -> Result<Value, ApiError> {
        let encrypted_key = b64url_decode(request.encrypted_key.trim())
            .ok_or_else(|| ApiError::invalid_request("invalid encryptedKey"))?;
        if encrypted_key.len() != PAIRING_KEY_CT_BYTES {
            return Err(ApiError::invalid_request("encryptedKey must be 48 bytes"));
        }
        let nonce = b64url_decode(request.nonce.trim())
            .ok_or_else(|| ApiError::invalid_request("invalid nonce"))?;
        if nonce.len() != PAIRING_NONCE_BYTES {
            return Err(ApiError::invalid_request("nonce must be 12 bytes"));
        }
        let now = now_ms();
        let conn = self.lock();
        let row: Option<(String, String, i64, String)> = conn
            .query_row(
                "SELECT user_id, initiator_device_id, expires_at, state
                 FROM pairing_sessions WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((user_id, initiator_device_id, expires_at, state)) = row else {
            return Err(ApiError::not_found());
        };
        if user_id != auth.user_id || initiator_device_id != auth.device_id {
            return Err(ApiError::not_found());
        }
        if expires_at <= now {
            let _ = conn.execute("DELETE FROM pairing_sessions WHERE id = ?1", params![id]);
            return Err(ApiError::pairing_expired());
        }
        if state != "joined" {
            return Err(ApiError::conflict(
                "pairing session is not ready for approval",
            ));
        }
        conn.execute(
            "UPDATE pairing_sessions
             SET state = 'approved', approved_ct = ?1, approved_nonce = ?2
             WHERE id = ?3",
            params![b64url_encode(&encrypted_key), b64url_encode(&nonce), id],
        )
        .map_err(db_err)?;
        Ok(json!({ "state": "approved" }))
    }

    pub fn pairing_claim(
        &self,
        addr: &str,
        id: &str,
        request: PairingClaimRequest,
    ) -> Result<Value, ApiError> {
        let now = now_ms();
        self.rate()
            .check_request(addr, now)
            .map_err(ApiError::rate_limited)?;
        let code = normalize_code(&request.code);
        if code.is_empty() || id.is_empty() || id.len() > 128 {
            return Err(ApiError::invalid_pairing());
        }
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(db_err)?;
        let row: Option<(
            String,
            String,
            i64,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            String,
        )> = tx
            .query_row(
                "SELECT user_id, code_hash, expires_at, state, joiner_pubkey,
                        joiner_device_name, approved_ct, approved_nonce,
                        initiator_pubkey, id
                 FROM pairing_sessions WHERE id = ?1",
                params![id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                    ))
                },
            )
            .optional()
            .map_err(db_err)?;
        let Some((
            user_id,
            code_hash,
            expires_at,
            state,
            joiner_pubkey,
            joiner_name,
            approved_ct,
            approved_nonce,
            initiator_pubkey,
            _,
        )) = row
        else {
            return Err(ApiError::not_found());
        };
        if expires_at <= now {
            let _ = tx.execute("DELETE FROM pairing_sessions WHERE id = ?1", params![id]);
            let _ = tx.commit();
            return Err(ApiError::pairing_expired());
        }
        if token_hash(&code) != code_hash {
            return Err(ApiError::invalid_pairing());
        }
        if state == "waiting" || state == "joined" {
            return Err(ApiError::pairing_pending());
        }
        if state != "approved" {
            return Err(ApiError::conflict("pairing session is not claimable"));
        }
        let (Some(device_name), Some(ct), Some(nonce)) = (joiner_name, approved_ct, approved_nonce)
        else {
            return Err(ApiError::internal("approved pairing session is incomplete"));
        };
        let (device_id, token) = insert_device(&tx, &user_id, &device_name, now)?;
        tx.execute("DELETE FROM pairing_sessions WHERE id = ?1", params![id])
            .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(json!({
            "token": token,
            "deviceId": device_id,
            "encryptedKey": ct,
            "nonce": nonce,
            "initiatorPublicKey": initiator_pubkey,
            "joinerPublicKey": joiner_pubkey,
        }))
    }

    pub fn pairing_cancel(&self, auth: &Auth, id: &str) -> Result<(), ApiError> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "DELETE FROM pairing_sessions
                 WHERE id = ?1 AND user_id = ?2 AND initiator_device_id = ?3",
                params![id, auth.user_id, auth.device_id],
            )
            .map_err(db_err)?;
        if changed == 0 {
            return Err(ApiError::not_found());
        }
        Ok(())
    }
}
