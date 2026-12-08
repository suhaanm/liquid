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
};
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

export function lintClientCode(js) {
  const errors = []; const warnings = [];
  if (!js || !js.trim()) return { errors, warnings };
  let ast;
  const wrapped = `(async function liquidChange(ctx) {\n${js}\n})`;
  try { ast = acorn.parse(wrapped, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowAwaitOutsideFunction: false }); }
  catch (e) { errors.push(`Syntax error in js at line ${Math.max(1, (e.loc ? e.loc.line : 1) - 1)}: ${e.message.replace(/\s*\(\d+:\d+\)$/, '')}`); return { errors, warnings }; }
  const locals = declaredNames(ast);
  const line = (n) => (n.loc ? n.loc.start.line - 1 : '?');
  walk.fullAncestor(ast, (node, _state, ancestors) => {
    if (node.type === 'Identifier' && FORBIDDEN_GLOBALS[node.name] && !locals.has(node.name) && isReference(node, ancestors)) errors.push(`line ${line(node)}: ${FORBIDDEN_GLOBALS[node.name]}`);
    if (node.type === 'ImportExpression') errors.push(`line ${line(node)}: dynamic import() is not allowed`);
    if (node.type === 'MemberExpression') {
      const name = memberName(node);
      if (name && FORBIDDEN_MEMBERS[name]) errors.push(`line ${line(node)}: ${FORBIDDEN_MEMBERS[name]}`);
      if (!node.computed && (node.property.name === 'constructor' || node.property.name === '__proto__') && !(node.object.type === 'ThisExpression')) errors.push(`line ${line(node)}: accessing .${node.property.name} is not allowed`);
      if (node.computed && node.object.type === 'Identifier' && ['window', 'document', 'navigator', 'location'].includes(node.object.name) && node.property.type !== 'Literal') errors.push(`line ${line(node)}: computed access on ${node.object.name}[…] is not allowed; name the property`);
    }
    if (node.type === 'AssignmentExpression') {
      const name = memberName(node.left);
      if (name && /^(window\.)?location(\.href|\.pathname)?$/.test(name)) errors.push(`line ${line(node)}: assigning location is not allowed; use ctx.navigate(path)`);
      if (name && /\.innerHTML$|\.outerHTML$/.test(name) && node.right.type === 'TemplateLiteral' && node.right.expressions.length) warnings.push(`line ${line(node)}: innerHTML built from data can inject markup; prefer ctx.create() or textContent for values`);
    }
    if (node.type === 'CallExpression') {
      const callee = memberName(node.callee) || '';
      if (/^(window\.)?set(Timeout|Interval)$/.test(callee)) {
        if (node.arguments[0] && (node.arguments[0].type === 'Literal' || node.arguments[0].type === 'TemplateLiteral')) errors.push(`line ${line(node)}: ${callee} with a string is not allowed`);
        else warnings.push(`line ${line(node)}: prefer ctx.${callee.includes('Interval') ? 'interval' : 'timeout'}() so it is cleared when the change is turned off`);
      }
      if (/\.addEventListener$/.test(callee) && /^(window|document)\./.test(callee)) warnings.push(`line ${line(node)}: prefer ctx.on(${callee.split('.')[0]}, …) so the listener is removed when the change is turned off`);
    }
    if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'MutationObserver') warnings.push(`line ${line(node)}: prefer ctx.watch(selector, fn); it survives re-renders and cleans up automatically`);
  });
  return { errors: Array.from(new Set(errors)), warnings: Array.from(new Set(warnings)) };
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
export function validateChange(input, { allowServer = true } = {}) {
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
  if (/@import\s+url\(\s*['"]?https?:/i.test(change.css)) warnings.push('css @import of an external URL leaks the visit to that site; avoid it');
  const open = (change.css.match(/{/g) || []).length; const close = (change.css.match(/}/g) || []).length;
  if (open !== close) errors.push(`css has unbalanced braces ({ ${open} vs } ${close})`);

  const lint = lintClientCode(change.js);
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
    if (k.type === 'js') { try { acorn.parseExpressionAt(k.code || '', 0, { ecmaVersion: 'latest' }); } catch (e) { errors.push(`js check has a syntax error: ${e.message}`); } }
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
