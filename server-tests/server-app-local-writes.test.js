const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');

// ────────────────────────────────────────────────
//  The app server takes writes only from a local page, and the request no
//  longer chooses the folder. Every test here talks to a real app server over
//  HTTP, with a temporary folder as the app it serves.
// ────────────────────────────────────────────────

// Every file and saved version these tests make carries this tag, so the
// clean-up removes what the tests added and nothing else.
const TAG = `local-writes-test-${process.pid}`;

// The app server takes its data folder as src/static/data under the folder
// that "npm start" runs in, so the temporary app becomes the working folder
// BEFORE the server is loaded. node --test gives each test file its own
// process, so no other test file sees the change.
const startDir = process.cwd();
const appDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spyne-cms-adapter-app-')));
const dataDir = path.join(appDir, 'src/static/data');
// A second folder that is not the app's: no request may write into it.
const otherDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spyne-cms-adapter-other-')));
fs.mkdirSync(dataDir, { recursive: true });
process.chdir(appDir);

const { ServerApp } = require('../server/server-app');
const { getAddedOrigins } = require('../server/src/utils/local-origin');

// Saved versions are written inside the package, and the folder is git-ignored.
const serverDir = path.join(__dirname, '../server');
const snapshotsDir = path.join(serverDir, '.snapshots');

const LOCAL_ORIGIN = 'http://localhost:8080';
// Stands for a request that carries no Origin header at all.
const NO_ORIGIN = Symbol('no Origin header');
const SOURCE = '{\n  "title": "before"\n}\n';
const SAVED_OBJECT = { title: 'after' };
// An object is laid out like the file it replaces: two spaces, final line break.
const SAVED_OBJECT_TEXT = '{\n  "title": "after"\n}\n';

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

const portBecomes = async (port, listening) => {
  for (let i = 0; i < 40; i++) {
    if ((await isListening(port)) === listening) return true;
    await wait(50);
  }
  return false;
};

let _port;
let _server;

// One request, with exactly the headers given: a test decides whether there
// is an Origin at all. A request that gets no answer fails the test instead
// of leaving the run waiting.
const request = ({ method = 'GET', url = '/', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: 'localhost', port: _port, path: url, method, agent: false, headers: { Connection: 'close', ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json;
          try { json = JSON.parse(text); } catch (e) { json = undefined; }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error(`no answer from ${method} ${url}`)));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

// A save as the CMS plugin sends it: text/plain, a JSON list of files.
const save = (files, origin = LOCAL_ORIGIN) => {
  const headers = { 'Content-Type': 'text/plain;charset=UTF-8' };
  if (origin !== NO_ORIGIN) headers.Origin = origin;
  return request({ method: 'POST', url: '/update', headers, body: typeof files === 'string' ? files : JSON.stringify(files) });
};

let _fileCount = 0;

// A new data file with known text. Each test gets its own, because a saved
// version is named to the minute: two saves of one file in the same minute
// share one saved version, and "no saved version was made" could not be told.
const makeDataFile = (folder = dataDir) => {
  _fileCount += 1;
  const fileName = `${TAG}-${_fileCount}.model.json`;
  fs.writeFileSync(path.join(folder, fileName), SOURCE);
  return fileName;
};

const readData = (fileName, folder = dataDir) => fs.readFileSync(path.join(folder, fileName), 'utf8');

// app.model.json is saved as app.model_<month-day-year-hourminute>.json
const savedVersionsOf = (fileName) => {
  const prefix = fileName.replace(/\.json$/, '_');
  return fs.readdirSync(snapshotsDir).filter((f) => f.startsWith(prefix));
};

const readTree = (dir) => {
  const tree = {};
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        tree[`${full}/`] = 'folder';
        walk(full);
      } else {
        tree[full] = fs.readFileSync(full, 'utf8');
      }
    }
  };
  walk(dir);
  return tree;
};

// Everything a refused request could have touched: the app folder, the other
// folder, and whatever these tests could have left in the package itself.
const isOurs = (f) => f.includes(TAG) || f.endsWith('.env');
const everythingOnDisk = () => ({
  app: readTree(appDir),
  other: readTree(otherDir),
  serverFolder: fs.readdirSync(serverDir).filter(isOurs).sort(),
  savedVersions: fs.readdirSync(snapshotsDir).filter(isOurs).sort(),
});

// The server prints a line when it refuses an origin and when a body cannot
// be read. They are collected here instead of printed over the test report.
const _printed = [];
const _console = { log: console.log, warn: console.warn, error: console.error };

test.before(async () => {
  ['log', 'warn', 'error'].forEach((level) => {
    console[level] = (...args) => _printed.push({ level, text: args.map(String).join(' ') });
  });

  _port = await freePort();
  _server = new ServerApp({ host: 'localhost', port: _port, dataDirectory: dataDir });
  _server.startServer();
  assert.ok(await portBecomes(_port, true), 'the app server should accept connections once it has started');
});

test.after(async () => {
  // An open port keeps the test process alive.
  if (_server) _server.stopServer();
  await portBecomes(_port, false);

  Object.assign(console, _console);
  delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;

  // Remove only what these tests added to the package's snapshots folder.
  fs.readdirSync(snapshotsDir)
    .filter((f) => f.includes(TAG))
    .forEach((f) => fs.rmSync(path.join(snapshotsDir, f), { force: true }));

  process.chdir(startDir);
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.rmSync(otherDir, { recursive: true, force: true });
});

// ────────────────────────────────────────────────
//  A legitimate save
// ────────────────────────────────────────────────
test('a save from a local page writes the file and makes a saved version', async () => {
  const fileName = makeDataFile();

  const res = await save([{ fileName, fileStr: SAVED_OBJECT }]);

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { updated: true });
  assert.equal(readData(fileName), SAVED_OBJECT_TEXT, 'the object is laid out like the file it replaces');

  const savedVersions = savedVersionsOf(fileName);
  assert.equal(savedVersions.length, 1, 'one saved version is made');
  assert.equal(fs.readFileSync(path.join(snapshotsDir, savedVersions[0]), 'utf8'), SOURCE, 'the saved version holds the text from before the save');
});

test('a string is written as it is, and one request can save several files', async () => {
  const first = makeDataFile();
  const second = makeDataFile();

  const res = await save([
    { fileName: first, fileStr: '{"title":"as sent"}' },
    { fileName: second, fileStr: SAVED_OBJECT },
  ]);

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { updated: true });
  assert.equal(readData(first), '{"title":"as sent"}');
  assert.equal(readData(second), SAVED_OBJECT_TEXT);
  assert.equal(savedVersionsOf(first).length, 1);
  assert.equal(savedVersionsOf(second).length, 1);
});

// ────────────────────────────────────────────────
//  Rule 1: writes only from a local page
// ────────────────────────────────────────────────
// Placed before the list of refused origins below: the server prints for a
// limited number of different origins, and this one has to be among them.
test('the server says once in the terminal why it refused an origin', async () => {
  const origin = 'https://printed-once.example.com';
  const fileName = makeDataFile();

  await save([{ fileName, fileStr: SAVED_OBJECT }], origin);
  await save([{ fileName, fileStr: SAVED_OBJECT }], origin);

  const lines = _printed.filter((p) => p.level === 'warn' && p.text.includes(origin));
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /SPYNE_CMS_ALLOWED_ORIGINS/);
});

test('the server says once in the terminal why it refused a host name', async () => {
  const Host = `printed-once-host.example:${_port}`;

  assert.equal((await request({ url: '/', headers: { Host } })).status, 403);
  assert.equal((await request({ url: '/', headers: { Host } })).status, 403);

  const lines = _printed.filter((p) => p.level === 'warn' && p.text.includes('printed-once-host.example'));
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /sent to this server as/);
  assert.match(lines[0].text, /SPYNE_CMS_ALLOWED_ORIGINS/);
});

const REFUSED_ORIGINS = [
  [NO_ORIGIN, 'no Origin header'],
  ['null', 'Origin: null'],
  ['https://example.com', 'another site'],
  ['http://localhost.example.com', 'a name that only starts with localhost'],
  ['http://127.0.0.1.example.com:8080', 'a name that only starts with 127.0.0.1'],
  ['http://notlocalhost:8080', 'a name that only ends with the letters localhost'],
  ['http://localhost@example.com', 'localhost as a user name'],
  ['http://localhost:8080/', 'an origin with a path'],
  ['http://192.168.1.20:8080', 'an address on the local network'],
  ['http://app.localhost:3000', 'a name ending in .localhost, which not every browser keeps on this machine'],
  ['file://', 'a file address'],
];

for (const [origin, label] of REFUSED_ORIGINS) {
  test(`a save is refused with 403 from ${label}`, async () => {
    const fileName = makeDataFile();
    const before = everythingOnDisk();

    const res = await save([{ fileName, fileStr: SAVED_OBJECT }], origin);

    assert.equal(res.status, 403);
    assert.equal(res.json.updated, false, 'a refused save never answers updated: true');
    assert.equal(typeof res.json.error, 'string');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(readData(fileName), SOURCE, 'the file is unchanged');
    assert.equal(savedVersionsOf(fileName).length, 0, 'no saved version is made');
    assert.deepEqual(everythingOnDisk(), before, 'nothing is written anywhere');
  });
}

const ACCEPTED_ORIGINS = [
  'http://localhost',
  'http://127.0.0.1:8080',
  'http://[::1]:8080',
  'https://localhost:8443',
];

for (const origin of ACCEPTED_ORIGINS) {
  test(`a save is accepted from ${origin}`, async () => {
    const fileName = makeDataFile();

    const res = await save([{ fileName, fileStr: SAVED_OBJECT }], origin);

    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { updated: true });
    assert.equal(res.headers['access-control-allow-origin'], origin, 'the page can read the answer');
    assert.equal(readData(fileName), SAVED_OBJECT_TEXT);
    assert.equal(savedVersionsOf(fileName).length, 1);
  });
}

test('SPYNE_CMS_ALLOWED_ORIGINS adds an origin, and only that origin', async () => {
  const added = 'http://myapp.test:8080';
  const attempt = async (origin) => {
    const fileName = makeDataFile();
    const res = await save([{ fileName, fileStr: SAVED_OBJECT }], origin);
    return { status: res.status, changed: readData(fileName) !== SOURCE, savedVersions: savedVersionsOf(fileName).length };
  };
  const refused = { status: 403, changed: false, savedVersions: 0 };
  const accepted = { status: 200, changed: true, savedVersions: 1 };

  delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  assert.deepEqual(await attempt(added), refused, 'refused while the variable is not set');

  try {
    // Written the way a person might: spaces, and a trailing slash.
    process.env.SPYNE_CMS_ALLOWED_ORIGINS = ` ${added}/ , https://second.test`;

    assert.deepEqual(await attempt(added), accepted);
    assert.deepEqual(await attempt('https://second.test'), accepted);
    assert.deepEqual(await attempt(LOCAL_ORIGIN), accepted, 'a local page is still accepted');

    assert.deepEqual(await attempt('http://myapp.test:9090'), refused, 'another port');
    assert.deepEqual(await attempt('https://myapp.test:8080'), refused, 'another scheme');
    assert.deepEqual(await attempt('http://sub.myapp.test:8080'), refused, 'a subdomain');
    assert.deepEqual(await attempt('http://myapp.test'), refused, 'the same name with no port');
    assert.deepEqual(await attempt('https://example.com'), refused, 'another site');
    assert.deepEqual(await attempt('null'), refused);
    assert.deepEqual(await attempt(NO_ORIGIN), refused);

    const page = await request({ url: '/', headers: { Origin: added } });
    assert.equal(page.headers['access-control-allow-origin'], added, 'the added origin is answered with CORS headers');
  } finally {
    delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  }

  assert.deepEqual(await attempt(added), refused, 'refused again once the variable is gone');
});

test('SPYNE_CMS_ALLOWED_ORIGINS takes full http and https origins, and has no wildcard', () => {
  const read = (value) => getAddedOrigins({ SPYNE_CMS_ALLOWED_ORIGINS: value });

  assert.deepEqual(read(undefined), []);
  assert.deepEqual(read(''), []);
  assert.deepEqual(read('http://myapp.test:8080'), ['http://myapp.test:8080']);
  assert.deepEqual(read(' http://myapp.test:8080/ ,https://Other.Test '), ['http://myapp.test:8080', 'https://other.test']);
  assert.deepEqual(read('*, null, myapp.test, ftp://myapp.test, ,'), []);
});

// ────────────────────────────────────────────────
//  Rule 3: the request does not choose the folder
// ────────────────────────────────────────────────
test('a dataDirectory in the body is ignored: the file in that folder is unchanged', async () => {
  const fileName = makeDataFile();
  fs.writeFileSync(path.join(otherDir, fileName), SOURCE);

  const res = await save([{ dataDirectory: otherDir, fileName, fileStr: SAVED_OBJECT }]);

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { updated: true });
  assert.equal(readData(fileName, otherDir), SOURCE, 'the file in the other folder is unchanged');
  assert.equal(readData(fileName), SAVED_OBJECT_TEXT, 'the save went to the server\'s own data folder');
});

test('a dataDirectory in the body cannot reach a file that is only in that folder', async () => {
  const fileName = makeDataFile(otherDir);
  const before = everythingOnDisk();

  const res = await save([{ dataDirectory: otherDir, fileName, fileStr: SAVED_OBJECT }]);

  assert.equal(res.status, 400);
  assert.equal(res.json.updated, false);
  assert.deepEqual(everythingOnDisk(), before, 'nothing is written anywhere');
});

test('a fileName that is not a plain name of a file in the data folder is refused with 400', async (t) => {
  // A real file sits where each of these names points, so a write that got
  // through would show as a changed file, and a saved version as a new one.
  const upName = `${TAG}-up.json`;
  const subName = `${TAG}-sub.json`;
  const absName = `${TAG}-abs.json`;
  const dotName = `.${TAG}.json`;
  fs.writeFileSync(path.join(dataDir, '..', upName), SOURCE);
  fs.mkdirSync(path.join(dataDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'sub', subName), SOURCE);
  fs.writeFileSync(path.join(otherDir, absName), SOURCE);
  fs.writeFileSync(path.join(dataDir, '.env'), 'KEY=before\n');
  fs.writeFileSync(path.join(dataDir, dotName), SOURCE);

  const REFUSED_NAMES = [
    [`../${upName}`, 'a name that climbs out with ..'],
    [`sub/${subName}`, 'a name with a folder'],
    [`sub\\${subName}`, 'a name with a backslash'],
    [path.join(otherDir, absName), 'an absolute path'],
    ['.env', '.env'],
    [dotName, 'a dot file'],
    ['', 'an empty name'],
    ['..', 'two dots'],
    ['sub', 'a folder in the data folder'],
    [`${TAG}-missing.json`, 'a name that is not in the data folder'],
    [`${TAG}..json`, 'a name with two dots in a row'],
    [undefined, 'a missing fileName'],
    [42, 'a fileName that is not text'],
  ];

  for (const [fileName, label] of REFUSED_NAMES) {
    await t.test(label, async () => {
      const before = everythingOnDisk();

      const res = await save([{ fileName, fileStr: 'written by a refused request' }]);

      assert.equal(res.status, 400);
      assert.equal(res.json.updated, false, 'a refused save never answers updated: true');
      assert.equal(typeof res.json.error, 'string');
      assert.deepEqual(everythingOnDisk(), before, 'nothing is written anywhere, and no saved version is made');
    });
  }
});

test('one refused name refuses the whole list: the good file is not written either', async () => {
  const good = makeDataFile();
  const before = everythingOnDisk();

  const res = await save([
    { fileName: good, fileStr: SAVED_OBJECT },
    { fileName: `../${good}`, fileStr: SAVED_OBJECT },
  ]);

  assert.equal(res.status, 400);
  assert.equal(res.json.updated, false);
  assert.equal(savedVersionsOf(good).length, 0);
  assert.deepEqual(everythingOnDisk(), before);
});

test('a body that is not a JSON list of files is answered 400, never updated: true', async () => {
  const before = everythingOnDisk();

  for (const body of ['{}', '"text"', 'null', '[null]', '[[]]', 'this is not JSON']) {
    const res = await save(body);
    assert.equal(res.status, 400, body);
    assert.equal(res.json.updated, false, body);
  }

  assert.deepEqual(everythingOnDisk(), before);
});

// ────────────────────────────────────────────────
//  Rule 2: /revert takes no request from another site
// ────────────────────────────────────────────────

// A data file that has been saved once: the file holds the new text and the
// saved version holds the text from before.
const makeSavedVersion = async () => {
  const fileName = makeDataFile();
  const res = await save([{ fileName, fileStr: SAVED_OBJECT }]);
  assert.equal(res.status, 200);
  const [snapshotId] = savedVersionsOf(fileName);
  assert.ok(snapshotId, 'the save made a saved version');
  return { fileName, snapshotId };
};

test('/revert with no Origin and no Sec-Fetch-Site puts the saved version back, as before', async () => {
  const { fileName, snapshotId } = await makeSavedVersion();

  const res = await request({ url: `/revert/${snapshotId}` });

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { msg: 'updated', snapshotId });
  assert.equal(readData(fileName), SOURCE);
});

test('/revert works for the saved-versions page: a same-origin request, and one from a local page', async () => {
  const { fileName, snapshotId } = await makeSavedVersion();

  // What a browser sends for the page's own fetch('/revert/<id>').
  const fromThePage = await request({ url: `/revert/${snapshotId}`, headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(fromThePage.status, 200);
  assert.deepEqual(fromThePage.json, { msg: 'updated', snapshotId });
  assert.equal(readData(fileName), SOURCE);

  fs.writeFileSync(path.join(dataDir, fileName), SAVED_OBJECT_TEXT);

  // A page on another local port is the same site and carries a local Origin.
  const fromLocalPage = await request({ url: `/revert/${snapshotId}`, headers: { 'Sec-Fetch-Site': 'same-site', Origin: LOCAL_ORIGIN } });
  assert.equal(fromLocalPage.status, 200);
  assert.equal(readData(fileName), SOURCE);
});

const REFUSED_REVERTS = [
  [{ 'Sec-Fetch-Site': 'cross-site' }, 'Sec-Fetch-Site: cross-site'],
  [{ 'Sec-Fetch-Site': 'Cross-Site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' }, 'an image tag on another site'],
  [{ Origin: 'https://example.com' }, 'the Origin of another site'],
  [{ Origin: 'null' }, 'Origin: null'],
  [{ 'Sec-Fetch-Site': 'cross-site', Origin: LOCAL_ORIGIN }, 'Sec-Fetch-Site: cross-site, even with a local Origin'],
];

for (const [headers, label] of REFUSED_REVERTS) {
  test(`/revert is refused with 403 for ${label}`, async () => {
    const { fileName, snapshotId } = await makeSavedVersion();
    const before = everythingOnDisk();

    const res = await request({ url: `/revert/${snapshotId}`, headers });

    assert.equal(res.status, 403);
    assert.notEqual(res.json.msg, 'updated');
    assert.equal(readData(fileName), SAVED_OBJECT_TEXT, 'the file is unchanged');
    assert.deepEqual(everythingOnDisk(), before);
  });
}

// A page on another site can address this machine by a name the browser does
// not treat as local. Such a request carries neither Sec-Fetch-Site nor
// Origin; the Host header is the only sign of it.
for (const name of ['0.0.0.0', 'attacker.example', 'localhost.example.com', 'app.localhost']) {
  test(`/revert is refused with 403 when it was sent to this server as ${name}`, async () => {
    const { fileName, snapshotId } = await makeSavedVersion();
    const before = everythingOnDisk();

    const res = await request({ url: `/revert/${snapshotId}`, headers: { Host: `${name}:${_port}` } });

    assert.equal(res.status, 403);
    assert.notEqual(res.json.msg, 'updated');
    assert.equal(readData(fileName), SAVED_OBJECT_TEXT, 'the file is unchanged');
    assert.deepEqual(everythingOnDisk(), before);
  });
}

test('/revert works when it was sent to this server under any of its local names', async () => {
  const { fileName, snapshotId } = await makeSavedVersion();

  for (const name of ['localhost', '127.0.0.1', '[::1]']) {
    fs.writeFileSync(path.join(dataDir, fileName), SAVED_OBJECT_TEXT);

    const res = await request({ url: `/revert/${snapshotId}`, headers: { Host: `${name}:${_port}` } });

    assert.equal(res.status, 200, name);
    assert.deepEqual(res.json, { msg: 'updated', snapshotId }, name);
    assert.equal(readData(fileName), SOURCE, name);
  }
});

test('/revert sent to a host name from SPYNE_CMS_ALLOWED_ORIGINS works, and only while it is listed', async () => {
  const { fileName, snapshotId } = await makeSavedVersion();
  const revert = () => request({ url: `/revert/${snapshotId}`, headers: { Host: `myapp.test:${_port}` } });

  delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  assert.equal((await revert()).status, 403);
  assert.equal(readData(fileName), SAVED_OBJECT_TEXT);

  try {
    process.env.SPYNE_CMS_ALLOWED_ORIGINS = 'http://myapp.test:8080';
    assert.equal((await revert()).status, 200);
    assert.equal(readData(fileName), SOURCE);
  } finally {
    delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  }
});

// A saved version that sits outside the snapshots folder, and the id that
// would reach it by climbing out of that folder.
const makeOutsideSavedVersion = () => {
  const outsideName = `${TAG}-outside_01-01-2026-0101.json`;
  fs.writeFileSync(path.join(appDir, outsideName), '{"secret":"outside the snapshots folder"}');
  return path.relative(snapshotsDir, path.join(appDir, outsideName));
};

test('/revert refuses an id with .. or a path separator, and writes nothing', async () => {
  const { snapshotId } = await makeSavedVersion();
  const climbingId = makeOutsideSavedVersion();
  assert.ok(climbingId.startsWith('..'), 'the id climbs out of the snapshots folder');
  const before = everythingOnDisk();

  const REFUSED_IDS = [
    encodeURIComponent(climbingId),
    encodeURIComponent(`../.snapshots/${snapshotId}`),
    encodeURIComponent(`sub/${snapshotId}`),
    encodeURIComponent(`sub\\${snapshotId}`),
    '..%2F..%2Fpackage.json',
    '.gitkeep',
  ];

  for (const id of REFUSED_IDS) {
    const res = await request({ url: `/revert/${id}` });
    assert.equal(res.status, 400, id);
    assert.notEqual(res.json.msg, 'updated', id);
    assert.deepEqual(everythingOnDisk(), before, id);
  }

  // Two dots alone never reach the route: the static-file handler, which
  // comes first, answers with a redirect. Either way nothing is put back.
  const twoDots = await request({ url: '/revert/%2E%2E' });
  assert.notEqual(twoDots.status, 200);
  assert.deepEqual(everythingOnDisk(), before);
});

test('/revert with an id that names no saved version answers 404 and writes nothing', async () => {
  const before = everythingOnDisk();

  const res = await request({ url: `/revert/${TAG}-never-saved_01-01-2026-0101.json` });

  assert.equal(res.status, 404);
  assert.notEqual(res.json.msg, 'updated');
  assert.deepEqual(everythingOnDisk(), before, 'no file is made in the data folder');
});

test('/snapshot returns a saved version, and refuses an id with .. or a path separator', async () => {
  const { snapshotId } = await makeSavedVersion();

  const res = await request({ url: `/snapshot/${snapshotId}` });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, JSON.parse(SOURCE));

  const climbing = await request({ url: `/snapshot/${encodeURIComponent(makeOutsideSavedVersion())}` });
  assert.equal(climbing.status, 400);
  assert.ok(!climbing.text.includes('outside the snapshots folder'), 'a file outside the snapshots folder is not read');

  for (const id of ['..%2F..%2Fpackage.json', `sub%2F${snapshotId}`, `sub%5C${snapshotId}`, '.gitkeep']) {
    const refused = await request({ url: `/snapshot/${id}` });
    assert.equal(refused.status, 400, id);
  }

  const missing = await request({ url: `/snapshot/${TAG}-never-saved_01-01-2026-0101.json` });
  assert.equal(missing.status, 404);
});

// ────────────────────────────────────────────────
//  Every address: only a request sent to this server under a local name
// ────────────────────────────────────────────────
// A domain that somebody pointed at 127.0.0.1 makes its page, to the browser,
// a page of this server, so that page could read whatever a GET returns.

for (const name of ['attacker.example', '0.0.0.0', 'localhost.example.com', 'app.localhost']) {
  test(`no address answers a request sent to this server as ${name}`, async () => {
    const { fileName, snapshotId } = await makeSavedVersion();
    const before = everythingOnDisk();
    const Host = `${name}:${_port}`;

    const requests = [
      { url: '/' },
      { url: `/snapshot/${snapshotId}` },
      { url: `/revert/${snapshotId}` },
      { url: '/css/main.css' },
      { url: '/mock/contact', method: 'POST', headers: { 'Content-Type': 'application/json', Origin: LOCAL_ORIGIN }, body: '{"name":"Ada"}' },
      { url: '/update', method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8', Origin: LOCAL_ORIGIN }, body: JSON.stringify([{ fileName, fileStr: { title: 'through another name' } }]) },
      { url: '/update', method: 'OPTIONS', headers: { Origin: LOCAL_ORIGIN, 'Access-Control-Request-Method': 'POST' } },
      { url: '/no-such-address' },
    ];
    for (const { headers = {}, ...rest } of requests) {
      const res = await request({ ...rest, headers: { ...headers, Host } });
      assert.equal(res.status, 403, `${rest.method || 'GET'} ${rest.url} was answered ${res.status}`);
      assert.equal(res.text.includes(snapshotId), false, `${rest.url} named a saved version`);
      assert.equal(res.text.includes('"title"'), false, `${rest.url} returned a saved version`);
    }
    assert.equal(readData(fileName), SAVED_OBJECT_TEXT, 'the file is unchanged');
    assert.deepEqual(everythingOnDisk(), before);
  });
}

test('every address still answers under each local name', async () => {
  const { snapshotId } = await makeSavedVersion();

  for (const name of ['localhost', '127.0.0.1', '[::1]', 'LOCALHOST']) {
    const Host = `${name}:${_port}`;
    const page = await request({ url: '/', headers: { Host } });
    assert.equal(page.status, 200, name);
    assert.ok(page.text.includes(snapshotId), `${name}: the page lists the saved version`);

    const savedVersion = await request({ url: `/snapshot/${snapshotId}`, headers: { Host } });
    assert.equal(savedVersion.status, 200, name);
    assert.deepEqual(savedVersion.json, JSON.parse(SOURCE), name);

    const mock = await request({ url: '/mock/contact', method: 'POST', headers: { Host, 'Content-Type': 'application/json', Origin: LOCAL_ORIGIN }, body: '{"name":"Ada"}' });
    assert.equal(mock.status, 200, name);
  }
});

test('a host name from SPYNE_CMS_ALLOWED_ORIGINS reaches the saved versions, and only while it is listed', async () => {
  const { snapshotId } = await makeSavedVersion();
  const read = () => request({ url: `/snapshot/${snapshotId}`, headers: { Host: `myapp.test:${_port}` } });

  delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  assert.equal((await read()).status, 403);

  try {
    process.env.SPYNE_CMS_ALLOWED_ORIGINS = 'http://myapp.test:8080';
    assert.equal((await read()).status, 200);
    const other = await request({ url: `/snapshot/${snapshotId}`, headers: { Host: `other.test:${_port}` } });
    assert.equal(other.status, 403, 'listing one name does not allow another');
  } finally {
    delete process.env.SPYNE_CMS_ALLOWED_ORIGINS;
  }
  assert.equal((await read()).status, 403);
});

test('a request under another name is refused before its body is read', async () => {
  const Host = `attacker.example:${_port}`;
  // A body in an encoding the server cannot read: the part of the server that
  // reads bodies answers 415 for it. Refused first, the request gets 403.
  const headers = { Origin: LOCAL_ORIGIN, 'Content-Type': 'text/plain', 'Content-Encoding': 'not-an-encoding' };

  const local = await request({ url: '/update', method: 'POST', headers, body: 'x' });
  assert.equal(local.status, 415);
  const foreign = await request({ url: '/update', method: 'POST', headers: { ...headers, Host }, body: 'x' });
  assert.equal(foreign.status, 403);
});

// ────────────────────────────────────────────────
//  Rule 4: CORS answers only local origins
// ────────────────────────────────────────────────
test('the saved-versions page lists the saved versions, and only a local origin is answered with CORS headers', async () => {
  const { snapshotId } = await makeSavedVersion();

  const foreign = await request({ url: '/', headers: { Origin: 'https://example.com' } });
  assert.equal(foreign.status, 200);
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);

  const sandboxed = await request({ url: '/', headers: { Origin: 'null' } });
  assert.equal(sandboxed.headers['access-control-allow-origin'], undefined);

  const noOrigin = await request({ url: '/' });
  assert.equal(noOrigin.status, 200);
  assert.equal(noOrigin.headers['access-control-allow-origin'], undefined);
  assert.ok(noOrigin.text.includes(snapshotId), 'the page lists the saved version');

  const local = await request({ url: '/', headers: { Origin: LOCAL_ORIGIN } });
  assert.equal(local.status, 200);
  assert.equal(local.headers['access-control-allow-origin'], LOCAL_ORIGIN, 'a local origin gets its own origin back');

  const savedVersion = await request({ url: `/snapshot/${snapshotId}`, headers: { Origin: 'https://example.com' } });
  assert.equal(savedVersion.headers['access-control-allow-origin'], undefined);
});

test('a preflight from another site is not approved, and one from a local page is', async () => {
  const preflight = (origin, url = '/update') =>
    request({
      method: 'OPTIONS',
      url,
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });

  const foreign = await preflight('https://example.com');
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  assert.equal(foreign.headers['access-control-allow-methods'], undefined);
  assert.equal(foreign.headers['access-control-allow-headers'], undefined);

  const local = await preflight(LOCAL_ORIGIN);
  assert.equal(local.status, 204);
  assert.equal(local.headers['access-control-allow-origin'], LOCAL_ORIGIN);
  assert.match(local.headers['access-control-allow-methods'], /POST/);
  assert.match(local.headers['access-control-allow-headers'], /content-type/i);
});

test('/mock/contact still answers a POST from a local page', async () => {
  const sent = { name: 'Ada', email: 'ada@example.com', message: 'hello' };

  const preflight = await request({
    method: 'OPTIONS',
    url: '/mock/contact',
    headers: { Origin: LOCAL_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], LOCAL_ORIGIN);

  const res = await request({
    method: 'POST',
    url: '/mock/contact',
    headers: { Origin: LOCAL_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify(sent),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['access-control-allow-origin'], LOCAL_ORIGIN);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.mock, true);
  assert.equal(res.json.method, 'POST');
  assert.equal(res.json.path, 'contact');
  assert.deepEqual(res.json.received, sent);

  const failing = await request({
    method: 'POST',
    url: '/mock/contact?fail=true',
    headers: { Origin: LOCAL_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify(sent),
  });
  assert.equal(failing.status, 500);
  assert.equal(failing.json.ok, false);
});
