// Which class names and ids an app's build or framework generates (they change with every build, render order, role
// or locale), shared by the browser (stable selectors, snapshots) and the server (the agent's page tools, validation).
// (No regex lookbehind: this file is in the browser bundle, and Safari before 16.4 can't parse it.)

// [pattern, what generates it]
const CLASS_RULES = [
  [/^css-[a-z0-9]{5,8}(-|$)/i, 'Emotion/MUI'],                       // css-1hw9j7s, css-1hw9j7s-MuiButtonBase-root
  [/^css-dev-only-do-not-override-/, 'Ant Design'],
  [/^sc-[a-z0-9]+$/i, 'styled-components'],
  [/^jsx-\d+$/, 'styled-jsx'],
  [/^svelte-[a-z0-9]+$/i, 'Svelte'],
  [/^astro-[a-z0-9]{8}$/i, 'Astro'],
  [/^jss\d+$/, 'JSS'],
  [/^[A-Za-z]*[A-Z][\w]*-[\w]+-\d+$/, 'JSS/makeStyles'],             // makeStyles-root-12, MuiButton-root-34
  [/^_[a-zA-Z0-9-]+_[a-z0-9]{5}(_\d+)?$/, 'CSS Modules'],            // _table_x7f2a_12, _nav-item_1x2y3_12
  [/[A-Za-z]+-module__/, 'CSS Modules'],                             // page-module__E0kJGG__main (Turbopack)
  [/^m_[0-9a-f]{6,8}$/, 'Mantine'],                                  // m_77c9d27d
  [/^_[a-z0-9]*\d[a-z0-9]*$/i, 'vanilla-extract'],                   // _1dsy8a30
  [/^c-[a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*(-|$)/, 'Stitches'],             // c-dhzjXW, c-PJLV
  [/^ng-(tns|star|trigger)/, 'Angular animations'],
  [/^emotion-/, 'Emotion'],
  [/^[a-z]{1,3}-(?=[a-z]*\d)[a-z0-9]{6,}$/i, 'a CSS-in-JS library'], // x-9f8e7d6 (not btn-primary)
];
// [name]_[local]__[hash] (Next.js/webpack CSS Modules, vanilla-extract debug ids): the hash has digits, capitals, - or _
const MODULE_HASH = /^[a-zA-Z0-9]+_[a-zA-Z0-9-]+__([a-zA-Z0-9_-]{5,10})$/;

// Why a class name is unstable ('' when it looks hand-written).
export function unstableClassReason(c) {
  if (!c) return 'empty';
  if (c.length > 40) return 'too long to be hand-written';
  for (const [re, what] of CLASS_RULES) if (re.test(c)) return what;
  const mh = MODULE_HASH.exec(c);
  if (mh && /[A-Z0-9_-]/.test(mh[1])) return 'CSS Modules';
  if (/^[a-z0-9]{6,}$/i.test(c) && /\d/.test(c) && /[a-z]/i.test(c)) return 'a build hash'; // random-looking token
  // styled-components (kGZsdx, bZkfAO) and other letter-only hashes: mixed case that is not camelCase words
  if (/^[a-zA-Z]{5,24}$/.test(c) && (c.match(/[A-Z]/g) || []).length >= 2 && /[a-z]/.test(c)) {
    const parts = c.split(/(?=[A-Z])/);
    if (parts.some((p, i) => p.length === 1 && (i > 0 || /^[a-z]$/.test(p)))) return 'styled-components or another CSS-in-JS library';
  }
  if (/^(hover|focus|active|is-|has-)/.test(c)) return 'a state class';
  return '';
}
export function isUnstableClass(c) { return !!unstableClassReason(c); }

// Ids a framework generates from a counter or render order (React useId, Angular Material, Ember, Radix, Headless UI…).
// Hand-written ids rarely carry numbers; those that do ("step-2") are "weak": used only when nothing better exists.
export function unstableIdReason(id) {
  if (!id) return 'empty';
  if (/^lq-/.test(id)) return "Liquid's own";
  if (/[:«»]/.test(id) || /^_r_[0-9a-z]+_$/.test(id)) return 'React useId';
  if (/^(radix|headlessui|mui|mat|cdk|ember|__BVID__|el-id|react-select|downshift|rc-|pv_id|react-aria|tippy|floating-ui|reach|chakra|mantine|base-ui|ark)/i.test(id) && /\d/.test(id)) return 'a component library counter';
  if (/^r-[0-9a-z]+$/i.test(id)) return 'a component library counter';
  if (/\d{3,}/.test(id) || id.length > 50) return 'a generated id';
  if (/(^|[-_:])\d+([-_]|$)|[a-z]\d+$/i.test(id)) return 'a counter';
  return '';
}
export function isUnstableId(id) { return !!unstableIdReason(id); }

// The class names and ids a selector uses (".a.b #c" -> classes [a, b], ids [c]), skipping attribute values and strings.
export function selectorTokens(sel) {
  const s = String(sel || '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""').replace(/\[[^\]]*\]/g, '[]');
  const classes = []; const ids = [];
  const unesc = (t) => t.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; } }).replace(/\\(.)/g, '$1');
  for (const m of s.matchAll(/([.#])((?:\\[0-9a-f]{1,6}\s?|\\.|[\w\u00a0-\uffff-])+)/gi)) (m[1] === '.' ? classes : ids).push(unesc(m[2]));
  return { classes, ids };
}

// Selector-level advice: the unstable class names and ids in a selector, with what generated them.
export function unstableTokens(sel) {
  const { classes, ids } = selectorTokens(sel);
  const out = [];
  for (const c of classes) { const r = unstableClassReason(c); if (r && r !== 'a state class') out.push({ token: '.' + c, reason: r }); }
  for (const i of ids) { const r = unstableIdReason(i); if (r) out.push({ token: '#' + i, reason: r }); }
  return out;
}

// A selector list split on its top-level commas (not inside (), [] or quotes).
function splitList(sel) {
  const out = []; let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) { cur += ch; if (ch === '\\') cur += sel[++i] || ''; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
// Selectors in a change's CSS (pseudo-classes and pseudo-elements dropped: ":hover" matches only under the mouse).
export function baseSelector(sel) {
  let out = '';
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (ch === '\\') { out += ch + (sel[i + 1] || ''); i++; continue; }
    if (ch === '[') { const j = sel.indexOf(']', i); const end = j < 0 ? sel.length - 1 : j; out += sel.slice(i, end + 1); i = end; continue; }
    if (ch === ':') {
      const atStart = !out.trim() || /[\s>+~]$/.test(out);
      i++; if (sel[i] === ':') i++;
      while (i < sel.length && /[\w-]/.test(sel[i])) i++;
      if (sel[i] === '(') { let d = 0; for (; i < sel.length; i++) { if (sel[i] === '(') d++; else if (sel[i] === ')' && --d === 0) break; } } else i--;
      if (atStart && (i + 1 >= sel.length || /[\s>+~]/.test(sel[i + 1]))) out += '*'; // a step that was only a pseudo-class
      continue;
    }
    out += ch;
  }
  out = out.replace(/\s+/g, ' ').replace(/\s*[>+~]\s*$/, '').trim();
  return out && !/^(html|body|\*)$/i.test(out) ? out : null;
}
export function cssSelectors(css, max = 30) {
  const out = []; const t = String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const stack = []; let start = 0;
  for (let i = 0; i < t.length && out.length < max; i++) {
    const ch = t[i];
    if (ch === '{') {
      const prelude = t.slice(start, i).trim();
      const frames = stack.some((p) => /^@(-[a-z]+-)?keyframes/i.test(p));
      stack.push(prelude); start = i + 1;
      if (!prelude || prelude[0] === '@' || frames || prelude.includes('&')) continue;
      for (const sel of splitList(prelude)) { const b = baseSelector(sel); if (b && !out.includes(b) && out.length < max) out.push(b); }
    } else if (ch === '}') { stack.pop(); start = i + 1; } else if (ch === ';') start = i + 1;
  }
  return out;
}
