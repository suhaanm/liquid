/* global __DEMO_VERSION__ */
// Injected by vite.config.js from DEMO_VERSION / VITE_DEMO_VERSION at dev/build time.
export const DEMO_VERSION = typeof __DEMO_VERSION__ !== 'undefined' ? __DEMO_VERSION__ : 1;
export const V2 = DEMO_VERSION === 2;
