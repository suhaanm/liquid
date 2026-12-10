// Identity. Host apps sign users with a standard HS256 JWT (any JWT library works);
// Liquid then issues its own short-lived session token, also an HS256 JWT.
import crypto from 'node:crypto';
import { wellFormed } from '../shared/text.js';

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
// path with its query string, and the person's email and tenant, which travel in their own headers. v3
// (X-Liquid-Signature-V3) also covers the name and X-Liquid-Request-Id, and is computed over the header values exactly
// as sent. Only values that can't travel in an HTTP header as they are get encoded: anything outside printable ASCII
// ("zoë@example.de", "東京支社"), leading or trailing spaces (parsers trim them), or a value that itself starts like an
// encoded one. They are sent the way RFC 8187 writes header parameters, UTF-8'' and then the percent-encoded UTF-8
// ("UTF-8''zo%C3%AB@example.de"), and the receiver verifies the string it got, then decodes it. Every other value, "%"
// and all, is sent exactly as it is, so v1 and v2 verifiers see the same person as before (and a non-ASCII email or
// tenant, which used to make the call fail outright, now arrives).
const EXT = "UTF-8''";
const isExt = (v) => /^utf-8''/i.test(v);
const needsEncoding = (s) => /[^\x20-\x7e]/.test(s) || /^ | $/.test(s) || isExt(s);
export const headerValue = (v) => { const s = wellFormed(v); return needsEncoding(s) ? EXT + s.replace(/[^\x21-\x7e]|%/gu, (m) => encodeURIComponent(m)) : s; };
// The value a header stands for: UTF-8''… decoded, anything else as it is.
export const headerDecode = (v) => { if (v == null || v === '') return null; if (!isExt(v)) return v; try { return decodeURIComponent(v.slice(EXT.length)); } catch (_) { return v; } };
// X-Liquid-Name from servers before v3 was always encodeURIComponent'd.
const legacyName = (v) => { if (!v) return null; if (isExt(v)) return headerDecode(v); try { return decodeURIComponent(v); } catch (_) { return v; } };
const v2Base = ({ ts, method, path, userId, tenant, email, body }) => `v2\n${ts}\n${String(method || 'GET').toUpperCase()}\n${path || ''}\n${userId}\n${tenant || ''}\n${email || ''}\n${body || ''}`;
const v3Base = ({ ts, method, path, userId, tenant, email, name, requestId, body }) => `v3\n${ts}\n${String(method || 'GET').toUpperCase()}\n${path || ''}\n${userId}\n${tenant || ''}\n${email || ''}\n${name || ''}\n${requestId || ''}\n${body || ''}`;
const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
export function signRequest(secret, { userId, body = '', timestamp = Date.now(), method = null, path = null, email = null, tenant = null, name = null, requestId = null }) {
  const user = headerValue(userId);
  const sig = hmacHex(secret, `${timestamp}.${user}.${body}`);
  const out = { 'X-Liquid-User': user, 'X-Liquid-Timestamp': String(timestamp), 'X-Liquid-Signature': sig };
  if (method && path != null) {
    const e = email ? headerValue(email) : ''; const t = tenant ? headerValue(tenant) : ''; const n = name ? headerValue(name) : '';
    const rid = headerValue(requestId || crypto.randomUUID());
    if (e) out['X-Liquid-Email'] = e;
    if (t) out['X-Liquid-Tenant'] = t;
    if (n) out['X-Liquid-Name'] = n;
    out['X-Liquid-Request-Id'] = rid;
    out['X-Liquid-Signature-V2'] = hmacHex(secret, v2Base({ ts: timestamp, method, path, userId: user, tenant: t, email: e, body }));
    out['X-Liquid-Signature-V3'] = hmacHex(secret, v3Base({ ts: timestamp, method, path, userId: user, tenant: t, email: e, name: n, requestId: rid, body }));
  }
  return out;
}

// A signature header is 64 lower-case hex digits or nothing: anything else (a non-ASCII value has a different length in
// bytes than in characters, and timingSafeEqual throws on unequal lengths) is refused before comparing.
const HEX64 = /^[0-9a-f]{64}$/;
const hexEqual = (a, b) => typeof b === 'string' && HEX64.test(b) && HEX64.test(a) && crypto.timingSafeEqual(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1'));

// Returns { userId, email?, tenant?, name?, requestId? } when the request really came from your Liquid server, else
// null. Pass method and path (with the query string): then v1, which covers neither, never counts (a captured POST
// /api/refunds/preview could otherwise be replayed as POST /api/refunds/execute with its v2/v3 headers stripped). v2
// also covers them and is what Liquid 0.4 sends, so it counts by default, except for a request carrying
// X-Liquid-Request-Id (only v3 servers send it), which needs v3. opts.minVersion: 3 accepts only v3: set it once every
// Liquid server you run is 0.5 or later. Without method and path only v1 can be checked. secret may be a list (during a rotation, the new secret and the old one). headers may be a plain object
// (Node, Express) or a Fetch Headers object (Next.js route handlers, Remix, Hono, Workers). body may be a string, a
// Buffer or a Uint8Array (decoded as UTF-8).
export function verifyRequestSignature(secret, headers, body = '', opts = {}) {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter(Boolean);
  for (const s of secrets) { const who = verifyOne(s, headers, body, opts); if (who) return who; }
  return null;
}
function verifyOne(secret, headers, body = '', { maxAgeMs = 5 * 60 * 1000, method = null, path = null, minVersion = null } = {}) {
  const get = (k) => { const v = (headers && typeof headers.get === 'function' ? headers.get(k) : headers ? headers[k] ?? headers[k.toLowerCase()] : null) ?? null; return Array.isArray(v) ? v[0] : v; };
  const user = get('X-Liquid-User'); const ts = Number(get('X-Liquid-Timestamp')); const sig = get('X-Liquid-Signature');
  if (!user || !ts || !sig || !secret) return null;
  body = body == null ? '' : typeof body === 'string' ? body : body instanceof Uint8Array ? Buffer.from(body).toString('utf8') : String(body);
  if (Math.abs(Date.now() - ts) > maxAgeMs) return null;
  const v3 = get('X-Liquid-Signature-V3'); const v2 = get('X-Liquid-Signature-V2');
  // Decoding is the same whichever signature is checked: only UTF-8''… values are encoded, and the signatures cover
  // them as sent, so nothing can be made to decode differently (even with the v3 header stripped on the way).
  const dec = headerDecode;
  const scoped = !!method && path != null;
  const min = scoped ? Math.max(2, Number(minVersion ?? 2)) : Number(minVersion ?? 1);
  if (scoped && get('X-Liquid-Request-Id') && !v3) return null; // a v3 server's request with its v3 signature removed
  if (scoped && !v3 && min >= 3) return null;
  if (v3 && scoped) {
    const email = get('X-Liquid-Email') || ''; const tenant = get('X-Liquid-Tenant') || ''; const name = get('X-Liquid-Name') || ''; const requestId = get('X-Liquid-Request-Id') || '';
    if (!hexEqual(hmacHex(secret, v3Base({ ts, method, path, userId: user, tenant, email, name, requestId, body })), v3)) return null;
    return { userId: dec(user), email: dec(email), tenant: dec(tenant), name: dec(name), requestId: requestId || null, v2: true, v3: true };
  }
  if (v2 && scoped) {
    const email = get('X-Liquid-Email') || null; const tenant = get('X-Liquid-Tenant') || null;
    if (!hexEqual(hmacHex(secret, v2Base({ ts, method, path, userId: user, tenant, email, body })), v2)) return null;
    const name = get('X-Liquid-Name'); // never signed by v2: informational only
    return { userId: dec(user), email: dec(email), tenant: dec(tenant), name: legacyName(name), v2: true };
  }
  if (min >= 2) return null;
  if (!hexEqual(hmacHex(secret, `${ts}.${user}.${body}`), sig)) return null;
  return { userId: dec(user) };
}

export const randomToken = (bytes = 24) => b64u(crypto.randomBytes(bytes));
