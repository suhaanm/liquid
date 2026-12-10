// Changes and their versions.
import crypto from 'node:crypto';
import { uid, now, j, pj } from './db.js';
import { inAudience, audienceUsesRules } from './policy.js';

const VERSION_COLS = 'v.version AS v_version, v.css AS v_css, v.js AS v_js, v.routes AS v_routes, v.anchors AS v_anchors, v.checks AS v_checks, v.server AS v_server, v.summary AS v_summary, v.verified AS v_verified';
const VISIBLE = "('active','broken','repairing','needs-attention')";

// codeSecret: signs the address of a version that isn't live (codeUrl), so /v1/code serves drafts and older versions
// only to browsers that were sent that address (for an hour).
export const LIVE_STATUSES = ['active', 'broken', 'repairing', 'needs-attention'];
const CODE_URL_TTL_S = 3600;

export function createChangeStore(db, { codeSecret = null } = {}) {
  // ---------- code addresses (GET /v1/code/:id/:version.mjs) ----------
  // The live version of a change (its current version while it is active, broken, repairing or needs attention: what
  // page loads run) is served to anyone who has the address; any other version (a preview, an older or a waiting one)
  // only with ?k=<expiry>.<signature>, valid for an hour.
  const codeSig = (id, version, exp) => crypto.createHmac('sha256', String(codeSecret || '')).update(`code\u0000${id}\u0000${version}\u0000${exp}`).digest('base64url').slice(0, 22);
  const isLive = (row, version) => !!row && Number(row.current_version) === Number(version) && LIVE_STATUSES.includes(row.status);
  // the address of a version, relative to the server's base URL; row: the change row when the caller has it
  function codeUrl(id, version, row = null) {
    const path = `/v1/code/${encodeURIComponent(id)}/${encodeURIComponent(version)}.mjs`;
    if (!codeSecret || (row && isLive(row, version))) return path;
    const exp = Math.floor(Date.now() / 1000) + CODE_URL_TTL_S;
    return `${path}?k=${exp.toString(36)}.${codeSig(id, version, exp)}`;
  }
  function codeKeyOk(id, version, k) {
    const m = /^([0-9a-z]{1,10})\.([\w-]{22})$/.exec(String(k || ''));
    if (!m || !codeSecret) return false;
    const exp = parseInt(m[1], 36);
    if (!(exp * 1000 > Date.now()) || exp * 1000 > Date.now() + (CODE_URL_TTL_S + 300) * 1000) return false;
    const want = Buffer.from(codeSig(id, version, exp)); const got = Buffer.from(m[2]);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
  const inflateVersion = (v) => ({
    version: v.version, css: v.css || '', js: v.js || '', routes: pj(v.routes, ['**']), anchors: pj(v.anchors, []), checks: pj(v.checks, []),
    server: pj(v.server, []), summary: v.summary || '', reason: v.reason || '', verified: !!v.verified, report: pj(v.report, null), runId: v.run_id, createdAt: v.created_at,
  });
  // A change row joined with its current version (columns prefixed v_), without a second query.
  const joinedVersion = (c) => (c.v_version == null ? null : inflateVersion({ version: c.v_version, css: c.v_css, js: c.v_js, routes: c.v_routes, anchors: c.v_anchors, checks: c.v_checks, server: c.v_server, summary: c.v_summary, verified: c.v_verified }));
  const versionOf = async (changeId, version) => {
    const v = await db.get('SELECT * FROM versions WHERE change_id = ? AND version = ?', changeId, version);
    return v ? inflateVersion(v) : null;
  };
  const get = (id) => db.get('SELECT * FROM changes WHERE id = ?', id);
  const latestVersionNumber = async (id, q = db) => ((await q.get('SELECT MAX(version) AS v FROM versions WHERE change_id = ?', id)) || {}).v || 0;

  function shape(c, v, hidden = false) {
    return {
      id: c.id, title: c.title, summary: c.summary || (v && v.summary) || '', intent: c.intent || '', scope: c.scope, status: c.status, enabled: !!c.enabled, hidden,
      userId: c.user_id, tenant: c.tenant || null, suggested: !!c.suggested, sourceChange: c.source_change || null, createdAt: c.created_at, updatedAt: c.updated_at, lastUrl: c.last_url || null,
      version: v ? { version: v.version, css: v.css, js: v.js, routes: v.routes, anchors: v.anchors, checks: v.checks, server: v.server, verified: v.verified } : null,
      ...(v ? { codeUrl: codeUrl(c.id, v.version, c) } : {}),
    };
  }
  async function serialize(c, { hidden = false, version = null } = {}) {
    const v = version || joinedVersion(c) || (c.current_version ? await versionOf(c.id, c.current_version) : null);
    return shape(c, v, hidden);
  }
  // Global changes reach everyone in the project, or, in a multi-tenant app, everyone in one tenant.
  const tenantClause = (tenant) => (tenant ? ' AND (c.tenant IS NULL OR c.tenant = ?)' : ' AND c.tenant IS NULL');
  // The changes for everyone of a project (and tenant), serialised lazily, for GLOBAL_TTL ms at most.
  const GLOBAL_TTL = 15000;
  const globalCache = new Map(); // `${project}\u0000${tenant}` -> { at, p: Promise<[{ c, v, audience, json }]> }
  // fresh: { after, change } from a push's stamp and id (GET /v1/changes?after=&change=). Another server's push can
  // reach the browser before the message that clears this server's copy: a copy that has that change older than the
  // stamp (or, without a change id, was read before the stamp) is read again, once per push.
  async function globalsFor(project, tenant, fresh = null) {
    const key = `${project}\u0000${tenant || ''}`;
    const hit = globalCache.get(key);
    const tag = fresh && fresh.after ? `${fresh.change || ''}@${fresh.after}` : null;
    if (hit && now() - hit.at < GLOBAL_TTL) {
      if (!tag || hit.checked.has(tag)) return hit.p;
      const rows = await hit.p.catch(() => null);
      const x = rows && fresh.change ? rows.find((g) => g.c.id === fresh.change) : null;
      const current = rows && (x ? Number(x.c.updated_at) >= fresh.after : hit.at > fresh.after + 1000);
      if (current) { if (hit.checked.size < 1000) hit.checked.add(tag); return hit.p; }
    }
    // (sig: what the list part is made of, ids and stamps: the ETag comes from it, and a re-read that finds the same
    // keeps the serialised and gzipped list built from the last one; stamp: the newest updatedAt)
    const prev = hit ? hit.p.catch(() => null) : null;
    const p = db.all(`SELECT c.*, ${VERSION_COLS} FROM changes c LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
      WHERE c.project = ? AND c.scope = 'global' AND c.enabled = 1 AND c.status IN ${VISIBLE}${tenantClause(tenant)} ORDER BY c.created_at`, project, ...(tenant ? [tenant] : []))
      .then(async (rows) => {
        const out = rows.map((c) => ({ c, v: joinedVersion(c), audience: pj(c.audience, null), json: [] }));
        out.sig = crypto.createHash('sha1').update(rows.map((c) => `${c.id}:${c.updated_at}:${c.current_version}:${c.status}:${c.enabled}:${c.v_verified}`).join(',')).digest('base64url').slice(0, 20);
        out.stamp = rows.reduce((m, c) => Math.max(m, Number(c.updated_at) || 0), 0);
        const old = prev ? await prev : null;
        out.shared = old && old.sig === out.sig && old.shared ? old.shared : new Map(); // paused state -> { body, gz }
        if (old && old.sig === out.sig) out.forEach((g, i) => { g.json = old[i] ? old[i].json : []; });
        return out;
      });
    globalCache.set(key, { at: now(), p, checked: new Set(tag ? [tag] : []) }); // (read after the push: current for it)
    if (globalCache.size > 2000) globalCache.delete(globalCache.keys().next().value);
    p.catch(() => { if (globalCache.get(key) && globalCache.get(key).p === p) globalCache.delete(key); });
    return p;
  }
  // A change for everyone was edited (on this server, or another one: app.js calls this when the push arrives).
  function forget(project) {
    if (project == null) { globalCache.clear(); return; }
    for (const k of globalCache.keys()) if (k.startsWith(`${project}\u0000`)) globalCache.delete(k);
  }
  // Bookkeeping keys kept per version of a change (exact keys: a LIKE over kv reads the whole table)
  const versionKeys = (changeId, versions) => versions.flatMap((v) => [`lang:${changeId}:${v}`, `soft-broken:${changeId}:${v}`, `layout:${changeId}:${v}`, `layouts-ok:${changeId}:${v}`]);
  async function dropKeys(q, keys) {
    for (let i = 0; i < keys.length; i += 200) { const part = keys.slice(i, i + 200); await q.run(`DELETE FROM kv WHERE key IN (${part.map(() => '?').join(', ')})`, ...part); }
  }

  return {
    get, versionOf, serialize, latestVersionNumber, shape, joinedVersion, codeUrl, codeKeyOk, isLive,

    // The page-load list, as the JSON body: the person's own changes (one indexed query), then the changes for everyone
    // in their project (and tenant). Those are the same for everyone there, so they are read once and kept serialised
    // for a few seconds (dropped at once when one of them changes: forget()); each person's view filters them by
    // audience (claims read once, only when an audience has rules) and marks the ones they hid.
    // skipGlobals: the changes for everyone are paused (only the person's own come)
    async listForUserJson(project, userId, tenant = null, { owner = false, claims = null, fresh = null, skipGlobals = false } = {}) {
      const [own, globals] = await Promise.all([
        db.all(`SELECT c.*, ${VERSION_COLS} FROM changes c LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
          WHERE c.project = ? AND c.user_id = ? AND c.scope = 'user' AND c.status IN ${VISIBLE} ORDER BY c.created_at`, project, userId),
        skipGlobals ? [] : globalsFor(project, tenant, fresh),
      ]);
      const parts = own.map((c) => JSON.stringify(shape(c, joinedVersion(c), false)));
      if (globals.length) {
        const hidden = new Set((await db.all('SELECT change_id FROM hidden WHERE project = ? AND user_id = ?', project, userId)).map((h) => h.change_id));
        let cl = null; const at = now();
        for (const g of globals) {
          // owners, and the person the change came from, always get it (an owner checks a rollout; the author's own copy
          // was switched off when it went to everyone)
          if (g.audience && !owner && g.c.user_id !== userId) {
            if (audienceUsesRules(g.audience) && cl == null) cl = (typeof claims === 'function' ? await claims() : claims) || {};
            if (!inAudience(g.audience, { changeId: g.c.id, userId, tenant, claims: cl, at })) continue;
          }
          const h = hidden.has(g.c.id) ? 1 : 0;
          parts.push(g.json[h] ??= JSON.stringify(shape(g.c, g.v, !!h)));
        }
      }
      return `{"changes":[${parts.join(',')}]}`;
    },
    async listForUser(project, userId, tenant = null, opts = {}) { return JSON.parse(await this.listForUserJson(project, userId, tenant, opts)).changes; },

    // GET /v1/changes, cheaply: what the person's list is made of (their own changes' ids and stamps, the changes for
    // everyone they get, which ones they hid) without serialising it, so a revalidation (If-None-Match) costs two small
    // queries and no body. key: for the ETag; stamp: for ?since= (opaque: the newest updatedAt and a digest of what they
    // hid); shared: the list is exactly the changes for everyone (nothing of their own, nothing hidden or left out), the
    // same for everyone with that copy, whose serialised and gzipped form it keeps (Map); json({ since }): the body's
    // entries (all, or those updated since), as JSON strings.
    async listView(project, userId, tenant = null, { owner = false, claims = null, fresh = null, skipGlobals = false } = {}) {
      // (the person's own changes and the changes for everyone are read at once, and awaited together: one of them
      // failing while the other is awaited used to leave an unhandled rejection, which ends an embedding process)
      const [ownLite, globals] = await Promise.all([
        db.all(`SELECT c.id, c.updated_at, c.current_version, c.status, c.enabled, v.verified AS v_verified FROM changes c LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version WHERE c.project = ? AND c.user_id = ? AND c.scope = 'user' AND c.status IN ${VISIBLE} ORDER BY c.created_at`, project, userId),
        skipGlobals ? [] : globalsFor(project, tenant, fresh),
      ]);
      const hiddenRows = globals.length ? await db.all('SELECT change_id FROM hidden WHERE project = ? AND user_id = ?', project, userId) : [];
      const hidden = new Set(hiddenRows.map((h) => h.change_id));
      let cl = null; const at = now(); const inc = []; let plain = true;
      for (const g of globals) {
        if (g.audience && !owner && g.c.user_id !== userId) {
          if (audienceUsesRules(g.audience) && cl == null) cl = (typeof claims === 'function' ? await claims() : claims) || {};
          if (!inAudience(g.audience, { changeId: g.c.id, userId, tenant, claims: cl, at })) { plain = false; continue; }
        }
        const h = hidden.has(g.c.id) ? 1 : 0; if (h) plain = false;
        inc.push([g, h]);
      }
      const hiddenIds = inc.filter(([, h]) => h).map(([g]) => g.c.id).sort();
      const hiddenSig = hiddenIds.length ? crypto.createHash('sha1').update(hiddenIds.join(',')).digest('base64url').slice(0, 10) : '0';
      const newest = Math.max(globals.stamp || 0, ...ownLite.map((o) => Number(o.updated_at) || 0));
      return {
        key: `${globals.sig || '-'}|${plain ? '*' : inc.map(([g, h]) => g.c.id + (h ? '!' : '')).join(',')}|${ownLite.map((o) => `${o.id}@${o.updated_at}@${o.current_version}@${o.status}@${o.enabled}@${o.v_verified}`).join(',')}`,
        stamp: `${newest}.${hiddenSig}`, hiddenSig,
        ids: [...ownLite.map((o) => o.id), ...inc.map(([g]) => g.c.id)],
        shared: plain && !ownLite.length && globals.shared ? globals.shared : null,
        // since: entries updated at or after it; also (a pushed change's id) and after (its stamp): those always come too
        async json({ since = null, also = null, after = null } = {}) {
          const own = ownLite.length ? await db.all(`SELECT c.*, ${VERSION_COLS} FROM changes c LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
            WHERE c.project = ? AND c.user_id = ? AND c.scope = 'user' AND c.status IN ${VISIBLE} ORDER BY c.created_at`, project, userId) : [];
          const newer = (c) => since == null || Number(c.updated_at) >= since || (also != null && c.id === also) || (after != null && Number(c.updated_at) >= after);
          return [...own.filter(newer).map((c) => JSON.stringify(shape(c, joinedVersion(c), false))), ...inc.filter(([g]) => newer(g.c)).map(([g, h]) => (g.json[h] ??= JSON.stringify(shape(g.c, g.v, !!h))))];
        },
      };
    },
    forget,

    async listForUserSummary(project, userId) {
      const rows = await db.all(`SELECT c.id, c.title, c.summary, c.enabled, v.routes AS v_routes FROM changes c LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
        WHERE c.project = ? AND c.user_id = ? AND c.scope = 'user' AND c.status IN ${VISIBLE}`, project, userId);
      return rows.map((c) => ({ id: c.id, title: c.title, summary: c.summary, routes: pj(c.v_routes, []), enabled: !!c.enabled }));
    },

    // A proposal from the agent: a new draft change, or a new (not yet current) version of an existing one.
    async saveProposal({ project, userId, changeId, change, reason, runId, intent, tenant = null }) {
      const t = now();
      return db.tx(async (q) => {
        let id = changeId;
        if (!id || !(await q.get('SELECT id FROM changes WHERE id = ?', id))) {
          id = uid('chg_');
          await q.run('INSERT INTO changes (id, project, user_id, tenant, scope, title, intent, summary, status, enabled, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
            id, project, userId, tenant, 'user', change.title, intent || '', change.summary, 'draft', t, t);
        }
        const version = (await latestVersionNumber(id, q)) + 1;
        await q.run('INSERT INTO versions (change_id, version, css, js, routes, anchors, checks, server, summary, reason, verified, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
          id, version, change.css || '', change.js || '', j(change.routes), j(change.anchors), j(change.checks), j(change.server), change.summary, reason, runId, t);
        return { id, version };
      });
    },

    async setReport(changeId, version, report) {
      await db.run('UPDATE versions SET report = ?, verified = ? WHERE change_id = ? AND version = ?', j(report), report && report.ok ? 1 : 0, changeId, version);
      // the current version's "verified" is in the change list: an edit as far as browsers' copies go
      await db.run('UPDATE changes SET updated_at = ? WHERE id = ? AND current_version = ?', now(), changeId, version);
    },

    // Make a version current (keep / restore / auto-applied repair). A person's change is switched on with it; a change
    // for everyone keeps its on/off state (an owner who switched it off, or an import marked off, decides that, not an
    // approval or a repair).
    // An automatic repair keeps the repair count (resetAttempts: false): a change that breaks again right away, for
    // instance because it works in one language or layout and not another, can't loop through paid repairs forever.
    // (v: the version, when the caller read it already; row: the change row; intent: set when the change has none yet.
    // Answers the updated row, read back by the same statement.)
    async activate(changeId, version, { title, summary, status = 'active', resetAttempts = true, v = null, row = null, intent = null } = {}) {
      v = v && Number(v.version) === Number(version) ? v : await versionOf(changeId, version);
      if (!v) throw new Error('no such version');
      const hasSchedule = Array.isArray(v.server) && v.server.some((f) => f && f.schedule) ? 1 : 0;
      const cur = await db.get('UPDATE changes SET current_version = ?, status = ?, enabled = CASE WHEN scope = \'global\' THEN enabled ELSE 1 END, summary = COALESCE(?, summary), title = COALESCE(?, title), intent = CASE WHEN COALESCE(intent, \'\') = \'\' THEN COALESCE(?, intent) ELSE intent END, repair_attempts = CASE WHEN ? = \'active\' THEN 0 ELSE repair_attempts END, has_schedule = ?, updated_at = ? WHERE id = ? RETURNING *',
        version, status, summary ?? v.summary ?? null, title ?? null, intent || null, resetAttempts ? status : 'keep', hasSchedule, now(), changeId);
      // a version was chosen: no repair is waiting any more (only changes for everyone have repairs held for review)
      if (!row || row.scope === 'global') await db.run('DELETE FROM kv WHERE key = ?', `repair-held:${changeId}`);
      return cur || get(changeId);
    },

    // Undo a proposal: drop a draft change entirely, or just the unkept version.
    async discard(changeId, version) {
      const c = await get(changeId);
      if (!c) return;
      if (c.status === 'draft') {
        const vs = (await db.all('SELECT version FROM versions WHERE change_id = ?', changeId)).map((r) => r.version);
        await db.run('DELETE FROM versions WHERE change_id = ?', changeId); await db.run('DELETE FROM changes WHERE id = ?', changeId);
        await dropKeys(db, versionKeys(changeId, vs));
        return;
      }
      if (version && version > (c.current_version || 0)) { await db.run('DELETE FROM versions WHERE change_id = ? AND version = ?', changeId, version); await dropKeys(db, versionKeys(changeId, [version])); }
    },

    async versions(changeId) {
      return (await db.all('SELECT version, reason, verified, summary, created_at FROM versions WHERE change_id = ? ORDER BY version DESC', changeId))
        .map((v) => ({ version: v.version, reason: v.reason, verified: !!v.verified, summary: v.summary, createdAt: v.created_at }));
    },

    async allVersions(changeId) {
      return (await db.all('SELECT * FROM versions WHERE change_id = ? ORDER BY version DESC', changeId)).map(inflateVersion);
    },

    async update(changeId, fields) {
      const sets = []; const vals = [];
      for (const [k, v] of Object.entries(fields)) { if (!/^[a-z_]+$/.test(k)) throw new Error(`bad field ${k}`); sets.push(`${k} = ?`); vals.push(v); }
      if (!sets.length) return;
      sets.push('updated_at = ?'); vals.push(now());
      await db.run(`UPDATE changes SET ${sets.join(', ')} WHERE id = ?`, ...vals, changeId);
    },

    // Everything that belongs to the change goes with it: its health reports and page snapshot (which can hold what was
    // on someone's screen) and the bookkeeping keys kept for it.
    async remove(changeId) {
      const vs = (await db.all('SELECT version FROM versions WHERE change_id = ?', changeId)).map((r) => r.version);
      await db.tx(async (q) => {
        await q.run('DELETE FROM versions WHERE change_id = ?', changeId);
        await q.run('DELETE FROM changes WHERE id = ?', changeId);
        await q.run('DELETE FROM store WHERE change_id = ?', changeId);
        await q.run('DELETE FROM hidden WHERE change_id = ?', changeId);
        await q.run('DELETE FROM health WHERE change_id = ?', changeId);
        await q.run('DELETE FROM snapshots WHERE change_id = ?', changeId);
        await dropKeys(q, [...versionKeys(changeId, vs), `repair-held:${changeId}`, `pending:${changeId}`, `decided:${changeId}`]);
      });
    },

    async setHidden(project, userId, changeId, hidden) {
      if (hidden) await db.run('INSERT INTO hidden (project, user_id, change_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', project, userId, changeId);
      else await db.run('DELETE FROM hidden WHERE project = ? AND user_id = ? AND change_id = ?', project, userId, changeId);
    },

    // Copy a person's change as a global change everyone gets (owner action). In a multi-tenant app, `tenant` limits
    // it to one tenant; null means every person in the project. `version`: the version that was reviewed (an approval
    // applies exactly what the approvers saw); the current one by default. `audience`: who it reaches (rollout).
    // key (an approval's id): the copy is recorded under it (kv global-of:<key>) in the same transaction, so applying
    // the same approval again finds the copy instead of making a second one (globalOf).
    async makeGlobal(changeId, { tenant = null, version = null, audience = null, key = null } = {}) {
      if (key) { const done = await this.globalOf(key); if (done) return done; }
      const c = await get(changeId);
      if (!c || !c.current_version) throw new Error('only kept changes can be applied for everyone');
      const v = await versionOf(changeId, version || c.current_version);
      if (!v) throw new Error('no such version');
      const id = uid('chg_'); const t = now();
      // (two applying the same approval at once: the second's insert of the key fails, its transaction rolls back, and
      // it answers the first one's copy)
      try {
        await this.makeGlobalTx(c, v, { id, t, tenant, audience, key });
      } catch (e) {
        const won = key ? await this.globalOf(key).catch(() => null) : null;
        if (won) return won;
        throw e;
      }
      forget(c.project);
      return get(id);
    },
    async makeGlobalTx(c, v, { id, t, tenant, audience, key }) {
      const changeId = c.id;
      await db.tx(async (q) => {
        if (key) await q.run('INSERT INTO kv (key, value) VALUES (?, ?)', `global-of:${key}`, j({ id, at: t }));
        await q.run("INSERT INTO changes (id, project, user_id, tenant, scope, title, intent, summary, status, enabled, current_version, source_change, audience, created_at, updated_at) VALUES (?, ?, ?, ?, 'global', ?, ?, ?, 'active', 1, 1, ?, ?, ?, ?)",
          id, c.project, c.user_id, tenant, c.title, c.intent, c.summary, changeId, audience ? j(audience) : null, t, t);
        await q.run('INSERT INTO versions (change_id, version, css, js, routes, anchors, checks, server, summary, reason, verified, run_id, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)',
          id, v.css, v.js, j(v.routes), j(v.anchors), j(v.checks), j(v.server.map((f) => ({ ...f, schedule: undefined }))), v.summary, 'applied for everyone', v.verified ? 1 : 0, t);
        // the person's own copy is now redundant; switch it off so it doesn't apply twice
        await q.run('UPDATE changes SET enabled = 0, updated_at = ? WHERE id = ?', t, changeId);
      });
    },
    // the copy for everyone an approval made (null when it made none, or the copy was deleted since)
    async globalOf(key) {
      const rec = await this.globalRecord(key);
      return rec && rec.id ? (await get(rec.id)) || null : null;
    },
    // whether an approval made a copy for everyone at all ({ id, at }, also when the copy was deleted since)
    async globalRecord(key) { return pj(await db.kvGet(`global-of:${key}`), null); },
  };
}
