// Angular runs app code inside zone.js, which counts every timer, listener and observer started in its zone and
// runs change detection after each one. Liquid's own timers (stream pings, scans, the widget's clock) started there
// would keep a big Angular app busy and never "stable" (service worker registration and whenStable-based tests wait
// on that). Liquid starts its work in the root zone instead.
export function outsideZone(fn) {
  const Z = typeof window !== 'undefined' ? window.Zone : null;
  if (Z && Z.root && typeof Z.root.run === 'function' && Z.current && Z.current !== Z.root) return Z.root.run(fn);
  return fn();
}
