// A compact, privacy-aware picture of the page for the agent: structure, text, layout hints,
// the host's design tokens and exemplar elements, and which frameworks are running.
import { shadowOf, OWN_ATTR, UI_ATTR, stableSelector, isUnstableClass, layoutClass } from './dom.js';
import { cut } from '../shared/text.js';
import { originKey, pageBase } from './network.js';

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META', 'TEMPLATE', 'BASE', 'HEAD']);
const VOID = new Set(['AREA', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'SOURCE', 'TRACK', 'WBR']);
// Framework dev overlays are noise for the agent.
const DEV_TOOLS = new Set(['NEXTJS-PORTAL', 'NEXT-ROUTE-ANNOUNCER', 'ASTRO-DEV-TOOLBAR', 'ASTRO-DEV-OVERLAY', 'VITE-ERROR-OVERLAY', 'VITE-PLUGIN-CHECKER-ERROR-OVERLAY', 'NUXT-DEVTOOLS-FRAME']);
const LANDMARK = new Set(['HEADER', 'NAV', 'MAIN', 'ASIDE', 'FOOTER', 'FORM', 'TABLE', 'DIALOG', 'SECTION']);
const KEEP_ATTRS = new Set(['id', 'class', 'role', 'name', 'type', 'href', 'placeholder', 'title', 'alt', 'for', 'colspan', 'rowspan', 'disabled', 'checked', 'selected', 'open', 'hidden', 'contenteditable', 'tabindex', 'action', 'method', 'target', 'src', 'value', 'slot', 'part']);
const SECRETY = /pass|secret|token|cvv|cvc|ssn|iban|card.?num|otp|pin\b/i;

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }
function clip(s, n) { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? cut(s, n - 1) + '…' : s; }

function visible(el) {
  if (el.checkVisibility) return el.checkVisibility({ checkVisibilityCSS: true });
  const s = getComputedStyle(el);
  return s.display !== 'none' && s.visibility !== 'hidden';
}

function attrsOf(el, opt) {
  const out = [];
  let dataCount = 0;
  for (const a of [...el.attributes]) {
    const n = a.name; let v = a.value;
    if (n === UI_ATTR) continue;
    if (n === OWN_ATTR) { out.push(`${OWN_ATTR}="${esc(v)}"`); continue; }
    const isData = n.startsWith('data-');
    const isAria = n.startsWith('aria-');
    const isScoped = /^(data-v-|_ngcontent-|_nghost-)/.test(n);
    if (!(KEEP_ATTRS.has(n) || isAria || isData || isScoped)) continue;
    if (isScoped) { out.push(n); continue; }
    if (isData && ++dataCount > 6) continue;
    if (n === 'value') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (!(el.tagName === 'BUTTON' || t === 'submit' || t === 'button' || t === 'checkbox' || t === 'radio' || el.tagName === 'OPTION')) continue;
    }
    if (n === 'href' || n === 'src' || n === 'action') { try { const u = new URL(v, pageBase()); v = originKey(u) === originKey(location) ? u.pathname + u.search + u.hash : originKey(u) + u.pathname; } catch (_) {} v = clip(v, 80); }
    if (n === 'class') {
      const cls = v.split(/\s+/).filter(Boolean);
      v = cls.slice(0, opt.maxClasses).join(' ') + (cls.length > opt.maxClasses ? ' …' : '');
    }
    if (n === 'style') continue;
    out.push(v === '' ? n : `${n}="${esc(clip(v, isData ? 40 : 100))}"`);
  }
  return out.length ? ' ' + out.join(' ') : '';
}

// Privacy markers. Liquid's own, plus the ones apps already use for session-replay tools (FullStory, Sentry,
// rrweb/PostHog, Hotjar, LogRocket), so an app already annotated for those needs nothing new.
// Ignored: the element is left out of what the AI sees. Masked: its structure stays, its text becomes •••.
const IGNORE_SEL = '[data-liquid-ignore], .fs-exclude, .sentry-block, [data-sentry-block], .rr-block, .ph-no-capture';
const MASK_SEL = '[data-liquid-mask], [data-private], [data-hj-suppress], .fs-mask, .sentry-mask, [data-sentry-mask], .rr-mask, .lr-hide, .ph-mask';
const matches = (el, sel) => { try { return el.matches(sel); } catch (_) { return false; } };
const maskText = (t) => t.replace(/\S/g, '•').replace(/•{4,}/g, '••••');

function signature(el) {
  return el.tagName + '|' + [...el.classList].filter((c) => !isUnstableClass(c)).sort().join('.') + '|' + (el.getAttribute('role') || '');
}

// ---------- fitting a big page into the agent's budget ----------
// Page chrome (navigation, sidebars, the page header and footer) and what is far off-screen are what the agent needs
// least: they are shortened first (to their links, buttons, fields and headings, then to a one-line summary), while
// the main content, what is in view and the element the person pointed at keep their full structure.
const CHROME_TAGS = new Set(['NAV', 'ASIDE', 'HEADER', 'FOOTER']);
const CHROME_ROLES = /^(navigation|complementary|banner|contentinfo)$/;
// what a shortened region still shows
const ITEMS = 'a[href], button, input, select, textarea, label, summary, h1, h2, h3, h4, h5, h6, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="heading"], img[alt]';
function isChrome(el) {
  if (CHROME_ROLES.test(el.getAttribute('role') || '')) return true;
  if (!CHROME_TAGS.has(el.tagName)) return false;
  // a <header> or <footer> of an article or section is part of the content, not the page's frame
  return !((el.tagName === 'HEADER' || el.tagName === 'FOOTER') && el.parentElement && el.parentElement.closest('main, article, section, [role="main"], [role="article"], [role="region"], dialog'));
}
// The passes, from most to least detail: d is the detail level (DETAIL below); chrome is how page chrome is shown
// ('full', 'compact': only its items, 'summary': one line); off / main are rules for regions off-screen outside and
// inside the main content: [viewports away, how], the first that applies wins. (A page without a <main> is all main
// content; <main> itself, and whatever holds the picked element, is never shortened as a whole.)
const PASSES = [
  { d: 0 }, { d: 1 },
  { d: 1, chrome: 'compact', off: [[2, 'compact']] },
  { d: 1, chrome: 'compact', off: [[1, 'compact']], main: [[4, 'compact']] },
  { d: 2, chrome: 'summary', off: [[1, 'summary']], main: [[2, 'compact']] },
  { d: 2, chrome: 'summary', off: [[0.5, 'summary']], main: [[3, 'summary'], [1, 'compact']] },
  { d: 3, chrome: 'summary', off: [[0.25, 'summary']], main: [[1, 'summary'], [0.5, 'compact']] },
  { d: 3, chrome: 'summary', off: [[0.1, 'summary']], main: [[0.25, 'summary']] },
];

function serialize(root, opt) {
  let out = '';
  let nodes = 0;
  const picked = opt.picked;
  const vw = window.innerWidth, vh = window.innerHeight;
  const policy = opt.policy && opt.policy.chrome ? opt.policy : null;
  const main = policy || opt.focus ? document.querySelector('main, [role="main"]') : null;
  // the picked element and everything around it (across shadow roots) always keep their structure
  const keep = new Set();
  for (let n = picked; n; n = n.parentNode || n.host) keep.add(n);
  const focus = opt.focus || null; // where the main content, the view and the picked element start in the output
  // how many viewports away from the view an element is (0: in view, or no box to tell)
  const away = (r) => (r.width * r.height > 0 ? Math.max(r.bottom < 0 ? -r.bottom / vh : r.top > vh ? (r.top - vh) / vh : 0, r.right < 0 ? -r.right / vw : r.left > vw ? (r.left - vw) / vw : 0) : 0);
  const rule = (rules, dist) => { for (const [min, how] of rules || []) if (dist > min) return how; return 'full'; };
  const extrasOf = (el, tag, isVis) => {
    let extra = '';
    if (!isVis) extra += ' data-l-hidden';
    // Typed values stay private, but the agent needs to know a field is not empty (template defaults, autofill).
    if ((tag === 'input' && !/^(checkbox|radio|hidden|submit|button|reset|image|file)$/i.test(el.type || '')) || tag === 'textarea') { try { if (el.value) extra += ' data-l-filled'; } catch (_) {} }
    if (el === picked) extra += ' data-l-picked';
    if (isVis && (LANDMARK.has(el.tagName) || el.getAttribute('role'))) {
      const r = el.getBoundingClientRect();
      if (r.width * r.height > 0) extra += ` data-l-box="${Math.round(r.left)},${Math.round(r.top + scrollY)},${Math.round(r.width)}x${Math.round(r.height)}"`;
    }
    return extra;
  };
  const inputTag = (el, pad, extra) => {
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    const secret = t === 'password' || SECRETY.test(el.name || '') || SECRETY.test(el.id || '');
    return `${pad}<input${attrsOf(el, opt)}${extra}${secret ? ' data-l-secret' : ''}>\n`;
  };
  const textOf = (el, n) => {
    if (matches(el, IGNORE_SEL) || (el.querySelector && el.querySelector(IGNORE_SEL))) return '';
    const tx = clip(el.textContent || el.getAttribute('aria-label') || el.getAttribute('alt') || '', n);
    return matches(el, MASK_SEL) || el.closest(MASK_SEL) || (el.querySelector && el.querySelector(MASK_SEL)) ? maskText(tx) : tx;
  };
  // A region shortened to fit: its own tag, then only its links, buttons, fields and headings (compact), or a line
  // that counts them and quotes their text (summary). Privacy markers apply as in the full walk.
  const shorten = (el, tag, pad, extra, how, masked) => {
    let items = []; let unseen = 0;
    // (an item inside another one, say the heading inside a link, shows through it; fields always show)
    // On a huge region (a 100k-row table off-screen) only the first 2,000 are looked at; the rest are counted as found.
    try {
      const all = el.querySelectorAll(ITEMS); const n = Math.min(all.length, 2000);
      for (let i = 0; i < n; i++) { const it = all[i]; if (!it.closest(IGNORE_SEL) && !it.closest(`[${UI_ATTR}]`) && (/^(INPUT|SELECT|TEXTAREA)$/.test(it.tagName) || !(it.parentElement && it.parentElement !== el && el.contains(it.parentElement.closest(ITEMS))))) items.push(it); }
      unseen = all.length - n;
    } catch (_) {}
    out += `${pad}<${tag}${attrsOf(el, opt)}${extra}>\n`;
    if (how === 'compact') {
      out += `${pad} <!-- shortened to fit: only its links, buttons, fields and headings -->\n`;
      const shown = items.slice(0, opt.compactItems);
      for (const it of shown) {
        const t = it.tagName.toLowerCase();
        const ex = extrasOf(it, t, visible(it));
        if (t === 'input') out += inputTag(it, `${pad} `, ex);
        else if (t === 'img') out += `${pad} <img${attrsOf(it, opt)}${ex}>\n`;
        else if (t === 'textarea' || t === 'select') out += `${pad} <${t}${attrsOf(it, opt)}${ex}></${t}>\n`;
        else { const tx = textOf(it, opt.maxText); out += `${pad} <${t}${attrsOf(it, opt)}${ex}>${esc(masked ? maskText(tx) : tx)}</${t}>\n`; }
      }
      if (items.length + unseen > shown.length) out += `${pad} <!-- …${items.length + unseen - shown.length} more like these -->\n`;
    } else {
      const count = (sel) => { try { return el.querySelectorAll(sel).length; } catch (_) { return 0; } };
      const parts = [['link', count('a[href]')], ['button', count('button, [role="button"]')], ['field', count('input:not([type="hidden"]), select, textarea')], ['heading', count('h1, h2, h3, h4, h5, h6')]].filter(([, k]) => k).map(([w, k]) => `${k} ${w}${k > 1 ? 's' : ''}`);
      const texts = masked ? [] : items.slice(0, 15).map((it) => textOf(it, 30)).filter(Boolean);
      out += `${pad} <!-- shortened to fit${parts.length ? `: ${parts.join(', ')}` : ''}${texts.length ? ` (${esc(texts.join(' | ')).replace(/--/g, '—').replace(/>/g, '&gt;')}${items.length + unseen > texts.length ? ' | …' : ''})` : ''} -->\n`;
    }
    out += `${pad}</${tag}>\n`;
  };
  const walk = (el, depth, hiddenDepth, inMask = false, inMain = false) => {
    if (out.length > opt.maxChars) return;
    if (el.nodeType !== 1 || SKIP.has(el.tagName)) return;
    if (el.hasAttribute(UI_ATTR)) return;
    if (DEV_TOOLS.has(el.tagName) || (el.className && typeof el.className === 'string' && /(^|\s)(tsqd-|TanStackRouterDevtools)/.test(el.className))) return;
    if (matches(el, IGNORE_SEL)) { out += `${' '.repeat(Math.min(depth, 24))}<!-- private content left out -->\n`; return; }
    const masked = inMask || matches(el, MASK_SEL);
    nodes++;
    const tag = el.tagName.toLowerCase();
    const pad = ' '.repeat(Math.min(depth, 24));
    const isVis = visible(el);
    const extra = extrasOf(el, tag, isVis);
    if (el === main) { inMain = true; if (focus && focus.main == null) focus.main = out.length; }
    if (focus) {
      // (the last pass, cut around the picked element: it walks on until that element, then a budget past it)
      if (el === picked) { focus.picked = out.length; opt.maxChars = Math.min(opt.maxChars, out.length + opt.budget); }
      else if (focus.view == null && depth > 1 && isVis && (inMain || !main) && !isChrome(el)) { const r = el.getBoundingClientRect(); if (r.width * r.height > 0 && r.bottom > 0 && r.top < vh) focus.view = out.length; }
    }
    if (policy && depth > 0 && isVis && el !== main && !keep.has(el) && el.children.length) {
      let how;
      if (isChrome(el) && !(main && el.contains(main))) how = policy.chrome;
      else how = rule(inMain || !main ? policy.main : policy.off, away(el.getBoundingClientRect()));
      if (how && how !== 'full') { shorten(el, tag, pad, extra, how, masked); return; }
    }
    if (tag === 'svg') { const lab = el.getAttribute('aria-label') || el.querySelector('title')?.textContent || ''; out += `${pad}<svg${lab ? ` aria-label="${esc(clip(lab, 40))}"` : ''}${attrsOf(el, opt).replace(/ class="[^"]*"/, '')}/>\n`; return; }
    if (tag === 'canvas' || tag === 'video' || tag === 'iframe') { out += `${pad}<${tag}${attrsOf(el, opt)}${extra}></${tag}>\n`; return; }
    if (tag === 'input') { out += inputTag(el, pad, extra); return; }
    const open = `${pad}<${tag}${attrsOf(el, opt)}${extra}>`;
    if (VOID.has(el.tagName)) { out += open + '\n'; return; }
    // direct text
    let text = '';
    for (const c of el.childNodes) if (c.nodeType === 3) text += c.nodeValue;
    text = clip(text, opt.maxText);
    if (masked) text = maskText(text);
    if (tag === 'textarea') text = '';
    const kids = [...el.children].filter((c) => !SKIP.has(c.tagName) && !c.hasAttribute(UI_ATTR));
    const sr = shadowOf(el);
    if (!kids.length && !sr && el.tagName !== 'SELECT') { out += `${open}${esc(text)}</${tag}>\n`; return; }
    out += open + (text ? esc(text) : '') + '\n';
    if (sr) {
      out += `${pad} <l-shadow-root>\n`;
      for (const c of [...sr.children]) walk(c, depth + 2, hiddenDepth, masked, inMain);
      out += `${pad} </l-shadow-root>\n`;
    }
    const limit = !isVis && hiddenDepth >= opt.hiddenDepth ? 'hidden children' : depth >= opt.maxDepth ? 'children (depth limit)' : null;
    // Past a limit only the way down to the picked element is followed (the rest is counted), so it is never lost.
    const held = limit && el !== picked && keep.has(el) ? kids.filter((k2) => keep.has(k2)) : [];
    if (limit) {
      if (kids.length > held.length) out += `${pad} <!-- ${kids.length - held.length}${held.length ? ' other' : ''} ${limit} -->\n`;
      for (const k2 of held) walk(k2, depth + 1, hiddenDepth, masked, inMain);
    } else {
      // Collapse long runs of similar siblings (table rows, list items, cards), but never the cells of a row or the
      // items of a navigation, menu or tab list: those are each different (columns, pages), and the agent needs to
      // see every one. What a collapsed run holds is still listed by its text.
      const role = el.getAttribute('role') || '';
      const distinct = el.tagName === 'TR' || /^(row|tablist|menu|menubar|navigation|toolbar|radiogroup)$/.test(role) || el.tagName === 'NAV' || el.tagName === 'DL'
        || ((el.tagName === 'UL' || el.tagName === 'OL') && !!el.closest('nav, [role="navigation"], [role="menu"], [role="menubar"], header, aside'));
      const collapseAt = distinct ? 60 : opt.collapseAt; const keepInRun = distinct ? 40 : opt.keepInRun;
      let i = 0;
      while (i < kids.length) {
        const sig = signature(kids[i]);
        let j = i + 1;
        while (j < kids.length && signature(kids[j]) === sig) j++;
        const run = j - i;
        const inRun = run > collapseAt ? keepInRun : run;
        for (let k = i; k < i + inRun; k++) walk(kids[k], depth + 1, isVis ? hiddenDepth : hiddenDepth + 1, masked, inMain);
        if (run > inRun) {
          const rest = kids.slice(i + inRun, j);
          const held = rest.find((k2) => keep.has(k2)); // the picked element, or what holds it
          if (held) walk(held, depth + 1, hiddenDepth, masked, inMain);
          // (the same privacy rules as the walk: ignored content is left out, masked text is dotted)
          const textOf = (k2) => {
            if (matches(k2, IGNORE_SEL) || (k2.querySelector && k2.querySelector(IGNORE_SEL))) return '';
            const tx = clip((k2.textContent || '').replace(/\s+/g, ' ').trim(), 40);
            return matches(k2, MASK_SEL) || (k2.querySelector && k2.querySelector(MASK_SEL)) ? maskText(tx) : tx;
          };
          const texts = masked ? [] : kids.slice(i + inRun, Math.min(j, i + inRun + 15)).map(textOf).filter(Boolean);
          out += `${pad} <!-- …${run - inRun} more <${kids[i].tagName.toLowerCase()}> like the above${texts.length ? `: ${esc(texts.join(' | ')).replace(/--/g, '—').replace(/>/g, '&gt;')}${run - inRun > texts.length ? ' | …' : ''}` : ''} -->\n`;
        }
        i = j;
      }
    }
    out += `${pad}</${tag}>\n`;
  };
  walk(root, 0, 0);
  return { html: out, nodes };
}

// The snapshot within maxChars: each pass leaves out more (less detail per element, then chrome and off-screen
// regions shortened), and the first that fits is used. A page too big for every pass is cut around what matters most
// (the element the person pointed at, else what is in view in the main content), keeping the start of the page.
const DETAIL = [
  { maxText: 120, maxClasses: 8, collapseAt: 20, keepInRun: 8, maxDepth: 40, hiddenDepth: 3, compactItems: 40 },
  { maxText: 100, maxClasses: 6, collapseAt: 6, keepInRun: 3, maxDepth: 34, hiddenDepth: 2, compactItems: 30 },
  { maxText: 80, maxClasses: 6, collapseAt: 4, keepInRun: 2, maxDepth: 30, hiddenDepth: 1, compactItems: 20 },
  { maxText: 50, maxClasses: 4, collapseAt: 3, keepInRun: 1, maxDepth: 22, hiddenDepth: 0, compactItems: 12 },
];
export function domSnapshot({ maxChars = 45000, picked = null } = {}) {
  const steps = snapshotSteps({ maxChars, picked });
  for (;;) { const r = steps.next(); if (r.done) return r.value; }
}
// The same, giving the page back between passes (each pass is one walk; on a page of 100k+ elements several walks in
// one go would be one long task): what a request to the agent uses.
export async function domSnapshotSliced({ maxChars = 45000, picked = null } = {}) {
  const steps = snapshotSteps({ maxChars, picked });
  for (;;) { const r = steps.next(); if (r.done) return r.value; await nextTask(); }
}
export const nextTask = () => new Promise((r) => { try { if (typeof scheduler !== 'undefined' && scheduler && typeof scheduler.yield === 'function') { scheduler.yield().then(r, r); return; } } catch (_) {} setTimeout(r, 0); });
function* snapshotSteps({ maxChars, picked }) {
  const root = document.body || document.documentElement;
  let res;
  for (let p = 0; p < PASSES.length; p++) {
    if (p) yield;
    if (picked && !picked.isConnected) picked = null; // (the page moved on meanwhile)
    res = serialize(root, { ...DETAIL[PASSES[p].d], maxChars, policy: PASSES[p], picked });
    if (res.html.length <= maxChars) return { html: res.html, nodes: res.nodes, truncated: false, pass: p };
  }
  yield;
  const focus = {};
  // (with a picked element the walk goes on until it, then a budget past it; never more than 20 budgets in all, in
  // case the picked element is somewhere the walk never goes: private, or in a closed shadow root)
  res = serialize(root, { ...DETAIL[3], maxChars: picked ? maxChars * 20 : maxChars * 3, budget: maxChars, policy: PASSES[PASSES.length - 1], picked, focus });
  const at = focus.picked ?? focus.view ?? focus.main ?? null;
  return { html: cutAround(res.html, at, maxChars), nodes: res.nodes, truncated: true, pass: PASSES.length };
}

// html within max characters, cut only at line ends: the start of the page, and the stretch around `at`.
export function cutAround(html, at, max) {
  const tail = '\n<!-- snapshot truncated: the rest of the page is left out -->';
  const lineCut = (s, n) => { if (s.length <= n) return s; const i = s.lastIndexOf('\n', n); return i > 0 ? s.slice(0, i + 1) : cut(s, n); };
  if (html.length <= max) return html;
  const room = max - tail.length - 120;
  if (at == null || at + 2000 < room * 0.75) return lineCut(html, room) + tail;
  const head = lineCut(html, Math.floor(room * 0.15));
  const win = room - head.length;
  let start = Math.max(head.length, at - Math.floor(win / 3));
  const nl = html.indexOf('\n', start - 1); start = nl >= 0 && nl < at ? nl + 1 : start;
  const body = lineCut(html.slice(start), win);
  return `${head}<!-- …${start - head.length} characters of the page left out here to fit -->\n${body}${start + body.length < html.length ? tail : ''}`;
}

// ---------- the host's look ----------
function parseColor(c) { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r, g, b, a }; }
function lum({ r, g, b }) { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); }
function saturation({ r, g, b }) { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx === 0 ? 0 : (mx - mn) / mx; }
function effectiveBg(el) {
  let n = el;
  while (n && n.nodeType === 1) { const c = parseColor(getComputedStyle(n).backgroundColor); if (c && c.a > 0.5) return getComputedStyle(n).backgroundColor; n = n.parentElement || (n.getRootNode() && n.getRootNode().host); }
  return 'rgb(255, 255, 255)';
}

// Inside Liquid's own UI or something a change added, shadow roots included (closest() stops at a shadow root, so
// the widget's launcher, inside its shadow root, would otherwise pass for the app's primary button).
function isOwnUi(el) {
  for (let n = el; n; n = n.parentNode || n.host) if (n.nodeType === 1 && (n.hasAttribute(UI_ATTR) || n.hasAttribute(OWN_ATTR))) return true;
  return false;
}
// The page's shadow roots (nested ones too), outside Liquid's own UI: looked for once per styleProfile() (one pass over
// a page of 200k elements, not one per query).
function shadowRoots() {
  const out = [];
  const visit = (root) => { for (const host of root.querySelectorAll('*')) { if (host.hasAttribute(UI_ATTR)) continue; const sr = shadowOf(host); if (sr) { out.push(sr); visit(sr); } } };
  visit(document);
  return out;
}
function deepAll(sel, limit = 400, roots = shadowRoots()) {
  const out = [];
  for (const root of [document, ...roots]) {
    for (const el of root.querySelectorAll(sel)) { if (out.length >= limit) return out; if (!el.closest(`[${UI_ATTR}],[${OWN_ATTR}]`) && (root === document || !isOwnUi(el))) out.push(el); }
  }
  return out;
}

export function styleProfile() {
  const body = document.body || document.documentElement;
  const bs = getComputedStyle(body);
  const bg = effectiveBg(body);
  const bgc = parseColor(bg) || { r: 255, g: 255, b: 255 };
  const pick = (el) => {
    if (!el) return null;
    const s = getComputedStyle(el);
    return { selector: stableSelector(el), className: typeof el.className === 'string' ? cut(el.className, 120) : '', color: s.color, background: s.backgroundColor, border: s.border, radius: s.borderRadius, padding: s.padding, font: `${s.fontWeight} ${s.fontSize} ${s.fontFamily.split(',')[0]}`, shadow: s.boxShadow !== 'none' ? s.boxShadow.slice(0, 60) : undefined };
  };
  const roots = shadowRoots();
  const deep = (sel) => deepAll(sel, 400, roots);
  const buttons = deep('button, [role="button"], a[class*="btn"], input[type="submit"]').filter(visible);
  let primary = null, best = -1, secondary = null;
  for (const b of buttons) {
    const c = parseColor(getComputedStyle(b).backgroundColor);
    if (!c || c.a < 0.5) { if (!secondary) secondary = b; continue; }
    const sat = saturation(c);
    if (sat > best) { best = sat; primary = b; }
    else if (!secondary && sat < 0.15) secondary = b;
  }
  const input = deep('input[type="text"], input[type="search"], input:not([type]), select, textarea').filter(visible)[0];
  const table = deep('table').filter(visible)[0];
  const badge = deep('span, small, em').filter((el) => { if (!visible(el)) return false; const s = getComputedStyle(el); const c = parseColor(s.backgroundColor); return c && c.a > 0.3 && parseFloat(s.borderRadius) >= 4 && el.textContent.trim().length < 24 && el.children.length === 0; })[0];
  const card = deep('div, section, article').filter((el) => { if (!visible(el)) return false; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return r.width > 160 && r.height > 60 && r.width < innerWidth * 0.7 && parseFloat(s.borderRadius) >= 4 && (s.boxShadow !== 'none' || parseFloat(s.borderTopWidth) > 0); })[0];
  const links = deep('a[href]').filter(visible); const link = links.find((a) => !a.closest('nav')) || links[0];
  const h = deep('h1, h2').filter(visible)[0];
  return {
    colorScheme: lum(bgc) < 0.35 ? 'dark' : 'light',
    background: bg, text: bs.color, font: bs.fontFamily, fontSize: bs.fontSize, lineHeight: bs.lineHeight,
    heading: h ? { font: getComputedStyle(h).fontFamily.split(',')[0], weight: getComputedStyle(h).fontWeight, size: getComputedStyle(h).fontSize } : null,
    link: link ? getComputedStyle(link).color : null,
    exemplars: { primaryButton: pick(primary), secondaryButton: pick(secondary && secondary !== primary ? secondary : null), input: pick(input), table: pick(table), badge: pick(badge), card: pick(card) },
  };
}

// The page's layout class (phone / tablet / desktop, by width) and pointer, for the agent's context: the runtime's
// own classifier (dom.js), so snapshots and health reports always agree.
export function viewportClass() { return layoutClass(); }

export function detectFrameworks() {
  const w = window; const d = document; const fw = [];
  const has = (sel) => { try { return !!d.querySelector(sel); } catch (_) { return false; } };
  const reactRoot = d.getElementById('root') || d.getElementById('app') || d.getElementById('__next') || d.getElementById('__docusaurus') || d.getElementById('___gatsby') || d.body;
  const reactKeys = (el) => el && Object.keys(el).some((k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$') || k.startsWith('_reactRootContainer'));
  if (w.__NEXT_DATA__ || w.__next_f || has('#__next') || has('script[src*="/_next/"]')) fw.push('next.js');
  if (has('#__docusaurus')) fw.push('docusaurus');
  if (has('#___gatsby')) fw.push('gatsby');
  if (w.__remixContext || w.__reactRouterContext) fw.push('remix/react-router');
  if (reactKeys(reactRoot) || has('[data-reactroot]') || (reactRoot && reactRoot.firstElementChild && reactKeys(reactRoot.firstElementChild))) fw.push('react');
  if (w.__NUXT__ || has('#__nuxt')) fw.push('nuxt');
  if (w.__VUE__ || has('[data-v-app]') || [...d.querySelectorAll('body *')].slice(0, 300).some((e) => e.__vue_app__ || e.__vueParentComponent)) fw.push('vue');
  if (has('[class*="svelte-"]') || w.__svelte || w.__sveltekit_dev || has('[data-sveltekit-preload-data]')) fw.push('svelte');
  if (has('[ng-version]')) fw.push('angular');
  if (w.angular && w.angular.version) fw.push('angularjs');
  if (w.htmx || has('[hx-get],[hx-post],[data-hx-get]')) fw.push('htmx');
  if (w.Turbo || has('turbo-frame')) fw.push('hotwire/turbo');
  if (w.Alpine || has('[x-data]')) fw.push('alpine.js');
  if (w.Livewire) fw.push('livewire');
  if (has('[data-phx-main],[data-phx-session]')) fw.push('phoenix-liveview');
  if (has('astro-island')) fw.push('astro');
  if (w.Ember) fw.push('ember');
  if (w.jQuery) fw.push('jquery');
  if (has('[data-testid="stApp"],.stApp')) fw.push('streamlit');
  if (w.Shiny) fw.push('shiny');
  if (has('gradio-app') || w.gradio_config) fw.push('gradio');
  if (w.Blazor) fw.push('blazor');
  if (w.Elm) fw.push('elm');
  if (w.preact || w.__PREACT_DEVTOOLS__) fw.push('preact');
  if (w.Solid$$ || has('[data-hk]')) fw.push('solid');
  if (w.Qwik || has('[q\\:container]')) fw.push('qwik');
  const hosts = [...d.querySelectorAll('*')].filter((e) => e.tagName.includes('-') && shadowOf(e) && !e.hasAttribute(UI_ATTR) && !DEV_TOOLS.has(e.tagName));
  if (hosts.length) fw.push(`web-components (${[...new Set(hosts.map((h) => h.tagName.toLowerCase()))].slice(0, 6).join(', ')})`);
  if (w.Lit || w.litElementVersions) fw.push('lit');
  if (has('meta[http-equiv="Content-Security-Policy"]')) fw.push('csp-meta');
  return fw;
}

// Rough "is this an SSR app that hydrates?" so changes wait for hydration before touching the DOM.
export function needsHydrationWait() {
  const w = window; const d = document;
  return !!(w.__NEXT_DATA__ || w.__next_f || w.__NUXT__ || w.__remixContext || w.__reactRouterContext || d.querySelector('astro-island,[data-sveltekit-hydrate],[ngh],script[src*="/_next/"],#__docusaurus,#___gatsby'));
}
