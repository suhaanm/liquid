// Route patterns shared by the browser runtime and the server.
// "**" or "*" alone = every page. "*" = one path segment, "**" = anything, ":name" = one segment.
// A pattern starting with "#" is matched against location.hash (for hash routers).
const cache = new Map();

export function routeRegex(pattern) {
  if (cache.has(pattern)) return cache.get(pattern);
  let p = String(pattern || '**').trim();
  if (p === '*' || p === '**' || p === '') { const r = /^.*$/s; cache.set(pattern, r); return r; }
  if (p.length > 1 && p.endsWith('/') && !p.endsWith('*/')) p = p.slice(0, -1);
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') { out += '.*'; i++; continue; }
    if (c === '*') { out += '[^/]*'; continue; }
    if (c === ':' && /[A-Za-z_]/.test(p[i + 1] || '')) { while (/[A-Za-z0-9_]/.test(p[i + 1] || '')) i++; out += '[^/]+'; continue; }
    out += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  const r = new RegExp('^' + out + '/?$');
  cache.set(pattern, r);
  return r;
}

export function matchRoute(patterns, loc) {
  const list = Array.isArray(patterns) && patterns.length ? patterns : ['**'];
  const path = (loc && loc.pathname) || '/';
  const hash = (loc && loc.hash) || '';
  return list.some((pat) => {
    const s = String(pat || '');
    if (s.startsWith('#')) return routeRegex(s).test(hash || '#');
    return routeRegex(s).test(path);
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
