/**
 * Which pages the CMS app server answers and takes writes from.
 *
 * The app server saves files on the developer's machine. A browser states the
 * page a request comes from in the Origin header, and a page cannot change
 * that header, so a write is taken only when it names a page served from this
 * machine:
 *
 *   http or https, any port, and a host of
 *   localhost, 127.0.0.1, [::1], or a name ending in .localhost
 *
 * A developer who serves the dev page from another host name adds its full
 * origin to the SPYNE_CMS_ALLOWED_ORIGINS environment variable, a
 * comma-separated list:
 *
 *   SPYNE_CMS_ALLOWED_ORIGINS=http://myapp.test:8080 npm start
 */

const LOCAL_HOST_NAMES = ['localhost', '127.0.0.1', '[::1]'];
const LOCAL_HOST_SUFFIX = '.localhost';

const REFUSED_ORIGIN_MESSAGE =
  'This server takes writes only from a page on this computer (localhost). ' +
  'Another dev address is allowed by listing its origin in SPYNE_CMS_ALLOWED_ORIGINS.';

const REFUSED_CROSS_SITE_MESSAGE =
  'This address takes requests only from a page on this computer, sent to this server as localhost.';

const isWebProtocol = (url) => url.protocol === 'http:' || url.protocol === 'https:';

/**
 * A browser writes an origin as "scheme://host" or "scheme://host:port" and
 * nothing more. Returns the parsed address when the text is exactly that, for
 * http or https, and null for everything else: a missing header, the word
 * "null" that a sandboxed page or a file sends, or text that only resembles
 * an origin.
 */
function parseOrigin(origin) {
  if (typeof origin !== 'string') {
    return null;
  }
  let url;
  try {
    url = new URL(origin);
  } catch (e) {
    return null;
  }
  return isWebProtocol(url) && url.origin === origin ? url : null;
}

const isLocalHostName = (hostname) =>
  LOCAL_HOST_NAMES.includes(hostname) || hostname.endsWith(LOCAL_HOST_SUFFIX);

function isLocalOrigin(origin) {
  const url = parseOrigin(origin);
  return url !== null && isLocalHostName(url.hostname);
}

/**
 * The origins added through SPYNE_CMS_ALLOWED_ORIGINS. Read when asked, so
 * the list is the one in force for the request being checked. An entry that
 * is not a full http or https origin is left out; there is no wildcard.
 */
function getAddedOrigins(env = process.env) {
  const toOrigin = (entry) => {
    try {
      const url = new URL(entry);
      return isWebProtocol(url) ? url.origin : null;
    } catch (e) {
      return null;
    }
  };

  return String(env.SPYNE_CMS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map(toOrigin)
    .filter((entry) => entry !== null);
}

function isAllowedOrigin(origin) {
  if (isLocalOrigin(origin)) {
    return true;
  }
  return parseOrigin(origin) !== null && getAddedOrigins().includes(origin);
}

/**
 * The Host header is the name the request was sent to. A page on another site
 * can reach this server under a name that is not localhost but still points
 * at this machine, such as 0.0.0.0 or a domain whose address is 127.0.0.1.
 * A browser adds Sec-Fetch-Site only for an address it treats as this machine
 * or for https, so such a request carries no sign of where it came from: the
 * name in Host is what gives it away. Allowed: the local names, any port, and
 * the host name of an origin added through SPYNE_CMS_ALLOWED_ORIGINS.
 */
function isAllowedHost(host) {
  if (typeof host !== 'string' || host === '') {
    return false;
  }
  let url;
  try {
    url = new URL(`http://${host}`);
  } catch (e) {
    return false;
  }
  const isHostAndPortOnly = url.username === '' && url.password === ''
    && url.pathname === '/' && url.search === '' && url.hash === '';
  if (isHostAndPortOnly !== true) {
    return false;
  }
  const addedHostNames = getAddedOrigins().map((origin) => new URL(origin).hostname);
  return isLocalHostName(url.hostname) || addedHostNames.includes(url.hostname);
}

// One line in the terminal the first time an origin is refused, so a developer
// whose own dev address was turned away can see why and what to set. The
// origin comes from the request: it is quoted and cut short before printing.
const _refusedOriginsLogged = new Set();
const MAX_REFUSED_ORIGINS_LOGGED = 20;

function logRefusedOrigin(origin) {
  const label = origin === undefined ? 'a request with no Origin header' : JSON.stringify(String(origin).slice(0, 200));
  if (_refusedOriginsLogged.has(label) || _refusedOriginsLogged.size >= MAX_REFUSED_ORIGINS_LOGGED) {
    return;
  }
  _refusedOriginsLogged.add(label);
  console.warn(`SpyneJS CMS: refused a write from ${label}. ${REFUSED_ORIGIN_MESSAGE}`);
}

/**
 * For the cors package: only an allowed origin is answered with
 * Access-Control-Allow-Origin, and only its preflight is approved.
 */
function corsOrigin(origin, callback) {
  callback(null, isAllowedOrigin(origin));
}

/**
 * Express middleware for a route that writes on a POST. The request must
 * carry an allowed Origin; with none, with "null", or with any other origin
 * it is answered 403 and goes no further.
 */
function requireAllowedOrigin(req, res, next) {
  const { origin } = req.headers;
  if (isAllowedOrigin(origin)) {
    next();
    return;
  }
  logRefusedOrigin(origin);
  res.status(403).json({ updated: false, error: REFUSED_ORIGIN_MESSAGE });
}

/**
 * Express middleware for a route that an address alone can reach, such as a
 * GET that an image tag or a link on another site could request. Refused:
 * what the browser marks as coming from another site (Sec-Fetch-Site), what
 * carries an Origin that is not allowed, and what was sent to this server
 * under a name that is not allowed (see isAllowedHost). A request to
 * localhost with neither Sec-Fetch-Site nor Origin, such as curl on this
 * machine, goes through.
 */
function refuseCrossSite(req, res, next) {
  const { origin, host } = req.headers;
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  const isCrossSite = fetchSite === 'cross-site';
  const hasRefusedOrigin = origin !== undefined && isAllowedOrigin(origin) !== true;
  const hasRefusedHost = isAllowedHost(host) !== true;

  if (isCrossSite || hasRefusedOrigin || hasRefusedHost) {
    res.status(403).json({ msg: 'not updated', error: REFUSED_CROSS_SITE_MESSAGE });
    return;
  }
  next();
}

module.exports = {
  isLocalOrigin,
  isAllowedOrigin,
  isAllowedHost,
  getAddedOrigins,
  corsOrigin,
  requireAllowedOrigin,
  refuseCrossSite
};
