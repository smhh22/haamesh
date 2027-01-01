# hamesh-server

Optional self-hosted sync server for Hāmesh. Single Rust binary, SQLite, and a
blob directory; MIT. Hāmesh never hosts an instance — you run it on hardware
you control. When the app syncs to it, everything stored on the server
(indexes, metadata, covers, and book files) is encrypted client-side with your
library key, which the server never receives.

This is not required for Hāmesh. Local folder, WebDAV, S3-compatible, SFTP and
Dropbox providers keep working without it.

## Run without Docker

```sh
cargo build --release --locked
./target/release/hamesh-server serve
```

On first run (no accounts yet) the server prints a one-time setup code and
serves a loopback-only setup page at `http://127.0.0.1:8787/setup`. Open it on
the same machine and create the first account, or run:

```sh
./target/release/hamesh-server admin setup --username admin
```

Then create a one-time invite code for each person/device account:

```sh
./target/release/hamesh-server invite create --username alice
```

Give the user the server URL and the invite code; they redeem it in the app's
server sync setup and choose a username and password.

## Run with Docker Compose

```sh
docker compose up -d --build
docker compose logs hamesh-server      # setup code (first run)
docker compose exec hamesh-server hamesh-server admin setup --username admin
docker compose exec hamesh-server hamesh-server invite create --username alice
```

The container only publishes `127.0.0.1:8787`. Because Docker port forwarding
does not appear as a loopback peer inside the container, the first-run setup
page is not reachable through Docker — use the `admin setup` command above or
run the binary directly.

### TLS

Clients refuse plain `http://` server URLs except loopback. Put a reverse
proxy with automatic TLS in front, for example Caddy:

```caddy
sync.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Only the proxy should be reachable from the network; keep `127.0.0.1:8787`
bound to loopback. The server itself does not terminate TLS.

## Configuration

| Environment variable         | Default          | Meaning                                   |
| ---------------------------- | ---------------- | ----------------------------------------- |
| `HAMESH_DATA_DIR`            | `./data`         | SQLite database and blob directory        |
| `HAMESH_LISTEN`              | `127.0.0.1:8787` | Listen address (set in Docker)            |
| `HAMESH_MAX_OBJECT_BYTES`    | `536870912`      | Max single object/upload size (512 MiB)   |
| `HAMESH_DEFAULT_QUOTA_BYTES` | `10737418240`    | Per-account quota (10 GiB; `0` unlimited) |
| `HAMESH_WORKERS`             | `8`              | Tokio worker threads                      |
| `HAMESH_PAIRING_TTL_SECS`    | `600`            | Device pairing session lifetime           |
| `HAMESH_CORS_ORIGINS`        | _(unset)_        | Browser origins allowed to call the API   |

Every command also accepts `--data-dir DIR`.

## Browser clients (the web build)

The desktop and Android apps reach the server through their own HTTP bridge
and need nothing extra. The web build of the app runs in a browser, which
applies the same-origin policy, so a server that should serve it lists the
exact origins the web app is installed from:

```sh
HAMESH_CORS_ORIGINS=https://reader.example.com,http://localhost:5173
```

- Only those origins receive CORS headers. The server never echoes an
  arbitrary origin, never allows cookies (`Access-Control-Allow-Credentials`
  is not set), and every request still needs the device bearer token.
- `HAMESH_CORS_ORIGINS=*` answers any origin. Nothing is granted that a page
  does not already hold a token for, but any website's scripts could then try
  to use a token they obtained some other way; prefer exact origins.
- Serve the web app over HTTPS: the device token and the library key live in
  that origin's browser storage.

## Admin commands

```sh
hamesh-server invite create [--username NAME] [--ttl-hours N]
hamesh-server invite list
hamesh-server invite revoke <id>
hamesh-server user list
hamesh-server user disable <username>
hamesh-server user enable <username>
hamesh-server user passwd <username>
hamesh-server device list <username>
hamesh-server device revoke <username> <device-id|all>
hamesh-server status
```

Admin commands need filesystem access to the data directory; there is no
remote admin API in this version. `user passwd` resets the account login
password and revokes all device tokens, but it does **not** touch the library
key bundle — the encrypted library still requires the library passphrase or
recovery key, which the server operator never has.

## Accounts, devices, and encryption

- Invite-only local accounts. Usernames are 3–32 lowercase letters, digits,
  `.`, `_`, `-`. Passwords are hashed with Argon2id.
- Each login creates a device with its own bearer token. Tokens are stored
  only as SHA-256 hashes and can be revoked per device by the user or the
  admin CLI. Changing or resetting the account password revokes other devices.
- Each account has one library namespace. The app encrypts every object with a
  random library key before upload; the key is wrapped with the library
  passphrase (Argon2id + AES-256-GCM) and stored as an opaque key bundle on
  the server. The server never sees the passphrase or plaintext.
- Additional devices can unlock with the library passphrase, or pair from an
  unlocked device through a one-time link (server relays public keys and an
  encrypted key transfer; approval with a short verification code happens on
  the unlocked device).
- The server can see usernames, device names, object paths/counts/sizes,
  timestamps, wrapped key bundles, and pairing metadata. It cannot read
  titles, notes, progress, or book bytes.

## Operations

- **Backup**: stop the server (or use SQLite's online backup) and copy the
  whole data directory — `hamesh.db` (plus `-wal`/`-shm`) and `blobs/`.
- **Upgrade**: stop, replace the binary, start. Schema migrations are additive
  and run on startup.
- **Run one instance per data directory.** Do not point two servers at the
  same data directory.
- **Resource limits**: upload/download bodies are streamed; memory stays
  bounded by one streaming chunk. Put timeouts/body limits in the reverse
  proxy as well.
- **Logs**: startup messages and setup code (first run only), internal errors,
  and admin actions. Tokens, invite and pairing codes, passwords, key bundles,
  and object bodies are never logged.

Protocol version 1.
