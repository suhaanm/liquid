// The change runtime: applies each person's changes with reversible primitives, isolates errors,
// re-applies across re-renders and route changes, checks health, and previews/verifies proposals.
import { stringify } from './json.js';
import { queryAll, query, watch, waitFor, byText, OWN_ATTR, isVisible, stableSelector, isOwn, addStyles, setHTML, parseHTML, cleanNode, toArray, onPageChange, startWatching, visibleText, registerEffect, registerText, unregisterText, registerChildren, unregisterChildren, scopeCleanup, watchStats, layoutClass, claimNode, stillOwned, setTrustedTypesPolicyName, ownCode, setOwnerRunning, stopWatching, frameworkHere } from './dom.js';
import { tagProblem, attrProblem } from '../shared/safety.js';
import { matchRoute } from '../shared/routes.js';
import { cut } from '../shared/text.js';
import { cssSelectors, selectorTokens, isUnstableClass } from '../shared/selectors.js';
import { compile, currentStrategy, setCspMode } from './exec.js';

const MAX_ERRORS = 5;          // errors within ERROR_WINDOW before a change is switched off
const ERROR_WINDOW = 10000;

// ---------- numbers and formats in the page's language ----------
// The page's language (what its numbers and dates are written in), else the browser's.
function pageLang() {
  const l = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || (typeof navigator !== 'undefined' && navigator.language) || '';
  return String(l).trim().replace(/_/g, '-');
}
// A locale Intl accepts (an app's lang="en_US" or a made-up tag falls back to the browser's).
const localeOk = new Map();
function intlLocale(locale) {
  const l = String(locale || pageLang() || '').replace(/_/g, '-');
  if (!l) return undefined;
  let ok = localeOk.get(l);
  if (ok === undefined) { try { ok = Intl.NumberFormat.supportedLocalesOf([l]).length > 0; } catch (_) { ok = false; } if (localeOk.size < 50) localeOk.set(l, ok); }
  return ok ? l : undefined;
}
const sepCache = new Map();
// The group and decimal separators of a locale ("de": "." and ",", "de-CH": "’" and ".", "fr": " " and ",").
function separators(locale) {
  const key = locale || '';
  let r = sepCache.get(key);
  if (!r) {
    r = { group: ',', decimal: '.' };
    try { for (const p of new Intl.NumberFormat(locale || undefined).formatToParts(12345.6)) { if (p.type === 'group') r.group = p.value; if (p.type === 'decimal') r.decimal = p.value; } } catch (_) {}
    if (/\s/.test(r.group)) r.group = ' ';
    sepCache.set(key, r);
  }
  return r;
}
// Any decimal digit (Arabic-Indic ٣, Devanagari ३, full-width ３…) as 0-9. Unicode lays digits out in runs of ten.
const isDigit = (cp) => /\p{Nd}/u.test(String.fromCodePoint(cp));
function asciiDigits(s) {
  if (!/[^\x00-\x7f]/.test(s)) return s;
  return s.replace(/\p{Nd}/gu, (ch) => { const cp = ch.codePointAt(0); if (cp < 128) return ch; let z = cp; while (isDigit(z - 1)) z--; return String((cp - z) % 10); });
}
// A number as people write it: "$1,234.56", "1.234,56 €", "Rp 1.500.000", "1’234.50", "(42)", "١٬٢٣٤٫٥", "12 %".
// Which of "." and "," is the decimal point: the last one when both appear; a separator that repeats groups digits;
// a single one followed by three digits groups them in the page's language (or { locale }) when that language groups
// with it, or when a currency follows the number ("1.234 €", "15.000 ₫"); otherwise it is the decimal point.
// Without a language (no <html lang>, no { locale }), numbers are read the way most apps write them ("1,234.5"), not
// in the browser's language: a German browser on an American app must still read "$1,234" as 1234.
const NO_LOCALE = { group: ',', decimal: '.' };
const langAttr = () => (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || '';
// A dash is a minus sign only before the number ("-7", "−$5"), never between two ("10 – 20", "Jan 5 – Feb 3").
function signed(s) {
  if (/^\s*\(.*\)\s*$/.test(s)) return true;
  const m = /(^|[^\w])[-−‐‒–]/.exec(s);
  if (m && !/\d/.test(s.slice(0, m.index + m[1].length)) && /\d/.test(s.slice(m.index))) return true;
  return /\d[.,]?\s*-\s*$/.test(s) && (s.match(/\d+/g) || []).length <= 3 && !/\d\s*[-−‐‒–]\s*\S*\d/.test(s); // "1,234.56-"
}
const CURRENCY_AFTER = /^\s*(?:[€₫₽₺₴₸₼]|zł|kr|Kč|Ft|lei|лв|CHF|EUR|VND|IDR|RUB|PLN|SEK|NOK|DKK|CZK|HUF|TRY)/i;
export function parseNumber(text, opts) {
  if (typeof text === 'number') return text;
  let s = String(text ?? '');
  // plain numbers and amounts (what a table cell usually holds) take no detour: "123.45", "-7", "$1,234.56", "€12.50"
  // (no separator that a language could read either way: never a single "." or "," before three digits)
  if (/^\s*-?\d{1,15}(?:\.(?:\d{1,2}|\d{4,}))?\s*$/.test(s)) return parseFloat(s);
  const quick = /^\s*(-?)\s*[$€£¥₹]?\s?(\d{1,15}|\d{1,3}(?:,\d{3})+(?=\.))(\.\d{1,2})?\s*$/.exec(s);
  if (quick) return parseFloat(quick[1] + quick[2].replace(/,/g, '') + (quick[3] || ''));
  const locale = typeof opts === 'string' ? opts : opts && opts.locale;
  s = asciiDigits(s).replace(/\u066c/g, '').replace(/\u066b/g, '\u0001'); // Arabic group / decimal marks
  const neg = signed(s);
  // spaces and apostrophes between digits group them ("1 234 567", "1’234")
  s = s.replace(/(\d)[\s\u00a0\u202f\u2009'’](?=\d)/g, '$1');
  const m = s.match(/\d[\d.,\u0001]*/);
  if (!m) return NaN;
  let n = m[0].replace(/[.,]+$/, '');
  if (n.includes('\u0001')) n = n.replace(/[.,]/g, '').replace('\u0001', '.');
  else {
    const dots = (n.match(/\./g) || []).length; const commas = (n.match(/,/g) || []).length;
    let dec = null;
    if (dots && commas) dec = n.lastIndexOf('.') > n.lastIndexOf(',') ? '.' : ',';
    else if (dots + commas === 1) {
      const sep = dots ? '.' : ',';
      const [int, frac] = n.split(sep);
      dec = sep;
      if (frac.length === 3 && !/^0+$/.test(int)) { // "1.234" / "1,234": thousands or a decimal point?
        const tag = locale || langAttr(); const known = tag && intlLocale(tag);
        const { group, decimal } = known ? separators(known) : NO_LOCALE;
        const currencyAfter = CURRENCY_AFTER.test(s.slice(m.index + m[0].length));
        if (group === sep || (currencyAfter && (!locale || decimal !== sep)) || (sep === ',' && decimal !== ',')) dec = null;
      }
    } else if (dots > 1 && !commas) dec = null;
    else if (commas > 1 && !dots) dec = null;
    n = dec === null ? n.replace(/[.,]/g, '') : n.split(dec === '.' ? ',' : '.').join('').replace(dec, '.');
  }
  const v = parseFloat(n);
  return neg ? -v : v;
}

// What a change inserts: nodes as they are (cleaned of anything refused, see dom.js), markup parsed and cleaned.
function toNodes(content, dropped) {
  if (content == null) return [];
  if (content instanceof Node) { const n = cleanNode(content, dropped); return !n ? [] : n.nodeType === 11 ? toArray(n.childNodes) : [n]; }
  if (Array.isArray(content)) { const out = []; for (const c of content) for (const n of toNodes(c, dropped)) out.push(n); return out; }
  const { frag, dropped: d } = parseHTML(String(content));
  for (const x of d) if (dropped.length < 5) dropped.push(x);
  return toArray(frag.childNodes);
}

// Links a change makes (or whose address it sets) leave the app only on a real click: a scripted click (el.click(), a
// dispatched click event) that would take the person to another site, with whatever the code put in the address, is
// cancelled. Same-app links, downloads (blob:) and real clicks work as usual.
const guardedLinks = new WeakSet();
function offSite(url) { try { return new URL(url, document.baseURI).origin !== location.origin; } catch (_) { return true; } }
const linkUrl = (a) => a.getAttribute('href') ?? a.getAttribute('xlink:href') ?? '';
function scriptedLeave(e) { if (!e.isTrusted && offSite(linkUrl(e.currentTarget))) e.preventDefault(); }
function guardLinks(root) {
  if (!root || root.nodeType !== 1) return;
  const list = /^(a|area)$/i.test(root.localName) ? [root] : [];
  if (root.firstElementChild) for (const a of toArray(root.querySelectorAll('a,area'))) list.push(a);
  for (const a of list) if (!guardedLinks.has(a)) { guardedLinks.add(a); a.addEventListener('click', scriptedLeave, true); }
}
// Why ctx.click refuses to press el: a link to another site, or a button that sends a form to another site (el itself,
// what it is inside of, or the control a <label> presses; a button of an unknown type is a submit button).
function leavesSite(el) {
  const label = el.closest && el.closest('label');
  for (const t of [el, label && label.control].filter(Boolean)) {
    const link = t.closest && t.closest('a[href],area[href]');
    if (link && offSite(linkUrl(link))) return 'ctx.click does not follow links to other sites';
    const ctl = t.closest && t.closest('button,input');
    const submits = !!ctl && ((ctl.localName === 'button' && ctl.type === 'submit') || (ctl.localName === 'input' && /^(submit|image)$/i.test(ctl.type || '')));
    if (submits && ctl.form && offSite(ctl.hasAttribute('formaction') ? ctl.formAction : ctl.form.action)) return 'ctx.click does not send forms to other sites';
  }
  return null;
}
// What a change hands over is read once (a getter or a toString could answer differently the second time): attribute
// names and values as strings (null: leave out), checked and then used from the same list.
function attrList(attrs) {
  const out = [];
  if (!attrs || typeof attrs !== 'object') return out;
  for (const k of Object.keys(attrs)) { const raw = attrs[k]; out.push([String(k), raw == null || raw === false ? null : raw === true ? '' : String(raw)]); }
  return out;
}
const detach = (n) => { if (n && n.parentNode) n.parentNode.removeChild(n); };

const POS = { before: 'beforebegin', after: 'afterend', prepend: 'afterbegin', append: 'beforeend', beforebegin: 'beforebegin', afterend: 'afterend', afterbegin: 'afterbegin', beforeend: 'beforeend' };

function parseCombo(combo) {
  return String(combo).trim().split(/\s+/).map((step) => {
    const parts = step.toLowerCase().split('+');
    const key = parts.pop();
    const mods = new Set(parts);
    return { key: key === 'space' ? ' ' : key === 'esc' ? 'escape' : key, mod: mods.has('mod'), ctrl: mods.has('ctrl'), meta: mods.has('meta') || mods.has('cmd'), alt: mods.has('alt') || mods.has('option'), shift: mods.has('shift') };
  });
}
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// Physical keys for punctuation, so "shift+/" matches even though the browser reports "?".
const CODE_CHAR = { slash: '/', period: '.', comma: ',', semicolon: ';', quote: "'", bracketleft: '[', bracketright: ']', backslash: '\\', minus: '-', equal: '=', backquote: '`' };
function stepMatches(step, e) {
  const k = (e.key || '').toLowerCase();
  const code = (e.code || '').toLowerCase();
  const keyOk = k === step.key || code === `key${step.key}` || code === `digit${step.key}` || CODE_CHAR[code] === step.key;
  if (!keyOk) return false;
  // Alt + a letter that types a character on this layout ("@", "ł") is typing when it lands in a field.
  if (e.altKey && k !== step.key && [...(e.key || '')].length === 1 && /[\p{L}\p{N}@€£$¥|\\~[\]{}#]/u.test(e.key) && isTyping(e)) return false;
  const wantCtrl = step.ctrl || (step.mod && !isMac);
  const wantMeta = step.meta || (step.mod && isMac);
  if (!!e.ctrlKey !== !!wantCtrl || !!e.metaKey !== !!wantMeta || !!e.altKey !== !!step.alt) return false;
  // shift only matters for letters/named keys; "?" already implies shift
  if (step.shift && !e.shiftKey) return false;
  if (!step.shift && e.shiftKey && /^[a-z]$/.test(step.key)) return false;
  return true;
}
function isTyping(e) {
  const t = e.composedPath ? e.composedPath()[0] : e.target;
  if (!t || t.nodeType !== 1) return false;
  return t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName);
}

// ---------- who wrote what, per element and property ----------
// Two changes can set the same thing on one element (a style, an attribute, a class, a hide, its text). Each write
// goes on a stack for that element and property: turning a change off hands the value back to the change that wrote
// before it (or to the page), and only while the value is still the one written. What the app set since stays.
const layers = new WeakMap(); // target -> Map(key -> { base, list: [{ tok, val, seen }] })
function layerSet(target, key, val, tok, io, base) {
  let m = layers.get(target); if (!m) layers.set(target, (m = new Map()));
  let s = m.get(key);
  if (!s) m.set(key, (s = { base: base !== undefined ? base : io.read(), list: [] }));
  const top = s.list[s.list.length - 1];
  if (top && io.read() !== top.seen) { s.base = io.read(); s.list.length = 0; } // the app has set its own value since
  io.write(val);
  s.list.push({ tok, val, seen: io.read() }); // as the browser reads it back (colours and lengths get normalised)
  return () => layerUnset(target, key, tok, io);
}
function layerUnset(target, key, tok, io) {
  const m = layers.get(target); const s = m && m.get(key); if (!s) return;
  const i = s.list.findIndex((x) => x.tok === tok); if (i < 0) return;
  const mine = s.list[i];
  const wasTop = i === s.list.length - 1;
  s.list.splice(i, 1);
  if (wasTop && io.read() === mine.seen) {
    const next = s.list[s.list.length - 1];
    if (next) { io.write(next.val); next.seen = io.read(); } else io.write(s.base);
  }
  if (!s.list.length) m.delete(key);
  if (!m.size) layers.delete(target);
}
const styleIO = (el, prop) => ({
  read: () => { const v = el.style.getPropertyValue(prop); return v ? `${v}|${el.style.getPropertyPriority(prop)}` : ''; },
  write: (x) => {
    if (!x || x === '|') el.style.removeProperty(prop); else { const i = x.lastIndexOf('|'); el.style.setProperty(prop, x.slice(0, i), x.slice(i + 1)); }
    if (el.getAttribute('style') === '') el.removeAttribute('style');
  },
});
const attrIO = (el, name) => ({ read: () => el.getAttribute(name), write: (x) => { if (x == null) el.removeAttribute(name); else el.setAttribute(name, x); } });
const classIO = (el, c) => ({ read: () => (el.classList.contains(c) ? '1' : ''), write: (x) => { el.classList.toggle(c, !!x); } });
const dataIO = (node) => ({ read: () => node.data, write: (x) => { if (node.data !== x) node.data = x; } });

// ---------- what a change relies on ----------
// JS that picks elements by position or by their words: when the page no longer fits it, it acts on the wrong ones.
const POSITIONAL = /:nth-(?:last-)?(?:child|of-type)\(|:(?:first|last|only)-(?:child|of-type)\b|\.(?:cells|children|childNodes|rows)\[\s*\d|\bbyText\(/;

// A promise that knows whether anyone handled it (then/catch/finally/await): see Instance.trackPromise.
class Instance {
  constructor(rt, entry, version) {
    this.rt = rt; this.entry = entry; this.v = version;
    this.disposers = new Set(); this.disposed = false; this.started = false;
    this.abort = new AbortController();
    this.routeFns = new Set();
    this.styles = new Set();
    this.uses = new Map(); // selector -> how the change uses it (css, watch, query, hide, on, table, inject)
    this.made = new Set(); // class names and attributes it puts on the page (see selfMade)
    this.environment = []; // problems with the page's setup (Trusted Types, CSP), not the change's: { kind, message }
    this.overridden = new Set(); // selectors whose elements something outside keeps rewriting
    this.liveTimers = new Map(); // timer id -> its undo (setTimeout & co. given to the change's code)
  }
  get id() { return this.entry.id; }

  fail(err, where) {
    if (this.disposed) return;
    const e = err instanceof Error ? err : new Error(String(err));
    // the page's setup refused something (its Trusted Types or Content-Security-Policy): not the change's fault, never
    // a crash or a repair; reported as `environment` in health (and shown in a preview's report)
    if (e.environment) {
      const msg = cut(e.message, 500);
      if (!this.environment.some((x) => x.message === msg)) this.environment.push({ kind: String(e.environment), message: msg });
      if (this.entry.preview) this.entry.errors.push({ message: msg, where: where || 'change', at: Date.now(), environment: String(e.environment) });
      return;
    }
    const rec = { message: cut(e.message, 1000), stack: cut(String(e.stack || '').split('\n').slice(0, 6).join('\n'), 2000), where: where || 'change', at: Date.now(), transient: !!e.transient };
    if (e.refused) rec.refused = true;
    this.entry.errors.push(rec);
    if (this.entry.errors.length > 30) this.entry.errors.shift();
    this.rt.emit('change-error', { id: this.id, error: rec });
    if (e.transient) return; // offline / session / server hiccups are not the change's fault
    const recent = this.entry.errors.filter((x) => !x.transient && rec.at - x.at < ERROR_WINDOW);
    // something a change may never do (a script element, an event handler attribute…): switched off at once
    if (!this.started || recent.length >= MAX_ERRORS || e.refused) this.rt.crash(this.entry, rec);
  }

  // A change asked for something it may never do: it is switched off with the reason, and the code stops here.
  refuse(why) { const e = new Error(`Refused: ${why}`); e.refused = true; this.fail(e, 'safety'); throw e; }
  // What Liquid left out of markup or nodes a change inserted (src/shared/safety.js): noted once in its health (as an
  // environment note: data the app shows may carry markup) and the console; the rest is inserted.
  dropped(list) {
    if (!list || !list.length || this.droppedNoted) return;
    this.droppedNoted = true;
    const msg = cut(`Liquid left out what a change may not put on the page: ${list.join('; ')}`, 500);
    if (!this.environment.some((x) => x.message === msg)) this.environment.push({ kind: 'sanitized', message: msg });
    try { this.rt.log(this.id, 'warn', [msg]); } catch (_) {}
  }

  // own: what the code does to the page is taken as the change's own right after it runs (nodes it inserts carrying
  // its mark, a clone of its node, become its own; nodes of its own it removes stay removed). Watch callbacks are
  // taken with their scan instead (own: false).
  guard(fn, where, { own = true } = {}) {
    const inst = this;
    if (typeof fn !== 'function') return fn;
    return function guarded(...args) {
      if (inst.disposed) return undefined;
      if (own) ownCode(inst.id, true);
      try {
        const r = fn.apply(this, args);
        if (r && typeof r.then === 'function') r.then(null, (e) => inst.fail(e, where));
        return r;
      } catch (e) { inst.fail(e, where); return undefined; } finally { if (own) ownCode(inst.id, false); }
    };
  }

  // A promise from a ctx call (ctx.api, ctx.app, ctx.server, ctx.db, ctx.store): a rejection nobody handles is the
  // change's error (in its health, repairs), not an unhandled rejection for the app's error tracker.
  // It is a plain thenable around the promise, never a subclass of (or a prototype swap onto) the page's Promise: pages
  // replace the global Promise (zone.js's ZoneAwarePromise in Angular, core-js, bluebird) with classes that keep
  // internal slots their own then() relies on. Handled means a rejection handler was given (catch, then(_, onRejected),
  // await); then(onFulfilled) and finally pass a rejection on to what they return, which is tracked in turn.
  trackPromise(p, where) {
    if (!p || (typeof p !== 'object' && typeof p !== 'function') || typeof p.then !== 'function') return p;
    const inst = this;
    let handled = false;
    // (the underlying promise always has a handler: a rejection never reaches the page's unhandledrejection)
    p.then(undefined, (e) => { setTimeout(() => { if (!handled) inst.fail(e, where); }, 0); });
    const chain = (next) => inst.trackPromise(next, where);
    const wrapper = {
      // (with or without onRejected, a rejection is now the returned promise's: handled there, or reported from there)
      then(onFulfilled, onRejected) { handled = true; return chain(p.then(onFulfilled, onRejected)); },
      catch(onRejected) { return wrapper.then(undefined, onRejected); },
      finally(onFinally) {
        handled = true;
        const f = typeof onFinally === 'function' ? onFinally : () => {};
        return chain(typeof p.finally === 'function' ? p.finally(f) : p.then((v) => { f(); return v; }, (e) => { f(); throw e; }));
      },
    };
    try { Object.defineProperty(wrapper, Symbol.toStringTag, { value: 'Promise' }); } catch (_) {}
    return wrapper;
  }
  trackAll(obj, where) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || typeof Proxy !== 'function') return obj;
    const inst = this;
    return new Proxy(obj, { get(t, k) { const v = t[k]; return typeof v === 'function' ? function (...a) { return inst.trackPromise(v.apply(t, a), `${where}.${String(k)}`); } : v; } });
  }
  // setTimeout, setInterval, requestAnimationFrame, queueMicrotask (and their clear/cancel) as the change's code sees
  // them (exec.js PARAMS, in that order after ctx): guarded (their errors are the change's), and undone when the change
  // is turned off (or, started in a watch callback, when its element leaves).
  timerArgs() {
    const inst = this; const live = this.liveTimers;
    // (a string would run as code: refused, the change switched off)
    const fnOf = (kind, fn) => { if (typeof fn !== 'function') inst.refuse(`${kind} needs a function, not ${typeof fn === 'string' ? 'a string of code' : typeof fn}`); return inst.guard(fn, kind); };
    const add = (key, clear) => { live.set(key, inst.track(() => { live.delete(key); clear(); })); };
    const fired = (key) => { const off = live.get(key); if (off) off(); }; // ran: nothing to undo any more
    const stop = (key, clear) => { const off = live.get(key); if (off) off(); else clear(); };
    return [
      (fn, ms, ...a) => { const h = fnOf('setTimeout', fn); const id = window.setTimeout(() => { fired(`t${id}`); h.apply(window, a); }, ms); add(`t${id}`, () => window.clearTimeout(id)); return id; },
      (fn, ms, ...a) => { const h = fnOf('setInterval', fn); const id = window.setInterval(() => h.apply(window, a), ms); add(`t${id}`, () => window.clearInterval(id)); return id; },
      (id) => stop(`t${id}`, () => window.clearTimeout(id)),
      (id) => stop(`t${id}`, () => window.clearInterval(id)),
      (fn) => { const h = fnOf('requestAnimationFrame', fn); const id = window.requestAnimationFrame((ts) => { fired(`r${id}`); h.call(window, ts); }); add(`r${id}`, () => window.cancelAnimationFrame(id)); return id; },
      (id) => stop(`r${id}`, () => window.cancelAnimationFrame(id)),
      (fn) => { const h = fnOf('queueMicrotask', fn); window.queueMicrotask(() => h.call(window)); },
    ];
  }

  // Everything a change does registers how to undo it. Done inside a watch callback, the undo belongs to that element
  // (it runs when the element leaves the page or the callback runs again); elsewhere it stays until the change is
  // turned off, or until it is called (then it is forgotten). The returned function undoes it once.
  track(dispose) {
    if (typeof dispose !== 'function') return dispose;
    if (this.disposed) { try { dispose(); } catch (_) {} return dispose; }
    let done = false; let unscope = null;
    const run = () => { if (done) return undefined; done = true; this.disposers.delete(run); if (unscope) unscope(); return dispose(); };
    unscope = scopeCleanup(run, this);
    if (!unscope) this.disposers.add(run);
    return run;
  }

  // Selectors the change relies on, for the health check (the first few dozen).
  use(sel, kind) {
    if (typeof sel !== 'string' || !sel.trim() || this.uses.has(sel)) return;
    let n = 0; for (const k of this.uses.values()) if ((k === 'css') === (kind === 'css')) n++;
    if (n < 30) this.uses.set(sel, kind);
  }

  // Class names and attributes the change itself puts on the page (what ctx.patch adds, what ctx.create/like/inject
  // make): a selector naming one finds the change's own output, which comes and goes with the data, so it never
  // counts as something the page must still have. From the code's words, and from what it actually does.
  madeWord(w) { if (w && this.made.size < 300) this.made.add(String(w)); }
  madeFrom(el) {
    if (!el || el.nodeType !== 1 || this.made.size >= 300) return;
    const all = [el, ...toArray(el.querySelectorAll ? el.querySelectorAll('[class]') : []).slice(0, 50)];
    for (const n of all) { for (const c of toArray(n.classList)) this.madeWord(c); for (const a of toArray(n.attributes)) if (a.name !== 'class' && a.name !== 'style' && a.name !== 'id') this.madeWord(a.name); }
  }
  ownWords() {
    if (!this.codeWords) {
      this.codeWords = new Set();
      const js = String(this.v.js || '');
      for (const m of js.matchAll(/(['"`])([\w-]+(?:\s+[\w-]+)*)\1/g)) for (const w of m[2].split(/\s+/)) this.codeWords.add(w);
      for (const m of js.matchAll(/class(?:Name)?\s*=\s*\\?["']([^"'\\]+)/g)) for (const w of m[1].split(/\s+/)) if (w) this.codeWords.add(w);
    }
    return { code: this.codeWords, made: this.made };
  }
  // Whether a selector names the change's own output (see madeWord).
  selfMade(sel) {
    if (/data-liquid/.test(sel)) return true;
    const { code, made } = this.ownWords();
    const { classes } = selectorTokens(sel);
    if (classes.some((c) => /^lq-/.test(c) || code.has(c) || made.has(c))) return true;
    for (const m of String(sel).matchAll(/\[\s*([\w-]+)/g)) if (code.has(m[1]) || made.has(m[1])) return true;
    return false;
  }

  mark(node) { if (node && node.nodeType === 1) { claimNode(node, this.id); this.madeFrom(node); guardLinks(node); } return node; }
  // A handler on one of the change's own elements: does nothing once an app has taken the element over (a morpher
  // turned it into one of the app's buttons, which keeps the listener).
  ownOnly(el, h) { const id = this.id; return function (...a) { if (!stillOwned(el, id)) return undefined; return h.apply(this, a); }; }

  css(text, opts = {}) {
    for (const sel of cssSelectors(text)) this.use(opts.in ? `${opts.in} >>> ${sel}` : sel, 'css');
    if (opts.in) {
      // inject into the shadow roots of matching hosts
      const stop = watch(opts.in, (host) => {
        const root = host.shadowRoot; if (!root) return undefined;
        const st = addStyles(root, text, this.id); return () => st.remove();
      }, { onError: (e) => this.fail(e, 'css'), owner: this });
      return { remove: this.track(stop) };
    }
    const st = addStyles(document, text, this.id);
    this.styles.add(st);
    return { remove: this.track(() => { st.remove(); this.styles.delete(st); }) };
  }

  ensureStyles() {
    for (const st of this.styles) st.ensure();
  }

  buildCtx() {
    const inst = this;
    const rt = this.rt;
    const id = this.id;
    const resolve = (target) => (typeof target === 'string' ? query(target) : target);

    // Hides stack like everything else: an element two changes hide stays hidden until both are off.
    const hideEl = (el) => {
      if (!el || el.nodeType !== 1) return () => {};
      const tok = {};
      // A copy of the page made while Liquid's hide was on (Turbo's page cache, a morph that kept the attribute) must
      // not be taken for the page's own value, or undoing would leave the element hidden.
      const m = layers.get(el);
      const copied = el.hasAttribute('data-liquid-hidden') && !(m && m.has('style:display'));
      const undoDisplay = layerSet(el, 'style:display', 'none|important', tok, styleIO(el, 'display'), copied ? '' : undefined);
      const undoMark = layerSet(el, 'attr:data-liquid-hidden', id, tok, attrIO(el, 'data-liquid-hidden'), copied ? null : undefined);
      el.__lqHidden = true; // (a hidden element without it is a copy from restored content: see dom.js dropCopies)
      registerEffect(el, () => el.hasAttribute('data-liquid-hidden') && el.style.getPropertyValue('display') === 'none');
      return () => { undoMark(); undoDisplay(); if (!el.hasAttribute('data-liquid-hidden')) delete el.__lqHidden; };
    };

    // New text or HTML for an element. Text-only content is edited in place; an empty element simply gets it. On a
    // page no framework renders, the content is replaced (undo puts the very same nodes back). Where a framework
    // renders the element or the page, its children are never detached (frameworks keep references to their nodes:
    // production Vue, Svelte, Solid, Lit and Angular insert before them later): they are hidden next to Liquid's
    // content, hidden form controls are disabled and ids among them are moved off, so forms, labels and
    // getElementById only see the visible copy. Undoing puts things back only if they are still what the change wrote.
    const replaceContent = (el, spec) => {
      const kids = toArray(el.childNodes);
      const tok = {};
      if ('text' in spec && kids.length && kids.every((n) => n.nodeType === 3)) {
        // Each text node on its own (React writes "Total: {n}" as two): the first gets the words, the others are
        // emptied; each is handed back only while it still holds what Liquid wrote, and the app rewriting any of
        // them calls a watch callback back.
        const text = String(spec.text ?? '');
        const undo = kids.map((n, i) => { const v = i ? '' : text; const u = layerSet(n, 'data', v, tok, dataIO(n)); registerText(n, v); return () => { unregisterText(n); u(); }; });
        return () => { for (const u of undo) { try { u(); } catch (_) {} } };
      }
      if (!kids.length || !frameworkHere(el)) {
        if ('html' in spec) { inst.dropped(setHTML(el, spec.html)); guardLinks(el); } else el.textContent = String(spec.text ?? '');
        const written = el.innerHTML;
        if ('text' in spec && el.firstChild) registerText(el.firstChild, el.firstChild.data);
        return () => { if (el.firstChild) unregisterText(el.firstChild); if (el.innerHTML === written) el.replaceChildren(...kids); };
      }
      const undo = [];
      for (const n of kids) {
        if (n.nodeType === 1) {
          undo.push(hideEl(n));
          // what is hidden takes no part in forms, labels or lookups by id while Liquid's copy is shown
          for (const c of [n, ...n.querySelectorAll('[id], input, select, textarea, button, fieldset')]) {
            if (/^(INPUT|SELECT|TEXTAREA|BUTTON|FIELDSET)$/.test(c.tagName)) undo.push(layerSet(c, 'attr:disabled', '', tok, attrIO(c, 'disabled')));
            if (c.id) undo.push(layerSet(c, 'attr:id', null, tok, attrIO(c, 'id')));
          }
        } else if (n.nodeType === 3) undo.push(layerSet(n, 'data', '', tok, dataIO(n)));
      }
      const wrap = document.createElement('span');
      inst.mark(wrap);
      wrap.style.display = 'contents';
      if ('html' in spec) { inst.dropped(setHTML(wrap, spec.html)); guardLinks(wrap); } else wrap.textContent = String(spec.text ?? '');
      el.appendChild(wrap);
      registerChildren(el);
      undo.push(() => { unregisterChildren(el); if (stillOwned(wrap, id)) detach(wrap); });
      return () => { while (undo.length) { try { undo.pop()(); } catch (_) {} } };
    };

    // Attributes a change sets (ctx.create, ctx.like, ctx.patch): never handlers, srcdoc, form actions, pings or
    // javascript: addresses (src/shared/safety.js); a refusal switches the change off.
    const checkAttrs = (list, tag) => { for (const [k, v] of list) { const why = attrProblem(k, v, tag); if (why) inst.refuse(why); } };

    const patchEl = (el, given = {}) => {
      if (!el || el.nodeType !== 1) throw new Error('patch() needs an element');
      const spec = Object.assign({}, given); // (each property read once)
      const attrs = attrList(spec.attrs);
      checkAttrs(attrs, el.localName);
      const tok = {};
      const undo = [];
      for (const c of [].concat((spec.classes && spec.classes.add) || [])) inst.madeWord(c);
      for (const [k] of attrs) inst.madeWord(k);
      if ('text' in spec || 'html' in spec) undo.push(replaceContent(el, spec));
      for (const [k, v] of attrs) undo.push(layerSet(el, `attr:${k}`, v, tok, attrIO(el, k)));
      for (const [k, v] of Object.entries(spec.style || {})) {
        const prop = k.includes('-') ? k : k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        const important = /!important/.test(String(v));
        undo.push(layerSet(el, `style:${prop}`, `${String(v).replace(/\s*!important\s*$/, '')}|${important ? 'important' : ''}`, tok, styleIO(el, prop)));
      }
      const cls = spec.classes || {};
      for (const c of [].concat(cls.add || [])) undo.push(layerSet(el, `class:${c}`, '1', tok, classIO(el, c)));
      for (const c of [].concat(cls.remove || [])) undo.push(layerSet(el, `class:${c}`, '', tok, classIO(el, c)));
      if ('hidden' in spec && spec.hidden) undo.push(hideEl(el));
      // A morph that rewrites the element drops Liquid's marker along with its classes and attributes; the app (or the
      // person) toggling one of them later leaves the marker, and is never fought.
      if ([].concat(cls.add || []).length || [].concat(cls.remove || []).length || attrs.length || Object.keys(spec.style || {}).length) {
        undo.push(layerSet(el, 'attr:data-liquid-patched', id, tok, attrIO(el, 'data-liquid-patched')));
        registerEffect(el, () => el.hasAttribute('data-liquid-patched'));
      }
      if (attrs.some(([k]) => /^(xlink:)?href$/i.test(k))) guardLinks(el);
      return inst.track(() => { while (undo.length) { try { undo.pop()(); } catch (_) {} } });
    };

    const create = (tag, props = {}, children) => {
      const tagName = String(tag); // (once: what is checked is what is made)
      const why = tagProblem(tagName); if (why) inst.refuse(why);
      const p = Object.assign({}, props || {});
      const attrs = attrList(p.attrs);
      checkAttrs(attrs, tagName);
      const el = document.createElement(tagName);
      inst.mark(el);
      if (p.class || p.className) el.className = p.class || p.className;
      if (p.text != null) el.textContent = String(p.text);
      if (p.html != null) inst.dropped(setHTML(el, p.html));
      if (typeof p.style === 'string') el.style.cssText = p.style;
      else if (p.style) Object.assign(el.style, p.style);
      for (const [k, v] of attrs) if (v != null) el.setAttribute(k, v);
      // a button inside the page's form would send it (ASP.NET WebForms, JSF, SharePoint pages wrap everything in one)
      if (el.localName === 'button' && !el.hasAttribute('type')) el.setAttribute('type', 'button');
      for (const [k, v] of Object.entries(p.dataset || {})) el.dataset[k] = String(v);
      for (const [k, fn] of Object.entries(p.on || {})) el.addEventListener(k, inst.ownOnly(el, inst.guard(fn, `on:${k}`)));
      const dropped = [];
      for (const c of [].concat(children ?? [])) { const n = c instanceof Node ? cleanNode(c, dropped) : document.createTextNode(String(c)); if (n) el.append(n); }
      inst.dropped(dropped);
      inst.madeFrom(el); guardLinks(el);
      return el;
    };

    const like = (exemplar, given = {}) => {
      const opts = Object.assign({}, given || {});
      const ex = resolve(exemplar);
      const tag = String(opts.tag || (ex ? ex.tagName.toLowerCase() : 'div'));
      const why = tagProblem(tag); if (why) inst.refuse(why);
      const attrs = attrList(opts.attrs);
      checkAttrs(attrs, tag);
      const el = document.createElement(tag);
      if (ex) {
        el.className = ex.className && typeof ex.className === 'string' ? ex.className : (ex.getAttribute('class') || '');
        for (const a of toArray(ex.attributes)) {
          if (/^(data-v-|_ngcontent-|data-svelte|data-astro-cid)/.test(a.name)) el.setAttribute(a.name, a.value);
          // (the look of a submit button, never its job: a copy of an <input type=submit> or <button> is a plain button)
          if (a.name === 'type' && el.tagName === ex.tagName) el.setAttribute('type', /^(submit|image|reset)$/i.test(a.value) && /^(BUTTON|INPUT)$/.test(el.tagName) ? 'button' : a.value);
          if (a.name === 'role') el.setAttribute('role', a.value);
        }
      }
      inst.mark(el);
      if (opts.text != null) el.textContent = String(opts.text);
      if (opts.html != null) inst.dropped(setHTML(el, opts.html));
      for (const [k, fn] of Object.entries(opts.on || {})) el.addEventListener(k, inst.ownOnly(el, inst.guard(fn, `on:${k}`)));
      for (const [k, v] of attrs) if (v != null) el.setAttribute(k, v);
      if (el.localName === 'button' && !el.hasAttribute('type')) el.setAttribute('type', 'button');
      inst.madeFrom(el); guardLinks(el);
      return el;
    };

    const inject = (target, position, content) => {
      if (typeof target === 'string') inst.use(target, 'inject');
      const host = resolve(target);
      if (!host) throw new Error(`inject(): no element for ${typeof target === 'string' ? `"${target}"` : 'target'}`);
      const where = POS[position] || 'beforeend';
      const dropped = [];
      const nodes = toNodes(content, dropped);
      inst.dropped(dropped);
      const frag = document.createDocumentFragment();
      for (const n of nodes) { if (n.nodeType === 1) inst.mark(n); else n.__lqData = n.data; frag.appendChild(n); }
      const els = nodes.filter((n) => n.nodeType === 1);
      if (where === 'beforebegin') host.parentNode.insertBefore(frag, host);
      else if (where === 'afterend') host.parentNode.insertBefore(frag, host.nextSibling);
      else if (where === 'afterbegin') host.insertBefore(frag, host.firstChild);
      else host.appendChild(frag);
      // undo removes only what is still the change's own: a node an app took over (a morpher rewrote it into its own
      // element) is the app's now
      inst.track(() => nodes.forEach((n) => { if (n.nodeType === 1 ? !stillOwned(n, id) : n.data !== n.__lqData) return; detach(n); }));
      return els.length === 1 ? els[0] : els;
    };

    const on = (target, type, handler, opts) => {
      const h = inst.guard(handler, `on:${type}`);
      if (typeof target === 'string' && target !== 'window' && target !== 'document') {
        const sel = target;
        inst.use(sel, 'on');
        // "host >>> inner" selectors cross shadow roots: match the last part, then confirm against the full selector.
        const parts = sel.split('>>>').map((x) => x.trim()).filter(Boolean);
        const last = parts[parts.length - 1] || sel;
        const listener = (e) => {
          const path = e.composedPath ? e.composedPath() : [e.target];
          for (const n of path) {
            if (n && n.nodeType === 1 && n.matches && !isOwnWidget(n)) {
              try { if (n.matches(last) && (parts.length < 2 || queryAll(sel).includes(n))) { h(e, n); return; } } catch (_) { return; }
            }
            if (n === document) break;
          }
        };
        document.addEventListener(type, listener, opts ?? true);
        return inst.track(() => document.removeEventListener(type, listener, opts ?? true));
      }
      const t = target === 'window' ? window : target === 'document' ? document : target;
      if (!t) throw new Error('on(): missing target');
      const fn = t.nodeType === 1 && stillOwned(t, id) ? inst.ownOnly(t, h) : h;
      t.addEventListener(type, fn, opts);
      return inst.track(() => t.removeEventListener(type, fn, opts));
    };

    const keys = (combo, handler, { allowInInputs = false, preventDefault = true } = {}) => {
      const steps = parseCombo(combo);
      let idx = 0; let last = 0;
      const h = inst.guard(handler, `keys:${combo}`);
      const listener = (e) => {
        if (e.defaultPrevented && !allowInInputs) return;
        if (!allowInInputs && isTyping(e)) return;
        if (isOwnWidget(e.composedPath ? e.composedPath()[0] : e.target)) return;
        if (['shift', 'control', 'alt', 'meta'].includes((e.key || '').toLowerCase())) return;
        const now = Date.now();
        if (now - last > 1200) idx = 0;
        if (stepMatches(steps[idx], e)) {
          last = now; idx++;
          if (idx === steps.length) { idx = 0; if (preventDefault) e.preventDefault(); h(e); }
          else if (preventDefault && steps.length > 1) e.preventDefault();
        } else { idx = stepMatches(steps[0], e) ? 1 : 0; last = now; }
      };
      document.addEventListener('keydown', listener, true);
      return inst.track(() => document.removeEventListener('keydown', listener, true));
    };

    const tableApi = (target) => makeTable(inst, target, { watchFn: ctx.watch, inject, create });
    let storeObj;

    const ctx = {
      id,
      version: this.v.version,
      title: this.entry.title,
      user: rt.user,
      signal: this.abort.signal,
      get route() { return { path: location.pathname, search: location.search, hash: location.hash, url: location.href, query: Object.fromEntries(new URLSearchParams(location.search)) }; },
      $: (sel, root) => { if (!root) inst.use(sel, 'query'); return query(sel, root); },
      $$: (sel, root) => { if (!root) inst.use(sel, 'query'); return queryAll(sel, root); },
      byText: (text, opts) => byText(text, opts),
      ready: (sel, opts) => { inst.use(sel, 'query'); return waitFor(sel, opts); },
      selectorFor: (el) => stableSelector(el),
      watch: (sel, cb, opts = {}) => { inst.use(sel, 'watch'); return inst.track(watch(sel, inst.guard(cb, `watch:${sel}`, { own: false }), { ...opts, filter: opts.filter ? inst.guard(opts.filter, 'watch filter', { own: false }) : undefined, onError: (e) => inst.fail(e, `watch:${sel}`), owner: inst, onOverride: () => { if (inst.overridden.size < 20) inst.overridden.add(String(sel)); } })); },
      css: (text, opts) => inst.css(text, opts),
      inject, create, like,
      patch: patchEl,
      hide: (target) => {
        if (typeof target === 'string') { inst.use(target, 'hide'); return ctx.watch(target, (el) => hideEl(el)); }
        return inst.track(hideEl(target));
      },
      on, keys,
      interval: (fn, ms) => { const t = setInterval(inst.guard(fn, 'interval'), ms); return inst.track(() => clearInterval(t)); },
      // (forgotten once they have run, so a change that sets timers again and again holds no list of old ones)
      timeout: (fn, ms) => { const g = inst.guard(fn, 'timeout'); let stop = null; const t = setTimeout(() => { if (stop) stop(); g(); }, ms); stop = inst.track(() => clearTimeout(t)); return stop; },
      frame: (fn) => { const g = inst.guard(fn, 'frame'); let stop = null; const t = requestAnimationFrame((ts) => { if (stop) stop(); g(ts); }); stop = inst.track(() => cancelAnimationFrame(t)); return stop; },
      onRoute: (fn) => { const g = inst.guard(fn, 'onRoute'); inst.routeFns.add(g); return inst.track(() => inst.routeFns.delete(g)); },
      onCleanup: (fn) => inst.track(fn),
      navigate: (path) => rt.navigate(path),
      // presses one of the app's own buttons (keyboard shortcuts, "load more"): never a link or a form to another site
      click: (target) => {
        if (typeof target === 'string') inst.use(target, 'query');
        const el = resolve(target);
        if (!el || el.nodeType !== 1) throw new Error(`click(): no element for ${typeof target === 'string' ? `"${target}"` : 'target'}`);
        const why = leavesSite(el); if (why) inst.refuse(why);
        el.click();
      },
      // created on first use: a change whose code never touches ctx.store never loads (or even asks for) its store
      get store() { if (storeObj === undefined) storeObj = inst.trackAll(rt.storeFor(id), 'store'); return storeObj; },
      api: inst.trackAll(rt.apiFor(), 'api'),
      app: inst.trackAll(rt.appFor(), 'app'),
      server: { call: (name, input) => inst.trackPromise(rt.serverCall(id, name, input, inst.v.version), `server.call:${name}`) },
      // Data connectors the owner configured (same policy as server functions; previews never write).
      db: (name) => {
        const call = (op) => inst.trackPromise(rt.data(id, String(name), op, inst.v.version, !!inst.entry.preview), `db:${name}`);
        return {
          tables: () => call({ kind: 'tables' }).then((r) => r.tables),
          describe: (table) => call({ kind: 'describe', table }),
          select: (q) => call({ ...(q || {}), kind: 'select' }),
          sql: (text, params) => call({ kind: 'sql', sql: String(text), params: params || [] }),
          insert: (table, rows) => call({ kind: 'insert', table, rows: [].concat(rows) }),
          update: (table, where, patch) => call({ kind: 'update', table, where, patch }),
          delete: (table, where) => call({ kind: 'delete', table, where }),
        };
      },
      table: tableApi,
      download: (filename, content, type = 'text/plain') => {
        const blob = content instanceof Blob ? content : new Blob([content], { type });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; inst.mark(a);
        a.style.display = 'none'; document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); detach(a); }, 1000);
      },
      toast: (message, opts) => rt.emit('toast', { id, message: String(message), ...(opts || {}) }),
      notify: (message, opts) => rt.emit('toast', { id, message: String(message), ...(opts || {}) }),
      log: (...args) => rt.log(id, 'log', args),
      warn: (...args) => rt.log(id, 'warn', args),
      // numbers and dates in the page's language unless a locale is given
      parseNumber: (text, opts) => parseNumber(text, opts),
      format: {
        money: (n, currency = 'USD', locale) => new Intl.NumberFormat(intlLocale(locale), { style: 'currency', currency }).format(Number(n) || 0),
        number: (n, opts, locale) => new Intl.NumberFormat(intlLocale(locale), opts).format(Number(n) || 0),
        date: (d, opts = { dateStyle: 'medium' }, locale) => new Intl.DateTimeFormat(intlLocale(locale), opts).format(new Date(d)),
        relative: (d, locale) => { const s = (new Date(d) - Date.now()) / 1000; const f = new Intl.RelativeTimeFormat(intlLocale(locale), { numeric: 'auto' }); const a = Math.abs(s); return a < 60 ? f.format(Math.round(s), 'second') : a < 3600 ? f.format(Math.round(s / 60), 'minute') : a < 86400 ? f.format(Math.round(s / 3600), 'hour') : f.format(Math.round(s / 86400), 'day'); },
      },
      isVisible,
    };
    return ctx;
  }

  async start() {
    const v = this.v;
    try {
      if (v.css && String(v.css).trim()) this.css(v.css);
      if (this.cssOnly) { this.started = true; return; }
      if (v.js && String(v.js).trim()) {
        await this.rt.ready;
        if (this.disposed) return;
        // (the server's address for this very version: a preview or older version is only served at a signed one)
        const cu = this.entry.change && this.entry.change.codeUrl;
        const codeUrl = typeof cu === 'string' && cu.split('?')[0].endsWith(`/${encodeURIComponent(this.id)}/${encodeURIComponent(v.version)}.mjs`) ? cu : null;
        const fn = await compile(v.js, this.id, v.version, codeUrl);
        if (this.disposed) return;
        const ctx = this.buildCtx();
        this.ctx = ctx;
        ownCode(this.id, true);
        let pending;
        try { pending = fn(ctx, ...this.timerArgs()); } finally { ownCode(this.id, false); }
        const ret = await pending;
        if (typeof ret === 'function') this.track(ret);
      }
      this.started = true;
    } catch (e) {
      if (e && e.environment) this.started = true; // the page refused it: reported as environment, never a crash
      this.fail(e, 'start');
      throw e;
    }
  }

  routeChanged() { for (const fn of this.routeFns) fn(this.ctx && this.ctx.route); this.ensureStyles(); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { this.abort.abort(); } catch (_) {}
    const list = [...this.disposers].reverse(); this.disposers.clear();
    for (const d of list) { try { d(); } catch (_) {} }
    // belt and braces: remove anything still marked with this change's id
    for (const el of queryAll(`>>> [${OWN_ATTR}="${cssId(this.id)}"]`)) detach(el);
  }
}

function cssId(id) { return String(id).replace(/"/g, '\\"'); }
function isOwnWidget(n) { return n && n.nodeType === 1 && !!n.closest?.('[data-liquid-ui]'); }

// ---------- table helper ----------
function makeTable(inst, target, { inject, create }) {
  const tableSel = typeof target === 'string' ? target : stableSelector(target);
  inst.use(tableSel, 'table');
  const el = () => query(tableSel);
  const ownFree = (cells) => cells.filter((c) => !c.hasAttribute(OWN_ATTR));
  const headerCells = () => {
    const t = el(); if (!t) return [];
    const row = t.querySelector('thead tr') || t.querySelector('tr');
    return row ? ownFree(toArray(row.children)) : [];
  };
  const headers = () => headerCells().map((c) => c.textContent.replace(/\s+/g, ' ').trim());
  const colIndex = (col) => {
    if (typeof col === 'number') return col;
    const hs = headers().map((h) => h.toLowerCase());
    const want = String(col).toLowerCase();
    let i = hs.indexOf(want);
    if (i < 0) i = hs.findIndex((h) => h.includes(want));
    return i;
  };
  const bodyRowSel = `${tableSel} tbody tr`;
  const rowObj = (tr) => {
    const cells = ownFree(toArray(tr.children));
    return {
      el: tr, cells,
      text: (col) => { const i = colIndex(col); return i >= 0 && cells[i] ? cells[i].textContent.replace(/\s+/g, ' ').trim() : ''; },
      number: (col) => parseNumber(rowObj(tr).text(col)),
      cell: (col) => { const i = colIndex(col); return i >= 0 ? cells[i] : null; },
    };
  };
  const rows = () => queryAll(bodyRowSel).filter((tr) => !tr.hasAttribute(OWN_ATTR)).map(rowObj);
  const api = {
    get el() { return el(); },
    selector: tableSel,
    headers,
    columnIndex: colIndex,
    rows,
    onRows: (fn, opts = {}) => inst.track(watch(bodyRowSel, inst.guard((tr) => fn(rowObj(tr)), 'table.onRows', { own: false }), { track: 'text', onError: (e) => inst.fail(e, 'table.onRows'), ...opts, owner: inst })),
    addColumn: (header, render, { after, before, align, className } = {}) => {
      if (className) inst.madeWord(className);
      const anchorIndex = () => {
        const n = headers().length;
        if (after != null) { const i = colIndex(after); return i < 0 ? n - 1 : i; }
        if (before != null) { const i = colIndex(before); return i < 0 ? n - 1 : i - 1; }
        return n - 1;
      };
      // idx is the cell to go after; -1 means before the first cell (before: 0)
      const place = (row, cell, idx) => {
        const own = ownFree(toArray(row.children));
        if (idx < 0 && own[0]) { own[0].before(cell); return; }
        const ref = own[idx];
        if (ref) ref.after(cell); else row.appendChild(cell);
      };
      const stopHead = watch(`${tableSel} thead tr`, (tr) => {
        const like = ownFree(toArray(tr.children))[Math.max(0, anchorIndex())];
        const th = like ? like.cloneNode(false) : document.createElement('th');
        th.removeAttribute('id'); inst.mark(th); th.textContent = header;
        if (align) th.style.textAlign = align;
        if (className) th.classList.add(className);
        place(tr, th, anchorIndex());
        return () => { if (stillOwned(th, inst.id)) detach(th); };
      }, { onError: (e) => inst.fail(e, 'table.addColumn'), owner: inst });
      const stopBody = watch(bodyRowSel, inst.guard((tr) => {
        if (tr.hasAttribute(OWN_ATTR)) return undefined;
        const ownCells = ownFree(toArray(tr.children));
        if (ownCells.length === 1 && Number(ownCells[0].getAttribute('colspan') || 1) > 1) { // "no results" style rows
          ownCells[0].setAttribute('colspan', String(Number(ownCells[0].getAttribute('colspan')) + 1));
          return () => ownCells[0].setAttribute('colspan', String(Number(ownCells[0].getAttribute('colspan')) - 1));
        }
        const like = ownCells[Math.max(0, anchorIndex())];
        const td = like ? like.cloneNode(false) : document.createElement('td');
        td.removeAttribute('id'); inst.mark(td);
        if (align) td.style.textAlign = align;
        if (className) td.classList.add(className);
        const out = render(rowObj(tr));
        if (out instanceof Node) { const dropped = []; const n = cleanNode(out, dropped); inst.dropped(dropped); if (n) td.appendChild(n); } else td.textContent = out == null ? '' : String(out);
        place(tr, td, anchorIndex());
        return () => { if (stillOwned(td, inst.id)) detach(td); };
      }, 'table.addColumn', { own: false }), { track: 'text', onError: (e) => inst.fail(e, 'table.addColumn'), owner: inst });
      return inst.track(() => { stopHead(); stopBody(); });
    },
    toCSV: ({ includeAdded = true } = {}) => {
      const t = el(); if (!t) return '';
      // A cell starting with = + - @ (or a tab/CR) would run as a formula when the file is opened in a spreadsheet: it
      // gets a leading apostrophe. Plain negative numbers stay numbers.
      const esc = (s) => { let v = String(s).replace(/\s+/g, ' ').trim(); if (/^[=+\-@\t\r]/.test(v) && !/^-?\d[\d.,\s]*$/.test(v)) v = `'${v}`; return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
      const pick = (tr) => toArray(tr.children).filter((c) => includeAdded || !c.hasAttribute(OWN_ATTR)).filter((c) => isVisible(c) || c.tagName === 'TH').map((c) => esc(c.textContent));
      const lines = [];
      const head = t.querySelector('thead tr'); if (head) lines.push(pick(head).join(','));
      for (const tr of t.querySelectorAll('tbody tr')) if (isVisible(tr)) lines.push(pick(tr).join(','));
      return lines.join('\n');
    },
  };
  return api;
}

// ---------- checks ----------
function evalCheckOnce(check, ctx) {
  const sel = check.selector;
  const els = sel ? queryAll(sel) : [];
  switch (check.type) {
    case 'exists': return { pass: els.length > 0, detail: `${els.length} found` };
    case 'absent': return { pass: els.length === 0 || els.every((e) => !isVisible(e)), detail: `${els.filter(isVisible).length} visible` };
    case 'count': {
      const n = els.length; let pass = true;
      if (check.min != null) pass = pass && n >= check.min;
      if (check.max != null) pass = pass && n <= check.max;
      if (check.equals != null) pass = pass && n === check.equals;
      return { pass, detail: `${n} found` };
    }
    case 'text': {
      const texts = els.map((e) => visibleText(e).replace(/\s+/g, ' ').trim());
      const ok = (t) => (check.equals != null ? t === String(check.equals) : check.matches ? new RegExp(check.matches, 'i').test(t) : t.toLowerCase().includes(String(check.contains ?? '').toLowerCase()));
      return { pass: texts.some(ok), detail: texts.length ? `text: "${cut(texts[0], 80)}"` : 'no element' };
    }
    case 'visible': return { pass: els.some(isVisible), detail: `${els.filter(isVisible).length}/${els.length} visible` };
    case 'hidden': return { pass: els.length > 0 && els.every((e) => !isVisible(e)), detail: `${els.filter(isVisible).length}/${els.length} visible` };
    case 'style': {
      const vals = els.map((e) => getComputedStyle(e).getPropertyValue(check.property).trim());
      const ok = (v) => (check.equals != null ? v === String(check.equals) : v.includes(String(check.contains ?? '')));
      return { pass: vals.length > 0 && vals.some(ok), detail: vals.length ? `${check.property}: ${vals[0]}` : 'no element' };
    }
    case 'attr': {
      const vals = els.map((e) => e.getAttribute(check.name));
      const ok = (v) => v != null && (check.equals == null || v === String(check.equals));
      return { pass: vals.some(ok), detail: vals.length ? `${check.name}=${vals[0]}` : 'no element' };
    }
    case 'js': {
      // Known to be blocked here (the change itself had to load as a module): skip without trying.
      if (currentStrategy() !== 'function') return { skip: true, pass: false, detail: 'js checks cannot run on this page (its Content-Security-Policy forbids eval)' };
      let f;
      // eslint-disable-next-line no-new-func
      try { f = new Function('ctx', '$', '$$', `"use strict"; return (${check.code});`); } catch (e) {
        // A page whose Content-Security-Policy forbids eval can't run js checks; that is not the change's fault.
        if (e instanceof EvalError || /unsafe-eval|Trusted/i.test(String(e.message))) return { skip: true, pass: false, detail: 'js checks cannot run on this page (its Content-Security-Policy forbids eval)' };
        throw e;
      }
      const r = f(ctx, (s) => query(s), (s) => queryAll(s));
      return { pass: !!r, detail: `returned ${cut(String(stringify(r)), 60)}` };
    }
    default: return { pass: false, detail: `unknown check type "${check.type}"` };
  }
}

export async function runChecks(checks = [], { timeout = 4000, ctx = {} } = {}) {
  const results = [];
  const deadline = Date.now() + timeout;
  for (const check of checks) {
    if (check.route && !matchRoute([check.route], location)) { results.push({ ...check, status: 'skipped', detail: 'different page' }); continue; }
    let last = { pass: false, detail: '' };
    do {
      try { last = evalCheckOnce(check, ctx); } catch (e) { last = { pass: false, detail: `error: ${e.message}` }; }
      if (last.pass || last.skip) break;
      await new Promise((r) => setTimeout(r, 150));
    } while (Date.now() < deadline);
    results.push({ ...check, status: last.skip ? 'skipped' : last.pass ? 'pass' : 'fail', detail: last.detail });
  }
  return results;
}

// Finds every item ({ selector, text? }) that is on the page now, then looks again for the missing ones until all
// are found or the time is up: one poll for everything (dozens of changes' anchors), not a watcher each.
async function findAll(items, timeout) {
  const test = () => {
    let left = 0;
    for (const it of items) {
      if (it.found || it.invalid) continue;
      try { const els = queryAll(it.selector); it.found = it.text ? els.some((e) => (e.textContent || '').toLowerCase().includes(it.text)) : it.pageOnly ? els.some((e) => !isOwn(e)) : els.length > 0; } catch (_) { it.invalid = true; }
      if (!it.found && !it.invalid) left++;
    }
    return left;
  };
  // the rest are looked for again whenever the page changes (at most twice a second): no clock while nothing happens
  if (!test() || !(timeout > 0)) return items;
  startWatching();
  await new Promise((resolve) => {
    let off = null; let timer = null;
    const done = () => { clearTimeout(timer); if (off) off(); resolve(); };
    timer = setTimeout(done, timeout);
    off = onPageChange(() => { if (!test()) done(); });
  });
  return items;
}

export async function checkAnchors(anchors = [], { timeout = 6000 } = {}) {
  const relevant = anchors.filter((a) => !a.route || matchRoute([a.route], location));
  const items = relevant.map((a) => ({ selector: a.selector, text: a.text ? String(a.text).toLowerCase() : null }));
  await findAll(items, timeout);
  return relevant.map((a, i) => ({ ...a, found: !!items[i].found }));
}

// ---------- what held on this page before ----------
// For the health check: per change version, page and layout (phone, tablet, desktop), how many page views in a row
// each selector the change relies on (and each anchor and check) was found / passed as the page settled. One that
// held at least twice and is gone now means the change no longer fits; one that only shows up sometimes (after a
// click, for some data) never counts. What held on a desktop says nothing about a phone: apps render other things
// there (a bottom bar instead of a sidebar), so each layout counts on its own, from zero.
const ESTABLISHED = 2;
const routeKey = (path) => String(path || '/').replace(/\/(\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27,})(?=\/|$)/gi, '/:id');
const memKey = (layout, path) => `${layout}|${routeKey(path)}`;
const seenKey = (id) => `liquid:seen:${id}`;
function loadSeen(id, version) {
  try {
    const j = JSON.parse(localStorage.getItem(seenKey(id)) || 'null');
    if (j && j.v === version && j.p) { for (const k of Object.keys(j.p)) if (!k.includes('|')) delete j.p[k]; return j; } // (pages counted before layouts were)
  } catch (_) {}
  return { v: version, p: {} };
}
// At most 12 page+layout entries per change (the least recently checked go), each holding at most 80 keys per kind.
function saveSeen(id, data) {
  const paths = Object.keys(data.p);
  if (paths.length > 12) for (const p of paths.sort((a, b) => (data.p[a].at || 0) - (data.p[b].at || 0)).slice(0, paths.length - 12)) delete data.p[p];
  try { localStorage.setItem(seenKey(id), JSON.stringify(data)); } catch (_) {}
}
const anchorKey = (a) => `${a.selector}|${a.text || ''}`;
// Count one page view: found -> one more in a row; missing -> reported while it was established (three views at most).
function observe(map, key, found) {
  const st = map[key] || { h: 0, m: 0 };
  let gone = false;
  if (found) { st.h = Math.min(st.h + 1, 9); st.m = 0; } else if (st.h >= ESTABLISHED) { gone = true; if (++st.m >= 3) { st.h = 0; st.m = 0; } } else st.h = 0;
  map[key] = st;
  const keys = Object.keys(map); if (keys.length > 80) delete map[keys[0]];
  return gone;
}
// Checks worth repeating on every page view: cheap and not about data that changes (exact counts, texts, js).
const healthCheck = (k) => ['exists', 'visible', 'hidden', 'style', 'attr'].includes(k.type) || (k.type === 'count' && k.min != null && k.max == null && k.equals == null);
// Attributes that name what an element is (not a state it is in).
const STRUCTURAL_ATTRS = /^(id|name|role|type|href|for|lang|data-testid|data-test|data-test-id|data-cy|data-qa)$/i;
// A selector whose matches depend on the app's state or data: it uses a hand-written class (".overdue", ".active",
// ".promo": the app adds and removes those) or a state attribute ([aria-selected], [open], [data-state]). Generated
// class names (renamed by the next build), ids, tags and structural attributes are what a page keeps.
function stateProne(sel) {
  if (selectorTokens(sel).classes.some((c) => !isUnstableClass(c))) return true;
  for (const m of String(sel).matchAll(/\[\s*([\w-]+)/g)) if (!STRUCTURAL_ATTRS.test(m[1])) return true;
  return false;
}
const checkKey = (k, i) => `${i}:${k.type}:${k.selector || ''}:${k.property || k.name || ''}`;
const KIND = { css: 'a CSS rule of the change', watch: 'watched by the change', hide: 'hidden by the change', query: 'looked up by the change', on: 'listened to by the change', table: 'the table the change works on', inject: 'where the change adds content' };
const brokenStatus = (c) => !!c && (c.status === 'broken' || c.status === 'needs-attention');

// ---------- the runtime ----------
export class Runtime {
  // csp: 'strict' (the page says eval is refused: no probe, modules straight away); trustedTypes: the policy name the
  // page allows (no plain-string attempt first). Both come from the script tag (data-csp, data-trusted-types).
  constructor({ user, emit, store, api, app, serverCall, data, log, ready, navigate, csp = null, trustedTypes = null }) {
    if (csp) setCspMode(csp);
    if (trustedTypes) setTrustedTypesPolicyName(trustedTypes, { declared: true });
    this.user = user || null;
    this.emit = emit || (() => {});
    this._store = store; this._api = api; this._app = app; this._serverCall = serverCall; this._data = data; this._log = log; this.navigateImpl = navigate;
    this.ready = ready || Promise.resolve();
    this.entries = new Map();   // id -> { id, title, change, version, enabled, state, inst, errors, preview, prev }
    this.paused = false;
    this.lastPath = null;
    this.healthDue = new Set(); this.healthDone = new Set(); this.healthTimer = null;
    // (copies of a running change's output outside a history restore are its own doing, see dom.js)
    setOwnerRunning((cid) => { const e = this.entries.get(cid); return !!(e && e.inst); });
    // Changes' styles are put back when the app drops them (replacing <head> or <html>): checked after the page changes
    // (at most twice a second), never on a timer while nothing happens (an assigned adoptedStyleSheets keeps them anyway).
    this.offPageChange = onPageChange(() => { for (const e of this.entries.values()) if (e.inst) e.inst.ensureStyles(); });
    // A window resized or a device rotated into another layout (phone / tablet / desktop): once it settles, the
    // running changes are checked for that layout. Resizes within a layout (a phone's address bar, the keyboard) cost
    // nothing beyond one timer.
    this.layout = layoutClass().layout;
    this.onResize = () => { clearTimeout(this.resizeTimer); this.resizeTimer = setTimeout(() => this.layoutChanged(), 600); };
    try { addEventListener('resize', this.onResize); addEventListener('orientationchange', this.onResize); } catch (_) {}
  }

  layoutChanged() {
    const now = layoutClass().layout;
    if (now === this.layout) return;
    this.layout = now;
    for (const e of this.entries.values()) if (e.inst && (e.state === 'active' || e.state === 'held') && !e.preview) this.scheduleHealth(e);
  }

  storeFor(id) { return this._store ? this._store(id) : null; }
  apiFor() { return this._api; }
  appFor() { return this._app; }
  serverCall(id, name, input, version) { return this._serverCall(id, name, input, version); }
  data(id, name, op, version, preview) { if (!this._data) return Promise.reject(new Error('data connectors are not available')); return this._data(id, name, op, version, preview); }
  log(id, level, args) { this._log && this._log(id, level, args); }
  navigate(path) { return this.navigateImpl(path); }

  list() {
    return [...this.entries.values()].map((e) => ({ id: e.id, title: e.title, enabled: e.enabled, state: e.state, version: e.version && e.version.version, errors: e.errors.slice(-5), preview: !!e.preview, scope: e.change.scope }));
  }

  // What the runtime holds right now (tests and diagnostics): undo functions per running change, watched elements.
  stats() {
    const changes = {};
    for (const e of this.entries.values()) if (e.inst) changes[e.id] = { disposers: e.inst.disposers.size, uses: e.inst.uses.size };
    return { changes, ...watchStats() };
  }

  // Reconcile with the server's list: [{ id, title, scope, enabled, status, version: {version, css, js, routes, anchors, checks} }]
  async setChanges(list) {
    const seen = new Set();
    for (const c of list || []) {
      seen.add(c.id);
      const cur = this.entries.get(c.id);
      if (cur && cur.preview) continue; // never clobber an in-flight preview
      // the server can briefly lag behind a version this page just accepted: never roll back to it
      if (cur && cur.keptVersion && c.version && c.version.version < cur.keptVersion && Date.now() - cur.keptAt < 60000) continue;
      if (!cur) {
        this.entries.set(c.id, { id: c.id, title: c.title, change: c, version: c.version, enabled: c.enabled !== false, state: 'idle', inst: null, errors: [], preview: false });
      } else {
        const versionChanged = !cur.version || !c.version || cur.version.version !== c.version.version;
        cur.change = c; cur.title = c.title;
        if (versionChanged) { this.stop(cur); cur.version = c.version; cur.errors = []; if (cur.state === 'crashed') cur.state = 'idle'; }
        else if (cur.state === 'held' && !brokenStatus(c)) this.stop(cur); // repaired, or seen working elsewhere: run it all again
        if (cur.enabled !== (c.enabled !== false)) { cur.enabled = c.enabled !== false; if (!cur.enabled) this.stop(cur); }
      }
    }
    for (const [id, e] of this.entries) if (!seen.has(id) && !e.preview) { this.stop(e); this.entries.delete(id); }
    await this.sync();
  }

  stop(entry) {
    if (entry.inst) { entry.inst.dispose(); entry.inst = null; }
    if (entry.state !== 'crashed') entry.state = 'idle';
  }

  crash(entry, err) {
    if (entry.state === 'crashed') return;
    if (entry.inst) { entry.inst.dispose(); entry.inst = null; }
    entry.state = 'crashed';
    this.emit('change-crashed', { id: entry.id, title: entry.title, error: err, version: entry.version && entry.version.version, preview: entry.preview });
    this.emit('changed', this.list());
  }

  shouldRun(entry) {
    if (this.paused && !entry.preview) return false;
    if (!entry.enabled && !entry.preview) return false;
    if (entry.state === 'crashed') return false;
    if (entry.change.hidden) return false;
    return matchRoute(entry.version && entry.version.routes, location);
  }

  // Apply/dispose everything according to the current route. Called on boot and every navigation.
  async sync() {
    const routeChanged = this.lastPath !== location.pathname + location.search + location.hash;
    const pathChanged = this.lastPathname !== undefined && this.lastPathname !== location.pathname;
    this.lastPath = location.pathname + location.search + location.hash;
    this.lastPathname = location.pathname;
    const jobs = [];
    for (const e of this.entries.values()) {
      const run = this.shouldRun(e);
      if (run && !e.inst) jobs.push(this.start(e));
      else if (!run && e.inst) this.stop(e);
      else if (run && e.inst && routeChanged && e.state === 'held') { this.stop(e); jobs.push(this.start(e)); } // fits this page?
      else if (run && e.inst && routeChanged) {
        e.inst.routeChanged();
        // a client-side navigation to another page: check the change fits that one too (once per page and version)
        if (pathChanged && e.state === 'active' && !e.preview) this.scheduleHealth(e);
      }
    }
    await Promise.allSettled(jobs);
    this.emit('changed', this.list());
  }

  async start(e) {
    if (!e.version) return;
    const inst = new Instance(this, e, e.version);
    e.inst = inst; e.state = 'active';
    // The server says this change no longer fits the app, and its code picks elements by position or by their
    // words: on a page where what it relies on is missing, it would act on the wrong elements. Its JS waits until
    // this page shows its anchors (its CSS still applies).
    if (!e.preview && brokenStatus(e.change) && POSITIONAL.test(String(e.version.js || '')) && !(await this.fitsHere(e))) {
      if (e.inst !== inst) return;
      inst.cssOnly = true; e.state = 'held';
      this.awaitFit(e, inst);
    }
    try { await inst.start(); } catch (err) {
      // A transient failure (offline, no session yet) parks the change; it restarts when the connection is back.
      if (err && err.transient && e.inst === inst) { inst.dispose(); e.inst = null; e.state = 'waiting'; this.emit('changed', this.list()); return; }
    }
    // (a held change reports too: the server learns it still doesn't fit here)
    if (e.inst === inst && (e.state === 'active' || e.state === 'held') && !e.preview) this.scheduleHealth(e);
  }

  // A held change keeps looking for its anchors (data that arrives late, a dialog the person opens) and runs in full
  // once they are all on the page: it looks again whenever the page changes (at most twice a second), never on a timer.
  awaitFit(e, inst) {
    let busy = false;
    const check = async () => {
      if (busy || e.inst !== inst || e.state !== 'held' || inst.disposed) return;
      busy = true;
      try {
        if (await this.fitsHere(e, 0)) {
          if (e.inst !== inst || e.state !== 'held') return;
          this.healthDone.delete(this.healthKey(e, location.pathname, layoutClass().layout)); // and says so in its next report
          this.stop(e); await this.sync();
        }
      } finally { busy = false; }
    };
    inst.track(onPageChange(check));
    const first = setTimeout(check, 500); // (what arrived while it was deciding to hold)
    inst.track(() => clearTimeout(first));
  }

  // Whether a change the server marked broken finds everything it relies on here (explicit anchors, and selectors
  // that held on this page before).
  async fitsHere(e, timeout = 3000) {
    const anchors = (e.version.anchors || []).filter((a) => !a.route || matchRoute([a.route], location)).map((a) => ({ selector: a.selector, text: a.text ? String(a.text).toLowerCase() : null }));
    const here = (loadSeen(e.id, String(e.version.version)).p[memKey(layoutClass().layout, location.pathname)] || {}).s || {};
    const known = Object.keys(here).filter((k) => here[k].h >= ESTABLISHED).map((selector) => ({ selector }));
    const items = anchors.concat(known);
    if (!items.length) return false;
    await findAll(items, timeout);
    return items.every((x) => x.found || x.invalid);
  }

  // Health: once per change version and page (after it starts, and after client-side navigations), all due changes
  // together, 400 ms after the last of them started.
  healthKey(e, path, layout) { return `${e.id}:${e.version.version}:${path}:${layout}`; }
  scheduleHealth(e) {
    if (!e.version || /:early$/.test(String(e.version.version))) return; // a cached copy's CSS, replaced in a moment
    const key = this.healthKey(e, location.pathname, layoutClass().layout);
    if (this.healthDone.has(key)) return;
    if (this.healthDone.size > 500) this.healthDone.clear();
    this.healthDone.add(key);
    this.healthDue.add(e);
    clearTimeout(this.healthTimer);
    this.healthTimer = setTimeout(() => { this.runHealth().catch(() => {}); }, 400);
  }

  // What a change relies on here: its anchors, the selectors it uses (in its CSS and code), and its cheap checks.
  // Selectors and checks only count once they held on this page in earlier views (see observe).
  healthPlan(e, mem, route) {
    const v = e.version; const inst = e.inst;
    const anchors = (v.anchors || []).filter((a) => !a.route || matchRoute([a.route], location)).map((a) => ({ a, selector: a.selector, text: a.text ? String(a.text).toLowerCase() : null }));
    const explicit = new Set(anchors.map((x) => x.selector));
    const here = (mem.p[route] ||= {}); here.s ||= {}; here.c ||= {}; here.a ||= {};
    const sels = new Map(inst.uses);
    for (const k of Object.keys(here.s)) if (here.s[k].h >= ESTABLISHED && !sels.has(k)) sels.set(k, 'query');
    // only what the page itself must keep showing: not the change's own output, not data-dependent states
    const implicit = [];
    for (const [selector, kind] of sels) if (!explicit.has(selector) && !inst.selfMade(selector) && !stateProne(selector)) implicit.push({ selector, kind, pageOnly: true });
    // (a held change's code never ran: its checks say nothing)
    const checks = e.state === 'held' ? [] : (v.checks || []).map((k, i) => ({ k, key: checkKey(k, i) })).filter(({ k }) => healthCheck(k) && (!k.route || matchRoute([k.route], location))
      // whether elements exist is the anchors' question, and for the change's own output it depends on the data
      && (k.type === 'style' || k.type === 'attr' || (!inst.selfMade(k.selector || '') && !stateProne(k.selector || ''))));
    return { anchors, implicit, checks, here };
  }

  async runHealth() {
    const due = [...this.healthDue]; this.healthDue.clear();
    const path = location.pathname; const lay = layoutClass(); const route = memKey(lay.layout, path);
    const jobs = [];
    for (const e of due) {
      if (!e.inst || (e.state !== 'active' && e.state !== 'held') || e.preview) continue;
      const mem = loadSeen(e.id, String(e.version.version));
      jobs.push({ e, inst: e.inst, mem, ...this.healthPlan(e, mem, route) });
    }
    if (!jobs.length) return;
    await findAll(jobs.flatMap((j) => [...j.anchors, ...j.implicit]), 6000);
    // checks that passed here before get a moment more if they fail (late data, transitions)
    // a style or attr check with nothing to look at is not applicable (absence is for anchors to notice)
    const evalChecks = () => { for (const j of jobs) for (const c of j.checks) if (!c.pass && !c.na) { try { if ((c.k.type === 'style' || c.k.type === 'attr') && !queryAll(c.k.selector).length) c.na = true; else c.pass = !!evalCheckOnce(c.k, {}).pass; } catch (_) { c.pass = false; } } };
    evalChecks();
    for (let t = 0; t < 10 && jobs.some((j) => j.checks.some((c) => !c.pass && !c.na && (j.here.c[c.key] || {}).h >= ESTABLISHED)); t++) { await new Promise((r) => setTimeout(r, 200)); evalChecks(); }
    // moved on before the page settled (another page, or the screen turned into another layout): nothing to conclude;
    // that page and layout are checked next time, the new layout once the resize settles
    if (location.pathname !== path || layoutClass().layout !== lay.layout) { for (const j of jobs) this.healthDone.delete(this.healthKey(j.e, path, lay.layout)); return; }
    for (const j of jobs) {
      const { e } = j;
      if (e.inst !== j.inst || (e.state !== 'active' && e.state !== 'held')) continue;
      // explicit anchors count too, per layout: `established` says a missing one was there in earlier views of this
      // layout (the page changed), not only at another layout (a variant the server sorts out)
      const missing = [];
      for (const x of j.anchors) { if (x.invalid) continue; const gone = observe(j.here.a, anchorKey(x.a), x.found); if (!x.found) missing.push({ ...x.a, established: gone }); }
      const gone = j.implicit.filter((x) => !x.invalid && observe(j.here.s, x.selector, x.found));
      const failed = j.checks.filter((c) => !c.na && observe(j.here.c, c.key, c.pass));
      j.here.at = Date.now();
      saveSeen(e.id, j.mem);
      const established = j.implicit.filter((x) => (j.here.s[x.selector] || {}).h >= ESTABLISHED || gone.includes(x));
      const out = {
        id: e.id, version: e.version.version, url: location.href, route: path,
        status: missing.length || gone.length || failed.length ? 'broken' : 'ok',
        missing: missing.concat(gone.map((x) => ({ selector: x.selector, implicit: true, kind: x.kind, description: KIND[x.kind] || 'used by the change' }))),
        errors: e.errors.filter((x) => !x.environment).slice(-3),
        language: pageLang(),
        layout: lay.layout, pointer: lay.pointer,
      };
      // the page's setup refused something (Trusted Types, CSP): informational, not the change's fault
      if (j.inst.environment.length) out.environment = j.inst.environment.slice(0, 5);
      // something outside (an A/B tool, page translation, the app itself) keeps rewriting what the change wrote
      if (j.inst.overridden.size) { out.overridden = true; out.overriddenSelectors = [...j.inst.overridden].slice(0, 10); }
      if (failed.length) out.failedChecks = failed.map(({ k }) => ({ type: k.type, selector: k.selector, property: k.property, name: k.name, equals: k.equals, contains: k.contains, min: k.min, description: k.description }));
      // nothing its code relies on is left: the change does nothing on this page any more (CSS rules alone never say
      // so: a rule for a state the page is not in right now is not dead)
      const goneJs = gone.filter((x) => x.kind !== 'css'); const estJs = established.filter((x) => x.kind !== 'css');
      if (goneJs.length && goneJs.length === estJs.length && missing.length === j.anchors.length) out.dead = true;
      this.emit('health', out);
    }
  }

  // Restart changes parked by a transient failure.
  retryWaiting() {
    let any = false;
    for (const e of this.entries.values()) if (e.state === 'waiting' && !e.inst) { e.state = 'idle'; any = true; }
    if (any) return this.sync();
    return Promise.resolve();
  }

  // Pausing takes changes off the page at once (synchronously), so a copy taken right after (Turbo's page cache)
  // holds none of them.
  // Take every change (previews too) off the page right now; whatever should run comes back on the next sync.
  stripNow() { for (const e of this.entries.values()) if (e.inst) this.stop(e); }

  setPaused(p) {
    this.paused = !!p;
    if (this.paused) for (const e of this.entries.values()) if (e.inst && !this.shouldRun(e)) this.stop(e);
    return this.sync();
  }

  setEnabled(id, enabled) {
    const e = this.entries.get(id); if (!e) return;
    e.enabled = enabled;
    if (enabled && e.state === 'crashed') { e.state = 'idle'; e.errors = []; }
    return this.sync();
  }

  // Preview a proposal (new change or a new version of an existing one) and verify it in this page.
  async preview(proposal, { settle = 6000, checkTimeout = 4000 } = {}) {
    const id = proposal.id;
    const existing = this.entries.get(id);
    const prev = existing ? { version: existing.version, enabled: existing.enabled, preview: existing.preview, prevSnapshot: existing.prev } : null;
    if (existing) this.stop(existing);
    const entry = existing || { id, errors: [], change: {} };
    const keepPrev = existing ? (existing.preview ? existing.prev : prev) : null; // the last kept version, for discard
    Object.assign(entry, { id, title: proposal.title, change: { ...(entry.change || {}), ...proposal, scope: proposal.scope || (entry.change && entry.change.scope) || 'user' }, version: proposal.version, enabled: true, state: 'idle', inst: null, errors: [], preview: true });
    entry.prev = keepPrev;
    this.entries.set(id, entry);
    const t0 = performance.now();
    const lay = layoutClass();
    // the layout it was tested at (the server remembers the one a version was built at)
    const report = { ok: false, route: location.pathname, applyMs: 0, anchors: [], checks: [], errors: [], layout: lay.layout, pointer: lay.pointer };
    if (!matchRoute(proposal.version.routes, location)) {
      report.offPage = true;
      report.errors.push({ message: `The person is on ${location.pathname}, which this change does not run on (${stringify(proposal.version.routes)}), so it could not be tested here.`, where: 'routes' });
      this.emit('changed', this.list());
      return report;
    }
    await this.start(entry);
    report.applyMs = Math.round(performance.now() - t0);
    if (entry.state === 'crashed' || !entry.inst) {
      report.errors = entry.errors.slice(-5);
      this.emit('changed', this.list());
      return report;
    }
    const anchors = await checkAnchors(proposal.version.anchors || [], { timeout: settle });
    report.anchors = anchors.map((a) => ({ selector: a.selector, text: a.text, found: a.found, description: a.description }));
    report.checks = await runChecks(proposal.version.checks || [], { timeout: checkTimeout, ctx: entry.inst && entry.inst.ctx });
    await new Promise((r) => setTimeout(r, 500)); // let late errors surface
    report.errors = entry.errors.slice(-5);
    if (entry.inst && entry.inst.environment.length) report.environment = entry.inst.environment.slice(0, 5);
    report.crashed = entry.state === 'crashed';
    report.ok = !report.crashed && report.errors.length === 0 && anchors.every((a) => a.found) && report.checks.every((c) => c.status !== 'fail');
    // What the change relied on, and found, on this page: the first time each counts as holding here (the health
    // check of later page views builds on it). The server may keep the list with the version.
    if (entry.inst && !report.crashed) {
      const items = [...entry.inst.uses].map(([selector, kind]) => ({ selector, kind }));
      await findAll(items, 0);
      report.selectors = items.filter((x) => x.found).map((x) => ({ selector: x.selector, kind: x.kind }));
      // (a screen turned into another layout during the test: what was seen belongs to neither)
      if (layoutClass().layout !== lay.layout) report.layoutChanged = true;
      else if (report.ok) {
        const mem = loadSeen(id, String(proposal.version.version)); const here = (mem.p[memKey(lay.layout, location.pathname)] ||= {}); here.s ||= {}; here.c ||= {}; here.a ||= {};
        for (const a of anchors) if (a.found) observe(here.a, anchorKey(a), true);
        for (const x of items) if (x.found && !x.invalid) observe(here.s, x.selector, true);
        report.checks.forEach((c, i) => { if (c.status === 'pass' && healthCheck(c)) observe(here.c, checkKey(c, i), true); });
        here.at = Date.now(); saveSeen(id, mem);
      }
    }
    this.emit('changed', this.list());
    return report;
  }

  // Keep a previewed change (it becomes a normal, enabled change).
  keep(id) {
    const e = this.entries.get(id); if (!e) return;
    e.preview = false; e.prev = null; e.enabled = true;
    if (e.version) { e.keptVersion = e.version.version; e.keptAt = Date.now(); }
    this.emit('changed', this.list());
  }

  // Undo a preview: dispose it and bring back the previous version if there was one.
  async discard(id) {
    const e = this.entries.get(id); if (!e) return;
    this.stop(e);
    if (e.prev && e.prev.version) {
      Object.assign(e, { version: e.prev.version, enabled: e.prev.enabled, preview: false, prev: null, state: 'idle', errors: [] });
    } else this.entries.delete(id);
    await this.sync();
  }

  remove(id) { const e = this.entries.get(id); if (e) { this.stop(e); this.entries.delete(id); } this.emit('changed', this.list()); }

  destroy() {
    if (this.offPageChange) this.offPageChange(); clearTimeout(this.healthTimer); clearTimeout(this.resizeTimer);
    try { removeEventListener('resize', this.onResize); removeEventListener('orientationchange', this.onResize); } catch (_) {}
    for (const e of this.entries.values()) this.stop(e);
    this.entries.clear();
    stopWatching(); // the observer, watchers and Liquid's wrappers go with it
  }
}

export { isOwn, cssSelectors };
