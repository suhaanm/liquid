// The HTTP API reference from one table: docs/openapi.json (OpenAPI 3.1) and the route reference in docs/api.md
// (between the "routes" markers). Edit the table when a route changes, then:
//
//   node scripts/api-docs.mjs --write     # rewrite both files
//   node scripts/api-docs.mjs             # exit 1 when either is out of date (the integrations test does this too)
//
// test/integrations.test.mjs checks that every route src/server/app.js registers is in the table.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- schema helpers ----------
const str = (description, extra = {}) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
const int = (description, extra = {}) => ({ type: 'integer', ...(description ? { description } : {}), ...extra });
const num = (description, extra = {}) => ({ type: 'number', ...(description ? { description } : {}), ...extra });
const bool = (description) => ({ type: 'boolean', ...(description ? { description } : {}) });
const ms = (description = 'epoch milliseconds') => ({ type: 'integer', description });
// nullable: a $ref (or a combination) as anyOf [it, null]; an enum gets null among its values too
const nul = (s) => {
  if (s.$ref || s.allOf || s.anyOf || s.oneOf || s.const !== undefined) return { anyOf: [s, { type: 'null' }] };
  const out = { ...s, type: [...new Set([].concat(s.type || 'object', 'null'))] };
  if (s.enum) out.enum = [...s.enum, null];
  return out;
};
const any = (description) => ({ ...(description ? { description } : {}) });
const arr = (items, description) => ({ type: 'array', items, ...(description ? { description } : {}) });
const obj = (properties, required, description) => ({ type: 'object', properties, ...(required && required.length ? { required } : {}), ...(description ? { description } : {}) });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const oneOf = (...xs) => ({ anyOf: xs }); // (alternatives may overlap: anyOf, never oneOf)
const enumOf = (values, description) => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
const OK = obj({ ok: { const: true } }, ['ok']);
// while servers on an older Liquid are up: what they ignore (never a refusal)
const WARNINGS = arr(str(), 'while servers on an older Liquid are up: what they ignore, e.g. "2 servers on 0.4.1 ignore approvals"');
const OLDER = arr(obj({ id: str(), host: str(), version: str() }), 'servers on an older Liquid that are up (a rolling deploy or a rollback in progress): they ignore newer controls');
const PUBLISH_GATE = '`publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app\'s page with an owner\'s session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token';

// ---------- shared shapes ----------
const schemas = {
  Error: obj({
    error: str('what went wrong, for people'),
    code: str('stable machine-readable code: a generic one (bad-request, unauthorized, forbidden, not-found, method-not-allowed, conflict, too-large, client-outdated, rate-limited, server-error, bad-gateway, unavailable, timeout; on any route that needs the database while it has trouble: database-unavailable, database-read-only, database-full, 503 with Retry-After) or a specific one listed with the route'),
    fields: arr(str(), 'admin-only-setting: the settings that need an admin'),
    url: str('publish-from-dashboard: the dashboard page to do it on'),
    messageKey: str('a key the widget translates (budget and AI errors)'),
    messageVars: obj({}, null, 'values for messageKey, e.g. { limitUsd }'),
    runId: str('run-active: the run already in progress'),
    current: any('stale-write: the stored value and version'),
    requestId: str('server errors (5xx): the X-Request-Id to quote in a bug report'),
  }, ['error', 'code']),
  ChangeVersion: obj({
    version: int(), css: str(), js: str('change code (an async function body run with ctx)'), routes: arr(str(), 'route patterns'),
    anchors: arr(obj({ selector: str(), description: str() })), checks: arr(obj({ type: str(), selector: str() })),
    server: arr(obj({ name: str(), description: str(), code: str(), schedule: str() }), 'server functions'), verified: bool(),
  }),
  Change: obj({
    id: str(), codeUrl: str('where the browser loads this version\'s code (a path; carries a signed `k` when the version is not live)'), title: str(), summary: str(), intent: str(), scope: enumOf(['user', 'global'], 'user: one person\'s; global: for everyone'),
    status: enumOf(['active', 'broken', 'repairing', 'needs-attention']), enabled: bool(), hidden: bool(), userId: str(), tenant: nul(str()),
    suggested: bool(), sourceChange: nul(str()), createdAt: ms(), updatedAt: ms(), lastUrl: nul(str()), version: nul(ref('ChangeVersion')),
  }),
  Audience: obj({ percent: num('0-100'), by: str(), tenants: arr(str()), rules: arr(obj({})), from: ms(), until: ms() }, null, 'who a change for everyone reaches (null: everyone it is for)'),
  Pending: obj({ approvalId: str(), version: int(), kind: enumOf(['global', 'version', 'audience']), requestedBy: str(), requestedAt: ms(), approvals: arr(str(), 'who approved so far (person ids, admin:<name>)'), approvalsNeeded: int(), audience: nul(ref('Audience')), tenant: nul(str()), applyFailed: nul(str('the error when approving applied nothing: approve again to retry')) }),
  AdminChange: { allOf: [ref('Change'), obj({ userName: nul(str()), versions: int('number of versions'), lastHealth: any(), repairAttempts: int(), lastOkAt: nul(ms()), audience: nul(ref('Audience')), pending: nul(ref('Pending')) })] },
  RunSummary: obj({ id: str(), kind: str('generate, repair, insights…'), status: str(), prompt: str(), error: nul(str()), costUsd: num(), turns: int(), model: nul(str()), startedAt: ms(), finishedAt: nul(ms()), changeId: nul(str()), changeTitle: nul(str()), userId: str(), userName: nul(str()) }),
  User: obj({ id: str(), project: str(), name: nul(str()), email: nul(str()), owner: bool(), anonymous: bool(), timezone: nul(str()), tenant: nul(str()), claims: nul(obj({}, null, 'the sign-in\'s claims, parsed')), firstSeen: ms(), lastSeen: ms(), changes: int() }),
  Request: obj({ id: str(), project: str(), userId: str(), userName: nul(str()), text: str(), url: nul(str()), runId: nul(str()), status: enumOf(['open', 'planned', 'done', 'declined', 'suggested']), createdAt: ms() }),
  AuditEntry: obj({ id: str(), at: ms(), action: str('e.g. change.global, project.paused, erase person'), target: nul(str()), by: str('admin:<name>, a person id, or liquid'), tenant: nul(str()), project: str('only with project=*'), requestId: nul(str()), ip: nul(str()), detail: nul(obj({})) }),
  HookDelivery: obj({ id: str('the delivery (X-Liquid-Delivery)'), hook: nul(str('the hook\'s id, or its URL\'s origin')), event: str(), status: enumOf(['pending', 'sending', 'sent', 'failed', 'dropped']), attempts: int(), error: nul(str()), createdAt: ms(), sentAt: nul(ms()), nextAt: nul(ms()), eventId: nul(str('the event (body id)')), seq: nul(int()) }),
  HookEvent: obj({
    id: str('evt_…: the event, the same on every retry and redelivery (de-duplicate by it)'), seq: int('the project\'s events, counted 1, 2, 3… across servers'), event: str(), at: ms(), project: str(), tenant: nul(str()),
    actor: nul(str('admin:<name>, a person id, liquid, or null')), change: nul(obj({ id: str(), title: str(), scope: str(), version: nul(int()) })), data: obj({}, null, 'per event: see the reference'), text: str('a sentence for chat tools'),
  }, ['id', 'seq', 'event', 'at', 'project', 'data', 'text']),
  Job: obj({ id: str(), kind: enumOf(['insights', 'check', 'tenant.erase', 'project.delete']), status: enumOf(['running', 'done', 'error']), result: any(), done: nul(int()), total: nul(int()), error: nul(str()), startedAt: ms(), finishedAt: nul(ms()) }),
  JobStarted: obj({ job: str(), jobId: str(), status: { const: 'running' } }),
  Promotion: obj({ id: str(), changeId: str(), branch: str(), status: enumOf(['running', 'ready', 'error']), summary: nul(str()), diffstat: nul(str()), error: nul(str()), prUrl: nul(str()), createdAt: ms(), finishedAt: nul(ms()) }),
  CheckReport: obj({ ok: bool(), checked: int(), broken: int(), results: arr(obj({ changeId: str(), title: str(), version: int(), userId: str(), url: str(), status: enumOf(['ok', 'warning', 'broken', 'crashed', 'error', 'skipped']), reason: str(), missing: arr(obj({ selector: str() })), failedChecks: arr(obj({})), errors: arr(obj({ message: str() })), repairRun: str() })) }),
  ExportFile: obj({ liquid: str('version'), project: str(), origin: str(), exportedAt: ms(), exportedAtIso: str(), changes: arr(obj({ id: str(), title: str(), summary: str(), intent: str(), tenant: nul(str()), enabled: bool(), audience: nul(ref('Audience')), version: ref('ChangeVersion') })) }),
};

// ---------- who may call a route ----------
// none · session (a person's session from POST /v1/session) · admin: { roles: 'A' | 'AD' | 'ADAu', owners: true | 'whole' | false }
const ROLE = { A: ['admin'], AD: ['admin', 'deployer'], ADAu: ['admin', 'deployer', 'auditor'] };
const admin = (roles, owners = true, extra = {}) => ({ kind: 'admin', roles: ROLE[roles], owners, ...extra });
const SESSION = { kind: 'session' };
const NONE = { kind: 'none' };
const authText = (a) => {
  if (a.kind === 'none') return 'no sign-in';
  if (a.kind === 'session') return a.text || 'a person\'s session (`Authorization: Bearer <session>` from `POST /v1/session`)';
  const roles = `an admin token or admin sign-in with the role ${a.roles.map((r) => `\`${r}\``).join(', ')}`;
  const owners = a.owners === true ? '; an owner of the project (owners limited to a tenant: their tenant\'s data)'
    : a.owners === 'whole' ? '; an owner who is not limited to one tenant' : '; not owners';
  return `${roles}${owners}${a.allowAll ? '; `project=*` for every project (a token or role that reaches every project)' : ''}${a.text ? `; ${a.text}` : ''}`;
};

const CURSOR = '`bad-request`: an unknown `after` cursor';
// what any route that touches the database answers while it has trouble (a failover, a full disk): the browser retries
const DB_503 = 'database-unavailable, database-read-only or database-full: Liquid\'s database has trouble right now (Retry-After: 5)';
const RETRY_AFTER = { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } };

// ---------- common parameters ----------
const P = {
  project: ['query', 'project', str('the project (default: the token\'s or session\'s)')],
  limit: (def, max = 1000) => ['query', 'limit', int(`page size, 1-${max} (default ${def})`, { minimum: 1, maximum: max, default: def })],
  after: ['query', 'after', str('the nextAfter of the previous page')],
  userId: ['query', 'userId', str('only this person\'s')],
};

// ---------- the routes ----------
// [method, path, { tag, summary, auth, params, body, ok: [status, schema], errors: { status: text }, notes }]
const routes = [
  // Health and assets
  ['get', '/health', { noDb: true, tag: 'Health and assets', summary: 'The process answers', auth: NONE, ok: [200, obj({ ok: { const: true }, version: str() })], notes: 'Public: any origin.' }],
  ['get', '/ready', { noDb: true, tag: 'Health and assets', summary: 'Ready for traffic: started (the database answered once) and not shutting down', auth: NONE, ok: [200, obj({ ok: { const: true }, ready: { const: true }, degraded: arr(enumOf(['database unavailable', 'database is read-only', 'disk full']), 'database trouble now: the server stays ready (pages keep Liquid and their cached changes); absent when all is well') })], errors: { 503: '`{ ok: false, ready: false, reason }` (no `code`), reason `starting` or `shutting down`; with `LIQUID_READY_STRICT=1` also on database trouble (reason `database unavailable`, `database is read-only`, `disk full`)' }, notes: 'For load balancers and Kubernetes readiness probes. `Cache-Control: no-store`.' }],
  ['get', '/metrics', { noDb: true, tag: 'Health and assets', summary: 'Prometheus metrics', auth: { kind: 'session', text: 'none with `metrics.public`; otherwise an admin token or `LIQUID_METRICS_TOKEN` as a Bearer token, from an address in `metrics.from` when set' }, ok: [200, str('Prometheus text format', { contentMediaType: 'text/plain' })], errors: { 401: '`unauthorized`', 403: '`forbidden` (address)', 429: '`rate-limited` (failed sign-ins)' }, notes: 'Also on its own port with `metrics.port`.', dispatcher: true }],
  ['get', '/liquid.js', { noDb: true, tag: 'Health and assets', summary: 'The script tag\'s file (also liquid.min.js, liquid.mjs and their .map files)', auth: NONE, params: [['query', 'v', str('a version: when it is this server\'s, the file is cached for a year (immutable); any other value revalidates')]], ok: [200, str('JavaScript', { contentMediaType: 'text/javascript' })], errors: { 404: 'not built (plain text)' }, notes: 'Any origin (`Access-Control-Allow-Origin: *`); `X-Liquid-Version` says which version it is.', dispatcher: true }],
  ['get', '/liquid.js.json', { noDb: true, tag: 'Health and assets', summary: 'The Subresource Integrity hash of this server\'s liquid.js', auth: NONE, ok: [200, obj({ version: str(), integrity: str('sha384-…'), url: str('a path, /liquid.js?v=<version> under the basePath: put the server\'s origin in front') })], errors: { 404: '`not-found`: not built' }, notes: 'For `<script src="…/liquid.js?v=<version>" integrity="sha384-…" crossorigin="anonymous">`: see [Deploying](deploying.md#subresource-integrity-sri).', dispatcher: true }],
  ['get', '/fonts/{name}', { noDb: true, tag: 'Health and assets', summary: 'The widget\'s fonts (geist.woff2, geist-mono.woff2)', auth: NONE, params: [['path', 'name', str()]], ok: [200, str('font/woff2', { contentMediaType: 'font/woff2' })], errors: { 404: 'unknown font (plain text)' }, dispatcher: true }],
  ['get', '/dashboard', { noDb: true, tag: 'Health and assets', summary: 'The owner dashboard (a single-page app; `/` redirects here)', auth: NONE, ok: [200, str('HTML', { contentMediaType: 'text/html' })], notes: 'The page signs in itself (admin token or owner sign-in).', dispatcher: true }],
  ['get', '/v1/code/{id}/{version}.mjs', { tag: 'Health and assets', summary: 'A change version\'s code as an ES module (pages whose Content-Security-Policy allows the Liquid server as a script source)', auth: NONE, params: [['path', 'id', str()], ['path', 'version', int()], ['query', 'k', str('a signature (from the change\'s `codeUrl`, valid for an hour): needed for a version that is not live, unless `client.signedCode` is false')]], ok: [200, str('JavaScript module', { contentMediaType: 'text/javascript' })], errors: { 404: '`not-found`: no such version, or a version that is not live without a valid `k`' }, notes: 'Immutable; any origin. Use the `codeUrl` the server gives with each change.' }],

  // Session
  ['post', '/v1/session', {
    tag: 'Session', summary: 'Sign a person in: exchange your sign-in (a user token, or a user in open mode) for a Liquid session', auth: NONE,
    body: obj({ project: str('default: the server\'s project'), token: str('your sign-in provider\'s user token (signed identity)'), user: obj({ id: str(), name: str(), email: str(), tenant: str(), anonymous: bool() }, null, 'open identity, or a guest ({ anonymous: true, id }) when identity.anonymous is on'), timezone: str(), url: str('the page (policy.ask.routes)') }),
    ok: [200, obj({ session: str('send as Authorization: Bearer <session>'), expiresIn: int('seconds (identity.sessionHours, 12 h; 1 h with an admin role)'), user: obj({ id: str(), name: nul(str()), email: nul(str()) }), owner: bool(), admin: nul(enumOf(['admin', 'deployer', 'auditor'])), tenant: nul(str()), paused: nul(enumOf(['everyone', 'all'])), features: obj({ serverFunctions: bool(), promote: bool(), repair: bool(), dashboard: bool(), ask: bool(), askRoutes: arr(str()), approvals: int() }), brand: nul(obj({ name: str(), icon: str() })), snapshotChars: int() })],
    errors: { 400: '`bad-request`: `user.id is required` (open identity), no token verifier configured', 401: '`unauthorized`: token rejected, signed identity without a token', 403: '`origin-not-allowed`: the page\'s origin is in no `origins`; `forbidden`: another project allows it, this one doesn\'t', 404: '`not-found`: unknown project (`allowAnyProject` off)', 429: '`rate-limited`: sign-ins per address or per person' },
    notes: 'Identity modes are described in [Identity](identity.md). Server-side callers send no `Origin`.',
  }],

  // Changes (a person's view)
  ['get', '/v1/changes', { tag: 'Changes', summary: 'The changes this person sees on this project: their own and those for everyone that reach them', auth: SESSION, params: [['query', 'after', ms('a push\'s stamp: re-read a cached list older than it')], ['query', 'change', str('the change a push was about')], ['query', 'since', str('the `stamp` of a list you have: only what changed since (delta form)')]], ok: [200, obj({ changes: arr(ref('Change')), paused: nul(enumOf(['everyone', 'all'])), stamp: str('opaque: send it back as ?since='), ids: arr(str(), 'delta form only: every id of the list, in order'), delta: bool('true in the delta form') })], notes: 'ETag / If-None-Match (304). While paused `all` the list is empty. With `since`: `changes` holds the entries updated since (and those updated within 5 s before it, the pushed `change`, and anything updated at or after `after`), `ids` the whole list; keep your entries that are in `ids`, take the new ones, drop the rest; an id you have no entry for means fetching without `since`. A `since` from before the person hid or showed a change gets the whole list (no `delta`).' }],
  ['patch', '/v1/changes/{id}', { tag: 'Changes', summary: 'Hide, switch off or rename a change', auth: { kind: 'session', text: 'a session; `hidden` only needs to see the change, anything else needs to own it (an owner for a change for everyone)' }, params: [['path', 'id', str()]], body: obj({ hidden: bool(), enabled: bool(), title: str('1-80 characters') }), ok: [200, oneOf(OK, obj({ ok: { const: true }, unchanged: { const: true } }))], errors: { 400: '`bad-request`: not an object, an unknown field, a wrong type', 403: `\`forbidden\`: a change for everyone, not an owner; ${PUBLISH_GATE} (switching a change for everyone back on)`, 404: '`not-found`', 429: '`rate-limited`' }, notes: 'Nothing changed: `{ ok: true, unchanged: true }`, no audit entry or hook. A change for everyone: audit `change.update`, hook `change.updated`.' }],
  ['delete', '/v1/changes/{id}', { tag: 'Changes', summary: 'Delete a change', auth: SESSION, params: [['path', 'id', str()]], ok: [200, OK], errors: { 403: '`forbidden`', 404: '`not-found`' }, notes: 'Hook `change.deleted`.' }],
  ['get', '/v1/changes/{id}/versions', { tag: 'Changes', summary: 'A change\'s versions, newest first', auth: SESSION, params: [['path', 'id', str()]], ok: [200, obj({ versions: arr(obj({ version: int(), reason: str(), verified: bool(), summary: str(), createdAt: ms() })) })], errors: { 404: '`not-found`' } }],
  ['post', '/v1/changes/{id}/restore', { tag: 'Changes', summary: 'Go back to an earlier version', auth: SESSION, params: [['path', 'id', str()]], body: obj({ version: int() }, ['version']), ok: [200, oneOf(OK, obj({ ok: { const: true }, pending: { const: true }, approvalsNeeded: int(), approvalId: str(), warnings: WARNINGS }))], errors: { 403: `\`forbidden\`; ${PUBLISH_GATE}`, 404: '`not-found`: no such change or version', 409: '`approval-applying`: an approved request for it is still being applied' }, notes: 'A change for everyone goes through approvals when they are required.' }],
  ['post', '/v1/changes/{id}/keep', { tag: 'Changes', summary: 'Keep a proposed version (the widget\'s Keep)', auth: SESSION, params: [['path', 'id', str()]], body: obj({ version: int(), runId: str(), layout: enumOf(['phone', 'tablet', 'desktop']) }, ['version']), ok: [200, obj({ ok: { const: true }, change: ref('Change'), pending: bool(), approvalsNeeded: int(), approvalId: str(), warnings: WARNINGS })], errors: { 403: `\`forbidden\`; ${PUBLISH_GATE} (a new version of a change for everyone)`, 404: '`not-found` (also a `runId` of another person\'s run)', 409: '`approval-applying`; `proposal-mismatch`: the `runId`\'s proposal is another change or version' }, notes: 'Hook `change.kept`.' }],
  ['post', '/v1/changes/{id}/discard', { tag: 'Changes', summary: 'Discard a proposed version (Undo)', auth: SESSION, params: [['path', 'id', str()]], body: obj({ version: int(), runId: str() }), ok: [200, OK], errors: { 403: '`forbidden`' }, notes: 'Idempotent; a change that is already gone is not an error.' }],
  ['post', '/v1/changes/{id}/suggest', { tag: 'Changes', summary: 'Suggest a personal change for everyone', auth: SESSION, params: [['path', 'id', str()]], body: obj({ note: str('up to 500 characters') }), ok: [200, OK], errors: { 404: '`not-found`', 429: '`rate-limited`' }, notes: 'Adds a request (status `suggested`), alert `suggestion`, hook `change.suggested`.' }],
  ['post', '/v1/changes/{id}/health', { tag: 'Changes', summary: 'Report how a change fits the page (the browser does this by itself)', auth: SESSION, params: [['path', 'id', str()]], body: obj({ status: enumOf(['ok', 'broken', 'crashed']), version: int(), url: str(), route: str(), missing: arr(obj({ selector: str() })), failedChecks: arr(obj({})), errors: arr(obj({ message: str(), stack: str() })), environment: arr(obj({}), 'problems of the page itself (Trusted Types, CSP, storage): informational'), snapshot: str() }), ok: [200, obj({ ok: { const: true }, stale: bool(), held: bool(), repairing: bool(), outdated: bool(), variant: str() })], errors: { 404: '`not-found`', 413: '`too-large`', 429: '`rate-limited`', 503: '`overloaded`: a report with a snapshot while the server is near its memory limit (Retry-After)' }, notes: 'May start a repair (a paid AI request) and hook `change.broken`.' }],
  ['post', '/v1/health', { tag: 'Changes', summary: 'Several health reports at once', auth: SESSION, body: obj({ reports: arr(obj({ id: str() }), 'up to 50, each as /v1/changes/{id}/health with an id') }, ['reports']), ok: [200, obj({ ok: { const: true }, results: arr(obj({})) })], errors: { 413: '`too-large`', 429: '`rate-limited`', 503: '`overloaded` (reports with snapshots, near the memory limit; Retry-After)' } }],

  // Runs
  ['post', '/v1/runs', {
    tag: 'Runs', summary: 'Ask for a change (starts an AI request)', auth: SESSION,
    body: obj({ prompt: str('1-4000 characters'), requestId: str('16-64 of A-Z a-z 0-9 _ -: the same id returns the same run (retries)'), changeId: str('refine this change'), context: obj({ url: str() }, null, 'what the page looks like (the browser fills it in)') }, ['prompt']),
    ok: [200, obj({ runId: str(), existing: bool('the requestId was seen before') })],
    errors: { 400: '`bad-request`, `bad-request-id`', 403: '`policy-ask`: this person may not ask (here)', 409: '`run-active` (with `runId`): one is already running', 413: '`context-too-large`: the page context is over `limits.runContextKb` (512 KB); `too-large`: the body', 429: '`budget-person`, `budget-owner`, `budget-guests`, `budget-tenant`, `budget-app`, `budget-server` (Retry-After), `too-many-guest-runs` (guests\' queue per project or per address), `rate-limited`', 503: '`ai-not-set-up`, `ai-unavailable` (the provider\'s breaker is open and no fallback; Retry-After), `overloaded` (memory or queued bytes; Retry-After), `paused`, `unavailable` (restarting or busy; Retry-After)' },
    notes: 'Follow it with `GET /v1/runs/{id}/events` (or `/poll`).',
  }],
  ['get', '/v1/runs', { tag: 'Runs', summary: 'This person\'s requests in progress or just finished', auth: SESSION, ok: [200, obj({ runs: arr(obj({ id: str(), prompt: str(), status: str(), changeId: nul(str()) })) })] }],
  ['get', '/v1/runs/{id}/events', { tag: 'Runs', summary: 'A run\'s progress as server-sent events', auth: SESSION, params: [['path', 'id', str()], ['query', 'after', int('the last event id seen (or Last-Event-ID)')]], ok: [200, str('text/event-stream: status, step, proposal, question, reply-ack, answer, cannot, done, error, cancelled, end, ping', { contentMediaType: 'text/event-stream' })], errors: { 404: '`not-found`' } }],
  ['get', '/v1/runs/{id}/poll', { tag: 'Runs', summary: 'The same events by polling (networks that hold streams back)', auth: SESSION, params: [['path', 'id', str()], ['query', 'after', int()]], ok: [200, obj({ events: arr(obj({ id: int(), type: str(), data: any(), at: ms() })), status: str(), done: bool() })], errors: { 404: '`not-found`' } }],
  ['post', '/v1/runs/{id}/verify', { tag: 'Runs', summary: 'The browser\'s test of a proposal', auth: SESSION, params: [['path', 'id', str()]], body: obj({ proposalId: str(), report: obj({ ok: bool() }) }), ok: [200, obj({ ok: bool(), duplicate: bool() })], errors: { 404: '`not-found`' } }],
  ['post', '/v1/runs/{id}/reply', { tag: 'Runs', summary: 'Answer the agent\'s question', auth: SESSION, params: [['path', 'id', str()]], body: obj({ text: str() }, ['text']), ok: [200, OK], errors: { 404: '`not-found`', 409: '`conflict`: not waiting for an answer' } }],
  ['post', '/v1/runs/{id}/cancel', { tag: 'Runs', summary: 'Stop a run', auth: SESSION, params: [['path', 'id', str()]], ok: [200, obj({ ok: bool() })], errors: { 404: '`not-found`' } }],

  // Store
  ['get', '/v1/store', { tag: 'Per-person store', summary: 'Several changes\' stores at once', auth: SESSION, params: [['query', 'changes', str('comma-separated change ids (1-200)')]], ok: [200, obj({ stores: obj({}, null, 'change id: { entries, versions }') })], errors: { 400: '`bad-request`' }, notes: 'Every id asked for is in `stores` (an empty store is `{ entries: {} }`); each is what `GET /v1/store/{changeId}` answers.' }],
  ['get', '/v1/store/{changeId}', { tag: 'Per-person store', summary: 'What a change stored for this person', auth: SESSION, params: [['path', 'changeId', str()]], ok: [200, obj({ entries: obj({}, null, 'key: value'), versions: obj({}, null, 'key: version') })] }],
  ['put', '/v1/store/{changeId}/{key}', { tag: 'Per-person store', summary: 'Store a value (100 KB, 2000 keys per change)', auth: SESSION, params: [['path', 'changeId', str()], ['path', 'key', str('up to 200 characters')]], body: obj({ value: any('any JSON'), baseVersion: int('write only if the stored version is still this one') }), ok: [200, obj({ ok: { const: true }, version: int() })], errors: { 409: '`stale-write` (with `current`)', 413: '`too-large`', 429: '`rate-limited`' } }],
  ['delete', '/v1/store/{changeId}/{key}', { tag: 'Per-person store', summary: 'Remove a value', auth: SESSION, params: [['path', 'changeId', str()], ['path', 'key', str()], ['query', 'baseVersion', int()]], ok: [200, obj({ ok: { const: true }, version: nul(int()) })], errors: { 409: '`stale-write`' } }],

  // Functions and data
  ['post', '/v1/fn/{changeId}/{name}', { tag: 'Server functions and data', summary: 'Call a change\'s server function', auth: SESSION, params: [['path', 'changeId', str()], ['path', 'name', str()]], body: obj({ input: any(), version: int('a version other than the live one runs as a preview') }), ok: [200, obj({ result: any() })], errors: { 403: '`forbidden`: functions off', 404: '`not-found`', 429: '`rate-limited`', 500: '`server-error`: the function failed', 503: '`paused`, `unavailable` (busy)' } }],
  ['get', '/v1/data', { tag: 'Server functions and data', summary: 'The data connectors this person may use', auth: SESSION, ok: [200, obj({ mode: str(), connectors: arr(obj({ name: str(), type: str(), description: str(), readOnly: bool(), sql: bool(), tables: int() })) })], errors: { 503: '`paused`' } }],
  ['post', '/v1/data/{name}', { tag: 'Server functions and data', summary: 'Query a data connector (tables, describe, select, sql, insert, update, delete)', auth: SESSION, params: [['path', 'name', str()]], body: obj({ kind: enumOf(['tables', 'describe', 'select', 'sql', 'insert', 'update', 'delete']), table: str(), columns: arr(str()), where: any(), orderBy: any(), limit: int(), offset: int(), sql: str(), params: arr(any()), rows: arr(obj({})), patch: obj({}), changeId: str(), preview: bool('a dry run') }), ok: [200, obj({ table: str(), tables: any(), rows: arr(obj({})), count: int(), truncated: bool(), dryRun: bool() })], errors: { 400: '`bad-request`', 403: '`forbidden`: table not available, read only', 404: '`not-found`: no such connector', 429: '`rate-limited`', 503: '`paused`' }, notes: 'Every call but `tables` is in the data log.' }],

  // Notifications and requests
  ['get', '/v1/notifications', { tag: 'Notifications and requests', summary: 'This person\'s notifications (newest 100)', auth: SESSION, ok: [200, obj({ notifications: arr(obj({ id: str(), title: str(), body: str(), source: str(), changeId: nul(str()), read: bool(), createdAt: ms() })) })] }],
  ['post', '/v1/notifications/{id}/read', { tag: 'Notifications and requests', summary: 'Mark a notification read', auth: SESSION, params: [['path', 'id', str()]], ok: [200, OK] }],
  ['post', '/v1/requests', { tag: 'Notifications and requests', summary: 'Send a request to the app\'s developers', auth: SESSION, body: obj({ text: str('up to 4000 characters'), url: str(), runId: str() }, ['text']), ok: [200, obj({ ok: { const: true }, id: str() })], errors: { 400: '`bad-request`: empty', 429: '`rate-limited`' }, notes: 'Alert `request`, hook `request.created`.' }],
  ['get', '/v1/stream', { tag: 'Notifications and requests', summary: 'Live updates for this person (server-sent events)', auth: SESSION, ok: [200, str('text/event-stream: changes, notification, store, verify, reconnect, ping', { contentMediaType: 'text/event-stream' })], notes: 'On `changes`, re-read `GET /v1/changes?after=<stamp>&change=<id>`.' }],

  // Admin: projects and status
  ['get', '/v1/admin/projects', { tag: 'Admin: projects and status', summary: 'The projects this credential reaches', auth: admin('ADAu'), params: [P.limit(1000), P.after], ok: [200, obj({ default: str(), role: str(), scoped: bool(), limited: bool('the credential reaches some projects only (no every-project views)'), projects: arr(obj({ id: str(), changes: int(), active: int(), users: int() })), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],
  ['get', '/v1/admin/overview', { tag: 'Admin: projects and status', summary: 'The dashboard\'s home: counts, spend, recent requests', auth: admin('ADAu'), params: [P.project], ok: [200, obj({ project: str(), tenant: nul(str()), provider: str(), model: nul(str()), aiProblem: nul(str()), paused: nul(str()), budgets: obj({}), users: int(), activeUsers: int(), changes: int(), byStatus: obj({}), global: int(), runsToday: int(), runsWeek: int(), keptWeek: int(), costWeek: num(), repairsWeek: int(), repairedWeek: int(), openRequests: int(), daily: arr(obj({ d: int('the day'), runs: int(), kept: int() })), recent: arr(obj({ id: str(), kind: str(), status: str(), prompt: str(), startedAt: ms(), costUsd: num(), userId: str(), userName: nul(str()), changeTitle: nul(str()) })), schedules: int(), brand: nul(obj({})), olderServers: OLDER, environment: nul(obj({ at: ms(), items: arr(obj({})), changeId: str(), url: nul(str()) }, null, 'the latest problem pages reported with their own setup (Trusted Types, CSP, storage), last 7 days')) })] }],
  ['get', '/v1/admin/status', { tag: 'Admin: projects and status', summary: 'Servers, storage, version', auth: admin('ADAu'), params: [P.project], ok: [200, obj({ version: str(), project: str(), storage: str(), servers: arr(obj({ id: str(), host: str(), pid: int(), version: str(), startedAt: ms(), seenAt: ms() })), thisServer: str(), instantMessages: nul(bool()), schedules: int(), scheduledTotal: int(), provider: str(), model: nul(str()), paused: nul(str()), basePath: nul(str()), publicUrl: nul(str()), olderServers: OLDER })] }],
  ['get', '/v1/admin/config', { tag: 'Admin: projects and status', summary: 'The effective configuration, without secrets', auth: admin('AD'), params: [P.project], ok: [200, obj({ project: str(), tenant: nul(str()), port: int(), publicUrl: nul(str()), basePath: nul(str()), storage: str(), provider: str(), aiProblem: nul(str()), ai: obj({}), identity: obj({}), functions: obj({}), policy: obj({}), hooks: arr(obj({})), origins: arr(str()), retention: obj({}), data: obj({}) })] }],

  // Admin: changes
  ['get', '/v1/admin/changes', { tag: 'Admin: changes', summary: 'Every change of the project, newest update first', auth: admin('ADAu'), params: [P.project, ['query', 'scope', enumOf(['user', 'global'])], P.userId, ['query', 'status', str()], ['query', 'updatedSince', ms()], ['query', 'order', enumOf(['id'], 'id: by id, for a complete walk (updatedAt moves while you page)')], P.limit(1000), P.after], ok: [200, obj({ changes: arr(ref('AdminChange')), nextAfter: nul(str()) })], errors: { 400: '`bad-request`: scope, updatedSince, or an unknown `after` cursor' } }],
  ['get', '/v1/admin/changes/{id}', { tag: 'Admin: changes', summary: 'One change with its versions, health, runs, function runs, schedules and promotions', auth: admin('ADAu'), params: [['path', 'id', str()], P.project], ok: [200, obj({ change: ref('AdminChange'), versions: arr(ref('ChangeVersion')), health: arr(obj({ id: int(), changeId: str(), version: int(), userId: str(), status: str(), details: any(), url: nul(str()), at: ms() })), runs: arr(ref('RunSummary')), fnRuns: arr(obj({})), schedules: arr(obj({})), storeKeys: int(), promotions: arr(obj({ id: str(), branch: str(), status: str(), summary: str(), diffstat: str(), error: nul(str()), prUrl: nul(str()), createdAt: ms() })), globalCopies: arr(obj({ id: str(), title: str() })) })], errors: { 404: '`not-found`' } }],
  ['patch', '/v1/admin/changes/{id}', { tag: 'Admin: changes', summary: 'Switch a change on or off, rename it, set its status or its rollout audience', auth: admin('A'), params: [['path', 'id', str()], P.project], body: obj({ enabled: bool(), title: str('1-80 characters'), status: enumOf(['active', 'broken', 'needs-attention']), audience: nul(ref('Audience')) }), ok: [200, obj({ ok: { const: true }, unchanged: bool(), audience: nul(ref('Audience')), pending: bool(), approvalsNeeded: int(), approvalId: str(), warnings: WARNINGS })], errors: { 400: '`bad-request`: unknown field, wrong type, audience on a personal change', 404: '`not-found`', 409: '`approval-applying`' }, notes: 'Nothing changed: `{ ok: true, unchanged: true }`, no audit entry or hook. Otherwise audit `change.update`, hook `change.updated`; an audience change: `change.rollout`, through approvals with `approveRollouts`.' }],
  ['delete', '/v1/admin/changes/{id}', { tag: 'Admin: changes', summary: 'Delete a change', auth: admin('A'), params: [['path', 'id', str()], P.project], ok: [200, OK], errors: { 404: '`not-found`' }, notes: 'Audit `change.delete`, hook `change.deleted`.' }],
  ['post', '/v1/admin/changes/{id}/global', { tag: 'Admin: changes', summary: 'Apply a person\'s change for everyone (a copy)', auth: admin('A'), params: [['path', 'id', str()], P.project], body: obj({ tenant: str('only this tenant'), audience: ref('Audience') }), ok: [200, obj({ ok: { const: true }, change: ref('Change'), existing: bool('a copy already exists (idempotent)'), pending: bool(), approvalsNeeded: int(), approvalId: str(), warnings: WARNINGS })], errors: { 400: '`bad-request`', 403: `\`forbidden\`: another tenant; ${PUBLISH_GATE}`, 404: '`not-found`', 409: '`approval-applying`' }, notes: 'Hook `change.global` (or `change.approval_requested`).' }],
  ['post', '/v1/admin/changes/{id}/activate', { tag: 'Admin: changes', summary: 'Make a version the live one', auth: admin('A'), params: [['path', 'id', str()], P.project], body: obj({ version: int() }, ['version']), ok: [200, obj({ ok: { const: true }, pending: bool(), approvalsNeeded: int(), approvalId: str(), warnings: WARNINGS })], errors: { 403: PUBLISH_GATE, 404: '`not-found`: change or version', 409: '`approval-applying`' }, notes: 'Hook `change.updated`.' }],
  ['post', '/v1/admin/changes/{id}/repair', { tag: 'Admin: changes', summary: 'Start a repair now', auth: admin('A'), params: [['path', 'id', str()], P.project], ok: [200, obj({ ok: { const: true }, runId: str(), trusted: bool() })], errors: { 400: '`bad-request`: no page snapshot yet', 403: `${PUBLISH_GATE} (a change for everyone)`, 404: '`not-found`' } }],
  ['post', '/v1/admin/changes/{id}/promote', { tag: 'Admin: changes', summary: 'Turn a change into code on a git branch', auth: admin('AD'), params: [['path', 'id', str()], P.project], ok: [200, obj({ id: str('the promotion'), branch: str() })], errors: { 400: '`bad-request`: not kept, no source.root', 403: '`forbidden`: promote is off', 404: '`not-found`' } }],

  // Admin: approvals
  ['get', '/v1/admin/approvals', { tag: 'Admin: approvals', summary: 'Changes waiting for approval', auth: admin('ADAu'), params: [P.project, P.limit(1000), P.after], ok: [200, obj({ approvals: arr({ allOf: [ref('Pending'), obj({ changeId: str(), title: str(), scope: str(), code: any('the code to approve'), current: any('the live code'), currentAudience: nul(ref('Audience')) })] }), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],
  ['post', '/v1/admin/changes/{id}/approve', { tag: 'Admin: approvals', summary: 'Approve a request (applied once enough owners approved)', auth: admin('A', true, { text: 'with `policy.everyone.approvers: "owners"` only signed-in owners; never the person who asked' }), params: [['path', 'id', str()], P.project], body: obj({ approvalId: str(), version: int() }), ok: [200, obj({ ok: { const: true }, already: bool('this approver had approved it already'), applied: bool(), approvals: arr(str(), 'who approved so far'), approvalsNeeded: int(), warnings: WARNINGS })], errors: { 400: '`bad-request`: say which request', 403: `\`forbidden\`: your own request, beyond your tenant, owners-only; ${PUBLISH_GATE}`, 404: '`not-found`: nothing waiting', 409: '`approval-decided`: already decided; `approval-changed`: the request was replaced; `apply-failed`: approved but not applied (the request waits again: approve again to retry)' }, notes: 'Idempotent. Hook `change.approved`; applying emits `change.global`, `change.updated` or `change.rollout`.' }],
  ['post', '/v1/admin/changes/{id}/reject', { tag: 'Admin: approvals', summary: 'Reject a request', auth: admin('A'), params: [['path', 'id', str()], P.project], body: obj({ approvalId: str(), version: int(), reason: str('up to 1000 characters') }), ok: [200, obj({ ok: { const: true }, already: bool() })], errors: { 400: '`bad-request`', 403: '`forbidden`', 404: '`not-found`', 409: '`approval-decided`, `approval-changed`' }, notes: 'Idempotent. Hook `change.rejected`.' }],

  // Admin: pause
  ['get', '/v1/admin/pause', { tag: 'Admin: pause', summary: 'Whether the project is paused', auth: admin('AD', true, { allowAll: true }), params: [['query', 'project', str('a project, or * for the pause on every project')]], ok: [200, obj({ project: str(), paused: nul(enumOf(['everyone', 'all'])), state: nul(obj({ scope: str(), reason: str(), at: ms(), by: str() })), fromEnvironment: bool('LIQUID_PAUSED') })] }],
  ['post', '/v1/admin/pause', { tag: 'Admin: pause', summary: 'Pause: turn changes off in every browser at once', auth: admin('A', false, { allowAll: true }), params: [['query', 'project', str('a project, or * for every project')]], body: obj({ scope: enumOf(['everyone', 'all'], 'everyone (default): changes for everyone; all: every change, and new requests are refused (503 paused)'), reason: str('up to 500 characters') }), ok: [200, obj({ ok: { const: true }, project: str(), paused: str(), state: obj({}), warnings: WARNINGS })], errors: { 400: '`bad-request`: scope' }, notes: 'Audit and hook `project.paused`. Never refused while older servers are up (they ignore it: `warnings`).' }],
  ['delete', '/v1/admin/pause', { tag: 'Admin: pause', summary: 'Resume', auth: admin('A', false, { allowAll: true }), params: [['query', 'project', str('a project, or *')]], ok: [200, obj({ ok: { const: true }, project: str(), paused: nul(str('still paused by a pause on every project')), note: str('LIQUID_PAUSED still applies') })], notes: 'Check `paused` and `note`: a pause on `*` is lifted only with `project=*`, and `LIQUID_PAUSED` only by removing it. Hook `project.resumed`.' }],

  // Admin: moving changes between installs
  ['get', '/v1/admin/project/export', { tag: 'Admin: moving changes between installs', summary: 'Export the project\'s changes for everyone', auth: admin('AD', 'whole'), params: [P.project], ok: [200, ref('ExportFile')], errors: { 403: '`forbidden`: a tenant-limited owner' }, notes: 'Audit `project.export`.' }],
  ['post', '/v1/admin/project/import', { tag: 'Admin: moving changes between installs', summary: 'Import an export (idempotent)', auth: admin('AD', 'whole'), params: [P.project], body: { allOf: [ref('ExportFile'), obj({ force: bool('replace changes edited here since the last import'), tenantMap: obj({}, null, '{ "<tenant in the file>": "<tenant here>" | null }; null drops the tenant (a change for every tenant: admins only)') })] }, ok: [200, obj({ created: int(), updated: int(), unchanged: int(), pending: int('waiting for approval here'), audience: int('changes whose rollout audience was applied'), conflicts: arr(obj({ id: str(), title: str(), changeId: str(), reason: str() })), rejected: arr(obj({ id: str(), title: str(), errors: arr(str()) })) })], errors: { 400: '`bad-request`', 403: `\`forbidden\`; ${PUBLISH_GATE}`, 413: '`too-large` (20 MB)' }, notes: 'Updates go through approvals when required. Audit `project.import`.' }],

  // Admin: promotions
  ['get', '/v1/admin/promotions', { tag: 'Admin: promotions', summary: 'Promotions to code, newest first', auth: admin('AD'), params: [P.project, ['query', 'changeId', str('only this change\'s')], P.limit(100), P.after], ok: [200, obj({ promotions: arr(ref('Promotion')), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],
  ['get', '/v1/admin/promotions/{id}', { tag: 'Admin: promotions', summary: 'One promotion, with its patch and events', auth: admin('AD'), params: [['path', 'id', str()], P.project], ok: [200, { allOf: [ref('Promotion'), obj({ project: str(), patch: nul(str()), events: arr(obj({ type: str(), data: any(), at: ms() })) })] }], errors: { 404: '`not-found`' } }],
  ['get', '/v1/admin/promotions/{id}/events', { tag: 'Admin: promotions', summary: 'A promotion\'s progress (server-sent events: step, done, error, end)', auth: admin('AD'), params: [['path', 'id', str()], P.project], ok: [200, str('text/event-stream', { contentMediaType: 'text/event-stream' })], errors: { 404: '`not-found`' } }],

  // Admin: requests and runs
  ['get', '/v1/admin/requests', { tag: 'Admin: requests and runs', summary: 'Requests to the developers and suggestions', auth: admin('AD'), params: [P.project, ['query', 'status', str()], P.userId, P.limit(300), P.after], ok: [200, obj({ requests: arr(ref('Request')), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],
  ['patch', '/v1/admin/requests/{id}', { tag: 'Admin: requests and runs', summary: 'Set a request\'s status', auth: admin('A'), params: [['path', 'id', str()], P.project], body: obj({ status: enumOf(['open', 'planned', 'done', 'declined', 'suggested']) }, ['status']), ok: [200, OK], errors: { 400: '`bad-request`: status' } }],
  ['get', '/v1/admin/runs', { tag: 'Admin: requests and runs', summary: 'AI requests: generations, repairs, insights', auth: admin('ADAu'), params: [P.project, P.userId, ['query', 'kind', str()], ['query', 'status', str()], ['query', 'changeId', str()], P.limit(200), P.after], ok: [200, obj({ runs: arr(ref('RunSummary')), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],
  ['get', '/v1/admin/runs/{id}', { tag: 'Admin: requests and runs', summary: 'One run with its events, tokens and cost', auth: admin('ADAu'), params: [['path', 'id', str()], P.project], ok: [200, { allOf: [ref('RunSummary'), obj({ project: str(), provider: str(), inputTokens: int(), outputTokens: int(), requestId: nul(str()), instanceId: nul(str()), events: arr(obj({})) })] }], errors: { 404: '`not-found`' } }],

  // Admin: functions and email
  ['get', '/v1/admin/functions', { tag: 'Admin: functions and email', summary: 'Server functions, schedules and recent function runs', auth: admin('AD'), params: [P.project, P.limit(100), P.after], ok: [200, obj({ functions: arr(obj({})), schedules: arr(obj({})), recent: arr(obj({})), nextAfter: nul(str('pages recent')) })], errors: { 400: CURSOR } }],
  ['post', '/v1/admin/functions/run', { tag: 'Admin: functions and email', summary: 'Run a server function now', auth: admin('A'), params: [P.project], body: obj({ changeId: str(), name: str(), input: any() }, ['changeId', 'name']), ok: [200, obj({ ok: bool(), result: any(), error: str(), logs: arr(str()), ms: int() })], errors: { 403: '`forbidden`: functions off', 404: '`not-found`' }, notes: 'Audit `function.run`.' }],
  ['get', '/v1/admin/outbox', { tag: 'Admin: functions and email', summary: 'Emails sent by server functions', auth: admin('AD'), params: [P.project, P.userId, P.limit(100), P.after], ok: [200, obj({ emails: arr(obj({ id: str(), project: str(), userId: str(), to: str(), subject: str(), text: str(), html: nul(str()), changeId: nul(str()), status: str(), error: nul(str()), attempts: int(), createdAt: ms() })), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],

  // Admin: people
  ['get', '/v1/admin/users', { tag: 'Admin: people', summary: 'People of the project, last seen first', auth: admin('ADAu'), params: [P.project, ['query', 'tenant', str('only this tenant (admins)')], ['query', 'order', enumOf(['id'], 'id: by id, for a complete walk (lastSeen moves while you page)')], P.limit(500), ['query', 'after', str('the nextAfter of the previous page (a person\'s id pages by id, as before)')]], ok: [200, obj({ users: arr(ref('User')), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],
  ['get', '/v1/admin/users/{id}/export', { tag: 'Admin: people', summary: 'Everything Liquid keeps about a person (data access requests)', auth: admin('A'), params: [['path', 'id', str()], P.project], ok: [200, obj({ exportedAt: ms(), exportedAtIso: str(), project: str(), person: obj({}), changes: arr(obj({})), pageSnapshots: arr(obj({})), healthReports: arr(obj({})), hiddenChanges: arr(str()), storedData: arr(obj({})), requests: arr(obj({})), runs: arr(obj({})), notifications: arr(obj({})), emails: arr(obj({})), functionRuns: arr(obj({})), dataAccess: arr(obj({})) })], errors: { 404: '`not-found`' }, notes: 'A download (Content-Disposition). Audit `export person`.' }],
  ['post', '/v1/admin/users/{id}/deprovision', { tag: 'Admin: people', summary: 'Sign a person out everywhere and stop their schedules (keeps their data)', auth: admin('A'), params: [['path', 'id', str()], P.project], ok: [200, obj({ ok: { const: true }, schedulesStopped: int(), changes: arr(str()), warnings: WARNINGS })], errors: { 404: '`not-found`' }, notes: 'Hook `person.deprovisioned`.' }],
  ['delete', '/v1/admin/users/{id}', { tag: 'Admin: people', summary: 'Erase a person and their data', auth: admin('A'), params: [['path', 'id', str()], P.project], ok: [200, obj({ ok: { const: true }, erased: str(), changes: int() })], errors: { 404: '`not-found`' }, notes: 'Their id is removed from the audit log and queued hooks. Hook `person.erased`.' }],
  ['delete', '/v1/admin/tenants/{tenant}', { tag: 'Admin: people', summary: 'Erase every person of a tenant and the tenant\'s changes (a background job)', auth: admin('A', false), params: [['path', 'tenant', str()], P.project], ok: [202, ref('JobStarted')], errors: { 403: '`forbidden`' }, notes: 'Follow with `GET /v1/admin/jobs/{id}?project=<project>`; the result is `{ done, total, people, changes }`.' }],

  // Admin: projects
  ['delete', '/v1/admin/projects/{id}', { tag: 'Admin: projects and status', summary: 'Delete a project and everything in it (a background job)', auth: admin('A', false), params: [['path', 'id', str()], ['query', 'confirm', str('the project id again')], ['query', 'audit', enumOf(['delete'], 'also delete its audit log')]], ok: [202, ref('JobStarted')], errors: { 400: '`bad-request`: confirm missing', 403: '`forbidden`' }, notes: 'The job is kept under the deleted project: `GET /v1/admin/jobs/{id}?project=<id>`.' }],

  // Admin: audit and hooks
  ['get', '/v1/admin/audit', { tag: 'Admin: audit and hooks', summary: 'The audit log: pages back in time, or follow it forward (SIEM)', auth: admin('ADAu', true, { allowAll: true }), params: [['query', 'project', str('a project, or * for every project')], P.limit(300), ['query', 'before', str('the nextBefore of the previous page (newest first)')], ['query', 'after', str('follow mode, oldest first: start, or the nextAfter of the previous call (an entry id works too)')]], ok: [200, oneOf(obj({ entries: arr(ref('AuditEntry')), nextBefore: nul(str('paging back: null on the last page')) }, ['entries', 'nextBefore']), obj({ entries: arr(ref('AuditEntry')), nextAfter: str('follow mode (?after=): pass it back next time') }, ['entries', 'nextAfter']))], errors: { 400: '`bad-request`: unknown cursor', 403: '`forbidden`', 409: '`cursor-ahead`: past every entry ever written (another database, an older backup): start again with after=start' }, notes: 'Follow mode holds back entries younger than 2 s, so none is skipped.' }],
  ['get', '/v1/admin/hooks', { tag: 'Admin: audit and hooks', summary: 'Hook deliveries, newest first', auth: admin('ADAu', 'whole'), params: [P.project, ['query', 'status', enumOf(['pending', 'sending', 'sent', 'failed', 'dropped'])], ['query', 'event', str()], ['query', 'hook', str('a hook\'s id or label')], P.limit(50), P.after], ok: [200, obj({ deliveries: arr(ref('HookDelivery')), nextAfter: nul(str()), hooks: arr(str('the project\'s hooks (ids or labels)')), receivers: arr(obj({ hook: str(), pending: int('deliveries waiting'), oldestAt: nul(ms()), nextAt: nul(ms('its next try')), failing: bool(), fails: int('failures in a row'), lastError: nul(str()), resting: bool('after 5 timeouts in a row: 5 minutes') })) })], errors: { 400: CURSOR, 403: '`forbidden`: a tenant-limited credential' } }],
  ['post', '/v1/admin/hooks/test', { tag: 'Admin: audit and hooks', summary: 'Send a `ping` event to the project\'s hooks now (outside the queue)', auth: admin('A', 'whole'), params: [P.project], body: obj({ hook: str('one hook: its id or label (default: all)') }), ok: [200, obj({ ok: bool(), results: arr(obj({ hook: str(), ok: bool(), status: nul(int()), error: nul(str()), ms: int() })) })], errors: { 400: '`bad-request`', 404: '`not-found`: no such hook, or no hooks', 429: '`rate-limited`' }, notes: 'Audit `hooks.test`.' }],
  ['post', '/v1/admin/hooks/redeliver', { tag: 'Admin: audit and hooks', summary: 'Put deliveries back in the queue (same event id)', auth: admin('A', 'whole'), params: [P.project], body: obj({ ids: arr(str(), '1-1000 delivery ids'), status: enumOf(['failed', 'dropped']), since: ms('with status: only deliveries since then') }), ok: [200, obj({ ok: { const: true }, redelivered: int() })], errors: { 400: '`bad-request`' }, notes: 'Audit `hooks.redeliver`.' }],

  // Admin: AI settings
  ['get', '/v1/admin/ai', { tag: 'Admin: AI settings', summary: 'The AI provider, model and limits in effect, and where each comes from', auth: admin('AD'), params: [P.project], ok: [200, obj({ project: str(), providers: arr(obj({})), effective: obj({ provider: str(), model: nul(str()), keySet: bool(), keySource: nul(str()), source: str(), problem: nul(str()) }), saved: obj({ project: any(), server: any() }), configFile: obj({}), settingsKeyFromEnv: bool(), locked: bool() })] }],
  ['put', '/v1/admin/ai', { tag: 'Admin: AI settings', summary: 'Save AI settings (this project, or scope "server" for every project)', auth: admin('A', true, { text: 'owners: not for every project, not endpoints or headers, and only with signed identity or on a loopback-only server' }), params: [P.project], body: obj({ scope: enumOf(['server']), provider: str(), model: str(), apiKey: nul(str()), effort: str(), baseUrl: str(), maxConcurrent: int(), budgetPerUserPerDayUsd: num(), budgetPerProjectPerDayUsd: num(), prices: obj({ input: num(), output: num() }) }), ok: [200, obj({}, null, 'as GET')], errors: { 400: '`bad-request`', 403: '`forbidden`: locked (ai.locked), or not for owners; `forbidden-scope`: scope `server` needs an admin with every project (or a token from the environment or config); `admin-only-setting` (with `fields`): owners may set the provider, model, effort, key and cloud location (apiKey, region, projectId, resource, apiVersion), not addresses, headers, prices, budgets or limits' }, notes: 'Audit `ai.update` (the key only as set/removed); scope `server` is audited in every project. Saved settings that change the provider or its address drop the configured key and headers.' }],
  ['delete', '/v1/admin/ai', { tag: 'Admin: AI settings', summary: 'Remove saved AI settings', auth: admin('A'), params: [P.project, ['query', 'scope', enumOf(['server'])]], ok: [200, obj({}, null, 'as GET')], errors: { 403: '`forbidden`; `forbidden-scope`: scope `server` needs an admin with every project' }, notes: 'Audit `ai.clear`.' }],
  ['post', '/v1/admin/ai/test', { tag: 'Admin: AI settings', summary: 'Try settings with one small request', auth: admin('A'), params: [P.project], body: obj({}, null, 'settings as PUT'), ok: [200, obj({ ok: bool(), toolCalled: bool(), ms: int(), model: str(), provider: str(), error: nul(str('the provider\'s error: its status, the error class and a masked message, never its reply body')), status: int('the provider\'s HTTP status, when it answered'), errorClass: str(), reply: str('only when the test passed'), usage: obj({}), costUsd: num() })], errors: { 400: '`bad-request`', 403: '`forbidden`; `admin-only-setting` (`fields: ["baseUrl"]`): an owner testing an address they typed; `forbidden-scope`: an admin limited to some projects doing the same' } }],
  ['post', '/v1/admin/ai/models', { tag: 'Admin: AI settings', summary: 'The models a provider offers', auth: admin('A'), params: [P.project], body: obj({}, null, 'settings as PUT'), ok: [200, obj({ models: arr(str()) })], errors: { 403: '`admin-only-setting` (`fields: ["baseUrl"]`): an owner listing models at an address they typed; `forbidden-scope`: an admin limited to some projects doing the same', 502: '`bad-gateway`: the provider\'s error (`providerStatus`, `errorClass`, a masked message; never its body)' } }],

  // Admin: data
  ['get', '/v1/admin/data', { tag: 'Admin: data', summary: 'Data connectors and whether each works', auth: admin('AD'), params: [P.project], ok: [200, obj({ mode: str(), connectors: arr(obj({ name: str(), type: str(), ok: bool(), error: str(), ms: int() })) })] }],
  ['get', '/v1/admin/data/log', { tag: 'Admin: data', summary: 'Every data access by changes and the agent', auth: admin('ADAu'), params: [P.project, P.userId, P.limit(200), P.after], ok: [200, obj({ log: arr(obj({ id: str(), connector: str(), op: str(), tables: arr(str()), rows: int(), ms: int(), userId: str(), userName: nul(str()), changeId: nul(str()), changeTitle: nul(str()), source: str(), dryRun: bool(), ok: bool(), error: nul(str()), at: ms() })), nextAfter: nul(str()) })], errors: { 400: CURSOR } }],

  // Admin: jobs, insights, check
  ['get', '/v1/admin/jobs/{id}', { tag: 'Admin: jobs, insights and checks', summary: 'A background job (insights, check, tenant erase, project delete)', auth: admin('ADAu'), params: [['path', 'id', str()], ['query', 'project', str('the project the job works on (a deleted project\'s id)')]], ok: [200, ref('Job')], errors: { 404: '`not-found`' } }],
  ['post', '/v1/admin/insights', { tag: 'Admin: jobs, insights and checks', summary: 'What people asked for, summarised by the AI', auth: admin('A'), params: [P.project], body: obj({ async: bool('answer at once with a job (or Prefer: respond-async)') }), ok: [200, obj({ text: str('Markdown') })], errors: { 429: '`budget-owner`, `budget-tenant`, `budget-app`, `budget-server`', 502: '`bad-gateway`' }, also: [[202, obj({ jobId: str(), status: { const: 'running' } })]], notes: 'With async: `202 { jobId, status: "running" }`; follow with `GET /v1/admin/jobs/{id}`.' }],
  ['post', '/v1/admin/check/plan', { tag: 'Admin: jobs, insights and checks', summary: '`liquid check`: who to load which pages as, with a short session each', auth: admin('AD'), params: [P.project], body: obj({ users: arr(str()) }), ok: [200, obj({ project: str(), targets: arr(obj({ userId: str(), session: str('valid one hour'), changes: arr(obj({ id: str(), title: str(), version: int(), lastUrl: nul(str()), routes: arr(str()) })) })) })] }],
  ['post', '/v1/admin/check/results', { tag: 'Admin: jobs, insights and checks', summary: '`liquid check`: record what the browser found (and start repairs)', auth: admin('AD'), params: [P.project], body: obj({ results: arr(obj({})), repair: bool() }, ['results']), ok: [200, ref('CheckReport')], errors: { 413: '`too-large` (16 MB)' } }],
  ['post', '/v1/admin/check', { tag: 'Admin: jobs, insights and checks', summary: '`liquid check` on the Liquid server (needs Playwright there)', auth: admin('AD'), params: [P.project], body: obj({ url: str('the app to load'), users: arr(str()), repair: bool(), async: bool() }, ['url']), ok: [200, ref('CheckReport')], errors: { 400: '`bad-request`: no url', 429: '`rate-limited`: a check is running', 501: 'Playwright is not installed on the server' }, also: [[202, obj({ jobId: str(), status: { const: 'running' } })]], notes: 'With async: `202 { jobId, status: "running" }`; follow with `GET /v1/admin/jobs/{id}`.' }],
];

// ---------- OpenAPI ----------
const STATUS_TEXT = { 200: 'OK', 202: 'Accepted (a background job)', 304: 'Not modified' };
export function openapi(version) {
  const paths = {};
  for (const [method, p, r] of routes) {
    const params = (r.params || []).map(([where, name, schema]) => ({ name, in: where, required: where === 'path', schema: { ...schema, description: undefined }, ...(schema.description ? { description: schema.description } : {}) }));
    for (const m of p.matchAll(/\{([^}]+)\}/g)) if (!params.some((x) => x.in === 'path' && x.name === m[1])) params.push({ name: m[1], in: 'path', required: true, schema: { type: 'string' } });
    const [status, schema] = r.ok || [200, OK];
    const isText = schema && schema.contentMediaType;
    const responses = { [status]: { description: STATUS_TEXT[status] || 'OK', content: { [isText ? schema.contentMediaType : 'application/json']: { schema: isText ? { type: 'string', description: schema.description } : schema } } } };
    for (const [st, sc] of r.also || []) responses[st] = { description: STATUS_TEXT[st] || 'OK', content: { 'application/json': { schema: sc } } };
    for (const [code, text] of Object.entries(r.errors || {})) responses[code] = { description: text.replace(/`/g, ''), content: { 'application/json': { schema: ref('Error') } } };
    const auth = r.auth || NONE;
    // what every signed-in route can answer, unless the route says more
    if (auth.kind !== 'none' && !responses[401]) responses[401] = { $ref: '#/components/responses/Unauthorized' };
    if (auth.kind === 'admin' && !responses[403]) responses[403] = { $ref: '#/components/responses/Forbidden' };
    if (auth.kind === 'admin' && !responses[429]) responses[429] = { $ref: '#/components/responses/RateLimited' };
    // every route that reads or writes Liquid's database answers 503 while it has trouble (noDb: routes that don't)
    if (!r.noDb) {
      if (!responses[503]) responses[503] = { $ref: '#/components/responses/DatabaseUnavailable' };
      else responses[503] = { ...responses[503], description: `${responses[503].description}; ${DB_503}`, headers: RETRY_AFTER };
    }
    const op = {
      operationId: `${method}${p.replace(/\{([^}]+)\}/g, (_, x) => `By${x[0].toUpperCase()}${x.slice(1)}`).replace(/[^A-Za-z0-9]+(.)?/g, (_, ch) => (ch ? ch.toUpperCase() : ''))}`,
      tags: [r.tag], summary: r.summary,
      description: [`Who: ${authText(auth)}.`, r.notes].filter(Boolean).join('\n\n').replace(/`/g, ''),
      ...(params.length ? { parameters: params } : {}),
      ...(r.body ? { requestBody: { required: true, content: { 'application/json': { schema: r.body } } } } : {}),
      responses,
      security: auth.kind === 'none' ? [] : auth.kind === 'session' ? [{ session: [] }] : [{ adminToken: [] }, { session: [] }],
      ...(auth.kind === 'admin' ? { 'x-liquid-roles': auth.roles, 'x-liquid-owners': auth.owners } : {}),
    };
    (paths[p] ||= {})[method] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Liquid HTTP API', version,
      description: 'The browser API (/v1/…) and the admin API (/v1/admin/…) of a Liquid server. Every path may sit under the server\'s basePath. Documented fields are stable within a major version; new fields and new error codes may appear. See docs/api.md.',
      license: { name: 'See LICENSE' },
    },
    servers: [{ url: 'http://localhost:4400', description: 'liquid dev' }, { url: 'https://app.example.com/liquid', description: 'your publicUrl' }],
    tags: [...new Set(routes.map((x) => x[2].tag))].map((name) => ({ name })),
    paths,
    components: {
      schemas,
      responses: {
        Unauthorized: { description: 'unauthorized: no credential, or one that is expired, revoked or wrong', content: { 'application/json': { schema: ref('Error') } } },
        Forbidden: { description: 'forbidden: the role, projects, tenant or address of the credential don\'t allow it', content: { 'application/json': { schema: ref('Error') } } },
        DatabaseUnavailable: { description: DB_503, headers: RETRY_AFTER, content: { 'application/json': { schema: ref('Error') } } },
        RateLimited: { description: 'rate-limited: too many failed admin sign-ins from this address (Retry-After)', headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } }, content: { 'application/json': { schema: ref('Error') } } },
      },
      securitySchemes: {
        session: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'A person\'s session from POST /v1/session (an owner\'s for the admin routes owners may use)' },
        adminToken: { type: 'http', scheme: 'bearer', description: 'An admin token (role admin, deployer or auditor)' },
      },
    },
  };
}

// ---------- the Markdown reference ----------
const code = (s) => `\`${s}\``;
const schemaText = (s, depth = 0) => {
  if (!s) return '';
  if (s.$ref) return s.$ref.split('/').pop();
  if (s.allOf) return s.allOf.map((x) => schemaText(x, depth)).join(' + ');
  if (s.oneOf || s.anyOf) return (s.oneOf || s.anyOf).filter((x) => x.type !== 'null').map((x) => schemaText(x, depth)).join(' or ');
  if (s.const !== undefined) return JSON.stringify(s.const);
  const t = [].concat(s.type || 'object').filter((x) => x !== 'null')[0];
  if (t === 'array') return `[${schemaText(s.items, depth)}]`;
  if (t === 'object') {
    const keys = Object.keys(s.properties || {});
    if (!keys.length) return s.description && depth ? 'object' : '{…}';
    if (depth > 1) return '{…}';
    return `{ ${keys.map((k) => { const v = s.properties[k]; const inner = v.$ref || v.allOf || v.oneOf || (v.anyOf && v.anyOf.some((x) => x.$ref || x.properties)) || (v.type === 'array') || (v.type === 'object' && v.properties && Object.keys(v.properties).length); return inner ? `${k}: ${schemaText(v, depth + 1)}` : k; }).join(', ')} }`;
  }
  return s.enum ? s.enum.filter((x) => x !== null).map((x) => JSON.stringify(x)).join(' | ') : t;
};
const paramText = ([where, name, s]) => `${code(name)}${s.description ? ` (${s.description})` : ''}`;
const bodyText = (s) => {
  if (!s) return '';
  const own = s.allOf ? s.allOf : [s];
  const parts = [];
  for (const x of own) {
    if (x.$ref) { parts.push(`an ${x.$ref.split('/').pop()}`); continue; }
    for (const [k, v] of Object.entries(x.properties || {})) parts.push(`${code(k)}${(x.required || []).includes(k) ? ' (required)' : ''}${v.description ? `: ${v.description}` : v.enum ? `: ${v.enum.filter((e) => e !== null).map((e) => code(e)).join(', ')}` : ''}`);
    if (!x.properties || !Object.keys(x.properties).length) parts.push(x.description || 'JSON');
  }
  return parts.join('; ');
};
export function markdown() {
  const out = [];
  let tag = null;
  for (const [method, p, r] of routes) {
    if (r.tag !== tag) { tag = r.tag; out.push(`### ${tag}`, ''); }
    const [status, schema] = r.ok || [200, OK];
    const lines = [`**${method.toUpperCase()} ${p}**: ${r.summary}.`];
    lines.push(`Who: ${authText(r.auth || NONE)}.`);
    const params = (r.params || []).filter(([w]) => w !== 'path');
    if (params.length) lines.push(`Query: ${params.map(paramText).join('; ')}.`);
    if (r.body) lines.push(`Body: ${bodyText(r.body)}.`);
    lines.push(`Returns ${status}${schema && schema.contentMediaType ? ` ${schema.description || schema.contentMediaType}` : ` ${code(schemaText(schema))}`}${(r.also || []).map(([st, sc]) => `, or ${st} ${code(schemaText(sc))}`).join('')}.`);
    if (r.errors && Object.keys(r.errors).length) lines.push(`Errors: ${Object.entries(r.errors).map(([s2, t]) => `${s2} ${t}`).join('; ')}.`);
    if (r.notes) lines.push(r.notes);
    out.push(`- ${lines.join(' ')}`, '');
  }
  return out.join('\n').trimEnd() + '\n';
}

export const ROUTES = routes.map(([m, p, r]) => ({ method: m.toUpperCase(), path: p, dispatcher: !!r.dispatcher }));
const START = '<!-- routes: generated by scripts/api-docs.mjs from its table; edit the table, then run it with --write -->';
const END = '<!-- /routes -->';

export function outputs() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const json = `${JSON.stringify(openapi(pkg.version), null, 2)}\n`;
  const mdFile = path.join(root, 'docs/api.md');
  const md = fs.readFileSync(mdFile, 'utf8');
  const i = md.indexOf(START); const j = md.indexOf(END);
  if (i < 0 || j < i) throw new Error(`docs/api.md needs the markers ${START} … ${END}`);
  const nextMd = `${md.slice(0, i + START.length)}\n\n${markdown()}\n${md.slice(j)}`;
  return { json, md, nextMd, mdFile, jsonFile: path.join(root, 'docs/openapi.json') };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = outputs();
  const stale = [];
  if (!fs.existsSync(o.jsonFile) || fs.readFileSync(o.jsonFile, 'utf8') !== o.json) stale.push('docs/openapi.json');
  if (o.md !== o.nextMd) stale.push('docs/api.md');
  if (process.argv.includes('--write')) {
    fs.writeFileSync(o.jsonFile, o.json); fs.writeFileSync(o.mdFile, o.nextMd);
    console.log(`wrote docs/openapi.json and docs/api.md (${routes.length} routes)`);
  } else if (stale.length) { console.error(`out of date: ${stale.join(', ')} (run node scripts/api-docs.mjs --write)`); process.exit(1); }
  else console.log(`docs/openapi.json and docs/api.md are up to date (${routes.length} routes)`);
}
