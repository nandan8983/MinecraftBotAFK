const net = require('net');
const JavaBotAdapter = require('./adapters/javaBot');
const BedrockBotAdapter = require('./adapters/bedrockBot');

const MAX_BOTS = Number(process.env.MAX_BOTS) || 10;
const IDLE_TIMEOUT_MS = Number(process.env.IDLE_TIMEOUT_MS) || 30 * 60 * 1000;
const ALLOW_LOCAL_SERVERS = String(process.env.ALLOW_LOCAL_SERVERS || 'false').toLowerCase() === 'true';

function isPrivateOrLocalHost(host) {
  let lower = String(host || '').trim().toLowerCase();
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

function validateConnectInput({ host, port, username, serverType }) {
  const type = String(serverType || '').toLowerCase();
  if (type !== 'java' && type !== 'bedrock') {
    return { ok: false, message: 'Server type must be "java" or "bedrock".' };
  }

  const cleanHost = String(host || '').trim();
  if (!cleanHost || cleanHost.length > 253 || /\s/.test(cleanHost)) {
    return { ok: false, message: 'Enter a valid server IP or hostname.' };
  }

  if (!ALLOW_LOCAL_SERVERS && isPrivateOrLocalHost(cleanHost)) {
    return {
      ok: false,
      message: 'Private/local addresses are blocked by default. Set ALLOW_LOCAL_SERVERS=true in .env to test locally.',
    };
  }

  const defaultPort = type === 'java' ? 25565 : 19132;
  const cleanPort = port ? Number(port) : defaultPort;
  if (!Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
    return { ok: false, message: 'Port must be an integer between 1 and 65535.' };
  }

  const cleanUsername = String(username || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(cleanUsername)) {
    return { ok: false, message: 'Username must be 3-16 characters (letters, numbers, underscore).' };
  }

  return { ok: true, serverType: type, host: cleanHost, port: cleanPort, username: cleanUsername };
}

class SessionManager {
  constructor(io) {
    this.io = io;
    this.sessions = new Map();

    // Clean up idle disconnected sessions periodically
    this.cleanupTimer = setInterval(() => this._cleanupIdle(), 60 * 1000);
    if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
  }

  getOrCreateSession(sessionId) {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        bot: null,
        mode: 'manual', // 'manual' | 'ai'
        history: [],
        logs: [],
        chats: [],
        lastActive: Date.now(),
        lastGeminiCall: 0,
      };
      this.sessions.set(sessionId, session);
    }
    session.lastActive = Date.now();
    return session;
  }

  countActiveBots() {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.bot && (s.bot.connected || s.bot.connecting)) count++;
    }
    return count;
  }

  _emit(sessionId, event, payload) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (event === 'log') {
      session.logs.push({ time: new Date().toISOString(), ...payload });
      if (session.logs.length > 100) session.logs.shift();
    } else if (event === 'chat') {
      session.chats.push({ time: new Date().toISOString(), ...payload });
      if (session.chats.length > 100) session.chats.shift();
    } else if (event === 'status' || event === 'disconnected') {
      this.io.emit('bots:count', { activeBots: this.countActiveBots(), maxBots: MAX_BOTS });
    }
    this.io.to(sessionId).emit(event, payload);
  }

  getSnapshot(sessionId) {
    const session = this.getOrCreateSession(sessionId);
    return {
      sessionId: session.id,
      mode: session.mode,
      activeBots: this.countActiveBots(),
      maxBots: MAX_BOTS,
      status: session.bot
        ? session.bot.getStatus()
        : {
            type: null,
            connected: false,
            connecting: false,
            host: null,
            port: null,
            username: null,
            health: null,
            food: null,
            position: null,
            players: 0,
            viewerPort: null,
            viewerNote: null,
          },
      logs: session.logs.slice(-40),
      chats: session.chats.slice(-40),
      geminiEnabled: Boolean(process.env.GEMINI_API_KEY),
    };
  }

  setMode(sessionId, mode) {
    const session = this.getOrCreateSession(sessionId);
    if (mode !== 'manual' && mode !== 'ai') {
      return { ok: false, message: 'Mode must be "manual" or "ai".' };
    }
    session.mode = mode;
    this._emit(sessionId, 'mode', { mode });
    this._emit(sessionId, 'log', { level: 'info', message: `Control mode switched to ${mode.toUpperCase()}.` });
    return { ok: true, mode };
  }

  async connectBot(sessionId, params) {
    const session = this.getOrCreateSession(sessionId);
    const checked = validateConnectInput(params);
    if (!checked.ok) return checked;

    if (session.bot) {
      await session.bot.disconnect();
      session.bot = null;
    }

    if (this.countActiveBots() >= MAX_BOTS) {
      return { ok: false, message: `Server bot limit reached (${MAX_BOTS}). Try again later.` };
    }

    const emit = (event, payload) => this._emit(sessionId, event, payload);
    const adapterParams = {
      host: checked.host,
      port: checked.port,
      username: checked.username,
      offline: params.offline !== false,
      version: params.version || undefined,
      emit,
    };

    const adapter =
      checked.serverType === 'java'
        ? new JavaBotAdapter(adapterParams)
        : new BedrockBotAdapter(adapterParams);

    session.bot = adapter;
    const result = await adapter.connect();
    this._emit(sessionId, 'status', adapter.getStatus());
    return result;
  }

  async disconnectBot(sessionId) {
    const session = this.getOrCreateSession(sessionId);
    if (!session.bot) {
      return { ok: true, message: 'No bot connected.' };
    }
    const res = await session.bot.disconnect();
    session.bot = null;
    this._emit(sessionId, 'status', this.getSnapshot(sessionId).status);
    this._emit(sessionId, 'log', { level: 'info', message: 'Bot disconnected by user.' });
    return res;
  }

  async runAction(sessionId, action, args = {}) {
    const session = this.getOrCreateSession(sessionId);
    if (!session.bot) {
      return { ok: false, message: 'No bot is connected. Connect to a server first.' };
    }

    switch (action) {
      case 'move':
        return session.bot.move(args.direction, args.durationMs);
      case 'jump':
        return session.bot.jump();
      case 'look':
        return session.bot.look(args.yawDelta, args.pitchDelta);
      case 'chat':
        return session.bot.chat(args.message);
      case 'stop':
        return session.bot.stop();
      case 'getStatus':
        return { ok: true, status: session.bot.getStatus() };
      case 'getInventory':
        return session.bot.getInventory();
      case 'mineBlock':
        return session.bot.mineBlock(args.blockName, args.count);
      case 'breakTree':
        return session.bot.breakTree(args.count);
      case 'craftItem':
        return session.bot.craftItem(args.itemName, args.count);
      default:
        return { ok: false, message: `Unknown action "${action}".` };
    }
  }

  _cleanupIdle() {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (now - session.lastActive > IDLE_TIMEOUT_MS) {
        if (session.bot) {
          session.bot.disconnect().catch(() => {});
        }
        this.sessions.delete(id);
      }
    }
  }
}

module.exports = SessionManager;
