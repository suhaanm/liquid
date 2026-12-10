// How the widget gets its panel (panel.js) the first time it opens. This is the version for bundlers (dist/liquid.mjs,
// useliquid/client): a dynamic import, which esbuild inlines there (the panel stays in that one file). The script tag's build
// (dist/liquid.js) swaps this file for load-script.js, which loads dist/liquid.panel.js (see scripts/build.mjs).
// → a promise of mountPanel
export const fetchPanel = () => import('./panel.js').then((m) => m.mountPanel);
