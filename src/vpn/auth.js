const crypto = require('crypto');

const COOKIE_NAME = 'vpn_sid';
const PBKDF2_ITERATIONS = 120000;
const PBKDF2_KEYLEN = 64;
const PBKDF2_DIGEST = 'sha512';

const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const RATE_LIMIT_MAX_ATTEMPTS = 5;

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex'), iterations = PBKDF2_ITERATIONS) {
  const derived = crypto.pbkdf2Sync(String(password), salt, iterations, PBKDF2_KEYLEN, PBKDF2_DIGEST).toString('hex');
  return `pbkdf2$${PBKDF2_DIGEST}$${iterations}$${salt}$${derived}`;
}

function verifyPassword(password, encodedHash) {
  if (!password || !encodedHash || typeof encodedHash !== 'string') return false;
  const parts = encodedHash.split('$');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2') return false;
  const [, digest, iterStr, salt, expectedHex] = parts;
  const iterations = Number(iterStr);
  if (!Number.isInteger(iterations) || iterations < 10000 || !salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.pbkdf2Sync(String(password), salt, iterations, expected.length, digest);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class VpnAuth {
  constructor(options = {}) {
    this.sessionTtlMs = Number(options.sessionTtlMs || process.env.VPN_SESSION_TTL_MS) || DEFAULT_SESSION_TTL_MS;
    this.secureCookie = String(options.secureCookie ?? process.env.VPN_COOKIE_SECURE ?? 'false').toLowerCase() === 'true';
    this.sessions = new Map();
    this.failedAttempts = new Map();

    const envHash = options.adminHash ?? process.env.VPN_ADMIN_HASH;
    const envPassword = options.adminPassword ?? process.env.VPN_ADMIN_PASSWORD;

    if (envHash && envHash.startsWith('pbkdf2$')) {
      this.passwordHash = envHash.trim();
    } else if (envPassword && String(envPassword).trim().length >= 8) {
      this.passwordHash = hashPassword(String(envPassword).trim());
    } else {
      this.passwordHash = null;
    }

    this._cleanupTimer = setInterval(() => this._cleanup(), 5 * 60 * 1000);
    if (typeof this._cleanupTimer.unref === 'function') this._cleanupTimer.unref();
  }

  isConfigured() {
    return Boolean(this.passwordHash);
  }

  _cleanup() {
    const now = Date.now();
    for (const [sid, session] of this.sessions.entries()) {
      if (now > session.expiresAt) this.sessions.delete(sid);
    }
    for (const [ip, rec] of this.failedAttempts.entries()) {
      if (now > rec.resetAt) this.failedAttempts.delete(ip);
    }
  }

  _checkRateLimit(clientKey) {
    const now = Date.now();
    const rec = this.failedAttempts.get(clientKey);
    if (!rec || now > rec.resetAt) {
      return { blocked: false, remaining: RATE_LIMIT_MAX_ATTEMPTS };
    }
    if (rec.count >= RATE_LIMIT_MAX_ATTEMPTS) {
      return { blocked: true, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
    }
    return { blocked: false, remaining: RATE_LIMIT_MAX_ATTEMPTS - rec.count };
  }

  _recordFailure(clientKey) {
    const now = Date.now();
    const rec = this.failedAttempts.get(clientKey);
    if (!rec || now > rec.resetAt) {
      this.failedAttempts.set(clientKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  _clearFailures(clientKey) {
    this.failedAttempts.delete(clientKey);
  }

  login(password, clientKey = 'unknown') {
    if (!this.isConfigured()) {
      return {
        ok: false,
        status: 503,
        message: 'VPN authentication is not configured. Set VPN_ADMIN_PASSWORD (min 8 chars) or VPN_ADMIN_HASH in .env.',
      };
    }

    const limit = this._checkRateLimit(clientKey);
    if (limit.blocked) {
      return {
        ok: false,
        status: 429,
        message: `Too many failed login attempts. Try again in ${limit.retryAfterSec}s.`,
      };
    }

    if (!verifyPassword(password, this.passwordHash)) {
      this._recordFailure(clientKey);
      return { ok: false, status: 401, message: 'Invalid VPN admin password.' };
    }

    this._clearFailures(clientKey);
    const sid = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const session = {
      sid,
      csrfToken,
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.sessions.set(sid, session);
    return { ok: true, status: 200, session };
  }

  logout(sid) {
    if (sid) this.sessions.delete(sid);
  }

  getSessionFromRequest(req) {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[COOKIE_NAME];
    if (!sid) return null;
    const session = this.sessions.get(sid);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(sid);
      return null;
    }
    session.expiresAt = Date.now() + this.sessionTtlMs;
    return session;
  }

  buildSetCookieHeader(sid) {
    const maxAgeSec = Math.floor(this.sessionTtlMs / 1000);
    const parts = [
      `${COOKIE_NAME}=${encodeURIComponent(sid)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
    ];
    if (this.secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  buildClearCookieHeader() {
    const parts = [
      `${COOKIE_NAME}=`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      'Max-Age=0',
    ];
    if (this.secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  requireAuth(req, res, next) {
    if (!this.isConfigured()) {
      return res.status(503).json({
        ok: false,
        message: 'VPN authentication is not configured. Set VPN_ADMIN_PASSWORD (min 8 chars) or VPN_ADMIN_HASH in .env.',
      });
    }
    const session = this.getSessionFromRequest(req);
    if (!session) {
      return res.status(401).json({ ok: false, message: 'Authentication required.' });
    }
    req.vpnSession = session;
    return next();
  }

  requireCsrf(req, res, next) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    const session = req.vpnSession;
    if (!session) {
      return res.status(401).json({ ok: false, message: 'Authentication required.' });
    }

    // Same-origin check if Origin header is supplied
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host) {
      try {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          return res.status(403).json({ ok: false, message: 'Cross-origin request rejected.' });
        }
      } catch {
        return res.status(403).json({ ok: false, message: 'Invalid Origin header.' });
      }
    }

    const headerToken = req.headers['x-csrf-token'];
    if (!safeEqualString(String(headerToken || ''), session.csrfToken)) {
      return res.status(403).json({ ok: false, message: 'Invalid or missing CSRF token.' });
    }
    return next();
  }
}

module.exports = {
  VpnAuth,
  hashPassword,
  verifyPassword,
  parseCookies,
  COOKIE_NAME,
};
