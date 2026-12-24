# Third-party notices

Hāmesh is MIT-licensed. The following third-party assets are distributed with
the application and remain under their own licenses.

## Fonts

- **Vazirmatn** — SIL Open Font License 1.1.
  <https://github.com/rastikerdar/vazirmatn>

Vazirmatn is installed from the `@fontsource` package. The full license text
ships with the package; keep it with any redistributed build.

Noto Naskh Arabic is not bundled. XB Niloofar is not bundled either; it is only
available through user font import, and only if the user has a valid license for
it.

## Planned dependencies

- **foliate-js** — MIT. Will be pinned and wrapped by `packages/engine`.

## Server binary (`hamesh-server`)

The optional self-hosted server is built from crates under their own licenses:

- **hyper**, **tokio**, **hyper-util**, **http-body-util**, **bytes**,
  **tokio-util**, **rusqlite** — MIT. SQLite itself is public domain.
- **futures-util**, **argon2**, **sha2**, **serde**, **serde_json**, **base64**,
  **getrandom** — MIT or Apache-2.0.

License texts travel with each crate; include them with any source or binary
redistribution of `server/`.

## Client cryptography

- **hash-wasm** 4.13.0 — MIT. WebAssembly Argon2id used for the server
  provider's library-passphrase key derivation. Shipped inside the app bundle.
