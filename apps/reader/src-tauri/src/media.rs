//! Loopback media server (ADR-0023): Linux WebKitGTK cannot serve media
//! through `asset://`, and video blobs are content-addressed files under the
//! app data directory. A token-gated HTTP server on 127.0.0.1 with Range
//! support lets `<video>` stream without loading the file into memory. The
//! token keeps other local processes from reading the library, and the Host
//! check keeps a page that rebinds its own name to 127.0.0.1 from driving
//! the viewer's browser against it.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;

use crate::resolve_beneath;
use tiny_http::{Header, Method, Request, Response, Server};

/// Video blobs are stored as `books/<sha256>.video` whatever their container;
/// the container only picks the MIME type of the response.
const VIDEO_BLOB: &str = "books/{sha256}.video";

/// Requested extensions and their MIME types. Deliberately video-only: audio
/// books play over object URLs (ADR-0021), documents open in the reader.
const MEDIA_TYPES: &[(&str, &str)] = &[
    ("mp4", "video/mp4"),
    ("m4v", "video/mp4"),
    ("mov", "video/quicktime"),
    ("mkv", "video/x-matroska"),
    ("webm", "video/webm"),
];

/// Streams in flight at once. Each stream owns a thread until the player
/// closes its connection, so a paused or slow reader must not crowd out the
/// next seek.
const MAX_CONCURRENT_STREAMS: usize = 8;

fn content_type(ext: &str) -> Option<&'static str> {
    MEDIA_TYPES
        .iter()
        .find(|(known, _)| *known == ext)
        .map(|(_, mime)| *mime)
}

pub struct MediaState {
    /// The URL prefix once the server has started; None until then.
    pub base_url: Mutex<Option<String>>,
}

enum Range {
    Full,
    /// Inclusive byte offsets; `end` is None for an open-ended range.
    Slice(u64, Option<u64>),
    /// A range no bytes can satisfy (end before start, start past the end, an
    /// empty suffix); answered with 416 before any arithmetic.
    Unsatisfiable,
}

/// Parse a single-range `Range: bytes=...` header. Multi-range requests fall
/// back to serving the whole file (players rarely send them; correctness
/// first).
fn parse_range(header: Option<&str>, size: u64) -> Range {
    let Some(spec) = header else {
        return Range::Full;
    };
    let Some(value) = spec.strip_prefix("bytes=") else {
        return Range::Full;
    };
    if value.contains(',') {
        return Range::Full;
    }
    let Some((start_part, end_part)) = value.split_once('-') else {
        return Range::Full;
    };
    if start_part.is_empty() {
        // Suffix form: the last N bytes. Zero bytes cannot be served, and an
        // empty file has none.
        return match end_part.trim().parse::<u64>() {
            Ok(0) => Range::Unsatisfiable,
            Ok(suffix) => {
                let clamped = suffix.min(size);
                Range::Slice(size - clamped, Some(size.saturating_sub(1)))
            }
            Err(_) => Range::Full,
        };
    }
    let Ok(start) = start_part.trim().parse::<u64>() else {
        return Range::Full;
    };
    if start >= size {
        return Range::Unsatisfiable;
    }
    if end_part.is_empty() {
        return Range::Slice(start, None);
    }
    match end_part.trim().parse::<u64>() {
        // `bytes=10-5` asks for nothing; clamping it would underflow.
        Ok(end) if end < start => Range::Unsatisfiable,
        Ok(end) => Range::Slice(start, Some(end.min(size - 1))),
        Err(_) => Range::Slice(start, None),
    }
}

/// Counting semaphore for in-flight streams (std has none).
struct StreamSlots {
    free: Mutex<usize>,
    released: Condvar,
}

impl StreamSlots {
    fn new(count: usize) -> Self {
        StreamSlots {
            free: Mutex::new(count),
            released: Condvar::new(),
        }
    }

    /// Block until a slot is free. Only token-holding requests get this far,
    /// so waiting here costs nothing an outside process can exploit.
    fn acquire(&self) {
        let mut free = self
            .free
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while *free == 0 {
            free = self
                .released
                .wait(free)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        *free -= 1;
    }
}

/// Returns the slot on every exit path, panics included.
struct SlotGuard(Arc<StreamSlots>);

impl Drop for SlotGuard {
    fn drop(&mut self) {
        if let Ok(mut free) = self.0.free.lock() {
            *free += 1;
            self.0.released.notify_one();
        }
    }
}

/// Everything the accept loop needs to admit or reject a request without
/// touching the disk.
struct Gate {
    token: String,
    authority: String,
    base_dir: PathBuf,
}

impl Gate {
    fn reject(&self, request: Request, status: u16, reason: &str, allow: Option<&str>) {
        let mut response = Response::from_string(reason).with_status_code(status);
        if let Some(allow) = allow {
            response = response.with_header(
                Header::from_bytes(b"Allow".as_ref(), allow.as_bytes()).expect("static"),
            );
        }
        let _ = request.respond(response);
    }

    /// Validate a request; `None` means it has been answered.
    fn admit(&self, request: Request) -> Option<(Request, PathBuf, &'static str)> {
        // A page that rebinds its hostname to the loopback address sends
        // its own name as Host; only the bound address is ever legitimate.
        let host_ok = request
            .headers()
            .iter()
            .find(|header| header.field.equiv(&"Host"))
            .map_or(false, |header| {
                header
                    .value
                    .as_str()
                    .trim()
                    .eq_ignore_ascii_case(&self.authority)
            });
        if !host_ok {
            self.reject(request, 403, "forbidden", None);
            return None;
        }
        if *request.method() != Method::Get && *request.method() != Method::Head {
            self.reject(request, 405, "method not allowed", Some("GET, HEAD"));
            return None;
        }
        let url = request.url().to_string();
        let path = url.split('?').next().unwrap_or_default().to_string();
        let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
        // /media/<token>/<sha256>.<ext>
        if parts.len() != 3 || parts[0] != "media" || parts[1] != self.token {
            self.reject(request, 404, "not found", None);
            return None;
        }
        let Some((sha256, ext)) = parts[2].split_once('.') else {
            self.reject(request, 404, "bad path", None);
            return None;
        };
        if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            self.reject(request, 404, "bad path", None);
            return None;
        }
        let Some(mime) = content_type(ext) else {
            self.reject(request, 404, "unsupported type", None);
            return None;
        };
        match resolve_beneath(&self.base_dir, &VIDEO_BLOB.replace("{sha256}", sha256)) {
            Ok(blob) => Some((request, blob, mime)),
            Err(_) => {
                self.reject(request, 404, "not found", None);
                None
            }
        }
    }
}

/// Stream one admitted request.
fn serve(request: Request, blob: PathBuf, mime: &'static str) {
    let Ok(file) = File::open(&blob) else {
        let _ = request.respond(Response::from_string("not found").with_status_code(404));
        return;
    };
    let size = match file.metadata() {
        Ok(metadata) => metadata.len(),
        Err(_) => {
            let _ = request.respond(Response::from_string("unreadable").with_status_code(500));
            return;
        }
    };

    let range_header = request
        .headers()
        .iter()
        .find(|header| header.field.equiv(&"Range"))
        .map(|header| header.value.as_str().to_string());
    let range = parse_range(range_header.as_deref(), size);
    let mut file = file;
    // HEAD requests get the same response; tiny_http strips the body itself.
    let (code, extra_headers, body, body_len) = match range {
        Range::Full => (
            200_u16,
            Vec::new(),
            Box::new(file) as Box<dyn Read + Send>,
            size,
        ),
        Range::Slice(start, end) if start < size => {
            let end = end.unwrap_or(size - 1);
            let _ = file.seek(SeekFrom::Start(start));
            let length = end - start + 1;
            let content_range = format!("bytes {start}-{end}/{size}");
            let extra_headers = vec![
                Header::from_bytes(b"Content-Range".as_ref(), content_range.as_bytes())
                    .expect("static header"),
            ];
            (
                206_u16,
                extra_headers,
                Box::new(file.take(length)) as Box<dyn Read + Send>,
                length,
            )
        }
        // An unsatisfiable range is a 416 carrying the current size.
        Range::Slice(..) | Range::Unsatisfiable => {
            let extra_headers = vec![
                Header::from_bytes(
                    b"Content-Range".as_ref(),
                    format!("bytes */{size}").as_bytes(),
                )
                .expect("static header"),
            ];
            (
                416_u16,
                extra_headers,
                Box::new(std::io::empty()) as Box<dyn Read + Send>,
                0,
            )
        }
    };

    let mut headers = extra_headers;
    headers.push(
        Header::from_bytes(b"Accept-Ranges".as_ref(), b"bytes".as_ref()).expect("static header"),
    );
    headers.push(
        Header::from_bytes(b"Content-Type".as_ref(), mime.as_bytes()).expect("static header"),
    );
    headers.push(
        Header::from_bytes(b"Cache-Control".as_ref(), b"no-store".as_ref()).expect("static header"),
    );
    headers.push(
        Header::from_bytes(b"X-Content-Type-Options".as_ref(), b"nosniff".as_ref())
            .expect("static header"),
    );

    let response = Response::new(
        tiny_http::StatusCode(code),
        headers,
        body,
        Some(body_len as usize),
        None,
    );
    let _ = request.respond(response);
}

/// Start (or report the already-running) server. The token is generated once
/// per launch; the URL is returned for the player to build media URLs from.
pub fn start(base_dir: PathBuf, state: &MediaState) -> Result<String, String> {
    let existing = state
        .base_url
        .lock()
        .map_err(|error| error.to_string())?
        .clone();
    if let Some(url) = existing {
        return Ok(url);
    }

    let token = generate_token().map_err(|error| error.to_string())?;
    let server = Server::http("127.0.0.1:0").map_err(|error| error.to_string())?;
    let addr = server
        .server_addr()
        .to_ip()
        .ok_or_else(|| "no ip listener".to_string())?;
    let gate = Arc::new(Gate {
        authority: addr.to_string(),
        token: token.clone(),
        base_dir,
    });
    let slots = Arc::new(StreamSlots::new(MAX_CONCURRENT_STREAMS));
    let prefix = format!("/media/{token}/");

    // The accept loop only validates. Every admitted stream runs on its own
    // thread so a player that stops reading one connection never delays the
    // next request; the slot count bounds the threads.
    thread::spawn(move || {
        for request in server.incoming_requests() {
            let Some((request, blob, mime)) = gate.admit(request) else {
                continue;
            };
            slots.acquire();
            let guard = SlotGuard(Arc::clone(&slots));
            let _ = thread::Builder::new()
                .name("hamesh-media".into())
                .spawn(move || {
                    let _guard = guard;
                    serve(request, blob, mime);
                });
        }
    });

    let url = format!("http://{addr}{prefix}");
    let mut guard = state.base_url.lock().map_err(|error| error.to_string())?;
    *guard = Some(url.clone());
    Ok(url)
}

fn generate_token() -> Result<String, getrandom::Error> {
    // 128 bits from the OS CSPRNG, hex-encoded: unguessable by another
    // process on the machine, and never derived from the clock.
    let mut seed = [0u8; 16];
    getrandom::fill(&mut seed)?;
    Ok(seed.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::net::TcpStream;
    use std::time::{Duration, Instant};

    fn temp_base() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hamesh-media-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(dir.join("books")).expect("create base");
        dir
    }

    /// Write a blob the way the app stores one: `books/<sha256>.video`.
    fn write_book(base: &PathBuf, sha: &str, bytes: &[u8]) {
        let path = base.join("books").join(format!("{sha}.video"));
        let mut file = File::create(path).expect("create book");
        file.write_all(bytes).expect("write book");
    }

    fn start_server(base: &PathBuf) -> (MediaState, String, String) {
        let state = MediaState {
            base_url: Mutex::new(None),
        };
        let base_url = start(base.clone(), &state).expect("start");
        let token = base_url
            .split_once("/media/")
            .expect("token in url")
            .1
            .split('/')
            .next()
            .expect("token segment")
            .to_string();
        (state, base_url, token)
    }

    /// Send a raw request and read the whole response. `host` overrides the
    /// Host header (the bound address when None).
    fn request(
        base_url: &str,
        target: &str,
        extra: &str,
        host: Option<&str>,
    ) -> (u16, Vec<u8>, String) {
        let addr = base_url.trim_start_matches("http://").to_string();
        let bound = addr.split('/').next().expect("host").to_string();
        let mut stream = TcpStream::connect(&bound).expect("connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        let request = format!(
            "GET {target} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n{extra}\r\n",
            host.unwrap_or(&bound)
        );
        stream.write_all(request.as_bytes()).expect("write");
        let mut buffer = Vec::new();
        stream.read_to_end(&mut buffer).expect("read");
        parse_response(&buffer)
    }

    fn parse_response(buffer: &[u8]) -> (u16, Vec<u8>, String) {
        let text_start = buffer
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("header end");
        let head = String::from_utf8_lossy(&buffer[..text_start]).to_string();
        let status: u16 = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse().ok())
            .expect("status line");
        (status, buffer[text_start + 4..].to_vec(), head)
    }

    #[test]
    fn serves_full_and_ranged_requests_behind_the_token() {
        let base = temp_base();
        let sha = "a".repeat(64);
        write_book(&base, &sha, b"0123456789abcdef");
        let (_state, base_url, token) = start_server(&base);

        // Full body with Accept-Ranges and the hardening headers.
        let (status, body, head) =
            request(&base_url, &format!("/media/{token}/{sha}.mp4"), "", None);
        assert_eq!(status, 200);
        assert_eq!(body, b"0123456789abcdef");
        let head_lower = head.to_ascii_lowercase();
        assert!(head_lower.contains("accept-ranges: bytes"), "{head}");
        assert!(head_lower.contains("content-type: video/mp4"), "{head}");
        assert!(
            head_lower.contains("x-content-type-options: nosniff"),
            "{head}"
        );
        assert!(head_lower.contains("cache-control: no-store"), "{head}");

        // A byte range.
        let (status, body, head) = request(
            &base_url,
            &format!("/media/{token}/{sha}.mp4"),
            "Range: bytes=2-5\r\n",
            None,
        );
        assert_eq!(status, 206);
        assert_eq!(body, b"2345");
        assert!(
            head.to_ascii_lowercase()
                .contains("content-range: bytes 2-5/16"),
            "{head}"
        );

        // Open-ended and suffix ranges.
        let (status, body, _) = request(
            &base_url,
            &format!("/media/{token}/{sha}.mp4"),
            "Range: bytes=10-\r\n",
            None,
        );
        assert_eq!(status, 206);
        assert_eq!(body, b"abcdef");

        let (status, body, _) = request(
            &base_url,
            &format!("/media/{token}/{sha}.mp4"),
            "Range: bytes=-4\r\n",
            None,
        );
        assert_eq!(status, 206);
        assert_eq!(body, b"cdef");

        // Every served container resolves to the same blob.
        let (status, _, head) = request(&base_url, &format!("/media/{token}/{sha}.mkv"), "", None);
        assert_eq!(status, 200);
        assert!(
            head.to_ascii_lowercase()
                .contains("content-type: video/x-matroska"),
            "{head}"
        );
    }

    #[test]
    fn answers_unsatisfiable_ranges_with_416() {
        let base = temp_base();
        let sha = "b".repeat(64);
        write_book(&base, &sha, b"0123456789abcdef");
        let (_state, base_url, token) = start_server(&base);
        let target = format!("/media/{token}/{sha}.mp4");

        // End before start used to underflow the length.
        for range in ["bytes=10-5", "bytes=99-", "bytes=-0"] {
            let (status, body, head) =
                request(&base_url, &target, &format!("Range: {range}\r\n"), None);
            assert_eq!(status, 416, "{range}");
            assert!(body.is_empty(), "{range}");
            assert!(
                head.to_ascii_lowercase().contains("bytes */16"),
                "{range}: {head}"
            );
        }
    }

    #[test]
    fn rejects_foreign_hosts_and_wrong_methods() {
        let base = temp_base();
        let sha = "c".repeat(64);
        write_book(&base, &sha, b"data");
        let (_state, base_url, token) = start_server(&base);
        let target = format!("/media/{token}/{sha}.mp4");

        // A rebound name never matches the bound authority.
        let (status, _, _) = request(&base_url, &target, "", Some("evil.example:8787"));
        assert_eq!(status, 403);
        let (status, _, _) = request(&base_url, &target, "", Some(""));
        assert_eq!(status, 403);
        // The host is compared case-insensitively but never loosely.
        let bound = base_url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .expect("host");
        let (status, _, _) = request(&base_url, &target, "", Some(&bound.to_ascii_uppercase()));
        assert_eq!(status, 200);

        let mut stream = TcpStream::connect(bound).expect("connect");
        let line = format!(
            "POST {target} HTTP/1.1\r\nHost: {bound}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(line.as_bytes()).expect("write");
        let mut buffer = Vec::new();
        stream.read_to_end(&mut buffer).expect("read");
        let (status, _, head) = parse_response(&buffer);
        assert_eq!(status, 405);
        assert!(
            head.to_ascii_lowercase().contains("allow: get, head"),
            "{head}"
        );
    }

    #[test]
    fn a_stalled_reader_does_not_block_the_next_request() {
        let base = temp_base();
        let sha = "d".repeat(64);
        // Larger than the socket buffers, so the first reader can stall it.
        write_book(&base, &sha, &vec![7u8; 4 * 1024 * 1024]);
        let (_state, base_url, token) = start_server(&base);
        let target = format!("/media/{token}/{sha}.mp4");
        let bound = base_url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .expect("host")
            .to_string();

        let mut stalled = TcpStream::connect(&bound).expect("connect");
        stalled
            .write_all(
                format!("GET {target} HTTP/1.1\r\nHost: {bound}\r\nRange: bytes=0-\r\n\r\n")
                    .as_bytes(),
            )
            .expect("write");
        // Give the stalled stream time to fill the socket buffers.
        std::thread::sleep(Duration::from_millis(200));

        // The next request is served while the first one is still open.
        let started = Instant::now();
        let (status, body, _) = request(&base_url, &target, "Range: bytes=0-3\r\n", None);
        assert_eq!(status, 206);
        assert_eq!(body, vec![7u8; 4]);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "blocked behind the stalled reader for {:?}",
            started.elapsed()
        );
        drop(stalled);
    }

    #[test]
    fn rejects_wrong_tokens_unsupported_types_and_missing_files() {
        let base = temp_base();
        let sha = "e".repeat(64);
        write_book(&base, &sha, b"data");
        let (_state, base_url, token) = start_server(&base);

        let (status, _, _) = request(&base_url, &format!("/media/wrongtoken/{sha}.mp4"), "", None);
        assert_eq!(status, 404);

        let (status, _, _) = request(&base_url, &format!("/media/{token}/{sha}.epub"), "", None);
        assert_eq!(status, 404);

        let missing = "f".repeat(64);
        let (status, _, _) = request(
            &base_url,
            &format!("/media/{token}/{missing}.mp4"),
            "",
            None,
        );
        assert_eq!(status, 404);

        // Not hash-shaped: rejected before touching the filesystem.
        let (status, _, _) = request(
            &base_url,
            &format!("/media/{token}/../books/{sha}.mp4"),
            "",
            None,
        );
        assert_eq!(status, 404);
    }

    #[test]
    fn tokens_come_from_the_os_and_never_repeat() {
        let one = generate_token().expect("token");
        let two = generate_token().expect("token");
        assert_eq!(one.len(), 32);
        assert!(
            one.bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        );
        assert_ne!(one, two);
    }

    #[test]
    fn start_is_idempotent_and_extension_map_is_exact() {
        let base = temp_base();
        let state = MediaState {
            base_url: Mutex::new(None),
        };
        let first = start(base.clone(), &state).expect("start");
        let second = start(base.clone(), &state).expect("start again");
        assert_eq!(first, second);

        assert_eq!(content_type("mp4"), Some("video/mp4"));
        assert_eq!(content_type("m4v"), Some("video/mp4"));
        assert_eq!(content_type("mov"), Some("video/quicktime"));
        assert_eq!(content_type("mkv"), Some("video/x-matroska"));
        assert_eq!(content_type("webm"), Some("video/webm"));
        assert_eq!(content_type("epub"), None);
        assert_eq!(content_type("mp3"), None);
        assert_eq!(content_type("video"), None);
    }
}
