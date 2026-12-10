// Validates a proposed change before any browser gets it: shape, sizes, selectors, cron, and a static safety lint of
// the browser code. A proposal previews in the asker's browser right away (an owner's too), so the lint is what stands
// between instructions planted in a page and that browser; the runtime's guards (src/client/runtime.js) back it up.
// Both are layered defences, not a sandbox: change code runs with the page's powers (docs/security.md).
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { Cron } from 'croner';
import { parseHTML } from 'linkedom';
import { unstableTokens, cssSelectors } from '../shared/selectors.js';
// The selectors a change's CSS relies on, pseudo-classes dropped (for checking them against a page snapshot).
export { cssSelectors };
import { cut } from '../shared/text.js';
import { tagProblem, attrProblem } from '../shared/safety.js';

const LIMITS = { title: 80, summary: 400, css: 60_000, js: 120_000, routes: 20, route: 256, anchors: 20, checks: 25, server: 5, fnCode: 40_000 };
// Liquid itself (its global, settings, queue, internals, widget, the session token on its script tag, its API) is off
// limits to change code: a change that obeyed instructions planted in the page would otherwise reach the person's
// Liquid session and publish itself.
const LIQUID = 'change code may not reach Liquid itself (window.Liquid, liquidSettings, its widget, its token or its API)';
const LIQUID_NAMES = new Set(['Liquid', 'liquidSettings', 'liquidQueue']);
const isLiquidName = (s) => LIQUID_NAMES.has(s) || /^__l(iquid|q)/i.test(s);
// Liquid's API routes, after its own path prefix (/v1/changes/…, /liquid/v1/changes/…): an app's own /api/v1/me is
// not one of them.
const LIQUID_ROUTES = '(?:admin|changes|runs|code|store|session|notifications|data|stream|requests|health|fn|me|poll|events)';
const CHECK_TYPES = new Set(['exists', 'absent', 'count', 'text', 'visible', 'hidden', 'style', 'attr', 'js']);
const FORBIDDEN_GLOBALS = {
  eval: 'eval is not allowed',
  Function: 'the Function constructor is not allowed',
  fetch: 'use ctx.api.get/post (same-origin, with the user session) instead of fetch; outside data goes through a server function',
  XMLHttpRequest: 'use ctx.api instead of XMLHttpRequest',
  WebSocket: 'WebSockets are not available to changes',
  EventSource: 'EventSource is not available to changes',
  importScripts: 'importScripts is not allowed',
  localStorage: 'use ctx.store (synced per person) instead of localStorage',
  sessionStorage: 'use ctx.store instead of sessionStorage',
  indexedDB: 'use ctx.store instead of indexedDB',
  globalThis: 'globalThis is not allowed; use document/window members directly',
  self: '`self` is not allowed',
  top: '`top` is not allowed',
  parent: '`parent` is not allowed',
  frames: '`frames` is not allowed',
  opener: '`opener` is not allowed',
  open: 'use ctx.navigate (same app) or a normal link instead of open()',
  Image: 'use ctx.create("img", { src }) with an image from this app instead of new Image()',
  Audio: 'use ctx.create("audio", { src }) with a file from this app instead of new Audio()',
  Worker: 'workers are not available to changes',
  SharedWorker: 'workers are not available to changes',
  WebAssembly: 'WebAssembly is not available to changes',
  RTCPeerConnection: 'WebRTC is not available to changes',
  webkitRTCPeerConnection: 'WebRTC is not available to changes',
  Reflect: 'Reflect is not allowed; access properties directly',
  navigation: 'the Navigation API is not available to changes; use ctx.navigate(path)',
  BroadcastChannel: 'BroadcastChannel is not available to changes',
  caches: 'the Cache API is not available to changes',
  cookieStore: 'reading or writing cookies is not allowed',
  DOMParser: 'parsing HTML outside ctx is not allowed; use ctx.inject(target, position, html) or ctx.patch(el, { html })',
  fetchLater: 'use ctx.api instead of fetchLater',
  WebTransport: 'WebTransport is not available to changes',
  Liquid: LIQUID, liquidSettings: LIQUID, liquidQueue: LIQUID,
};
// Names a change may not declare for itself (const fetch = …, function f(Function) {}, catch (Liquid) {}): a local of
// that name would hide what the code really calls from a reader, and from this lint.
// (fetch is left out: references resolve through scopes, and a local helper called fetch is a pattern tests rely on)
const UNSHADOWABLE = new Set(['Function', 'eval', 'fetchLater', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'Worker', 'SharedWorker', 'Image', 'Audio', 'Reflect', 'globalThis', 'window', 'document', 'navigator', 'location', 'Liquid', 'liquidSettings', 'liquidQueue', 'Object', 'Array', 'String', 'Proxy', 'importScripts', 'localStorage', 'sessionStorage', 'indexedDB', 'navigation', 'caches', 'cookieStore', 'DOMParser', 'BroadcastChannel', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'WebAssembly', 'atob', 'decodeURIComponent', 'decodeURI', 'unescape']);
// Property names a change never touches, on any object (also through obj["na" + "me"]); ctx.* is Liquid's own API.
const FORBIDDEN_PROPS = {
  cookie: 'reading or writing cookies is not allowed',
  sendBeacon: 'sendBeacon is not allowed',
  fetch: 'use ctx.api instead of fetch',
  eval: 'eval is not allowed',
  defaultView: 'reaching the window through defaultView is not allowed',
  contentWindow: 'reaching into frames is not allowed',
  contentDocument: 'reaching into frames is not allowed',
  constructor: 'accessing .constructor is not allowed',
  __proto__: 'accessing .__proto__ is not allowed',
  __defineGetter__: 'not allowed', __defineSetter__: 'not allowed', __lookupGetter__: 'not allowed', __lookupSetter__: 'not allowed',
  serviceWorker: 'service workers are not available to changes',
  credentials: 'the credentials API is not available to changes',
  localStorage: 'use ctx.store instead of localStorage',
  sessionStorage: 'use ctx.store instead of sessionStorage',
  indexedDB: 'use ctx.store instead of indexedDB',
  XMLHttpRequest: 'use ctx.api instead',
  WebSocket: 'WebSockets are not available to changes',
  importScripts: 'importScripts is not allowed',
  ping: 'link pings are not allowed',
  write: null, // document.write only, below
  // a scripted click follows a link or sends a form without the person; ctx.click refuses links to other sites
  click: 'calling .click() is not allowed in changes (it can follow links or send forms without the person); use ctx.click(el) to press one of the app\'s own buttons',
  initMouseEvent: 'synthetic clicks are not allowed in changes; use ctx.click(el)',
  createContextualFragment: 'parsing HTML outside ctx is not allowed; use ctx.inject(target, position, html) or ctx.patch(el, { html })',
  setHTMLUnsafe: 'parsing HTML outside ctx is not allowed; use ctx.patch(el, { html })',
  parseHTMLUnsafe: 'parsing HTML outside ctx is not allowed; use ctx.inject(target, position, html)',
  createAttribute: 'use setAttribute with a written-out name (or ctx.patch(el, { attrs }))',
  createAttributeNS: 'use setAttribute with a written-out name (or ctx.patch(el, { attrs }))',
  setAttributeNode: 'use setAttribute with a written-out name (or ctx.patch(el, { attrs }))',
  setAttributeNodeNS: 'use setAttribute with a written-out name (or ctx.patch(el, { attrs }))',
  setNamedItem: 'use setAttribute with a written-out name (or ctx.patch(el, { attrs }))',
  setNamedItemNS: 'use setAttribute with a written-out name (or ctx.patch(el, { attrs }))',
  navigation: 'the Navigation API is not available to changes; use ctx.navigate(path)',
  caches: 'the Cache API is not available to changes',
  cookieStore: 'reading or writing cookies is not allowed',
  Function: 'the Function constructor is not allowed',
  fetchLater: 'use ctx.api instead of fetchLater',
  Liquid: LIQUID, liquidSettings: LIQUID, liquidQueue: LIQUID,
};
// The page's global objects. A change uses their members directly; passing them around (const w = window,
// (d => d.cookie)(document), { ...window }) hides what the code does from this lint, so it is refused.
const GLOBAL_OBJECTS = new Set(['window', 'document', 'navigator', 'location']);
const FORBIDDEN_MEMBERS = {
  'document.cookie': 'reading or writing cookies is not allowed',
  'document.write': 'document.write is not allowed',
  'document.writeln': 'document.writeln is not allowed',
  'document.open': 'document.open is not allowed',
  'navigator.sendBeacon': 'sendBeacon is not allowed',
  'window.fetch': 'use ctx.api instead of fetch',
  'window.eval': 'eval is not allowed',
  'window.localStorage': 'use ctx.store instead of localStorage',
  'window.sessionStorage': 'use ctx.store instead of sessionStorage',
  'window.XMLHttpRequest': 'use ctx.api instead',
  'window.open': 'use ctx.navigate (same app) or a normal link instead of window.open',
  'location.assign': 'use ctx.navigate(path) instead',
  'location.replace': 'use ctx.navigate(path) instead',
  'window.location.assign': 'use ctx.navigate(path) instead',
  'window.location.replace': 'use ctx.navigate(path) instead',
};

// ---------- addresses ----------
// Loading anything from another site (an image, a style, a frame, a form post, a ping) would send the person's data
// there without them doing anything, so changes may only *link* to other sites (an <a>/<area> href); loading is limited
// to the app's own host and the owner's runtime.allowHosts. Addresses are read the way browsers read them (WHATWG URL:
// punycode, short/octal/hex IPv4, backslashes as slashes, tabs and newlines dropped), against the page's origin.
const HOLE = '﷐'; // a part of a string only known at run time (a noncharacter: never in real text)
// Where an address to another host can start: a special scheme, or two slashes either way round ("//host", "\\host").
const URL_START = /(?:^|[\s"'`=(,;<>[{|+*﷐])((?:https?|wss?|ftp):|[\\/]{2})/gi;
const URL_STOP = /[\s"'`<>(){}|^﷐]/;
const URL_MAX = 2048;     // an address is read up to this many characters
const ADDRESS_MAX = 400;  // addresses checked per piece of text (more: refused, it can't be checked in time)
// How browsers and CSS read an address: CSS escapes (\2f) decode.
const cssDecode = (t) => String(t).replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; } }).replace(/\\([^\n0-9a-f])/gi, '$1');
// Every reading of a piece of text: as written, without tabs and newlines (browsers drop them inside addresses), and
// with CSS escapes decoded.
const readings = (t) => Array.from(new Set([String(t), String(t).replace(/[\t\n\r]/g, ''), cssDecode(t)]));
const normHost = (h) => { try { return new URL(`http://${h}`).hostname; } catch (_) { return String(h).toLowerCase(); } };
// The page, the owner's allowHosts and Liquid's own address, worked out once per set of options.
const prepared = new WeakMap();
function prep(opts = {}) {
  if (opts.__prepared) return opts;
  let P = prepared.get(opts);
  if (P) return P;
  let page = null; try { page = opts.pageOrigin ? new URL(opts.pageOrigin) : null; } catch (_) {}
  // "cdn.example.net" (ports 80 and 443), "cdn.example.net:8443", "localhost:*" (any port), "*.example.net"
  const allow = (opts.allowHosts || []).map((a) => {
    let x = String(a).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '');
    let port = null; const pm = /:(\d+|\*)$/.exec(x); if (pm && !/^\[[^\]]*$/.test(x.slice(0, pm.index))) { port = pm[1]; x = x.slice(0, pm.index); }
    return x.startsWith('*.') ? { wild: true, host: normHost(x.slice(2)), port } : { wild: false, host: normHost(x), port };
  }).filter((a) => a.host);
  const liquid = [].concat(opts.liquidUrl || []).map((u) => { try { const x = new URL(u); return { origin: x.origin, path: x.pathname.replace(/\/+$/, '') }; } catch (_) { return null; } }).filter(Boolean);
  const base = page ? page.href : 'https://page.invalid/';
  // the same app is often served over both schemes ("https:\\host" is a path on an https page, another host on http)
  const bases = [base, base.replace(/^(https?):/, (_, s) => (s === 'https' ? 'http:' : 'https:'))];
  P = { __prepared: true, base, bases, pageHost: page ? page.hostname : null, pagePort: page ? portOf(page) : null, pageOrigin: page ? page.origin : null, allow, liquid };
  prepared.set(opts, P);
  return P;
}
const portOf = (u) => u.port || (/^(https|wss):$/.test(u.protocol) ? '443' : '80');
const DEFAULT_PORT = /^(80|443)$/;
// The page's own host (its port, or either default port: the same app over http and https) or an allowHosts entry.
// Another port of the page's host is another site (another program may listen there).
function hostAllowed(u, P) {
  const h = u.hostname.toLowerCase(); const port = portOf(u);
  if (P.pageHost && h === P.pageHost && (port === P.pagePort || (DEFAULT_PORT.test(port) && DEFAULT_PORT.test(P.pagePort)))) return true;
  return P.allow.some((a) => (a.wild ? h === a.host || h.endsWith(`.${a.host}`) : h === a.host) && (a.port === '*' || (a.port ? a.port === port : DEFAULT_PORT.test(port))));
}
function isLiquidUrl(u, P) {
  for (const L of P.liquid) {
    if (u.origin !== L.origin) continue;
    if (L.path) { if (u.pathname === L.path || u.pathname.startsWith(`${L.path}/`)) return true; } else if (L.origin !== P.pageOrigin || /^\/(v1|dashboard)\/|^\/liquid(\.min|\.panel)?\.m?js/.test(u.pathname)) return true;
  }
  return false;
}
const XML_NS = /^https?:\/\/www\.w3\.org\/(2000\/svg|1999\/xhtml|1999\/xlink|1998\/Math\/MathML|XML\/1998\/namespace|2000\/xmlns\/?)$/;
// Liquid mounted under a path of the app's own origin (/liquid): relative addresses into it count too.
function liquidPathIn(text, P) {
  return P.liquid.some((L) => L.path && L.origin === P.pageOrigin && new RegExp(`(?:^|[\\s"'\`=(,;<>\uFDD0])${L.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/?#"'\\s)]|$)`).test(text));
}
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whether a string is an address of Liquid's own API: its path, read like a browser (dot segments, tabs, doubled
// slashes, %2F), is Liquid's prefix + /v1/<route> (or /v1/ + a part only known at run time). When Liquid lives on
// another origin than the page, relative paths are the app's own and never Liquid's.
function liquidApiPath(v, P) {
  const here = P.liquid.filter((L) => L.origin === P.pageOrigin);
  if (P.liquid.length && !here.length) return false;
  const t = v.replace(/[\t\n\r]/g, '').trim();
  if (!/^([a-z][a-z0-9+.-]*:|[\\/]|\.|v1[\\/])/i.test(t)) return false;
  const gap = t.indexOf(HOLE); const head = (gap < 0 ? t : t.slice(0, gap)).slice(0, URL_MAX);
  let u; try { u = new URL(head, P.base); } catch (_) { return false; }
  if (P.pageOrigin && u.origin !== P.pageOrigin) return false; // another origin: the address checks judge it
  let path = u.pathname; try { path = decodeURIComponent(path); } catch (_) {}
  path = path.replace(/[\\/]+/g, '/');
  // (Liquid's address unknown: at the root, or under /liquid as the docs mount it)
  for (const pre of here.length ? here.map((L) => L.path) : ['', '/liquid']) {
    if (new RegExp(`^${esc(pre)}/v1/${LIQUID_ROUTES}(?:/|$)`, 'i').test(path)) return true;
    if (gap >= 0 && new RegExp(`^${esc(pre)}/v1/?$`, 'i').test(path)) return true;
  }
  return false;
}
const shown = (s) => cut(String(s).replace(/﷐+/g, '…'), 80);
// The address starting at text[start]: another site's, one whose host is only known at run time, Liquid's, or fine.
function addressAt(text, start, P) {
  let end = start; const max = Math.min(text.length, start + URL_MAX); while (end < max && !URL_STOP.test(text[end])) end++;
  const raw = text.slice(start, end);
  if (XML_NS.test(raw) && text[end] !== HOLE) return null; // a namespace name (createElementNS, xmlns=), never fetched
  const rest = raw.replace(/^[a-z][a-z0-9+.-]*:/i, '').replace(/^[\\/]*/, '');
  // "https://" + host, `//${host}`, "https://app.example.com" + more host: the host is decided at run time
  if (text[end] === HOLE && !/[\\/?#]/.test(rest)) return { kind: 'computed', shown: shown(raw) };
  for (const base of P.bases) {
    let u; try { u = new URL(raw, base); } catch (_) { continue; }
    if (!/^(https?|wss?|ftp):$/.test(u.protocol)) continue;
    if (isLiquidUrl(u, P)) return { kind: 'liquid', shown: shown(raw) };
    if (hostAllowed(u, P)) continue;
    const h = u.hostname.replace(/^\[|\]$/g, '');
    return { kind: 'offsite', shown: shown(raw) + (raw.toLowerCase().includes(h) ? '' : ` (${u.hostname})`) };
  }
  return null;
}
// What is wrong with the addresses in a piece of text, given how the text is used (link: an <a>/<area> href).
// Markup ("<div …>…"): only what loads counts (attribute values like src, srcset, style, and <style> contents), not
// its text, its titles or its links.
function addressProblems(text, P, { link = false } = {}) {
  const out = [];
  for (const r of readings(text)) {
    const mk = /^[\s\uFDD0]*</.test(r) ? scanMarkup(r) : null;
    const inside = (ranges, i) => { for (const [a, b] of ranges) if (i >= a && i <= b) return true; return false; };
    const seen = new Set(); let n = 0;
    for (const m of r.matchAll(URL_START)) {
      const start = m.index + m[0].length - m[1].length;
      if (mk && !inside(mk.loads, start)) continue;
      const key = r.slice(start, start + 200);
      if (seen.has(key)) continue;
      seen.add(key);
      if (++n > ADDRESS_MAX) { out.push('a piece of text holds too many addresses to check; split it up'); break; }
      const a = addressAt(r, start, P);
      if (!a) continue;
      if (a.kind === 'liquid') out.push(`${a.shown}: ${LIQUID}`);
      else if (link) continue;
      else if (a.kind === 'computed') out.push(`an address built from parts that starts with "${a.shown}" may reach another site; changes can link to other sites (<a href>) but not load from them.`);
      else out.push(`${a.shown} is another site; a change may link to it (<a href>) but not load anything from it (images, styles, frames, forms and pings send the person's data there). Use a file from this app or a server function.`);
    }
  }
  return out;
}

// ---------- markup in strings ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n', sol: '/', bsol: '\\', lpar: '(', rpar: ')', period: '.', comma: ',', num: '#', excl: '!', semi: ';', equals: '=', commat: '@', nbsp: ' ' };
const decodeEntities = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e) => { const k = e.toLowerCase(); if (k[0] === '#') { try { return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10)); } catch (_) { return ''; } } return ENTITIES[k] ?? m; });
const URL_ATTR_NAMES = /^(src|srcset|href|xlink:href|poster|data|background|action|formaction|style|imagesrcset|lowsrc|dynsrc)$/i;
// The tags and attributes of the markup in a string, read the way an HTML tokenizer reads them ("<img/src=x/onerror=…"
// has an onerror; entities in values decode): refused elements and attributes, names only known at run time, the
// ranges of <a>/<area> hrefs (links) and decoded addresses that differ from what is written.
const LOAD_ATTRS = /^(src|srcset|href|xlink:href|poster|data|background|action|formaction|style|imagesrcset|lowsrc|dynsrc|codebase|manifest|icon)$/;
function scanMarkup(s) {
  const problems = []; const links = []; const decoded = []; const loads = [];
  const TAG = /<([a-z﷐][^\s/>]*)/gi;
  let m;
  while ((m = TAG.exec(s)) && problems.length < 10) {
    const tag = m[1].toLowerCase();
    if (tag.includes(HOLE)) problems.push('markup whose tag name is only known at run time is not allowed; write the tag out');
    else { const p = tagProblem(tag); if (p) problems.push(p); }
    let i = TAG.lastIndex;
    for (;;) {
      while (i < s.length && /[\s/]/.test(s[i])) i++;
      if (i >= s.length || s[i] === '>') break;
      let j = i + 1; while (j < s.length && !/[\s/>=]/.test(s[j])) j++;
      const name = s.slice(i, j).toLowerCase(); i = j;
      while (i < s.length && /\s/.test(s[i])) i++;
      let value = null; let vs = i; let ve = i;
      if (s[i] === '=') {
        i++; while (i < s.length && /\s/.test(s[i])) i++;
        const q = s[i];
        if (q === '"' || q === "'") { vs = i + 1; ve = s.indexOf(q, vs); if (ve < 0) ve = s.length; i = ve + 1; } else { vs = i; while (i < s.length && !/[\s>]/.test(s[i])) i++; ve = i; }
        value = s.slice(vs, ve);
      }
      if (name.includes(HOLE)) { problems.push('markup whose attribute names are only known at run time is not allowed; write attribute names out'); continue; }
      const val = value == null ? null : decodeEntities(value);
      const p = attrProblem(name, val, tag);
      if (p) problems.push(p);
      if ((name === 'href' || name === 'xlink:href') && (tag === 'a' || tag === 'area')) links.push([vs, ve]);
      else {
        if (value != null && LOAD_ATTRS.test(name)) loads.push([vs, ve]);
        if (val != null && val !== value && URL_ATTR_NAMES.test(name)) decoded.push(val);
      }
    }
    TAG.lastIndex = Math.max(TAG.lastIndex, i);
    // a <style> element's contents load what they name
    if (tag === 'style') { const close = s.toLowerCase().indexOf('</style', TAG.lastIndex); const e = close < 0 ? s.length : close; loads.push([TAG.lastIndex, e]); TAG.lastIndex = e; }
  }
  return { problems, links, decoded, loads };
}

// ---------- constant parts of strings ----------
const constString = (n) => {
  if (!n) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && !n.expressions.length) return n.quasis.map((q) => q.value.cooked).join('');
  if (n.type === 'BinaryExpression' && n.operator === '+') { const a = constString(n.left); const b = constString(n.right); return a != null && b != null ? a + b : null; }
  return null;
};
const propName = (node) => (node.computed ? constString(node.property) : node.property && node.property.name);
const rootName = (node) => { let n = node; while (n && (n.type === 'MemberExpression' || n.type === 'CallExpression' || n.type === 'ChainExpression')) n = n.type === 'CallExpression' ? n.callee : n.type === 'ChainExpression' ? n.expression : n.object; return n && n.type === 'Identifier' ? n.name : null; };
const keyName = (p) => (p && p.key ? (p.key.type === 'Identifier' ? p.key.name : typeof p.key.value === 'string' ? p.key.value : null) : null);
const DECODERS = /^(atob|decodeURIComponent|decodeURI|unescape)$/;
const STRING_METHODS = /^(join|concat|toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|trim|trimStart|trimEnd|toString|fromCharCode|fromCodePoint)$/;
// A string expression with what is only known at run time as HOLE: follows `const` names declared once, concatenation,
// template literals, [...].join(), .concat(), case changes, and the decoders code uses to hide what a string says
// (atob, String.fromCharCode, decodeURIComponent, unescape).
const EVAL_MAX = 20000; // longer values keep their start (and end in a gap)
const capped = (s) => (s.length > EVAL_MAX ? s.slice(0, EVAL_MAX) + HOLE : s);
function makeEval(consts) {
  const whole = (s) => (s.includes(HOLE) ? null : s);
  const memo = new Map();
  const ev = (n, d = 0) => {
    if (!n || d > 40) return HOLE;
    if (memo.has(n)) return memo.get(n);
    const v = capped(ev1(n, d));
    memo.set(n, v);
    return v;
  };
  const ev1 = (n, d) => {
    switch (n.type) {
      case 'Literal': return typeof n.value === 'string' ? n.value : !n.regex && (typeof n.value === 'number' || typeof n.value === 'boolean') ? String(n.value) : HOLE;
      case 'TemplateLiteral': { let s = ''; n.quasis.forEach((q, i) => { s += q.value.cooked == null ? HOLE : q.value.cooked; if (i < n.expressions.length) s += ev(n.expressions[i], d + 1); }); return s; }
      case 'BinaryExpression': {
        if (n.operator !== '+') return HOLE;
        // a long chain a + b + c + … is left-deep: walked with a loop, never recursion per term
        const parts = []; let x = n;
        while (x.type === 'BinaryExpression' && x.operator === '+' && !memo.has(x)) { parts.push(x.right); x = x.left; }
        let out = ev(x, d + 1);
        for (let i = parts.length - 1; i >= 0 && out.length <= EVAL_MAX; i--) out += ev(parts[i], d + 1);
        return out;
      }
      case 'Identifier': { const init = consts.get(n.name); return init ? ev(init, d + 1) : HOLE; }
      case 'ChainExpression': return ev(n.expression, d + 1);
      case 'SequenceExpression': return ev(n.expressions[n.expressions.length - 1], d + 1);
      case 'CallExpression': {
        const c = n.callee; const a = n.arguments;
        if (c.type === 'Identifier' && DECODERS.test(c.name) && a.length === 1) {
          const v = whole(ev(a[0], d + 1)); if (v == null) return HOLE;
          try { return c.name === 'atob' ? globalThis.atob(v) : globalThis[c.name](v); } catch (_) { return HOLE; }
        }
        if (c.type === 'Identifier' && c.name === 'String' && a.length === 1) return ev(a[0], d + 1);
        if (c.type !== 'MemberExpression') return HOLE;
        const m = c.computed ? whole(ev(c.property, d + 1)) : c.property.name;
        if (!m || !STRING_METHODS.test(m)) return HOLE;
        if (m === 'fromCharCode' || m === 'fromCodePoint') {
          if (!(c.object.type === 'Identifier' && c.object.name === 'String')) return HOLE;
          const codes = a.map((x) => whole(ev(x, d + 1))).map(Number);
          if (codes.some((x) => !Number.isInteger(x) || x < 0 || x > 0x10ffff)) return HOLE;
          try { return m === 'fromCharCode' ? String.fromCharCode(...codes) : String.fromCodePoint(...codes); } catch (_) { return HOLE; }
        }
        if (m === 'join') {
          const arr = c.object.type === 'ArrayExpression' ? c.object : c.object.type === 'Identifier' && consts.get(c.object.name) && consts.get(c.object.name).type === 'ArrayExpression' ? consts.get(c.object.name) : null;
          if (!arr) return HOLE;
          const sep = a.length ? ev(a[0], d + 1) : ',';
          return arr.elements.map((x) => (x && x.type !== 'SpreadElement' ? ev(x, d + 1) : HOLE)).join(sep);
        }
        const base = ev(c.object, d + 1);
        if (m === 'concat') return base + a.map((x) => ev(x, d + 1)).join('');
        if (/lower/i.test(m)) return base.toLowerCase();
        if (/upper/i.test(m)) return base.toUpperCase();
        if (m === 'trim') return base.trim();
        if (m === 'trimStart') return base.trimStart();
        if (m === 'trimEnd') return base.trimEnd();
        return base; // toString
      }
      default: return HOLE;
    }
  };
  return ev;
}
// Whether a call builds a string out of its arguments or receiver (so they are checked as part of the whole).
const composes = (call) => call && call.type === 'CallExpression' && ((call.callee.type === 'Identifier' && (DECODERS.test(call.callee.name) || call.callee.name === 'String')) || (call.callee.type === 'MemberExpression' && STRING_METHODS.test(call.callee.computed ? constString(call.callee.property) || '' : call.callee.property.name)));

// The element type a selector picks when its last part names one ("nav a.docs" -> "a"), else null.
function selectorTag(sel) {
  if (typeof sel !== 'string') return null;
  const tags = sel.split(',').map((p) => { const segs = p.split('>>>'); const comp = segs[segs.length - 1].trim().split(/[\s>+~]+/).pop() || ''; const t = /^([a-z][a-z0-9-]*)/i.exec(comp); return t ? t[1].toLowerCase() : null; });
  return tags.every((t) => t && t === tags[0]) ? tags[0] : null;
}
const ANCHOR = /^(a|area)$/;

function memberName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression' && !node.computed) { const o = memberName(node.object); return o ? `${o}.${node.property.name}` : null; }
  return null;
}

function isReference(node, ancestors) {
  const parent = ancestors[ancestors.length - 2];
  if (!parent) return true;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return false;
  if ((parent.type === 'Property' || parent.type === 'PropertyDefinition' || parent.type === 'MethodDefinition') && parent.key === node && !parent.computed) return parent.type === 'Property' && parent.shorthand && parent.value === node;
  if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') return false;
  if (parent.type === 'ImportSpecifier' || parent.type === 'ExportSpecifier') return false;
  return true;
}

// ---------- walking the code ----------
// Every node once, parents first, with its ancestors (the last one is the node itself), using a stack of its own: a
// 3,000-term concatenation is as deep as it is long, and recursion (acorn-walk's full walks) would overflow on it.
// enter(node) returning false skips what is inside the node.
function walkAll(root, cb, enter = null) {
  const seen = new Set(); const anc = [];
  const stack = [[root, undefined, 0]];
  while (stack.length) {
    const [node, override, depth] = stack.pop();
    anc.length = depth;
    if (anc[depth - 1] !== node) anc.push(node);
    if (!seen.has(node)) { seen.add(node); cb(node, anc); if (enter && enter(node) === false) continue; }
    const kids = [];
    const visit = walk.base[override || node.type];
    if (visit) visit(node, null, (child, _st, ov) => { if (child) kids.push([child, ov, anc.length]); });
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

// ---------- scopes ----------
// Which names a scope declares: let/const/class/function in a block (the change runs in strict mode, so function
// declarations are block-scoped), var, parameters and its own name in a function, a catch parameter. A reference is a
// local when a scope around it declares the name: never by name across the whole code (a parameter called Function
// somewhere must not hide the Function constructor everywhere else).
const SCOPES = /^(Program|BlockStatement|StaticBlock|SwitchStatement|ForStatement|ForInStatement|ForOfStatement|CatchClause|FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ClassExpression)$/;
function scopeNames(node, cache) {
  let s = cache.get(node);
  if (s) return s;
  s = new Set();
  const block = (body) => {
    for (const st of body) {
      if (st.type === 'VariableDeclaration' && st.kind !== 'var') for (const d of st.declarations) collectPattern(d.id, s);
      else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) s.add(st.id.name);
    }
  };
  const t = node.type;
  if (t === 'FunctionDeclaration' || t === 'FunctionExpression' || t === 'ArrowFunctionExpression') {
    for (const p of node.params) collectPattern(p, s);
    if (t === 'FunctionExpression' && node.id) s.add(node.id.name);
    if (t !== 'ArrowFunctionExpression') s.add('arguments');
    // var anywhere in its body, nested functions aside
    walkAll(node.body, (d) => { if (d.type === 'VariableDeclaration' && d.kind === 'var') for (const x of d.declarations) collectPattern(x.id, s); }, (d) => !/Function/.test(d.type));
  } else if (t === 'BlockStatement' || t === 'Program' || t === 'StaticBlock') block(node.body);
  else if (t === 'SwitchStatement') for (const c of node.cases) block(c.consequent);
  else if (t === 'ForStatement' || t === 'ForInStatement' || t === 'ForOfStatement') { const d = node.init || node.left; if (d && d.type === 'VariableDeclaration' && d.kind !== 'var') for (const x of d.declarations) collectPattern(x.id, s); }
  else if (t === 'CatchClause' && node.param) collectPattern(node.param, s);
  else if (t === 'ClassExpression' && node.id) s.add(node.id.name);
  cache.set(node, s);
  return s;
}

function collectPattern(p, names) {
  if (!p) return;
  if (p.type === 'Identifier') names.add(p.name);
  else if (p.type === 'ObjectPattern') for (const pr of p.properties) collectPattern(pr.value || pr.argument, names);
  else if (p.type === 'ArrayPattern') for (const el of p.elements) collectPattern(el, names);
  else if (p.type === 'RestElement') collectPattern(p.argument, names);
  else if (p.type === 'AssignmentPattern') collectPattern(p.left, names);
}

// The parameters a change's code receives (keep in step with src/client/exec.js PARAMS): ctx, and guarded timers
// under the global names. A change declaring one of these names itself (const setTimeout = …) cannot run.
const CHANGE_PARAMS = ['ctx', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask'];
export { CHANGE_PARAMS };
// Calls whose first argument is a selector (ctx.$, ctx.watch, el.querySelector…): checked for generated names.
const SELECTOR_ARG = new Set(['$', '$$', 'watch', 'hide', 'ready', 'table', 'inject', 'on', 'querySelector', 'querySelectorAll', 'closest', 'matches']);
// Elements of the page itself (not ones the change creates): ctx.$/$$, document queries, body/head, and what a
// ctx.watch or ctx.on callback receives.
const PAGE_CALLS = /^(ctx\.\$\$?|ctx\.byText|ctx\.ready|document\.(querySelector|querySelectorAll|getElementById|getElementsByClassName|getElementsByTagName|getElementsByName))$/;
const NAV_PROPS = new Set(['parentElement', 'parentNode', 'firstElementChild', 'lastElementChild', 'nextElementSibling', 'previousElementSibling', 'offsetParent']);
// Writing to a page element directly, and what ctx.patch (which undoes itself) takes instead.
const WRITE_PROPS = { className: 'ctx.patch(el, { classes: … })', textContent: 'ctx.patch(el, { text })', innerText: 'ctx.patch(el, { text })', innerHTML: 'ctx.patch(el, { html })', outerHTML: 'ctx.patch(el, { html })', hidden: 'ctx.hide(el)', title: 'ctx.patch(el, { attrs: … })', id: 'ctx.patch(el, { attrs: … })', style: 'ctx.patch(el, { style: … })', dataset: 'ctx.patch(el, { attrs: … })', src: 'ctx.patch(el, { attrs: … })', href: 'ctx.patch(el, { attrs: … })' };
const WRITE_METHODS = { setAttribute: 'ctx.patch(el, { attrs: … })', removeAttribute: 'ctx.patch(el, { attrs: … })', toggleAttribute: 'ctx.patch(el, { attrs: … })', remove: 'ctx.hide(el)', replaceWith: 'ctx.patch(el, { html }) or ctx.inject', replaceChildren: 'ctx.patch(el, { html })', insertAdjacentHTML: 'ctx.inject(el, position, html)' };
const LIST_METHODS = { classList: ['add', 'remove', 'toggle', 'replace'], style: ['setProperty', 'removeProperty'] };
// For a write (an assignment target or a called method): the page element it writes to and what to use instead.
function directWrite(node, vars) {
  if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') {
    if (memberName(node.left) === 'document.title') return 'ctx.onCleanup(() => { document.title = before; })';
    for (let n = node.left; n && n.type === 'MemberExpression'; n = n.object) { const p = propName(n); if (WRITE_PROPS[p] && isPageExpr(n.object, vars)) return WRITE_PROPS[p]; }
  }
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
    const m = propName(node.callee); const obj = node.callee.object;
    if (WRITE_METHODS[m] && isPageExpr(obj, vars)) return WRITE_METHODS[m];
    if (obj.type === 'MemberExpression' && LIST_METHODS[propName(obj)] && LIST_METHODS[propName(obj)].includes(m) && isPageExpr(obj.object, vars)) return propName(obj) === 'style' ? 'ctx.patch(el, { style: … })' : 'ctx.patch(el, { classes: { add/remove: […] } })';
  }
  return null;
}
function isPageExpr(n, vars) {
  if (!n) return false;
  if (n.type === 'AwaitExpression' || n.type === 'ChainExpression') return isPageExpr(n.argument || n.expression, vars);
  if (n.type === 'Identifier') return vars.has(n.name);
  if (n.type === 'MemberExpression') {
    const nm = memberName(n);
    if (nm && /^document\.(body|documentElement|head)$/.test(nm)) return true;
    if (n.computed) return isPageExpr(n.object, vars); // list[0]
    return NAV_PROPS.has(n.property.name) && isPageExpr(n.object, vars);
  }
  if (n.type === 'CallExpression') {
    if (PAGE_CALLS.test(memberName(n.callee) || '')) return true;
    return n.callee.type === 'MemberExpression' && ['querySelector', 'querySelectorAll', 'closest', 'item'].includes(propName(n.callee)) && isPageExpr(n.callee.object, vars);
  }
  return false;
}
const isFn = (n) => n && (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression');
// A watch callback that returns its own cleanup undoes what it wrote.
function returnsCleanup(fn) {
  if (fn.expression) return isFn(fn.body);
  let found = false;
  walk.recursive(fn.body, null, { Function() {}, ReturnStatement(n) { if (n.argument && (isFn(n.argument) || n.argument.type === 'Identifier' || n.argument.type === 'CallExpression')) found = true; } });
  return found;
}

// How many times each name is declared anywhere in the code (variables, parameters, functions, classes, catch).
function declarationCounts(nodes) {
  const counts = new Map(); const add = (set) => { for (const n of set) counts.set(n, (counts.get(n) || 0) + 1); };
  for (const n of nodes) {
    const s = new Set();
    if (n.type === 'VariableDeclarator') collectPattern(n.id, s);
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') { if (n.id) s.add(n.id.name); for (const p of n.params) collectPattern(p, s); }
    if (n.type === 'CatchClause' && n.param) collectPattern(n.param, s);
    if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.id) s.add(n.id.name);
    add(s);
  }
  return counts;
}
// Mouse events whose "click" follows links and sends forms when dispatched (MouseEvent and its subclasses).
const MOUSE_EVENTS = /^(MouseEvent|PointerEvent|WheelEvent|DragEvent)$/;
const GLOBAL_PROPS = /^(window|self|document|top|parent|frames|globalThis|defaultView|ownerDocument|location|navigator)$/;
const LOCATION_WRITE = /^(?:(?:window|self|document|globalThis)\.){0,2}location(?:\.(?:href|pathname|search|hash|host|hostname|protocol|port))?$/;

export function lintClientCode(js, opts = {}) {
  if (js && js.length > LIMITS.js) return { errors: [`js is too long (${js.length} chars; limit ${LIMITS.js})`], warnings: [] };
  try { return lintClientCode1(js, opts); } catch (e) {
    // (code nested so deeply that walking it overflows: refused rather than half checked)
    if (e instanceof RangeError) return { errors: ['the code is nested too deeply to check; split long expressions and deep nesting'], warnings: [] };
    throw e;
  }
}
function lintClientCode1(js, opts) {
  const errors = []; const warnings = [];
  if (!js || !js.trim()) return { errors, warnings };
  const P = prep(opts);
  let ast;
  // the same parameters the browser passes (src/client/exec.js PARAMS): the change's guarded timers shadow the globals
  const wrapped = `(async function liquidChange(${CHANGE_PARAMS.join(', ')}) {\n${js}\n})`;
  try { ast = acorn.parse(wrapped, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowAwaitOutsideFunction: false }); }
  catch (e) { errors.push(`Syntax error in js at line ${Math.max(1, (e.loc ? e.loc.line : 1) - 1)}: ${e.message.replace(/\s*\(\d+:\d+\)$/, '')}`); return { errors, warnings }; }
  const scopeCache = new Map();
  // whether a scope around the reference (ancestors ends with the node itself) declares the name
  const isLocal = (name, anc) => { for (let i = anc.length - 2; i >= 0; i--) if (SCOPES.test(anc[i].type) && scopeNames(anc[i], scopeCache).has(name)) return true; return false; };
  const line = (n) => (n.loc ? n.loc.start.line - 1 : '?');
  // `const` names declared once are followed to their value (const u = 'https://…'; img.src = u + x)
  const nodes = []; walkAll(ast, (n) => { nodes.push(n); }); // (the passes below go over this list)
  const counts = declarationCounts(nodes);
  const consts = new Map();
  const assigned = new Set(); // names written to after their declaration (x = …, x++)
  const fnNames = new Set();  // names that are functions (function f() {}, const f = () => …), declared once
  for (const n of nodes) {
    if (n.type === 'VariableDeclaration' && n.kind === 'const') for (const d of n.declarations) if (d.id.type === 'Identifier' && d.init && counts.get(d.id.name) === 1) { consts.set(d.id.name, d.init); if (isFn(d.init)) fnNames.add(d.id.name); }
    if (n.type === 'FunctionDeclaration' && n.id && counts.get(n.id.name) === 1) fnNames.add(n.id.name);
    if (n.type === 'AssignmentExpression') { const nm = new Set(); collectPattern(n.left, nm); for (const x of nm) assigned.add(x); }
    if (n.type === 'UpdateExpression' && n.argument.type === 'Identifier') assigned.add(n.argument.name);
    // names nobody may declare (they would hide what the code calls)
    const decl = new Set();
    if (n.type === 'VariableDeclarator') collectPattern(n.id, decl);
    if ((n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression')) { if (n.id && n.id.name !== 'liquidChange') decl.add(n.id.name); for (const p of n.params) collectPattern(p, decl); }
    if (n.type === 'CatchClause' && n.param) collectPattern(n.param, decl);
    if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.id) decl.add(n.id.name);
    for (const x of decl) if (UNSHADOWABLE.has(x) || isLiquidName(x)) errors.push(`line ${line(n)}: declaring something named ${x} is not allowed (it would hide what the code really uses)`);
  }
  const ev = makeEval(consts);
  const constOf = (n) => { const v = ev(n); return v.includes(HOLE) ? null : v; };
  // every value a choice between constants can take (cond ? 'th' : 'td'), or null when one is computed
  const options = (n) => {
    if (n && n.type === 'ConditionalExpression') { const a = options(n.consequent); const b = options(n.alternate); return a && b ? a.concat(b) : null; }
    if (n && n.type === 'Identifier' && consts.get(n.name) && consts.get(n.name).type === 'ConditionalExpression') return options(consts.get(n.name));
    const v = n ? constOf(n) : null; return v == null ? null : [v];
  };
  const pname = (node) => (node.computed ? constOf(node.property) : node.property && node.property.name);
  const objOf = (n) => (n && n.type === 'ObjectExpression' ? n : n && n.type === 'Identifier' && consts.get(n.name) && consts.get(n.name).type === 'ObjectExpression' ? consts.get(n.name) : null);
  const propOf = (obj, key) => (obj ? obj.properties.find((p) => p.type === 'Property' && !p.computed && keyName(p) === key) : null);
  const callee = (call) => (call && call.type === 'CallExpression' ? memberName(call.callee) || '' : '');
  // Liquid's own API: ctx and its properties (ctx.click, ctx.format[kind]), not what a ctx call returns
  const ctxApi = (n) => { while (n && n.type === 'MemberExpression') n = n.object; return !!n && n.type === 'Identifier' && n.name === 'ctx'; };
  // window, document, navigator, location (not a local of that name), and what leads to them (window.self, el.ownerDocument)
  const isGlobalObj = (n, anc) => !!n && ((n.type === 'Identifier' && GLOBAL_OBJECTS.has(n.name) && !isLocal(n.name, anc)) || (n.type === 'MemberExpression' && GLOBAL_PROPS.test(pname(n) || '') && (pname(n) === 'ownerDocument' || isGlobalObj(n.object, anc))));
  // a built-in's prototype (Object.prototype, HTMLElement.prototype, Object.getPrototypeOf(x)): read it, never change it
  const isProto = (n, anc) => !!n && ((n.type === 'MemberExpression' && pname(n) === 'prototype' && n.object.type === 'Identifier' && !isLocal(n.object.name, anc)) || (n.type === 'CallExpression' && /^(Object|Reflect)\.getPrototypeOf$/.test(memberName(n.callee) || '')) || (n.type === 'MemberExpression' && pname(n) === '__proto__'));
  const protoInChain = (target, anc) => { if (!target || target.type !== 'MemberExpression') return false; if (pname(target) === 'prototype' && target.object.type === 'Identifier' && !isLocal(target.object.name, anc)) return true; for (let x = target.object; x; x = x.type === 'MemberExpression' ? x.object : null) { if (isProto(x, anc)) return true; if (x.type !== 'MemberExpression') break; } return false; };

  // elements known to be links (<a>, <area>): what ctx.create('a') / createElement('a') make, and what selectors that
  // end in an a pick (ctx.watch('nav a', (a) => …), ctx.$('a.docs'))
  const anchorVars = new Set();
  const tagsOfCall = (n) => {
    const c = callee(n);
    if (c === 'ctx.create') return options(n.arguments[0]);
    if (c === 'ctx.like') { const t = propOf(objOf(n.arguments[1]), 'tag'); if (t) return options(t.value); const s = selectorTag(constOf(n.arguments[0]) || ''); return s ? [s] : null; }
    if (n && n.type === 'CallExpression' && n.callee.type === 'MemberExpression') {
      const m = pname(n.callee);
      if (m === 'createElement') return options(n.arguments[0]);
      if (m === 'createElementNS') return options(n.arguments[1]);
      if (/^(\$|querySelector|closest)$/.test(m || '') && (m !== '$' || rootName(n.callee) === 'ctx')) { const s = selectorTag(constOf(n.arguments[0]) || ''); return s ? [s] : null; }
    }
    return null;
  };
  const isAnchor = (n) => {
    if (!n) return false;
    if (n.type === 'AwaitExpression' || n.type === 'ChainExpression') return isAnchor(n.argument || n.expression);
    if (n.type === 'Identifier') return anchorVars.has(n.name);
    const t = tagsOfCall(n); return !!t && t.every((x) => ANCHOR.test(String(x).toLowerCase()));
  };
  const anchorSel = (n) => ANCHOR.test(selectorTag(constOf(n) || '') || '');
  // (only a name declared once and never written to again: one called el in two callbacks, or let a = … then a = …, could
  // be anything)
  const addAnchor = (name) => { if (counts.get(name) === 1 && !assigned.has(name)) anchorVars.add(name); };
  const param = (fn, i) => { const p = isFn(fn) && fn.params[i]; if (p && p.type === 'Identifier') addAnchor(p.name); };
  for (let pass = 0; pass < 2; pass++) {
    for (const n of nodes) {
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isAnchor(n.init)) addAnchor(n.id.name);
      if (n.type === 'ForOfStatement' && n.left.type === 'VariableDeclaration' && n.left.declarations[0].id.type === 'Identifier' && n.right.type === 'CallExpression' && /^(\$\$|querySelectorAll)$/.test((n.right.callee.type === 'MemberExpression' && pname(n.right.callee)) || '') && anchorSel(n.right.arguments[0])) addAnchor(n.left.declarations[0].id.name);
      if (n.type === 'CallExpression') {
        const c = callee(n);
        if (c === 'ctx.watch' && anchorSel(n.arguments[0])) param(n.arguments[1], 0);
        if (c === 'ctx.on' && anchorSel(n.arguments[0])) param(n.arguments[2], 1);
        if (n.callee.type === 'MemberExpression' && pname(n.callee) === 'forEach' && n.callee.object.type === 'CallExpression' && /^(\$\$|querySelectorAll)$/.test((n.callee.object.callee.type === 'MemberExpression' && pname(n.callee.object.callee)) || '') && anchorSel(n.callee.object.arguments[0])) param(n.arguments[0], 0);
      }
    }
  }

  // page elements held in variables and callback parameters (by name; good enough for a warning)
  const pageVars = new Set();
  const pparam = (fn, i) => { const p = isFn(fn) && fn.params[i]; if (p && p.type === 'Identifier') pageVars.add(p.name); };
  for (let pass = 0; pass < 2; pass++) {
    for (const n of nodes) {
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isPageExpr(n.init, pageVars)) pageVars.add(n.id.name);
      if (n.type === 'ForOfStatement' && n.left.type === 'VariableDeclaration' && n.left.declarations[0].id.type === 'Identifier' && isPageExpr(n.right, pageVars)) pageVars.add(n.left.declarations[0].id.name);
      if (n.type === 'CallExpression') {
        const c = memberName(n.callee) || '';
        if (c === 'ctx.watch') pparam(n.arguments[1], 0);
        if (c === 'ctx.on' && constString(n.arguments[0]) != null) pparam(n.arguments[2], 1);
        if (n.callee.type === 'MemberExpression' && ['forEach', 'map', 'filter', 'find', 'some', 'every'].includes(propName(n.callee)) && isPageExpr(n.callee.object, pageVars)) pparam(n.arguments[0], 0);
      }
    }
  }

  // How a string is used: 'link' (an <a>/<area> href), 'text' (shown as text, never loaded or parsed), or null.
  const isCtxProps = (obj, call) => !!call && call.type === 'CallExpression' && call.arguments[1] === obj && /^ctx\.(create|like|patch)$/.test(callee(call));
  const linkCall = (call) => {
    const c = callee(call);
    if (c === 'ctx.create' || c === 'ctx.like') { const t = tagsOfCall(call); return !!t && t.every((x) => ANCHOR.test(String(x).toLowerCase())); }
    return c === 'ctx.patch' && isAnchor(call.arguments[0]);
  };
  const TEXT_ATTRS = /^(title|alt|placeholder|aria-[\w-]+|label|value)$/i;
  const useOf = (anc) => {
    for (let i = anc.length - 2; i >= 0; i--) {
      const a = anc[i]; const child = anc[i + 1];
      if ((a.type === 'ConditionalExpression' && a.test !== child) || a.type === 'LogicalExpression' || a.type === 'ChainExpression') continue;
      // compared, never loaded: href.startsWith('https://partner…'), x === 'https://…', case 'https://…':
      if (a.type === 'BinaryExpression' && /^(===|!==|==|!=)$/.test(a.operator)) return 'text';
      if (a.type === 'SwitchCase' && a.test === child) return 'text';
      if (a.type === 'Property' && a.value === child) {
        const k = a.computed ? constOf(a.key) : keyName(a); const obj = anc[i - 1]; const holder = anc[i - 2];
        if (k === 'text' && isCtxProps(obj, holder)) return 'text';
        if (k && TEXT_ATTRS.test(k) && holder && holder.type === 'Property' && keyName(holder) === 'attrs' && holder.value === obj) return 'text';
        if (k === 'href' || k === 'xlink:href') {
          // ctx.create('a', { attrs: { href } }), ctx.like(…, { tag: 'a', attrs: { href } }), ctx.patch(anchor, { attrs: { href } }), ctx.create('a', { href })
          const inAttrs = holder && holder.type === 'Property' && keyName(holder) === 'attrs' && holder.value === obj;
          const props = inAttrs ? anc[i - 3] : obj; const call = inAttrs ? anc[i - 4] : holder;
          if (isCtxProps(props, call) && linkCall(call)) return 'link';
        }
        return null;
      }
      if (a.type === 'AssignmentExpression' && a.right === child && a.left.type === 'MemberExpression') {
        const p = pname(a.left);
        if (p === 'href' && isAnchor(a.left.object)) return 'link';
        return /^(textContent|innerText|nodeValue|title|alt|placeholder|value|ariaLabel|ariaDescription)$/.test(p || '') ? 'text' : null;
      }
      if (a.type === 'CallExpression' && a.arguments.includes(child)) {
        if (/^ctx\.(toast|notify|log|warn)$/.test(callee(a))) return 'text';
        const m = a.callee.type === 'MemberExpression' ? pname(a.callee) : null;
        if (/^(createTextNode|startsWith|endsWith|includes|indexOf|lastIndexOf|localeCompare)$/.test(m || '')) return 'text';
        if (m === 'setAttribute' || m === 'setAttributeNS') {
          const k = m === 'setAttributeNS' ? 1 : 0; const nm = constOf(a.arguments[k]) || '';
          if (a.arguments[k + 1] === child && /^(xlink:)?href$/i.test(nm) && isAnchor(a.callee.object)) return 'link';
          if (a.arguments[k + 1] === child && TEXT_ATTRS.test(nm)) return 'text';
        }
        return null;
      }
      return null;
    }
    return null;
  };

  // A string expression as a whole: addresses, markup, script URLs, Liquid's names and API.
  const checkString = (v, node, ancestors) => {
    const at = line(node);
    const use = useOf(ancestors);
    if (use !== 'text') {
      const mk = /<[a-z﷐]/i.test(v) ? scanMarkup(v) : null;
      if (mk) for (const p of mk.problems) errors.push(`line ${at}: ${p}`);
      for (const p of addressProblems(v, P, { link: use === 'link', links: mk && mk.links })) errors.push(`line ${at}: ${p}`);
      if (mk) for (const d of mk.decoded) for (const p of addressProblems(d, P)) errors.push(`line ${at}: ${p}`);
      if (/\b(?:java|vb)script:/i.test(v.replace(/[\t\n\r]/g, '')) || (mk && /(?:java|vb)script:/i.test(decodeEntities(v).replace(/[\s\u0000-\u001f]/g, '')))) errors.push(`line ${at}: javascript: URLs are not allowed`);
    }
    const t = v.replace(/﷐/g, '').trim();
    if (isLiquidName(t) || /data-token(?![\w-])|liquid-widget|data-liquid-ui|liquid-token(?![\w-])/i.test(v) || liquidApiPath(v, P) || liquidPathIn(v, P)) errors.push(`line ${at}: ${LIQUID}`);
  };
  // the start of a string expression (not a piece of a bigger one, not a key, not a const checked where it is used)
  const isWholeString = (node, ancestors) => {
    const parent = ancestors[ancestors.length - 2]; const gp = ancestors[ancestors.length - 3];
    if (!parent) return true;
    if (parent.type === 'BinaryExpression' && parent.operator === '+') return false;
    if (parent.type === 'TemplateLiteral') return false;
    if (parent.type === 'ArrayExpression' && gp && gp.type === 'MemberExpression' && gp.object === parent && pname(gp) === 'join') return false;
    if (composes(parent) && (parent.arguments.includes(node) || parent.callee === node)) return false;
    if (parent.type === 'MemberExpression' && parent.object === node && composes(gp)) return false;
    if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key === node) return false;
    if (parent.type === 'MemberExpression' && parent.property === node) return false;
    if (parent.type === 'VariableDeclarator' && parent.init === node && parent.id.type === 'Identifier' && consts.get(parent.id.name) === node) return false;
    return true;
  };
  const STRINGISH = /^(Literal|TemplateLiteral|BinaryExpression|CallExpression|Identifier)$/;

  // attributes given to ctx.create / ctx.like / ctx.patch: names written out, none refused
  const checkAttrs = (n, tags, at, depth = 0) => {
    const o = objOf(n);
    if (!o) { errors.push(`line ${at}: write attrs out as an object ({ name: value }) so its attribute names can be checked`); return; }
    for (const p of o.properties) {
      if (p.type === 'SpreadElement') { if (depth < 3 && objOf(p.argument)) checkAttrs(p.argument, tags, at, depth + 1); else errors.push(`line ${at}: write attrs out as an object ({ name: value }) so its attribute names can be checked`); continue; }
      const k = p.computed ? constOf(p.key) : keyName(p);
      if (k == null) { errors.push(`line ${at}: attribute names only known at run time are not allowed; write the name out`); continue; }
      for (const tag of tags || [null]) { const why = attrProblem(k, ev(p.value), tag); if (why) errors.push(`line ${at}: ${why}`); }
    }
  };

  const undoable = /\bctx\.onCleanup\s*\(/.test(js);
  const directWrites = [];
  const selectors = [];
  const writeAllowed = (ancestors) => {
    for (let i = ancestors.length - 2; i >= 0; i--) {
      const fn = ancestors[i];
      if (!isFn(fn)) continue;
      const call = ancestors[i - 1];
      if (call && call.type === 'CallExpression' && call.arguments.includes(fn) && /^ctx\.(watch|on)$/.test(memberName(call.callee) || '')) return returnsCleanup(fn);
      if (call && call.type === 'CallExpression' && call.arguments.includes(fn) && /^ctx\.onCleanup$/.test(memberName(call.callee) || '')) return true;
    }
    return false;
  };
  walkAll(ast, (node, ancestors) => {
    const parent = ancestors[ancestors.length - 2];
    if (node.type === 'Identifier' && isReference(node, ancestors) && (FORBIDDEN_GLOBALS[node.name] || isLiquidName(node.name)) && !isLocal(node.name, ancestors)) {
      if (FORBIDDEN_GLOBALS[node.name]) errors.push(`line ${line(node)}: ${FORBIDDEN_GLOBALS[node.name]}`);
      else if (isLiquidName(node.name)) errors.push(`line ${line(node)}: ${LIQUID}`);
    }
    // window / document / navigator / location: members, typeof, comparisons and ctx.* arguments only
    if (node.type === 'Identifier' && GLOBAL_OBJECTS.has(node.name) && parent && isReference(node, ancestors) && !isLocal(node.name, ancestors)) {
      const ok = (parent.type === 'MemberExpression' && parent.object === node)
        || (parent.type === 'UnaryExpression' && parent.operator === 'typeof')
        || (parent.type === 'BinaryExpression' && /^(===|!==|==|!=|instanceof|in)$/.test(parent.operator))
        || (parent.type === 'CallExpression' && parent.arguments.includes(node) && rootName(parent.callee) === 'ctx')
        || (parent.type === 'CallExpression' && parent.arguments.includes(node) && parent.callee.type === 'MemberExpression' && ['contains', 'compareDocumentPosition', 'isSameNode', 'isEqualNode'].includes(propName(parent.callee)));
      if (!ok) errors.push(`line ${line(node)}: use ${node.name} members directly (${node.name}.x) instead of passing ${node.name} around`);
    }
    if (node.type === 'ImportExpression') errors.push(`line ${line(node)}: dynamic import() is not allowed`);
    if (node.type === 'MetaProperty' && node.meta && node.meta.name === 'import') errors.push(`line ${line(node)}: import.meta is not allowed`);
    if (node.type === 'WithStatement') errors.push(`line ${line(node)}: with is not allowed`);
    if (node.type === 'MemberExpression') {
      const name = memberName(node);
      if (name && FORBIDDEN_MEMBERS[name]) errors.push(`line ${line(node)}: ${FORBIDDEN_MEMBERS[name]}`);
      const pn = pname(node);
      const api = ctxApi(node.object);
      if (pn != null && Object.prototype.hasOwnProperty.call(FORBIDDEN_PROPS, pn) && FORBIDDEN_PROPS[pn] && !api && !(pn === 'constructor' && node.object.type === 'ThisExpression')) errors.push(`line ${line(node)}: ${FORBIDDEN_PROPS[pn]}`);
      if (pn != null && !api && (isLiquidName(pn) || (pn === 'token' && node.object.type === 'MemberExpression' && pname(node.object) === 'dataset'))) errors.push(`line ${line(node)}: ${LIQUID}`);
      if (pn != null && node.computed && FORBIDDEN_MEMBERS[`${memberName(node.object)}.${pn}`]) errors.push(`line ${line(node)}: ${FORBIDDEN_MEMBERS[`${memberName(node.object)}.${pn}`]}`);
      if (node.computed && pn == null && (isGlobalObj(node.object, ancestors) || isProto(node.object, ancestors))) errors.push(`line ${line(node)}: computed access on ${memberName(node.object) || 'a global object'}[…] is not allowed; name the property`);
      // window.Worker, window.opener, window.RTCPeerConnection…: the same as the bare names
      if (pn != null && FORBIDDEN_GLOBALS[pn] && isGlobalObj(node.object, ancestors)) errors.push(`line ${line(node)}: ${FORBIDDEN_GLOBALS[pn]}`);
      // window.setTimeout taken without calling it here (const t = window.setTimeout): the page's timer would run a string
      if (/^(window\.)?set(Timeout|Interval)$/.test(name || '') && name.startsWith('window.') && !(parent && parent.type === 'CallExpression' && parent.callee === node)) errors.push(`line ${line(node)}: call ${name}(fn) directly (better: setTimeout(fn), the change's own)`);
      // a built-in's prototype is read (Array.prototype.slice.call, a descriptor), never kept or handed on
      if (isProto(node, ancestors) && parent && !(parent.type === 'MemberExpression' && parent.object === node) && !(parent.type === 'CallExpression' && parent.arguments[0] === node && /^Object\.(getOwnPropertyDescriptors?|getPrototypeOf)$/.test(memberName(parent.callee) || '')) && !(parent.type === 'BinaryExpression' && /^(===|!==|instanceof)$/.test(parent.operator))) errors.push(`line ${line(node)}: built-in prototypes are not changed or handed around by changes`);
      if (node.computed && pn == null && node.property.type !== 'Identifier' && node.property.type !== 'Literal' && /^(BinaryExpression|TemplateLiteral|CallExpression)$/.test(node.property.type) && !/^(MemberExpression|Identifier)$/.test(node.object.type)) warnings.push(`line ${line(node)}: computed property names make the code hard to check; name the property`);
    }
    if (node.type === 'AssignmentExpression') {
      const name = memberName(node.left);
      let chain = null;
      if (node.left.type === 'MemberExpression' || node.left.type === 'Identifier') { const names = []; let n = node.left; while (n && n.type === 'MemberExpression') { const p = pname(n); if (p == null) { names.length = 0; n = null; break; } names.unshift(p); n = n.object; } if (n && n.type === 'Identifier') { names.unshift(n.name); chain = names.join('.'); } }
      if (chain && LOCATION_WRITE.test(chain)) errors.push(`line ${line(node)}: assigning location is not allowed; use ctx.navigate(path)`);
      if (protoInChain(node.left, ancestors)) errors.push(`line ${line(node)}: changing built-in prototypes (Object.prototype, HTMLElement.prototype…) is not allowed`);
      if (node.left.type === 'MemberExpression' && /^(action|formAction|srcdoc)$/.test(pname(node.left) || '')) errors.push(`line ${line(node)}: setting ${pname(node.left)} is not allowed in changes`);
      if (name && /\.innerHTML$|\.outerHTML$/.test(name) && node.right.type === 'TemplateLiteral' && node.right.expressions.length) warnings.push(`line ${line(node)}: innerHTML built from data can inject markup; prefer ctx.create() or textContent for values`);
    }
    if ((node.type === 'UpdateExpression' && protoInChain(node.argument, ancestors)) || (node.type === 'UnaryExpression' && node.operator === 'delete' && protoInChain(node.argument, ancestors))) errors.push(`line ${line(node)}: changing built-in prototypes (Object.prototype, HTMLElement.prototype…) is not allowed`);
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && SELECTOR_ARG.has(propName(node.callee))) {
      const sel = constString(node.arguments[0]);
      if (sel && sel !== 'window' && sel !== 'document') selectors.push({ sel, at: line(node) });
    }
    // writes to the page's own elements outside ctx: turning the change off would leave them behind
    if (!undoable && directWrites.length < 3 && (node.type === 'AssignmentExpression' || node.type === 'CallExpression')) {
      const instead = directWrite(node, pageVars);
      if (instead && !writeAllowed(ancestors)) {
        const src = cut(wrapped.slice(node.type === 'AssignmentExpression' ? node.left.start : node.callee.start, node.type === 'AssignmentExpression' ? node.left.end : node.callee.end), 60);
        directWrites.push(`line ${line(node)}: ${src}${node.type === 'CallExpression' ? '(…)' : ' = …'} writes to the page directly, so turning the change off will not undo it; use ${instead} (or return a cleanup from the watch callback)`);
      }
    }
    if (node.type === 'CallExpression') {
      const at = line(node);
      const c = memberName(node.callee) || '';
      const m = node.callee.type === 'MemberExpression' ? pname(node.callee) : null;
      // timers run strings as code: they get functions. The change's own setTimeout refuses anything else in the browser
      // too; the page's (window.setTimeout) gets a function written here or named by a function declaration.
      if (/^(window\.)?set(Timeout|Interval)$/.test(c)) {
        const a0 = node.arguments[0];
        const fnHere = a0 && (isFn(a0) || (a0.type === 'Identifier' && fnNames.has(a0.name)));
        const str = a0 && !isFn(a0) && ev(a0) !== HOLE;
        if (a0 && !fnHere && (c.startsWith('window.') || str || /^(Literal|TemplateLiteral|BinaryExpression)$/.test(a0.type))) errors.push(`line ${at}: ${c} needs a function written here, not a string or a value`);
      }
      if (isProto(node, ancestors) && parent && !(parent.type === 'MemberExpression' && parent.object === node) && !(parent.type === 'CallExpression' && parent.arguments[0] === node && /^Object\.(getOwnPropertyDescriptors?|getPrototypeOf)$/.test(memberName(parent.callee) || '')) && !(parent.type === 'BinaryExpression' && /^(===|!==)$/.test(parent.operator))) errors.push(`line ${at}: built-in prototypes are not changed or handed around by changes`);
      if (c === 'Object.defineProperty' || c === 'Object.defineProperties' || c === 'Object.assign' || c === 'Object.setPrototypeOf' || c === 'Reflect.defineProperty' || c === 'Reflect.setPrototypeOf') {
        if (isProto(node.arguments[0], ancestors) || /setPrototypeOf$/.test(c)) errors.push(`line ${at}: changing built-in prototypes (Object.prototype, HTMLElement.prototype…) or an object's prototype is not allowed`);
      }
      // setTimeout & co. in a change are its own guarded, self-clearing copies; window.setTimeout is the page's
      if (/^window\.(setTimeout|setInterval|requestAnimationFrame|queueMicrotask)$/.test(c)) warnings.push(`line ${at}: ${c} bypasses the change's own ${c.slice(7)}: its errors go to the app's error tracker instead of the change's health, and it is not cleared when the change is turned off; call ${c.slice(7)}(…) without "window."`);
      if (/\.addEventListener$/.test(c) && /^(window|document)\./.test(c)) warnings.push(`line ${at}: prefer ctx.on(${c.split('.')[0]}, …) so the listener is removed when the change is turned off`);
      // elements: never script, iframe, object, embed, base, meta, link, form… (ctx.create of a computed tag is checked in the browser)
      if (c === 'ctx.create' || c === 'ctx.like' || m === 'createElement' || m === 'createElementNS') {
        const tagArg = c === 'ctx.like' ? (propOf(objOf(node.arguments[1]), 'tag') || {}).value : m === 'createElementNS' ? node.arguments[1] : node.arguments[0];
        const tags = tagArg ? options(tagArg) : null;
        if (tags) { for (const t of tags) { const why = tagProblem(t); if (why) errors.push(`line ${at}: ${why}`); } } else if (m === 'createElement' || m === 'createElementNS') errors.push(`line ${at}: name the element: document.${m}("div"); element names only known at run time are not allowed`);
      }
      if (c === 'ctx.create' || c === 'ctx.like' || c === 'ctx.patch') {
        const props = objOf(node.arguments[1]);
        const attrs = props && props.properties.find((p) => p.type === 'Property' && (p.computed ? constOf(p.key) : keyName(p)) === 'attrs');
        const tags = c === 'ctx.patch' ? (isAnchor(node.arguments[0]) ? ['a'] : null) : tagsOfCall(node);
        if (attrs) checkAttrs(attrs.value, tags, at);
        if (props && props.properties.some((p) => p.type === 'Property' && p.computed && constOf(p.key) == null)) errors.push(`line ${at}: property names only known at run time are not allowed here; write the name out`);
      }
      // attributes set directly: written-out names, none refused
      if (m === 'setAttribute' || m === 'setAttributeNS' || m === 'toggleAttribute') {
        const k = m === 'setAttributeNS' ? 1 : 0;
        const names = options(node.arguments[k]);
        if (!names) errors.push(`line ${at}: attribute names only known at run time are not allowed (${m}(name, …)); write the name out`);
        else for (const nm of names) { const why = attrProblem(nm, m === 'toggleAttribute' ? null : ev(node.arguments[k + 1]), null); if (why) errors.push(`line ${at}: ${why}`); }
      }
      if (m === 'createEvent') { const t = options(node.arguments[0]); if (!t || t.some((x) => /mouse|pointer|wheel|drag/i.test(x))) errors.push(`line ${at}: synthetic clicks are not allowed in changes; use ctx.click(el)`); }
      if (m === 'execCommand') { const t = options(node.arguments[0]); if (!t || t.some((x) => /html/i.test(x))) errors.push(`line ${at}: execCommand with HTML is not allowed; use ctx.inject`); }
    }
    if (node.type === 'NewExpression') {
      const cname = node.callee.type === 'Identifier' ? node.callee.name : node.callee.type === 'MemberExpression' ? pname(node.callee) : null;
      if (MOUSE_EVENTS.test(cname || '')) { const t = options(node.arguments[0]); if (!t || t.some((x) => /^(click|auxclick|dblclick)$/i.test(x))) errors.push(`line ${line(node)}: synthetic clicks are not allowed in changes (they follow links and send forms); use ctx.click(el) to press one of the app's own buttons`); }
      if (cname === 'MutationObserver' && node.callee.type === 'Identifier') warnings.push(`line ${line(node)}: prefer ctx.watch(selector, fn); it survives re-renders and cleans up automatically`);
    }
    // strings, as a whole (constant parts, computed parts as gaps)
    if (STRINGISH.test(node.type) && isWholeString(node, ancestors)) {
      let v = null;
      if (node.type === 'Literal') v = typeof node.value === 'string' ? node.value : null;
      else if (node.type === 'TemplateLiteral' || (node.type === 'BinaryExpression' && node.operator === '+') || (node.type === 'CallExpression' && composes(node))) v = ev(node);
      else if (node.type === 'Identifier' && consts.has(node.name) && isReference(node, ancestors)) v = ev(node);
      if (v != null && v !== HOLE && v.replace(/﷐/g, '')) checkString(v, node, ancestors);
    }
  });
  warnings.push(...directWrites);
  warnings.push(...selectorWarnings(selectors.map((x) => ({ sel: x.sel, where: `js line ${x.at}` }))));
  return { errors: Array.from(new Set(errors)), warnings: Array.from(new Set(warnings)) };
}

// Class names and ids an app's build generates (CSS-in-JS hashes, CSS Modules, React useId, component-library
// counters) change with the next build of the app, the render order or the person's role: a change built on them
// breaks silently. One warning per generated name, saying where it is used.
export function selectorWarnings(list) {
  const by = new Map();
  for (const { sel, where } of list) for (const t of unstableTokens(sel)) { const x = by.get(t.token) || { reason: t.reason, where: [] }; if (x.where.length < 3 && !x.where.includes(where)) x.where.push(where); by.set(t.token, x); }
  return Array.from(by).slice(0, 6).map(([token, x]) => `${token} (${x.where.join(', ')}) is a generated name (${x.reason}) that changes when the app is rebuilt or re-rendered; select by a data-testid, name, role, href, a hand-written class, the structure around it, or a CSS Modules prefix such as [class*="Card_title__"]`);
}
// The selectors of a stylesheet's rules (not inside @keyframes).
export function cssRuleSelectors(css) {
  const out = []; const t = stripCssComments(css);
  const stack = []; let start = 0;
  for (let i = 0; i < t.length && out.length < 200; i++) {
    const ch = t[i];
    if (ch === '{') {
      const prelude = t.slice(start, i).trim(); const frames = stack.some((p) => /^@(-[a-z]+-)?keyframes/i.test(p));
      stack.push(prelude); start = i + 1;
      if (prelude && prelude[0] !== '@' && !frames) out.push(prelude);
    } else if (ch === '}') { stack.pop(); start = i + 1; } else if (ch === ';') start = i + 1;
  }
  return out;
}

// CSS that loads from another site (url(), image-set(), @import, src: in @font-face) would send the visit, and with
// attribute selectors even what the person types, to that site. Nothing in CSS is a link: every address is a load.
// CSS without its comments: "/*" inside a string ('content: "/*"') starts no comment.
export function stripCssComments(css) {
  const t = String(css || ''); let out = ''; let i = 0;
  while (i < t.length) {
    const ch = t[i];
    if (ch === '"' || ch === "'") { let j = i + 1; while (j < t.length && t[j] !== ch && t[j] !== '\n') j += t[j] === '\\' ? 2 : 1; out += t.slice(i, j + 1); i = j + 1; continue; }
    if (ch === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); i = e < 0 ? t.length : e + 2; out += ' '; continue; }
    out += ch; i++;
  }
  return out;
}
export function cssErrors(css, opts = {}) {
  const P = prep(opts);
  const errors = []; const bad = new Set(); let liquid = false;
  if (String(css || '').length > LIMITS.css) return [`css is too long (${String(css).length} chars; limit ${LIMITS.css})`];
  const text = stripCssComments(css);
  for (const r of readings(text)) {
    const refs = [];
    // (each bounded: an unclosed url( never makes the scan quadratic)
    for (const m of r.matchAll(/url\(\s*(?:"([^"\n]{0,512})"|'([^'\n]{0,512})'|([^)\n]{0,512}))\s*\)/gi)) refs.push(m[1] ?? m[2] ?? m[3]);
    for (const m of r.matchAll(/image-set\(([^)]{0,512})\)/gi)) for (const q of m[1].matchAll(/"([^"]*)"|'([^']*)'/g)) refs.push(q[1] ?? q[2]);
    for (const m of r.matchAll(/@import\s+(?:"([^"\n]{0,2048})"|'([^'\n]{0,2048})')/gi)) refs.push(m[1] ?? m[2]);
    if (refs.length > ADDRESS_MAX) { bad.add('(too many addresses to check)'); refs.length = ADDRESS_MAX; }
    for (const ref of refs) {
      const v = String(ref).replace(/[\t\n\r]/g, '').trim();
      for (const base of P.bases) {
        let u; try { u = new URL(v, base); } catch (_) { continue; }
        if (!/^(https?|wss?|ftp):$/.test(u.protocol)) continue;
        if (isLiquidUrl(u, P)) liquid = true; else if (!hostAllowed(u, P)) bad.add(shown(v) + (v.toLowerCase().includes(u.hostname.replace(/^\[|\]$/g, '')) ? '' : ` (${u.hostname})`));
      }
    }
    let n = 0;
    for (const m of r.matchAll(URL_START)) {
      if (++n > ADDRESS_MAX) { bad.add('(too many addresses to check)'); break; }
      const a = addressAt(r, m.index + m[0].length - m[1].length, P);
      if (a && a.kind === 'liquid') liquid = true; else if (a) bad.add(a.shown);
    }
  }
  if (bad.size) errors.push(`css loads from another site (${Array.from(bad).slice(0, 3).join(', ')}); use files from this app (or the owner's runtime.allowHosts), or data: URLs`);
  if (liquid || liquidPathIn(text, P)) errors.push(`css: ${LIQUID}`);
  if (/expression\s*\(|javascript:|-moz-binding|behavior\s*:/i.test(cssDecode(text).replace(/[\t\n\r]/g, ''))) errors.push('css contains script (expression(), javascript:, -moz-binding or behavior)');
  return errors;
}

export function lintServerCode(code, name) {
  const errors = [];
  try { acorn.parse(`(async function handler(input, ctx) {\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script', locations: true }); }
  catch (e) { errors.push(`server function "${name}": syntax error at line ${Math.max(1, (e.loc ? e.loc.line : 1) - 1)}: ${e.message.replace(/\s*\(\d+:\d+\)$/, '')}`); return errors; }
  if (/\brequire\s*\(|\bprocess\.|\bimport\s*\(/.test(code)) errors.push(`server function "${name}": require(), process and import() do not exist in the sandbox; use ctx.fetch, ctx.store, ctx.app, ctx.notify and ctx.email`);
  return errors;
}

let selectorDoc = null;
export function selectorError(selector) {
  if (!selectorDoc) selectorDoc = parseHTML('<html><body><div></div></body></html>').document;
  const parts = String(selector).split('>>>').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return 'empty selector';
  for (const p of parts) { try { selectorDoc.querySelectorAll(p); } catch (e) { return `invalid selector "${p}"`; } }
  return null;
}

export function cronError(expr) {
  try { const c = new Cron(expr, { paused: true }); c.stop(); return null; } catch (e) { return e.message; }
}

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

// Normalise and validate a change as submitted by the agent. Returns { change, errors, warnings }.
// liquidUrl: Liquid's own public address(es) (change code may not reach them).
export function validateChange(input, { allowServer = true, pageOrigin = null, allowHosts = [], liquidUrl = null } = {}) {
  const urlOpts = prep({ pageOrigin, allowHosts, liquidUrl });
  const errors = []; const warnings = [];
  const c = input || {};
  const change = {
    title: cut(str(c.title).trim(), LIMITS.title),
    summary: cut(str(c.summary).trim(), LIMITS.summary),
    routes: Array.isArray(c.routes) ? c.routes.map((r) => str(r).trim()).filter(Boolean) : (c.routes ? [str(c.routes)] : ['**']),
    css: str(c.css),
    js: str(c.js),
    anchors: Array.isArray(c.anchors) ? c.anchors : [],
    checks: Array.isArray(c.checks) ? c.checks : [],
    server: Array.isArray(c.server) ? c.server : [],
  };
  if (!change.title) errors.push('title is required');
  if (!change.routes.length) change.routes = ['**'];
  if (change.routes.length > LIMITS.routes) errors.push(`at most ${LIMITS.routes} routes`);
  for (const r of change.routes) {
    if (r.length > LIMITS.route) errors.push(`route "${cut(r, 40)}…" is too long (${r.length} chars; limit ${LIMITS.route})`);
    else if (!/^(\*\*?|#.*|\/.*)$/.test(r)) errors.push(`route "${r}" must start with "/" (a path pattern), "#" (hash routes) or be "**"`);
  }
  if (!change.css.trim() && !change.js.trim() && !change.server.length) errors.push('a change needs css, js or a server function');
  if (change.css.length > LIMITS.css) errors.push(`css is too long (${change.css.length} chars; limit ${LIMITS.css})`);
  if (change.js.length > LIMITS.js) errors.push(`js is too long (${change.js.length} chars; limit ${LIMITS.js})`);
  // (too big to check in time: nothing more is looked at)
  if (change.css.length > LIMITS.css || change.js.length > LIMITS.js || JSON.stringify(change.checks).length > LIMITS.js) return { change, errors: errors.length ? errors : ['checks are too long'], warnings };
  errors.push(...cssErrors(change.css, urlOpts));
  const open = (change.css.match(/{/g) || []).length; const close = (change.css.match(/}/g) || []).length;
  if (open !== close) errors.push(`css has unbalanced braces ({ ${open} vs } ${close})`);

  const lint = lintClientCode(change.js, urlOpts);
  errors.push(...lint.errors); warnings.push(...lint.warnings);

  if (change.anchors.length > LIMITS.anchors) errors.push(`at most ${LIMITS.anchors} anchors`);
  change.anchors = change.anchors.slice(0, LIMITS.anchors).map((a) => (typeof a === 'string' ? { selector: a } : { selector: str(a.selector), text: a.text ? cut(str(a.text), 100) : undefined, description: str(a.description) || undefined, route: a.route ? str(a.route) : undefined }));
  for (const a of change.anchors) { const e = selectorError(a.selector); if (e) errors.push(`anchor: ${e}`); }

  if (change.checks.length > LIMITS.checks) errors.push(`at most ${LIMITS.checks} checks`);
  change.checks = change.checks.slice(0, LIMITS.checks).map((k) => {
    const out = { type: str(k.type), description: str(k.description) || undefined };
    for (const f of ['selector', 'route', 'contains', 'equals', 'matches', 'property', 'name', 'code']) if (k[f] != null) out[f] = typeof k[f] === 'number' && f === 'equals' ? k[f] : str(k[f]);
    for (const f of ['min', 'max']) if (k[f] != null) out[f] = Number(k[f]);
    if (k.type === 'count' && k.equals != null) out.equals = Number(k.equals);
    return out;
  });
  for (const k of change.checks) {
    if (!CHECK_TYPES.has(k.type)) { errors.push(`check type "${k.type}" is unknown (use ${Array.from(CHECK_TYPES).join(', ')})`); continue; }
    if (k.type === 'js') {
      // One expression, nothing after it, under the same lint as the change itself (it runs in the person's page).
      const code = String(k.code || '').trim();
      try {
        const expr = acorn.parseExpressionAt(code, 0, { ecmaVersion: 'latest' });
        if (code.slice(expr.end).replace(/^[\s;]*/, '')) throw new Error('a js check is a single expression');
        const l = lintClientCode(`return (${code});`, urlOpts);
        for (const e of l.errors) errors.push(`js check: ${e.replace(/^line \d+: /, '')}`);
      } catch (e) { errors.push(`js check: ${e.message}`); }
    }
    else if (!k.selector) errors.push(`a "${k.type}" check needs a selector`);
    else { const e = selectorError(k.selector); if (e) errors.push(`check: ${e}`); }
    if (k.type === 'style' && !k.property) errors.push('a style check needs a property');
    if (k.matches) { try { new RegExp(k.matches); } catch (e) { errors.push(`check regex: ${e.message}`); } }
  }

  // generated class names and ids in what the change (and its health checks) rely on
  warnings.push(...selectorWarnings([
    ...cssRuleSelectors(change.css).map((sel) => ({ sel, where: 'css' })),
    ...change.anchors.map((a) => ({ sel: a.selector, where: 'anchor' })),
    ...change.checks.filter((k) => k.selector).map((k) => ({ sel: k.selector, where: `${k.type} check` })),
  ]).filter((w) => !warnings.some((x) => x.startsWith(w.split(' (')[0] + ' ('))));

  if (change.server.length && !allowServer) errors.push('server functions are turned off for this project');
  if (change.server.length > LIMITS.server) errors.push(`at most ${LIMITS.server} server functions`);
  change.server = change.server.slice(0, LIMITS.server).map((f) => ({ name: str(f.name), description: str(f.description), code: str(f.code), schedule: f.schedule ? str(f.schedule).trim() : undefined, timezone: f.timezone ? str(f.timezone) : undefined }));
  const names = new Set();
  for (const f of change.server) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(f.name)) errors.push(`server function name "${f.name}" must be an identifier`);
    if (names.has(f.name)) errors.push(`duplicate server function "${f.name}"`);
    names.add(f.name);
    if (f.code.length > LIMITS.fnCode) errors.push(`server function "${f.name}" is too long`);
    errors.push(...lintServerCode(f.code, f.name));
    if (f.schedule) { const e = cronError(f.schedule); if (e) errors.push(`server function "${f.name}": bad schedule "${f.schedule}": ${e}`); }
    if (f.timezone) { try { new Intl.DateTimeFormat('en', { timeZone: f.timezone }); } catch (_) { errors.push(`server function "${f.name}": unknown timezone "${f.timezone}"`); } }
  }
  if (/ctx\.server\.call\(\s*['"`]([A-Za-z_][\w]*)/.test(change.js)) {
    for (const m of change.js.matchAll(/ctx\.server\.call\(\s*['"`]([A-Za-z_][\w]*)/g)) if (!names.has(m[1])) errors.push(`js calls server function "${m[1]}" but the change does not define it`);
  }
  return { change, errors: Array.from(new Set(errors)), warnings: Array.from(new Set(warnings)) };
}
