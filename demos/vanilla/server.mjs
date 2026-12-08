// Ops Desk (vanilla) - multi-page static HTML + vanilla JS, served with the shared API.
// http://localhost:5101   DEMO_VERSION=2 switches to the "v2 release" markup.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from '../api/core.mjs';

const PORT = Number(process.env.PORT) || 5101;
const VERSION = process.env.DEMO_VERSION === '2' ? 2 : 1;
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const VIEWS = join(ROOT, 'views');
const PUBLIC = join(ROOT, 'public');
const api = createApi();

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Tiny server-side "static site" processing:
//   <!--#include name-->            -> views/partials/name.html
//   <!--v1-->...<!--/v1-->          -> kept only in version 1 (same for v2)
//   {{version}} {{orderId}}         -> simple substitutions
//   data-nav="<page>"               -> marks the current sidebar link as active
async function render(view, { page, vars = {} } = {}) {
  let html = await readFile(join(VIEWS, `${view}.html`), 'utf8');
  html = await replaceAsync(html, /<!--#include ([\w-]+)-->/g, (_, name) => readFile(join(VIEWS, 'partials', `${name}.html`), 'utf8'));
  const other = VERSION === 2 ? 1 : 2;
  html = html
    .replace(new RegExp(`<!--v${other}-->[\\s\\S]*?<!--/v${other}-->`, 'g'), '')
    .replace(new RegExp(`<!--/?v${VERSION}-->`, 'g'), '');
  const all = { version: String(VERSION), ...vars };
  html = html.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in all ? escapeHtml(all[k]) : m));
  if (page) html = html.replace(`class="sidebar__link" data-nav="${page}"`, `class="sidebar__link sidebar__link--active" aria-current="page" data-nav="${page}"`);
  return html;
}

async function replaceAsync(str, re, fn) {
  const parts = await Promise.all([...str.matchAll(re)].map((m) => fn(...m)));
  let i = 0;
  return str.replace(re, () => parts[i++]);
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' });
  res.end(html);
}

async function serveStatic(res, pathname) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + sep)) return false;
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  try {
    if (await api.handle(req, res)) return;
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

    if (path.startsWith('/assets/') || path === '/favicon.ico') {
      if (await serveStatic(res, path === '/favicon.ico' ? '/assets/favicon.svg' : path)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain', Allow: 'GET' });
      return res.end('Method not allowed');
    }

    api.applyUserSwitch(req, res, url); // ?as=u_2 sets the demo_user cookie

    if (path === '/') return sendHtml(res, 200, await render('index', { page: 'overview' }));
    if (path === '/orders') return sendHtml(res, 200, await render('orders', { page: 'orders' }));
    if (path === '/settings') return sendHtml(res, 200, await render('settings', { page: 'settings' }));
    const m = path.match(/^\/orders\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const status = api.getOrder(id) ? 200 : 404;
      return sendHtml(res, status, await render('order', { page: 'orders', vars: { orderId: id } }));
    }
    sendHtml(res, 404, await render('404', { vars: { path } }));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal server error');
  }
});

server.listen(PORT, () => console.log(`Ops Desk (vanilla, v${VERSION}) on http://localhost:${PORT}`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
