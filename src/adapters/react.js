'use client';
// React adapter: <LiquidProvider> starts Liquid once and follows sign-in changes;
// useLiquidExpose lets components hand live state and actions to changes (ctx.app).
import * as React from 'react';
// The built browser bundle: it has everything the widget needs (icons, fonts) baked in, so apps that bundle this
// adapter need nothing beyond useliquid itself.
import { Liquid } from '../../dist/liquid.mjs';

const { useEffect, useRef, useState, useCallback } = React;

export function LiquidProvider({ server, project, user = null, token = null, children = null, ...options }) {
  const started = useRef(false);
  const identity = JSON.stringify([user && user.id, user && user.name, token]);
  const last = useRef(identity);
  useEffect(() => {
    // Only what was given: an undefined server or project must not override the script tag's.
    if (!started.current) { started.current = true; Liquid.init({ server, project, user: user || undefined, token: token || undefined, ...options }); return; }
    if (last.current !== identity) { last.current = identity; Liquid.identify(user, token); }
  }, [identity]); // eslint-disable-line react-hooks/exhaustive-deps
  return children;
}

// useLiquidExpose('cart', { description: 'Items in the cart', get: () => cart, call: (args) => addItem(args) })
// The latest closure is always used, so values never go stale.
export function useLiquidExpose(name, definition) {
  const ref = useRef(definition);
  ref.current = definition;
  useEffect(() => {
    const d = ref.current || {};
    const def = { description: d.description, args: d.args };
    if (typeof d === 'function' || d.get || 'value' in d) def.get = (a) => { const cur = ref.current; return typeof cur === 'function' ? cur(a) : cur.get ? cur.get(a) : cur.value; };
    if (d.call) def.call = (a) => ref.current.call(a);
    return Liquid.expose(name, def);
  }, [name]);
}

export function useLiquid() { return Liquid; }

// ---------- state hooks: the person's changes, their session, a request ----------
// One subscription per kind, shared by every component using it; a snapshot that changes only on Liquid's events.
function shared(event, read) {
  let value; let primed = false; let off = null; const subs = new Set();
  const get = () => { if (!primed) { primed = true; value = read(); } return value; };
  const subscribe = (fn) => {
    subs.add(fn);
    if (!off) off = Liquid.on(event, (data) => { primed = true; value = read(data); for (const f of [...subs]) f(); });
    return () => { subs.delete(fn); if (!subs.size && off) { off(); off = null; primed = false; } };
  };
  return { get, subscribe };
}
const EMPTY = Object.freeze([]);
const changesStore = shared('changes', (data) => (Array.isArray(data) ? data : Liquid.changes));
const sessionStore = shared('session', (data) => (data && typeof data === 'object' && data.user ? data : Liquid.session || null));
function useStore(store, serverValue) {
  if (typeof React.useSyncExternalStore === 'function') return React.useSyncExternalStore(store.subscribe, store.get, () => serverValue);
  const [, rerender] = useState(0); // (React 17)
  useEffect(() => store.subscribe(() => rerender((n) => n + 1)), [store]);
  return typeof window === 'undefined' ? serverValue : store.get();
}
// The person's changes (and those for everyone), kept up to date: [] until Liquid has them, and when it is off.
export function useLiquidChanges() { return useStore(changesStore, EMPTY); }
// The server's session answer (who the person is, owner, features, brand, paused), or null.
export function useLiquidSession() { return useStore(sessionStore, null); }

// A request to the agent from your own UI: const { ask, status, proposal, question, keep, undo, reply } = useLiquidRun()
// (or useLiquidRun(run) to follow a run you already have).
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
  const [own, setOwn] = useState(null);
  const run = own || given || null;
  const [state, setState] = useState(() => runState(run));
  useEffect(() => {
    setState(runState(run));
    if (!run) return undefined;
    let live = true;
    const update = () => { if (live) setState(runState(run)); };
    const mine = (d) => { if (d && d.runId === run.id) update(); };
    const offs = [run.on('*', update), Liquid.on('kept', mine), Liquid.on('undone', mine)];
    if (run.done && run.done.then) run.done.then(update);
    return () => { live = false; for (const off of offs) off(); };
  }, [run]);
  const ask = useCallback((prompt, opts) => { const r = Liquid.ask(prompt, opts); setOwn(r); return r; }, []);
  const reset = useCallback(() => setOwn(null), []);
  const act = (name) => async (...args) => { if (!run) return undefined; try { return await run[name](...args); } finally { setState(runState(run)); } };
  return { run, ...state, ask, reset, keep: act('keep'), undo: act('undo'), reply: act('reply'), cancel: act('cancel') };
}
export { Liquid };
