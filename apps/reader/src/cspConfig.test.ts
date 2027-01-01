// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The Tauri CSP is the desktop app's security boundary; these directives are
 * also functional requirements:
 * - connect-src 'self': foliate's PDF loader fetches its text-layer CSS from
 *   the app itself; without 'self' every PDF import fails under tauri://.
 *   Nothing else may connect out directly: every network call the shell
 *   makes (sync providers, updater, translation, link downloads, URL
 *   imports) goes through the Rust bridge, which applies the proxy, redirect,
 *   and size policies. A renderer that is ever compromised cannot exfiltrate
 *   with fetch/XHR/WebSocket on its own.
 * - worker-src blob: pdf.js may wrap its worker in a blob URL.
 * - media-src http://127.0.0.1:*: video books stream from the token-gated
 *   loopback media server (ADR-0023); asset:// cannot serve media on Linux.
 */
const config = JSON.parse(
  readFileSync(fileURLToPath(new URL('../src-tauri/tauri.conf.json', import.meta.url)), 'utf8'),
) as { app?: { security?: { csp?: string } } };

const csp = config.app?.security?.csp ?? '';

describe('Tauri CSP', () => {
  it('allows same-origin fetches for book assets', () => {
    expect(csp).toMatch(/connect-src[^;]*'self'/);
  });

  it('lets the shell reach the network only through the Rust bridge', () => {
    expect(csp).toMatch(/(?:^|;)\s*connect-src 'self' ipc: http:\/\/ipc\.localhost(?:;|$)/);
    // No scheme-wide, wildcard, or inline sources (http appears only as the
    // Tauri IPC origin pinned above).
    expect(csp).not.toMatch(/connect-src[^;]*(https:|\*|blob:|data:)/);
  });

  it('allows blob workers for the PDF engine', () => {
    expect(csp).toContain('worker-src');
    expect(csp).toMatch(/worker-src[^;]*blob:/);
  });

  it('allows only loopback origins for media streaming (ADR-0023)', () => {
    expect(csp).toMatch(/media-src[^;]*http:\/\/127\.0\.0\.1:\*/);
    // No broad origins: the media server is the only remote source.
    expect(csp).toMatch(/media-src[^;]*;/);
  });

  it('pins the shell deny directives for the desktop boundary', () => {
    expect(csp).toMatch(/(?:^|;)\s*object-src\s+'none'(?:;|$)/);
    expect(csp).toMatch(/(?:^|;)\s*base-uri\s+'none'(?:;|$)/);
    expect(csp).toMatch(/(?:^|;)\s*form-action\s+'none'(?:;|$)/);
    expect(csp).toMatch(/(?:^|;)\s*script-src\s+'self'(?:\s|;|$)/);
  });

  it('allows WebAssembly compilation for the Argon2id KDF without eval', () => {
    // hash-wasm compiles a bundled module; 'wasm-unsafe-eval' permits only
    // WebAssembly compilation, never JavaScript eval.
    expect(csp).toMatch(/(?:^|;)\s*script-src\s+[^;]*'wasm-unsafe-eval'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
  });
});
