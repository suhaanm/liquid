// The app's source code on a server that doesn't have it checked out: Liquid keeps its own shallow clone of the
// repository and refreshes it, so the agent can read the code (better changes) and Promote can push a branch and
// open a pull request.
//
//   "source": { "repository": "https://github.com/acme/app.git", "token": "env:GITHUB_TOKEN", "branch": "main",
//               "path": "apps/web" }
//
// The token is sent as an HTTP header on each git command and never written into the clone's config.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRef } from './identity.js';

const exec = promisify(execFile);

// The user name a forge expects with a token over HTTPS.
function tokenUser(repoUrl, explicit) {
  if (explicit != null) return String(explicit);
  const host = (() => { try { return new URL(repoUrl).hostname; } catch (_) { return ''; } })();
  if (/gitlab/.test(host)) return 'oauth2';
  if (/bitbucket\.org$/.test(host)) return 'x-token-auth';
  if (/dev\.azure\.com$|visualstudio\.com$/.test(host)) return '';
  return 'x-access-token';
}

export function gitAuthArgs(src) {
  const token = resolveRef(src.token);
  if (!token) return [];
  const basic = Buffer.from(`${tokenUser(src.repository, src.username)}:${token}`).toString('base64');
  return ['-c', `http.extraHeader=Authorization: Basic ${basic}`];
}

export const git = (cwd, args, { auth = [], timeoutMs = 120000 } = {}) => exec('git', [...auth, ...args], { cwd, maxBuffer: 50 * 1024 * 1024, timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' } }).then((r) => r.stdout.trim());

function cloneDir(cfg, src) {
  const base = process.env.LIQUID_SOURCE_DIR || (() => { try { const d = path.join(cfg.dataDir, 'source'); fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch (_) { return path.join(os.tmpdir(), 'liquid-source'); } })();
  const id = crypto.createHash('sha1').update(`${src.repository}#${src.branch || ''}`).digest('hex').slice(0, 12);
  return path.join(base, id);
}

// Clone (or refresh) one repository. Returns the folder of the app inside it.
export async function syncSource(cfg, src, { log = console } = {}) {
  const dir = cloneDir(cfg, src);
  const auth = gitAuthArgs(src);
  const branch = src.branch || null;
  const depth = String(Number(src.depth) || 50);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.rmSync(dir, { recursive: true, force: true });
    await git(path.dirname(dir), ['clone', '--depth', depth, '--no-tags', ...(branch ? ['--branch', branch] : []), src.repository, dir], { auth, timeoutMs: 300000 });
    log.log(`[liquid] cloned ${redact(src.repository)}${branch ? ` (${branch})` : ''} so the agent can read the code`);
  } else {
    const ref = branch || (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']));
    await git(dir, ['fetch', '--depth', depth, '--no-tags', 'origin', ref], { auth });
    await git(dir, ['reset', '--hard', 'FETCH_HEAD']);
    await git(dir, ['clean', '-fdq']);
  }
  const root = path.join(dir, src.path || '');
  if (!fs.existsSync(root)) throw new Error(`source.path "${src.path}" does not exist in ${redact(src.repository)}`);
  return root;
}

const redact = (u) => { try { const x = new URL(u); x.username = ''; x.password = ''; return x.toString(); } catch (_) { return u; } };

// Every source with a repository (top level and per project): clone now, refresh every few minutes.
export async function prepareSources(cfg, { log = console, every = null } = {}) {
  const targets = [];
  if (cfg.source && cfg.source.repository && !cfg.source.root) targets.push(cfg.source);
  for (const p of Object.values(cfg.projects || {})) if (p && p.source && p.source.repository && !p.source.root) targets.push(p.source);
  for (const src of targets) {
    try { src.root = await syncSource(cfg, src, { log }); src.managed = true; } catch (e) { log.warn(`[liquid] could not clone ${redact(src.repository)}: ${e.message.split('\n')[0]} (the agent works without the code)`); }
  }
  if (every && targets.length) every(Number(process.env.LIQUID_SOURCE_REFRESH_MS) || 10 * 60000, async () => { for (const src of targets) if (src.root) await syncSource(cfg, src, { log }).catch((e) => log.warn(`[liquid] could not refresh the source: ${e.message.split('\n')[0]}`)); }, 'source refresh');
  return targets.length;
}

// A pull request (GitHub, GitHub Enterprise) or merge request (GitLab) for a pushed branch. Returns its URL, or null
// for forges without an API here (the branch is pushed either way).
export async function openPullRequest(src, { branch, base, title, body }) {
  const token = resolveRef(src.token);
  if (!token) return null;
  let u; try { u = new URL(src.repository); } catch (_) { return null; }
  const repoPath = u.pathname.replace(/^\//, '').replace(/\.git$/, '');
  const kind = src.forge || (/gitlab/.test(u.hostname) ? 'gitlab' : /github/.test(u.hostname) || u.hostname === 'github.com' ? 'github' : null);
  if (kind === 'github') {
    const api = u.hostname === 'github.com' ? 'https://api.github.com' : `${u.protocol}//${u.host}/api/v3`;
    const res = await fetch(`${api}/repos/${repoPath}/pulls`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'liquid' }, body: JSON.stringify({ title, head: branch, base, body, draft: !!src.draft }), signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub answered ${res.status}: ${data.message || ''}`);
    return data.html_url || null;
  }
  if (kind === 'gitlab') {
    const res = await fetch(`${u.protocol}//${u.host}/api/v4/projects/${encodeURIComponent(repoPath)}/merge_requests`, { method: 'POST', headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ source_branch: branch, target_branch: base, title, description: body }), signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitLab answered ${res.status}: ${data.message || ''}`);
    return data.web_url || null;
  }
  return null;
}
