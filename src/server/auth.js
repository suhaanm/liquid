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
export function signRequest(secret, { userId, body = '', timestamp = Date.now() }) {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${userId}.${body}`).digest('hex');
  return { 'X-Liquid-User': String(userId), 'X-Liquid-Timestamp': String(timestamp), 'X-Liquid-Signature': sig };
}

export function verifyRequestSignature(secret, headers, body = '', { maxAgeMs = 5 * 60 * 1000 } = {}) {
  const get = (k) => headers[k] ?? headers[k.toLowerCase()];
  const user = get('X-Liquid-User'); const ts = Number(get('X-Liquid-Timestamp')); const sig = get('X-Liquid-Signature');
  if (!user || !ts || !sig) return null;
  if (Math.abs(Date.now() - ts) > maxAgeMs) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${user}.${body}`).digest('hex');
  if (expected.length !== String(sig).length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(sig)))) return null;
  return { userId: user };
}

export const randomToken = (bytes = 24) => b64u(crypto.randomBytes(bytes));
