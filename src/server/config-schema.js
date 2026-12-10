// The configuration's types, for editors and TypeScript: docs/liquid.config.schema.json (a JSON Schema for
// liquid.config.json: completion, hover help and typo warnings once the file says "$schema") and the LiquidConfig
// interfaces in types/server.d.ts. Both are generated from config.js's OPTION_TREE (every option Liquid reads) with the
// type of each leaf below and the defaults from DEFAULTS:
//   node src/server/config-schema.js --write     regenerate both files
// test/unit.test.mjs fails when an option has no type here, or when either file is out of date.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPTION_TREE, OPTION_ANY, OPTION_PROJECT, DEFAULTS } from './config.js';
import { PROVIDERS } from './agent/providers.js';
import { ALL_ALERT_EVENTS } from './alerts.js';
import { HOOK_EVENTS } from './hooks.js';

// Values config.js checks too (it imports them from here: this module's own top level never reads config.js, which
// imports it). Origins as admin.origins takes them; database.ssl words (db.js pgSsl); ai.effort values.
export const ORIGIN = /^https?:\/\/(\*|\*\.)?[A-Za-z0-9.\-[\]:*]+$/;
export const SSL_MODES = ['off', 'disable', 'false', '0', 'require', 'prefer', 'no-verify', 'true', '1', 'verify', 'verify-ca', 'verify-full', 'auto'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'none'];

// ---------- schema pieces ----------
const str = (description, x = {}) => ({ type: 'string', description, ...x });
// Numbers. Liquid reads a number written as text ("40") as that number (config.js, from NUMERIC_OPTIONS below), so the
// schema takes both; the text form carries $comment "numeric-string" and TypeScript keeps the number only. integer: a
// whole number is required (ports, approvals); elsewhere a fraction is fine, as Liquid has always taken it.
const NUMERIC_STRING = 'numeric-string';
const numericMeta = new WeakMap();
const textFor = ({ integer, minimum, maximum }) => (maximum === 10 ? '^\\s*(10|\\d)\\s*$' : minimum >= 1000 ? '^\\s*0*[1-9]\\d{3,}(\\.\\d+)?\\s*$' : minimum >= 1 ? '^\\s*0*[1-9]\\d*(\\.\\d+)?\\s*$' : integer ? '^\\s*\\d+\\s*$' : '^\\s*\\d+(\\.\\d+)?\\s*$');
function numeric(description, { integer = false, minimum = 0, maximum = null, nullable = false, empty = false, ...x } = {}) {
  const n = { type: integer ? 'integer' : 'number', minimum, ...(maximum != null ? { maximum } : {}) };
  const out = { anyOf: [n, { type: 'string', pattern: textFor({ integer, minimum, maximum }), $comment: NUMERIC_STRING }, ...(empty ? [{ const: '' }] : []), ...(nullable ? [{ type: 'null' }] : [])], description, ...x };
  numericMeta.set(out, { integer, minimum, maximum });
  return out;
}
// a numeric option with a schema of its own (read from text like the others; its range is checked by config.js itself)
const numericAs = (meta, schema) => { numericMeta.set(schema, { integer: false, maximum: null, ...meta }); return schema; };
const int = (description, x = {}) => numeric(description, x);
const num = (description, x = {}) => numeric(description, x);
const bool = (description, x = {}) => ({ type: 'boolean', description, ...x });
const strs = (description, x = {}) => ({ type: 'array', items: { type: 'string' }, description, ...x });
const strOrList = (description) => ({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description });
const oneOf = (values, description) => ({ enum: values, description });
const orNull = (s) => (s.enum ? { ...s, enum: [...s.enum, null] } : s.anyOf ? { ...s, anyOf: [...s.anyOf, { type: 'null' }] } : { ...s, type: [s.type, 'null'] });
// "…, in milliseconds" goes before the first parenthesis: "Connecting, in milliseconds (default 10000)"
const ms = (description, x = {}) => { const i = description.indexOf(' ('); return int(i < 0 ? `${description}, in milliseconds` : `${description.slice(0, i)}, in milliseconds${description.slice(i)}`, { minimum: 0, ...x }); };
const days = (description) => int(`${description} (days; 0 or null keeps them forever)`, { minimum: 0, nullable: true });
const perMinute = (description) => int(`${description} (per minute, per server)`, { minimum: 0 });
const usd = (description) => numeric(description, { nullable: true });
// IP addresses and CIDR ranges (admin.from, metrics.from, adminTokens[].from): IPv4 checked closely, IPv6 by its characters
const IP_CIDR = '^(((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(/(3[0-2]|[12]?\\d))?|[0-9A-Fa-f]{0,4}(:[0-9A-Fa-f.]{0,4}){2,8}(/(12[0-8]|1[01]\\d|[1-9]?\\d))?)$';
const cidrs = (description) => ({ type: 'array', items: { type: 'string', pattern: IP_CIDR }, description });
// each letter in either case (Liquid lower-cases these words)
const anyCase = (words) => `^(${words.map((w) => w.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`)).join('|')})$`;
const listOrText = (description) => ({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: `${description} A comma-separated text works too.` });
const ref = (name) => ({ $ref: `#/definitions/${name}` });
const map = (values, description) => ({ type: 'object', additionalProperties: values, description });
const anyObject = (description) => ({ type: 'object', additionalProperties: true, description });
const ZERO_NOTHING = '0 means nothing is allowed; null (or leaving it out) means no limit';
const ZERO_NONE = '0 or null means no limit';

// Shared shapes (JSON Schema definitions; LiquidClaimRule etc. in TypeScript).
const DEFINITIONS = {
  claimRule: {
    type: 'object', required: ['claim'], additionalProperties: false,
    description: 'A rule on the person\'s verified claims, e.g. { "claim": "groups", "includes": "support" }.',
    properties: {
      claim: str('The claim to look at (dots reach into objects: "org.role").'),
      equals: { description: 'The claim equals this value.' },
      includes: { description: 'The claim (a list, or text) includes this value.' },
      in: { type: 'array', description: 'The claim is one of these values.' },
      endsWith: str('The claim (text) ends with this, e.g. "@example.com".'),
      matches: str('The claim (text) matches this regular expression.'),
      truthy: bool('The claim is present and truthy.'),
      exists: bool('The claim is present (or, with false, absent).'),
    },
  },
  claimRules: { anyOf: [ref('claimRule'), { type: 'array', items: ref('claimRule') }], description: 'One claim rule, or a list (any of them matching is enough).' },
  routes: strs('Page paths: "/orders/*" (one segment), "/orders/**" (any depth, the base path too), "/about".'),
};

// The type of every leaf of OPTION_TREE (paths as in config.js; "projects" reuses the top level).
const LEAVES = {
  $schema: str('The JSON Schema for this file, for editors: "./node_modules/useliquid/docs/liquid.config.schema.json" (ignored by Liquid).'),
  project: orNull(str('The default project id; pages pick theirs with data-project. Default: the folder\'s name.')),
  port: int('Where the server listens (LIQUID_PORT, else a platform\'s PORT / WEBSITES_PORT).', { integer: true, minimum: 0, maximum: 65535 }),
  host: str('The interface: 127.0.0.1 (this machine only), :: (every interface, IPv4 and IPv6) or 0.0.0.0 (LIQUID_HOST).'),
  dataDir: str('Where the SQLite database and the generated admin token file live (LIQUID_DATA_DIR).'),
  dataFile: str('The SQLite file itself. Default: <dataDir>/liquid.db.'),
  publicUrl: orNull(str('How browsers reach Liquid when that differs from its own address, e.g. https://app.example.com/liquid; its path becomes basePath (LIQUID_PUBLIC_URL).', { pattern: '^[A-Za-z][A-Za-z0-9+.-]*://' })),
  basePath: str('Serve everything under a prefix such as /liquid (LIQUID_BASE_PATH).'),
  origins: listOrText('Sites allowed to embed Liquid: exact origins, "*", or patterns ("http://localhost:*", "https://*.example.com") (LIQUID_ORIGINS).'),
  allowAnyProject: orNull(bool('Whether a page may use a project id that isn\'t configured. Default: false when "projects" is set and identity is signed, true otherwise (LIQUID_ALLOW_ANY_PROJECT).')),
  backendSecret: str('Signs Liquid\'s calls to your backend (capabilities, ctx.app). Default: identity.secret. "env:NAME" / "file:/path" (LIQUID_BACKEND_SECRET).'),
  adminToken: str('One admin token (named "admin"), the older form of adminTokens. "env:NAME" / "file:/path".'),
  adminTokens: {
    type: 'array', description: 'Admin tokens: strings (named token-1, token-2…) or objects with a name, role, projects and client addresses (LIQUID_ADMIN_TOKENS).',
    items: { anyOf: [{ type: 'string' }, {
      type: 'object', required: ['token'], additionalProperties: false,
      properties: {
        name: str('Names the token in the audit log and hooks (admin:<name>): 1-64 letters, digits, ".", "_", "-", "@".', { pattern: '^[A-Za-z0-9_.@-]{1,64}$' }),
        token: str('The token, or "env:NAME" / "file:/path".'),
        role: oneOf(['admin', 'deployer', 'auditor'], 'admin (everything, the default), deployer (read, export/import/check, promote, audit), auditor (read only).'),
        projects: strs('Only these projects (default: all).'),
        from: cidrs('Only from these client addresses (IP addresses or CIDR ranges).'),
      },
    }] },
  },
  trustProxy: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0 }], description: 'How many proxies are in front: true/1, 2 for a CDN plus a load balancer, false when browsers connect directly (LIQUID_TRUST_PROXY).' },
  trustProxyFrom: listOrText('Where such a proxy may connect from (CIDRs, "loopback", "private", "any"); X-Forwarded-* from anywhere else is ignored (LIQUID_TRUST_PROXY_FROM).'),
  capabilities: {
    type: 'array', description: 'Your backend endpoints server functions may call, signed; "agent": true (GET only) also gives the AI a read-only tool.',
    items: {
      type: 'object', required: ['name', 'url'], additionalProperties: false,
      // an agent tool only reads: GET
      if: { properties: { agent: { const: true } }, required: ['agent'] }, then: { properties: { method: { type: 'string', pattern: anyCase(['get']) } } },
      properties: {
        name: str('The name functions call it by (ctx.app.get / ctx.app.call).'),
        url: str('The endpoint (http or https).'),
        method: { type: 'string', pattern: anyCase(['get', 'post', 'put', 'patch', 'delete']), description: 'The HTTP method (default GET).' },
        description: str('What it returns or does (the AI reads this).'),
        timeoutMs: ms('How long a call may take (default 8000, at most 60000).'),
        agent: bool('Also a read-only tool for the AI, called as the person who asked (GET only).'),
        args: map({ type: 'string' }, 'For an agent tool: argument name -> "type: description" (string, number, integer, boolean; "?" after the type for optional).'),
      },
    },
  },
  hooks: {
    type: 'array', description: 'Lifecycle webhooks (LIQUID_HOOKS as JSON). See docs/governance.md.',
    items: {
      type: 'object', required: ['url'], additionalProperties: false,
      properties: {
        id: str('A stable name for this receiver: queued deliveries follow it when its URL changes (default: the URL). 1-64 letters, digits, ".", "_", "-", ":"; unique.', { pattern: '^[A-Za-z0-9_.:-]{1,64}$' }),
        url: str('Where events are sent: an http(s) URL, or "env:NAME".', { pattern: '^([Hh][Tt][Tt][Pp][Ss]?://|env:|file:)' }),
        secret: str('Signs each delivery (X-Liquid-Signature); "env:NAME" / "file:/path".'),
        events: { type: 'array', items: { anyOf: [{ enum: Array.from(new Set([...HOOK_EVENTS, 'audit', 'audit.*'])) }, { type: 'string', pattern: '^audit\\.[A-Za-z][\\w.-]{0,80}$' }] }, description: 'The events to send (default: every lifecycle event; "audit", "audit.*" or "audit.<action>" for the audit stream, opt-in).' },
      },
    },
  },
  dataAccess: oneOf(['app-api-only'], '"app-api-only" turns direct database connectors off: changes use your API and server functions only.'),
  envFiles: strs('Extra .env files to read, relative to the config\'s folder (default .env, .env.local).'),
  proxy: orNull({ type: 'object', additionalProperties: false, description: 'Always run the zero-setup proxy with `liquid dev`.', properties: { target: str('The app to put Liquid in front of, e.g. http://localhost:3000.'), port: int('Where the proxy listens (default 4401).', { integer: true, minimum: 0, maximum: 65535 }) } }),
  connectors: orNull(map({
    anyOf: [{ type: 'string' }, {
      type: 'object', additionalProperties: true,
      properties: {
        url: str('The database: a postgres://, mysql://, mariadb://, sqlite: or mssql:// URL, or "env:NAME".'),
        description: str('What is in it (the AI reads this).'),
        who: oneOf(['owners', 'everyone'], 'Who may use it: owners (default) or everyone (then only public or scoped tables).'),
        access: oneOf(['read', 'write'], 'read (default), or write for tables marked "write": true.'),
        tables: map({ anyOf: [{ type: 'boolean' }, { type: 'object', additionalProperties: true }] }, 'Per table ("*" for the rest): true / false (listed or hidden), { "public": true }, { "scope": "user_id" | { "column", "value" } }, { "write": true }.'),
        schema: str('A PostgreSQL schema to read.'),
        role: str('A database role every query switches to (SET LOCAL ROLE).'),
        allowFunctions: strs('SQL functions raw queries may call besides the built-in safe list.'),
        options: anyObject('Driver options: ssl ("require", "verify", false or { "ca": "file:…" }), poolSize, connectTimeoutMs.'),
      },
    }],
  }, 'Data connectors by name: a URL, or { url, description, who, tables, access, … }. See docs/data-connectors.md.')),
  database: {
    anyOf: [{ type: 'string' }, { type: 'null' }, {
      type: 'object', additionalProperties: false,
      properties: {
        url: str('A postgres:// URL (or "env:NAME") (LIQUID_DATABASE_URL).'),
        directUrl: str('A direct (unpooled) postgres:// URL to the same database, for LISTEN, schema changes and index builds when url goes through a transaction pooler (Supabase :6543, Neon -pooler, PgBouncer); "env:NAME" (LIQUID_DATABASE_DIRECT_URL).'),
        schema: str('The PostgreSQL schema for Liquid\'s tables (LIQUID_DATABASE_SCHEMA).'),
        poolSize: int('Connections per server (default 10) (LIQUID_DATABASE_POOL).', { minimum: 1 }),
        ssl: { anyOf: [{ type: 'boolean' }, { type: 'string', pattern: anyCase(SSL_MODES) }], description: `TLS to the database: ${SSL_MODES.map((m) => `"${m}"`).join(', ')}, or true / false; the server's CA goes in "ca" (LIQUID_DATABASE_SSL).` },
        ca: str('The server\'s CA certificate (PEM, or "file:/path") (LIQUID_DATABASE_CA).'),
        migrate: bool('false: this server never changes the schema; run `liquid db migrate` with an owner role (LIQUID_DB_MIGRATE=off).'),
        connectTimeoutMs: ms('Connecting (default 10000)'),
        startupWaitMs: ms('How long to wait for the database at start (default 60000)'),
        queryTimeoutMs: ms('One query, client side (default 60000) (LIQUID_DB_QUERY_TIMEOUT_MS)'),
        statementTimeoutMs: ms('One statement, server side (LIQUID_DB_STATEMENT_TIMEOUT_MS)'),
        maxLifetimeSeconds: int('Connections are replaced after this many seconds (default 300) (LIQUID_DB_MAX_LIFETIME_S).', { minimum: 0 }),
      },
    }],
    description: 'Liquid\'s own storage: none (one SQLite file in dataDir), a PostgreSQL URL, or { url, schema, poolSize, ssl, ca, migrate, … }.',
  },
  identity: {
    mode: oneOf(['open', 'signed'], 'open (pages say who the person is) or signed (a token proves it) (LIQUID_IDENTITY).'),
    secret: orNull(str('The shared HMAC secret your backend signs tokens with; "env:NAME" / "file:/path" (LIQUID_SECRET).')),
    secrets: strs('Several secrets, for rotation: sign with the new one, all are accepted (LIQUID_SECRETS).'),
    publicKey: strOrList('Verify tokens with this PEM public key (LIQUID_PUBLIC_KEY).'),
    jwksUrl: strOrList('Verify tokens with your sign-in provider\'s JWKS URL(s) (LIQUID_JWKS_URL).'),
    jwksMinRefetchMs: ms('How soon an unknown key id may make Liquid fetch the JWKS again (default 10000)'),
    algorithms: strs('Accepted signature algorithms (default: by key type), e.g. ["RS256"].'),
    issuer: strOrList('Required iss (may contain {tenantid} for Entra multi-tenant apps); a list accepts any (LIQUID_ISSUER).'),
    audience: strOrList('Required aud; a list accepts any (LIQUID_AUDIENCE).'),
    claims: map({ type: 'string' }, 'Which claim holds what: { "id": "sub", "name": "name", "email": "email", "tenant": "org_id" } (a tenant claim makes the tenant required unless tenantOptional).'),
    tenantClaim: str('The older spelling of claims.tenant.'),
    tenantOptional: bool('Allow people without a tenant when a tenant claim is set (LIQUID_TENANT_OPTIONAL).'),
    owners: strs('Owner ids (LIQUID_OWNERS).'),
    ownerEmails: strs('Owner emails (LIQUID_OWNER_EMAILS).'),
    ownerDomains: strs('Owner email domains (LIQUID_OWNER_DOMAINS).'),
    ownerRules: { ...ref('claimRules'), description: 'Owners by claim rule, e.g. { "claim": "roles", "includes": "admin" } (LIQUID_OWNER_RULES as JSON).' },
    requiredClaims: { ...ref('claimRules'), description: 'Claim rules every token must match (LIQUID_REQUIRED_CLAIMS as JSON).' },
    emailVerified: { anyOf: [{ type: 'boolean' }, { enum: ['required'] }], description: 'By default an email counts for owner rules unless the token says email_verified: false; "required": only when it says true.' },
    anonymous: bool('Let signed-out visitors use Liquid as guests (LIQUID_ANONYMOUS).'),
    sessionHours: num('How long a Liquid session lasts before the page renews it (0: the default, 12; at least 0.25, at most 168).'),
    clockSkewSec: num('Allowed clock difference for exp / nbf (default 60).', { minimum: 0 }),
    requireExp: bool('Refuse tokens without an expiry (default: true for provider tokens).'),
    header: str('A sign-in proxy\'s header to read the token from (LIQUID_IDENTITY_HEADER).'),
    checkIssuerForSecretTokens: bool('Also check issuer / audience on tokens signed with the shared secret.'),
    keyUrl: str('Keys looked up per token ({kid} in the URL), for AWS ALB\'s x-amzn-oidc-data.'),
    signer: strOrList('With keyUrl: the load balancer ARN(s) allowed to sign.'),
    introspectionUrl: str('Opaque tokens: the provider\'s RFC 7662 introspection endpoint.'),
    userinfoUrl: str('Opaque tokens: the provider\'s OpenID Connect userinfo endpoint.'),
    clientId: str('The client id for introspection.'),
    clientSecret: str('The client secret for introspection; "env:NAME" / "file:/path".'),
    tokenCacheSec: num('How long an introspection answer is reused (default 60).', { minimum: 0 }),
    trustedHeaders: map({ type: 'string' }, 'A sign-in proxy (oauth2-proxy, Cloudflare Access, IAP) that sets headers: { "id": "X-Forwarded-User", "email": …, "groups": … }; honoured only from trustedProxies.'),
    trustedProxies: strOrList('Where trustedHeaders may come from: CIDRs, "loopback", "private".'),
  },
  ai: {
    provider: oneOf(['auto', 'mock', ...PROVIDERS.map((x) => x.id)], 'auto (Claude Code on this machine, else the first API key found) or a provider id; see docs/ai-providers.md (LIQUID_PROVIDER).'),
    model: orNull(str('The model id (default: the provider\'s) (LIQUID_MODEL).')),
    effort: oneOf(EFFORTS, 'How hard the agent tries, and how much it spends (LIQUID_EFFORT).'),
    maxTurns: int('Agent steps per request (LIQUID_AI_MAX_TURNS).', { minimum: 1 }),
    maxConcurrent: int('Requests running at once on this server, all projects together; 0: the default, 3 (LIQUID_MAX_CONCURRENT).'),
    maxConcurrentTotal: int('Requests running at once across every server (LIQUID_MAX_CONCURRENT_TOTAL).', { minimum: 0 }),
    budgetPerUserPerDayUsd: usd(`Each person's daily AI spend in dollars, across the projects that share a sign-in; ${ZERO_NONE} (LIQUID_BUDGET_PER_USER).`),
    budgetPerProjectPerDayUsd: usd(`The project's daily AI spend; ${ZERO_NONE} (LIQUID_BUDGET_PER_PROJECT).`),
    budgetGuestsPerDayUsd: usd(`All signed-out guests of a project together; ${ZERO_NOTHING} (LIQUID_BUDGET_GUESTS).`),
    budgetPerTenantPerDayUsd: usd(`Each tenant, all its people together; ${ZERO_NOTHING} (LIQUID_BUDGET_PER_TENANT).`),
    budgetPerOwnerPerDayUsd: usd(`Each owner (owners skip the per-person limit); ${ZERO_NOTHING} (LIQUID_BUDGET_PER_OWNER).`),
    budgetPerDayUsd: usd(`The whole server, every project; ${ZERO_NOTHING} (LIQUID_BUDGET_PER_DAY).`),
    maxCostPerRequestUsd: usd('One request stops when it would cost more; 0 or null means no cap.'),
    maxQueued: int('Requests waiting per project.', { minimum: 0 }),
    verifyTimeoutMs: ms('How long a change\'s test in the browser may take'),
    replyTimeoutMs: ms('How long a person\'s answer to the agent\'s question may take'),
    requestTimeoutMs: int('One call to the model, body included (milliseconds, at least 1000) (LIQUID_AI_TIMEOUT_MS).', { minimum: 1000 }),
    streamIdleMs: numericAs({ minimum: 0 }, { anyOf: [{ const: 0 }, { type: 'number', minimum: 1000 }, { type: 'string', pattern: '^\\s*(0|0*[1-9]\\d{3,}(\\.\\d+)?)\\s*$', $comment: NUMERIC_STRING }], description: 'A streamed reply that sends nothing for this long counts as timed out and is retried once (milliseconds); 0 turns the watchdog off (LIQUID_AI_STREAM_IDLE_MS).' }),
    baseUrl: str('An OpenAI-compatible or gateway endpoint (LIQUID_AI_BASE_URL).'),
    apiKey: str('The provider\'s key; "env:NAME" / "file:/path" (LIQUID_AI_API_KEY, or the provider\'s own variable).'),
    authHeader: str('The header the key goes in, when not Authorization: Bearer (e.g. "api-key").'),
    apiVersion: str('An API version query parameter (Azure OpenAI).'),
    contextTokens: int('The model\'s context window in tokens; 0: the provider\'s (LIQUID_AI_CONTEXT_TOKENS).'),
    maxTokens: int('The most tokens one reply may have; 0: the default (LIQUID_AI_MAX_TOKENS).'),
    maxTokensParam: str('The request field for maxTokens (max_tokens or max_completion_tokens).'),
    stream: bool('Stream replies (LIQUID_AI_STREAM).'),
    systemRole: oneOf(['system', 'developer', 'user'], 'The role the instructions are sent with (LIQUID_AI_SYSTEM_ROLE).'),
    strictSchema: bool('Send tool schemas in the strict subset some endpoints need.'),
    toolMessageName: bool('Add the tool\'s name to tool result messages (some endpoints need it).'),
    eagerInputStreaming: bool('Claude: stream tool input as it is written (fine-grained tool streaming).'),
    locked: bool('Only configuration sets the provider; the dashboard shows it and can test it, nothing more (LIQUID_SETTINGS_LOCKED).'),
    mock: str('A scripted agent module, for tests and demos (LIQUID_MOCK).'),
    region: str('Claude on Amazon Bedrock or Vertex AI: the region.'),
    projectId: str('Claude on Vertex AI: the Google Cloud project.'),
    resource: str('Claude on Microsoft Foundry: the resource name.'),
    models: map({ type: 'string' }, 'Models for particular tasks, e.g. { "insights": "a-cheaper-model" }.'),
    fallback: { type: 'object', additionalProperties: true, description: 'A second provider for when the first fails: { "provider": "openai", "model": "…", … } (LIQUID_AI_FALLBACK as JSON).', properties: { provider: oneOf(['auto', 'mock', ...PROVIDERS.map((x) => x.id)], 'The fallback provider.'), model: str('Its model.') } },
    aiSource: oneOf(['config', 'dashboard'], 'Set by Liquid: where the AI settings came from.'),
    breaker: {
      anyOf: [{ const: false }, {
        type: 'object', additionalProperties: false,
        properties: {
          failures: int('Passing failures (5xx, 429, 529, timeouts, connection errors) within windowMs that open it (default 3).', { integer: true, minimum: 1 }),
          windowMs: ms('The window failures are counted in (default 60000)', { minimum: 1000 }),
          maxOpenMs: ms('The longest it stays open before one request tries the provider again (default 300000)', { minimum: 1000 }),
        },
      }],
      description: 'The circuit breaker per provider, base URL and model: while open, requests go straight to the fallback, or fail at once with ai-unavailable (503 + Retry-After). false turns it off (LIQUID_AI_BREAKER=off).',
    },
    headers: map({ type: 'string' }, 'Extra request headers for the endpoint (LIQUID_AI_HEADERS as JSON).'),
    extraBody: anyObject('Extra fields merged into every request body (LIQUID_AI_EXTRA_BODY as JSON).'),
    prices: {
      input: numeric('Dollars per million input tokens (with output; without both, a model Liquid has no prices for is unpriced).', { nullable: true, empty: true }),
      output: numeric('Dollars per million output tokens.', { nullable: true, empty: true }),
      cacheRead: numeric('Dollars per million prompt-cache reads (default: the model\'s own ratio to its input price; 0.1x for other models).', { nullable: true, empty: true }),
      cacheWrite: numeric('Dollars per million prompt-cache writes (default: 1.25x the input price).', { nullable: true, empty: true }),
    },
  },
  source: {
    root: orNull(str('The app\'s code the AI may read (never secret files) and Promote works in, relative to this file.')),
    agentAccess: oneOf(['owners', 'everyone', 'none'], 'Whose requests may read the code.'),
    repository: str('A repository Liquid clones and keeps fresh itself, instead of root.'),
    token: str('A token for the repository; "env:NAME" / "file:/path".'),
    branch: str('The branch to read (default: the repository\'s).'),
    path: str('A folder inside the repository.'),
    depth: int('Clone depth (default 50).'),
    username: str('The user name sent with the token (default: what the host expects).'),
    forge: oneOf(['github', 'gitlab'], 'For pull requests, when the host doesn\'t say.'),
    draft: bool('Open pull requests as drafts.'),
  },
  runtime: { allowHosts: listOrText('Sites besides the app\'s own that changes may load images, fonts and styles from.') },
  functions: {
    enabled: bool('false turns server functions off.'),
    allowHosts: listOrText('Hosts ctx.fetch may reach.'),
    defaultTimezone: str('The time zone schedules use when the person\'s isn\'t known.'),
    maxEmailsPerDay: int('Emails per person per day.', { minimum: 0 }),
    scheduleJitterMs: ms('Spreads scheduled runs within their minute'),
    staleAfterDays: int('A scheduled run for someone not seen in this long runs without their owner role and claims (0: off).', { minimum: 0 }),
    secrets: map({ anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: false, required: ['value'], properties: { value: str('The secret, or "env:NAME" / "file:/path".'), hosts: strs('Only sent to these hosts.') } }] }, 'Named secrets functions use as {{secret:NAME}}: a value ("env:NAME" / "file:/path") or { value, hosts }.'),
    limits: {
      memoryMB: int('Memory per function run (default 32).'),
      timeoutMs: ms('Wall time per run (default 5000)'),
      cpuMs: ms('CPU time per run (default 2000)'),
      maxFetches: int('ctx.fetch calls per run (default 8).', { minimum: 0 }),
      maxFetchBytes: int('Bytes per fetched answer (default 1 MB).', { minimum: 0 }),
      fetchTimeoutMs: ms('One ctx.fetch (default 8000)'),
      maxResultBytes: int('Bytes of a run\'s result (default 200 KB).', { minimum: 0 }),
      maxLogLines: int('Log lines kept per run (default 100).', { minimum: 0 }),
      maxQueries: int('ctx.db queries per run (default 25).', { minimum: 0 }),
      maxAppCalls: int('ctx.app calls per run (default 25).', { minimum: 0 }),
      maxQueueMs: ms('How long a run may wait for a free sandbox (default 30000)'),
    },
  },
  email: {
    provider: oneOf(['outbox', 'resend', 'smtp', 'webhook'], 'How functions send email: outbox (kept in the dashboard), resend, smtp or webhook.'),
    from: str('The sender, e.g. "Acme <hello@acme.com>".'),
    resendApiKey: orNull(str('Resend\'s API key; "env:NAME" (RESEND_API_KEY).')),
    webhook: orNull({ anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }], description: 'Your endpoint that sends the email (signed with X-Liquid-Signature).' }),
    webhookSecret: str('Signs the email webhook (default: identity.secret).'),
    smtp: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }], description: 'An SMTP URL, or nodemailer options { host, port, secure, auth: { user, pass } }.' },
  },
  repair: {
    auto: bool('Repair a change an app update broke.'),
    maxAttempts: int('Attempts per repair.', { minimum: 0 }),
    maxPerChangePerDay: int('Repairs per change per day.', { minimum: 0 }),
    applyGlobal: oneOf(['review', 'auto'], 'A repaired change for everyone waits for an owner (review) or is used at once (auto).'),
  },
  retention: {
    runsDays: days('Requests and their steps'), healthDays: days('Health reports'), logsDays: days('Server function logs'), outboxDays: days('Sent emails'),
    notificationsDays: days('Notifications'), requestsDays: days('Requests to developers'), promotionsDays: days('Promotions'), jobsDays: days('Background jobs'),
    snapshotsDays: days('Page snapshots'), guestsDays: days('Signed-out visitors and their data'), auditDays: days('The audit log'),
  },
  limits: {
    sessionsPerMinutePerIp: perMinute('New sessions from one address'), sessionsPerMinutePerUser: perMinute('New sessions for one person'),
    writesPerMinutePerUser: perMinute('Writes by one person'), functionCallsPerMinutePerUser: perMinute('Server function calls by one person'),
    maxConcurrentFunctions: int('Server functions running at once on this server.'), maxConcurrentScheduled: int('Scheduled functions running at once on this server.'),
    healthReportsPerMinutePerUser: perMinute('Health reports from one person'),
    requestTimeoutMs: ms('Receiving one request, headers and body; event streams aren\'t affected (LIQUID_REQUEST_TIMEOUT_MS)'),
    maxConnections: int('A cap on open connections; 0 means none (LIQUID_MAX_CONNECTIONS).', { minimum: 0 }),
    runContextKb: int('The most page context one AI request may carry, in KB; larger requests get 413 context-too-large.', { minimum: 16 }),
    queuedMb: int('The page contexts of the requests waiting on this server, together, in MB; past it new requests get 503 overloaded.', { minimum: 1 }),
    guestQueued: int('Signed-out guests\' requests waiting per project on this server (0: no cap); past it guests get 429 too-many-guest-runs.', { minimum: 0 }),
    guestPerAddress: int('Signed-out guests\' requests in progress per project from one client address (as trustProxy reads it) on this server (0: no cap; raise it for offices behind one NAT address); past it 429 too-many-guest-runs.', { minimum: 0 }),
  },
  promote: {
    enabled: bool('Turn changes into branches and pull requests in your code.'), branchPrefix: str('Branch name prefix.'),
    maxTurns: int('Agent steps per promotion.'), push: bool('Push the branch (repository sources).'), pullRequest: bool('Open a pull request.'),
  },
  alerts: {
    webhook: str('A Slack, Teams, Discord, Google Chat or own endpoint; "env:NAME" (LIQUID_ALERT_WEBHOOK).'),
    events: { type: 'array', items: { enum: ALL_ALERT_EVENTS }, description: 'The events to send (default: all).' },
    secret: str('Signs each alert (X-Liquid-Signature); "env:NAME" / "file:/path".'),
  },
  policy: {
    ask: {
      who: { anyOf: [{ const: 'owners' }, ref('claimRule'), { type: 'array', items: ref('claimRule'), minItems: 1 }], description: 'Who may ask (owners always may): claim rules, or "owners" for owners only. An empty list is refused.' },
      routes: { ...ref('routes'), description: 'On which pages people may ask.' },
    },
    everyone: {
      approvals: int('How many other owners must approve a change (or a new version) before it reaches everyone (LIQUID_APPROVALS).', { integer: true, minimum: 0, maximum: 10 }),
      approvers: oneOf(['any', 'owners'], 'owners: only signed-in owners count as approvers (never admin tokens, never the person who asked).'),
      approveRollouts: bool('Widening who sees a change for everyone also needs approval.'),
      publishFrom: oneOf(['anywhere', 'dashboard', 'admin'], 'Where changes for everyone are published from: anywhere (default), dashboard (applying for everyone, approving, keeping/restoring/activating a version of a change for everyone and importing need the dashboard\'s own origin or an admin token) or admin (only with an admin token: an owner session never can): the strong controls for apps with user-written content (LIQUID_PUBLISH_FROM).'),
    },
    budgets: {
      type: 'array', description: 'Daily budgets by group: the first rule whose "when" matches sets the person\'s limit.',
      items: { type: 'object', required: ['perUserPerDayUsd'], additionalProperties: false, properties: { when: ref('claimRules'), perUserPerDayUsd: numeric('Dollars per person per day (0: nothing allowed).') } },
    },
  },
  brand: { name: str('What people see instead of "Liquid" (plain text, up to 60 characters) (LIQUID_BRAND_NAME).', { maxLength: 60 }), icon: str('An https:// or data:image/… icon (LIQUID_BRAND_ICON).') },
  dashboard: { frameAncestors: strs('Origins that may frame the dashboard (LIQUID_FRAME_ANCESTORS).'), signInUrl: str('Where a signed-out owner is sent to sign in (LIQUID_SIGNIN_URL).') },
  cors: { credentials: bool('Let Liquid\'s requests carry cookies, for apps behind a sign-in proxy (LIQUID_CORS_CREDENTIALS).') },
  context: {
    instructions: str('Text (or "file:…") the AI always reads: conventions, components, what to leave alone.'),
    files: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'A file, or files, the AI always reads, relative to source.root.' },
    rules: { type: 'array', description: 'Instructions for some people or pages.', items: { type: 'object', required: ['instructions'], additionalProperties: false, properties: { when: ref('claimRules'), routes: ref('routes'), instructions: str('What the AI should know.') } } },
    capability: str('A capability called as the person before each request, whose answer the AI reads.'),
  },
  privacy: {
    redact: { anyOf: [{ type: 'string' }, { type: 'array', items: { anyOf: [{ enum: ['emails', 'phones', 'cards', 'ssns', 'ibans', 'ips', 'tokens', '!tokens', 'all'] }, { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string' }, replace: { type: 'string' }, flags: { type: 'string' } } }] } }], description: 'What to blank out of everything the AI sees (LIQUID_REDACT); a comma-separated text works too.' },
    custom: { type: 'array', items: { type: 'object', required: ['pattern'], additionalProperties: false, properties: { pattern: str('A regular expression.'), replace: str('What to put instead.'), flags: str('Regular expression flags (default g).') } }, description: 'Your own patterns: [{ "pattern": "ACCT-\\\\d+", "replace": "[account]" }].' },
  },
  metrics: {
    token: str('A scrape token for /metrics (LIQUID_METRICS_TOKEN).'), public: bool('No token needed (LIQUID_METRICS_PUBLIC).'),
    port: int('Serve /metrics on a port of its own.', { integer: true, minimum: 0, maximum: 65535 }), from: cidrs('Client addresses allowed (IP addresses or CIDR ranges) (LIQUID_METRICS_FROM).'),
  },
  admin: {
    from: cidrs('Client addresses (IP addresses or CIDR ranges) every admin request must come from (LIQUID_ADMIN_FROM).'),
    rules: { type: 'array', description: 'Sign-in as admin (dashboard SSO): a person whose verified sign-in matches gets that role, e.g. { "claim": "groups", "includes": "liquid-admins", "role": "admin" }.', items: { ...DEFINITIONS.claimRule, description: undefined, properties: { ...DEFINITIONS.claimRule.properties, role: oneOf(['admin', 'deployer', 'auditor'], 'The role (default admin).'), projects: strs('Only these projects (default: all).') } } },
    origins: { type: 'array', items: { type: 'string', pattern: `^(\\*|${ORIGIN.source.replace(/^\^|\$$/g, '')})$` }, description: 'Pages (origins) allowed to call /v1/admin/* from a browser: "*", or scheme://host[:port] with no path. Default: the same as "origins". [] lets no page but the dashboard (LIQUID_ADMIN_ORIGINS, "none" for []). Top level only.' },
  },
  client: {
    minVersion: str('Retire older copies of the browser script: their requests get 426 and they reload (LIQUID_MIN_CLIENT_VERSION).'),
    signedCode: bool('true (default): a change\'s versions that aren\'t live are served only at their signed codeUrl; false serves every version at its plain /v1/code address (for browser copies older than 0.5).'),
  },
  owners: { from: cidrs('Addresses (IP addresses or CIDR ranges) owner sessions may use owner powers from (dashboard, approvals, changes for everyone); from anywhere else an owner\'s session works as a plain person\'s (LIQUID_OWNERS_FROM).') },
  ready: { strict: bool('Fail /ready while the database is unavailable too (by default /ready stays 200 and lists it under "degraded", so pages keep loading Liquid) (LIQUID_READY_STRICT=1).') },
};

const SECTION_HELP = {
  identity: 'Who people are: open (pages say) or signed (tokens prove it). See docs/identity.md.',
  ai: 'The AI provider, model, limits and daily budgets. See docs/ai-providers.md.',
  source: 'The app\'s code the AI may read.',
  runtime: 'Changes in the browser.',
  functions: 'Server functions. See docs/server-functions.md.',
  email: 'Email from server functions.',
  repair: 'Repairing changes an app update broke.',
  retention: 'How long records are kept.',
  limits: 'Per-server safety limits.',
  promote: 'Turning changes into code.',
  alerts: 'Owner alerts to a webhook.',
  policy: 'Governance: who may ask where, approvals, budgets by group. See docs/governance.md.',
  brand: 'White-labelling.',
  dashboard: 'Embedding the dashboard.',
  cors: 'Cross-origin requests.',
  context: 'What the AI reads.',
  privacy: 'Redaction of what the AI sees.',
  metrics: 'Prometheus metrics at /metrics.',
  admin: 'The admin plane.',
  client: 'The browser script.',
  owners: 'Where owner sessions may use owner powers.',
  ready: 'The readiness check (/ready).',
};

// Every numeric option (dotted path, as in OPTION_TREE): config.js reads a number written as text as that number, and
// checks the range given here: [{ path, integer, minimum, maximum }]. Options inside lists (capabilities[].timeoutMs,
// policy.budgets[].perUserPerDayUsd) are read with Number() where they are used.
export const NUMERIC_OPTIONS = (() => {
  const out = new Map();
  const isSchema = (v) => v && typeof v === 'object' && (v.type || v.anyOf || v.enum || v.$ref || v.const !== undefined);
  const visit = (v, p) => {
    if (!v || typeof v !== 'object') return;
    if (numericMeta.has(v)) { out.set(p, { path: p, ...numericMeta.get(v) }); return; }
    if (!isSchema(v)) { for (const [k, x] of Object.entries(v)) visit(x, p ? `${p}.${k}` : k); return; }
    for (const [k, x] of Object.entries(v.properties || {})) visit(x, `${p}.${k}`);
    for (const x of v.anyOf || []) if (x && x.properties) visit(x, p);
  };
  visit(LEAVES, '');
  return Array.from(out.values());
})();

// ---------- the schema ----------
const defaultAt = (p) => p.reduce((o, k) => (o && typeof o === 'object' && !Array.isArray(o) ? o[k] : undefined), DEFAULTS);
const withDefault = (schema, p) => {
  const v = defaultAt(p);
  return v === undefined || v === null || (typeof v === 'object' && !Array.isArray(v)) ? schema : { ...schema, default: v };
};
// One OPTION_TREE node with its types: [schema, missing paths].
function build(node, spec, p, missing) {
  const properties = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'projects' && v === OPTION_PROJECT) continue;
    const s = spec && spec[k];
    const here = [...p, k];
    if (v === true || v === OPTION_ANY) {
      if (!s || typeof s !== 'object' || (!s.type && !s.anyOf && !s.enum && !s.$ref && !s.const)) { missing.push(here.join('.')); continue; }
      properties[k] = withDefault(s, here);
    } else {
      // a section: its leaves are spec[k]; a ready-made schema for it (database) is taken as is. A section inside one
      // (ai.prices, policy.ask…) whose default isn't an object may also be null, as Liquid reads it.
      if (s && (s.type || s.anyOf)) { properties[k] = s; continue; }
      const section = build(v, s, here, missing);
      const d = defaultAt(here);
      properties[k] = p.length && !(d && typeof d === 'object') ? { anyOf: [section, { type: 'null' }] } : section;
    }
  }
  return { type: 'object', ...(p.length && SECTION_HELP[p[0]] && p.length === 1 ? { description: SECTION_HELP[p[0]] } : {}), properties, additionalProperties: false };
}

export function configSchema() {
  const missing = [];
  const top = build(OPTION_TREE, LEAVES, [], missing);
  if (missing.length) throw Object.assign(new Error(`config-schema.js has no type for ${missing.join(', ')}`), { missing });
  // sections are definitions, used by the top level and by each project
  const definitions = { ...DEFINITIONS };
  const sectioned = {};
  for (const [k, v] of Object.entries(top.properties)) {
    // a section that may be left out by default (alerts, policy, brand…) may also be null
    if (v.type === 'object' && v.properties && !v.additionalProperties && OPTION_TREE[k] !== true) { definitions[k] = v; sectioned[k] = DEFAULTS[k] == null ? { anyOf: [ref(k), { type: 'null' }] } : ref(k); } else sectioned[k] = v;
  }
  // admin.origins is server-wide: a project's admin section has no origins
  const { origins, ...projectAdminProps } = definitions.admin.properties; void origins;
  definitions.projectAdmin = { ...definitions.admin, properties: projectAdminProps };
  const projectProps = { ...sectioned, admin: { anyOf: [ref('projectAdmin'), { type: 'null' }] } };
  definitions.project = { type: 'object', description: 'A project\'s own settings: it takes every server-wide setting it doesn\'t override.', properties: projectProps, additionalProperties: false };
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Liquid configuration (liquid.config.json)',
    description: 'Every option Liquid reads. Generated from src/server/config-schema.js; see docs/configuration.md.',
    type: 'object',
    properties: { ...sectioned, projects: { type: 'object', description: 'Per-project overrides, keyed by project id.', additionalProperties: { anyOf: [ref('project'), { type: 'null' }] } } },
    additionalProperties: false,
    definitions,
  };
}

// ---------- TypeScript ----------
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const TS_NAMES = { claimRule: 'LiquidClaimRule', claimRules: 'LiquidClaimRules', routes: 'LiquidRoutes', project: 'LiquidProjectConfig', projectAdmin: 'LiquidProjectAdminConfig' };
const tsName = (def) => TS_NAMES[def] || `Liquid${pascal(def)}Config`;
const lit = (v) => (v === null ? 'null' : JSON.stringify(v));
const doc = (s, pad) => {
  const lines = [s.description, s.default !== undefined ? `@default ${JSON.stringify(s.default)}` : null].filter(Boolean);
  return lines.length ? `${pad}/** ${lines.join(' ').replace(/\*\//g, '*\\/')} */\n` : '';
};
function tsType(s, pad = '') {
  if (!s || s === true) return 'unknown';
  if (s.$ref) return tsName(s.$ref.split('/').pop());
  if (s.allOf) return [...s.allOf.map((x) => tsType(x, pad)), tsType({ ...s, allOf: undefined }, pad)].filter((x) => x !== 'unknown').join(' & ');
  if (s.const !== undefined) return lit(s.const);
  if (s.enum) return s.enum.map(lit).join(' | ');
  // (a number's text form is for liquid.config.json; in code it is a number)
  if (s.anyOf) return Array.from(new Set(s.anyOf.filter((x) => x.$comment !== NUMERIC_STRING).map((x) => tsType(x, pad)))).join(' | ');
  if (Array.isArray(s.type)) return s.type.map((t) => tsType({ ...s, type: t }, pad)).join(' | ');
  switch (s.type) {
    case 'string': return 'string';
    case 'number': case 'integer': return 'number';
    case 'boolean': return 'boolean';
    case 'null': return 'null';
    case 'array': { const t = tsType(s.items, pad); return /[|&\s]/.test(t) && !t.startsWith('{') ? `Array<${t}>` : `${t}[]`; }
    case 'object': {
      const props = Object.entries(s.properties || {});
      const extra = s.additionalProperties;
      if (!props.length) return extra && extra !== true ? `Record<string, ${tsType(extra, pad)}>` : 'Record<string, unknown>';
      const inner = `${pad}  `;
      const body = props.map(([k, v]) => `${doc(v, inner)}${inner}${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}${(s.required || []).includes(k) ? '' : '?'}: ${tsType(v, inner)};`);
      if (extra) body.push(`${inner}[key: string]: unknown;`);
      return `{\n${body.join('\n')}\n${pad}}`;
    }
    default: return 'unknown';
  }
}
export const TYPES_BEGIN = '// ---- LiquidConfig: generated by src/server/config-schema.js (node src/server/config-schema.js --write) ----';
export const TYPES_END = '// ---- end of generated LiquidConfig ----';
export function configTypes(schema = configSchema()) {
  const out = [TYPES_BEGIN];
  for (const [name, def] of Object.entries(schema.definitions)) {
    const t = tsType(def);
    out.push(`${doc(def, '')}export ${t.startsWith('{') ? `interface ${tsName(name)} ${t}` : `type ${tsName(name)} = ${t};`}`);
  }
  out.push(`${doc(schema, '')}export interface LiquidConfig ${tsType({ ...schema, description: undefined })}`);
  out.push(TYPES_END);
  return out.join('\n');
}

// ---------- the files ----------
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SCHEMA_FILE = path.join(ROOT, 'docs', 'liquid.config.schema.json');
export const TYPES_FILE = path.join(ROOT, 'types', 'server.d.ts');
export const schemaText = () => `${JSON.stringify(configSchema(), null, 2)}\n`;
// types/server.d.ts with the generated block replaced (the rest of the file is hand-written)
export function typesText(current = fs.readFileSync(TYPES_FILE, 'utf8')) {
  const a = current.indexOf(TYPES_BEGIN); const b = current.indexOf(TYPES_END);
  if (a < 0 || b < a) throw new Error(`${TYPES_FILE} has no generated block (${TYPES_BEGIN} … ${TYPES_END})`);
  return current.slice(0, a) + configTypes() + current.slice(b + TYPES_END.length);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write')) {
    fs.writeFileSync(SCHEMA_FILE, schemaText());
    fs.writeFileSync(TYPES_FILE, typesText());
    console.log(`wrote ${path.relative(ROOT, SCHEMA_FILE)} and ${path.relative(ROOT, TYPES_FILE)}`);
  } else process.stdout.write(schemaText());
}
