const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Isolate the registry file BEFORE any registry is constructed — tests must
// never touch ~/.spyne-dev-registry.json (it carries user auth info).
process.env.SPYNE_REGISTRY_PATH = path.join(
  os.tmpdir(),
  `spyne-registry-test-${process.pid}.json`,
);

const {
  ServerSpyneRegistryApp,
  checkToStartRegistryServer,
  probeRegistryHealth,
} = require('../server/server-spyne-registry-app');
const SpyneRegistry = require('../server/src/spyne-registry');
const PKG_VERSION = require('../package.json').version;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, 'localhost', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const getJson = (port, p) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: 'localhost', port, path: p }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body || '{}') }));
      })
      .on('error', reject);
  });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('health endpoint identifies a live registry', async () => {
  const port = await freePort();
  const server = new ServerSpyneRegistryApp({ port }, true);
  await wait(150);

  const { status, body } = await getJson(port, '/registry/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.service, 'spyne-registry');
  assert.equal(body.version, PKG_VERSION);
  assert.equal(body.pid, process.pid);

  const health = await probeRegistryHealth(port);
  assert.equal(health.service, 'spyne-registry');

  server.stopServer();
});

test('checkToStartRegistryServer starts fresh on an empty port and reuses a healthy registry', async () => {
  const port = await freePort();

  // Empty port → starts in-process and health answers.
  const started = await checkToStartRegistryServer(port);
  await wait(150);
  const health = await probeRegistryHealth(port);
  assert.equal(health.service, 'spyne-registry');

  // Healthy registry present → reused, no second instance.
  const reused = await checkToStartRegistryServer(port);
  assert.equal(reused, true);

  if (started && started.stopServer) started.stopServer();
});

test('a squatter that is not a registry is detected as stale (takeover disabled in-test)', async () => {
  const port = await freePort();
  const squatter = http.createServer((req, res) => res.end('not a registry'));
  await new Promise((r) => squatter.listen(port, 'localhost', r));

  const health = await probeRegistryHealth(port);
  assert.equal(health.stale, true);

  // Takeover must be off here: the squatter lives in the test process.
  process.env.SPYNE_REGISTRY_TAKEOVER = '0';
  const result = await checkToStartRegistryServer(port);
  assert.equal(result, true); // legacy fall-through, no crash
  delete process.env.SPYNE_REGISTRY_TAKEOVER;

  await new Promise((r) => squatter.close(r));
});

test('pruneDeadServices drops dead entries and keeps live ones, ignoring age', async () => {
  const registry = new SpyneRegistry();

  // Dead service: a port nothing listens on.
  const deadPort = await freePort();
  registry.registerService('/tmp/app-dead', 'localhost', deadPort, 'cms');
  // Make the entry LOOK ancient — age must not matter either way.
  registry.registry['/tmp/app-dead'].cms.updated = Date.now() - 30 * 86400000;

  const prunedEntry = await registry.pruneDeadServices('/tmp/app-dead');
  assert.equal(prunedEntry, null);
  assert.equal(registry.get('/tmp/app-dead'), null);

  // Live service: an ancient entry whose port still answers stays served.
  const liveServer = net.createServer();
  const livePort = await freePort();
  await new Promise((r) => liveServer.listen(livePort, 'localhost', r));
  registry.registerService('/tmp/app-live', 'localhost', livePort, 'cms');
  registry.registry['/tmp/app-live'].cms.updated = Date.now() - 30 * 86400000;

  const liveEntry = await registry.pruneDeadServices('/tmp/app-live');
  assert.ok(liveEntry);
  assert.equal(liveEntry.cms.port, livePort);

  await new Promise((r) => liveServer.close(r));

  // Unknown dir stays a clean miss.
  assert.equal(await registry.pruneDeadServices('/tmp/never-registered'), null);
});
