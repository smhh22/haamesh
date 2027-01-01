//! Configuration from environment variables and CLI overrides.

use std::path::PathBuf;

pub const DEFAULT_LISTEN: &str = "127.0.0.1:8787";
pub const DEFAULT_DATA_DIR: &str = "./data";
pub const DEFAULT_MAX_OBJECT_BYTES: u64 = 512 * 1024 * 1024;
pub const DEFAULT_QUOTA_BYTES: u64 = 10 * 1024 * 1024 * 1024;
pub const DEFAULT_WORKERS: usize = 8;
pub const DEFAULT_PAIRING_TTL_SECS: u64 = 600;

#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
    pub listen: String,
    pub max_object_bytes: u64,
    pub default_quota_bytes: u64,
    pub workers: usize,
    pub pairing_ttl_secs: u64,
    /// Exact browser origins allowed to call the API cross-origin, for the
    /// web build of the app. Empty means no CORS: browsers cannot read the
    /// API, which is the default.
    pub cors_origins: Vec<String>,
    /// `HAMESH_CORS_ORIGINS=*`: answer any origin. See the README.
    pub cors_allow_any: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            data_dir: PathBuf::from(DEFAULT_DATA_DIR),
            listen: DEFAULT_LISTEN.to_string(),
            max_object_bytes: DEFAULT_MAX_OBJECT_BYTES,
            default_quota_bytes: DEFAULT_QUOTA_BYTES,
            workers: DEFAULT_WORKERS,
            pairing_ttl_secs: DEFAULT_PAIRING_TTL_SECS,
            cors_origins: Vec::new(),
            cors_allow_any: false,
        }
    }
}

/// Parse `HAMESH_CORS_ORIGINS`: comma-separated origins, or a single `*`.
/// An origin is `scheme://host[:port]` with nothing after it.
fn parse_cors_origins(raw: &str) -> Result<(Vec<String>, bool), String> {
    let mut origins = Vec::new();
    let mut allow_any = false;
    for part in raw.split(',') {
        let value = part.trim();
        if value.is_empty() {
            continue;
        }
        if value == "*" {
            allow_any = true;
            continue;
        }
        origins.push(normalize_origin(value)?);
    }
    Ok((origins, allow_any))
}

/// Lowercase the host: browsers send origins in that form and compare them
/// byte-for-byte, so a configured `EXAMPLE.com` must match `example.com`.
fn normalize_origin(value: &str) -> Result<String, String> {
    let invalid =
        || format!("HAMESH_CORS_ORIGINS: {value:?} is not an origin (scheme://host[:port])");
    let (scheme, rest) = value.split_once("://").ok_or_else(invalid)?;
    if scheme != "http" && scheme != "https" {
        return Err(invalid());
    }
    if rest.is_empty()
        || rest
            .chars()
            .any(|c| matches!(c, '/' | '?' | '#' | '@' | '\\'))
    {
        return Err(invalid());
    }
    Ok(format!("{scheme}://{}", rest.to_ascii_lowercase()))
}

fn env_u64(name: &str) -> Result<Option<u64>, String> {
    match std::env::var(name) {
        Ok(raw) if !raw.trim().is_empty() => raw
            .trim()
            .parse::<u64>()
            .map(Some)
            .map_err(|_| format!("{name} must be an unsigned integer")),
        _ => Ok(None),
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let mut config = Config::default();
        if let Ok(value) = std::env::var("HAMESH_DATA_DIR") {
            if !value.trim().is_empty() {
                config.data_dir = PathBuf::from(value);
            }
        }
        if let Ok(value) = std::env::var("HAMESH_LISTEN") {
            if !value.trim().is_empty() {
                config.listen = value.trim().to_string();
            }
        }
        if let Some(value) = env_u64("HAMESH_MAX_OBJECT_BYTES")? {
            if value == 0 {
                return Err("HAMESH_MAX_OBJECT_BYTES must be greater than zero".into());
            }
            config.max_object_bytes = value;
        }
        if let Some(value) = env_u64("HAMESH_DEFAULT_QUOTA_BYTES")? {
            config.default_quota_bytes = value;
        }
        if let Some(value) = env_u64("HAMESH_WORKERS")? {
            config.workers = (value as usize).clamp(1, 64);
        }
        if let Some(value) = env_u64("HAMESH_PAIRING_TTL_SECS")? {
            config.pairing_ttl_secs = value.clamp(60, 3600);
        }
        if let Ok(raw) = std::env::var("HAMESH_CORS_ORIGINS") {
            let (origins, allow_any) = parse_cors_origins(&raw)?;
            config.cors_origins = origins;
            config.cors_allow_any = allow_any;
        }
        Ok(config)
    }

    /// The `Access-Control-Allow-Origin` value for a request origin, or None
    /// when that origin is not allowed. The request origin is echoed only
    /// when it is itself a well-formed origin.
    pub fn cors_origin_for(&self, origin: &str) -> Option<String> {
        let normalized = normalize_origin(origin).ok()?;
        if self.cors_allow_any {
            return Some(normalized);
        }
        self.cors_origins
            .iter()
            .any(|allowed| *allowed == normalized)
            .then_some(normalized)
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("hamesh.db")
    }

    pub fn blobs_dir(&self) -> PathBuf {
        self.data_dir.join("blobs")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cors_origins_are_exact_normalized_origins() {
        let (origins, any) =
            parse_cors_origins("https://Reader.Example.com, http://localhost:5173,,").unwrap();
        assert_eq!(
            origins,
            vec![
                "https://reader.example.com".to_string(),
                "http://localhost:5173".to_string()
            ]
        );
        assert!(!any);
        let (origins, any) = parse_cors_origins(" * ").unwrap();
        assert!(origins.is_empty());
        assert!(any);
    }

    #[test]
    fn cors_origins_reject_anything_that_is_not_an_origin() {
        for bad in [
            "example.com",
            "ftp://example.com",
            "https://example.com/",
            "https://example.com/app",
            "https://example.com?x=1",
            "https://user:pass@example.com",
            "https://example.com#frag",
        ] {
            assert!(parse_cors_origins(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn cors_matching_is_exact_unless_wildcard() {
        let mut config = Config::default();
        config.cors_origins = parse_cors_origins("https://reader.example.com").unwrap().0;
        assert_eq!(
            config
                .cors_origin_for("https://reader.example.com")
                .as_deref(),
            Some("https://reader.example.com")
        );
        assert_eq!(
            config
                .cors_origin_for("https://READER.example.com")
                .as_deref(),
            Some("https://reader.example.com")
        );
        for denied in [
            "https://evil.example.com",
            "https://reader.example.com.evil.com",
            "https://reader.example.com:8443",
            "null",
            "",
        ] {
            assert!(config.cors_origin_for(denied).is_none(), "{denied}");
        }
        config.cors_allow_any = true;
        assert_eq!(
            config
                .cors_origin_for("https://anything.example")
                .as_deref(),
            Some("https://anything.example")
        );
        // Even the wildcard never echoes an opaque or malformed origin.
        assert!(config.cors_origin_for("null").is_none());
        assert!(config.cors_origin_for("https://x.example/path").is_none());
    }
}
