const { createClient } = require('bedrock-protocol');
const { stripColorCodes, normalizeDirection } = require('./base');

class BedrockBotAdapter {
  constructor({ host, port, username, offline = true, emit }) {
    this.type = 'bedrock';
    this.host = host;
    this.port = Number(port) || 19132;
    this.username = username;
    this.offline = offline;
    this.emit = emit;

    this.bot = null;
    this.connected = false;
    this.connecting = false;
    this.status = {
      type: 'bedrock',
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

  async connect() {
    if (this.connected || this.connecting) {
      return { ok: false, message: 'Bot is already connecting or connected.' };
    }

    this.connecting = true;
    this._pushStatus({ connecting: true, connected: false });
    this.emit('log', {
      level: 'info',
      message: `Connecting Bedrock bot "${this.username}" to ${this.host}:${this.port}...`,
    });

    const options = {
      host: this.host,
      port: this.port,
      username: this.username,
      offline: this.offline,
      connectTimeout: 10000,
    };
    if (!this.offline) {
      options.authTitle = '00000000441cc96b';
      options.flow = 'live';
    }

    try {
      this.bot = createClient(options);
    } catch (err) {
      this.connecting = false;
      this._pushStatus({ connecting: false, connected: false });
      this.emit('log', { level: 'error', message: `Failed to create Bedrock bot: ${err.message}` });
      return { ok: false, message: err.message };
    }

    this.bot.on('packet', (packet) => {
      const name = packet?.data?.name;
      const params = packet?.data?.params;
      if (name === 'chunk_radius_update' && params) {
        this.emit('log', { level: 'info', message: `Render distance updated: ${params.chunk_radius} chunks.` });
      } else if (name === 'update_attributes' && Array.isArray(params?.attributes)) {
        let changed = false;
        for (const attr of params.attributes) {
          if (attr.name === 'minecraft:health') {
            this.status.health = Math.round(attr.current * 10) / 10;
            changed = true;
          } else if (attr.name === 'minecraft:player.hunger') {
            this.status.food = Math.round(attr.current * 10) / 10;
            changed = true;
          }
        }
        if (changed) this._pushStatus();
      } else if (name === 'player_list' && params?.records?.type === 'add') {
        const count = Number(params.records.records_count);
        if (Number.isFinite(count)) this._pushStatus({ players: count });
      }
    });

    this.bot.on('join', () => {
      this.emit('log', { level: 'info', message: `${this.username} joined the Bedrock server.` });
    });

    this.bot.on('spawn', () => {
      this.connected = true;
      this.connecting = false;
      this._pushStatus({ connected: true, connecting: false });
      this.emit('log', { level: 'success', message: `${this.username} spawned (Bedrock AFK active).` });
    });

    this.bot.on('text', (packet) => {
      const message = stripColorCodes(packet?.message || '');
      const sender = stripColorCodes(packet?.source_name || 'server');
      if (message) {
        this.emit('chat', { sender, message, source: 'server' });
      }
    });

    this.bot.on('disconnect', (packet) => {
      const reason = packet?.message || 'disconnected';
      this.emit('log', { level: 'warn', message: `Bedrock disconnect: ${stripColorCodes(String(reason))}` });
    });

    this.bot.on('error', (err) => {
      const msg = err?.message || String(err);
      let hint = '';
      if (msg.includes('Ping timed out')) {
        hint = ' (No Bedrock UDP response — check if the server is online, or try Java Edition if this port is a Java TCP port.)';
        this.connecting = false;
        this._pushStatus({ connecting: false, connected: false });
      }
      this.emit('log', { level: 'error', message: `Bedrock bot error: ${msg}${hint}` });
    });

    this.bot.on('close', () => {
      this.connected = false;
      this.connecting = false;
      this._pushStatus({ connected: false, connecting: false });
      this.emit('log', { level: 'warn', message: 'Bedrock connection closed.' });
      this.emit('disconnected', { reason: 'closed' });
    });

    return { ok: true, message: `Connecting to Bedrock server ${this.host}:${this.port} as ${this.username}.` };
  }

  async move(direction) {
    const dir = normalizeDirection(direction);
    if (!dir) return { ok: false, message: `Invalid direction "${direction}".` };
    return {
      ok: false,
      message: 'Bedrock prototype supports AFK, status, and chat. Movement requires raw Bedrock auth_input packets (use Java for full movement).',
    };
  }

  async jump() {
    return {
      ok: false,
      message: 'Jump is not supported on the Bedrock prototype yet (use Java for full control).',
    };
  }

  async look() {
    return {
      ok: false,
      message: 'Look control is not supported on the Bedrock prototype yet (use Java for full control).',
    };
  }

  async chat(message) {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    const text = String(message || '').trim().slice(0, 256);
    if (!text) return { ok: false, message: 'Empty chat message.' };
    try {
      this.bot.queue('text', {
        type: 'chat',
        needs_translation: false,
        source_name: this.username,
        xuid: '',
        platform_chat_id: '',
        message: text,
      });
      this.emit('chat', { sender: this.username, message: text, source: 'bot' });
      return { ok: true, message: `Sent chat: "${text}"` };
    } catch (err) {
      return { ok: false, message: `Failed to send chat: ${err.message}` };
    }
  }

  async stop() {
    return { ok: true, message: 'Bedrock bot stopped (AFK mode idle).' };
  }

  async getInventory() {
    return { ok: false, message: 'Inventory inspection is not supported on the Bedrock prototype yet.', items: [] };
  }

  async mineBlock() {
    return { ok: false, message: 'Mining blocks is not supported on the Bedrock prototype yet (use Java Edition).' };
  }

  async breakTree() {
    return { ok: false, message: 'Breaking trees is not supported on the Bedrock prototype yet (use Java Edition).' };
  }

  async craftItem() {
    return { ok: false, message: 'Crafting items is not supported on the Bedrock prototype yet (use Java Edition).' };
  }

  async equipItem() {
    return { ok: false, message: 'Equipping items is not supported on the Bedrock prototype yet (use Java Edition).' };
  }

  async moveInventorySlot() {
    return { ok: false, message: 'Moving inventory slots is not supported on the Bedrock prototype yet (use Java Edition).' };
  }

  async disconnect() {
    if (this.bot) {
      try {
        this.bot.disconnect();
      } catch (_) {
        // ignore
      }
      try {
        this.bot.close();
      } catch (_) {
        // ignore
      }
      this.bot = null;
    }
    this.connected = false;
    this.connecting = false;
    this._pushStatus({ connected: false, connecting: false });
    return { ok: true, message: 'Disconnected Bedrock bot.' };
  }

  getStatus() {
    return { ...this.status };
  }
}

module.exports = BedrockBotAdapter;
