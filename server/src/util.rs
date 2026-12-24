//! Shared validation, encoding, and time helpers for the Hāmesh server.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64url_decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text.as_bytes()).ok()
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0u8; N];
    getrandom::getrandom(&mut buf).map_err(|error| format!("system random failed: {error}"))?;
    Ok(buf)
}

pub fn random_b64url(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|error| format!("system random failed: {error}"))?;
    Ok(b64url_encode(&buf))
}

pub fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|error| format!("system random failed: {error}"))?;
    Ok(hex(&buf))
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Canonical username: trimmed and ASCII-lowercased, then validated.
/// 3–32 chars, starts with a letter/digit, then `[a-z0-9._-]`.
pub fn canonical_username(raw: &str) -> Option<String> {
    let canonical = raw.trim().to_ascii_lowercase();
    let bytes = canonical.as_bytes();
    if !(3..=32).contains(&bytes.len()) {
        return None;
    }
    let first = bytes[0];
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return None;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    Some(canonical)
}

pub fn valid_password(raw: &str) -> bool {
    let len = raw.as_bytes().len();
    (8..=1024).contains(&len)
}

pub fn valid_device_name(raw: &str) -> Option<String> {
    let name = raw.trim();
    let count = name.chars().count();
    if !(1..=64).contains(&count) {
        return None;
    }
    if name.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(name.to_string())
}

/// Object/prefix path segments: `[A-Za-z0-9._-]{1,128}`, none `.` or `..`,
/// 1–8 segments, total ≤ 1024 bytes. ASCII only; no percent-decoding.
pub fn valid_object_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 1024 {
        return false;
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.is_empty() || segments.len() > 8 {
        return false;
    }
    segments.iter().all(|segment| valid_segment(segment))
}

fn valid_segment(segment: &str) -> bool {
    if segment.is_empty() || segment.len() > 128 || segment == "." || segment == ".." {
        return false;
    }
    segment
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Listing prefixes may be empty, a path, or a path with trailing `/`.
pub fn valid_list_prefix(prefix: &str) -> bool {
    if prefix.is_empty() {
        return true;
    }
    let trimmed = prefix.strip_suffix('/').unwrap_or(prefix);
    if trimmed.is_empty() {
        return false;
    }
    valid_object_path(trimmed)
}

/// Pairing public key: base64url uncompressed P-256 point (65 bytes, 0x04).
pub fn parse_pairing_pubkey(text: &str) -> Option<String> {
    let bytes = b64url_decode(text)?;
    if bytes.len() == 65 && bytes[0] == 0x04 {
        Some(b64url_encode(&bytes))
    } else {
        None
    }
}

/// Format Unix milliseconds as an HTTP IMF-fixdate, e.g.
/// `Thu, 01 Jan 1970 00:00:00 GMT`.
pub fn http_date(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    // 1970-01-01 was a Thursday; index 0 = Sunday.
    let weekday = (days + 4).rem_euclid(7) as usize;
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    format!(
        "{}, {:02} {} {:04} {:02}:{:02}:{:02} GMT",
        WEEKDAYS[weekday],
        day,
        MONTHS[(month as usize - 1).min(11)],
        year,
        hour,
        minute,
        second
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if month <= 2 { year + 1 } else { year },
        month as u32,
        day as u32,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames_are_canonical_and_validated() {
        assert_eq!(canonical_username("  Alice "), Some("alice".into()));
        assert_eq!(canonical_username("a.b_c-1"), Some("a.b_c-1".into()));
        assert!(canonical_username("ab").is_none());
        assert!(canonical_username("-alice").is_none());
        assert!(canonical_username("alice smith").is_none());
        assert!(canonical_username("آلیس").is_none());
    }

    #[test]
    fn object_paths_reject_traversal_and_wildcards() {
        assert!(valid_object_path("Hamesh/index.json"));
        assert!(valid_object_path("Hamesh/books/abc/book.epub"));
        assert!(!valid_object_path("../etc/passwd"));
        assert!(!valid_object_path("Hamesh/../x"));
        assert!(!valid_object_path("Hamesh/./x"));
        assert!(!valid_object_path("/Hamesh/index.json"));
        assert!(!valid_object_path("Hamesh//index.json"));
        assert!(!valid_object_path("Hamesh/%2e%2e/x"));
        assert!(!valid_object_path("Hamesh/index.json "));
        assert!(!valid_object_path(("a/".repeat(8) + "b").as_str()));
        assert!(valid_list_prefix("Hamesh/"));
        assert!(valid_list_prefix(""));
        assert!(!valid_list_prefix("/"));
        assert!(!valid_list_prefix("Hamesh//"));
    }

    #[test]
    fn pairing_pubkeys_require_uncompressed_points() {
        let mut point = vec![4u8; 65];
        assert!(parse_pairing_pubkey(&b64url_encode(&point)).is_some());
        point[0] = 2;
        assert!(parse_pairing_pubkey(&b64url_encode(&point)).is_none());
        assert!(parse_pairing_pubkey(&b64url_encode(&point[..64])).is_none());
        assert!(parse_pairing_pubkey("not base64!").is_none());
    }

    #[test]
    fn http_date_formats_known_timestamps() {
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(http_date(784_111_777_000), "Sun, 06 Nov 1994 08:49:37 GMT");
    }
}
