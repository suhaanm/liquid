'use client';
// React adapter: <LiquidProvider> starts Liquid once and follows sign-in changes;
// useLiquidExpose lets components hand live state and actions to changes (ctx.app).
import { useEffect, useRef } from 'react';
// The built browser bundle: it has everything the widget needs (icons, fonts) baked in, so apps that bundle this
// adapter need nothing beyond useliquid itself.
import { Liquid } from '../../dist/liquid.mjs';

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
export { Liquid };
