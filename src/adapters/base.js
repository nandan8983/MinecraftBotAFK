const net = require('net');

function stripColorCodes(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/§[0-9A-FK-OR]/gi, '');
}

const VALID_DIRECTIONS = new Set(['forward', 'back', 'left', 'right']);

function normalizeDirection(dir) {
  const value = String(dir || '').trim().toLowerCase();
  if (!VALID_DIRECTIONS.has(value)) return null;
  return value;
}

function clampDuration(durationMs, fallback = 1000) {
  const n = Number(durationMs);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.round(n), 150), 10000);
}

function isPrivateOrLocalHost(host) {
  let lower = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.local')) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (lower.startsWith('::ffff:')) {
    lower = lower.slice(7);
  }

  if (net.isIP(lower) === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
  }
  if (net.isIP(lower) === 6) {
    if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

module.exports = {
  stripColorCodes,
  normalizeDirection,
  clampDuration,
  isPrivateOrLocalHost,
};
