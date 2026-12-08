// Changes and their versions.
import { uid, now, j, pj } from './db.js';

export function createChangeStore(db) {
  const versionOf = (changeId, version) => {
    const v = db.get('SELECT * FROM versions WHERE change_id = ? AND version = ?', changeId, version);
    return v ? inflateVersion(v) : null;
  };
  const inflateVersion = (v) => ({
    version: v.version, css: v.css || '', js: v.js || '', routes: pj(v.routes, ['**']), anchors: pj(v.anchors, []), checks: pj(v.checks, []),
    server: pj(v.server, []), summary: v.summary || '', reason: v.reason || '', verified: !!v.verified, report: pj(v.report, null), runId: v.run_id, createdAt: v.created_at,
  });
  const get = (id) => db.get('SELECT * FROM changes WHERE id = ?', id);
  const latestVersionNumber = (id) => (db.get('SELECT MAX(version) AS v FROM versions WHERE change_id = ?', id) || {}).v || 0;

  function serialize(c, { hidden = false, version = null } = {}) {
    const v = version || (c.current_version ? versionOf(c.id, c.current_version) : null);
    return {
      id: c.id, title: c.title, summary: c.summary || (v && v.summary) || '', intent: c.intent || '', scope: c.scope, status: c.status, enabled: !!c.enabled, hidden,
      userId: c.user_id, suggested: !!c.suggested, sourceChange: c.source_change || null, createdAt: c.created_at, updatedAt: c.updated_at, lastUrl: c.last_url || null,
      version: v ? { version: v.version, css: v.css, js: v.js, routes: v.routes, anchors: v.anchors, checks: v.checks, server: v.server, verified: v.verified } : null,
    };
  }

  const VISIBLE = "('active','broken','repairing','needs-attention')";

  return {
    get, versionOf, serialize, latestVersionNumber,

    listForUser(project, userId) {
      const own = db.all(`SELECT * FROM changes WHERE project = ? AND user_id = ? AND scope = 'user' AND status IN ${VISIBLE} ORDER BY created_at`, project, userId);
      const global = db.all(`SELECT * FROM changes WHERE project = ? AND scope = 'global' AND status IN ${VISIBLE} AND enabled = 1 ORDER BY created_at`, project);
      const hidden = new Set(db.all('SELECT change_id FROM hidden WHERE project = ? AND user_id = ?', project, userId).map((r) => r.change_id));
      return [...own.map((c) => serialize(c)), ...global.map((c) => serialize(c, { hidden: hidden.has(c.id) }))];
    },

    listForUserSummary(project, userId) {
      return db.all(`SELECT * FROM changes WHERE project = ? AND user_id = ? AND scope = 'user' AND status IN ${VISIBLE}`, project, userId).map((c) => {
        const v = c.current_version ? versionOf(c.id, c.current_version) : null;
        return { id: c.id, title: c.title, summary: c.summary, routes: v ? v.routes : [], enabled: !!c.enabled };
      });
    },

    // A proposal from the agent: a new draft change, or a new (not yet current) version of an existing one.
    saveProposal({ project, userId, changeId, change, reason, runId, intent }) {
      const t = now();
      return db.tx(() => {
        let id = changeId;
        if (!id || !get(id)) {
          id = uid('chg_');
          db.run('INSERT INTO changes (id, project, user_id, scope, title, intent, summary, status, enabled, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
            id, project, userId, 'user', change.title, intent || '', change.summary, 'draft', t, t);
        }
        const version = latestVersionNumber(id) + 1;
        db.run('INSERT INTO versions (change_id, version, css, js, routes, anchors, checks, server, summary, reason, verified, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
          id, version, change.css || '', change.js || '', j(change.routes), j(change.anchors), j(change.checks), j(change.server), change.summary, reason, runId, t);
        return { id, version };
      });
    },

    setReport(changeId, version, report) {
      db.run('UPDATE versions SET report = ?, verified = ? WHERE change_id = ? AND version = ?', j(report), report && report.ok ? 1 : 0, changeId, version);
    },

    // Make a version current (keep / restore / auto-applied repair).
    activate(changeId, version, { title, summary, status = 'active' } = {}) {
      const v = versionOf(changeId, version);
      if (!v) throw new Error('no such version');
      db.run('UPDATE changes SET current_version = ?, status = ?, enabled = 1, summary = COALESCE(?, summary), title = COALESCE(?, title), repair_attempts = CASE WHEN ? = \'active\' THEN 0 ELSE repair_attempts END, updated_at = ? WHERE id = ?',
        version, status, summary ?? v.summary ?? null, title ?? null, status, now(), changeId);
      return get(changeId);
    },

    // Undo a proposal: drop a draft change entirely, or just the unkept version.
    discard(changeId, version) {
      const c = get(changeId);
      if (!c) return;
      if (c.status === 'draft') { db.run('DELETE FROM changes WHERE id = ?', changeId); return; }
      if (version && version > (c.current_version || 0)) db.run('DELETE FROM versions WHERE change_id = ? AND version = ?', changeId, version);
    },

    versions(changeId) {
      return db.all('SELECT version, reason, verified, summary, created_at FROM versions WHERE change_id = ? ORDER BY version DESC', changeId)
        .map((v) => ({ version: v.version, reason: v.reason, verified: !!v.verified, summary: v.summary, createdAt: v.created_at }));
    },

    update(changeId, fields) {
      const sets = []; const vals = [];
      for (const [k, v] of Object.entries(fields)) { sets.push(`${k} = ?`); vals.push(v); }
      if (!sets.length) return;
      sets.push('updated_at = ?'); vals.push(now());
      db.run(`UPDATE changes SET ${sets.join(', ')} WHERE id = ?`, ...vals, changeId);
    },

    remove(changeId) { db.run('DELETE FROM changes WHERE id = ?', changeId); db.run('DELETE FROM store WHERE change_id = ?', changeId); db.run('DELETE FROM hidden WHERE change_id = ?', changeId); },

    setHidden(project, userId, changeId, hidden) {
      if (hidden) db.run('INSERT OR IGNORE INTO hidden (project, user_id, change_id) VALUES (?, ?, ?)', project, userId, changeId);
      else db.run('DELETE FROM hidden WHERE project = ? AND user_id = ? AND change_id = ?', project, userId, changeId);
    },

    // Copy a person's change as a global change everyone gets (owner action).
    makeGlobal(changeId) {
      const c = get(changeId);
      if (!c || !c.current_version) throw new Error('only kept changes can be applied for everyone');
      const v = versionOf(changeId, c.current_version);
      const id = uid('chg_'); const t = now();
      db.tx(() => {
        db.run("INSERT INTO changes (id, project, user_id, scope, title, intent, summary, status, enabled, current_version, source_change, created_at, updated_at) VALUES (?, ?, ?, 'global', ?, ?, ?, 'active', 1, 1, ?, ?, ?)",
          id, c.project, c.user_id, c.title, c.intent, c.summary, changeId, t, t);
        db.run('INSERT INTO versions (change_id, version, css, js, routes, anchors, checks, server, summary, reason, verified, run_id, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)',
          id, v.css, v.js, j(v.routes), j(v.anchors), j(v.checks), j(v.server.map((f) => ({ ...f, schedule: undefined }))), v.summary, 'applied for everyone', v.verified ? 1 : 0, t);
        // the person's own copy is now redundant; switch it off so it doesn't apply twice
        db.run('UPDATE changes SET enabled = 0, updated_at = ? WHERE id = ?', t, changeId);
      });
      return get(id);
    },
  };
}
