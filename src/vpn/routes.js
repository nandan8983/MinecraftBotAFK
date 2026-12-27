const express = require('express');

function createVpnRouter({ auth, configStore, vpnManager }) {
  const router = express.Router();

  // Never cache VPN control responses
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Session check: never expose host OS diagnostics, interface info, or status to unauthenticated callers
  router.get('/session', async (req, res) => {
    const session = auth.getSessionFromRequest(req);
    if (!session) {
      return res.json({
        ok: true,
        authConfigured: auth.isConfigured(),
        authenticated: false,
        csrfToken: null,
      });
    }
    const prerequisites = await vpnManager.checkPrerequisites();
    return res.json({
      ok: true,
      authConfigured: auth.isConfigured(),
      encryptionConfigured: configStore.isConfigured(),
      authenticated: true,
      csrfToken: session.csrfToken,
      prerequisites,
      status: vpnManager.getStatus(),
    });
  });

  router.post('/login', (req, res) => {
    const clientKey = req.ip || req.socket?.remoteAddress || 'unknown';
    const password = req.body?.password;
    const result = auth.login(password, clientKey);
    if (!result.ok) {
      return res.status(result.status).json({ ok: false, message: result.message });
    }
    res.setHeader('Set-Cookie', auth.buildSetCookieHeader(result.session.sid));
    return res.json({
      ok: true,
      csrfToken: result.session.csrfToken,
      status: vpnManager.getStatus(),
    });
  });

  // Protected routes below require valid session cookie + CSRF token for mutations
  const requireAuth = (req, res, next) => auth.requireAuth(req, res, next);
  const requireCsrf = (req, res, next) => auth.requireCsrf(req, res, next);

  router.post('/logout', requireAuth, requireCsrf, (req, res) => {
    auth.logout(req.vpnSession.sid);
    res.setHeader('Set-Cookie', auth.buildClearCookieHeader());
    res.json({ ok: true, message: 'Logged out.' });
  });

  router.get('/status', requireAuth, async (_req, res) => {
    const prerequisites = await vpnManager.checkPrerequisites();
    res.json({
      ok: true,
      status: vpnManager.getStatus(),
      prerequisites,
      logs: vpnManager.getLogs(),
    });
  });

  router.post('/ip/refresh', requireAuth, requireCsrf, async (_req, res) => {
    const result = await vpnManager.refreshPublicIp();
    res.json({ ok: result.ok, ip: result.ip, message: result.message || null, status: vpnManager.getStatus() });
  });

  router.get('/servers', requireAuth, (_req, res) => {
    try {
      const servers = configStore.listProfiles();
      res.json({ ok: true, servers });
    } catch (err) {
      res.status(500).json({ ok: false, message: err.message });
    }
  });

  router.post('/servers', requireAuth, requireCsrf, (req, res) => {
    try {
      const result = configStore.addProfile(req.body);
      if (!result.ok) return res.status(400).json(result);
      return res.status(201).json({ ok: true, server: result.profile });
    } catch (err) {
      return res.status(500).json({ ok: false, message: err.message });
    }
  });

  router.delete('/servers/:id', requireAuth, requireCsrf, async (req, res) => {
    try {
      const { id } = req.params;
      if (vpnManager.activeProfileId === id && vpnManager.state === 'connected') {
        return res.status(409).json({ ok: false, message: 'Disconnect the active VPN profile before deleting it.' });
      }
      const result = configStore.deleteProfile(id);
      if (!result.ok) return res.status(404).json(result);
      return res.json({ ok: true, message: 'VPN profile deleted.' });
    } catch (err) {
      return res.status(500).json({ ok: false, message: err.message });
    }
  });

  router.post('/connect', requireAuth, requireCsrf, async (req, res) => {
    const { serverId, confirmRoutingChange } = req.body || {};
    if (!serverId) {
      return res.status(400).json({ ok: false, message: 'serverId is required.' });
    }
    const result = await vpnManager.connect(String(serverId), {
      confirmRoutingChange: confirmRoutingChange === true,
    });
    const code = result.ok ? 200 : (result.requiresConfirmation ? 409 : 400);
    return res.status(code).json(result);
  });

  router.post('/disconnect', requireAuth, requireCsrf, async (_req, res) => {
    const result = await vpnManager.disconnect();
    return res.json(result);
  });

  router.get('/logs', requireAuth, (_req, res) => {
    res.json({ ok: true, logs: vpnManager.getLogs() });
  });

  return router;
}

module.exports = { createVpnRouter };
