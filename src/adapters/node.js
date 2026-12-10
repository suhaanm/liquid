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

// The secret for Liquid's calls to your backend: LIQUID_BACKEND_SECRET when set (recommended: it can't mint user
// tokens), else LIQUID_SECRET. LIQUID_BACKEND_SECRET may be a comma-separated list (or pass an array) while you rotate.
const backendSecrets = () => (process.env.LIQUID_BACKEND_SECRET ? process.env.LIQUID_BACKEND_SECRET.split(',').map((x) => x.trim()).filter(Boolean) : [process.env.LIQUID_SECRET].filter(Boolean));

// Returns { userId, email?, tenant?, name?, requestId? } when the request really came from your Liquid server, else
// null. Pass the method and path (with query string) to check the stronger signature that also covers them (and the
// person's email, tenant and name, decoded: non-ASCII values travel as UTF-8'' + percent-encoding). Works with
// Node/Express headers objects and with Fetch Headers (Next.js App Router, Remix, Hono); rawBody may be a string or a
// Buffer. On edge runtimes (Vercel Edge, Cloudflare Workers, Deno) use useliquid/edge.
// With method and path, v3 counts, and v2 (what Liquid 0.4 sends) unless the request carries a request id;
// options.minVersion: 3 accepts only v3: set it once every Liquid server you run is 0.5 or later.
export function verifyLiquidRequest(headers, rawBody = '', secret = backendSecrets(), { method = null, path = null, minVersion = null } = {}) {
  return verifyRequestSignature(secret, headers, rawBody, { method, path, minVersion });
}

// Express/Connect middleware for capability endpoints: sets req.liquidUser or answers 401. It needs the raw body as
// Liquid sent it: mount it before body parsers, use express.json({ verify: (req, _res, buf) => { req.rawBody = buf } }),
// or let it read the request itself (it does, when nothing has consumed the body yet).
export function liquidCapability(secret = backendSecrets(), { minVersion = null } = {}) {
  return (req, res, next) => {
    const done = (raw) => {
      const who = verifyRequestSignature(secret, req.headers, raw, { method: req.method, path: req.originalUrl || req.url, minVersion });
      if (!who) { res.statusCode = 401; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: 'not a signed Liquid request' })); return; }
      req.liquidUser = who.userId;
      req.liquidPerson = who; // { userId, email, tenant, name, requestId } (all but userId need method and path)
      next();
    };
    const fail = (status, error) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error })); };
    if (req.rawBody != null) return done(Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : String(req.rawBody));
    if (req.method === 'GET' || req.method === 'HEAD') return done('');
    if (typeof req.body === 'string') return done(req.body);
    if (req.body !== undefined && !req.readable) {
      // A JSON parser already ran: rebuild the body the way Liquid sends it (compact JSON; {} for no arguments). The
      // empty forms are only tried when the parsed body is empty, so a signature can never be reused for other data.
      const empty = req.body == null || (typeof req.body === 'object' && Object.keys(req.body).length === 0);
      const candidates = empty ? ['{}', '', '[]'] : [JSON.stringify(req.body)];
      const who = candidates.map((c) => verifyRequestSignature(secret, req.headers, c, { method: req.method, path: req.originalUrl || req.url, minVersion })).find(Boolean);
      if (!who) return fail(401, 'not a signed Liquid request (if a body parser runs first, give it verify: (req, _res, buf) => { req.rawBody = buf })');
      req.liquidUser = who.userId; req.liquidPerson = who; next(); return;
    }
    // The stream was already read (Koa's bodyparser, Fastify, NestJS keep the body on their own request object): waiting
    // for 'end' would hang until the client gives up, so say what to pass instead.
    if (req.readableEnded || (req.complete && req.readable === false)) return fail(500, 'liquidCapability: the request body was already read by another body parser and is not on req.rawBody or req.body. Give the parser a raw-body option (Koa: ctx.req.rawBody = ctx.request.rawBody; Fastify: addContentTypeParser with parseAs: "string") or call verifyLiquidRequest(headers, rawBody, secret, { method, path }) yourself.');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); req.rawBody = raw; try { req.body = raw ? JSON.parse(raw) : {}; } catch (_) { req.body = raw; } done(raw); });
    req.on('error', () => { res.statusCode = 400; res.end(); });
  };
}
