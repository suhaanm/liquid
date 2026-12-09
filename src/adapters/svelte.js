// Svelte adapter. In a component: $effect(() => liquidExpose('orders', { description, get: () => orders }))
// (the returned function unexposes, which $effect and onMount both call on teardown).
// The built browser bundle: it has everything the widget needs (icons, fonts) baked in, so apps that bundle this
// adapter need nothing beyond useliquid itself.
import { Liquid } from '../../dist/liquid.mjs';
export function initLiquid(options) { return Liquid.init(options); }
export function liquidExpose(name, definition) { return Liquid.expose(name, definition); }
export { Liquid };
