// The change runtime: applies each person's changes with reversible primitives, isolates errors,
// re-applies across re-renders and route changes, checks health, and previews/verifies proposals.
import { stringify } from './json.js';
import { queryAll, query, watch, waitFor, byText, OWN_ATTR, isVisible, stableSelector, isOwn, addStyles, setHTML, frameworkOwned, visibleText, registerNode, registerEffect } from './dom.js';
import { matchRoute } from '../shared/routes.js';
import { compile, currentStrategy } from './exec.js';

const MAX_ERRORS = 5;          // errors within ERROR_WINDOW before a change is switched off
const ERROR_WINDOW = 10000;

export function parseNumber(text) {
  if (typeof text === 'number') return text;
  const s = String(text ?? '').replace(/[\s ]/g, '');
  const neg = /^\(.*\)$/.test(s) || /^-|−/.test(s);
  const m = s.match(/[\d.,]+/);
  if (!m) return NaN;
  let n = m[0];
  // "1.234,56" (European) vs "1,234.56"
  if (/,\d{1,2}$/.test(n) && n.includes('.')) n = n.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(n) || /,\d{3}/.test(n)) n = n.replace(/,/g, '');
  else n = n.replace(',', '.');
  const v = parseFloat(n);
  return neg ? -v : v;
}

function toNodes(content) {
  if (content == null) return [];
  if (content instanceof Node) return [content];
  if (Array.isArray(content)) return content.flatMap(toNodes);
  const t = document.createElement('template');
  setHTML(t, String(content));
  return Array.from(t.content.childNodes);
}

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

class Instance {
  constructor(rt, entry, version) {
    this.rt = rt; this.entry = entry; this.v = version;
    this.disposers = []; this.disposed = false; this.started = false;
    this.abort = new AbortController();
    this.routeFns = new Set();
    this.styles = new Set();
  }
  get id() { return this.entry.id; }

  fail(err, where) {
    if (this.disposed) return;
    const e = err instanceof Error ? err : new Error(String(err));
    const rec = { message: e.message, stack: String(e.stack || '').split('\n').slice(0, 6).join('\n'), where: where || 'change', at: Date.now(), transient: !!e.transient };
    this.entry.errors.push(rec);
    if (this.entry.errors.length > 30) this.entry.errors.shift();
    this.rt.emit('change-error', { id: this.id, error: rec });
    if (e.transient) return; // offline / session / server hiccups are not the change's fault
    const recent = this.entry.errors.filter((x) => !x.transient && rec.at - x.at < ERROR_WINDOW);
    if (!this.started || recent.length >= MAX_ERRORS) this.rt.crash(this.entry, rec);
  }

  guard(fn, where) {
    const inst = this;
    if (typeof fn !== 'function') return fn;
    return function guarded(...args) {
      if (inst.disposed) return undefined;
      try {
        const r = fn.apply(this, args);
        if (r && typeof r.then === 'function') r.then(null, (e) => inst.fail(e, where));
        return r;
      } catch (e) { inst.fail(e, where); return undefined; }
    };
  }

  track(dispose) { if (typeof dispose === 'function') { if (this.disposed) { try { dispose(); } catch (_) {} } else this.disposers.push(dispose); } return dispose; }

  mark(node) { if (node && node.nodeType === 1) { node.setAttribute(OWN_ATTR, this.id); registerNode(node); } return node; }

  css(text, opts = {}) {
    if (opts.in) {
      // inject into the shadow roots of matching hosts
      const stop = watch(opts.in, (host) => {
        const root = host.shadowRoot; if (!root) return undefined;
        const st = addStyles(root, text, this.id); return () => st.remove();
      }, { onError: (e) => this.fail(e, 'css') });
      this.track(stop);
      return { remove: stop };
    }
    const st = addStyles(document, text, this.id);
    this.styles.add(st);
    const remove = () => { st.remove(); this.styles.delete(st); };
    this.track(remove);
    return { remove };
  }

  ensureStyles() {
    for (const st of this.styles) st.ensure();
  }

  buildCtx() {
    const inst = this;
    const rt = this.rt;
    const id = this.id;
    const resolve = (target) => (typeof target === 'string' ? query(target) : target);

    const hideEl = (el) => {
      if (!el || el.nodeType !== 1) return () => {};
      // A copy of the page made while Liquid's hide was on (Turbo's page cache, a morph that kept the attribute) must
      // not be taken for the page's own value, or undoing would leave the element hidden.
      const already = el.hasAttribute('data-liquid-hidden');
      const prev = already ? '' : el.style.getPropertyValue('display');
      const prio = already ? '' : el.style.getPropertyPriority('display');
      el.style.setProperty('display', 'none', 'important');
      el.setAttribute('data-liquid-hidden', id);
      registerEffect(el, () => el.hasAttribute('data-liquid-hidden') && el.style.getPropertyValue('display') === 'none');
      return () => {
        if (el.getAttribute('data-liquid-hidden') !== id) return;
        if (prev) el.style.setProperty('display', prev, prio); else el.style.removeProperty('display');
        el.removeAttribute('data-liquid-hidden');
        if (!el.getAttribute('style')) el.removeAttribute('style');
      };
    };

    // New text or HTML for an element. Text-only content is edited in place; an element a framework renders keeps
    // its own children (hidden, never removed) next to Liquid's; plain pages get a straight replacement.
    const replaceContent = (el, spec) => {
      const kids = Array.from(el.childNodes);
      if ('text' in spec && kids.length && kids.every((n) => n.nodeType === 3)) {
        const olds = kids.map((n) => n.data);
        kids[0].data = String(spec.text ?? ''); for (const n of kids.slice(1)) n.data = '';
        return () => kids.forEach((n, i) => { n.data = olds[i]; });
      }
      if (!frameworkOwned(el) && !kids.some(frameworkOwned)) {
        if ('html' in spec) { const old = el.innerHTML; setHTML(el, spec.html); return () => { setHTML(el, old); }; }
        const old = el.textContent; el.textContent = spec.text; return () => { el.textContent = old; };
      }
      const undo = [];
      for (const n of kids) {
        if (n.nodeType === 1) undo.push(hideEl(n));
        else if (n.nodeType === 3) { const old = n.data; n.data = ''; undo.push(() => { n.data = old; }); }
      }
      const wrap = document.createElement('span');
      inst.mark(wrap);
      wrap.style.display = 'contents';
      if ('html' in spec) setHTML(wrap, spec.html); else wrap.textContent = String(spec.text ?? '');
      el.appendChild(wrap);
      undo.push(() => wrap.remove());
      return () => { while (undo.length) { try { undo.pop()(); } catch (_) {} } };
    };

    const patchEl = (el, spec = {}) => {
      if (!el || el.nodeType !== 1) throw new Error('patch() needs an element');
      const undo = [];
      if ('text' in spec || 'html' in spec) undo.push(replaceContent(el, spec));
      for (const [k, v] of Object.entries(spec.attrs || {})) {
        const had = el.hasAttribute(k); const old = el.getAttribute(k);
        if (v === null || v === false) el.removeAttribute(k); else el.setAttribute(k, v === true ? '' : String(v));
        undo.push(() => { if (had) el.setAttribute(k, old); else el.removeAttribute(k); });
      }
      for (const [k, v] of Object.entries(spec.style || {})) {
        const prop = k.includes('-') ? k : k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        const old = el.style.getPropertyValue(prop); const pr = el.style.getPropertyPriority(prop);
        const important = /!important/.test(String(v));
        el.style.setProperty(prop, String(v).replace(/\s*!important\s*$/, ''), important ? 'important' : '');
        undo.push(() => { if (old) el.style.setProperty(prop, old, pr); else el.style.removeProperty(prop); if (el.getAttribute('style') === '') el.removeAttribute('style'); });
      }
      const cls = spec.classes || {};
      for (const c of [].concat(cls.add || [])) { if (!el.classList.contains(c)) { el.classList.add(c); undo.push(() => el.classList.remove(c)); } }
      for (const c of [].concat(cls.remove || [])) { if (el.classList.contains(c)) { el.classList.remove(c); undo.push(() => el.classList.add(c)); } }
      if ('hidden' in spec && spec.hidden) undo.push(hideEl(el));
      // A morph that rewrites the element drops Liquid's marker along with its classes and attributes; the app (or the
      // person) toggling one of them later leaves the marker, and is never fought.
      if ([].concat(cls.add || []).length || [].concat(cls.remove || []).length || Object.keys(spec.attrs || {}).length || Object.keys(spec.style || {}).length) {
        const hadMark = el.getAttribute('data-liquid-patched');
        if (!hadMark) { el.setAttribute('data-liquid-patched', id); undo.push(() => { if (el.getAttribute('data-liquid-patched') === id) el.removeAttribute('data-liquid-patched'); }); }
        registerEffect(el, () => el.hasAttribute('data-liquid-patched'));
      }
      const restore = () => { while (undo.length) { try { undo.pop()(); } catch (_) {} } };
      inst.track(restore);
      return restore;
    };

    const create = (tag, props = {}, children) => {
      const el = document.createElement(tag);
      inst.mark(el);
      const p = props || {};
      if (p.class || p.className) el.className = p.class || p.className;
      if (p.text != null) el.textContent = String(p.text);
      if (p.html != null) setHTML(el, p.html);
      if (typeof p.style === 'string') el.style.cssText = p.style;
      else if (p.style) Object.assign(el.style, p.style);
      for (const [k, v] of Object.entries(p.attrs || {})) if (v != null && v !== false) el.setAttribute(k, v === true ? '' : String(v));
      for (const [k, v] of Object.entries(p.dataset || {})) el.dataset[k] = String(v);
      for (const [k, fn] of Object.entries(p.on || {})) el.addEventListener(k, inst.guard(fn, `on:${k}`));
      for (const c of [].concat(children ?? [])) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
      return el;
    };

    const like = (exemplar, opts = {}) => {
      const ex = resolve(exemplar);
      const el = document.createElement(opts.tag || (ex ? ex.tagName.toLowerCase() : 'div'));
      if (ex) {
        el.className = ex.className && typeof ex.className === 'string' ? ex.className : (ex.getAttribute('class') || '');
        for (const a of Array.from(ex.attributes)) {
          if (/^(data-v-|_ngcontent-|data-svelte|data-astro-cid)/.test(a.name)) el.setAttribute(a.name, a.value);
          if (a.name === 'type' && el.tagName === ex.tagName) el.setAttribute('type', a.value);
          if (a.name === 'role') el.setAttribute('role', a.value);
        }
      }
      inst.mark(el);
      if (opts.text != null) el.textContent = String(opts.text);
      if (opts.html != null) setHTML(el, opts.html);
      for (const [k, fn] of Object.entries(opts.on || {})) el.addEventListener(k, inst.guard(fn, `on:${k}`));
      for (const [k, v] of Object.entries(opts.attrs || {})) el.setAttribute(k, String(v));
      return el;
    };

    const inject = (target, position, content) => {
      const host = resolve(target);
      if (!host) throw new Error(`inject(): no element for ${typeof target === 'string' ? `"${target}"` : 'target'}`);
      const where = POS[position] || 'beforeend';
      const nodes = toNodes(content);
      const frag = document.createDocumentFragment();
      for (const n of nodes) { if (n.nodeType === 1) inst.mark(n); frag.appendChild(n); }
      const els = nodes.filter((n) => n.nodeType === 1);
      if (where === 'beforebegin') host.parentNode.insertBefore(frag, host);
      else if (where === 'afterend') host.parentNode.insertBefore(frag, host.nextSibling);
      else if (where === 'afterbegin') host.insertBefore(frag, host.firstChild);
      else host.appendChild(frag);
      const remove = () => nodes.forEach((n) => n.parentNode && n.parentNode.removeChild(n));
      inst.track(remove);
      return els.length === 1 ? els[0] : els;
    };

    const on = (target, type, handler, opts) => {
      const h = inst.guard(handler, `on:${type}`);
      if (typeof target === 'string' && target !== 'window' && target !== 'document') {
        const sel = target;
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
      t.addEventListener(type, h, opts);
      return inst.track(() => t.removeEventListener(type, h, opts));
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

    const ctx = {
      id,
      version: this.v.version,
      title: this.entry.title,
      user: rt.user,
      signal: this.abort.signal,
      get route() { return { path: location.pathname, search: location.search, hash: location.hash, url: location.href, query: Object.fromEntries(new URLSearchParams(location.search)) }; },
      $: (sel, root) => query(sel, root),
      $$: (sel, root) => queryAll(sel, root),
      byText: (text, opts) => byText(text, opts),
      ready: (sel, opts) => waitFor(sel, opts),
      selectorFor: (el) => stableSelector(el),
      watch: (sel, cb, opts = {}) => inst.track(watch(sel, inst.guard(cb, `watch:${sel}`), { ...opts, filter: opts.filter ? inst.guard(opts.filter, 'watch filter') : undefined, onError: (e) => inst.fail(e, `watch:${sel}`) })),
      css: (text, opts) => inst.css(text, opts),
      inject, create, like,
      patch: patchEl,
      hide: (target) => {
        if (typeof target === 'string') return ctx.watch(target, (el) => hideEl(el));
        const undo = hideEl(target); inst.track(undo); return undo;
      },
      on, keys,
      interval: (fn, ms) => { const t = setInterval(inst.guard(fn, 'interval'), ms); return inst.track(() => clearInterval(t)); },
      timeout: (fn, ms) => { const t = setTimeout(inst.guard(fn, 'timeout'), ms); return inst.track(() => clearTimeout(t)); },
      frame: (fn) => { const t = requestAnimationFrame(inst.guard(fn, 'frame')); return inst.track(() => cancelAnimationFrame(t)); },
      onRoute: (fn) => { const g = inst.guard(fn, 'onRoute'); inst.routeFns.add(g); return inst.track(() => inst.routeFns.delete(g)); },
      onCleanup: (fn) => inst.track(fn),
      navigate: (path) => rt.navigate(path),
      store: rt.storeFor(id),
      api: rt.apiFor(),
      app: rt.appFor(),
      server: { call: (name, input) => rt.serverCall(id, name, input, inst.v.version) },
      // Data connectors the owner configured (same policy as server functions; previews never write).
      db: (name) => {
        const call = (op) => rt.data(id, String(name), op, inst.v.version, !!inst.entry.preview);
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
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      },
      toast: (message, opts) => rt.emit('toast', { id, message: String(message), ...(opts || {}) }),
      notify: (message, opts) => rt.emit('toast', { id, message: String(message), ...(opts || {}) }),
      log: (...args) => rt.log(id, 'log', args),
      warn: (...args) => rt.log(id, 'warn', args),
      parseNumber,
      format: {
        money: (n, currency = 'USD', locale) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(Number(n) || 0),
        number: (n, opts, locale) => new Intl.NumberFormat(locale, opts).format(Number(n) || 0),
        date: (d, opts = { dateStyle: 'medium' }, locale) => new Intl.DateTimeFormat(locale, opts).format(new Date(d)),
        relative: (d) => { const s = (new Date(d) - Date.now()) / 1000; const f = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }); const a = Math.abs(s); return a < 60 ? f.format(Math.round(s), 'second') : a < 3600 ? f.format(Math.round(s / 60), 'minute') : a < 86400 ? f.format(Math.round(s / 3600), 'hour') : f.format(Math.round(s / 86400), 'day'); },
      },
      isVisible,
    };
    return ctx;
  }

  async start() {
    const v = this.v;
    try {
      if (v.css && String(v.css).trim()) this.css(v.css);
      if (v.js && String(v.js).trim()) {
        await this.rt.ready;
        if (this.disposed) return;
        const fn = await compile(v.js, this.id, v.version);
        if (this.disposed) return;
        const ctx = this.buildCtx();
        this.ctx = ctx;
        const ret = await fn(ctx);
        if (typeof ret === 'function') this.track(ret);
      }
      this.started = true;
    } catch (e) {
      this.fail(e, 'start');
      throw e;
    }
  }

  routeChanged() { for (const fn of this.routeFns) fn(this.ctx && this.ctx.route); this.ensureStyles(); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { this.abort.abort(); } catch (_) {}
    while (this.disposers.length) { const d = this.disposers.pop(); try { d(); } catch (_) {} }
    // belt and braces: remove anything still marked with this change's id
    for (const el of queryAll(`>>> [${OWN_ATTR}="${cssId(this.id)}"]`)) el.remove();
  }
}

function cssId(id) { return String(id).replace(/"/g, '\\"'); }
function isOwnWidget(n) { return n && n.nodeType === 1 && !!n.closest?.('[data-liquid-ui]'); }

// ---------- table helper ----------
function makeTable(inst, target, { inject, create }) {
  const tableSel = typeof target === 'string' ? target : stableSelector(target);
  const el = () => query(tableSel);
  const ownFree = (cells) => cells.filter((c) => !c.hasAttribute(OWN_ATTR));
  const headerCells = () => {
    const t = el(); if (!t) return [];
    const row = t.querySelector('thead tr') || t.querySelector('tr');
    return row ? ownFree(Array.from(row.children)) : [];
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
    const cells = ownFree(Array.from(tr.children));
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
    onRows: (fn, opts = {}) => inst.track(watch(bodyRowSel, inst.guard((tr) => fn(rowObj(tr)), 'table.onRows'), { track: 'text', onError: (e) => inst.fail(e, 'table.onRows'), ...opts })),
    addColumn: (header, render, { after, before, align, className } = {}) => {
      const anchorIndex = () => {
        const n = headers().length;
        if (after != null) { const i = colIndex(after); return i < 0 ? n - 1 : i; }
        if (before != null) { const i = colIndex(before); return i < 0 ? n - 1 : i - 1; }
        return n - 1;
      };
      // idx is the cell to go after; -1 means before the first cell (before: 0)
      const place = (row, cell, idx) => {
        const own = ownFree(Array.from(row.children));
        if (idx < 0 && own[0]) { own[0].before(cell); return; }
        const ref = own[idx];
        if (ref) ref.after(cell); else row.appendChild(cell);
      };
      const stopHead = watch(`${tableSel} thead tr`, (tr) => {
        const like = ownFree(Array.from(tr.children))[Math.max(0, anchorIndex())];
        const th = like ? like.cloneNode(false) : document.createElement('th');
        th.removeAttribute('id'); th.setAttribute(OWN_ATTR, inst.id); th.textContent = header;
        if (align) th.style.textAlign = align;
        if (className) th.classList.add(className);
        place(tr, th, anchorIndex());
        return () => th.remove();
      }, { onError: (e) => inst.fail(e, 'table.addColumn') });
      const stopBody = watch(bodyRowSel, inst.guard((tr) => {
        if (tr.hasAttribute(OWN_ATTR)) return undefined;
        const ownCells = ownFree(Array.from(tr.children));
        if (ownCells.length === 1 && Number(ownCells[0].getAttribute('colspan') || 1) > 1) { // "no results" style rows
          ownCells[0].setAttribute('colspan', String(Number(ownCells[0].getAttribute('colspan')) + 1));
          return () => ownCells[0].setAttribute('colspan', String(Number(ownCells[0].getAttribute('colspan')) - 1));
        }
        const like = ownCells[Math.max(0, anchorIndex())];
        const td = like ? like.cloneNode(false) : document.createElement('td');
        td.removeAttribute('id'); td.setAttribute(OWN_ATTR, inst.id);
        if (align) td.style.textAlign = align;
        if (className) td.classList.add(className);
        const out = render(rowObj(tr));
        if (out instanceof Node) td.appendChild(out); else td.textContent = out == null ? '' : String(out);
        place(tr, td, anchorIndex());
        return () => td.remove();
      }, 'table.addColumn'), { track: 'text', onError: (e) => inst.fail(e, 'table.addColumn') });
      const stop = () => { stopHead(); stopBody(); };
      inst.track(stop);
      return stop;
    },
    toCSV: ({ includeAdded = true } = {}) => {
      const t = el(); if (!t) return '';
      const esc = (s) => { const v = String(s).replace(/\s+/g, ' ').trim(); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
      const pick = (tr) => Array.from(tr.children).filter((c) => includeAdded || !c.hasAttribute(OWN_ATTR)).filter((c) => isVisible(c) || c.tagName === 'TH').map((c) => esc(c.textContent));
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
      return { pass: texts.some(ok), detail: texts.length ? `text: "${texts[0].slice(0, 80)}"` : 'no element' };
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
      return { pass: !!r, detail: `returned ${stringify(r)?.slice(0, 60)}` };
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

export async function checkAnchors(anchors = [], { timeout = 6000 } = {}) {
  const relevant = anchors.filter((a) => !a.route || matchRoute([a.route], location));
  const out = await Promise.all(relevant.map(async (a) => {
    const want = a.text ? String(a.text).toLowerCase() : null;
    const el = await waitFor(a.selector, { timeout, filter: want ? (e) => (e.textContent || '').toLowerCase().includes(want) : undefined }).catch(() => null);
    return { ...a, found: !!el };
  }));
  return out;
}

// ---------- the runtime ----------
export class Runtime {
  constructor({ user, emit, store, api, app, serverCall, data, log, ready, navigate }) {
    this.user = user || null;
    this.emit = emit || (() => {});
    this._store = store; this._api = api; this._app = app; this._serverCall = serverCall; this._data = data; this._log = log; this.navigateImpl = navigate;
    this.ready = ready || Promise.resolve();
    this.entries = new Map();   // id -> { id, title, change, version, enabled, state, inst, errors, preview, prev }
    this.paused = false;
    this.lastPath = null;
    this.styleTimer = setInterval(() => { for (const e of this.entries.values()) e.inst && e.inst.ensureStyles(); }, 2000);
  }

  storeFor(id) { return this._store ? this._store(id) : null; }
  apiFor() { return this._api; }
  appFor() { return this._app; }
  serverCall(id, name, input, version) { return this._serverCall(id, name, input, version); }
  data(id, name, op, version, preview) { if (!this._data) return Promise.reject(new Error('data connectors are not available')); return this._data(id, name, op, version, preview); }
  log(id, level, args) { this._log && this._log(id, level, args); }
  navigate(path) { return this.navigateImpl(path); }

  list() {
    return Array.from(this.entries.values()).map((e) => ({ id: e.id, title: e.title, enabled: e.enabled, state: e.state, version: e.version && e.version.version, errors: e.errors.slice(-5), preview: !!e.preview, scope: e.change.scope }));
  }

  // Reconcile with the server's list: [{ id, title, scope, enabled, version: {version, css, js, routes, anchors, checks} }]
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
    this.lastPath = location.pathname + location.search + location.hash;
    const jobs = [];
    for (const e of this.entries.values()) {
      const run = this.shouldRun(e);
      if (run && !e.inst) jobs.push(this.start(e));
      else if (!run && e.inst) this.stop(e);
      else if (run && e.inst && routeChanged) e.inst.routeChanged();
    }
    await Promise.allSettled(jobs);
    this.emit('changed', this.list());
  }

  async start(e) {
    if (!e.version) return;
    const inst = new Instance(this, e, e.version);
    e.inst = inst; e.state = 'active';
    try { await inst.start(); } catch (err) {
      // A transient failure (offline, no session yet) parks the change; it restarts when the connection is back.
      if (err && err.transient && e.inst === inst) { inst.dispose(); e.inst = null; e.state = 'waiting'; this.emit('changed', this.list()); return; }
    }
    if (e.inst === inst && e.state === 'active' && !e.preview) this.scheduleHealth(e);
  }

  scheduleHealth(e) {
    const key = `${e.id}:${e.version.version}:${location.pathname}`;
    this.healthDone = this.healthDone || new Set();
    if (this.healthDone.has(key)) return;
    if (this.healthDone.size > 500) this.healthDone.clear();
    this.healthDone.add(key);
    setTimeout(async () => {
      if (!e.inst || e.state !== 'active') return;
      const anchors = await checkAnchors(e.version.anchors || []);
      const missing = anchors.filter((a) => !a.found);
      this.emit('health', { id: e.id, version: e.version.version, status: missing.length ? 'broken' : 'ok', missing, errors: e.errors.slice(-3), url: location.href });
    }, 400);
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
    const report = { ok: false, route: location.pathname, applyMs: 0, anchors: [], checks: [], errors: [] };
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
    report.crashed = entry.state === 'crashed';
    report.ok = !report.crashed && report.errors.length === 0 && anchors.every((a) => a.found) && report.checks.every((c) => c.status !== 'fail');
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

  destroy() { clearInterval(this.styleTimer); for (const e of this.entries.values()) this.stop(e); this.entries.clear(); }
}

export { isOwn };
