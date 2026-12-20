require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const SessionManager = require('./src/sessionManager');
const { runGeminiCommand } = require('./src/gemini');

const PORT = Number(process.env.PORT) || 3000;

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

app.use(express.json());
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

server.listen(PORT, () => {
  console.log(`Minecraft Web Bot Prototype running at http://localhost:${PORT}`);
});
