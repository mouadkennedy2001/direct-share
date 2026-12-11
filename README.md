# Direct Share

AirDrop-style P2P file sharing for the web and desktop.

- **Nearby (LAN / offline):** devices on the same network discover each other and transfer files directly.
- **Online (HTTPS):** host it and share a link/room code. The server only relays WebRTC signaling; files never pass through it.
- **Desktop app (Rust / Tauri):** runs the local LAN server automatically for offline sharing.

## How it works

- Files transfer **peer-to-peer** over WebRTC `RTCDataChannel`.
- The server is used only for signaling (SDP/ICE) and nearby presence.
- Optional extra **AES-256-GCM** encryption (shared room key derived with PBKDF2).
- No file storage on the server.

## Web app

### Requirements
- Node.js 18+

### Run (LAN / offline)

```bash
npm install
npm start
```

Open the printed local/LAN URL on both devices (same Wi‑Fi). Use the **Nearby** tab to see devices and send files.

### Run (Online / HTTPS)

For production, run the app behind HTTPS (required for reliable cross-network WebRTC usage and secure contexts):

```bash
npm install
npm start
```

Then put a reverse proxy in front (recommended):
- Caddy / Nginx / Traefik with TLS
- or a tunnel that provides HTTPS

You can also provide certs directly:

```bash
# PowerShell
$env:SSL_KEY="C:\path\key.pem"; $env:SSL_CERT="C:\path\cert.pem"; npm start
```

When `SSL_KEY` and `SSL_CERT` are set, the server starts in HTTPS mode.

## Desktop app (Rust / Tauri)

The desktop app is a Tauri v2 shell that starts the local Direct Share server for **offline LAN sharing** and opens the UI.

### Requirements
- Node.js 18+
- Rust toolchain (stable)
- Tauri CLI (`cargo install tauri-cli` or `cargo tauri` if already installed)
- Windows: WebView2 (usually already installed)

### Dev

```bash
npm install
cargo tauri dev
```

### Build

```bash
npm install
cargo tauri build
```

> Note: the Tauri bundle uses Node.js to run the local signaling server. Make sure Node.js is installed on the target machine for LAN mode.

## Modes

| Mode | Works without internet | How |
|---|---|---|
| Nearby (LAN) | Yes | Open the app on devices in the same network, they appear in Nearby |
| Link / Online | No (needs server reachable by both) | Create a room and share the link/code |

## Configuration

Copy `.env.example` to `.env` if needed.

- `PORT` (default 3000)
- `HOST` (default 0.0.0.0)
- `MAX_FILE_SIZE`
- `MAX_PEERS`
- `TURN_URL`, `TURN_USERNAME`, `TURN_PASSWORD` (recommended for online NAT traversal)
- `ALLOWED_ORIGINS` (comma-separated, recommended in production)
- `SSL_KEY`, `SSL_CERT` (enable HTTPS)

## Security notes

- WebRTC data channels are encrypted (DTLS). The app also supports an extra AES-256-GCM layer using a shared key.
- The signaling server sees room metadata/signaling messages, not file contents.
- Use HTTPS/WSS in production.
- For public online use, configure a TURN server for reliable connections across NATs.

## License

MIT
