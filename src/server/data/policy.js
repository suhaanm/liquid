import fs from 'node:fs';
// Who may read or write what through a connector. Every connector, built in or plugin, is wrapped by
// this policy: table and column allowlists, sensitive columns hidden by default, rows scoped to the
// signed-in person, read-only unless a table opts into writes, and owners-only unless opened up.

// Tables that hold credentials or sessions are left out of "*" unless listed by name.
export const SENSITIVE_TABLE = /(^|_)(sessions?|session_data|auth_identit(y|ies)|provider_identit(y|ies)|password_resets?|password_reset_tokens|personal_access_tokens|oauth_\w*tokens?|api_keys?|api_tokens?|refresh_tokens?|secrets?|credentials?|otp\w*|two_factor\w*|mfa\w*|webauthn\w*|authtoken_token|django_session|knox_authtoken|user_tokens?|login_tokens?|magic_links?|invites?)$/i;

export const SENSITIVE = /(^|_)(pass(word|wd|phrase)?|pwd|secret|token|hash(ed)?|salt|api_?key|private_?key|otp|totp|mfa|ssn|cvv|cvc|card_?number|pan|iban|refresh|session_?key|credential)s?($|_)/i;

// Binary columns (bytea, BLOB, VARBINARY, image, RAW…) are left out when no columns are named, and read as { bytes: n }.
export const isBinaryType = (type) => /^(bytea|(tiny|medium|long)?blob|(var)?binary|image|raw|long raw|bfile|varbinary\(max\))\b/i.test(String(type || '').trim());

const clamp = (n, lo, hi, d) => { const v = Number(n); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

export function inferType(url = '') {
  if (/^postgres(ql)?:\/\//i.test(url)) return 'postgres';
  if (/^mysql2?:\/\//i.test(url) || /^mariadb:\/\//i.test(url)) return 'mysql';
  if (/^sqlite:/i.test(url) || /\.(db|sqlite3?)$/i.test(url)) return 'sqlite';
  return null;
}

// Values like "env:DATABASE_URL" or "{{env:DATABASE_URL}}" are read from the environment, so secrets
// stay out of liquid.config.json.
// "file:/path" reads a file (a CA certificate, a key), and nested options are resolved all the way down, so
// { "ssl": { "ca": "file:/etc/ssl/rds-ca.pem" } } works.
export function resolveEnv(v, env = process.env) {
  if (Array.isArray(v)) return v.map((x) => resolveEnv(x, env));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveEnv(x, env)]));
  if (typeof v !== 'string') return v;
  const m = v.match(/^env:([A-Za-z_][A-Za-z0-9_]*)$/);
  if (m) return env[m[1]] || '';
  const f = v.match(/^file:(.+)$/);
  if (f) { try { return fs.readFileSync(f[1], 'utf8'); } catch (e) { throw new Error(`cannot read ${f[1]}: ${e.message}`); } }
  return v.replace(/\{\{env:([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_, n) => env[n] || '');
}

// "ssl": "require" (encrypted, any certificate; managed databases with their own CA), "verify" (system CAs or
// NODE_EXTRA_CA_CERTS), false, or an object passed to the driver ({ ca, rejectUnauthorized }).
export function sslOption(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === false || v === 'off' || v === 'disable' || v === 'false') return false;
  if (v === true || v === 'require' || v === 'no-verify' || v === 'true') return { rejectUnauthorized: false };
  if (v === 'verify' || v === 'verify-full' || v === 'verify-ca') return { rejectUnauthorized: true };
  return v;
}

function normScope(s, scopeBy) {
  if (!s) return null;
  if (typeof s === 'string') return { column: s, value: scopeBy, owners: 'all' };
  if (typeof s === 'object' && s.column) return { column: String(s.column), value: String(s.value || scopeBy), owners: s.owners === 'own' ? 'own' : 'all' };
  return null;
}

function normRule(v, scopeBy) {
  if (v === true || v === '*' || v == null) return { columns: null, hide: [], scope: null, public: false, write: false };
  if (Array.isArray(v)) return { columns: v.map(String), hide: [], scope: null, public: false, write: false };
  if (typeof v === 'object') {
    return {
      columns: Array.isArray(v.columns) ? v.columns.map(String) : null,
      hide: Array.isArray(v.hide) ? v.hide.map(String) : [],
      scope: normScope(v.scope, scopeBy),
      public: !!v.public,
      write: !!v.write,
      description: v.description ? String(v.description) : '',
    };
  }
  return null;
}

export function normalizeConnector(name, raw, { env } = {}) {
  const c = typeof raw === 'string' ? { url: raw } : { ...(raw || {}) };
  const url = resolveEnv(c.url, env);
  const scopeBy = c.scopeBy ? String(c.scopeBy) : 'id';
  let tables = c.tables === undefined ? '*' : c.tables;
  const rules = new Map();
  let all = null; // default rule for tables not listed, or null when only listed tables are allowed
  if (tables === '*' || tables === true) all = normRule(true, scopeBy);
  else if (Array.isArray(tables)) for (const t of tables) rules.set(String(t), normRule(true, scopeBy));
  else if (tables && typeof tables === 'object') {
    for (const [t, v] of Object.entries(tables)) {
      if (t === '*') { if (v) all = normRule(v === true ? true : v, scopeBy); continue; }
      if (v === false || v === null) { rules.set(t, null); continue; } // explicitly denied, even with "*"
      const r = normRule(v, scopeBy); if (r) rules.set(t, r);
    }
  }
  return {
    name,
    type: c.type || inferType(url) || null,
    url,
    file: c.file ? resolveEnv(c.file, env) : undefined,
    options: Object.fromEntries(Object.entries(c.options || {}).map(([k, v]) => [k, resolveEnv(v, env)])),
    description: c.description ? String(c.description) : '',
    who: c.who === 'everyone' ? 'everyone' : 'owners',
    readOnly: !(c.readOnly === false || c.access === 'write' || c.access === 'read-write'),
    schema: c.schema ? String(c.schema) : undefined,
    role: c.role ? String(c.role) : undefined,
    rules, all,
    exclude: Array.isArray(c.exclude) ? c.exclude.map(String) : [],
    hidePatterns: [SENSITIVE, ...(Array.isArray(c.hideColumns) ? c.hideColumns.map((p) => new RegExp(p, 'i')) : [])],
    scopeBy,
    maxRows: clamp(c.maxRows, 1, 5000, 200),
    maxWriteRows: clamp(c.maxWriteRows, 1, 1000, 50),
    timeoutMs: clamp(c.timeoutMs, 100, 60000, 5000),
    // Long text cells are cut to maxCellChars, and rows stop once a result reaches maxResultBytes (it says truncated).
    maxCellChars: clamp(c.maxCellChars, 100, 10_000_000, 50_000),
    maxResultBytes: clamp(c.maxResultBytes, 10_000, 100_000_000, 4_000_000),
    sql: c.sql !== false,
    // Functions raw SQL may call beyond the built-in allowlist (data/functions.js): "similarity", "public.similarity".
    allowFunctions: Array.isArray(c.allowFunctions) ? c.allowFunctions.map(String) : [],
  };
}

// The person value a scope column is compared with: their id, email or a claim from a signed token.
export function personValue(spec, user) {
  if (!user) return undefined;
  if (spec === 'id') return user.id;
  if (spec === 'email') return user.email || undefined;
  if (spec.startsWith('claims.')) { const v = user.claims && user.claims[spec.slice(7)]; return v == null ? undefined : v; }
  return user[spec] == null ? undefined : user[spec];
}

export class DataError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

// Resolved view of one table for one requester.
export function resolveTable(conn, info, req) {
  const name = info.name;
  if (conn.exclude.some((x) => x.toLowerCase() === name.toLowerCase())) return null;
  let key = conn.rules.has(name) ? name : null;
  if (key === null) for (const k of conn.rules.keys()) if (k.toLowerCase() === name.toLowerCase()) { key = k; break; }
  if (key === null && SENSITIVE_TABLE.test(name)) return null; // only by name
  const rule = key !== null ? conn.rules.get(key) : conn.all;
  if (!rule) return null;
  const owner = !!req.owner;
  if (!owner) {
    if (conn.who !== 'everyone') return null;
    if (!rule.scope && !rule.public) return null; // non-owners only see per-person or explicitly public tables
  }
  const listed = rule.columns ? new Set(rule.columns.map((c) => c.toLowerCase())) : null;
  const hidden = new Set(rule.hide.map((c) => c.toLowerCase()));
  const allowed = []; const hiddenCols = [];
  for (const col of info.columns) {
    const lc = col.name.toLowerCase();
    const snake = col.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    const sensitive = !listed && conn.hidePatterns.some((re) => re.test(col.name) || re.test(snake));
    if ((listed && !listed.has(lc)) || hidden.has(lc) || sensitive) hiddenCols.push(col.name); else allowed.push(col.name);
  }
  const scopeApplies = !!rule.scope && !(owner && rule.scope.owners === 'all');
  return {
    name, info, rule, allowed, hidden: hiddenCols,
    allowedSet: new Set(allowed.map((c) => c.toLowerCase())),
    restricted: hiddenCols.length > 0,
    scope: scopeApplies ? rule.scope : null,
    writable: !conn.readOnly && rule.write,
  };
}
