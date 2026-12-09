// A compact, privacy-aware picture of the page for the agent: structure, text, layout hints,
// the host's design tokens and exemplar elements, and which frameworks are running.
import { shadowOf, OWN_ATTR, UI_ATTR, stableSelector, isUnstableClass } from './dom.js';

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META', 'TEMPLATE', 'BASE', 'HEAD']);
const VOID = new Set(['AREA', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'SOURCE', 'TRACK', 'WBR']);
// Framework dev overlays are noise for the agent.
const DEV_TOOLS = new Set(['NEXTJS-PORTAL', 'NEXT-ROUTE-ANNOUNCER', 'ASTRO-DEV-TOOLBAR', 'ASTRO-DEV-OVERLAY', 'VITE-ERROR-OVERLAY', 'VITE-PLUGIN-CHECKER-ERROR-OVERLAY', 'NUXT-DEVTOOLS-FRAME']);
const LANDMARK = new Set(['HEADER', 'NAV', 'MAIN', 'ASIDE', 'FOOTER', 'FORM', 'TABLE', 'DIALOG', 'SECTION']);
const KEEP_ATTRS = new Set(['id', 'class', 'role', 'name', 'type', 'href', 'placeholder', 'title', 'alt', 'for', 'colspan', 'rowspan', 'disabled', 'checked', 'selected', 'open', 'hidden', 'contenteditable', 'tabindex', 'action', 'method', 'target', 'src', 'value', 'slot', 'part']);
const SECRETY = /pass|secret|token|cvv|cvc|ssn|iban|card.?num|otp|pin\b/i;

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }
function clip(s, n) { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

function visible(el) {
  if (el.checkVisibility) return el.checkVisibility({ checkVisibilityCSS: true });
  const s = getComputedStyle(el);
  return s.display !== 'none' && s.visibility !== 'hidden';
}

function attrsOf(el, opt) {
  const out = [];
  let dataCount = 0;
  for (const a of Array.from(el.attributes)) {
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
    if (n === 'href' || n === 'src' || n === 'action') { try { const u = new URL(v, location.href); v = u.origin === location.origin ? u.pathname + u.search + u.hash : u.origin + u.pathname; } catch (_) {} v = clip(v, 80); }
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
  return el.tagName + '|' + Array.from(el.classList).filter((c) => !isUnstableClass(c)).sort().join('.') + '|' + (el.getAttribute('role') || '');
}

function serialize(root, opt) {
  let out = '';
  let nodes = 0;
  const picked = opt.picked;
  const vw = window.innerWidth, vh = window.innerHeight;
  const walk = (el, depth, hiddenDepth, inMask = false) => {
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
    let extra = '';
    if (!isVis) extra += ' data-l-hidden';
    // Typed values stay private, but the agent needs to know a field is not empty (template defaults, autofill).
    if ((tag === 'input' && !/^(checkbox|radio|hidden|submit|button|reset|image|file)$/i.test(el.type || '')) || tag === 'textarea') { try { if (el.value) extra += ' data-l-filled'; } catch (_) {} }
    if (el === picked) extra += ' data-l-picked';
    if (isVis && (LANDMARK.has(el.tagName) || el.getAttribute('role'))) {
      const r = el.getBoundingClientRect();
      if (r.width * r.height > 0) extra += ` data-l-box="${Math.round(r.left)},${Math.round(r.top + scrollY)},${Math.round(r.width)}x${Math.round(r.height)}"`;
    }
    if (tag === 'svg') { const lab = el.getAttribute('aria-label') || el.querySelector('title')?.textContent || ''; out += `${pad}<svg${lab ? ` aria-label="${esc(clip(lab, 40))}"` : ''}${attrsOf(el, opt).replace(/ class="[^"]*"/, '')}/>\n`; return; }
    if (tag === 'canvas' || tag === 'video' || tag === 'iframe') { out += `${pad}<${tag}${attrsOf(el, opt)}${extra}></${tag}>\n`; return; }
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      const secret = t === 'password' || SECRETY.test(el.name || '') || SECRETY.test(el.id || '');
      out += `${pad}<input${attrsOf(el, opt)}${extra}${secret ? ' data-l-secret' : ''}>\n`;
      return;
    }
    const open = `${pad}<${tag}${attrsOf(el, opt)}${extra}>`;
    if (VOID.has(el.tagName)) { out += open + '\n'; return; }
    // direct text
    let text = '';
    for (const c of el.childNodes) if (c.nodeType === 3) text += c.nodeValue;
    text = clip(text, opt.maxText);
    if (masked) text = maskText(text);
    if (tag === 'textarea') text = '';
    const kids = Array.from(el.children).filter((c) => !SKIP.has(c.tagName) && !c.hasAttribute(UI_ATTR));
    const sr = shadowOf(el);
    if (!kids.length && !sr && el.tagName !== 'SELECT') { out += `${open}${esc(text)}</${tag}>\n`; return; }
    out += open + (text ? esc(text) : '') + '\n';
    if (sr) {
      out += `${pad} <l-shadow-root>\n`;
      for (const c of Array.from(sr.children)) walk(c, depth + 2, hiddenDepth, masked);
      out += `${pad} </l-shadow-root>\n`;
    }
    if (!isVis && hiddenDepth >= opt.hiddenDepth) { if (kids.length) out += `${pad} <!-- ${kids.length} hidden children -->\n`; }
    else if (depth >= opt.maxDepth) { if (kids.length) out += `${pad} <!-- ${kids.length} children (depth limit) -->\n`; }
    else {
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
        const keep = run > collapseAt ? keepInRun : run;
        for (let k = i; k < i + keep; k++) walk(kids[k], depth + 1, isVis ? hiddenDepth : hiddenDepth + 1, masked);
        if (run > keep) {
          if (picked && kids.slice(i + keep, j).includes(picked)) walk(picked, depth + 1, hiddenDepth, masked);
          // (the same privacy rules as the walk: ignored content is left out, masked text is dotted)
          const textOf = (k2) => {
            if (matches(k2, IGNORE_SEL) || (k2.querySelector && k2.querySelector(IGNORE_SEL))) return '';
            const tx = clip((k2.textContent || '').replace(/\s+/g, ' ').trim(), 40);
            return matches(k2, MASK_SEL) || (k2.querySelector && k2.querySelector(MASK_SEL)) ? maskText(tx) : tx;
          };
          const texts = masked ? [] : kids.slice(i + keep, Math.min(j, i + keep + 15)).map(textOf).filter(Boolean);
          out += `${pad} <!-- …${run - keep} more <${kids[i].tagName.toLowerCase()}> like the above${texts.length ? `: ${esc(texts.join(' | ')).replace(/--/g, '—').replace(/>/g, '&gt;')}${run - keep > texts.length ? ' | …' : ''}` : ''} -->\n`;
        }
        i = j;
      }
    }
    out += `${pad}</${tag}>\n`;
  };
  walk(root, 0, 0);
  return { html: out, nodes };
}

export function domSnapshot({ maxChars = 160000, picked = null } = {}) {
  const levels = [
    { maxChars, maxText: 120, maxClasses: 8, collapseAt: 20, keepInRun: 8, maxDepth: 40, hiddenDepth: 3 },
    { maxChars, maxText: 100, maxClasses: 6, collapseAt: 6, keepInRun: 3, maxDepth: 34, hiddenDepth: 2 },
    { maxChars, maxText: 80, maxClasses: 6, collapseAt: 4, keepInRun: 2, maxDepth: 30, hiddenDepth: 1 },
    { maxChars, maxText: 50, maxClasses: 4, collapseAt: 3, keepInRun: 1, maxDepth: 22, hiddenDepth: 0 },
  ];
  let res;
  for (const lv of levels) {
    res = serialize(document.body || document.documentElement, { ...lv, picked });
    if (res.html.length <= maxChars) return { html: res.html, nodes: res.nodes, truncated: false };
  }
  return { html: res.html.slice(0, maxChars) + '\n<!-- snapshot truncated -->', nodes: res.nodes, truncated: true };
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

function deepAll(sel, limit = 400) {
  const out = [];
  const visit = (root) => {
    for (const el of root.querySelectorAll(sel)) { if (out.length >= limit) return; if (!el.closest(`[${UI_ATTR}],[${OWN_ATTR}]`)) out.push(el); }
    for (const host of root.querySelectorAll('*')) { const sr = shadowOf(host); if (sr && out.length < limit) visit(sr); }
  };
  visit(document);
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
    return { selector: stableSelector(el), className: typeof el.className === 'string' ? el.className.slice(0, 120) : '', color: s.color, background: s.backgroundColor, border: s.border, radius: s.borderRadius, padding: s.padding, font: `${s.fontWeight} ${s.fontSize} ${s.fontFamily.split(',')[0]}`, shadow: s.boxShadow !== 'none' ? s.boxShadow.slice(0, 60) : undefined };
  };
  const buttons = deepAll('button, [role="button"], a[class*="btn"], input[type="submit"]').filter(visible);
  let primary = null, best = -1, secondary = null;
  for (const b of buttons) {
    const c = parseColor(getComputedStyle(b).backgroundColor);
    if (!c || c.a < 0.5) { if (!secondary) secondary = b; continue; }
    const sat = saturation(c);
    if (sat > best) { best = sat; primary = b; }
    else if (!secondary && sat < 0.15) secondary = b;
  }
  const input = deepAll('input[type="text"], input[type="search"], input:not([type]), select, textarea').filter(visible)[0];
  const table = deepAll('table').filter(visible)[0];
  const badge = deepAll('span, small, em').filter((el) => { if (!visible(el)) return false; const s = getComputedStyle(el); const c = parseColor(s.backgroundColor); return c && c.a > 0.3 && parseFloat(s.borderRadius) >= 4 && el.textContent.trim().length < 24 && el.children.length === 0; })[0];
  const card = deepAll('div, section, article').filter((el) => { if (!visible(el)) return false; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return r.width > 160 && r.height > 60 && r.width < innerWidth * 0.7 && parseFloat(s.borderRadius) >= 4 && (s.boxShadow !== 'none' || parseFloat(s.borderTopWidth) > 0); })[0];
  const link = deepAll('a[href]').filter(visible).find((a) => !a.closest('nav')) || deepAll('a[href]').filter(visible)[0];
  const h = deepAll('h1, h2').filter(visible)[0];
  return {
    colorScheme: lum(bgc) < 0.35 ? 'dark' : 'light',
    background: bg, text: bs.color, font: bs.fontFamily, fontSize: bs.fontSize, lineHeight: bs.lineHeight,
    heading: h ? { font: getComputedStyle(h).fontFamily.split(',')[0], weight: getComputedStyle(h).fontWeight, size: getComputedStyle(h).fontSize } : null,
    link: link ? getComputedStyle(link).color : null,
    exemplars: { primaryButton: pick(primary), secondaryButton: pick(secondary && secondary !== primary ? secondary : null), input: pick(input), table: pick(table), badge: pick(badge), card: pick(card) },
  };
}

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
  if (w.__VUE__ || has('[data-v-app]') || Array.from(d.querySelectorAll('body *')).slice(0, 300).some((e) => e.__vue_app__ || e.__vueParentComponent)) fw.push('vue');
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
  const hosts = Array.from(d.querySelectorAll('*')).filter((e) => e.tagName.includes('-') && shadowOf(e) && !e.hasAttribute(UI_ATTR) && !DEV_TOOLS.has(e.tagName));
  if (hosts.length) fw.push(`web-components (${Array.from(new Set(hosts.map((h) => h.tagName.toLowerCase()))).slice(0, 6).join(', ')})`);
  if (w.Lit || w.litElementVersions) fw.push('lit');
  if (has('meta[http-equiv="Content-Security-Policy"]')) fw.push('csp-meta');
  return fw;
}

// Rough "is this an SSR app that hydrates?" so changes wait for hydration before touching the DOM.
export function needsHydrationWait() {
  const w = window; const d = document;
  return !!(w.__NEXT_DATA__ || w.__next_f || w.__NUXT__ || w.__remixContext || w.__reactRouterContext || d.querySelector('astro-island,[data-sveltekit-hydrate],[ngh],script[src*="/_next/"],#__docusaurus,#___gatsby'));
}
