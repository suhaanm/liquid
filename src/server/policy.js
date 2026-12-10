// Governance: who may ask where (policy.ask), per-group budgets (policy.budgets), how many other owners must approve
// a change for everyone (policy.everyone.approvals), who a change for everyone reaches (audience: gradual rollout,
// segments, schedules), extra agent instructions per group and page (context.rules), and validation of all of it.
// Pure functions: app.js, changes.js and runs.js call them; nothing here touches the database.
import crypto from 'node:crypto';
import { ruleMatches } from './identity.js';
import { matchRoute } from '../shared/routes.js';

const asList = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const RULE_KEYS = new Set(['claim', 'equals', 'includes', 'in', 'endsWith', 'matches', 'truthy', 'exists']);

// The claims rules are checked against: what the person's verified token carried beyond the standard claims (stored
// on sign-in, users.claims), plus id/sub, email, name and tenant. Stored claims win over the added names.
export function claimsOf(row) {
  if (!row) return {};
  let stored = {};
  try { stored = typeof row.claims === 'string' ? JSON.parse(row.claims) || {} : isObj(row.claims) ? row.claims : {}; } catch (_) { stored = {}; }
  return { id: row.id, sub: row.id, ...(row.email ? { email: row.email } : {}), ...(row.name ? { name: row.name } : {}), ...(row.tenant ? { tenant: row.tenant } : {}), ...stored };
}

// A rule or a list of rules: matches when any of them does (like identity.ownerRules).
export const rulesMatch = (rules, claims) => asList(rules).some((r) => ruleMatches(r, claims || {}));

const urlOf = (u) => { try { return u ? new URL(String(u)) : null; } catch (_) { return null; } };

// policy.ask: owners may always ask. Others need to match ask.who (when set; "owners": nobody else), on a page
// ask.routes covers (when set; the browser supplies the page address, so routes shape the experience, they are not a
// security boundary). An empty who list is refused at start (it used to let everyone ask); here it lets nobody.
const whoAllows = (who, claims) => {
  if (who == null) return true;
  if (who === 'owners') return false;
  if (Array.isArray(who) && !who.length) return false;
  return rulesMatch(who, claims);
};
export function askAllowed(policy, { owner = false, claims = {}, url = null } = {}) {
  const ask = policy && policy.ask;
  if (owner || !ask) return true;
  if (!whoAllows(ask.who, claims)) return false;
  if (asList(ask.routes).length) { const u = urlOf(url); if (!u || !matchRoute(ask.routes, u)) return false; }
  return true;
}
// Only who (no page known): for the session answer.
export const askAllowedForPerson = (policy, { owner = false, claims = {} } = {}) => owner || !policy || !policy.ask || whoAllows(policy.ask.who, claims);

// policy.budgets: the first rule whose `when` matches sets this person's daily limit in dollars (0: no requests at
// all); otherwise ai.budgetPerUserPerDayUsd (where 0 or null means no limit, as it always has). null = no limit.
export function budgetFor(pc, claims) {
  for (const b of asList(pc.policy && pc.policy.budgets)) if (b && (!b.when || rulesMatch(b.when, claims))) return Math.max(0, Number(b.perUserPerDayUsd) || 0);
  return Number(pc.ai.budgetPerUserPerDayUsd) > 0 ? Number(pc.ai.budgetPerUserPerDayUsd) : null;
}

export const approvalsNeeded = (pc) => Math.max(0, Math.floor(Number(pc && pc.policy && pc.policy.everyone && pc.policy.everyone.approvals) || 0));
// Who counts as an approver: "any" (default: owners, admin tokens, admin roles; never the requester) or "owners"
// (signed-in owners of the project only: an admin token can't stand in for a second person).
export const approversPolicy = (pc) => (pc && pc.policy && pc.policy.everyone && pc.policy.everyone.approvers === 'owners' ? 'owners' : 'any');
export const approveRollouts = (pc) => !!(pc && pc.policy && pc.policy.everyone && pc.policy.everyone.approveRollouts && approvalsNeeded(pc) > 0);
// Where changes for everyone may be published from: "anywhere" (default); "dashboard" (making a change global,
// approving, keeping a new version for everyone, widening a rollout, importing need the dashboard's own origin or an
// admin token: code running in an owner's page can't publish); "admin" (an admin token only: an owner's session never
// publishes, wherever it is used from, so a stolen session can't either).
const PUBLISH_FROM = ['anywhere', 'dashboard', 'admin'];
export const publishFrom = (pc) => { const v = pc && pc.policy && pc.policy.everyone && pc.policy.everyone.publishFrom; return PUBLISH_FROM.includes(v) ? v : 'anywhere'; };

// Does a new audience reach anyone the old one didn't? (raising the percent, adding tenants, changing or dropping claim
// rules, widening the window, regrouping the buckets, or going back to everyone). Narrowing never needs approval.
export function audienceWider(oldA, newA) {
  if (!oldA) return false;          // it reached everyone it was for: nothing is wider
  if (!newA) return true;           // back to everyone
  if ((newA.percent ?? 100) > (oldA.percent ?? 100)) return true;
  if ((oldA.percent ?? 100) < 100 && (newA.by || 'person') !== (oldA.by || 'person')) return true;
  const ot = oldA.tenants || []; const nt = newA.tenants || [];
  if (ot.length && (!nt.length || nt.some((x) => !ot.includes(x)))) return true;
  const or = oldA.rules || []; const nr = newA.rules || [];
  if (or.length && JSON.stringify(nr) !== JSON.stringify(or)) return true;
  if (oldA.from != null && (newA.from == null || newA.from < oldA.from)) return true;
  if (oldA.until != null && (newA.until == null || newA.until > oldA.until)) return true;
  return false;
}

// The layout class of a page view: phone (< 640 px wide), tablet (< 1024), desktop. From a health report's or a run
// context's layout, or its viewport width.
export function layoutOf(x) {
  if (!x || typeof x !== 'object') return null;
  if (['phone', 'tablet', 'desktop'].includes(x.layout)) return x.layout;
  const w = Number((x.viewport && (x.viewport.width ?? x.viewport.w)) ?? x.width);
  return Number.isFinite(w) && w > 0 ? (w < 640 ? 'phone' : w < 1024 ? 'tablet' : 'desktop') : null;
}

// context.rules: instructions for the agent that apply to some people (claim rules) and/or some pages (routes).
export function contextRuleText(pc, { claims = {}, url = null } = {}) {
  const out = [];
  for (const r of asList(pc.context && pc.context.rules)) {
    if (!r || !r.instructions) continue;
    if (r.when && !rulesMatch(r.when, claims)) continue;
    if (asList(r.routes).length) { const u = urlOf(url); if (!u || !matchRoute(r.routes, u)) continue; }
    out.push(String(r.instructions));
  }
  return out.join('\n\n');
}

// ---------- audience ----------
const AUDIENCE_KEYS = new Set(['percent', 'by', 'tenants', 'rules', 'from', 'until']);
const time = (v, name) => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v));
  if (!Number.isFinite(n) || n < 0) throw audienceError(`audience.${name} must be a time in milliseconds or an ISO date (got ${JSON.stringify(v)})`);
  return n;
};
function audienceError(message) { return Object.assign(new Error(message), { status: 400 }); }
// Checks and normalises an audience (throws with status 400). null/{} means everyone the change is for. A tenant-scoped
// owner can only narrow within their own tenant.
export function cleanAudience(a, { tenant = null } = {}) {
  if (a == null || (isObj(a) && !Object.keys(a).length)) return null;
  if (!isObj(a)) throw audienceError('audience must be an object: { percent, by, tenants, rules, from, until }');
  const bad = Object.keys(a).filter((k) => !AUDIENCE_KEYS.has(k));
  if (bad.length) throw audienceError(`audience: unknown key${bad.length > 1 ? 's' : ''} ${bad.map((k) => `"${k}"`).join(', ')} (known: ${Array.from(AUDIENCE_KEYS).join(', ')})`);
  const out = {};
  if (a.percent != null) {
    const p = Number(a.percent);
    if (!Number.isFinite(p) || p < 0 || p > 100) throw audienceError('audience.percent must be 0 to 100');
    out.percent = Math.round(p * 100) / 100;
  }
  if (a.by != null) { if (!['tenant', 'person'].includes(a.by)) throw audienceError('audience.by must be "tenant" or "person"'); out.by = a.by; }
  if (a.tenants != null) {
    if (!Array.isArray(a.tenants) || a.tenants.length > 1000 || a.tenants.some((t) => typeof t !== 'string' || !t || t.length > 128)) throw audienceError('audience.tenants must be a list of tenant ids (at most 1000)');
    if (tenant && a.tenants.some((t) => t !== tenant)) throw audienceError(`audience.tenants can only name your own tenant (${tenant})`);
    out.tenants = Array.from(new Set(a.tenants));
  }
  if (a.rules != null) {
    const rules = asList(a.rules);
    if (rules.length > 50 || rules.some((r) => !isObj(r) || typeof r.claim !== 'string' || !r.claim || Object.keys(r).some((k) => !RULE_KEYS.has(k)))) throw audienceError('audience.rules must be claim rules such as { "claim": "plan", "equals": "pro" }');
    for (const r of rules) if ('matches' in r) { try { new RegExp(String(r.matches)); } catch (e) { throw audienceError(`audience.rules: bad pattern ${r.matches}: ${e.message}`); } }
    out.rules = rules;
  }
  const from = time(a.from, 'from'); const until = time(a.until, 'until');
  if (from != null) out.from = from;
  if (until != null) out.until = until;
  if (from != null && until != null && until <= from) throw audienceError('audience.until must be after audience.from');
  return Object.keys(out).length ? out : null;
}

// Stable bucket 0-99 for a change and a person (or tenant): the same people stay in as the percentage grows.
export function bucket(changeId, key) {
  return crypto.createHash('sha256').update(`${changeId}:${key}`).digest().readUInt32BE(0) % 100;
}
export const audienceUsesRules = (a) => !!(a && Array.isArray(a.rules) && a.rules.length);
// Does this audience reach the person? claims: only consulted when the audience has rules.
export function inAudience(a, { changeId, userId, tenant = null, claims = null, at = Date.now() }) {
  if (!a) return true;
  if (a.from != null && at < a.from) return false;
  if (a.until != null && at >= a.until) return false;
  if (Array.isArray(a.tenants) && a.tenants.length && !a.tenants.includes(tenant || '')) return false;
  if (audienceUsesRules(a) && !rulesMatch(a.rules, claims || {})) return false;
  if (a.percent != null && a.percent < 100 && bucket(changeId, a.by === 'tenant' ? tenant || '' : userId) >= a.percent) return false;
  return true;
}

// ---------- configuration ----------
const ruleList = (v, where) => {
  const list = asList(v);
  for (const r of list) {
    if (!isObj(r) || typeof r.claim !== 'string' || !r.claim) throw new Error(`${where}: each rule needs a "claim", e.g. { "claim": "team", "equals": "support" }`);
    const bad = Object.keys(r).filter((k) => !RULE_KEYS.has(k));
    if (bad.length) throw new Error(`${where}: unknown rule key${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: ${Array.from(RULE_KEYS).join(', ')})`);
    if ('matches' in r) { try { new RegExp(String(r.matches)); } catch (e) { throw new Error(`${where}: bad pattern ${r.matches}: ${e.message}`); } }
  }
};
const routeList = (v, where) => { if (v != null && (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x))) throw new Error(`${where} must be a list of route patterns such as ["/orders/**"]`); };
const unknownKeys = (o, known, where) => { const bad = Object.keys(o).filter((k) => !known.includes(k)); if (bad.length) throw new Error(`${where}: unknown key${bad.length > 1 ? 's' : ''} ${bad.map((k) => `"${k}"`).join(', ')} (known: ${known.join(', ')})`); };
// Agent tools from capabilities: "type: description", a trailing ? on the type for optional arguments.
export const ARG_TYPES = ['string', 'number', 'integer', 'boolean'];
export function parseArgSpec(spec) {
  const m = String(spec || '').match(/^\s*([a-z]+)(\?)?\s*(?::\s*([\s\S]*))?$/i);
  if (!m || !ARG_TYPES.includes(m[1].toLowerCase())) return null;
  return { type: m[1].toLowerCase(), optional: !!m[2], description: (m[3] || '').trim() };
}
export const agentToolName = (name) => `app_${String(name).replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 64);
const SAFE_ORIGIN = /^(https?:\/\/(\*\.)?[A-Za-z0-9.-]+(:\d{1,5})?|'self')$/;

// Checks policy, context, capabilities[].agent, brand and dashboard settings of one (project) configuration.
export function checkGovernance(c, where = '') {
  const at = (k) => (where ? `${where}.${k}` : k);
  if (c.policy != null) {
    if (!isObj(c.policy)) throw new Error(`${at('policy')} must be an object: { ask, everyone, budgets }`);
    unknownKeys(c.policy, ['ask', 'everyone', 'budgets'], at('policy'));
    const { ask, everyone, budgets } = c.policy;
    if (ask != null) {
      if (!isObj(ask)) throw new Error(`${at('policy.ask')} must be { who, routes }`);
      unknownKeys(ask, ['who', 'routes'], at('policy.ask'));
      if (Array.isArray(ask.who) && !ask.who.length) throw new Error(`${at('policy.ask.who')} is an empty list, which would let nobody ask (it used to let everyone). Write "owners" for owners only, or leave policy.ask.who out to let everyone ask.`);
      if (typeof ask.who === 'string' && ask.who !== 'owners') throw new Error(`${at('policy.ask.who')} must be "owners" or claim rules such as { "claim": "team", "equals": "support" } (got "${ask.who}")`);
      if (ask.who !== 'owners') ruleList(ask.who, at('policy.ask.who'));
      routeList(ask.routes, at('policy.ask.routes'));
    }
    if (everyone != null) {
      if (!isObj(everyone)) throw new Error(`${at('policy.everyone')} must be { approvals, approvers, approveRollouts, publishFrom }`);
      unknownKeys(everyone, ['approvals', 'approvers', 'approveRollouts', 'publishFrom'], at('policy.everyone'));
      if (everyone.publishFrom != null && !PUBLISH_FROM.includes(everyone.publishFrom)) throw new Error(`${at('policy.everyone.publishFrom')} must be "anywhere" (default), "dashboard" (changes for everyone are published only from the dashboard, or with an admin token) or "admin" (only with an admin token)`);
      if (everyone.publishFrom === 'admin' && everyone.approvers === 'owners' && Number(everyone.approvals || 0) > 0) throw new Error(`${at('policy.everyone')}: publishFrom "admin" lets only admin tokens approve, and approvers "owners" only signed-in owners: nobody could approve. Pick one.`);
      const n = Number(everyone.approvals ?? 0);
      if (!Number.isInteger(n) || n < 0 || n > 10) throw new Error(`${at('policy.everyone.approvals')} must be a whole number 0 to 10`);
      if (everyone.approvers != null && !['any', 'owners'].includes(everyone.approvers)) throw new Error(`${at('policy.everyone.approvers')} must be "any" or "owners"`);
      if (everyone.approveRollouts != null && typeof everyone.approveRollouts !== 'boolean') throw new Error(`${at('policy.everyone.approveRollouts')} must be true or false`);
    }
    if (budgets != null) {
      if (!Array.isArray(budgets)) throw new Error(`${at('policy.budgets')} must be a list of { when, perUserPerDayUsd }`);
      budgets.forEach((b, i) => {
        if (!isObj(b)) throw new Error(`${at(`policy.budgets[${i}]`)} must be { when, perUserPerDayUsd }`);
        unknownKeys(b, ['when', 'perUserPerDayUsd'], at(`policy.budgets[${i}]`));
        if (b.when != null) ruleList(b.when, at(`policy.budgets[${i}].when`));
        const n = Number(b.perUserPerDayUsd);
        if (b.perUserPerDayUsd == null || !Number.isFinite(n) || n < 0) throw new Error(`${at(`policy.budgets[${i}].perUserPerDayUsd`)} must be a number of dollars (0 or more)`);
      });
    }
  }
  if (c.context != null && isObj(c.context)) {
    const ctx = c.context;
    if (ctx.rules != null) {
      if (!Array.isArray(ctx.rules)) throw new Error(`${at('context.rules')} must be a list of { when, routes, instructions }`);
      ctx.rules.forEach((r, i) => {
        if (!isObj(r)) throw new Error(`${at(`context.rules[${i}]`)} must be { when, routes, instructions }`);
        unknownKeys(r, ['when', 'routes', 'instructions'], at(`context.rules[${i}]`));
        if (typeof r.instructions !== 'string' || !r.instructions.trim()) throw new Error(`${at(`context.rules[${i}].instructions`)} must be text`);
        if (r.when != null) ruleList(r.when, at(`context.rules[${i}].when`));
        routeList(r.routes, at(`context.rules[${i}].routes`));
      });
    }
    if (ctx.capability != null) {
      if (typeof ctx.capability !== 'string' || !ctx.capability) throw new Error(`${at('context.capability')} must name a capability`);
      if (!asList(c.capabilities).some((x) => x && x.name === ctx.capability)) throw new Error(`${at('context.capability')}: there is no capability named "${ctx.capability}" in capabilities`);
    }
  }
  for (const [i, cap] of asList(c.capabilities).entries()) {
    if (!cap || !cap.agent) continue;
    const method = String(cap.method || 'GET').toUpperCase();
    if (method !== 'GET') throw new Error(`${at(`capabilities[${i}]`)} ("${cap.name}"): agent tools only read, so a capability with "agent": true must use GET (it uses ${method})`);
    if (cap.args != null) {
      if (!isObj(cap.args)) throw new Error(`${at(`capabilities[${i}].args`)} must be an object of name: "type: description"`);
      for (const [k, v] of Object.entries(cap.args)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) throw new Error(`${at(`capabilities[${i}].args`)}: bad argument name "${k}"`);
        if (!parseArgSpec(v)) throw new Error(`${at(`capabilities[${i}].args.${k}`)} must be "type: description" with type ${ARG_TYPES.join(', ')} (add ? for optional, e.g. "string?: order id")`);
      }
    }
  }
  if (c.brand != null) {
    if (!isObj(c.brand)) throw new Error(`${at('brand')} must be { name, icon }`);
    unknownKeys(c.brand, ['name', 'icon'], at('brand'));
    if (c.brand.name != null && (typeof c.brand.name !== 'string' || !c.brand.name.trim() || c.brand.name.length > 60 || /[<>\u0000-\u001f]/.test(c.brand.name))) throw new Error(`${at('brand.name')} must be plain text up to 60 characters`);
    if (c.brand.icon != null && !brandIconOk(c.brand.icon)) throw new Error(`${at('brand.icon')} must be an https:// image URL or a data:image/… URL (under 100 KB)`);
  }
  if (c.dashboard != null) {
    if (!isObj(c.dashboard)) throw new Error(`${at('dashboard')} must be { frameAncestors, signInUrl }`);
    unknownKeys(c.dashboard, ['frameAncestors', 'signInUrl'], at('dashboard'));
    const fa = c.dashboard.frameAncestors;
    if (fa != null && (!Array.isArray(fa) || fa.some((o) => typeof o !== 'string' || !SAFE_ORIGIN.test(o)))) throw new Error(`${at('dashboard.frameAncestors')} must be a list of origins such as "https://admin.example.com" (or "'self'")`);
    if (c.dashboard.signInUrl != null) { const u = urlOf(c.dashboard.signInUrl); if (!u || !/^https?:$/.test(u.protocol)) throw new Error(`${at('dashboard.signInUrl')} must be an http(s) URL`); }
  }
}

// An icon is only ever an <img src>: an http(s) URL or a data: image, nothing else (no javascript:, no markup).
export function brandIconOk(v) {
  if (typeof v !== 'string' || v.length > 100_000) return false;
  if (/^data:image\/(svg\+xml|png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)(;base64)?,[A-Za-z0-9+/=%._~!$&'()*,;:@-]*$/i.test(v)) return true;
  const u = urlOf(v);
  return !!u && /^https?:$/.test(u.protocol) && !/["'<>\s]/.test(v);
}
export const brandOf = (pc) => (pc && pc.brand && (pc.brand.name || pc.brand.icon) ? { name: pc.brand.name || null, icon: pc.brand.icon || null } : null);
export const brandName = (pc) => (pc && pc.brand && pc.brand.name) || 'Liquid';
