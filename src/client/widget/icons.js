// Icons from Lucide (lucide.dev, ISC licence), tree-shaken into the bundle. Built with
// createElementNS, so they work under Trusted Types and strict CSPs. liquid.js carries the orb's and the toasts' icons;
// the panel adds the rest when it loads (panel-icons.js, through addIcons).
import { createElement, CircleCheck, TriangleAlert, Info, CircleAlert } from 'lucide';

// Liquid's mark: a drop shaped like a pointer's tip (point at anything and it changes).
export const LOGO_PATH = 'M5 5 L16.4 8.81 A6 6 0 1 1 8.81 16.4 Z';
const LOGO = [['path', { d: LOGO_PATH, fill: 'currentColor', stroke: 'none' }]];

const NODES = { logo: LOGO, ok: CircleCheck, warn: TriangleAlert, info: Info, alert: CircleAlert };
export const addIcons = (more) => { for (const k of Object.keys(more)) NODES[k] = more[k]; };

export function icon(name, size = 16, { stroke = 1.75, fill } = {}) {
  const el = createElement(NODES[name] || Info, { width: size, height: size, 'stroke-width': stroke, 'aria-hidden': 'true' });
  if (fill) el.setAttribute('fill', fill);
  el.removeAttribute('class');
  return el;
}
