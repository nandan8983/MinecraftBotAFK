const https = require('https');
const tls = require('tls');
const net = require('net');
const { SocksClient } = require('socks');
const { getSocks5Config, listSanitizedProxies, isProxyConfigured } = require('./socks5Config');

// Strictly hardcoded IP-check target (never accepts user-supplied destinations)
const TARGET_HOST = 'api.ipify.org';
const TARGET_PORT = 443;
const TARGET_PATH = '/?format=json';

const DIRECT_TIMEOUT_MS = 5000;
const MAX_PROXY_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 4096;

function parseIpFromHttpBody(body) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    candidate = typeof parsed?.ip === 'string' ? parsed.ip.trim() : '';
  }
  return net.isIP(candidate) !== 0 ? candidate : null;
}

function parseHttpResponseBody(rawHttp) {
  const sepIdx = rawHttp.indexOf('\r\n\r\n');
  if (sepIdx === -1) return null;
  const headerBlock = rawHttp.slice(0, sepIdx);
  const statusLine = headerBlock.split('\r\n')[0] || '';
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
  if (!statusMatch) return null;
  const statusCode = Number(statusMatch[1]);
  if (statusCode < 200 || statusCode >= 300) return null;

  let body = rawHttp.slice(sepIdx + 4);
  if (/transfer-encoding:\s*chunked/i.test(headerBlock)) {
    const lines = body.split('\r\n');
    const chunks = [];
    for (let i = 0; i < lines.length; i += 2) {
      const size = parseInt(lines[i], 16);
      if (!Number.isFinite(size) || size <= 0) break;
      if (lines[i + 1] !== undefined) chunks.push(lines[i + 1]);
    }
    body = chunks.join('');
  }
  return body;
}

function fetchDirectPublicIp({ timeoutMs = DIRECT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };

    const req = https.get(
      {
        hostname: TARGET_HOST,
        port: TARGET_PORT,
        path: TARGET_PATH,
        method: 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: true,
        headers: {
          Host: TARGET_HOST,
          Connection: 'close',
        },
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          req.destroy();
          return finish(null);
        }
        let body = '';
        let bytes = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > MAX_RESPONSE_BYTES) {
            req.destroy();
            return finish(null);
          }
          body += chunk;
        });
        res.on('end', () => {
          try {
            finish(parseIpFromHttpBody(body));
          } catch {
            finish(null);
          }
        });
        res.on('error', () => {
          req.destroy();
          finish(null);
        });
      }
    );

    const onAbort = () => {
      req.destroy();
      finish(null);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => {
      req.destroy();
      finish(null);
    });
  });
}

async function fetchProxiedPublicIp({
  proxyConfig,
  timeoutMs,
  signal,
  socksClient = SocksClient,
  tlsConnect = tls.connect,
}) {
  const effectiveTimeout = Math.min(
    Number(timeoutMs) || proxyConfig.timeout || MAX_PROXY_TIMEOUT_MS,
    MAX_PROXY_TIMEOUT_MS
  );

  let tcpSocket = null;
  let tlsSocket = null;
  let timer = null;

  const destroySockets = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (tlsSocket) {
      try {
        if (!tlsSocket.destroyed) tlsSocket.destroy();
      } catch {
        // ignore
      }
      tlsSocket = null;
    }
    if (tcpSocket) {
      try {
        if (!tcpSocket.destroyed) tcpSocket.destroy();
      } catch {
        // ignore
      }
      tcpSocket = null;
    }
  };

  const onAbort = () => destroySockets();
  if (signal) {
    if (signal.aborted) {
      return { ok: false, errorCode: 'CANCELLED' };
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const proxy = {
      host: proxyConfig.host,
      port: proxyConfig.port,
      type: 5,
    };
    if (proxyConfig.userId) {
      proxy.userId = proxyConfig.userId;
      if (proxyConfig.password) proxy.password = proxyConfig.password;
    }

    const info = await socksClient.createConnection({
      proxy,
      command: 'connect',
      destination: {
        host: TARGET_HOST,
        port: TARGET_PORT,
      },
      timeout: effectiveTimeout,
    });

    tcpSocket = info.socket;
    if (signal?.aborted) {
      destroySockets();
      return { ok: false, errorCode: 'CANCELLED' };
    }

    const ip = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        destroySockets();
        if (err) reject(err);
        else resolve(val);
      };

      timer = setTimeout(() => {
        done(Object.assign(new Error('TIMEOUT'), { errorCode: 'TIMEOUT' }));
      }, effectiveTimeout);
      if (typeof timer.unref === 'function') timer.unref();

      tlsSocket = tlsConnect({
        socket: tcpSocket,
        servername: TARGET_HOST,
        rejectUnauthorized: true,
      });

      let raw = '';
      let bytes = 0;

      tlsSocket.once('secureConnect', () => {
        if (signal?.aborted) {
          return done(Object.assign(new Error('CANCELLED'), { errorCode: 'CANCELLED' }));
        }
        tlsSocket.write(
          `GET ${TARGET_PATH} HTTP/1.1\r\nHost: ${TARGET_HOST}\r\nUser-Agent: MinecraftBotAFK-Diag/1.0\r\nConnection: close\r\n\r\n`
        );
      });

      tlsSocket.setEncoding('utf8');
      tlsSocket.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk, 'utf8');
        if (bytes > MAX_RESPONSE_BYTES) {
          return done(Object.assign(new Error('RESPONSE_TOO_LARGE'), { errorCode: 'RESPONSE_TOO_LARGE' }));
        }
        raw += chunk;
      });

      tlsSocket.once('end', () => {
        try {
          const body = parseHttpResponseBody(raw);
          const parsedIp = parseIpFromHttpBody(body);
          if (!parsedIp) {
            return done(Object.assign(new Error('INVALID_RESPONSE'), { errorCode: 'INVALID_RESPONSE' }));
          }
          return done(null, parsedIp);
        } catch {
          return done(Object.assign(new Error('INVALID_RESPONSE'), { errorCode: 'INVALID_RESPONSE' }));
        }
      });

      tlsSocket.once('error', (err) => {
        const code = /cert|tls|ssl|self_signed|unable_to_verify|hostname/i.test(String(err?.code || err?.message || ''))
          ? 'TLS_ERROR'
          : 'PROXY_FAILED';
        done(Object.assign(new Error(code), { errorCode: code }));
      });
    });

    return { ok: true, ip };
  } catch (err) {
    const code = err?.errorCode
      || (/timed?\s*out|ETIMEDOUT/i.test(String(err?.message || err?.code || '')) ? 'TIMEOUT' : 'PROXY_FAILED');
    return { ok: false, errorCode: code };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    destroySockets();
  }
}

function mapSafeError(errorCode) {
  switch (errorCode) {
    case 'NOT_CONFIGURED':
      return 'SOCKS5 proxy is not configured on the backend.';
    case 'NOT_FOUND':
      return 'Selected SOCKS5 proxy profile was not found on the backend.';
    case 'TIMEOUT':
      return 'SOCKS5 proxy diagnostic timed out.';
    case 'TLS_ERROR':
      return 'TLS certificate verification failed for the IP check endpoint.';
    case 'RESPONSE_TOO_LARGE':
      return 'IP check endpoint response exceeded size limit.';
    case 'INVALID_RESPONSE':
      return 'IP check endpoint returned an invalid response.';
    case 'CANCELLED':
      return 'SOCKS5 diagnostic request was cancelled.';
    default:
      return 'SOCKS5 proxy connection failed.';
  }
}

class Socks5DiagnosticRunner {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.socksClient = options.socksClient || SocksClient;
    this.tlsConnect = options.tlsConnect || tls.connect;
    this.directIpFetcher = options.directIpFetcher || fetchDirectPublicIp;
    this.inFlight = false;
  }

  isRunning() {
    return this.inFlight;
  }

  async run({ signal, proxyId } = {}) {
    if (this.inFlight) {
      return {
        ok: false,
        busy: true,
        error: 'A SOCKS5 diagnostic test is already in progress. Try again shortly.',
      };
    }

    if (!isProxyConfigured(this.env)) {
      return {
        ok: false,
        proxyReachable: false,
        proxyPublicIp: null,
        directPublicIp: null,
        ipsDiffer: false,
        durationMs: 0,
        error: mapSafeError('NOT_CONFIGURED'),
      };
    }

    const proxyConfig = getSocks5Config(proxyId, this.env);
    if (!proxyConfig) {
      return {
        ok: false,
        proxyReachable: false,
        proxyPublicIp: null,
        directPublicIp: null,
        ipsDiffer: false,
        durationMs: 0,
        error: mapSafeError('NOT_FOUND'),
      };
    }

    this.inFlight = true;
    const startedAt = Date.now();
    try {
      const [directPublicIp, proxyResult] = await Promise.all([
        this.directIpFetcher({ timeoutMs: DIRECT_TIMEOUT_MS, signal }),
        fetchProxiedPublicIp({
          proxyConfig,
          timeoutMs: proxyConfig.timeout,
          signal,
          socksClient: this.socksClient,
          tlsConnect: this.tlsConnect,
        }),
      ]);

      const durationMs = Math.max(0, Date.now() - startedAt);

      if (!proxyResult.ok) {
        return {
          ok: true,
          proxyId: proxyConfig.id,
          proxyReachable: false,
          proxyPublicIp: null,
          directPublicIp: directPublicIp || null,
          ipsDiffer: false,
          durationMs,
          error: mapSafeError(proxyResult.errorCode),
        };
      }

      const proxyPublicIp = proxyResult.ip;
      const ipsDiffer = Boolean(proxyPublicIp && directPublicIp && proxyPublicIp !== directPublicIp);

      return {
        ok: true,
        proxyId: proxyConfig.id,
        proxyReachable: true,
        proxyPublicIp,
        directPublicIp: directPublicIp || null,
        ipsDiffer,
        durationMs,
      };
    } finally {
      this.inFlight = false;
    }
  }
}

function isLoopbackAddress(remoteAddress) {
  const addr = String(remoteAddress || '').trim();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function createProxyDiagnosticRouter({ auth, runner }) {
  const express = require('express');
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const requireLocalAdmin = (req, res, next) => {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      return res.status(403).json({
        ok: false,
        message: 'SOCKS5 diagnostic endpoint is restricted to local administrator requests.',
      });
    }
    return next();
  };

  router.get(
    '/list',
    requireLocalAdmin,
    (req, res, next) => auth.requireAuth(req, res, next),
    (_req, res) => {
      res.json({
        ok: true,
        proxies: listSanitizedProxies(runner.env),
      });
    }
  );

  router.post(
    '/test',
    requireLocalAdmin,
    (req, res, next) => auth.requireAuth(req, res, next),
    (req, res, next) => auth.requireCsrf(req, res, next),
    async (req, res) => {
      if (runner.isRunning()) {
        return res.status(429).json({
          ok: false,
          message: 'A SOCKS5 diagnostic test is already in progress. Try again shortly.',
        });
      }

      // Cancel in-flight sockets if the client disconnects early
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once('close', onClose);

      try {
        // Deliberately ignore any host/port/destination in req.body; accept only optional proxyId
        const proxyId = typeof req.body?.proxyId === 'string' ? req.body.proxyId.trim() : undefined;
        const result = await runner.run({ signal: controller.signal, proxyId });
        if (result.busy) {
          return res.status(429).json({ ok: false, message: result.error });
        }
        return res.status(200).json(result);
      } finally {
        res.removeListener('close', onClose);
      }
    }
  );

  return router;
}

module.exports = {
  TARGET_HOST,
  TARGET_PORT,
  TARGET_PATH,
  MAX_RESPONSE_BYTES,
  Socks5DiagnosticRunner,
  createProxyDiagnosticRouter,
  isLoopbackAddress,
  parseHttpResponseBody,
  parseIpFromHttpBody,
};
