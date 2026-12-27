'use strict';

const http = require('http');
const zlib = require('zlib');

const BASE = '/api';

/**
 * A local HTTP server that records every request (method, path, the
 * Authorization and Saillogger-Installation headers, and body) and answers
 * each route, such as 'POST /telemetry', with the { status, body, headers }
 * the test set (or a function of the request's body and record giving it),
 * never with { hang: true }, or by closing the connection with
 * { drop: true }; 404 otherwise. `routes` may be changed while it runs.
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
      const record = {
        method: req.method,
        path: route,
        authorization: req.headers.authorization ?? null,
        installation: req.headers['saillogger-installation'] ?? null,
        body: sent,
      };
      requests.push(record);
      const answer = routes[`${req.method} ${route}`] || { status: 404 };
      const { status, body, headers = {}, hang, drop } = typeof answer === 'function' ? answer(sent, record) : answer;
      if (hang) return;
      if (drop) {
        req.socket.destroy();
        return;
      }
      if (body === undefined) {
        res.writeHead(status, headers);
        res.end();
      } else {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      }
    });
  });

  return {
    requests,
    routes,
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
