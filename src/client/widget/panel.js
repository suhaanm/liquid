// The Liquid widget's panel: the floating command bar and the sheet that slides up above it. The bar morphs between
// states (typing, working, result, question, needs-developer, error); a sheet slides up above it only when a list or
// detail is needed. Keyboard, screen readers, input methods, translation, high contrast and reduced motion are
// first-class: focus follows the bar from state to state, every state change is announced, every string is translatable.
//
// This is a second file, liquid.panel.js, which liquid.js loads the first time the panel opens (see widget.js and
// load-script.js). It imports nothing liquid.js already has: the widget hands it everything else when it mounts (the
// words, the element builder, the core, the shadow root and, for the owner's confirmation, the built-ins liquid.js took
// when it loaded). It never takes built-ins of its own: by now page scripts have run (scripts/build.mjs checks that the
// panel bundle contains only the panel's own files).
import { panelCss, fontFaces } from './panel-styles.js';
import { PANEL_ICONS } from './panel-icons.js';

// What the widget hands over (see panelContext in widget.js), for this file's helpers outside mountPanel.
let h; let fill; let L; let num; let cached; let currentLang; let icon; let queryAll; let isVisible; let addStyles;

const ago = (t) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000));
  const [v, unit] = s < 45 ? [0, 'second'] : s < 3600 ? [Math.round(s / 60), 'minute'] : s < 86400 ? [Math.round(s / 3600), 'hour'] : [Math.round(s / 86400), 'day'];
  const f = cached('rel', () => new Intl.RelativeTimeFormat(currentLang(), { numeric: 'auto', style: 'narrow' }));
  return f ? f.format(-v, unit) : v ? `${v}${unit[0]}` : L('now');
};
const secs = (n) => { const f = cached('sec', () => new Intl.NumberFormat(currentLang(), { style: 'unit', unit: 'second', unitDisplay: 'narrow' })); return f ? f.format(n) : `${n}s`; };
// Digits in any script the person may type (1, ١, ۱, १, ১, １) as numbers.
const digitOf = (ch) => { const cp = String(ch || '').codePointAt(0); for (const z of [0x30, 0x660, 0x6f0, 0x966, 0x9e6, 0xff10]) if (cp >= z && cp <= z + 9) return cp - z; return -1; };

function highlight(code) {
  const frag = document.createDocumentFragment();
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\b(const|let|var|function|return|if|else|for|of|in|while|await|async|new|try|catch|finally|throw|typeof|null|undefined|true|false|this|class|break|continue|switch|case|default)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)(?=\s*\()/g;
  let last = 0; let m;
  while ((m = re.exec(code))) {
    if (m.index > last) frag.append(code.slice(last, m.index));
    frag.append(h('span', { class: m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'n' : 'f', raw: m[0] }));
    last = m.index + m[0].length;
  }
  frag.append(code.slice(last));
  return frag;
}

const codeBlock = (label, code, el) => { const p = h('pre', { 'aria-label': label, tabindex: '0', 'data-el': el }); p.append(highlight(`// ${label}\n${code}`)); return p; };

function suggestionsFor() {
  try {
    const out = [];
    if (queryAll('>>> table, >>> [role="grid"], >>> [role="table"]').some(isVisible)) out.push('Add a column showing…', 'Export this table to CSV', 'Highlight rows where…');
    if (queryAll('>>> aside, >>> nav').some(isVisible)) out.push('Hide the sidebar');
    if (queryAll('>>> input[type="search"], >>> input[placeholder*="earch" i]').length) out.push('Press / to focus search');
    const m = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
    if (m && (Number(m[0]) + Number(m[1]) + Number(m[2])) / 3 > 170) out.push('Add a dark mode');
    out.push('Make the text a little larger');
    return [...new Set(out)].slice(0, 4);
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

// Elements a person can choose with the keyboard while pointing at something, in page order.
const PICKABLE = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'a[href]', 'button', 'input', 'select', 'textarea', 'label', 'img', 'svg', 'video', 'canvas', 'table', 'th', 'td', 'form', 'fieldset', 'nav', 'aside', 'header', 'footer', 'main', 'section', 'article', 'figure', 'dialog', '[role]'].map((s) => `>>> ${s}`).join(', ');

// The Geist @font-face rules live in the page (a shadow root can't declare fonts): one sheet, however many times the
// widget is mounted (Liquid.destroy() then init() again, hot reloads), removed when the last widget is destroyed.
let fontSheet = null; let fontText = ''; let fontUsers = 0;
function useFonts(text) {
  if (fontSheet && fontText !== text) { fontSheet.remove(); fontSheet = null; }
  if (fontSheet) { if (fontSheet.ensure) fontSheet.ensure(); } else { fontSheet = addStyles(document, text, 'liquid-fonts'); fontText = text; }
  fontUsers++;
  let released = false;
  return () => { if (released) return; released = true; if (--fontUsers <= 0 && fontSheet) { fontSheet.remove(); fontSheet = null; fontUsers = 0; } };
}

export function mountPanel(x) {
  // (read once, here: nothing below hands `x` to anything else)
  const { core, settings, host, root, shell, ui, orb, tip, LB, hasLabel, isMac, ime, SAFE, real, addEvt, removeEvt, openWindow, UI_ATTR, describeEl, stableSelector, matchRoute, toast, placeToasts, renderOrb, statusOf, canAsk, brandImg, brandIcon, shortcutText, inPage, excluded, followTrap, tell, clearToasts } = x;
  ({ h, fill, L, num, cached, currentLang, icon, queryAll, isVisible, addStyles } = x);
  x.addIcons(PANEL_ICONS);
  const sheet = addStyles(root, panelCss, 'panel');
  // Listeners on the page, removed again by destroy()
  const offs = [() => sheet.remove()]; let destroyed = false;
  const listen = (target, type, fn, opts) => { addEvt(target, type, fn, opts); offs.push(() => removeEvt(target, type, fn, opts)); };
  // Fonts must be declared at document level to be usable inside the shadow root. They load when the panel first
  // opens (people who never open it download no fonts; the orb's hint uses the system monospace). Pages with a strict
  // Content-Security-Policy usually block fonts from other origins, and asking anyway only fills the app's console with
  // violations, so those get the system font stack instead (`fonts: true` forces Geist).
  let fontsAsked = false;
  const loadFonts = () => {
    if (fontsAsked) return; fontsAsked = true;
    try {
      if (shouldLoadFonts(settings)) {
        offs.push(useFonts(fontFaces(settings.server)));
        listen(document, 'securitypolicyviolation', (e) => { if (/^font-src|^default-src/.test(e.violatedDirective || e.effectiveDirective || '') && String(e.blockedURI || '').includes('/fonts/geist')) { try { localStorage.setItem('liquid:fonts-blocked', '1'); } catch (_) {} } });
      }
    } catch (_) {}
  };
  // Screen readers hear what the bar is doing here (working, the result, a question, an error). Made when the panel
  // first opens: until then Liquid adds nothing to the page's accessibility tree but the orb (the app's own
  // getByRole('status') and ARIA snapshots stay as they were).
  let sr = null;
  const liveRegion = () => { if (!sr) { sr = h('div', { class: 'sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'data-el': 'announce' }); shell.append(sr); } return sr; };
  // The on-screen keyboard: keep the dock above it (visualViewport shrinks while it is open).
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const onVv = () => { const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop); shell.style.setProperty('--kb', `${Math.round(kb)}px`); shell.style.setProperty('--vvh', `${Math.round(vv.height)}px`); };
    listen(vv, 'resize', onVv); listen(vv, 'scroll', onVv); onVv();
  }

  Object.assign(ui, { sheet: null, menu: false, picked: null, refine: null, run: null, steps: [], card: null, startedAt: 0, prompt: '', lastPrompt: '', expanded: null, editing: null, confirm: null, publish: null, sel: -1, suggestions: [], focusNext: null });

  // ---------- announcements ----------
  let sayTimer = null;
  // `unless`: skip it when focus has just moved to that element, which reads out the same thing.
  function say(text, unless) {
    const sr = liveRegion();
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => {
      const a = root.activeElement;
      if (unless && a && a.getAttribute('data-el') === unless) return;
      sr.textContent = '';
      sayTimer = setTimeout(() => { sr.textContent = text; }, 40); // a repeated message is announced again
    }, 120);
  }
  let saidStep = 0;
  const sayStep = () => { const now = currentStep(); if (!now || Date.now() - saidStep < 3000) return; saidStep = Date.now(); say(stepText(now), 'status'); };

  // ---------- dock ----------
  // Built on first use: people who never open Liquid pay for the orb only.
  const sheetEl = h('div', { class: 'sheet glass', part: 'sheet', 'data-el': 'sheet', hidden: true });
  const barEl = h('div', { class: 'bar glass', part: 'bar', role: 'group' });
  // Closed, the dock is inert: not focusable and not read out, though it stays in place for the open animation.
  const dock = h('div', { class: 'dock', role: inPage() ? 'region' : 'dialog', 'data-el': 'dock', inert: true }, sheetEl, barEl);
  // (measured again once the panel has slid up and the sheet has risen into place: toasts sit fully above them)
  shell.addEventListener('transitionend', (e) => { if (e.target === dock) placeToasts(); });
  shell.addEventListener('animationend', (e) => { if (e.target === sheetEl) placeToasts(); });
  let built = false;
  const build = () => { if (built) return; built = true; shell.insertBefore(dock, shell.querySelector('.toasts')); };
  const setShown = (on) => { shell.classList.toggle('open', on); if (on) dock.removeAttribute('inert'); else dock.setAttribute('inert', ''); };

  const input = h('textarea', { rows: 1, part: 'input', 'data-el': 'input', spellcheck: 'true', 'aria-autocomplete': 'list' });
  // Grows with its text; never while closed (reading scrollHeight there would lay out the page for nothing).
  const grow = () => { if (!ui.open || !built) return; input.style.height = 'auto'; input.style.height = `${Math.min(110, input.scrollHeight)}px`; };
  let quietFocus = false;
  input.addEventListener('input', () => { grow(); refreshSend(); if (ui.mode === 'input') { ui.sheet = input.value.trim() ? (ui.sheet === 'suggest' ? null : ui.sheet) : (ui.sheet || 'suggest'); ui.sel = -1; renderSheet(); } });
  input.addEventListener('focus', () => { if (!quietFocus && ui.mode === 'input' && !input.value.trim() && !ui.sheet) { ui.sheet = 'suggest'; renderSheet(); } });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (ime(e)) return;
    if (ui.sheet === 'suggest' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const n = ui.suggestions.length; if (!n) return;
      ui.sel = e.key === 'ArrowDown' ? (ui.sel + 1) % n : (ui.sel - 1 + n) % n;
      renderSheet(); return;
    }
    // Up from an empty answer field goes to the question's options, just above it.
    if (ui.mode === 'question' && e.key === 'ArrowUp' && !input.value) {
      const opts = sheetEl.querySelectorAll('[data-el=option]');
      if (opts.length) { e.preventDefault(); focusEl(opts[opts.length - 1]); }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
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
    const s = L(t);
    input.value = s.endsWith('…') ? `${s.slice(0, -1)} ` : s;
    grow(); refreshSend(); ui.sheet = null; ui.sel = -1; renderSheet(); input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  // paused by an admin: the session's answer (or the core's, after a push): null, "everyone" or "all"
  // (core.state.adminPause, kept by the core from the session answer and pushes; older cores: the session answer)
  const adminPaused = () => { const st = core.state; const v = st.adminPause !== undefined ? st.adminPause : st.session && st.session.paused; return v === 'everyone' || v === 'all' ? v : null; };
  // features.askRoutes: asking only on these pages (checked again on every route change; see canAsk in widget.js)
  const askRoutes = () => { const r = core.state.features && core.state.features.askRoutes; return Array.isArray(r) && r.length ? r : null; };
  // Owners: how many other owners must approve a change before everyone gets it (policy.everyone.approvals).
  const approvalsNeeded = () => Math.max(0, Number(core.state.features && core.state.features.approvals) || 0);

  // The panel's words that depend on the language (the widget does the orb's and its tip's).
  function renderStatic(name) {
    barEl.setAttribute('aria-label', LB('Liquid'));
    dock.setAttribute('aria-label', name);
    input.setAttribute('aria-label', L('Describe a change'));
    setPlaceholder();
  }

  // ---------- focus ----------
  // The bar is rebuilt as it changes state, so focus inside Liquid is carried over: to the same control when it is
  // still there, else to the natural one for the new state (the status while working, the result when it arrives,
  // the field for a question). Focus that is in the app stays in the app.
  const DEFAULT = { input: 'input', question: 'input', working: 'status', result: 'proposal', cannot: 'cannot', answer: 'answer', error: 'retry' };
  const keyOf = (el) => { if (!el || !el.getAttribute) return null; const row = el.closest('[data-id]'); return { el: el.getAttribute('data-el'), id: row ? row.getAttribute('data-id') : null }; };
  function find(k) {
    if (!k || !k.el) return null;
    const sel = `[data-el="${k.el}"]`;
    if (k.id) { const row = dock.querySelector(`[data-id="${CSS.escape(k.id)}"]`); return row ? (row.matches(sel) ? row : row.querySelector(sel)) : null; }
    return dock.querySelector(sel);
  }
  const defaultTarget = () => barEl.querySelector(`[data-el="${DEFAULT[ui.mode]}"]`) || barEl.querySelector('button:not([disabled])') || input;
  function focusEl(el) {
    if (!el || !el.isConnected) return;
    quietFocus = el === input;
    try { el.focus({ preventScroll: true }); } catch (_) {} finally { quietFocus = false; }
  }
  const focusDefault = () => focusEl(asking ? asking.el.querySelector('[data-el=ask-cancel]') : ui.mode === 'question' || (ui.mode === 'input' && canAsk()) ? input : defaultTarget());
  // Where focus should go after the next render (cleared once this task is over).
  let focusNextTimer = null;
  const focusSoon = (k) => { ui.focusNext = k; clearTimeout(focusNextTimer); focusNextTimer = setTimeout(() => { ui.focusNext = null; }, 0); };
  const focusState = () => { const a = root.activeElement; return { inside: !!a && dock.contains(a), key: keyOf(a) }; };
  function settle(before) {
    if (!ui.open || picking) return;
    if (ui.focusNext) { const t = find(ui.focusNext); if (t) { ui.focusNext = null; focusEl(t); return; } }
    const a = root.activeElement;
    if (before.inside && !(a && dock.contains(a))) focusEl(find(before.key) || defaultTarget());
  }

  // ---------- open / close ----------
  // how: { fromOrb } (opened from the orb with the keyboard: focus goes back to it on close), { focusBefore } (what had
  // focus when the person asked to open it, before the panel had loaded).
  let focusBefore = null; let openedFromOrb = false;
  function open(prompt, quiet, how = {}) {
    liveRegion(); loadFonts();
    if (!ui.open) {
      focusBefore = how.focusBefore !== undefined ? how.focusBefore : document.activeElement && document.activeElement !== host ? document.activeElement : null;
      if (how.fromOrb) openedFromOrb = true;
      if (!quiet) tell('open', {});
    }
    ui.open = true; build(); setShown(true); orb.setAttribute('aria-expanded', 'true'); tip.classList.remove('on');
    if (typeof prompt === 'string' && prompt && canAsk()) input.value = prompt;
    // without asking, the panel is the list of changes
    if (!canAsk() && ui.mode === 'input' && !ui.sheet) { ui.sheet = 'changes'; loadPending(); }
    x.place();
    renderBar(); renderSheet();
    if (quiet) return; // shown inside the app's container: never takes focus by itself
    // focus now, while the tap or key that opened the panel is still running (iOS raises the keyboard only then);
    // the timer below takes it again if the app's focus handling moved it
    const typing = () => !asking && ((ui.mode === 'input' && canAsk()) || ui.mode === 'question');
    if (typing()) { try { input.focus({ preventScroll: true }); } catch (_) {} }
    // (not once the panel moved on: a request sent in those 40 ms, and the person back in the app, keep their focus)
    const m = ui.mode;
    setTimeout(() => {
      if (!ui.open) return;
      if (ui.mode === m) {
        if (typing()) input.focus();
        else if (!(root.activeElement && dock.contains(root.activeElement))) focusDefault();
      }
      setTimeout(followTrap, 90);
    }, 40);
  }
  function close() {
    if (asking) { for (const [, r] of asks.splice(0)) r(false); asking.finish(false, true); }
    ui.dash = false;
    // Inside the app's container the panel stays: closing only puts away menus and sheets and hands focus back.
    if (inPage()) {
      ui.menu = false; ui.publish = null; if (ui.sheet && ui.sheet !== 'question' && (canAsk() || ui.sheet !== 'changes')) ui.sheet = null;
      const back = focusBefore && focusBefore.isConnected && focusBefore !== document.body ? focusBefore : null;
      focusBefore = null;
      if (back) { if (root.activeElement && root.activeElement.blur) root.activeElement.blur(); try { back.focus({ preventScroll: true }); } catch (_) {} }
      else if (root.activeElement) focusSoon(keyOf(root.activeElement));
      renderBar(); renderSheet(); return;
    }
    if (ui.open) tell('close', {});
    // hand keyboard focus back to the page so its own shortcuts work again (or to the orb, if that opened Liquid)
    if (root.activeElement && root.activeElement.blur) root.activeElement.blur();
    if (focusBefore && focusBefore.isConnected && focusBefore !== document.body) { try { focusBefore.focus({ preventScroll: true }); } catch (_) {} }
    else if (openedFromOrb && !orb.hidden) { try { orb.focus({ preventScroll: true }); } catch (_) {} }
    focusBefore = null; openedFromOrb = false;
    ui.open = false; ui.menu = false; if (ui.sheet === 'suggest') ui.sheet = null;
    setShown(false); orb.setAttribute('aria-expanded', 'false');
    renderSheet(); renderOrb();
  }

  // The control that opened each sheet, for focus to return to when the sheet closes.
  const OPENER = { changes: 'changes', inbox: 'inbox', steps: 'status', details: 'proposal', cannot: 'cannot', answer: 'answer' };
  function escape() {
    if (asking) { asking.finish(false); return; }
    if (ui.menu) { closeMenu(true); return; }
    if (ui.publish) { focusSoon({ el: 'act-global', id: ui.publish }); ui.publish = null; renderSheet(); return; }
    if (ui.editing || ui.confirm) { focusSoon({ el: ui.editing ? 'name' : 'act-delete', id: ui.editing || ui.confirm }); ui.editing = ui.confirm = null; renderSheet(); return; }
    if (ui.sheet && ui.sheet !== 'question') {
      const from = ui.sheet;
      ui.sheet = null; ui.dash = false; ui.expanded = ui.editing = ui.confirm = null;
      if (from === 'suggest') { renderSheet(); return; }
      focusSoon({ el: OPENER[from] }); renderBar(); renderSheet(); return;
    }
    close();
  }
  // The shortcut opens or closes; inside a container it moves focus into the panel and back out.
  const toggle = () => (inPage() ? (root.activeElement ? close() : (focusBefore = document.activeElement !== host ? document.activeElement : null, focusDefault())) : ui.open ? close() : open());

  // Escape and ⌘↵ while the panel is open (the widget's own keydown listener hands them over, after the shortcut).
  function onKey(e) {
    if (!ui.open || picking || ime(e)) return;
    const inside = e.composedPath().includes(host);
    if (e.key === 'Escape' && inside) { e.preventDefault(); escape(); }
    if (ui.mode === 'result' && inside && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); keep(null, e); }
  }

  // ---------- the bar ----------
  // `label` is the tooltip; `extra.name`, when given, is what a screen reader hears instead (already translated).
  // (a count badge is drawn by CSS from data-n, not as text: the button's name already says it — "Your changes (2)" —
  // and visible text that isn't part of the name breaks WCAG 2.5.3, label in name)
  const iconBtn = (name, label, onclick, extra = {}) => h('button', { type: 'button', class: `ico${extra.on ? ' on' : ''}`, 'aria-label': extra.name || L(label), title: L(label), onclick, 'data-el': extra.el, 'aria-expanded': extra.expanded, 'aria-haspopup': extra.popup, 'aria-pressed': extra.pressed }, icon(name, 17), extra.badge != null && extra.badge !== 0 ? h('span', { class: `n${extra.hot ? ' hot' : ''}`, 'data-n': num(extra.badge), 'aria-hidden': 'true' }) : null);

  function renderBar() {
    if (!built) { if (!ui.open && ui.mode === 'input') { renderOrb(); return; } build(); }
    const before = focusState();
    const parts = [];
    const safe = core.state.safeMode;
    if (ui.mode === 'input' || ui.mode === 'question') {
      const markName = safe ? 'shield' : ui.mode === 'question' ? 'info' : 'logo';
      parts.push(h('div', { class: `mark${safe ? ' warn' : ''}`, title: safe ? L('Safe mode: your changes are off') : null }, markName === 'logo' && brandIcon() ? brandImg(20) : icon(markName, 18, { stroke: 1.9 })));
      const tags = [];
      if (ui.picked) tags.push(h('span', { class: 'tag mono', title: ui.picked.desc }, h('span', { raw: ui.picked.label }), h('button', { type: 'button', 'data-el': 'unpick', 'aria-label': L('Remove element'), onclick: () => { ui.picked = null; focusSoon({ el: 'input' }); renderBar(); } }, icon('x', 12))));
      if (ui.refine) tags.push(h('span', { class: 'tag', title: L('Refining this change') }, icon('refine', 12), h('span', { raw: ui.refine.title }), h('button', { type: 'button', 'data-el': 'unrefine', 'aria-label': L('Stop refining'), onclick: () => { ui.refine = null; setPlaceholder(); focusSoon({ el: 'input' }); renderBar(); } }, icon('x', 12))));
      if (!canAsk() && ui.mode === 'input') {
        // no field: what this panel is, and the lists that still work
        parts.push(h('div', { class: 'result', 'data-el': 'no-ask' }, h('span', { class: 'ttl', text: 'Your changes' }), h('span', { class: 'sub', text: 'Asking for new changes isn’t available here' })));
        const changes = core.changes().filter((c) => !(c.scope === 'global' && c.hidden)).length;
        const unread = core.state.notifications.filter((n) => !n.read).length;
        parts.push(iconBtn('layers', 'Your changes', () => setSheet('changes'), { on: ui.sheet === 'changes', badge: changes || null, el: 'changes', expanded: String(ui.sheet === 'changes'), name: changes ? L('Your changes ({n})', { n: changes }) : null }));
        if (core.state.notifications.length) parts.push(iconBtn('bell', 'Notifications', () => setSheet('inbox'), { on: ui.sheet === 'inbox', badge: unread || null, hot: unread > 0, el: 'inbox', expanded: String(ui.sheet === 'inbox'), name: unread ? L('Notifications ({n} unread)', { n: unread }) : null }));
        if (ui.menu) parts.push(menu());
        fill(barEl, parts); syncCombo(); settle(before); renderOrb();
        return;
      }
      parts.push(h('div', { class: 'field' }, tags, input));
      setPlaceholder();
      if (ui.mode === 'question') input.setAttribute('aria-describedby', 'lq-q'); else input.removeAttribute('aria-describedby');
      if (ui.mode === 'input') {
        const changes = core.changes().filter((c) => !(c.scope === 'global' && c.hidden)).length;
        const unread = core.state.notifications.filter((n) => !n.read).length;
        parts.push(iconBtn('target', 'Point at something', (e) => startPicker(e.detail === 0), { on: !!ui.picked, el: 'point' }));
        parts.push(iconBtn('layers', 'Your changes', () => setSheet('changes'), { on: ui.sheet === 'changes', badge: changes || null, el: 'changes', expanded: String(ui.sheet === 'changes'), name: changes ? L('Your changes ({n})', { n: changes }) : null }));
        if (core.state.notifications.length) parts.push(iconBtn('bell', 'Notifications', () => setSheet('inbox'), { on: ui.sheet === 'inbox', badge: unread || null, hot: unread > 0, el: 'inbox', expanded: String(ui.sheet === 'inbox'), name: unread ? L('Notifications ({n} unread)', { n: unread }) : null }));
      }
      const sendLabel = ui.mode === 'question' ? 'Answer' : 'Make the change';
      sendBtn = h('button', { type: 'button', class: 'go', 'data-el': 'send', 'aria-label': L(sendLabel), title: ui.mode === 'question' ? L('Answer') : `${L('Make the change')} (↵)`, onclick: () => send() }, icon('send', 17, { stroke: 2.2 }));
      parts.push(sendBtn);
      refreshSend();
    } else if (ui.mode === 'working') {
      const now = currentStep();
      parts.push(h('div', { class: 'mark busy' }, brandIcon() ? brandImg(20) : icon('logo', 18)));
      parts.push(h('button', { type: 'button', class: 'status', 'data-el': 'status', title: L('Show steps'), 'aria-expanded': String(ui.sheet === 'steps'), onclick: () => setSheet('steps') }, h('span', { class: 'txt', raw: now ? stepText(now) : L('Working') }), h('span', { class: 't', 'data-el': 'elapsed', 'aria-hidden': 'true', raw: secs(Math.round((Date.now() - ui.startedAt) / 1000)) })));
      parts.push(iconBtn('stop', 'Stop', async () => { const r = ui.run; reset(); if (r) await r.cancel(); toast(L('Stopped.')); }, { el: 'stop' }));
    } else if (ui.mode === 'result') {
      const c = ui.card.change; const r = ui.card.report; const ok = r && r.ok;
      parts.push(h('div', { class: `mark ${ok ? 'ok' : r && r.offPage ? '' : 'warn'}` }, icon(ok ? 'ok' : r && r.offPage ? 'info' : 'warn', 19)));
      parts.push(h('button', { type: 'button', class: 'result', 'data-el': 'proposal', title: L('Details'), 'aria-expanded': String(ui.sheet === 'details'), onclick: () => setSheet('details') },
        h('span', { class: 'ttl', 'data-el': 'title', raw: c.title }),
        h('span', { class: `sub ${ok ? 'ok' : r && !r.offPage ? 'warn' : ''}`, 'data-el': 'tested', raw: subline(r, c) })));
      parts.push(iconBtn('refine', 'Refine', () => { ui.refine = { id: c.id, title: c.title }; ui.mode = 'input'; ui.sheet = null; focusSoon({ el: 'input' }); renderBar(); renderSheet(); input.focus(); }, { el: 'refine' }));
      parts.push(h('button', { type: 'button', class: 'btn sec', 'data-el': 'undo', onclick: () => undo(), title: L('Undo') }, icon('undo', 15), h('span', { class: 'label', text: 'Undo' })));
      parts.push(h('button', { type: 'button', class: 'btn pri', 'data-el': 'keep', onclick: (e) => keep(e.currentTarget, e), title: `${L('Keep')} (${isMac ? '⌘' : 'Ctrl'}↵)`, 'aria-keyshortcuts': isMac ? 'Meta+Enter' : 'Control+Enter' }, icon('check', 15, { stroke: 2.2 }), h('span', { text: 'Keep' })));
    } else if (ui.mode === 'cannot') {
      parts.push(h('div', { class: 'mark warn' }, icon('info', 19)));
      parts.push(h('button', { type: 'button', class: 'result', 'data-el': 'cannot', 'aria-expanded': String(ui.sheet === 'cannot'), onclick: () => setSheet('cannot') }, h('span', { class: 'ttl', text: 'This needs the app’s developer' }), h('span', { class: 'sub', raw: plain(ui.card.reason) })));
      parts.push(iconBtn('x', 'Dismiss', () => reset(), { el: 'dismiss' }));
      parts.push(h('button', { type: 'button', class: 'btn pri', 'data-el': 'send-request', onclick: (e) => sendRequest(e.currentTarget) }, icon('mail', 15), h('span', { text: 'Send request' })));
    } else if (ui.mode === 'answer') {
      const { first, rest } = splitAnswer(ui.card.text);
      parts.push(h('div', { class: 'mark' }, icon('info', 19)));
      // With the full answer open above, the bar keeps just its first sentence.
      parts.push(h('button', { type: 'button', class: 'result', 'data-el': 'answer', title: L('Read all'), 'aria-expanded': String(ui.sheet === 'answer'), onclick: () => setSheet('answer') }, h('span', { class: 'ttl', raw: first }), rest && ui.sheet !== 'answer' ? h('span', { class: 'sub', raw: rest }) : null));
      parts.push(iconBtn('x', 'Dismiss', () => reset(), { el: 'dismiss' }));
      parts.push(h('button', { type: 'button', class: 'btn sec', 'data-el': 'reply', onclick: () => { reset(); input.focus(); } }, icon('send', 15), h('span', { class: 'label', text: 'Ask something else' })));
    } else if (ui.mode === 'error') {
      parts.push(h('div', { class: 'mark bad' }, icon('alert', 19)));
      parts.push(h('div', { class: 'result', 'data-el': 'error' }, h('span', { class: 'ttl', text: 'That didn’t work' }), h('span', { class: 'sub', raw: errorText(ui.card) })));
      parts.push(iconBtn('x', 'Dismiss', () => reset(), { el: 'dismiss' }));
      if (ui.lastPrompt) parts.push(h('button', { type: 'button', class: 'btn sec', 'data-el': 'retry', onclick: () => { input.value = ui.lastPrompt; reset(); send(); } }, icon('restore', 15), h('span', { class: 'label', text: 'Try again' })));
    }
    if (ui.menu) parts.push(menu());
    fill(barEl, parts);
    if (ui.mode === 'input' || ui.mode === 'question') grow();
    syncCombo();
    settle(before);
    renderOrb();
  }

  // Server messages can carry a template and values (messageKey / labelKey with their vars) beside the English text:
  // an app that translated the template gets its own words, everyone else the server's English.
  const errorText = (c) => (c.key && hasLabel(c.key) ? L(c.key, c.vars) : L(c.message || 'Something went wrong'));
  const stepText = (s) => (s.lk && hasLabel(s.lk) ? L(s.lk, s.lv) : L(s.label || 'Working'));
  const currentStep = () => [...ui.steps].reverse().find((s) => s.state === 'now') || ui.steps[ui.steps.length - 1];

  function subline(r, c) {
    if (!r) return L('Previewing');
    if (r.offPage) return L('Built for {pages} · open it to preview', { pages: ((c.version && c.version.routes) || []).join(', ') });
    if (!r.ok) return L('Some checks did not pass');
    const n = (r.checks || []).filter((x) => x.status === 'pass').length;
    return n ? L('Tested on this page · {n} checks passed', { n }) : L('Tested on this page');
  }

  function setPlaceholder() {
    input.placeholder = L(ui.mode === 'question' ? 'Or type an answer…' : ui.refine ? 'What should change about it?' : core.state.safeMode ? 'Safe mode is on' : 'Change anything…');
  }

  function setSheet(name) { ui.sheet = ui.sheet === name ? null : name; ui.menu = false; ui.dash = false; ui.expanded = ui.editing = ui.confirm = ui.publish = null; if (ui.sheet === 'changes') loadPending(); renderBar(); renderSheet(); }

  // ---------- menu ----------
  // A real menu: arrow keys, Home and End move between its items, Escape or Tab closes it and returns to "More".
  function menu() {
    const item = (props, ...kids) => h('button', { type: 'button', class: 'rowi', tabindex: '-1', ...props }, kids);
    const m = h('div', { class: 'menu glass', role: 'menu', 'data-el': 'menu', 'aria-label': L('More') },
      item({ role: 'menuitemcheckbox', 'aria-checked': String(core.paused), 'data-el': 'menu-pause', onclick: async () => { await core.pause(!core.paused); closeMenu(true); renderSheet(); toast(L(core.paused ? 'Your changes are paused.' : 'Your changes are back on.')); } }, h('span', { class: 'ic' }, icon('pause', 15)), h('span', { class: 'lbl', text: 'Pause my changes' }), h('span', { class: `sw${core.paused ? ' on' : ''}`, 'aria-hidden': 'true' })),
      item({ role: 'menuitem', 'data-el': 'menu-safe', onclick: () => core.setSafeMode(!core.state.safeMode) }, h('span', { class: 'ic' }, icon('shield', 15)), h('span', { class: 'lbl', text: core.state.safeMode ? 'Leave safe mode' : 'Reload in safe mode' })),
      core.owner ? item({ role: 'menuitem', 'data-el': 'menu-dashboard', onclick: (e) => { closeMenu(true); openDashboard(e); } }, h('span', { class: 'ic' }, icon('external', 15)), h('span', { class: 'lbl', text: 'Owner dashboard' })) : null,
      h('div', { class: 'divider', role: 'separator' }),
      h('div', { class: 'rowi hint', 'aria-hidden': 'true' }, h('span', { class: 'lbl', raw: LB('Open Liquid') }), h('kbd', { raw: shortcutText() })));
    m.addEventListener('pointerdown', (e) => e.stopPropagation());
    m.addEventListener('keydown', (e) => {
      if (ime(e)) return;
      const items = [...m.querySelectorAll('[role^="menuitem"]')];
      const i = items.indexOf(root.activeElement);
      const go = (j) => { e.preventDefault(); focusEl(items[(j + items.length) % items.length]); };
      if (e.key === 'ArrowDown') go(i + 1);
      else if (e.key === 'ArrowUp') go(i < 0 ? items.length - 1 : i - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(items.length - 1);
      else if (e.key === 'Tab') { e.preventDefault(); closeMenu(true); }
    });
    return m;
  }
  function toggleMenu() {
    ui.menu = !ui.menu;
    if (ui.menu) focusSoon({ el: 'menu-pause' }); else focusSoon({ el: 'more' });
    renderBar(); if (ui.sheet === 'changes') renderSheet();
  }
  function closeMenu(back) { ui.menu = false; if (back) focusSoon({ el: 'more' }); renderBar(); if (ui.sheet === 'changes') renderSheet(); }

  // ---------- the sheet ----------
  function renderSheet() {
    if (!built) return;
    const before = focusState();
    let content = null;
    if (asking) content = asking.el;
    else if (ui.open) {
      if (ui.sheet === 'suggest' && ui.mode === 'input' && !input.value.trim()) content = sheetSuggest();
      else if (ui.sheet === 'changes') content = sheetChanges();
      else if (ui.sheet === 'inbox') content = sheetInbox();
      else if (ui.sheet === 'steps' && ui.mode === 'working') content = sheetSteps();
      else if (ui.sheet === 'details' && ui.mode === 'result') content = sheetDetails();
      else if (ui.sheet === 'question' && ui.mode === 'question') content = sheetQuestion();
      else if (ui.sheet === 'cannot' && ui.mode === 'cannot') content = sheetCannot();
      else if (ui.sheet === 'answer' && ui.mode === 'answer') content = h('div', { class: 'detail answer', 'data-el': 'answer-text' }, rich(ui.card.text));
    }
    // An admin paused Liquid for this app (POST /v1/admin/pause): owners see why their changes are not there.
    const paused = adminPaused();
    const adminNote = !asking && ui.open && core.owner && paused
      ? h('div', { class: 'notice', 'data-el': 'admin-paused', role: 'status' }, icon('pause', 15), h('span', { raw: `${LB('Liquid is paused by an admin')}: ${L(paused === 'all' ? 'no changes run for anyone.' : 'changes for everyone are off.')}` }))
      : null;
    const notice = !asking && ui.open && ui.mode === 'input' && (core.state.safeMode || core.paused) && ui.sheet !== 'changes'
      ? h('div', { class: 'notice', 'data-el': 'safe-banner' }, icon(core.state.safeMode ? 'shield' : 'pause', 15), core.state.safeMode ? 'Safe mode: your changes are off.' : 'Your changes are paused.', h('span', { class: 'sp' }), h('button', { type: 'button', class: 'btn sec', 'data-el': 'notice-action', onclick: async () => { if (core.state.safeMode) core.setSafeMode(false); else { await core.pause(false); renderSheet(); } } }, core.state.safeMode ? 'Turn off' : 'Resume'))
      : null;
    // (the server takes changes for everyone only from the dashboard: said with a way there)
    const dashNote = !asking && ui.open && ui.dash
      ? h('div', { class: 'notice', 'data-el': 'publish-dashboard', role: 'status' }, icon('globe', 15), h('span', null, h('strong', { text: ui.dashAdmin ? 'Publishing needs an admin' : 'Publish from the dashboard' }), ' · ', L(ui.dashAdmin ? 'An admin applies changes for everyone, in the dashboard.' : 'This app takes changes for everyone only there.')), h('span', { class: 'sp' }), h('button', { type: 'button', class: 'btn sec', 'data-el': 'open-dashboard', onclick: openDashboard }, icon('external', 15), h('span', { text: 'Open the dashboard' })))
      : null;
    if (!content && !notice && !adminNote && !dashNote) { sheetEl.hidden = true; fill(sheetEl); placeToasts(); syncCombo(); settle(before); return; }
    sheetEl.hidden = false;
    fill(sheetEl, adminNote, dashNote, notice, content);
    syncCombo();
    settle(before);
    requestAnimationFrame(placeToasts);
  }
  // The field and its suggestions: the field keeps focus, the highlighted suggestion is its active descendant.
  function syncCombo() {
    const list = ui.open && ui.sheet === 'suggest' && sheetEl.querySelector('#lq-sug');
    if (list) input.setAttribute('aria-controls', 'lq-sug'); else input.removeAttribute('aria-controls');
    if (list && ui.sel >= 0 && list.querySelector(`#lq-sug-${ui.sel}`)) input.setAttribute('aria-activedescendant', `lq-sug-${ui.sel}`); else input.removeAttribute('aria-activedescendant');
  }

  function sheetSuggest() {
    ui.suggestions = suggestionsFor();
    return h('div', { role: 'listbox', id: 'lq-sug', 'aria-label': L('Suggestions') }, ui.suggestions.map((t, i) => h('div', { class: `rowi${i === ui.sel ? ' sel' : ''}`, role: 'option', id: `lq-sug-${i}`, 'aria-selected': String(i === ui.sel), 'data-el': 'suggestion', onclick: () => useSuggestion(t) }, h('span', { class: 'ic' }, icon('spark', 15)), h('span', { class: 'lbl', text: t }), i === ui.sel ? h('span', { class: 'ic' }, icon('enter', 14)) : null)));
  }

  function sheetSteps() {
    return h('ol', { class: 'steps', 'aria-label': L('Steps') }, ui.steps.map((s) => h('li', { class: s.state === 'now' ? 'now' : s.state === 'fail' ? 'fail' : '', 'data-el': 'step' }, (STEP_ICON[s.state] || STEP_ICON.done)(), h('span', null, h('span', { raw: stepText(s) }), s.detail ? h('span', { class: 'd', raw: s.detail }) : null))));
  }

  function sheetDetails() {
    const c = ui.card.change; const v = c.version || {}; const r = ui.card.report;
    const checks = r ? [...(r.anchors || []).filter((a) => !a.found).map((a) => ({ ok: false, t: a.text ? L('Missing “{text}”', { text: a.text }) : L('Missing {what}', { what: a.description || a.selector }) })), ...(r.checks || []).map((k) => ({ ok: k.status === 'pass', t: k.description || `${k.type} ${k.selector || ''}`.trim() }))] : [];
    const codeBox = h('div', { hidden: true, style: 'display:flex;flex-direction:column;gap:8px' });
    const blocks = [v.css && ['CSS', v.css], v.js && ['JavaScript', v.js], ...(v.server || []).map((f) => [f.schedule ? L('Server · {name} · {schedule}', { name: f.name, schedule: f.schedule }) : L('Server · {name}', { name: f.name }), f.code])].filter(Boolean);
    return h('div', { class: 'detail', 'data-el': 'details' },
      h('p', { raw: ui.card.summary || c.summary || '' }),
      checks.length ? h('ul', { class: 'chips', 'aria-label': L('Checks'), style: 'list-style:none;padding:0;margin:0' }, checks.slice(0, 6).map((k) => h('li', { class: `chip ${k.ok ? 'ok' : 'bad'}` }, icon(k.ok ? 'check' : 'x', 12), h('span', { class: 'sr', text: k.ok ? 'Passed:' : 'Failed:' }), h('span', { raw: k.t.slice(0, 48) })))) : null,
      h('div', { class: 'chips' },
        h('span', { class: 'chip', title: L('Pages') }, h('span', { raw: pagesText(v.routes) })),
        (v.server || []).length ? h('span', { class: 'chip', raw: L('{n} server functions', { n: v.server.length }) }) : null,
        blocks.length ? h('button', { type: 'button', class: 'chip', 'data-el': 'show-code', 'aria-expanded': 'false', onclick: (e) => { codeBox.hidden = !codeBox.hidden; if (!codeBox.hidden && !codeBox.firstChild) codeBox.append(...blocks.map(([l, x]) => codeBlock(l, x))); e.currentTarget.classList.toggle('ok', !codeBox.hidden); e.currentTarget.setAttribute('aria-expanded', String(!codeBox.hidden)); } }, icon('code', 12), 'Code') : null),
      codeBox,
      core.owner ? h('p', { style: 'font-size:12.5px;color:var(--faint)', text: 'You own this app: once kept, you can apply it for everyone or promote it to code from your changes.' }) : null);
  }

  // A question's options are buttons: Tab or the arrow keys move between them, their number picks one, and an
  // answer typed as just that number picks it too.
  function sheetQuestion() {
    const c = ui.card; const opts = c.options || [];
    const onKey = (e) => {
      if (ime(e)) return;
      const btns = [...sheetEl.querySelectorAll('[data-el=option]')];
      const i = btns.indexOf(e.currentTarget);
      const d = digitOf(e.key);
      if (d >= 1 && d <= opts.length && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); reply(opts[d - 1]); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); focusEl(btns[i + 1] || input); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); focusEl(btns[Math.max(0, i - 1)]); }
      else if (e.key === 'Home') { e.preventDefault(); focusEl(btns[0]); }
      else if (e.key === 'End') { e.preventDefault(); focusEl(btns[btns.length - 1]); }
    };
    return h('div', { 'data-el': 'question' },
      h('div', { class: 'q', id: 'lq-q', raw: c.question }),
      opts.length ? h('div', { role: 'group', 'aria-labelledby': 'lq-q' }, opts.map((o, i) => h('button', { type: 'button', class: 'rowi', 'data-el': 'option', 'data-id': `o${i}`, 'aria-keyshortcuts': i < 9 ? String(i + 1) : null, onclick: () => reply(o), onkeydown: onKey }, h('kbd', { raw: num(i + 1), style: 'margin-inline-start:0', 'aria-hidden': 'true' }), h('span', { class: 'lbl', raw: o })))) : null);
  }

  function sheetCannot() {
    return h('div', { class: 'detail' }, rich(ui.card.reason), ui.card.request ? h('p', { style: 'color:var(--text)', raw: L('Request: {text}', { text: plain(ui.card.request) }) }) : null);
  }

  // Agent text may use light markdown. Render bold, inline code, paragraphs and lists with DOM nodes
  // (never innerHTML), and strip the markers where only one plain line fits.
  function plain(text) { return String(text || '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/^\s*[-*]\s+/gm, '').replace(/\s+/g, ' ').trim(); }
  function inline(line) {
    const out = [];
    for (const part of String(line).split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
      if (!part) continue;
      if (part.startsWith('**') && part.endsWith('**')) out.push(h('strong', { raw: part.slice(2, -2) }));
      else if (part.startsWith('`') && part.endsWith('`')) out.push(h('code', { raw: part.slice(1, -1) }));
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
    const m = t.match(/^(.{8,140}?[.!?。！？])\s*(.+)$/u);
    return m ? { first: m[1], rest: m[2] } : { first: t.length > 140 ? `${[...t].slice(0, 139).join('')}…` : t, rest: '' };
  }

  // ---------- changes ----------
  const DOT = { active: 'active', idle: 'idle', off: 'off', crashed: 'bad', broken: 'warn', repairing: 'warn', preview: 'info' };
  const META = { idle: 'Other page', off: 'Off', crashed: 'Error', broken: 'Needs repair', repairing: 'Repairing', preview: 'Preview' };

  // "**" (every page) in words; other patterns as they are
  const pagesText = (routes) => (!routes || !routes.length || (routes.length === 1 && routes[0] === '**') ? L('Every page') : routes.join(', '));
  // Changes waiting for other owners' approval before everyone gets them: id → approvals still needed.
  const pending = new Map();
  function loadPending() {
    if (!core.owner || !approvalsNeeded() || !core.api || typeof core.api.get !== 'function') return;
    core.api.get('/v1/admin/approvals').then((r) => {
      pending.clear();
      for (const a of (r && r.approvals) || []) pending.set(a.changeId, Math.max(1, (Number(a.approvalsNeeded) || 1) - ((a.approvals || []).length)));
      if (ui.open && ui.sheet === 'changes') renderSheet();
    }).catch(() => {});
  }
  const waitingFor = (r) => Math.max(1, (Number(r.approvalsNeeded) || approvalsNeeded() || 1) - ((r.approvals || []).length));

  // ---------- owner powers ----------
  // An owner power (a change for everyone, a restore or delete of one) needs a person's own click on Liquid's own button,
  // on Liquid as it is shown: a real click being dispatched to that very button (not a script's, not one replayed), and
  // at its point Liquid itself, fully opaque, with no filter, blend mode or clip, and nothing but shifts (no scale or
  // rotation) between it and the screen: from the button up to Liquid's element when it is in the top layer, else up to
  // the page's root, with nothing of the page's after it on the same layer. A key press or an assistive technology's click
  // (detail 0) is checked at the button's centre. `also`: more of Liquid that must be readable; `more`: further checks.
  function realClick(e, btn, also, more) {
    let ok = false;
    try { ok = shown(e, btn, also) && (!more || more()); } catch (_) {}
    if (!ok && real(e)) toast(LB('Liquid can’t do that while something covers it.'), 'warn');
    return ok;
  }
  const SHIFT = /^matrix\(1, 0, 0, 1, [-\d.e]+, [-\d.e]+\)$/;
  function shown(e, btn, also) {
    if (!real(e) || SAFE.current(e) !== btn || !SAFE.contains(btn, SAFE.target(e))) return false;
    const r = SAFE.rect(btn); const mid = !SAFE.detail(e);
    const x = mid ? r.left + r.width / 2 : SAFE.x(e); const y = mid ? r.top + r.height / 2 : SAFE.y(e);
    let top = false; try { top = SAFE.matches(host, ':popover-open'); } catch (_) { /* no top layer */ }
    let o = 1;
    for (let n = btn; n;) {
      const st = SAFE.style(n); const v = (k) => SAFE.val(st, k); const tf = v('transform');
      o *= Number(v('opacity'));
      if (v('visibility') !== 'visible' || v('filter') !== 'none' || v('mix-blend-mode') !== 'normal' || v('clip-path') !== 'none' || (n !== btn && tf !== 'none' && !SHIFT.test(tf))) return false;
      if (n === host && top) break;
      const p = SAFE.up(n); const t = p && SAFE.type(p);
      n = t === 11 ? SAFE.hostOf(p) : t === 1 ? p : null;
    }
    for (const el of also || []) {
      const st = SAFE.style(el); const c = /rgba\(.*,\s*([\d.]+)\)$/.exec(SAFE.val(st, 'color'));
      if ((c && Number(c[1]) < 0.6) || parseFloat(SAFE.val(st, 'font-size')) < 9 || Number(SAFE.val(st, 'opacity')) < 0.9 || !SAFE.rect(el).height) return false;
    }
    const hr = SAFE.rootOf(host);
    return o >= 0.9 && (SAFE.type(hr) === 11 ? SAFE.rootAt(hr, x, y) : SAFE.docAt(document, x, y)) === host && SAFE.contains(btn, SAFE.rootAt(root, x, y)) && (top || !SAFE.next(host));
  }
  const own = (fn) => (e) => { if (realClick(e, e.currentTarget)) fn(e); };
  // The owner dashboard (its address carries the owner's session: opened on a person's click, never put in the page).
  // (from "Publish from the dashboard": at the change, as the server's answer names it)
  const openDashboard = (e) => {
    if (!real(e)) return;
    const to = typeof ui.dash === 'string' && /#(\/[^#]*)$/.exec(ui.dash);
    const go = (x) => openWindow(to ? `${x}${x.includes('#') ? '&' : '#'}go=${encodeURIComponent(to[1])}` : x, '_blank', 'noopener');
    const u = core.dashboardUrl(); if (u && u.then) u.then(go); else go(u);
  };
  // This app takes changes for everyone only from the dashboard, or only from an admin (policy everyone.publishFrom:
  // 403 publish-from-dashboard / publish-needs-admin, with the dashboard's address of the change).
  const fromDashboard = (err) => {
    const code = err && (err.code || (err.data && err.data.code));
    if (code !== 'publish-from-dashboard' && code !== 'publish-needs-admin') return false;
    ui.dash = (err.data && err.data.url) || true; ui.dashAdmin = code === 'publish-needs-admin'; ui.publish = null; focusSoon({ el: 'open-dashboard' }); renderSheet();
    say(L(ui.dashAdmin ? 'Publishing needs an admin' : 'Publish from the dashboard'));
    return true;
  };

  // What a change does, for its owner to see before it reaches everyone: pages, server functions, CSS, JavaScript.
  // The code shown is the server's (GET /v1/admin/changes/:id: its current version, or the one named), never a copy the
  // page could have rewritten; until it is here, Confirm waits.
  function changeFacts(v) {
    if (!v) return h('p', { class: 'facts-wait', text: 'Loading what it does…' });
    const blocks = [v.css && ['CSS', v.css], v.js && ['JavaScript', v.js], ...(v.server || []).filter((f) => f.code).map((f) => [L('Server · {name}', { name: f.name }), f.code])].filter(Boolean);
    return [h('div', { class: 'chips' }, h('span', { class: 'chip', title: L('Pages') }, h('span', { raw: pagesText(v.routes) })), (v.server || []).length ? h('span', { class: 'chip', raw: L('{n} server functions', { n: v.server.length }) }) : null),
      blocks.length ? blocks.map(([label, code]) => codeBlock(label, code, 'publish-code')) : h('p', { text: 'This change has no code of its own.' })];
  }
  // → the version from the server (null when it can't say: the caller's own copy then)
  const serverVersion = (id, n) => (core.api && core.api.get ? core.api.get(`/v1/admin/changes/${encodeURIComponent(id)}`).then((r) => (n ? ((r && r.versions) || []).find((x) => x.version === n) : r && r.change && r.change.version) || null, () => null) : Promise.resolve(null));
  const fetched = new Map(); // change id → its server version for the review (or 'wait')
  function sheetPublish(c) {
    const n = approvalsNeeded();
    if (!fetched.has(c.id)) { fetched.set(c.id, 'wait'); serverVersion(c.id).then((v) => { fetched.set(c.id, v || c.version || {}); if (ui.publish === c.id) renderSheet(); }); }
    const v = fetched.get(c.id);
    const confirm = async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try {
        const r = await core.makeGlobal(c.id);
        if (r && r.pending) { const left = waitingFor(r); pending.set(c.id, left); toast(L('Waiting for {n} approvals', { n: left }), 'ok', 6000); say(L('Waiting for {n} approvals', { n: left })); }
        else { toast(L(r && r.existing ? 'It was already applied for everyone.' : 'Applied for everyone.'), 'ok'); await core.refresh(); }
        ui.publish = null; focusSoon({ el: 'act-global', id: c.id }); renderSheet();
      } catch (err) { btn.disabled = false; if (!fromDashboard(err)) toast(L(err.message), 'bad'); }
    };
    return h('div', { 'data-el': 'publish', role: 'group', 'aria-labelledby': 'lq-pub' },
      h('h2', { class: 'q', id: 'lq-pub', raw: L('Apply “{title}” for everyone?', { title: c.title }) }),
      h('div', { class: 'detail' },
        h('p', { raw: n ? L('{n} other owners must approve it before everyone gets it.', { n }) : L('Everyone using this app will get it.') }),
        changeFacts(v === 'wait' ? null : v),
        h('div', { class: 'acts-row' },
          h('button', { type: 'button', class: 'btn sec', 'data-el': 'publish-cancel', onclick: () => { ui.publish = null; focusSoon({ el: 'act-global', id: c.id }); renderSheet(); } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn pri', 'data-el': 'publish-confirm', disabled: v === 'wait', onclick: own(confirm) }, icon('globe', 15), h('span', { text: n ? 'Ask for approval' : 'Apply for everyone' })))));
  }

  // ---------- owner powers the page's code asks for ----------
  // Liquid.makeGlobal() and the other owner powers, called from the page's code, wait for the owner here
  // (core.confirmOwnerAction): a sheet says what would happen and that the page asked; only a real click on its Confirm
  // says yes, and only after half a second on screen (a click meant for the page, landing as the sheet appears, is no
  // yes) and once the server's copy of the code is shown. Cancel, Escape, closing Liquid, two minutes, a script changing
  // the sheet or Liquid's styles, or anything shown in the top layer after Liquid say no (the last: not this click).
  // While it asks, the panel can't be styled from the page (no ::part on its sheet and bar), Liquid is in the top layer,
  // and where the browser can tell (IntersectionObserver v2) Confirm must be fully visible and unobscured.
  // (kinds without words of their own: the title as the question, and Confirm)
  const ASK = { 'make-global': ['Apply “{title}” for everyone?', 'Apply for everyone'], 'keep-for-everyone': ['Keep “{title}” for everyone?', 'Keep for everyone'], restore: ['Restore “{title}” for everyone?', 'Restore'], remove: ['Delete “{title}” for everyone?', 'Delete'], approve: ['Approve “{title}”?', 'Approve'], reject: ['Reject “{title}”?', 'Reject'] };
  const asks = []; let asking = null;
  const confirmOwnerAction = (o) => new Promise((resolve) => { if (destroyed || excluded() || asks.length > 2) resolve(false); else { asks.push([o || {}, resolve]); if (!asking) nextAsk(); } });
  // the other elements in the top layer now (open popovers, modal dialogs, fullscreen)
  const otherTop = () => {
    const out = [];
    try { const l = SAFE.all(document, ':popover-open, dialog:modal'); for (let i = 0, n = SAFE.len(l); i < n; i++) if (l[i] !== host) out.push(l[i]); } catch (_) { /* no top layer */ }
    const fs = document.fullscreenElement || document.webkitFullscreenElement; if (fs) out.push(fs);
    return out;
  };
  // the fingerprint of Liquid's own styles (a page that rewrites a rule of them ends the question)
  const sheetSum = () => { let t = ''; try { const list = (SAFE.adopted && SAFE.adopted(root)) || []; for (let i = 0; i < list.length; i++) { const rules = SAFE.rules(list[i]); for (let j = 0, n = SAFE.rlen(rules); j < n; j++) t += SAFE.text(rules[j]); } } catch (_) { t = '?'; } return t; };
  function nextAsk() {
    const [{ kind, title, detail }, resolve] = asks.shift();
    const d = detail && typeof detail === 'object' ? detail : { text: detail };
    const c = d.change || core.changes().find((x) => x.id === d.changeId);
    const [q, yes] = ASK[kind] || ['{title}', 'Confirm'];
    const wasOpen = ui.open; const sum = sheetSum();
    let seen = null; let armed = false; let loaded = !d.changeId; // (IntersectionObserver v2's verdict, half a second, the server's code)
    const finish = (ok, stay) => {
      if (asking !== me) return;
      asking = null; clearTimeout(timer); SAFE.moOff(watch); if (io) SAFE.ioOff(io); resolve(ok);
      shell.classList.remove('asking'); sheetEl.setAttribute('part', 'sheet'); barEl.setAttribute('part', 'bar');
      if (asks.length) nextAsk(); else { renderSheet(); x.place(); if (!wasOpen && !stay && !inPage()) close(); }
    };
    const covered = () => { const now = otherTop(); if (!me.covered && now.every((x) => me.snap.includes(x))) return false; liftAsk(); return true; };
    const goLabel = h('span', { text: yes });
    const go = h('button', { type: 'button', class: 'btn pri', part: '', disabled: true, 'data-el': 'ask-confirm', onclick: (e) => { if (realClick(e, go, [heading, band, goLabel], () => sheetSum() === sum && (!io || seen === true) && !covered())) finish(true); } }, icon('check', 15, { stroke: 2.2 }), goLabel);
    const band = h('div', { class: 'ask-from', id: 'lq-ask-from' }, icon('shield', 15), h('span', { text: 'Asked by this page’s code' }), h('span', { class: 'host', raw: location.host || location.origin }));
    const heading = h('h2', { class: 'q', id: 'lq-ask', raw: L(q, { title: String(title || '') }) });
    // (until the server's copy is here: the core's own, for approvals and keeps, whose version it names)
    const facts = h('div', { class: 'detail', style: 'padding:0' }, d.changeId ? changeFacts(null) : null);
    const el = h('div', { role: 'alertdialog', 'aria-labelledby': 'lq-ask', 'aria-describedby': 'lq-ask-from', 'data-el': 'ask', translate: 'no' }, band, heading,
      h('div', { class: 'detail' }, d.text ? h('p', { raw: String(d.text) }) : null, facts,
        h('p', { class: 'ask-note', text: 'Confirm only if you started this yourself.' }),
        h('div', { class: 'acts-row' }, h('button', { type: 'button', class: 'btn sec', part: '', 'data-el': 'ask-cancel', onclick: () => finish(false) }, 'Cancel'), go)));
    const me = { el, finish, snap: [], covered: false };
    const watch = new SAFE.MO(() => finish(false));
    const quietly = (fn) => { fn(); SAFE.moTake(watch); };
    const arm = () => { if (asking === me && armed && loaded) quietly(() => { go.disabled = false; }); };
    SAFE.moOn(watch, el, { subtree: true, childList: true, attributes: true, characterData: true }); SAFE.moOn(watch, root, { childList: true });
    const io = SAFE.IO && SAFE.vis ? new SAFE.IO((es) => { seen = SAFE.vis(es[es.length - 1]); }, { trackVisibility: true, delay: 100 }) : null;
    if (io) SAFE.ioOn(io, go);
    asking = me;
    const timer = setTimeout(() => finish(false), 120000);
    setTimeout(() => { armed = true; arm(); }, 500);
    if (d.changeId) {
      const n = Number(d.version) || 0; const coreCopy = kind === 'approve' || kind === 'keep-for-everyone';
      (n || !coreCopy ? serverVersion(d.changeId, n) : Promise.resolve(null)).then((v) => {
        if (asking !== me) return;
        const shown = v || (kind === 'restore' && !n ? null : c && c.version);
        quietly(() => fill(facts, shown ? changeFacts(shown) : null)); loaded = true; arm();
      });
    }
    // (toasts about something else go: nothing sits on or competes with the question)
    shell.classList.add('asking'); sheetEl.removeAttribute('part'); barEl.removeAttribute('part');
    ui.menu = false; focusSoon({ el: 'ask-cancel' }); clearToasts();
    if (ui.open) { renderBar(); renderSheet(); } else open();
    liftAsk();
    say(`${heading.textContent} ${L('Asked by this page’s code')}`);
  }
  // Liquid at the top of the top layer, above whatever is there now (what opens later is caught by covered())
  function liftAsk() {
    if (!asking) return;
    try { const f = root.activeElement; if (host.getAttribute('popover') !== 'manual') host.setAttribute('popover', 'manual'); if (SAFE.matches(host, ':popover-open')) host.hidePopover(); host.showPopover(); if (f && root.activeElement !== f) f.focus({ preventScroll: true }); } catch (_) { /* no top layer: the z-index and nothing after Liquid */ }
    asking.snap = otherTop(); asking.covered = false;
  }

  function sheetChanges() {
    const publishing = ui.publish && core.changes().find((c) => c.id === ui.publish);
    if (publishing) return sheetPublish(publishing);
    const all = core.changes();
    const mine = all.filter((c) => c.scope !== 'global');
    const global = all.filter((c) => c.scope === 'global');
    const head = h('div', { class: 'head' }, h('h2', { class: 'h', text: 'Your changes' }), h('span', { class: 'sp' }),
      iconBtn(core.paused ? 'eye' : 'pause', core.paused ? 'Resume my changes' : 'Pause my changes', async () => { await core.pause(!core.paused); focusSoon({ el: 'pause' }); renderSheet(); }, { on: core.paused, el: 'pause' }),
      iconBtn('more', 'More', (e) => { e.stopPropagation(); toggleMenu(); }, { el: 'more', popup: 'menu', expanded: String(!!ui.menu) }));
    if (!mine.length && !global.length) return h('div', null, head, h('div', { class: 'empty', text: 'Nothing yet. Ask for a change and it will live here.' }));
    return h('div', { 'data-el': 'changes-list' }, head, h('div', { role: 'list' }, mine.map((c) => changeRow(c, false, all))), global.length ? [h('div', { class: 'head', 'data-el': 'owner-section' }, h('h2', { class: 'h', text: 'Everyone' })), h('div', { role: 'list' }, global.map((c) => changeRow(c, true, all)))] : null);
  }

  // a personal change whose copy for everyone exists already (N3): no second copy is offered
  const appliedForEveryone = (c, all) => (all || core.changes()).some((g) => g.scope === 'global' && g.sourceChange === c.id);
  function changeRow(c, isGlobal, all) {
    const st = statusOf(c);
    const on = isGlobal ? !c.hidden : c.enabled;
    const mayEdit = !isGlobal || core.owner;
    if (ui.confirm === c.id) {
      return h('div', { role: 'listitem' }, h('div', { class: 'rowi sel', 'data-el': 'change-row', 'data-id': c.id }, h('span', { class: 'lbl', raw: L('Delete “{title}”?', { title: c.title }) }),
        h('button', { type: 'button', class: 'btn sec', 'data-el': 'confirm-cancel', onclick: () => { ui.confirm = null; focusSoon({ el: 'act-delete', id: c.id }); renderSheet(); } }, 'Cancel'),
        h('button', { type: 'button', class: 'btn danger', 'data-el': 'confirm-delete', onclick: (isGlobal ? own : (f) => f)(async () => { await core.remove(c.id); ui.confirm = null; toast(L('Deleted.')); focusSoon({ el: 'changes' }); renderSheet(); renderBar(); }) }, 'Delete')));
    }
    let label;
    if (ui.editing === c.id) {
      label = h('input', { class: 'edit', value: c.title, 'aria-label': L('Name'), 'data-el': 'edit' });
      let finished = false;
      const finish = async (saveIt) => {
        if (finished) return; finished = true;
        const t = label.value.trim(); ui.editing = null; focusSoon({ el: 'name', id: c.id });
        if (saveIt && t && t !== c.title) await core.rename(c.id, t);
        focusSoon({ el: 'name', id: c.id }); renderSheet();
      };
      label.addEventListener('keydown', (e) => { e.stopPropagation(); if (ime(e)) return; if (e.key === 'Enter') { e.preventDefault(); finish(true); } if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
      // leaving the field saves it (Escape, handled by escape(), has already let go of it)
      label.addEventListener('blur', () => { if (ui.open && ui.editing === c.id) finish(true); });
      setTimeout(() => { label.focus(); label.select(); }, 0);
    } else if (mayEdit) {
      // Renamed with a double-click, or Enter on the focused name.
      const rename = () => { ui.editing = c.id; renderSheet(); };
      label = h('button', { type: 'button', class: 'lbl', 'data-el': 'name', title: c.summary || c.title, 'aria-label': L('Rename “{title}”', { title: c.title }), onclick: (e) => { if (e.detail === 0) rename(); }, ondblclick: rename }, h('span', { raw: c.title }));
    } else label = h('span', { class: 'lbl', raw: c.title, title: c.summary || c.title });
    const routes = c.version && c.version.routes;
    const elsewhere = st === 'idle' && routes && !matchRoute(routes, location);
    const named = (key) => L(key, { title: c.title });
    const acts = h('div', { class: 'acts' },
      mayEdit && canAsk() ? iconBtn('refine', 'Refine', (e) => { e.stopPropagation(); ui.refine = { id: c.id, title: c.title }; ui.sheet = null; focusSoon({ el: 'input' }); renderBar(); renderSheet(); input.focus(); }, { el: 'act-refine', name: named('Refine “{title}”') }) : null,
      mayEdit ? iconBtn('history', 'History', async (e) => { e.stopPropagation(); ui.expanded = ui.expanded === c.id ? null : c.id; if (ui.expanded) ui.versions = (await core.versions(c.id)).versions; focusSoon({ el: 'act-history', id: c.id }); renderSheet(); }, { el: 'act-history', name: named('Versions of “{title}”'), expanded: String(ui.expanded === c.id) }) : null,
      core.owner && !isGlobal && !appliedForEveryone(c, all) ? iconBtn('globe', 'Apply for everyone', (e) => { e.stopPropagation(); if (!real(e)) return; fetched.delete(c.id); ui.publish = c.id; ui.menu = false; focusSoon({ el: 'publish-cancel' }); renderSheet(); }, { el: 'act-global', name: named('Apply “{title}” for everyone') }) : null,
      core.owner ? iconBtn('branch', 'Promote to code', async (e) => { e.stopPropagation(); if (!real(e)) return; try { const r = await core.promote(c.id); toast(L('Building it on {branch}', { branch: r.branch }), 'ok', 6000); } catch (err) { toast(L(err.message), 'bad', 6000); } }, { el: 'act-promote', name: named('Promote “{title}” to code') }) : null,
      !isGlobal && !core.owner ? iconBtn('globe', 'Suggest for everyone', async (e) => { e.stopPropagation(); try { await core.suggest(c.id); toast(L('Suggested to the app owner.'), 'ok'); } catch (err) { toast(L(err.message), 'bad'); } }, { el: 'act-suggest', name: named('Suggest “{title}” for everyone') }) : null,
      mayEdit ? iconBtn('trash', 'Delete', (e) => { e.stopPropagation(); ui.confirm = c.id; focusSoon({ el: 'confirm-cancel', id: c.id }); renderSheet(); }, { el: 'act-delete', name: named('Delete “{title}”') }) : null);
    // A switch named by the change; on or off is its state.
    const sw = h('button', { type: 'button', class: 'sw', role: 'switch', 'data-el': 'toggle', 'aria-checked': String(on), 'aria-label': c.title, title: L(on ? 'Turn off' : 'Turn on'), onclick: async (e) => {
      e.stopPropagation();
      try { if (isGlobal) await core.setHidden(c.id, on); else await core.setEnabled(c.id, !on); } catch (err) { toast(L(err.message), 'bad'); }
      focusSoon({ el: 'toggle', id: c.id }); renderSheet(); renderBar();
    } });
    const wait = pending.get(c.id);
    const meta = wait ? L('Waiting for {n} approvals', { n: wait }) : st !== 'active' ? (elsewhere ? (routes || []).join(', ') : L(META[st] || '')) : '';
    const row = h('div', { class: `rowi${ui.expanded === c.id ? ' sel' : ''}`, 'data-el': 'change-row', 'data-id': c.id },
      h('span', { class: `dot ${DOT[st] || 'idle'}`, 'aria-hidden': 'true', title: L(META[st] || 'On') }), label, meta ? h('span', { class: 'meta', raw: meta }) : null, acts, sw);
    const box = h('div', { role: 'listitem' }, row);
    if (ui.expanded === c.id && ui.versions) {
      box.append(h('div', { class: 'sub-list', role: 'list', 'aria-label': named('Versions of “{title}”') }, ui.versions.slice(0, 8).map((v) => h('div', { class: 'rowi', role: 'listitem', 'data-el': 'version', 'data-id': `${c.id}:v${v.version}` },
        h('span', { class: 'lbl', raw: L('v{version} · {reason}', { version: v.version, reason: L(v.reason || 'edit') }) }), h('span', { class: 'meta', raw: ago(v.createdAt) }),
        v.version === (c.version && c.version.version) ? h('span', { class: 'meta', style: 'color:var(--ok)', text: 'live' }) : iconBtn('restore', L('Restore v{version}', { version: v.version }), (isGlobal ? own : (f) => f)(async () => { let r; try { r = await core.restore(c.id, v.version); } catch (err) { if (!fromDashboard(err)) toast(L(err.message), 'bad'); return; } ui.expanded = null; toast(r && r.pending ? L('Waiting for {n} approvals before everyone gets it', { n: waitingFor(r) }) : L('Restored v{version}.', { version: v.version }), 'ok'); focusSoon({ el: 'act-history', id: c.id }); renderSheet(); }), { el: 'restore' })))));
    }
    return box;
  }

  function sheetInbox() {
    const list = core.state.notifications;
    const head = h('div', { class: 'head' }, h('h2', { class: 'h', text: 'Notifications' }));
    if (!list.length) return h('div', null, head, h('div', { class: 'empty', text: 'No notifications.' }));
    return h('div', { 'data-el': 'inbox-list' }, head, list.slice(0, 40).map((n) => {
      const row = h('button', { type: 'button', class: `rowi${ui.expanded === n.id ? ' sel' : ''}`, 'data-el': 'notification', 'data-id': n.id, 'aria-expanded': n.body ? String(ui.expanded === n.id) : null, onclick: () => { ui.expanded = ui.expanded === n.id ? null : n.id; if (!n.read) core.markRead(n.id); focusSoon({ el: 'notification', id: n.id }); renderSheet(); renderBar(); } },
        h('span', { class: `dot ${n.read ? 'off' : 'active'}`, 'aria-hidden': 'true' }), n.read ? null : h('span', { class: 'sr', text: 'Unread:' }), h('span', { class: 'lbl', raw: n.title }), h('span', { class: 'meta', raw: ago(n.createdAt) }));
      return ui.expanded === n.id && n.body ? [row, h('div', { class: 'detail' }, h('p', { raw: n.body, style: 'white-space:pre-wrap' }))] : row;
    }));
  }

  // ---------- runs ----------
  function reset() { ui.mode = 'input'; ui.card = null; ui.run = null; ui.steps = []; ui.sheet = null; clearInterval(tick); renderBar(); renderSheet(); if (ui.open) input.focus(); }

  async function send() {
    const text = input.value.trim();
    if (!text) return;
    if (ui.mode === 'question') {
      // "2" (in any script) answers with the second option
      const opts = (ui.card && ui.card.options) || []; const d = [...text].length === 1 ? digitOf(text) : -1;
      reply(d >= 1 && d <= opts.length ? opts[d - 1] : text); return;
    }
    if (!core.state.session) { toast(LB('Liquid is offline right now.'), 'warn'); return; }
    if (ui.card && ui.card.type === 'proposal' && ui.run && !ui.refine) { try { await ui.run.discard(); } catch (_) {} }
    ui.mode = 'working'; ui.sheet = null; ui.card = null; ui.prompt = text; ui.lastPrompt = text; ui.startedAt = Date.now();
    ui.steps = [{ key: 'ctx', label: 'Reading the page', state: 'now' }];
    input.value = ''; grow();
    startTick(); renderBar(); renderSheet(); saidStep = 0; sayStep();
    try {
      const picked = ui.picked && ui.picked.el && ui.picked.el.isConnected ? ui.picked.el : null;
      const run = await core.startRun({ prompt: text, changeId: ui.refine ? ui.refine.id : null, picked });
      ui.picked = null;
      attach(run);
    } catch (e) {
      ui.mode = 'error'; ui.card = { type: 'error', message: e.message }; clearInterval(tick); renderBar();
      say(`${L('That didn’t work')}. ${errorText(ui.card)}`);
    }
  }

  let tick = null;
  function startTick() { clearInterval(tick); tick = setInterval(() => { const t = barEl.querySelector('[data-el=elapsed]'); if (t) t.textContent = secs(Math.round((Date.now() - ui.startedAt) / 1000)); }, 1000); }

  function attach(run, resumed) {
    ui.run = run;
    if (resumed) { ui.mode = 'working'; ui.startedAt = Date.now(); ui.prompt = run.meta.prompt; ui.steps = [{ key: 'resume', label: 'Continuing', state: 'now' }]; startTick(); }
    run.on((type, data) => onEvent(run, type, data));
    renderBar();
  }

  // lk / lv: the server's template and values for the label, when it sends them (see errorText).
  function setStep(key, label, state, detail, lk, lv) {
    for (const s of ui.steps) if (s.state === 'now' && s.key !== key) s.state = 'done';
    const ex = ui.steps.find((s) => s.key === key);
    if (ex) { ex.state = state; if (label) { ex.label = label; ex.lk = lk; ex.lv = lv; } if (detail !== undefined) ex.detail = detail; }
    else ui.steps.push({ key, label, state, detail, lk, lv });
  }

  function onEvent(run, type, data) {
    if (run !== ui.run) return;
    // The server already had a request of theirs running (409 run-active: a send retried after a lost answer, another
    // tab): the core follows that one instead, and so does the panel, with its progress from here on.
    if (type === 'started' && data && data.existing) { setStep('attached', 'Continuing your earlier request', 'now'); sayStep(); toast(L('You already had a request running: showing its progress.'), 'info', 5000); renderBar(); renderSheet(); return; }
    // The test result couldn't reach the server after retries (core's verify-failed): only a note on the testing step,
    // never the run's outcome; the run carries on (the agent stops waiting for the report by itself).
    if (type === 'verify-failed') {
      const k = ui.steps.filter((x) => x.key.startsWith('test')).pop()?.key || 'test1';
      const ex = ui.steps.find((x) => x.key === k);
      const note = L('The test result couldn’t be sent; carrying on without it.');
      if (ex) ex.detail = note; else ui.steps.push({ key: k, label: 'Testing in your browser', state: 'done', detail: note });
      if (ui.mode === 'working') { renderBar(); renderSheet(); }
      return;
    }
    if (type === 'step') { setStep(data.key || `s${ui.steps.length}`, data.label, data.state === 'done' ? 'done' : data.state === 'fail' ? 'fail' : 'now', data.detail, data.labelKey, data.labelVars); sayStep(); }
    else if (type === 'status' && data.status === 'queued' && data.label) { setStep('queue', data.label, 'now', undefined, data.labelKey, data.labelVars); sayStep(); }
    else if (type === 'proposal') setStep(`test${data.attempt || 1}`, data.attempt > 1 ? 'Testing the fix' : 'Testing in your browser', 'now', data.change.title);
    else if (type === 'verified') {
      const r = data.report;
      const k = ui.steps.filter((s) => s.key.startsWith('test')).pop()?.key || 'test1';
      setStep(k, r.ok ? 'Tested in your browser' : r.offPage ? 'Not on this page, so not tested' : 'Found a problem, fixing it', r.ok || r.offPage ? 'done' : 'fail');
      ui.lastReport = r;
    } else if (type === 'question') {
      ui.mode = 'question'; ui.card = { type: 'question', ...data }; ui.sheet = 'question'; clearInterval(tick);
      const opts = (data.options || []).map((o, i) => `${num(i + 1)}: ${o}`).join(', ');
      say(opts ? `${data.question} ${L('Options: {options}', { options: opts })}` : String(data.question || ''));
      if (!ui.open) open();
    }
    else if (type === 'reply-ack') { ui.mode = 'working'; ui.sheet = null; setStep(`reply${Date.now()}`, 'Continuing', 'now'); startTick(); }
    else if (type === 'cannot') { ui.mode = 'cannot'; ui.card = { type: 'cannot', ...data }; ui.sheet = null; clearInterval(tick); say(`${L('This needs the app’s developer')}. ${plain(data.reason)}`, 'cannot'); }
    else if (type === 'answer') { clearInterval(tick); for (const s of ui.steps) if (s.state === 'now') s.state = 'done'; ui.mode = 'answer'; ui.card = { type: 'answer', text: data.text }; ui.sheet = splitAnswer(data.text).rest || /\n/.test(data.text.trim()) ? 'answer' : null; say(plain(data.text)); if (!ui.open) open(); }
    else if (type === 'done') {
      clearInterval(tick);
      for (const s of ui.steps) if (s.state === 'now') s.state = 'done';
      if (data.change || run.proposal) {
        ui.mode = 'result'; ui.card = { type: 'proposal', change: data.change || run.proposal, summary: data.summary, report: data.report || ui.lastReport }; ui.sheet = null;
        say(`${ui.card.change.title}. ${subline(ui.card.report, ui.card.change)}. ${L('Keep it or undo it.')}`, 'proposal');
      } else { reset(); toast(L(data.summary || 'Done.')); return; }
    } else if (type === 'error') { clearInterval(tick); ui.mode = 'error'; ui.card = { type: 'error', message: data.message, key: data.messageKey, vars: data.messageVars }; ui.sheet = null; say(`${L('That didn’t work')}. ${errorText(ui.card)}`); }
    else if (type === 'cancelled') { reset(); return; }
    renderBar(); renderSheet();
  }

  async function keep(btn, e) {
    const run = ui.run; const c = ui.card && ui.card.change;
    if (!run || !c) return;
    // (keeping a change for everyone is an owner power: the person's own click or key press)
    if (c.scope === 'global' && !(btn ? realClick(e, btn) : real(e, SAFE && SAFE.key))) return;
    if (btn) btn.disabled = true;
    try {
      const res = await run.keep(); // (the core tells the app: Liquid.on('kept'))
      if (res && res.pending) toast(L('Waiting for {n} approvals before everyone gets it', { n: waitingFor(res) }), 'ok', 6000);
      else toast(L(c.scope === 'global' ? 'Kept for everyone' : 'Kept · only you see it'), 'ok');
      ui.refine = null; reset();
    }
    catch (err) { if (!fromDashboard(err)) toast(L('Couldn’t keep it: {error}', { error: L(err.message) }), 'bad'); if (btn) btn.disabled = false; }
  }
  async function undo() { const run = ui.run; if (run) await run.discard(); reset(); toast(L('Undone.')); } // the core tells the app (Liquid.on('undone'))
  async function reply(text) {
    if (!String(text).trim() || !ui.run) return;
    input.value = ''; grow();
    ui.mode = 'working'; ui.sheet = null; setStep(`reply${Date.now()}`, 'Continuing', 'now', text); startTick(); renderBar(); renderSheet();
    try { await ui.run.reply(text); } catch (e) { ui.mode = 'error'; ui.card = { type: 'error', message: e.message }; renderBar(); }
  }
  async function sendRequest(btn) {
    if (btn) btn.disabled = true;
    try { await core.sendRequest(ui.card.request || ui.prompt, ui.run && ui.run.id); toast(L('Sent to the developer.'), 'ok'); reset(); }
    catch (e) { toast(L(e.message), 'bad'); if (btn) btn.disabled = false; }
  }

  // ---------- element picker ----------
  // With a pointer: hover and click. With the keyboard: ↑ ↓ (or Tab) walk the page's elements in order, ← widens to
  // the enclosing element, → narrows to the first one inside, Enter or Space chooses, Escape cancels.
  let picking = false;
  const KEY_HINT = 'Choose with ↑ ↓ ← →, then Enter';
  function startPicker(viaKeyboard) {
    if (picking) return;
    picking = true;
    const wasOpen = ui.open;
    setShown(false);
    const box = h('div', { class: 'pick-box', hidden: true }); const tag = h('div', { class: 'pick-tag', hidden: true, 'aria-hidden': 'true' });
    // A touch screen taps; a tappable Cancel is there for screens without an Escape key.
    const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    const pointHint = coarse ? 'Tap what you mean' : 'Click what you mean';
    const hintText = h('span', { text: viaKeyboard ? KEY_HINT : pointHint });
    const hint = h('div', { class: 'pick-hint' }, icon('target', 15), hintText, coarse ? null : h('kbd', { text: 'Esc', 'aria-hidden': 'true' }),
      h('button', { type: 'button', class: 'btn sec pick-cancel', 'data-el': 'pick-cancel', onclick: () => done(null) }, 'Cancel'));
    shell.append(box, tag, hint);
    say(`${L(viaKeyboard ? KEY_HINT : pointHint)}. ${L(coarse ? 'Tap Cancel to stop.' : 'Escape to cancel.')}`);
    let current = null; let list = null;
    const nameOf = (el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const name = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || text;
      return name ? `${el.tagName.toLowerCase()} “${[...name].length > 22 ? `${[...name].slice(0, 21).join('')}…` : name}”` : el.tagName.toLowerCase();
    };
    const show = (t, byKey) => {
      current = t;
      if (byKey) { try { t.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {} }
      const r = t.getBoundingClientRect();
      box.hidden = false; tag.hidden = false;
      Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      tag.textContent = describeEl(t);
      Object.assign(tag.style, { left: `${Math.max(8, Math.min(r.left, innerWidth - 300))}px`, top: `${r.top > 30 ? r.top - 28 : r.bottom + 6}px` });
      if (byKey) say(nameOf(t));
    };
    const target = (e) => { const t = e.composedPath().find((n) => n.nodeType === 1 && n !== host && !(n.closest && n.closest(`[${UI_ATTR}]`))); return t && t !== document.documentElement && t !== document.body ? t : null; };
    const move = (e) => { const t = target(e); if (!t || t === current) return; show(t); };
    const block = (e) => { if (!e.composedPath().includes(host)) { e.preventDefault(); e.stopPropagation(); } };
    const candidates = () => list || (list = queryAll(PICKABLE).filter((el) => isVisible(el)).slice(0, 4000));
    const done = (el) => {
      picking = false;
      for (const [t, f, o] of handlers) document.removeEventListener(t, f, o || true);
      box.remove(); tag.remove(); hint.remove();
      if (el) ui.picked = { el, label: nameOf(el), desc: `${describeEl(el)}\n${stableSelector(el)}` };
      if (wasOpen || el) open(); else renderBar();
    };
    const click = (e) => { if (e.composedPath().includes(host)) return; e.preventDefault(); e.stopPropagation(); done(target(e)); };
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    const key = (e) => {
      if (ime(e)) return;
      const k = e.key;
      if (k === 'Escape') { stop(e); done(null); return; }
      if (k === 'Enter' || k === ' ') { stop(e); if (current) done(current); return; }
      const fwd = k === 'ArrowDown' || (k === 'Tab' && !e.shiftKey); const back = k === 'ArrowUp' || (k === 'Tab' && e.shiftKey);
      if (!fwd && !back && k !== 'ArrowLeft' && k !== 'ArrowRight') return;
      stop(e);
      fill(hintText, L(KEY_HINT));
      const all = candidates(); if (!all.length) return;
      let next = null;
      if (k === 'ArrowLeft' && current) { const p = current.parentElement || (current.getRootNode() && current.getRootNode().host); next = p && p !== document.body && p !== document.documentElement ? p : null; }
      else if (k === 'ArrowRight' && current) next = all.find((el) => el !== current && current.contains(el)) || null;
      else if (!current) next = all.find((el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }) || all[0];
      else {
        const i = all.indexOf(current);
        if (i >= 0) next = all[(i + (fwd ? 1 : -1) + all.length) % all.length];
        else { const j = all.findIndex((el) => current.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING); next = fwd ? all[j >= 0 ? j : 0] : all[(j > 0 ? j : all.length) - 1]; }
      }
      if (next) show(next, true);
    };
    // Enter and Space never reach a focused button underneath while choosing
    const keyup = (e) => { if (e.key === 'Enter' || e.key === ' ') stop(e); };
    // A finger: the touch never reaches the app (its menus and carousels stay still), the element under it is shown,
    // and lifting it without moving picks it. A finger that moves is scrolling: the page scrolls, nothing is picked.
    let touch = null;
    const outside = (e) => !e.composedPath().includes(host);
    const touchStart = (e) => { if (!outside(e)) return; e.stopPropagation(); const p = e.touches[0]; touch = { x: p.clientX, y: p.clientY, moved: false, el: target(e) }; if (touch.el) show(touch.el); };
    const touchMove = (e) => { if (!outside(e) || !touch) return; e.stopPropagation(); const p = e.touches[0]; if (Math.abs(p.clientX - touch.x) + Math.abs(p.clientY - touch.y) > 10) touch.moved = true; };
    const touchEnd = (e) => { if (!outside(e)) return; e.stopPropagation(); if (e.cancelable) e.preventDefault(); const t = touch; touch = null; if (t && !t.moved && t.el) done(t.el); };
    const handlers = [['mousemove', move], ['click', click], ['keydown', key], ['keyup', keyup], ['mousedown', block], ['mouseup', block], ['pointerdown', block], ['pointerup', block], ['touchstart', touchStart, { capture: true, passive: true }], ['touchmove', touchMove, { capture: true, passive: true }], ['touchend', touchEnd, { capture: true, passive: false }], ['touchcancel', () => { touch = null; }, true]];
    for (const [t, f, o] of handlers) document.addEventListener(t, f, o || true);
    if (viaKeyboard) { const first = candidates().find((el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }); if (first) show(first, true); }
  }

  // ---------- the widget's news ----------
  // (the widget follows the core and hands on what the panel shows)
  function update(kind) {
    if (kind === 'admin-pause') { if (ui.open) renderSheet(); }
    // (with no sheet open too: a push can bring an admin's pause, shown to owners)
    else if (kind === 'changes') { if (ui.open) { renderBar(); if (ui.sheet === 'changes' || !ui.sheet) renderSheet(); } }
    else if (kind === 'notifications') { if (ui.open) { renderBar(); if (ui.sheet === 'inbox') renderSheet(); } }
    // a new session can bring other permissions (features.ask) and another person
    else if (kind === 'session') { if (!canAsk() && ui.open && ui.mode === 'input' && !ui.sheet) ui.sheet = 'changes'; renderBar(); renderSheet(); }
    else if (kind === 'route') {
      if (askRoutes() && ui.mode === 'input') { if (!canAsk() && ui.open && !ui.sheet) ui.sheet = 'changes'; renderBar(); renderSheet(); return; }
      if (ui.open && (ui.sheet === 'changes' || ui.sheet === 'suggest')) renderSheet();
    }
  }

  // Escape inside Liquid closes Liquid, never the app's dialog underneath: dialog libraries listen for it on the
  // document before anything else, so Liquid handles it first, on the window. (Not while an input method is open:
  // there Escape cancels the candidate.)
  listen(window, 'keydown', (e) => {
    if (e.key !== 'Escape' || !ui.open || picking || ime(e) || !e.composedPath().includes(host)) return;
    e.preventDefault(); e.stopImmediatePropagation(); escape();
  }, true);
  // click outside closes menus and sheets (never the bar while a request is running)
  listen(document, 'pointerdown', (e) => {
    if (!ui.open || picking || e.composedPath().includes(host)) return;
    if (ui.menu || ui.sheet) { ui.menu = false; ui.publish = null; if (ui.sheet !== 'question' && ui.sheet !== 'cannot' && ui.sheet !== 'answer' && !(ui.sheet === 'changes' && !canAsk())) ui.sheet = null; renderBar(); renderSheet(); }
  }, true);

  renderStatic(canAsk() ? L('Change this app') : L('Your changes'));
  renderBar(); renderSheet();
  return {
    open, close, toggle, onKey, update, renderStatic, confirmOwnerAction, liftAsk, focusDefault,
    // a request of the person's that resumed after a reload
    resume: (run) => { if (!ui.run) attach(run, true); },
    asking: () => !!asking, picking: () => picking,
    // an app popover or dialog opened after Liquid went up to ask the owner
    covered: () => { if (asking) asking.covered = true; },
    // what toasts sit above while the panel is open
    toastAbove: () => (built ? (sheetEl.hidden ? barEl : sheetEl) : null),
    setInline: (on) => dock.setAttribute('role', on ? 'region' : 'dialog'),
    configure(opts) {
      if ('shortcut' in opts && ui.menu) renderBar();
      if ('labels' in opts || 'lang' in opts || 'dir' in opts) { renderBar(); renderSheet(); }
    },
    destroy() {
      if (asking) { for (const [, r] of asks.splice(0)) r(false); asking.finish(false, true); }
      destroyed = true; clearInterval(tick); clearTimeout(sayTimer); clearTimeout(focusNextTimer);
      for (const off of offs.splice(0)) off();
      dock.remove(); if (sr) sr.remove();
    },
  };
}
