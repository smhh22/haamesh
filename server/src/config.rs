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
        }
    }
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
        Ok(config)
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("hamesh.db")
    }

    pub fn blobs_dir(&self) -> PathBuf {
        self.data_dir.join("blobs")
    }
}
