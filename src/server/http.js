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

// A body must arrive within LIQUID_BODY_TIMEOUT_MS (by default 60 s, more for the few routes that take bodies over
// 6 MB: 100 KB/s): a client trickling one byte at a time would otherwise hold its connection for as long as it
// likes. It gets a 408, and the connection is closed a moment later.
export async function readBody(req, limit = 4 * 1024 * 1024, { timeoutMs = Number(process.env.LIQUID_BODY_TIMEOUT_MS) || Math.max(60000, Math.round(limit / 100)) } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []; let settled = false;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => {
      settle(reject, new HttpError(408, 'The request body took too long to arrive'));
      req.pause(); setTimeout(() => req.destroy(), 1000).unref();
    }, timeoutMs);
    timer.unref();
    // Too large: the 413 is answered while the rest of the body is read and thrown away, so a client that is still
    // sending gets the answer instead of a reset connection (closing the connection right after the answer resets it
    // under a client that is still writing), and the connection stays usable. A client that keeps sending past 10x the
    // limit, or for 10 s more, is cut off.
    let draining = false;
    req.on('data', (c) => {
      size += c.length;
      if (draining) { if (size > limit * 10) req.destroy(); return; }
      if (size > limit) {
        draining = true; chunks.length = 0;
        settle(reject, new HttpError(413, `Request body too large (limit ${Math.round(limit / 1024)} KB)`, { code: 'too-large' }));
        const cut = setTimeout(() => req.destroy(), 10000); cut.unref();
        req.once('end', () => clearTimeout(cut));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => settle(resolve, Buffer.concat(chunks)));
    req.on('error', (e) => settle(reject, e));
    req.on('close', () => settle(reject, new HttpError(400, 'The request was closed before its body arrived')));
  });
}

export async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { throw new HttpError(400, 'Body must be JSON'); }
}

// Vary lists merged, each token once (compared without case): what is already on the response, then the new ones.
// "*" stands alone. Every place that varies a response adds to the header instead of replacing it (a gzipped answer
// used to lose "Vary: Origin" and a CORS answer "Accept-Encoding", so a shared cache could serve one origin's copy to
// another).
export function mergeVary(...values) {
  const out = []; const seen = new Set();
  for (const v of values) {
    for (const t of (Array.isArray(v) ? v.join(',') : String(v ?? '')).split(',')) {
      const tok = t.trim(); const k = tok.toLowerCase();
      if (!tok || seen.has(k)) continue;
      if (tok === '*') return '*';
      seen.add(k); out.push(tok);
    }
  }
  return out.join(', ');
}
export function addVary(res, value) {
  const merged = mergeVary(typeof res.getHeader === 'function' ? res.getHeader('Vary') : null, value);
  if (merged) res.setHeader('Vary', merged);
  return merged;
}

// JSON or text. Bodies over 2 KB are gzipped when the client accepts it (dashboard lists can be large).
export function send(res, status, data, headers = {}) {
  if (res.headersSent) return;
  let body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  const h = { 'Content-Type': typeof data === 'string' && !headers['Content-Type'] ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers };
  const ae = res.req && String(res.req.headers['accept-encoding'] || '');
  const varyKey = Object.keys(h).find((k) => k.toLowerCase() === 'vary');
  let vary = mergeVary(typeof res.getHeader === 'function' ? res.getHeader('Vary') : null, varyKey ? h[varyKey] : null);
  if (varyKey) delete h[varyKey];
  // (a body big enough to be gzipped for some clients varies on Accept-Encoding for all of them, plain copies too)
  if (Buffer.byteLength(body) > 2048 && !h['Content-Encoding']) {
    vary = mergeVary(vary, 'Accept-Encoding');
    if (ae && /\bgzip\b/.test(ae)) { body = zlib.gzipSync(body, { level: 6 }); h['Content-Encoding'] = 'gzip'; }
  }
  if (vary) h.Vary = vary;
  res.writeHead(status, h);
  res.end(res.req && res.req.method === 'HEAD' ? undefined : body);
}

// An origin pattern: an exact origin, "*", or an origin with * standing for one or more host labels or a port:
// "http://localhost:*", "https://*.example.com". Anchored, so "https://*.example.com" never matches
// "https://example.com.evil.net". A port wildcard also matches the origin without a port ("http://localhost:*" covers
// http://localhost, which Capacitor and Cordova Android webviews use).
export function originMatches(origin, pattern) {
  if (pattern === '*' || pattern === origin) return true;
  if (!pattern.includes('*')) return false;
  const parts = pattern.split('*');
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let src = '';
  for (let i = 0; i < parts.length; i++) {
    const port = i < parts.length - 1 && parts[i].endsWith(':');
    src += esc(port ? parts[i].slice(0, -1) : parts[i]);
    if (i < parts.length - 1) src += port ? '(?::\\d{1,5})?' : '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*';
  }
  return new RegExp(`^${src}$`).test(origin);
}

// Is this request for the admin API (/v1/admin/…, under any basePath)?
export const isAdminPath = (url) => /^(?:\/[^?#]*)?\/v1\/admin(?:[/?#]|$)/.test(String(url || '').split(/[?#]/)[0]);

// credentials: allow cookies on Liquid's requests, for apps behind a sign-in proxy (Cloudflare Access, IAP,
// oauth2-proxy) that must see its cookie on every request, Liquid's included.
// adminOrigins (config admin.origins, adminOriginsOf): the origins allowed to call /v1/admin/* from a browser instead of
// `allowed` (the widget's origins). null: the same as every other route. Same-origin requests (the dashboard) never
// get here.
export function cors(req, res, allowed, { credentials = false, adminOrigins = null } = {}) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (Array.isArray(adminOrigins) && isAdminPath(req.url)) allowed = adminOrigins;
  const ok = allowed === '*' || (Array.isArray(allowed) && allowed.some((a) => originMatches(origin, String(a))));
  if (!ok) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  // Credentials (cookies) only for origins listed exactly: with "*" or a wildcard pattern any site matching it could
  // make the browser send its cookies to Liquid and read the answer (a sign-in proxy's cookie, for instance).
  if (credentials && Array.isArray(allowed) && allowed.some((a) => String(a) === origin)) res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  // Monitoring tools (Datadog RUM, Sentry, New Relic, OpenTelemetry) wrap fetch and add tracing headers
  // (traceparent, x-datadog-*, sentry-trace, baggage): whatever the browser asks for is allowed, minus the ones
  // only the browser may set and the proxy headers (X-Forwarded-*, Forwarded, X-Real-IP: a page on another origin
  // must never pass as the dashboard's own origin).
  const asked = String(req.headers['access-control-request-headers'] || '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(h) && !/^(cookie|host|origin|content-length|connection|proxy-|sec-|x-forwarded-|forwarded$|x-real-ip$)/.test(h)).slice(0, 30);
  res.setHeader('Access-Control-Allow-Headers', Array.from(new Set(['authorization', 'content-type', 'accept', 'last-event-id', ...asked])).join(', '));
  addVary(res, 'Origin, Access-Control-Request-Headers');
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
