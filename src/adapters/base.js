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

module.exports = {
  stripColorCodes,
  normalizeDirection,
  clampDuration,
};
