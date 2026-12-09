// Validates a proposed change before anyone runs it: shape, sizes, selectors, cron, and a static
// safety lint of the browser code. The lint is defence in depth (changes only run for the person who
// asked, or for everyone after the owner reviews), not a sandbox.
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { Cron } from 'croner';
import { parseHTML } from 'linkedom';

const LIMITS = { title: 80, summary: 400, css: 60_000, js: 120_000, routes: 20, anchors: 20, checks: 25, server: 5, fnCode: 40_000 };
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
};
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
};
// The page's global objects. A change uses their members directly; passing them around (const w = window,
// (d => d.cookie)(document), { ...window }) hides what the code does from this lint, so it is refused.
const GLOBAL_OBJECTS = new Set(['window', 'document', 'navigator', 'location']);
const FORBIDDEN_MEMBERS = {
  'document.cookie': 'reading or writing cookies is not allowed',
  'document.write': 'document.write is not allowed',
  'document.writeln': 'document.writeln is not allowed',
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

// Absolute URLs (https://host, //host). Loading anything from another site (an image, a style, a frame, a form
// post, a ping) would send the person's data there without them doing anything, so changes may only *link* to
// other sites; loading is limited to the app's own origin and the owner's runtime.allowHosts.
// After a scheme, any host (decimal and hex IPs included); after a bare "//", hosts that look like hosts.
const URL_RE = /(?:\b(?:https?|wss?|ftp):\/*([a-z0-9][^\s/?#'"<>`\\]*)|\/\/((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\[[0-9a-f:]+\]|\d{1,3}(?:\.\d{1,3}){3}|\d{6,}|0x[0-9a-f]+)(?::\d+)?)/gi;
// How browsers and CSS read an address: backslashes count as slashes in http(s) URLs, and CSS escapes (\2f) decode.
const cssDecode = (t) => String(t).replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; } }).replace(/\\(.)/g, '$1');
// Both readings are checked: backslashes as slashes (JS strings and URLs), and CSS escapes decoded (styles).
const normalizeUrls = (t) => `${String(t).replace(/\\/g, '/')}\n${cssDecode(String(t))}`;
const hostOf = (m) => String(m[1] || m[2] || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
function hostAllowed(host, { pageOrigin, allowHosts = [] } = {}) {
  const h = String(host).toLowerCase();
  let page = null; try { page = pageOrigin ? new URL(pageOrigin).hostname.toLowerCase() : null; } catch (_) {}
  if (page && h === page) return true;
  return (allowHosts || []).some((a) => { const x = String(a).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); return x.startsWith('*.') ? h === x.slice(2) || h.endsWith(x.slice(1)) : h === x; });
}
// URLs in a piece of text that would load something (anything but an href).
function loadingUrls(text, opts) {
  const out = [];
  const t = normalizeUrls(text);
  for (const m of t.matchAll(URL_RE)) {
    if (hostAllowed(hostOf(m), opts)) continue;
    const before = t.slice(Math.max(0, m.index - 40), m.index);
    if (/\bhref\s*=\s*["']?\s*$/i.test(before)) continue; // a link in markup
    out.push(m[0]);
  }
  return out;
}

const constString = (n) => {
  if (!n) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && !n.expressions.length) return n.quasis.map((q) => q.value.cooked).join('');
  if (n.type === 'BinaryExpression' && n.operator === '+') { const a = constString(n.left); const b = constString(n.right); return a != null && b != null ? a + b : null; }
  return null;
};
const propName = (node) => (node.computed ? constString(node.property) : node.property && node.property.name);
const rootName = (node) => { let n = node; while (n && (n.type === 'MemberExpression' || n.type === 'CallExpression' || n.type === 'ChainExpression')) n = n.type === 'CallExpression' ? n.callee : n.type === 'ChainExpression' ? n.expression : n.object; return n && n.type === 'Identifier' ? n.name : null; };
// Where a string ends up: an href (a link someone clicks) is fine for any site.
const LINK_KEYS = new Set(['href']);
function linkUse(ancestors) {
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const a = ancestors[i]; const child = ancestors[i + 1];
    if (['BinaryExpression', 'TemplateLiteral', 'ConditionalExpression', 'LogicalExpression', 'ParenthesizedExpression'].includes(a.type)) continue;
    if (a.type === 'Property' && a.value === child) { const k = a.key && (a.key.name || a.key.value); return LINK_KEYS.has(String(k)); }
    if (a.type === 'AssignmentExpression' && a.right === child && a.left.type === 'MemberExpression') { const nm = propName(a.left); const root = rootName(a.left); return nm === 'href' && root !== 'location' && root !== 'window'; }
    if (a.type === 'CallExpression' && a.arguments[1] === child && a.callee.type === 'MemberExpression' && propName(a.callee) === 'setAttribute') return constString(a.arguments[0]) === 'href';
    return false;
  }
  return false;
}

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

// Collect names declared inside the code so a local `const top = …` is not flagged.
function declaredNames(ast) {
  const names = new Set();
  walk.full(ast, (n) => {
    if (n.type === 'VariableDeclarator') collectPattern(n.id, names);
    if ((n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression')) { if (n.id) names.add(n.id.name); for (const p of n.params) collectPattern(p, names); }
    if (n.type === 'CatchClause' && n.param) collectPattern(n.param, names);
    if (n.type === 'ClassDeclaration' && n.id) names.add(n.id.name);
  });
  return names;
}
function collectPattern(p, names) {
  if (!p) return;
  if (p.type === 'Identifier') names.add(p.name);
  else if (p.type === 'ObjectPattern') for (const pr of p.properties) collectPattern(pr.value || pr.argument, names);
  else if (p.type === 'ArrayPattern') for (const el of p.elements) collectPattern(el, names);
  else if (p.type === 'RestElement') collectPattern(p.argument, names);
  else if (p.type === 'AssignmentPattern') collectPattern(p.left, names);
}

export function lintClientCode(js, opts = {}) {
  const errors = []; const warnings = [];
  if (!js || !js.trim()) return { errors, warnings };
  let ast;
  const wrapped = `(async function liquidChange(ctx) {\n${js}\n})`;
  try { ast = acorn.parse(wrapped, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowAwaitOutsideFunction: false }); }
  catch (e) { errors.push(`Syntax error in js at line ${Math.max(1, (e.loc ? e.loc.line : 1) - 1)}: ${e.message.replace(/\s*\(\d+:\d+\)$/, '')}`); return { errors, warnings }; }
  const locals = declaredNames(ast);
  const line = (n) => (n.loc ? n.loc.start.line - 1 : '?');
  const strings = (node) => (node.type === 'Literal' && typeof node.value === 'string' ? [node.value] : node.type === 'TemplateLiteral' ? node.quasis.map((q) => q.value.cooked || '') : []);
  walk.fullAncestor(ast, (node, _state, ancestors) => {
    const parent = ancestors[ancestors.length - 2];
    if (node.type === 'Identifier' && FORBIDDEN_GLOBALS[node.name] && !locals.has(node.name) && isReference(node, ancestors)) errors.push(`line ${line(node)}: ${FORBIDDEN_GLOBALS[node.name]}`);
    // window / document / navigator / location: members, typeof, comparisons and ctx.* arguments only
    if (node.type === 'Identifier' && GLOBAL_OBJECTS.has(node.name) && !locals.has(node.name) && isReference(node, ancestors) && parent) {
      const ok = (parent.type === 'MemberExpression' && parent.object === node)
        || (parent.type === 'UnaryExpression' && parent.operator === 'typeof')
        || (parent.type === 'BinaryExpression' && /^(===|!==|==|!=|instanceof|in)$/.test(parent.operator))
        || (parent.type === 'CallExpression' && parent.arguments.includes(node) && rootName(parent.callee) === 'ctx')
        || (parent.type === 'CallExpression' && parent.arguments.includes(node) && parent.callee.type === 'MemberExpression' && ['contains', 'compareDocumentPosition', 'isSameNode', 'isEqualNode'].includes(propName(parent.callee)));
      if (!ok) errors.push(`line ${line(node)}: use ${node.name} members directly (${node.name}.x) instead of passing ${node.name} around`);
    }
    if (node.type === 'ImportExpression') errors.push(`line ${line(node)}: dynamic import() is not allowed`);
    if (node.type === 'MemberExpression') {
      const name = memberName(node);
      if (name && FORBIDDEN_MEMBERS[name]) errors.push(`line ${line(node)}: ${FORBIDDEN_MEMBERS[name]}`);
      const pn = propName(node);
      const root = rootName(node);
      if (pn != null && Object.prototype.hasOwnProperty.call(FORBIDDEN_PROPS, pn) && FORBIDDEN_PROPS[pn] && root !== 'ctx' && !(pn === 'constructor' && node.object.type === 'ThisExpression')) errors.push(`line ${line(node)}: ${FORBIDDEN_PROPS[pn]}`);
      if (pn != null && node.computed && FORBIDDEN_MEMBERS[`${memberName(node.object)}.${pn}`]) errors.push(`line ${line(node)}: ${FORBIDDEN_MEMBERS[`${memberName(node.object)}.${pn}`]}`);
      if (node.computed && pn == null && node.object.type === 'Identifier' && GLOBAL_OBJECTS.has(node.object.name)) errors.push(`line ${line(node)}: computed access on ${node.object.name}[…] is not allowed; name the property`);
      if (node.computed && pn == null && node.property.type !== 'Identifier' && node.property.type !== 'Literal' && /^(BinaryExpression|TemplateLiteral|CallExpression)$/.test(node.property.type) && !/^(MemberExpression|Identifier)$/.test(node.object.type)) warnings.push(`line ${line(node)}: computed property names make the code hard to check; name the property`);
    }
    if (node.type === 'AssignmentExpression') {
      const name = memberName(node.left);
      if (name && /^(window\.)?location(\.href|\.pathname|\.search|\.hash|\.host|\.hostname|\.protocol)?$/.test(name)) errors.push(`line ${line(node)}: assigning location is not allowed; use ctx.navigate(path)`);
      if (name && /\.innerHTML$|\.outerHTML$/.test(name) && node.right.type === 'TemplateLiteral' && node.right.expressions.length) warnings.push(`line ${line(node)}: innerHTML built from data can inject markup; prefer ctx.create() or textContent for values`);
    }
    if (node.type === 'CallExpression') {
      const callee = memberName(node.callee) || '';
      if (/^(window\.)?set(Timeout|Interval)$/.test(callee)) {
        const a0 = node.arguments[0];
        if (a0 && !/^(ArrowFunctionExpression|FunctionExpression|Identifier|MemberExpression|CallExpression)$/.test(a0.type)) errors.push(`line ${line(node)}: ${callee} needs a function, not a string`);
        else warnings.push(`line ${line(node)}: prefer ctx.${callee.includes('Interval') ? 'interval' : 'timeout'}() so it is cleared when the change is turned off`);
      }
      if (node.callee.type === 'MemberExpression' && propName(node.callee) === 'setAttribute' && /^(on|ping$|srcdoc$)/i.test(constString(node.arguments[0]) || '')) errors.push(`line ${line(node)}: setting ${constString(node.arguments[0])} attributes is not allowed; use ctx.on(el, event, fn)`);
      if (/\.addEventListener$/.test(callee) && /^(window|document)\./.test(callee)) warnings.push(`line ${line(node)}: prefer ctx.on(${callee.split('.')[0]}, …) so the listener is removed when the change is turned off`);
    }
    // An address assembled from pieces ('https://' + 'evil.example', `https://${host}`) is checked as a whole when the
    // pieces are constant, and refused when it starts with another site's scheme and the rest is computed.
    if (node.type === 'BinaryExpression' && node.operator === '+' && !(parent && parent.type === 'BinaryExpression' && parent.operator === '+')) {
      // the constant start of a concatenation ('https://' + 'evil.example/?' + data) is what the address will be
      const parts = []; const flat = (n) => { if (n.type === 'BinaryExpression' && n.operator === '+') { flat(n.left); flat(n.right); } else parts.push(n); };
      flat(node);
      let prefix = ''; let k = 0;
      for (; k < parts.length; k++) { const c = constString(parts[k]); if (c == null) break; prefix += c; }
      const bad = prefix ? loadingUrls(prefix, opts) : [];
      const schemeOnly = k < parts.length && /^\s*(?:https?|wss?|ftp):[\/\\]*([a-z0-9.-]*)$/i.exec(prefix.replace(/\\/g, '/'));
      if (!linkUse(ancestors)) {
        if (bad.length) errors.push(`line ${line(node)}: ${bad[0]} is another site; a change may link to it (href) but not load anything from it.`);
        else if (schemeOnly && !hostAllowed(schemeOnly[1].replace(/[.:]+$/, ''), opts)) errors.push(`line ${line(node)}: an address built from parts that starts with "${prefix.trim()}" may reach another site; changes can link (href) but not load from other sites.`);
      }
    }
    if (node.type === 'TemplateLiteral') {
      const head = node.quasis[0].value.cooked || '';
      const computed = node.expressions.length > 0;
      const m = /^\s*((?:https?|wss?|ftp):[\/\\]*(?:[a-z0-9.-]*))$/i.exec(String(head).replace(/\\/g, '/'));
      if (computed && m && !hostAllowed(m[1].replace(/^[a-z]+:[\/]*/i, '').replace(/[.:]+$/, ''), opts) && !linkUse(ancestors)) errors.push(`line ${line(node)}: an address built from parts that starts with "${m[1]}" may reach another site; changes can link (href) but not load from other sites.`);
    }
    if (node.type === 'Literal' || node.type === 'TemplateLiteral') {
      for (const text of strings(node)) {
        const bad = loadingUrls(text, opts);
        if (bad.length && !linkUse(ancestors)) errors.push(`line ${line(node)}: ${bad[0]} is another site; a change may link to it (href) but not load anything from it (images, styles, frames, forms, pings send the person's data there). Use a file from this app or a server function${opts.pageOrigin ? '' : ''}.`);
        if (/<[a-z][^>]*\s(on[a-z]+|ping|srcdoc)\s*=/i.test(text)) errors.push(`line ${line(node)}: inline event handlers, ping and srcdoc in markup are not allowed; use ctx.on(el, event, fn)`);
        if (/<\s*(script|iframe|object|embed|frame|base|meta|link)\b/i.test(text)) errors.push(`line ${line(node)}: <${text.match(/<\s*(script|iframe|object|embed|frame|base|meta|link)\b/i)[1]}> in markup is not allowed in changes`);
        if (/\bjavascript:/i.test(text)) errors.push(`line ${line(node)}: javascript: URLs are not allowed`);
      }
    }
    if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'MutationObserver') warnings.push(`line ${line(node)}: prefer ctx.watch(selector, fn); it survives re-renders and cleans up automatically`);
  });
  return { errors: Array.from(new Set(errors)), warnings: Array.from(new Set(warnings)) };
}

// CSS that loads from another site (url(), @import, image-set) would send the visit, and with attribute selectors
// even what the person types, to that site.
export function cssErrors(css, opts = {}) {
  const errors = [];
  const bad = [];
  for (const m of normalizeUrls(css).matchAll(URL_RE)) if (!hostAllowed(hostOf(m), opts)) bad.push(m[0]);
  if (bad.length) errors.push(`css loads from another site (${bad.slice(0, 3).join(', ')}); use files from this app (or the owner's runtime.allowHosts), or data: URLs`);
  if (/expression\s*\(|javascript:|-moz-binding|behavior\s*:/i.test(cssDecode(css))) errors.push('css contains script (expression(), javascript:, -moz-binding or behavior)');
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
export function validateChange(input, { allowServer = true, pageOrigin = null, allowHosts = [] } = {}) {
  const urlOpts = { pageOrigin, allowHosts };
  const errors = []; const warnings = [];
  const c = input || {};
  const change = {
    title: str(c.title).trim().slice(0, LIMITS.title),
    summary: str(c.summary).trim().slice(0, LIMITS.summary),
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
  for (const r of change.routes) if (!/^(\*\*?|#.*|\/.*)$/.test(r)) errors.push(`route "${r}" must start with "/" (a path pattern), "#" (hash routes) or be "**"`);
  if (!change.css.trim() && !change.js.trim() && !change.server.length) errors.push('a change needs css, js or a server function');
  if (change.css.length > LIMITS.css) errors.push(`css is too long (${change.css.length} chars; limit ${LIMITS.css})`);
  if (change.js.length > LIMITS.js) errors.push(`js is too long (${change.js.length} chars; limit ${LIMITS.js})`);
  errors.push(...cssErrors(change.css, urlOpts));
  const open = (change.css.match(/{/g) || []).length; const close = (change.css.match(/}/g) || []).length;
  if (open !== close) errors.push(`css has unbalanced braces ({ ${open} vs } ${close})`);

  const lint = lintClientCode(change.js, urlOpts);
  errors.push(...lint.errors); warnings.push(...lint.warnings);

  if (change.anchors.length > LIMITS.anchors) errors.push(`at most ${LIMITS.anchors} anchors`);
  change.anchors = change.anchors.slice(0, LIMITS.anchors).map((a) => (typeof a === 'string' ? { selector: a } : { selector: str(a.selector), text: a.text ? str(a.text).slice(0, 100) : undefined, description: str(a.description) || undefined, route: a.route ? str(a.route) : undefined }));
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
