/**
 * The HTTPS server the phone talks to: the web app's few static files and a
 * small JSON API. Only answers devices on this PC's own network (private
 * addresses), sends strict security headers, and refuses API writes that
 * don't carry the app's own header (so another site can't make a paired
 * phone's browser send them: a custom header needs a CORS preflight, which
 * this server never allows).
 */
const fs = require('fs');
const https = require('https');
const path = require('path');
const network = require('../_streaming/network');

const MAX_BODY = 256 * 1024;
const LATER = Symbol('answered later'); // a route that answers by itself, later (long polls)
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/player.js': ['player.js', 'text/javascript; charset=utf-8'],
  '/padnav.js': ['padnav.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob: data:",
  "connect-src 'self'", "media-src 'self' blob:", "manifest-src 'self'", "base-uri 'none'",
  "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {object} o
 * @param {string} o.webDir         folder with the web app's files
 * @param {string} o.key, o.cert    PEM
 * @param {number} o.port
 * @param {(req) => object|null} o.auth   the paired device a request comes from, or null
 * @param {Object<string, Function>} o.routes  'GET /api/x' -> async (req, { device, body, query, res }) => JSON value;
 *        a route whose name ends in ' public' needs no pairing. A route may answer by itself (and return LATER
 *        if it answers after returning).
 * @param {{ info: Function }} o.log
 * @returns {Promise<https.Server>} once listening
 */
function startServer(o) {
  const server = https.createServer({ key: o.key, cert: o.cert, minVersion: 'TLSv1.2' }, (req, res) => {
    handle(o, req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) o.log.info(`Phone request ${req.method} ${req.url} failed: ${err.stack || err.message}`);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Something went wrong on the PC' : err.message });
      else res.destroy();
    });
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 20000;
  server.requestTimeout = 60000;
  // Only this PC's own network: anything else is dropped before TLS.
  server.on('connection', (socket) => {
    if (!network.isPrivateAddress(socket.remoteAddress)) socket.destroy();
  });
  server.on('tlsClientError', () => {}); // a phone refusing the certificate the first time
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, () => {
      server.removeListener('error', reject);
      server.on('error', err => o.log.info(`Phone server error: ${err.message}`));
      resolve(server);
    });
  });
}

function securityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'gamepad=(self), screen-wake-lock=(self), fullscreen=(self), camera=(), microphone=(), geolocation=()');
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value === undefined ? null : value));
  securityHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handle(o, req, res) {
  const url = new URL(req.url, 'https://phone.invalid');
  const pathname = url.pathname;

  if (!pathname.startsWith('/api/')) {
    const file = STATIC[pathname];
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed');
    if (!file) throw new HttpError(404, 'Not found');
    const body = await fs.promises.readFile(path.join(o.webDir, file[0])).catch(() => {
      throw new HttpError(404, 'Not found');
    });
    securityHeaders(res);
    res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache', 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  const name = `${req.method} ${pathname}`;
  const pub = o.routes[`${name} public`];
  const route = pub || o.routes[name];
  if (!route) throw new HttpError(404, 'Not found');
  if (req.method !== 'GET') {
    // Only the app's own pages send this header (see the top of this file).
    if (req.headers['x-glm-phone'] !== '1') throw new HttpError(403, 'Refused');
    const origin = req.headers.origin;
    if (origin && origin !== `https://${req.headers.host}`) throw new HttpError(403, 'Refused');
  }
  const device = o.auth(req);
  if (!pub && !device) throw new HttpError(401, 'This phone is not paired with this PC');
  let body = null;
  if (req.method === 'POST') {
    const raw = await readBody(req);
    try {
      body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    } catch {
      throw new HttpError(400, 'Bad request');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Bad request');
  }
  const result = await route(req, { device, body, query: url.searchParams, res });
  if (result !== LATER && !res.headersSent && !res.writableEnded) sendJson(res, 200, result);
}

/** Sends an image from a data: URL (covers). */
function sendDataUrl(res, dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon));base64,(.*)$/s.exec(String(dataUrl || ''));
  if (!m) throw new HttpError(404, 'No picture');
  const body = Buffer.from(m[2], 'base64');
  securityHeaders(res);
  res.writeHead(200, { 'Content-Type': m[1], 'Cache-Control': 'private, max-age=600', 'Content-Length': body.length });
  res.end(body);
}

module.exports = { startServer, sendJson, sendDataUrl, HttpError, LATER };
