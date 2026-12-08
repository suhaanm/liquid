// Watches the app's own API traffic (same origin, plus origins the owner allows) so the agent can
// see what endpoints exist and what their data looks like. Values are truncated and secrets redacted.
// It never changes a request or response.
import { templatePath } from '../shared/routes.js';

const MAX_ENDPOINTS = 60;
const SECRET_KEY = /pass(word)?|secret|token|auth|session|cookie|ssn|social|card|cvv|cvc|iban|account.?num|routing|otp|pin$|private.?key|api.?key/i;
const endpoints = new Map();
let allowedOrigins = new Set();
let liquidOrigin = '';
let installed = false;

export function shapeOf(value, depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length ? [shapeOf(value[0], depth + 1)] : [];
  if (typeof value === 'object') {
    if (depth > 5) return '{…}';
    const o = {};
    for (const [k, v] of Object.entries(value).slice(0, 40)) o[k] = shapeOf(v, depth + 1);
    return o;
  }
  return typeof value;
}

export function sampleOf(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 2).map((v) => sampleOf(v, depth + 1)).concat(value.length > 2 ? [`…${value.length - 2} more`] : []);
  if (typeof value === 'object') {
    if (depth > 4) return '{…}';
    const o = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) o[k] = SECRET_KEY.test(k) ? '[redacted]' : sampleOf(v, depth + 1);
    return o;
  }
  if (typeof value === 'string') {
    if (/^eyJ[\w-]+\.[\w-]+\./.test(value) || /^(sk|pk|rk)_(live|test)_/.test(value)) return '[redacted]';
    return value.length > 60 ? value.slice(0, 57) + '…' : value;
  }
  return value;
}

function record(method, url, status, contentType, reqBody, resData) {
  let u;
  try { u = new URL(url, location.href); } catch (_) { return; }
  if (liquidOrigin && u.origin === liquidOrigin) return;
  if (u.origin !== location.origin && !allowedOrigins.has(u.origin)) return;
  if (/\.(js|mjs|css|map|png|jpe?g|gif|svg|webp|woff2?|ttf|ico)$/i.test(u.pathname)) return;
  if (/\/(@vite|@fs|__vite|_next\/static|_next\/webpack|sockjs-node|hot-update)/.test(u.pathname)) return;
  const template = templatePath(u.pathname);
  const key = `${method.toUpperCase()} ${u.origin === location.origin ? '' : u.origin}${template}`;
  const prev = endpoints.get(key) || { count: 0 };
  let reqShape;
  if (reqBody != null) { try { reqShape = shapeOf(typeof reqBody === 'string' ? JSON.parse(reqBody) : reqBody); } catch (_) { reqShape = typeof reqBody === 'string' ? 'text' : 'body'; } }
  const entry = {
    method: method.toUpperCase(),
    path: template,
    origin: u.origin === location.origin ? undefined : u.origin,
    example: u.pathname + (u.search ? u.search.slice(0, 120) : ''),
    query: Array.from(new Set([...(prev.query || []), ...u.searchParams.keys()])).slice(0, 12),
    status,
    contentType: (contentType || '').split(';')[0],
    request: reqShape ?? prev.request,
    response: resData !== undefined ? shapeOf(resData) : prev.response,
    sample: resData !== undefined ? sampleOf(resData) : prev.sample,
    count: prev.count + 1,
    lastAt: Date.now(),
  };
  endpoints.delete(key);
  endpoints.set(key, entry);
  while (endpoints.size > MAX_ENDPOINTS) endpoints.delete(endpoints.keys().next().value);
}

export function installNetworkObserver({ liquidServer, apiOrigins = [] } = {}) {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  try { liquidOrigin = new URL(liquidServer).origin; } catch (_) {}
  allowedOrigins = new Set(apiOrigins.map((o) => { try { return new URL(o).origin; } catch (_) { return o; } }));
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function liquidObservedFetch(input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
        const method = (init && init.method) || (input && input.method) || 'GET';
        const body = init && typeof init.body === 'string' ? init.body : undefined;
        p.then((res) => {
          try {
            const ct = res.headers.get('content-type') || '';
            const len = Number(res.headers.get('content-length') || 0);
            if (ct.includes('json') && len < 2_000_000) {
              res.clone().json().then((data) => record(method, url, res.status, ct, body, data), () => record(method, url, res.status, ct, body));
            } else record(method, url, res.status, ct, body);
          } catch (_) { /* observation must never affect the app */ }
        }, () => {});
      } catch (_) {}
      return p;
    };
  }
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const open = XHR.prototype.open; const send = XHR.prototype.send;
    XHR.prototype.open = function (method, url) { try { this.__liquid = { method, url: String(url) }; } catch (_) {} return open.apply(this, arguments); };
    XHR.prototype.send = function (body) {
      try {
        const meta = this.__liquid;
        if (meta) this.addEventListener('load', () => {
          try {
            const ct = this.getResponseHeader('content-type') || '';
            let data;
            if (ct.includes('json')) { if (this.responseType === 'json') data = this.response; else if (!this.responseType || this.responseType === 'text') data = JSON.parse(this.responseText); }
            record(meta.method, meta.url, this.status, ct, typeof body === 'string' ? body : undefined, data);
          } catch (_) {}
        });
      } catch (_) {}
      return send.apply(this, arguments);
    };
  }
}

export function observedEndpoints() {
  return Array.from(endpoints.values()).sort((a, b) => b.lastAt - a.lastAt);
}
