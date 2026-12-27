require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const SessionManager = require('./src/sessionManager');
const { runGeminiCommand } = require('./src/gemini');
const { VpnAuth } = require('./src/vpn/auth');
const { VpnConfigStore } = require('./src/vpn/configStore');
const { WireGuardManager } = require('./src/vpn/wireguardManager');
const { createVpnRouter } = require('./src/vpn/routes');
const { Socks5DiagnosticRunner, createProxyDiagnosticRouter } = require('./src/proxy/socks5Diagnostics');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
const server = http.createServer(app);
const io = new Server(server);

const sessionManager = new SessionManager(io);
const vpnAuth = new VpnAuth();
const vpnConfigStore = new VpnConfigStore();
vpnConfigStore.cleanupAllRuntimeConfigs();
const vpnManager = new WireGuardManager({ configStore: vpnConfigStore });
const proxyDiagnosticRunner = new Socks5DiagnosticRunner();

const vpnIo = io.of('/vpn');
vpnIo.use((socket, next) => {
  const session = vpnAuth.getSessionFromRequest(socket.handshake);
  if (!session) {
    return next(new Error('Authentication required'));
  }
  socket.vpnSession = session;
  return next();
});
vpnIo.on('connection', (socket) => {
  socket.join('vpn_admin');
  socket.emit('vpn:status', vpnManager.getStatus());
});

vpnManager.on('status', (status) => {
  vpnIo.to('vpn_admin').emit('vpn:status', status);
});
vpnManager.on('log', (entry) => {
  vpnIo.to('vpn_admin').emit('vpn:log', entry);
});

app.use(express.json({ limit: '64kb' }));
app.use('/api/vpn', createVpnRouter({ auth: vpnAuth, configStore: vpnConfigStore, vpnManager }));
app.use('/api/proxy', createProxyDiagnosticRouter({ auth: vpnAuth, runner: proxyDiagnosticRunner }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/ping', (_req, res) => {
  res.json({ ok: true, activeBots: sessionManager.countActiveBots() });
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    activeBots: sessionManager.countActiveBots(),
    geminiEnabled: Boolean(process.env.GEMINI_API_KEY),
  });
});

io.on('connection', (socket) => {
  const requestedId = typeof socket.handshake.auth?.sessionId === 'string'
    ? socket.handshake.auth.sessionId.trim()
    : '';
  const sessionId = /^[A-Za-z0-9_-]{8,64}$/.test(requestedId)
    ? requestedId
    : crypto.randomBytes(12).toString('hex');

  socket.join(sessionId);
  const session = sessionManager.getOrCreateSession(sessionId);

  socket.emit('init', sessionManager.getSnapshot(sessionId));

  socket.on('bot:connect', async (payload, ack) => {
    try {
      const res = await sessionManager.connectBot(sessionId, payload || {});
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, message: `Connect error: ${err.message}` });
    }
  });

  socket.on('bot:disconnect', async (ack) => {
    try {
      const res = await sessionManager.disconnectBot(sessionId);
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, message: `Disconnect error: ${err.message}` });
    }
  });

  socket.on('bot:mode', (payload, ack) => {
    const res = sessionManager.setMode(sessionId, payload?.mode);
    if (typeof ack === 'function') ack(res);
  });

  socket.on('bot:action', async (payload, ack) => {
    try {
      const { action, args } = payload || {};
      const alwaysAllowed = action === 'stop' || action === 'chat' || action === 'getStatus' || action === 'getInventory';
      if (!alwaysAllowed && session.mode === 'ai') {
        const msg = { ok: false, message: 'Switch to MANUAL mode to use movement controls (Chat, Status, Inventory, and Stop always work).' };
        if (typeof ack === 'function') ack(msg);
        return;
      }
      const res = await sessionManager.runAction(sessionId, action, args || {});
      if (typeof ack === 'function') ack(res);
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, message: `Action error: ${err.message}` });
    }
  });

  socket.on('gemini:command', async (payload, ack) => {
    try {
      const now = Date.now();
      if (now - session.lastGeminiCall < 1500) {
        const msg = { ok: false, reply: 'Please wait a moment before sending another AI command.', actions: [] };
        if (typeof ack === 'function') ack(msg);
        return;
      }
      session.lastGeminiCall = now;

      if (session.mode !== 'ai') {
        sessionManager.setMode(sessionId, 'ai');
      }

      const liveStatus = session.bot ? session.bot.getStatus() : null;
      const res = await runGeminiCommand(
        session,
        payload?.prompt,
        (name, args) => sessionManager.runAction(sessionId, name, args),
        liveStatus
      );

      io.to(sessionId).emit('log', {
        level: res.ok ? 'info' : 'warn',
        message: `Gemini ran ${res.actions.length} action(s).`,
      });

      if (typeof ack === 'function') ack(res);
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, reply: `Unexpected AI error: ${err.message}`, actions: [] });
    }
  });
});

function handleShutdown() {
  try {
    vpnConfigStore.cleanupAllRuntimeConfigs();
  } catch {
    // ignore cleanup errors during shutdown
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.once('SIGINT', handleShutdown);
process.once('SIGTERM', handleShutdown);

server.listen(PORT, HOST, () => {
  console.log(`Minecraft Web Bot Prototype running at http://${HOST}:${PORT}`);
});
