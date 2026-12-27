const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const http = require('node:http');
const express = require('express');

const { VpnAuth } = require('../src/vpn/auth');
const { createVpnRouter } = require('../src/vpn/routes');
const {
  TARGET_HOST,
  TARGET_PORT,
  Socks5DiagnosticRunner,
  createProxyDiagnosticRouter,
  isLoopbackAddress,
} = require('../src/proxy/socks5Diagnostics');

function createMockSocket() {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.written = '';
  sock.setEncoding = () => {};
  sock.write = (data) => {
    sock.written += String(data);
  };
  sock.destroy = () => {
    sock.destroyed = true;
  };
  return sock;
}

function makeMockEnv() {
  return {
    SOCKS5_PROXY_HOST: 'secret-proxy.internal.example',
    SOCKS5_PROXY_PORT: '1080',
    SOCKS5_PROXY_USERNAME: 'diag_secret_user',
    SOCKS5_PROXY_PASSWORD: 'diag_secret_password',
    SOCKS5_PROXY_TIMEOUT_MS: '2000',
  };
}

test('Socks5DiagnosticRunner enforces api.ipify.org:443 + TLS verify, compares IPs, and destroys sockets', async () => {
  let capturedSocksOpts = null;
  let capturedTlsOpts = null;
  let tcpSock = null;
  let tlsSock = null;

  const runner = new Socks5DiagnosticRunner({
    env: makeMockEnv(),
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: async (opts) => {
        capturedSocksOpts = opts;
        tcpSock = createMockSocket();
        return { socket: tcpSock };
      },
    },
    tlsConnect: (opts) => {
      capturedTlsOpts = opts;
      tlsSock = createMockSocket();
      setImmediate(() => {
        tlsSock.emit('secureConnect');
        tlsSock.emit(
          'data',
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"ip":"203.0.113.55"}'
        );
        tlsSock.emit('end');
      });
      return tlsSock;
    },
  });

  const res = await runner.run();

  // Verify hardcoded destination and TLS verification
  assert.equal(capturedSocksOpts.destination.host, TARGET_HOST);
  assert.equal(capturedSocksOpts.destination.port, TARGET_PORT);
  assert.equal(capturedTlsOpts.servername, 'api.ipify.org');
  assert.equal(capturedTlsOpts.rejectUnauthorized, true);

  // Verify output shape and IP comparison
  assert.equal(res.ok, true);
  assert.equal(res.proxyReachable, true);
  assert.equal(res.proxyPublicIp, '203.0.113.55');
  assert.equal(res.directPublicIp, '198.51.100.10');
  assert.equal(res.ipsDiffer, true);
  assert.equal(typeof res.durationMs, 'number');

  // Verify sockets destroyed and zero secrets leaked
  assert.equal(tcpSock.destroyed, true);
  assert.equal(tlsSock.destroyed, true);
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('secret-proxy.internal.example'), false);
  assert.equal(serialized.includes('diag_secret_user'), false);
  assert.equal(serialized.includes('diag_secret_password'), false);
});

test('Socks5DiagnosticRunner reports ipsDiffer=false when IPs match and fails cleanly when unconfigured', async () => {
  const unconf = new Socks5DiagnosticRunner({ env: {} });
  const r0 = await unconf.run();
  assert.equal(r0.ok, false);
  assert.equal(r0.proxyReachable, false);
  assert.equal(r0.ipsDiffer, false);

  const sameIpRunner = new Socks5DiagnosticRunner({
    env: makeMockEnv(),
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: async () => ({ socket: createMockSocket() }),
    },
    tlsConnect: () => {
      const tlsSock = createMockSocket();
      setImmediate(() => {
        tlsSock.emit('secureConnect');
        tlsSock.emit('data', 'HTTP/1.1 200 OK\r\n\r\n{"ip":"198.51.100.10"}');
        tlsSock.emit('end');
      });
      return tlsSock;
    },
  });
  const r1 = await sameIpRunner.run();
  assert.equal(r1.proxyReachable, true);
  assert.equal(r1.ipsDiffer, false);
});

test('Socks5DiagnosticRunner redacts raw errors, enforces size cap, and blocks concurrent runs', async () => {
  // 1. Raw exception with credentials must map to generic error only
  const errRunner = new Socks5DiagnosticRunner({
    env: makeMockEnv(),
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: async () => {
        throw new Error('ECONNREFUSED secret-proxy.internal.example:1080 diag_secret_user:diag_secret_password');
      },
    },
  });
  const errRes = await errRunner.run();
  assert.equal(errRes.proxyReachable, false);
  assert.equal(errRes.error, 'SOCKS5 proxy connection failed.');
  assert.equal(JSON.stringify(errRes).includes('diag_secret_password'), false);

  // 2. Oversized HTTP response (>4096 bytes) must abort and destroy sockets
  let bigTcp = null;
  let bigTls = null;
  const bigRunner = new Socks5DiagnosticRunner({
    env: makeMockEnv(),
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: async () => {
        bigTcp = createMockSocket();
        return { socket: bigTcp };
      },
    },
    tlsConnect: () => {
      bigTls = createMockSocket();
      setImmediate(() => {
        bigTls.emit('secureConnect');
        bigTls.emit('data', 'A'.repeat(5000));
      });
      return bigTls;
    },
  });
  const bigRes = await bigRunner.run();
  assert.equal(bigRes.proxyReachable, false);
  assert.match(bigRes.error, /size limit/i);
  assert.equal(bigTcp.destroyed, true);
  assert.equal(bigTls.destroyed, true);

  // 3. Concurrent call while in-flight must return busy=true
  let releasePending;
  const slowRunner = new Socks5DiagnosticRunner({
    env: makeMockEnv(),
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: () => new Promise((resolve) => {
        releasePending = () => resolve({ socket: createMockSocket() });
      }),
    },
    tlsConnect: () => {
      const s = createMockSocket();
      setImmediate(() => {
        s.emit('secureConnect');
        s.emit('data', 'HTTP/1.1 200 OK\r\n\r\n{"ip":"203.0.113.55"}');
        s.emit('end');
      });
      return s;
    },
  });

  const p1 = slowRunner.run();
  const p2 = await slowRunner.run();
  assert.equal(p2.ok, false);
  assert.equal(p2.busy, true);
  releasePending();
  const r1 = await p1;
  assert.equal(r1.proxyReachable, true);
});

test('POST /api/proxy/test enforces local-only, auth, CSRF, cookie Path=/api, and ignores request destination', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.50'), false);
  assert.equal(isLoopbackAddress('203.0.113.10'), false);

  const auth = new VpnAuth({ adminPassword: 'DiagAdminPassword123!' });
  let seenDest = null;
  const runner = new Socks5DiagnosticRunner({
    env: makeMockEnv(),
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: async (opts) => {
        seenDest = opts.destination;
        return { socket: createMockSocket() };
      },
    },
    tlsConnect: () => {
      const s = createMockSocket();
      setImmediate(() => {
        s.emit('secureConnect');
        s.emit('data', 'HTTP/1.1 200 OK\r\n\r\n{"ip":"203.0.113.99"}');
        s.emit('end');
      });
      return s;
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/vpn', createVpnRouter({
    auth,
    configStore: { isConfigured: () => false, listProfiles: () => [] },
    vpnManager: { checkPrerequisites: async () => ({ ready: false, missing: [] }), getStatus: () => ({ state: 'disconnected' }), getLogs: () => [] },
  }));
  app.use('/api/proxy', createProxyDiagnosticRouter({ auth, runner }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated must be 401
    const unauth = await fetch(`${baseUrl}/api/proxy/test`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 2. Login via /api/vpn/login and verify cookie Path=/api
    const loginRes = await fetch(`${baseUrl}/api/vpn/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'DiagAdminPassword123!' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie.includes('Path=/'));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));
    const cookie = setCookie.split(';')[0];
    const { csrfToken } = await loginRes.json();

    // 3. Missing CSRF must be 403
    const noCsrf = await fetch(`${baseUrl}/api/proxy/test`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(noCsrf.status, 403);

    // 4. Authenticated + CSRF succeeds and ignores attempted destination override in body
    const okRes = await fetch(`${baseUrl}/api/proxy/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ host: 'evil.example.com', port: 80 }),
    });
    assert.equal(okRes.status, 200);
    const json = await okRes.json();
    assert.equal(json.proxyReachable, true);
    assert.equal(json.proxyPublicIp, '203.0.113.99');
    assert.equal(json.directPublicIp, '198.51.100.10');
    assert.equal(json.ipsDiffer, true);
    assert.deepEqual(seenDest, { host: 'api.ipify.org', port: 443 });

    // 5. GET /api/proxy/list requires auth and returns sanitized { id, label } only
    const unauthList = await fetch(`${baseUrl}/api/proxy/list`);
    assert.equal(unauthList.status, 401);
    const listRes = await fetch(`${baseUrl}/api/proxy/list`, { headers: { Cookie: cookie } });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.deepEqual(listJson.proxies, [{ id: 'default', label: 'Default Proxy' }]);
    assert.equal(JSON.stringify(listJson).includes('secret-proxy.internal.example'), false);
    assert.equal(JSON.stringify(listJson).includes('diag_secret_password'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /api/proxy/test supports selecting a specific proxyId from SOCKS5_PROXY_POOL', async () => {
  const poolEnv = {
    SOCKS5_PROXY_POOL: JSON.stringify([
      { id: 'frankfurt', label: 'Frankfurt', host: '198.51.100.1', port: 5803, username: 'u1', password: 'p1' },
      { id: 'london', label: 'London', host: '198.51.100.2', port: 6014, username: 'u2', password: 'p2' },
    ]),
  };
  let usedProxy = null;
  const runner = new Socks5DiagnosticRunner({
    env: poolEnv,
    directIpFetcher: async () => '198.51.100.10',
    socksClient: {
      createConnection: async (opts) => {
        usedProxy = opts.proxy;
        return { socket: createMockSocket() };
      },
    },
    tlsConnect: () => {
      const s = createMockSocket();
      setImmediate(() => {
        s.emit('secureConnect');
        s.emit('data', 'HTTP/1.1 200 OK\r\n\r\n{"ip":"198.51.100.2"}');
        s.emit('end');
      });
      return s;
    },
  });

  const res = await runner.run({ proxyId: 'london' });
  assert.equal(res.ok, true);
  assert.equal(res.proxyId, 'london');
  assert.equal(res.proxyReachable, true);
  assert.equal(usedProxy.host, '198.51.100.2');
  assert.equal(usedProxy.port, 6014);

  const missing = await runner.run({ proxyId: 'nonexistent' });
  assert.equal(missing.ok, false);
  assert.equal(missing.proxyReachable, false);
  assert.match(missing.error, /not found/i);
});
