#!/usr/bin/env node

const fs = require('fs');
const express = require('express');
const cors = require('cors');
const mustacheExpress = require('mustache-express');
const path = require('path');
const net = require('net');
const bodyParser = require("body-parser");
const zlib = require('zlib'); // For gzip decompression

const SpyneRegistry = require('./src/spyne-registry');
const {mountMockEndpoint} = require('./src/utils/mock-endpoint');

const {
  authCallbackHandler,
  authStatusHandler,
    readRegistry,
    revealObscure, obscurePlain
} = require("./src/utils/registry-auth")
const registryAuth = require("./src/utils/registry-auth");

const { verifySpyneAuthToken } = require('./src/utils/server-spyne-auth-verify');
const { registryCorsOptions, guardRegistryRequest } = require('./src/utils/local-origin');

const DEFAULT_HOST = 'localhost';
const DEFAULT_PORT = 52931;
let _registryPort = DEFAULT_PORT;
let _registryHost = DEFAULT_HOST;

const PKG_VERSION = require('../package.json').version;
const STARTED_AT = Date.now();
const REGISTRY_HEALTH_TIMEOUT_MS = 750;

// The registry file keeps each app under the full path of its folder, beside
// the user block and other keys of its own. A dir from a request has to be
// such a path, so a request can never name "user", "__proto__" or any other
// key that is not an app.
const NOT_AN_APP_DIR = 'dir must be the full path of an app folder.';
const isAppDir = (dir) => typeof dir === 'string' && dir.length <= 4096 && path.isAbsolute(dir);
const isServiceType = (type) =>
  typeof type === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(type) && ['constructor', 'prototype'].includes(type) === false;
const isPort = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;
const isHostName = (host) => typeof host === 'string' && /^[a-z0-9.:\[\]_-]{1,255}$/i.test(host);

class ServerSpyneRegistryApp {
  constructor(serverOptions = {}, autoStart = false) {
    this.host = serverOptions.host || DEFAULT_HOST;
    this.port = serverOptions.port || DEFAULT_PORT;
    _registryHost = this.host;
    _registryPort = this.port;
    this.app = express();
    this.registry = new SpyneRegistry();

    // -------------------------------
    //  Express / Middleware setup
    // -------------------------------
    // The registry answers pages on this machine, and spynejs.com at
    // /auth/callback only, where sign-in comes back with a signed token. The
    // checks run before a body is read, so a refused request costs nothing.
    this.app.use((req, res, next) => {
      // An answer is read as the type it states, never guessed: a JSON answer
      // is not run as a script by a page on another site.
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // The registry's page is never shown inside another page, so a page on
      // another site cannot lay it under something else to be clicked.
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      next();
    });
    this.app.use(cors(registryCorsOptions));
    this.app.use(guardRegistryRequest);

    this.app.use(express.json({ limit: '25mb' }));
    this.app.use(express.urlencoded({ extended: false, limit: '25mb' }));

    this.app.use(bodyParser.json({ limit: "2mb" }));
    this.app.use(bodyParser.urlencoded({ extended: true, limit: "2mb" }));
    // Sign-in is a POST of JSON only. A token in an address would be taken
    // from any link, redirect or image that points here.
    this.app.post("/auth/callback", authCallbackHandler);
    this.app.get("/auth/status", authStatusHandler);


    // View engine
    this.app.engine('mustache', mustacheExpress());
    this.app.set('view engine', 'mustache');
    this.app.set('views', path.join(__dirname, 'views'));


    // Manage enterprise DomElementTemplate (EDET)
    this.app.post("/registry/edet/add",    this.addEDET.bind(this));
    this.app.post("/registry/edet/remove", this.removeEDET.bind(this));
// 🧪 Testing helper — simulate EDET setup
    this.app.post("/registry/edet/test-setup", this.testSetupEDET.bind(this));

    // Static files
    this.app.use(express.static(path.join(__dirname, 'public')));

    // Bind methods to preserve context
    this.appGetIndexPage = this.appGetIndexPage.bind(this);
    this.getAllEntries = this.getAllEntries.bind(this);
    this.getEntryByDir = this.getEntryByDir.bind(this);
    this.appVerifyToken = this.appVerifyToken.bind(this);
    this.registerEntry = this.registerEntry.bind(this);
    this.deleteEntry = this.deleteEntry.bind(this);


    // -------------------------------
    //  Routes
    // -------------------------------
    this.app.get('/', this.appGetIndexPage);

    // Core API routes
    this.app.get('/registry/all', this.getAllEntries);
    this.app.get('/registry/lookup', this.getEntryByDir); // ?dir=<path>

    // Identity/health — lets boot-time port checks distinguish a live, current
    // registry from a stale orphan or a port squatter (the silent blank-app bug).
    this.app.get('/registry/health', (req, res) => {
      res.json({
        ok: true,
        service: 'spyne-registry',
        version: PKG_VERSION,
        pid: process.pid,
        startedAt: STARTED_AT,
        uptimeMs: Date.now() - STARTED_AT,
      });
    });
   // this.app.get('/auth/callback', this.appVerifyToken);

    this.app.post('/registry/register', this.registerEntry);

    this.app.post("/auth/callback/test", (req, res) => {
      res.send("Hello World from test");
    });

    // ⚙️ Testing-only route to clear user auth info
    this.app.post('/auth/clear', this.clearUserAuth.bind(this));
    this.app.post('/auth/clear/premium', this.clearUserPremiumRole.bind(this));

    this.app.delete('/registry/remove', this.deleteEntry);

    /**
     * Development mock API. The registry port is fixed, so this is the URL an
     * application can reference without resolving its per-app CMS port.
     * Must precede the 404 catch-all below.
     */
    mountMockEndpoint(this.app);


    // Generic 404 handler
    this.app.use((req, res) => res.status(404).send('Not Found'));
    // Error handler
    this.app.use((err, req, res, next) => {
      console.error('Registry server error:', err);
      res.status(500).send('Internal Server Error');
    });

    if (autoStart) this.startServer();
  }

  startServer() {
    this._server = this.app.listen(this.port, this.host, (err) => {
      if (err) {
        console.error('❌ Failed to start Spyne Registry:', err);
      } else {
        //console.log(`🧩 Spyne Registry listening at http://${this.host}:${this.port}`);
      }
    });
  }

  stopServer() {
    if (this._server) {
      this._server.close(() => console.log('🛑 Spyne Registry server closed'));
    }
  }



  /**
   * For testing purposes — encodes a given EDET source string and writes it
   * into the registry (simulates authenticated user with enterprise code).
   */
  testSetupEDET(req, res) {
    try {
      const registryPath = path.join(require("os").homedir(), ".spyne-dev-registry.json");
      if (!fs.existsSync(registryPath)) {
        return res.status(404).json({ error: "Registry file not found" });
      }

      // Either get code from request body or use default test EDET block
      const { edetSource } = req.body;
      if (!edetSource || typeof edetSource !== "string") {
        return res.status(400).json({ error: "Missing edetSource string." });
      }

      // Base64 encode the provided code
      const encoded = Buffer.from(edetSource, "utf8").toString("base64");

      // Read and update registry
      const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
      if (!registry.user) registry.user = {};
      registry.user.edet = encoded;
      registry.user.updated = Date.now();

      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });
     // console.log("🧩 Test EDET setup complete.");

      return res.json({
        ok: true,
        message: "Test EDET encoded and saved to registry.",
        preview: encoded.slice(0, 80) + "..."
      });
    } catch (err) {
      console.error("❌ Failed to setup EDET:", err.message);
      return res.status(500).json({ error: "Failed to setup EDET." });
    }
  }


  addEDET(req, res) {
    try {
      const registryPath = path.join(require("os").homedir(), ".spyne-dev-registry.json");
      if (!fs.existsSync(registryPath)) {
        return res.status(404).json({ error: "Registry file not found" });
      }

      const { edet } = req.body;
      if (!edet || typeof edet !== "string") {
        return res.status(400).json({ error: "Missing or invalid edet string" });
      }

      let decodedEdet = null;
      // Try to decode as gzipped base64 first, fallback to normal base64
      try {
        // base64 decode
        const gzippedBuffer = Buffer.from(edet, 'base64');
        // Try gunzip
        decodedEdet = zlib.gunzipSync(gzippedBuffer).toString('utf8');
        //console.log("🗜️ EDET gzip decompression succeeded.");
      } catch (gzipErr) {
        // If gunzip fails, fallback to normal base64
        try {
          decodedEdet = Buffer.from(edet, 'base64').toString('utf8');
        } catch (innerErr) {
          console.error("❌ Failed to decode EDET as base64:", innerErr.message);
          return res.status(400).json({ error: "Invalid EDET data: not valid base64 or gzip." });
        }
      }

      const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));

      if (!registry.user) registry.user = {};
      // Save as the original base64 string (for compatibility), but could also save decodedEdet if desired
      registry.user.edet = edet;
      registry.user.updated = Date.now();

      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });

      //console.log("💾 Added or updated EDET in registry.");
      return res.json({ ok: true, message: "EDET added or updated." });
    } catch (err) {
      console.error("❌ Failed to add EDET:", err.message);
      return res.status(500).json({ error: "Failed to add EDET." });
    }
  }




  /**
   * Removes the EDET code from the registry file.
   */
  removeEDET(req, res) {
    try {
      const registryPath = path.join(require("os").homedir(), ".spyne-dev-registry.json");
      if (!fs.existsSync(registryPath)) {
        return res.status(404).json({ error: "Registry file not found" });
      }

      const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
      if (registry.user && registry.user.edet) {
        delete registry.user.edet;
        registry.user.updated = Date.now();
        fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });
        //console.log("🧹 Removed EDET from registry.");
        return res.json({ ok: true, message: "EDET removed from registry." });
      }

      return res.json({ ok: false, message: "No EDET entry found to remove." });
    } catch (err) {
      console.error("❌ Failed to remove EDET:", err.message);
      return res.status(500).json({ error: "Failed to remove EDET." });
    }
  }


  async appVerifyToken(req, res) {
    let { token } = req.query;

    try {
      if (!token) {
        return res.status(400).send("Missing token");
      }

      // 🔹 Try to decode base64 + gunzip
      try {
        const compressed = Buffer.from(token, "base64");
        const uncompressed = zlib.gunzipSync(compressed).toString("utf8");
        token = uncompressed; // replace with real JWT
        //console.log("🗜️ Token successfully decompressed.");
      } catch (gzipErr) {
        console.log("⚠️ Token not gzipped or already plain JWT — skipping gunzip.");
      }

      // Now verify normally
      const payload = await verifySpyneAuthToken(token);

      const registryPath = path.join(require('os').homedir(), '.spyne-dev-registry.json');
      const registry = fs.existsSync(registryPath)
          ? JSON.parse(fs.readFileSync(registryPath, 'utf8'))
          : {};

      registry.auth = { ...payload, updated: Date.now() };
      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));

      res.send('<h3>✅ Spyne login successful. You can close this tab.</h3>');
    } catch (err) {
      console.error("Auth verification failed:", err.message);
      res.status(401).send(`❌ Login failed: ${err.message}`);
    }
  }

  async appGetIndexPage(req, res) {
    const registry = readRegistry();
    let userBlock = null;

    if (registry.user) {
      try {
        const codePlain = revealObscure(registry.user.code);
        const role = registryAuth.CODE_TO_ROLE[String(codePlain)] || "unknown";

        userBlock = {
          name: registry.user.name,
          email: registry.user.email,
          picture: registry.user.picture,
          role,
          rolePremium: role !== "free" && role !== "unknown",
          updated: new Date(registry.user.updated).toLocaleString(),
        };
      } catch (e) {
        console.warn("Unable to decode user block:", e.message);
      }
    }

    const view = {
      hasUser: !!userBlock,
      user: userBlock,
      registryList: Object.entries(registry.applications || {}).map(
          ([dir, app]) => ({
            dir,
            cmsHost: app.cms?.host,
            cmsPort: app.cms?.port,
            updated: new Date(app.cms?.updated).toLocaleString(),
          })
      ),
      data: JSON.stringify(registry, null, 2),
    };

    const template = fs.readFileSync(
        path.join(__dirname, "views/index-registry.mustache"),
        "utf8"
    );
   // const html = Mustache.render(template, view);
  //  res.send(html);

    res.render('index-registry', view);
  }

  // -------------------------------
  //  Registry API Routes
  // -------------------------------

  getAllEntries(req, res) {
    this.registry.registry = this.registry._readRegistryFile();
    const data = this.registry.getAll();
    res.json(data);
  }


  async getEntryByDir(req, res) {


    try {
      // 🧭 Read registry and check for app entry
      this.registry.registry = this.registry._readRegistryFile();
      const dir = req.query.dir;
      if (!dir) return res.status(400).json({ error: "Missing ?dir parameter" });
      if (!isAppDir(dir)) return res.status(400).json({ error: NOT_AN_APP_DIR });

      // Liveness on read: only serve services whose adapter process still
      // answers its port. A dead entry misleads clients into a dead data
      // plane; a live one is authoritative regardless of age (long-open
      // apps are normal — never pruned while their dev server runs).
      const entry = await this.registry.pruneDeadServices(dir);
      if (!entry) return res.status(404).json({ error: "Entry not found" });

      // 🔐 Load full registry for user info
      const registry = this.registry._readRegistryFile();

      let userInfo = {
        isAuthenticated: false,
        name: null,
        picture: null,
        role: "unknown",
      };



      try {
        if (registry.user) {
          let role = registry.user.role || "unknown";

          // Always prefer decoded code if it exists and maps to a known role
          if (registry.user.code) {
            const codePlain = revealObscure(registry.user.code);
            const mappedRole = registryAuth.CODE_TO_ROLE[String(codePlain)];
            if (mappedRole) role = mappedRole;
          }

          const rawEdet = registry.user.edet;
          let edet = null;

            // Ensure EDET is always a base64 string
          if (rawEdet) {
            if (Buffer.isBuffer(rawEdet)) {
              edet = rawEdet.toString("base64");
            } else if (typeof rawEdet === "object" && rawEdet.type === "Buffer" && Array.isArray(rawEdet.data)) {
              edet = Buffer.from(rawEdet.data).toString("base64");
            } else if (typeof rawEdet === "string") {
              edet = rawEdet;
            }
          }


          const expected = obscurePlain( `${registry.user.email}:${registry.user.edet}:${registry.user.code}`);
          if (registry.user.checksum !== expected) {
            console.warn("⚠️ Role mismatch — possible manual edit detected.");
            //registry.user.role = "free"; // auto-reset
          }



          const name = registry?.user?.name || 'Anonymous';
          const picture = registry?.user?.picture || 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAAB4CAIAAAC2BqGFAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAeKADAAQAAAABAAAAeAAAAAAI4lXuAAABjElEQVR4Ae3SsQkAIQAEwfdbNTO2f8Qi3GiugYXhxlz7s/cC//uEwhUAHf0ANOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4NOhIIMp4dAR9ADk5AjFaww+RAAAAAElFTkSuQmCC';


          userInfo = {
            isAuthenticated: true,
            name,
            picture,
            role,
            edet,
          };
        }
      } catch (decodeErr) {
        console.warn("⚠️ Failed to decode user info:", decodeErr.message);
      }





      // ✅ Combine registry entry with user info
      const response = {
        ...entry,
        user: userInfo,
      };

      //console.log("📦 Registry lookup response:", response);
      return res.json(response);
    } catch (err) {
      console.error("❌ Failed to process /registry/lookup:", err.message);
      return res.status(500).json({ error: "Internal registry lookup error." });
    }
  }


  registerEntry(req, res) {
    const { dir, host, port, type = 'cms' } = req.body || {};
    if (!dir || !port) {
      return res.status(400).json({ error: 'Missing dir/port' });
    }
    // What is registered is a service of an app folder. The names come from
    // the request, and each is used as a key of the registry file.
    if (!isAppDir(dir)) return res.status(400).json({ error: NOT_AN_APP_DIR });
    if (!isServiceType(type)) return res.status(400).json({ error: 'type must be a plain word, such as cms.' });
    if (!isPort(port)) return res.status(400).json({ error: 'port must be a number from 1 to 65535.' });
    if (host !== undefined && !isHostName(host)) return res.status(400).json({ error: 'host must be a host name.' });
    // The file may have changed since this server last read it: a sign-in,
    // a sign-out, another app's dev server. What is written back starts from
    // the file as it is now.
    this.registry.registry = this.registry._readRegistryFile();
    this.registry.registerService(dir, host, port, type);
    res.json({ ok: true });
  }

  deleteEntry(req, res) {
    const dir = (req.body && req.body.dir) || req.query.dir;
    if (!dir) return res.status(400).json({ error: 'Missing dir parameter' });
    if (!isAppDir(dir)) return res.status(400).json({ error: NOT_AN_APP_DIR });
    this.registry.registry = this.registry._readRegistryFile();
    this.registry.delete(dir);
    res.json({ ok: true });
  }


  /** Clears user authentication info from registry (for testing).
  *   Useful for simulating a fresh unauthenticated state.
  */
  clearUserAuth(req, res) {
    try {
      const registryPath = path.join(require('os').homedir(), '.spyne-dev-registry.json');

      if (!fs.existsSync(registryPath)) {
        return res.status(404).json({ error: 'Registry file not found' });
      }

      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));

      // Remove the user block
      delete registry.user;

      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });
      console.log('CMS:adapter: Cleared user authentication info from registry.');
      res.json({ ok: true, message: 'User authentication cleared.' });
    } catch (err) {
      console.error('❌ Failed to clear user auth:', err.message);
      res.status(500).json({ error: 'Failed to clear user authentication info.' });
    }
  }

  /**
   * Clears user premium role from registry (for testing).
   * Useful for simulating a fresh unauthenticated or free-tier state.
   */
  clearUserPremiumRole(req, res) {
    try {
      const registryPath = path.join(require('os').homedir(), '.spyne-dev-registry.json');

      if (!fs.existsSync(registryPath)) {
        return res.status(404).json({ error: 'Registry file not found' });
      }

      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));

      // Ensure the user object exists
      if (!registry.user) {
        registry.user = {};
      }

      // Downgrade role or clear it entirely
      registry.user.role = 'free';
      registry.user.isPremium = false;

      // Remove or invalidate any code that maps to premium
      delete registry.user.code; // ensures getEntryByDir won't decode to premium

      // Optionally clear other premium-related flags
      delete registry.user.subscription;
      delete registry.user.expiresAt;

      fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });

      //console.log('🧹 Cleared user premium role (set to free).');
      return res.json({ ok: true, message: 'User premium role downgraded to free.' });

    } catch (err) {
      console.error('❌ Failed to clear user premium role:', err.message);
      return res.status(500).json({ error: 'Failed to clear user premium role.' });
    }
  }
}








/**
 * Ensures the Spyne Registry server is running.
 * - Checks if the port is already in use.
 * - If not, starts it in the current process.
 */
/**
 * Identity probe: is the listener on host:port a current spyne-registry?
 * Resolves to the health payload, {stale: true} when something answers but
 * is not a current registry (orphaned old registry or port squatter), or
 * null when nothing is listening.
 */
const probeRegistryHealth = (port = DEFAULT_PORT, host = DEFAULT_HOST) =>
  new Promise((resolve) => {
    const http = require('http');
    const req = http.get(
      { host, port, path: '/registry/health', timeout: REGISTRY_HEALTH_TIMEOUT_MS },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            const info = JSON.parse(body);
            resolve(info && info.service === 'spyne-registry' ? info : { stale: true });
          } catch {
            resolve({ stale: true });
          }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve({ stale: true }); });
    req.on('error', () => resolve(null));
  });

const checkToStartRegistryServer = async (port = DEFAULT_PORT, host = DEFAULT_HOST) => {
  const startFresh = () => {
    const server = new ServerSpyneRegistryApp({ host, port });
    server.startServer();
    return server;
  };

  const health = await probeRegistryHealth(port, host);

  // Nothing on the port — start the registry in the current process.
  if (health === null) return startFresh();

  // A live, current registry — reuse it.
  if (health.ok && !health.stale) {
    if (health.version !== PKG_VERSION) {
      console.warn(
        `🧩 Spyne Registry on :${port} is v${health.version} (this adapter is v${PKG_VERSION}). ` +
        `Reusing it; kill PID ${health.pid} to hand ownership to this version.`,
      );
    }
    return true;
  }

  // The port is held by something that is NOT a current registry — an orphaned
  // registry from a dead dev server, or a squatter. This is the exact state
  // that makes every dev app render blank with no errors. Say so, and take the
  // port over unless explicitly disabled.
  console.warn(
    `⚠️ Port :${port} is held by a process that does not answer /registry/health — ` +
    `almost certainly a stale registry from a dead dev server. ` +
    `Apps will render BLANK until it is replaced.`,
  );

  if (process.env.SPYNE_REGISTRY_TAKEOVER !== '0' && (host === 'localhost' || host === '127.0.0.1')) {
    try {
      const { execSync } = require('child_process');
      // -sTCP:LISTEN: kill ONLY the listener — a bare `lsof -ti :port` also
      // lists processes merely CONNECTED to the port (browsers, other tools).
      const pids = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`, { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
        .map(Number)
        .filter((pid) => pid !== process.pid);
      pids.forEach((pid) => { try { process.kill(pid); } catch {} });
      console.warn(`🧩 Stale process(es) ${pids.join(', ')} terminated; starting a fresh Spyne Registry.`);
      await new Promise((r) => setTimeout(r, 300));
      return startFresh();
    } catch (err) {
      console.warn(
        `⚠️ Takeover failed (${err.message}). Free the port manually: lsof -ti :${port} | xargs kill`,
      );
    }
  } else {
    console.warn(`   Takeover disabled — free the port manually: lsof -ti :${port} | xargs kill`);
  }
  return true; // legacy behavior: defer to the existing listener rather than crash the dev server
};

// Read when asked, not when this file loads, so the startup banner prints the
// registry's real address. "registerPort" was the only name before and the
// banner read "registryPort", so it always printed the default; both names work.
const SpyneRegistryServerInfo = {
  get registryHost() { return _registryHost; },
  get registryPort() { return _registryPort; },
  get registerPort() { return _registryPort; }
}

module.exports = { ServerSpyneRegistryApp, checkToStartRegistryServer, probeRegistryHealth, SpyneRegistryServerInfo };

// ------------------------------------------
// CLI start (if this file is executed directly)
// ------------------------------------------
if (require.main === module) {
  const server = new ServerSpyneRegistryApp({}, true);
}
