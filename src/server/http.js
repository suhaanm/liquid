// A tiny router with JSON bodies, CORS, errors and server-sent events. No framework needed.
import zlib from 'node:zlib';
export class HttpError extends Error {
  constructor(status, message, data) { super(message); this.status = status; this.data = data; }
}

export function createRouter() {
  const routes = [];
  const add = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\/:([A-Za-z_]+)(\.[a-z]+)?/g, (_, k, ext) => { keys.push(k); return '/([^/]+?)' + (ext ? ext.replace('.', '\\.') : ''); }).replace(/\/\*$/, '/(.*)') + '/?$');
    if (pattern.endsWith('/*')) keys.push('rest');
    routes.push({ method, re, keys, handler, pattern });
  };
  const match = (method, pathname) => {
    let pathMatched = false;
    for (const r of routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1] || ''); });
      return { handler: r.handler, params, pattern: r.pattern };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  };
  return {
    get: (p, h) => add('GET', p, h), post: (p, h) => add('POST', p, h), put: (p, h) => add('PUT', p, h),
    patch: (p, h) => add('PATCH', p, h), delete: (p, h) => add('DELETE', p, h), match,
  };
}

export async function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, `Request body too large (limit ${Math.round(limit / 1024)} KB)`)); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { throw new HttpError(400, 'Body must be JSON'); }
}

// JSON or text. Bodies over 2 KB are gzipped when the client accepts it (dashboard lists can be large).
export function send(res, status, data, headers = {}) {
  if (res.headersSent) return;
  let body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  const h = { 'Content-Type': typeof data === 'string' && !headers['Content-Type'] ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers };
  const ae = res.req && String(res.req.headers['accept-encoding'] || '');
  if (ae && /\bgzip\b/.test(ae) && Buffer.byteLength(body) > 2048 && !h['Content-Encoding']) {
    body = zlib.gzipSync(body, { level: 6 });
    h['Content-Encoding'] = 'gzip';
    h.Vary = h.Vary ? `${h.Vary}, Accept-Encoding` : 'Accept-Encoding';
  }
  res.writeHead(status, h);
  res.end(res.req && res.req.method === 'HEAD' ? undefined : body);
}

// An origin pattern: an exact origin, "*", or an origin with * standing for one or more host labels or a port:
// "http://localhost:*", "https://*.example.com". Anchored, so "https://*.example.com" never matches
// "https://example.com.evil.net".
export function originMatches(origin, pattern) {
  if (pattern === '*' || pattern === origin) return true;
  if (!pattern.includes('*')) return false;
  const parts = pattern.split('*');
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let src = esc(parts[0]);
  for (let i = 1; i < parts.length; i++) src += (parts[i - 1].endsWith(':') ? '\\d{1,5}' : '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*') + esc(parts[i]);
  return new RegExp(`^${src}$`).test(origin);
}

// credentials: allow cookies on Liquid's requests, for apps behind a sign-in proxy (Cloudflare Access, IAP,
// oauth2-proxy) that must see its cookie on every request, Liquid's included.
export function cors(req, res, allowed, { credentials = false } = {}) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const ok = allowed === '*' || (Array.isArray(allowed) && allowed.some((a) => originMatches(origin, String(a))));
  if (!ok) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  if (credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  // Monitoring tools (Datadog RUM, Sentry, New Relic, OpenTelemetry) wrap fetch and add tracing headers
  // (traceparent, x-datadog-*, sentry-trace, baggage): whatever the browser asks for is allowed, minus the ones
  // only the browser may set.
  const asked = String(req.headers['access-control-request-headers'] || '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(h) && !/^(cookie|host|origin|content-length|connection|proxy-|sec-)/.test(h)).slice(0, 30);
  res.setHeader('Access-Control-Allow-Headers', Array.from(new Set(['authorization', 'content-type', 'accept', 'last-event-id', ...asked])).join(', '));
  res.setHeader('Vary', 'Origin, Access-Control-Request-Headers');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  return true;
}

// Server-sent events. Returns { send(type, data, id), close(), closed }.
export function sse(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  // 2 KB of padding first: some proxies (and older Azure/IIS front ends) hold back a response until they have a buffer
  // full, which would stall a stream. Then a ping every 15 s, under every common idle timeout (Cloudflare 100 s,
  // Azure 230 s, AWS ALB 60 s); the browser treats 45 s of silence as a dead stream and reconnects.
  res.write(`: connected${' '.repeat(2048)}\n\n`);
  const stream = { closed: false };
  const ping = setInterval(() => { if (!stream.closed) res.write(`event: ping\ndata: ${Date.now()}\n\n`); }, 15000);
  ping.unref?.();
  const close = () => { if (stream.closed) return; stream.closed = true; clearInterval(ping); try { res.end(); } catch (_) {} stream.onclose && stream.onclose(); };
  req.on('close', close);
  stream.send = (type, data, id) => {
    if (stream.closed) return;
    let out = '';
    if (id != null) out += `id: ${id}\n`;
    out += `event: ${type}\n`;
    for (const line of JSON.stringify(data ?? null).split('\n')) out += `data: ${line}\n`;
    res.write(out + '\n');
  };
  stream.close = close;
  return stream;
}
