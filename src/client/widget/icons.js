// Icons from Lucide (lucide.dev, ISC licence), tree-shaken into the bundle. Built with
// createElementNS, so they work under Trusted Types and strict CSPs.
import {
  createElement, Droplet, ArrowUp, Crosshair, Layers, Bell, Ellipsis, Check, CircleCheck, TriangleAlert, Info, X, Square,
  Undo2, Pencil, History, Trash2, Globe, GitBranch, Pause, Shield, ExternalLink, ChevronDown, Code, Sparkles, RotateCcw,
  Mail, CircleAlert, CornerDownLeft, Eye, EyeOff,
} from 'lucide';

// Liquid's mark: a drop shaped like a pointer's tip (point at anything and it changes).
export const LOGO_PATH = 'M5 5 L16.4 8.81 A6 6 0 1 1 8.81 16.4 Z';
const LOGO = [['path', { d: LOGO_PATH, fill: 'currentColor', stroke: 'none' }]];

const NODES = {
  logo: LOGO, drop: Droplet, send: ArrowUp, target: Crosshair, layers: Layers, bell: Bell, more: Ellipsis, check: Check, ok: CircleCheck,
  warn: TriangleAlert, info: Info, x: X, stop: Square, undo: Undo2, refine: Pencil, history: History, trash: Trash2, globe: Globe,
  branch: GitBranch, pause: Pause, shield: Shield, external: ExternalLink, chevron: ChevronDown, code: Code, spark: Sparkles,
  restore: RotateCcw, mail: Mail, alert: CircleAlert, enter: CornerDownLeft, eye: Eye, eyeOff: EyeOff,
};

export function icon(name, size = 16, { stroke = 1.75, fill } = {}) {
  const el = createElement(NODES[name] || Info, { width: size, height: size, 'stroke-width': stroke, 'aria-hidden': 'true' });
  if (fill) el.setAttribute('fill', fill);
  el.removeAttribute('class');
  return el;
}
