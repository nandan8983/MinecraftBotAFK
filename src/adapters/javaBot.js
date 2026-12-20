const mineflayer = require('mineflayer');
const { normalizeDirection, clampDuration } = require('./base');

class JavaBotAdapter {
  constructor({ host, port, username, offline = true, version, emit }) {
    this.type = 'java';
    this.host = host;
    this.port = Number(port) || 25565;
    this.username = username;
    this.offline = offline;
    this.version = version || false;
    this.emit = emit;

    this.bot = null;
    this.connected = false;
    this.connecting = false;
    this.stopTimer = null;
    this.status = {
      type: 'java',
      connected: false,
      connecting: false,
      host: this.host,
      port: this.port,
      username: this.username,
      health: null,
      food: null,
      position: null,
      yaw: 0,
      pitch: 0,
      players: 0,
    };
  }

  _pushStatus(patch = {}) {
    Object.assign(this.status, patch);
    this.emit('status', { ...this.status });
  }

  _syncEntityState() {
    if (!this.bot) return;
    const pos = this.bot.entity?.position;
    this._pushStatus({
      health: typeof this.bot.health === 'number' ? Math.round(this.bot.health * 10) / 10 : null,
      food: typeof this.bot.food === 'number' ? Math.round(this.bot.food * 10) / 10 : null,
      position: pos
        ? {
            x: Math.round(pos.x * 10) / 10,
            y: Math.round(pos.y * 10) / 10,
            z: Math.round(pos.z * 10) / 10,
          }
        : null,
      yaw: this.bot.entity?.yaw ?? 0,
      pitch: this.bot.entity?.pitch ?? 0,
      players: Object.keys(this.bot.players || {}).length,
    });
  }

  async connect() {
    if (this.connected || this.connecting) {
      return { ok: false, message: 'Bot is already connecting or connected.' };
    }

    this.connecting = true;
    this._pushStatus({ connecting: true, connected: false });
    this.emit('log', { level: 'info', message: `Connecting Java bot "${this.username}" to ${this.host}:${this.port}...` });

    const options = {
      host: this.host,
      port: this.port,
      username: this.username,
      auth: this.offline ? 'offline' : 'microsoft',
    };
    if (this.version) options.version = this.version;

    try {
      this.bot = mineflayer.createBot(options);
    } catch (err) {
      this.connecting = false;
      this._pushStatus({ connecting: false, connected: false });
      this.emit('log', { level: 'error', message: `Failed to create Java bot: ${err.message}` });
      return { ok: false, message: err.message };
    }

    this.bot.on('login', () => {
      this.emit('log', { level: 'info', message: `${this.username} logged in (Java).` });
    });

    this.bot.on('spawn', () => {
      this.connected = true;
      this.connecting = false;
      this._pushStatus({ connected: true, connecting: false });
      this._syncEntityState();
      this.emit('log', { level: 'success', message: `${this.username} spawned in the world.` });
    });

    this.bot.on('health', () => this._syncEntityState());
    this.bot.on('move', () => {
      if (!this._lastMoveEmit || Date.now() - this._lastMoveEmit > 500) {
        this._lastMoveEmit = Date.now();
        this._syncEntityState();
      }
    });

    this.bot.on('chat', (username, message) => {
      this.emit('chat', { sender: username, message, source: 'server' });
    });

    this.bot.on('kicked', (reason) => {
      this.emit('log', { level: 'warn', message: `Kicked: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}` });
    });

    this.bot.on('error', (err) => {
      this.emit('log', { level: 'error', message: `Java bot error: ${err.message}` });
    });

    this.bot.on('end', (reason) => {
      this._clearStopTimer();
      this.connected = false;
      this.connecting = false;
      this._pushStatus({ connected: false, connecting: false });
      this.emit('log', { level: 'warn', message: `Disconnected (${reason || 'connection ended'}).` });
      this.emit('disconnected', { reason: reason || 'ended' });
    });

    return { ok: true, message: `Connecting to Java server ${this.host}:${this.port} as ${this.username}.` };
  }

  _clearStopTimer() {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  async move(direction, durationMs = 1000) {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    const dir = normalizeDirection(direction);
    if (!dir) {
      return { ok: false, message: `Invalid direction "${direction}". Use forward, back, left, or right.` };
    }
    const duration = clampDuration(durationMs, 1000);
    await this.stop();
    this.bot.setControlState(dir, true);
    this.stopTimer = setTimeout(() => {
      if (this.bot) this.bot.setControlState(dir, false);
      this.stopTimer = null;
      this._syncEntityState();
    }, duration);
    return { ok: true, message: `Moving ${dir} for ${duration}ms.` };
  }

  async jump() {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    this.bot.setControlState('jump', true);
    setTimeout(() => {
      if (this.bot) this.bot.setControlState('jump', false);
    }, 350);
    return { ok: true, message: 'Jumped.' };
  }

  async look(yawDeltaDeg = 0, pitchDeltaDeg = 0) {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    const yawRad = (this.bot.entity.yaw || 0) + (Number(yawDeltaDeg) || 0) * (Math.PI / 180);
    const pitchRad = Math.max(
      -Math.PI / 2,
      Math.min(Math.PI / 2, (this.bot.entity.pitch || 0) + (Number(pitchDeltaDeg) || 0) * (Math.PI / 180))
    );
    await this.bot.look(yawRad, pitchRad, true);
    this._syncEntityState();
    return { ok: true, message: `Turned view (yaw delta ${yawDeltaDeg}°, pitch delta ${pitchDeltaDeg}°).` };
  }

  async chat(message) {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    const text = String(message || '').trim().slice(0, 256);
    if (!text) return { ok: false, message: 'Empty chat message.' };
    this.bot.chat(text);
    this.emit('chat', { sender: this.username, message: text, source: 'bot' });
    return { ok: true, message: `Sent chat: "${text}"` };
  }

  async stop() {
    this._clearStopTimer();
    if (!this.bot) return { ok: true, message: 'Stopped.' };
    for (const control of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
      try {
        this.bot.setControlState(control, false);
      } catch (_) {
        // ignore if already disconnected
      }
    }
    return { ok: true, message: 'All movement stopped.' };
  }

  async disconnect() {
    this._clearStopTimer();
    if (this.bot) {
      try {
        this.bot.quit('Disconnected from web app');
      } catch (_) {
        // ignore
      }
      this.bot = null;
    }
    this.connected = false;
    this.connecting = false;
    this._pushStatus({ connected: false, connecting: false });
    return { ok: true, message: 'Disconnected Java bot.' };
  }

  getStatus() {
    this._syncEntityState();
    return { ...this.status };
  }
}

module.exports = JavaBotAdapter;
