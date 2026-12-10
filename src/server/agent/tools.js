// The agent's tools, defined once and adapted to each provider. Handlers return text for the model.
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { pageDom } from './pagedom.js';
import { formatReport } from './prompt.js';
import { cut } from '../../shared/text.js';
import { parseArgSpec, agentToolName } from '../policy.js';

const anchorShape = z.object({ selector: z.string(), text: z.string().optional().describe('an element matching selector must contain this text, e.g. a column header label the change relies on'), description: z.string().optional(), route: z.string().optional() });
const checkShape = z.object({
  type: z.enum(['exists', 'absent', 'count', 'text', 'visible', 'hidden', 'style', 'attr', 'js']),
  selector: z.string().optional(), description: z.string().optional(), route: z.string().optional(),
  contains: z.string().optional(), equals: z.union([z.string(), z.number()]).optional(), matches: z.string().optional(),
  min: z.number().optional(), max: z.number().optional(), property: z.string().optional(), name: z.string().optional(), code: z.string().optional(),
});
const serverFnShape = z.object({ name: z.string(), description: z.string().optional(), code: z.string(), schedule: z.string().optional(), timezone: z.string().optional() });

export const changeShape = {
  title: z.string().describe('2-6 words, sentence case'),
  summary: z.string().describe('one plain sentence for the person'),
  routes: z.array(z.string()).describe('path patterns where the change runs, e.g. ["/orders", "/orders/*"] or ["**"]'),
  css: z.string().optional().describe('stylesheet active while the change runs'),
  js: z.string().optional().describe('body of async function (ctx) { ... }'),
  anchors: z.array(anchorShape).optional().describe('host-app elements the change depends on'),
  checks: z.array(checkShape).optional().describe('1-4 assertions proving it works on the current page'),
  server: z.array(serverFnShape).optional().describe('sandboxed server functions'),
};

const STEP = {
  inspect_page: (a) => ({ label: 'Looking closer at the page', detail: a.selector }),
  // a label with values also comes as a key and its values, so a translated widget can show it in the person's language
  find_elements: (a) => { const text = cut(String(a.text ?? ''), 40); return { label: `Finding “${text}”`, labelKey: 'Finding “{text}”', labelVars: { text } }; },
  list_api_calls: () => ({ label: 'Checking the app’s data' }),
  get_api_call: (a) => ({ label: 'Reading the app’s data', detail: a.path }),
  read_change: () => ({ label: 'Reading your existing change' }),
  test_server_function: (a) => ({ label: `Testing server function`, detail: a.name }),
  describe_data: (a) => ({ label: 'Looking at the data', detail: a.table || a.connector }),
  query_data: (a) => ({ label: 'Querying the data', detail: a.connector }),
  read_file: (a) => ({ label: 'Reading the app’s code', detail: a.path }),
  search_code: (a) => ({ label: 'Searching the app’s code', detail: a.pattern }),
  list_files: (a) => ({ label: 'Looking through the app’s files', detail: a.pattern }),
};

export function stepFor(name, args) {
  const f = STEP[name];
  if (!f && String(name).startsWith('app_')) return { label: 'Asking the app', detail: String(name).slice(4) };
  return f ? f(args || {}) : null;
}

// The app's own read-only capabilities as agent tools (capabilities[].agent: true): app_<name>, with the arguments
// the owner described ("type: description", "?" for optional). Each call goes to the app signed as the person, so the
// app answers exactly what they may see. Answers are cut at 8,000 characters (and redacted by the caller).
export function capabilityTools(capabilities, call) {
  return (capabilities || []).map((c) => {
    const shape = {};
    for (const [k, spec] of Object.entries(c.args || {})) {
      const a = parseArgSpec(spec); if (!a) continue;
      let t = a.type === 'boolean' ? z.boolean() : a.type === 'number' ? z.number() : a.type === 'integer' ? z.number().int() : z.string();
      if (a.description) t = t.describe(a.description);
      shape[k] = a.optional ? t.optional() : t;
    }
    return {
      name: agentToolName(c.name),
      description: `Read from the app's own server, as this person (what they may see): ${c.description || c.name}. Read-only. Returns JSON.`,
      shape,
      handler: async (args) => {
        try {
          const out = await call(c.name, args || {});
          const str = typeof out === 'string' ? out : JSON.stringify(out, null, 1);
          return str.length > 8000 ? `${cut(str, 8000)}\n… (cut at 8000 characters; ask for less)` : str;
        } catch (e) { return `The app could not answer: ${e && e.message ? e.message : e}`; }
      },
    };
  });
}

// deps: { emit, submit(change) -> Promise<string>, ask(question, options) -> Promise<string>, cannot(reason, request) -> string,
//         testFn({name, code, input}) -> Promise<object>, existing: [], getChangeCode(id) -> object|null, serverFunctions: bool }
export function makeTools(run, deps) {
  let page = null;
  const dom = () => (page ||= pageDom(run.context && run.context.snapshot));
  const endpoints = (run.context && run.context.endpoints) || [];
  const tools = [
    {
      name: 'inspect_page',
      description: 'Show the snapshot HTML of elements matching a CSS selector (">>>" pierces shadow roots, as in the live page). Use it to see structure, classes and attributes before writing selectors, and to check a selector matches what you expect.',
      shape: { selector: z.string(), limit: z.number().optional().describe('max elements to show, default 3') },
      handler: async ({ selector, limit }) => {
        const r = dom().inspect(selector, { limit: Math.min(10, limit || 3) });
        return r.count ? `${r.count} match${r.count === 1 ? '' : 'es'}${r.note ? ` (${r.note})` : ''}:\n${r.html}` : r.hint;
      },
    },
    {
      name: 'find_elements',
      description: 'Find the deepest elements whose text or label contains the given text. Returns a suggested selector path and HTML for each.',
      shape: { text: z.string(), selector: z.string().optional().describe('limit the search to elements matching this selector') },
      handler: async ({ text, selector }) => {
        const r = dom().find(text, { selector: selector || '*' });
        if (r.error) return r.error;
        if (!r.count) return `No element contains "${text}". It may be rendered later, inside a canvas, or worded differently.`;
        return r.matches.map((m, i) => `${i + 1}. ${m.path}\n${m.html}`).join('\n\n');
      },
    },
    {
      name: 'get_api_call',
      description: 'Show the observed request/response shape and a redacted sample for one of the app\'s API endpoints (from the list in the page context).',
      shape: { path: z.string().describe('the endpoint path, e.g. /api/orders or /api/orders/:id'), method: z.string().optional() },
      handler: async ({ path: p, method }) => {
        const e = endpoints.find((x) => (x.path === p || x.example === p || (x.example || '').split('?')[0] === p) && (!method || x.method === method.toUpperCase())) || endpoints.find((x) => x.path.includes(p) || (x.example || '').includes(p));
        if (!e) return `No observed call matches ${p}. Observed: ${endpoints.map((x) => `${x.method} ${x.path}`).join(', ') || 'none'}. You can still try ctx.api.get(path) if you know the endpoint from the code.`;
        return JSON.stringify({ method: e.method, path: e.path, example: e.example, query: e.query, status: e.status, request: e.request, responseShape: e.response, sample: e.sample }, null, 1).slice(0, 12000);
      },
    },
    {
      name: 'read_change',
      description: 'Read the full code of one of the person\'s existing changes by title or id.',
      shape: { id: z.string().describe('change id or exact title') },
      handler: async ({ id }) => {
        const c = await deps.getChangeCode(id);
        return c ? JSON.stringify(c, null, 1).slice(0, 20000) : `No change "${id}". Their changes: ${deps.existing.map((x) => x.title).join(', ') || 'none'}`;
      },
    },
  ];
  if (deps.serverFunctions) {
    tools.push({
      name: 'test_server_function',
      description: 'Run a server function once in the sandbox with a test input and see its result, logs or error. Side effects (store writes, notify, email, app actions) are simulated, not performed.',
      shape: { name: z.string(), code: z.string(), input: z.any().optional() },
      handler: async ({ name, code, input }) => {
        const r = await deps.testFn({ name, code, input: input ?? null });
        return JSON.stringify(r, null, 1).slice(0, 8000);
      },
    });
  }
  if (deps.data && deps.data.connectors.length) {
    const names = deps.data.connectors.map((c) => c.name);
    const pick = (c) => c || names[0];
    tools.push(
      {
        name: 'describe_data',
        description: `Explore the owner-connected data (${names.join(', ')}). No table: list the tables you can use with row estimates and flags (a page at a time; pass search to find tables by words in their name, description or columns). With a table: its columns and types, links to other tables, and a few sample rows. Acts as this person.`,
        shape: { connector: z.string().optional().describe(`one of: ${names.join(', ')}`), table: z.string().optional(), search: z.string().optional().describe('words a table name, description or column must contain, e.g. "invoice customer"'), page: z.number().optional().describe('page of the table list, from 1') },
        handler: async ({ connector, table, search, page }) => {
          const name = pick(connector);
          if (!table) {
            // Big schemas (thousands of tables) come a page at a time, so every table can be found and none is cut off
            // silently in the middle of the list.
            const PAGE = 100;
            const p = Math.max(1, Math.floor(Number(page) || 1));
            const r = await deps.data.run(name, { kind: 'tables', search: search || undefined, offset: (p - 1) * PAGE, limit: PAGE });
            const total = r.total ?? r.tables.length; const matched = r.matched ?? total;
            if (!r.tables.length) return search ? `No tables in "${name}" match "${search}" (${total} tables available in all).` : total ? `No tables on page ${p}; there are ${total}.` : `No tables in "${name}" are available to this person.`;
            const from = (p - 1) * PAGE + 1; const to = from + r.tables.length - 1;
            const cols = matched > 40 ? 8 : 14;
            const head = `${total} tables in "${name}"${search ? `, ${matched} matching "${search}"` : ''}${matched > r.tables.length ? `; showing ${from}-${to}${to < matched ? ` (next: page ${p + 1})` : ''}` : ''}${!search && total > PAGE ? '. Pass search to find tables by name or column.' : ''}`;
            return `${head}\n` + r.tables.map((t) => `- ${t.name}${t.rowEstimate != null ? ` (~${t.rowEstimate} rows)` : ''}${t.perPerson ? ` [per-person by ${t.perPerson.column}]` : ''}${t.writable ? ' [writable]' : ''}${t.view ? ' [view]' : ''}: ${t.columns.slice(0, cols).map((c) => c.name).join(', ')}${t.columns.length > cols ? `, … (${t.columns.length} columns)` : ''}`).join('\n').slice(0, 14000);
          }
          const r = await deps.data.run(name, { kind: 'describe', table, sample: 3 });
          let text; try { text = JSON.stringify(r, null, 1); } catch (_) { text = JSON.stringify(r); }
          return text.length > 12000 ? `${text.slice(0, 12000)}… (cut; ask for fewer columns with query_data)` : text;
        },
      },
      {
        name: 'query_data',
        description: 'Run a read against a data connector as this person and see the rows (at most 20). Pass sql (one SELECT with $1-style params) or select (the structured form). Use it to check your query returns what the change needs before submitting.',
        shape: {
          connector: z.string().optional(),
          sql: z.string().optional(),
          params: z.array(z.any()).optional(),
          select: z.object({ table: z.string(), columns: z.array(z.string()).optional(), where: z.any().optional(), orderBy: z.any().optional(), limit: z.number().optional(), groupBy: z.array(z.string()).optional(), aggregates: z.any().optional() }).optional(),
        },
        handler: async ({ connector, sql, params, select }) => {
          const name = pick(connector);
          try {
            const r = sql ? await deps.data.run(name, { kind: 'sql', sql, params: params || [], limit: 20 }) : select ? await deps.data.run(name, { ...select, kind: 'select', limit: Math.min(select.limit || 20, 20) }) : null;
            if (!r) return 'Pass sql or select.';
            return JSON.stringify({ count: r.count, truncated: r.truncated, rows: r.rows }, null, 1).slice(0, 12000);
          } catch (e) { return `Query refused or failed: ${e.message}`; }
        },
      },
    );
  }
  // the app's own read-only capabilities (capabilities[].agent), before the last three (code tools go in there too)
  if (Array.isArray(deps.appTools) && deps.appTools.length) tools.push(...deps.appTools);
  tools.push(
    {
      name: 'submit_change',
      description: 'Submit the complete change. It is validated, then applied as a live preview in the person\'s browser, where your anchors and checks run. Returns the test result. Fix and resubmit on failure. After a pass, finish with one short sentence and no more tool calls.',
      shape: changeShape,
      handler: async (args) => deps.submit(args),
    },
    {
      name: 'ask_user',
      description: 'Ask the person one short clarifying question (only when the request is genuinely ambiguous). Waits for their answer and returns it.',
      shape: { question: z.string(), options: z.array(z.string()).optional().describe('2-4 short answers they can click') },
      handler: async ({ question, options }) => deps.ask(question, options || []),
    },
    {
      name: 'cannot_do',
      description: 'Use when the request needs the app itself to change for everyone (backend, shared data, permissions). Explain briefly and write the request for the developer. Then stop.',
      shape: { reason: z.string().describe('one or two sentences for the person'), request_for_developer: z.string().describe('a clear feature request the developer can act on') },
      handler: async ({ reason, request_for_developer: req }) => deps.cannot(reason, req),
    },
  );
  return tools;
}

// Read-only source tools for providers without built-in file tools (the Messages API provider).
// Files that commonly hold credentials, across stacks: env files, keys and keystores, cloud and CI credentials,
// framework secret configs (Rails, .NET, Azure Functions, Cloudflare, WordPress, Terraform state), databases.
const SECRET_FILE = /(^|\/)(\.env[^/]*|\.envrc|.*\.pem|.*\.key|.*\.p8|id_(rsa|dsa|ecdsa|ed25519)[^/]*|\.npmrc|\.yarnrc\.yml|\.netrc|\.pgpass|\.pypirc|\.git-credentials|\.htpasswd|\.dockercfg|\.vault-token|\.boto|\.s3cfg|credentials(\.[^/]*)?|secrets?(\.[^/]*)?|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|.*\.kdbx|.*\.ovpn|.*\.sqlite3?|.*\.db|.*\.tfstate(\.backup)?|.*\.tfvars(\.json)?|\.dev\.vars|wp-config\.php|database\.ya?ml|master\.key|appsettings(\.[^/]*)?\.json|local\.settings\.json|.*service[-_]?account[^/]*\.json|serviceAccountKey[^/]*\.json|firebase-adminsdk[^/]*\.json|kubeconfig[^/]*)$/i;
// Folders that only hold credentials or repository internals. Case-insensitive, like the file rule: on macOS and
// Windows .GIT/config and .Liquid/admin-token are the same files as .git/config and .liquid/admin-token.
const SECRET_DIR = /(^|\/)(\.git|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.liquid)(\/|$)/i;
const SKIP_DIR = /(^|\/)(node_modules|\.git|\.next|dist|build|\.venv|venv|__pycache__|\.liquid|coverage|\.turbo|\.cache)(\/|$)/i;

export function isSecretPath(p) { const q = String(p).replace(/\\/g, '/'); return SECRET_FILE.test(q) || SECRET_DIR.test(q); }

// Paths with forward slashes on every platform, so the secret and folder rules hold on Windows too.
const posix = (p) => p.split(path.sep).join('/');
const real = (p) => { try { return fs.realpathSync.native(p); } catch (_) { return null; } };
const inside = (dir, p) => { const r = path.relative(dir, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

// blocked: folders never readable whatever their name (Liquid's own data directory, wherever it is configured).
export function safeResolve(root, p, { blocked = [] } = {}) {
  const abs = path.resolve(root, String(p || '.'));
  const rel = posix(path.relative(root, abs));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path is outside the project');
  if (isSecretPath(rel)) throw new Error('that file may contain secrets and is not readable');
  // The file the path really names: a symlink (config/db.yml -> ../.env, docs -> /etc) or another spelling of the
  // name on a case-insensitive disk is checked as what it points at.
  const target = real(abs);
  if (target) {
    const rootReal = real(root) || root;
    if (!inside(rootReal, target)) throw new Error('path is outside the project');
    if (isSecretPath(posix(path.relative(rootReal, target)))) throw new Error('that file may contain secrets and is not readable');
  }
  for (const b of blocked) { if (!b) continue; const br = real(b) || path.resolve(b); if (inside(br, target || abs) || inside(path.resolve(b), abs)) throw new Error('that file is Liquid\'s own data and is not readable'); }
  return abs;
}

// The project's files, from git when the code is a repository (fast on monorepos, and it honours .gitignore), else
// from a walk that skips dependency and build folders. Secret files are never listed. Cached briefly per folder,
// read without blocking the server, and complete up to 200,000 files.
const MAX_FILES = 200000;
const READ_MAX_CHARS = 40000;
const LIST_TTL_MS = 30000;
const lists = new Map();
const yieldNow = () => new Promise((r) => setImmediate(r));
function gitList(root) {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 512 * 1024 * 1024, timeout: 30000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.split('\0').filter(Boolean)));
  });
}
async function walkList(root) {
  const out = []; const stack = [''];
  for (let n = 0; stack.length && out.length < MAX_FILES; n++) {
    const rel = stack.pop();
    let entries = [];
    try { entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP_DIR.test(r)) continue;
      if (e.isDirectory()) stack.push(r);
      else if (e.isFile()) out.push(r);
    }
    if (n % 200 === 199) await yieldNow();
  }
  return out.sort();
}
export async function listFiles(root, { blocked = [] } = {}) {
  const key = `${root}\u0000${blocked.join('\u0000')}`;
  const hit = lists.get(key);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.files;
  // an empty listing (a folder git ignores, inside some enclosing repository) means: walk it instead
  const fromGit = await gitList(root);
  const raw = fromGit && fromGit.length ? fromGit : await walkList(root);
  const skip = blocked.filter(Boolean).map((b) => posix(path.relative(root, path.resolve(b)))).filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r));
  const files = raw.map(posix).filter((f) => !SKIP_DIR.test(f) && !isSecretPath(f) && !skip.some((d) => f === d || f.startsWith(`${d}/`))).slice(0, MAX_FILES);
  lists.set(key, { at: Date.now(), files });
  if (lists.size > 50) lists.delete(lists.keys().next().value);
  return files;
}

// ripgrep, when installed, searches large trees in a fraction of the time; it is used if it is on the PATH.
let rgOk = null;
function hasRipgrep() {
  if (rgOk !== null) return Promise.resolve(rgOk);
  return new Promise((resolve) => execFile('rg', ['--version'], { timeout: 5000, windowsHide: true }, (err) => resolve((rgOk = !err))));
}
export function searchInWorker(root, files, pattern, max, budgetMs) {
  return new Promise((resolve) => {
    const lines = []; let settled = false;
    const w = new Worker(new URL('./search-worker.js', import.meta.url), { workerData: { root, files, pattern, max }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const end = (partial) => { if (settled) return; settled = true; clearTimeout(timer); w.terminate().catch(() => {}); resolve({ lines: lines.slice(0, max), partial }); };
    const timer = setTimeout(() => end(true), budgetMs);
    w.on('message', (m) => { if (m.lines) lines.push(...m.lines); if (m.done) end(false); });
    w.on('error', () => end(true));
    w.on('exit', () => end(true));
  });
}

async function ripgrep(root, pattern, glob, max, blocked) {
  const r = await ripgrepOnce(root, pattern, glob, max, false, blocked);
  // 2 with nothing found: a pattern the default engine can't read (look-around, backreferences); PCRE2 can, when the
  // build has it.
  return r && r.unreadable ? ripgrepOnce(root, pattern, glob, max, true, blocked).then((p) => (p && !p.unreadable ? p : null)) : r;
}
function ripgrepOnce(root, pattern, glob, max, pcre2, blocked = []) {
  return new Promise((resolve) => {
    // --path-separator /: on Windows ripgrep prints .\config\database.yml, which the secret rules (and the ./ strip)
    // would not recognise.
    const args = [...(pcre2 ? ['--pcre2'] : []), '--line-number', '--no-heading', '--color', 'never', '--ignore-case', '--hidden', '--path-separator', '/', '--max-columns', '400', '--max-filesize', '1M', '--max-count', '50'];
    const skip = blocked.filter(Boolean).map((b) => posix(path.relative(root, path.resolve(b)))).filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r));
    for (const d of ['node_modules', '.git', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.liquid', 'coverage', '.turbo', '.cache']) args.push('-g', `!**/${d}/**`);
    if (glob) args.push('-g', glob);
    args.push('-e', pattern, '--', '.');
    const p = spawn('rg', args, { cwd: root, windowsHide: true });
    p.stdout.setEncoding('utf8'); // characters split across chunks stay whole
    const out = []; let buf = ''; let err = ''; let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => { p.kill(); finish({ lines: out, partial: true }); }, 15000);
    p.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/^\.[\\/]/, ''); buf = buf.slice(i + 1);
        const file = line.slice(0, line.indexOf(':')).replace(/\\/g, '/');
        if (file && !isSecretPath(file) && !SKIP_DIR.test(file) && !skip.some((d) => file === d || file.startsWith(`${d}/`))) out.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
        if (out.length >= max) { clearTimeout(timer); p.kill(); return finish({ lines: out }); }
      }
    });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', () => { clearTimeout(timer); finish(null); });
    p.on('close', (code) => { clearTimeout(timer); finish(code === 2 && !out.length ? { lines: out, unreadable: true } : { lines: out }); });
  });
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { const end = glob.indexOf('}', i); re += `(${glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|')})`; i = end; }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// options.blocked: folders the agent must never read (Liquid's data directory, wherever it is configured).
export function codeTools(root, { blocked = [] } = {}) {
  return [
    {
      name: 'list_files',
      description: 'List project files matching a glob (e.g. "src/**/*.tsx"). Honours .gitignore; skips node_modules, build output and secret files.',
      shape: { pattern: z.string() },
      handler: async ({ pattern }) => {
        const re = globToRegex(pattern);
        const files = (await listFiles(root, { blocked })).filter((f) => re.test(f));
        return files.length ? files.slice(0, 300).join('\n') + (files.length > 300 ? `\n…${files.length - 300} more (narrow the pattern)` : '') : 'No files match.';
      },
    },
    {
      name: 'read_file',
      description: 'Read a project file (read-only). Optional 1-based line offset and limit.',
      shape: { path: z.string(), offset: z.number().optional(), limit: z.number().optional() },
      handler: async ({ path: p, offset, limit }) => {
        const abs = safeResolve(root, p, { blocked });
        const st = await fs.promises.stat(abs);
        if (st.size > 2_000_000) return 'File is too large to read.';
        const lines = (await fs.promises.readFile(abs, 'utf8')).split('\n');
        const start = Math.max(0, (offset || 1) - 1); const end = Math.min(lines.length, start + (limit || 400));
        // Bounded in characters too: one minified line can be megabytes.
        let out = ''; let i = start;
        for (; i < end && out.length < READ_MAX_CHARS; i++) { const l = lines[i]; out += `${String(i + 1).padStart(5)}  ${l.length > 2000 ? `${l.slice(0, 2000)}… (${l.length - 2000} more characters on this line)` : l}\n`; }
        return out.replace(/\n$/, '') + (i < lines.length ? `\n… ${lines.length - i} more lines (continue with offset ${i + 1})` : '');
      },
    },
    {
      name: 'search_code',
      description: 'Search project files for a regular expression (case-insensitive). Returns matching lines with file and line number. Pass a glob to narrow it on large codebases.',
      shape: { pattern: z.string(), glob: z.string().optional() },
      handler: async ({ pattern, glob }) => {
        try { new RegExp(pattern, 'i'); } catch (e) { return `Bad regex: ${e.message}`; }
        const MAX = 200;
        if (await hasRipgrep()) {
          const r = await ripgrep(root, pattern, glob, MAX, blocked);
          if (r) return r.lines.length ? r.lines.join('\n') + (r.partial ? '\n… (stopped after 15 seconds; narrow it with a glob)' : '') : 'No matches.';
        }
        // Without ripgrep (or for a pattern it can't read): search in a worker thread, stopped after 15 seconds, so no
        // pattern or file can stall the server.
        const g = glob ? globToRegex(glob) : null;
        const files = (await listFiles(root, { blocked })).filter((f) => !g || g.test(f));
        const { lines: out, partial } = await searchInWorker(root, files, pattern, MAX, 15000);
        return out.length ? out.join('\n') + (partial ? '\n… (stopped after 15 seconds; narrow it with a glob or simplify the pattern)' : '') : partial ? 'No matches in the files searched within 15 seconds; narrow it with a glob or simplify the pattern.' : 'No matches.';
      },
    },
  ];
}

export { formatReport };
