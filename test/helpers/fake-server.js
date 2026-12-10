'use strict';

const http = require('http');
const zlib = require('zlib');

const BASE = '/api';

/**
 * A local HTTP server that records every request (method, path, Authorization
 * header and body) and answers each route, such as 'POST /telemetry', with the
 * { status, body } the test set (or a function of the request's body giving
 * it), or never with { hang: true }; 404 otherwise.
 */
function fakeServer(routes = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
      const route = req.url.startsWith(BASE) ? req.url.slice(BASE.length) : req.url;
      const sent = raw.length ? JSON.parse(raw.toString('utf8')) : null;
      requests.push({
        method: req.method,
        path: route,
        authorization: req.headers.authorization ?? null,
        body: sent,
      });
      const answer = routes[`${req.method} ${route}`] || { status: 404 };
      const { status, body, hang } = typeof answer === 'function' ? answer(sent) : answer;
      if (hang) return;
      if (body === undefined) {
        res.writeHead(status);
        res.end();
      } else {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      }
    });
  });

  return {
    requests,
    listen() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}${BASE}`));
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

module.exports = { fakeServer };
