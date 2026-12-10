// Server functions: the sandbox's host bindings (allowlisted fetch with secrets, per-person store,
// the host app's server capabilities, notifications, email), invocation, logging and schedules.
import { Cron } from 'croner';
import { runFunction } from './sandbox.js';
import { signRequest } from './auth.js';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { lookup as dnsLookup } from 'node:dns/promises';
import { uid, now, j, pj } from './db.js';
import { resolveRef } from './identity.js';
import { brandName } from './policy.js';

// Response headers a function may read from ctx.fetch: content and caching details, paging and rate limits. Never
// cookies or anything about authentication.
const SAFE_RESPONSE_HEADER = /^(content-(type|length|language|disposition|range|encoding)|etag|last-modified|link|location|retry-after|date|age|cache-control|expires|vary|x-total(-count)?|x-total-pages|x-page|x-per-page|x-next-page|x-request-id|x-correlation-id|(x-)?ratelimit(-[\w]+)+|x-rate-limit(-[\w]+)+)$/i;

// Reads a response body up to maxBytes (a 60 MB answer no longer becomes 800 MB of server memory).
async function readCapped(res, maxBytes, what) {
  const len = Number(res.headers.get('content-length'));
  if (len > maxBytes) { try { await res.body?.cancel(); } catch (_) {} throw new Error(`${what} answered ${len} bytes; the limit is ${maxBytes} (functions.limits.maxFetchBytes)`); }
  const reader = res.body ? res.body.getReader() : null;
  let received = 0; const chunks = [];
  if (reader) for (;;) { const { value, done } = await reader.read(); if (done) break; received += value.length; if (received > maxBytes) { reader.cancel().catch(() => {}); throw new Error(`${what} answered more than ${maxBytes} bytes (functions.limits.maxFetchBytes)`); } chunks.push(value); }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

// Request headers a function may not set: identity assertions that sign-in proxies add and backends (Liquid included)
// trust, client-address headers, and Liquid's own signature headers. A function forging X-Forwarded-User towards
// Liquid's own /v1/session on loopback got an owner's session where trustedProxies included "loopback".
const IDENTITY_HEADER = /^(x-forwarded-.*|forwarded|x-real-ip|x-client-ip|true-client-ip|cf-connecting-ip|remote-(user|email|name|groups)|x-auth-request-.*|x-amzn-oidc-.*|cf-access-jwt-assertion|x-goog-iap-jwt-assertion|x-goog-authenticated-.*|x-ms-client-principal.*|x-liquid-.*)$/i;
const LOOPBACK_HOST = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|\[::1\]|\[::\]|0\.0\.0\.0|\[::ffff:(127(\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})\]|\[0:0:0:0:0:0:0:1\])$/i;

// functions.allowHosts entries: "api.example.com" (ports 80 and 443 only), "api.example.com:8443" (that port),
// "api.example.com:*" (any port), "*.example.com" (subdomains, same port rules), "[2001:db8::1]:8080", "10.0.0.5:4400".
// (An entry without a port used to allow every port: an allowed host's admin or database ports included.)
const parseRule = (h) => {
  const rule = String(h).toLowerCase().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const m = rule.match(/^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::(\d{1,5}|\*))?$/);
  return m ? { host: m[1], port: m[2] || null } : null;
};
function hostAllowed(u, allowHosts) {
  const name = u.hostname.toLowerCase();
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return allowHosts.some((h) => {
    const r = parseRule(h);
    if (!r) return false;
    if (!(r.port === '*' || (r.port ? Number(r.port) === Number(port) : port === '80' || port === '443'))) return false;
    if (r.host.startsWith('*.')) return name.endsWith(r.host.slice(1)) || name === r.host.slice(2);
    return r.host === name;
  });
}
// The addresses this server answers on: loopback and the unspecified addresses always; every interface's address too
// when it listens on all of them (host "::" or "0.0.0.0"), else the one it listens on.
const bare = (a) => String(a || '').replace(/^\[|\]$/g, '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1').toLowerCase();
function ownAddress(addr, cfg) {
  const a = bare(addr);
  if (/^127\./.test(a) || a === '::1' || a === '0.0.0.0' || a === '::' || a === '0:0:0:0:0:0:0:1') return true;
  const host = bare(cfg && cfg.host);
  if (!host || host === '::' || host === '0.0.0.0') {
    for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) if (bare(i.address) === a) return true;
    return false;
  }
  return host === a;
}
// Outbound requests go through a proxy (HTTPS_PROXY, net.js): it resolves names itself, so nothing is pinned here.
const proxied = () => !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) && process.env.LIQUID_PROXY !== 'off';
let undiciMod = null;

// ownPorts(): the ports this Liquid server listens on (app.js can pass the real ones; the configured port and PORT /
// LIQUID_PORT otherwise), so functions can't call Liquid itself over loopback.
// identities(): every project's identity settings (app.js passes them), so ctx.fetch strips every header name any
// project trusts, not only the calling project's; without it, the names seen so far are used.
// isPaused(project): true (or "all") while an admin has paused Liquid for the project completely; then no function runs
// (called, scheduled, or tested) and one already running gets no more ctx.* access (data, store, fetch, app, email).
export const PAUSED_TEXT = 'Liquid is paused for this app by an admin.';
export function createFunctions({ db, changes, cfgFor, pushUser, data = null, personOf = null, cluster = null, onRun = null, log = console, ownPorts = null, identities = null, isPaused = () => false }) {
  const pausedAll = (project) => { try { const v = isPaused(project); return v === true || v === 'all'; } catch (_) { return false; } };
  const pausedError = () => Object.assign(new Error(PAUSED_TEXT), { status: 503, code: 'paused', expected: true });
  const seenIdentityHeaders = new Set();
  const identityHeaderNames = (cfg) => {
    const names = new Set(seenIdentityHeaders);
    const add = (id) => { if (!id || typeof id !== 'object') return; for (const h of [...Object.values((id.trustedHeaders && typeof id.trustedHeaders === 'object') ? id.trustedHeaders : {}), id.header]) if (h) { const n = String(h).toLowerCase(); names.add(n); if (seenIdentityHeaders.size < 500) seenIdentityHeaders.add(n); } };
    add(cfg.identity);
    try { for (const id of [].concat((identities && identities()) || [])) add(id); } catch (_) {}
    return names;
  };
  const portsOf = (cfg) => { try { const own = ownPorts ? [].concat(ownPorts() || []) : []; return [...own, cfg.port, process.env.LIQUID_PORT, process.env.PORT].map(Number).filter((n) => Number.isInteger(n) && n > 0); } catch (_) { return []; } };
  const isSelf = (cfg, u) => LOOPBACK_HOST.test(u.hostname) && portsOf(cfg).includes(Number(u.port || (u.protocol === 'https:' ? 443 : 80)));
  // Each hop's host is resolved once and the request connects to that address (a name that resolves to something else
  // a moment later, DNS rebinding, can't move it); an address this server listens on, on one of its ports, is refused
  // unless allowHosts names that IP itself.
  async function pinned(cfg, u, allow) {
    const host = bare(u.hostname);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    let addrs;
    if (net.isIP(host)) addrs = [{ address: host, family: net.isIP(host) }];
    else { try { addrs = await dnsLookup(host, { all: true, verbatim: true }); } catch (e) { throw new Error(`could not resolve ${host} (${e.code || e.message})`); } }
    if (!addrs || !addrs.length) throw new Error(`could not resolve ${host}`);
    if (portsOf(cfg).includes(port)) {
      const listed = (a) => allow.some((h) => { const r = parseRule(h); return r && bare(r.host) === bare(a) && (r.port === '*' || Number(r.port) === port || (!r.port && (port === 80 || port === 443))); });
      for (const a of addrs) if (ownAddress(a.address, cfg) && !listed(a.address)) throw new Error('server functions cannot call this Liquid server itself');
    }
    return addrs.map((a) => ({ address: a.address, family: a.family }));
  }
  // fetch for one hop, connected only to the addresses checked above (each of them, IPv6 and IPv4, as the connection
  // tries them); TLS still checks the host name
  async function fetchPinned(target, addrs, init) {
    if (proxied()) return { res: await fetch(target, init), close: () => {} };
    undiciMod ||= await import('undici');
    const agent = new undiciMod.Agent({ connect: { lookup: (_h, o, cb) => (o && o.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family)) } });
    try { return { res: await undiciMod.fetch(target, { ...init, dispatcher: agent }), close: () => { agent.close().catch(() => {}); } }; }
    catch (e) { agent.close().catch(() => {}); throw e; }
  }
  const jobs = new Map(); // `${changeId}:${fn}` -> { job, signature }

  function secretsFor(cfg, host) {
    const out = {};
    for (const [name, def] of Object.entries((cfg.functions && cfg.functions.secrets) || {})) {
      // "env:NAME" and "file:/path" keep secret values out of liquid.config.json
      const value = resolveRef(typeof def === 'string' ? def : def && def.value);
      const hosts = typeof def === 'object' && def && def.hosts ? def.hosts : null;
      if (value && (!hosts || hosts.some((h) => h === host || (h.startsWith('*.') && host.endsWith(h.slice(1)))))) out[name] = value;
    }
    return out;
  }
  const allSecretValues = (cfg) => Object.values((cfg.functions && cfg.functions.secrets) || {}).map((d) => resolveRef(typeof d === 'string' ? d : d && d.value)).filter((v) => v && v.length >= 4);

  // Email: "outbox" (kept for the dashboard, shown to the person as a notification), Resend, SMTP (any provider:
  // Office 365, Google Workspace, Amazon SES, SendGrid, Postmark, Mailgun…), or a webhook to your own backend,
  // signed with X-Liquid-Signature (HMAC-SHA256 of the body) so it can check the call came from Liquid.
  const transports = new Map();
  function smtpTransport(e) {
    const key = JSON.stringify([e.smtp]);
    if (!transports.has(key)) {
      transports.set(key, import('nodemailer').then(({ default: nodemailer }) => {
        const s = typeof e.smtp === 'string' ? resolveRef(e.smtp) : { ...e.smtp, auth: e.smtp && e.smtp.auth ? { user: resolveRef(e.smtp.auth.user), pass: resolveRef(e.smtp.auth.pass) } : undefined };
        return nodemailer.createTransport(s);
      }));
    }
    return transports.get(key);
  }
  async function deliverEmail(cfg, row) {
    const e = cfg.email || {};
    try {
      if (e.provider === 'resend' && e.resendApiKey) {
        const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${resolveRef(e.resendApiKey)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: e.from, to: [row.to_addr], subject: row.subject, text: row.text || undefined, html: row.html || undefined }), signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
      } else if (e.provider === 'smtp' && e.smtp) {
        const t = await smtpTransport(e);
        await t.sendMail({ from: e.from, to: row.to_addr, subject: row.subject, text: row.text || undefined, html: row.html || undefined });
      } else if (e.provider === 'webhook' && e.webhook) {
        const body = JSON.stringify({ to: row.to_addr, from: e.from, subject: row.subject, text: row.text, html: row.html, id: row.id, project: row.project, userId: row.user_id });
        const secret = resolveRef(e.webhookSecret) || cfg.identity.secret;
        const ts = Date.now();
        const headers = { 'Content-Type': 'application/json', ...(secret ? { 'X-Liquid-Timestamp': String(ts), 'X-Liquid-Signature': crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') } : {}) };
        const res = await fetch(resolveRef(e.webhook), { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`webhook ${res.status}`);
      } else {
        await db.run("UPDATE outbox SET status = 'stored' WHERE id = ?", row.id);
        return;
      }
      await db.run("UPDATE outbox SET status = 'sent', error = NULL WHERE id = ?", row.id);
    } catch (err) {
      await db.run("UPDATE outbox SET status = 'failed', error = ?, attempts = COALESCE(attempts, 0) + 1 WHERE id = ?", String(err.message || err).slice(0, 500), row.id);
    }
  }
  // Failed emails are tried again (5, 30 and 120 minutes later) by whichever server claims the retry.
  async function retryEmails() {
    const rows = await db.all("SELECT * FROM outbox WHERE status = 'failed' AND COALESCE(attempts, 0) < 4 AND created_at > ? ORDER BY created_at LIMIT 50", now() - 86400000);
    const waits = [0, 5, 30, 120];
    for (const row of rows) {
      const a = row.attempts || 1;
      if (now() - row.created_at < waits[Math.min(a, 3)] * 60000) continue;
      if (!(await db.claim(`email:${row.id}:${a}`, cluster ? cluster.id : null))) continue;
      const cfg = cfgFor(row.project);
      if (cfg) await deliverEmail(cfg, row);
    }
  }
  if (cluster) cluster.every(60000, retryEmails, 'email retry');

  async function notify(project, userId, { title, body, source, changeId }) {
    const n = { id: uid('ntf_'), title: String(title).slice(0, 200), body: String(body || '').slice(0, 4000), source: source || 'Liquid', changeId: changeId || null, read: false, createdAt: now() };
    await db.run('INSERT INTO notifications (id, project, user_id, title, body, source, change_id, read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)', n.id, project, userId, n.title, n.body, n.source, n.changeId, n.createdAt);
    pushUser(project, userId, 'notification', n);
    return n;
  }

  // every ctx.* call first checks that the project isn't paused (a pause stops a function that is already running too)
  const guarded = (project, obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'function') obj[k] = (...a) => (pausedAll(project) ? Promise.reject(pausedError()) : v(...a));
      else if (v && typeof v === 'object' && !Array.isArray(v)) guarded(project, v);
    }
    return obj;
  };
  function makeHost(opts) { return guarded(opts.project, hostFor(opts)); }
  function hostFor({ project, user, person = null, owner = false, changeId, changeTitle, dryRun, captured }) {
    const cfg = cfgFor(project);
    const fcfg = cfg.functions || {};
    const overlay = new Map();
    const storeKey = (k) => String(k).slice(0, 200);
    return {
      async fetch(url, opts = {}, { maxBytes, timeoutMs }) {
        let u;
        try { u = new URL(url); } catch (_) { throw new Error(`invalid URL ${url}`); }
        if (!/^https?:$/.test(u.protocol)) throw new Error('only http and https URLs are allowed');
        const allow = fcfg.allowHosts || [];
        if (!hostAllowed(u, allow)) throw new Error(`host ${u.host} is not on this app's allowlist (${allow.join(', ') || 'empty'})`);
        if (isSelf(cfg, u)) throw new Error('server functions cannot call this Liquid server itself');
        let method = String(opts.method || 'GET').toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) throw new Error(`method ${method} not allowed`);
        // Header names the project's identity settings trust (identity.trustedHeaders, identity.header) are stripped too.
        const trusted = identityHeaderNames(cfg);
        const given = Object.entries(opts.headers || {}).filter(([k]) => !/^(host|cookie|connection|content-length|transfer-encoding)$/i.test(k) && !IDENTITY_HEADER.test(k) && !trusted.has(String(k).toLowerCase()));
        if (/\{\{secret:/.test(url) || /\{\{secret:/.test(String(opts.body || ''))) throw new Error('secrets can only be used in headers');
        // Headers for one hop: secrets are filled in for that hop's host. Once a redirect leaves the first origin
        // (scheme, host and port: https -> http on the same host would send them in clear), the secret-bearing headers
        // and Authorization are left out for the rest of the chain, even if it comes back (A -> B -> A would otherwise
        // send A's secret to a path B chose).
        let leftOrigin = false;
        const headersFor = (target) => {
          const out = {};
          if (target.origin !== u.origin) leftOrigin = true;
          const secrets = secretsFor(cfg, target.host);
          for (const [k, v] of given) {
            const sv = String(v);
            const usesSecret = /\{\{secret:/.test(sv);
            if (leftOrigin && (usesSecret || /^(proxy-)?authorization$/i.test(k))) continue;
            out[k] = sv.replace(/\{\{secret:([A-Za-z0-9_]+)\}\}/g, (_, n) => { if (!(n in secrets)) throw new Error(`secret ${n} is not configured for ${target.host}`); return secrets[n]; });
          }
          return out;
        };
        let body = opts.body;
        const jsonBody = body != null && typeof body !== 'string';
        if (jsonBody) body = JSON.stringify(body);
        let current = u; let res; let closeHop = () => {};
        const signal = AbortSignal.timeout(timeoutMs);
        try {
          for (let hop = 0; hop < 4; hop++) {
            const headers = headersFor(current);
            if (jsonBody && body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
            const address = await pinned(cfg, current, allow);
            const hopRes = await fetchPinned(current, address, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body, redirect: 'manual', signal });
            res = hopRes.res; closeHop = hopRes.close;
            if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
              const next = new URL(res.headers.get('location'), current);
              if (!/^https?:$/.test(next.protocol) || !hostAllowed(next, allow)) throw new Error(`redirect to ${next.host} is not allowed`);
              if (isSelf(cfg, next)) throw new Error('server functions cannot call this Liquid server itself');
              try { await res.body?.cancel(); } catch (_) {}
              closeHop(); closeHop = () => {};
              // As browsers do: 303, and 301/302 after a POST, continue as a GET without the body.
              if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) { method = method === 'HEAD' ? 'HEAD' : 'GET'; body = undefined; }
              current = next; continue;
            }
            break;
          }
        } catch (e) { closeHop(); throw e; }
        let text;
        try { text = await readCapped(res, maxBytes, current.host); } finally { closeHop(); }
        const mask = (v) => { let x = v; for (const s of allSecretValues(cfg)) x = x.split(s).join('[secret]'); return x; };
        text = mask(text);
        const outHeaders = { 'content-type': res.headers.get('content-type') || '' };
        for (const [k, v] of res.headers) if (SAFE_RESPONSE_HEADER.test(k)) outHeaders[k.toLowerCase()] = mask(String(v).slice(0, 2000));
        return { ok: res.ok, status: res.status, url: String(current), headers: outHeaders, body: text };
      },
      store: {
        async get(k) {
          const key = storeKey(k);
          if (dryRun && overlay.has(key)) return overlay.get(key);
          const r = await db.get('SELECT value FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', project, user.id, changeId, key);
          return r ? pj(r.value) : null;
        },
        async set(k, v) {
          const key = storeKey(k); const val = j(v ?? null);
          if (val.length > 100_000) throw new Error('store values are limited to 100 KB');
          if (dryRun) { overlay.set(key, v); captured.store.push({ key, value: v }); return true; }
          await db.run('INSERT INTO store (project, user_id, change_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', project, user.id, changeId, key, val, now());
          pushUser(project, user.id, 'store', { changeId, key, value: v });
          return true;
        },
        async delete(k) {
          const key = storeKey(k);
          if (dryRun) { overlay.set(key, null); captured.store.push({ key, deleted: true }); return true; }
          await db.run('DELETE FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', project, user.id, changeId, key);
          pushUser(project, user.id, 'store', { changeId, key, value: undefined });
          return true;
        },
        async list(prefix = '') {
          const rows = await db.all("SELECT key, value FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key LIKE ? ESCAPE '\\' ORDER BY key LIMIT 500", project, user.id, changeId, `${String(prefix).replace(/[\\%_]/g, '\\$&')}%`);
          const out = new Map(rows.map((r) => [r.key, pj(r.value)]));
          if (dryRun) for (const [k, v] of overlay) if (k.startsWith(prefix)) { if (v === null) out.delete(k); else out.set(k, v); }
          return Array.from(out, ([key, value]) => ({ key, value }));
        },
      },
      app: {
        async list() { return (cfg.capabilities || []).map((c) => ({ name: c.name, method: c.method || 'GET', description: c.description || '' })); },
        async get(name, params, opts) { return callCapability(cfg, name, params, user, 'get', opts); },
        async call(name, args, opts) {
          if (dryRun) { captured.actions.push({ name, args }); return { dryRun: true, note: 'App actions are not performed in tests.' }; }
          return callCapability(cfg, name, args, user, 'call', opts);
        },
      },
      async db(name, op) {
        if (!data) throw new Error('data connectors are not available');
        const r = await data.run(project, { user: person || user, owner, changeId: changeId === 'test' ? null : changeId, dryRun, source: 'server function' }, String(name), op || {});
        if (dryRun && ['insert', 'update', 'delete'].includes(op && op.kind)) captured.data = (captured.data || []).concat([{ connector: name, kind: op.kind, table: op.table, count: r.count }]);
        return r;
      },
      async notify(title, body) {
        if (dryRun) { captured.notifications.push({ title, body }); return { simulated: true }; }
        await notify(project, user.id, { title, body, source: changeTitle, changeId });
        return { sent: true };
      },
      async email(msg) {
        const subject = String(msg.subject || '').trim(); const text = msg.text == null ? '' : String(msg.text); const html = msg.html == null ? '' : String(msg.html);
        if (!subject) throw new Error('email needs a subject');
        if (!text && !html) throw new Error('email needs text or html');
        if (msg.to && msg.to !== user.email) throw new Error('server functions can only email the person who owns the change');
        if (!user.email) throw new Error('no email address is known for this person (the app does not pass one to Liquid)');
        if (dryRun) { captured.emails.push({ to: user.email, subject, text: text.slice(0, 500) }); return { simulated: true, to: user.email }; }
        const since = now() - 86400000;
        const count = ((await db.get('SELECT COUNT(*) AS n FROM outbox WHERE project = ? AND user_id = ? AND created_at > ?', project, user.id, since)) || {}).n || 0;
        if (count >= (fcfg.maxEmailsPerDay || 20)) throw new Error('daily email limit reached for this person');
        const row = { id: uid('eml_'), to_addr: user.email, subject: subject.slice(0, 200), text: text.slice(0, 50000), html: html.slice(0, 100000) };
        await db.run('INSERT INTO outbox (id, project, user_id, to_addr, subject, text, html, change_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', row.id, project, user.id, row.to_addr, row.subject, row.text, row.html, changeId, 'queued', now());
        await deliverEmail(cfg, row);
        const status = ((await db.get('SELECT status FROM outbox WHERE id = ?', row.id)) || {}).status;
        if (status === 'stored') await notify(project, user.id, { title: `Email: ${row.subject}`, body: text || html.replace(/<[^>]+>/g, ' '), source: changeTitle, changeId });
        return { sent: status === 'sent', status, to: user.email };
      },
    };
  }

  // opts (from the sandbox): maxBytes, the most of an answer to read; stretch(ms), which lets the function's own wall
  // clock wait for this call's timeout.
  async function callCapability(cfg, name, payload, user, kind, { maxBytes = 1_000_000, stretch = null, timeoutMs: overrideMs = null } = {}) {
    const cap = (cfg.capabilities || []).find((c) => c.name === name);
    if (!cap) throw new Error(`the app has no server capability "${name}". Available: ${(cfg.capabilities || []).map((c) => c.name).join(', ') || 'none'}`);
    // Signed with backendSecret (LIQUID_BACKEND_SECRET) when set: a secret your backend only uses to verify Liquid,
    // which can't mint user tokens. identity.secret (LIQUID_SECRET) otherwise, as before.
    const secret = resolveRef(cfg.backendSecret) || cfg.identity.secret;
    if (!secret) throw new Error('server capabilities need a shared secret so the app can verify Liquid\'s requests: set LIQUID_BACKEND_SECRET (backendSecret), or LIQUID_SECRET');
    const method = String(cap.method || (kind === 'call' ? 'POST' : 'GET')).toUpperCase();
    const url = new URL(cap.url);
    let body = '';
    if (method === 'GET') { for (const [k, v] of Object.entries(payload || {})) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    else body = JSON.stringify(payload || {});
    const timeoutMs = Math.min(Number(overrideMs) || Number(cap.timeoutMs) || 8000, 60000);
    if (stretch) stretch(timeoutMs + 2000);
    // X-Liquid-Request-Id (signed by v3) is unique per call: a backend can record it to recognise a repeat.
    const requestId = `lq_${crypto.randomUUID()}`;
    const headers = { ...signRequest(secret, { userId: user.id, body, method, path: url.pathname + url.search, email: user.email, tenant: user.tenant, name: user.name, requestId }), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) };
    let res;
    try { res = await fetch(url, { method, headers, body: body || undefined, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }); } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error(`${name} did not answer within ${timeoutMs} ms (the capability's timeoutMs)${method === 'GET' ? '' : `; it may still have completed (request id ${requestId})`}`);
      throw new Error(`${name} could not be reached: ${(e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || e}`);
    }
    // Redirects are not followed: the signature covers the path Liquid called, and for a capability a redirect almost
    // always means a sign-in page or a trailing-slash rewrite, which used to come back as a successful answer.
    if (res.status >= 300 && res.status < 400) {
      try { await res.body?.cancel(); } catch (_) {}
      throw new Error(`${name} answered ${res.status}, a redirect${res.headers.get('location') ? ` to ${String(res.headers.get('location')).slice(0, 200)}` : ''}; Liquid does not follow redirects for capabilities: set the capability's url to the final address (check for a sign-in page or a trailing slash)`);
    }
    const text = await readCapped(res, maxBytes, name);
    if (!res.ok) {
      const ra = res.headers.get('retry-after');
      const busy = res.status === 429 || res.status === 503 ? (ra ? ` (busy; try again in ${/^\d+$/.test(ra.trim()) ? `${ra.trim()} s` : ra.trim().slice(0, 40)})` : ' (busy or rate limited; try again later)') : '';
      throw new Error(`${name} failed with ${res.status}${busy}: ${text.slice(0, 200)}`);
    }
    try { return JSON.parse(text); } catch (_) { return text; }
  }

  async function userRow(project, userId) {
    return (await db.get('SELECT * FROM users WHERE project = ? AND id = ?', project, userId)) || { id: userId, name: userId };
  }

  async function invoke({ project, userId, changeId, name, input = null, trigger = 'call', version = null, code = null, dryRun = false }) {
    const cfg = cfgFor(project);
    if (!cfg.functions || cfg.functions.enabled === false) throw Object.assign(new Error('server functions are turned off for this project'), { status: 403 });
    if (pausedAll(project)) throw pausedError();
    const c = changeId ? await changes.get(changeId) : null;
    let fnCode = code;
    if (!fnCode) {
      if (!c) throw Object.assign(new Error('no such change'), { status: 404 });
      const v = await changes.versionOf(changeId, version || c.current_version || (await changes.latestVersionNumber(changeId)));
      const fn = v && v.server.find((f) => f.name === name);
      if (!fn) throw Object.assign(new Error(`this change has no server function "${name}"`), { status: 404 });
      fnCode = fn.code;
    }
    const u = await userRow(project, userId);
    const user = { id: u.id, name: u.name || u.id, email: u.email || null, tenant: u.tenant || null, timezone: u.timezone || cfg.functions.defaultTimezone || 'UTC' };
    const captured = { emails: [], notifications: [], store: [], actions: [] };
    // The owner role and token claims stored at the person's last sign-in can be out of date: a role removed in the
    // sign-in provider, an account switched off. A scheduled run for someone who hasn't signed in for
    // functions.staleAfterDays (30; 0 turns this off) runs without them: as a plain person, so owners-only connectors
    // and claim-scoped rows are refused until they sign in again. Owners listed in the config stay owners.
    const staleDays = cfg.functions.staleAfterDays == null ? 30 : Number(cfg.functions.staleAfterDays) || 0;
    const stale = trigger === 'schedule' && staleDays > 0 && !(Number(u.last_seen) > now() - staleDays * 86400000);
    const owner = (!stale && !!u.owner) || ((cfg.identity && cfg.identity.owners) || []).includes(u.id);
    // Previews (a version that is not live yet) never write real data either.
    let person = personOf ? await personOf(project, userId) : null;
    if (stale && person) person = { ...person, claims: null, owner: false };
    const host = makeHost({ project, user, person, owner, changeId: changeId || 'test', changeTitle: c ? c.title : 'Test', dryRun: dryRun || trigger === 'preview', captured });
    const r = await runFunction({ code: fnCode, name, input, user, change: { id: changeId, title: c ? c.title : '' }, host, limits: cfg.functions.limits || {} });
    if (stale) r.logs = [{ level: 'warn', text: `ran without the owner role and token claims: ${user.name} has not signed in for ${staleDays} days (functions.staleAfterDays)`, at: 0 }, ...(r.logs || [])];
    if (onRun) { try { onRun({ trigger, ok: r.ok, ms: r.ms, dryRun: !!dryRun }); } catch (_) {} }
    if (!dryRun) {
      await db.run('INSERT INTO fn_runs (id, project, user_id, change_id, name, trigger, status, ms, logs, error, result, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        uid('fnr_'), project, userId, changeId, name, trigger, r.ok ? 'ok' : 'error', r.ms, j(r.logs), r.error || null, r.ok ? j(r.result)?.slice(0, 4000) : null, now());
    }
    return dryRun ? { ...r, simulated: captured } : r;
  }

  // ---------- schedules ----------
  // Every server keeps the jobs in memory, but each firing is claimed in the database first, so with several servers
  // a job runs once. Edits on one server reach the others over the cluster bus, and a periodic resync catches anything
  // missed.
  const SCHEDULED_ROWS = "SELECT c.id, c.project, c.user_id, c.title, c.current_version, c.has_schedule, v.server FROM changes c JOIN versions v ON v.change_id = c.id AND v.version = c.current_version WHERE c.scope = 'user' AND c.enabled = 1 AND c.status IN ('active','broken','repairing') AND c.current_version IS NOT NULL";
  const MIN_INTERVAL_MS = 60000;

  // One timer for every schedule on this server: each scheduled function's next firing sits in a min-heap, and only
  // the parsed patterns are kept, one per distinct pattern and time zone (a croner object holds ~80 KB; one per job
  // made 10,000 schedules cost 800 MB on every server; most people share a handful of patterns). Heap entries of
  // stopped or re-planned jobs are skipped (gen).
  const heap = []; let genSeq = 0; let timer = null; let timerAt = Infinity;
  const patterns = new Map(); // `${pattern}|${timezone}` -> Cron without a callback (it only computes times)
  const cronFor = (pattern, timezone) => {
    const k = `${pattern}|${timezone}`; let c = patterns.get(k);
    if (c) { patterns.delete(k); patterns.set(k, c); return c; }
    c = new Cron(pattern, { timezone });
    patterns.set(k, c); if (patterns.size > 500) patterns.delete(patterns.keys().next().value);
    return c;
  };
  const up = (i) => { while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const down = (i) => { for (;;) { const l = 2 * i + 1; const r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) return; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } };
  const heapPush = (e) => { heap.push(e); up(heap.length - 1); };
  const heapPop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; down(0); } return top; };
  function arm() {
    // stale entries pile up when schedules are re-planned often: rebuild from the live jobs now and then
    if (heap.length > 2 * jobs.size + 256) { heap.length = 0; for (const [key, j2] of jobs) if (j2.next) heap.push([j2.next, key, j2.gen]); for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i); }
    if (!heap.length) { if (timer) { clearTimeout(timer); timer = null; timerAt = Infinity; } return; }
    const due = Math.min(heap[0][0], Date.now() + 60000); // at least once a minute: long timeouts and clock changes
    if (timer && timerAt <= due) return;
    if (timer) clearTimeout(timer);
    timerAt = due; timer = setTimeout(tick, Math.max(0, due - Date.now())); timer.unref?.();
  }
  function tick() {
    timer = null; timerAt = Infinity;
    const t = Date.now();
    while (heap.length && heap[0][0] <= t) {
      const [at, key, gen] = heapPop();
      const j2 = jobs.get(key);
      if (!j2 || j2.gen !== gen) continue;
      // the next one after this (or after now, if the server was asleep: missed firings are not caught up)
      let n = null; try { n = cronFor(j2.pattern, j2.timezone).nextRun(new Date(Math.max(at, t) + 1000)); } catch (_) {}
      j2.next = n ? n.getTime() : null;
      if (j2.next) heapPush([j2.next, key, gen]);
      if (j2.running) continue; // the previous firing of this function is still going
      j2.running = true;
      fire(j2.row, j2.fn).catch((e) => log.error('[liquid] schedule error', e)).finally(() => { j2.running = false; });
    }
    arm();
  }
  function stopJobs(changeId) {
    for (const key of Array.from(jobs.keys())) if (key.startsWith(`${changeId}:`)) jobs.delete(key);
  }

  // Scheduled functions share a few slots per server (limits.maxConcurrentScheduled), and each firing waits a random
  // moment within its minute (functions.scheduleJitterMs), so "every weekday at 9:00" for thousands of people is a
  // steady trickle rather than one burst of sandboxes (each holds WebAssembly memory that is never given back).
  let schedActive = 0; const schedWaiting = [];
  const schedAcquire = (limit) => new Promise((resolve) => { if (schedActive < limit) { schedActive++; resolve(); } else schedWaiting.push(resolve); });
  const schedRelease = () => { const next = schedWaiting.shift(); if (next) next(); else schedActive--; };
  async function fire(c, fn) {
    // one firing per minute slot across every server sharing this database
    const slot = Math.floor(Date.now() / MIN_INTERVAL_MS);
    // paused completely: this firing is skipped (the schedule stays; the next one checks again)
    if (pausedAll(c.project)) return;
    const cfg0 = cfgFor(c.project) || {};
    const jv = cfg0.functions && cfg0.functions.scheduleJitterMs;
    const jitter = jv == null ? 15000 : Math.max(0, Number(jv) || 0);
    if (jitter) await new Promise((r) => { const tm = setTimeout(r, Math.floor(Math.random() * Math.min(jitter, 50000))); tm.unref?.(); });
    if (pausedAll(c.project) || !(await db.claim(`fire:${c.id}:${fn.name}:${slot}`, cluster ? cluster.id : null))) return;
    await schedAcquire(Math.max(1, Number(cfg0.limits && cfg0.limits.maxConcurrentScheduled) || 8));
    try { await fireNow(c, fn); } finally { schedRelease(); }
  }
  async function fireNow(c, fn) {
    // the change may have been switched off or edited on another server since this job was set up
    const cur = await db.get(`${SCHEDULED_ROWS} AND c.id = ?`, c.id);
    const still = cur && (pj(cur.server, []) || []).find((f) => f.name === fn.name && f.schedule === fn.schedule);
    if (!still) { await scheduleLocal(c.id); return; }
    try {
      const r = await invoke({ project: c.project, userId: c.user_id, changeId: c.id, name: fn.name, trigger: 'schedule' });
      if (!r.ok) await notify(c.project, c.user_id, { title: `“${c.title}” could not run`, body: r.error, source: brandName(cfgFor(c.project)), changeId: c.id });
    } catch (e) { log.error('[liquid] scheduled function failed', e.message); }
  }

  async function addJobs(row) {
    const cfg = cfgFor(row.project);
    if (!cfg || !cfg.functions || cfg.functions.enabled === false) return [];
    const fns = (pj(row.server, []) || []).filter((f) => f && f.schedule);
    if (!fns.length) return [];
    const u = await userRow(row.project, row.user_id);
    const out = [];
    for (const fn of fns) {
      const timezone = fn.timezone || u.timezone || cfg.functions.defaultTimezone || 'UTC';
      const signature = `${row.current_version}|${fn.schedule}|${timezone}`;
      const key = `${row.id}:${fn.name}`;
      const have = jobs.get(key);
      if (have && have.signature === signature) { out.push({ name: fn.name, schedule: fn.schedule, timezone, next: have.next ? new Date(have.next).toISOString() : null }); continue; }
      if (have) jobs.delete(key);
      try {
        const cron = cronFor(fn.schedule, timezone);
        const a = cron.nextRun(); const b = a && cron.nextRuns(2)[1];
        if (a && b && b - a < MIN_INTERVAL_MS) { log.warn(`[liquid] schedule "${fn.schedule}" runs more than once a minute; ignored`); continue; }
        const job = { signature, pattern: fn.schedule, timezone, project: row.project, title: row.title, userId: row.user_id, changeId: row.id, name: fn.name, row, fn, next: a ? a.getTime() : null, gen: ++genSeq, running: false };
        jobs.set(key, job);
        if (job.next) { heapPush([job.next, key, job.gen]); arm(); }
        out.push({ name: fn.name, schedule: fn.schedule, timezone, next: a ? a.toISOString() : null });
      } catch (e) { log.error('[liquid] bad schedule', fn.schedule, e.message); }
    }
    return out;
  }

  async function scheduleLocal(changeId) {
    const row = await db.get(`${SCHEDULED_ROWS} AND c.id = ?`, changeId);
    if (!row) { stopJobs(changeId); return []; }
    const keep = new Set((pj(row.server, []) || []).filter((f) => f && f.schedule).map((f) => `${changeId}:${f.name}`));
    for (const key of Array.from(jobs.keys())) if (key.startsWith(`${changeId}:`) && !keep.has(key)) jobs.delete(key);
    // The periodic resync (scheduleAll) only reads changes flagged has_schedule. A change saved by an older server
    // during a rolling upgrade has no flag (or 0), and its jobs would stop at the next resync: flag it when found.
    if (keep.size && Number(row.has_schedule) !== 1) await db.run('UPDATE changes SET has_schedule = 1 WHERE id = ?', changeId).catch(() => {});
    return addJobs(row);
  }

  async function schedule(changeId) {
    const out = await scheduleLocal(changeId);
    if (cluster) cluster.publish('schedule', { changeId }).catch(() => {});
    return out;
  }
  async function unschedule(changeId) {
    stopJobs(changeId);
    if (cluster) cluster.publish('schedule', { changeId, stop: true }).catch(() => {});
  }
  if (cluster) cluster.on('schedule', (m, meta) => { if (!meta.local) return m.stop ? stopJobs(m.changeId) : scheduleLocal(m.changeId); });

  async function scheduleAll() {
    const rows = await db.all(`${SCHEDULED_ROWS} AND c.has_schedule = 1`);
    const seen = new Set();
    for (const r of rows) { seen.add(r.id); await addJobs(r); }
    for (const [key, j2] of Array.from(jobs)) if (!seen.has(j2.changeId)) jobs.delete(key);
    arm();
    return jobs.size;
  }

  function listSchedules(project) {
    const out = [];
    for (const j2 of jobs.values()) {
      if (project && j2.project !== project) continue;
      out.push({ changeId: j2.changeId, name: j2.name, title: j2.title, userId: j2.userId, pattern: j2.pattern, next: j2.next ? new Date(j2.next).toISOString() : null });
    }
    return out;
  }
  function countSchedules(project) { let n = 0; for (const j2 of jobs.values()) if (!project || j2.project === project) n++; return n; }

  function stopAll() { jobs.clear(); heap.length = 0; if (timer) { clearTimeout(timer); timer = null; timerAt = Infinity; } }

  // A person removed from the app (left the company, account closed): their stored owner role and claims are dropped
  // and their scheduled changes are switched off, on every server, so nothing keeps running with what they once had.
  // Their changes and data stay (erasing them is a separate step); signing in again brings back a fresh role and
  // claims, and they can switch the changes back on.
  async function deprovision(project, userId) {
    await db.run('UPDATE users SET owner = 0, claims = NULL WHERE project = ? AND id = ?', project, userId);
    const rows = await db.all(`${SCHEDULED_ROWS} AND c.project = ? AND c.user_id = ?`, project, userId);
    const scheduled = rows.filter((r) => (pj(r.server, []) || []).some((f) => f && f.schedule));
    for (const r of scheduled) { await db.run('UPDATE changes SET enabled = 0, updated_at = ? WHERE id = ?', now(), r.id); await unschedule(r.id); }
    return { schedulesStopped: scheduled.length, changes: scheduled.map((r) => r.id) };
  }

  // A capability called as one person (signed like ctx.app calls), outside any function: the context capability that
  // adds instructions to a run, and the agent's app_* tools. timeoutMs overrides the capability's own.
  async function callAs(project, name, payload, userId, { timeoutMs = null, maxBytes = 1_000_000 } = {}) {
    const cfg = cfgFor(project);
    const u = await userRow(project, userId);
    return callCapability(cfg, name, payload, { id: u.id, name: u.name || u.id, email: u.email || null, tenant: u.tenant || null }, 'get', { maxBytes, timeoutMs });
  }

  return { invoke, schedule, unschedule, scheduleAll, listSchedules, countSchedules, stopAll, notify, deprovision, callAs };
}
