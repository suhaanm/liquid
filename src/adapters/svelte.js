// Svelte adapter. In a component: $effect(() => liquidExpose('orders', { description, get: () => orders }))
// (the returned function unexposes, which $effect and onMount both call on teardown). Stores follow Liquid's state:
// $liquidChanges, $liquidSession, and liquidRun() for a request from your own UI (Svelte 3, 4 and 5).
// The built browser bundle: it has everything the widget needs (icons, fonts) baked in, so apps that bundle this
// adapter need nothing beyond useliquid itself.
import { Liquid } from '../../dist/liquid.mjs';

const browser = typeof window !== 'undefined';
export function initLiquid(options) { return Liquid.init(options); }
export function liquidExpose(name, definition) { return Liquid.expose(name, definition); }

// (the store contract: subscribe(fn) calls fn with the value now and on every change, and returns how to stop)
function follow(event, read, initial) {
  return {
    subscribe(fn) {
      let value = browser ? read() : initial;
      fn(value);
      if (!browser) return () => {};
      return Liquid.on(event, (data) => { value = read(data); fn(value); });
    },
  };
}
// The person's changes (and those for everyone): [] until Liquid has them, and when it is off.
export const liquidChanges = follow('changes', (data) => (Array.isArray(data) ? data : Liquid.changes), []);
// The server's session answer (who the person is, owner, features, brand, paused), or null.
export const liquidSession = follow('session', (data) => (data && typeof data === 'object' && data.user ? data : Liquid.session || null), null);
export const useLiquidChanges = () => liquidChanges;
export const useLiquidSession = () => liquidSession;

// const req = liquidRun(); req.ask('…'); then $req.status, $req.proposal, $req.question, and req.keep(), req.undo(),
// req.reply(text), req.cancel(), req.reset() (or liquidRun(run) to follow a run you already have).
const IDLE = Object.freeze({ run: null, status: 'idle', proposal: null, question: null, outcome: null, working: false });
const CLEARS_QUESTION = new Set(['reply-ack', 'proposal', 'done', 'answer', 'cannot', 'error', 'cancelled']);
function runState(run) {
  if (!run) return IDLE;
  let question = null;
  for (const e of run.events || []) { if (e.type === 'question') question = e.data || {}; else if (CLEARS_QUESTION.has(e.type)) question = null; }
  const outcome = run.outcome || null;
  return { run, status: run.status, proposal: run.proposal || null, question, outcome, working: !outcome && !['error', 'cancelled', 'kept', 'discarded'].includes(run.status) };
}
export function liquidRun(given = null) {
  let run = null; let value = IDLE; let offs = [];
  const subs = new Set();
  const set = (v) => { value = v; for (const fn of [...subs]) fn(value); };
  const stop = () => { for (const off of offs) off(); offs = []; };
  const follow = (r) => {
    stop(); run = r || null; set(runState(run));
    if (!run || !subs.size) return;
    const mine = run;
    const update = () => { if (run === mine) set(runState(mine)); };
    const byRun = (d) => { if (d && d.runId === mine.id) update(); };
    offs = [mine.on('*', update), Liquid.on('kept', byRun), Liquid.on('undone', byRun)];
    if (mine.done && mine.done.then) mine.done.then(update);
  };
  run = given || null; value = runState(run);
  const act = (name) => async (...args) => { const r = run; if (!r) return undefined; try { return await r[name](...args); } finally { if (run === r) set(runState(r)); } };
  return {
    subscribe(fn) {
      subs.add(fn); fn(value);
      if (subs.size === 1 && run) follow(run);
      return () => { subs.delete(fn); if (!subs.size) stop(); };
    },
    ask(prompt, opts) { const r = Liquid.ask(prompt, opts); follow(r); return r; },
    reset() { follow(null); },
    keep: act('keep'), undo: act('undo'), reply: act('reply'), cancel: act('cancel'),
  };
}
export const useLiquidRun = liquidRun;
export { Liquid };
