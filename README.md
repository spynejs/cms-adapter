# @spynejs/cms-adapter

The **SpyneJS CMS Adapter** connects the SpyneJS CMS **runtime** to a local development environment.

It enables **safe, deterministic editing of local JSON files** by providing a registry, file access, and update pipeline that the CMS runtime can interact with during development.

> This package is an **environment adapter**, not a CMS runtime plugin and not a production server.

---

## Release status

This package represents the **first public release** of the SpyneJS CMS Adapter.

It has been developed and used internally as a **private npm package for over two years** before being published publicly.

The public release focuses on a **stable, intentionally scoped surface area** and may continue to evolve as additional adapters and tooling are introduced.

The adapter is intentionally scoped to **local development workflows** and serves as the **reference implementation** for future CMS environment adapters.

---

## What this is

- A **development-time adapter** for the SpyneJS CMS runtime
- Provides a **local registry** of editable data sources
- Reads and writes **JSON files on disk**
- Applies **path-based updates** to structured data
- Automatically creates **timestamped backups**
- Designed to integrate with the SpyneJS CMS runtime via fetch channels

---

## What this is not

- ❌ Not a CMS runtime plugin
- ❌ Not a production content server
- ❌ Not a generic JSON API
- ❌ Not required in production builds

This adapter exists **only to support local authoring workflows**.

---

## Registry lifecycle

The **first SpyneJS application** that loads the CMS Adapter is responsible for **instantiating the registry**.

By default, the registry is available at:

```
http://localhost:52931
```

The registry:

- Tracks available editable data sources
- Associates each source with file metadata and data paths
- Acts as the coordination layer between the CMS runtime and the filesystem

Subsequent applications reuse the existing registry instance.

---

## Current implementation

The current adapter implementation targets **Webpack-based development environments**.

It runs as a lightweight Node process alongside the dev server and exposes a small HTTP interface used by the CMS runtime.

Future adapters (e.g. Vite, Node-only, or hosted services) will follow the same conceptual contract.

---

## Core responsibilities

### 1. Registry

The adapter exposes a registry endpoint that:

- Enumerates editable data sources
- Associates each source with:
    - File path
    - Initial data path
    - Root data key
- Allows the CMS runtime to discover available data safely

---

### 2. JSON file access

For registered data sources, the adapter can:

- Read JSON files from disk
- Parse structured objects and arrays
- Resolve nested paths deterministically
- Validate updates before writing

---

### 3. Path-based updates

All updates are applied using **explicit data paths**, not string replacement.

Internally, updates follow this model:

- Resolve path from initial data root
- Apply update using functional path helpers
- Preserve unrelated data
- Avoid accidental mutation

This allows the CMS runtime to:

- Track exactly what changed
- Preview edits before persistence
- Support future AI-assisted workflows

---

### 4. Safe writes & backups

Before writing updates:

- The original JSON file is copied
- A timestamped backup is created
- The new version is written atomically

This ensures:

- No silent data loss
- Easy rollback during development
- Confidence when editing live data

---

### 5. Writes only from a local page

The CMS app server writes files on your machine, so it takes a save
(`POST /update`) only from a page served from this machine: the request's
`Origin` must be `localhost`, `127.0.0.1` or `[::1]`, on any port, over http
or https. A request from any other origin, or with no `Origin`, is answered
`403` and nothing is written.

If you serve the dev page from another host name, a name ending in
`.localhost` included, add its full origin to the `SPYNE_CMS_ALLOWED_ORIGINS`
environment variable, a comma-separated list:

```
SPYNE_CMS_ALLOWED_ORIGINS=http://myapp.test:8080 npm start
```

A save names a file that already exists in the app's data directory. The
request cannot choose another folder, and a `fileName` with a path in it is
answered `400`. Putting a saved version back (`GET /revert/<id>`) is refused
when a browser sends it from another site, or to this server under a name that
is not one of the local names above. The app server answers cross-origin
requests (CORS), its `/mock/*` paths included, for the same origins only.

### 6. The registry answers local pages only

The registry server (port `52931`) holds your sign-in and the list of your
apps, so it answers the same origins as above and no others, on every path,
`/mock/*` included. A request from another origin, or one sent to the registry
under a host name that is not local, is answered `403`. A request with no
`Origin`, such as `curl` or a page typed into the address bar, is answered,
unless a browser marks it as made by a page on another site.

Sign-in is the one exception. It comes back from `https://spynejs.com`, which
posts a signed token as JSON to `/auth/callback`: that path, and only that
path, also answers `https://spynejs.com`, and the token is checked against the
spynejs.com public key before anything is stored. A token in the address
(`GET /auth/callback?token=`) is no longer taken.

A `POST` to the registry is taken as `application/json` only, `/mock/*` aside.
An app is registered and removed by the full path of its folder. The
registry's page cannot be shown inside another page.

---

## Security

While `npm start` is running, the adapter runs two small web servers on your
machine: the CMS app server, which saves edits to your data files, and the
registry on port `52931`, which holds your sign-in and the list of your apps.
Neither is part of a built site.

A server on `localhost` can be reached by any page open in your browser, not
only by your own dev page: a page on any website can make the browser send a
request to `http://localhost:52931`. So both servers check where a request
comes from before they answer it.

### What the servers trust

- **A page on this machine.** A browser states the page a request comes from
  in the `Origin` header, and a page cannot change that header. The origin
  must be `localhost`, `127.0.0.1` or `[::1]`, on any port, or one you listed
  in `SPYNE_CMS_ALLOWED_ORIGINS`.
- **A request sent to this machine under a local name.** The registry
  refuses a request that arrives under any other host name, and the CMS app
  server refuses to put a saved version back for one. This stops a domain
  that somebody pointed at `127.0.0.1`.
- **spynejs.com, for sign-in only.** The registry's `/auth/callback` takes a
  `POST` from `https://spynejs.com`, and stores the sign-in only after the
  token's signature passes a check against the spynejs.com public key.
- **A tool on this machine that sends no `Origin`,** such as `curl`. It can
  read from the registry and post JSON to it. A save to the CMS app server
  always needs a local `Origin`.

Any other request is answered `403`. The exact rules are in
[Writes only from a local page](#5-writes-only-from-a-local-page) and
[The registry answers local pages only](#6-the-registry-answers-local-pages-only).

### What they do not protect against

- **Software already running on your machine,** and other pages served from
  `localhost`. Both are trusted.
- **Reading saved versions through a domain pointed at `127.0.0.1`.** The
  CMS app server's page of saved versions does not check the host name yet.
  Such a page can read saved copies of your data files. It cannot save.
- **A changed `host` option.** Both servers listen on `localhost` by default,
  so another computer cannot reach them. If you make them listen on a network
  address, a program on that network can state any `Origin` it likes, and the
  checks above no longer hold.

### Fixed in 0.1.8

Versions 0.1.7 and earlier made none of these checks. While a dev server was
running, a page on another website could:

- save a file through the CMS app server, in a folder that the request named;
- read the sign-in and the list of apps from the registry, clear the sign-in,
  and store a code value that the CMS runs in the dev page.

No use of this is known. Update with:

```
npm update @spynejs/cms-adapter
```

A deployed site was never affected. The adapter and the CMS are development
tools, and neither is in a production build.

---

## Mock API support

The CMS Adapter includes support for **mock API paths** to enable local testing of application fetch calls.

Using the `mock/*path` convention, applications can:

- Simulate API responses locally
- Exercise a real fetch round-trip before a backend exists
- Test error and latency handling without a real service

This is especially useful when developing applications that will later integrate with real services.

### Where to point

The mock is mounted on both adapter servers:

| Server | Port | Use |
|---|---|---|
| Registry | `52931` (fixed) | Recommended. A stable URL an application can reference. |
| CMS app server | assigned per app | Same-origin with the CMS, but the port varies by application. |

Prefer the registry: `http://localhost:52931/mock/<path>`. The CMS app server's
port is assigned per application and changes between installs, so referencing it
directly leaves a URL that stops resolving.

### Behavior

Any method is accepted. The response echoes the request back:

```
POST http://localhost:52931/mock/contact
{ "name": "Ada", "email": "ada@example.com", "message": "hello" }

200 { "ok": true, "mock": true, "method": "POST", "path": "contact",
      "query": {}, "headers": {...}, "received": {...}, "timestamp": 1699999999 }
```

Two query parameters drive the failure paths:

- `?fail=true` — responds `500` with `{ ok: false, error: "Simulated mock failure" }`
- `?delay=800` — sends the same response after 800ms

Both can be combined to test a slow failure.

---

## Integration with the CMS runtime

The CMS Adapter is consumed indirectly by the **`@spynejs/cms`** runtime plugin.

The integration flow looks like this:

1. CMS runtime requests registry information
2. Adapter returns available data sources
3. CMS runtime edits data in memory
4. CMS runtime sends path-based updates
5. Adapter applies updates to disk and writes backups

No application code is modified in this process.

---

## AppBuilder integration

The CMS Adapter is **natively integrated** into the **SpyneJS AppBuilder**.

For AppBuilder-generated applications:

- The adapter is automatically configured
- The registry is started automatically
- Local JSON editing works out of the box

No manual setup is required.

---

## Typical development setup

- SpyneJS application (Webpack)
- `@spynejs/cms` runtime plugin
- `@spynejs/cms-adapter` running locally
- JSON data stored in the application repository

This setup enables:

- Live WYSIWYG editing
- Deterministic data updates
- No coupling between runtime logic and filesystem access

---

## Scope & roadmap

**Current**

- Webpack adapter
- Local JSON editing
- Registry + safe write pipeline
- Mock API path support

**Planned**

- Additional adapters (Vite, Node-only)
- Support for non-JSON sources
- Integration with Spyne Studio
- Remote / hosted data services

---

## License

GPL-3.0-or-later  
Commercial license available.

See `LICENSE.md` for full details.
