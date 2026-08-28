const express = require('express');

/**
 * Development mock API. Echoes back the request it receives so an application
 * can exercise a real fetch round-trip before its backend exists.
 *
 *   POST /mock/contact             -> 200 { ok:true, mock:true, received:{...} }
 *   POST /mock/contact?fail=true   -> 500 simulated failure
 *   POST /mock/contact?delay=800   -> same response, 800ms later
 *
 * Mounted on the registry server, whose port is fixed at 52931, so an
 * application can reference a stable URL; and on each CMS app server, whose
 * port is assigned per application, for same-origin requests. Shared here so
 * the two mounts stay identical.
 */
function mountMockEndpoint(app) {
  app.all('/mock/*path', express.json({ limit: '25mb' }), (req, res) => {
    const fail = req.query.fail === 'true';
    const delay = Number(req.query.delay || 0);

    // express 5 returns wildcard matches as an array of path segments
    const path = [].concat(req.params.path ?? []).join('/');

    const respond = () => {
      if (fail) {
        return res.status(500).json({
          ok: false,
          mock: true,
          error: 'Simulated mock failure',
          method: req.method,
          path
        });
      }

      res.json({
        ok: true,
        mock: true,
        method: req.method,
        path,
        query: req.query,
        headers: req.headers,
        received: req.body ?? null,
        timestamp: Date.now()
      });
    };

    delay > 0 ? setTimeout(respond, delay) : respond();
  });
}

module.exports = { mountMockEndpoint };
