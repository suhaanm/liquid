// Promote a person's change into the real codebase: an agent implements it natively in a separate
// git worktree on a new branch, commits, and leaves the branch for the owner to review and merge.
// The owner's working copy is never touched.
import { resolveAi } from './agent/providers.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { uid, now, j, pj } from './db.js';

const exec = promisify(execFile);
const git = (cwd, ...args) => exec('git', args, { cwd, maxBuffer: 20 * 1024 * 1024 }).then((r) => r.stdout.trim());
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'change';
const SECRET = /(^|\/)(\.env[^/]*|.*\.pem|.*\.key|id_rsa[^/]*|\.npmrc|\.netrc|credentials[^/]*)$/i;

function within(root, p) {
  const abs = path.resolve(root, String(p || '.'));
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path is outside the project');
  if (SECRET.test(rel) || /(^|\/)(\.git|node_modules)(\/|$)/.test(rel)) throw new Error('that path is off limits');
  return abs;
}

function editTools(root, onStep, state) {
  return [
    { name: 'list_files', description: 'List files matching a glob such as "src/**/*.tsx".', shape: { pattern: z.string() },
      handler: async ({ pattern }) => { onStep({ label: 'Looking through the code', detail: pattern }); const out = await git(root, 'ls-files', '--cached', '--others', '--exclude-standard'); const re = new RegExp('^' + pattern.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '§').replace(/\*/g, '[^/]*').replace(/§/g, '.*') + '$'); const files = out.split('\n').filter((f) => f && re.test(f) && !SECRET.test(f)); return files.slice(0, 400).join('\n') || 'No files match.'; } },
    { name: 'read_file', description: 'Read a file.', shape: { path: z.string() },
      handler: async ({ path: p }) => { onStep({ label: 'Reading', detail: p }); const t = fs.readFileSync(within(root, p), 'utf8'); return t.length > 200_000 ? t.slice(0, 200_000) + '\n…(truncated)' : t; } },
    { name: 'search_code', description: 'Search tracked files for a regex (git grep).', shape: { pattern: z.string() },
      handler: async ({ pattern }) => { onStep({ label: 'Searching the code', detail: pattern }); try { return (await git(root, 'grep', '-n', '-I', '-E', '-e', pattern)).split('\n').slice(0, 200).join('\n') || 'No matches.'; } catch (_) { return 'No matches.'; } } },
    { name: 'write_file', description: 'Create or overwrite a file with the full new content.', shape: { path: z.string(), content: z.string() },
      handler: async ({ path: p, content }) => { onStep({ label: 'Writing', detail: p }); const abs = within(root, p); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content); return `wrote ${p} (${content.length} chars)`; } },
    { name: 'edit_file', description: 'Replace one exact, unique occurrence of old_text with new_text in a file.', shape: { path: z.string(), old_text: z.string(), new_text: z.string() },
      handler: async ({ path: p, old_text: o, new_text: n }) => {
        onStep({ label: 'Editing', detail: p });
        const abs = within(root, p); const t = fs.readFileSync(abs, 'utf8');
        const count = t.split(o).length - 1;
        if (count !== 1) return `old_text must occur exactly once; it occurs ${count} times. Include more surrounding text.`;
        fs.writeFileSync(abs, t.replace(o, () => n)); return `edited ${p}`;
      } },
    { name: 'finish', description: 'Call when the change is implemented. Give a short summary for the owner.', shape: { summary: z.string() },
      handler: async ({ summary }) => { state.finished = summary; return 'Recorded. Stop now.'; } },
  ];
}

export function createPromoter({ db, changes, provider = null, providerFor = null, cfgFor, log = console }) {
  const subscribers = new Map(); // id -> Set(stream)

  function emit(id, type, data) {
    const row = db.get('SELECT events FROM promotions WHERE id = ?', id);
    const events = pj(row && row.events, []);
    events.push({ type, data, at: now() });
    db.run('UPDATE promotions SET events = ? WHERE id = ?', j(events.slice(-200)), id);
    for (const s of subscribers.get(id) || []) s.send(type, data);
  }

  async function start(changeId) {
    const c = changes.get(changeId);
    if (!c || !c.current_version) throw Object.assign(new Error('Only kept changes can be promoted'), { status: 400 });
    const cfg = cfgFor(c.project);
    if (!cfg.promote || cfg.promote.enabled === false) throw Object.assign(new Error('Promote is turned off for this project'), { status: 403 });
    const root = cfg.source && cfg.source.root;
    if (!root) throw Object.assign(new Error('Set source.root in liquid.config to the app\'s source folder (a git repository) to promote changes into code'), { status: 400 });
    let top;
    try { top = await git(root, 'rev-parse', '--show-toplevel'); } catch (_) { throw Object.assign(new Error(`${root} is not a git repository; run git init and commit first`), { status: 400 }); }
    try { await git(root, 'rev-parse', 'HEAD'); } catch (_) { throw Object.assign(new Error('The repository has no commits yet; commit once first'), { status: 400 }); }
    const branch = `${cfg.promote.branchPrefix || 'liquid/'}${slug(c.title)}-${Date.now().toString(36).slice(-4)}`;
    const id = uid('prm_');
    db.run('INSERT INTO promotions (id, project, change_id, branch, status, events, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, c.project, changeId, branch, 'running', '[]', now());
    run(id, c, cfg, top, path.relative(top, root) || '.', branch).catch((e) => {
      log.error('[liquid] promote failed', e);
      db.run("UPDATE promotions SET status = 'error', error = ?, finished_at = ? WHERE id = ?", e.message, now(), id);
      emit(id, 'error', { message: e.message });
    });
    return { id, branch };
  }

  async function run(id, c, cfg, top, sub, branch) {
    const v = changes.versionOf(c.id, c.current_version);
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-promote-'));
    fs.rmSync(wt, { recursive: true, force: true });
    await git(top, 'worktree', 'add', '-b', branch, wt, 'HEAD');
    emit(id, 'step', { label: `Created branch ${branch}` });
    const appRoot = path.join(wt, sub);
    try {
      const state = { finished: null };
      const tools = editTools(appRoot, (s) => emit(id, 'step', s), state);
      const system = `You are a senior engineer on this codebase. A user of the app made a personal change to it with Liquid (a layer that patches the running app in their browser). The app owner liked it and wants it built into the app properly, for everyone. Implement the same behaviour natively in the source code, following the codebase's existing conventions, components, styling approach and file layout. Keep the change minimal and focused, add no dependencies unless unavoidable, never touch secrets or unrelated code, and do not reproduce Liquid's runtime tricks (DOM patching, selectors, MutationObservers): write idiomatic code for this stack. Per-person data the change stored with ctx.store should become proper app state or persistence where reasonable; if that needs a backend change you cannot make safely, implement the UI part and explain in the summary. Use the tools to explore, then edit, then call finish with a 2-4 sentence summary for the owner.`;
      const prompt = `Change to build in: "${c.title}"\nWhat the person asked for: ${c.intent || '(not recorded)'}\nWhat it does: ${c.summary || v.summary}\nPages: ${JSON.stringify(v.routes)}\n\nThe Liquid version, for reference only:\n--- css ---\n${v.css || '(none)'}\n--- js ---\n${v.js || '(none)'}\n${v.server && v.server.length ? `--- server functions (sandboxed; schedules mean recurring jobs) ---\n${JSON.stringify(v.server, null, 1)}\n` : ''}\nThe app's source is the current folder (${sub === '.' ? 'repository root' : sub}).`;
      const result = await (providerFor ? providerFor(c.project) : provider).run({ system, prompt, tools, model: resolveAi(cfg.ai).model, effort: 'high', maxTurns: cfg.promote.maxTurns || 60, onStep: (s) => emit(id, 'step', s) });
      if (result.error) throw new Error(result.error);
      const status = await git(wt, 'status', '--porcelain');
      if (!status) throw new Error('The agent finished without changing any files');
      await git(wt, 'add', '-A');
      const summary = state.finished || result.finalText || c.summary || '';
      await exec('git', ['-c', 'user.name=Liquid', '-c', 'user.email=liquid@localhost', 'commit', '-m', `${c.title}\n\n${summary}\n\nPromoted from a Liquid change (${c.id}).`], { cwd: wt });
      const diffstat = await git(wt, 'diff', '--stat', 'HEAD~1', 'HEAD');
      let patch = await git(wt, 'diff', 'HEAD~1', 'HEAD');
      if (patch.length > 400_000) patch = patch.slice(0, 400_000) + '\n…(truncated)';
      db.run("UPDATE promotions SET status = 'ready', summary = ?, diffstat = ?, patch = ?, finished_at = ? WHERE id = ?", summary, diffstat, patch, now(), id);
      emit(id, 'done', { branch, summary, diffstat });
    } finally {
      try { await git(top, 'worktree', 'remove', '--force', wt); } catch (_) { fs.rmSync(wt, { recursive: true, force: true }); try { await git(top, 'worktree', 'prune'); } catch (_) {} }
    }
  }

  return {
    start,
    get: (id) => { const r = db.get('SELECT * FROM promotions WHERE id = ?', id); return r ? { ...r, events: pj(r.events, []) } : null; },
    list: (project) => db.all('SELECT id, change_id, branch, status, summary, diffstat, error, created_at, finished_at FROM promotions WHERE project = ? ORDER BY created_at DESC LIMIT 100', project),
    subscribe(id, stream) { if (!subscribers.has(id)) subscribers.set(id, new Set()); subscribers.get(id).add(stream); stream.onclose = () => subscribers.get(id) && subscribers.get(id).delete(stream); },
  };
}
