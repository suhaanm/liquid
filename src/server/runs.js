// Runs: one agent session that produces (or repairs) a change. Streams events to the browser,
// waits for the browser's test results and the person's answers, and records cost.
import { uid, now, j, pj } from './db.js';
import { isTransient, resolveAi } from './agent/providers.js';
import { makeTools, codeTools, safeResolve } from './agent/tools.js';
import { resolveRef } from './identity.js';
import fs from 'node:fs';
import path from 'node:path';
import { systemPrompt, userMessage, formatReport } from './agent/prompt.js';
import { validateChange } from './validate.js';
import { pageDom } from './agent/pagedom.js';
import { createRedactor } from './redact.js';
import { matchRoute } from '../shared/routes.js';

// What the owner wants the agent to know: context.instructions (text, or "file:docs/liquid.md"), and
// context.files (paths under source.root to read in full, e.g. a design-system guide). Capped at 30 KB.
const instructionCache = new Map();
function ownerInstructions(cfg) {
  const c = cfg.context || {};
  const key = JSON.stringify([c, cfg.source && cfg.source.root]);
  const hit = instructionCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.text;
  const parts = [];
  try { const t = resolveRef(c.instructions); if (t) parts.push(String(t)); } catch (e) { parts.push(`(could not read the owner's instructions: ${e.message})`); }
  for (const f of [].concat(c.files || [])) {
    try { const abs = cfg.source && cfg.source.root ? safeResolve(cfg.source.root, f) : path.resolve(cfg.cwd || '.', f); parts.push(`--- ${f} ---\n${fs.readFileSync(abs, 'utf8')}`); } catch (_) {}
  }
  const text = parts.join('\n\n').slice(0, 30000);
  instructionCache.set(key, { text, at: Date.now() });
  return text;
}

const TERMINAL = new Set(['ready', 'kept', 'discarded', 'cannot', 'answered', 'error', 'cancelled', 'expired', 'repaired', 'failed']);

export function createRuns({ db, changes, functions, provider = null, providerFor = null, cfgFor, pushUser, hasStream, data = null, personOf = null, cluster = null, alert = async () => {}, onFinish = null, redactorFor = null, log = console }) {
  const providerOf = (project) => (providerFor ? providerFor(project) : provider);
  const live = new Map();          // runId -> run (runs this server is executing)
  const queue = [];                // runs waiting for a slot
  const remote = new Map();        // runId -> { streams, lastId, buffering, buffer } for runs on another server
  const shared = !!(cluster && cluster.shared);
  let active = 0;

  // Writes for one run are chained so they land in order even on a connection pool.
  function persist(run) {
    run.saving = (run.saving || Promise.resolve()).then(() => db.run('UPDATE runs SET status = ?, events = ?, error = ?, cost_usd = ?, turns = ?, input_tokens = ?, output_tokens = ?, change_id = ?, finished_at = ? WHERE id = ?',
      run.status, j(run.events.slice(-200)), run.error || null, run.costUsd || 0, run.turns || 0, run.inputTokens || 0, run.outputTokens || 0, run.changeId || null, TERMINAL.has(run.status) ? now() : null, run.id)).catch((e) => log.warn('[liquid] could not save a run:', e.message));
    return run.saving;
  }

  function emit(run, type, data = {}) {
    const ev = { id: run.events.length + 1, type, data, at: now() };
    run.events.push(ev);
    for (const s of run.subscribers) s.send(type, data, ev.id);
    if (shared) cluster.publish('run', { id: run.id, ev }).catch(() => {});
    if (['proposal', 'question', 'cannot', 'done', 'error', 'cancelled', 'status'].includes(type)) persist(run);
  }

  const TOKENS_ONLY = createRedactor({ redact: ['tokens'] });
  const PAGE_DATA_TOOLS = new Set(['inspect_page', 'find_elements', 'get_api_call', 'query_data', 'describe_data', 'test_server_function']);
  function setStatus(run, status, label) { run.status = status; emit(run, 'status', { status, label }); }

  async function create({ project, user, prompt, changeId = null, context = {}, kind = 'generate', repair = null }) {
    const id = uid('run_');
    const redactor = redactorFor ? redactorFor(project) : null;
    if (redactor && redactor.active) context = redactor.context(context || {});
    const run = {
      id, project, userId: user.id, user, prompt, changeId, refineOf: changeId, context, kind, repair, status: 'queued', events: [], subscribers: new Set(),
      waiters: { verify: new Map(), reply: null }, attempts: 0, proposal: null, outcome: null, abort: new AbortController(), startedAt: now(), costUsd: 0, turns: 0, lastReport: null,
    };
    const ai = resolveAi(cfgFor(project).ai);
    await db.run('INSERT INTO runs (id, project, user_id, kind, change_id, prompt, status, events, started_at, model, provider, instance_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, project, user.id, kind, changeId, prompt || '', 'queued', '[]', run.startedAt, ai.model || null, ai.provider, cluster ? cluster.id : null);
    live.set(id, run);
    queue.push(run);
    pump();
    return run;
  }

  // ai.maxConcurrent counts per server; ai.maxConcurrentTotal (with several servers) caps requests running across
  // all of them and all projects, counted in the database before each start (two servers starting at the same instant
  // can briefly go one over; a request that resumes after asking the person a question is not counted again).
  let totalCheck = null;
  const waitForSlot = () => { for (const r of queue) if (r.status === 'queued') emit(r, 'status', { status: 'queued', label: 'Waiting for a free slot' }); };
  // Fair shares: the next run is the oldest from the tenant (or project) with the fewest runs going, so one busy
  // tenant, or a crowd of guests, can't hold every slot while others wait.
  const activeBy = new Map();
  const shareKey = (run) => `${run.project}|${(run.user && run.user.tenant) || ''}`;
  const nextIndex = () => {
    let best = 0; let bestN = Infinity;
    for (let i = 0; i < queue.length; i++) { const n = activeBy.get(shareKey(queue[i])) || 0; if (n < bestN) { best = i; bestN = n; if (!n) break; } }
    return best;
  };
  // A request that waits on a person (a question, a test in their browser) gives its slot back meanwhile and takes
  // the next free one when it resumes, ahead of new requests.
  const resumeQueue = [];
  const takeSlot = (run) => { run.holding = true; active++; const k = shareKey(run); activeBy.set(k, (activeBy.get(k) || 0) + 1); };
  const freeSlot = (run) => { if (!run.holding) return; run.holding = false; active--; const k = shareKey(run); const n = (activeBy.get(k) || 1) - 1; if (n) activeBy.set(k, n); else activeBy.delete(k); };
  async function whileWaiting(run, promise) {
    freeSlot(run); pump();
    try { return await promise; } finally { await new Promise((resolve) => { resumeQueue.push({ run, resolve }); pump(); }); }
  }
  let draining = false;
  function pump() {
    while (resumeQueue.length && active < (cfgFor(resumeQueue[0].run.project).ai.maxConcurrent || 3)) { const { run, resolve } = resumeQueue.shift(); takeSlot(run); resolve(); }
    // Shutting down: requests already going may resume, nothing new starts.
    if (resumeQueue.length || draining) return;
    while (queue.length) {
      const idx = nextIndex();
      const run = queue[idx];
      const cfg = cfgFor(run.project);
      if (active >= (cfg.ai.maxConcurrent || 3)) { waitForSlot(); return; }
      const total = shared ? Number(cfg.ai.maxConcurrentTotal) || 0 : 0;
      if (total && !run.slotChecked) {
        if (totalCheck) return;
        // a slow database never stalls the queue: after 5 s the run starts anyway
        totalCheck = Promise.race([db.get("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'"), new Promise((r) => { const tm = setTimeout(() => r({ n: 0 }), 5000); tm.unref?.(); })]).then((r) => {
          totalCheck = null;
          if (Number(r && r.n) < total) { run.slotChecked = true; pump(); } else { waitForSlot(); setTimeout(pump, 1500).unref?.(); }
        }, () => { totalCheck = null; run.slotChecked = true; pump(); });
        return;
      }
      queue.splice(idx, 1);
      if (run.status !== 'queued' || run.finalized) continue; // cancelled, or ended while it waited
      takeSlot(run);
      execute(run).catch((e) => { log.error('[liquid] run crashed', e); finish(run, 'error', { message: e.message }); }).finally(() => {
        freeSlot(run);
        pump(); setTimeout(() => { if (TERMINAL.has(run.status)) live.delete(run.id); }, 15 * 60000).unref();
      });
    }
  }

  function finish(run, status, data = {}) {
    if (run.finalized) return;
    run.finalized = true;
    run.status = status;
    if (onFinish) { try { onFinish(run); } catch (_) {} }
    if (status === 'error') {
      // The full error is kept for the owner (dashboard, and owners' own widget); everyone else gets a plain
      // message, because provider errors can mention the operator's account.
      run.error = data.detail || data.message;
      emit(run, 'error', { message: run.user && run.user.owner && data.detail ? data.detail : data.message });
    }
    else if (status === 'cancelled') emit(run, 'cancelled', {});
    persist(run);
    if (['error', 'cancelled', 'cannot', 'answered', 'expired', 'failed', 'repaired', 'kept', 'discarded'].includes(status)) {
      for (const s of run.subscribers) { s.send('end', {}); s.close(); }
      run.subscribers.clear();
      if (shared) cluster.publish('run', { id: run.id, end: true }).catch(() => {});
    }
  }

  async function changeForClient(run, id, version, change) {
    const c = await changes.get(id);
    return { id, title: change.title, summary: change.summary, scope: c ? c.scope : 'user', version: { version, css: change.css, js: change.js, routes: change.routes, anchors: change.anchors, checks: change.checks, server: change.server } };
  }

  async function execute(run) {
    const cfg = cfgFor(run.project);
    // The app-wide budget is checked again when a queued request starts (others may have used it up meanwhile).
    if (run.kind !== 'repair' && cfg.ai.budgetPerProjectPerDayUsd) {
      const spent = ((await db.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND started_at > ?', run.project, now() - 86400000)) || {}).c || 0;
      if (spent >= cfg.ai.budgetPerProjectPerDayUsd) { finish(run, 'error', { message: 'This app has reached today\'s limit for changes. Try again tomorrow.' }); return; }
    }
    setStatus(run, 'running', run.kind === 'repair' ? 'Repairing your change' : 'Thinking');
    emit(run, 'step', { key: 'ctx', label: run.kind === 'repair' ? 'Looking at what changed in the app' : 'Reading this page', state: 'done' });
    emit(run, 'step', { key: 'think', label: 'Working out the change', state: 'now' });

    const existing = (await changes.listForUserSummary(run.project, run.userId)).filter((c) => c.id !== run.refineOf);
    let refining = null;
    if (run.refineOf) {
      const c = await changes.get(run.refineOf);
      if (c && (c.user_id === run.userId || run.user.owner)) {
        const v = await changes.versionOf(c.id, c.current_version || (await changes.latestVersionNumber(c.id)));
        const history = (await db.all("SELECT prompt FROM runs WHERE change_id = ? AND kind = 'generate' AND prompt != '' ORDER BY started_at", c.id)).map((r) => r.prompt).filter((p) => p !== run.prompt);
        if (v) refining = { id: c.id, title: c.title, version: v.version, routes: v.routes, css: v.css, js: v.js, anchors: v.anchors, checks: v.checks, server: v.server, history: [c.intent, ...history].filter(Boolean).slice(-6) };
      } else run.refineOf = null;
    }

    const serverFunctions = !!(cfg.functions && cfg.functions.enabled !== false);
    const deps = {
      existing,
      serverFunctions,
      getChangeCode: async (idOrTitle) => {
        const row = await db.get("SELECT * FROM changes WHERE project = ? AND user_id = ? AND (id = ? OR title = ?) AND status != 'draft'", run.project, run.userId, idOrTitle, idOrTitle);
        if (!row) return null;
        const v = await changes.versionOf(row.id, row.current_version);
        return { id: row.id, title: row.title, summary: row.summary, ...(v || {}) };
      },
      testFn: async ({ name, code, input }) => {
        const r = await functions.invoke({ project: run.project, userId: run.userId, changeId: run.changeId || null, name, code, input, dryRun: true, trigger: 'test' });
        return { ok: r.ok, result: r.result, error: r.error, logs: (r.logs || []).map((l) => `${l.level}: ${l.text}`), simulatedSideEffects: r.simulated, ms: r.ms };
      },
      submit: (input) => submit(run, input, cfg),
      ask: (question, options) => ask(run, question, options, cfg),
      cannot: (reason, request) => { run.outcome = { type: 'cannot', reason, request }; emit(run, 'cannot', { reason, request }); return 'Recorded and shown to the person. Stop now; no more tool calls.'; },
    };
    // Data connectors this person may use (owners see more); the agent explores them as this person.
    if (data) {
      const ownerRow = await db.get('SELECT owner FROM users WHERE project = ? AND id = ?', run.project, run.userId);
      const req = { user: await personOf(run.project, run.userId), owner: !!(ownerRow && ownerRow.owner), changeId: run.changeId || null, dryRun: true, source: 'agent' };
      try {
        const avail = await data.available(run.project, req);
        deps.data = { connectors: avail.connectors.filter((c) => !c.error), all: avail.connectors, run: (name, op) => data.run(run.project, req, name, op) };
      } catch (e) { log.warn('[liquid] data connectors unavailable:', e.message); }
    }
    let tools = makeTools(run, deps);
    // What the page and the data show passes through the operator's redaction rules on its way to the model.
    const redactor = redactorFor ? redactorFor(run.project) : null;
    if (redactor && redactor.active) {
      tools = tools.map((t) => (PAGE_DATA_TOOLS.has(t.name) ? { ...t, handler: async (a) => { const out = await t.handler(a); return typeof out === 'string' ? redactor.text(out) : redactor.deep(out); } } : t));
    }
    // The app's source is for owners by default (source.agentAccess: "owners" | "everyone" | "none"): it can hold
    // business logic and configuration that the people using the app should not read through the agent. What the
    // code tools return also passes through redaction (API keys and tokens at least).
    const access = (cfg.source && cfg.source.agentAccess) || 'owners';
    const requesterIsOwner = run.kind === 'repair' ? !!run.repair.reporterOwner : !!(await db.get('SELECT owner FROM users WHERE project = ? AND id = ?', run.project, run.userId) || {}).owner;
    const root = cfg.source && cfg.source.root && (access === 'everyone' || (access === 'owners' && requesterIsOwner)) ? cfg.source.root : null;
    if (root) {
      const codeRedactor = redactor && redactor.active ? redactor : TOKENS_ONLY;
      tools.splice(tools.length - 3, 0, ...codeTools(root).map((t) => ({ ...t, handler: async (a) => codeRedactor.text(String(await t.handler(a))) })));
    }

    const system = systemPrompt({ allowHosts: (cfg.functions && cfg.functions.allowHosts) || [], serverCapabilities: cfg.capabilities || [], hasSource: !!root, serverFunctions, data: deps.data ? deps.data.all : [], instructions: ownerInstructions(cfg) });
    const prompt = userMessage({ prompt: run.prompt, context: run.context, user: { name: run.user.name, timezone: run.user.timezone }, existing, refining, repair: run.repair });

    let result; let steps = 0;
    const ai = resolveAi(cfg.ai);
    const provider = providerOf(run.project);
    for (let attempt = 0; ; attempt++) {
      result = await provider.run({
        system, prompt, tools, model: ai.model, effort: cfg.ai.effort, maxTurns: cfg.ai.maxTurns, signal: run.abort.signal, maxCostUsd: Number(cfg.ai.maxCostPerRequestUsd) > 0 ? Math.max(0.01, Number(cfg.ai.maxCostPerRequestUsd) - run.costUsd) : null,
        onStep: (s) => { steps++; emit(run, 'step', { key: `t${run.events.length}`, label: s.label, detail: s.detail, state: 'now' }); },
        onDebug: (d) => { if (process.env.LIQUID_DEBUG) log.error('[agent]', d); },
      });
      run.costUsd += result.costUsd || 0; run.turns += result.turns || 0;
      if (result.usage) { run.inputTokens = (run.inputTokens || 0) + (result.usage.input || 0); run.outputTokens = (run.outputTokens || 0) + (result.usage.output || 0); }
      // Retry a busy or still-starting AI service, but only before any work happened (nothing to repeat).
      const retryable = result.error && (result.transient ?? isTransient(result.error)) && !steps && !run.proposal && !run.outcome && run.status !== 'cancelled';
      if (!retryable || attempt >= 2) break;
      log.warn(`[liquid] AI service error, retrying (${attempt + 1}/2): ${String(result.error).slice(0, 160)}`);
      emit(run, 'step', { key: `retry${attempt}`, label: 'The AI service is busy, trying again', state: 'now' });
      await new Promise((r) => setTimeout(r, (attempt + 1) * 4000).unref?.());
      if (run.status === 'cancelled') return;
    }
    if (run.status === 'cancelled') return;
    if (result.error === 'cancelled') return finish(run, 'cancelled');

    if (run.kind === 'repair') return finishRepair(run, result);

    if (run.outcome && run.outcome.type === 'cannot') return finish(run, 'cannot');
    if (run.outcome && run.outcome.type === 'expired') return finish(run, 'expired');
    if (run.proposal) {
      const { id, version, change } = run.proposal;
      run.status = 'ready';
      emit(run, 'done', { status: 'ready', change: await changeForClient(run, id, version, change), summary: change.summary || cleanSummary(result.finalText), report: run.lastReport, verified: run.lastReport ? run.lastReport.ok : false, note: result.error ? `The agent stopped early (${result.error}); this is its last attempt.` : (run.lastReport && !run.lastReport.ok ? 'It did not pass every check. Look at the page before keeping it.' : undefined) });
      return;
    }
    // A plain reply (e.g. "you already have this", or an explanation) is an answer, not a failure.
    if (!result.error && result.finalText && String(result.finalText).trim()) {
      emit(run, 'answer', { text: String(result.finalText).trim().slice(0, 2000) });
      return finish(run, 'answered');
    }
    if (result.error) return finish(run, 'error', { message: personError(result.error), detail: String(result.error).slice(0, 600) });
    finish(run, 'error', { message: 'The agent finished without proposing a change. Try rephrasing the request.' });
  }

  function personError(raw) {
    const s = String(raw);
    if (/ran out of turns/i.test(s)) return 'This took more steps than allowed. Try a smaller or more specific request.';
    if (isTransient(s)) return 'Liquid’s AI service is busy right now. Try again in a minute.';
    return 'Liquid’s AI service ran into a problem. Try again, and tell the app’s owner if it keeps happening.';
  }

  function cleanSummary(text) {
    if (!text) return '';
    const t = String(text).replace(/\s+/g, ' ').trim();
    return t.length > 280 ? t.slice(0, 277) + '…' : t;
  }

  async function submit(run, input, cfg) {
    if (run.status === 'cancelled') return 'The person cancelled. Stop.';
    if (run.attempts >= 5) return 'You have used all 5 attempts. Stop now and summarise what still fails in one sentence.';
    let pageOrigin = null; try { pageOrigin = new URL(run.context.url).origin; } catch (_) {}
    const { change, errors, warnings } = validateChange(input, { allowServer: !!(cfg.functions && cfg.functions.enabled !== false), pageOrigin, allowHosts: (cfg.runtime && cfg.runtime.allowHosts) || [] });
    if (errors.length) return `Rejected before testing (nothing was shown to the person):\n- ${errors.join('\n- ')}\nFix these and submit again.`;
    if (run.kind === 'repair' && run.repair.original) {
      // A repair fixes how a change fits the page; it never reaches more pages or gains new server code (the details
      // it works from come from a browser and may be anyone's).
      change.routes = run.repair.original.routes;
      change.server = run.repair.original.server;
    }
    if (!matchRoute(change.routes, new URL(run.context.url || 'http://x/')) && run.kind !== 'repair') {
      return `Rejected: routes ${JSON.stringify(change.routes)} do not include the current page (${new URL(run.context.url || 'http://x/').pathname}), so it cannot be previewed or tested. Include the current page.`;
    }
    run.attempts++;
    const reason = run.kind === 'repair' ? 'repaired after an app update' : run.refineOf ? 'refined' : 'created';
    const saved = await changes.saveProposal({ project: run.project, userId: run.repair ? run.repair.ownerId : run.userId, changeId: run.changeId || run.refineOf, change, reason, runId: run.id, intent: run.prompt, tenant: run.user.tenant || null });
    run.changeId = saved.id;
    run.proposal = { id: saved.id, version: saved.version, change };
    const proposalId = uid('prp_');
    const client = await changeForClient(run, saved.id, saved.version, change);

    let report;
    if (run.kind === 'repair') report = await verifyRepair(run, client, proposalId, cfg);
    else {
      emit(run, 'proposal', { proposalId, attempt: run.attempts, change: client });
      report = await whileWaiting(run, waitVerify(run, proposalId, cfg.ai.verifyTimeoutMs));
    }
    if (run.status === 'cancelled') return 'The person cancelled. Stop.';
    if (!report) {
      run.lastReport = null;
      return 'The person\'s browser did not report a test result in time (they may have closed or navigated away). The change is saved as a preview they can keep or undo. Finish now with one short sentence.';
    }
    // What checks read from the page (texts, js check values) is page content too: it passes through redaction
    // before it is stored or shown to the model.
    const rr = redactorFor ? redactorFor(run.project) : null;
    if (rr && rr.active) report = rr.deep(report);
    run.lastReport = report;
    await changes.setReport(saved.id, saved.version, report);
    if (report.offPage && run.kind !== 'repair') {
      return `The person navigated to ${report.route} before the preview, and this change does not run there, so it could not be tested. Do NOT widen the routes because of this. The change is saved as a preview they can keep or undo. Finish now with one short sentence.`;
    }
    const warn = warnings.length ? `\nLint warnings (fix if cheap): ${warnings.join('; ')}` : '';
    if (report.ok && run.kind === 'repair') await activateRepair(run);
    if (report.ok) return `PASSED in the person's browser:\n${formatReport(report)}${warn}\nDone: finish now with one short sentence for the person, and no more tool calls.`;
    return `FAILED in the person's browser (attempt ${run.attempts} of 5):\n${formatReport(report)}\nThe preview has been rolled back to your next submission. Investigate (inspect_page / find_elements) and submit a fixed version.`;
  }

  function waitVerify(run, proposalId, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { run.waiters.verify.delete(proposalId); resolve(null); }, timeoutMs || 60000);
      if (timer.unref) timer.unref();
      run.waiters.verify.set(proposalId, (report) => { clearTimeout(timer); run.waiters.verify.delete(proposalId); resolve(report); });
    });
  }

  async function ask(run, question, options, cfg) {
    if (run.kind === 'repair') return 'No one is available to answer during a repair. Make the most reasonable choice and continue.';
    run.status = 'waiting';
    emit(run, 'question', { question, options: options.slice(0, 4) });
    const answer = await whileWaiting(run, new Promise((resolve) => {
      const timer = setTimeout(() => { run.waiters.reply = null; resolve(null); }, cfg.ai.replyTimeoutMs || 15 * 60000);
      run.waiters.reply = (text) => { clearTimeout(timer); run.waiters.reply = null; resolve(text); };
    }));
    if (answer == null) { run.outcome = { type: 'expired' }; return 'The person did not answer. Stop now without a change.'; }
    run.status = 'running';
    emit(run, 'reply-ack', { text: answer });
    return `The person answered: ${answer}`;
  }

  // ---------- repair ----------
  async function verifyRepair(run, client, proposalId, cfg) {
    const ownerId = run.repair.ownerId;
    // Prefer a live test in the reporter's browser when they are online on a page the change applies to, but only when
    // the result can be trusted: it is their own change, or they are an owner. Anyone else's report could be made up.
    const trusted = run.repair.scope !== 'global' || run.repair.reporterOwner;
    if (trusted && await hasStream(run.project, run.repair.reporterId)) {
      pushUser(run.project, run.repair.reporterId, 'verify', { runId: run.id, change: { ...client, proposalId } });
      const r = await waitVerify(run, proposalId, 45000);
      if (r) return r;
    }
    // Otherwise check the anchors and selectors against the latest snapshot of the page.
    const dom = pageDom(run.context.snapshot);
    const anchors = (client.version.anchors || []).filter((a) => !a.route || matchRoute([a.route], new URL(run.context.url))).map((a) => ({ selector: a.selector, text: a.text, description: a.description, found: dom.count(a.selector, a.text) > 0 }));
    const selectors = Array.from(String(client.version.js || '').matchAll(/ctx\.(?:watch|\$\$?|ready|hide|table)\(\s*(['"`])([^'"`]+)\1/g)).map((m) => m[2]).filter((s) => !s.includes('${'));
    const missing = selectors.filter((s) => dom.count(s) === 0);
    const checks = missing.map((s) => ({ type: 'exists', selector: s, status: 'fail', detail: 'not in the latest snapshot of the page', description: 'selector used by the js' }));
    return { ok: anchors.every((a) => a.found) && !missing.length, offline: true, anchors, checks, errors: [], route: new URL(run.context.url).pathname, applyMs: 0, note: 'Checked against the latest page snapshot (the person was offline).' };
  }

  // Swap the repaired version in as soon as it passes, so no browser ever re-applies the broken one.
  async function activateRepair(run) {
    if (run.repairActivated) return;
    const c = await changes.get(run.repair.changeId);
    if (!c || !run.proposal) return;
    run.repairActivated = true;
    // A change for everyone is only swapped automatically when an owner asked for the repair (or repair.applyGlobal is
    // "auto"); otherwise the repaired version waits for an owner, and the current one keeps running meanwhile.
    if (c.scope === 'global' && !run.repair.reporterOwner && cfgFor(run.project).repair.applyGlobal !== 'auto') {
      run.repairHeld = true;
      // remembered until an owner picks a version: no further (paid) repairs, and healthy reports don't hide it
      await db.kvSet(`repair-held:${c.id}`, String(run.proposal.version));
      await changes.update(c.id, { status: 'needs-attention' });
      alert(run.project, 'repair-ready', { text: `Liquid repaired “${c.title}” (for everyone) after the app changed. Review version ${run.proposal.version} and use it from the dashboard.`, changeId: c.id }).catch(() => {});
      pushUser(run.project, null, 'changes', { id: c.id });
      return;
    }
    await changes.activate(c.id, run.proposal.version, { status: 'active' });
    await functions.schedule(c.id);
    if (c.scope !== 'global') await functions.notify(run.project, c.user_id, { title: `Repaired “${c.title}”`, body: 'The app changed and your change stopped fitting. Liquid rewrote it to work with the new version.', source: 'Liquid', changeId: c.id });
    pushUser(run.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
  }

  async function finishRepair(run, result) {
    const c = await changes.get(run.repair.changeId);
    if (run.proposal && run.lastReport && run.lastReport.ok && c) {
      await activateRepair(run);
      finish(run, run.repairHeld ? 'ready' : 'repaired');
      return;
    }
    if (c) {
      if (run.proposal && run.proposal.version > (c.current_version || 0)) await changes.discard(c.id, run.proposal.version);
      const attempts = (c.repair_attempts || 0) + 1;
      const maxAttempts = cfgFor(run.project).repair.maxAttempts || 2;
      await changes.update(c.id, { repair_attempts: attempts, status: attempts >= maxAttempts ? 'needs-attention' : 'broken' });
      if (attempts >= maxAttempts) alert(run.project, 'repair-failed', { text: `Liquid could not repair “${c.title}” after the app changed (${attempts} attempts)`, changeId: c.id }).catch(() => {});
      if (attempts >= maxAttempts && c.scope === 'user') await functions.notify(run.project, c.user_id, { title: `“${c.title}” needs your attention`, body: 'The app changed and Liquid could not repair this change automatically. Open Changes and refine it, or turn it off.', source: 'Liquid', changeId: c.id });
      pushUser(run.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    }
    run.error = result.error || 'repair did not pass';
    finish(run, 'failed');
  }

  async function startRepair({ change, reporter, context, reason, details, reporterOwner = false }) {
    const v = await changes.versionOf(change.id, change.current_version);
    const cfg = cfgFor(change.project);
    const user = { id: reporter.id, name: reporter.name, owner: true, timezone: reporter.timezone, tenant: change.tenant || null };
    // the run row exists before the change says "repairing", so cleanup never sees a repair without a run
    const run = await create({
      project: change.project, user, prompt: '', changeId: change.id, context, kind: 'repair',
      repair: { changeId: change.id, ownerId: change.user_id, reporterId: reporter.id, reporterOwner: !!reporterOwner, scope: change.scope, title: change.title, intent: change.intent || change.summary, reason, details, version: v && v.version, model: cfg.ai.model, original: v ? { routes: v.routes, server: v.server } : null },
    });
    await changes.update(change.id, { status: 'repairing' });
    return run;
  }

  // ---------- runs on other servers ----------
  // A browser's event stream may reach a different server than the one running its request. Events travel over the
  // cluster bus; a joining server first asks the owner to replay what it missed, so nothing is lost or duplicated.
  const sendTo = (r, ev) => { if (ev.id <= r.lastId) return; r.lastId = ev.id; for (const s of r.streams) s.send(ev.type, ev.data, ev.id); };
  const endRemote = (id) => { const r = remote.get(id); if (!r) return; for (const s of r.streams) { s.send('end', {}); s.close(); } remote.delete(id); };
  function flush(id, events = []) {
    const r = remote.get(id); if (!r || !r.buffering) return;
    r.buffering = false; clearTimeout(r.timer);
    for (const ev of [...events, ...r.buffer].sort((a, b) => a.id - b.id)) sendTo(r, ev);
    r.buffer = [];
    if (r.ended) endRemote(id);
  }
  if (cluster) {
    cluster.on('run', (m, meta) => {
      if (meta.local) return;
      const r = remote.get(m.id); if (!r) return;
      if (m.end) { if (r.buffering) r.ended = true; else endRemote(m.id); return; }
      if (r.buffering) r.buffer.push(m.ev); else sendTo(r, m.ev);
    });
    cluster.on('run-replay', (m, meta) => { if (!meta.local && m.to === cluster.id) { flush(m.id, m.events || []); if (m.ended) endRemote(m.id); } });
    cluster.on('run-ctl', async (m, meta) => {
      if (meta.local) return;
      const run = live.get(m.id); if (!run) return;
      if (m.op === 'replay') { await cluster.publish('run-replay', { id: run.id, to: m.from, events: run.events.filter((e) => e.id > (m.after || 0)), ended: TERMINAL.has(run.status) && run.status !== 'ready' }); return; }
      if (m.op === 'verify') api.verify(m.id, m.proposalId, m.report);
      else if (m.op === 'reply') api.reply(m.id, m.text);
      else if (m.op === 'cancel') await api.cancel(m.id);
      else if (m.op === 'kept') finish(run, 'kept');
      else if (m.op === 'discarded') finish(run, 'discarded');
    });
  }
  const ctl = (op, id, extra = {}) => cluster.publish('run-ctl', { op, id, from: cluster.id, ...extra });
  const OPEN = ['queued', 'running', 'waiting'];

  const api = {
    create, startRepair, live,
    get: (id) => live.get(id) || null,
    record: (id) => db.get('SELECT * FROM runs WHERE id = ?', id),
    async subscribe(id, stream, after = 0) {
      const run = live.get(id);
      if (!run) {
        const rec = await db.get('SELECT * FROM runs WHERE id = ?', id);
        if (!rec) return false;
        const saved = pj(rec.events, []).filter((e) => e.id > after);
        if (!shared || (TERMINAL.has(rec.status) && rec.status !== 'ready') || !OPEN.concat('ready').includes(rec.status)) {
          for (const ev of saved) stream.send(ev.type, ev.data, ev.id);
          stream.send('end', {}); stream.close();
          return true;
        }
        let r = remote.get(id);
        if (!r) {
          r = { streams: new Set(), lastId: after, buffering: true, buffer: [], ended: false, timer: null };
          remote.set(id, r);
          // if the owner doesn't answer (it stopped), fall back to what was saved
          r.timer = setTimeout(() => flush(id, saved), 3000); r.timer.unref?.();
          ctl('replay', id, { after }).catch(() => flush(id, saved));
        } else if (!r.buffering) for (const ev of saved) if (ev.id > after) stream.send(ev.type, ev.data, ev.id);
        r.streams.add(stream);
        stream.onclose = () => { r.streams.delete(stream); if (!r.streams.size && !r.buffering) remote.delete(id); };
        return true;
      }
      for (const ev of run.events.filter((e) => e.id > after)) stream.send(ev.type, ev.data, ev.id);
      if (TERMINAL.has(run.status) && run.status !== 'ready') { stream.send('end', {}); stream.close(); return true; }
      run.subscribers.add(stream);
      stream.onclose = () => run.subscribers.delete(stream);
      return true;
    },
    async verify(id, proposalId, report) {
      const run = live.get(id);
      if (!run) {
        if (!shared) return false;
        const rec = await db.get('SELECT status FROM runs WHERE id = ?', id);
        if (!rec || !OPEN.includes(rec.status)) return false;
        await ctl('verify', id, { proposalId, report });
        return true;
      }
      const w = proposalId ? run.waiters.verify.get(proposalId) : run.waiters.verify.values().next().value;
      if (!w) return false;
      w(report || { ok: false, errors: [{ message: 'empty report' }] });
      return true;
    },
    async reply(id, text) {
      const run = live.get(id);
      if (!run) {
        if (!shared) return false;
        const rec = await db.get('SELECT status FROM runs WHERE id = ?', id);
        if (!rec || rec.status !== 'waiting') return false;
        await ctl('reply', id, { text: String(text).slice(0, 2000) });
        return true;
      }
      if (!run.waiters.reply) return false;
      run.waiters.reply(String(text).slice(0, 2000));
      return true;
    },
    async cancel(id) {
      const run = live.get(id);
      if (!run) {
        if (!shared) return false;
        const rec = await db.get('SELECT status FROM runs WHERE id = ?', id);
        if (!rec || TERMINAL.has(rec.status)) return false;
        await ctl('cancel', id);
        return true;
      }
      run.status = 'cancelled';
      run.abort.abort();
      for (const w of run.waiters.verify.values()) w(null);
      if (run.waiters.reply) run.waiters.reply(null);
      if (run.proposal) { const c = await changes.get(run.proposal.id); if (c) await changes.discard(c.id, run.proposal.version); }
      finish(run, 'cancelled');
      return true;
    },
    async markKept(id) { const run = live.get(id); if (run) return finish(run, 'kept'); await db.run("UPDATE runs SET status = 'kept', finished_at = ? WHERE id = ?", now(), id); if (shared) await ctl('kept', id); },
    async markDiscarded(id) { const run = live.get(id); if (run) return finish(run, 'discarded'); await db.run("UPDATE runs SET status = 'discarded', finished_at = ? WHERE id = ?", now(), id); if (shared) await ctl('discarded', id); },
    // In progress or waiting for keep/undo, on any server. A proposal nobody acted on stops counting after 15 minutes.
    async activeFor(project, userId) {
      const rows = await db.all("SELECT id, project, user_id, kind, status, change_id, prompt FROM runs WHERE project = ? AND user_id = ? AND ((kind = 'generate' AND status IN ('queued','running','waiting') AND started_at > ?) OR (kind = 'generate' AND status = 'ready' AND finished_at > ?)) ORDER BY started_at",
        project, userId, now() - 6 * 3600000, now() - 15 * 60000);
      return rows.map((r) => ({ id: r.id, project: r.project, userId: r.user_id, kind: r.kind, status: r.status, changeId: r.change_id, prompt: r.prompt, proposalId: r.status === 'ready' ? r.change_id : null }));
    },
    async spentToday(project, userId) { return ((await db.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND user_id = ? AND started_at > ?', project, userId, now() - 86400000)) || {}).c || 0; },
    queued(project) { let n = 0; for (const r of queue) if (r.project === project) n++; return n; },
    async spentTodayGuests(project) { return ((await db.get("SELECT COALESCE(SUM(r.cost_usd), 0) AS c FROM runs r JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ? AND r.started_at > ? AND u.anonymous = 1", project, now() - 86400000)) || {}).c || 0; },
    async spentTodayProject(project) { return ((await db.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND started_at > ?', project, now() - 86400000)) || {}).c || 0; },
    stats() { return { active, queued: queue.filter((r) => r.status === 'queued').length }; },
    // On shutdown: stop every run here and record why, so nobody waits on a server that is gone.
    // Wait (up to ms) for running requests to finish; nothing new starts meanwhile.
    async drain(ms) {
      draining = true;
      const end = Date.now() + Math.max(0, Number(ms) || 0);
      while (Date.now() < end && Array.from(live.values()).some((r) => !TERMINAL.has(r.status) && r.status !== 'queued')) await new Promise((r) => setTimeout(r, 200));
    },
    async stopAll(reason = 'Interrupted: the Liquid server is restarting') {
      draining = true;
      for (const run of live.values()) {
        if (TERMINAL.has(run.status)) continue;
        run.status = 'cancelled'; run.abort.abort();
        for (const w of run.waiters.verify.values()) w(null);
        if (run.waiters.reply) run.waiters.reply(null);
        finish(run, 'error', { message: 'The Liquid server restarted while working on this. Try again.', detail: reason });
      }
      queue.length = 0;
      await Promise.all(Array.from(live.values()).map((r) => r.saving).filter(Boolean));
    },
  };
  return api;
}
