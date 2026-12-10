// Settings an owner changes from the dashboard while Liquid runs (no restart, no redeploy). Today: the AI
// provider. Stored per project, or for every project on the server ("*"); a project's own settings win.
// API keys are encrypted at rest (AES-256-GCM). Set LIQUID_SETTINGS_KEY to keep the encryption key outside
// the database; otherwise it is derived from the server's own secret. To rotate it, list the new key first and the
// old ones after (LIQUID_SETTINGS_KEYS=new,old): saved keys are re-encrypted with the new one on start.
import crypto from 'node:crypto';

const AI_FIELDS = ['provider', 'model', 'effort', 'baseUrl', 'authHeader', 'headers', 'extraBody', 'maxTokens', 'prices', 'maxConcurrent', 'budgetPerUserPerDayUsd', 'budgetPerProjectPerDayUsd', 'requestTimeoutMs', 'region', 'projectId', 'resource', 'apiVersion',
  // how Liquid talks to the model: context window, streaming, protocol details some endpoints need
  'contextTokens', 'maxTurns', 'stream', 'streamIdleMs', 'systemRole', 'maxTokensParam', 'strictSchema', 'toolMessageName', 'eagerInputStreaming'];
export const SERVER_SCOPE = '*';

const derive = (k) => crypto.createHash('sha256').update(`liquid-settings:${k}`).digest();
// The keys a server can read saved API keys with, in order: LIQUID_SETTINGS_KEYS, when set, decides the order (its
// first key encrypts); a LIQUID_SETTINGS_KEY left beside it only helps decrypt, so a rotation is never undone by a
// variable nobody removed. Then the server secret (for keys saved before a settings key was set).
function keysFrom(secret, env) {
  const given = String(env.LIQUID_SETTINGS_KEYS || '').split(',').map((k) => k.trim()).filter(Boolean);
  if (env.LIQUID_SETTINGS_KEY && !given.includes(env.LIQUID_SETTINGS_KEY)) { if (given.length) given.push(env.LIQUID_SETTINGS_KEY); else given.unshift(env.LIQUID_SETTINGS_KEY); }
  return [...given, secret].filter(Boolean).map(derive);
}
// A short, one-way fingerprint of a settings key (instances.skeys records which keys each server can read).
const fingerprint = (k) => crypto.createHash('sha256').update(`liquid-skey:${k.toString('hex')}`).digest('hex').slice(0, 16);
export const settingsKeyFingerprints = (secret, env = process.env) => keysFrom(secret, env).map(fingerprint);

export async function createSettings({ db, secret, env = process.env, log = console, onChange = null }) {
  // The first key encrypts; every key (and the server secret, for keys saved before one was set) can decrypt.
  const keys = keysFrom(secret, env);
  const envKeys = keys.length - (secret ? 1 : 0); // (keys[0 .. envKeys-1] come from the environment)
  // In a fleet the key that encrypts is one every live server can read (app.js picks it from the fingerprints each
  // server records: useKey). Servers of older versions record none; they read with the server secret's key.
  const fps = keys.map(fingerprint);
  let encIndex = 0;
  let version = 0;
  // The settings table is tiny: it is read once into memory and re-read whenever any server changes it, so every
  // lookup on the request path is synchronous.
  let rows = new Map();
  async function reload() {
    const next = new Map();
    for (const r of await db.all('SELECT scope, key, value FROM settings')) { try { next.set(`${r.scope}\u0000${r.key}`, JSON.parse(r.value)); } catch (_) {} }
    rows = next; version++;
  }
  await reload();

  const encrypt = (text) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', keys[encIndex], iv);
    const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return `enc:v1:${Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')}`;
  };
  // { text, index }: which key opened it, so values under an old key can be re-encrypted.
  const open = (v) => {
    const b = Buffer.from(String(v).slice(7), 'base64');
    for (let i = 0; i < keys.length; i++) {
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', keys[i], b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return { text: Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'), index: i };
      } catch (_) { /* try the next key */ }
    }
    return null;
  };
  const decrypt = (v) => {
    if (!v || !String(v).startsWith('enc:v1:')) return v || null;
    const o = open(v);
    if (!o) { log.warn('[liquid] a saved API key could not be decrypted (did LIQUID_SETTINGS_KEY change? list the old one in LIQUID_SETTINGS_KEYS); enter it again in Settings'); return null; }
    return o.text;
  };
  // Saved keys still under an older settings key move to the current one. weakOnly: only those under the server
  // secret's key while a key from the environment encrypts (saved during a rolling deploy, or before the key was set).
  async function rekey({ weakOnly = false } = {}) {
    if (weakOnly && (!envKeys || encIndex >= envKeys)) return 0;
    let moved = 0;
    for (const r of await db.all('SELECT scope, key, value FROM settings')) {
      let v; try { v = JSON.parse(r.value); } catch (_) { continue; }
      if (!v || !v.apiKeyEnc || !String(v.apiKeyEnc).startsWith('enc:v1:')) continue;
      const o = open(v.apiKeyEnc);
      if (!o || o.index === encIndex || (weakOnly && o.index < envKeys)) continue;
      v.apiKeyEnc = encrypt(o.text);
      await db.run('UPDATE settings SET value = ? WHERE scope = ? AND key = ?', JSON.stringify(v), r.scope, r.key);
      moved++;
    }
    if (moved) { log.log(`[liquid] re-encrypted ${moved} saved API key${moved === 1 ? '' : 's'} with the current settings key`); await reload(); }
    return moved;
  }

  const read = (scope, k) => rows.get(`${scope}\u0000${k}`) ?? null;
  const changed = async () => { await reload(); if (onChange) await onChange(); };
  const write = async (scope, k, v) => { await db.run('INSERT INTO settings (scope, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', scope, k, JSON.stringify(v), Date.now()); await changed(); };
  const remove = async (scope, k) => { await db.run('DELETE FROM settings WHERE scope = ? AND key = ?', scope, k); await changed(); };

  // What is stored for one scope, with the key still encrypted.
  const storedAi = (scope) => read(scope, 'ai');

  function hint(enc) { const k = decrypt(enc); return k ? `…${k.slice(-4)}` : null; }

  return {
    get version() { return version; },
    reload, rekey,
    // fingerprints of the keys this server can read, in order (the first encrypts unless useKey picked another), and
    // the server secret's (what older servers read with)
    fingerprints: () => fps.slice(), secretFingerprint: secret ? fingerprint(derive(secret)) : null,
    envFingerprints: () => fps.slice(0, envKeys),
    get keyInUse() { return fps[encIndex]; },
    useKey(fp) { const i = fps.indexOf(fp); encIndex = i >= 0 ? i : 0; return fps[encIndex]; },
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
    async setAi(scope, patch) {
      const cur = storedAi(scope) || {};
      const next = { ...cur };
      for (const f of AI_FIELDS) if (f in patch) { if (patch[f] === undefined || patch[f] === null || patch[f] === '') delete next[f]; else next[f] = patch[f]; }
      if (patch.provider && cur.provider && patch.provider !== cur.provider && patch.apiKey === undefined) delete next.apiKeyEnc; // a new provider never reuses another's key
      // nor does a new endpoint: a saved key is only ever sent to the address it was saved for
      if ('baseUrl' in patch && (patch.baseUrl || '') !== (cur.baseUrl || '') && patch.apiKey === undefined) delete next.apiKeyEnc;
      if (patch.apiKey === '' || patch.apiKey === null) delete next.apiKeyEnc;
      else if (typeof patch.apiKey === 'string') next.apiKeyEnc = encrypt(patch.apiKey.trim());
      next.updatedAt = Date.now();
      await write(scope, 'ai', next);
      return this.describeAi(scope);
    },
    async clearAi(scope) { await remove(scope, 'ai'); },
    encrypt, decrypt,
  };
}
