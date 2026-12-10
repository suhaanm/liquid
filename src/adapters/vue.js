// Vue adapter: app.use(LiquidPlugin, { project, user }), useLiquidExpose() in setup(), and composables that follow
// Liquid's state: useLiquidChanges(), useLiquidSession(), useLiquidRun().
import { onBeforeUnmount, shallowRef, computed, getCurrentScope, onScopeDispose } from 'vue';
// The built browser bundle: it has everything the widget needs (icons, fonts) baked in, so apps that bundle this
// adapter need nothing beyond useliquid itself.
import { Liquid } from '../../dist/liquid.mjs';

const browser = typeof window !== 'undefined';
const disposed = (fn) => { if (getCurrentScope()) onScopeDispose(fn); };

export const LiquidPlugin = {
  install(app, options = {}) {
    // Liquid starts in the browser only; during server rendering this just provides the object.
    if (browser) Liquid.init(options);
    app.config.globalProperties.$liquid = Liquid;
    app.provide('liquid', Liquid);
  },
};

// useLiquidExpose('orders', { description: 'Orders in view', get: () => orders.value })
export function useLiquidExpose(name, definition) {
  if (!browser) return () => {};
  const off = Liquid.expose(name, definition);
  onBeforeUnmount(off);
  return off;
}

function follow(event, read, initial) {
  const r = shallowRef(browser ? read() : initial);
  if (browser) disposed(Liquid.on(event, (data) => { r.value = read(data); }));
  return r;
}
// The person's changes (and those for everyone), a ref kept up to date ([] until Liquid has them, and when it is off).
export function useLiquidChanges() { return follow('changes', (data) => (Array.isArray(data) ? data : Liquid.changes), []); }
// The server's session answer (who the person is, owner, features, brand, paused), or null.
export function useLiquidSession() { return follow('session', (data) => (data && typeof data === 'object' && data.user ? data : Liquid.session || null), null); }

// A request to the agent from your own UI: const { ask, status, proposal, question, keep, undo, reply } = useLiquidRun()
// (refs; or useLiquidRun(run) to follow a run you already have).
const IDLE = Object.freeze({ status: 'idle', proposal: null, question: null, outcome: null, working: false });
const CLEARS_QUESTION = new Set(['reply-ack', 'proposal', 'done', 'answer', 'cannot', 'error', 'cancelled']);
function runState(run) {
  if (!run) return IDLE;
  let question = null;
  for (const e of run.events || []) { if (e.type === 'question') question = e.data || {}; else if (CLEARS_QUESTION.has(e.type)) question = null; }
  const outcome = run.outcome || null;
  return { status: run.status, proposal: run.proposal || null, question, outcome, working: !outcome && !['error', 'cancelled', 'kept', 'discarded'].includes(run.status) };
}
export function useLiquidRun(given = null) {
  const run = shallowRef(null);
  const state = shallowRef(IDLE);
  let offs = [];
  const stop = () => { for (const off of offs) off(); offs = []; };
  const follow = (r) => {
    stop();
    run.value = r || null; state.value = runState(r);
    if (!r) return;
    const update = () => { if (run.value === r) state.value = runState(r); };
    const mine = (d) => { if (d && d.runId === r.id) update(); };
    offs = [r.on('*', update), Liquid.on('kept', mine), Liquid.on('undone', mine)];
    if (r.done && r.done.then) r.done.then(update);
  };
  if (given) follow(given);
  disposed(stop);
  const act = (name) => async (...args) => { const r = run.value; if (!r) return undefined; try { return await r[name](...args); } finally { if (run.value === r) state.value = runState(r); } };
  const field = (k) => computed(() => state.value[k]);
  return {
    run, status: field('status'), proposal: field('proposal'), question: field('question'), outcome: field('outcome'), working: field('working'),
    ask: (prompt, opts) => { const r = Liquid.ask(prompt, opts); follow(r); return r; },
    reset: () => follow(null),
    keep: act('keep'), undo: act('undo'), reply: act('reply'), cancel: act('cancel'),
  };
}
export { Liquid };
