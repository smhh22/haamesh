//! HTTP transport for the Hāmesh server: hyper 1.x over HTTP/1.1 on tokio.
//!
//! Bodies are streamed: object uploads go frame-by-frame to a private temp
//! file while hashing, and downloads stream from the stored blob file. JSON
//! bodies are capped at 64 KiB. The transport never logs tokens, codes, or
//! bodies.

use crate::service::{
    ApiError, App, Auth, ChangePasswordRequest, LibraryKeyPutRequest, LoginRequest,
    MAX_JSON_BODY_BYTES, ObjectMeta, PairingApproveRequest, PairingClaimRequest,
    PairingCreateRequest, PairingJoinRequest, RedeemRequest, SetupRequest,
};
use crate::util::{hex, http_date};
use bytes::Bytes;
use futures_util::TryStreamExt;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::HeaderValue;

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{HeaderMap, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::runtime::{Builder as RuntimeBuilder, Runtime};
use tokio::sync::oneshot;
use tokio_util::io::ReaderStream;

pub const SERVER_NAME: &str = "hamesh-server";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
const HEADER_READ_TIMEOUT_SECS: u64 = 30;
/// CORS for the web build of the app (ADR-0031). The client authenticates
/// with a bearer header and reads the ETag for conditional writes, so both
/// must be readable cross-origin; credentials (cookies) are never allowed.
const CORS_METHODS: &str = "GET, HEAD, PUT, POST, DELETE, OPTIONS";
const CORS_REQUEST_HEADERS: &str = "Authorization, Content-Type, If-Match, If-None-Match, Range";
const CORS_EXPOSED_HEADERS: &str = "ETag, Content-Range, Accept-Ranges";

type Body = UnsyncBoxBody<Bytes, std::io::Error>;

const SETUP_PAGE: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hāmesh server setup</title>
<style>
  body { font-family: system-ui, sans-serif; background: #12100e; color: #f4efe8; margin: 0; }
  main { max-width: 30rem; margin: 3rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
  p { color: #b9b0a6; line-height: 1.5; }
  label { display: block; margin-top: 1rem; font-size: 0.9rem; color: #d8d0c6; }
  input { width: 100%; box-sizing: border-box; margin-top: 0.3rem; padding: 0.55rem 0.65rem;
          border-radius: 0.4rem; border: 1px solid #4a433b; background: #1c1815; color: inherit; }
  button { margin-top: 1.25rem; padding: 0.6rem 1rem; border-radius: 0.4rem; border: 0;
           background: #c9a26b; color: #1b140c; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  pre { white-space: pre-wrap; margin-top: 1rem; color: #c9a26b; }
</style>
</head>
<body>
<main>
  <h1>Hāmesh server</h1>
  <p>First-run setup. Enter the setup code printed in the server's terminal or logs, then create the first account.</p>
  <form id="form">
    <label>Setup code <input id="code" autocomplete="off" required></label>
    <label>Username <input id="username" autocomplete="username" required></label>
    <label>Password (at least 8 characters) <input id="password" type="password" autocomplete="new-password" required></label>
    <label>Device name <input id="device" value="Server setup" required></label>
    <button id="submit" type="submit">Create account</button>
  </form>
  <pre id="out" aria-live="polite"></pre>
</main>
<script>
  const form = document.getElementById('form');
  const out = document.getElementById('out');
  const submit = document.getElementById('submit');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    out.textContent = '';
    submit.disabled = true;
    try {
      const response = await fetch('/v1/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setupCode: document.getElementById('code').value.trim(),
          username: document.getElementById('username').value.trim(),
          password: document.getElementById('password').value,
          deviceName: document.getElementById('device').value.trim()
        })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        out.textContent = (body.error && body.error.message) || ('Setup failed (' + response.status + ')');
      } else {
        out.textContent = 'Setup complete. Close this page and sign in from the Hāmesh app.';
        form.reset();
      }
    } catch (error) {
      out.textContent = 'Could not reach the server.';
    } finally {
      submit.disabled = false;
    }
  });
</script>
</body>
</html>
"#;

pub struct ServerHandle {
    pub addr: SocketAddr,
    runtime: Option<Runtime>,
    shutdown: Option<oneshot::Sender<()>>,
    done: Option<tokio::task::JoinHandle<()>>,
}

impl ServerHandle {
    /// Signal shutdown, wait for the accept loop, and drop the runtime
    /// (which cancels idle keep-alive connections).
    pub fn stop(mut self) {
        self.shutdown_inner();
    }

    /// Block until the accept loop ends (the server's whole lifetime).
    pub fn wait(mut self) {
        if let Some(runtime) = self.runtime.take() {
            if let Some(done) = self.done.take() {
                let _ = runtime.block_on(done);
            }
        }
    }

    fn shutdown_inner(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(runtime) = self.runtime.take() {
            if let Some(done) = self.done.take() {
                let _ = runtime.block_on(done);
            }
        }
    }
}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

pub fn spawn(app: Arc<App>, listen: &str, workers: usize) -> Result<ServerHandle, String> {
    let runtime = RuntimeBuilder::new_multi_thread()
        .worker_threads(workers.clamp(1, 64))
        .enable_all()
        .build()
        .map_err(|error| format!("cannot start runtime: {error}"))?;
    let listener = runtime
        .block_on(TcpListener::bind(listen))
        .map_err(|error| format!("cannot listen on {listen}: {error}"))?;
    let addr = listener
        .local_addr()
        .map_err(|error| format!("cannot read listener address: {error}"))?;
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let accept_app = Arc::clone(&app);
    let done = runtime.spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, peer)) => {
                            let app = Arc::clone(&accept_app);
                            tokio::spawn(async move {
                                let io = TokioIo::new(stream);
                                let service = service_fn(move |request: Request<Incoming>| {
                                    let app = Arc::clone(&app);
                                    async move {
                                        Ok::<Response<Body>, Infallible>(
                                            handle_request(&app, request, Some(peer)).await,
                                        )
                                    }
                                });
                                let mut builder = http1::Builder::new();
                                builder.timer(TokioTimer::new());
                                builder.header_read_timeout(Duration::from_secs(HEADER_READ_TIMEOUT_SECS));
                                // Client disconnects and malformed requests are normal noise.
                                let _ = builder.serve_connection(io, service).await;
                            });
                        }
                        Err(error) => {
                            eprintln!("[hamesh-server] accept error: {error}");
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
    });
    Ok(ServerHandle {
        addr,
        runtime: Some(runtime),
        shutdown: Some(shutdown_tx),
        done: Some(done),
    })
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

fn empty_body() -> Body {
    Full::new(Bytes::new())
        .map_err(|never: Infallible| match never {})
        .boxed_unsync()
}

fn bytes_body(bytes: Vec<u8>) -> Body {
    Full::new(Bytes::from(bytes))
        .map_err(|never: Infallible| match never {})
        .boxed_unsync()
}

fn header_value(text: &str) -> HeaderValue {
    HeaderValue::from_str(text).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn add_common_headers(headers: &mut HeaderMap) {
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
}

fn base_response(status: u16, content_type: Option<&'static str>, body: Body) -> Response<Body> {
    let mut response = Response::new(body);
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    add_common_headers(response.headers_mut());
    if let Some(value) = content_type {
        response
            .headers_mut()
            .insert("content-type", HeaderValue::from_static(value));
    }
    response
}

fn json_response(status: u16, value: Value) -> Response<Body> {
    let bytes = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    base_response(status, Some("application/json"), bytes_body(bytes))
}

fn error_response(error: &ApiError) -> Response<Body> {
    let bytes = serde_json::to_vec(&error.to_json()).unwrap_or_else(|_| b"{}".to_vec());
    let mut response = base_response(error.status, Some("application/json"), bytes_body(bytes));
    if error.status == 401 {
        response
            .headers_mut()
            .insert("www-authenticate", HeaderValue::from_static("Bearer"));
    }
    if let Some(retry_after) = error.retry_after {
        response
            .headers_mut()
            .insert("retry-after", header_value(&retry_after.to_string()));
    }
    response
}

fn add_object_headers(headers: &mut HeaderMap, meta: &ObjectMeta) {
    headers.insert("etag", header_value(&meta.etag));
    headers.insert(
        "content-type",
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert("content-length", header_value(&meta.size.to_string()));
    headers.insert("last-modified", header_value(&http_date(meta.updated_at)));
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

fn header_string(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_string())
}

fn authenticate(app: &App, headers: &HeaderMap) -> Result<Auth, ApiError> {
    let header = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let token = header
        .strip_prefix("Bearer ")
        .or_else(|| header.strip_prefix("bearer "))
        .map(str::trim)
        .unwrap_or("");
    if token.is_empty() {
        return Err(ApiError::unauthorized());
    }
    app.authenticate(token)
}

async fn read_body_limited(request: Request<Incoming>, limit: usize) -> Result<Vec<u8>, ApiError> {
    if let Some(length) = header_string(request.headers(), "content-length")
        .and_then(|value| value.parse::<u64>().ok())
    {
        if length > limit as u64 {
            return Err(ApiError::too_large("request body is too large"));
        }
    }
    let mut body = request.into_body();
    let mut out = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|error| {
            ApiError::invalid_request(format!("could not read request body: {error}"))
        })?;
        if let Some(data) = frame.data_ref() {
            if out.len() + data.len() > limit {
                return Err(ApiError::too_large("request body is too large"));
            }
            out.extend_from_slice(data);
        }
    }
    Ok(out)
}

async fn read_json<T: DeserializeOwned>(request: Request<Incoming>) -> Result<T, ApiError> {
    let body = read_body_limited(request, MAX_JSON_BODY_BYTES).await?;
    if body.is_empty() {
        return Err(ApiError::invalid_request("request body is required"));
    }
    serde_json::from_slice::<T>(&body)
        .map_err(|error| ApiError::invalid_request(format!("invalid JSON body: {error}")))
}

fn percent_decode(raw: &str) -> Result<String, ApiError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return Err(ApiError::invalid_request("malformed query string"));
                }
                let hex_pair = std::str::from_utf8(&bytes[index + 1..index + 3])
                    .map_err(|_| ApiError::invalid_request("malformed query string"))?;
                let value = u8::from_str_radix(hex_pair, 16)
                    .map_err(|_| ApiError::invalid_request("malformed query string"))?;
                out.push(value);
                index += 3;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            other => {
                out.push(other);
                index += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| ApiError::invalid_request("query string is not valid UTF-8"))
}

fn parse_query(query: Option<&str>) -> Result<HashMap<String, String>, ApiError> {
    let mut parsed = HashMap::new();
    let Some(query) = query else {
        return Ok(parsed);
    };
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        parsed.insert(percent_decode(key)?, percent_decode(value)?);
    }
    Ok(parsed)
}

fn pairing_id_and_action(rest: &str) -> Option<(&str, Option<&str>)> {
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split('/');
    let id = parts.next()?;
    if id.is_empty() {
        return None;
    }
    match (parts.next(), parts.next()) {
        (None, None) => Some((id, None)),
        (Some(action), None) if !action.is_empty() => Some((id, Some(action))),
        _ => None,
    }
}

/// A reverse proxy forwarding headers means the request may not be a direct
/// local one even when the TCP peer is loopback (e.g. Caddy on the same host).
fn has_forwarding_headers(headers: &HeaderMap) -> bool {
    headers.contains_key("forwarded")
        || headers.contains_key("x-forwarded-for")
        || headers.contains_key("x-real-ip")
}

fn is_known_path(path: &str) -> bool {
    matches!(
        path,
        "/v1/health"
            | "/setup"
            | "/v1/setup"
            | "/v1/auth/login"
            | "/v1/invites/redeem"
            | "/v1/me"
            | "/v1/devices"
            | "/v1/account/password"
            | "/v1/library/key"
            | "/v1/objects"
            | "/v1/pairing/sessions"
    ) || path.starts_with("/v1/objects/")
        || path.starts_with("/v1/devices/")
        || path.starts_with("/v1/pairing/sessions/")
}

fn method_not_allowed() -> ApiError {
    ApiError::new(
        405,
        "method_not_allowed",
        "method not allowed for this resource",
    )
}

// ---------------------------------------------------------------------------
// Object handlers (streaming)
// ---------------------------------------------------------------------------

async fn handle_object_put(
    app: &App,
    auth: &Auth,
    path: &str,
    headers: HeaderMap,
    request: Request<Incoming>,
) -> Result<Response<Body>, ApiError> {
    let if_match = header_string(&headers, "if-match");
    let if_none_match = header_string(&headers, "if-none-match");
    if let Some(value) = if_none_match.as_deref() {
        if value != "*" {
            return Err(ApiError::invalid_request("If-None-Match only supports *"));
        }
    }
    if if_match.is_some() && if_none_match.is_some() {
        return Err(ApiError::invalid_request(
            "If-Match and If-None-Match cannot be combined",
        ));
    }
    let limits = app.object_upload_limits(auth, path)?;
    let max_object_bytes = app.config.max_object_bytes;
    if let Some(length) =
        header_string(&headers, "content-length").and_then(|value| value.parse::<u64>().ok())
    {
        if length > limits.allowed {
            return Err(limits.exceeded(max_object_bytes, length));
        }
    }
    let (temp_path, file) = app.create_upload_temp()?;
    let mut file = tokio::fs::File::from_std(file);
    let cleanup_fail = |error: ApiError| -> Result<Response<Body>, ApiError> {
        let _ = std::fs::remove_file(&temp_path);
        Err(error)
    };
    let mut hasher = Sha256::new();
    let mut size: u64 = 0;
    let mut body = request.into_body();
    while let Some(frame) = body.frame().await {
        let frame = match frame {
            Ok(frame) => frame,
            Err(error) => {
                return cleanup_fail(ApiError::invalid_request(format!(
                    "could not read request body: {error}"
                )));
            }
        };
        let Some(data) = frame.data_ref() else {
            continue;
        };
        size += data.len() as u64;
        if size > limits.allowed {
            return cleanup_fail(limits.exceeded(max_object_bytes, size));
        }
        hasher.update(data);
        if let Err(error) = file.write_all(data).await {
            return cleanup_fail(ApiError::internal(format!("write blob: {error}")));
        }
    }
    if let Err(error) = file.flush().await {
        return cleanup_fail(ApiError::internal(format!("flush blob: {error}")));
    }
    if let Err(error) = file.sync_all().await {
        return cleanup_fail(ApiError::internal(format!("sync blob: {error}")));
    }
    drop(file);
    let sha256 = hex(&hasher.finalize());
    let (meta, created) = app.commit_object_upload(
        auth,
        path,
        if_match.as_deref(),
        if_none_match.as_deref(),
        size,
        &sha256,
        &temp_path,
    )?;
    let mut response = base_response(if created { 201 } else { 200 }, None, empty_body());
    response
        .headers_mut()
        .insert("etag", header_value(&meta.etag));
    Ok(response)
}

async fn handle_object_get(app: &App, auth: &Auth, path: &str) -> Result<Response<Body>, ApiError> {
    let Some((meta, file)) = app.object_get(auth, path)? else {
        return Err(ApiError::not_found());
    };
    let stream = ReaderStream::new(tokio::fs::File::from_std(file)).map_ok(Frame::data);
    let body = StreamBody::new(stream).boxed_unsync();
    let mut response = base_response(200, None, body);
    add_object_headers(response.headers_mut(), &meta);
    Ok(response)
}

fn handle_object_head(app: &App, auth: &Auth, path: &str) -> Result<Response<Body>, ApiError> {
    match app.object_head(auth, path)? {
        Some(meta) => {
            let mut response = base_response(200, None, empty_body());
            add_object_headers(response.headers_mut(), &meta);
            Ok(response)
        }
        None => Ok(base_response(404, None, empty_body())),
    }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

async fn route(
    app: &App,
    request: Request<Incoming>,
    peer: Option<SocketAddr>,
) -> Result<Response<Body>, ApiError> {
    let method = request.method().as_str().to_string();
    let path = request.uri().path().to_string();
    let query = request.uri().query().map(str::to_string);
    let headers = request.headers().clone();
    let addr = peer
        .map(|address| address.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    let loopback = peer
        .map(|address| address.ip().is_loopback())
        .unwrap_or(false);
    let direct_local = loopback && !has_forwarding_headers(&headers);

    match (method.as_str(), path.as_str()) {
        ("GET", "/v1/health") => Ok(json_response(
            200,
            json!({
                "status": "ok",
                "name": SERVER_NAME,
                "version": SERVER_VERSION,
            }),
        )),
        ("GET", "/setup") => {
            if direct_local && app.setup_available()? {
                let mut response = base_response(
                    200,
                    Some("text/html; charset=utf-8"),
                    bytes_body(SETUP_PAGE.as_bytes().to_vec()),
                );
                response.headers_mut().insert(
                    "content-security-policy",
                    HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"),
                );
                Ok(response)
            } else {
                Ok(base_response(404, None, empty_body()))
            }
        }
        ("POST", "/v1/setup") => {
            let body: SetupRequest = read_json(request).await?;
            let response = app.setup(direct_local, &addr, body)?;
            Ok(json_response(
                200,
                serde_json::to_value(response).unwrap_or(Value::Null),
            ))
        }
        ("POST", "/v1/auth/login") => {
            let body: LoginRequest = read_json(request).await?;
            let response = app.login(&addr, body)?;
            Ok(json_response(
                200,
                serde_json::to_value(response).unwrap_or(Value::Null),
            ))
        }
        ("POST", "/v1/invites/redeem") => {
            let body: RedeemRequest = read_json(request).await?;
            let response = app.redeem_invite(&addr, body)?;
            Ok(json_response(
                200,
                serde_json::to_value(response).unwrap_or(Value::Null),
            ))
        }
        ("GET", "/v1/me") => {
            let auth = authenticate(app, &headers)?;
            Ok(json_response(200, app.me(&auth)))
        }
        ("GET", "/v1/devices") => {
            let auth = authenticate(app, &headers)?;
            let devices = app.list_devices(&auth)?;
            Ok(json_response(200, json!({ "devices": devices })))
        }
        ("POST", "/v1/account/password") => {
            let auth = authenticate(app, &headers)?;
            let body: ChangePasswordRequest = read_json(request).await?;
            app.change_password(&auth, body)?;
            Ok(base_response(204, None, empty_body()))
        }
        ("GET", "/v1/library/key") => {
            let auth = authenticate(app, &headers)?;
            Ok(json_response(200, app.get_library_key(&auth)?))
        }
        ("PUT", "/v1/library/key") => {
            let auth = authenticate(app, &headers)?;
            let body: LibraryKeyPutRequest = read_json(request).await?;
            Ok(json_response(200, app.put_library_key(&auth, body)?))
        }
        ("GET", "/v1/objects") => {
            let auth = authenticate(app, &headers)?;
            let parsed = parse_query(query.as_deref())?;
            let prefix = parsed.get("prefix").map(String::as_str).unwrap_or("");
            let cursor = parsed.get("cursor").map(String::as_str);
            let limit = match parsed.get("limit") {
                Some(raw) => Some(
                    raw.parse::<u64>()
                        .map_err(|_| ApiError::invalid_request("limit must be an integer"))?,
                ),
                None => None,
            };
            let listing = app.object_list(&auth, prefix, limit, cursor)?;
            Ok(json_response(
                200,
                serde_json::to_value(listing).unwrap_or(Value::Null),
            ))
        }
        _ if path.starts_with("/v1/objects/") => {
            let object_path = &path["/v1/objects/".len()..];
            let auth = authenticate(app, &headers)?;
            match method.as_str() {
                "HEAD" => handle_object_head(app, &auth, object_path),
                "GET" => handle_object_get(app, &auth, object_path).await,
                "PUT" => handle_object_put(app, &auth, object_path, headers, request).await,
                "DELETE" => {
                    app.object_delete(&auth, object_path)?;
                    Ok(base_response(204, None, empty_body()))
                }
                _ => Err(method_not_allowed()),
            }
        }
        ("POST", "/v1/pairing/sessions") => {
            let auth = authenticate(app, &headers)?;
            let body: PairingCreateRequest = read_json(request).await?;
            Ok(json_response(200, app.pairing_create(&auth, body)?))
        }
        _ if path.starts_with("/v1/pairing/sessions/") => {
            let rest = &path["/v1/pairing/sessions/".len()..];
            let Some((id, action)) = pairing_id_and_action(rest) else {
                return Err(ApiError::not_found());
            };
            match (method.as_str(), action) {
                ("GET", None) => {
                    let auth = authenticate(app, &headers)?;
                    Ok(json_response(200, app.pairing_get(&auth, id)?))
                }
                ("DELETE", None) => {
                    let auth = authenticate(app, &headers)?;
                    app.pairing_cancel(&auth, id)?;
                    Ok(base_response(204, None, empty_body()))
                }
                ("POST", Some("join")) => {
                    let body: PairingJoinRequest = read_json(request).await?;
                    Ok(json_response(200, app.pairing_join(&addr, id, body)?))
                }
                ("POST", Some("approve")) => {
                    let auth = authenticate(app, &headers)?;
                    let body: PairingApproveRequest = read_json(request).await?;
                    Ok(json_response(200, app.pairing_approve(&auth, id, body)?))
                }
                ("POST", Some("claim")) => {
                    let body: PairingClaimRequest = read_json(request).await?;
                    Ok(json_response(200, app.pairing_claim(&addr, id, body)?))
                }
                _ => Err(method_not_allowed()),
            }
        }
        ("DELETE", _) if path.starts_with("/v1/devices/") => {
            let device_id = &path["/v1/devices/".len()..];
            if device_id.is_empty() || device_id.contains('/') {
                return Err(ApiError::not_found());
            }
            let auth = authenticate(app, &headers)?;
            app.revoke_device(&auth, device_id)?;
            Ok(base_response(204, None, empty_body()))
        }
        _ => {
            if is_known_path(path.as_str()) {
                Err(method_not_allowed())
            } else {
                Err(ApiError::not_found())
            }
        }
    }
}

/// The `Access-Control-Allow-Origin` value for this request, if its origin is
/// allowed by the configuration.
fn cors_origin(app: &App, headers: &HeaderMap) -> Option<String> {
    let origin = headers.get("origin")?.to_str().ok()?;
    app.config.cors_origin_for(origin)
}

fn add_cors_headers(headers: &mut HeaderMap, origin: &str) {
    headers.insert("access-control-allow-origin", header_value(origin));
    // The answer depends on the request origin; never let a shared cache
    // hand one origin's response to another.
    headers.insert("vary", HeaderValue::from_static("Origin"));
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(CORS_EXPOSED_HEADERS),
    );
}

/// Answer a preflight for an allowed origin without touching auth or storage.
fn preflight_response(origin: &str) -> Response<Body> {
    let mut response = base_response(204, None, empty_body());
    {
        let headers = response.headers_mut();
        add_cors_headers(headers, origin);
        headers.insert(
            "access-control-allow-methods",
            HeaderValue::from_static(CORS_METHODS),
        );
        headers.insert(
            "access-control-allow-headers",
            HeaderValue::from_static(CORS_REQUEST_HEADERS),
        );
        headers.insert("access-control-max-age", HeaderValue::from_static("600"));
    }
    response
}

async fn handle_request(
    app: &App,
    request: Request<Incoming>,
    peer: Option<SocketAddr>,
) -> Response<Body> {
    let cors = cors_origin(app, request.headers());
    // Browsers ask before a cross-origin request that carries an Authorization
    // or conditional header. Without a configured origin the request falls
    // through to the normal routing (405/404), as before this option existed.
    if request.method().as_str() == "OPTIONS" {
        if let Some(origin) = cors {
            return preflight_response(&origin);
        }
    }
    let outcome = route(app, request, peer).await;
    match (outcome, cors) {
        // Error responses carry the headers too, so the browser can read the
        // stable error code instead of reporting an opaque network failure.
        (Ok(response), Some(origin)) => {
            let mut response = response;
            add_cors_headers(response.headers_mut(), &origin);
            response
        }
        (Ok(response), None) => response,
        (Err(error), Some(origin)) => {
            let mut response = error_response(&error);
            add_cors_headers(response.headers_mut(), &origin);
            response
        }
        (Err(error), None) => error_response(&error),
    }
}
