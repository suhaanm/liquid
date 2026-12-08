// Ops Desk (csp) - vanilla JS single-page app behind a strict, per-request-nonce
// Content-Security-Policy. Embeds the shared API. http://localhost:5109
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from '../api/core.mjs';

const PORT = Number(process.env.PORT) || 5109;
const VERSION = process.env.DEMO_VERSION === '2' ? 2 : 1;
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const api = createApi();

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

// The Liquid server(s) this page may talk to. Space-separated; tests add the scripted-agent server here.
const LIQUID = (process.env.LIQUID_ORIGINS || 'http://localhost:4400 http://127.0.0.1:4410').trim().split(/\s+/).join(' ');
export const cspFor = (nonce) =>
  `default-src 'self'; script-src 'nonce-${nonce}' 'strict-dynamic'; style-src 'self' 'nonce-${nonce}' ${LIQUID}; connect-src 'self' ${LIQUID}; img-src 'self' data:`;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const TITLES = { overview: 'Overview', orders: 'Orders', order: 'Order details', settings: 'Settings', 'not-found': 'Page not found' };
const NAV_FOR = { overview: 'overview', orders: 'orders', order: 'orders', settings: 'settings' };

// The shell is the same for every route; the client-side router renders the view.
async function renderShell({ nonce, route }) {
  let html = await readFile(join(ROOT, 'views', 'shell.html'), 'utf8');
  const other = VERSION === 2 ? 1 : 2;
  html = html
    .replace(new RegExp(`<!--v${other}-->[\\s\\S]*?<!--/v${other}-->`, 'g'), '')
    .replace(new RegExp(`<!--/?v${VERSION}-->`, 'g'), '');
  const vars = { nonce, version: String(VERSION), title: TITLES[route] || 'Ops Desk' };
  html = html.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? escapeHtml(vars[k]) : m));
  const nav = NAV_FOR[route];
  if (nav) html = html.replace(`class="nav-item" data-route="${nav}"`, `class="nav-item is-active" aria-current="page" data-route="${nav}"`);
  return html;
}

async function serveStatic(res, pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + sep)) return false;
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

function routeFor(path) {
  if (path === '/') return 'overview';
  if (path === '/orders') return 'orders';
  if (path === '/settings') return 'settings';
  const m = path.match(/^\/orders\/([^/]+)$/);
  if (m) return api.getOrder(decodeURIComponent(m[1])) ? 'order' : 'order-missing';
  return 'not-found';
}

const server = createServer(async (req, res) => {
  try {
    if (await api.handle(req, res)) return;
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

    if (path.startsWith('/assets/') || path === '/favicon.ico') {
      if (await serveStatic(res, path === '/favicon.ico' ? '/assets/favicon.svg' : path)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET' });
      return res.end('Method not allowed');
    }

    api.applyUserSwitch(req, res, url); // ?as=u_2 sets the demo_user cookie

    const route = routeFor(path);
    const nonce = randomBytes(16).toString('base64');
    const html = await renderShell({ nonce, route: route === 'order-missing' ? 'order' : route });
    res.writeHead(route === 'not-found' || route === 'order-missing' ? 404 : 200, {
      'Content-Type': TYPES['.html'],
      'Content-Security-Policy': cspFor(nonce),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    res.end(html);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal server error');
  }
});

server.listen(PORT, () => console.log(`Ops Desk (csp, v${VERSION}) on http://localhost:${PORT}`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
