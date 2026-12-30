const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

// ────────────────────────────────────────────────
//  The registry answers pages on this machine, and spynejs.com at
//  /auth/callback only. Every test here talks to a real registry server over
//  HTTP.
//
//  The registry keeps its file in the home folder. These tests give this
//  process a temporary home BEFORE the registry is loaded, so the developer's
//  own ~/.spyne-dev-registry.json is never read or written. node --test gives
//  each test file its own process, so no other test file sees the change.
// ────────────────────────────────────────────────

const realHome = os.homedir();
const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spyne-registry-home-')));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.SPYNE_REGISTRY_PATH;
delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;

if (os.homedir() !== tmpHome || tmpHome === realHome) {
  throw new Error('The temporary home folder is not in force: these tests would touch the real registry file.');
}

const { MockAgent, setGlobalDispatcher, getGlobalDispatcher } = require('undici');
const jwt = require('jsonwebtoken');

const { ServerSpyneRegistryApp } = require('../server/server-spyne-registry-app');
const registryAuth = require('../server/src/utils/registry-auth');
const { SIGN_IN_ORIGINS } = require('../server/src/utils/local-origin');

const registryFile = path.join(tmpHome, '.spyne-dev-registry.json');
const appDir = path.join(tmpHome, 'apps', 'my-app');

const LOCAL_ORIGIN = 'http://localhost:8080';
const OTHER_SITE = 'https://example.com';
const SIGN_IN_ORIGIN = 'https://spynejs.com';
// Stands for a request that carries no Origin header at all.
const NO_ORIGIN = Symbol('no Origin header');
const FORM = 'application/x-www-form-urlencoded';

// The key pair that stands for spynejs.com's. It exists only in this process:
// the registry is given the public half in place of the one it would fetch.
const newKeyPair = () =>
  crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const siteKeys = newKeyPair();
const otherKeys = newKeyPair();

// The registry fetches the public key with undici. Nothing in these tests
// reaches the network: that one address is answered here, and any other
// outgoing request fails.
const _realDispatcher = getGlobalDispatcher();
const _mockAgent = new MockAgent();
_mockAgent.disableNetConnect();
setGlobalDispatcher(_mockAgent);
_mockAgent
  .get('https://spynejs.com')
  .intercept({ path: '/.well-known/spyne-public.pem', method: 'GET' })
  .reply(200, siteKeys.publicKey)
  .persist();

// A code value as sign-in delivers it. It is only ever compared, never run.
const EDET = Buffer.from('a value for tests, never run').toString('base64');

// A token in the form the sign-token service sends: base64url(gzip(JWT)).
const signedToken = (claims = {}, privateKey = siteKeys.privateKey) => {
  const token = jwt.sign(
    { sub: 'test|1', email: 'dev@example.test', name: 'Test Developer', role: 'premium', edet: EDET, ...claims },
    privateKey,
    { algorithm: 'RS256', expiresIn: '5m' },
  );
  return zlib.gzipSync(Buffer.from(token, 'utf8')).toString('base64url');
};

// The adapter's own ports, the registry's and the app servers': a test never
// takes one, even when the system reports it as free.
const RESERVED_PORTS = new Set([52931]);
for (let p = 8223; p <= 8243; p++) RESERVED_PORTS.add(p);

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, 'localhost', () => {
      const { port } = s.address();
      s.close(() => resolve(RESERVED_PORTS.has(port) ? freePort() : port));
    });
  });

const isListening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: 'localhost', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let _port;
let _registryApp;

// One request, with exactly the headers given: a test decides whether there
// is an Origin at all. A body is sent as JSON unless a type is named. A
// request that gets no answer fails the test instead of leaving the run
// waiting.
const request = ({ method = 'GET', url = '/', origin = NO_ORIGIN, type, headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const all = { Connection: 'close', ...headers };
    if (origin !== NO_ORIGIN) all.Origin = origin;
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    if (type !== undefined) all['Content-Type'] = type;
    else if (payload !== undefined) all['Content-Type'] = 'application/json';
    if (payload !== undefined) all['Content-Length'] = Buffer.byteLength(payload);

    const req = http.request({ host: 'localhost', port: _port, path: url, method, agent: false, headers: all }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let json;
        try { json = JSON.parse(text); } catch (e) { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error(`no answer from ${method} ${url}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });

const readFileText = () => fs.readFileSync(registryFile, 'utf8');
const readFileJson = () => JSON.parse(readFileText());

const signIn = async (claims) => {
  const res = await request({ method: 'POST', url: '/auth/callback', origin: SIGN_IN_ORIGIN, body: { token: signedToken(claims) } });
  assert.equal(res.status, 200, `sign-in was not taken: ${res.text.slice(0, 200)}`);
};

// An app with a service that answers: the registry probes a service's port
// before it serves the entry, and its own port is one that is surely open.
const registerLiveApp = async () => {
  const res = await request({
    method: 'POST',
    url: '/registry/register',
    origin: LOCAL_ORIGIN,
    body: { dir: appDir, host: 'localhost', port: _port, type: 'cms' },
  });
  assert.equal(res.status, 200, res.text);
};

const corsOriginOf = (res) => res.headers['access-control-allow-origin'];

test.before(async () => {
  _port = await freePort();
  _registryApp = new ServerSpyneRegistryApp({ host: 'localhost', port: _port });
  _registryApp.startServer();
  for (let i = 0; i < 40 && (await isListening(_port)) !== true; i++) await wait(50);
  assert.equal(await isListening(_port), true, 'the registry did not start');
  assert.equal(registryFile.startsWith(tmpHome), true, 'the registry file is not in the temporary home');
});

test.after(async () => {
  delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  await new Promise((resolve) => {
    _registryApp._server.close(() => resolve());
    if (typeof _registryApp._server.closeAllConnections === 'function') _registryApp._server.closeAllConnections();
  });
  await _mockAgent.close();
  setGlobalDispatcher(_realDispatcher);
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// ────────────────────────────────────────────────
//  Reading
// ────────────────────────────────────────────────

test('a page on this machine reads the registry, and a page on another site is refused', async () => {
  await signIn();

  const local = await request({ url: '/registry/all', origin: LOCAL_ORIGIN });
  assert.equal(local.status, 200);
  assert.equal(corsOriginOf(local), LOCAL_ORIGIN);
  assert.equal(local.json.user.email, 'dev@example.test');

  const tool = await request({ url: '/registry/all' });
  assert.equal(tool.status, 200, 'a request with no Origin, such as a tool on this machine, is answered');

  for (const origin of [OTHER_SITE, 'null', 'http://localhost.example.com', SIGN_IN_ORIGIN]) {
    const res = await request({ url: '/registry/all', origin });
    assert.equal(res.status, 403, `${origin} was answered`);
    assert.equal(corsOriginOf(res), undefined, `${origin} was given a CORS header`);
    assert.equal(res.text.includes('dev@example.test'), false, `${origin} was sent the user block`);
  }
});

test('the registry page and the status address answer a local page only', async () => {
  await signIn();
  for (const url of ['/', '/auth/status', '/registry/health']) {
    const local = await request({ url, origin: LOCAL_ORIGIN });
    assert.equal(local.status, 200, `${url} did not answer a local page`);
    const other = await request({ url, origin: OTHER_SITE });
    assert.equal(other.status, 403, `${url} answered another site`);
    assert.equal(corsOriginOf(other), undefined);
  }
  const page = await request({ url: '/' });
  assert.equal(page.status, 200, 'the page opens when it is typed into the address bar');
  assert.match(page.text, /dev@example\.test/);
});

test('the lookup the CMS plugin makes works from a local page, and returns the sign-in', async () => {
  await signIn();
  await registerLiveApp();
  const url = `/registry/lookup?dir=${encodeURIComponent(appDir)}`;

  for (const origin of [LOCAL_ORIGIN, 'http://127.0.0.1:8080', 'http://[::1]:3000', 'https://localhost:8443']) {
    const res = await request({ url, origin });
    assert.equal(res.status, 200, `${origin}: ${res.text}`);
    assert.equal(corsOriginOf(res), origin);
    assert.equal(res.json.cms.port, _port);
    assert.equal(res.json.user.isAuthenticated, true);
    assert.equal(res.json.user.edet, EDET);
  }

  const other = await request({ url, origin: OTHER_SITE });
  assert.equal(other.status, 403);
  assert.equal(other.text.includes(EDET), false);
});

test('a lookup names an app folder: never the user block or another key of the file', async () => {
  await signIn();
  for (const dir of ['user', '__proto__', 'constructor', 'apps/my-app', './my-app']) {
    const res = await request({ url: `/registry/lookup?dir=${encodeURIComponent(dir)}`, origin: LOCAL_ORIGIN });
    assert.equal(res.status, 400, `dir=${dir} was answered ${res.status}`);
    assert.equal(res.text.includes('dev@example.test'), false, `dir=${dir} returned the user block`);
  }
});

test('a request sent to the registry under a name that is not local is refused', async () => {
  for (const host of [`evil.example:${_port}`, `0.0.0.0:${_port}`, 'evil.example', `localhost.evil.example:${_port}`, `evil.localhost:${_port}`]) {
    for (const url of ['/', '/registry/all', '/auth/callback?token=x']) {
      const res = await request({ url, headers: { Host: host } });
      assert.equal(res.status, 403, `${url} answered as ${host}`);
    }
  }
  for (const host of [`localhost:${_port}`, `127.0.0.1:${_port}`, `[::1]:${_port}`]) {
    const res = await request({ url: '/registry/health', headers: { Host: host } });
    assert.equal(res.status, 200, `the registry did not answer as ${host}`);
  }
});

test('an image, script or frame on another site gets no answer, and a link to a page does', async () => {
  await signIn();
  const before = readFileText();
  const crossSite = (dest, mode) => ({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': dest, 'Sec-Fetch-Mode': mode });

  for (const [dest, mode] of [['image', 'no-cors'], ['script', 'no-cors'], ['empty', 'no-cors'], ['iframe', 'navigate']]) {
    for (const url of ['/', '/registry/all', `/registry/lookup?dir=${encodeURIComponent(appDir)}`, '/auth/status']) {
      const res = await request({ url, headers: crossSite(dest, mode) });
      assert.equal(res.status, 403, `${url} answered a cross-site ${dest}`);
      assert.equal(res.text.includes('dev@example.test'), false);
    }
  }

  // a link on another site that opens the registry's page in the tab
  const link = await request({ url: '/', headers: crossSite('document', 'navigate') });
  assert.equal(link.status, 200);

  // the same requests from this machine's own pages, and from the address bar
  for (const site of ['same-origin', 'same-site', 'none']) {
    const res = await request({ url: '/registry/all', headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Dest': 'empty' } });
    assert.equal(res.status, 200, `Sec-Fetch-Site: ${site} was refused`);
  }
  assert.equal(readFileText(), before);
});

test('a preflight from another site is not approved, and one from a local page is', async () => {
  const preflight = (url, origin) =>
    request({
      method: 'OPTIONS',
      url,
      origin,
      headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });

  for (const url of ['/registry/edet/add', '/registry/register', '/auth/clear', '/auth/callback']) {
    const other = await preflight(url, OTHER_SITE);
    assert.equal(corsOriginOf(other), undefined, `${url} approved a preflight from another site`);
    assert.equal(other.headers['access-control-allow-methods'], undefined);

    const local = await preflight(url, LOCAL_ORIGIN);
    assert.equal(local.status, 204, url);
    assert.equal(corsOriginOf(local), LOCAL_ORIGIN, url);
  }

  // spynejs.com is approved at /auth/callback and nowhere else
  const callback = await preflight('/auth/callback', SIGN_IN_ORIGIN);
  assert.equal(callback.status, 204);
  assert.equal(corsOriginOf(callback), SIGN_IN_ORIGIN);
  for (const url of ['/registry/edet/add', '/registry/all', '/auth/clear', '/auth/callback/test']) {
    const res = await preflight(url, SIGN_IN_ORIGIN);
    assert.equal(corsOriginOf(res), undefined, `${url} approved a preflight from spynejs.com`);
  }
});

test('every answer states that its type is not to be guessed, and that it is not to be framed', async () => {
  const ok = await request({ url: '/registry/health' });
  const page = await request({ url: '/' });
  const refused = await request({ url: '/registry/all', origin: OTHER_SITE });
  for (const res of [ok, page, refused]) {
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
  }
});

test('a name ending in .localhost is not a local page unless it is listed', async () => {
  await signIn();
  const origin = 'http://evil.localhost:8080';
  const before = readFileText();

  const read = await request({ url: '/registry/all', origin });
  assert.equal(read.status, 403);
  assert.equal(corsOriginOf(read), undefined);
  const write = await request({ method: 'POST', url: '/registry/edet/add', origin, body: { edet: 'eA==' } });
  assert.equal(write.status, 403);
  assert.equal(readFileText(), before);

  process.env.SPYNE_CMS_ALLOWED_ORIGINS = 'http://my-app.localhost:8080';
  try {
    const listed = await request({ url: '/registry/all', origin: 'http://my-app.localhost:8080' });
    assert.equal(listed.status, 200);
    const other = await request({ url: '/registry/all', origin });
    assert.equal(other.status, 403, 'listing one .localhost name does not allow another');
  } finally {
    delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  }
});

test('a HEAD request is checked like the GET it stands for', async () => {
  const other = await request({ method: 'HEAD', url: '/registry/all', origin: OTHER_SITE });
  assert.equal(other.status, 403);
  const crossSite = await request({ method: 'HEAD', url: '/registry/all', headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' } });
  assert.equal(crossSite.status, 403);
  const local = await request({ method: 'HEAD', url: '/registry/all', origin: LOCAL_ORIGIN });
  assert.equal(local.status, 200);
});

test('a refused request is refused before its body is read', async () => {
  const res = await request({ method: 'POST', url: '/registry/edet/add', origin: OTHER_SITE, type: 'application/json', body: '{ this is not JSON' });
  assert.equal(res.status, 403, 'a body that does not parse would be answered 400 if it had been read');
});

test('a POST is taken as application/json and nothing that only resembles it', async () => {
  await signIn();
  const before = readFileText();
  const body = JSON.stringify({ edet: 'eA==' });

  for (const type of ['text/json', 'application/x-json', 'application/json-patch+json', 'text/plain; application/json', 'application/jsonp', '']) {
    const res = await request({ method: 'POST', url: '/registry/edet/add', origin: LOCAL_ORIGIN, type, body });
    assert.equal(res.status, 403, `Content-Type "${type}" was answered ${res.status}`);
    assert.equal(readFileText(), before);
  }

  for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON ;charset=utf-8']) {
    const res = await request({ method: 'POST', url: '/registry/edet/add', origin: LOCAL_ORIGIN, type, body });
    assert.equal(res.status, 200, `Content-Type "${type}" was answered ${res.status}`);
  }
});

// ────────────────────────────────────────────────
//  Writing
// ────────────────────────────────────────────────

test('a page on another site cannot store a code value', async () => {
  await signIn();
  const planted = Buffer.from('planted').toString('base64');
  const before = readFileText();

  const attempts = [
    // as JSON, which a browser sends only after a preflight
    { url: '/registry/edet/add', origin: OTHER_SITE, body: { edet: planted } },
    { url: '/registry/edet/test-setup', origin: OTHER_SITE, body: { edetSource: 'planted' } },
    { url: '/registry/edet/add', origin: 'null', body: { edet: planted } },
    { url: '/registry/edet/add', origin: SIGN_IN_ORIGIN, body: { edet: planted } },
    // as a form or plain text, which a page sends without asking first
    { url: '/registry/edet/add', origin: OTHER_SITE, type: FORM, body: `edet=${planted}` },
    { url: '/registry/edet/test-setup', origin: OTHER_SITE, type: FORM, body: 'edetSource=planted' },
    { url: '/registry/edet/add', origin: OTHER_SITE, type: 'text/plain', body: JSON.stringify({ edet: planted }) },
    // the same, from a browser that leaves Origin off a form's POST
    { url: '/registry/edet/add', type: FORM, body: `edet=${planted}` },
    { url: '/registry/edet/test-setup', type: FORM, body: 'edetSource=planted' },
    { url: '/registry/edet/add', type: 'text/plain', body: JSON.stringify({ edet: planted }) },
    { url: '/registry/edet/add', type: 'multipart/form-data; boundary=x', body: `--x\r\nContent-Disposition: form-data; name="edet"\r\n\r\n${planted}\r\n--x--\r\n` },
  ];

  for (const attempt of attempts) {
    const res = await request({ method: 'POST', ...attempt });
    const label = `${attempt.url} as ${attempt.type || 'application/json'} from ${String(attempt.origin || 'no Origin')}`;
    assert.equal(res.status, 403, `${label} was answered ${res.status}`);
    assert.equal(readFileText(), before, `${label} changed the registry file`);
  }

  const lookupDir = encodeURIComponent(appDir);
  await registerLiveApp();
  const lookup = await request({ url: `/registry/lookup?dir=${lookupDir}`, origin: LOCAL_ORIGIN });
  assert.equal(lookup.json.user.edet, EDET, 'the dev page is still handed the value sign-in delivered');
});

test('a tool or a page on this machine can still store a code value, as JSON', async () => {
  await signIn();
  const fromTool = Buffer.from('from a tool').toString('base64');
  const tool = await request({ method: 'POST', url: '/registry/edet/add', body: { edet: fromTool } });
  assert.equal(tool.status, 200, tool.text);
  assert.equal(readFileJson().user.edet, fromTool);

  const page = await request({ method: 'POST', url: '/registry/edet/test-setup', origin: LOCAL_ORIGIN, body: { edetSource: 'from a page' } });
  assert.equal(page.status, 200, page.text);
  assert.equal(readFileJson().user.edet, Buffer.from('from a page').toString('base64'));
});

test('a page on another site cannot sign the developer out or change the role', async () => {
  await signIn();
  const before = readFileText();

  for (const url of ['/auth/clear', '/auth/clear/premium', '/registry/edet/remove']) {
    const attempts = [
      { origin: OTHER_SITE, type: 'application/json' },
      { origin: OTHER_SITE, type: FORM, body: 'a=b' },
      { origin: OTHER_SITE },
      { type: FORM, body: 'a=b' },
      { type: 'text/plain', body: 'x' },
      {},
    ];
    for (const attempt of attempts) {
      const res = await request({ method: 'POST', url, ...attempt });
      assert.equal(res.status, 403, `${url} ${JSON.stringify(attempt)} was answered ${res.status}`);
      assert.equal(readFileText(), before, `${url} ${JSON.stringify(attempt)} changed the registry file`);
    }
  }
});

test("the registry page's own Log out button still works", async () => {
  await signIn();
  assert.equal(readFileJson().user.email, 'dev@example.test');

  // as the page sends it: same origin, JSON, no body
  const res = await request({ method: 'POST', url: '/auth/clear', origin: `http://localhost:${_port}`, type: 'application/json' });
  assert.equal(res.status, 200, res.text);
  assert.equal(readFileJson().user, undefined);
});

test('/registry/register takes a service of an app folder, from this machine only', async () => {
  await signIn();
  const service = { dir: appDir, host: 'localhost', port: _port, type: 'cms' };

  const other = await request({ method: 'POST', url: '/registry/register', origin: OTHER_SITE, body: service });
  assert.equal(other.status, 403);
  const form = await request({ method: 'POST', url: '/registry/register', type: FORM, body: `dir=${encodeURIComponent(appDir)}&port=${_port}` });
  assert.equal(form.status, 403);

  const before = readFileText();
  const refused = [
    { ...service, dir: 'user' },
    { ...service, dir: 'user', type: 'edet' },
    { ...service, dir: '__proto__', type: 'polluted' },
    { ...service, dir: 'constructor' },
    { ...service, dir: 'apps/my-app' },
    { ...service, dir: `/${'a'.repeat(5000)}` },
    { ...service, type: '__proto__' },
    { ...service, type: 'constructor' },
    { ...service, type: 'a b' },
    { ...service, port: 'abc' },
    { ...service, port: 70000 },
    { ...service, port: 1.5 },
    { ...service, host: 'local host' },
    { ...service, host: { name: 'localhost' } },
  ];
  for (const body of refused) {
    const res = await request({ method: 'POST', url: '/registry/register', origin: LOCAL_ORIGIN, body });
    assert.equal(res.status, 400, `${JSON.stringify(body)} was answered ${res.status}`);
    assert.equal(readFileText(), before, `${JSON.stringify(body)} changed the registry file`);
  }
  assert.equal({}.polluted, undefined, 'a request reached Object.prototype');
  assert.equal({}.cms, undefined, 'a request reached Object.prototype');

  const ok = await request({ method: 'POST', url: '/registry/register', origin: LOCAL_ORIGIN, body: service });
  assert.equal(ok.status, 200, ok.text);
  const file = readFileJson();
  assert.equal(file[appDir].cms.port, _port);
  assert.equal(file.user.email, 'dev@example.test', 'registering an app keeps the sign-in');
});

test('registering or removing an app starts from the file as it is, not from an older copy', async () => {
  await signIn({ email: 'first@example.test' });
  await registerLiveApp();

  // a sign-in, then a sign-out, each followed at once by a write of the app list
  await signIn({ email: 'second@example.test' });
  await registerLiveApp();
  assert.equal(readFileJson().user.email, 'second@example.test', 'registering an app brought back the earlier sign-in');

  const out = await request({ method: 'POST', url: '/auth/clear', origin: LOCAL_ORIGIN, type: 'application/json' });
  assert.equal(out.status, 200);
  const removed = await request({ method: 'DELETE', url: '/registry/remove', origin: LOCAL_ORIGIN, body: { dir: appDir } });
  assert.equal(removed.status, 200);
  assert.equal(readFileJson().user, undefined, 'removing an app brought back a sign-in that had been cleared');
});

test('/registry/remove removes an app folder only, from this machine only', async () => {
  await signIn();
  await registerLiveApp();
  const before = readFileText();

  const other = await request({ method: 'DELETE', url: '/registry/remove', origin: OTHER_SITE, body: { dir: appDir } });
  assert.equal(other.status, 403);
  assert.equal(readFileText(), before);

  for (const dir of ['user', '__proto__', 'apps/my-app']) {
    const byBody = await request({ method: 'DELETE', url: '/registry/remove', origin: LOCAL_ORIGIN, body: { dir } });
    const byQuery = await request({ method: 'DELETE', url: `/registry/remove?dir=${encodeURIComponent(dir)}`, origin: LOCAL_ORIGIN });
    assert.equal(byBody.status, 400, `dir=${dir}`);
    assert.equal(byQuery.status, 400, `dir=${dir}`);
    assert.equal(readFileText(), before, `dir=${dir} changed the registry file`);
  }

  const ok = await request({ method: 'DELETE', url: '/registry/remove', origin: LOCAL_ORIGIN, body: { dir: appDir } });
  assert.equal(ok.status, 200, ok.text);
  const file = readFileJson();
  assert.equal(file[appDir], undefined);
  assert.equal(file.user.email, 'dev@example.test');
});

// ────────────────────────────────────────────────
//  Sign-in
// ────────────────────────────────────────────────

test('sign-in from spynejs.com is taken, with CORS headers for it', async () => {
  for (const origin of SIGN_IN_ORIGINS) {
    const email = `dev-${SIGN_IN_ORIGINS.indexOf(origin)}@example.test`;
    const res = await request({ method: 'POST', url: '/auth/callback', origin, body: { token: signedToken({ email }) } });
    assert.equal(res.status, 200, `${origin}: ${res.text.slice(0, 200)}`);
    assert.equal(corsOriginOf(res), origin);

    const file = readFileJson();
    assert.equal(file.user.email, email);
    assert.equal(file.user.edet, EDET);
    assert.equal(registryAuth.verifyUserChecksum(file), true);
  }

  const status = await request({ url: '/auth/status', origin: LOCAL_ORIGIN });
  assert.equal(status.json.isAuthenticated, true);
  assert.equal(status.json.role, 'premium');
});

test('sign-in is also taken from a local page, and from a tool that sends no Origin', async () => {
  const local = await request({ method: 'POST', url: '/auth/callback', origin: LOCAL_ORIGIN, body: { token: signedToken({ email: 'local@example.test' }) } });
  assert.equal(local.status, 200, local.text.slice(0, 200));
  assert.equal(readFileJson().user.email, 'local@example.test');

  const tool = await request({ method: 'POST', url: '/auth/callback', body: { token: signedToken({ email: 'tool@example.test' }) } });
  assert.equal(tool.status, 200, tool.text.slice(0, 200));
  assert.equal(readFileJson().user.email, 'tool@example.test');
});

test('sign-in is a POST of JSON: a token in an address or in a form is not taken', async () => {
  await signIn();
  const before = readFileText();
  const token = signedToken({ email: 'someone-else@example.test' });
  const address = `/auth/callback?token=${token}`;

  // a token in the address: from the address bar or a redirect (Sec-Fetch-Site: none),
  // from a browser that sends no Sec-Fetch headers, and as HEAD
  const inAddress = [
    { url: address },
    { url: address, headers: { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' } },
    { url: address, headers: { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'document' } },
    { url: address, method: 'HEAD' },
    { url: address, origin: SIGN_IN_ORIGIN },
    { url: address, origin: LOCAL_ORIGIN },
    { url: address.replace('/auth/callback', '/AUTH/CALLBACK/') },
    { url: address, method: 'POST', type: 'application/json', origin: SIGN_IN_ORIGIN },
  ];
  for (const attempt of inAddress) {
    const res = await request(attempt);
    assert.notEqual(res.status, 200, `${JSON.stringify(attempt).slice(0, 60)} was taken`);
    assert.equal(readFileText(), before, 'a token in an address changed the registry file');
  }

  // a token in a form or in plain text
  for (const origin of [NO_ORIGIN, SIGN_IN_ORIGIN, LOCAL_ORIGIN]) {
    for (const [type, body] of [[FORM, `token=${token}`], ['text/plain', JSON.stringify({ token })]]) {
      const res = await request({ method: 'POST', url: '/auth/callback', origin, type, body });
      assert.equal(res.status, 403, `${type} from ${String(origin)} was answered ${res.status}`);
      assert.equal(readFileText(), before);
    }
  }
});

test('the sign-in address is matched as the server matches it: any case, with or without a final slash', async () => {
  for (const url of ['/AUTH/CALLBACK', '/auth/callback/', '/Auth/Callback/']) {
    const email = `path-${url.length}-${url.replace(/[^A-Z]/g, '').length}@example.test`;
    const res = await request({ method: 'POST', url, origin: SIGN_IN_ORIGIN, body: { token: signedToken({ email }) } });
    assert.equal(res.status, 200, `${url}: ${res.text.slice(0, 120)}`);
    assert.equal(corsOriginOf(res), SIGN_IN_ORIGIN, url);
    assert.equal(readFileJson().user.email, email, url);
  }

  // an address that only starts like it is not the sign-in address
  for (const url of ['/auth/callback/test', '/auth/callbacks', '/auth/callback/../clear', '/auth/callback%2Ftest']) {
    const before = readFileText();
    const res = await request({ method: 'POST', url, origin: SIGN_IN_ORIGIN, body: { token: signedToken() } });
    assert.equal(res.status, 403, `${url} answered spynejs.com with ${res.status}`);
    assert.equal(corsOriginOf(res), undefined, url);
    assert.equal(readFileText(), before, url);
  }
});

test('a refused sign-in is answered in plain text with fixed words', async () => {
  // a token that is not signed, whose payload is markup: a JWT library names
  // the text it could not read in its error, and that error is not sent back
  const b64 = (text) => Buffer.from(text).toString('base64url');
  const unsigned = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64('<svg/onload=name=7>')}.AAAA`;
  const attempts = [
    Buffer.from(unsigned).toString('base64url'),
    zlib.gzipSync(Buffer.from(unsigned)).toString('base64url'),
    '<img src=x onerror=alert(1)>',
    '%E0%A4%A',
  ];
  for (const token of attempts) {
    const res = await request({ method: 'POST', url: '/auth/callback', origin: SIGN_IN_ORIGIN, body: { token } });
    assert.equal([400, 401].includes(res.status), true, `answered ${res.status}`);
    assert.match(res.headers['content-type'], /^text\/plain/);
    assert.equal(/[<>]/.test(res.text), false, `the answer carries markup: ${res.text.slice(0, 80)}`);
    assert.equal(res.text.includes('svg'), false);
  }

  const notText = await request({ method: 'POST', url: '/auth/callback', origin: SIGN_IN_ORIGIN, body: { token: { a: 1 } } });
  assert.equal(notText.status, 400);
  assert.match(notText.headers['content-type'], /^text\/plain/);
});

test('another site cannot sign the developer in, even with a token spynejs.com signed', async () => {
  await signIn();
  const before = readFileText();
  const token = signedToken({ email: 'someone-else@example.test' });

  const attempts = [
    { origin: OTHER_SITE, body: { token } },
    { origin: OTHER_SITE, type: FORM, body: `token=${token}` },
    { origin: 'null', body: { token } },
    { origin: 'https://spynejs.com.example.com', body: { token } },
    { origin: 'http://spynejs.com', body: { token } },
  ];
  for (const attempt of attempts) {
    const res = await request({ method: 'POST', url: '/auth/callback', ...attempt });
    assert.equal(res.status, 403, `${JSON.stringify(attempt.origin)} was answered ${res.status}`);
    assert.equal(corsOriginOf(res), undefined);
    assert.equal(readFileText(), before);
  }
});

test('a link, image or frame on another site cannot sign the developer in', async () => {
  await signIn();
  const before = readFileText();
  const url = `/auth/callback?token=${signedToken({ email: 'someone-else@example.test' })}`;

  for (const [dest, mode] of [['document', 'navigate'], ['iframe', 'navigate'], ['image', 'no-cors'], ['empty', 'no-cors']]) {
    const res = await request({ url, headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': dest, 'Sec-Fetch-Mode': mode } });
    // a link that opens in the tab finds no page there; the rest are refused outright
    assert.equal(res.status, dest === 'document' ? 404 : 403, `a cross-site ${dest} was answered ${res.status}`);
    assert.equal(readFileText(), before, `a cross-site ${dest} changed the registry file`);
  }
});

test('a token that spynejs.com did not sign is refused', async () => {
  await signIn();
  const before = readFileText();
  const res = await request({
    method: 'POST',
    url: '/auth/callback',
    origin: SIGN_IN_ORIGIN,
    body: { token: signedToken({ email: 'forged@example.test' }, otherKeys.privateKey) },
  });
  assert.equal(res.status, 401);
  assert.equal(readFileText(), before);
});

// ────────────────────────────────────────────────
//  The rest
// ────────────────────────────────────────────────

test('/mock/contact answers a local page as before, and not a page on another site', async () => {
  const json = await request({ method: 'POST', url: '/mock/contact', origin: LOCAL_ORIGIN, body: { name: 'Ada' } });
  assert.equal(json.status, 200);
  assert.equal(json.json.mock, true);
  assert.deepEqual(json.json.received, { name: 'Ada' });

  const form = await request({ method: 'POST', url: '/mock/contact', origin: LOCAL_ORIGIN, type: FORM, body: 'name=Ada' });
  assert.equal(form.status, 200, 'a form posted by a local page is still answered');

  const fail = await request({ method: 'POST', url: '/mock/contact?fail=true', origin: LOCAL_ORIGIN, body: { name: 'Ada' } });
  assert.equal(fail.status, 500);
  assert.equal(fail.json.mock, true);

  const other = await request({ method: 'POST', url: '/mock/contact', origin: OTHER_SITE, body: { name: 'Ada' } });
  assert.equal(other.status, 403);
});

test('SPYNE_CMS_ALLOWED_ORIGINS adds a dev page on another host name, and only that origin', async () => {
  const added = 'http://myapp.test:8080';
  const before = await request({ url: '/registry/all', origin: added });
  assert.equal(before.status, 403);

  process.env.SPYNE_CMS_ALLOWED_ORIGINS = added;
  try {
    const res = await request({ url: '/registry/all', origin: added });
    assert.equal(res.status, 200);
    assert.equal(corsOriginOf(res), added);

    const asHost = await request({ url: '/registry/health', headers: { Host: `myapp.test:${_port}` } });
    assert.equal(asHost.status, 200);

    for (const origin of ['http://myapp.test:9090', 'https://myapp.test:8080', 'http://sub.myapp.test:8080']) {
      const other = await request({ url: '/registry/all', origin });
      assert.equal(other.status, 403, `${origin} was answered`);
    }
  } finally {
    delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  }

  const after = await request({ url: '/registry/all', origin: added });
  assert.equal(after.status, 403);
});

test('the registry says once in the terminal why it refused an origin', async () => {
  const lines = [];
  const realWarn = console.warn;
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    const origin = 'https://first-seen.example';
    await request({ url: '/registry/all', origin });
    await request({ url: '/registry/all', origin });
    await request({ method: 'POST', url: '/registry/edet/add', origin, body: { edet: 'eA==' } });
  } finally {
    console.warn = realWarn;
  }
  const said = lines.filter((line) => line.includes('https://first-seen.example'));
  assert.equal(said.length, 1, lines.join('\n'));
  assert.match(said[0], /registry/);
  assert.match(said[0], /SPYNE_CMS_ALLOWED_ORIGINS/);
});
