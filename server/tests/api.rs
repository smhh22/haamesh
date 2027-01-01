//! End-to-end HTTP integration tests for the self-hosted server.
//!
//! Each test starts a real server on a loopback ephemeral port with a fresh
//! temporary data directory and talks to it over raw HTTP/1.1 sockets, so the
//! routing, auth, streaming, and status codes are exercised exactly as a
//! client would.

use hamesh_server::config::Config;
use hamesh_server::http::{self, ServerHandle};
use hamesh_server::service::{App, SetupRequest};
use hamesh_server::util::{b64url_encode, sha256_hex};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier};
use std::time::Duration;
use tempfile::TempDir;

struct TestServer {
    addr: SocketAddr,
    app: Arc<App>,
    setup_code: String,
    data_dir: PathBuf,
    handle: Option<ServerHandle>,
    _temp: TempDir,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.stop();
        }
    }
}

fn start_server(configure: impl FnOnce(&mut Config)) -> TestServer {
    let temp = tempfile::tempdir().expect("tempdir");
    let mut config = Config::default();
    config.data_dir = temp.path().join("data");
    configure(&mut config);
    let data_dir = config.data_dir.clone();
    let app = Arc::new(App::open(config).expect("open app"));
    let setup_code = app
        .prepare_setup_code()
        .expect("setup code")
        .expect("no users yet");
    let handle = http::spawn(Arc::clone(&app), "127.0.0.1:0", 4).expect("spawn server");
    let addr = handle.addr;
    TestServer {
        addr,
        app,
        setup_code,
        data_dir,
        handle: Some(handle),
        _temp: temp,
    }
}

struct TestResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl TestResponse {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }

    fn error_code(&self) -> String {
        self.json()["error"]["code"]
            .as_str()
            .unwrap_or("")
            .to_string()
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }
}

fn parse_response(raw: Vec<u8>) -> TestResponse {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap_or_else(|| panic!("response header terminator missing ({} bytes)", raw.len()));
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut lines = head.split("\r\n");
    let status_line = lines.next().expect("status line");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse::<u16>()
        .expect("numeric status");
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    TestResponse {
        status,
        headers,
        body: raw[split + 4..].to_vec(),
    }
}

fn read_response(stream: &mut TcpStream) -> TestResponse {
    let mut raw = Vec::new();
    let _ = stream.read_to_end(&mut raw);
    parse_response(raw)
}

fn raw_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> TestResponse {
    let mut stream = TcpStream::connect(addr).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .expect("timeout");
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if !body.is_empty() || method == "PUT" || method == "POST" {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).expect("write head");
    if !body.is_empty() {
        stream.write_all(body).expect("write body");
    }
    stream.flush().expect("flush");
    read_response(&mut stream)
}

fn chunked_request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    chunks: &[&[u8]],
) -> TestResponse {
    let mut stream = TcpStream::connect(addr).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .expect("timeout");
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n"
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    // A limit rejection can make the server respond and close the connection
    // while the client is still writing chunks; that is expected, so writes
    // stop on the first error and the response is parsed regardless.
    if stream.write_all(head.as_bytes()).is_ok() {
        let mut closed = false;
        for chunk in chunks {
            if stream
                .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                .is_err()
                || stream.write_all(chunk).is_err()
                || stream.write_all(b"\r\n").is_err()
            {
                closed = true;
                break;
            }
        }
        if !closed {
            let _ = stream.write_all(b"0\r\n\r\n");
        }
    }
    let _ = stream.flush();
    read_response(&mut stream)
}

#[derive(Clone)]
struct Session {
    token: String,
    device_id: String,
}

impl TestServer {
    fn get(&self, path: &str, token: Option<&str>) -> TestResponse {
        let auth = token.map(|value| format!("Bearer {value}"));
        let mut headers = Vec::new();
        if let Some(auth) = &auth {
            headers.push(("Authorization", auth.as_str()));
        }
        raw_request(self.addr, "GET", path, &headers, b"")
    }

    fn head(&self, path: &str, token: Option<&str>) -> TestResponse {
        let auth = token.map(|value| format!("Bearer {value}"));
        let mut headers = Vec::new();
        if let Some(auth) = &auth {
            headers.push(("Authorization", auth.as_str()));
        }
        raw_request(self.addr, "HEAD", path, &headers, b"")
    }

    fn delete(&self, path: &str, token: Option<&str>) -> TestResponse {
        let auth = token.map(|value| format!("Bearer {value}"));
        let mut headers = Vec::new();
        if let Some(auth) = &auth {
            headers.push(("Authorization", auth.as_str()));
        }
        raw_request(self.addr, "DELETE", path, &headers, b"")
    }

    fn request_json(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        value: Option<&Value>,
    ) -> TestResponse {
        let body = value
            .map(|value| serde_json::to_vec(value).expect("json"))
            .unwrap_or_default();
        let auth = token.map(|value| format!("Bearer {value}"));
        let mut headers: Vec<(&str, &str)> = vec![("Content-Type", "application/json")];
        if let Some(auth) = &auth {
            headers.push(("Authorization", auth.as_str()));
        }
        raw_request(self.addr, method, path, &headers, &body)
    }

    fn put_object(
        &self,
        path: &str,
        token: &str,
        body: &[u8],
        extra: &[(&str, &str)],
    ) -> TestResponse {
        let auth = format!("Bearer {token}");
        let mut headers: Vec<(&str, &str)> = vec![
            ("Authorization", auth.as_str()),
            ("Content-Type", "application/octet-stream"),
        ];
        headers.extend_from_slice(extra);
        raw_request(self.addr, "PUT", path, &headers, body)
    }

    fn setup_admin(&self) -> Session {
        let response = self.request_json(
            "POST",
            "/v1/setup",
            None,
            Some(&json!({
                "setupCode": self.setup_code,
                "username": "admin",
                "password": "admin-password",
                "deviceName": "Test admin",
            })),
        );
        assert_eq!(response.status, 200, "setup failed: {}", response.text());
        let value = response.json();
        Session {
            token: value["token"].as_str().expect("token").to_string(),
            device_id: value["deviceId"].as_str().expect("deviceId").to_string(),
        }
    }

    fn add_user(&self, username: &str) -> Session {
        let invite = self
            .app
            .create_invite(Some(username), 24)
            .expect("create invite");
        let response = self.request_json(
            "POST",
            "/v1/invites/redeem",
            None,
            Some(&json!({
                "code": invite.code,
                "username": username,
                "password": "user-password-123",
                "deviceName": format!("{username} device"),
            })),
        );
        assert_eq!(response.status, 200, "redeem failed: {}", response.text());
        let value = response.json();
        Session {
            token: value["token"].as_str().expect("token").to_string(),
            device_id: value["deviceId"].as_str().expect("deviceId").to_string(),
        }
    }

    fn file_contains(&self, needle: &[u8]) -> bool {
        fn walk(path: &Path, needle: &[u8]) -> bool {
            if path.is_dir() {
                if let Ok(entries) = fs::read_dir(path) {
                    for entry in entries.flatten() {
                        if walk(&entry.path(), needle) {
                            return true;
                        }
                    }
                }
                false
            } else {
                fs::read(path)
                    .map(|bytes| bytes.windows(needle.len()).any(|window| window == needle))
                    .unwrap_or(false)
            }
        }
        walk(&self.data_dir, needle)
    }
}

fn fake_pubkey(fill: u8) -> String {
    let mut point = vec![4u8; 65];
    point[1] = fill;
    point[64] = fill.wrapping_add(1);
    b64url_encode(&point)
}

// ---------------------------------------------------------------------------
// Setup, health, setup page
// ---------------------------------------------------------------------------

#[test]
fn health_setup_and_setup_page() {
    let server = start_server(|_| {});
    let health = server.get("/v1/health", None);
    assert_eq!(health.status, 200);
    assert_eq!(health.json()["status"], "ok");
    assert_eq!(health.json()["name"], "hamesh-server");

    let page = server.get("/setup", None);
    assert_eq!(page.status, 200);
    assert!(page.text().contains("Hāmesh server"));
    assert!(page.header("content-security-policy").is_some());

    // Non-loopback setup attempts are rejected even with the right code.
    let remote = server.app.setup(
        false,
        "203.0.113.9",
        SetupRequest {
            setup_code: server.setup_code.clone(),
            username: "admin".into(),
            password: "admin-password".into(),
            device_name: "Remote".into(),
        },
    );
    assert!(matches!(remote, Err(error) if error.status == 403));

    let wrong_code = server.request_json(
        "POST",
        "/v1/setup",
        None,
        Some(&json!({
            "setupCode": "wrong-code",
            "username": "admin",
            "password": "admin-password",
            "deviceName": "Test admin",
        })),
    );
    assert_eq!(wrong_code.status, 403);
    assert_eq!(wrong_code.error_code(), "forbidden");

    let admin = server.setup_admin();
    let me = server.get("/v1/me", Some(&admin.token));
    assert_eq!(me.status, 200);
    assert_eq!(me.json()["username"], "admin");
    assert_eq!(me.json()["deviceName"], "Test admin");
    assert_eq!(me.json()["deviceId"], admin.device_id);

    let second = server.request_json(
        "POST",
        "/v1/setup",
        None,
        Some(&json!({
            "setupCode": server.setup_code,
            "username": "other",
            "password": "other-password",
            "deviceName": "Other",
        })),
    );
    assert_eq!(second.status, 403);
    assert_eq!(server.get("/setup", None).status, 404);

    assert!(!server.file_contains(admin.token.as_bytes()));
    assert!(!server.file_contains(b"admin-password"));
}

// ---------------------------------------------------------------------------
// Invites, login, accounts, devices
// ---------------------------------------------------------------------------

#[test]
fn invites_login_and_account_lifecycle() {
    let server = start_server(|_| {});
    let admin = server.setup_admin();

    // Wrong password and unknown user are indistinguishable.
    let bad_login = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({
            "username": "admin",
            "password": "not-the-password",
            "deviceName": "Laptop",
        })),
    );
    assert_eq!(bad_login.status, 401);
    assert_eq!(bad_login.error_code(), "invalid_credentials");
    let unknown = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({
            "username": "nobody",
            "password": "some-password",
            "deviceName": "Laptop",
        })),
    );
    assert_eq!(unknown.status, 401);
    assert_eq!(unknown.error_code(), "invalid_credentials");

    let bob = server.add_user("bob");
    assert_eq!(
        server.get("/v1/me", Some(&bob.token)).json()["username"],
        "bob"
    );

    // Same invite cannot be redeemed twice.
    let invite = server.app.create_invite(None, 24).expect("invite");
    let first = server.request_json(
        "POST",
        "/v1/invites/redeem",
        None,
        Some(&json!({
            "code": invite.code,
            "username": "carol",
            "password": "carol-password",
            "deviceName": "Carol phone",
        })),
    );
    assert_eq!(first.status, 200);
    let reused = server.request_json(
        "POST",
        "/v1/invites/redeem",
        None,
        Some(&json!({
            "code": invite.code,
            "username": "dave",
            "password": "dave-password",
            "deviceName": "Dave phone",
        })),
    );
    assert_eq!(reused.status, 403);
    assert_eq!(reused.error_code(), "invalid_invite");

    // A taken username leaves the invite unused.
    let invite2 = server.app.create_invite(None, 24).expect("invite");
    let taken = server.request_json(
        "POST",
        "/v1/invites/redeem",
        None,
        Some(&json!({
            "code": invite2.code,
            "username": "bob",
            "password": "bob-password-2",
            "deviceName": "Bob second",
        })),
    );
    assert_eq!(taken.status, 409);
    assert_eq!(taken.error_code(), "username_taken");
    let retry = server.request_json(
        "POST",
        "/v1/invites/redeem",
        None,
        Some(&json!({
            "code": invite2.code,
            "username": "erin",
            "password": "erin-password",
            "deviceName": "Erin phone",
        })),
    );
    assert_eq!(retry.status, 200);

    // Bound invites enforce their username.
    let bound = server.app.create_invite(Some("frank"), 24).expect("invite");
    let mismatch = server.request_json(
        "POST",
        "/v1/invites/redeem",
        None,
        Some(&json!({
            "code": bound.code,
            "username": "grace",
            "password": "grace-password",
            "deviceName": "Grace phone",
        })),
    );
    assert_eq!(mismatch.status, 400);
    assert_eq!(mismatch.error_code(), "invalid_request");
    let forced = server.request_json(
        "POST",
        "/v1/invites/redeem",
        None,
        Some(&json!({
            "code": bound.code,
            "username": "",
            "password": "frank-password",
            "deviceName": "Frank phone",
        })),
    );
    assert_eq!(forced.status, 200);
    assert_eq!(forced.json()["username"], "frank");

    // Disabling a user revokes devices immediately; enabling allows login.
    server.app.set_user_disabled("bob", true).expect("disable");
    assert_eq!(server.get("/v1/me", Some(&bob.token)).status, 401);
    let disabled_login = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({
            "username": "bob",
            "password": "user-password-123",
            "deviceName": "Bob laptop",
        })),
    );
    assert_eq!(disabled_login.status, 401);
    assert_eq!(disabled_login.error_code(), "invalid_credentials");
    server.app.set_user_disabled("bob", false).expect("enable");
    let bob_login = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({
            "username": "bob",
            "password": "user-password-123",
            "deviceName": "Bob laptop",
        })),
    );
    assert_eq!(bob_login.status, 200);
    let bob_second = Session {
        token: bob_login.json()["token"].as_str().unwrap().to_string(),
        device_id: bob_login.json()["deviceId"].as_str().unwrap().to_string(),
    };

    // Library key survives an admin password reset; tokens do not.
    let bundle = json!({"v": 1, "marker": "before-reset"});
    let put_key = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&bob_second.token),
        Some(&json!({"baseVersion": 0, "bundle": bundle})),
    );
    assert_eq!(put_key.status, 200);
    server
        .app
        .admin_reset_password("bob", "reset-password-456")
        .expect("reset");
    assert_eq!(server.get("/v1/me", Some(&bob.token)).status, 401);
    assert_eq!(server.get("/v1/me", Some(&bob_second.token)).status, 401);
    let old_password = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({
            "username": "bob",
            "password": "user-password-123",
            "deviceName": "Bob laptop",
        })),
    );
    assert_eq!(old_password.status, 401);
    let reset_login = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({
            "username": "bob",
            "password": "reset-password-456",
            "deviceName": "Bob laptop",
        })),
    );
    assert_eq!(reset_login.status, 200);
    let bob_reset = reset_login.json()["token"].as_str().unwrap().to_string();
    let key_after_reset = server.get("/v1/library/key", Some(&bob_reset));
    assert_eq!(key_after_reset.status, 200);
    assert_eq!(key_after_reset.json()["bundle"]["marker"], "before-reset");

    // Device self-management: another user's device id is invisible.
    let devices = server.get("/v1/devices", Some(&bob_reset));
    assert_eq!(devices.status, 200);
    let device_list = devices.json()["devices"].as_array().unwrap().clone();
    assert_eq!(device_list.len(), 1);
    assert_eq!(device_list[0]["name"], "Bob laptop");
    assert_eq!(device_list[0]["current"], true);
    let steal = server.delete(
        &format!("/v1/devices/{}", admin.device_id),
        Some(&bob_reset),
    );
    assert_eq!(steal.status, 404);
    let revoke_self = server.delete(
        &format!("/v1/devices/{}", device_list[0]["id"].as_str().unwrap()),
        Some(&bob_reset),
    );
    assert_eq!(revoke_self.status, 204);
    assert_eq!(server.get("/v1/me", Some(&bob_reset)).status, 401);

    // Account password change: keeps the calling device, revokes the others.
    let bob_a = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(
            &json!({"username": "bob", "password": "reset-password-456", "deviceName": "Phone A"}),
        ),
    );
    let bob_b = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(
            &json!({"username": "bob", "password": "reset-password-456", "deviceName": "Phone B"}),
        ),
    );
    let token_a = bob_a.json()["token"].as_str().unwrap().to_string();
    let token_b = bob_b.json()["token"].as_str().unwrap().to_string();
    let wrong_current = server.request_json(
        "POST",
        "/v1/account/password",
        Some(&token_a),
        Some(&json!({"currentPassword": "wrong", "newPassword": "changed-password-789"})),
    );
    assert_eq!(wrong_current.status, 403);
    let changed = server.request_json(
        "POST",
        "/v1/account/password",
        Some(&token_a),
        Some(&json!({"currentPassword": "reset-password-456", "newPassword": "changed-password-789"})),
    );
    assert_eq!(changed.status, 204);
    assert_eq!(server.get("/v1/me", Some(&token_a)).status, 200);
    assert_eq!(server.get("/v1/me", Some(&token_b)).status, 401);

    // Admin CLI device listing/revocation.
    let records = server.app.admin_devices("bob").expect("admin devices");
    assert!(records.iter().any(|device| device.name == "Phone A"));
    let revoked = server
        .app
        .admin_revoke_devices("bob", None)
        .expect("revoke all");
    assert!(revoked >= 1);
    assert_eq!(server.get("/v1/me", Some(&token_a)).status, 401);
}

#[test]
fn cli_admin_setup_and_invite_admin_helpers() {
    let server = start_server(|_| {});
    let _ = server.setup_code.clone();
    let created = server
        .app
        .cli_admin_setup("root", "root-password-123")
        .expect("cli setup");
    assert_eq!(created, "root");
    assert!(
        server
            .app
            .cli_admin_setup("other", "other-password-123")
            .is_err()
    );

    // Setup is closed now, even with the printed code.
    let setup_after = server.request_json(
        "POST",
        "/v1/setup",
        None,
        Some(&json!({
            "setupCode": "anything",
            "username": "validuser",
            "password": "password-123",
            "deviceName": "Device",
        })),
    );
    assert_eq!(setup_after.status, 403);

    let login = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({"username": "root", "password": "root-password-123", "deviceName": "Root"})),
    );
    assert_eq!(login.status, 200);

    let invite = server.app.create_invite(None, 1).expect("invite");
    let listed = server.app.list_invites().expect("list");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, invite.id);
    assert!(server.app.revoke_invite(&invite.id).expect("revoke"));
    assert!(!server.app.revoke_invite(&invite.id).expect("revoke again"));
    assert!(server.app.create_invite(None, 0).is_err());
    assert!(server.app.create_invite(Some("root"), 1).is_err());
    let status = server.app.status().expect("status");
    assert_eq!(status.users, 1);
    assert_eq!(status.active_devices, 1);
}

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

#[test]
fn object_crud_conditionals_and_isolation() {
    let server = start_server(|_| {});
    let admin = server.setup_admin();
    let bob = server.add_user("bob");
    let path = "/v1/objects/Hamesh/index.json";

    // Missing object.
    let missing_head = server.head(path, Some(&admin.token));
    assert_eq!(missing_head.status, 404);
    assert!(missing_head.body.is_empty());
    let missing_get = server.get(path, Some(&admin.token));
    assert_eq!(missing_get.status, 404);
    assert_eq!(missing_get.error_code(), "not_found");

    // Conditional create.
    let create = server.put_object(path, &admin.token, b"{\"a\":1}", &[("If-None-Match", "*")]);
    assert_eq!(create.status, 201);
    let etag1 = create.header("etag").expect("etag").to_string();
    assert_eq!(etag1, format!("\"{}\"", sha256_hex(b"{\"a\":1}")));

    let head = server.head(path, Some(&admin.token));
    assert_eq!(head.status, 200);
    assert_eq!(head.header("etag"), Some(etag1.as_str()));
    assert_eq!(head.header("content-length"), Some("7"));
    assert!(head.header("last-modified").is_some());
    assert!(head.body.is_empty());

    let get = server.get(path, Some(&admin.token));
    assert_eq!(get.status, 200);
    assert_eq!(get.body, b"{\"a\":1}");
    assert_eq!(get.header("etag"), Some(etag1.as_str()));
    assert_eq!(get.header("content-type"), Some("application/octet-stream"));

    // Create-only fails when the object exists.
    let create_again = server.put_object(path, &admin.token, b"other", &[("If-None-Match", "*")]);
    assert_eq!(create_again.status, 412);
    assert_eq!(create_again.error_code(), "precondition_failed");

    // If-Match mismatch and match.
    let bad_match = server.put_object(path, &admin.token, b"nope", &[("If-Match", "\"deadbeef\"")]);
    assert_eq!(bad_match.status, 412);
    let replaced = server.put_object(
        path,
        &admin.token,
        b"{\"a\":2}",
        &[("If-Match", etag1.as_str())],
    );
    assert_eq!(replaced.status, 200);
    let etag2 = replaced.header("etag").expect("etag").to_string();
    assert_ne!(etag2, etag1);
    assert_eq!(server.get(path, Some(&admin.token)).body, b"{\"a\":2}");

    // Unconditional replace.
    let unconditional = server.put_object(path, &admin.token, b"plain", &[]);
    assert_eq!(unconditional.status, 200);
    assert_eq!(server.get(path, Some(&admin.token)).body, b"plain");

    // Both conditional headers together are rejected.
    let both = server.put_object(
        path,
        &admin.token,
        b"x",
        &[("If-Match", "\"x\""), ("If-None-Match", "*")],
    );
    assert_eq!(both.status, 400);
    let bad_none_match =
        server.put_object(path, &admin.token, b"x", &[("If-None-Match", "\"nope\"")]);
    assert_eq!(bad_none_match.status, 400);

    // Isolation: bob sees nothing, and his writes do not touch admin's object.
    assert_eq!(server.head(path, Some(&bob.token)).status, 404);
    assert_eq!(server.get(path, Some(&bob.token)).status, 404);
    let bob_list = server.get("/v1/objects?prefix=Hamesh/", Some(&bob.token));
    assert_eq!(bob_list.status, 200);
    assert_eq!(bob_list.json()["entries"].as_array().unwrap().len(), 0);
    let bob_put = server.put_object(path, &bob.token, b"bob-data", &[]);
    assert_eq!(bob_put.status, 201);
    assert_eq!(server.get(path, Some(&bob.token)).body, b"bob-data");
    assert_eq!(server.get(path, Some(&admin.token)).body, b"plain");

    // Unauthenticated access is rejected.
    assert_eq!(server.get(path, None).status, 401);
    assert_eq!(
        server.get(path, Some("not-a-real-token-at-all")).status,
        401
    );

    // Delete is idempotent.
    assert_eq!(server.delete(path, Some(&admin.token)).status, 204);
    assert_eq!(server.delete(path, Some(&admin.token)).status, 204);
    assert_eq!(server.get(path, Some(&admin.token)).status, 404);
    // Bob's copy is untouched by admin's delete.
    assert_eq!(server.get(path, Some(&bob.token)).body, b"bob-data");

    // Binary and larger bodies round-trip; ETag is the SHA-256 of the body.
    let binary: Vec<u8> = (0u8..=255).collect();
    let put_binary = server.put_object("/v1/objects/Hamesh/covers/x", &admin.token, &binary, &[]);
    assert_eq!(put_binary.status, 201);
    let got = server.get("/v1/objects/Hamesh/covers/x", Some(&admin.token));
    assert_eq!(got.status, 200);
    assert_eq!(got.body, binary);
    assert_eq!(
        got.header("etag"),
        Some(format!("\"{}\"", sha256_hex(&binary)).as_str())
    );
    let big: Vec<u8> = (0..(2 * 1024 * 1024))
        .map(|index| (index % 251) as u8)
        .collect();
    let put_big = server.put_object("/v1/objects/Hamesh/big.bin", &admin.token, &big, &[]);
    assert_eq!(put_big.status, 201);
    let got_big = server.get("/v1/objects/Hamesh/big.bin", Some(&admin.token));
    assert_eq!(got_big.status, 200);
    assert!(got_big.body == big);
    assert_eq!(
        server
            .head("/v1/objects/Hamesh/big.bin", Some(&admin.token))
            .header("content-length"),
        Some("2097152")
    );

    // Path validation: traversal, percent escapes, empty segments, depth.
    for bad_path in [
        "/v1/objects/Hamesh/../etc",
        "/v1/objects/Hamesh/%2e%2e/x",
        "/v1/objects/Hamesh//x",
        "/v1/objects//x",
        "/v1/objects/.",
        "/v1/objects/a/b/c/d/e/f/g/h/i",
        "/v1/objects/Hamesh/index.json%20",
    ] {
        let response = server.put_object(bad_path, &admin.token, b"x", &[]);
        assert_eq!(response.status, 400, "path: {bad_path}");
        assert_eq!(response.error_code(), "invalid_path", "path: {bad_path}");
    }
}

#[test]
fn object_listing_prefix_pagination() {
    let server = start_server(|_| {});
    let admin = server.setup_admin();
    for (path, body) in [
        ("Hamesh/index.json", "index"),
        ("Hamesh/books/a/meta.json", "a"),
        ("Hamesh/books/b/meta.json", "b"),
        ("Hamesh/books/b/book.epub", "book"),
        ("Hamesh/covers/c", "cover"),
        ("Other/x", "other"),
    ] {
        let response = server.put_object(
            &format!("/v1/objects/{path}"),
            &admin.token,
            body.as_bytes(),
            &[],
        );
        assert_eq!(response.status, 201);
    }

    let all = server.get("/v1/objects", Some(&admin.token));
    assert_eq!(all.status, 200);
    let entries = all.json()["entries"].as_array().unwrap().clone();
    assert_eq!(entries.len(), 6);
    assert!(
        entries
            .iter()
            .all(|entry| entry.get("lastModified").is_some())
    );
    let paths: Vec<&str> = entries
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect();
    let mut sorted = paths.clone();
    sorted.sort();
    assert_eq!(paths, sorted);

    let books = server.get("/v1/objects?prefix=Hamesh/books/", Some(&admin.token));
    assert_eq!(books.status, 200);
    let entries = books.json()["entries"].as_array().unwrap().clone();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0]["path"], "Hamesh/books/a/meta.json");

    // Page through with limit + cursor.
    let page1 = server.get(
        "/v1/objects?prefix=Hamesh/books/&limit=2",
        Some(&admin.token),
    );
    assert_eq!(page1.status, 200);
    let body = page1.json();
    assert_eq!(body["entries"].as_array().unwrap().len(), 2);
    let cursor = body["nextCursor"]
        .as_str()
        .expect("next cursor")
        .to_string();
    let page2 = server.get(
        &format!("/v1/objects?prefix=Hamesh/books/&limit=2&cursor={cursor}"),
        Some(&admin.token),
    );
    let body2 = page2.json();
    assert_eq!(body2["entries"].as_array().unwrap().len(), 1);
    assert!(body2.get("nextCursor").is_none());

    let invalid_prefix = server.get("/v1/objects?prefix=Hamesh//", Some(&admin.token));
    assert_eq!(invalid_prefix.status, 400);
    assert_eq!(invalid_prefix.error_code(), "invalid_path");
    let bad_limit = server.get("/v1/objects?limit=abc", Some(&admin.token));
    assert_eq!(bad_limit.status, 400);
}

#[test]
fn object_limits_quota_and_streaming() {
    let max_server = start_server(|config| {
        config.max_object_bytes = 8;
        config.default_quota_bytes = 1000;
    });
    let admin = max_server.setup_admin();
    let too_big = max_server.put_object("/v1/objects/Hamesh/x", &admin.token, b"123456789", &[]);
    assert_eq!(too_big.status, 413);
    assert_eq!(too_big.error_code(), "too_large");
    assert_eq!(
        max_server
            .head("/v1/objects/Hamesh/x", Some(&admin.token))
            .status,
        404
    );
    // Exactly the limit is accepted.
    let exact = max_server.put_object("/v1/objects/Hamesh/x", &admin.token, b"12345678", &[]);
    assert_eq!(exact.status, 201);
    // A chunked body without Content-Length is still capped while streaming.
    let chunked = chunked_request(
        max_server.addr,
        "PUT",
        "/v1/objects/Hamesh/chunked",
        &[("Authorization", &format!("Bearer {}", admin.token))],
        &[b"1234", b"5678", b"9"],
    );
    assert_eq!(chunked.status, 413);
    assert_eq!(chunked.error_code(), "too_large");
    assert_eq!(
        max_server
            .head("/v1/objects/Hamesh/chunked", Some(&admin.token))
            .status,
        404
    );

    let quota_server = start_server(|config| {
        config.max_object_bytes = 100;
        config.default_quota_bytes = 10;
    });
    let admin = quota_server.setup_admin();
    assert_eq!(
        quota_server
            .put_object("/v1/objects/Hamesh/a", &admin.token, b"123456", &[])
            .status,
        201
    );
    let over = quota_server.put_object("/v1/objects/Hamesh/b", &admin.token, b"12345", &[]);
    assert_eq!(over.status, 413);
    assert_eq!(over.error_code(), "quota_exceeded");
    assert_eq!(
        quota_server
            .head("/v1/objects/Hamesh/b", Some(&admin.token))
            .status,
        404
    );
    // Replacing the existing object with the same size fits; growing to the
    // full quota also fits (10 bytes total).
    assert_eq!(
        quota_server
            .put_object("/v1/objects/Hamesh/a", &admin.token, b"abcdef", &[])
            .status,
        200
    );
    assert_eq!(
        quota_server
            .put_object("/v1/objects/Hamesh/a", &admin.token, b"0123456789", &[])
            .status,
        200
    );
    // Chunked upload past the quota aborts mid-stream with quota_exceeded.
    let chunked = chunked_request(
        quota_server.addr,
        "PUT",
        "/v1/objects/Hamesh/c",
        &[("Authorization", &format!("Bearer {}", admin.token))],
        &[b"zzzzz", b"zzzzzz"],
    );
    assert_eq!(chunked.status, 413);
    assert_eq!(chunked.error_code(), "quota_exceeded");
    assert_eq!(
        quota_server
            .head("/v1/objects/Hamesh/c", Some(&admin.token))
            .status,
        404
    );

    // JSON bodies over the cap are rejected.
    let huge = "x".repeat(70 * 1024);
    let body = format!("{{\"username\":\"{huge}\",\"password\":\"p\",\"deviceName\":\"d\"}}");
    let response = raw_request(
        quota_server.addr,
        "POST",
        "/v1/auth/login",
        &[("Content-Type", "application/json")],
        body.as_bytes(),
    );
    assert_eq!(response.status, 413);
    assert_eq!(response.error_code(), "too_large");
}

#[test]
fn concurrent_conditional_creates_serialize() {
    let server = start_server(|_| {});
    let admin = server.setup_admin();
    let addr = server.addr;
    let token = admin.token.clone();
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for body in [b"first".to_vec(), b"second".to_vec()] {
        let barrier = Arc::clone(&barrier);
        let token = token.clone();
        handles.push(std::thread::spawn(move || {
            let auth = format!("Bearer {token}");
            barrier.wait();
            raw_request(
                addr,
                "PUT",
                "/v1/objects/Hamesh/race",
                &[("Authorization", auth.as_str()), ("If-None-Match", "*")],
                &body,
            )
            .status
        }));
    }
    let mut statuses: Vec<u16> = handles
        .into_iter()
        .map(|handle| handle.join().expect("thread"))
        .collect();
    statuses.sort();
    assert_eq!(statuses, vec![201, 412]);
    let final_get = server.get("/v1/objects/Hamesh/race", Some(&admin.token));
    assert_eq!(final_get.status, 200);
    assert!(final_get.body == b"first" || final_get.body == b"second");
}

// ---------------------------------------------------------------------------
// Library key bundle
// ---------------------------------------------------------------------------

#[test]
fn library_key_bundle_versioning_and_isolation() {
    let server = start_server(|_| {});
    let admin = server.setup_admin();
    let bob = server.add_user("bob");

    assert_eq!(
        server.get("/v1/library/key", Some(&admin.token)).status,
        404
    );

    let bundle = json!({
        "v": 1,
        "kdf": {"alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": "c2FsdA"},
        "wrap": {"alg": "aes-256-gcm", "nonce": "bm9uY2U", "ct": "Y3Q"},
        "unknownFutureKey": {"keep": true}
    });
    let put = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"baseVersion": 0, "bundle": bundle})),
    );
    assert_eq!(put.status, 200);
    assert_eq!(put.json()["version"], 1);
    let got = server.get("/v1/library/key", Some(&admin.token));
    assert_eq!(got.status, 200);
    assert_eq!(got.json()["version"], 1);
    assert_eq!(got.json()["bundle"], bundle);

    // Stale baseVersion conflicts and exposes the current version.
    let stale = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"baseVersion": 0, "bundle": {"v": 2}})),
    );
    assert_eq!(stale.status, 409);
    assert_eq!(stale.error_code(), "conflict");
    assert_eq!(stale.json()["error"]["currentVersion"], 1);

    let next = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"baseVersion": 1, "bundle": {"v": 2}})),
    );
    assert_eq!(next.status, 200);
    assert_eq!(next.json()["version"], 2);
    assert_eq!(
        server.get("/v1/library/key", Some(&admin.token)).json()["bundle"]["v"],
        2
    );

    // Invalid inputs.
    let not_object = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"baseVersion": 2, "bundle": [1, 2, 3]})),
    );
    assert_eq!(not_object.status, 400);
    let negative = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"baseVersion": -1, "bundle": {}})),
    );
    assert_eq!(negative.status, 400);
    let missing_base = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"bundle": {}})),
    );
    assert_eq!(missing_base.status, 400);
    let oversized_bundle = json!({"v": 1, "pad": "x".repeat(9000)});
    let oversized = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&admin.token),
        Some(&json!({"baseVersion": 2, "bundle": oversized_bundle})),
    );
    assert_eq!(oversized.status, 413);
    assert_eq!(oversized.error_code(), "too_large");

    // Per-user isolation: bob starts at version 1 of his own bundle.
    assert_eq!(server.get("/v1/library/key", Some(&bob.token)).status, 404);
    let bob_put = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&bob.token),
        Some(&json!({"baseVersion": 0, "bundle": {"v": 1}})),
    );
    assert_eq!(bob_put.status, 200);
    assert_eq!(
        server.get("/v1/library/key", Some(&admin.token)).json()["version"],
        2
    );
    let foreign = server.request_json(
        "PUT",
        "/v1/library/key",
        Some(&bob.token),
        Some(&json!({"baseVersion": 5, "bundle": {"v": 1}})),
    );
    assert_eq!(foreign.status, 409);
    assert_eq!(foreign.json()["error"]["currentVersion"], 1);
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

#[test]
fn pairing_happy_path_and_state_machine() {
    let server = start_server(|_| {});
    let admin = server.setup_admin();
    let bob = server.add_user("bob");
    let a_pub = fake_pubkey(1);
    let b_pub = fake_pubkey(2);

    // Invalid public keys are rejected.
    let bad_key = server.request_json(
        "POST",
        "/v1/pairing/sessions",
        Some(&admin.token),
        Some(&json!({"publicKey": b64url_encode(&[4u8; 10])})),
    );
    assert_eq!(bad_key.status, 400);

    let created = server.request_json(
        "POST",
        "/v1/pairing/sessions",
        Some(&admin.token),
        Some(&json!({"publicKey": a_pub})),
    );
    assert_eq!(created.status, 200, "{}", created.text());
    let session_id = created.json()["id"].as_str().unwrap().to_string();
    let code = created.json()["code"].as_str().unwrap().to_string();
    assert!(created.json()["expiresAt"].as_i64().is_some());

    let waiting = server.get(
        &format!("/v1/pairing/sessions/{session_id}"),
        Some(&admin.token),
    );
    assert_eq!(waiting.status, 200);
    assert_eq!(waiting.json()["state"], "waiting");
    assert!(waiting.json().get("joiner").is_none());

    // Another user cannot see or approve/cancel the session.
    let foreign_get = server.get(
        &format!("/v1/pairing/sessions/{session_id}"),
        Some(&bob.token),
    );
    assert_eq!(foreign_get.status, 404);
    let foreign_approve = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/approve"),
        Some(&bob.token),
        Some(
            &json!({"encryptedKey": b64url_encode(&[0u8; 48]), "nonce": b64url_encode(&[0u8; 12])}),
        ),
    );
    assert_eq!(foreign_approve.status, 404);
    let foreign_cancel = server.delete(
        &format!("/v1/pairing/sessions/{session_id}"),
        Some(&bob.token),
    );
    assert_eq!(foreign_cancel.status, 404);

    // Claim before approval is pending; approve before join is a conflict.
    let pending_claim = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/claim"),
        None,
        Some(&json!({"code": code})),
    );
    assert_eq!(pending_claim.status, 409);
    assert_eq!(pending_claim.error_code(), "pairing_pending");
    let early_approve = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/approve"),
        Some(&admin.token),
        Some(
            &json!({"encryptedKey": b64url_encode(&[0u8; 48]), "nonce": b64url_encode(&[0u8; 12])}),
        ),
    );
    assert_eq!(early_approve.status, 409);
    assert_eq!(early_approve.error_code(), "conflict");

    // Join: wrong code fails without consuming the session.
    let wrong_join = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/join"),
        None,
        Some(&json!({"code": "wrong-code", "deviceName": "Phone", "publicKey": b_pub})),
    );
    assert_eq!(wrong_join.status, 403);
    assert_eq!(wrong_join.error_code(), "invalid_pairing");
    let join = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/join"),
        None,
        Some(&json!({"code": code, "deviceName": "Phone", "publicKey": b_pub})),
    );
    assert_eq!(join.status, 200, "{}", join.text());
    assert_eq!(join.json()["state"], "joined");
    assert_eq!(join.json()["initiatorPublicKey"], a_pub);
    // A second join is refused.
    let rejoin = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/join"),
        None,
        Some(&json!({"code": code, "deviceName": "Phone 2", "publicKey": fake_pubkey(3)})),
    );
    assert_eq!(rejoin.status, 403);

    let joined = server.get(
        &format!("/v1/pairing/sessions/{session_id}"),
        Some(&admin.token),
    );
    assert_eq!(joined.status, 200);
    assert_eq!(joined.json()["state"], "joined");
    assert_eq!(joined.json()["joiner"]["deviceName"], "Phone");
    assert_eq!(joined.json()["joiner"]["publicKey"], b_pub);

    // Approve validates payload sizes.
    let short_key = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/approve"),
        Some(&admin.token),
        Some(
            &json!({"encryptedKey": b64url_encode(&[0u8; 10]), "nonce": b64url_encode(&[0u8; 12])}),
        ),
    );
    assert_eq!(short_key.status, 400);
    let short_nonce = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/approve"),
        Some(&admin.token),
        Some(
            &json!({"encryptedKey": b64url_encode(&[0u8; 48]), "nonce": b64url_encode(&[0u8; 4])}),
        ),
    );
    assert_eq!(short_nonce.status, 400);

    let encrypted_key = vec![7u8; 48];
    let nonce = vec![9u8; 12];
    let approve = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/approve"),
        Some(&admin.token),
        Some(&json!({
            "encryptedKey": b64url_encode(&encrypted_key),
            "nonce": b64url_encode(&nonce),
        })),
    );
    assert_eq!(approve.status, 200);
    assert_eq!(approve.json()["state"], "approved");

    // Claim: wrong code fails without consuming; correct code yields a device.
    let wrong_claim = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/claim"),
        None,
        Some(&json!({"code": "wrong-code"})),
    );
    assert_eq!(wrong_claim.status, 403);
    let claim = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/claim"),
        None,
        Some(&json!({"code": code})),
    );
    assert_eq!(claim.status, 200, "{}", claim.text());
    let claimed = claim.json();
    assert_eq!(claimed["encryptedKey"], b64url_encode(&encrypted_key));
    assert_eq!(claimed["nonce"], b64url_encode(&nonce));
    assert_eq!(claimed["initiatorPublicKey"], a_pub);
    assert_eq!(claimed["joinerPublicKey"], b_pub);
    let device_token = claimed["token"].as_str().unwrap().to_string();
    let device_id = claimed["deviceId"].as_str().unwrap().to_string();
    assert_eq!(
        server.get("/v1/me", Some(&device_token)).json()["username"],
        "admin"
    );
    assert_eq!(
        server.get("/v1/me", Some(&device_token)).json()["deviceName"],
        "Phone"
    );
    // The session is single-use.
    let second_claim = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/claim"),
        None,
        Some(&json!({"code": code})),
    );
    assert_eq!(second_claim.status, 404);
    assert_eq!(
        server
            .get(
                &format!("/v1/pairing/sessions/{session_id}"),
                Some(&admin.token)
            )
            .status,
        404
    );

    // The paired device is a normal revocable device.
    let devices = server.get("/v1/devices", Some(&admin.token));
    let devices_json = devices.json();
    let names: Vec<&str> = devices_json["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|device| device["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"Phone"));
    assert_eq!(
        server
            .delete(&format!("/v1/devices/{device_id}"), Some(&admin.token))
            .status,
        204
    );
    assert_eq!(server.get("/v1/me", Some(&device_token)).status, 401);

    // Cancel removes an in-progress session.
    let created = server.request_json(
        "POST",
        "/v1/pairing/sessions",
        Some(&admin.token),
        Some(&json!({"publicKey": a_pub})),
    );
    let session2 = created.json()["id"].as_str().unwrap().to_string();
    let code2 = created.json()["code"].as_str().unwrap().to_string();
    assert_eq!(
        server
            .request_json(
                "POST",
                &format!("/v1/pairing/sessions/{session2}/join"),
                None,
                Some(&json!({"code": code2, "deviceName": "Tablet", "publicKey": b_pub})),
            )
            .status,
        200
    );
    assert_eq!(
        server
            .delete(
                &format!("/v1/pairing/sessions/{session2}"),
                Some(&admin.token)
            )
            .status,
        204
    );
    let after_cancel = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session2}/claim"),
        None,
        Some(&json!({"code": code2})),
    );
    assert_eq!(after_cancel.status, 404);

    // Nothing sensitive is stored in the clear.
    assert!(!server.file_contains(code.as_bytes()));
    assert!(!server.file_contains(device_token.as_bytes()));
    assert!(!server.file_contains(b"admin-password"));
}

#[test]
fn pairing_expiry() {
    let server = start_server(|config| {
        config.pairing_ttl_secs = 1;
    });
    let admin = server.setup_admin();
    let a_pub = fake_pubkey(1);
    let b_pub = fake_pubkey(2);

    let created = server.request_json(
        "POST",
        "/v1/pairing/sessions",
        Some(&admin.token),
        Some(&json!({"publicKey": a_pub})),
    );
    assert_eq!(created.status, 200);
    let session_id = created.json()["id"].as_str().unwrap().to_string();
    let code = created.json()["code"].as_str().unwrap().to_string();
    std::thread::sleep(Duration::from_millis(1150));
    let expired_join = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/join"),
        None,
        Some(&json!({"code": code, "deviceName": "Phone", "publicKey": b_pub})),
    );
    assert_eq!(expired_join.status, 410);
    assert_eq!(expired_join.error_code(), "pairing_expired");

    // An approved session that expires before claim delivers nothing.
    let created = server.request_json(
        "POST",
        "/v1/pairing/sessions",
        Some(&admin.token),
        Some(&json!({"publicKey": a_pub})),
    );
    let session_id = created.json()["id"].as_str().unwrap().to_string();
    let code = created.json()["code"].as_str().unwrap().to_string();
    let join = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/join"),
        None,
        Some(&json!({"code": code, "deviceName": "Phone", "publicKey": b_pub})),
    );
    assert_eq!(join.status, 200);
    let approve = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/approve"),
        Some(&admin.token),
        Some(
            &json!({"encryptedKey": b64url_encode(&[1u8; 48]), "nonce": b64url_encode(&[2u8; 12])}),
        ),
    );
    assert_eq!(approve.status, 200);
    std::thread::sleep(Duration::from_millis(1150));
    let expired_claim = server.request_json(
        "POST",
        &format!("/v1/pairing/sessions/{session_id}/claim"),
        None,
        Some(&json!({"code": code})),
    );
    assert_eq!(expired_claim.status, 410);
    assert_eq!(expired_claim.error_code(), "pairing_expired");
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

#[test]
fn auth_endpoints_are_rate_limited() {
    let server = start_server(|_| {});
    let _admin = server.setup_admin();
    // The setup request above already used one token in the per-address bucket.
    let mut saw_limit = false;
    for _ in 0..130 {
        let response = server.request_json(
            "POST",
            "/v1/pairing/sessions/nonexistent/join",
            None,
            Some(&json!({"code": "x", "deviceName": "D", "publicKey": "AAAA"})),
        );
        if response.status == 429 {
            assert_eq!(response.error_code(), "rate_limited");
            assert!(response.header("retry-after").is_some());
            saw_limit = true;
            break;
        }
    }
    assert!(saw_limit, "expected 429 after the per-address auth budget");
}

#[test]
fn login_failures_lock_out_then_rate_limit() {
    let server = start_server(|_| {});
    let _admin = server.setup_admin();
    for attempt in 0..8 {
        let response = server.request_json(
            "POST",
            "/v1/auth/login",
            None,
            Some(&json!({"username": "admin", "password": "wrong-password", "deviceName": "D"})),
        );
        assert_eq!(response.status, 401, "attempt {attempt}");
    }
    let locked = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({"username": "admin", "password": "admin-password", "deviceName": "D"})),
    );
    assert_eq!(locked.status, 429);
    assert_eq!(locked.error_code(), "rate_limited");
    assert!(locked.header("retry-after").is_some());
    // A different username is not locked.
    let other_username = server.request_json(
        "POST",
        "/v1/auth/login",
        None,
        Some(&json!({"username": "someone", "password": "whatever-password", "deviceName": "D"})),
    );
    assert_eq!(other_username.status, 401);
}

#[test]
fn huge_declared_bodies_are_rejected_without_stalling() {
    let server = start_server(|_| {});
    let _admin = server.setup_admin();
    // A giant Content-Length with no body must be rejected from the header
    // alone and must not allocate or block the server.
    let mut stream = TcpStream::connect(server.addr).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let head = format!(
        "POST /v1/auth/login HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 10000000000\r\n\r\n",
        server.addr
    );
    stream.write_all(head.as_bytes()).expect("write head");
    stream.flush().expect("flush");
    let response = read_response(&mut stream);
    assert_eq!(response.status, 413);
    assert_eq!(response.error_code(), "too_large");

    // Same for an unauthenticated object PUT: rejected before touching disk.
    let mut stream = TcpStream::connect(server.addr).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let head = format!(
        "PUT /v1/objects/Hamesh/big HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: 5000000000\r\n\r\n",
        server.addr
    );
    stream.write_all(head.as_bytes()).expect("write head");
    stream.flush().expect("flush");
    let response = read_response(&mut stream);
    assert_eq!(response.status, 401);

    // The server still answers afterwards.
    assert_eq!(server.get("/v1/health", None).status, 200);
}

#[test]
fn setup_page_and_endpoint_reject_forwarded_requests() {
    let server = start_server(|_| {});
    let forwarded_get = raw_request(
        server.addr,
        "GET",
        "/setup",
        &[("X-Forwarded-For", "203.0.113.7")],
        b"",
    );
    assert_eq!(forwarded_get.status, 404);
    let forwarded_post = raw_request(
        server.addr,
        "POST",
        "/v1/setup",
        &[
            ("Content-Type", "application/json"),
            ("X-Forwarded-For", "203.0.113.7"),
        ],
        json!({
            "setupCode": server.setup_code,
            "username": "admin",
            "password": "admin-password",
            "deviceName": "Proxied",
        })
        .to_string()
        .as_bytes(),
    );
    assert_eq!(forwarded_post.status, 403);
    assert_eq!(server.get("/setup", None).status, 200);
    let _admin = server.setup_admin();
}

#[test]
fn cors_answers_only_configured_origins() {
    let server = start_server(|config| {
        config.cors_origins = vec!["https://reader.example.com".to_string()];
    });
    let addr = server.addr;

    // The browser asks before a request with an Authorization or conditional
    // header; the answer names the origin and the headers the client uses.
    let response = raw_request(
        addr,
        "OPTIONS",
        "/v1/health",
        &[
            ("Origin", "https://reader.example.com"),
            ("Access-Control-Request-Method", "PUT"),
            (
                "Access-Control-Request-Headers",
                "authorization, if-none-match, content-type",
            ),
        ],
        &[],
    );
    assert_eq!(response.status, 204);
    assert_eq!(
        response.header("access-control-allow-origin"),
        Some("https://reader.example.com")
    );
    let allowed = response.header("access-control-allow-headers").unwrap();
    for header in ["Authorization", "If-None-Match", "Content-Type"] {
        assert!(allowed.contains(header), "{allowed}");
    }
    assert!(
        response
            .header("access-control-allow-methods")
            .unwrap()
            .contains("PUT")
    );
    // Cookie-based credentials are never allowed: the client uses a bearer header.
    assert_eq!(response.header("access-control-allow-credentials"), None);

    // The real request carries the headers, and the ETag the client reads for
    // conditional writes is exposed.
    let response = raw_request(
        addr,
        "GET",
        "/v1/health",
        &[("Origin", "https://reader.example.com")],
        &[],
    );
    assert_eq!(response.status, 200);
    assert_eq!(
        response.header("access-control-allow-origin"),
        Some("https://reader.example.com")
    );
    assert_eq!(
        response.header("access-control-expose-headers"),
        Some("ETag, Content-Range, Accept-Ranges")
    );
    assert_eq!(response.header("vary"), Some("Origin"));

    // Errors carry the headers too, so the browser can read the stable code
    // instead of reporting an opaque network failure.
    let response = raw_request(
        addr,
        "GET",
        "/v1/me",
        &[("Origin", "https://reader.example.com")],
        &[],
    );
    assert_eq!(response.status, 401);
    assert_eq!(
        response.header("access-control-allow-origin"),
        Some("https://reader.example.com")
    );
    assert_eq!(response.error_code(), "unauthorized");

    // Any other origin gets nothing: not a look-alike host, not an opaque origin.
    for origin in [
        "https://evil.example.com",
        "https://reader.example.com.evil.com",
        "https://reader.example.com:8443",
        "null",
    ] {
        let response = raw_request(addr, "GET", "/v1/health", &[("Origin", origin)], &[]);
        assert_eq!(
            response.header("access-control-allow-origin"),
            None,
            "{origin}"
        );
        let preflight = raw_request(
            addr,
            "OPTIONS",
            "/v1/health",
            &[("Origin", origin), ("Access-Control-Request-Method", "GET")],
            &[],
        );
        assert_ne!(preflight.status, 204, "{origin}");
        assert_eq!(
            preflight.header("access-control-allow-origin"),
            None,
            "{origin}"
        );
    }
}

#[test]
fn cors_is_closed_by_default_and_opens_with_the_wildcard() {
    let closed = start_server(|_| {});
    let response = raw_request(
        closed.addr,
        "GET",
        "/v1/health",
        &[("Origin", "https://reader.example.com")],
        &[],
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.header("access-control-allow-origin"), None);
    let preflight = raw_request(
        closed.addr,
        "OPTIONS",
        "/v1/health",
        &[
            ("Origin", "https://reader.example.com"),
            ("Access-Control-Request-Method", "GET"),
        ],
        &[],
    );
    assert_ne!(preflight.status, 204);

    let open = start_server(|config| config.cors_allow_any = true);
    let response = raw_request(
        open.addr,
        "GET",
        "/v1/health",
        &[("Origin", "https://anything.example")],
        &[],
    );
    assert_eq!(
        response.header("access-control-allow-origin"),
        Some("https://anything.example")
    );
    // Even the wildcard never echoes an opaque origin.
    let response = raw_request(open.addr, "GET", "/v1/health", &[("Origin", "null")], &[]);
    assert_eq!(response.header("access-control-allow-origin"), None);
}
