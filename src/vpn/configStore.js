const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

const WG_KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const DEFAULT_DNS = ['1.1.1.1', '9.9.9.9'];
const FULL_TUNNEL_ALLOWED_IPS = ['0.0.0.0/0', '::/0'];

function isValidWireGuardKey(value) {
  return typeof value === 'string' && WG_KEY_RE.test(value.trim());
}

function isValidCidr(cidr) {
  if (typeof cidr !== 'string') return false;
  const parts = cidr.trim().split('/');
  if (parts.length !== 2) return false;
  const [ip, prefixStr] = parts;
  const ipVersion = net.isIP(ip);
  if (!ipVersion) return false;
  if (!/^\d{1,3}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  const maxPrefix = ipVersion === 4 ? 32 : 128;
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= maxPrefix;
}

function parseList(input) {
  if (Array.isArray(input)) {
    return input.map((v) => String(v || '').trim()).filter(Boolean);
  }
  if (typeof input === 'string') {
    return input.split(',').map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

function isValidEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return false;
  const trimmed = endpoint.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;

  let host;
  let portStr;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']:');
    if (closeIdx === -1) return false;
    host = trimmed.slice(1, closeIdx);
    portStr = trimmed.slice(closeIdx + 2);
    if (net.isIP(host) !== 6) return false;
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon === -1) return false;
    host = trimmed.slice(0, lastColon);
    portStr = trimmed.slice(lastColon + 1);
    if (net.isIP(host) !== 4 && !HOSTNAME_RE.test(host)) return false;
  }

  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function validateProfileInput(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, message: 'Invalid profile payload.' };
  }

  const name = String(input.name || '').trim();
  if (!name || name.length > 64 || /[\r\n]/.test(name)) {
    return { ok: false, message: 'Profile name must be 1-64 characters.' };
  }

  const region = String(input.region || 'Custom').trim().slice(0, 64).replace(/[\r\n]/g, '');

  const endpoint = String(input.endpoint || '').trim();
  if (!isValidEndpoint(endpoint)) {
    return { ok: false, message: 'Endpoint must be in valid host:port or [ipv6]:port format.' };
  }

  const serverPublicKey = String(input.serverPublicKey || '').trim();
  if (!isValidWireGuardKey(serverPublicKey)) {
    return { ok: false, message: 'Server public key must be a valid 44-character base64 WireGuard key.' };
  }

  const clientPrivateKey = String(input.clientPrivateKey || '').trim();
  if (!isValidWireGuardKey(clientPrivateKey)) {
    return { ok: false, message: 'Client private key must be a valid 44-character base64 WireGuard key.' };
  }

  const presharedKey = String(input.presharedKey || '').trim();
  if (presharedKey && !isValidWireGuardKey(presharedKey)) {
    return { ok: false, message: 'Preshared key must be empty or a valid 44-character base64 WireGuard key.' };
  }

  const addresses = parseList(input.clientAddress);
  if (addresses.length === 0 || !addresses.every(isValidCidr)) {
    return { ok: false, message: 'Client address must be one or more valid CIDRs (e.g. 10.8.0.2/32).' };
  }

  const dnsList = parseList(input.dns);
  const effectiveDns = dnsList.length > 0 ? dnsList : DEFAULT_DNS;
  if (!effectiveDns.every((ip) => net.isIP(ip) !== 0)) {
    return { ok: false, message: 'DNS must contain valid IPv4 or IPv6 addresses (e.g. 1.1.1.1, 9.9.9.9).' };
  }

  const routingMode = String(input.routingMode || '').trim().toLowerCase();
  if (routingMode !== 'full' && routingMode !== 'split') {
    return {
      ok: false,
      message: 'Routing mode must be explicitly set to "full" (all host traffic) or "split" (specific CIDRs only).',
    };
  }

  let allowedIps;
  if (routingMode === 'full') {
    allowedIps = FULL_TUNNEL_ALLOWED_IPS.slice();
  } else {
    allowedIps = parseList(input.allowedIps);
    if (allowedIps.length === 0 || !allowedIps.every(isValidCidr)) {
      return {
        ok: false,
        message: 'Split-tunnel mode requires one or more valid AllowedIPs CIDRs (e.g. 10.8.0.0/24).',
      };
    }
    if (allowedIps.includes('0.0.0.0/0') || allowedIps.includes('::/0')) {
      return {
        ok: false,
        message: 'Use "full" routing mode explicitly instead of placing 0.0.0.0/0 or ::/0 in split-tunnel mode.',
      };
    }
  }

  let persistentKeepalive = 25;
  if (input.persistentKeepalive !== undefined && input.persistentKeepalive !== '') {
    const keepalive = Number(input.persistentKeepalive);
    if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 65535) {
      return { ok: false, message: 'PersistentKeepalive must be an integer between 0 and 65535.' };
    }
    persistentKeepalive = keepalive;
  }

  let mtu = null;
  if (input.mtu !== undefined && input.mtu !== null && input.mtu !== '') {
    const parsedMtu = Number(input.mtu);
    if (!Number.isInteger(parsedMtu) || parsedMtu < 1280 || parsedMtu > 1500) {
      return { ok: false, message: 'MTU must be an integer between 1280 and 1500.' };
    }
    mtu = parsedMtu;
  }

  return {
    ok: true,
    profile: {
      name,
      region,
      endpoint,
      serverPublicKey,
      clientPrivateKey,
      presharedKey: presharedKey || null,
      clientAddress: addresses.join(', '),
      dns: effectiveDns.join(', '),
      routingMode,
      allowedIps: allowedIps.join(', '),
      persistentKeepalive,
      mtu,
    },
  };
}

function renderWireGuardConfig(profile) {
  const lines = [
    '[Interface]',
    `PrivateKey = ${profile.clientPrivateKey}`,
    `Address = ${profile.clientAddress}`,
    `DNS = ${profile.dns}`,
  ];
  if (profile.mtu) lines.push(`MTU = ${profile.mtu}`);
  lines.push(
    '',
    '[Peer]',
    `PublicKey = ${profile.serverPublicKey}`
  );
  if (profile.presharedKey) lines.push(`PresharedKey = ${profile.presharedKey}`);
  lines.push(
    `Endpoint = ${profile.endpoint}`,
    `AllowedIPs = ${profile.allowedIps}`
  );
  if (profile.persistentKeepalive > 0) {
    lines.push(`PersistentKeepalive = ${profile.persistentKeepalive}`);
  }
  return `${lines.join('\n')}\n`;
}

function sanitizeProfileForClient(profile) {
  return {
    id: profile.id,
    name: profile.name,
    region: profile.region,
    endpoint: profile.endpoint,
    serverPublicKey: profile.serverPublicKey,
    hasPrivateKey: Boolean(profile.clientPrivateKey),
    hasPresharedKey: Boolean(profile.presharedKey),
    clientAddress: profile.clientAddress,
    dns: profile.dns,
    routingMode: profile.routingMode,
    allowedIps: profile.allowedIps,
    persistentKeepalive: profile.persistentKeepalive,
    mtu: profile.mtu,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

class VpnConfigStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data', 'vpn');
    this.storePath = path.join(this.dataDir, 'profiles.enc.json');
    this.runtimeDir = path.join(this.dataDir, 'runtime');
    const rawKey = options.encryptionKey ?? process.env.VPN_ENCRYPTION_KEY;
    this.rawKey = rawKey && String(rawKey).trim().length >= 16 ? String(rawKey).trim() : null;
  }

  isConfigured() {
    return Boolean(this.rawKey);
  }

  _ensureKey() {
    if (!this.rawKey) {
      throw new Error('VPN encrypted storage is not configured. Set VPN_ENCRYPTION_KEY (min 16 chars) in .env.');
    }
  }

  _deriveKey(salt) {
    this._ensureKey();
    return crypto.scryptSync(this.rawKey, salt, 32);
  }

  _ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
  }

  _encrypt(plaintext) {
    this._ensureKey();
    const salt = crypto.randomBytes(16);
    const key = this._deriveKey(salt);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      v: 2,
      alg: 'aes-256-gcm',
      kdf: 'scrypt',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: ciphertext.toString('base64'),
    }, null, 2);
  }

  _decrypt(rawJson) {
    this._ensureKey();
    const parsed = JSON.parse(rawJson);
    if (!parsed || parsed.alg !== 'aes-256-gcm' || (parsed.v !== 1 && parsed.v !== 2)) {
      throw new Error('Unsupported encrypted VPN profile format.');
    }
    const salt = parsed.v === 2 && typeof parsed.salt === 'string'
      ? Buffer.from(parsed.salt, 'base64')
      : 'mcbot-vpn-config-v1';
    const key = this._deriveKey(salt);
    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const data = Buffer.from(parsed.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext);
  }

  _loadAllRaw() {
    if (!fs.existsSync(this.storePath)) return [];
    const content = fs.readFileSync(this.storePath, 'utf8');
    const list = this._decrypt(content);
    return Array.isArray(list) ? list : [];
  }

  _saveAllRaw(profiles) {
    this._ensureDirs();
    const encrypted = this._encrypt(JSON.stringify(profiles));
    const tmpPath = `${this.storePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
    fs.renameSync(tmpPath, this.storePath);
    try {
      fs.chmodSync(this.storePath, 0o600);
    } catch {
      // Windows does not enforce POSIX chmod bits
    }
  }

  listProfiles() {
    if (!this.isConfigured()) return [];
    return this._loadAllRaw().map(sanitizeProfileForClient);
  }

  getProfileRaw(id) {
    this._ensureKey();
    const all = this._loadAllRaw();
    return all.find((p) => p.id === id) || null;
  }

  addProfile(input) {
    this._ensureKey();
    const checked = validateProfileInput(input);
    if (!checked.ok) return checked;

    const all = this._loadAllRaw();
    const now = new Date().toISOString();
    const profile = {
      id: crypto.randomUUID(),
      ...checked.profile,
      createdAt: now,
      updatedAt: now,
    };
    all.push(profile);
    this._saveAllRaw(all);
    return { ok: true, profile: sanitizeProfileForClient(profile) };
  }

  deleteProfile(id) {
    this._ensureKey();
    const all = this._loadAllRaw();
    const idx = all.findIndex((p) => p.id === id);
    if (idx === -1) return { ok: false, message: 'VPN profile not found.' };
    all.splice(idx, 1);
    this._saveAllRaw(all);
    return { ok: true };
  }

  writeRuntimeConfig(interfaceName, profile) {
    this._ensureDirs();
    const confPath = path.join(this.runtimeDir, `${interfaceName}.conf`);
    const content = renderWireGuardConfig(profile);
    fs.writeFileSync(confPath, content, { mode: 0o600 });
    try {
      fs.chmodSync(confPath, 0o600);
    } catch {
      // Windows ACL hardening handled by WireGuardManager
    }
    return confPath;
  }

  secureDeleteRuntimeConfig(interfaceName) {
    const confPath = path.join(this.runtimeDir, `${interfaceName}.conf`);
    this._secureDeleteFile(confPath);
  }

  _secureDeleteFile(filePath) {
    if (!fs.existsSync(filePath)) return;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 0) {
        fs.writeFileSync(filePath, Buffer.alloc(stat.size, 0));
      }
    } catch {
      // Best-effort overwrite before unlink
    }
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore if already removed
    }
  }

  cleanupAllRuntimeConfigs() {
    if (!fs.existsSync(this.runtimeDir)) return 0;
    let removed = 0;
    try {
      for (const name of fs.readdirSync(this.runtimeDir)) {
        if (name.endsWith('.conf')) {
          this._secureDeleteFile(path.join(this.runtimeDir, name));
          removed += 1;
        }
      }
    } catch {
      // Ignore directory read errors
    }
    return removed;
  }
}

module.exports = {
  VpnConfigStore,
  validateProfileInput,
  renderWireGuardConfig,
  sanitizeProfileForClient,
  isValidWireGuardKey,
  isValidCidr,
  isValidEndpoint,
};
