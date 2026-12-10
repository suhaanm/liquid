// Text helpers shared by the browser and the server.
// (No regex lookbehind anywhere here: Safari before 16.4 can't parse it, and this file is in the browser bundle.)

// The first n UTF-16 units of s, never ending on half of a surrogate pair (an emoji cut in two makes JSON that AI
// providers and databases reject).
export function cut(s, n) {
  const t = String(s ?? '');
  if (t.length <= n) return t;
  let end = Math.max(0, n);
  const c = t.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return t.slice(0, end);
}

function fixSurrogates(t) {
  let out = ''; let last = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c <= 0xdbff) { const d = t.charCodeAt(i + 1); if (d >= 0xdc00 && d <= 0xdfff) { i++; continue; } }
    out += t.slice(last, i) + '�'; last = i + 1;
  }
  return last ? out + t.slice(last) : t;
}

// Lone surrogates become U+FFFD, and so do NUL characters (PostgreSQL text refuses them).
export function wellFormed(s) {
  const t = String(s ?? '');
  return (typeof t.toWellFormed === 'function' ? t.toWellFormed() : fixSurrogates(t)).replace(/\u0000/g, '�');
}
