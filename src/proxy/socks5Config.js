const { SocksClient } = require('socks');

const DEFAULT_TIMEOUT_MS = 10000;
const PROXY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function normalizeProxyEntry(raw, fallbackId, fallbackLabel, defaultTimeout = DEFAULT_TIMEOUT_MS) {
  if (!raw || typeof raw !== 'object') return null;
  const host = String(raw.host || '').trim();
  const port = Number(raw.port);
  if (!host || host.length > 253 || /\s/.test(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const rawId = String(raw.id || fallbackId || '').trim();
  if (!PROXY_ID_RE.test(rawId)) return null;

  const label = String(raw.label || fallbackLabel || rawId).trim().slice(0, 64).replace(/[\r\n]/g, '') || rawId;
  const timeoutRaw = Number(raw.timeout ?? defaultTimeout);
  const timeout = Number.isInteger(timeoutRaw) && timeoutRaw >= 1000 && timeoutRaw <= 60000
    ? timeoutRaw
    : DEFAULT_TIMEOUT_MS;

  const entry = {
    id: rawId,
    label,
    host,
    port,
    type: 5,
    timeout,
  };

  const username = String(raw.username ?? raw.userId ?? '').trim();
  const password = String(raw.password ?? '');
  if (username) {
    entry.userId = username;
    if (password) entry.password = password;
  }

  return entry;
}

function loadSingleLegacyConfig(env = process.env) {
  const host = String(env.SOCKS5_PROXY_HOST || '').trim();
  const portRaw = String(env.SOCKS5_PROXY_PORT || '').trim();
  if (!host || !portRaw) return null;
  return normalizeProxyEntry(
    {
      id: 'default',
      label: String(env.SOCKS5_PROXY_LABEL || 'Default Proxy').trim() || 'Default Proxy',
      host,
      port: Number(portRaw),
      username: env.SOCKS5_PROXY_USERNAME,
      password: env.SOCKS5_PROXY_PASSWORD,
      timeout: env.SOCKS5_PROXY_TIMEOUT_MS,
    },
    'default',
    'Default Proxy'
  );
}

function loadSocks5Pool(env = process.env) {
  const pool = [];
  const seenIds = new Set();
  const defaultTimeoutRaw = Number(env.SOCKS5_PROXY_TIMEOUT_MS);
  const defaultTimeout = Number.isInteger(defaultTimeoutRaw) && defaultTimeoutRaw >= 1000 && defaultTimeoutRaw <= 60000
    ? defaultTimeoutRaw
    : DEFAULT_TIMEOUT_MS;

  const poolRaw = String(env.SOCKS5_PROXY_POOL || '').trim();
  if (poolRaw) {
    try {
      const parsed = JSON.parse(poolRaw);
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i++) {
          const entry = normalizeProxyEntry(parsed[i], `proxy_${i + 1}`, `Proxy ${i + 1}`, defaultTimeout);
          if (entry && !seenIds.has(entry.id)) {
            seenIds.add(entry.id);
            pool.push(entry);
          }
        }
      }
    } catch {
      // Invalid SOCKS5_PROXY_POOL JSON is ignored safely; fallback to single legacy config if present
    }
  }

  const legacy = loadSingleLegacyConfig(env);
  if (legacy && !seenIds.has(legacy.id)) {
    seenIds.add(legacy.id);
    pool.push(legacy);
  }

  return pool;
}

function listSanitizedProxies(env = process.env) {
  return loadSocks5Pool(env).map((p) => ({
    id: p.id,
    label: p.label,
  }));
}

function getSocks5Config(proxyId, env = process.env) {
  const pool = loadSocks5Pool(env);
  if (pool.length === 0) return null;
  if (proxyId !== undefined && proxyId !== null && String(proxyId).trim() !== '') {
    const cleanId = String(proxyId).trim();
    return pool.find((p) => p.id === cleanId) || null;
  }
  return pool[0];
}

function loadSocks5Config(env = process.env) {
  const entry = getSocks5Config(null, env);
  if (!entry) return null;
  const out = {
    host: entry.host,
    port: entry.port,
    type: 5,
    timeout: entry.timeout,
  };
  if (entry.userId) {
    out.userId = entry.userId;
    if (entry.password) out.password = entry.password;
  }
  return out;
}

function isProxyConfigured(env = process.env) {
  return loadSocks5Pool(env).length > 0;
}

function sanitizeProxyError(err, proxyConfig) {
  let msg = err?.message ? String(err.message) : 'SOCKS5 proxy connection failed.';
  if (proxyConfig) {
    for (const secret of [proxyConfig.password, proxyConfig.userId, proxyConfig.host]) {
      if (secret && typeof secret === 'string') {
        msg = msg.split(secret).join('[redacted]');
      }
    }
  }
  return msg;
}

function createMineflayerConnectFn({ proxyConfig, targetHost, targetPort, isClosed, onSocket, onError }) {
  if (!proxyConfig) {
    throw new Error('SOCKS5 proxy configuration is required.');
  }

  return function connectViaSocks5(client) {
    const proxy = {
      host: proxyConfig.host,
      port: proxyConfig.port,
      type: 5,
    };
    if (proxyConfig.userId) {
      proxy.userId = proxyConfig.userId;
      if (proxyConfig.password) proxy.password = proxyConfig.password;
    }

    SocksClient.createConnection({
      proxy,
      command: 'connect',
      destination: {
        host: targetHost,
        port: Number(targetPort) || 25565,
      },
      timeout: proxyConfig.timeout || DEFAULT_TIMEOUT_MS,
    })
      .then((info) => {
        if (typeof isClosed === 'function' && isClosed()) {
          try {
            if (info.socket && !info.socket.destroyed) info.socket.destroy();
          } catch (_) {
            // ignore
          }
          return;
        }
        if (typeof onSocket === 'function') onSocket(info.socket);
        client.setSocket(info.socket);
        client.emit('connect');
      })
      .catch((err) => {
        const safeMsg = sanitizeProxyError(err, proxyConfig);
        const safeErr = new Error(`SOCKS5 proxy error: ${safeMsg}`);
        if (typeof onError === 'function') onError(safeErr);
        client.emit('error', safeErr);
      });
  };
}

module.exports = {
  loadSocks5Pool,
  listSanitizedProxies,
  getSocks5Config,
  loadSocks5Config,
  isProxyConfigured,
  sanitizeProxyError,
  createMineflayerConnectFn,
};
