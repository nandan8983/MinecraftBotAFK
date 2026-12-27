# Optional Per-Session SOCKS5 Proxy Guide (Java Bots Only)

## Overview

This project supports routing an **individual Java Edition bot session** through a backend-configured **SOCKS5 proxy** using Mineflayer's custom `connect` callback (`socks` library).

- **Per-session isolation:** Only the specific Java bot session where you check **"Use backend SOCKS5 proxy"** routes through the proxy. All other bots, your browser, Windows applications, and normal internet traffic continue using your direct connection.
- **No system routing changes:** This does **not** touch Windows routing tables, firewall rules, or the WireGuard subsystem in `src/vpn/`.
- **Backend-only credentials:** Proxy host, port, username, and password are read exclusively from `.env` on the Node.js backend and are never sent to the browser, Socket.IO clients, API responses, or logs.

---

## 1. Configure a Legitimate SOCKS5 Proxy in `.env`

Obtain SOCKS5 credentials from a legitimate proxy provider or your own SSH/VPS SOCKS5 server (for example, an authorized private server running `dante-server` or `ssh -D`), then add the following to `.env` (which is excluded by `.gitignore`):

```env
SOCKS5_PROXY_HOST=proxy.your-provider.example
SOCKS5_PROXY_PORT=1080
SOCKS5_PROXY_USERNAME=your_proxy_username
SOCKS5_PROXY_PASSWORD=your_proxy_password
SOCKS5_PROXY_TIMEOUT_MS=10000
```

- Leave `SOCKS5_PROXY_USERNAME` and `SOCKS5_PROXY_PASSWORD` empty if your SOCKS5 server does not require authentication.
- Leave `SOCKS5_PROXY_HOST` empty to disable SOCKS5 proxy support completely.
- Restart `node server.js` after editing `.env`.

---

## 2. Using the Proxy for One Bot Session

1. Open `http://localhost:3000` in your browser.
2. Select **Java Edition** (SOCKS5 proxy is only supported for Java bots; Bedrock uses UDP/RakNet).
3. Enter the server host, port, and username.
4. Check **"Use backend SOCKS5 proxy (this Java bot session only)"** and click **Connect Bot**.
5. In the Status panel, **Route** will display `SOCKS5` for that bot, while any other browser tab/session without the box checked will display `Direct` and connect directly without using the proxy.

---

## 3. Running Tests

Run the full test suite (both WireGuard VPN tests and SOCKS5 proxy isolation tests):

```bash
npm test
```

What `tests/proxy.test.js` verifies:
- Direct Java bot connections do not set `options.connect` when proxy is disabled.
- Proxied Java bot sessions use the SOCKS5 `connect` callback and destroy the proxy socket on disconnect.
- Proxy credentials (`username`, `password`, `host`) are redacted from errors and never appear in `status`, `logs`, or `getSnapshot()`.
- Other sessions never inherit another session's proxy setting.
- Bedrock + proxy and unconfigured backend proxy requests fail cleanly with explicit error messages.

---

## 4. Running the Backend SOCKS5 Connectivity Diagnostic

Once you configure a real external SOCKS5 provider in `.env`, you can verify reachability and compare your direct IP vs. proxied IP without connecting to any Minecraft server.

- The diagnostic connects **exclusively** to `api.ipify.org:443` with TLS certificate verification enabled.
- It never accepts user-supplied destination hosts/ports, never modifies Windows routing tables, and never returns credentials, proxy host/port, or raw exception messages.

### Option A: Backend CLI Command (Recommended)
```powershell
node scripts/test-socks5.js
```

### Option B: Authenticated Local-Only API (`POST /api/proxy/test`)
Requires `VPN_ADMIN_PASSWORD` (or `VPN_ADMIN_HASH`) in `.env`, a loopback (`127.0.0.1` / `::1`) caller, a valid `vpn_sid` cookie from `POST /api/vpn/login`, and the matching `X-CSRF-Token` header:

```powershell
# 1. Authenticate and capture cookie + CSRF token
# 2. POST http://127.0.0.1:3000/api/proxy/test with Cookie and X-CSRF-Token
```

Expected sanitized JSON response:
```json
{
  "ok": true,
  "proxyReachable": true,
  "proxyPublicIp": "203.0.113.55",
  "directPublicIp": "198.51.100.10",
  "ipsDiffer": true,
  "durationMs": 412
}
```
