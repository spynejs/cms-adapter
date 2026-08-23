const path = require('path');
const fs = require('fs');
const os = require('os');

class SpyneRegistry {
  constructor() {
    this.filePath = this._resolveRegistryFile();
    this.registry = this._readRegistryFile();
  }

  // -----------------------------
  //  FILE MANAGEMENT
  // -----------------------------
  _resolveRegistryFile() {
    // 1. Environment override
    if (process.env.SPYNE_REGISTRY_PATH) {
      this._ensureFile(process.env.SPYNE_REGISTRY_PATH);
      return process.env.SPYNE_REGISTRY_PATH;
    }

    // 2. Home directory preferred
    try {
      const home = os.homedir();
      if (home && fs.existsSync(home)) {
        const file = path.join(home, '.spyne-dev-registry.json');
        this._ensureFile(file);
        return file;
      }
    } catch (err) {
      console.warn('⚠️ Cannot access home directory:', err.message);
    }

    // 3. Fallback to tmp directory
    const tmp = os.tmpdir();
    const file = path.join(tmp, 'spyne-dev-registry.json');
    this._ensureFile(file);
    return file;
  }

  _ensureFile(file) {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, '{}');
  }

  _readRegistryFile() {
    try {
      const data = fs.readFileSync(this.filePath, 'utf8');
      return JSON.parse(data || '{}');
    } catch (err) {
      console.warn('⚠️ Could not read registry file:', err.message);
      return {};
    }
  }

  _writeRegistryFile() {
    try {
      //console.log("writing registry is ",this.registry);
      fs.writeFileSync(this.filePath, JSON.stringify(this.registry, null, 2));
    } catch (err) {
      console.warn('⚠️ Could not write registry file:', err.message);
    }
  }

  // -----------------------------
  //  CRUD OPERATIONS
  // -----------------------------
  getAll() {
    return this.registry;
  }

  get(dir) {
    return this.registry[dir] || null;
  }

  set(dir, data) {
    this.registry[dir] = { ...(this.registry[dir] || {}), ...data, updated: Date.now() };
    this._writeRegistryFile();
    return this.registry[dir];
  }

  delete(dir) {
    if (this.registry[dir]) {
      delete this.registry[dir];
      this._writeRegistryFile();
    }
  }

  clear() {
    this.registry = {};
    this._writeRegistryFile();
  }

  // -----------------------------
  //  SERVER INTEGRATION
  // -----------------------------
  /**
   * Called by CMS plugin when CMS server starts.
   * @param {string} dir - project directory
   * @param {string} host - CMS host
   * @param {number} port - CMS port
   * @param {string} type - service type (default 'cms')
   */
  registerService(dir, host, port, type = 'cms') {
    // Ensure we have a valid structure
    if (!dir) return console.warn('⚠️ registerService called without directory');

    const now = Date.now();

    // Always overwrite the specific service entry (not shallow merge)
    const existing = this.registry[dir] || {};
    existing[type] = { host, port, updated: now };

    this.registry[dir] = existing;
    this._writeRegistryFile();

    //console.log(`🧩 Registered ${type} server for ${dir} → ${host}:${port}`);
  }

  // -----------------------------
  //  LIVENESS
  // -----------------------------

  /**
   * TCP probe: does anything answer on host:port? Results cached briefly so
   * repeated lookups don't spam connections.
   */
  static portAlive(port, host = 'localhost') {
    const key = `${host}:${port}`;
    const cached = SpyneRegistry._probeCache.get(key);
    if (cached && Date.now() - cached.at < SpyneRegistry.PROBE_CACHE_MS) {
      return Promise.resolve(cached.alive);
    }
    return new Promise((resolve) => {
      const net = require('net');
      const done = (alive) => {
        SpyneRegistry._probeCache.set(key, { alive, at: Date.now() });
        resolve(alive);
      };
      const s = net.createConnection({ port, host, timeout: 150 });
      s.once('connect', () => { s.destroy(); done(true); });
      s.once('error', () => done(false));
      s.once('timeout', () => { s.destroy(); done(false); });
    });
  }

  /**
   * Liveness on read: probe each of a dir entry's service records (objects
   * carrying a numeric port) and drop the ones whose process no longer
   * answers. Entries are NEVER dropped by age — multiple apps stay open
   * concurrently for days and a live adapter port is authoritative for its
   * app's data directory and snapshots. Returns the surviving entry, or
   * null when the dir is unknown or no live services remain.
   */
  async pruneDeadServices(dir) {
    const entry = this.registry[dir];
    if (!entry) return null;

    const serviceKeys = Object.keys(entry).filter(
      (k) => entry[k] && typeof entry[k] === 'object' && Number.isInteger(entry[k].port),
    );
    if (!serviceKeys.length) return entry; // nothing probeable — serve as-is

    let pruned = false;
    for (const key of serviceKeys) {
      const { port, host = 'localhost' } = entry[key];
      if (!(await SpyneRegistry.portAlive(port, host))) {
        console.warn(`🧹 Pruning dead ${key} entry for ${dir} (port ${port} not answering).`);
        delete entry[key];
        pruned = true;
      }
    }

    const liveServices = Object.keys(entry).filter(
      (k) => entry[k] && typeof entry[k] === 'object' && Number.isInteger(entry[k].port),
    );
    if (!liveServices.length) {
      delete this.registry[dir];
      this._writeRegistryFile();
      return null; // next boot of that app re-registers cleanly
    }
    if (pruned) this._writeRegistryFile();
    return entry;
  }
}

SpyneRegistry._probeCache = new Map();
SpyneRegistry.PROBE_CACHE_MS = 5000;

module.exports = SpyneRegistry;
