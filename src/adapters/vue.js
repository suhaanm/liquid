// Vue adapter: app.use(LiquidPlugin, { project, user }) and useLiquidExpose() in setup().
import { onBeforeUnmount } from 'vue';
import { Liquid } from '../client/index.js';

export const LiquidPlugin = {
  install(app, options = {}) {
    // Liquid starts in the browser only; during server rendering this just provides the object.
    if (typeof window !== 'undefined') Liquid.init(options);
    app.config.globalProperties.$liquid = Liquid;
    app.provide('liquid', Liquid);
  },
};

// useLiquidExpose('orders', { description: 'Orders in view', get: () => orders.value })
export function useLiquidExpose(name, definition) {
  if (typeof window === 'undefined') return () => {};
  const off = Liquid.expose(name, definition);
  onBeforeUnmount(off);
  return off;
}
export { Liquid };
