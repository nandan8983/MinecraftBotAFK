# WireGuard VPN Integration Guide

## 1. Architecture & Web Browser Limitations

Web browsers cannot create OS-level VPN tunnels (`TUN` / `Wintun` interfaces), alter system routing tables, or configure system DNS resolvers.

To provide **real** WireGuard connectivity inside this Node.js + Express web application without simulating VPN state:
- The **frontend** (`public/vpn.js`, `public/index.html`) acts as an authenticated control panel.
- The **backend** (`src/vpn/wireguardManager.js`) controls the **native OS WireGuard client** (`wireguard.exe` / `wg.exe` on Windows, `wg-quick` / `wg` on Linux) using safe `execFile` calls (no shell interpolation).
- All WireGuard server profiles and private keys are encrypted at rest with **AES-256-GCM** (`src/vpn/configStore.js`) and are never returned to the browser.

---

## 2. Host Prerequisites

### Windows
1. Install the official WireGuard for Windows client from [wireguard.com/install](https://www.wireguard.com/install/) (installs `C:\Program Files\WireGuard\wireguard.exe` and `wg.exe`).
2. Run the Node.js server from an **Administrator** terminal (or as a Windows Service) so `wireguard.exe /installtunnelservice` and `/uninstalltunnelservice` have permission to manage tunnel services.

### Linux (Ubuntu / Debian)
1. Install WireGuard tools:
   ```bash
   sudo apt update && sudo apt install -y wireguard-tools openresolv
   ```
2. Grant the Node.js service account least-privilege passwordless `sudo` access (or run with `CAP_NET_ADMIN`):
   ```text
   # /etc/sudoers.d/mcbot-wireguard
   mcbot ALL=(root) NOPASSWD: /usr/bin/wg, /usr/bin/wg-quick
   ```

---

## 3. Environment Configuration (`.env`)

Generate strong secrets (never commit `.env` or `data/vpn/`):

```powershell
# PowerShell: generate random VPN_ENCRYPTION_KEY (32 bytes hex)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Add to `.env`:
```env
VPN_ADMIN_PASSWORD=replace_with_strong_password_min_8_chars
VPN_ENCRYPTION_KEY=replace_with_64_hex_chars_from_command_above
VPN_INTERFACE_NAME=wg_mcbot
VPN_COOKIE_SECURE=false
VPN_SESSION_TTL_MS=7200000
```

*(Optional)* Instead of storing a plain password in `VPN_ADMIN_PASSWORD`, you can pre-hash it and set `VPN_ADMIN_HASH`:
```bash
node -e "const { hashPassword } = require('./src/vpn/auth'); console.log(hashPassword('your-strong-password'));"
```

---

## 4. WireGuard VPS Server Setup

On a fresh Ubuntu 22.04/24.04 or Debian 12+ VPS:

```bash
scp scripts/setup-wireguard-vps.sh root@YOUR_VPS_IP:/root/
ssh root@YOUR_VPS_IP "sudo bash /root/setup-wireguard-vps.sh"
```

The script will:
1. Install `wireguard` and `wireguard-tools`.
2. Generate unique server, client, and preshared keys (no hardcoded keys).
3. Configure `/etc/wireguard/wg0.conf` with NAT masquerading and `chmod 600`.
4. Enable IPv4 forwarding (`net.ipv4.ip_forward = 1`) and open UDP `51820` if UFW is active.
5. Start `wg-quick@wg0` and print the values to paste into the **Add WireGuard Server Profile** form in the web UI.

---

## 5. Full-Tunnel vs. Split-Tunnel & DNS Leak Prevention

- **Split-Tunnel (`routingMode: "split"`):** Only traffic destined for the specified `AllowedIPs` CIDRs (e.g., `10.8.0.0/24`) goes through WireGuard. Host default routing is preserved.
- **Full-Tunnel (`routingMode: "full"`):** Sets `AllowedIPs = 0.0.0.0/0, ::/0` and routes **all** host traffic through WireGuard. Because this changes the host's default route, the backend requires an explicit `confirmRoutingChange: true` flag (enforced via checkbox in the UI).
- **DNS Leak Prevention:** Every profile writes explicit `DNS = 1.1.1.1, 9.9.9.9` (or your custom DNS servers) into the WireGuard `[Interface]` section. On Windows, WireGuard's Wintun service enforces these DNS servers with built-in firewall kill-switch rules for full-tunnel configs; on Linux, `wg-quick` applies DNS via `resolvconf` / `systemd-resolved`.

---

## 6. Testing Instructions

### Automated Unit & Integration Tests
```bash
node --test tests/vpn.test.js
```

### Live Tunnel Verification (after installing WireGuard & configuring a VPS profile)
1. **Before connecting:** Click **Refresh Public IP** in the VPN panel (or run `curl https://api.ipify.org`) and note your ISP IP.
2. **Connect:** Select your profile, confirm routing if full-tunnel, and click **Connect VPN**.
3. **Verify interface & handshake:**
   - Windows: `wg show wg_mcbot`
   - Linux: `sudo wg show wg_mcbot`
   Confirm `latest handshake` is recent and `transfer` RX/TX counters increment in the UI.
4. **Verify IP change (Full-Tunnel):** Click **Refresh Public IP** — it should now match your WireGuard VPS public IP.
5. **Verify DNS leak protection:**
   - Run `nslookup whoami.akamai.net` or visit `https://dnsleaktest.com` (Extended Test) and confirm all resolved DNS servers belong to your configured VPN DNS (`1.1.1.1` / `9.9.9.9`), not your ISP.
6. **Disconnect:** Click **Disconnect**, confirm `wg show wg_mcbot` returns no interface, confirm `data/vpn/runtime/wg_mcbot.conf` is securely deleted, and confirm Public IP returns to your original IP.

---

## 7. Production Deployment Hardening

1. **Bind behind HTTPS:** Place Express behind Nginx or Caddy with TLS 1.2/1.3 and set `VPN_COOKIE_SECURE=true` in `.env`.
2. **Restrict network access:** Bind `server.js` to `127.0.0.1` or a private management VLAN; never expose port `3000` directly to the public internet without TLS and firewalling.
3. **Protect secrets:** Keep `.env` and `data/vpn/` readable only by the service user (`chmod 600` / Windows ACLs).
4. **Rotate keys periodically:** Delete old profiles and generate fresh WireGuard peer keys + `VPN_ENCRYPTION_KEY` on a regular schedule.
