// Who is this person? Verifies the token the host app gives Liquid and turns its claims into a person.
//
// Tokens can be checked three ways, and any mix of them can be configured:
//   - a shared secret (HS256/384/512): identity.secret, or several in identity.secrets while rotating;
//   - a public key (RS*, PS*, ES*, EdDSA): identity.publicKey (PEM text, a file path, or env:NAME);
//   - a JWKS URL, so tokens straight from Auth0, Okta, Microsoft Entra ID, Cognito, Clerk, Firebase, Supabase or
//     Keycloak work with no backend code: identity.jwksUrl.
// Claim names are configurable (identity.claims), owners can come from ids, emails, domains or claim rules, and a
// tenant claim keeps multi-tenant apps apart.
import crypto from 'node:crypto';
import fs from 'node:fs';

const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const HMAC = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };
const ASYM = {
  RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, RS512: { hash: 'sha512' },
  PS256: { hash: 'sha256', pss: 32 }, PS384: { hash: 'sha384', pss: 48 }, PS512: { hash: 'sha512', pss: 64 },
  ES256: { hash: 'sha256', ec: true }, ES384: { hash: 'sha384', ec: true }, ES512: { hash: 'sha512', ec: true },
  EdDSA: { hash: null },
};
const STANDARD = new Set(['sub', 'name', 'email', 'iat', 'exp', 'nbf', 'iss', 'aud', 'jti', 'liquid_role', 'azp', 'auth_time', 'nonce', 'at_hash', 'sid', 'scope', 'scp']);

// "env:NAME" and "file:/path" references, used for secrets and keys that must stay out of config files.
export function resolveRef(v, env = process.env) {
  if (typeof v !== 'string') return v;
  if (v.startsWith('env:')) return env[v.slice(4)] ?? null;
  if (v.startsWith('file:')) { try { return fs.readFileSync(v.slice(5), 'utf8').trim(); } catch (e) { throw new Error(`cannot read ${v.slice(5)}: ${e.message}`); } }
  return v;
}

// A claim by exact name first (namespaced claims such as "https://acme.com/roles" contain dots), then a dotted path.
export function claimAt(claims, name) {
  if (!name || !claims) return undefined;
  if (Object.prototype.hasOwnProperty.call(claims, name)) return claims[name];
  let cur = claims;
  for (const part of String(name).split('.')) { if (cur == null || typeof cur !== 'object') return undefined; cur = cur[part]; }
  return cur;
}

const asList = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);

export function identityProblems(id = {}) {
  const out = [];
  if (id.mode && !['open', 'signed'].includes(id.mode)) out.push(`identity.mode must be "open" or "signed" (got "${id.mode}")`);
  if (id.mode === 'signed' && !asList(id.secret).length && !asList(id.secrets).length && !id.publicKey && !id.jwksUrl) out.push('identity.mode is "signed" but nothing can verify tokens: set LIQUID_SECRET (identity.secret), identity.publicKey or identity.jwksUrl');
  if (id.jwksUrl) { try { const u = new URL(resolveRef(id.jwksUrl)); if (!/^https?:$/.test(u.protocol)) throw new Error(); } catch (_) { out.push('identity.jwksUrl must be an http(s) URL'); } }
  for (const a of asList(id.algorithms)) if (!HMAC[a] && !ASYM[a]) out.push(`identity.algorithms: unknown algorithm "${a}"`);
  return out;
}

export function createIdentity({ log = console, fetchImpl = (...a) => fetch(...a) } = {}) {
  const jwks = new Map(); // url -> { keys: Map(kid -> KeyObject+alg), all: [], fetchedAt, pending }
  const pems = new Map(); // pem text -> KeyObject

  async function loadJwks(url, force = false, minRefetchMs = 10000) {
    let e = jwks.get(url);
    const fresh = e && Date.now() - e.fetchedAt < 10 * 60000;
    // An unknown key id (the provider rotated its keys) refetches, but at most every 10 seconds, so a flood of bad
    // tokens can't hammer the provider.
    if (e && ((fresh && !force) || (force && Date.now() - e.fetchedAt < minRefetchMs))) return e;
    if (e && e.pending) return e.pending;
    const p = (async () => {
      const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`JWKS ${url} answered ${res.status}`);
      const body = await res.json();
      const keys = new Map(); const all = [];
      for (const k of body.keys || []) {
        if (k.use && k.use !== 'sig') continue;
        try { const key = { key: crypto.createPublicKey({ key: k, format: 'jwk' }), alg: k.alg || null, kid: k.kid || null }; all.push(key); if (k.kid) keys.set(k.kid, key); } catch (_) {}
      }
      const entry = { keys, all, fetchedAt: Date.now(), pending: null };
      jwks.set(url, entry);
      return entry;
    })();
    if (e) e.pending = p; else jwks.set(url, { keys: new Map(), all: [], fetchedAt: 0, pending: p });
    try { return await p; } catch (err) { const cur = jwks.get(url); if (cur) cur.pending = null; if (e && e.all.length) { log.warn(`[liquid] ${err.message}; using the keys fetched earlier`); return e; } throw err; }
  }

  function pemKey(text) {
    let k = pems.get(text);
    if (!k) { k = crypto.createPublicKey(text); pems.set(text, k); }
    return k;
  }

  function verifySig(alg, data, sig, key) {
    if (HMAC[alg]) { const expected = crypto.createHmac(HMAC[alg], key).update(data).digest(); return sig.length === expected.length && crypto.timingSafeEqual(sig, expected); }
    const a = ASYM[alg];
    if (a.pss) return crypto.verify(a.hash, Buffer.from(data), { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: a.pss }, sig);
    if (a.ec) return crypto.verify(a.hash, Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }, sig);
    return crypto.verify(a.hash, Buffer.from(data), key, sig);
  }

  // Verify a host app's token for this project's identity settings. Returns the claims or throws a plain message.
  async function verify(token, id, env = process.env) {
    if (!token || typeof token !== 'string') throw new Error('missing token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('malformed token');
    let header; let payload;
    try { header = JSON.parse(fromB64u(parts[0]).toString('utf8')); } catch (_) { throw new Error('malformed token header'); }
    try { payload = JSON.parse(fromB64u(parts[1]).toString('utf8')); } catch (_) { throw new Error('malformed token payload'); }
    const alg = header.alg;
    const secrets = [...asList(id.secret), ...asList(id.secrets)].map((s) => resolveRef(s, env)).filter(Boolean);
    const publicKey = id.publicKey ? resolveRef(id.publicKey, env) : null;
    const jwksUrl = id.jwksUrl ? resolveRef(id.jwksUrl, env) : null;
    const allowed = asList(id.algorithms).length ? asList(id.algorithms) : [...(secrets.length ? ['HS256', 'HS384', 'HS512'] : []), ...(publicKey || jwksUrl ? Object.keys(ASYM) : [])];
    if (!alg || alg === 'none' || !allowed.includes(alg)) throw new Error(`token algorithm ${alg || 'none'} is not accepted (accepted: ${allowed.join(', ') || 'none configured'})`);
    const data = `${parts[0]}.${parts[1]}`; const sig = fromB64u(parts[2]);
    let ok = false;
    if (HMAC[alg]) {
      // A symmetric algorithm is only ever checked against shared secrets, never a public key (algorithm confusion).
      if (!secrets.length) throw new Error(`${alg} tokens need identity.secret`);
      ok = secrets.some((s) => verifySig(alg, data, sig, s));
    } else {
      const candidates = [];
      if (publicKey) candidates.push({ key: pemKey(publicKey), alg: null });
      if (jwksUrl) {
        let set = await loadJwks(jwksUrl);
        let pick = header.kid ? set.keys.get(header.kid) : null;
        if (header.kid && !pick) { set = await loadJwks(jwksUrl, true, Number(id.jwksMinRefetchMs ?? 10000)); pick = set.keys.get(header.kid); }
        if (pick) candidates.push(pick); else if (!header.kid) candidates.push(...set.all);
        else if (!publicKey) throw new Error(`no key with id ${header.kid} at ${jwksUrl}`);
      }
      if (!candidates.length) throw new Error(`${alg} tokens need identity.publicKey or identity.jwksUrl`);
      for (const c of candidates) { if (c.alg && c.alg !== alg) continue; try { if (verifySig(alg, data, sig, c.key)) { ok = true; break; } } catch (_) {} }
    }
    if (!ok) throw new Error('bad token signature');
    const now = Math.floor(Date.now() / 1000); const skew = Number(id.clockSkewSec ?? 60);
    const requireExp = id.requireExp ?? !!(publicKey || jwksUrl);
    if (payload.exp == null && requireExp) throw new Error('token has no expiry (exp)');
    if (payload.exp != null && now > Number(payload.exp) + skew) throw new Error('token expired');
    if (payload.nbf != null && now + skew < Number(payload.nbf)) throw new Error('token not yet valid');
    const iss = asList(id.issuer).map((x) => resolveRef(x, env)).filter(Boolean);
    if (iss.length && !iss.includes(payload.iss)) throw new Error(`token issuer ${payload.iss || '(none)'} is not accepted`);
    const aud = asList(id.audience).map((x) => resolveRef(x, env)).filter(Boolean);
    if (aud.length && !asList(payload.aud).some((a) => aud.includes(a))) throw new Error('token audience is not accepted');
    return payload;
  }

  return { verify, loadJwks };
}

// The person a verified token describes, under this project's claim names and owner rules.
export function personFromClaims(claims, id = {}) {
  const map = { id: 'sub', name: 'name', email: 'email', tenant: null, ...(id.claims || {}) };
  if (id.tenantClaim && !map.tenant) map.tenant = id.tenantClaim;
  const rawId = claimAt(claims, map.id);
  if (rawId == null || rawId === '') throw new Error(`token has no "${map.id}" claim`);
  const email = claimAt(claims, map.email);
  const nameClaim = claimAt(claims, map.name);
  const name = nameClaim ?? [claims.given_name, claims.family_name].filter(Boolean).join(' ') ?? null;
  const tenant = map.tenant ? claimAt(claims, map.tenant) : null;
  const person = {
    id: String(rawId).slice(0, 128),
    name: String(name || claims.preferred_username || claims.nickname || email || rawId).slice(0, 100),
    email: typeof email === 'string' ? email.slice(0, 200) : null,
    tenant: tenant == null || tenant === '' ? null : String(Array.isArray(tenant) ? tenant[0] : tenant).slice(0, 128),
  };
  person.owner = isOwner(person, claims, id, true);
  // Extra claims (e.g. customer_id, roles, groups) can scope data connector rows to this person.
  const extra = {};
  for (const [k, v] of Object.entries(claims)) {
    if (STANDARD.has(k)) continue;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) extra[k] = v;
    else if (Array.isArray(v) && v.length <= 100 && v.every((x) => ['string', 'number'].includes(typeof x))) extra[k] = v;
  }
  for (const [k, path] of Object.entries(id.claims || {})) { if (['id', 'name', 'email'].includes(k)) continue; const v = claimAt(claims, path); if (v !== undefined && (typeof v !== 'object' || Array.isArray(v))) extra[k] = v; }
  const ej = JSON.stringify(extra);
  person.claims = Object.keys(extra).length && ej.length <= 8000 ? ej : null;
  return person;
}

// Owners: listed ids, the liquid_role claim, listed emails or email domains (verified tokens only), or claim rules
// such as { "claim": "roles", "includes": "admin" }.
export function isOwner(person, claims, id = {}, verified = false) {
  if (asList(id.owners).map(String).includes(person.id)) return true;
  if (!verified) return false;
  if (claims && claims.liquid_role === 'owner') return true;
  const email = (person.email || '').toLowerCase();
  if (email && claims && claims.email_verified !== false) {
    if (asList(id.ownerEmails).map((e) => String(e).toLowerCase()).includes(email)) return true;
    if (asList(id.ownerDomains).some((d) => email.endsWith(`@${String(d).toLowerCase().replace(/^@/, '')}`))) return true;
  }
  for (const rule of asList(id.ownerRules)) {
    if (!rule || !rule.claim) continue;
    const v = claimAt(claims, rule.claim);
    const vals = asList(v).map(String);
    if ('equals' in rule && vals.length === 1 && vals[0] === String(rule.equals)) return true;
    if ('includes' in rule && vals.includes(String(rule.includes))) return true;
    if ('in' in rule && vals.some((x) => asList(rule.in).map(String).includes(x))) return true;
    if ('endsWith' in rule && vals.some((x) => x.endsWith(String(rule.endsWith)))) return true;
    if ('matches' in rule) { try { const re = new RegExp(String(rule.matches)); if (vals.some((x) => re.test(x))) return true; } catch (_) {} }
    if (rule.truthy && v) return true;
  }
  return false;
}
