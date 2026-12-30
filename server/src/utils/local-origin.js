/**
 * Which pages the CMS app server answers and takes writes from.
 *
 * The app server saves files on the developer's machine. A browser states the
 * page a request comes from in the Origin header, and a page cannot change
 * that header, so a write is taken only when it names a page served from this
 * machine:
 *
 *   http or https, any port, and a host of
 *   localhost, 127.0.0.1 or [::1]
 *
 * A name ending in .localhost is not on the list. Chrome and Firefox send
 * such a name to this machine themselves, but Safari asks the system, and
 * macOS passes the name on to DNS: on a network that answers it, a page at
 * http://anything.localhost is not a page on this machine.
 *
 * A developer who serves the dev page from another host name adds its full
 * origin to the SPYNE_CMS_ALLOWED_ORIGINS environment variable, a
 * comma-separated list:
 *
 *   SPYNE_CMS_ALLOWED_ORIGINS=http://myapp.test:8080 npm start
 */

const LOCAL_HOST_NAMES = ['localhost', '127.0.0.1', '[::1]'];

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

const isLocalHostName = (hostname) => LOCAL_HOST_NAMES.includes(hostname);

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

const quoted = (text) => JSON.stringify(String(text).slice(0, 200));

function logOnce(key, line) {
  if (_refusedOriginsLogged.has(key) || _refusedOriginsLogged.size >= MAX_REFUSED_ORIGINS_LOGGED) {
    return;
  }
  _refusedOriginsLogged.add(key);
  console.warn(line);
}

function logRefusedOrigin(origin, what = 'a write', message = REFUSED_ORIGIN_MESSAGE) {
  const label = origin === undefined ? 'a request with no Origin header' : quoted(origin);
  logOnce(`${what} ${label}`, `SpyneJS CMS: refused ${what} from ${label}. ${message}`);
}

// The same, for the name a request was sent to this server under.
function logRefusedHost(host) {
  const label = host === undefined ? 'no host name' : quoted(host);
  logOnce(`host ${label}`, `SpyneJS CMS: refused a request sent to this server as ${label}. ${REFUSED_HOST_NAME_MESSAGE}`);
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

const REFUSED_HOST_NAME_MESSAGE =
  'This server answers only requests sent to it as localhost. ' +
  'Another dev address is allowed by listing its origin in SPYNE_CMS_ALLOWED_ORIGINS.';

/**
 * Express middleware for every address of the CMS app server. A request sent
 * to this server under a name that is not allowed (see isAllowedHost) is
 * refused, whatever it asks for: the page of saved versions and the saved
 * versions themselves, a save, a revert, a static file, /mock/.
 *
 * A page served from a domain that was pointed at 127.0.0.1 is, to the
 * browser, a page of this server: it could read whatever a GET returns. The
 * name in Host is the one sign that the request was not meant for localhost.
 */
function refuseForeignHost(req, res, next) {
  const { host } = req.headers;
  if (isAllowedHost(host) === true) {
    next();
    return;
  }
  logRefusedHost(host);
  res.status(403).json({ updated: false, error: REFUSED_HOST_NAME_MESSAGE });
}

// ────────────────────────────────────────────────
//  The registry server (port 52931)
// ────────────────────────────────────────────────
//
// The registry holds the developer's sign-in and the list of their apps, and
// every dev page on the machine asks it which CMS server is theirs. It answers
// pages on this machine and nothing else, with one exception: sign-in comes
// back from spynejs.com, which posts a signed token to /auth/callback.

const REFUSED_REGISTRY_ORIGIN_MESSAGE =
  'The Spyne Registry answers only pages on this computer (localhost). ' +
  'Another dev address is allowed by listing its origin in SPYNE_CMS_ALLOWED_ORIGINS, ' +
  'in the environment of the dev server that runs the registry.';

const REFUSED_HOST_MESSAGE =
  'The Spyne Registry answers only requests sent to it as localhost.';

const REFUSED_NOT_JSON_MESSAGE =
  'This address takes a POST only as application/json.';

const REFUSED_REGISTRY_CROSS_SITE_MESSAGE =
  'The Spyne Registry does not answer a request that a page on another site made.';

// The pages that sign-in comes back from. /auth/callback is the only address
// that answers them, and the token they post is checked against the
// spynejs.com public key before anything is stored.
const SIGN_IN_ORIGINS = ['https://spynejs.com', 'https://www.spynejs.com'];
const SIGN_IN_PATH = '/auth/callback';
const MOCK_PATH_START = '/mock/';

// Express matches a path without regard to case or to one trailing slash, so
// the same is done here before a path is compared.
const normalizedPath = (req) => String(req.path || '').toLowerCase().replace(/\/+$/, '');

const isSignInRequest = (req) => normalizedPath(req) === SIGN_IN_PATH;
const isMockRequest = (req) => `${normalizedPath(req)}/`.startsWith(MOCK_PATH_START);

/**
 * Whether the registry answers this origin for this request: an allowed
 * origin anywhere, and a sign-in origin at /auth/callback only.
 */
function isRegistryOriginAllowed(req, origin) {
  if (isAllowedOrigin(origin)) {
    return true;
  }
  return isSignInRequest(req) && SIGN_IN_ORIGINS.includes(origin);
}

/**
 * For the cors package, in its per-request form: CORS headers and an approved
 * preflight go only to an origin the registry answers for that address.
 */
function registryCorsOptions(req, callback) {
  callback(null, { origin: isRegistryOriginAllowed(req, req.headers.origin) });
}

/**
 * Express middleware for every address of the registry. Refused, with 403:
 *
 *  - a request sent to the registry under a name that is not local (see
 *    isAllowedHost);
 *  - a request whose Origin is not one the registry answers. A browser adds
 *    Origin to every request a page makes to another origin with fetch, and to
 *    every POST it sends to another origin, so this covers a page on another
 *    site. A request with no Origin, such as a tool on this machine or a page
 *    typed into the address bar, goes through;
 *  - a request with no Origin that the browser marks as made from another
 *    site (Sec-Fetch-Site: cross-site): an image, script or frame on that
 *    site, or its fetch in no-cors mode, none of which send Origin with a GET.
 *    A link on another site that opens one of the registry's pages in the tab
 *    is let through, because that site cannot read the page. A link to the
 *    sign-in address finds nothing there: sign-in is a POST only;
 *  - a POST that is not application/json, /mock/ aside. A page on another
 *    site can send a form or plain text without asking first, but not JSON,
 *    and the answer to its asking is the refusal above. This closes the
 *    addresses that write for a browser that leaves Origin off a form's POST.
 */
function guardRegistryRequest(req, res, next) {
  const { origin, host } = req.headers;

  if (isAllowedHost(host) !== true) {
    res.status(403).json({ ok: false, error: REFUSED_HOST_MESSAGE });
    return;
  }

  if (origin !== undefined && isRegistryOriginAllowed(req, origin) !== true) {
    logRefusedOrigin(origin, 'a request to the registry', REFUSED_REGISTRY_ORIGIN_MESSAGE);
    res.status(403).json({ ok: false, error: REFUSED_REGISTRY_ORIGIN_MESSAGE });
    return;
  }

  const isLinkToAPage = req.headers['sec-fetch-dest'] === 'document';
  if (origin === undefined && req.headers['sec-fetch-site'] === 'cross-site' && isLinkToAPage !== true) {
    res.status(403).json({ ok: false, error: REFUSED_REGISTRY_CROSS_SITE_MESSAGE });
    return;
  }

  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const mustBeJson = req.method === 'POST' && isMockRequest(req) !== true;
  if (mustBeJson && contentType !== 'application/json') {
    res.status(403).json({ ok: false, error: REFUSED_NOT_JSON_MESSAGE });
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
  refuseCrossSite,
  refuseForeignHost,
  SIGN_IN_ORIGINS,
  isRegistryOriginAllowed,
  registryCorsOptions,
  guardRegistryRequest
};
