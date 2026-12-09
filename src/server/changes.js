// Changes and their versions.
import { uid, now, j, pj } from './db.js';

const VERSION_COLS = 'v.version AS v_version, v.css AS v_css, v.js AS v_js, v.routes AS v_routes, v.anchors AS v_anchors, v.checks AS v_checks, v.server AS v_server, v.summary AS v_summary, v.verified AS v_verified';
const VISIBLE = "('active','broken','repairing','needs-attention')";

export function createChangeStore(db) {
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
    };
  }
  async function serialize(c, { hidden = false, version = null } = {}) {
    const v = version || joinedVersion(c) || (c.current_version ? await versionOf(c.id, c.current_version) : null);
    return shape(c, v, hidden);
  }
  // Global changes reach everyone in the project, or, in a multi-tenant app, everyone in one tenant.
  const tenantClause = (tenant) => (tenant ? ' AND (c.tenant IS NULL OR c.tenant = ?)' : ' AND c.tenant IS NULL');

  return {
    get, versionOf, serialize, latestVersionNumber, shape, joinedVersion,

    async listForUser(project, userId, tenant = null) {
      const rows = await db.all(`SELECT c.*, ${VERSION_COLS}, (SELECT 1 FROM hidden h WHERE h.project = c.project AND h.user_id = ? AND h.change_id = c.id) AS is_hidden
        FROM changes c LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
        WHERE c.project = ? AND c.status IN ${VISIBLE} AND ((c.scope = 'user' AND c.user_id = ?) OR (c.scope = 'global' AND c.enabled = 1${tenantClause(tenant)}))
        ORDER BY CASE WHEN c.scope = 'user' THEN 0 ELSE 1 END, c.created_at`, userId, project, userId, ...(tenant ? [tenant] : []));
      return rows.map((c) => shape(c, joinedVersion(c), c.scope === 'global' && !!c.is_hidden));
    },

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
    },

    // Make a version current (keep / restore / auto-applied repair).
    async activate(changeId, version, { title, summary, status = 'active' } = {}) {
      const v = await versionOf(changeId, version);
      if (!v) throw new Error('no such version');
      const hasSchedule = Array.isArray(v.server) && v.server.some((f) => f && f.schedule) ? 1 : 0;
      await db.run('UPDATE changes SET current_version = ?, status = ?, enabled = 1, summary = COALESCE(?, summary), title = COALESCE(?, title), repair_attempts = CASE WHEN ? = \'active\' THEN 0 ELSE repair_attempts END, has_schedule = ?, updated_at = ? WHERE id = ?',
        version, status, summary ?? v.summary ?? null, title ?? null, status, hasSchedule, now(), changeId);
      await db.run('DELETE FROM kv WHERE key = ?', `repair-held:${changeId}`); // a version was chosen: no repair is waiting any more
      return get(changeId);
    },

    // Undo a proposal: drop a draft change entirely, or just the unkept version.
    async discard(changeId, version) {
      const c = await get(changeId);
      if (!c) return;
      if (c.status === 'draft') { await db.run('DELETE FROM versions WHERE change_id = ?', changeId); await db.run('DELETE FROM changes WHERE id = ?', changeId); return; }
      if (version && version > (c.current_version || 0)) await db.run('DELETE FROM versions WHERE change_id = ? AND version = ?', changeId, version);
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

    async remove(changeId) {
      await db.tx(async (q) => {
        await q.run('DELETE FROM versions WHERE change_id = ?', changeId);
        await q.run('DELETE FROM changes WHERE id = ?', changeId);
        await q.run('DELETE FROM store WHERE change_id = ?', changeId);
        await q.run('DELETE FROM hidden WHERE change_id = ?', changeId);
      });
    },

    async setHidden(project, userId, changeId, hidden) {
      if (hidden) await db.run('INSERT INTO hidden (project, user_id, change_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', project, userId, changeId);
      else await db.run('DELETE FROM hidden WHERE project = ? AND user_id = ? AND change_id = ?', project, userId, changeId);
    },

    // Copy a person's change as a global change everyone gets (owner action). In a multi-tenant app, `tenant` limits
    // it to one tenant; null means every person in the project.
    async makeGlobal(changeId, { tenant = null } = {}) {
      const c = await get(changeId);
      if (!c || !c.current_version) throw new Error('only kept changes can be applied for everyone');
      const v = await versionOf(changeId, c.current_version);
      const id = uid('chg_'); const t = now();
      await db.tx(async (q) => {
        await q.run("INSERT INTO changes (id, project, user_id, tenant, scope, title, intent, summary, status, enabled, current_version, source_change, created_at, updated_at) VALUES (?, ?, ?, ?, 'global', ?, ?, ?, 'active', 1, 1, ?, ?, ?)",
          id, c.project, c.user_id, tenant, c.title, c.intent, c.summary, changeId, t, t);
        await q.run('INSERT INTO versions (change_id, version, css, js, routes, anchors, checks, server, summary, reason, verified, run_id, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)',
          id, v.css, v.js, j(v.routes), j(v.anchors), j(v.checks), j(v.server.map((f) => ({ ...f, schedule: undefined }))), v.summary, 'applied for everyone', v.verified ? 1 : 0, t);
        // the person's own copy is now redundant; switch it off so it doesn't apply twice
        await q.run('UPDATE changes SET enabled = 0, updated_at = ? WHERE id = ?', t, changeId);
      });
      return get(id);
    },
  };
}
