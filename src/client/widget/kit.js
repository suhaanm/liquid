// What the widget (widget.js, in liquid.js) and its panel (panel.js, loaded on first open) share: the words and the
// element builder. The panel gets these from the widget when it mounts and never imports this file, so there is one
// copy of the words (labels and language, changed by Liquid.configure) on the page.
import { addEvt } from './safe.js';

// ---------- words ----------
// Every label can be renamed or translated by its English text: labels: { "Keep": "Behalten", "Undo": "Rückgängig" }.
// Every string the widget shows passes through L (text, titles, aria-labels, placeholders, toasts, announcements);
// messages with values use {names}: labels: { "Building it on {branch}": "Wird auf {branch} gebaut" }. A message that
// counts something ({n}) can give one form per plural category (Intl.PluralRules of the language):
// labels: { "{n} server functions": { one: "{n} Serverfunktion", other: "{n} Serverfunktionen" } }.
let labels = {};
let lang = 'en';
export const currentLang = () => lang;
export const ownLabels = () => Object.keys(labels).length > 0;
// English singulars of the built-in messages that count (the plural is the key).
const EN_ONE = {
  'Tested on this page · {n} checks passed': 'Tested on this page · {n} check passed',
  '{n} server functions': '{n} server function',
  'Waiting for {n} approvals': 'Waiting for {n} approval',
  'Waiting for {n} approvals before everyone gets it': 'Waiting for {n} approval before everyone gets it',
  '{n} other owners must approve it before everyone gets it.': '{n} other owner must approve it before everyone gets it.',
};
const intl = new Map(); // one formatter per kind and language
export const cached = (kind, make) => { const k = `${kind}|${lang}`; if (!intl.has(k)) { let f = null; try { f = make(); } catch (_) {} intl.set(k, f); } return intl.get(k); };
const pluralOf = (n) => { const r = cached('plural', () => new Intl.PluralRules(lang)); return r ? r.select(n) : n === 1 ? 'one' : 'other'; };
export const num = (n) => { const f = cached('num', () => new Intl.NumberFormat(lang)); return f ? f.format(n) : String(n); };
export const pick = (en, vars) => {
  const n = vars ? (typeof vars.n === 'number' ? vars.n : typeof vars.count === 'number' ? vars.count : null) : null;
  let s = labels ? labels[en] : undefined;
  if (s && typeof s === 'object') s = s[n != null ? pluralOf(n) : 'other'] || s.other;
  if (typeof s !== 'string') s = n === 1 && EN_ONE[en] ? EN_ONE[en] : en;
  return s;
};
export const fillIn = (s, vars) => s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : typeof vars[k] === 'number' ? num(vars[k]) : String(vars[k])));
export const L = (en, vars) => (vars ? fillIn(pick(en, vars), vars) : pick(en));
export const hasLabel = (en) => !!(labels && en && labels[en] != null && typeof labels[en] !== 'function');
export const RTL = /^(ar|he|iw|fa|ur|ps|sd|ug|yi|dv|ckb|syr)(-|$)/i;
// The widget's own words are English unless the app gives labels; then they are in data-lang, or else the page's.
export function setLanguage(settings) {
  labels = settings.labels && typeof settings.labels === 'object' ? settings.labels : {};
  const own = Object.keys(labels).length > 0;
  let l = own ? settings.lang || (document.documentElement && document.documentElement.lang) || navigator.language || 'en' : 'en';
  // "ar_EG", "en_US" (as some server frameworks write it) are BCP 47 "ar-EG", "en-US"
  l = String(l).trim().replace(/_/g, '-');
  try { l = Intl.getCanonicalLocales(l)[0] || 'en'; } catch (_) { try { l = Intl.getCanonicalLocales(l.split('-')[0])[0] || 'en'; } catch (_e) { l = 'en'; } }
  lang = l;
}

// ---------- elements ----------
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = L(v);
    else if (k === 'raw') el.textContent = String(v); // the agent's or the app's own words: never looked up
    else if (k.startsWith('on') && typeof v === 'function') addEvt(el, k.slice(2).toLowerCase(), v);
    // through the CSSOM: a style="" attribute is refused by a strict style-src policy, el.style is not
    else if (k === 'style') el.style.cssText = String(v);
    else el.setAttribute(k, v === true ? '' : String(v)); // attributes as given: UI words are L()'d where written
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(L(String(c))));
  // Safari leaves buttons out of the Tab order unless they ask to be in it
  if (tag === 'button' && !el.hasAttribute('tabindex')) el.tabIndex = 0;
  // (the host page can style it: liquid-widget::part(button), and orb / bar / sheet / input)
  if (tag === 'button' && !el.hasAttribute('part')) el.setAttribute('part', 'button');
  return el;
}
export const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// A key press that belongs to an input method (Japanese, Chinese, Korean...): Enter picks a candidate and Escape
// cancels it, they never send or close. Chromium and Firefox mark it isComposing; Safari sends the Enter that ends a
// composition after compositionend, with isComposing false but keyCode 229. (No time window after compositionend:
// Firefox ends a composition for inserted text too, and the Enter that follows is a real one.)
export const ime = (e) => !!(e.isComposing || e.keyCode === 229);
