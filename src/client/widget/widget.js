// The Liquid widget: a launcher orb and a floating command bar. The bar morphs between states
// (typing, working, result, question, needs-developer, error); a sheet slides up above it only when
// a list or detail is needed. Everything renders in a shadow root; server data is only set as text.
import { css, fontFaces } from './styles.js';
import { icon } from './icons.js';
import { UI_ATTR, describeEl, stableSelector, queryAll, isVisible, addStyles } from '../dom.js';
import { matchRoute } from '../../shared/routes.js';

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = L(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    // through the CSSOM: a style="" attribute is refused by a strict style-src policy, el.style is not
    else if (k === 'style') el.style.cssText = String(v);
    else el.setAttribute(k, v === true ? '' : TRANSLATED.has(k) ? L(String(v)) : String(v));
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(L(String(c))));
  return el;
}
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
const ago = (t) => { const s = Math.round((Date.now() - new Date(t).getTime()) / 1000); return s < 45 ? 'now' : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// Every label can be renamed or translated by its English text: labels: { "Keep": "Behalten", "Undo": "Rückgängig" }.
// Every string the widget shows passes through here (text, titles, aria-labels, placeholders, toasts); messages
// with values use {names}: labels: { "Building it on {branch}": "Wird auf {branch} gebaut" }.
let labels = {};
const TRANSLATED = new Set(['title', 'aria-label', 'placeholder']);
const L = (en, vars) => {
  const s = labels && typeof labels[en] === 'string' ? labels[en] : en;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m)) : s;
};

function highlight(code) {
  const frag = document.createDocumentFragment();
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\b(const|let|var|function|return|if|else|for|of|in|while|await|async|new|try|catch|finally|throw|typeof|null|undefined|true|false|this|class|break|continue|switch|case|default)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)(?=\s*\()/g;
  let last = 0; let m;
  while ((m = re.exec(code))) {
    if (m.index > last) frag.append(code.slice(last, m.index));
    frag.append(h('span', { class: m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'n' : 'f', text: m[0] }));
    last = m.index + m[0].length;
  }
  frag.append(code.slice(last));
  return frag;
}

function suggestionsFor() {
  try {
    const out = [];
    if (queryAll('>>> table, >>> [role="grid"], >>> [role="table"]').some(isVisible)) out.push('Add a column showing…', 'Export this table to CSV', 'Highlight rows where…');
    if (queryAll('>>> aside, >>> nav').some(isVisible)) out.push('Hide the sidebar');
    if (queryAll('>>> input[type="search"], >>> input[placeholder*="earch" i]').length) out.push('Press / to focus search');
    const m = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
    if (m && (Number(m[0]) + Number(m[1]) + Number(m[2])) / 3 > 170) out.push('Add a dark mode');
    out.push('Make the text a little larger');
    return Array.from(new Set(out)).slice(0, 4);
  } catch (_) { return ['Make the text a little larger', 'Hide something I never use']; }
}

const STEP_ICON = { done: () => icon('check', 14), fail: () => icon('x', 14), now: () => h('div', { class: 'spin' }) };

function shouldLoadFonts(settings) {
  if (settings.fonts === true || settings.fonts === false) return settings.fonts;
  if (settings.nonce) return false; // nonce-based policies rarely list other origins for fonts
  // A policy sent as a header can't be read from the page; a blocked font is remembered instead (see below).
  try { if (localStorage.getItem('liquid:fonts-blocked') === '1') return false; } catch (_) {}
  let origin = '';
  try { origin = new URL(settings.server, location.href).origin; } catch (_) { return false; }
  for (const meta of document.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]')) {
    const rules = {};
    for (const part of (meta.getAttribute('content') || '').split(';')) { const [name, ...vals] = part.trim().split(/\s+/); if (name) rules[name.toLowerCase()] = vals; }
    const allowed = rules['font-src'] || rules['default-src'];
    if (allowed && !allowed.some((v) => v === '*' || v === origin || v === `${new URL(origin).protocol}` || (v === "'self'" && origin === location.origin))) return false;
  }
  return true;
}

export function mountWidget(core) {
  // Listeners on the page, removed again by destroy()
  const offs = []; let destroyed = false;
  const listen = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); offs.push(() => target.removeEventListener(type, fn, opts)); };
  labels = (core.settings && core.settings.labels) || {};
  const settings = core.settings;
  // Fonts must be declared at document level to be usable inside the shadow root. Pages with a strict
  // Content-Security-Policy usually block fonts from other origins, and asking anyway only fills the app's
  // console with violations, so those get the system font stack instead (`fonts: true` forces Geist).
  try {
    if (shouldLoadFonts(settings)) {
      addStyles(document, fontFaces(settings.server), 'liquid-fonts');
      listen(document, 'securitypolicyviolation', (e) => { if (/^font-src|^default-src/.test(e.violatedDirective || e.effectiveDirective || '') && String(e.blockedURI || '').includes('/fonts/geist')) { try { localStorage.setItem('liquid:fonts-blocked', '1'); } catch (_) {} } });
    }
  } catch (_) {}
  const host = document.createElement('liquid-widget');
  host.setAttribute(UI_ATTR, '');
  host.style.cssText = `all: initial; position: fixed; z-index: ${Number(settings.zIndex) || 2147483600}; top: 0; left: 0; width: 0; height: 0;`;
  // react-focus-lock (Chakra, Reach UI) lets focus into elements marked like this while a modal is open.
  host.setAttribute('data-no-focus-lock', '');
  const root = host.attachShadow({ mode: 'open' });
  addStyles(root, css, 'ui');
  // Clicks, keys, focus and scrolling inside Liquid are Liquid's own: the app's "click outside closes it" layers,
  // keyboard shortcuts, focus traps and scroll locks (Radix, MUI, Headless UI, Bootstrap, react-remove-scroll)
  // never see them, so typing in Liquid doesn't close the dialog being changed or trigger the app's shortcuts.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchend', 'touchmove', 'wheel', 'focusin', 'focusout', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'copy', 'cut', 'compositionstart', 'compositionupdate', 'compositionend']) {
    host.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
  }

  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  // theme "auto" follows the app's own light/dark switch when it has one (Tailwind's html.dark, data-theme,
  // Bootstrap's data-bs-theme, color-scheme), else the system setting.
  const appScheme = () => {
    const els = [document.documentElement, document.body].filter(Boolean);
    for (const el of els) {
      const v = (el.getAttribute('data-theme') || el.getAttribute('data-bs-theme') || el.getAttribute('data-color-scheme') || el.getAttribute('data-mode') || '').toLowerCase();
      if (/dark/.test(v)) return 'dark'; if (/light/.test(v)) return 'light';
      if (el.classList.contains('dark') || el.classList.contains('theme-dark') || el.classList.contains('dark-mode')) return 'dark';
      if (el.classList.contains('light') || el.classList.contains('theme-light') || el.classList.contains('light-mode')) return 'light';
    }
    const cs = document.documentElement && document.documentElement.style.colorScheme;
    return /^dark$/.test(cs || '') ? 'dark' : /^light$/.test(cs || '') ? 'light' : null;
  };
  const light = () => settings.theme === 'light' || (settings.theme === 'auto' && (appScheme() ? appScheme() === 'light' : mq && !mq.matches));
  const shell = h('div', { class: `lq${light() ? ' light' : ''}` });
  // Right-to-left: data-dir="rtl", or automatically on an RTL page that gave Liquid its own labels.
  const dir = settings.dir || (Object.keys(labels).length && /^rtl$/i.test((document.documentElement && document.documentElement.dir) || '') ? 'rtl' : '');
  if (dir) shell.setAttribute('dir', dir);
  // An accent colour of the owner's choosing (data-accent="#4f46e5"), for the orb, buttons and highlights.
  if (settings.accent) {
    shell.style.setProperty('--accent', settings.accent);
    shell.style.setProperty('--accent-2', settings.accent);
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(settings.accent);
    if (hex) { const v = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1]; const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16)); shell.style.setProperty('--accent-soft', `rgba(${r}, ${g}, ${b}, .14)`); shell.style.setProperty('--accent-ink', (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#11130c' : '#ffffff'); }
  }
  root.appendChild(shell);
  const applyTheme = () => shell.classList.toggle('light', light());
  if (mq && mq.addEventListener) listen(mq, 'change', applyTheme);
  if (settings.theme === 'auto' && typeof MutationObserver === 'function') {
    const themeObs = new MutationObserver(applyTheme);
    for (const el of [document.documentElement, document.body].filter(Boolean)) themeObs.observe(el, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-bs-theme', 'data-color-scheme', 'data-mode', 'style'] });
    offs.push(() => themeObs.disconnect());
  }
  // The on-screen keyboard: keep the dock above it (visualViewport shrinks while it is open).
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const onVv = () => { const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop); shell.style.setProperty('--kb', `${Math.round(kb)}px`); shell.style.setProperty('--vvh', `${Math.round(vv.height)}px`); };
    listen(vv, 'resize', onVv); listen(vv, 'scroll', onVv);
  }
  // Liquid.configure({ theme, accent }) at runtime (an app's own theme switch).
  const applyAccent = (accent) => {
    for (const k of ['--accent', '--accent-2', '--accent-soft', '--accent-ink']) shell.style.removeProperty(k);
    if (!accent) return;
    shell.style.setProperty('--accent', accent); shell.style.setProperty('--accent-2', accent);
    const hx = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(accent);
    if (hx) { const v = hx[1].length === 3 ? hx[1].split('').map((c) => c + c).join('') : hx[1]; const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16)); shell.style.setProperty('--accent-soft', `rgba(${r}, ${g}, ${b}, .14)`); shell.style.setProperty('--accent-ink', (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#11130c' : '#ffffff'); }
  };

  const ui = { open: false, mode: 'input', sheet: null, menu: false, picked: null, refine: null, run: null, steps: [], card: null, startedAt: 0, prompt: '', lastPrompt: '', expanded: null, editing: null, confirm: null, sel: -1, suggestions: [] };

  // ---------- launcher orb ----------
  // A position the owner fixed (data-lock-position) wins over where a person dragged the orb.
  let corner = (() => { if (settings.lockPosition) return settings.position || 'bottom-right'; try { return localStorage.getItem('liquid:corner') || settings.position || 'bottom-right'; } catch (_) { return settings.position || 'bottom-right'; } })();
  const pip = h('span', { class: 'pip', hidden: true });
  const orb = h('button', { class: 'orb', 'data-el': 'launcher', 'aria-label': L('Change this app'), 'aria-expanded': 'false' }, icon('logo', 20), pip);
  const shortcutText = String(settings.shortcut || 'alt+l').split('+').map((k) => ({ alt: isMac ? '⌥' : 'Alt', shift: isMac ? '⇧' : 'Shift', ctrl: isMac ? '⌃' : 'Ctrl', meta: isMac ? '⌘' : 'Win', cmd: '⌘', mod: isMac ? '⌘' : 'Ctrl' }[k.toLowerCase()] || k.toUpperCase())).join(isMac ? '' : '+');
  const tip = h('div', { class: 'tip', role: 'tooltip' }, 'Change this app', h('kbd', { text: shortcutText }));
  shell.append(orb, tip);
  // Stay clear of anything already fixed in our corner (chat bubbles, devtools buttons, cookie bars).
  let lift = 0;
  const fixedAncestor = (el) => { for (let n = el; n && n.nodeType === 1; n = n.parentElement || (n.getRootNode() && n.getRootNode().host)) { const pos = getComputedStyle(n).position; if (pos === 'fixed' || pos === 'sticky') return n; } return null; };
  function painted(el) {
    if (/^(IMG|SVG|CANVAS|VIDEO|IFRAME|BUTTON|INPUT|SELECT|TEXTAREA)$/i.test(el.tagName)) return true;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    if (st.backgroundImage !== 'none' || st.boxShadow !== 'none') return true;
    if (!/^(transparent|rgba\(0, 0, 0, 0\))$/.test(st.backgroundColor)) return true;
    if (['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(st[`border${side}Width`]) > 0 && st[`border${side}Style`] !== 'none')) return true;
    return Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.nodeValue.trim());
  }
  function measureLift() {
    const [v, hz] = corner.split('-');
    let offset = 0;
    for (let i = 0; i < 4; i++) {
      const cx = hz === 'right' ? innerWidth - 42 : 42;
      const cy = v === 'bottom' ? innerHeight - 42 - offset : 42 + offset;
      if (cy < 0 || cy > innerHeight) break;
      // Sample the orb's whole footprint (plus a small margin), not just its centre. The obstacle is the
      // painted element under the point inside a fixed or sticky subtree; transparent wrappers (a sticky
      // header whose child column reaches the corner, full-height overlays) are looked through.
      let blocker = null;
      for (const [dx, dy] of [[0, 0], [-24, -24], [24, -24], [-24, 24], [24, 24], [0, 26], [0, -26], [-26, 0], [26, 0]]) {
        const x = Math.min(innerWidth - 1, Math.max(0, cx + dx)); const y = Math.min(innerHeight - 1, Math.max(0, cy + dy));
        for (const el of document.elementsFromPoint(x, y)) {
          if (el === host || el === document.body || el === document.documentElement) continue;
          if (!fixedAncestor(el)) break; // in-flow page content: scrolls, so not an obstacle
          if (el.getBoundingClientRect().height >= innerHeight * 0.45 || !painted(el)) continue;
          blocker = el; break;
        }
        if (blocker) break;
      }
      if (!blocker) break;
      const r = blocker.getBoundingClientRect();
      offset = Math.max(offset + 1, v === 'bottom' ? innerHeight - r.top - 20 + 12 : r.bottom - 20 + 12);
    }
    return Math.min(offset, innerHeight * 0.5);
  }
  const placeOrb = () => {
    orb.style.top = orb.style.bottom = orb.style.left = orb.style.right = 'auto';
    const [v, hz] = corner.split('-');
    orb.style[v] = `${20 + lift}px`; orb.style[hz] = '20px';
  };
  const avoid = () => { if (drag || picking) return; const next = measureLift(); if (Math.abs(next - lift) > 2) { lift = next; placeOrb(); } };
  placeOrb();
  // Re-measured now and then, but only while the orb is showing and the tab is visible (it reads layout).
  setTimeout(avoid, 800);
  const avoidTimer = setInterval(() => { if (!ui.open && document.visibilityState === 'visible' && host.style.display !== 'none' && !orb.hidden) avoid(); }, 2500);
  window.addEventListener('resize', avoid);
  orb.addEventListener('mouseenter', () => {
    const r = orb.getBoundingClientRect();
    tip.style.top = `${r.top + r.height / 2 - 15}px`;
    if (r.left > innerWidth / 2) { tip.style.left = 'auto'; tip.style.right = `${innerWidth - r.left + 10}px`; } else { tip.style.right = 'auto'; tip.style.left = `${r.right + 10}px`; }
    tip.classList.add('on');
  });
  orb.addEventListener('mouseleave', () => tip.classList.remove('on'));
  let drag = null;
  orb.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false }; orb.setPointerCapture(e.pointerId); });
  orb.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 6) { drag.moved = true; tip.classList.remove('on'); }
    if (drag.moved) Object.assign(orb.style, { left: `${e.clientX - 22}px`, top: `${e.clientY - 22}px`, right: 'auto', bottom: 'auto' });
  });
  orb.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const moved = drag.moved; drag = null;
    if (!moved) { open(); return; }
    corner = `${e.clientY < innerHeight / 2 ? 'top' : 'bottom'}-${e.clientX < innerWidth / 2 ? 'left' : 'right'}`;
    try { localStorage.setItem('liquid:corner', corner); } catch (_) {}
    lift = measureLift(); placeOrb();
  });

  // ---------- dock ----------
  const sheetEl = h('div', { class: 'sheet glass', 'data-el': 'sheet', hidden: true });
  const barEl = h('div', { class: 'bar glass', role: 'group', 'aria-label': L('Liquid') });
  const dock = h('div', { class: 'dock', role: 'dialog', 'aria-label': L('Change this app'), 'data-el': 'dock' }, sheetEl, barEl);
  const toastsEl = h('div', { class: 'toasts', 'aria-live': 'polite' });
  shell.append(dock, toastsEl);

  const input = h('textarea', { rows: 1, 'data-el': 'input', placeholder: L('Change anything…'), 'aria-label': L('Describe a change'), spellcheck: 'true' });
  const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(110, input.scrollHeight)}px`; };
  input.addEventListener('input', () => { grow(); refreshSend(); if (ui.mode === 'input') { ui.sheet = input.value.trim() ? (ui.sheet === 'suggest' ? null : ui.sheet) : (ui.sheet || 'suggest'); ui.sel = -1; renderSheet(); } });
  input.addEventListener('focus', () => { if (ui.mode === 'input' && !input.value.trim() && !ui.sheet) { ui.sheet = 'suggest'; renderSheet(); } });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (ui.sheet === 'suggest' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const n = ui.suggestions.length; if (!n) return;
      ui.sel = e.key === 'ArrowDown' ? (ui.sel + 1) % n : (ui.sel - 1 + n) % n;
      renderSheet(); return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (ui.sheet === 'suggest' && ui.sel >= 0) { useSuggestion(ui.suggestions[ui.sel]); return; }
      send();
    }
    if (e.key === 'Escape') { e.preventDefault(); escape(); }
  });
  input.addEventListener('keyup', (e) => e.stopPropagation());
  input.addEventListener('keypress', (e) => e.stopPropagation());
  let sendBtn = null;
  const refreshSend = () => { if (sendBtn) sendBtn.disabled = !input.value.trim(); };

  function useSuggestion(t) {
    input.value = t.endsWith('…') ? `${t.slice(0, -1)} ` : t;
    grow(); refreshSend(); ui.sheet = null; ui.sel = -1; renderSheet(); input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  // ---------- toasts ----------
  function placeToasts() {
    if (ui.open) { const top = (sheetEl.hidden ? barEl : sheetEl).getBoundingClientRect().top; toastsEl.style.bottom = `${Math.max(16, innerHeight - top + 10)}px`; }
    else toastsEl.style.bottom = '24px';
  }
  function toast(message, tone = 'info', ms = 3800) {
    placeToasts();
    const el = h('div', { class: `toast ${tone}`, role: 'status', 'data-el': 'toast' }, h('span', { class: 'i' }, icon(tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : tone === 'bad' ? 'alert' : 'info', 15)), h('span', { text: message }));
    toastsEl.appendChild(el);
    while (toastsEl.children.length > 3) toastsEl.firstChild.remove();
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 220); }, ms);
  }

  // ---------- open / close ----------
  // Events for the app's analytics: Liquid.on('open' | 'close' | 'request' | 'kept' | 'undone', fn).
  const tell = (type, data) => { try { core.ev.emit(type, data); } catch (_) {} };
  function open(prompt) {
    if (!ui.open) { focusBefore = document.activeElement && document.activeElement !== host ? document.activeElement : null; tell('open', {}); }
    ui.open = true; shell.classList.add('open'); orb.setAttribute('aria-expanded', 'true'); tip.classList.remove('on');
    if (typeof prompt === 'string' && prompt) { input.value = prompt; grow(); }
    place();
    renderBar(); renderSheet();
    if (ui.mode === 'input' || ui.mode === 'question') setTimeout(() => { input.focus(); setTimeout(followTrap, 90); }, 40);
  }
  let focusBefore = null;
  function close() {
    if (ui.open) tell('close', {});
    // hand keyboard focus back to the page so its own shortcuts work again
    if (root.activeElement && root.activeElement.blur) root.activeElement.blur();
    if (focusBefore && focusBefore.isConnected && focusBefore !== document.body) { try { focusBefore.focus({ preventScroll: true }); } catch (_) {} }
    focusBefore = null;
    ui.open = false; ui.menu = false; if (ui.sheet === 'suggest') ui.sheet = null;
    shell.classList.remove('open'); orb.setAttribute('aria-expanded', 'false');
    renderSheet(); renderOrb();
  }
  function escape() {
    if (ui.menu) { ui.menu = false; renderBar(); return; }
    if (ui.editing || ui.confirm) { ui.editing = ui.confirm = null; renderSheet(); return; }
    if (ui.sheet && ui.sheet !== 'question') { ui.sheet = null; ui.expanded = ui.editing = ui.confirm = null; renderSheet(); return; }
    close();
  }
  const toggle = () => (ui.open ? close() : open());

  const typesCharacter = (e, k) => typeof e.key === 'string' && [...e.key].length === 1 && e.key.toLowerCase() !== k && /[\p{L}\p{N}@€£$¥|\\~[\]{}#]/u.test(e.key);
  const editableTarget = (e) => { const t = e.composedPath ? e.composedPath()[0] : e.target; return !!(t && t.nodeType === 1 && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))); };
  const combo = String(settings.shortcut || 'alt+l').toLowerCase().split('+');
  const key = combo.pop();
  listen(document, 'keydown', (e) => {
    // "mod" is ⌘ on a Mac and Ctrl everywhere else.
    const want = { alt: combo.includes('alt'), shift: combo.includes('shift'), ctrl: combo.includes('ctrl') || (combo.includes('mod') && !isMac), meta: combo.includes('meta') || combo.includes('cmd') || (combo.includes('mod') && isMac) };
    const keyOk = (e.code || '').toLowerCase() === `key${key}` || (e.key || '').toLowerCase() === key;
    // On many layouts Option/Alt + a letter types a character ("@" on German Macs, "ł" on Polish ones): in a field
    // that is the person typing, so it goes through.
    if (keyOk && e.altKey && typesCharacter(e, key) && editableTarget(e)) return;
    if (keyOk && e.altKey === want.alt && e.shiftKey === want.shift && e.ctrlKey === want.ctrl && e.metaKey === want.meta) { e.preventDefault(); e.stopPropagation(); toggle(); return; }
    if (!ui.open || picking) return;
    const inside = e.composedPath().includes(host);
    if (e.key === 'Escape' && inside) { e.preventDefault(); escape(); }
    if (ui.mode === 'result' && inside && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); keep(); }
  }, true);
  // Escape inside Liquid closes Liquid, never the app's dialog underneath: dialog libraries listen for it on the
  // document before anything else, so Liquid handles it first, on the window.
  listen(window, 'keydown', (e) => {
    if (e.key !== 'Escape' || !ui.open || picking || e.isComposing || !e.composedPath().includes(host)) return;
    e.preventDefault(); e.stopImmediatePropagation(); escape();
  }, true);
  // click outside closes menus and sheets (never the bar while a request is running)
  listen(document, 'pointerdown', (e) => {
    if (!ui.open || picking || e.composedPath().includes(host)) return;
    if (ui.menu || ui.sheet) { ui.menu = false; if (ui.sheet !== 'question' && ui.sheet !== 'cannot' && ui.sheet !== 'answer') ui.sheet = null; renderBar(); renderSheet(); }
  }, true);

  // ---------- the bar ----------
  const iconBtn = (name, label, onclick, extra = {}) => h('button', { class: `ico${extra.on ? ' on' : ''}`, 'aria-label': label, title: label, onclick, 'data-el': extra.el }, icon(name, 17), extra.badge != null && extra.badge !== 0 ? h('span', { class: `n${extra.hot ? ' hot' : ''}`, text: String(extra.badge) }) : null);

  function renderBar() {
    const parts = [];
    const safe = core.state.safeMode;
    if (ui.mode === 'input' || ui.mode === 'question') {
      const markName = safe ? 'shield' : ui.mode === 'question' ? 'info' : 'logo';
      parts.push(h('div', { class: `mark${safe ? ' warn' : ''}`, title: safe ? 'Safe mode: your changes are off' : null }, icon(markName, 18, { stroke: 1.9 })));
      const tags = [];
      if (ui.picked) tags.push(h('span', { class: 'tag mono', title: ui.picked.desc }, h('span', { text: ui.picked.label }), h('button', { 'aria-label': L('Remove element'), onclick: () => { ui.picked = null; renderBar(); } }, icon('x', 12))));
      if (ui.refine) tags.push(h('span', { class: 'tag', title: L('Refining this change') }, icon('refine', 12), h('span', { text: ui.refine.title }), h('button', { 'aria-label': L('Stop refining'), onclick: () => { ui.refine = null; setPlaceholder(); renderBar(); } }, icon('x', 12))));
      parts.push(h('div', { class: 'field' }, tags, input));
      setPlaceholder();
      if (ui.mode === 'input') {
        const changes = core.changes().filter((c) => !(c.scope === 'global' && c.hidden)).length;
        const unread = core.state.notifications.filter((n) => !n.read).length;
        parts.push(iconBtn('target', 'Point at something', () => startPicker(), { on: !!ui.picked, el: 'point' }));
        parts.push(iconBtn('layers', 'Your changes', () => setSheet('changes'), { on: ui.sheet === 'changes', badge: changes || null, el: 'changes' }));
        if (core.state.notifications.length) parts.push(iconBtn('bell', 'Notifications', () => setSheet('inbox'), { on: ui.sheet === 'inbox', badge: unread || null, hot: unread > 0, el: 'inbox' }));
      }
      sendBtn = h('button', { class: 'go', 'data-el': 'send', 'aria-label': ui.mode === 'question' ? 'Answer' : 'Make the change', title: ui.mode === 'question' ? 'Answer' : 'Make the change (↵)', onclick: () => send() }, icon('send', 17, { stroke: 2.2 }));
      parts.push(sendBtn);
      refreshSend();
    } else if (ui.mode === 'working') {
      const now = [...ui.steps].reverse().find((s) => s.state === 'now') || ui.steps[ui.steps.length - 1];
      parts.push(h('div', { class: 'mark busy' }, icon('logo', 18)));
      parts.push(h('div', { class: 'status', 'data-el': 'status', title: L('Show steps'), onclick: () => setSheet('steps') }, h('span', { class: 'txt', text: now ? now.label : 'Working' }), h('span', { class: 't', 'data-el': 'elapsed', text: `${Math.round((Date.now() - ui.startedAt) / 1000)}s` })));
      parts.push(iconBtn('stop', 'Stop', async () => { const r = ui.run; reset(); if (r) await r.cancel(); toast('Stopped.'); }, { el: 'stop' }));
    } else if (ui.mode === 'result') {
      const c = ui.card.change; const r = ui.card.report; const ok = r && r.ok;
      parts.push(h('div', { class: `mark ${ok ? 'ok' : r && r.offPage ? '' : 'warn'}` }, icon(ok ? 'ok' : r && r.offPage ? 'info' : 'warn', 19)));
      parts.push(h('div', { class: 'result', 'data-el': 'proposal', title: L('Details'), onclick: () => setSheet('details') },
        h('span', { class: 'ttl', 'data-el': 'title', text: c.title }),
        h('span', { class: `sub ${ok ? 'ok' : r && !r.offPage ? 'warn' : ''}`, 'data-el': 'tested', text: subline(r, c) })));
      parts.push(iconBtn('refine', 'Refine', () => { ui.refine = { id: c.id, title: c.title }; ui.mode = 'input'; ui.sheet = null; renderBar(); renderSheet(); input.focus(); }, { el: 'refine' }));
      parts.push(h('button', { class: 'btn sec', 'data-el': 'undo', onclick: () => undo(), title: L('Undo') }, icon('undo', 15), h('span', { class: 'label', text: L('Undo') })));
      parts.push(h('button', { class: 'btn pri', 'data-el': 'keep', onclick: (e) => keep(e.currentTarget), title: `Keep (${isMac ? '⌘' : 'Ctrl'}↵)` }, icon('check', 15, { stroke: 2.2 }), h('span', { text: L('Keep') })));
    } else if (ui.mode === 'cannot') {
      parts.push(h('div', { class: 'mark warn' }, icon('info', 19)));
      parts.push(h('div', { class: 'result', 'data-el': 'cannot', onclick: () => setSheet('cannot') }, h('span', { class: 'ttl', text: L('This needs the app’s developer') }), h('span', { class: 'sub', text: ui.card.reason })));
      parts.push(iconBtn('x', 'Dismiss', () => reset(), { el: 'dismiss' }));
      parts.push(h('button', { class: 'btn pri', 'data-el': 'send-request', onclick: (e) => sendRequest(e.currentTarget) }, icon('mail', 15), h('span', { text: L('Send request') })));
    } else if (ui.mode === 'answer') {
      const { first, rest } = splitAnswer(ui.card.text);
      parts.push(h('div', { class: 'mark' }, icon('info', 19)));
      // With the full answer open above, the bar keeps just its first sentence.
      parts.push(h('div', { class: 'result', 'data-el': 'answer', title: L('Read all'), onclick: () => setSheet('answer') }, h('span', { class: 'ttl', text: first }), rest && ui.sheet !== 'answer' ? h('span', { class: 'sub', text: rest }) : null));
      parts.push(iconBtn('x', 'Dismiss', () => reset(), { el: 'dismiss' }));
      parts.push(h('button', { class: 'btn sec', 'data-el': 'reply', onclick: () => { reset(); input.focus(); } }, icon('send', 15), h('span', { class: 'label', text: L('Ask something else') })));
    } else if (ui.mode === 'error') {
      parts.push(h('div', { class: 'mark bad' }, icon('alert', 19)));
      parts.push(h('div', { class: 'result', 'data-el': 'error' }, h('span', { class: 'ttl', text: L('That didn’t work') }), h('span', { class: 'sub', text: ui.card.message || 'Something went wrong' })));
      parts.push(iconBtn('x', 'Dismiss', () => reset(), { el: 'dismiss' }));
      if (ui.lastPrompt) parts.push(h('button', { class: 'btn sec', 'data-el': 'retry', onclick: () => { input.value = ui.lastPrompt; reset(); send(); } }, icon('restore', 15), h('span', { class: 'label', text: L('Try again') })));
    }
    if (ui.menu) parts.push(menu());
    fill(barEl, parts);
    if (ui.mode === 'input' || ui.mode === 'question') grow();
    renderOrb();
  }

  function subline(r, c) {
    if (!r) return 'Previewing';
    if (r.offPage) return `Built for ${((c.version && c.version.routes) || []).join(', ')} · open it to preview`;
    if (!r.ok) return 'Some checks did not pass';
    const n = (r.checks || []).filter((x) => x.status === 'pass').length;
    return n ? `Tested on this page · ${n} check${n === 1 ? '' : 's'} passed` : 'Tested on this page';
  }

  function setPlaceholder() {
    input.placeholder = L(ui.mode === 'question' ? 'Or type an answer…' : ui.refine ? 'What should change about it?' : core.state.safeMode ? 'Safe mode is on' : 'Change anything…');
  }

  function setSheet(name) { ui.sheet = ui.sheet === name ? null : name; ui.menu = false; ui.expanded = ui.editing = ui.confirm = null; renderBar(); renderSheet(); }

  function renderOrb() {
    const unread = core.state.notifications.filter((n) => !n.read).length;
    const attention = core.changes().some((c) => ['broken', 'crashed', 'repairing'].includes(statusOf(c)));
    const pending = ui.mode === 'result' || ui.mode === 'question';
    pip.hidden = !(unread || attention || pending);
    pip.classList.toggle('warn', attention && !pending);
    orb.classList.toggle('busy', ui.mode === 'working');
  }

  // ---------- menu ----------
  function menu() {
    const m = h('div', { class: 'menu glass', role: 'menu', 'data-el': 'menu' },
      h('div', { class: 'rowi', role: 'menuitemcheckbox', 'aria-checked': String(core.paused), onclick: async () => { await core.pause(!core.paused); ui.menu = false; renderBar(); renderSheet(); toast(core.paused ? 'Your changes are paused.' : 'Your changes are back on.'); } }, h('span', { class: 'ic' }, icon('pause', 15)), h('span', { class: 'lbl', text: L('Pause my changes') }), h('span', { class: 'sw', 'aria-checked': String(core.paused) })),
      h('div', { class: 'rowi', role: 'menuitem', onclick: () => core.setSafeMode(!core.state.safeMode) }, h('span', { class: 'ic' }, icon('shield', 15)), h('span', { class: 'lbl', text: core.state.safeMode ? 'Leave safe mode' : 'Reload in safe mode' })),
      core.owner ? h('div', { class: 'rowi', role: 'menuitem', onclick: () => window.open(core.dashboardUrl(), '_blank', 'noopener') }, h('span', { class: 'ic' }, icon('external', 15)), h('span', { class: 'lbl', text: L('Owner dashboard') })) : null,
      h('div', { class: 'divider' }),
      h('div', { class: 'rowi', style: 'cursor:default' }, h('span', { class: 'lbl', style: 'color:var(--faint)', text: L('Open Liquid') }), h('kbd', { text: shortcutText })));
    m.addEventListener('pointerdown', (e) => e.stopPropagation());
    return m;
  }

  // ---------- the sheet ----------
  function renderSheet() {
    let content = null;
    if (ui.open) {
      if (ui.sheet === 'suggest' && ui.mode === 'input' && !input.value.trim()) content = sheetSuggest();
      else if (ui.sheet === 'changes') content = sheetChanges();
      else if (ui.sheet === 'inbox') content = sheetInbox();
      else if (ui.sheet === 'steps' && ui.mode === 'working') content = sheetSteps();
      else if (ui.sheet === 'details' && ui.mode === 'result') content = sheetDetails();
      else if (ui.sheet === 'question' && ui.mode === 'question') content = sheetQuestion();
      else if (ui.sheet === 'cannot' && ui.mode === 'cannot') content = sheetCannot();
      else if (ui.sheet === 'answer' && ui.mode === 'answer') content = h('div', { class: 'detail answer' }, rich(ui.card.text));
    }
    const notice = ui.open && ui.mode === 'input' && (core.state.safeMode || core.paused) && ui.sheet !== 'changes'
      ? h('div', { class: 'notice', 'data-el': 'safe-banner' }, icon(core.state.safeMode ? 'shield' : 'pause', 15), core.state.safeMode ? 'Safe mode: your changes are off.' : 'Your changes are paused.', h('span', { class: 'sp' }), h('button', { class: 'btn sec', onclick: async () => { if (core.state.safeMode) core.setSafeMode(false); else { await core.pause(false); renderSheet(); } } }, core.state.safeMode ? 'Turn off' : 'Resume'))
      : null;
    if (!content && !notice) { sheetEl.hidden = true; fill(sheetEl); placeToasts(); return; }
    sheetEl.hidden = false;
    fill(sheetEl, notice, content);
    requestAnimationFrame(placeToasts);
  }

  function sheetSuggest() {
    ui.suggestions = suggestionsFor();
    return h('div', { role: 'listbox', 'aria-label': L('Suggestions') }, ui.suggestions.map((t, i) => h('div', { class: `rowi${i === ui.sel ? ' sel' : ''}`, role: 'option', 'aria-selected': String(i === ui.sel), 'data-el': 'suggestion', onclick: () => useSuggestion(t) }, h('span', { class: 'ic' }, icon('spark', 15)), h('span', { class: 'lbl', text: t }), i === ui.sel ? h('span', { class: 'ic' }, icon('enter', 14)) : null)));
  }

  function sheetSteps() {
    return h('ol', { class: 'steps' }, ui.steps.map((s) => h('li', { class: s.state === 'now' ? 'now' : s.state === 'fail' ? 'fail' : '', 'data-el': 'step' }, (STEP_ICON[s.state] || STEP_ICON.done)(), h('span', null, s.label, s.detail ? h('span', { class: 'd', text: s.detail }) : null))));
  }

  function sheetDetails() {
    const c = ui.card.change; const v = c.version || {}; const r = ui.card.report;
    const checks = r ? [...(r.anchors || []).filter((a) => !a.found).map((a) => ({ ok: false, t: `Missing ${a.text ? `“${a.text}”` : a.description || a.selector}` })), ...(r.checks || []).map((k) => ({ ok: k.status === 'pass', t: k.description || `${k.type} ${k.selector || ''}`.trim() }))] : [];
    const codeBox = h('div', { hidden: true, style: 'display:flex;flex-direction:column;gap:8px' });
    const blocks = [v.css && ['CSS', v.css], v.js && ['JavaScript', v.js], ...(v.server || []).map((f) => [`Server · ${f.name}${f.schedule ? ` · ${f.schedule}` : ''}`, f.code])].filter(Boolean);
    return h('div', { class: 'detail', 'data-el': 'details' },
      h('p', { text: ui.card.summary || c.summary || '' }),
      checks.length ? h('div', { class: 'chips' }, checks.slice(0, 6).map((k) => h('span', { class: `chip ${k.ok ? 'ok' : 'bad'}` }, icon(k.ok ? 'check' : 'x', 12), k.t.slice(0, 48)))) : null,
      h('div', { class: 'chips' },
        h('span', { class: 'chip', title: L('Pages') }, (v.routes || ['**']).join(', ')),
        (v.server || []).length ? h('span', { class: 'chip' }, `${v.server.length} server function${v.server.length === 1 ? '' : 's'}`) : null,
        blocks.length ? h('button', { class: 'chip', 'data-el': 'show-code', onclick: (e) => { codeBox.hidden = !codeBox.hidden; if (!codeBox.hidden && !codeBox.firstChild) for (const [label, code] of blocks) { const p = h('pre', { 'aria-label': label }); p.append(highlight(`// ${label}\n${code}`)); codeBox.append(p); } e.currentTarget.classList.toggle('ok', !codeBox.hidden); } }, icon('code', 12), 'Code') : null),
      codeBox,
      core.owner ? h('p', { style: 'font-size:12.5px;color:var(--faint)', text: L('You own this app: once kept, you can apply it for everyone or promote it to code from your changes.') }) : null);
  }

  function sheetQuestion() {
    const c = ui.card;
    return h('div', { 'data-el': 'question' },
      h('div', { class: 'q', text: c.question }),
      (c.options || []).map((o, i) => h('div', { class: 'rowi', role: 'button', 'data-el': 'option', onclick: () => reply(o) }, h('kbd', { text: String(i + 1), style: 'margin-left:0' }), h('span', { class: 'lbl', text: o }))));
  }

  function sheetCannot() {
    return h('div', { class: 'detail' }, rich(ui.card.reason), ui.card.request ? h('p', { style: 'color:var(--text)', text: `Request: ${plain(ui.card.request)}` }) : null);
  }

  // Agent text may use light markdown. Render bold, inline code, paragraphs and lists with DOM nodes
  // (never innerHTML), and strip the markers where only one plain line fits.
  function plain(text) { return String(text || '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^\s*[-*]\s+/gm, '').replace(/\s+/g, ' ').trim(); }
  function inline(line) {
    const out = [];
    for (const part of String(line).split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
      if (!part) continue;
      if (part.startsWith('**') && part.endsWith('**')) out.push(h('strong', { text: part.slice(2, -2) }));
      else if (part.startsWith('`') && part.endsWith('`')) out.push(h('code', { text: part.slice(1, -1) }));
      else out.push(document.createTextNode(part));
    }
    return out;
  }
  function rich(text) {
    const frag = document.createDocumentFragment();
    for (const block of String(text || '').trim().split(/\n{2,}/)) {
      const lines = block.split('\n');
      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) frag.appendChild(h('ul', null, lines.map((l) => h('li', null, inline(l.replace(/^\s*[-*]\s+/, ''))))));
      else frag.appendChild(h('p', null, lines.flatMap((l, i) => (i ? [h('br'), ...inline(l)] : inline(l)))));
    }
    return frag;
  }
  function splitAnswer(text) {
    const t = plain(text);
    const m = t.match(/^(.{8,140}?[.!?])\s+(.*)$/);
    return m ? { first: m[1], rest: m[2] } : { first: t.length > 140 ? t.slice(0, 139) + '…' : t, rest: '' };
  }

  // ---------- changes ----------
  function statusOf(c) {
    if (c.live && c.live.preview) return 'preview';
    if (!c.enabled) return 'off';
    if (c.live && c.live.state === 'crashed') return 'crashed';
    if (c.status === 'repairing') return 'repairing';
    if (c.status === 'broken' || c.status === 'needs-attention') return 'broken';
    if (c.live && (c.live.state === 'active' || c.live.state === 'waiting')) return 'active';
    return 'idle';
  }
  const DOT = { active: 'active', idle: 'idle', off: 'off', crashed: 'bad', broken: 'warn', repairing: 'warn', preview: 'info' };
  const META = { idle: 'Other page', off: 'Off', crashed: 'Error', broken: 'Needs repair', repairing: 'Repairing', preview: 'Preview' };

  function sheetChanges() {
    const all = core.changes();
    const mine = all.filter((c) => c.scope !== 'global');
    const global = all.filter((c) => c.scope === 'global');
    const head = h('div', { class: 'head' }, h('span', { class: 'h', text: L('Your changes') }), h('span', { class: 'sp' }),
      iconBtn(core.paused ? 'eye' : 'pause', core.paused ? 'Resume my changes' : 'Pause my changes', async () => { await core.pause(!core.paused); renderSheet(); }, { on: core.paused, el: 'pause' }),
      iconBtn('more', 'More', (e) => { e.stopPropagation(); ui.menu = !ui.menu; renderBar(); }, { el: 'more' }));
    if (!mine.length && !global.length) return h('div', null, head, h('div', { class: 'empty', text: L('Nothing yet. Ask for a change and it will live here.') }));
    return h('div', { 'data-el': 'changes-list' }, head, mine.map((c) => changeRow(c, false)), global.length ? [h('div', { class: 'head', 'data-el': 'owner-section' }, h('span', { class: 'h', text: L('Everyone') })), global.map((c) => changeRow(c, true))] : null);
  }

  function changeRow(c, isGlobal) {
    const st = statusOf(c);
    const on = isGlobal ? !c.hidden : c.enabled;
    if (ui.confirm === c.id) {
      return h('div', { class: 'rowi sel', 'data-el': 'change-row' }, h('span', { class: 'lbl', text: `Delete “${c.title}”?` }),
        h('button', { class: 'btn sec', onclick: () => { ui.confirm = null; renderSheet(); } }, 'Cancel'),
        h('button', { class: 'btn danger', 'data-el': 'confirm-delete', onclick: async () => { await core.remove(c.id); ui.confirm = null; toast('Deleted.'); renderSheet(); renderBar(); } }, 'Delete'));
    }
    let label;
    if (ui.editing === c.id) {
      label = h('input', { class: 'edit', value: c.title, 'aria-label': L('Name') });
      const save = async () => { const t = label.value.trim(); ui.editing = null; if (t && t !== c.title) await core.rename(c.id, t); renderSheet(); };
      label.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') save(); if (e.key === 'Escape') { ui.editing = null; renderSheet(); } });
      label.addEventListener('blur', save);
      setTimeout(() => { label.focus(); label.select(); }, 0);
    } else label = h('span', { class: 'lbl', text: c.title, title: c.summary || c.title, ondblclick: () => { if (!isGlobal || core.owner) { ui.editing = c.id; renderSheet(); } } });
    const routes = c.version && c.version.routes;
    const elsewhere = st === 'idle' && routes && !matchRoute(routes, location);
    const acts = h('div', { class: 'acts' },
      (!isGlobal || core.owner) ? iconBtn('refine', 'Refine', (e) => { e.stopPropagation(); ui.refine = { id: c.id, title: c.title }; ui.sheet = null; renderBar(); renderSheet(); input.focus(); }, { el: 'act-refine' }) : null,
      (!isGlobal || core.owner) ? iconBtn('history', 'History', async (e) => { e.stopPropagation(); ui.expanded = ui.expanded === c.id ? null : c.id; if (ui.expanded) ui.versions = (await core.versions(c.id)).versions; renderSheet(); }, { el: 'act-history' }) : null,
      core.owner && !isGlobal ? iconBtn('globe', 'Apply for everyone', async (e) => { e.stopPropagation(); try { await core.makeGlobal(c.id); toast('Applied for everyone.', 'ok'); await core.refresh(); renderSheet(); } catch (err) { toast(err.message, 'bad'); } }, { el: 'act-global' }) : null,
      core.owner ? iconBtn('branch', 'Promote to code', async (e) => { e.stopPropagation(); try { const r = await core.promote(c.id); toast(L('Building it on {branch}', { branch: r.branch }), 'ok', 6000); } catch (err) { toast(err.message, 'bad', 6000); } }, { el: 'act-promote' }) : null,
      !isGlobal && !core.owner ? iconBtn('globe', 'Suggest for everyone', async (e) => { e.stopPropagation(); try { await core.suggest(c.id); toast('Suggested to the app owner.', 'ok'); } catch (err) { toast(err.message, 'bad'); } }, { el: 'act-suggest' }) : null,
      (!isGlobal || core.owner) ? iconBtn('trash', 'Delete', (e) => { e.stopPropagation(); ui.confirm = c.id; renderSheet(); }, { el: 'act-delete' }) : null);
    const sw = h('button', { class: 'sw', role: 'switch', 'data-el': 'toggle', 'aria-checked': String(on), 'aria-label': `${on ? 'Turn off' : 'Turn on'} ${c.title}`, onclick: async (e) => {
      e.stopPropagation();
      try { if (isGlobal) await core.setHidden(c.id, on); else await core.setEnabled(c.id, !on); } catch (err) { toast(err.message, 'bad'); }
      renderSheet(); renderBar();
    } });
    const meta = st !== 'active' ? (elsewhere ? (routes || []).join(', ') : META[st] || '') : '';
    const row = h('div', { class: `rowi${ui.expanded === c.id ? ' sel' : ''}`, 'data-el': 'change-row', 'data-id': c.id, tabindex: '0' },
      h('span', { class: `dot ${DOT[st] || 'idle'}`, title: META[st] || 'On' }), label, meta ? h('span', { class: 'meta', text: meta }) : null, acts, sw);
    const box = [row];
    if (ui.expanded === c.id && ui.versions) {
      box.push(h('div', { class: 'sub-list' }, ui.versions.slice(0, 8).map((v) => h('div', { class: 'rowi', 'data-el': 'version' },
        h('span', { class: 'lbl', text: `v${v.version} · ${v.reason || 'edit'}` }), h('span', { class: 'meta', text: ago(v.createdAt) }),
        v.version === (c.version && c.version.version) ? h('span', { class: 'meta', style: 'color:var(--ok)', text: L('live') }) : iconBtn('restore', L('Restore v{version}', { version: v.version }), async () => { await core.restore(c.id, v.version); ui.expanded = null; toast(L('Restored v{version}.', { version: v.version }), 'ok'); renderSheet(); })))));
    }
    return box;
  }

  function sheetInbox() {
    const list = core.state.notifications;
    const head = h('div', { class: 'head' }, h('span', { class: 'h', text: L('Notifications') }));
    if (!list.length) return h('div', null, head, h('div', { class: 'empty', text: L('No notifications.') }));
    return h('div', { 'data-el': 'inbox-list' }, head, list.slice(0, 40).map((n) => {
      const row = h('div', { class: `rowi${ui.expanded === n.id ? ' sel' : ''}`, onclick: () => { ui.expanded = ui.expanded === n.id ? null : n.id; if (!n.read) core.markRead(n.id); renderSheet(); renderBar(); } },
        h('span', { class: `dot ${n.read ? 'off' : 'active'}` }), h('span', { class: 'lbl', text: n.title }), h('span', { class: 'meta', text: ago(n.createdAt) }));
      return ui.expanded === n.id && n.body ? [row, h('div', { class: 'detail' }, h('p', { text: n.body, style: 'white-space:pre-wrap' }))] : row;
    }));
  }

  // ---------- runs ----------
  function reset() { ui.mode = 'input'; ui.card = null; ui.run = null; ui.steps = []; ui.sheet = null; clearInterval(tick); renderBar(); renderSheet(); if (ui.open) input.focus(); }

  async function send() {
    const text = input.value.trim();
    if (!text) return;
    if (ui.mode === 'question') { reply(text); return; }
    if (!core.state.session) { toast('Liquid is offline right now.', 'warn'); return; }
    if (ui.card && ui.card.type === 'proposal' && ui.run && !ui.refine) { try { await ui.run.discard(); } catch (_) {} }
    tell('request', { refine: !!ui.refine });
    ui.mode = 'working'; ui.sheet = null; ui.card = null; ui.prompt = text; ui.lastPrompt = text; ui.startedAt = Date.now();
    ui.steps = [{ key: 'ctx', label: 'Reading the page', state: 'now' }];
    input.value = ''; grow();
    startTick(); renderBar(); renderSheet();
    try {
      const picked = ui.picked && ui.picked.el && ui.picked.el.isConnected ? ui.picked.el : null;
      const run = await core.startRun({ prompt: text, changeId: ui.refine ? ui.refine.id : null, picked });
      ui.picked = null;
      attach(run);
    } catch (e) {
      ui.mode = 'error'; ui.card = { type: 'error', message: e.message }; clearInterval(tick); renderBar();
    }
  }

  let tick = null;
  function startTick() { clearInterval(tick); tick = setInterval(() => { const t = barEl.querySelector('[data-el=elapsed]'); if (t) t.textContent = `${Math.round((Date.now() - ui.startedAt) / 1000)}s`; }, 1000); }

  function attach(run, resumed) {
    ui.run = run;
    if (resumed) { ui.mode = 'working'; ui.startedAt = Date.now(); ui.prompt = run.meta.prompt; ui.steps = [{ key: 'resume', label: 'Continuing', state: 'now' }]; startTick(); }
    run.on((type, data) => onEvent(run, type, data));
    renderBar();
  }

  function setStep(key, label, state, detail) {
    for (const s of ui.steps) if (s.state === 'now' && s.key !== key) s.state = 'done';
    const ex = ui.steps.find((s) => s.key === key);
    if (ex) { ex.state = state; if (label) ex.label = label; if (detail !== undefined) ex.detail = detail; }
    else ui.steps.push({ key, label, state, detail });
  }

  function onEvent(run, type, data) {
    if (run !== ui.run) return;
    if (type === 'step') setStep(data.key || `s${ui.steps.length}`, data.label, data.state === 'done' ? 'done' : data.state === 'fail' ? 'fail' : 'now', data.detail);
    else if (type === 'status' && data.status === 'queued' && data.label) setStep('queue', data.label, 'now');
    else if (type === 'proposal') setStep(`test${data.attempt || 1}`, data.attempt > 1 ? 'Testing the fix' : 'Testing in your browser', 'now', data.change.title);
    else if (type === 'verified') {
      const r = data.report;
      const k = ui.steps.filter((s) => s.key.startsWith('test')).pop()?.key || 'test1';
      setStep(k, r.ok ? 'Tested in your browser' : r.offPage ? 'Not on this page, so not tested' : 'Found a problem, fixing it', r.ok || r.offPage ? 'done' : 'fail');
      ui.lastReport = r;
    } else if (type === 'question') { ui.mode = 'question'; ui.card = { type: 'question', ...data }; ui.sheet = 'question'; clearInterval(tick); if (!ui.open) open(); }
    else if (type === 'reply-ack') { ui.mode = 'working'; ui.sheet = null; setStep(`reply${Date.now()}`, 'Continuing', 'now'); startTick(); }
    else if (type === 'cannot') { ui.mode = 'cannot'; ui.card = { type: 'cannot', ...data }; ui.sheet = null; clearInterval(tick); }
    else if (type === 'answer') { clearInterval(tick); for (const s of ui.steps) if (s.state === 'now') s.state = 'done'; ui.mode = 'answer'; ui.card = { type: 'answer', text: data.text }; ui.sheet = splitAnswer(data.text).rest || /\n/.test(data.text.trim()) ? 'answer' : null; if (!ui.open) open(); }
    else if (type === 'done') {
      clearInterval(tick);
      for (const s of ui.steps) if (s.state === 'now') s.state = 'done';
      if (data.change || run.proposal) { ui.mode = 'result'; ui.card = { type: 'proposal', change: data.change || run.proposal, summary: data.summary, report: data.report || ui.lastReport }; ui.sheet = null; }
      else { reset(); toast(data.summary || 'Done.'); return; }
    } else if (type === 'error') { clearInterval(tick); ui.mode = 'error'; ui.card = { type: 'error', message: data.message }; ui.sheet = null; }
    else if (type === 'cancelled') { reset(); return; }
    renderBar(); renderSheet();
  }

  async function keep(btn) {
    const run = ui.run; const c = ui.card && ui.card.change;
    if (!run || !c) return;
    if (btn) btn.disabled = true;
    try { await run.keep(); tell('kept', { id: c.id, title: c.title }); toast('Kept · only you see it', 'ok'); ui.refine = null; reset(); }
    catch (err) { toast(L('Couldn’t keep it: {error}', { error: err.message }), 'bad'); if (btn) btn.disabled = false; }
  }
  async function undo() { const run = ui.run; const c = ui.card && ui.card.change; if (run) await run.discard(); tell('undone', c ? { id: c.id, title: c.title } : {}); reset(); toast('Undone.'); }
  async function reply(text) {
    if (!String(text).trim() || !ui.run) return;
    input.value = ''; grow();
    ui.mode = 'working'; ui.sheet = null; setStep(`reply${Date.now()}`, 'Continuing', 'now', text); startTick(); renderBar(); renderSheet();
    try { await ui.run.reply(text); } catch (e) { ui.mode = 'error'; ui.card = { type: 'error', message: e.message }; renderBar(); }
  }
  async function sendRequest(btn) {
    if (btn) btn.disabled = true;
    try { await core.sendRequest(ui.card.request || ui.prompt, ui.run && ui.run.id); toast('Sent to the developer.', 'ok'); reset(); }
    catch (e) { toast(e.message, 'bad'); if (btn) btn.disabled = false; }
  }

  // ---------- element picker ----------
  let picking = false;
  function startPicker() {
    if (picking) return;
    picking = true;
    const wasOpen = ui.open;
    shell.classList.remove('open');
    const box = h('div', { class: 'pick-box' }); const tag = h('div', { class: 'pick-tag' });
    const hint = h('div', { class: 'pick-hint' }, icon('target', 15), 'Click what you mean', h('kbd', { text: L('Esc') }));
    shell.append(box, tag, hint);
    let current = null;
    const target = (e) => { const t = e.composedPath().find((n) => n.nodeType === 1 && n !== host && !(n.closest && n.closest(`[${UI_ATTR}]`))); return t && t !== document.documentElement && t !== document.body ? t : null; };
    const move = (e) => {
      const t = target(e); if (!t || t === current) return; current = t;
      const r = t.getBoundingClientRect();
      Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      tag.textContent = describeEl(t);
      Object.assign(tag.style, { left: `${Math.max(8, Math.min(r.left, innerWidth - 300))}px`, top: `${r.top > 30 ? r.top - 28 : r.bottom + 6}px` });
    };
    const block = (e) => { if (!e.composedPath().includes(host)) { e.preventDefault(); e.stopPropagation(); } };
    const done = (el) => {
      picking = false;
      for (const [t, f] of [['mousemove', move], ['click', click], ['keydown', key], ['mousedown', block], ['mouseup', block], ['pointerdown', block]]) document.removeEventListener(t, f, true);
      box.remove(); tag.remove(); hint.remove();
      if (el) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || text;
        const label = name ? `${el.tagName.toLowerCase()} “${name.length > 22 ? `${name.slice(0, 21)}…` : name}”` : el.tagName.toLowerCase();
        ui.picked = { el, label, desc: `${describeEl(el)}\n${stableSelector(el)}` };
      }
      if (wasOpen || el) open(); else renderBar();
    };
    const click = (e) => { if (e.composedPath().includes(host)) return; e.preventDefault(); e.stopPropagation(); done(target(e)); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } };
    for (const [t, f] of [['mousemove', move], ['click', click], ['keydown', key], ['mousedown', block], ['mouseup', block], ['pointerdown', block]]) document.addEventListener(t, f, true);
  }

  // ---------- core events ----------
  core.on('changes', () => { if (ui.open) { renderBar(); if (ui.sheet === 'changes') renderSheet(); } renderOrb(); });
  core.on('notifications', () => { if (ui.open) { renderBar(); if (ui.sheet === 'inbox') renderSheet(); } renderOrb(); });
  core.on('session', () => { renderBar(); renderSheet(); });
  core.on('toast', (t) => toast(t.message, t.tone || 'info', t.duration || 3800));
  core.on('resume', (runs) => { if (!ui.run && runs.length) attach(runs[runs.length - 1], true); });
  // The widget is built when the browser is idle: a request that resumed before then is picked up here.
  if (core.state.runs && core.state.runs.size && !ui.run) { const live = Array.from(core.state.runs.values()); attach(live[live.length - 1], true); }
  core.on('route', () => { if (ui.open && (ui.sheet === 'changes' || ui.sheet === 'suggest')) renderSheet(); });

  // No orb (data-orb="false"): the shortcut and Liquid.open() still work, for apps with their own button.
  if (settings.orb === false) { orb.hidden = true; tip.hidden = true; }
  // Routes the owner excluded (data-exclude): Liquid steps aside entirely.
  core.on('excluded', (ex) => { if (ex && ui.open) close(); host.style.display = ex ? 'none' : ''; });
  if (core.excluded) host.style.display = 'none';

  // ---------- where Liquid lives ----------
  // Normally on <html>, outside the app's own tree. A modal <dialog> makes everything outside it inert and
  // fullscreen shows a single element, so while one is open Liquid moves inside it, and into the top layer above
  // it where the browser supports popovers (unclipped, positioned against the viewport). A focus trap that pulls
  // focus back out of Liquid (Radix, MUI, focus-trap, Bootstrap) is followed into its container the same way.
  // shown: laid out, not visibility:hidden, not fully transparent (modals that stay mounted while closed)
  const visible = (el) => { if (!el || !el.isConnected || !el.getClientRects().length) return false; const st = getComputedStyle(el); return st.visibility !== 'hidden' && Number(st.opacity) > 0; };
  const TRAP = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-focus-lock-disabled="false"], .modal.show';
  let trapped = null; // a container seen holding focus while Liquid was open
  function container() {
    let modal = null;
    try { const m = document.querySelectorAll('dialog:modal'); modal = m[m.length - 1] || null; } catch (_) { /* :modal is not supported */ }
    if (!modal) { const m = document.querySelectorAll('[aria-modal="true"]'); for (let i = m.length - 1; i >= 0 && !modal; i--) if (visible(m[i])) modal = m[i]; }
    if (!modal && trapped) { if (visible(trapped)) modal = trapped; else trapped = null; }
    if (modal) return modal;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    return fs && !/^(VIDEO|IFRAME|CANVAS|IMG|EMBED|OBJECT)$/.test(fs.tagName) ? fs : null;
  }
  function place() {
    if (destroyed || !document.documentElement) return;
    const target = container();
    const parent = target || document.documentElement;
    const focused = root.activeElement;
    const moved = host.parentNode !== parent;
    if (moved) parent.appendChild(host);
    if (target && typeof host.showPopover === 'function') {
      try { if (host.getAttribute('popover') !== 'manual') host.setAttribute('popover', 'manual'); if (!host.matches(':popover-open')) host.showPopover(); } catch (_) { /* not in the top layer, still usable */ }
    } else if (host.hasAttribute('popover')) {
      try { host.hidePopover(); } catch (_) {}
      host.removeAttribute('popover');
    }
    if (focused && focused.isConnected && root.activeElement !== focused) { try { focused.focus({ preventScroll: true }); } catch (_) {} }
    // Moving (or the browser entering fullscreen) can drop focus to the page body; an open bar takes it back,
    // but never from an element of the app that has it.
    else if (moved && ui.open && (ui.mode === 'input' || ui.mode === 'question') && (!document.activeElement || document.activeElement === document.body)) { try { input.focus({ preventScroll: true }); } catch (_) {} }
  }
  // Focus was taken back by the app: follow it into the container that holds it, then take focus again.
  function followTrap() {
    if (!ui.open || picking || root.activeElement) return;
    const a = document.activeElement;
    const c = a && a !== host && a !== document.body && a.closest ? a.closest(TRAP) : null;
    if (!c || c === host.parentNode) return;
    trapped = c; place();
    if (ui.mode === 'input' || ui.mode === 'question') input.focus();
  }
  if (document.documentElement) place(); else listen(document, 'DOMContentLoaded', place, { once: true });
  for (const type of ['close', 'cancel', 'toggle', 'fullscreenchange', 'webkitfullscreenchange']) listen(document, type, () => setTimeout(place, 0), true);
  const mountTimer = setInterval(() => { if (!document.hidden) place(); }, 1000);

  renderBar(); renderSheet();
  return {
    open, close, toast, host,
    configure(opts = {}) {
      if ('theme' in opts) { settings.theme = opts.theme; applyTheme(); }
      if ('accent' in opts) { settings.accent = opts.accent; applyAccent(opts.accent); }
    },
    destroy() { destroyed = true; clearInterval(mountTimer); clearInterval(avoidTimer); clearInterval(tick); window.removeEventListener('resize', avoid); for (const off of offs.splice(0)) off(); host.remove(); },
  };
}
