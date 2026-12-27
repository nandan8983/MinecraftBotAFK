require('dotenv').config();
const { Socks5DiagnosticRunner } = require('../src/proxy/socks5Diagnostics');

(async () => {
  const proxyId = process.argv[2] ? String(process.argv[2]).trim() : undefined;
  const runner = new Socks5DiagnosticRunner();
  const result = await runner.run({ proxyId });
  console.log(JSON.stringify({
    ...(result.proxyId ? { proxyId: result.proxyId } : {}),
    proxyReachable: Boolean(result.proxyReachable),
    proxyPublicIp: result.proxyPublicIp ?? null,
    directPublicIp: result.directPublicIp ?? null,
    ipsDiffer: Boolean(result.ipsDiffer),
    durationMs: result.durationMs ?? 0,
    ...(result.error ? { error: result.error } : {}),
  }, null, 2));
  process.exit(result.proxyReachable ? 0 : 1);
})();
