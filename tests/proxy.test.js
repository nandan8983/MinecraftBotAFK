const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');

const {
  loadSocks5Pool,
  listSanitizedProxies,
  getSocks5Config,
  loadSocks5Config,
  isProxyConfigured,
  sanitizeProxyError,
} = require('../src/proxy/socks5Config');
const JavaBotAdapter = require('../src/adapters/javaBot');
const SessionManager = require('../src/sessionManager');

function makeFakeBot() {
  const bot = new EventEmitter();
  bot.quit = () => {};
  bot.players = {};
  bot.entity = null;
  return bot;
}

function makeFakeIo() {
  return {
    emitted: [],
    emit(event, payload) {
      this.emitted.push({ room: null, event, payload });
    },
    to(room) {
      return {
        emit: (event, payload) => {
          this.emitted.push({ room, event, payload });
        },
      };
    },
  };
}

test('loadSocks5Config validates env vars and sanitizeProxyError redacts secrets', () => {
  assert.equal(loadSocks5Config({}), null);
  assert.equal(isProxyConfigured({}), false);
  assert.equal(loadSocks5Config({ SOCKS5_PROXY_HOST: 'proxy.example.com', SOCKS5_PROXY_PORT: '99999' }), null);

  const cfg = loadSocks5Config({
    SOCKS5_PROXY_HOST: 'socks.example.net',
    SOCKS5_PROXY_PORT: '1080',
    SOCKS5_PROXY_USERNAME: 'alice_proxy',
    SOCKS5_PROXY_PASSWORD: 'SuperSecretProxyPass!',
    SOCKS5_PROXY_TIMEOUT_MS: '8000',
  });
  assert.deepEqual(cfg, {
    host: 'socks.example.net',
    port: 1080,
    type: 5,
    timeout: 8000,
    userId: 'alice_proxy',
    password: 'SuperSecretProxyPass!',
  });

  const safe = sanitizeProxyError(
    new Error('Auth failed for alice_proxy:SuperSecretProxyPass! at socks.example.net'),
    cfg
  );
  assert.equal(safe.includes('SuperSecretProxyPass!'), false);
  assert.equal(safe.includes('alice_proxy'), false);
  assert.equal(safe.includes('socks.example.net'), false);
});

test('JavaBotAdapter preserves direct connections when proxy is disabled', async () => {
  let capturedOptions = null;
  const events = [];

  const adapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 25565,
    username: 'DirectBot',
    offline: true,
    proxyConfig: null,
    createBotFn: (opts) => {
      capturedOptions = opts;
      return makeFakeBot();
    },
    emit: (event, payload) => events.push({ event, payload }),
  });

  const res = await adapter.connect();
  assert.equal(res.ok, true);
  assert.ok(capturedOptions);
  assert.equal('connect' in capturedOptions, false);
  assert.equal(adapter.getStatus().usingProxy, false);

  await adapter.disconnect();
});

test('JavaBotAdapter uses SOCKS5 connect function when enabled, hides credentials, and cleans up socket', async () => {
  let capturedOptions = null;
  const events = [];
  const proxyConfig = {
    host: 'socks.example.net',
    port: 1080,
    type: 5,
    timeout: 5000,
    userId: 'proxy_user_secret',
    password: 'proxy_pass_secret',
  };

  const adapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 25565,
    username: 'ProxiedBot',
    offline: true,
    proxyConfig,
    createBotFn: (opts) => {
      capturedOptions = opts;
      return makeFakeBot();
    },
    emit: (event, payload) => events.push({ event, payload }),
  });

  const res = await adapter.connect();
  assert.equal(res.ok, true);
  assert.equal(typeof capturedOptions.connect, 'function');
  assert.equal(adapter.getStatus().usingProxy, true);

  // Verify no secret leaked into status or logs
  const serialized = JSON.stringify({ status: adapter.getStatus(), events });
  assert.equal(serialized.includes('proxy_user_secret'), false);
  assert.equal(serialized.includes('proxy_pass_secret'), false);
  assert.equal(serialized.includes('socks.example.net'), false);

  // Simulate multiple active proxy sockets (e.g. autoVersion ping + main client) and verify disconnect() destroys all
  let destroyedCount = 0;
  const makeFakeSock = () => ({
    destroyed: false,
    once() {},
    destroy() {
      if (!this.destroyed) {
        destroyedCount += 1;
        this.destroyed = true;
      }
    },
  });
  adapter._trackProxySocket(makeFakeSock());
  adapter._trackProxySocket(makeFakeSock());
  assert.equal(adapter._proxySockets.size, 2);
  await adapter.disconnect();
  assert.equal(destroyedCount, 2);
  assert.equal(adapter._proxySockets.size, 0);

  // Late socket arriving after disconnect() must be destroyed immediately
  const lateSock = makeFakeSock();
  adapter._trackProxySocket(lateSock);
  assert.equal(lateSock.destroyed, true);
  assert.equal(adapter._proxySockets.size, 0);
});

test('JavaBotAdapter resets connecting state when SOCKS5 proxy connection fails', async () => {
  const events = [];
  let capturedOptions = null;
  const adapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 25565,
    username: 'FailProxyBot',
    offline: true,
    proxyConfig: {
      host: '127.0.0.1',
      port: 1, // closed port to trigger immediate connection failure
      type: 5,
      timeout: 1500,
    },
    createBotFn: (opts) => {
      capturedOptions = opts;
      return makeFakeBot();
    },
    emit: (event, payload) => events.push({ event, payload }),
  });

  await adapter.connect();
  assert.equal(adapter.connecting, true);

  // Invoke the SOCKS5 connect callback against a fake protocol client and wait for error
  const fakeProtoClient = new EventEmitter();
  const errPromise = new Promise((resolve) => fakeProtoClient.once('error', resolve));
  capturedOptions.connect(fakeProtoClient);
  const err = await errPromise;

  assert.match(err.message, /SOCKS5 proxy error:/);
  assert.equal(adapter.connecting, false);
  assert.equal(adapter.connected, false);
});

test('SessionManager isolates proxy settings per session and never exposes credentials in snapshots', async () => {
  const fakeIo = makeFakeIo();
  const proxyEnv = {
    SOCKS5_PROXY_HOST: 'socks.example.net',
    SOCKS5_PROXY_PORT: '1080',
    SOCKS5_PROXY_USERNAME: 'secret_user',
    SOCKS5_PROXY_PASSWORD: 'secret_password',
  };
  const sm = new SessionManager(fakeIo, { proxyEnv });

  // Bedrock + useProxy must be rejected cleanly
  const bedrockRes = await sm.connectBot('sess_bedrock', {
    serverType: 'bedrock',
    host: 'mc.example.com',
    port: 19132,
    username: 'BedrockBot',
    useProxy: true,
  });
  assert.equal(bedrockRes.ok, false);
  assert.match(bedrockRes.message, /Java Edition bots only/i);

  // Unconfigured backend proxy must fail cleanly when requested
  const smNoProxy = new SessionManager(fakeIo, { proxyEnv: {} });
  const unconfRes = await smNoProxy.connectBot('sess_unconf', {
    serverType: 'java',
    host: 'mc.example.com',
    port: 25565,
    username: 'NoProxyBot',
    useProxy: true,
  });
  assert.equal(unconfRes.ok, false);
  assert.match(unconfRes.message, /not configured/i);

  // Verify snapshot exposes only boolean proxyAvailable and no credentials
  const snapA = sm.getSnapshot('sess_a');
  const snapB = sm.getSnapshot('sess_b');
  assert.equal(snapA.proxyAvailable, true);
  assert.equal(snapB.proxyAvailable, true);
  assert.equal(snapA.status.usingProxy, false);
  assert.equal(snapB.status.usingProxy, false);

  const snapJson = JSON.stringify({ snapA, snapB, emitted: fakeIo.emitted });
  assert.equal(snapJson.includes('secret_user'), false);
  assert.equal(snapJson.includes('secret_password'), false);
  assert.equal(snapJson.includes('socks.example.net'), false);
});

test('JavaBotAdapter resolves DNS SRV for SOCKS5 on port 25565, preserves handshake host, and handles fallback/blocking', async () => {
  // 1. Priority & weight selection
  const resolved = await JavaBotAdapter.resolveMinecraftSrv('play.example.com', 25565, {
    resolveSrvFn: async (q) => {
      assert.equal(q, '_minecraft._tcp.play.example.com');
      return [
        { name: 'backup.example.com.', port: 2222, priority: 10, weight: 50 },
        { name: 'lowweight.example.com', port: 1999, priority: 0, weight: 5 },
        { name: 'primary.example.com.', port: 1111, priority: 0, weight: 20 },
      ];
    },
  });
  assert.deepEqual(resolved, { host: 'primary.example.com', port: 1111, resolvedViaSrv: true });

  // 2. Fallback on error and timeout
  const fallbackErr = await JavaBotAdapter.resolveMinecraftSrv('no-srv.example.com', 25565, {
    resolveSrvFn: async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); },
  });
  assert.deepEqual(fallbackErr, { host: 'no-srv.example.com', port: 25565, resolvedViaSrv: false });

  const fallbackTimeout = await JavaBotAdapter.resolveMinecraftSrv('slow-srv.example.com', 25565, {
    timeoutMs: 30,
    resolveSrvFn: () => new Promise(() => {}),
  });
  assert.deepEqual(fallbackTimeout, { host: 'slow-srv.example.com', port: 25565, resolvedViaSrv: false });

  // 3. Skips SRV when port != 25565 or host is an IP
  let srvCalled = false;
  const nonDefaultPort = await JavaBotAdapter.resolveMinecraftSrv('play.example.com', 1111, {
    resolveSrvFn: async () => { srvCalled = true; return []; },
  });
  const ipHost = await JavaBotAdapter.resolveMinecraftSrv('203.0.113.5', 25565, {
    resolveSrvFn: async () => { srvCalled = true; return []; },
  });
  assert.equal(srvCalled, false);
  assert.equal(nonDefaultPort.resolvedViaSrv, false);
  assert.equal(ipHost.resolvedViaSrv, false);

  // 4. Adapter preserves original handshake host/port while logging SRV target
  let capturedOptions = null;
  const logs = [];
  const adapterOk = new JavaBotAdapter({
    host: 'play.example.com',
    port: 25565,
    username: 'SrvBot',
    offline: true,
    proxyConfig: { host: 'socks.example.net', port: 1080, type: 5, timeout: 5000 },
    resolveSrvFn: async () => [{ name: 'edge.example.com', port: 1111, priority: 0, weight: 5 }],
    allowLocalServers: false,
    createBotFn: (opts) => {
      capturedOptions = opts;
      return makeFakeBot();
    },
    emit: (event, payload) => { if (event === 'log') logs.push(payload.message); },
  });
  const okRes = await adapterOk.connect();
  assert.equal(okRes.ok, true);
  assert.equal(capturedOptions.host, 'play.example.com');
  assert.equal(capturedOptions.port, 25565);
  assert.equal(typeof capturedOptions.connect, 'function');
  assert.ok(logs.some((m) => m.includes('edge.example.com:1111')));
  await adapterOk.disconnect();

  // 5. Blocks private/local SRV target when allowLocalServers is false
  const adapterBlocked = new JavaBotAdapter({
    host: 'evil-srv.example.com',
    port: 25565,
    username: 'BlockedBot',
    offline: true,
    proxyConfig: { host: 'socks.example.net', port: 1080, type: 5, timeout: 5000 },
    resolveSrvFn: async () => [{ name: '127.0.0.1', port: 25565, priority: 0, weight: 5 }],
    allowLocalServers: false,
    createBotFn: () => { throw new Error('Should not create bot for blocked SRV target'); },
    emit: () => {},
  });
  const blockedRes = await adapterBlocked.connect();
  assert.equal(blockedRes.ok, false);
  assert.match(blockedRes.message, /private\/local/i);
  assert.equal(adapterBlocked.connecting, false);
});

test('JavaBotAdapter parses JSON kick components into plain text and aborts stalled connections on timeout', async () => {
  // 1. JSON chat component string with color codes & nested extra
  const jsonKick = JSON.stringify({
    text: '',
    extra: [
      { color: 'red', text: '§cKicked: ' },
      { bold: true, color: 'gold', text: 'VPN / Proxy Detected\n' },
      { color: 'white', text: 'Disable VPN to join.' },
    ],
  });
  assert.equal(
    JavaBotAdapter.formatKickReason(jsonKick),
    'Kicked: VPN / Proxy Detected\nDisable VPN to join.'
  );

  // 2. Object component with translate + with
  assert.equal(
    JavaBotAdapter.formatKickReason({ translate: 'multiplayer.disconnect.kicked', with: [{ text: 'Admin' }] }),
    'multiplayer.disconnect.kicked (Admin)'
  );

  // 3. Stalled handshake timeout cleanly aborts back to Offline
  const events = [];
  let quitCalled = false;
  const fakeBot = makeFakeBot();
  fakeBot.quit = () => { quitCalled = true; };

  const adapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 25565,
    username: 'TimeoutBot',
    offline: true,
    connectTimeoutMs: 40,
    createBotFn: () => fakeBot,
    emit: (event, payload) => events.push({ event, payload }),
  });

  const res = await adapter.connect();
  assert.equal(res.ok, true);
  assert.equal(adapter.connecting, true);

  await new Promise((r) => setTimeout(r, 90));

  assert.equal(quitCalled, true);
  assert.equal(adapter.connecting, false);
  assert.equal(adapter.connected, false);
  assert.ok(events.some((e) => e.event === 'log' && /timed out/i.test(e.payload.message)));
  assert.ok(events.some((e) => e.event === 'disconnected' && e.payload.reason === 'connect_timeout'));
});

test('JavaBotAdapter forwards pinned version, omits Auto, and logs protocol version and error codes safely', async () => {
  // 1. Pinned version forwarded to mineflayer.createBot()
  let pinnedOpts = null;
  const logs = [];
  const fakeBot = makeFakeBot();
  fakeBot.version = '1.21.4';
  fakeBot.protocolVersion = 769;

  const pinnedAdapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 1111,
    username: 'VerBot',
    offline: true,
    version: '1.21.4',
    proxyConfig: {
      host: 'secret.proxy.net',
      port: 1080,
      type: 5,
      userId: 'secret_u',
      password: 'secret_p',
    },
    createBotFn: (opts) => {
      pinnedOpts = opts;
      return fakeBot;
    },
    emit: (event, payload) => { if (event === 'log') logs.push(payload.message); },
  });

  await pinnedAdapter.connect();
  assert.equal(pinnedOpts.version, '1.21.4');

  fakeBot.emit('login');
  assert.ok(logs.some((m) => m.includes('MC 1.21.4') && m.includes('protocol 769')));

  fakeBot.emit('error', Object.assign(new Error('read ECONNRESET secret_p secret.proxy.net'), { code: 'ECONNRESET' }));
  assert.ok(logs.some((m) => m.includes('ECONNRESET')));
  assert.equal(logs.join('\n').includes('secret_p'), false);
  assert.equal(logs.join('\n').includes('secret.proxy.net'), false);
  await pinnedAdapter.disconnect();

  // 2. "Auto" or empty version omits options.version so mineflayer auto-detects
  let autoOpts = null;
  const autoAdapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 1111,
    username: 'AutoBot',
    offline: true,
    version: 'Auto',
    createBotFn: (opts) => {
      autoOpts = opts;
      return makeFakeBot();
    },
    emit: () => {},
  });
  await autoAdapter.connect();
  assert.equal('version' in autoOpts, false);
  await autoAdapter.disconnect();
});

test('SOCKS5_PROXY_POOL supports multiple named proxies, backward compatibility, and sanitized listing', async () => {
  const poolEnv = {
    SOCKS5_PROXY_POOL: JSON.stringify([
      { id: 'frankfurt', label: 'Frankfurt DE', host: '198.51.100.1', port: 5803, username: 'u_fr', password: 'p_fr' },
      { id: 'london', label: 'London UK', host: '198.51.100.2', port: 6014, username: 'u_uk', password: 'p_uk' },
    ]),
    SOCKS5_PROXY_HOST: '198.51.100.9',
    SOCKS5_PROXY_PORT: '1080',
    SOCKS5_PROXY_USERNAME: 'u_def',
    SOCKS5_PROXY_PASSWORD: 'p_def',
  };

  const pool = loadSocks5Pool(poolEnv);
  assert.equal(pool.length, 3);
  assert.deepEqual(listSanitizedProxies(poolEnv), [
    { id: 'frankfurt', label: 'Frankfurt DE' },
    { id: 'london', label: 'London UK' },
    { id: 'default', label: 'Default Proxy' },
  ]);

  const uk = getSocks5Config('london', poolEnv);
  assert.equal(uk.host, '198.51.100.2');
  assert.equal(uk.port, 6014);
  assert.equal(getSocks5Config('does_not_exist', poolEnv), null);

  // SessionManager snapshot exposes only id/label and rejects unknown proxyId
  const fakeIo = makeFakeIo();
  const sm = new SessionManager(fakeIo, { proxyEnv: poolEnv });
  const snap = sm.getSnapshot('sess_pool');
  assert.equal(snap.proxyAvailable, true);
  assert.deepEqual(snap.proxies, [
    { id: 'frankfurt', label: 'Frankfurt DE' },
    { id: 'london', label: 'London UK' },
    { id: 'default', label: 'Default Proxy' },
  ]);
  const snapStr = JSON.stringify(snap);
  assert.equal(snapStr.includes('198.51.100.1'), false);
  assert.equal(snapStr.includes('p_fr'), false);
  assert.equal(snapStr.includes('p_uk'), false);

  const badIdRes = await sm.connectBot('sess_pool', {
    serverType: 'java',
    host: 'mc.example.com',
    port: 25565,
    username: 'PoolBot',
    useProxy: true,
    proxyId: 'unknown_id',
  });
  assert.equal(badIdRes.ok, false);
  assert.match(badIdRes.message, /not found/i);
});

test('JavaBotAdapter logs connect stages, uses 30s/20s default timeouts, and reports exact timeout stage', async () => {
  // 1. Default timeouts: 30000ms for SOCKS5, 20000ms for direct
  const directDefault = new JavaBotAdapter({ host: 'mc.example.com', port: 25565, username: 'D1', emit: () => {} });
  const proxyDefault = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 25565,
    username: 'P1',
    proxyConfig: { host: '198.51.100.1', port: 1080, type: 5 },
    emit: () => {},
  });
  assert.equal(directDefault._connectTimeoutMs, 20000);
  assert.equal(proxyDefault._connectTimeoutMs, 30000);

  // 2. Stage-specific timeout: after SOCKS5 socket opened, stalling before MC login
  const logs = [];
  const fakeBot = makeFakeBot();
  const adapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 1111,
    username: 'StageBot',
    offline: true,
    connectTimeoutMs: 40,
    proxyConfig: { host: '198.51.100.1', port: 1080, type: 5, userId: 'u', password: 'p' },
    createBotFn: () => fakeBot,
    emit: (event, payload) => { if (event === 'log') logs.push(payload.message); },
  });
  await adapter.connect();
  // Simulate SOCKS5 stage completed -> waiting for MC login
  adapter._connectStage = 'mc_login';
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(logs.some((m) => m.includes('timed out after SOCKS5 connected waiting for MC login')));
  assert.equal(logs.join('\n').includes('198.51.100.1'), false);
});
