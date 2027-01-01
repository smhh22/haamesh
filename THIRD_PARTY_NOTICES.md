# Third-party notices

Hāmesh is MIT-licensed. The following third-party assets are distributed with
the application and remain under their own licenses.

## Fonts

- **Vazirmatn** — SIL Open Font License 1.1.
  <https://github.com/rastikerdar/vazirmatn>

- **Noto Naskh Arabic** — SIL Open Font License 1.1.
  <https://fonts.google.com/noto/specimen/Noto+Naskh+Arabic>
- **Literata** — SIL Open Font License 1.1.
  <https://github.com/googlefonts/literata>

The three families ship in `apps/reader/public/fonts` with their license texts
(`OFL.txt` for Vazirmatn, `OFL-NotoNaskhArabic.txt`, `OFL-Literata.txt`); keep
those files with any redistributed build. No other font is bundled; XB Niloofar
is not distributed with Hāmesh.

## Reader engine

- **foliate-js** — MIT. Pinned as a submodule under `vendor/foliate-js` and
  wrapped by `packages/engine`; its vendored pdf.js build is Apache-2.0.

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
