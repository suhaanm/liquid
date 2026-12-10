// useliquid/edge: the host-app helpers on WebCrypto, for runtimes without node:crypto or Buffer (Next.js middleware
// and Edge route handlers, Vercel Edge Functions, Cloudflare Workers, Deno, Bun; Node 20+ works too). WebCrypto is
// asynchronous, so everything here returns a Promise. The checks have their own names (liquidRequest,
// verifyLiquidSignature), not useliquid/node's verifyLiquidRequest: a Promise is truthy, and `if (!verify(...))`
// copied from synchronous code without an await would let every request through.
//
//   import { liquidRequest } from 'useliquid/edge';
//   export async function POST(request, { env }) {
//     const who = await liquidRequest(request, { secret: env.LIQUID_BACKEND_SECRET });
//     if (!who) return new Response('not a signed Liquid request', { status: 401 });
//     const args = JSON.parse(who.body || '{}'); …
//   }

const enc = new TextEncoder();
const env = (k) => (typeof process !== 'undefined' && process && process.env ? process.env[k] : undefined);
const keys = new Map(); // secret -> Promise<CryptoKey>
function hmacKey(secret) {
  let k = keys.get(secret);
  if (!k) { if (keys.size > 32) keys.clear(); k = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); keys.set(secret, k); }
  return k;
}
const hmac = async (secret, data) => new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data)));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const b64u = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); };
// Constant time for hex digests; a signature header that isn't 64 hex digits is refused outright.
const safeEqual = (a, b) => { if (typeof b !== 'string' || !/^[0-9a-f]{64}$/.test(b)) return false; a = String(a); if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
// Header values Liquid had to encode (non-ASCII, edge spaces) arrive as UTF-8'' + percent-encoded UTF-8; the rest as
// they are, "%" included. Older servers always encodeURIComponent'd X-Liquid-Name.
const isExt = (v) => /^utf-8''/i.test(v);
const headerDecode = (v) => { if (!v) return null; if (!isExt(v)) return v; try { return decodeURIComponent(v.slice(7)); } catch (_) { return v; } };
const legacyName = (v) => { if (!v) return null; if (isExt(v)) return headerDecode(v); try { return decodeURIComponent(v); } catch (_) { return v; } };
const secretsOf = (secret) => {
  if (secret) return (Array.isArray(secret) ? secret : [secret]).filter(Boolean);
  const b = env('LIQUID_BACKEND_SECRET');
  return b ? b.split(',').map((x) => x.trim()).filter(Boolean) : [env('LIQUID_SECRET')].filter(Boolean);
};

// user: { id, name?, email?, owner?, tenant?, claims? }. Resolves to an HS256 JWT the browser passes as data-token.
export async function signUserToken(user, secret = env('LIQUID_SECRET'), { expiresIn = 12 * 3600 } = {}) {
  if (!secret) throw new Error('signUserToken needs the shared secret (LIQUID_SECRET)');
  if (!user || !user.id) throw new Error('signUserToken needs user.id');
  const now = Math.floor(Date.now() / 1000);
  const payload = { iat: now, ...(expiresIn ? { exp: now + expiresIn } : {}), ...(user.claims || {}), sub: String(user.id), name: user.name || String(user.id), ...(user.email ? { email: user.email } : {}), ...(user.owner ? { liquid_role: 'owner' } : {}), ...(user.tenant ? { tenant: String(user.tenant) } : {}) };
  const data = `${b64u(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))}.${b64u(enc.encode(JSON.stringify(payload)))}`;
  return `${data}.${b64u(await hmac(secret, data))}`;
}

const v2Base = ({ ts, method, path, user, tenant, email, body }) => `v2\n${ts}\n${String(method || 'GET').toUpperCase()}\n${path || ''}\n${user}\n${tenant || ''}\n${email || ''}\n${body || ''}`;
const v3Base = ({ ts, method, path, user, tenant, email, name, requestId, body }) => `v3\n${ts}\n${String(method || 'GET').toUpperCase()}\n${path || ''}\n${user}\n${tenant || ''}\n${email || ''}\n${name || ''}\n${requestId || ''}\n${body || ''}`;

async function verifyOne(secret, get, body, { maxAgeMs = 5 * 60 * 1000, method = null, path = null, minVersion = null }) {
  const user = get('X-Liquid-User'); const ts = Number(get('X-Liquid-Timestamp')); const sig = get('X-Liquid-Signature');
  if (!user || !ts || !sig || !secret) return null;
  if (Math.abs(Date.now() - ts) > maxAgeMs) return null;
  const v3 = get('X-Liquid-Signature-V3'); const v2 = get('X-Liquid-Signature-V2');
  const dec = headerDecode; // the same for every signature: only UTF-8''… values are encoded, and they are signed as sent
  // With method and path v1 never counts (it covers neither: a captured call could be replayed against another endpoint
  // with its v2/v3 headers stripped); v2 counts unless the request carries a request id or minVersion is 3.
  const scoped = !!method && path != null;
  const min = scoped ? Math.max(2, Number(minVersion ?? 2)) : Number(minVersion ?? 1);
  if (scoped && get('X-Liquid-Request-Id') && !v3) return null;
  if (scoped && !v3 && min >= 3) return null;
  if (v3 && scoped) {
    const email = get('X-Liquid-Email') || ''; const tenant = get('X-Liquid-Tenant') || ''; const name = get('X-Liquid-Name') || ''; const requestId = get('X-Liquid-Request-Id') || '';
    if (!safeEqual(hex(await hmac(secret, v3Base({ ts, method, path, user, tenant, email, name, requestId, body }))), v3)) return null;
    return { userId: dec(user), email: dec(email), tenant: dec(tenant), name: dec(name), requestId: requestId || null, v2: true, v3: true };
  }
  if (v2 && scoped) {
    const email = get('X-Liquid-Email') || null; const tenant = get('X-Liquid-Tenant') || null;
    if (!safeEqual(hex(await hmac(secret, v2Base({ ts, method, path, user, tenant, email, body }))), v2)) return null;
    const name = get('X-Liquid-Name');
    return { userId: dec(user), email: dec(email), tenant: dec(tenant), name: legacyName(name), v2: true };
  }
  if (min >= 2) return null;
  if (!safeEqual(hex(await hmac(secret, `${ts}.${user}.${body}`)), sig)) return null;
  return { userId: dec(user) };
}

// Resolves to { userId, email?, tenant?, name?, requestId? } when the request really came from your Liquid server,
// else null. headers: Fetch Headers or a plain object. Pass method and path (with the query string) for the stronger
// signatures (v3, or v2 from Liquid 0.4; opts.minVersion: 3 once every Liquid server is 0.5 or later). secret: a string or a list
// (rotation); defaults to LIQUID_BACKEND_SECRET, then LIQUID_SECRET, where process.env exists (on Cloudflare Workers
// pass env.LIQUID_BACKEND_SECRET).
export async function verifyLiquidSignature(headers, rawBody = '', secret = null, opts = {}) {
  const get = (k) => (headers && typeof headers.get === 'function' ? headers.get(k) : headers ? headers[k] ?? headers[k.toLowerCase()] : null) ?? null;
  const body = rawBody == null ? '' : typeof rawBody === 'string' ? rawBody : new TextDecoder().decode(rawBody);
  for (const s of secretsOf(secret)) { const who = await verifyOne(s, get, body, opts); if (who) return who; }
  return null;
}

// A whole Fetch Request: reads its body, checks the signature over its method and path, and resolves to the person
// plus the raw body ({ userId, email, tenant, name, requestId, body }), or null. The body can only be read once, so
// parse who.body rather than calling request.json() afterwards. Behind a proxy that strips a path prefix, pass the
// path Liquid called (the capability's url) as options.path.
export async function liquidRequest(request, { secret = null, path = null, maxAgeMs, minVersion } = {}) {
  const url = new URL(request.url);
  const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
  const who = await verifyLiquidSignature(request.headers, body, secret, { method: request.method, path: path ?? url.pathname + url.search, ...(maxAgeMs ? { maxAgeMs } : {}), ...(minVersion ? { minVersion } : {}) });
  return who ? { ...who, body } : null;
}
