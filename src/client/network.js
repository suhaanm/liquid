// Watches the app's own API traffic (same origin, plus origins the owner allows) so the agent can
// see what endpoints exist and what their data looks like. Values are truncated and secrets redacted.
// It never changes a request or response.
import { templatePath } from '../shared/routes.js';
import { cut } from '../shared/text.js';

const MAX_ENDPOINTS = 60;
const SECRET_KEY = /pass(word)?|secret|token|auth|session|cookie|ssn|social|card|cvv|cvc|iban|account.?num|routing|otp|pin$|private.?key|api.?key|last.?(4|four)|^exp$|exp(iry|iration)(.?(month|year|date))?$|exp.?(month|year|date)$|(gate|door|access|entry|alarm|security|pin).?code/i;
// Personal details are shown to the agent as a shape, never as the value: contact details, addresses, people's names,
// and free-text notes (delivery instructions hold gate codes and the like).
const PERSONAL_KEY = /e.?mail|phone|mobile|tel$|address|street|postcode|post.?code|zip|birth|dob|passport|licen[cs]e|tax.?id|national.?id|^name$|full.?name|first.?name|last.?name|given.?name|family.?name|sur.?name|middle.?name|maiden|display.?name|user.?name|nick.?name|card.?holder|holder.?name|account.?holder|(customer|contact|client|recipient|billing|shipping|account|owner|person|member|patient|employee|guest|buyer|seller|sender|receiver|author|signer).?name|billing|shipping|note$|notes$|comment|instruction|memo/i;
// (a town on its own, or at the end of a name: billing_city, billingCity; not capacity or velocity)
const PLACE_KEY = /^(city|town)$|[_-](city|town)$|[a-z](City|Town)$/;
const personal = (k) => PERSONAL_KEY.test(k) || PLACE_KEY.test(k);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[\d\s().-]{7,20}$/;
const MAX_BODY = 1_000_000; // bigger responses are counted, not read
let liquidPrefix = '';
const endpoints = new Map();
let allowedOrigins = new Set();
let liquidOrigin = '';
let installed = false;
// Off while no Liquid runs (destroy()), and while the page is on a route Liquid stays out of (data-exclude): nothing
// is recorded then, not even a response that arrives after the page has left that route.
let active = false;
let excludedFn = null;
const excludedNow = () => { try { return !!(excludedFn && excludedFn()); } catch (_) { return false; } };
const recording = () => active && !excludedNow();
let origFetch = null; let fetchWrapper = null;
let xhrOrig = null; let xhrWrappers = null;

// Which site a URL belongs to: its origin, or protocol and host where the origin is "null" (apps served from custom
// schemes such as capacitor://localhost, tauri://localhost or app://, and file:// pages), so pages and API calls of
// such an app still count as its own.
// What relative URLs in the page resolve against: its <base href> when it has one (Angular apps always do, and
// sub-path apps often), as the browser does for links, fetch and XHR; else the address.
export function pageBase() { try { return (typeof document !== 'undefined' && document.baseURI) || location.href; } catch (_) { return location.href; } }

export function originKey(u) {
  const o = u && u.origin;
  return o && o !== 'null' ? o : `${u.protocol}//${u.host}`;
}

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
    for (const [k, v] of Object.entries(value).slice(0, 30)) o[k] = SECRET_KEY.test(k) ? '[redacted]' : personal(k) && v != null && typeof v !== 'object' ? `[${typeof v}]` : sampleOf(v, depth + 1);
    return o;
  }
  if (typeof value === 'string') {
    if (/^eyJ[\w-]+\.[\w-]+\./.test(value) || /^(sk|pk|rk)_(live|test)_/.test(value)) return '[redacted]';
    if (EMAIL.test(value)) return '[email]';
    if (PHONE.test(value) && /\d{7}/.test(value.replace(/\D/g, ''))) return '[phone]';
    return value.length > 60 ? cut(value, 57) + '…' : value;
  }
  return value;
}

function record(method, url, status, contentType, reqBody, resData) {
  if (!recording()) return;
  let u;
  try { u = new URL(url, pageBase()); } catch (_) { return; }
  if (liquidPrefix && (u.href === liquidPrefix || u.href.startsWith(`${liquidPrefix}/`))) return;
  const site = originKey(u); const own = site === originKey(location);
  if (!own && !allowedOrigins.has(site)) return;
  if (/\.(js|mjs|css|map|png|jpe?g|gif|svg|webp|woff2?|ttf|ico)$/i.test(u.pathname)) return;
  if (/\/(@vite|@fs|__vite|_next\/static|_next\/webpack|sockjs-node|hot-update)/.test(u.pathname)) return;
  const template = templatePath(u.pathname);
  const key = `${method.toUpperCase()} ${own ? '' : site}${template}`;
  const prev = endpoints.get(key) || { count: 0 };
  let reqShape;
  if (reqBody != null) { try { reqShape = shapeOf(typeof reqBody === 'string' ? JSON.parse(reqBody) : reqBody); } catch (_) { reqShape = typeof reqBody === 'string' ? 'text' : 'body'; } }
  const entry = {
    method: method.toUpperCase(),
    path: template,
    origin: own ? undefined : site,
    // query values can hold personal details (search terms, emails): only the names are kept
    example: u.pathname + (u.search ? `?${[...u.searchParams.keys()].slice(0, 12).map((k) => `${k}=…`).join('&')}` : ''),
    query: [...new Set([...(prev.query || []), ...u.searchParams.keys()])].slice(0, 12),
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

// application/json and +json only: never streams (ndjson, event streams), which would never finish.
const isJson = (ct) => /^application\/([\w.-]+\+)?json\b/i.test(ct.trim());

// A response body read only up to MAX_BODY bytes; null when larger (the reader is cancelled).
async function readCapped(res) {
  const reader = res.body.getReader();
  const chunks = []; let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_BODY) { try { reader.cancel(); } catch (_) {} return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(n); let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return new TextDecoder().decode(all);
}

// excluded(): whether the page is on a route Liquid stays out of right now.
export function installNetworkObserver({ liquidServer, apiOrigins = [], excluded = null } = {}) {
  if (typeof window === 'undefined') return;
  try { const lu = new URL(liquidServer); liquidOrigin = lu.origin; liquidPrefix = lu.href.replace(/\/$/, ''); } catch (_) {}
  allowedOrigins = new Set(apiOrigins.map((o) => { try { return originKey(new URL(o)); } catch (_) { return o; } }));
  excludedFn = excluded; active = true;
  if (installed) {
    // a Liquid started again after destroy(): its hooks go back where nothing else has replaced them since
    if (fetchWrapper && window.fetch === origFetch) window.fetch = fetchWrapper;
    const P = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (P && xhrWrappers && P.open === xhrOrig.open && P.send === xhrOrig.send) { P.open = xhrWrappers.open; P.send = xhrWrappers.send; }
    return;
  }
  installed = true;
  origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = fetchWrapper = function liquidObservedFetch(input, init) {
      const p = origFetch.apply(this, arguments);
      if (!recording()) return p; // (a request made on an excluded route is never looked at)
      try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
        const method = (init && init.method) || (input && input.method) || 'GET';
        const body = init && typeof init.body === 'string' ? init.body : undefined;
        p.then((res) => {
          try {
            const ct = res.headers.get('content-type') || '';
            const len = Number(res.headers.get('content-length') || 0);
            if (isJson(ct) && len < MAX_BODY && res.body) {
              readCapped(res.clone()).then((text) => { let data; try { data = text == null ? undefined : JSON.parse(text); } catch (_) {} record(method, url, res.status, ct, body, data); }, () => record(method, url, res.status, ct, body));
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
    xhrOrig = { open, send };
    xhrWrappers = {};
    XHR.prototype.open = xhrWrappers.open = function (method, url) { try { this.__liquid = { method, url: String(url) }; } catch (_) {} return open.apply(this, arguments); };
    XHR.prototype.send = xhrWrappers.send = function (body) {
      try {
        const meta = this.__liquid;
        if (meta && recording()) this.addEventListener('load', () => {
          try {
            const ct = this.getResponseHeader('content-type') || '';
            let data;
            if (isJson(ct)) { if (this.responseType === 'json') data = this.response; else if ((!this.responseType || this.responseType === 'text') && this.responseText.length < MAX_BODY) data = JSON.parse(this.responseText); }
            record(meta.method, meta.url, this.status, ct, typeof body === 'string' ? body : undefined, data);
          } catch (_) {}
        });
      } catch (_) {}
      return send.apply(this, arguments);
    };
  }
}

export function observedEndpoints() {
  return [...endpoints.values()].sort((a, b) => b.lastAt - a.lastAt);
}

// destroy(): nothing more is recorded, what was is forgotten, and fetch and XHR get their own functions back where
// nothing has wrapped them since (otherwise the wrappers stay, doing nothing but call through).
export function uninstallNetworkObserver() {
  active = false; excludedFn = null; endpoints.clear();
  if (typeof window === 'undefined' || !installed) return;
  if (fetchWrapper && window.fetch === fetchWrapper) window.fetch = origFetch;
  const P = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (P && xhrWrappers && P.open === xhrWrappers.open && P.send === xhrWrappers.send) { P.open = xhrOrig.open; P.send = xhrOrig.send; }
}
