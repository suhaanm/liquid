// Liquid widget design system. Colours from Radix Colors (gray / lime / green / amber / red scales),
// type set in Geist (served by the Liquid server, falls back to the system UI font).
// Every text colour meets WCAG AA (4.5:1) on the surface and on a hovered row, in both themes. --accent-fg is the
// accent drawn on the widget's own surface (icons, focus ring): an owner's accent is adjusted to 3:1 there. .sr is read
// by screen readers, not shown. Comments live out here, in JavaScript, so they cost no bytes.
// The host page themes it with custom properties on liquid-widget or :root (they inherit into the shadow root):
// --liquid-font, --liquid-mono-font, --liquid-surface, --liquid-text, --liquid-radius, --liquid-size (a scale for the
// orb and the panel); --liquid-accent and --liquid-z are read by the widget's script (contrast rules, the host's layer),
// and with --liquid-surface / --liquid-text the script works out the secondary colours (muted, faint, lines, hover).
// This sheet is what liquid.js carries: the theme, the orb, its tip and the toasts. The panel's own sheet
// (panel-styles.js) comes with the panel, on first open, and is added after this one.
export const css = String.raw`
:host { all: initial; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.lq {
  --font: var(--liquid-font, "Liquid Geist", "Geist", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  --mono: var(--liquid-mono-font, "Liquid Geist Mono", "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace);
  --glass: var(--liquid-surface, rgba(17, 17, 17, .965));
  --solid: var(--liquid-surface, #111111);
  --raise: #191919;
  --hover: rgba(255, 255, 255, .06);
  --press: rgba(255, 255, 255, .1);
  --line: rgba(255, 255, 255, .08);
  --line-2: rgba(255, 255, 255, .14);
  --text: var(--liquid-text, #eeeeee);
  --muted: #b4b4b4;
  --faint: #8a8a8a;
  --accent: var(--liquid-accent, #bdee63);
  --accent-2: var(--liquid-accent, #d4ff70);
  --accent-ink: #11130c;
  --accent-soft: rgba(189, 238, 99, .12);
  --accent-fg: var(--accent);
  --accent-strong: var(--accent);
  --ok: #3dd68c;
  --warn: #ffca16;
  --bad: #ff9592;
  --shadow: 0 0 0 1px var(--line), 0 24px 60px -16px rgba(0, 0, 0, .6), 0 6px 18px -8px rgba(0, 0, 0, .5);
  --ease: cubic-bezier(.22, 1, .36, 1);
  --spring: cubic-bezier(.34, 1.4, .64, 1);
  font: 400 14px/1.45 var(--font);
  color: var(--text);
  letter-spacing: -0.006em;
  -webkit-font-smoothing: antialiased;
  font-feature-settings: "ss01", "cv11";
}
.lq.light {
  --glass: var(--liquid-surface, rgba(252, 252, 252, .965));
  --solid: var(--liquid-surface, #fcfcfc);
  --raise: #f9f9f9;
  --hover: rgba(0, 0, 0, .045);
  --press: rgba(0, 0, 0, .08);
  --line: rgba(0, 0, 0, .08);
  --line-2: rgba(0, 0, 0, .14);
  --text: var(--liquid-text, #202020);
  --muted: #5c5c5c;
  --faint: #6b6b6b;
  --accent: var(--liquid-accent, #202020);
  --accent-2: var(--liquid-accent, #000000);
  --accent-ink: #fcfcfc;
  --accent-soft: rgba(141, 182, 84, .16);
  --accent-fg: #5c7c2f;
  --accent-strong: #37401c;
  --ok: #1c744e;
  --warn: #9a5a00;
  --bad: #c0282d;
  --shadow: 0 0 0 1px var(--line), 0 24px 60px -18px rgba(0, 0, 0, .22), 0 6px 18px -8px rgba(0, 0, 0, .14);
}
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; text-align: start; -webkit-tap-highlight-color: transparent; }
:focus-visible { outline: 2px solid var(--accent-fg); outline-offset: 2px; border-radius: 10px; }
svg { display: block; flex: none; }
.sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }
.probe { display: none; }
.keep { position: fixed; left: 50%; bottom: 24px; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; font-size: 16px; pointer-events: none; }

/* ---------- launcher orb ---------- */
.orb {
  position: fixed; width: calc(44px * var(--liquid-size, 1)); height: calc(44px * var(--liquid-size, 1)); border-radius: 50%; display: grid; place-items: center;
  background: var(--solid); color: var(--accent-fg); box-shadow: var(--shadow);
  transition: transform .25s var(--spring), opacity .2s var(--ease); touch-action: none; user-select: none;
}
.orb:hover { transform: scale(1.06); }
.orb:active { transform: scale(.96); }
.orb::before {
  content: ""; position: absolute; inset: -2px; border-radius: 50%; padding: 2px; opacity: 0;
  background: conic-gradient(from 0deg, transparent 0 55%, var(--accent-fg) 80%, transparent 100%);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude;
  transition: opacity .3s var(--ease);
}
.orb.busy::before { opacity: 1; animation: spin 1.1s linear infinite; }
.brand-icon { display: block; width: 22px; height: 22px; object-fit: contain; border-radius: 6px; flex: none; }
.orb > svg { width: calc(20px * var(--liquid-size, 1)); height: calc(20px * var(--liquid-size, 1)); }
.orb > .brand-icon { width: calc(22px * var(--liquid-size, 1)); height: calc(22px * var(--liquid-size, 1)); }
.orb .pip { position: absolute; top: 1px; right: 1px; width: 10px; height: 10px; border-radius: 50%; background: var(--accent-fg); box-shadow: 0 0 0 2px var(--solid); }
.orb .pip.warn { background: var(--warn); }
.lq.open .orb { opacity: 0; transform: scale(.6); pointer-events: none; }
.tip {
  position: fixed; pointer-events: none; padding: 6px 8px 6px 10px; border-radius: 9px; background: var(--solid); color: var(--text);
  box-shadow: var(--shadow); font-size: 12.5px; white-space: nowrap; display: flex; gap: 8px; align-items: center;
  opacity: 0; transform: translateY(2px); transition: opacity .15s, transform .15s var(--ease);
}
.tip.on { opacity: 1; transform: none; }
.tip kbd { font-family: var(--liquid-mono-font, ui-monospace, "SF Mono", Menlo, Consolas, monospace); }
kbd { font: 500 11px/18px var(--mono); padding: 0 5px; border-radius: 5px; color: var(--muted); background: var(--hover); box-shadow: inset 0 0 0 1px var(--line); }

/* ---------- toasts ---------- */
.toasts { position: fixed; left: 50%; transform: translateX(-50%); bottom: 24px; transition: bottom .25s var(--ease); display: flex; flex-direction: column; align-items: center; gap: 6px; pointer-events: none; width: min(520px, calc(100vw - 24px)); }
.toast { pointer-events: auto; display: inline-flex; align-items: center; gap: 8px; max-width: 100%; padding-block: 8px; padding-inline: 11px 14px; border-radius: 999px; font-size: 13px; background: var(--solid); color: var(--text); box-shadow: var(--shadow); animation: rise .3s var(--spring); }
.toast span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.toast .i { color: var(--muted); } .toast.ok .i { color: var(--ok); } .toast.warn .i { color: var(--warn); } .toast.bad .i { color: var(--bad); }
.toast.out { opacity: 0; transform: translateY(4px); transition: opacity .2s, transform .2s; }

@keyframes spin { to { transform: rotate(360deg); } }
@keyframes rise { from { opacity: 0; transform: translateY(8px) scale(.99); } to { opacity: 1; transform: none; } }
.lq.inline .orb, .lq.inline .tip { display: none; }
`
// Reduced motion: no spinning, sliding or shimmering (pseudo-elements included); busy states stay visible, still.
+ String.raw`@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; scroll-behavior: auto !important; }
}
`
// High contrast (Windows forced colours): shadows and background colours are dropped, so edges become borders,
// state is drawn with system colours, and the focus ring and the orb's dot keep their shape.
+ String.raw`@media (forced-colors: active) {
  .orb, .tip, .toast { border: 1px solid CanvasText; }
  :focus-visible { outline: 2px solid Highlight; }
  kbd { border: 1px solid CanvasText; }
  .orb .pip { forced-color-adjust: none; background: Highlight; box-shadow: 0 0 0 2px Canvas; }
}
`;
