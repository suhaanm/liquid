// Who is this person? Verifies the token the host app gives Liquid and turns its claims into a person.
//
// Tokens can be checked several ways, and any mix of them can be configured:
//   - a shared secret (HS256/384/512): identity.secret, or several in identity.secrets while rotating;
//   - a public key (RS*, PS*, ES*, EdDSA): identity.publicKey (PEM text, a file path, or env:NAME);
//   - a JWKS URL, so tokens straight from Auth0, Okta, Microsoft Entra ID, Cognito, Clerk, Firebase, Supabase or
//     Keycloak work with no backend code: identity.jwksUrl;
//   - a key URL per key id, identity.keyUrl with {kid} (AWS ALB's x-amzn-oidc-data: one PEM per key id);
//   - for opaque (non-JWT) access tokens, the provider's token introspection (RFC 7662) and/or OIDC userinfo
//     endpoint: identity.introspectionUrl, identity.userinfoUrl (answers cached briefly).
// And behind a sign-in proxy that passes plain headers (oauth2-proxy, Authelia, Pomerium, Traefik forward-auth),
// identity.trustedHeaders names them; they count only on requests from identity.trustedProxies.
// Claim names are configurable (identity.claims), owners can come from ids, emails, domains or claim rules, and a
// tenant claim keeps multi-tenant apps apart.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const HMAC = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };
const ASYM = {
  RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, RS512: { hash: 'sha512' },
  PS256: { hash: 'sha256', pss: 32 }, PS384: { hash: 'sha384', pss: 48 }, PS512: { hash: 'sha512', pss: 64 },
  ES256: { hash: 'sha256', ec: true }, ES384: { hash: 'sha384', ec: true }, ES512: { hash: 'sha512', ec: true },
  EdDSA: { hash: null },
};
const STANDARD = new Set(['sub', 'name', 'email', 'iat', 'exp', 'nbf', 'iss', 'aud', 'jti', 'liquid_role', 'azp', 'auth_time', 'nonce', 'at_hash', 'sid', 'scope', 'scp']);

const asList = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);

// "env:NAME" and "file:/path" references, used for secrets and keys that must stay out of config files.
export function resolveRef(v, env = process.env) {
  if (typeof v !== 'string') return v;
  if (v.startsWith('env:')) return env[v.slice(4)] ?? null;
  if (v.startsWith('file:')) { try { return fs.readFileSync(v.slice(5), 'utf8').trim(); } catch (e) { throw new Error(`cannot read ${v.slice(5)}: ${e.message}`); } }
  return v;
}

// A claim by path. Keys may themselves contain dots (namespaced claims such as "https://acme.com/app_metadata",
// Keycloak clients such as "web.app.example.com"), so at each level the longest key that matches wins:
// "https://acme.com/app_metadata.org" and "resource_access.web.app.example.com.roles" both resolve.
export function claimAt(claims, name) {
  if (!name || !claims) return undefined;
  if (Object.prototype.hasOwnProperty.call(claims, name)) return claims[name];
  const walk = (cur, parts) => {
    if (!parts.length) return cur;
    if (cur == null || typeof cur !== 'object') return undefined;
    for (let n = parts.length; n >= 1; n--) {
      const key = parts.slice(0, n).join('.');
      if (Object.prototype.hasOwnProperty.call(cur, key)) { const v = walk(cur[key], parts.slice(n)); if (v !== undefined) return v; }
    }
    return undefined;
  };
  return walk(claims, String(name).split('.'));
}

// One claim rule: { claim, equals | includes | in | endsWith | matches | truthy | exists }.
export function ruleMatches(rule, claims) {
  if (!rule || !rule.claim) return false;
  const v = claimAt(claims, rule.claim);
  const vals = asList(v).map(String);
  if ('exists' in rule) return rule.exists ? v !== undefined && v !== null : v === undefined || v === null;
  if ('equals' in rule && vals.length === 1 && vals[0] === String(rule.equals)) return true;
  if ('includes' in rule && vals.includes(String(rule.includes))) return true;
  if ('in' in rule && vals.some((x) => asList(rule.in).map(String).includes(x))) return true;
  if ('endsWith' in rule && vals.some((x) => x.endsWith(String(rule.endsWith)))) return true;
  if ('matches' in rule) { try { const re = new RegExp(String(rule.matches)); if (vals.some((x) => re.test(x))) return true; } catch (_) {} }
  if (rule.truthy && v) return true;
  return false;
}
// Issuers may contain {tenantid} (Microsoft Entra multi-tenant apps): it stands for the token's own tid claim.
function issuerAccepted(list, payload) {
  return list.some((x) => {
    if (!/\{(tenantid|tid)\}/i.test(x)) return x === payload.iss;
    if (!payload.tid || !/^[A-Za-z0-9-]{1,64}$/.test(String(payload.tid))) return false;
    return x.replace(/\{(tenantid|tid)\}/gi, String(payload.tid)) === payload.iss;
  });
}

// Can this configuration verify a token at all? (Trusted headers carry no token, so they don't count here.)
export function canVerifyTokens(id = {}) {
  return !!(asList(id.secret).length || asList(id.secrets).length || id.publicKey || asList(id.jwksUrl).length || id.keyUrl || id.introspectionUrl || id.userinfoUrl);
}
// Does it name any way at all for a signed identity (tokens, or headers from a trusted proxy)?
export const canSignIn = (id = {}) => canVerifyTokens(id) || !!(id.trustedHeaders && id.trustedHeaders.id);

// Every identity option (config validation and `liquid doctor` use the same list).
export const IDENTITY_OPTIONS = ['mode', 'secret', 'secrets', 'publicKey', 'jwksUrl', 'jwksMinRefetchMs', 'algorithms', 'issuer', 'audience', 'claims', 'tenantClaim', 'tenantOptional', 'owners', 'ownerEmails', 'ownerDomains', 'ownerRules', 'requiredClaims', 'emailVerified', 'anonymous', 'sessionHours', 'clockSkewSec', 'requireExp', 'header', 'checkIssuerForSecretTokens', 'keyUrl', 'signer', 'introspectionUrl', 'userinfoUrl', 'clientId', 'clientSecret', 'tokenCacheSec', 'trustedHeaders', 'trustedProxies'];

export function identityProblems(id = {}) {
  const out = [];
  const isUrl = (v) => { try { const u = new URL(resolveRef(v)); return /^https?:$/.test(u.protocol); } catch (_) { return false; } };
  if (id.mode && !['open', 'signed'].includes(id.mode)) out.push(`identity.mode must be "open" or "signed" (got "${id.mode}")`);
  if (id.mode === 'signed' && !canSignIn(id)) out.push('identity.mode is "signed" but nothing can verify tokens: set LIQUID_SECRET (identity.secret), identity.publicKey, identity.jwksUrl, identity.keyUrl, identity.introspectionUrl / userinfoUrl, or identity.trustedHeaders');
  for (const j of asList(id.jwksUrl)) if (!isUrl(j)) out.push(`identity.jwksUrl must be an http(s) URL (got "${j}")`);
  if (id.keyUrl && (!isUrl(String(id.keyUrl).replace('{kid}', 'k')) || !String(resolveRef(id.keyUrl)).includes('{kid}'))) out.push(`identity.keyUrl must be an http(s) URL with {kid} where the key id goes (got "${id.keyUrl}")`);
  for (const k of ['introspectionUrl', 'userinfoUrl']) if (id[k] && !isUrl(id[k])) out.push(`identity.${k} must be an http(s) URL (got "${id[k]}")`);
  if (id.userinfoUrl && !id.introspectionUrl && (asList(id.audience).length || asList(id.issuer).length)) out.push('identity.audience / issuer can\'t be checked with only identity.userinfoUrl: opaque tokens are refused until identity.introspectionUrl is set');
  if (id.keyUrl && /amazonaws\.com/i.test(String(id.keyUrl)) && !asList(id.signer).length) out.push('identity.keyUrl on AWS needs identity.signer (your load balancer ARNs): the regional key URL serves every load balancer\'s keys');
  if (id.trustedHeaders) {
    if (typeof id.trustedHeaders !== 'object' || !id.trustedHeaders.id) out.push('identity.trustedHeaders needs at least "id", the header with the person\'s id (e.g. { "id": "X-Forwarded-User", "email": "X-Forwarded-Email" })');
    if (!asList(id.trustedProxies).length) out.push('identity.trustedHeaders needs identity.trustedProxies: the addresses of the proxy that sets them (e.g. ["10.0.0.0/8"] or "loopback"); headers from anywhere else are ignored');
  }
  for (const p of asList(id.trustedProxies)) { try { proxyList([p]); } catch (e) { out.push(`identity.trustedProxies: ${e.message}`); } }
  for (const a of asList(id.algorithms)) if (!HMAC[a] && !ASYM[a]) out.push(`identity.algorithms: unknown algorithm "${a}"`);
  for (const r of [...asList(id.ownerRules), ...asList(id.requiredClaims)]) if (!r || typeof r !== 'object' || !r.claim) out.push('identity.ownerRules and identity.requiredClaims entries need a "claim"');
  // (an unknown identity key is reported once, by config.js unknownOptions, with its did-you-mean)
  for (const k of Object.keys(id.claims || {})) if (!/^[A-Za-z_][\w]*$/.test(k)) out.push(`identity.claims.${k}: claim mappings are named like id, name, email, tenant`);
  return out;
}

// identity.trustedProxies: addresses and CIDR ranges ("10.0.0.0/8", "fd00::/8", "127.0.0.1"), plus "loopback" and
// "private" (10/8, 172.16/12, 192.168/16, fc00::/7 and loopback: convenient, but anything else on those networks could
// then set the headers too).
const proxyLists = new Map();
function proxyList(list) {
  const key = JSON.stringify(list);
  let bl = proxyLists.get(key);
  if (bl) return bl;
  bl = new net.BlockList();
  const add = (cidr) => {
    const [ip, bits] = String(cidr).trim().split('/');
    const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
    if (!type) throw new Error(`"${cidr}" is not an IP address or CIDR range`);
    if (bits === undefined) bl.addAddress(ip, type);
    else { const n = Number(bits); if (!Number.isInteger(n) || n < 0 || n > (type === 'ipv4' ? 32 : 128)) throw new Error(`"${cidr}" has a bad prefix length`); bl.addSubnet(ip, n, type); }
  };
  for (const p of list) {
    const v = String(p).trim().toLowerCase();
    if (v === 'loopback' || v === 'private') { add('127.0.0.0/8'); add('::1'); }
    if (v === 'private') for (const c of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']) add(c);
    if (v !== 'loopback' && v !== 'private') add(v);
  }
  if (proxyLists.size > 50) proxyLists.clear();
  proxyLists.set(key, bl);
  return bl;
}
export function fromTrustedProxy(id, remoteAddress) {
  const list = asList(id && id.trustedProxies);
  if (!list.length || !remoteAddress) return false;
  let ip = String(remoteAddress).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); if (m) ip = m[1]; // IPv4 seen through a dual-stack socket
  const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  try { return !!type && proxyList(list).check(ip, type); } catch (_) { return false; }
}

// A person from a sign-in proxy's plain headers (oauth2-proxy: X-Forwarded-User / X-Forwarded-Email /
// X-Forwarded-Groups; Authelia and Traefik forward-auth: Remote-User / Remote-Email / Remote-Name / Remote-Groups).
// identity.trustedHeaders maps Liquid's fields to header names: { id, email, name, tenant, groups, roles, <claim> };
// groups, roles and any other extra fields become claims (comma-separated values become lists), so owner rules
// ({ "claim": "groups", "includes": "admins" }) and data connector scopes work as with tokens.
// Returns null unless the request came straight from one of identity.trustedProxies, the proxy must overwrite these
// headers on every request it forwards (all of the proxies above do), and the server must say a proxy is in front
// (trustProxy, here proxyHops, not 0). app.js passes { remoteAddress: req.socket.remoteAddress, proxyHops }.
export function personFromTrustedHeaders(headers, id = {}, { remoteAddress = null, proxyHops = 1 } = {}) {
  const map = id.trustedHeaders;
  if (!map || !map.id || !headers) return null;
  const get = (name) => { if (!name) return undefined; const v = headers[String(name).toLowerCase()]; return Array.isArray(v) ? v[0] : v; };
  const raw = get(map.id);
  if (typeof raw !== 'string' || !raw.trim()) return null;
  if (!proxyHops || !fromTrustedProxy(id, remoteAddress)) return null;
  // Node reads header bytes as Latin-1; proxies send names and emails as raw UTF-8 ("zoë" arrives as "zoÃ«").
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const dec = (v) => { const t = String(v).trim(); if (!/[\x80-\xff]/.test(t) || /[^\x00-\xff]/.test(t)) return t; try { return utf8.decode(Buffer.from(t, 'latin1')); } catch (_) { return t; } };
  const claims = { sub: dec(raw) };
  for (const [field, header] of Object.entries(map)) {
    if (field === 'id') continue;
    const v = get(header);
    if (typeof v !== 'string' || !v.trim()) continue;
    if (field === 'email' || field === 'name' || field === 'tenant') claims[field] = dec(v);
    else { const parts = v.split(',').map((x) => dec(x)).filter(Boolean); claims[field] = parts.length > 1 || /^(groups|roles)$/.test(field) ? parts : parts[0]; }
  }
  // The same rules as for tokens: required claims, and a configured tenant must come from the proxy too (or this
  // person would be an owner of every tenant), unless identity.tenantOptional says people may have none.
  for (const rule of asList(id.requiredClaims)) if (!ruleMatches(rule, claims)) throw new Error(`the proxy's identity headers don't meet identity.requiredClaims (${rule && rule.claim})`);
  const tenantWanted = !!((id.claims && id.claims.tenant) || id.tenantClaim);
  if (tenantWanted && !map.tenant && !id.tenantOptional) throw new Error('identity.trustedHeaders needs "tenant" (the header with the tenant) because a tenant claim is configured');
  const person = personFromClaims(claims, { ...id, tenantClaim: undefined, claims: { id: 'sub', name: 'name', email: 'email', tenant: map.tenant ? 'tenant' : null } });
  return { ...person, via: 'trusted-headers' };
}

export function createIdentity({ log = console, fetchImpl = (...a) => fetch(...a) } = {}) {
  const jwks = new Map(); // url -> { keys: Map(kid -> KeyObject+alg), all: [], fetchedAt, pending }
  const pems = new Map(); // pem text -> KeyObject
  const kidKeys = new Map(); // keyUrl with the kid filled in -> { key, fetchedAt, error, pending }
  const opaque = new Map(); // sha256(token) -> { claims, until, error } (introspection / userinfo answers)
  const opaquePending = new Map();
  // Both caches are bounded, failures included (a stream of made-up key ids or tokens must not grow them), and the
  // lookups they front are rate-limited: each bad token would otherwise cost an outbound request.
  const KID_CACHE_MAX = 200; const OPAQUE_CACHE_MAX = 10000;
  const remember = (map, key, value, max) => { map.delete(key); map.set(key, value); while (map.size > max) map.delete(map.keys().next().value); };
  // Token buckets per endpoint (a key URL, an introspection URL) and, when app.js passes the client's address, per
  // client too: one client sending junk empties its own bucket long before the endpoint's, so other people's sign-ins
  // (a real key after a rotation, a valid opaque token) still go through. Known keys and cached answers never take a
  // token. kid: 10 new key ids at once per endpoint then one every 2 s, 3 per client then one a minute; opaque: 100 at
  // once per endpoint then 20 a second, 20 per client then 2 a second.
  const LIMITS = { kid: { endpoint: [0.5, 10], client: [1 / 60, 3] }, opaque: { endpoint: [20, 100], client: [2, 20] } };
  const buckets = new Map();
  const bucketFor = (key, [rate, burst]) => {
    let b = buckets.get(key);
    const t = Date.now();
    if (!b) b = { tokens: burst, at: t };
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 1000) * rate); b.at = t;
    remember(buckets, key, b, 20000);
    return b;
  };
  const allowLookup = (kind, endpoint, client) => {
    const lim = LIMITS[kind];
    const e = bucketFor(`${kind}\u0000${endpoint}`, lim.endpoint);
    const c = client ? bucketFor(`${kind}\u0000${endpoint}\u0000${client}`, lim.client) : null;
    if (e.tokens < 1 || (c && c.tokens < 1)) return false;
    e.tokens -= 1; if (c) c.tokens -= 1;
    return true;
  };

  // identity.keyUrl: one public key per key id (AWS ALB: https://public-keys.auth.elb.REGION.amazonaws.com/{kid}),
  // as PEM or as a JWK. Keys are cached for an hour, a failed lookup for 10 seconds.
  async function keyForKid(template, kid, client = null) {
    // One path segment of letters, digits and . _ : - ("." and ".." would move up the key URL's path; / \ ? # % are
    // refused outright).
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(String(kid)) || /^\.+$/.test(String(kid))) throw new Error('token key id has characters a key URL cannot carry');
    const url = template.replace('{kid}', encodeURIComponent(kid));
    let e = kidKeys.get(url);
    if (e && e.key && Date.now() - e.fetchedAt < 3600000) { remember(kidKeys, url, e, KID_CACHE_MAX); return e.key; }
    if (e && e.error && Date.now() - e.fetchedAt < 10000) throw e.error;
    if (e && e.pending) return e.pending;
    if (!allowLookup('kid', template, client)) throw new Error('too many unknown key ids just now; try again shortly');
    e = { key: e && e.key, fetchedAt: e ? e.fetchedAt : 0, pending: null };
    remember(kidKeys, url, e, KID_CACHE_MAX);
    e.pending = (async () => {
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`key URL ${url} answered ${res.status}`);
        const text = (await res.text()).trim();
        let key;
        if (text.startsWith('-----BEGIN')) key = crypto.createPublicKey(text);
        else { const j = JSON.parse(text); const k = Array.isArray(j.keys) ? j.keys.find((x) => !x.kid || x.kid === kid) : j; key = crypto.createPublicKey({ key: k, format: 'jwk' }); }
        Object.assign(e, { key, fetchedAt: Date.now(), error: null });
        return key;
      } catch (err) { Object.assign(e, { error: err, fetchedAt: Date.now() }); throw err; } finally { e.pending = null; }
    })();
    return e.pending;
  }

  // Opaque access tokens: RFC 7662 introspection (POST token=…, client credentials as HTTP Basic) for whether the token
  // is active and whose it is, and/or OIDC userinfo (GET with the token as a Bearer) for the profile. Answers are cached
  // by a hash of the token for identity.tokenCacheSec (60), never past the token's expiry; refusals for 10 seconds.
  async function opaqueClaims(token, id, env, client = null) {
    // The cache key covers the configuration that decides the answer (endpoints, client, issuer, audience, required
    // claims): one server can host projects with different sign-in providers, and an answer for one must never be
    // reused for another.
    const scope = JSON.stringify([id.introspectionUrl, id.userinfoUrl, id.clientId, id.issuer, id.audience, id.requiredClaims, id.clockSkewSec].map((v) => (v == null ? null : v)));
    const h = crypto.createHash('sha256').update(scope).update('\u0000').update(token).digest('hex');
    const hit = opaque.get(h);
    if (hit && Date.now() < hit.until) { if (hit.error) throw new Error(hit.error); return hit.claims; }
    if (hit) opaque.delete(h);
    if (opaquePending.has(h)) return opaquePending.get(h);
    if (!allowLookup('opaque', `${id.introspectionUrl || ''}\u0000${id.userinfoUrl || ''}`, client)) throw new Error('too many token checks just now; try again shortly');
    const p = (async () => {
      const introspectionUrl = resolveRef(id.introspectionUrl, env); const userinfoUrl = resolveRef(id.userinfoUrl, env);
      let claims = null; let fromIntrospection = false;
      const refuse = (msg) => { remember(opaque, h, { error: msg, until: Date.now() + 10000 }, OPAQUE_CACHE_MAX); return new Error(msg); };
      // A userinfo endpoint answers for any token the provider issued, to any app: with an audience or issuer
      // configured, only introspection can prove the token was meant for this one.
      if (!introspectionUrl && (asList(id.audience).length || asList(id.issuer).length)) throw new Error('identity.audience / identity.issuer can\'t be checked for opaque tokens with only a userinfo endpoint: add identity.introspectionUrl');
      if (introspectionUrl) {
        const clientId = resolveRef(id.clientId, env); const clientSecret = resolveRef(id.clientSecret, env);
        const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...(clientId ? { Authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret || '')}`).toString('base64')}` } : {}) };
        const res = await fetchImpl(introspectionUrl, { method: 'POST', headers, body: new URLSearchParams({ token, token_type_hint: 'access_token' }).toString(), signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`token introspection answered ${res.status}`);
        const body = await res.json();
        if (!body || body.active !== true) throw refuse('token is not active (introspection)');
        claims = { ...body }; delete claims.active; fromIntrospection = true;
        if (claims.sub == null && claims.username != null) claims.sub = claims.username;
        // Expiry, issuer and audience come with introspection answers (userinfo has none of them): checked before
        // userinfo is asked.
        if (claims.exp != null && Math.floor(Date.now() / 1000) > Number(claims.exp) + Number(id.clockSkewSec ?? 60)) throw refuse('token expired');
        const iss = asList(id.issuer).map((x) => resolveRef(x, env)).filter(Boolean);
        if (iss.length && claims.iss != null && !issuerAccepted(iss, claims)) throw refuse(`token issuer ${claims.iss} is not accepted`);
        const aud = asList(id.audience).map((x) => resolveRef(x, env)).filter(Boolean);
        if (aud.length && !asList(claims.aud).some((a) => aud.includes(a))) throw refuse(`token audience ${JSON.stringify(claims.aud ?? null)} is not accepted`);
      }
      if (userinfoUrl && (!claims || claims.email == null || claims.name == null)) {
        const res = await fetchImpl(userinfoUrl, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
        if (res.status === 401 || res.status === 403) throw refuse(`token rejected by the userinfo endpoint (${res.status})`);
        if (!res.ok) throw new Error(`userinfo answered ${res.status}`);
        const info = await res.json();
        if (claims && info.sub != null && claims.sub != null && String(info.sub) !== String(claims.sub)) throw refuse('userinfo and introspection disagree about whose token this is');
        claims = { ...(info || {}), ...(claims || {}) };
      }
      if (!claims) throw new Error('no introspection or userinfo endpoint is configured');
      if (!fromIntrospection && claims.exp != null && Math.floor(Date.now() / 1000) > Number(claims.exp) + Number(id.clockSkewSec ?? 60)) throw refuse('token expired');
      for (const rule of asList(id.requiredClaims)) if (!ruleMatches(rule, claims)) throw refuse(`token claim ${rule && rule.claim} does not meet identity.requiredClaims`);
      const ttl = Math.max(0, Number(id.tokenCacheSec ?? 60)) * 1000;
      const until = Math.min(Date.now() + ttl, claims.exp != null ? Number(claims.exp) * 1000 : Infinity);
      if (ttl) remember(opaque, h, { claims, until }, OPAQUE_CACHE_MAX);
      return claims;
    })();
    opaquePending.set(h, p);
    try { return await p; } finally { opaquePending.delete(h); }
  }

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
  // ctx.client: the client's address (app.js passes clientIp(req)), for the per-client lookup limits.
  async function verify(token, id, env = process.env, { client = null } = {}) {
    if (!token || typeof token !== 'string') throw new Error('missing token');
    if (token.length > 16384) throw new Error('token is too long');
    const parts = token.split('.');
    const secrets = [...asList(id.secret), ...asList(id.secrets)].map((s) => resolveRef(s, env)).filter(Boolean);
    const publicKey = id.publicKey ? resolveRef(id.publicKey, env) : null;
    // Several JWKS URLs: moving between sign-in providers, or workforce and customer sign-in side by side.
    const jwksUrls = asList(id.jwksUrl).map((u) => resolveRef(u, env)).filter(Boolean);
    const jwksUrl = jwksUrls[0] || null;
    const keyUrl = id.keyUrl ? resolveRef(id.keyUrl, env) : null;
    const local = secrets.length || publicKey || jwksUrl || keyUrl;
    // Not a JWT, or no way here to check one: ask the provider (introspection / userinfo) when configured.
    if ((parts.length !== 3 || !local) && (id.introspectionUrl || id.userinfoUrl)) return opaqueClaims(token, id, env, client);
    if (parts.length !== 3) throw new Error('malformed token');
    let header; let payload;
    try { header = JSON.parse(fromB64u(parts[0]).toString('utf8')); } catch (_) { throw new Error('malformed token header'); }
    try { payload = JSON.parse(fromB64u(parts[1]).toString('utf8')); } catch (_) { throw new Error('malformed token payload'); }
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error('malformed token header');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('malformed token payload');
    if (header.kid != null && typeof header.kid !== 'string') throw new Error('malformed token key id');
    const alg = header.alg;
    const allowed = asList(id.algorithms).length ? asList(id.algorithms) : [...(secrets.length ? ['HS256', 'HS384', 'HS512'] : []), ...(publicKey || jwksUrl || keyUrl ? Object.keys(ASYM) : [])];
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
      // AWS ALB names the load balancer that signed the token in the header; identity.signer pins it. ALB's regional key
      // URL serves the keys of every load balancer in that region, anyone's: without signer, a token minted by someone
      // else's load balancer would verify. Checked before any key is fetched, so a forged header costs no request.
      if (keyUrl && /\.amazonaws\.com/i.test(keyUrl) && !asList(id.signer).length) throw new Error('identity.keyUrl on AWS needs identity.signer: the ARN(s) of your load balancer(s)');
      if (asList(id.signer).length && !asList(id.signer).map((x) => resolveRef(x, env)).includes(header.signer)) throw new Error(`token signer ${header.signer || '(none)'} is not accepted`);
      if (keyUrl && header.kid) { try { candidates.push({ key: await keyForKid(keyUrl, header.kid, client), alg: null }); } catch (e) { if (!publicKey && !jwksUrls.length) throw new Error(`no key for key id ${header.kid}: ${e.message}`); } }
      if (jwksUrls.length) {
        const sets = await Promise.all(jwksUrls.map((u) => loadJwks(u).catch((e) => (jwksUrls.length > 1 ? null : Promise.reject(e)))));
        let pick = null;
        if (header.kid) for (const set of sets) if (set && set.keys.get(header.kid)) { pick = set.keys.get(header.kid); break; }
        if (header.kid && !pick) {
          const again = await Promise.all(jwksUrls.map((u) => loadJwks(u, true, Number(id.jwksMinRefetchMs ?? 10000)).catch(() => null)));
          for (const set of again) if (set && set.keys.get(header.kid)) { pick = set.keys.get(header.kid); break; }
        }
        if (pick) candidates.push(pick);
        else if (!header.kid) { for (const set of sets) if (set) candidates.push(...set.all); }
        else if (!publicKey) throw new Error(`no key with id ${header.kid} at ${jwksUrls.join(', ')}`);
      }
      if (!candidates.length) throw new Error(`${alg} tokens need identity.publicKey, identity.jwksUrl or identity.keyUrl`);
      for (const c of candidates) { if (c.alg && c.alg !== alg) continue; try { if (verifySig(alg, data, sig, c.key)) { ok = true; break; } } catch (_) {} }
    }
    if (!ok) throw new Error('bad token signature');
    const now = Math.floor(Date.now() / 1000); const skew = Number(id.clockSkewSec ?? 60);
    const requireExp = id.requireExp ?? !!(publicKey || jwksUrl || keyUrl);
    if (payload.exp == null && requireExp) throw new Error('token has no expiry (exp)');
    if (payload.exp != null && now > Number(payload.exp) + skew) throw new Error('token expired');
    if (payload.nbf != null && now + skew < Number(payload.nbf)) throw new Error('token not yet valid');
    // Issuer and audience describe the sign-in provider's tokens; HS tokens your own backend signs with the shared
    // secret (signUserToken) are trusted by that secret, so they skip these unless identity.issuer is meant for them.
    const providerToken = !HMAC[alg] || id.checkIssuerForSecretTokens;
    const iss = asList(id.issuer).map((x) => resolveRef(x, env)).filter(Boolean);
    if (providerToken && iss.length && !issuerAccepted(iss, payload)) throw new Error(`token issuer ${payload.iss || '(none)'} is not accepted`);
    const aud = asList(id.audience).map((x) => resolveRef(x, env)).filter(Boolean);
    if (providerToken && aud.length && !asList(payload.aud).some((a) => aud.includes(a))) throw new Error(`token audience ${JSON.stringify(payload.aud ?? null)} is not accepted`);
    // Required claims: e.g. Cognito access tokens (no aud) with { claim: "client_id", in: [...] } and
    // { claim: "token_use", equals: "access" }, or { claim: "tid", in: [...] } for chosen Entra tenants.
    for (const rule of asList(id.requiredClaims)) if (!ruleMatches(rule, payload)) throw new Error(`token claim ${rule && rule.claim} does not meet identity.requiredClaims`);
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
  // A configured tenant claim that is missing must not make an unscoped person (an owner without a tenant sees
  // every tenant). identity.tenantOptional allows people without one, on purpose.
  if (map.tenant && (tenant == null || tenant === '' || (Array.isArray(tenant) && !tenant.length)) && !id.tenantOptional) throw new Error(`token has no "${map.tenant}" claim (identity.claims.tenant); set identity.tenantOptional to allow people without a tenant`);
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
  // Emails count for owners only when the provider vouches for them: email_verified true, or (emailVerified
  // "unless-false", the default) not marked false. Microsoft Entra tokens carry no email_verified and their email can
  // be set by users in some setups, so they need email_verified (or owner rules on roles, groups or oid).
  const microsoft = /login\.microsoftonline\.com|sts\.windows\.net|ciamlogin\.com/.test(String(claims && claims.iss));
  const emailTrusted = claims && (claims.email_verified === true || claims.email_verified === 'true' || (id.emailVerified !== 'required' && !microsoft && claims.email_verified !== false && claims.email_verified !== 'false'));
  if (email && emailTrusted) {
    if (asList(id.ownerEmails).map((e) => String(e).toLowerCase()).includes(email)) return true;
    if (asList(id.ownerDomains).some((d) => email.endsWith(`@${String(d).toLowerCase().replace(/^@/, '')}`))) return true;
  }
  for (const rule of asList(id.ownerRules)) if (ruleMatches(rule, claims)) return true;
  return false;
}
