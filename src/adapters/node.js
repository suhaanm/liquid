// Node helpers for host apps: sign users for Liquid, and verify Liquid's signed calls to your
// server capabilities (the endpoints server functions use through ctx.app).
import { signJwt, verifyRequestSignature } from '../server/auth.js';

// user: { id, name?, email?, owner?, tenant?, claims? }. Returns an HS256 JWT the browser passes as data-token.
// tenant goes in the "tenant" claim (set identity.claims.tenant = "tenant" on the Liquid server); claims adds any
// others (customer_id, roles…) that data connectors can scope rows by.
export function signUserToken(user, secret = process.env.LIQUID_SECRET, { expiresIn = 12 * 3600 } = {}) {
  if (!secret) throw new Error('signUserToken needs the shared secret (LIQUID_SECRET)');
  if (!user || !user.id) throw new Error('signUserToken needs user.id');
  return signJwt({ ...(user.claims || {}), sub: String(user.id), name: user.name || String(user.id), ...(user.email ? { email: user.email } : {}), ...(user.owner ? { liquid_role: 'owner' } : {}), ...(user.tenant ? { tenant: String(user.tenant) } : {}) }, secret, { expiresIn });
}

// Returns { userId, email?, tenant? } when the request really came from your Liquid server, else null. Pass the
// method and path (with query string) to check the stronger signature that also covers them.
export function verifyLiquidRequest(headers, rawBody = '', secret = process.env.LIQUID_SECRET, { method = null, path = null } = {}) {
  return verifyRequestSignature(secret, headers, rawBody, { method, path });
}

// Express/Connect middleware for capability endpoints: sets req.liquidUser or answers 401.
export function liquidCapability(secret = process.env.LIQUID_SECRET) {
  return (req, res, next) => {
    const raw = req.rawBody != null ? String(req.rawBody) : req.method === 'GET' ? '' : (typeof req.body === 'string' ? req.body : req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : '');
    const who = verifyRequestSignature(secret, req.headers, raw, { method: req.method, path: req.originalUrl || req.url });
    if (!who) { res.statusCode = 401; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: 'not a signed Liquid request' })); return; }
    req.liquidUser = who.userId;
    req.liquidPerson = who; // { userId, email, tenant, name } (email and tenant when Liquid sent the v2 signature)
    next();
  };
}
