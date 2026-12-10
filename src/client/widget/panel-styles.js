// The panel's sheet: the dock (bar and sheet), menu, lists, review sheets and the element picker. It comes with the panel
// (liquid.panel.js) and is added after the widget's own sheet (styles.js: the theme's variables, the orb, toasts), whose
// variables and keyframes (spin, rise) it uses. Inside the scrolling sheet focus rings are drawn inset (an outer one would
// be clipped); the switch is a 36×24 target around a 28×16 track. Comments live out here, in JavaScript.
export const fontFaces = (server) => `
@font-face { font-family: "Liquid Geist"; src: url("${server}/fonts/geist.woff2") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }
@font-face { font-family: "Liquid Geist Mono"; src: url("${server}/fonts/geist-mono.woff2") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }
`;

export const panelCss = String.raw`
.sheet :focus-visible, .menu :focus-visible { outline-offset: -2px; }
.mark .brand-icon { width: 20px; height: 20px; }

/* ---------- dock: sheet + bar ---------- */
.dock {
  position: fixed; left: 50%; bottom: calc(20px + env(safe-area-inset-bottom, 0px) + var(--kb, 0px)); width: min(640px, calc(100vw - 24px)); transform: translate(-50%, 16px) scale(.98);
  opacity: 0; pointer-events: none; transition: opacity .2s var(--ease), transform .35s var(--spring);
  display: flex; flex-direction: column; gap: 8px; zoom: var(--liquid-size, 1);
}
.lq.open .dock { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
.glass { background: var(--glass); box-shadow: var(--shadow); backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%); }
.bar { position: relative; min-height: 56px; border-radius: var(--liquid-radius, 18px); display: flex; align-items: center; gap: 4px; padding-block: 8px; padding-inline: 10px 8px; }
.mark { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; color: var(--accent-fg); flex: none; position: relative; }
.mark.busy::after { content: ""; position: absolute; inset: 4px; border-radius: 50%; border: 1.5px solid transparent; border-top-color: var(--accent-fg); animation: spin .8s linear infinite; }
.mark.busy svg, .mark.busy img { opacity: .3; }
.mark.ok { color: var(--ok); }
.mark.warn { color: var(--warn); }
.mark.bad { color: var(--bad); }
.field { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
textarea {
  width: 100%; resize: none; border: 0; outline: 0; background: transparent; color: var(--text); font: 400 15px/22px var(--font);
  letter-spacing: -0.01em; padding: 5px 6px; max-height: 110px; min-height: 32px; overflow-y: auto; scrollbar-width: none;
}
textarea::placeholder { color: var(--faint); opacity: 1; }
textarea:focus-visible { outline: none; }
.bar:focus-within { box-shadow: 0 0 0 1px var(--line-2), 0 24px 60px -16px rgba(0, 0, 0, .6), 0 6px 18px -8px rgba(0, 0, 0, .5); }
.ico { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; color: var(--muted); position: relative; transition: background .15s, color .15s; flex: none; }
.ico:hover { background: var(--hover); color: var(--text); }
.ico:active { background: var(--press); }
.ico.on { color: var(--accent-strong); background: var(--accent-soft); }
.ico .n { position: absolute; top: 2px; right: 1px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 8px; font: 600 9.5px/15px var(--font); text-align: center; background: var(--raise); color: var(--muted); box-shadow: 0 0 0 1px var(--line-2); }
.ico .n.hot { background: var(--accent); color: var(--accent-ink); box-shadow: none; }
.ico .n::after { content: attr(data-n); }
.go { width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; background: var(--accent); color: var(--accent-ink); margin-inline-start: 2px; flex: none; transition: transform .2s var(--spring), background .15s, opacity .15s; }
.go:hover { background: var(--accent-2); }
.go:active { transform: scale(.92); }
.go[disabled] { background: var(--hover); color: var(--faint); cursor: default; transform: none; }
.tag { display: inline-flex; align-items: center; gap: 4px; height: 26px; max-width: 180px; padding-inline: 8px 1px; border-radius: 8px; font-size: 12px; color: var(--muted); background: var(--hover); flex: none; }
.tag span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tag.mono span { font: 500 11.5px var(--mono); }
.tag button { width: 24px; height: 24px; display: grid; place-items: center; border-radius: 7px; color: var(--faint); flex: none; }
.tag button:hover { color: var(--text); background: var(--hover); }

/* status line */
.status { flex: 1; min-width: 0; padding: 0 6px; display: flex; align-items: center; gap: 10px; cursor: pointer; height: 40px; border-radius: 10px; }
.status .txt { font-size: 14.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  background: linear-gradient(90deg, var(--faint) 0%, var(--text) 40%, var(--faint) 80%); background-size: 200% 100%;
  -webkit-background-clip: text; background-clip: text; color: transparent; animation: shimmer 1.8s linear infinite; }
.status .t { font: 500 12px var(--mono); color: var(--faint); margin-inline-start: auto; flex: none; }

/* result line */
.result { flex: 1; min-width: 0; padding: 0 6px; display: flex; flex-direction: column; justify-content: center; align-items: stretch; cursor: pointer; min-height: 40px; border-radius: 10px; }
div.result { cursor: default; }
.status:focus-visible, .result:focus-visible { outline-offset: 0; }
.result .ttl { font-weight: 560; font-size: 14.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; letter-spacing: -0.012em; }
.result .sub { font-size: 12.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.result .sub.ok { color: var(--ok); }
.result .sub.warn { color: var(--warn); }
.btn { height: 32px; padding: 0 12px; border-radius: 10px; font-weight: 560; font-size: 13.5px; display: inline-flex; align-items: center; gap: 6px; transition: background .15s, transform .15s var(--spring), color .15s; white-space: nowrap; flex: none; }
.btn:active { transform: scale(.96); }
.btn.pri { background: var(--accent); color: var(--accent-ink); }
.btn.pri:hover { background: var(--accent-2); }
.btn.sec { color: var(--muted); }
.btn.sec:hover { background: var(--hover); color: var(--text); }
.btn.danger { color: var(--bad); }
.btn[disabled] { opacity: .5; pointer-events: none; }

/* ---------- sheet ---------- */
.sheet { border-radius: var(--liquid-radius, 16px); max-height: min(52vh, 460px); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--line-2) transparent; padding: 6px; animation: rise .32s var(--spring); }
.head { display: flex; align-items: center; gap: 4px; padding-block: 4px; padding-inline: 10px 4px; min-height: 36px; }
.head .h { font-size: 12px; font-weight: 560; color: var(--faint); letter-spacing: .01em; margin: 0; }
.head .sp { flex: 1; }
.rowi { display: flex; align-items: center; gap: 10px; padding-inline: 10px 6px; min-height: 40px; border-radius: 10px; cursor: pointer; position: relative; }
button.rowi { width: 100%; }
div.rowi[data-el="change-row"] { cursor: default; }
.rowi:hover, .rowi.sel { background: var(--hover); }
.rowi .lbl { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rowi button.lbl { display: block; cursor: default; border-radius: 6px; padding-block: 4px; }
.rowi button.lbl > span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rowi .meta { font-size: 12px; color: var(--faint); white-space: nowrap; }
.rowi .acts { display: flex; gap: 2px; opacity: 0; transition: opacity .12s; }
.rowi:hover .acts, .rowi:focus-within .acts, .rowi.sel .acts { opacity: 1; }
.rowi .acts .ico { width: 28px; height: 28px; border-radius: 8px; }
.rowi .ic { color: var(--faint); }
.rowi kbd { margin-inline-start: auto; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--faint); }
.dot.active { background: var(--ok); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 20%, transparent); }
.dot.idle { background: transparent; box-shadow: inset 0 0 0 1.5px var(--faint); }
.dot.off { background: var(--line-2); }
.dot.warn { background: var(--warn); }
.dot.bad { background: var(--bad); }
.dot.info { background: #70b8ff; }
.sw { width: 36px; height: 24px; position: relative; flex: none; border-radius: 12px; }
.sw::before { content: ""; box-sizing: border-box; position: absolute; top: 4px; inset-inline-start: 4px; width: 28px; height: 16px; border-radius: 8px; background: var(--line-2); transition: background .2s var(--ease); }
.sw::after { content: ""; position: absolute; top: 6px; inset-inline-start: 6px; width: 12px; height: 12px; border-radius: 50%; background: #fff; transition: transform .25s var(--spring); box-shadow: 0 1px 2px rgba(0, 0, 0, .3); }
.sw[aria-checked="true"]::before, .sw.on::before { background: var(--ok); }
.sw[aria-checked="true"]::after, .sw.on::after { transform: translateX(12px); }
.lq[dir="rtl"] .sw[aria-checked="true"]::after, .lq[dir="rtl"] .sw.on::after { transform: translateX(-12px); }
.sub-list { margin-block: 0 6px; margin-inline-start: 27px; display: flex; flex-direction: column; gap: 1px; }
.sub-list .rowi { min-height: 32px; font-size: 13px; cursor: default; }
.edit { flex: 1; min-width: 0; height: 28px; border: 0; outline: 0; border-radius: 7px; padding: 0 8px; font: inherit; color: var(--text); background: var(--hover); box-shadow: inset 0 0 0 1px var(--line-2); }
.edit:focus-visible { box-shadow: inset 0 0 0 1px var(--line-2), 0 0 0 2px var(--accent-fg); outline: none; }
.empty { padding: 18px 12px 16px; color: var(--muted); text-align: center; font-size: 13.5px; }
.divider { height: 1px; background: var(--line); margin: 6px 8px; }
.detail { padding: 6px 10px 10px; display: flex; flex-direction: column; gap: 10px; }
.detail p { margin: 0; color: var(--muted); font-size: 13.5px; }
.detail.answer p, .detail.answer li { color: var(--text); line-height: 1.55; }
.detail strong { color: var(--text); font-weight: 600; }
.detail code { font: 500 12.5px var(--mono); background: var(--hover); padding: 1px 5px; border-radius: 5px; }
.detail ul { margin: 0; padding-inline-start: 18px; color: var(--muted); font-size: 13.5px; display: flex; flex-direction: column; gap: 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 9px; border-radius: 999px; font-size: 12px; color: var(--muted); background: var(--hover); }
.chip.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.chip.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.chip.bad { color: var(--bad); background: color-mix(in srgb, var(--bad) 12%, transparent); }
pre { overscroll-behavior: contain; margin: 0; font: 12px/1.6 var(--mono); background: rgba(0, 0, 0, .25); border-radius: 10px; padding: 10px 12px; max-height: 220px; overflow: auto; white-space: pre; color: var(--text); box-shadow: inset 0 0 0 1px var(--line); tab-size: 2; direction: ltr; text-align: left; }
.lq.light pre { background: rgba(0, 0, 0, .03); }
pre .k { color: #c792ea; } pre .s { color: #bdee63; } pre .c { color: var(--faint); font-style: italic; } pre .n { color: #ffb86b; } pre .f { color: #82aaff; }
.lq.light pre .k { color: #7c3aed; } .lq.light pre .s { color: #3f6212; } .lq.light pre .n { color: #c2410c; } .lq.light pre .f { color: #1d4ed8; }
.steps { list-style: none; margin: 0; padding: 4px 10px 8px; display: flex; flex-direction: column; gap: 7px; }
.steps li { display: grid; grid-template-columns: 16px 1fr; gap: 10px; font-size: 13px; color: var(--muted); align-items: start; }
.steps li svg { margin-top: 2px; }
.steps li.now { color: var(--text); }
.steps li.fail { color: var(--bad); }
.steps li .d { display: block; font: 11.5px var(--mono); color: var(--faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.steps .spin { width: 12px; height: 12px; margin-top: 3px; border-radius: 50%; border: 1.5px solid var(--line-2); border-top-color: var(--accent-fg); animation: spin .8s linear infinite; }
.q { padding: 10px 12px 6px; font-weight: 560; font-size: 14.5px; letter-spacing: -0.01em; }
.notice { display: flex; align-items: center; gap: 8px; margin: 2px 2px 6px; padding-block: 6px; padding-inline: 12px 6px; border-radius: 12px; font-size: 13px; color: var(--text); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.notice .sp { flex: 1; }
.acts-row { display: flex; justify-content: flex-end; gap: 8px; padding-top: 2px; }
.ask-from { display: flex; align-items: center; gap: 8px; margin: 2px 2px 0; padding-block: 7px; padding-inline: 11px 12px; border-radius: 12px; font-size: 12.5px; background: repeating-linear-gradient(-45deg, color-mix(in srgb, var(--warn) 15%, transparent) 0 6px, color-mix(in srgb, var(--warn) 7%, transparent) 6px 12px); }
.ask-from svg { color: var(--warn); }
.ask-from .host { margin-inline-start: auto; min-width: 0; font: 500 11.5px var(--mono); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.detail .ask-note { font-size: 12.5px; color: var(--faint); }
.lq.asking .glass { -webkit-backdrop-filter: none; backdrop-filter: none; background: var(--solid); }
.lq.asking .sheet { max-height: max(220px, calc(var(--vvh, 100vh) - 120px)); }
.lq.asking .bar, .lq.asking .bar:focus-within { box-shadow: 0 0 0 1px var(--line); }
[data-el="ask"] .acts-row { position: sticky; bottom: -10px; margin: 0 -10px -10px; padding: 8px 10px 10px; background: var(--solid); }
[data-el="ask"] .btn:active { transform: none; }
.facts-wait { min-height: 60px; }

/* ---------- menu ---------- */
.menu { position: absolute; inset-inline-end: 8px; bottom: calc(100% + 8px); min-width: 220px; border-radius: 12px; padding: 4px; animation: rise .2s var(--spring); z-index: 2; }
.menu .rowi { min-height: 34px; font-size: 13.5px; }
.menu .hint { cursor: default; color: var(--faint); }
.menu .hint:hover { background: none; }

/* ---------- picker ---------- */
.pick-box { position: fixed; pointer-events: none; border-radius: 6px; box-shadow: 0 0 0 2px var(--accent-fg), 0 0 0 6px var(--accent-soft); transition: all .07s linear; }
.pick-tag { position: fixed; pointer-events: none; font: 500 11.5px var(--mono); padding: 3px 8px; border-radius: 7px; background: var(--solid); color: var(--text); box-shadow: var(--shadow); white-space: nowrap; max-width: 60vw; overflow: hidden; text-overflow: ellipsis; }
.pick-hint { position: fixed; left: 50%; top: calc(16px + env(safe-area-inset-top, 0px)); transform: translateX(-50%); padding: 6px 6px 6px 14px; border-radius: 999px; background: var(--solid); box-shadow: var(--shadow); font-size: 13px; display: flex; gap: 8px; align-items: center; white-space: nowrap; max-width: calc(100vw - 24px); }
.pick-hint .pick-cancel { height: 28px; border-radius: 999px; }

@keyframes shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
/* inside the app's own container (container: '#slot'): part of the page, always shown */
.lq.inline .dock, .lq.inline.open .dock { position: relative; left: auto; bottom: auto; width: 100%; transform: none; opacity: 1; pointer-events: auto; transition: none; }
.lq.inline .glass { box-shadow: 0 0 0 1px var(--line-2), 0 8px 24px -16px rgba(0, 0, 0, .35); }
h2.q { margin: 0; }
@media (max-width: 560px) {
  .dock { bottom: calc(8px + env(safe-area-inset-bottom, 0px) + var(--kb, 0px)); width: calc(100vw - 16px - 2 * max(env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))); }
  .bar { border-radius: var(--liquid-radius, 16px); }
  .btn .label { display: none; }
}
`
// Touch screens: 16px text so iOS Safari doesn't zoom the page when the field takes focus; the dock and its sheet
// stay above the on-screen keyboard (--kb, from visualViewport) and the home indicator; fingers get 40px targets.
// (touch screens: landscape with the keyboard up leaves little room, so the sheet keeps at least a few rows)
+ String.raw`@media (pointer: coarse) {
  textarea, input { font-size: 16px !important; }
  .dock { bottom: calc(12px + env(safe-area-inset-bottom, 0px) + var(--kb, 0px)); }
  .sheet { max-height: max(min(52svh, 460px, calc(var(--vvh, 100svh) - 140px)), 112px); }
  .pick-hint .pick-cancel { height: 36px; }
  .ico, .go { width: 40px; height: 40px; }
  .btn { height: 40px; }
  .rowi { min-height: 48px; }
  .rowi .acts .ico { width: 36px; height: 36px; }
  .sw { width: 44px; height: 32px; }
  .sw::before { top: 8px; inset-inline-start: 8px; }
  .sw::after { top: 10px; inset-inline-start: 10px; }
}
`
// No hover to reveal a row's actions: show them.
+ String.raw`@media (hover: none) { .rowi .acts { opacity: 1; } }
`
// Reduced motion: the status line stops shimmering (the widget's sheet stops every other animation).
+ String.raw`@media (prefers-reduced-motion: reduce) {
  .status .txt { animation: none; color: var(--text); background: none; }
}
`
// High contrast (Windows forced colours): shadows and background colours are dropped, so edges become borders,
// state is drawn with system colours, and the switches, dots and focus ring keep their shape.
+ String.raw`@media (forced-colors: active) {
  .glass, .pick-hint, .pick-tag { border: 1px solid CanvasText; }
  .bar:focus-within { outline: 2px solid Highlight; outline-offset: 2px; }
  :focus-visible { outline: 2px solid Highlight; }
  .go, .btn.pri { border: 1px solid ButtonText; }
  .go[disabled] { border-color: GrayText; color: GrayText; }
  .ico.on, .rowi.sel, button.rowi:hover { outline: 1px solid Highlight; outline-offset: -1px; }
  .tag, .chip, .edit, pre, .ask-from { border: 1px solid CanvasText; }
  .status .txt { color: CanvasText; background: none; animation: none; }
  .pick-box { outline: 2px solid Highlight; }
  .dot, .sw, .sw::before, .sw::after, .ico .n.hot { forced-color-adjust: none; }
  .dot { background: CanvasText; box-shadow: none; }
  .dot.idle { background: Canvas; box-shadow: inset 0 0 0 1.5px CanvasText; }
  .dot.off { background: GrayText; }
  .dot.active { background: Highlight; }
  .sw::before { background: Canvas; border: 1px solid ButtonText; }
  .sw::after { background: ButtonText; box-shadow: none; }
  .sw[aria-checked="true"]::before, .sw.on::before { background: Highlight; border-color: Highlight; }
  .sw[aria-checked="true"]::after, .sw.on::after { background: HighlightText; }
  .ico .n.hot { background: Highlight; color: HighlightText; }
  .mark.busy::after, .steps .spin { border-top-color: Highlight; }
}
`;
