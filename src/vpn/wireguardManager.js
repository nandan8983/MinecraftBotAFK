const fs = require('fs');
const path = require('path');
const https = require('https');
const EventEmitter = require('events');
const { execFile } = require('child_process');

const IFACE_NAME_RE = /^[a-zA-Z0-9_-]{1,15}$/;
const EXEC_TIMEOUT_MS = 15000;
const STATS_POLL_MS = 5000;
const STALE_HANDSHAKE_SEC = 180;
const MAX_RECONNECT_ATTEMPTS = 3;

function execFileAsync(bin, args, timeout = EXEC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const error = new Error((stderr || err.message || 'Command failed').trim());
        error.code = err.code;
        error.stdout = stdout || '';
        error.stderr = stderr || '';
        return reject(error);
      }
      return resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function fetchHttpsText(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
        if (data.length > 4096) req.destroy(new Error('Response too large'));
      });
      res.on('end', () => resolve(data.trim()));
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
  });
}

function parseWgDump(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;
  // Line 0: interface (private-key, public-key, listen-port, fwmark)
  // Line 1+: peer (public-key, preshared-key, endpoint, allowed-ips, latest-handshake, transfer-rx, transfer-tx, persistent-keepalive)
  const peer = lines[1].split('\t');
  if (peer.length < 7) return null;
  return {
    peerPublicKey: peer[0],
    endpoint: peer[2] === '(none)' ? null : peer[2],
    allowedIps: peer[3],
    latestHandshakeEpoch: Number(peer[4]) || 0,
    rxBytes: Number(peer[5]) || 0,
    txBytes: Number(peer[6]) || 0,
  };
}

class WireGuardManager extends EventEmitter {
  constructor({ configStore, interfaceName, autoReconnect = true } = {}) {
    super();
    this.configStore = configStore;
    const iface = String(interfaceName || process.env.VPN_INTERFACE_NAME || 'wg_mcbot').trim();
    if (!IFACE_NAME_RE.test(iface)) {
      throw new Error('VPN_INTERFACE_NAME must be 1-15 alphanumeric, underscore, or hyphen characters.');
    }
    this.interfaceName = iface;
    this.platform = process.platform;
    this.autoReconnect = autoReconnect;

    this.state = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'error'
    this.activeProfileId = null;
    this.activeProfileName = null;
    this.activeRoutingMode = null;
    this.activeDns = null;
    this.connectedAt = null;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.latestHandshakeEpoch = 0;
    this.publicIp = null;
    this.publicIpCheckedAt = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.logs = [];
    this.prerequisites = null;
  }

  _log(level, message) {
    const entry = { time: new Date().toISOString(), level, message };
    this.logs.push(entry);
    if (this.logs.length > 100) this.logs.shift();
    this.emit('log', entry);
  }

  _emitStatus() {
    this.emit('status', this.getStatus());
  }

  _resolveBinaries() {
    if (this.platform === 'win32') {
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const wgDir = path.join(programFiles, 'WireGuard');
      const wireguardExe = fs.existsSync(path.join(wgDir, 'wireguard.exe'))
        ? path.join(wgDir, 'wireguard.exe')
        : 'wireguard.exe';
      const wgExe = fs.existsSync(path.join(wgDir, 'wg.exe'))
        ? path.join(wgDir, 'wg.exe')
        : 'wg.exe';
      return { wireguardExe, wgExe };
    }
    if (this.platform === 'linux') {
      return { wgQuickBin: 'wg-quick', wgBin: 'wg' };
    }
    return {};
  }

  async _binaryExists(bin) {
    if (path.isAbsolute(bin)) return fs.existsSync(bin);
    const locator = this.platform === 'win32' ? 'where.exe' : 'which';
    try {
      await execFileAsync(locator, [bin], 4000);
      return true;
    } catch {
      return false;
    }
  }

  async _checkElevation() {
    if (this.platform === 'win32') {
      try {
        await execFileAsync('net.exe', ['session'], 4000);
        return true;
      } catch {
        return false;
      }
    }
    if (this.platform === 'linux') {
      if (typeof process.getuid === 'function' && process.getuid() === 0) return true;
      try {
        await execFileAsync('sudo', ['-n', 'wg', '--version'], 4000);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async checkPrerequisites() {
    const missing = [];
    const supported = this.platform === 'win32' || this.platform === 'linux';
    if (!supported) {
      missing.push(`Unsupported OS platform "${this.platform}". Supported platforms: Windows (win32) and Linux.`);
    }

    const bins = this._resolveBinaries();
    let binariesFound = false;

    if (this.platform === 'win32') {
      const hasWg = await this._binaryExists(bins.wgExe);
      const hasWireGuard = await this._binaryExists(bins.wireguardExe);
      binariesFound = hasWg && hasWireGuard;
      if (!hasWireGuard) missing.push('WireGuard for Windows (wireguard.exe) is not installed.');
      if (!hasWg) missing.push('WireGuard CLI (wg.exe) is not installed.');
    } else if (this.platform === 'linux') {
      const hasWg = await this._binaryExists(bins.wgBin);
      const hasWgQuick = await this._binaryExists(bins.wgQuickBin);
      binariesFound = hasWg && hasWgQuick;
      if (!hasWg) missing.push('WireGuard CLI (wg) is not installed (install wireguard-tools).');
      if (!hasWgQuick) missing.push('wg-quick is not installed (install wireguard-tools).');
    }

    const elevated = supported ? await this._checkElevation() : false;
    if (supported && !elevated) {
      missing.push(
        this.platform === 'win32'
          ? 'Node.js backend is not running with Administrator privileges (required to manage Windows WireGuard tunnel services).'
          : 'Node.js backend lacks root / passwordless sudo privileges for wg and wg-quick.'
      );
    }

    if (!this.configStore || !this.configStore.isConfigured()) {
      missing.push('VPN_ENCRYPTION_KEY (min 16 chars) is not set in .env.');
    }

    this.prerequisites = {
      platform: this.platform,
      supported,
      binariesFound,
      elevated,
      ready: supported && binariesFound && elevated && Boolean(this.configStore && this.configStore.isConfigured()),
      missing,
      checkedAt: new Date().toISOString(),
    };
    return this.prerequisites;
  }

  async refreshPublicIp() {
    const endpoints = [
      { url: 'https://api.ipify.org?format=json', json: true },
      { url: 'https://ifconfig.me/ip', json: false },
    ];
    for (const ep of endpoints) {
      try {
        const body = await fetchHttpsText(ep.url, 5000);
        const ip = ep.json ? JSON.parse(body).ip : body;
        if (ip && typeof ip === 'string' && ip.length <= 64) {
          this.publicIp = ip.trim();
          this.publicIpCheckedAt = new Date().toISOString();
          this._emitStatus();
          return { ok: true, ip: this.publicIp };
        }
      } catch {
        // Try fallback
      }
    }
    return { ok: false, ip: this.publicIp, message: 'Unable to determine public IP.' };
  }

  async _readWgDump() {
    const bins = this._resolveBinaries();
    if (this.platform === 'win32') {
      const { stdout } = await execFileAsync(bins.wgExe, ['show', this.interfaceName, 'dump'], 5000);
      return parseWgDump(stdout);
    }
    if (this.platform === 'linux') {
      const useSudo = typeof process.getuid === 'function' && process.getuid() !== 0;
      const cmd = useSudo ? 'sudo' : bins.wgBin;
      const args = useSudo ? ['-n', bins.wgBin, 'show', this.interfaceName, 'dump'] : ['show', this.interfaceName, 'dump'];
      const { stdout } = await execFileAsync(cmd, args, 5000);
      return parseWgDump(stdout);
    }
    return null;
  }

  async _hardenWindowsAcl(filePath) {
    if (this.platform !== 'win32') return;
    const username = process.env.USERNAME;
    if (!username) return;
    try {
      await execFileAsync('icacls.exe', [
        filePath,
        '/inheritance:r',
        '/grant:r',
        `${username}:(R,W)`,
        'SYSTEM:(F)',
      ], 5000);
    } catch {
      // Best-effort ACL restriction
    }
  }

  async connect(profileId, { confirmRoutingChange = false } = {}) {
    if (this.state === 'connecting') {
      return { ok: false, message: 'VPN connection attempt is already in progress.' };
    }

    const prereqs = await this.checkPrerequisites();
    if (!prereqs.ready) {
      const msg = `WireGuard prerequisites not met: ${prereqs.missing.join(' ')}`;
      this.lastError = msg;
      this._log('error', msg);
      this._emitStatus();
      return { ok: false, message: msg, prerequisites: prereqs };
    }

    const profile = this.configStore.getProfileRaw(profileId);
    if (!profile) {
      return { ok: false, message: 'Selected VPN profile was not found.' };
    }

    if (profile.routingMode === 'full' && confirmRoutingChange !== true) {
      return {
        ok: false,
        requiresConfirmation: true,
        message: 'Full-tunnel mode routes ALL host network traffic through the VPN. Confirm routing change to proceed.',
      };
    }

    // Disconnect existing tunnel first if switching servers
    if (this.state === 'connected') {
      await this.disconnect({ silent: true });
    }

    this._clearTimers();
    this.state = 'connecting';
    this.lastError = null;
    this.activeProfileId = profile.id;
    this.activeProfileName = profile.name;
    this.activeRoutingMode = profile.routingMode;
    this.activeDns = profile.dns;
    this._log('info', `Connecting WireGuard tunnel "${this.interfaceName}" using profile "${profile.name}" (${profile.routingMode}-tunnel)...`);
    this._emitStatus();

    const confPath = this.configStore.writeRuntimeConfig(this.interfaceName, profile);
    await this._hardenWindowsAcl(confPath);

    try {
      const bins = this._resolveBinaries();
      if (this.platform === 'win32') {
        await execFileAsync(bins.wireguardExe, ['/installtunnelservice', confPath], EXEC_TIMEOUT_MS);
      } else {
        const useSudo = typeof process.getuid === 'function' && process.getuid() !== 0;
        const cmd = useSudo ? 'sudo' : bins.wgQuickBin;
        const args = useSudo ? ['-n', bins.wgQuickBin, 'up', confPath] : ['up', confPath];
        await execFileAsync(cmd, args, EXEC_TIMEOUT_MS);
      }

      // Verify the interface is actually live via `wg show`
      let dump = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((r) => setTimeout(r, 800));
        try {
          dump = await this._readWgDump();
          if (dump) break;
        } catch {
          // Wait for interface initialization
        }
      }

      if (!dump) {
        throw new Error(`WireGuard interface "${this.interfaceName}" did not come up.`);
      }

      this.state = 'connected';
      this.connectedAt = Date.now();
      this.rxBytes = dump.rxBytes;
      this.txBytes = dump.txBytes;
      this.latestHandshakeEpoch = dump.latestHandshakeEpoch;
      this.reconnectAttempts = 0;
      this._log('success', `WireGuard tunnel "${this.interfaceName}" is UP (${profile.name}, DNS: ${profile.dns}).`);
      this._emitStatus();

      this._startPolling();
      this.refreshPublicIp().catch(() => {});

      return { ok: true, message: `Connected to ${profile.name}.`, status: this.getStatus() };
    } catch (err) {
      this.configStore.secureDeleteRuntimeConfig(this.interfaceName);
      this.state = 'error';
      this.connectedAt = null;
      this.lastError = err.message;
      this._log('error', `WireGuard connection failed: ${err.message}`);
      this._emitStatus();
      return { ok: false, message: `WireGuard connection failed: ${err.message}` };
    }
  }

  async disconnect({ silent = false } = {}) {
    this._clearTimers();
    const prereqs = await this.checkPrerequisites();
    const bins = this._resolveBinaries();

    if (prereqs.supported && prereqs.binariesFound && prereqs.elevated) {
      try {
        if (this.platform === 'win32') {
          await execFileAsync(bins.wireguardExe, ['/uninstalltunnelservice', this.interfaceName], EXEC_TIMEOUT_MS);
        } else {
          const confPath = path.join(this.configStore.runtimeDir, `${this.interfaceName}.conf`);
          const target = fs.existsSync(confPath) ? confPath : this.interfaceName;
          const useSudo = typeof process.getuid === 'function' && process.getuid() !== 0;
          const cmd = useSudo ? 'sudo' : bins.wgQuickBin;
          const args = useSudo ? ['-n', bins.wgQuickBin, 'down', target] : ['down', target];
          await execFileAsync(cmd, args, EXEC_TIMEOUT_MS);
        }
      } catch (err) {
        if (!silent) {
          this._log('warn', `Disconnect warning: ${err.message}`);
        }
      }
    }

    this.configStore.secureDeleteRuntimeConfig(this.interfaceName);
    this.state = 'disconnected';
    this.activeProfileId = null;
    this.activeProfileName = null;
    this.activeRoutingMode = null;
    this.activeDns = null;
    this.connectedAt = null;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.latestHandshakeEpoch = 0;
    this.reconnectAttempts = 0;
    if (!silent) {
      this._log('info', `WireGuard tunnel "${this.interfaceName}" disconnected.`);
    }
    this._emitStatus();
    this.refreshPublicIp().catch(() => {});
    return { ok: true, message: 'VPN disconnected.', status: this.getStatus() };
  }

  _clearTimers() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _startPolling() {
    this._clearTimers();
    this.pollTimer = setInterval(() => this._pollHealth(), STATS_POLL_MS);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  async _pollHealth() {
    if (this.state !== 'connected') return;
    try {
      const dump = await this._readWgDump();
      if (!dump) {
        throw new Error('WireGuard interface disappeared.');
      }
      this.rxBytes = dump.rxBytes;
      this.txBytes = dump.txBytes;
      this.latestHandshakeEpoch = dump.latestHandshakeEpoch;

      const nowSec = Math.floor(Date.now() / 1000);
      const handshakeAge = dump.latestHandshakeEpoch > 0 ? nowSec - dump.latestHandshakeEpoch : null;
      if (handshakeAge !== null && handshakeAge > STALE_HANDSHAKE_SEC) {
        this._log('warn', `WireGuard handshake is stale (${handshakeAge}s old).`);
        this._scheduleReconnect('Stale handshake detected');
        return;
      }
      this._emitStatus();
    } catch (err) {
      this._log('warn', `VPN health check failed: ${err.message}`);
      this._scheduleReconnect(err.message);
    }
  }

  _scheduleReconnect(reason) {
    if (!this.autoReconnect || !this.activeProfileId) {
      this.state = 'disconnected';
      this.connectedAt = null;
      this.lastError = reason;
      this._clearTimers();
      this._emitStatus();
      return;
    }

    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.state = 'error';
      this.connectedAt = null;
      this.lastError = `Reconnect failed after ${MAX_RECONNECT_ATTEMPTS} attempts (${reason}).`;
      this._log('error', this.lastError);
      this._clearTimers();
      this._emitStatus();
      return;
    }

    const profileId = this.activeProfileId;
    const routingMode = this.activeRoutingMode;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(30000, 3000 * (2 ** (this.reconnectAttempts - 1)));
    this._log('warn', `Scheduling reconnect attempt ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS} in ${delayMs / 1000}s...`);
    this._clearTimers();
    this.state = 'connecting';
    this._emitStatus();

    this.reconnectTimer = setTimeout(() => {
      this.connect(profileId, { confirmRoutingChange: routingMode === 'full' }).catch((e) => {
        this._log('error', `Reconnect error: ${e.message}`);
      });
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  getStatus() {
    const durationSec = this.state === 'connected' && this.connectedAt
      ? Math.max(0, Math.floor((Date.now() - this.connectedAt) / 1000))
      : 0;
    return {
      state: this.state,
      interfaceName: this.interfaceName,
      platform: this.platform,
      activeProfileId: this.activeProfileId,
      activeProfileName: this.activeProfileName,
      routingMode: this.activeRoutingMode,
      dns: this.activeDns,
      connectedAt: this.connectedAt ? new Date(this.connectedAt).toISOString() : null,
      durationSec,
      rxBytes: this.rxBytes,
      txBytes: this.txBytes,
      latestHandshakeEpoch: this.latestHandshakeEpoch,
      publicIp: this.publicIp,
      publicIpCheckedAt: this.publicIpCheckedAt,
      lastError: this.lastError,
      prerequisites: this.prerequisites,
    };
  }

  getLogs() {
    return this.logs.slice(-50);
  }
}

module.exports = {
  WireGuardManager,
  parseWgDump,
  IFACE_NAME_RE,
};
