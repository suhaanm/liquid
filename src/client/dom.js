// DOM helpers: shadow-piercing queries, the shared watch engine, stable selectors and text search.
export const OWN_ATTR = 'data-liquid';          // marks every node Liquid or a change creates
export const UI_ATTR = 'data-liquid-ui';        // marks Liquid's own widget host

// Shadow roots, including closed ones created after Liquid loaded (attachShadow is patched below).
const shadowRoots = new WeakMap();
export function shadowOf(el) { return (el && (el.shadowRoot || shadowRoots.get(el))) || null; }

let attachPatched = false;
export function patchAttachShadow(onRoot) {
  if (attachPatched || typeof Element === 'undefined') return;
  attachPatched = true;
  const orig = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = orig.call(this, init);
    // Liquid's own widget is never watched (its timers would trigger scans of the page for nothing).
    try { shadowRoots.set(this, root); if (onRoot && !this.hasAttribute(UI_ATTR)) onRoot(root); } catch (_) { /* never break the host app */ }
    return root;
  };
}

export function isOwn(node) {
  if (!node || node.nodeType !== 1) return false;
  return node.hasAttribute(OWN_ATTR) || node.hasAttribute(UI_ATTR) || !!(node.closest && node.closest(`[${OWN_ATTR}],[${UI_ATTR}]`));
}

// Every open (or captured) shadow root under `root`.
export function allShadowRoots(root = document) {
  const out = [];
  const visit = (r) => {
    const walker = document.createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode.nodeType === 1 ? walker.currentNode : walker.nextNode();
    while (n) {
      const sr = shadowOf(n);
      if (sr && !n.hasAttribute(UI_ATTR)) { out.push(sr); visit(sr); }
      n = walker.nextNode();
    }
  };
  visit(root);
  return out;
}

function safeQSA(root, sel) {
  try { return Array.from(root.querySelectorAll(sel)); } catch (e) { throw new Error(`Invalid selector "${sel}": ${e.message}`); }
}

// Query with optional shadow piercing:
//   "a b"          normal document query
//   "host >>> x"   x inside host's shadow root (chainable)
//   ">>> x"        x anywhere, including every open shadow root
// Split a selector list on top-level commas (not inside (), [] or quotes).
export function splitSelectorList(sel) {
  const out = []; let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) { cur += ch; if (ch === '\\') { cur += sel[++i] || ''; } else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function queryAll(selector, root = document) {
  if (typeof selector !== 'string') return [];
  const sel = selector.trim();
  if (sel.includes('>>>') && sel.includes(',')) {
    const parts = splitSelectorList(sel);
    if (parts.length > 1) {
      const seen = new Set(); const out = [];
      for (const p of parts) for (const el of queryAll(p, root)) if (!seen.has(el)) { seen.add(el); out.push(el); }
      // keep document order
      return out.sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    }
  }
  if (!sel.includes('>>>')) return safeQSA(root, sel).filter((n) => !isOwnUi(n));
  const parts = sel.split('>>>').map((s) => s.trim());
  let scopes;
  if (parts[0] === '') {
    // leading >>> : deep search for the next part
    parts.shift();
    const first = parts.shift();
    scopes = [];
    for (const r of [root, ...allShadowRoots(root)]) scopes.push(...safeQSA(r, first));
  } else {
    scopes = safeQSA(root, parts.shift());
  }
  for (const part of parts) {
    const next = [];
    for (const host of scopes) {
      const sr = shadowOf(host);
      if (sr) next.push(...safeQSA(sr, part));
    }
    scopes = next;
  }
  return Array.from(new Set(scopes)).filter((n) => !isOwnUi(n));
}
export function query(selector, root) { return queryAll(selector, root)[0] || null; }
function isOwnUi(n) { return n.nodeType === 1 && (n.hasAttribute(UI_ATTR) || !!n.closest?.(`[${UI_ATTR}]`)); }

// Elements whose own visible text matches.
export function byText(text, { selector = '*', exact = false, root = document } = {}) {
  const want = String(text).trim().toLowerCase();
  const out = [];
  for (const el of queryAll(selector.includes('>>>') ? selector : `>>> ${selector}`, root)) {
    if (isOwn(el)) continue;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (exact ? t === want : t.includes(want)) out.push(el);
  }
  // Prefer the most specific (deepest) matches: drop ancestors of other matches.
  return out.filter((el) => !out.some((o) => o !== el && el.contains(o)));
}

// ---------- stable selectors ----------
const HASHY = [/^css-[a-z0-9]+$/i, /^sc-[a-z0-9]+$/i, /^jsx-\d+$/, /^svelte-[a-z0-9]+$/i, /^_[a-zA-Z0-9]+_[a-z0-9]{5}(_\d+)?$/, /^[a-zA-Z]+_[a-zA-Z0-9]+__[a-zA-Z0-9]{5}$/, /^[a-z]{1,3}-[a-z0-9]{6,}$/i, /^ng-(tns|star|trigger)/, /^emotion-/, /[A-Za-z]+-module__/];
export function isUnstableClass(c) {
  if (!c || c.length > 40) return true;
  if (HASHY.some((r) => r.test(c))) return true;
  if (/^[a-z0-9]{6,}$/i.test(c) && /\d/.test(c) && /[a-z]/i.test(c)) return true; // random-looking token
  if (/^(hover|focus|active|is-|has-)/.test(c)) return true;
  return false;
}
// CSS Modules keep a readable local name: "_table_x7f2a_12" -> [class*="_table_"]
function moduleClassHint(c) {
  const m = c.match(/^_([a-zA-Z][a-zA-Z0-9]+)_[a-z0-9]{5}/) || c.match(/^([a-zA-Z][a-zA-Z0-9]+)_[a-zA-Z0-9]+__[a-zA-Z0-9]{5}$/);
  return m ? `[class*="_${m[1]}_"]` : null;
}
const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));

function rootOf(el) { const r = el.getRootNode(); return r && r.nodeType === 11 ? r : document; }
function uniqueIn(scope, sel, el) { try { const m = scope.querySelectorAll(sel); return m.length === 1 && m[0] === el; } catch (_) { return false; } }

function localSelector(el, scope) {
  const tag = el.tagName.toLowerCase();
  if (el.id && !/\d{3,}|:|^(r|radix|headlessui|mui)-/i.test(el.id)) { const s = `#${cssEsc(el.id)}`; if (uniqueIn(scope, s, el)) return s; }
  for (const a of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label', 'role', 'placeholder', 'title', 'href', 'type']) {
    const v = el.getAttribute(a);
    if (!v || v.length > 60) continue;
    if (a === 'href' && /^(javascript:|#$)/.test(v)) continue;
    const s = `${tag}[${a}="${v.replace(/"/g, '\\"')}"]`;
    if (uniqueIn(scope, s, el)) return s;
  }
  const classes = Array.from(el.classList);
  const stable = classes.filter((c) => !isUnstableClass(c)).slice(0, 3).map((c) => '.' + cssEsc(c));
  const hints = classes.map(moduleClassHint).filter(Boolean).slice(0, 2);
  for (const parts of [stable.slice(0, 1), stable.slice(0, 2), stable, hints.slice(0, 1), hints]) {
    if (!parts.length) continue;
    const s = tag + parts.join('');
    if (uniqueIn(scope, s, el)) return s;
  }
  return null;
}

// A selector that survives re-renders as well as possible. Uses ">>>" across shadow boundaries.
export function stableSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  const scope = rootOf(el);
  const chain = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && cur !== scope) {
    const own = localSelector(cur, scope);
    if (own) { chain.unshift(own); break; }
    const tag = cur.tagName.toLowerCase();
    const parent = cur.parentElement;
    const stable = Array.from(cur.classList).filter((c) => !isUnstableClass(c)).slice(0, 2).map((c) => '.' + cssEsc(c)).join('');
    let part = tag + stable;
    if (parent) {
      const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
    }
    chain.unshift(part);
    cur = parent;
    if (chain.length > 5) break;
  }
  let sel = chain.join(' > ');
  if (scope !== document && scope.host) sel = `${stableSelector(scope.host)} >>> ${sel}`;
  return sel;
}

export function describeEl(el) {
  if (!el || el.nodeType !== 1) return '';
  const tag = el.tagName.toLowerCase();
  const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const r = el.getBoundingClientRect();
  return `<${tag}${el.id ? '#' + el.id : ''}${el.classList.length ? '.' + Array.from(el.classList).slice(0, 3).join('.') : ''}> ${Math.round(r.width)}×${Math.round(r.height)}${text ? ` "${text}"` : ''}`;
}

// ---------- the shared watch engine ----------
// One MutationObserver per root (document + shadow roots), batched to one scan per animation frame.
// Each watcher calls back once per matching element and runs the element's cleanup when it leaves the DOM.
const watchers = new Set();
const observedRoots = new WeakSet();
let scheduled = false;
let observer = null;

// Scans are batched per frame; on very large or busy pages they back off so the page stays smooth.
let lastScanMs = 0;
let lastScanEnd = 0;
function scheduleScan() {
  if (scheduled) return;
  scheduled = true;
  const gap = lastScanMs > 12 ? Math.min(500, lastScanMs * 4) : 0;
  const wait = Math.max(0, lastScanEnd + gap - performance.now());
  const run = () => { scheduled = false; const t0 = performance.now(); scanAll(); lastScanEnd = performance.now(); lastScanMs = lastScanEnd - t0; };
  if (wait > 0) { setTimeout(() => { if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') requestAnimationFrame(run); else run(); }, wait); return; }
  if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
    requestAnimationFrame(run);
    setTimeout(() => { if (scheduled) run(); }, 120); // rAF is paused in background tabs
  } else setTimeout(run, 16);
}

// Nodes whose children or text the app changed since the last scan. Watchers with track: 'text'
// only re-check elements that contain one of these, so huge, busy pages stay cheap.
let dirty = new Set();
let dirtyOverflow = false;
function markDirty(node) {
  if (!node || dirtyOverflow) return;
  dirty.add(node);
  if (dirty.size > 4000) { dirtyOverflow = true; dirty = new Set(); }
}

function onMutations(records) {
  let any = false;
  for (const r of records) {
    if (r.type === 'childList') {
      const nodes = [...r.addedNodes, ...r.removedNodes];
      if (nodes.length && nodes.every((n) => n.nodeType !== 1 ? (n.parentElement && isOwn(n.parentElement)) : isOwn(n))) continue;
      for (const n of r.addedNodes) if (n.nodeType === 1) observeShadowsIn(n);
      markDirty(r.target);
    } else if (r.type === 'characterData') {
      if (r.target.parentElement && isOwn(r.target.parentElement)) continue;
      markDirty(r.target.parentNode);
    } else if (r.target && isOwn(r.target)) continue;
    any = true;
  }
  if (any) scheduleScan();
}

// Every ancestor (across shadow boundaries) of the dirty nodes.
function touchedAncestors() {
  if (dirtyOverflow) return null;
  const out = new Set();
  for (let n of dirty) {
    while (n && !out.has(n)) {
      out.add(n);
      n = n.parentNode || (n.nodeType === 11 ? n.host : null);
    }
  }
  return out;
}

function observeRoot(root) {
  if (!root || observedRoots.has(root)) return;
  observedRoots.add(root);
  if (!observer) observer = new MutationObserver(onMutations);
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id', 'hidden', 'aria-expanded', 'aria-selected', 'data-state', 'open'], characterData: true });
}
function observeShadowsIn(node) {
  const sr = shadowOf(node);
  if (sr) { observeRoot(sr); }
  if (node.querySelectorAll && node.children && node.children.length) {
    for (const r of allShadowRoots(node)) observeRoot(r);
  }
}

export function startWatching() {
  observeRoot(document.documentElement || document);
  for (const r of allShadowRoots(document)) observeRoot(r);
}
export function observeNewShadowRoot(root) { observeRoot(root); scheduleScan(); }

function scanAll() {
  const touched = [...watchers].some((w) => w.track) ? touchedAncestors() : null;
  for (const w of watchers) scanWatcher(w, touched);
  dirty = new Set(); dirtyOverflow = false;
}

function scanWatcher(w, touched = null) {
  if (w.stopped) return;
  let found;
  try { found = queryAll(w.selector); } catch (e) { w.onError(e); w.stopped = true; return; }
  const now = new Set();
  const deadline = performance.now() + 40; // time-slice big first passes so the page never freezes
  let partial = false;
  for (const el of found) {
    if (!w.seen.has(el) && performance.now() > deadline) { partial = true; break; }
    if (isOwn(el) && !w.includeOwn) continue;
    if (w.filter) { let ok = false; try { ok = w.filter(el); } catch (e) { w.onError(e); } if (!ok) continue; }
    now.add(el);
    if (w.seen.has(el)) {
      if (!w.track) continue;
      if (touched) {
        if (!touched.has(el)) continue;              // nothing inside it changed
        const sig = ownFreeText(el);
        if (w.sigs.get(el) === sig) continue;        // changed back to the same text
      } else {
        const sig = ownFreeText(el);                 // overflow: too many changes to track, compare everything
        if (w.sigs.get(el) === sig) continue;
      }
      // loop guard: the same element re-triggering again and again means the change is fighting
      // itself (or the app) over this element's text
      const t = Date.now();
      const r = w.reruns.get(el) || { n: 0, since: t };
      if (t - r.since > 3000) { r.n = 0; r.since = t; }
      r.n++;
      w.reruns.set(el, r);
      if (r.n > 30) { w.onError(new Error(`watch("${w.selector}") keeps re-triggering on the same element (its own output changes what it watches); paused to protect the page`)); w.stopped = true; return; }
      const old = w.seen.get(el);
      w.seen.delete(el);
      if (old) { try { old(); } catch (e) { w.onError(e); } }
    }
    if (w.track) w.sigs.set(el, ownFreeText(el));
    let cleanup;
    try { cleanup = w.callback(el); } catch (e) { w.onError(e); }
    w.seen.set(el, typeof cleanup === 'function' ? cleanup : null);
  }
  if (partial) { scheduleScan(); return; } // finish next frame; skip removals until the pass is complete
  // elements that left the DOM (or stopped matching)
  for (const [el, cleanup] of w.seen) {
    if (!now.has(el) && (!el.isConnected || !w.sticky)) {
      w.seen.delete(el);
      if (cleanup) { try { cleanup(); } catch (e) { w.onError(e); } }
    }
  }
}

// Text of an element ignoring nodes Liquid added (so a change's own output never retriggers it).
export function ownFreeText(el) {
  let out = '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (n) => (n.nodeType === 1 && (n.hasAttribute(OWN_ATTR) || n.hasAttribute(UI_ATTR)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let n;
  while ((n = walker.nextNode())) if (n.nodeType === 3) out += n.nodeValue;
  return out;
}

// track: 'text' re-runs the callback (after its cleanup) when the element's own text changes,
// so derived output stays correct when a framework updates text in place.
export function watch(selector, callback, { filter, onError = (e) => console.error(e), includeOwn = false, sticky = false, track = null } = {}) {
  const w = { selector, callback, filter, onError, includeOwn, sticky, track, sigs: new WeakMap(), reruns: new WeakMap(), seen: new Map(), stopped: false };
  watchers.add(w);
  startWatching();
  scanWatcher(w);
  return () => {
    w.stopped = true;
    watchers.delete(w);
    for (const [, cleanup] of w.seen) { if (cleanup) { try { cleanup(); } catch (e) { onError(e); } } }
    w.seen.clear();
  };
}

// Resolves with the first element matching selector (or null after timeout).
export function waitFor(selector, { timeout = 5000, filter } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let stop = () => {};
    const timer = setTimeout(() => { if (!done) { done = true; stop(); resolve(null); } }, timeout);
    stop = watch(selector, (el) => {
      if (done) return;
      done = true; clearTimeout(timer); queueMicrotask(() => stop()); resolve(el);
    }, { filter, onError: () => {} });
  });
}

// Element is rendered and takes up space.
export function isVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getClientRects().length > 0;
  const s = getComputedStyle(el);
  return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0 && el.getClientRects().length > 0;
}

// ---------- HTML under Trusted Types ----------
// Pages that enforce Trusted Types (require-trusted-types-for 'script') refuse plain strings in innerHTML. Liquid
// first tries a plain string (no policy is created on pages that don't need one), then a policy named "liquid"
// (or data-trusted-types), which the page's trusted-types directive must allow.
let ttName = 'liquid'; let ttPolicy; let ttTried = false;
export function setTrustedTypesPolicyName(n) { ttName = n || 'liquid'; ttTried = false; ttPolicy = undefined; }
function policy() {
  if (!ttTried) {
    ttTried = true;
    try { ttPolicy = window.trustedTypes && window.trustedTypes.createPolicy ? window.trustedTypes.createPolicy(ttName, { createHTML: (x) => x }) : null; } catch (_) { ttPolicy = null; }
  }
  return ttPolicy;
}
// Whether this origin enforces Trusted Types, learned once (and remembered) so later pages skip the plain attempt
// and its console message.
let ttEnforced = (() => { try { return localStorage.getItem('liquid:tt') === '1'; } catch (_) { return false; } })();
export function setHTML(el, html) {
  const s = String(html ?? '');
  if (!ttEnforced) {
    try { el.innerHTML = s; return; } catch (e) {
      if (!(typeof window !== 'undefined' && window.trustedTypes) || !/trusted/i.test(String(e && e.message))) throw e;
      ttEnforced = true;
      try { localStorage.setItem('liquid:tt', '1'); } catch (_) {}
    }
  }
  const p = policy();
  if (!p) throw new Error(`This page enforces Trusted Types and does not allow Liquid's "${ttName}" policy. Add "${ttName}" to the trusted-types directive of its Content-Security-Policy, or set data-trusted-types to a policy name it allows.`);
  el.innerHTML = p.createHTML(s);
}

// True for an element a UI framework renders and will reconcile later. Replacing its children would leave the
// framework holding detached nodes (React then throws NotFoundError on its next update).
export function frameworkOwned(el) {
  if (!el || el.nodeType !== 1) return false;
  for (const k in el) { if (k.startsWith('__reactFiber$') || k.startsWith('__reactProps$') || k === '__vnode' || k === '__vueParentComponent' || k === '__ngContext__' || k === '__svelte_meta' || k === '__k' || k === '_$owner') return true; }
  return false;
}

// Text a person sees: textContent, minus anything Liquid has hidden.
export function visibleText(el) {
  if (!el || !el.querySelector || !el.querySelector('[data-liquid-hidden]')) return (el && el.textContent) || '';
  let out = '';
  const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) out += c.data; else if (c.nodeType === 1 && !c.hasAttribute('data-liquid-hidden')) walk(c); } };
  walk(el);
  return out;
}

// ---------- styles that work under strict Content-Security-Policies ----------
// Constructable stylesheets are not subject to CSP's inline-style rules and survive apps replacing
// <head>; older browsers fall back to a <style> element carrying the page's nonce.
let styleNonce = null;
export function setStyleNonce(n) { styleNonce = n || null; }
const canAdopt = typeof CSSStyleSheet !== 'undefined' && typeof Document !== 'undefined' && 'replaceSync' in CSSStyleSheet.prototype && 'adoptedStyleSheets' in Document.prototype;
export function addStyles(root, text, marker = '') {
  const target = root || document;
  if (canAdopt && target.adoptedStyleSheets) {
    const sheet = new CSSStyleSheet();
    try { sheet.replaceSync(String(text)); } catch (_) { /* keep whatever parsed */ }
    sheet.liquidMarker = marker;
    target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
    return {
      sheet,
      remove: () => { target.adoptedStyleSheets = target.adoptedStyleSheets.filter((x) => x !== sheet); },
      ensure: () => { if (!target.adoptedStyleSheets.includes(sheet)) target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet]; },
    };
  }
  const el = document.createElement('style');
  if (styleNonce) el.setAttribute('nonce', styleNonce);
  if (marker) el.setAttribute(OWN_ATTR, marker);
  el.textContent = String(text);
  const parent = () => (target === document ? (document.head || document.documentElement) : target);
  parent().appendChild(el);
  return { el, remove: () => el.remove(), ensure: () => { if (!el.isConnected) parent().appendChild(el); } };
}
export function liquidSheetCount(marker) {
  const docSheets = (document.adoptedStyleSheets || []).filter((x) => (marker ? x.liquidMarker === marker : !!x.liquidMarker)).length;
  return docSheets + document.querySelectorAll(marker ? `style[${OWN_ATTR}="${marker}"]` : `style[${OWN_ATTR}]`).length;
}
