// Settings an owner changes from the dashboard while Liquid runs (no restart, no redeploy). Today: the AI
// provider. Stored per project, or for every project on the server ("*"); a project's own settings win.
// API keys are encrypted at rest (AES-256-GCM). Set LIQUID_SETTINGS_KEY to keep the encryption key outside
// the database; otherwise it is derived from the server's own secret.
import crypto from 'node:crypto';

const AI_FIELDS = ['provider', 'model', 'effort', 'baseUrl', 'authHeader', 'headers', 'extraBody', 'maxTokens', 'prices', 'maxConcurrent', 'budgetPerUserPerDayUsd'];
export const SERVER_SCOPE = '*';

export function createSettings({ db, secret, env = process.env, log = console }) {
  const key = crypto.createHash('sha256').update(`liquid-settings:${env.LIQUID_SETTINGS_KEY || secret}`).digest();
  let version = 0;

  const encrypt = (text) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return `enc:v1:${Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')}`;
  };
  const decrypt = (v) => {
    if (!v || !String(v).startsWith('enc:v1:')) return v || null;
    try {
      const b = Buffer.from(String(v).slice(7), 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch (_) { log.warn('[liquid] a saved API key could not be decrypted (did LIQUID_SETTINGS_KEY change?); enter it again in Settings'); return null; }
  };

  const read = (scope, k) => { const r = db.get('SELECT value FROM settings WHERE scope = ? AND key = ?', scope, k); if (!r) return null; try { return JSON.parse(r.value); } catch (_) { return null; } };
  const write = (scope, k, v) => { db.run('INSERT INTO settings (scope, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', scope, k, JSON.stringify(v), Date.now()); version++; };
  const remove = (scope, k) => { db.run('DELETE FROM settings WHERE scope = ? AND key = ?', scope, k); version++; };

  // What is stored for one scope, with the key still encrypted.
  const storedAi = (scope) => read(scope, 'ai');

  function hint(enc) { const k = decrypt(enc); return k ? `…${k.slice(-4)}` : null; }

  return {
    get version() { return version; },
    // Saved AI settings for a project, merged with the server-wide ones, key decrypted. null when nothing is saved.
    ai(project) {
      const server = storedAi(SERVER_SCOPE); const own = storedAi(project);
      if (!server && !own) return null;
      let merged = { ...(server || {}) };
      // A project that picks a different provider does not inherit the server's key or endpoint.
      if (own && own.provider && server && own.provider !== server.provider) { delete merged.apiKeyEnc; delete merged.baseUrl; delete merged.headers; delete merged.authHeader; delete merged.extraBody; }
      merged = { ...merged, ...(own || {}) };
      const out = {};
      for (const f of AI_FIELDS) if (merged[f] !== undefined && merged[f] !== null && merged[f] !== '') out[f] = merged[f];
      const apiKey = decrypt(merged.apiKeyEnc);
      if (apiKey) out.apiKey = apiKey;
      out.source = own ? 'project' : 'server';
      return out;
    },
    // For the dashboard: never the key itself, only whether one is saved and its last four characters.
    describeAi(scope) {
      const s = storedAi(scope);
      if (!s) return null;
      const out = {};
      for (const f of AI_FIELDS) if (s[f] !== undefined) out[f] = s[f];
      out.keySet = !!s.apiKeyEnc; out.keyHint = s.apiKeyEnc ? hint(s.apiKeyEnc) : null; out.updatedAt = s.updatedAt || null;
      return out;
    },
    // patch.apiKey: a string sets it, '' or null clears it, undefined keeps what is saved.
    setAi(scope, patch) {
      const cur = storedAi(scope) || {};
      const next = { ...cur };
      for (const f of AI_FIELDS) if (f in patch) { if (patch[f] === undefined || patch[f] === null || patch[f] === '') delete next[f]; else next[f] = patch[f]; }
      if (patch.provider && cur.provider && patch.provider !== cur.provider && patch.apiKey === undefined) delete next.apiKeyEnc; // a new provider never reuses another's key
      if (patch.apiKey === '' || patch.apiKey === null) delete next.apiKeyEnc;
      else if (typeof patch.apiKey === 'string') next.apiKeyEnc = encrypt(patch.apiKey.trim());
      next.updatedAt = Date.now();
      write(scope, 'ai', next);
      return this.describeAi(scope);
    },
    clearAi(scope) { remove(scope, 'ai'); },
    encrypt, decrypt,
  };
}
