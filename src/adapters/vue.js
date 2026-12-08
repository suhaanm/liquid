// Vue adapter: app.use(LiquidPlugin, { project, user }) and useLiquidExpose() in setup().
import { onBeforeUnmount } from 'vue';
import { Liquid } from '../client/index.js';

export const LiquidPlugin = {
  install(app, options = {}) {
    Liquid.init(options);
    app.config.globalProperties.$liquid = Liquid;
    app.provide('liquid', Liquid);
  },
};

// useLiquidExpose('orders', { description: 'Orders in view', get: () => orders.value })
export function useLiquidExpose(name, definition) {
  const off = Liquid.expose(name, definition);
  onBeforeUnmount(off);
  return off;
}
export { Liquid };
