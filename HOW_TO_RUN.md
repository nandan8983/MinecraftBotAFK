# How to Run MinecraftBotAFK

Quick guide for starting, restarting, and managing your bot dashboard (`web-bot-dev` branch).

---

## 1. Start the Server (Fresh Start / After PC Restart)

Open PowerShell (or VS Code Terminal) and run:

```powershell
cd D:\BOT\MinecraftBotAFK
npm start
```

Open your browser and always use this exact URL:
- **http://127.0.0.1:3000**

---

## 2. Stop or Restart the Server

- **In the terminal running the server:** Press `Ctrl + C`, then run `npm start`.
- **If port 3000 is stuck / held by a background Node process:**
  ```powershell
  Stop-Process -Name node -Force -ErrorAction SilentlyContinue
  cd D:\BOT\MinecraftBotAFK
  npm start
  ```

---

## 3. Connecting a Bot & Using Gemini AI

1. Open **http://127.0.0.1:3000**.
2. Choose **Java Edition** (or **Bedrock**).
3. Enter **Server IP**, **Port**, **Username**, and optionally pick a **Java Version** (`Auto` or a pinned version like `1.21.4`).
4. *(Optional, Java only)* Check **"Use backend SOCKS5 proxy"** and choose a profile from the **SOCKS5 Proxy Profile** dropdown.
5. Click **Connect Bot** and wait until **2. Status & Mode → State** shows **Online**.
6. Once **State** is **Online**, you can use **Manual Controls**, **3D Bot Perspective**, or **4. Gemini AI Controller**.

---

## 4. What If I Accidentally Close or Change Tabs?

Each browser origin stores a `sessionId` in `localStorage` (`mc_web_bot_session_id`), and the backend keeps your bot alive even if you close the tab.

- **If you closed the tab or switched to another tab on the SAME URL (`http://127.0.0.1:3000`):**
  - Just open **http://127.0.0.1:3000** again in the same browser (normal window, not Incognito).
  - It automatically reuses your saved `sessionId` and reattaches to your live bot, logs, 3D viewer, and Gemini AI Controller.
- **If you accidentally opened `http://localhost:3000` instead of `http://127.0.0.1:3000` (or opened an Incognito window / different browser):**
  - Browsers treat `localhost:3000` and `127.0.0.1:3000` as **different sites** with separate `localStorage` sessions.
  - You will see `Bots: 1/10` in the top bar while **State** says `Offline` and Gemini says `connected=false`.
  - **Fix:** Close the wrong tab and go back to **http://127.0.0.1:3000** in your original browser.
- **If you lost the original Incognito tab and a bot is still stuck online (`Bots: 1/10`):**
  - Simply restart the server (`Ctrl + C` then `npm start`, or run `Stop-Process -Name node -Force` + `npm start`). That cleanly disconnects all old sessions and resets `Bots: 0/10`.

---

## 5. Useful Commands

- **Run all automated tests:**
  ```powershell
  npm test
  ```
- **Test your configured SOCKS5 proxy profiles (no Minecraft connection):**
  ```powershell
  node scripts/test-socks5.js de-frankfurt
  node scripts/test-socks5.js uk-london
  node scripts/test-socks5.js us-east
  node scripts/test-socks5.js us-west
  ```
- **Extra documentation:**
  - `docs/SOCKS5_PROXY.md` — Per-session SOCKS5 proxy setup & diagnostics
  - `docs/VPN_SETUP.md` — WireGuard VPN control panel setup (requires Administrator PowerShell)
