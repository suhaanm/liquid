// Server-side redaction of what the AI sees from the page (privacy.redact / LIQUID_REDACT): whatever version of
// liquid.js a browser runs, and whatever the page shows, matching values are replaced before they are stored or
// sent to the model. The person's own request text is left as they wrote it, and so are the page's address and route
// (changes are matched against them).
//
// Every pattern is anchored on the left by a look-behind and bounded on the right, so the cost stays linear on any
// input (no rule rescans a long run of characters from each position); values are checked (card checksum and issuer,
// IBAN checksum, digits in API keys) to keep ordinary ids, dates, totals and class names out.
const luhn = (digits) => { let sum = 0; for (let i = 0; i < digits.length; i++) { let d = Number(digits[digits.length - 1 - i]); if (i % 2) { d *= 2; if (d > 9) d -= 9; } sum += d; } return sum % 10 === 0; };
// Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay
const CARD_ISSUER = /^(?:4|5[1-5]|2[2-7]|3[47]|3[0689]|6)/;
const ibanOk = (raw) => {
  const s = raw.replace(/ /g, '');
  if (s.length < 15 || s.length > 34) return false;
  const moved = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let r = 0; for (const ch of moved) r = (r * 10 + Number(ch)) % 97;
  return r === 1;
};

export const BUILTIN = {
  emails: [/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]{1,64}@(?:[A-Z0-9-]{1,63}\.){1,8}[A-Z]{2,24}(?![A-Z0-9-])/gi, '[email]'],
  // international (+44 20 7946 0958), (555) 123-4567, 555-123-4567; never dates, totals or ids
  phones: [/(?<![\w+])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){1,4}|\(\d{3}\)\s?\d{3}[\s.-]\d{4}|\d{3}[.-]\d{3}[.-]\d{4})(?![\w])/g, '[phone]'],
  cards: [/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g, (m) => { const d = m.replace(/\D/g, ''); return CARD_ISSUER.test(d) && luhn(d) ? '[card]' : m; }],
  ssns: [/(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/g, '[ssn]'],
  ibans: [/(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Z0-9])/g, (m) => (ibanOk(m) ? '[iban]' : m)],
  // dotted IPv4 (a version string of four numbers looks the same, so this one is opt-in like the rest)
  ips: [/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\w|\.\d)/g, '[ip]'],
  // JWTs and common API key shapes (a key always has digits; class names like sk-loading-wrapper don't)
  tokens: [/(?<![A-Za-z0-9_-])(?:eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}|(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?(?=[A-Za-z_-]{0,80}\d)[A-Za-z0-9_-]{16,200}|(?:ghp|gho|ghs|github_pat|xox[abprs]|glpat)[-_][A-Za-z0-9_-]{16,200}|AKIA[0-9A-Z]{16})(?![A-Za-z0-9_-])/g, '[token]'],
};
export const DEFAULT_REDACT = ['tokens'];
// Parts of a page context that are addresses or structure, not content: never redacted.
const KEEP = new Set(['url', 'route', 'viewport', 'language', 'frameworks']);
// Longer strings are cut before redacting (a page context is a few MB at most; this keeps any rule cheap).
const MAX_STRING = 2_000_000;

export function createRedactor(privacy = {}) {
  // Tokens and keys are always redacted, whatever else is chosen ("!tokens" in the list turns that off explicitly).
  const listed = Array.isArray(privacy.redact) ? privacy.redact : DEFAULT_REDACT;
  const names = listed.includes('!tokens') ? listed.filter((n) => n !== '!tokens') : Array.from(new Set([...listed, 'tokens']));
  const rules = [];
  for (const n of names) {
    if (typeof n === 'string') { if (BUILTIN[n]) rules.push(BUILTIN[n]); else if (n === 'all') rules.push(...Object.values(BUILTIN)); continue; }
    if (n && n.pattern) { try { rules.push([new RegExp(n.pattern, n.flags || 'g'), n.replace || '[redacted]']); } catch (_) { /* reported by config validation */ } }
  }
  for (const c of privacy.custom || []) { try { rules.push([new RegExp(c.pattern, c.flags || 'g'), c.replace || '[redacted]']); } catch (_) {} }
  const text = (s) => {
    if (typeof s !== 'string' || !s || !rules.length) return s;
    let out = s.length > MAX_STRING ? s.slice(0, MAX_STRING) : s;
    for (const [re, rep] of rules) { re.lastIndex = 0; out = out.replace(re, rep); }
    return out;
  };
  // Every string in a value (objects and arrays, to a sensible depth); keys stay as they are.
  const deep = (v, depth = 0) => {
    if (!rules.length || depth > 12) return v;
    if (typeof v === 'string') return text(v);
    if (Array.isArray(v)) return v.map((x) => deep(x, depth + 1));
    if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = deep(x, depth + 1); return o; }
    return v;
  };
  // A page context: everything but its address and structure.
  const context = (ctx) => {
    if (!rules.length || !ctx || typeof ctx !== 'object') return ctx;
    const o = {};
    for (const [k, v] of Object.entries(ctx)) o[k] = KEEP.has(k) ? v : deep(v, 1);
    return o;
  };
  return { text, deep, context, active: rules.length > 0, names: names.map((n) => (typeof n === 'string' ? n : 'custom')) };
}
