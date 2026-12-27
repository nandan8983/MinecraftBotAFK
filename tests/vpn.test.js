const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');

const { VpnAuth, hashPassword, verifyPassword } = require('../src/vpn/auth');
const {
  VpnConfigStore,
  validateProfileInput,
  renderWireGuardConfig,
} = require('../src/vpn/configStore');
const { WireGuardManager, parseWgDump } = require('../src/vpn/wireguardManager');
const { createVpnRouter } = require('../src/vpn/routes');

function fakeWgKey() {
  // Valid 32-byte random base64 WireGuard key (44 chars ending with =)
  return crypto.randomBytes(32).toString('base64');
}

test('VpnAuth hashes, verifies, rate-limits, and fails closed when unconfigured', () => {
  const unconfigured = new VpnAuth({ adminPassword: '', adminHash: '' });
  assert.equal(unconfigured.isConfigured(), false);
  const res0 = unconfigured.login('anything', '127.0.0.1');
  assert.equal(res0.ok, false);
  assert.equal(res0.status, 503);

  const hash = hashPassword('SuperSecretPass123!');
  assert.equal(verifyPassword('SuperSecretPass123!', hash), true);
  assert.equal(verifyPassword('WrongPass', hash), false);

  const auth = new VpnAuth({ adminHash: hash });
  assert.equal(auth.isConfigured(), true);

  for (let i = 0; i < 5; i++) {
    const fail = auth.login('wrong', '10.0.0.5');
    assert.equal(fail.ok, false);
    assert.equal(fail.status, 401);
  }
  const rateLimited = auth.login('SuperSecretPass123!', '10.0.0.5');
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.status, 429);

  const ok = auth.login('SuperSecretPass123!', '10.0.0.6');
  assert.equal(ok.ok, true);
  assert.ok(ok.session.sid.length === 64);
  assert.ok(ok.session.csrfToken.length === 64);
});

test('VpnConfigStore encrypts private keys at rest, validates routing modes, and securely deletes runtime config', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbot-vpn-test-'));
  try {
    const store = new VpnConfigStore({
      dataDir: tmpDir,
      encryptionKey: 'test-encryption-key-at-least-16-chars',
    });

    const serverPub = fakeWgKey();
    const clientPriv = fakeWgKey();

    // Missing explicit routingMode should fail
    const badRouting = validateProfileInput({
      name: 'Test',
      endpoint: '203.0.113.10:51820',
      serverPublicKey: serverPub,
      clientPrivateKey: clientPriv,
      clientAddress: '10.8.0.2/32',
    });
    assert.equal(badRouting.ok, false);

    // Split-tunnel rejecting 0.0.0.0/0
    const badSplit = validateProfileInput({
      name: 'Test',
      endpoint: '203.0.113.10:51820',
      serverPublicKey: serverPub,
      clientPrivateKey: clientPriv,
      clientAddress: '10.8.0.2/32',
      routingMode: 'split',
      allowedIps: '0.0.0.0/0',
    });
    assert.equal(badSplit.ok, false);

    // Valid split-tunnel profile
    const added = store.addProfile({
      name: 'Frankfurt VPS',
      region: 'EU-Central',
      endpoint: '203.0.113.10:51820',
      serverPublicKey: serverPub,
      clientPrivateKey: clientPriv,
      clientAddress: '10.8.0.2/32',
      dns: '1.1.1.1, 9.9.9.9',
      routingMode: 'split',
      allowedIps: '10.8.0.0/24',
    });
    assert.equal(added.ok, true);
    assert.equal(added.profile.hasPrivateKey, true);
    assert.equal('clientPrivateKey' in added.profile, false);

    // Raw file on disk must be encrypted with v2 random salt (private key must NOT appear in plaintext)
    const rawDisk = fs.readFileSync(store.storePath, 'utf8');
    assert.equal(rawDisk.includes(clientPriv), false);
    assert.equal(rawDisk.includes('aes-256-gcm'), true);
    const envelope = JSON.parse(rawDisk);
    assert.equal(envelope.v, 2);
    assert.equal(typeof envelope.salt, 'string');
    assert.equal(Buffer.from(envelope.salt, 'base64').length, 16);

    // Runtime config generation and bulk cleanup
    const rawProfile = store.getProfileRaw(added.profile.id);
    const rendered = renderWireGuardConfig(rawProfile);
    assert.ok(rendered.includes(`PrivateKey = ${clientPriv}`));
    assert.ok(rendered.includes('DNS = 1.1.1.1, 9.9.9.9'));
    assert.ok(rendered.includes('AllowedIPs = 10.8.0.0/24'));

    const confPath = store.writeRuntimeConfig('wg_test0', rawProfile);
    assert.equal(fs.existsSync(confPath), true);
    assert.equal(store.cleanupAllRuntimeConfigs(), 1);
    assert.equal(fs.existsSync(confPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WireGuardManager parses wg dump, validates interface names, and never simulates connections', async () => {
  assert.throws(() => new WireGuardManager({ interfaceName: 'bad;rm -rf /' }));

  const sampleDump = [
    'privkey\tpubkey\t51820\toff',
    'peerpub\t(none)\t203.0.113.10:51820\t10.8.0.0/24\t1700000000\t12345\t67890\t25',
  ].join('\n');
  const parsed = parseWgDump(sampleDump);
  assert.equal(parsed.peerPublicKey, 'peerpub');
  assert.equal(parsed.rxBytes, 12345);
  assert.equal(parsed.txBytes, 67890);
  assert.equal(parsed.latestHandshakeEpoch, 1700000000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbot-vpn-mgr-'));
  try {
    const store = new VpnConfigStore({ dataDir: tmpDir, encryptionKey: '' }); // unconfigured
    const mgr = new WireGuardManager({ configStore: store, interfaceName: 'wg_test1' });
    const prereqs = await mgr.checkPrerequisites();
    assert.equal(prereqs.ready, false);
    assert.ok(prereqs.missing.length > 0);

    const connRes = await mgr.connect('nonexistent');
    assert.equal(connRes.ok, false);
    assert.equal(mgr.getStatus().state, 'disconnected');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VPN Express routes enforce auth, CSRF, and profile CRUD', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbot-vpn-api-'));
  const auth = new VpnAuth({ adminPassword: 'TestAdminPassword99!' });
  const store = new VpnConfigStore({ dataDir: tmpDir, encryptionKey: 'api-test-encryption-key-123456' });
  const mgr = new WireGuardManager({ configStore: store, interfaceName: 'wg_api0' });

  const app = express();
  app.use(express.json());
  app.use('/api/vpn', createVpnRouter({ auth, configStore: store, vpnManager: mgr }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated /session must strip prerequisites & status
    const unauthSession = await fetch(`${baseUrl}/api/vpn/session`);
    assert.equal(unauthSession.status, 200);
    const unauthSessionJson = await unauthSession.json();
    assert.equal(unauthSessionJson.authenticated, false);
    assert.equal('prerequisites' in unauthSessionJson, false);
    assert.equal('status' in unauthSessionJson, false);

    // Unauthenticated /servers must be 401
    const unauthRes = await fetch(`${baseUrl}/api/vpn/servers`);
    assert.equal(unauthRes.status, 401);

    // Login
    const loginRes = await fetch(`${baseUrl}/api/vpn/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'TestAdminPassword99!' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const loginJson = await loginRes.json();
    assert.equal(loginJson.ok, true);
    assert.ok(loginJson.csrfToken);

    // POST /servers without CSRF must be 403
    const noCsrfRes = await fetch(`${baseUrl}/api/vpn/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert.equal(noCsrfRes.status, 403);

    // POST /servers with CSRF succeeds
    const createRes = await fetch(`${baseUrl}/api/vpn/servers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': loginJson.csrfToken,
      },
      body: JSON.stringify({
        name: 'London VPS',
        region: 'UK',
        endpoint: '198.51.100.20:51820',
        serverPublicKey: fakeWgKey(),
        clientPrivateKey: fakeWgKey(),
        clientAddress: '10.8.0.2/32',
        dns: '1.1.1.1',
        routingMode: 'full',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.server.name, 'London VPS');
    assert.equal('clientPrivateKey' in created.server, false);

    // GET /servers returns sanitized list
    const listRes = await fetch(`${baseUrl}/api/vpn/servers`, {
      headers: { Cookie: cookie },
    });
    const listJson = await listRes.json();
    assert.equal(listJson.servers.length, 1);

    // DELETE /servers/:id
    const delRes = await fetch(`${baseUrl}/api/vpn/servers/${created.server.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'X-CSRF-Token': loginJson.csrfToken },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
