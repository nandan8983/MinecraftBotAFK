const net = require('net');
const Module = require('module');
const mineflayer = require('mineflayer');
const { normalizeDirection, clampDuration } = require('./base');

let cachedMineflayerViewer = null;
function loadMineflayerViewer() {
  if (cachedMineflayerViewer) return cachedMineflayerViewer;
  // prismarine-viewer's browser bundle imports `entities.js` which requires `canvas`
  // at module load time, even though the Node server only uses `WorldView`.
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'canvas') {
      try {
        return origLoad.call(this, request, parent, isMain);
      } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND') {
          return { createCanvas: () => ({ getContext: () => ({}) }) };
        }
        throw err;
      }
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    cachedMineflayerViewer = require('prismarine-viewer').mineflayer;
  } finally {
    Module._load = origLoad;
  }
  return cachedMineflayerViewer;
}

const VIEWER_PORT_START = Number(process.env.VIEWER_PORT_START) || 3100;
const VIEWER_PORT_END = VIEWER_PORT_START + 99;
const usedViewerPorts = new Set();

function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port);
  });
}

async function allocateViewerPort() {
  for (let port = VIEWER_PORT_START; port <= VIEWER_PORT_END; port++) {
    if (usedViewerPorts.has(port)) continue;
    if (await isPortFree(port)) {
      usedViewerPorts.add(port);
      return port;
    }
  }
  return null;
}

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
    this.viewerPort = null;
    this.radarTimer = null;
    this.busyAbort = false;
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
      viewerPort: null,
      viewerNote: null,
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

    this.bot.on('spawn', async () => {
      this.connected = true;
      this.connecting = false;
      this._pushStatus({ connected: true, connecting: false });
      this._syncEntityState();
      this.emit('log', { level: 'success', message: `${this.username} spawned in the world.` });
      this._startRadar();
      await this._startViewer();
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
      const msg = err?.message || String(err);
      if (this._lastErrorMsg === msg && Date.now() - (this._lastErrorAt || 0) < 1000) return;
      this._lastErrorMsg = msg;
      this._lastErrorAt = Date.now();

      let hint = '';
      if (msg.includes('ENOTFOUND')) {
        hint = ' (Domain not found — check the server hostname spelling.)';
      } else if (msg.includes('ETIMEDOUT')) {
        hint = ' (Connection timed out — check IP, port, firewall, or whether the server is online.)';
      } else if (msg.includes('ECONNREFUSED')) {
        hint = ' (Connection refused — wrong port or server is offline.)';
      } else if (msg.includes('No data available for version')) {
        hint = ' (This Minecraft version is newer than mineflayer/minecraft-data supports. Latest supported Java version is 26.1.)';
      }
      this.emit('log', { level: 'error', message: `Java bot error: ${msg}${hint}` });
    });

    this.bot.on('end', (reason) => {
      this._clearStopTimer();
      this._stopRadar();
      this._stopViewer();
      this.connected = false;
      this.connecting = false;
      this._pushStatus({ connected: false, connecting: false, viewerPort: null, viewerNote: null });
      this.emit('log', { level: 'warn', message: `Disconnected (${reason || 'connection ended'}).` });
      this.emit('disconnected', { reason: reason || 'ended' });
    });

    return { ok: true, message: `Connecting to Java server ${this.host}:${this.port} as ${this.username}.` };
  }

  async _startViewer() {
    if (!this.bot || this.viewerPort) return;
    try {
      const { getVersion } = require('prismarine-viewer/viewer/lib/version');
      const viewerVersion = this.bot.version ? getVersion(this.bot.version) : null;
      if (!viewerVersion) {
        const note = `3D viewer does not have textures for Minecraft ${this.bot.version || 'unknown'} yet (supports 1.8.8–1.21.4). Bot is connected and playable via controls/chat/AI.`;
        this._pushStatus({ viewerPort: null, viewerNote: note });
        this.emit('log', { level: 'warn', message: note });
        return;
      }

      const port = await allocateViewerPort();
      if (!port) {
        this._pushStatus({ viewerPort: null, viewerNote: 'No free port available for 3D bot perspective.' });
        this.emit('log', { level: 'warn', message: 'No free port available for 3D bot perspective.' });
        return;
      }
      const mineflayerViewer = loadMineflayerViewer();
      mineflayerViewer(this.bot, {
        port,
        firstPerson: true,
        viewDistance: Number(process.env.VIEWER_DISTANCE) || 4,
      });
      this.viewerPort = port;
      this._pushStatus({ viewerPort: port, viewerNote: null });
      this.emit('log', { level: 'info', message: `3D bot perspective live on port ${port} (MC ${this.bot.version}).` });
    } catch (err) {
      this._stopViewer();
      this._pushStatus({ viewerPort: null, viewerNote: `Could not start 3D viewer: ${err.message}` });
      this.emit('log', { level: 'warn', message: `Could not start 3D viewer: ${err.message}` });
    }
  }

  _stopViewer() {
    if (this.bot && this.bot.viewer && typeof this.bot.viewer.close === 'function') {
      try {
        this.bot.viewer.close();
      } catch (_) {
        // ignore
      }
    }
    if (this.viewerPort) {
      usedViewerPorts.delete(this.viewerPort);
      this.viewerPort = null;
    }
  }

  _startRadar() {
    this._stopRadar();
    this.radarTimer = setInterval(() => this._emitRadar(), 800);
    if (typeof this.radarTimer.unref === 'function') this.radarTimer.unref();
    this._emitRadar();
  }

  _stopRadar() {
    if (this.radarTimer) {
      clearInterval(this.radarTimer);
      this.radarTimer = null;
    }
  }

  _classifyBlock(blockName) {
    if (!blockName || blockName === 'air' || blockName === 'cave_air' || blockName === 'void_air') return 0;
    if (blockName.includes('water')) return 2;
    if (blockName.includes('lava')) return 6;
    if (blockName.includes('_log') || blockName.includes('_wood') || blockName.includes('stem')) return 3;
    if (blockName.includes('leaves')) return 4;
    if (blockName.includes('crafting_table') || blockName.includes('furnace') || blockName.includes('chest')) return 5;
    if (blockName.includes('grass') || blockName.includes('dirt') || blockName.includes('podzol')) return 1;
    if (blockName.includes('sand') || blockName.includes('gravel')) return 7;
    if (blockName.includes('stone') || blockName.includes('cobble') || blockName.includes('ore')) return 8;
    return 9;
  }

  _emitRadar() {
    if (!this.bot || !this.connected || !this.bot.entity) return;
    try {
      const pos = this.bot.entity.position;
      const bx = Math.floor(pos.x);
      const by = Math.floor(pos.y);
      const bz = Math.floor(pos.z);
      const radius = 10; // 21x21 grid
      const cells = [];

      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          let code = 0;
          // Scan from slightly above head down to 4 blocks below feet to capture trees & ground
          for (let dy = 3; dy >= -4; dy--) {
            const b = this.bot.blockAt(pos.offset(dx, dy, dz));
            if (b && b.name && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') {
              code = this._classifyBlock(b.name);
              break;
            }
          }
          cells.push(code);
        }
      }

      const entities = [];
      for (const e of Object.values(this.bot.entities || {})) {
        if (!e || e === this.bot.entity || !e.position) continue;
        const dx = e.position.x - pos.x;
        const dz = e.position.z - pos.z;
        if (Math.abs(dx) <= radius && Math.abs(dz) <= radius) {
          entities.push({
            dx: Math.round(dx * 10) / 10,
            dz: Math.round(dz * 10) / 10,
            type: e.type,
            name: e.username || e.displayName || e.name || 'entity',
          });
        }
      }

      this.emit('radar', {
        radius,
        bx,
        by,
        bz,
        yaw: this.bot.entity.yaw || 0,
        cells,
        entities,
        version: this.bot.version || null,
      });
    } catch (_) {
      // ignore transient world load errors
    }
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
    this.busyAbort = true;
    this._clearStopTimer();
    if (!this.bot) return { ok: true, message: 'Stopped.' };
    try {
      this.bot.stopDigging();
    } catch (_) {
      // ignore
    }
    for (const control of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
      try {
        this.bot.setControlState(control, false);
      } catch (_) {
        // ignore if already disconnected
      }
    }
    return { ok: true, message: 'All movement and digging stopped.' };
  }

  async _walkToward(targetPos, reach = 3.5, timeoutMs = 8000) {
    const start = Date.now();
    this.bot.setControlState('forward', true);
    let lastDist = Infinity;
    let stuckCount = 0;

    try {
      while (Date.now() - start < timeoutMs) {
        if (!this.bot || !this.connected || this.busyAbort) {
          return false;
        }
        const dist = this.bot.entity.position.distanceTo(targetPos);
        if (dist <= reach) return true;

        await this.bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true);

        if (Math.abs(lastDist - dist) < 0.08) {
          stuckCount++;
          // Jump over 1-block ledges when stuck
          this.bot.setControlState('jump', true);
          if (stuckCount > 12) return false;
        } else {
          stuckCount = 0;
          this.bot.setControlState('jump', false);
        }
        lastDist = dist;
        await new Promise((r) => setTimeout(r, 200));
      }
      return this.bot.entity.position.distanceTo(targetPos) <= reach + 0.5;
    } finally {
      if (this.bot) {
        this.bot.setControlState('forward', false);
        this.bot.setControlState('jump', false);
      }
    }
  }

  async getInventory() {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.', items: [] };
    }
    const items = this.bot.inventory.items().map((it) => ({
      name: it.name,
      count: it.count,
    }));
    if (items.length === 0) {
      return { ok: true, message: 'Inventory is empty.', items: [] };
    }
    const summary = items.map((i) => `${i.name} x${i.count}`).join(', ');
    return { ok: true, message: `Inventory: ${summary}`, items };
  }

  async mineBlock(blockName, count = 1) {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    const cleanName = String(blockName || '').trim().toLowerCase();
    if (!cleanName) {
      return { ok: false, message: 'Specify a block name to mine (e.g., oak_log, dirt, stone).' };
    }
    const targetCount = Math.min(Math.max(Math.round(Number(count) || 1), 1), 8);
    this.busyAbort = false;

    const matcher =
      cleanName === 'log' || cleanName === 'tree' || cleanName === 'wood'
        ? (block) => block && block.name && (block.name.endsWith('_log') || block.name.endsWith('_stem'))
        : (block) => block && block.name && block.name.includes(cleanName);

    let mined = 0;
    let lastBlockName = '';

    for (let i = 0; i < targetCount; i++) {
      if (this.busyAbort) break;
      const block = this.bot.findBlock({
        matching: matcher,
        maxDistance: 32,
      });
      if (!block) {
        if (mined === 0) {
          return { ok: false, message: `No "${cleanName}" block found within 32 blocks.` };
        }
        break;
      }

      lastBlockName = block.name;
      this.emit('log', { level: 'info', message: `Walking to ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z})...` });
      const reached = await this._walkToward(block.position, 4.0, 9000);
      if (this.busyAbort) break;

      if (!reached) {
        return {
          ok: mined > 0,
          message: mined > 0
            ? `Mined ${mined}x ${lastBlockName}, but could not reach the next one.`
            : `Found ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}) but could not walk close enough.`,
        };
      }

      try {
        await this.bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);
        if (!this.bot.canDigBlock(block)) {
          return { ok: mined > 0, message: `Cannot dig ${block.name} (out of reach or protected).` };
        }
        await this.bot.dig(block);
        mined++;
        this.emit('log', { level: 'success', message: `Broke ${block.name} (${mined}/${targetCount}).` });
        // Brief pause + nudge toward drop so bot collects it
        await this._walkToward(block.position, 1.2, 1500);
        await new Promise((r) => setTimeout(r, 300));
      } catch (err) {
        return {
          ok: mined > 0,
          message: `Failed while digging ${block.name}: ${err.message}`,
        };
      }
    }

    this._syncEntityState();
    return { ok: true, message: `Successfully broke ${mined}x ${lastBlockName}.` };
  }

  async breakTree(count = 1) {
    return this.mineBlock('log', count);
  }

  async craftItem(itemName, count = 1) {
    if (!this.connected || !this.bot) {
      return { ok: false, message: 'Bot is not connected.' };
    }
    const cleanName = String(itemName || '').trim().toLowerCase().replace(/\s+/g, '_');
    const amount = Math.min(Math.max(Math.round(Number(count) || 1), 1), 16);
    const mcData = this.bot.registry;
    if (!mcData) {
      return { ok: false, message: 'Minecraft item registry is not loaded.' };
    }

    // Convenience: if crafting a crafting_table and no planks exist, craft planks from any log first
    if (cleanName === 'crafting_table') {
      const hasPlanks = this.bot.inventory.items().some((it) => it.name.endsWith('_planks') && it.count >= 4);
      if (!hasPlanks) {
        const logItem = this.bot.inventory.items().find((it) => it.name.endsWith('_log') && it.count >= 1);
        if (logItem) {
          const plankName = logItem.name.replace(/_log$/, '_planks');
          const plankRes = await this.craftItem(plankName, 1);
          if (!plankRes.ok) {
            return { ok: false, message: `Tried crafting ${plankName} first, failed: ${plankRes.message}` };
          }
          this.emit('log', { level: 'info', message: `Auto-crafted ${plankName} from ${logItem.name}.` });
        } else {
          return {
            ok: false,
            message: 'Need 4 planks or at least 1 log in inventory to craft a crafting_table. Try "Break Tree" first.',
          };
        }
      }
    }

    const item = mcData.itemsByName[cleanName];
    if (!item) {
      return { ok: false, message: `Unknown item "${cleanName}". Use Minecraft item IDs like oak_planks or crafting_table.` };
    }

    const craftingTable = this.bot.findBlock({
      matching: (b) => b && b.name === 'crafting_table',
      maxDistance: 5,
    });

    let recipes = this.bot.recipesFor(item.id, null, 1, craftingTable || null);
    if (!recipes || recipes.length === 0) {
      // Fallback: check if it only works without a crafting table (2x2)
      recipes = this.bot.recipesFor(item.id, null, 1, null);
    }

    if (!recipes || recipes.length === 0) {
      return {
        ok: false,
        message: `Cannot craft "${cleanName}" right now — missing ingredients or need a nearby crafting_table.`,
      };
    }

    try {
      await this.bot.craft(recipes[0], amount, craftingTable || null);
      this.emit('log', { level: 'success', message: `Crafted ${cleanName} x${amount}.` });
      return { ok: true, message: `Crafted ${cleanName} x${amount}!` };
    } catch (err) {
      return { ok: false, message: `Failed to craft ${cleanName}: ${err.message}` };
    }
  }

  async disconnect() {
    this._clearStopTimer();
    this._stopRadar();
    this._stopViewer();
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
    this._pushStatus({ connected: false, connecting: false, viewerPort: null, viewerNote: null });
    return { ok: true, message: 'Disconnected Java bot.' };
  }

  getStatus() {
    this._syncEntityState();
    return { ...this.status };
  }
}

module.exports = JavaBotAdapter;
