// The Liquid widget: a launcher orb that opens a floating command bar. This file is what liquid.js carries for it:
// the orb, its tip, toasts, the theme and brand, where Liquid lives in the page (dialogs, the top layer, the app's own
// container) and the shortcut. The panel itself (the bar, its sheets, the owner's confirmation, the element picker:
// panel.js) is a second file that loads the first time it opens (load-script.js), so people who never open Liquid
// never download it. Everything renders in a shadow root; server data is only set as text.
// Keyboard, screen readers, input methods, translation, high contrast and reduced motion are first-class.
import { css } from './styles.js';
import { icon, addIcons } from './icons.js';
import { UI_ATTR, describeEl, stableSelector, queryAll, isVisible, addStyles } from '../dom.js';
import { matchRoute } from '../../shared/routes.js';
import { L, pick, fillIn, num, cached, currentLang, ownLabels, hasLabel, RTL, setLanguage, h, fill, isMac, ime } from './kit.js';
import { SAFE, real, addEvt, removeEvt, openWindow } from './safe.js';
import { fetchPanel } from './load.js';

// The image a brand may use, the same rule as the server's (brandIconOk): an http(s) URL, a path on the site, or a
// data:image of a known type. Only ever used as <img src>.
const iconOk = (v) => typeof v === 'string' && v.length <= 100000 && (/^data:image\/(svg\+xml|png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)(;base64)?,[A-Za-z0-9+/=%._~!$&'()*,;:@-]*$/i.test(v) || /^https?:\/\/[^\s"'<>]+$/i.test(v) || /^\/(?!\/)[^\s"'<>]*$/.test(v));

// ---------- colour ----------
// WCAG relative luminance and contrast ratio, for choosing text and icon colours on an owner's accent.
const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const contrast = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

// A change's state, for the orb's dot and the panel's list.
function statusOf(c) {
  if (c.live && c.live.preview) return 'preview';
  if (!c.enabled) return 'off';
  if (c.live && c.live.state === 'crashed') return 'crashed';
  if (c.status === 'repairing') return 'repairing';
  if (c.status === 'broken' || c.status === 'needs-attention') return 'broken';
  if (c.live && (c.live.state === 'active' || c.live.state === 'waiting')) return 'active';
  return 'idle';
}

// boot.src: the address liquid.js was loaded from (the panel loads from next to it, else from the Liquid server).
export function mountWidget(core, boot = {}) {
  // Listeners on the page, removed again by destroy()
  const offs = []; let destroyed = false;
  const listen = (target, type, fn, opts) => { addEvt(target, type, fn, opts); offs.push(() => removeEvt(target, type, fn, opts)); };
  const settings = core.settings;
  setLanguage(settings);
  const host = document.createElement('liquid-widget');
  host.setAttribute(UI_ATTR, '');
  // (--liquid-z on the page sets the layer, unless data-z-index / zIndex does; by default the highest there is, and
  // Liquid, added last, wins a tie with a banner or chat bubble on the same layer)
  host.style.cssText = `all: initial; position: fixed; z-index: ${Number(settings.zIndex) || 'var(--liquid-z, 2147483647)'}; top: 0; left: 0; width: 0; height: 0;`;
  // Session replay and analytics tools (rrweb/PostHog, FullStory, Sentry Replay, LogRocket, Hotjar, Clarity) leave
  // Liquid out of their recordings: what people type here (a prompt with an e-mail address in it) and what the AI
  // answers isn't theirs to capture. `recordable: true` (data-recordable) lets them record it.
  const recordable = settings.recordable === true || settings.recordable === '' || settings.recordable === 'true' || settings.recordable === '1';
  if (!recordable) {
    host.className = 'rr-block ph-no-capture fs-exclude sentry-block lr-hide';
    for (const [k, v] of [['data-private', ''], ['data-hj-suppress', ''], ['data-clarity-mask', 'true']]) host.setAttribute(k, v);
  }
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
  const probe = h('span', { class: 'probe', 'aria-hidden': 'true' });
  shell.append(probe);
  // Right-to-left: data-dir="rtl", or automatically when the app gave Liquid labels in an RTL language or on an RTL page.
  const applyDir = () => {
    const lang = currentLang();
    const dir = settings.dir || (ownLabels() && (RTL.test(lang) || /^rtl$/i.test((document.documentElement && document.documentElement.dir) || '')) ? 'rtl' : '');
    if (dir) shell.setAttribute('dir', dir); else shell.removeAttribute('dir');
    shell.setAttribute('lang', lang);
  };
  applyDir();
  if (settings.accent) shell.style.setProperty('--accent', settings.accent);
  root.appendChild(shell);

  // Any CSS colour the owner gives (hex, rgb(), hsl(), oklch(), a named colour, var(--brand)) as sRGB bytes.
  function colourOf(value) {
    let s = String(value || '').trim();
    if (!s) return null;
    if (/var\(|currentcolor/i.test(s)) { probe.style.color = s; s = getComputedStyle(probe).color; probe.style.color = ''; }
    const hx = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
    if (hx) { const v = hx[1].length <= 4 ? hx[1].split('').map((c) => c + c).join('') : hx[1]; return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16)); }
    const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    if (m) return [m[1], m[2], m[3]].map((x) => Math.round(Number(x)));
    try {
      const c = document.createElement('canvas'); c.width = c.height = 1;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.fillStyle = '#010203'; x.fillStyle = s;
      if (String(x.fillStyle).toLowerCase() === '#010203') return null; // not a colour
      x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2]];
    } catch (_) { return null; }
  }
  // An accent colour of the owner's choosing (data-accent="#4f46e5"), for the orb, buttons and highlights. Text on it
  // is white or near-black, whichever contrasts more (WCAG); drawn on the widget's own surface it is lightened or
  // darkened until it reaches 3:1, so a dark brand colour stays visible on the dark widget.
  // (--liquid-accent on the page, when no accent setting is given, goes through the same contrast rules)
  const pageAccent = () => { try { return getComputedStyle(host).getPropertyValue('--liquid-accent').trim(); } catch (_) { return ''; } };
  let accentSeen = '';
  function applyAccent() {
    for (const k of ['--accent', '--accent-2', '--accent-soft', '--accent-ink', '--accent-fg', '--accent-strong']) shell.style.removeProperty(k);
    // (on a custom surface even the theme's own accent is checked against it: lime on a light surface would vanish)
    const accent = settings.accent || pageAccent() || (surfaceRgb ? (light() ? '#5c7c2f' : '#bdee63') : '');
    accentSeen = settings.accent || pageAccent() || '';
    if (!accent) return;
    shell.style.setProperty('--accent', accent); shell.style.setProperty('--accent-2', accent);
    const rgb = colourOf(accent);
    if (!rgb) return;
    shell.style.setProperty('--accent-soft', `rgba(${rgb.join(', ')}, .14)`);
    shell.style.setProperty('--accent-ink', contrast(rgb, [255, 255, 255]) >= contrast(rgb, [17, 19, 12]) ? '#ffffff' : '#11130c');
    const surface = surfaceRgb || (light() ? [252, 252, 252] : [17, 17, 17]); const toward = lum(surface) < 0.18 ? [255, 255, 255] : [0, 0, 0];
    let fg = rgb;
    for (let i = 1; i <= 10 && contrast(fg, surface) < 3; i++) fg = rgb.map((v, j) => Math.round(v + ((toward[j] - v) * i) / 10));
    shell.style.setProperty('--accent-fg', `rgb(${fg.join(', ')})`); shell.style.setProperty('--accent-strong', `rgb(${fg.join(', ')})`);
  }
  // The host's own colours (--liquid-surface, --liquid-text): the secondary ones (muted and faint text, lines, hover,
  // raised rows) are worked out from them, so every text colour keeps 4.5:1 on the surface and on a hovered row whatever
  // the theme; with a surface but no text colour, the text is near-white or near-black, whichever reads.
  let coloursSeen = '';
  let surfaceRgb = null; // the custom surface (applyAccent measures the accent against it)
  function applyColours(force) {
    let sv = ''; let tv = '';
    try { const cs = getComputedStyle(host); sv = cs.getPropertyValue('--liquid-surface').trim(); tv = cs.getPropertyValue('--liquid-text').trim(); } catch (_) {}
    const key = `${sv}|${tv}|${light()}`;
    if (key === coloursSeen && !force) return false;
    coloursSeen = key;
    for (const k of ['--text', '--muted', '--faint', '--raise', '--line', '--line-2', '--hover', '--press']) shell.style.removeProperty(k);
    surfaceRgb = null;
    if (!sv && !tv) return true;
    const surface = (sv && colourOf(sv)) || (light() ? [252, 252, 252] : [17, 17, 17]);
    if (sv) surfaceRgb = surface;
    let text = tv ? colourOf(tv) : null;
    if (!text) { text = contrast([238, 238, 238], surface) >= contrast([32, 32, 32], surface) ? [238, 238, 238] : [32, 32, 32]; shell.style.setProperty('--text', `rgb(${text.join(', ')})`); }
    const darkSurface = lum(surface) < 0.18;
    const toward = darkSurface ? [255, 255, 255] : [0, 0, 0];
    const mix = (a, b, k) => a.map((v, i) => Math.round(v * k + b[i] * (1 - k)));
    const rgb = (c) => `rgb(${c.join(', ')})`;
    const hover = mix(toward, surface, darkSurface ? 0.06 : 0.045);
    const readable = (c) => contrast(c, surface) >= 4.5 && contrast(c, hover) >= 4.5;
    const towardText = (k0) => { let k = k0; let c = mix(text, surface, k); while (k < 1 && !readable(c)) { k = Math.min(1, k + 0.04); c = mix(text, surface, k); } return c; };
    shell.style.setProperty('--muted', rgb(towardText(0.72)));
    shell.style.setProperty('--faint', rgb(towardText(0.56)));
    shell.style.setProperty('--hover', rgb(hover));
    shell.style.setProperty('--press', rgb(mix(toward, surface, darkSurface ? 0.1 : 0.08)));
    shell.style.setProperty('--raise', rgb(mix(toward, surface, darkSurface ? 0.035 : 0.015)));
    shell.style.setProperty('--line', rgb(mix(toward, surface, 0.08)));
    shell.style.setProperty('--line-2', rgb(mix(toward, surface, 0.14)));
    return true;
  }
  const applyTheme = () => { shell.classList.toggle('light', light()); const changed = applyColours(true); if (settings.accent || accentSeen || changed) applyAccent(); };
  if (mq && mq.addEventListener) listen(mq, 'change', applyTheme);
  // The app's theme switch and its --liquid-* colours, followed as <html> and <body> change (no clock).
  const recolour = () => { const changed = applyColours(); if (changed || (!settings.accent && pageAccent() !== accentSeen)) applyAccent(); };
  const themeObs = new MutationObserver(() => (settings.theme === 'auto' ? applyTheme() : recolour()));
  for (const el of [document.documentElement, document.body].filter(Boolean)) themeObs.observe(el, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-bs-theme', 'data-color-scheme', 'data-mode', 'style'] });
  offs.push(() => themeObs.disconnect());

  // What the panel is doing, shared with it: open or not, and its state (input, working, result, question, …).
  const ui = { open: false, mode: 'input' };
  let panel = null; // the panel, once it has loaded and mounted (see openPanel)

  // ---------- launcher orb ----------
  // A position the owner fixed (data-lock-position) wins over where a person dragged the orb.
  let corner = (() => { if (settings.lockPosition) return settings.position || 'bottom-right'; try { return localStorage.getItem('liquid:corner') || settings.position || 'bottom-right'; } catch (_) { return settings.position || 'bottom-right'; } })();
  // The shortcut (data-shortcut, Liquid.configure({ shortcut })): "alt+l", "mod+k" ("mod" is ⌘ on a Mac, Ctrl elsewhere).
  let combo = []; let key = ''; let mods = []; let shortcutText = ''; let shortcutAria = '';
  const setShortcut = (value) => {
    combo = String(value || 'alt+l').toLowerCase().split('+').map((k) => k.trim()).filter(Boolean);
    if (!combo.length) combo = ['alt', 'l'];
    key = combo[combo.length - 1]; mods = combo.slice(0, -1);
    shortcutText = combo.map((k) => ({ alt: isMac ? '⌥' : 'Alt', shift: isMac ? '⇧' : 'Shift', ctrl: isMac ? '⌃' : 'Ctrl', meta: isMac ? '⌘' : 'Win', cmd: '⌘', mod: isMac ? '⌘' : 'Ctrl' }[k] || k.toUpperCase())).join(isMac ? '' : '+');
    shortcutAria = combo.map((k) => ({ alt: 'Alt', shift: 'Shift', ctrl: 'Control', meta: 'Meta', cmd: 'Meta', mod: isMac ? 'Meta' : 'Control' }[k] || k.toUpperCase())).join('+');
  };
  setShortcut(settings.shortcut);
  const pip = h('span', { class: 'pip', hidden: true });
  const logoMark = icon('logo', 20);
  const orb = h('button', { class: 'orb', part: 'orb', type: 'button', 'data-el': 'launcher', 'aria-expanded': 'false', 'aria-keyshortcuts': shortcutAria }, logoMark, pip);
  const tip = h('div', { class: 'tip', 'aria-hidden': 'true' });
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
    return [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
  }
  function measureLift() {
    const [v, hz] = corner.split('-');
    let offset = 0;
    for (let i = 0; i < 4; i++) {
      const c = 20 + (orb.offsetWidth || 44) / 2; // (the orb's centre: --liquid-size scales it)
      const cx = hz === 'right' ? innerWidth - c - inset.right : c + inset.left;
      const cy = v === 'bottom' ? innerHeight - c - offset - inset.bottom : c + offset + inset.top;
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
  // The screen's safe areas (env(safe-area-inset-*), with viewport-fit=cover): the notch, the home indicator, the
  // rounded corners in landscape. Read through the probe, in pixels, so measureLift and the orb agree.
  let inset = { top: 0, right: 0, bottom: 0, left: 0 };
  // Only a page with viewport-fit=cover has safe-area insets (everywhere else they are 0), and reading them costs a
  // style pass: other pages never read them, and cover pages read them when the browser is idle, not at start.
  const coverFit = () => { const m = document.querySelector('meta[name="viewport" i]'); return !!m && /viewport-fit\s*=\s*cover/i.test(m.getAttribute('content') || ''); };
  const readInsets = () => {
    if (!coverFit()) { inset = { top: 0, right: 0, bottom: 0, left: 0 }; return inset; }
    try {
      probe.style.padding = 'env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px)';
      const cs = getComputedStyle(probe);
      inset = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
    } catch (_) {}
    return inset;
  };
  const placeOrb = () => {
    orb.style.top = orb.style.bottom = orb.style.left = orb.style.right = 'auto';
    const [v, hz] = corner.split('-');
    orb.style[v] = `${20 + lift + inset[v]}px`; orb.style[hz] = `${20 + inset[hz]}px`;
  };
  const picking = () => !!(panel && panel.picking());
  const avoid = () => { if (drag || picking()) return; const before = `${inset.top},${inset.right},${inset.bottom},${inset.left}`; readInsets(); const next = measureLift(); if (Math.abs(next - lift) > 2 || before !== `${inset.top},${inset.right},${inset.bottom},${inset.left}`) { lift = next; placeOrb(); } };
  placeOrb();
  // Re-measured when the page changes (at most every 2.5 s), only while the orb is showing and the tab is visible (it
  // reads layout).
  setTimeout(avoid, 800);
  let avoidTimer = 0; let avoidAt = 0;
  const avoidSoon = () => { if (!avoidTimer) avoidTimer = setTimeout(() => { avoidTimer = 0; avoidAt = Date.now(); if (!ui.open && !document.hidden && host.style.display !== 'none' && !orb.hidden) avoid(); }, Math.max(300, avoidAt + 2500 - Date.now())); };
  listen(window, 'resize', avoid);
  orb.addEventListener('mouseenter', () => {
    const r = orb.getBoundingClientRect();
    tip.style.top = `${r.top + r.height / 2 - 15}px`;
    if (r.left > innerWidth / 2) { tip.style.left = 'auto'; tip.style.right = `${innerWidth - r.left + 10}px`; } else { tip.style.right = 'auto'; tip.style.left = `${r.right + 10}px`; }
    tip.classList.add('on');
  });
  orb.addEventListener('mouseleave', () => tip.classList.remove('on'));
  // A pointer on the orb or the keyboard on it is about to open it: the panel starts loading now.
  for (const type of ['pointerenter', 'focus']) orb.addEventListener(type, () => prefetch());
  let drag = null;
  // (a finger wobbles: a touch moves 10px before it counts as a drag, a mouse 6px)
  // (a touch: no emulated mouse events afterwards, whose mousedown would land on the page under the vanished orb and take
  // the focus, and the keyboard, away from the field that the tap just focused)
  orb.addEventListener('pointerdown', (e) => { prefetch(); if (e.pointerType !== 'mouse' && e.cancelable) e.preventDefault(); drag = { x: e.clientX, y: e.clientY, moved: false, slop: e.pointerType === 'touch' || e.pointerType === 'pen' ? 10 : 6 }; try { orb.setPointerCapture(e.pointerId); } catch (_) {} });
  orb.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > drag.slop) { drag.moved = true; tip.classList.remove('on'); }
    if (drag.moved) { const half = (orb.offsetWidth || 44) / 2; Object.assign(orb.style, { left: `${e.clientX - half}px`, top: `${e.clientY - half}px`, right: 'auto', bottom: 'auto' }); }
  });
  orb.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const moved = drag.moved; drag = null;
    // (a finger's tap is followed by a click on whatever is now under it, the panel that just opened: Safari would
    // close the suggestions with it, so that one click is swallowed)
    if (!moved) { if (e.pointerType !== 'mouse') tapOpenedAt = Date.now(); open(undefined, false, { gesture: true }); return; }
    corner = `${e.clientY < innerHeight / 2 ? 'top' : 'bottom'}-${e.clientX < innerWidth / 2 ? 'left' : 'right'}`;
    try { localStorage.setItem('liquid:corner', corner); } catch (_) {}
    lift = measureLift(); placeOrb();
  });
  let tapOpenedAt = 0;
  root.addEventListener('click', (e) => { if (tapOpenedAt && Date.now() - tapOpenedAt < 700 && e.target !== orb) { e.preventDefault(); e.stopPropagation(); } tapOpenedAt = 0; }, true);
  root.addEventListener('pointerdown', () => { tapOpenedAt = 0; }, true); // (a new touch is a new gesture)
  // The system took the touch away (an edge swipe, a call): the orb goes back to its corner and keeps clear again.
  const cancelDrag = () => { if (!drag) return; const moved = drag.moved; drag = null; if (moved) placeOrb(); setTimeout(avoid, 0); };
  orb.addEventListener('pointercancel', cancelDrag);
  orb.addEventListener('lostpointercapture', cancelDrag);
  // Enter or Space on the focused orb (a pointer's click is handled on pointerup above).
  orb.addEventListener('click', (e) => { if (e.detail === 0 && !ui.open) open(undefined, false, { gesture: true, fromOrb: true }); });

  // ---------- toasts ----------
  const toastsEl = h('div', { class: 'toasts', 'aria-live': 'polite', 'aria-relevant': 'additions' });
  shell.append(toastsEl);
  function placeToasts() {
    const above = ui.open && panel ? panel.toastAbove() : null;
    if (above) {
      const r = above.getBoundingClientRect();
      // (a panel inside the page can be scrolled out of view: then the toasts sit at the bottom of the screen)
      toastsEl.style.bottom = r.bottom < 0 || r.top > innerHeight ? `${24 + inset.bottom}px` : `${Math.min(innerHeight - 56, Math.max(16 + inset.bottom, innerHeight - r.top + 10))}px`;
    } else toastsEl.style.bottom = `${24 + inset.bottom}px`;
  }
  // `message` is already in the person's language (L applied by the caller).
  function toast(message, tone = 'info', ms = 3800) {
    placeToasts();
    const el = h('div', { class: `toast ${tone}`, 'data-el': 'toast' }, h('span', { class: 'i' }, icon(tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : tone === 'bad' ? 'alert' : 'info', 15)), h('span', { raw: message }));
    toastsEl.appendChild(el);
    while (toastsEl.children.length > 3) toastsEl.firstChild.remove();
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 220); }, ms);
  }

  // ---------- brand and permissions (from the session) ----------
  // brand: { name, icon } of the owner's choosing. The name replaces "Liquid" in the widget's own words (translated
  // ones included); the icon is only ever an <img src> (an https URL or a data:image), on the orb and the bar.
  let brandName = ''; let brandIcon = '';
  const B = (text) => (brandName ? String(text).replace(/\bLiquid\b/g, () => brandName) : String(text));
  // one of the widget's own messages, the brand in its words but never in the values put into it (a change's title)
  const LB = (en, vars) => { const s = B(pick(en, vars)); return vars ? fillIn(s, vars) : s; };
  const brandImg = (size) => { const img = h('img', { class: 'brand-icon', alt: '', src: brandIcon, width: size, height: size, draggable: 'false' }); img.addEventListener('error', () => { if (brandIcon === img.getAttribute('src')) { brandIcon = ''; applyBrand(true); } }, { once: true }); return img; };
  function applyBrand(keepIcon) {
    const raw = core.state.brand || (core.state.session && core.state.session.brand);
    const b = raw && typeof raw === 'object' ? raw : {};
    brandName = typeof b.name === 'string' ? [...b.name.trim()].slice(0, 60).join('') : '';
    if (!keepIcon) brandIcon = iconOk(typeof b.icon === 'string' ? b.icon.trim() : null) ? b.icon.trim() : '';
    const mark = orb.querySelector('.brand-icon, svg');
    const next = brandIcon ? brandImg(22) : logoMark;
    if (mark !== next && !(mark && mark.classList && mark.classList.contains('brand-icon') && mark.getAttribute('src') === brandIcon)) { if (mark) mark.replaceWith(next); else orb.prepend(next); }
  }
  // features.ask false: this person may not ask for changes (policy.ask.who); features.askRoutes: only on these pages
  // (policy.ask.routes; checked again on every route change). Their changes still list and toggle everywhere.
  const askRoutes = () => { const r = core.state.features && core.state.features.askRoutes; return Array.isArray(r) && r.length ? r : null; };
  const canAsk = () => !(core.state.features && core.state.features.ask === false) && (!askRoutes() || matchRoute(askRoutes(), location));

  // Everything whose words depend on the language, outside the bar and sheet (which re-render themselves).
  function renderStatic() {
    applyDir();
    const name = canAsk() ? L('Change this app') : L('Your changes');
    orb.setAttribute('aria-label', name);
    orb.setAttribute('aria-keyshortcuts', shortcutAria);
    fill(tip, name, h('kbd', { raw: shortcutText }));
    if (panel) panel.renderStatic(name);
  }

  function renderOrb() {
    const unread = core.state.notifications.filter((n) => !n.read).length;
    const attention = core.changes().some((c) => ['broken', 'crashed', 'repairing'].includes(statusOf(c)));
    const pending = ui.mode === 'result' || ui.mode === 'question';
    pip.hidden = !(unread || attention || pending);
    pip.classList.toggle('warn', attention && !pending);
    orb.classList.toggle('busy', ui.mode === 'working' || !!wanted);
  }

  // ---------- the panel ----------
  // Loaded the first time it is needed: the orb clicked, the shortcut, Liquid.open(), a request of the person's that
  // resumed after a reload, the owner asked to confirm something, or the app's own container. Started early (not
  // mounted) when a pointer or the keyboard reaches the orb. While it loads the orb spins; if it can't load (offline,
  // blocked), a toast says so and the next try starts again.
  const loadOpts = { src: boot.src || '', server: settings.server, nonce: settings.nonce || '' };
  const prefetch = () => { if (!panel && !destroyed) fetchPanel(loadOpts).catch(() => {}); };
  let panelWait = null;
  function getPanel() {
    if (panel) return Promise.resolve(panel);
    if (!panelWait) {
      panelWait = fetchPanel(loadOpts).then((mount) => {
        panelWait = null;
        if (destroyed) return null;
        if (!panel) {
          panel = mount(panelContext());
          // (a request that resumed after a reload while the panel couldn't load: it follows it now, if it still runs)
          if (resumed && core.state.runs && [...core.state.runs.values()].includes(resumed)) panel.resume(resumed);
          resumed = null;
        }
        return panel;
      }, (e) => { panelWait = null; if (!destroyed) console.warn(`[liquid] the panel could not load: ${(e && e.message) || e}`); return null; });
    }
    return panelWait;
  }
  const unavailable = () => toast(LB(typeof navigator !== 'undefined' && navigator.onLine === false ? 'You’re offline. Liquid opens again once you’re back online.' : 'Liquid couldn’t open. Check your connection, or reload the page.'), 'warn', 6000);
  // An open asked for before the panel is here: { prompt, quiet, fromOrb, focusBefore }.
  let wanted = null;
  // iOS raises the on-screen keyboard only for a field focused during the tap itself: while the panel loads, a hidden
  // field holds the keyboard up, and the panel's own field takes over from it.
  let keeper = null;
  const coarse = () => !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const dropKeeper = () => { if (keeper) { const k = keeper; keeper = null; if (root.activeElement === k) k.blur(); k.remove(); } };
  function open(prompt, quiet, how = {}) {
    if (panel) { panel.open(prompt, quiet, how); return; }
    if (destroyed) return;
    const before = document.activeElement && document.activeElement !== host ? document.activeElement : null;
    wanted = { prompt, quiet, fromOrb: !!how.fromOrb, focusBefore: wanted ? wanted.focusBefore : before };
    if (!quiet && how.gesture && coarse() && !keeper && canAsk()) {
      keeper = h('input', { class: 'keep', 'aria-hidden': 'true', tabindex: '-1', autocomplete: 'off' });
      shell.append(keeper);
      try { keeper.focus({ preventScroll: true }); } catch (_) {}
    }
    orb.setAttribute('aria-busy', 'true'); renderOrb();
    getPanel().then((p) => {
      const w = wanted; wanted = null;
      orb.removeAttribute('aria-busy'); renderOrb();
      if (!w || !p) { dropKeeper(); if (w && !p && !w.quiet) unavailable(); return; }
      p.open(w.prompt, w.quiet, { fromOrb: w.fromOrb, focusBefore: w.focusBefore });
      dropKeeper();
    });
  }
  function close() {
    if (panel) { panel.close(); return; }
    if (wanted) { wanted = null; dropKeeper(); orb.removeAttribute('aria-busy'); renderOrb(); }
  }
  // The shortcut opens or closes (inside a container it moves focus into the panel and back out).
  const toggle = () => { if (panel) panel.toggle(); else if (wanted) close(); else open(undefined, false, { gesture: true }); };

  const typesCharacter = (e, k) => typeof e.key === 'string' && [...e.key].length === 1 && e.key.toLowerCase() !== k && /[\p{L}\p{N}@€£$¥|\\~[\]{}#]/u.test(e.key);
  const editableTarget = (e) => { const t = e.composedPath ? e.composedPath()[0] : e.target; return !!(t && t.nodeType === 1 && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))); };
  listen(document, 'keydown', (e) => {
    // "mod" is ⌘ on a Mac and Ctrl everywhere else.
    const want = { alt: mods.includes('alt'), shift: mods.includes('shift'), ctrl: mods.includes('ctrl') || (mods.includes('mod') && !isMac), meta: mods.includes('meta') || mods.includes('cmd') || (mods.includes('mod') && isMac) };
    const keyOk = (e.code || '').toLowerCase() === `key${key}` || (e.key || '').toLowerCase() === key;
    // On many layouts Option/Alt + a letter types a character ("@" on German Macs, "ł" on Polish ones): in a field
    // that is the person typing, so it goes through.
    if (keyOk && e.altKey && typesCharacter(e, key) && editableTarget(e)) return;
    if (keyOk && !ime(e) && e.altKey === want.alt && e.shiftKey === want.shift && e.ctrlKey === want.ctrl && e.metaKey === want.meta) { e.preventDefault(); e.stopPropagation(); toggle(); return; }
    // (Escape and ⌘↵ inside the open panel are the panel's)
    if (panel) panel.onKey(e);
  }, true);

  // No orb (data-orb="false"): the shortcut and Liquid.open() still work, for apps with their own button.
  if (settings.orb === false) { orb.hidden = true; tip.hidden = true; }
  // Routes the owner excluded (data-exclude): Liquid steps aside entirely.
  let excludedHere = !!core.excluded;
  core.on('excluded', (ex) => { excludedHere = !!ex; if (ex && (ui.open || wanted)) close(); host.style.display = ex ? 'none' : ''; });
  if (excludedHere) host.style.display = 'none';

  // ---------- where Liquid lives ----------
  // Normally on <html>, outside the app's own tree. A modal <dialog> makes everything outside it inert and
  // fullscreen shows a single element, so while one is open Liquid moves inside it, and into the top layer above
  // it where the browser supports popovers (unclipped, positioned against the viewport). A focus trap that pulls
  // focus back out of Liquid (Radix, MUI, focus-trap, Bootstrap) is followed into its container the same way.
  // shown: laid out, not visibility:hidden, not fully transparent (modals that stay mounted while closed)
  const visible = (el) => { if (!el || !el.isConnected || !el.getClientRects().length) return false; const st = getComputedStyle(el); return st.visibility !== 'hidden' && Number(st.opacity) > 0; };
  const TRAP = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-focus-lock-disabled="false"], .modal.show';
  let trapped = null; // a container seen holding focus while Liquid was open
  // An app's popover open in the top layer (a manual overlay, a menu) would cover Liquid: Liquid goes up there too.
  let raise = false;
  const appPopover = () => { try { return [...document.querySelectorAll(':popover-open')].some((x) => x !== host); } catch (_) { return false; } };
  function container() {
    let modal = null;
    try { const m = document.querySelectorAll('dialog:modal'); modal = m[m.length - 1] || null; } catch (_) { /* :modal is not supported */ }
    if (!modal) { const m = document.querySelectorAll('[aria-modal="true"]'); for (let i = m.length - 1; i >= 0 && !modal; i--) if (visible(m[i])) modal = m[i]; }
    if (!modal && trapped) { if (visible(trapped)) modal = trapped; else trapped = null; }
    if (modal) return modal;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    return fs && !/^(VIDEO|IFRAME|CANVAS|IMG|EMBED|OBJECT)$/.test(fs.tagName) ? fs : null;
  }
  // ---------- inside the app: container ----------
  // container: '#selector' (data-container) or an element: the panel lives inside it, always shown, like part of the
  // page, instead of floating with an orb. If the element goes away (a route change), Liquid floats again until it is back.
  let inPage = false; let badSelector = '';
  const floatStyle = host.style.cssText;
  function slotEl() {
    const c = settings.container;
    if (!c) return null;
    if (typeof c === 'object' && c.nodeType === 1) return c.isConnected ? c : null;
    if (typeof c !== 'string') return null;
    try { return document.querySelector(c); } catch (_) { if (badSelector !== c) { badSelector = c; console.warn(`[liquid] container "${c}" is not a CSS selector`); } return null; }
  }
  function setInline(on) {
    if (on === inPage) return;
    inPage = on;
    shell.classList.toggle('inline', on);
    host.style.cssText = on ? 'all: initial; display: block; position: relative; width: 100%;' : floatStyle;
    if (excludedHere) host.style.display = 'none'; // data-exclude still wins
    orb.hidden = tip.hidden = on || settings.orb === false;
    if (panel) panel.setInline(on);
    if (on) open(undefined, true);
    else { if (engaged) { engaged = false; tell('close', {}); } close(); }
  }
  // Events for the app's analytics: Liquid.on('open' | 'close' | 'request' | 'kept' | 'undone', fn).
  const tell = (type, data) => { try { core.ev.emit(type, data); } catch (_) {} };
  // Inside a container the panel is always there: the app hears 'open' when focus comes into it and 'close' when focus
  // leaves (the core keeps an outdated page from reloading itself in between).
  let engaged = false;
  root.addEventListener('focusin', () => { if (inPage && !engaged) { engaged = true; tell('open', {}); } });
  root.addEventListener('focusout', () => { if (inPage && engaged) setTimeout(() => { if (inPage && engaged && !root.activeElement) { engaged = false; tell('close', {}); } }, 0); });
  // Dialogs and modals, open or not, and the trap Liquid went into: shown or closed by an attribute, a class or a style
  // (a modal that is always aria-modal and shown by a class, one that comes out of visibility: hidden), looked at at once.
  const MODALISH = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover], .modal';
  const modalObs = new MutationObserver(() => soon(true));
  function place() {
    if (destroyed || !document.documentElement) return;
    const slot = slotEl();
    if (slot) {
      if (host.parentNode !== slot) { const focused = root.activeElement; slot.appendChild(host); if (focused && focused.isConnected) { try { focused.focus({ preventScroll: true }); } catch (_) {} } }
      if (host.hasAttribute('popover')) { try { host.hidePopover(); } catch (_) {} host.removeAttribute('popover'); }
      setInline(true);
      return;
    }
    setInline(false);
    const target = container(); const up = raise; raise = false;
    const parent = target || document.documentElement;
    const focused = root.activeElement;
    const moved = host.parentNode !== parent;
    if (moved) parent.appendChild(host);
    const asking = !!(panel && panel.asking());
    if ((target || appPopover() || asking) && typeof host.showPopover === 'function') {
      // (asking the owner: Liquid stays at the top of the top layer, and knows what was there when it went up)
      if (asking) { let open = false; try { open = host.matches(':popover-open'); } catch (_) {} if (up || !open) panel.liftAsk(); } else try {
        if (host.getAttribute('popover') !== 'manual') host.setAttribute('popover', 'manual');
        // (the top layer is in the order things were shown: shown again, Liquid is above what opened after it)
        if (up && host.matches(':popover-open')) host.hidePopover();
        if (!host.matches(':popover-open')) host.showPopover();
      } catch (_) { /* not in the top layer, still usable */ }
    } else if (host.hasAttribute('popover')) {
      try { host.hidePopover(); } catch (_) {}
      host.removeAttribute('popover');
    }
    if (focused && focused.isConnected && root.activeElement !== focused) { try { focused.focus({ preventScroll: true }); } catch (_) {} }
    // Moving (or the browser entering fullscreen) can drop focus to the page body; an open bar takes it back,
    // but never from an element of the app that has it.
    else if (moved && ui.open && panel && (!document.activeElement || document.activeElement === document.body)) panel.focusDefault();
    modalObs.disconnect();
    const watched = [...document.querySelectorAll(MODALISH)].slice(0, 60); if (target) watched.push(target);
    for (const m of watched) modalObs.observe(m, { attributes: true, attributeFilter: ['hidden', 'class', 'style', 'open', 'aria-modal', 'inert'] });
  }
  // Focus was taken back by the app: follow it into the container that holds it, then take focus again.
  function followTrap() {
    if (!ui.open || picking() || inPage || root.activeElement || !panel) return;
    const a = document.activeElement;
    const c = a && a !== host && a !== document.body && a.closest ? a.closest(TRAP) : null;
    if (!c || c === host.parentNode) return;
    trapped = c; place();
    panel.focusDefault();
  }
  if (document.documentElement) place(); else listen(document, 'DOMContentLoaded', place, { once: true });
  // Liquid follows what the page does, not a clock: a dialog or popover opening or closing (toggle, close and cancel
  // events; an app popover opened after Liquid's own puts Liquid above it again), fullscreen, and, through a
  // MutationObserver, [open], aria-modal and popover attributes and elements added or removed (a modal mounting, the
  // app's container coming and going, something new in the orb's corner), and the attributes of dialogs and modals
  // (modalObs). A burst of changes is one pass: soon after a quiet spell, then at most once a second while the page keeps
  // changing (a dialog's or modal's own attributes: at once). Only a check every 30 s while the tab is shown catches what
  // changes nothing the observers see (a colour set in a stylesheet); a hidden tab runs nothing.
  for (const type of ['close', 'cancel', 'toggle', 'fullscreenchange', 'webkitfullscreenchange']) listen(document, type, (e) => { if (e.target !== host) { if (e.newState === 'open') { raise = true; if (panel) panel.covered(); } setTimeout(place, 0); } }, true);
  let placing = 0; let placingAt = 0; let placedAt = 0;
  function soon(fast) {
    const at = Date.now() + (fast ? 50 : Math.max(120, placedAt + 1000 - Date.now()));
    if (placing && placingAt <= at) return;
    clearTimeout(placing); placingAt = at;
    placing = setTimeout(() => { placing = 0; placedAt = Date.now(); place(); }, at - Date.now());
  }
  const pageObs = new MutationObserver((recs) => {
    if (!recs.some((r) => r.type === 'attributes' || [...r.addedNodes, ...r.removedNodes].some((n) => n.nodeType === 1 && n !== host))) return;
    avoidSoon(); soon();
  });
  pageObs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal', 'popover'] });
  offs.push(() => { pageObs.disconnect(); modalObs.disconnect(); clearTimeout(placing); clearTimeout(avoidTimer); clearInterval(slowTimer); });
  let slowTimer = 0;
  const slow = () => { clearInterval(slowTimer); slowTimer = document.hidden ? 0 : setInterval(() => { place(); recolour(); avoidSoon(); }, 30000); };
  listen(document, 'visibilitychange', () => { slow(); if (!document.hidden) { place(); recolour(); } });
  slow();

  // ---------- core events ----------
  core.on('admin-pause', () => { if (panel) panel.update('admin-pause'); });
  core.on('changes', () => { if (panel) panel.update('changes'); renderOrb(); });
  core.on('notifications', () => { if (panel) panel.update('notifications'); renderOrb(); });
  // a new session can bring a brand, other permissions (features.ask) and another person
  core.on('session', () => { applyBrand(); renderStatic(); if (panel) panel.update('session'); });
  // The core's messages: with a template (messageKey) the brand goes into its words; a plain message (a notification's
  // title, a change's name) is shown as it is.
  core.on('toast', (t) => toast(t.messageKey ? LB(t.messageKey, t.messageVars) : L(t.message), t.tone || 'info', t.duration || 3800));
  // A request of the person's still running after a reload: the panel follows it (and loads for it).
  let resumed = null;
  const resume = (runs) => { if (!runs || !runs.length) return; if (panel) { panel.resume(runs[runs.length - 1]); return; } resumed = runs[runs.length - 1]; getPanel(); };
  core.on('resume', resume);
  // The widget is built when the browser is idle: a request that resumed before then is picked up here.
  if (core.state.runs && core.state.runs.size) resume([...core.state.runs.values()]);
  core.on('route', () => { if (askRoutes()) renderStatic(); if (panel) panel.update('route'); });

  // (the safe areas can only be read once Liquid is in the page; with no cover viewport there is nothing to read)
  if (coverFit()) { const later = window.requestIdleCallback || ((f) => setTimeout(f, 200)); later(() => { if (!destroyed) { readInsets(); placeOrb(); placeToasts(); } }, { timeout: 1000 }); }
  applyBrand();
  renderStatic();
  // After placement: var(--brand) resolves against the page. The page's own --liquid-* colours are read when the
  // browser is idle (reading them costs a style pass at start; the CSS shows them meanwhile, unadjusted).
  if (settings.accent) applyAccent();
  { const later = window.requestIdleCallback || ((f) => setTimeout(f, 200)); later(() => { if (destroyed) return; const changed = applyColours(); if (changed || (!settings.accent && pageAccent())) applyAccent(); }, { timeout: 1000 }); }
  renderOrb();
  // The core asks the widget before an owner power called from the page's code goes ahead: the panel asks the owner
  // (it loads for it; if it can't, the answer is no).
  const confirmOwnerAction = (o) => {
    if (destroyed || excludedHere) return Promise.resolve(false);
    return getPanel().then((p) => { if (!p) { unavailable(); return false; } return destroyed ? false : p.confirmOwnerAction(o); });
  };
  const unconfirm = core.setOwnerConfirm ? core.setOwnerConfirm(confirmOwnerAction) : null;

  // What the panel is given when it mounts. The built-ins the owner's confirmation relies on (SAFE, real, addEvt,
  // openWindow) were taken when liquid.js loaded; the panel never takes its own.
  function panelContext() {
    return {
      core, settings, host, root, shell, ui, orb, tip,
      h, fill, L, LB, B, num, cached, currentLang, hasLabel, isMac, ime, icon, addIcons,
      SAFE, real, addEvt, removeEvt, openWindow,
      UI_ATTR, describeEl, stableSelector, queryAll, isVisible, addStyles, matchRoute,
      toast, placeToasts, clearToasts: () => toastsEl.replaceChildren(), renderOrb, statusOf, canAsk, brandImg, brandIcon: () => brandIcon,
      shortcutText: () => shortcutText, inPage: () => inPage, excluded: () => excludedHere, place, followTrap, tell,
    };
  }

  return {
    open: (prompt) => open(prompt), close, host,
    toast: (message, tone, ms) => toast(L(String(message)), tone, ms),
    // Liquid.configure({ theme, accent, labels, lang, dir, orb, position, shortcut, container }) at runtime: an app's own
    // theme or language switch, its own button instead of the orb, a corner, a shortcut, a place in its layout.
    configure(opts = {}) {
      // (unknown keys: Liquid.configure() in index.js warns, once)
      if ('orb' in opts) { settings.orb = opts.orb; orb.hidden = tip.hidden = opts.orb === false || inPage; if (!orb.hidden) { lift = measureLift(); placeOrb(); } }
      if ('position' in opts) {
        const pos = String(opts.position || 'bottom-right');
        if (/^(top|bottom)-(left|right)$/.test(pos)) { settings.position = pos; corner = pos; lift = measureLift(); placeOrb(); }
        else console.warn(`[liquid] Liquid.configure: position "${pos}" is not one of bottom-right, bottom-left, top-right, top-left`);
      }
      if ('shortcut' in opts) { settings.shortcut = opts.shortcut; setShortcut(opts.shortcut); renderStatic(); }
      if ('container' in opts) { settings.container = opts.container || null; place(); }
      if ('theme' in opts) { settings.theme = opts.theme; applyTheme(); }
      if ('accent' in opts) { settings.accent = opts.accent; applyAccent(); }
      if ('labels' in opts || 'lang' in opts || 'dir' in opts) {
        for (const k of ['labels', 'lang', 'dir']) if (k in opts) settings[k] = opts[k];
        setLanguage(settings); renderStatic();
      }
      if (panel) panel.configure(opts);
    },
    destroy() {
      wanted = null; dropKeeper();
      if (panel) panel.destroy();
      if (unconfirm) unconfirm();
      destroyed = true; for (const off of offs.splice(0)) off(); host.remove();
    },
  };
}
