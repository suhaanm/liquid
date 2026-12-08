// Svelte adapter. In a component: $effect(() => liquidExpose('orders', { description, get: () => orders }))
// (the returned function unexposes, which $effect and onMount both call on teardown).
import { Liquid } from '../client/index.js';
export function initLiquid(options) { return Liquid.init(options); }
export function liquidExpose(name, definition) { return Liquid.expose(name, definition); }
export { Liquid };
