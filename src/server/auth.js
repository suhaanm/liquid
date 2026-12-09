// Identity. Host apps sign users with a standard HS256 JWT (any JWT library works);
// Liquid then issues its own short-lived session token, also an HS256 JWT.
import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function signJwt(payload, secret, { expiresIn = 3600 } = {}) {
  if (!secret) throw new Error('signJwt needs a secret');
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, ...(expiresIn ? { exp: now + expiresIn } : {}), ...payload };
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(body))}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest();
  return `${data}.${b64u(sig)}`;
}

export function verifyJwt(token, secret, { clockSkew = 60 } = {}) {
  if (!token || typeof token !== 'string') throw new Error('missing token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  let header;
  try { header = JSON.parse(fromB64u(parts[0]).toString('utf8')); } catch (_) { throw new Error('malformed token header'); }
  if (header.alg !== 'HS256') throw new Error(`unsupported token algorithm ${header.alg}; use HS256`);
  const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const given = fromB64u(parts[2]);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw new Error('bad token signature');
  let payload;
  try { payload = JSON.parse(fromB64u(parts[1]).toString('utf8')); } catch (_) { throw new Error('malformed token payload'); }
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp != null && now > payload.exp + clockSkew) throw new Error('token expired');
  if (payload.nbf != null && now + clockSkew < payload.nbf) throw new Error('token not yet valid');
  return payload;
}

// Signed requests from Liquid's sandbox to the host app's server capabilities.
// v1 (X-Liquid-Signature) covers timestamp, user and body. v2 (X-Liquid-Signature-V2) also covers the method, the
// path with its query string, and the person's email and tenant, which travel in their own headers.
const v2Base = ({ ts, method, path, userId, tenant, email, body }) => `v2\n${ts}\n${String(method || 'GET').toUpperCase()}\n${path || ''}\n${userId}\n${tenant || ''}\n${email || ''}\n${body || ''}`;
export function signRequest(secret, { userId, body = '', timestamp = Date.now(), method = null, path = null, email = null, tenant = null, name = null }) {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${userId}.${body}`).digest('hex');
  const out = { 'X-Liquid-User': String(userId), 'X-Liquid-Timestamp': String(timestamp), 'X-Liquid-Signature': sig };
  if (method && path != null) {
    if (email) out['X-Liquid-Email'] = String(email);
    if (tenant) out['X-Liquid-Tenant'] = String(tenant);
    if (name) out['X-Liquid-Name'] = encodeURIComponent(String(name));
    out['X-Liquid-Signature-V2'] = crypto.createHmac('sha256', secret).update(v2Base({ ts: timestamp, method, path, userId, tenant, email, body })).digest('hex');
  }
  return out;
}

const hexEqual = (a, b) => a.length === String(b).length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(String(b)));

// Returns { userId, email?, tenant?, name? } when the request really came from your Liquid server, else null.
// Pass method and path (with the query string) to check the stronger v2 signature when Liquid sent one.
// secret may be a list (during a rotation, the new secret and the old one). headers may be a plain object (Node,
// Express) or a Fetch Headers object (Next.js route handlers, Remix, Hono, Workers).
export function verifyRequestSignature(secret, headers, body = '', opts = {}) {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter(Boolean);
  for (const s of secrets) { const who = verifyOne(s, headers, body, opts); if (who) return who; }
  return null;
}
function verifyOne(secret, headers, body = '', { maxAgeMs = 5 * 60 * 1000, method = null, path = null } = {}) {
  const get = (k) => (headers && typeof headers.get === 'function' ? headers.get(k) : headers ? headers[k] ?? headers[k.toLowerCase()] : null) ?? null;
  const user = get('X-Liquid-User'); const ts = Number(get('X-Liquid-Timestamp')); const sig = get('X-Liquid-Signature');
  if (!user || !ts || !sig || !secret) return null;
  body = body == null ? '' : String(body);
  if (Math.abs(Date.now() - ts) > maxAgeMs) return null;
  const v2 = get('X-Liquid-Signature-V2');
  if (v2 && method && path != null) {
    const email = get('X-Liquid-Email') || null; const tenant = get('X-Liquid-Tenant') || null;
    const expected = crypto.createHmac('sha256', secret).update(v2Base({ ts, method, path, userId: user, tenant, email, body })).digest('hex');
    if (!hexEqual(expected, v2)) return null;
    const name = get('X-Liquid-Name'); let decoded = null; try { decoded = name ? decodeURIComponent(name) : null; } catch (_) {}
    return { userId: user, email, tenant, name: decoded, v2: true };
  }
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${user}.${body}`).digest('hex');
  if (!hexEqual(expected, sig)) return null;
  return { userId: user };
}

export const randomToken = (bytes = 24) => b64u(crypto.randomBytes(bytes));
