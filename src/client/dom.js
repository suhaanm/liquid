// DOM helpers: shadow-piercing queries, the shared watch engine, stable selectors and text search.
import { isUnstableClass, isUnstableId } from '../shared/selectors.js';
import { cut } from '../shared/text.js';
import { tagProblem, attrProblem } from '../shared/safety.js';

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

// Declarative shadow DOM (<template shadowrootmode>) creates roots without attachShadow when HTML is set through
// setHTMLUnsafe / parseHTMLUnsafe (htmx and Turbo stream swaps of server-rendered web components). Wrapped while
// Liquid watches the page; put back by stopWatching (if nobody wrapped them again since).
const dsdWraps = [];
function hookDsd() {
  if (dsdWraps.length || typeof Element === 'undefined') return;
  for (const proto of [Element.prototype, typeof ShadowRoot !== 'undefined' ? ShadowRoot.prototype : null]) {
    const set = proto && proto.setHTMLUnsafe;
    if (typeof set !== 'function') continue;
    const ours = function (...args) {
      const out = set.apply(this, args);
      try { shadowSeen = true; for (const r of allShadowRoots(this)) if (!r.host || !r.host.hasAttribute(UI_ATTR)) observeNewShadowRoot(r); } catch (_) { /* never break the host app */ }
      return out;
    };
    proto.setHTMLUnsafe = ours;
    dsdWraps.push([proto, 'setHTMLUnsafe', set, ours]);
  }
  if (typeof Document !== 'undefined' && typeof Document.parseHTMLUnsafe === 'function') {
    const parse = Document.parseHTMLUnsafe;
    const ours = function (...args) { shadowSeen = true; return parse.apply(this, args); };
    Document.parseHTMLUnsafe = ours;
    dsdWraps.push([Document, 'parseHTMLUnsafe', parse, ours]);
  }
}
function unhookDsd() { for (const [obj, k, orig, ours] of dsdWraps.splice(0)) if (obj[k] === ours) obj[k] = orig; }

// Marks a node as a change's own (and remembers that on the node itself, so a copy of it made by an app's history
// cache or a cloned template is told apart from the node itself). Injected elements get an id of their own: morphers
// (morphdom, idiomorph 0.7+) match elements by id, so an id the server's HTML doesn't have makes them remove Liquid's
// node rather than turn it into the app's next element of the same kind.
let lqSeq = 0;
export function claimNode(node, owner) {
  if (!node || node.nodeType !== 1) return node;
  node.setAttribute(OWN_ATTR, owner);
  node.__lqOwn = String(owner);
  if (!node.id) node.id = `lq-${String(owner).replace(/[^A-Za-z0-9_-]/g, '').slice(-8)}-${(++lqSeq).toString(36)}`;
  registerNode(node);
  return node;
}
// Whether a node is still the change's own: an app (a DOM morpher) may have taken it over since, rewriting its
// attributes into one of its own elements. Undo and event handlers only ever act on nodes still marked.
export function stillOwned(node, owner) { return !!node && node.nodeType === 1 && node.__lqOwn === String(owner) && node.getAttribute(OWN_ATTR) === String(owner); }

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

// (Array.from is replaced by Prototype.js and MooTools on old pages: lists are copied with slice or spread instead)
const toArray = (list) => (list && typeof list.length !== 'number' && typeof list[Symbol.iterator] === 'function' ? [...list] : Array.prototype.slice.call(list || []));
export { toArray };
function safeQSA(root, sel) {
  try { return toArray(root.querySelectorAll(sel)); } catch (e) { throw new Error(`Invalid selector "${sel}": ${e.message}`); }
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

// Shadow roots Liquid knows about (found at start, created later through attachShadow, or arriving inside added
// subtrees): deep queries from the document use this list instead of walking every element of the page each time.
// Held weakly, so components the app throws away are collected; a detached root stays known (keep-alive caches and
// recycled lists re-attach them) and is simply skipped while detached.
const knownRoots = new Set(); // WeakRef<ShadowRoot>
let rootRefs = new WeakMap();
function rememberRoot(r) { if (rootRefs.has(r)) return; const ref = typeof WeakRef === 'function' ? new WeakRef(r) : { deref: () => r }; rootRefs.set(r, ref); knownRoots.add(ref); }
const docOrder = (a, b) => { const p = a.host.compareDocumentPosition(b.host); if (p & 1) return 0; return p & 4 ? -1 : p & 2 ? 1 : 0; };
function deepRoots(root) {
  if (root !== document || !observer) return allShadowRoots(root);
  const out = [];
  for (const ref of knownRoots) { const r = ref.deref(); if (!r) { knownRoots.delete(ref); continue; } if (r.host && r.host.isConnected) out.push(r); }
  return out.sort(docOrder);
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
  if (!sel.includes('>>>')) {
    const els = safeQSA(root, sel);
    if (!els.length) return els;
    // Liquid's widget keeps its insides in a shadow root: only its host can match, unless something is nested in it
    const nested = uiNested();
    return els.filter((n) => !n.hasAttribute(UI_ATTR) && !(nested && n.closest(`[${UI_ATTR}]`)));
  }
  const parts = sel.split('>>>').map((s) => s.trim());
  let scopes;
  if (parts[0] === '') {
    // leading >>> : deep search for the next part
    parts.shift();
    const first = parts.shift();
    scopes = [];
    for (const r of [root, ...deepRoots(root)]) scopes.push(...safeQSA(r, first));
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
  return [...new Set(scopes)].filter((n) => !isOwnUi(n));
}
export function query(selector, root) { return queryAll(selector, root)[0] || null; }
// Whether any element of Liquid's UI has children outside its shadow root (looked up at most twice a second).
let uiNestedAt = -1e9; let uiNestedVal = true;
function uiNested() {
  const t = performance.now();
  if (t - uiNestedAt > 500) { uiNestedAt = t; uiNestedVal = toArray(document.querySelectorAll(`[${UI_ATTR}]`)).some((h) => h.firstElementChild); }
  return uiNestedVal;
}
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
// Generated class names and ids (CSS-in-JS hashes, CSS Modules, React useId, component-library counters) change with
// each build, render order or role: src/shared/selectors.js knows them.
export { isUnstableClass };
// CSS Modules keep a readable local name: "_table_x7f2a_12" -> [class*="_table_"], "Home_card__nLjiQ" -> [class*="Home_card__"]
function moduleClassHint(c) {
  let m = c.match(/^_([a-zA-Z][a-zA-Z0-9-]*)_[a-z0-9]{5}(_\d+)?$/);
  if (m) return `[class*="_${m[1]}_"]`;
  m = c.match(/^([a-zA-Z][a-zA-Z0-9]*_[a-zA-Z][a-zA-Z0-9-]*__)[a-zA-Z0-9_-]{5,10}$/) || c.match(/^([a-zA-Z][a-zA-Z0-9-]*-module__)[a-zA-Z0-9_-]+__/);
  return m ? `[class*="${m[1]}"]` : null;
}
const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));

function rootOf(el) { const r = el.getRootNode(); return r && r.nodeType === 11 ? r : document; }
function uniqueIn(scope, sel, el) { try { const m = scope.querySelectorAll(sel); return m.length === 1 && m[0] === el; } catch (_) { return false; } }
const attrSel = (tag, a, v) => `${tag}[${a}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;

// The most stable selector unique to el on its own, or null. Level 0 uses ids and attributes an app keeps across
// builds, languages and roles (test ids, name, role, href, type), stable classes and CSS Modules' local names; level
// 1 adds attributes holding visible words (aria-label, title, placeholder, alt: they change with the language); level
// 2 adds ids with counters in them (mat-input-3, ember12: they change with render order).
function localSelector(el, scope, level = 0) {
  const tag = el.tagName.toLowerCase();
  const id = el.id;
  if (id && !isUnstableId(id)) { const s = `#${cssEsc(id)}`; if (uniqueIn(scope, s, el)) return s; }
  for (const a of ['data-testid', 'data-test', 'data-test-id', 'data-cy', 'data-qa', 'name', 'role', 'href', 'type']) {
    const v = el.getAttribute(a);
    if (!v || v.length > 60) continue;
    if (a === 'href' && /^(javascript:|#$)/.test(v)) continue;
    const s = attrSel(tag, a, v);
    if (uniqueIn(scope, s, el)) return s;
  }
  const classes = toArray(el.classList);
  const stable = classes.filter((c) => !isUnstableClass(c)).slice(0, 3).map((c) => '.' + cssEsc(c));
  const hints = classes.map(moduleClassHint).filter(Boolean).slice(0, 2);
  for (const parts of [stable.slice(0, 1), stable.slice(0, 2), stable, hints.slice(0, 1), hints]) {
    if (!parts.length) continue;
    const s = tag + parts.join('');
    if (uniqueIn(scope, s, el)) return s;
  }
  if (level >= 1) {
    for (const a of ['aria-label', 'title', 'placeholder', 'alt']) {
      const v = el.getAttribute(a);
      if (!v || v.length > 60) continue;
      const s = attrSel(tag, a, v);
      if (uniqueIn(scope, s, el)) return s;
    }
  }
  if (level >= 2 && id && !/[:«»]/.test(id)) { const s = `#${cssEsc(id)}`; if (uniqueIn(scope, s, el)) return s; }
  return null;
}

// One step of a path: the tag and up to two stable classes, with its position among same-tag siblings if asked.
function stepOf(el, positional) {
  let s = el.tagName.toLowerCase() + toArray(el.classList).filter((c) => !isUnstableClass(c)).slice(0, 2).map((c) => '.' + cssEsc(c)).join('');
  const parent = el.parentElement;
  if (positional && parent) {
    const same = toArray(parent.children).filter((c) => c.tagName === el.tagName);
    if (same.length > 1) s += `:nth-of-type(${same.indexOf(el) + 1})`;
  }
  return s;
}
// A path from the nearest ancestor with its own selector; positions are added (from the element up) only where the
// path is not unique without them. Returns { sel, positional } or null.
function pathSelector(el, scope, level) {
  const chain = []; let cur = el; let anchor = null;
  while (cur && cur.nodeType === 1 && cur !== scope && chain.length < 6) {
    const own = localSelector(cur, scope, level);
    if (own) { anchor = own; break; }
    chain.push(cur); cur = cur.parentElement;
  }
  if (!chain.length) return anchor ? { sel: anchor, positional: false } : null;
  const pos = chain.map(() => false);
  const join = () => (anchor ? [anchor] : []).concat(chain.map((c, i) => stepOf(c, pos[i])).reverse()).join(' > ');
  let sel = join();
  if (uniqueIn(scope, sel, el)) return { sel, positional: false };
  for (let i = 0; i < chain.length; i++) { pos[i] = true; sel = join(); if (uniqueIn(scope, sel, el)) return { sel, positional: true }; }
  return { sel, positional: true };
}

// A selector that survives re-renders, app updates, other languages and other roles as well as possible: words a
// person reads (aria-label, title, placeholder) and positions (:nth-of-type) only when nothing else is unique.
// Uses ">>>" across shadow boundaries.
export function stableSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  const scope = rootOf(el);
  let best = null;
  for (let level = 0; level <= 2; level++) {
    const r = pathSelector(el, scope, level);
    if (r && !r.positional) { best = r; break; }
    if (r && !best) best = r; // the strictest positional path, if no level does without positions
  }
  let sel = best ? best.sel : el.tagName.toLowerCase();
  if (scope !== document && scope.host) sel = `${stableSelector(scope.host)} >>> ${sel}`;
  return sel;
}

export function describeEl(el) {
  if (!el || el.nodeType !== 1) return '';
  const tag = el.tagName.toLowerCase();
  const text = cut((el.textContent || '').replace(/\s+/g, ' ').trim(), 60);
  const r = el.getBoundingClientRect();
  return `<${tag}${el.id ? '#' + el.id : ''}${el.classList.length ? '.' + toArray(el.classList).slice(0, 3).join('.') : ''}> ${Math.round(r.width)}×${Math.round(r.height)}${text ? ` "${text}"` : ''}`;
}

// ---------- the shared watch engine ----------
// One MutationObserver per root (document + shadow roots), batched to one scan per animation frame.
// Each watcher calls back once per matching element and runs the element's cleanup when it leaves the DOM.
const watchers = new Set();
let observedRoots = new WeakSet();
let scheduled = false;
let observer = null;

// Main-thread budget: everything the engine does in one task (a scan, or the first passes of watchers a burst of
// changes starts together) shares one slice; the rest continues in a task of its own, so forty changes on a big page
// never make one long task.
const SLICE_MS = 30;
let sliceEnd = 0; let sliceReset = false;
function startSlice() {
  sliceEnd = performance.now() + SLICE_MS;
  if (!sliceReset) { sliceReset = true; setTimeout(() => { sliceReset = false; sliceEnd = 0; }, 0); }
}
function deadline() { if (!sliceEnd) startSlice(); return sliceEnd; }

// Scans are batched per frame; on very large or busy pages they back off so the page stays smooth.
let lastScanMs = 0;
let lastScanEnd = 0;
let resumeSoon = false; // a watcher's sliced work is unfinished: the next pass comes after a frame, without back-off
// Bumped by every change the app makes to the page (not by what the callbacks write): a sliced full scan reuses its
// query while it stays the same.
let pageGen = 0;
// Something on the page changed (the app, or a change): listeners (the runtime keeping its styles) hear about it at
// most twice a second, and never while nothing happens.
const pageChangeFns = new Set(); let pageChangeTimer = null;
export function onPageChange(fn) { pageChangeFns.add(fn); return () => pageChangeFns.delete(fn); }
function pageChanged() {
  if (pageChangeTimer || !pageChangeFns.size) return;
  pageChangeTimer = setTimeout(() => { pageChangeTimer = null; for (const f of [...pageChangeFns]) { try { f(); } catch (_) {} } }, 500);
}
function scheduleScan() {
  if (scheduled) return;
  scheduled = true;
  // a pass cut short by its time slice continues in the next task; a new pass backs off after expensive ones
  const gap = !pass && !resumeSoon && lastScanMs > 12 ? Math.min(500, lastScanMs * 4) : 0;
  resumeSoon = false;
  const wait = Math.max(0, lastScanEnd + gap - performance.now());
  const run = () => { if (!scheduled) return; scheduled = false; const t0 = performance.now(); scanAll(); lastScanEnd = performance.now(); lastScanMs = lastScanEnd - t0; };
  // the rest of a pass runs as a task of its own, so the browser can render and handle input in between (animation
  // frame callbacks of one frame would all run in one task)
  if (pass) { setTimeout(run, 0); return; }
  if (wait > 0) { setTimeout(() => { if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') requestAnimationFrame(run); else run(); }, wait); return; }
  if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
    requestAnimationFrame(run);
    setTimeout(run, 120); // rAF is paused in background tabs
  } else setTimeout(run, 16);
}

// Nodes whose children or text the app changed since the last scan. Watchers with track: 'text'
// only re-check elements that contain one of these, so huge, busy pages stay cheap.
let dirty = new Set();
let dirtyOverflow = false;
// (and who wrote each last: a callback's own write, or the app, after it; to tell a change chasing its own output
// from the app updating or overriding it)
let writers = new Map();
function markDirty(node, self = false) {
  if (!node) return;
  if (self || writers.has(node)) { writers.delete(node); if (writers.size < 2000) writers.set(node, self); }
  if (dirtyOverflow) return;
  dirty.add(node);
  if (dirty.size > 4000) { dirtyOverflow = true; dirty = new Set(); }
}
const selfTouched = (el) => { const wr = pass && pass.writers; if (!wr || !wr.size) return false; for (const [n, self] of wr) if (self && (n === el || el.contains(n))) return true; return false; };

// ---------- what a watch callback did, and noticing when the app undoes it ----------
// DOM-morphing frameworks (Turbo 8 morphs, Phoenix LiveView, Livewire, htmx + idiomorph) patch the existing nodes in
// place: Liquid's injected nodes vanish and its hides and classes are reset on elements it has already seen. Each
// callback's effects are recorded (nodes it added, text it wrote, checks for what it set), and an element whose
// effects were undone is called back again on the next scan.
let activeWatch = null;
export function registerNode(node) { if (activeWatch && node && node.nodeType === 1) node.__lqWatch = activeWatch; }
export function registerEffect(target, check) {
  const a = activeWatch;
  if (!a || !target || target.nodeType !== 1) return;
  (target.__lqEffects ||= []).push({ w: a.w, el: a.el, check, src: a });
  let list = a.w.effects.get(a.el);
  if (!list) { list = new Set(); a.w.effects.set(a.el, list); }
  list.add(target);
}
// A text node whose words a callback wrote: the app rewriting (or replacing) it calls the callback back, so live
// text a framework keeps updating stays replaced. unregisterText when the change hands the text back.
export function registerText(node, value) { const a = activeWatch; if (!a || !node) return; node.__lqWatch = a; node.__lqText = { src: a, value }; }
export function unregisterText(node) { if (node && node.__lqText) { delete node.__lqText; delete node.__lqWatch; } }
// An element whose content a callback replaced (its children hidden behind Liquid's): new children the app adds
// later (a framework's v-if / {#if}) would show next to Liquid's content, so they call the callback back.
export function registerChildren(el) { const a = activeWatch; if (a && el) el.__lqKids = a; }
export function unregisterChildren(el) { if (el) delete el.__lqKids; }
// Cleanups registered while a watch callback runs (ctx.patch, ctx.inject, ctx.hide, a nested ctx.watch…) belong to
// that element: they run with the callback's own cleanup when the element leaves the page or the callback runs
// again, instead of piling up for as long as the change is on (a table re-rendered every few seconds would
// otherwise keep every old row alive). Returns a function that unregisters fn, or null outside a callback of owner's.
export function scopeCleanup(fn, owner) {
  const a = activeWatch;
  if (!a || a.w.stopped || (a.w.owner || null) !== (owner || null)) return null;
  (a.extra ||= new Set()).add(fn);
  return () => { if (a.extra) a.extra.delete(fn); };
}
function runAll(own, extra) {
  let err = null;
  if (own) { try { own(); } catch (e) { err = e; } }
  const list = [...extra].reverse(); extra.clear();
  for (const f of list) { try { f(); } catch (e) { err = err || e; } }
  if (err) throw err;
}
function clearEffects(w, el) {
  const list = w.effects.get(el);
  if (!list) return;
  for (const t of list) {
    if (!t.__lqEffects) continue;
    t.__lqEffects = t.__lqEffects.filter((e) => !(e.w === w && e.el === el));
    if (!t.__lqEffects.length) delete t.__lqEffects;
  }
  w.effects.delete(el);
}
let staleAny = false;
function markStale(w, el, self = false) { if (w.stopped || !w.seen.has(el) || !el.isConnected) return; w.stale.add(el); if (self) w.selfStale.add(el); staleAny = true; }
// Nodes and effects from an earlier run of a callback (its own cleanup removes them) never count as undone.
const current = (src) => src && src.w && src.w.cur.get(src.el) === src;

// Where the page changed since the last scan: added subtrees (and their parent, for sibling selectors) and elements
// whose attributes changed. A scan then only queries those places instead of the whole document; a full scan still
// runs every couple of seconds, after many changes, and whenever a watcher starts.
let rootsDirty = new Set(); let rootsOverflow = false; let attrRoots = new Set(); let removals = false; let lastFull = 0;
let newRoots = new Set(); // shadow roots that appeared since the last pass (their contents were never "added")
let pendingWork = false; // something changed (or a watcher still has to finish its first pass) since the pass began
function addRoot(el, attr) {
  if (rootsOverflow || !el || el.nodeType !== 1) return;
  rootsDirty.add(el); if (attr) attrRoots.add(el);
  if (rootsDirty.size > 1500) { rootsOverflow = true; rootsDirty = new Set(); attrRoots = new Set(); }
}

// Records the change callbacks' own writes produced (taken right after the callbacks ran) are `self`: an effect they
// undo, or text they change in another watched element, is the change fighting itself; the same from the app (in a
// later task) is the app updating or overriding the page.
// owner: the change whose own code (an event handler, a timer, its start) made these records.
function onMutations(records, self = false, owner = null) {
  let any = false;
  if (records.length) pageChanged();
  let checked = null; // elements whose effects were checked in this batch (a morph writes several attributes)
  const late = document.readyState !== 'loading'; // (the parser adding the page's own markup is not "added later")
  for (const r of records) {
    if (r.type === 'childList') {
      for (const n of r.removedNodes) {
        const src = n.__lqWatch;
        if (!src || n.isConnected || !current(src)) continue;
        // a change removing a node of its own (a dismissed banner, a closed tooltip) means it: it stays removed
        if (self && n.__lqOwn) { delete n.__lqWatch; continue; }
        markStale(src.w, src.el, self);
      }
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (late) n.__lqLate = true;
        if (owner) adopt(n, owner);
        else if (!self) dropCopies(n);
      }
      const kids = r.target.__lqKids;
      if (kids && !self && current(kids) && toArray(r.addedNodes).some((n) => (n.nodeType === 1 ? !isOwn(n) : n.nodeType === 3 && n.data.trim()))) markStale(kids.w, kids.el);
    } else if (r.type === 'attributes' && r.attributeName === OWN_ATTR) {
      takenOver(r.target, self);
    } else if (r.type === 'attributes' && r.target.__lqEffects) {
      // (what the callbacks write themselves goes through the per-element stacks and never undoes their effects)
      if (!self && !(checked && checked.has(r.target))) {
        (checked ||= new Set()).add(r.target);
        for (const e of r.target.__lqEffects) { if (!current(e.src)) continue; let held = true; try { held = e.check(); } catch (_) {} if (!held) markStale(e.w, e.el, self); }
      }
    } else if (r.type === 'characterData' && r.target.__lqText) {
      const m = r.target.__lqText;
      if (current(m.src) && r.target.data !== m.value) markStale(m.src.w, m.src.el, self);
    }
    // style and the hide marker are only observed for Liquid's own effects (animations write style every frame)
    if (r.type === 'attributes' && (r.attributeName === 'style' || r.attributeName === 'data-liquid-hidden' || r.attributeName === 'data-liquid-patched')) continue;
    if (r.type === 'childList') {
      const nodes = [...r.addedNodes, ...r.removedNodes];
      if (nodes.length && nodes.every((n) => n.nodeType !== 1 ? (n.parentElement && isOwn(n.parentElement)) : isOwn(n))) continue;
      for (const n of r.addedNodes) if (n.nodeType === 1) { observeShadowsIn(n); addRoot(n); }
      if (r.removedNodes.length) removals = true;
      addRoot(r.target.nodeType === 1 ? r.target : r.target.host);
      markDirty(r.target, self);
    } else if (r.type === 'characterData') {
      if (r.target.parentElement && isOwn(r.target.parentElement)) continue;
      markDirty(r.target.parentNode, self);
    } else if (r.target && isOwn(r.target)) continue;
    else if (r.type === 'attributes') addRoot(r.target, true);
    any = true;
  }
  if (any) { pendingWork = true; if (!self) pageGen++; }
  if (any || staleAny) scheduleScan();
}
// Pending records: what happened before the callbacks ran is the app's; what they produced is the change's own.
function flushRecords(self, owner = null) { if (!observer) return; const recs = observer.takeRecords(); if (recs.length) onMutations(recs, self, owner); }
// The change's own code runs (an event handler, a timer, its start): what it does to the page is its own.
let ownDepth = 0; let ownOwner = null;
export function ownCode(owner, entering) {
  if (!observer) return;
  if (entering) { if (ownDepth++ === 0) { flushRecords(false); ownOwner = String(owner); } return; }
  if (ownDepth && --ownDepth === 0) { const o = ownOwner; ownOwner = null; flushRecords(true, o); }
}
// Nodes carrying a change's mark that its own code inserted (a clone of its node) become its own.
function adopt(n, owner) {
  const list = n.getAttribute(OWN_ATTR) === owner ? [n] : [];
  if (n.firstElementChild) for (const el of n.querySelectorAll(`[${OWN_ATTR}]`)) if (el.getAttribute(OWN_ATTR) === owner) list.push(el);
  for (const el of list) if (!el.__lqOwn) el.__lqOwn = owner;
}

// Content put back from a history snapshot arrives within a moment of a history navigation or a restore event; outside
// those moments, marked nodes of a change that is running are its own doing (a clone made by a library, a drag
// mirror) and stay. A change that isn't running has no output on the page: copies of it always go.
let restoreUntil = 0;
const RESTORE_EVENTS = ['popstate', 'pageshow', 'htmx:historyRestore', 'htmx:historyCacheMissLoad', 'turbo:render', 'pjax:popstate', 'pjax:end', 'livewire:navigated'];
const onRestore = (e) => { if (e.type === 'pageshow' && !e.persisted) return; if (e.type === 'turbo:render' && !document.documentElement.hasAttribute('data-turbo-preview')) return; restoreUntil = performance.now() + 1000; };
let ownerRunning = () => false;
export function setOwnerRunning(fn) { ownerRunning = typeof fn === 'function' ? fn : () => false; }
const isCopy = (el) => !el.__lqOwn && !el.__lqTaken && (performance.now() < restoreUntil || !ownerRunning(el.getAttribute(OWN_ATTR) || el.getAttribute('data-liquid-hidden')));

// A change's node that lost its mark while on the page was taken over by the app (a morpher rewrote it into one of the
// app's own elements): it is the app's now. It is forgotten (never removed on undo), and the callback that made it runs
// again for its element, making a fresh one.
function takenOver(node, self) {
  const owner = node.__lqOwn;
  if (!owner || !node.isConnected || node.getAttribute(OWN_ATTR) === owner) return;
  delete node.__lqOwn;
  const src = node.__lqWatch; delete node.__lqWatch;
  node.__lqTaken = owner;
  if (src && current(src)) markStale(src.w, src.el, self);
}

// Copies of Liquid's output inside content the app put back (htmx/Livewire/pjax history snapshots, a cloned row, a
// page cache): they carry the mark but are not the change's own nodes. They are dropped (and hides undone); a change
// that is running makes its output again for the restored elements.
function dropCopies(n) {
  if (n.hasAttribute(UI_ATTR)) return;
  const own = n.hasAttribute(OWN_ATTR) ? [n] : [];
  const hidden = n.hasAttribute('data-liquid-hidden') ? [n] : [];
  if (n.firstElementChild && (n.querySelector('[data-liquid]') || n.querySelector('[data-liquid-hidden]'))) {
    own.push(...n.querySelectorAll('[data-liquid]'));
    hidden.push(...n.querySelectorAll('[data-liquid-hidden]'));
  }
  for (const el of own) if (isCopy(el) && el.parentNode && !el.hasAttribute(UI_ATTR) && el.tagName !== 'STYLE') el.remove();
  for (const el of hidden) {
    if (el.__lqHidden || !el.isConnected || !isCopy(el)) continue;
    el.removeAttribute('data-liquid-hidden');
    if (el.style.getPropertyValue('display') === 'none' && el.style.getPropertyPriority('display') === 'important') el.style.removeProperty('display');
    if (el.getAttribute('style') === '') el.removeAttribute('style');
  }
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

// Any shadow root seen yet (found at start, created through attachShadow, or arriving in an added subtree). Until
// one is, added subtrees (a table body replaced every few seconds) aren't walked looking for them.
let shadowSeen = false;
function observeRoot(root) {
  if (root && root.nodeType === 11) { rememberRoot(root); shadowSeen = true; }
  if (!root || observedRoots.has(root)) return;
  observedRoots.add(root);
  if (!observer) observer = new MutationObserver((recs) => onMutations(recs, false)); // (not the observer as `self`)
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id', 'hidden', 'aria-expanded', 'aria-selected', 'data-state', 'open', 'style', 'data-liquid-hidden', 'data-liquid-patched', OWN_ATTR, 'ssr'], characterData: true });
}
function observeShadowsIn(node) {
  const sr = shadowOf(node);
  if (sr) { observeRoot(sr); }
  if (shadowSeen && node.querySelectorAll && node.children && node.children.length) {
    for (const r of allShadowRoots(node)) observeRoot(r);
  }
}

// The document itself is observed (not <html>), so an app that replaces the whole <html> element keeps its changes.
// Its shadow roots are looked for once; later ones arrive through attachShadow or in added subtrees.
let walkedDocument = false;
export function startWatching() {
  observeRoot(document);
  if (walkedDocument) return;
  walkedDocument = true;
  hookDsd();
  for (const t of RESTORE_EVENTS) { try { (t === 'popstate' || t === 'pageshow' ? window : document).addEventListener(t, onRestore, true); } catch (_) {} }
  for (const r of allShadowRoots(document)) observeRoot(r);
}
// Liquid leaves the page (destroy()): no observer, no watchers, no wrappers of its own left behind.
export function stopWatching() {
  for (const w of [...watchers]) { try { w.stop(); } catch (_) {} }
  watchers.clear();
  if (observer) { try { observer.disconnect(); } catch (_) {} observer = null; }
  observedRoots = new WeakSet(); knownRoots.clear(); rootRefs = new WeakMap();
  for (const t of RESTORE_EVENTS) { try { (t === 'popstate' || t === 'pageshow' ? window : document).removeEventListener(t, onRestore, true); } catch (_) {} }
  unhookDsd();
  walkedDocument = false; pass = null; scheduled = false; pendingWork = false; staleAny = false; resumeSoon = false;
  clearTimeout(pageChangeTimer); pageChangeTimer = null;
  rootsDirty = new Set(); attrRoots = new Set(); newRoots = new Set(); dirty = new Set(); writers = new Map(); pendingSigs.clear();
  clearTimeout(hydrationTimer); hydrationTimer = null;
  ownerRunning = () => false;
}
export function observeNewShadowRoot(root) { observeRoot(root); if (newRoots.size < 200) newRoots.add(root); pendingWork = true; scheduleScan(); }

// A scan pass: what changed when it began, and the watchers still to scan. A pass longer than its time slice
// continues in the next frame with the same picture (changes made meanwhile wait for the next pass).
let pass = null;
let lastRootWalk = 0;
function scanAll() {
  startSlice();
  flushRecords(false);
  if (!pass) {
    pendingWork = false;
    const touched = [...watchers].some((w) => w.track) ? touchedAncestors() : null;
    staleAny = false;
    const t = performance.now();
    const full = rootsOverflow || t - lastFull > 2000;
    const changes = full ? null : { roots: rootsDirty, attrs: attrRoots, removals, shadows: newRoots };
    if (full) lastFull = t;
    // now and then, shadow roots that arrived unannounced (declarative shadow DOM streamed in) are looked for again,
    // on pages small enough for a walk to be cheap
    if (full && walkedDocument && t - lastRootWalk > 15000 && document.getElementsByTagName('*').length < 3000) { lastRootWalk = t; for (const r of allShadowRoots(document)) observeRoot(r); }
    rootsDirty = new Set(); attrRoots = new Set(); rootsOverflow = false; removals = false; newRoots = new Set();
    dirty = new Set(); dirtyOverflow = false;
    // (and what watchers with the same selector would each work out again: query results, ownness, hydration)
    pass = { touched, changes, queue: [...watchers], n: 0, writers, q: new Map(), own: new Map(), hyd: new Map() };
    writers = new Map();
  }
  const p = pass;
  while (p.queue.length) {
    if (p.n && performance.now() > sliceEnd) { p.n = 0; flushSigs(); flushRecords(true); scheduleScan(); return; } // yield; every slice scans one at least
    const w = p.queue.shift(); p.n++;
    if (watchers.has(w)) scanWatcher(w, p.touched, p.changes);
  }
  pass = null;
  flushSigs();
  flushRecords(true);
  if (pendingWork || staleAny) scheduleScan();
}

// One answer per pass for what many watchers ask alike (twenty changes watching the same rows of a re-rendered table).
function memo(map, node, key, fn) {
  let m = map.get(node);
  if (!m) { m = new Map(); map.set(node, m); }
  if (m.has(key)) return m.get(key);
  const v = fn(); m.set(key, v); return v;
}
// A changed place and what under it (itself included) matches sel, the same for every watcher of this pass.
function queryIn(r, sel) {
  const run = () => { const out = r.matches(sel) ? [r] : []; for (const el of r.querySelectorAll(sel)) out.push(el); return out; };
  return pass ? memo(pass.q, r, sel, run) : run();
}

// Elements a watcher should look at after these changes, or null when only a full query can tell.
function incrementalCandidates(w, changes, touched) {
  if (w.incremental === undefined) {
    // ">>> x" (x anywhere, shadow roots included) is x matched in whichever tree each change happened in.
    const raw = typeof w.selector === 'string' ? w.selector.trim() : '';
    const deep = raw.startsWith('>>>') ? raw.slice(3).trim() : raw;
    w.incSel = deep;
    w.incremental = !!deep && !deep.includes('>>>') && !(raw.includes('>>>') && raw.includes(',')) && !/:has\(|:nth-last|:last-|:only-|:empty/.test(deep);
  }
  const sel = w.incSel;
  if (!w.incremental || !w.seenFull) return null;
  if (w.track && !touched) return null; // too many text changes to tell which: compare everything
  if (changes.attrs.size * Math.max(1, w.seen.size) > 30000) return null;
  if (changes.roots.size > 150) return null; // one query of the document is cheaper than one per changed place
  const out = new Set();
  const deep = typeof w.selector === 'string' && w.selector.includes('>>>');
  if (deep) for (const sr of changes.shadows) { if (sr.host && sr.host.isConnected) { try { for (const el of queryAll(`>>> ${sel}`, sr)) out.add(el); } catch (_) { return null; } } }
  for (const r of changes.roots) {
    if (!r.isConnected) continue;
    if (!deep && r.getRootNode() !== document) continue; // a plain selector matches the document only, not shadow trees
    try { for (const el of queryIn(r, sel)) out.add(el); } catch (e) { return null; }
  }
  // (an element called back again must still match: a morph may have turned it into another element meanwhile)
  const still = (el) => { try { return el.isConnected && el.matches(sel); } catch (_) { return false; } };
  for (const el of w.stale) if (still(el)) out.add(el);
  for (const el of w.due) if (still(el)) out.add(el);
  if (w.track && touched) for (const el of touched) if (w.seen.has(el)) out.add(el);
  return out;
}

function runCleanup(w, el, cleanup) {
  if (cleanup) { try { cleanup(); } catch (e) { w.onError(e); } }
  clearEffects(w, el); w.stale.delete(el);
}

function scanWatcher(w, touched = null, changes = null) {
  if (w.stopped) return;
  const cands = changes ? incrementalCandidates(w, changes, touched) : null;
  if (!cands) return scanWatcherFull(w, touched);
  const end = deadline();
  for (const el of cands) {
    if (!el.isConnected) continue;
    // out of time with new elements still to call back (a list replaced wholesale): a full pass picks up the rest
    if (!w.seen.has(el) && performance.now() > end) { w.seenFull = false; pendingWork = true; resumeSoon = true; scheduleScan(); return; }
    processElement(w, el, touched, null);
    if (w.stopped) return;
  }
  // elements that left the DOM, or (where attributes changed) stopped matching
  if (changes.removals || changes.attrs.size) {
    const attrs = changes.attrs;
    // an element under (or at) a place whose attributes changed: one walk up its ancestors, not one test per place
    const underAttr = (el) => { for (let p = el; p; p = p.parentNode || (p.nodeType === 11 ? p.host : null)) if (attrs.has(p)) return true; return false; };
    let k = 0;
    for (const [el, cleanup] of w.seen) {
      // out of time with many elements gone (a table re-rendered): a full pass, sliced, cleans up the rest
      if ((++k & 63) === 0 && performance.now() > end) { w.seenFull = false; pendingWork = true; resumeSoon = true; scheduleScan(); return; }
      let gone = !el.isConnected;
      if (!gone && attrs.size && !cands.has(el) && !w.sticky && underAttr(el)) {
        try { gone = !el.matches(w.incSel) || (w.filter && !w.filter(el)); } catch (_) { gone = false; }
      }
      if (gone) { w.seen.delete(el); runCleanup(w, el, cleanup); }
    }
  }
}

// A full query of the page, a slice at a time: the matches are called back until the slice is used up, then the pass
// moves on and the next one continues where this one stopped (with the same list while nothing changed on the page,
// else with a fresh query whose already seen elements cost a lookup each); then the elements that left the DOM (or
// stopped matching) are cleaned up, also a slice at a time. Until it completes, the watcher takes no shortcuts
// (incremental scans), so a list replaced wholesale mid-way is never half done.
function scanWatcherFull(w, touched = null) {
  if (w.stopped) return;
  let c = w.full;
  if (!c || (c.phase === 'add' && c.gen !== pageGen)) {
    let found;
    try { found = pass ? memo(pass.q, document, `full:${w.selector}`, () => queryAll(w.selector)) : queryAll(w.selector); } catch (e) { w.onError(e); w.stopped = true; return; }
    c = w.full = { found, i: 0, now: c ? c.now : new Set(), gen: pageGen, phase: 'add', gone: null, j: 0 };
  }
  const end = deadline(); // time-slice big passes so the page never freezes
  const later = () => { w.seenFull = false; pendingWork = true; resumeSoon = true; scheduleScan(); };
  if (c.phase === 'add') {
    const found = c.found;
    for (; c.i < found.length; c.i++) {
      const el = found[c.i];
      if (!el.isConnected) continue; // (a result shared within the pass: an earlier callback may have removed it)
      if ((!w.seen.has(el) || (c.i & 255) === 255) && performance.now() > end) return later();
      processElement(w, el, touched, c.now);
      if (w.stopped) return;
    }
    c.phase = 'remove'; c.gone = [...w.seen.keys()]; c.j = 0; c.found = null;
  }
  // elements that left the DOM (or stopped matching)
  const gone = c.gone;
  for (; c.j < gone.length; c.j++) {
    if ((c.j & 63) === 63 && performance.now() > end) return later();
    const el = gone[c.j];
    if (!w.seen.has(el)) continue;
    if (!el.isConnected || (!w.sticky && !c.now.has(el))) { const cleanup = w.seen.get(el); w.seen.delete(el); runCleanup(w, el, cleanup); }
  }
  w.full = null;
  w.seenFull = true;
}

// ---------- re-runs: updates, overrides and fights ----------
// A callback runs again when the app changed the element's text (track: 'text'), undid what the callback did (a
// morph, a framework re-render), or replaced it. Busy apps do that many times a second (tickers, LiveView pushes,
// recycled grid rows), and every re-run is right; only their cost is limited: when a watcher's re-runs take more
// than 100 ms of a second, or an element re-runs more than 30 times a second, its re-runs wait for a trailing run at
// most 250 ms later. Something outside rewriting what the callback wrote again and again (an A/B tool, page
// translation) is reported as overriding the change (onOverride), not blamed on it. Only a change chasing its own
// output (its own writes undoing its effects or changing text it watches) is stopped, after 30 rounds in 3 seconds.
const THROTTLE_MS = 250;
const RERUN_BUDGET_MS = 50;
function rerunAllowed(w, r, t) {
  if (w.cost.since < t - 1000) { w.cost.since = t; w.cost.ms = 0; }
  if (t - r.last >= THROTTLE_MS) return true;
  return w.cost.ms < RERUN_BUDGET_MS && r.n1 < 30;
}
function deferRerun(w, el, wait) {
  if (w.deferred.has(el)) return;
  w.deferred.set(el, setTimeout(() => { w.deferred.delete(el); if (w.stopped || !el.isConnected) return; w.due.add(el); staleAny = true; scheduleScan(); }, Math.max(16, wait)));
}
function stopWatcher(w) { if (w.stop) w.stop(); }

// ---------- not before hydration ----------
// Server-rendered markup a framework has yet to hydrate must not change under it (React reports a mismatch on
// every view and may throw the markup away). Only markup the page arrived with can be waiting: callbacks for such
// elements inside an Astro island still marked ssr, or under a React root that has not reached them yet (a lazy part
// whose code is loading), wait, until 10 s after Liquid started at the latest (one deadline for the page, not per
// element). DOM added later (a React client app, a chart or editor inside a component) and pages no framework claimed
// by the time they finished loading never wait.
const HYDRATION_DEADLINE = (typeof performance !== 'undefined' ? performance.now() : 0) + 10000;
const keyed = (n, prefixes) => { for (const k of Object.keys(n)) for (const p of prefixes) if (k.startsWith(p)) return k; return null; };
const REACT_EL = ['__reactFiber$', '__reactProps$', '__reactInternalInstance$']; // (React 16 calls it an internal instance)
const ROOTS = ['__reactContainer$', '_reactRootContainer', '__k']; // React 18+, React 16-17, Preact (render/hydrate target)
let reactSeen = null; let reactCheckedAt = -1e9;
const rootCandidates = () => [document, document.documentElement, document.body, ...(document.body ? toArray(document.body.children).slice(0, 20) : [])];
function reactPage() {
  if (reactSeen) return true;
  const t = performance.now();
  if (t - reactCheckedAt < 1000) return false;
  reactCheckedAt = t;
  // the marks React frameworks leave (Next, Remix / React Router, Gatsby, React 16-17 SSR), or a root already claimed
  const w = typeof window !== 'undefined' ? window : {};
  if (w.__next_f || w.__NEXT_DATA__ || w.__remixContext || w.__reactRouterContext || document.getElementById('___gatsby') || document.querySelector('[data-reactroot]')) { reactSeen = true; return true; }
  for (const n of rootCandidates()) if (n && keyed(n, ROOTS)) { reactSeen = true; return true; }
  return false;
}
let rootClaimed = false;
function inSuspenseBoundary(el, p) {
  let a = el; while (a.parentNode && a.parentNode !== p) a = a.parentNode;
  if (a.parentNode !== p) return false;
  for (let s = a.previousSibling; s; s = s.previousSibling) {
    if (s.nodeType === 8) { const d = s.data; if (d === '/$') return false; if (d === '$' || d === '$?' || d === '$!') return true; }
    else if (s.nodeType === 1 && keyed(s, REACT_EL)) return false;
  }
  return false;
}
function hydrating(el) {
  if (performance.now() > HYDRATION_DEADLINE) return false;
  if (el.__lqLate || keyed(el, REACT_EL)) return false; // added after the page loaded, or React has it: hydrated
  if (el.closest('astro-island[ssr]')) return true;
  if (!reactPage()) return false;
  let verdict = null; // what the nearest React-owned ancestor or root says
  for (let p = el.parentNode; p; p = p.parentNode || p.host) {
    if (p.__lqLate) return false; // inside DOM added after the page loaded (a client-rendered tree)
    if (verdict !== null) continue;
    if (p.nodeType === 1 && keyed(p, REACT_EL)) {
      // Under an element React has, an element it hasn't is either foreign DOM (a chart, an editor, HTML set through
      // dangerouslySetInnerHTML) or part of a Suspense boundary React has yet to hydrate (a lazy part whose code is
      // loading): only the latter waits, and React marks those boundaries with <!--$--> … <!--/$--> comments.
      verdict = inSuspenseBoundary(el, p);
      rootClaimed = true;
      continue;
    }
    const root = keyed(p, ROOTS);
    if (root) { rootClaimed = true; verdict = root !== '__k' && root !== '_reactRootContainer'; } // Preact and React 16 hydrate at once
  }
  if (verdict !== null) return verdict;
  if (!rootClaimed) for (const n of rootCandidates()) if (n && keyed(n, ROOTS)) rootClaimed = true;
  // nobody claimed the page and it has finished loading: no hydration is coming (a page that only looks like React)
  return !rootClaimed && document.readyState !== 'complete';
}
let hydrationTimer = null;
function waitHydration(w, el) {
  w.waiting.set(el, true);
  if (!hydrationTimer) hydrationTimer = setTimeout(() => {
    hydrationTimer = null;
    for (const x of watchers) for (const el2 of x.waiting.keys()) { if (el2.isConnected) x.due.add(el2); else x.waiting.delete(el2); }
    staleAny = true; scheduleScan();
  }, 300);
  return true;
}

// One element: call back the first time, again when its text changed (track) or the app undid the effects.
function processElement(w, el, touched, now) {
  // an element seen before that nothing happened to: the common case on big pages, kept to a few lookups
  if (!w.filter && w.seen.has(el) && !(w.stale.size && w.stale.has(el)) && !(w.due.size && w.due.has(el)) && (!w.track || (touched && !touched.has(el)))) { if (now) now.add(el); return; }
  if (!w.includeOwn && (pass ? memo(pass.own, el, 0, () => isOwn(el)) : isOwn(el))) return;
  if (w.filter) { let ok = false; try { ok = w.filter(el); } catch (e) { w.onError(e); } if (!ok) return; }
  if (now) now.add(el);
  const undone = w.stale.size && w.stale.has(el);
  const self = undone && w.selfStale.has(el);
  if (undone) { w.stale.delete(el); w.selfStale.delete(el); }
  const due = w.due.size && w.due.delete(el);
  const rerun = w.seen.has(el);
  if (!rerun) {
    if (!w.includeOwn && (pass ? memo(pass.hyd, el, 0, () => hydrating(el)) : hydrating(el)) && waitHydration(w, el)) return;
    if (w.waiting.size) w.waiting.delete(el);
  } else {
    const t = performance.now();
    if (!w.track && !undone && !due) return;
    let textChange = false;
    if (undone || due) { /* the app undid what the callback did, or a re-run waited its turn */ }
    else if (touched) {
      if (!touched.has(el)) return;              // nothing inside it changed
      if (w.sigs.get(el) === ownFreeText(el)) return; // changed back to the same text (or only by the callback itself)
      textChange = true;
    } else if (w.sigs.get(el) === ownFreeText(el)) return; // overflow: too many changes to track, compare everything
    else textChange = true;
    const r = w.reruns.get(el) || { fights: 0, overrides: 0, since: t, last: -1e9, n1: 0, since1: t };
    w.reruns.set(el, r);
    if (t - r.since > 3000) { r.fights = 0; r.overrides = 0; r.since = t; }
    if (t - r.since1 > 1000) { r.n1 = 0; r.since1 = t; }
    // the change's own writes undid its effect or changed text it watches: a loop of its own making
    if (self || (textChange && selfTouched(el))) {
      if (++r.fights > 30) { w.onError(new Error(`watch("${w.selector}") keeps re-triggering on the same element (its own output changes what it watches); paused to protect the page`)); stopWatcher(w); return; }
    } else if (undone && ++r.overrides === 12 && w.onOverride) { try { w.onOverride(el); } catch (_) {} }
    if (!due && !rerunAllowed(w, r, t)) { deferRerun(w, el, r.last + THROTTLE_MS - t); return; }
    r.n1++; r.last = t;
    if (w.deferred.has(el)) { clearTimeout(w.deferred.get(el)); w.deferred.delete(el); }
    const old = w.seen.get(el);
    w.seen.delete(el);
    runCleanup(w, el, old);
  }
  const rec = { w, el };
  const prevActive = activeWatch; activeWatch = rec; w.cur.set(el, rec);
  let cleanup;
  const c0 = rerun ? performance.now() : 0;
  try { cleanup = w.callback(el); } catch (e) { w.onError(e); } finally { activeWatch = prevActive; }
  if (rerun) w.cost.ms += performance.now() - c0;
  const own = typeof cleanup === 'function' ? cleanup : null;
  const extra = rec.extra;
  w.seen.set(el, extra && extra.size ? () => runAll(own, extra) : own);
  // the text after the callbacks: what they wrote themselves never counts as the app changing it (worked out once per
  // element for every watcher tracking it, when the callbacks of this slice are done)
  if (w.track) { let ws = pendingSigs.get(el); if (!ws) pendingSigs.set(el, (ws = [])); ws.push(w); }
}
const pendingSigs = new Map(); // element -> watchers waiting for its text signature
function flushSigs() {
  if (!pendingSigs.size) return;
  for (const [el, ws] of pendingSigs) { const sig = el.isConnected ? ownFreeText(el) : ''; for (const w of ws) w.sigs.set(el, sig); }
  pendingSigs.clear();
}

// Text of an element ignoring nodes Liquid added (so a change's own output never retriggers it). Native textContent
// wherever no Liquid node is inside.
const OWN_SEL = `[${OWN_ATTR}],[${UI_ATTR}]`;
export function ownFreeText(el) {
  if (!el.querySelector(OWN_SEL)) return el.textContent;
  let out = '';
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3) out += c.data;
    else if (c.nodeType === 1 && !c.hasAttribute(OWN_ATTR) && !c.hasAttribute(UI_ATTR)) out += ownFreeText(c);
  }
  return out;
}

// track: 'text' re-runs the callback (after its cleanup) when the element's own text changes,
// so derived output stays correct when a framework updates text in place.
// owner: whoever creates the watcher (a change), so cleanups its callbacks register stay with the element.
// onOverride(el): something outside keeps rewriting what the callback wrote on el (see re-runs above).
export function watch(selector, callback, { filter, onError = (e) => console.error(e), includeOwn = false, sticky = false, track = null, owner = null, onOverride = null } = {}) {
  const w = { selector, callback, filter, onError, onOverride, includeOwn, sticky, track, owner, sigs: new WeakMap(), reruns: new WeakMap(), seen: new Map(), effects: new Map(), stale: new Set(), selfStale: new Set(), due: new Set(), deferred: new Map(), waiting: new Map(), cost: { since: 0, ms: 0 }, cur: new WeakMap(), stopped: false };
  w.stop = () => {
    if (w.stopped && !watchers.has(w) && !w.seen.size) return;
    w.stopped = true;
    watchers.delete(w);
    for (const tm of w.deferred.values()) clearTimeout(tm);
    w.deferred.clear(); w.waiting.clear(); w.due.clear();
    for (const [el, cleanup] of w.seen) runCleanup(w, el, cleanup);
    w.seen.clear(); w.stale.clear(); w.selfStale.clear();
  };
  watchers.add(w);
  startWatching();
  // the first pass runs now if this task's slice has time left (a single change on a normal page always does);
  // otherwise with the next scan
  if (performance.now() <= deadline()) { flushRecords(false); scanWatcher(w); flushSigs(); flushRecords(true); }
  else { pendingWork = true; scheduleScan(); }
  return w.stop;
}

// How much the engine holds (for tests and diagnostics).
export function watchStats() { let elements = 0; for (const w of watchers) elements += w.seen.size; return { watchers: watchers.size, elements, scanning: !!pass }; }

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

// The kind of screen the page is shown on: layout "phone" (narrower than 640 px), "tablet" (narrower than 1024 px) or
// "desktop", from window.innerWidth; pointer "coarse" (a finger) or "fine" (a mouse). Health reports, the health
// memory and page snapshots use it: an app that renders a sidebar only on wide screens is a layout variant, not broken.
export function layoutClass() {
  const w = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280;
  let pointer = 'fine';
  try { if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) pointer = 'coarse'; } catch (_) {}
  return { layout: w < 640 ? 'phone' : w < 1024 ? 'tablet' : 'desktop', pointer };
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
// (or data-trusted-types), which the page's trusted-types directive must allow. A page that names its policy
// (data-trusted-types) is taken at its word: no plain attempt (and no violation report) first.
// Policies are created once per name per page and kept, across destroy() + init() and between two copies of Liquid
// (a second createPolicy with the same name is refused unless the directive says allow-duplicates); a refusal is
// remembered too, asking again would only log another violation.
const ttPolicies = (() => { try { const k = Symbol.for('liquid.trustedTypesPolicies'); return (window[k] = window[k] || new Map()); } catch (_) { return new Map(); } })();
let ttName = 'liquid';
export function setTrustedTypesPolicyName(n, { declared = !!n } = {}) { ttName = n || 'liquid'; if (declared) ttEnforced = true; }
// (its script URLs: only the addresses Liquid itself asked for, the widget's panel; see trustedScriptURL)
const scriptURLs = new Set();
function policy() {
  if (ttPolicies.has(ttName)) return ttPolicies.get(ttName);
  let p = null;
  const createScriptURL = (u) => { if (scriptURLs.has(String(u))) return String(u); throw new TypeError('Liquid\u2019s Trusted Types policy makes script URLs only for Liquid\u2019s own files'); };
  try { p = window.trustedTypes && window.trustedTypes.createPolicy ? window.trustedTypes.createPolicy(ttName, { createHTML: (x) => x, createScriptURL }) : null; } catch (_) { p = null; }
  ttPolicies.set(ttName, p);
  return p;
}
// An error that comes from the page's setup (its security policy, blocked storage), not from a change: reported as an
// environment problem, never counted against the change (no crash, no repair).
export function environmentError(message, kind = 'environment') { const e = new Error(message); e.environment = kind; return e; }
// Whether this origin enforces Trusted Types, learned once (and remembered) so later pages skip the plain attempt
// and its console message.
let ttEnforced = (() => { try { return localStorage.getItem('liquid:tt') === '1'; } catch (_) { return false; } })();
// innerHTML through Trusted Types when the page enforces them (see above).
function writeHTML(el, s) {
  const tt = typeof window !== 'undefined' && window.trustedTypes;
  if (!tt || !ttEnforced) {
    try { el.innerHTML = s; return; } catch (e) {
      // Chromium and Safari say "TrustedHTML"; Firefox says "Sink type mismatch violation blocked by CSP".
      if (!tt || !(e instanceof TypeError || /trusted|sink type/i.test(String(e && e.message)))) throw e;
      ttEnforced = true;
      try { localStorage.setItem('liquid:tt', '1'); } catch (_) {}
    }
  }
  const p = policy();
  if (!p) throw environmentError(`This page enforces Trusted Types and does not allow Liquid's "${ttName}" policy. Add "${ttName}" to the trusted-types directive of its Content-Security-Policy, or set data-trusted-types to a policy name it allows.`, 'trusted-types');
  el.innerHTML = p.createHTML(s);
}
// A script element's src under Trusted Types (the widget's panel, liquid.panel.js: see widget/load-script.js). `set`
// assigns the value. As with HTML: a plain string first where the page isn't known to enforce Trusted Types (a page's
// default policy may take it), else Liquid's policy, which turns only the addresses passed here into script URLs, so
// the page's own code can't use it to load anything else.
export function trustedScriptURL(url, set) {
  scriptURLs.add(String(url));
  const tt = typeof window !== 'undefined' && window.trustedTypes;
  if (!tt || !ttEnforced) {
    try { set(url); return; } catch (e) {
      if (!tt || !(e instanceof TypeError || /trusted|sink type/i.test(String(e && e.message)))) throw e;
      ttEnforced = true;
      try { localStorage.setItem('liquid:tt', '1'); } catch (_) {}
    }
  }
  const p = policy();
  if (p && typeof p.createScriptURL === 'function') { set(p.createScriptURL(String(url))); return; }
  // (no policy of Liquid's: the page's default policy, if it has one, decides)
  try { set(url); } catch (_) { throw environmentError(`This page enforces Trusted Types and does not allow Liquid's "${ttName}" policy, which the widget's panel loads through. Add "${ttName}" to the trusted-types directive of its Content-Security-Policy, or set data-trusted-types to a policy name it allows.`, 'trusted-types'); }
}

// ---------- what a change may put on the page ----------
// Markup from a change is parsed where nothing runs or loads (a document of its own, with no window), cleaned of what a
// change may never put on the page (script, iframe, object, embed, base, meta, link, form; on* handlers, srcdoc, form
// actions, pings, javascript: URLs: src/shared/safety.js), and only then moved into the page. Nodes are moved, never
// serialised again, so nothing can change meaning on the way. What was dropped is returned (reasons, a few at most).
const HTML_NS = 'http://www.w3.org/1999/xhtml';
let inertDoc = null;
const inert = () => inertDoc || (inertDoc = document.implementation.createHTMLDocument(''));
// Loads from other sites in what is inserted (markup from the app's data, the change's own nodes): a <style> (whose
// attribute selectors could send what people type, a letter at a time), url()/image-set()/@import in a style
// attribute, and srcset candidates. An <img src> from another host stays: that is ordinary content.
const offOrigin = (u) => { try { const x = new URL(String(u).trim(), document.baseURI); return /^(https?|wss?|ftp):$/.test(x.protocol) && x.origin !== location.origin; } catch (_) { return false; } };
const cssUnescape = (t) => t.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; } }).replace(/\\([^\n0-9a-f])/gi, '$1');
// (comments go, "/*" inside a string starts none)
function cssNoComments(t) {
  let out = ''; let i = 0;
  while (i < t.length) {
    const ch = t[i];
    if (ch === '"' || ch === "'") { let j = i + 1; while (j < t.length && t[j] !== ch && t[j] !== '\n') j += t[j] === '\\' ? 2 : 1; out += t.slice(i, j + 1); i = j + 1; } else if (ch === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); i = e < 0 ? t.length : e + 2; out += ' '; } else { out += ch; i++; }
  }
  return out;
}
export function cssLoadsOffSite(css) {
  const t = cssNoComments(cssUnescape(String(css || '')).replace(/[\t\n\r]/g, ' '));
  if (!/url\(|image-set\(|@import/i.test(t)) return false;
  for (const m of t.matchAll(/url\(\s*(?:"([^"]{0,2048})"|'([^']{0,2048})'|([^)]{0,2048}))\s*\)|image-set\(([^)]{0,2048})\)|@import\s+(?:"([^"]{0,2048})"|'([^']{0,2048})')/gi)) {
    const refs = m[4] != null ? [...m[4].matchAll(/"([^"]*)"|'([^']*)'/g)].map((q) => q[1] ?? q[2]) : [m[1] ?? m[2] ?? m[3] ?? m[5] ?? m[6]];
    for (const r of refs) if (r != null && offOrigin(r)) return true;
  }
  return false;
}
const srcsetOffSite = (v) => String(v || '').split(',').some((c) => { const u = c.trim().split(/\s+/)[0]; return !!u && offOrigin(u); });

// Drops refused elements (a <form> keeps its contents) and attributes under root (and root's own attributes); markup
// (fromMarkup: parsed from a string) loses every <style>, nodes a change made lose those that load from other sites.
export function sanitizeTree(root, dropped = [], fromMarkup = false) {
  const note = (why) => { if (dropped.length < 5 && !dropped.includes(why)) dropped.push(why); };
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (n.nodeType === 1) {
      if (n !== root) {
        let why = tagProblem(n.localName);
        if (!why && n.localName.toLowerCase() === 'style' && (fromMarkup || cssLoadsOffSite(n.textContent))) why = '<style> in inserted markup (styles go in the change\'s css)';
        if (why) {
          note(why);
          const parent = n.parentNode;
          if (parent && n.localName.toLowerCase() === 'form') { const kids = toArray(n.childNodes); for (const k of kids) parent.insertBefore(k, n); for (const k of kids) stack.push(k); }
          if (parent) parent.removeChild(n);
          continue;
        }
      }
      if (n.attributes.length) {
        for (const a of toArray(n.attributes)) {
          const name = a.name.toLowerCase();
          const why = attrProblem(a.name, a.value, n.localName)
            || (name === 'style' && cssLoadsOffSite(a.value) ? 'styles that load from another site' : null)
            || ((name === 'srcset' || name === 'imagesrcset') && srcsetOffSite(a.value) ? 'srcset images from another site' : null);
          if (why) { note(why); n.removeAttribute(a.name); }
        }
      }
      if (n.localName === 'template' && n.content) stack.push(n.content);
    }
    for (let c = n.lastChild; c; c = c.previousSibling) if (c.nodeType === 1 || c.nodeType === 11) stack.push(c);
  }
  return dropped;
}
// A node a change hands over (ctx.inject, children of ctx.create): cleaned the same way; a refused element itself is
// left out (null).
export function cleanNode(node, dropped = []) {
  if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return node;
  if (node.nodeType === 1) {
    let why = tagProblem(node.localName);
    if (!why && node.localName.toLowerCase() === 'style' && cssLoadsOffSite(node.textContent)) why = 'a <style> that loads from another site';
    if (why) { if (dropped.length < 5) dropped.push(why); return null; }
  }
  sanitizeTree(node, dropped);
  return node;
}
// Markup parsed as the content of `context` (an element, for tables, selects and SVG to parse as they would inside
// it; a <template> when none), cleaned: { frag (a DocumentFragment of this page), dropped }.
export function parseHTML(html, context = null) {
  const doc = inert();
  const ns = context && context.namespaceURI; const name = context && context.localName;
  const box = !context || (name === 'template' && ns === HTML_NS) ? doc.createElement('template') : ns && ns !== HTML_NS ? doc.createElementNS(ns, name) : doc.createElement(name);
  writeHTML(box, String(html ?? ''));
  const src = box.content || box;
  const dropped = sanitizeTree(src, [], true);
  const frag = document.createDocumentFragment();
  while (src.firstChild) frag.appendChild(src.firstChild);
  return { frag, dropped };
}
// Sets an element's content from markup (cleaned as above). Returns what was dropped.
export function setHTML(el, html) {
  const { frag, dropped } = parseHTML(html, el);
  const target = el.localName === 'template' && el.content ? el.content : el;
  if (typeof target.replaceChildren === 'function') target.replaceChildren(frag); else { target.textContent = ''; target.appendChild(frag); }
  return dropped;
}

// Whether a UI framework renders this element (or the page): frameworks keep references to their nodes and insert
// before them later, so their nodes must never be detached. Development builds mark their nodes (frameworkOwned);
// production builds are recognised by what they leave on the page: Vue's data-v-app, Angular's ng-version, Solid's
// data-hk, Qwik's q:container, React and Preact roots, framework globals, and comment anchors among an element's
// children (Vue's and Svelte's <!---->, Lit's <!--?lit$…-->, React's <!-- -->).
let pageFw = null; let pageFwAt = -1e9;
function frameworkPage() {
  if (pageFw) return true;
  const t = performance.now();
  if (t - pageFwAt < 2000) return false;
  pageFwAt = t;
  const w = typeof window !== 'undefined' ? window : {};
  pageFw = !!(reactPage() || w.__NUXT__ || w.__VUE__ || w.__SVELTEKIT_PAYLOAD__ || w.__sveltekit_dev || w.ng || w.Vue || w.__vue_app__ || w.Zone || w.litElementVersions || w.litHtmlVersions || w._$HY
    || document.querySelector('[data-v-app],[ng-version],[data-hk],[q\\:container],astro-island,[data-svelte-h],[data-sveltekit-hydrate]'));
  return pageFw;
}
export function frameworkHere(el) {
  if (!el || el.nodeType !== 1) return false;
  if (frameworkOwned(el) || Array.prototype.some.call(el.children, frameworkOwned)) return true;
  for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 8) return true;
  return frameworkPage();
}

// True for an element a UI framework renders and will reconcile later. Replacing its children would leave the
// framework holding detached nodes (React then throws NotFoundError on its next update).
export function frameworkOwned(el) {
  if (!el || el.nodeType !== 1) return false;
  for (const k of Object.keys(el)) { if (k.startsWith('__reactFiber$') || k.startsWith('__reactProps$') || k.startsWith('__reactInternalInstance$') || k === '__vnode' || k === '__vueParentComponent' || k === '__vue__' || k === '__ngContext__' || k === '__svelte_meta' || k === '__k' || k === '_$owner') return true; }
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
// An app (a design system, a CSS-in-JS runtime) that assigns document.adoptedStyleSheets a list of its own would drop
// Liquid's sheets until the next style check: the setter keeps them, at the end of whatever list the app sets.
const keptSheets = new WeakMap(); // Document | ShadowRoot -> Set<CSSStyleSheet>
let adoptHooked = false;
function hookAdopted() {
  if (adoptHooked) return;
  adoptHooked = true;
  for (const proto of [Document.prototype, typeof ShadowRoot !== 'undefined' ? ShadowRoot.prototype : null]) {
    try {
      const d = proto && Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
      if (!d || !d.set || !d.get || !d.configurable) continue;
      Object.defineProperty(proto, 'adoptedStyleSheets', {
        configurable: true, enumerable: d.enumerable, get: d.get,
        set(v) {
          const ours = keptSheets.get(this);
          if (ours && ours.size) { try { const list = toArray(v); const back = [...ours].filter((x) => !list.includes(x)); if (back.length) v = list.concat(back); } catch (_) { /* hand the app's value on as it is */ } }
          return d.set.call(this, v);
        },
      });
    } catch (_) { /* never break the host app */ }
  }
}
export function addStyles(root, text, marker = '') {
  const target = root || document;
  if (canAdopt && target.adoptedStyleSheets) {
    hookAdopted();
    const sheet = new CSSStyleSheet();
    try { sheet.replaceSync(String(text)); } catch (_) { /* keep whatever parsed */ }
    sheet.liquidMarker = marker;
    let kept = keptSheets.get(target); if (!kept) keptSheets.set(target, (kept = new Set()));
    kept.add(sheet);
    target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
    return {
      sheet,
      remove: () => { kept.delete(sheet); target.adoptedStyleSheets = target.adoptedStyleSheets.filter((x) => x !== sheet); },
      ensure: () => { if (kept.has(sheet) && !target.adoptedStyleSheets.includes(sheet)) target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet]; },
    };
  }
  const el = document.createElement('style');
  if (styleNonce) el.setAttribute('nonce', styleNonce);
  if (marker) el.setAttribute(OWN_ATTR, marker);
  el.textContent = String(text);
  const parent = () => (target === document ? (document.head || document.documentElement) : target);
  parent().appendChild(el);
  return { el, remove: () => { if (el.parentNode) el.parentNode.removeChild(el); }, ensure: () => { if (!el.isConnected) parent().appendChild(el); } };
}
export function liquidSheetCount(marker) {
  const docSheets = (document.adoptedStyleSheets || []).filter((x) => (marker ? x.liquidMarker === marker : !!x.liquidMarker)).length;
  return docSheets + document.querySelectorAll(marker ? `style[${OWN_ATTR}="${marker}"]` : `style[${OWN_ATTR}]`).length;
}
