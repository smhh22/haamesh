//! Optional self-hosted sync server for Hāmesh (ADR-0031).
//!
//! The library exposes the service layer, HTTP transport, configuration, and
//! storage helpers so integration tests can drive the server over real
//! loopback HTTP without going through the CLI binary.

pub mod config;
pub mod db;
pub mod http;
pub mod service;
pub mod util;
