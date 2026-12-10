// Route patterns shared by the browser runtime and the server.
// "**" or "*" alone = every page. "*" = one path segment, "**" = anything, ":name" = one segment. A trailing "/**" also
// matches the path before it: "/orders/**" matches /orders, /orders/ and /orders/42/edit (not /orders-archive).
// Matching ignores one trailing slash; it is case-sensitive.
// A pattern starting with "#" is matched against location.hash (for hash routers).
// A pattern with "?" also requires those query parameters, for apps that route by query string (WordPress
// admin.php?page=orders, classic .php/.aspx apps): "/wp-admin/admin.php?page=orders", "/view?tab=*".
// Matching is linear: a pattern is compiled into a few tokens and the path is walked once with the set of tokens it
// can be at (no regular expression, so no backtracking: "/**a**a**a**b" against a long path costs path × pattern steps,
// never more). A pattern longer than 256 characters never matches, and a path (or hash, or query) longer than 2048
// characters matches only patterns for every page (matchRoute's { unknown: true } turns both into a match, for exclude
// lists, which must fail closed).
export const MAX_ROUTE_CHARS = 256;
export const MAX_PATH_CHARS = 2048;
const LIT = 0; const ONE = 1; const SEG = 2; const ANY = 3; // a character, one non-"/", any non-"/" run, any run
const cache = new Map();
const LINE_END = /[\n\r\u2028\u2029]/; // what "**" never crosses (as ".*" didn't)

function compile(pattern) {
  const key = String(pattern == null ? '**' : pattern);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let p = key.trim(); let out;
  if (p.length > MAX_ROUTE_CHARS) out = null;
  else if (p === '*' || p === '**' || p === '') out = true;
  else {
    if (p.length > 1 && p.endsWith('/') && !p.endsWith('*/')) p = p.slice(0, -1);
    // "/orders/**": /orders itself too
    let tail = false;
    if (p.length > 3 && p.endsWith('/**')) { p = p.slice(0, -3); tail = true; }
    const t = [];
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === '*' && p[i + 1] === '*') { if (!t.length || t[t.length - 1][0] !== ANY) t.push([ANY]); i++; continue; }
      if (c === '*') { t.push([SEG]); continue; }
      if (c === ':' && /[A-Za-z_]/.test(p[i + 1] || '')) { while (/[A-Za-z0-9_]/.test(p[i + 1] || '')) i++; t.push([ONE], [SEG]); continue; }
      t.push([LIT, c]);
    }
    const main = t.length;
    if (tail) t.push([LIT, '/'], [ANY]);
    t.push([LIT, '/']); // one trailing slash is ignored
    out = { t, accept: tail ? [main, main + 2, main + 3] : [main, main + 1] };
  }
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}

// Does the text match the compiled pattern? One pass over the text with the set of token positions it can be at.
function run(c, text) {
  if (c === true) return true;
  if (!c) return false;
  const { t } = c; const n = t.length;
  let cur = new Uint8Array(n + 1); let next = new Uint8Array(n + 1);
  const close = (set) => { for (let i = 0; i < n; i++) if (set[i] && (t[i][0] === SEG || t[i][0] === ANY)) set[i + 1] = 1; };
  cur[0] = 1; close(cur);
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]; let any = false;
    next.fill(0);
    for (let i = 0; i < n; i++) {
      if (!cur[i]) continue;
      const [kind, lit] = t[i];
      if (kind === LIT) { if (ch === lit) { next[i + 1] = 1; any = true; } }
      else if (kind === ONE) { if (ch !== '/') { next[i + 1] = 1; any = true; } }
      else if (kind === SEG) { if (ch !== '/') { next[i] = 1; any = true; } }
      else if (!LINE_END.test(ch)) { next[i] = 1; any = true; }
    }
    if (!any) return false;
    close(next);
    const sw = cur; cur = next; next = sw;
  }
  return c.accept.some((i) => cur[i] === 1);
}

// Does one pattern match this text (a path, or a hash for "#…" patterns)? A text past 2048 characters matches only
// patterns for every page (matching a cut text could answer either way: fail closed); unknown: what a pattern that
// can't be evaluated (longer than 256 characters, or such a text) answers.
export const routeMatches = (pattern, text, unknown = false) => {
  const c = compile(pattern); const t0 = String(text == null ? '' : text);
  if (c === true) return true;
  if (!c || t0.length > MAX_PATH_CHARS) return unknown;
  return run(c, t0);
};
// Does the pattern list match the location? { unknown: true } for lists where not knowing must count as a match (an
// exclude list: a page it can't be sure about stays excluded).
export function matchRoute(patterns, loc, { unknown = false } = {}) {
  const list = Array.isArray(patterns) && patterns.length ? patterns : ['**'];
  const path = (loc && loc.pathname) || '/';
  const hash = (loc && loc.hash) || '';
  const search = String((loc && loc.search) || '');
  return list.some((pat) => {
    const s = String(pat || '');
    if (s.length > MAX_ROUTE_CHARS) return unknown;
    if (s.startsWith('#')) return routeMatches(s, hash || '#', unknown);
    const q = s.indexOf('?');
    if (q < 0) return routeMatches(s, path, unknown);
    if (search.length > MAX_PATH_CHARS) return unknown;
    if (!routeMatches(s.slice(0, q) || '**', path, unknown)) return false;
    const have = new URLSearchParams(search);
    for (const [k, v] of new URLSearchParams(s.slice(q + 1))) {
      if (!have.has(k)) return false;
      if (v !== '*' && v !== '' && have.get(k) !== v) return false;
    }
    return true;
  });
}

// Turn a concrete path into a template: /api/orders/ORD-1001 -> /api/orders/:id
export function templatePath(path) {
  return String(path || '/').split('/').map((seg) => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg)) return ':id';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ':id';
    if (/^[0-9a-f]{10,}$/i.test(seg)) return ':id';
    if (/\d/.test(seg) && /^[A-Za-z0-9_-]+$/.test(seg) && seg.length >= 3 && !/^v\d+$/i.test(seg)) return ':id';
    return seg;
  }).join('/');
}
