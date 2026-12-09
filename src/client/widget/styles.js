// Liquid widget design system. Colours from Radix Colors (gray / lime / green / amber / red scales),
// type set in Geist (served by the Liquid server, falls back to the system UI font).
export const fontFaces = (server) => `
@font-face { font-family: "Liquid Geist"; src: url("${server}/fonts/geist.woff2") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }
@font-face { font-family: "Liquid Geist Mono"; src: url("${server}/fonts/geist-mono.woff2") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }
`;

export const css = String.raw`
:host { all: initial; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.lq {
  --font: "Liquid Geist", "Geist", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --mono: "Liquid Geist Mono", "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --glass: rgba(17, 17, 17, .965);
  --solid: #111111;
  --raise: #191919;
  --hover: rgba(255, 255, 255, .06);
  --press: rgba(255, 255, 255, .1);
  --line: rgba(255, 255, 255, .08);
  --line-2: rgba(255, 255, 255, .14);
  --text: #eeeeee;
  --muted: #b4b4b4;
  --faint: #7b7b7b;
  --accent: #bdee63;
  --accent-2: #d4ff70;
  --accent-ink: #11130c;
  --accent-soft: rgba(189, 238, 99, .12);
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
  --glass: rgba(252, 252, 252, .965);
  --solid: #fcfcfc;
  --raise: #f9f9f9;
  --hover: rgba(0, 0, 0, .045);
  --press: rgba(0, 0, 0, .08);
  --line: rgba(0, 0, 0, .08);
  --line-2: rgba(0, 0, 0, .14);
  --text: #202020;
  --muted: #646464;
  --faint: #8d8d8d;
  --accent: #202020;
  --accent-2: #000000;
  --accent-ink: #fcfcfc;
  --accent-soft: rgba(141, 182, 84, .16);
  --ok: #218358;
  --warn: #ab6400;
  --bad: #ce2c31;
  --shadow: 0 0 0 1px var(--line), 0 24px 60px -18px rgba(0, 0, 0, .22), 0 6px 18px -8px rgba(0, 0, 0, .14);
}
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; -webkit-tap-highlight-color: transparent; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 10px; }
.lq.light :focus-visible { outline-color: #8db654; }
svg { display: block; flex: none; }

/* ---------- launcher orb ---------- */
.orb {
  position: fixed; width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center;
  background: var(--solid); color: var(--accent); box-shadow: var(--shadow);
  transition: transform .25s var(--spring), opacity .2s var(--ease); touch-action: none; user-select: none;
}
.lq.light .orb { color: #5c7c2f; }
.orb:hover { transform: scale(1.06); }
.orb:active { transform: scale(.96); }
.orb::before {
  content: ""; position: absolute; inset: -2px; border-radius: 50%; padding: 2px; opacity: 0;
  background: conic-gradient(from 0deg, transparent 0 55%, var(--accent) 80%, transparent 100%);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude;
  transition: opacity .3s var(--ease);
}
.orb.busy::before { opacity: 1; animation: spin 1.1s linear infinite; }
.orb .pip { position: absolute; top: 1px; right: 1px; width: 10px; height: 10px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 2px var(--solid); }
.lq.light .orb .pip { background: #8db654; }
.orb .pip.warn { background: var(--warn); }
.lq.open .orb { opacity: 0; transform: scale(.6); pointer-events: none; }
.tip {
  position: fixed; pointer-events: none; padding: 6px 8px 6px 10px; border-radius: 9px; background: var(--solid); color: var(--text);
  box-shadow: var(--shadow); font-size: 12.5px; white-space: nowrap; display: flex; gap: 8px; align-items: center;
  opacity: 0; transform: translateY(2px); transition: opacity .15s, transform .15s var(--ease);
}
.tip.on { opacity: 1; transform: none; }
kbd { font: 500 11px/18px var(--mono); padding: 0 5px; border-radius: 5px; color: var(--muted); background: var(--hover); box-shadow: inset 0 0 0 1px var(--line); }

/* ---------- dock: sheet + bar ---------- */
.dock {
  position: fixed; left: 50%; bottom: calc(20px + env(safe-area-inset-bottom, 0px) + var(--kb, 0px)); width: min(640px, calc(100vw - 24px)); transform: translate(-50%, 16px) scale(.98);
  opacity: 0; pointer-events: none; transition: opacity .2s var(--ease), transform .35s var(--spring);
  display: flex; flex-direction: column; gap: 8px;
}
.lq.open .dock { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
.glass { background: var(--glass); box-shadow: var(--shadow); backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%); }
.bar { position: relative; min-height: 56px; border-radius: 18px; display: flex; align-items: center; gap: 4px; padding: 8px 8px 8px 10px; }
.mark { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; color: var(--accent); flex: none; position: relative; }
.lq.light .mark { color: #5c7c2f; }
.mark.busy::after { content: ""; position: absolute; inset: 4px; border-radius: 50%; border: 1.5px solid transparent; border-top-color: var(--accent); animation: spin .8s linear infinite; }
.mark.busy svg { opacity: .3; }
.mark.ok { color: var(--ok); }
.mark.warn { color: var(--warn); }
.mark.bad { color: var(--bad); }
.field { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
textarea {
  width: 100%; resize: none; border: 0; outline: 0; background: transparent; color: var(--text); font: 400 15px/22px var(--font);
  letter-spacing: -0.01em; padding: 5px 6px; max-height: 110px; min-height: 32px; overflow-y: auto; scrollbar-width: none;
}
textarea::placeholder { color: var(--faint); }
textarea:focus-visible { outline: none; }
.bar:focus-within { box-shadow: 0 0 0 1px var(--line-2), 0 24px 60px -16px rgba(0, 0, 0, .6), 0 6px 18px -8px rgba(0, 0, 0, .5); }
.ico { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; color: var(--muted); position: relative; transition: background .15s, color .15s; flex: none; }
.ico:hover { background: var(--hover); color: var(--text); }
.ico:active { background: var(--press); }
.ico.on { color: var(--accent); background: var(--accent-soft); }
.lq.light .ico.on { color: #37401c; }
.ico .n { position: absolute; top: 2px; right: 1px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 8px; font: 600 9.5px/15px var(--font); text-align: center; background: var(--raise); color: var(--muted); box-shadow: 0 0 0 1px var(--line-2); }
.ico .n.hot { background: var(--accent); color: var(--accent-ink); box-shadow: none; }
.go { width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; background: var(--accent); color: var(--accent-ink); margin-left: 2px; flex: none; transition: transform .2s var(--spring), background .15s, opacity .15s; }
.go:hover { background: var(--accent-2); }
.go:active { transform: scale(.92); }
.go[disabled] { background: var(--hover); color: var(--faint); cursor: default; transform: none; }
.tag { display: inline-flex; align-items: center; gap: 4px; height: 24px; max-width: 180px; padding: 0 4px 0 8px; border-radius: 8px; font-size: 12px; color: var(--muted); background: var(--hover); flex: none; }
.tag span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tag.mono span { font: 500 11.5px var(--mono); }
.tag button { width: 18px; height: 18px; display: grid; place-items: center; border-radius: 5px; color: var(--faint); }
.tag button:hover { color: var(--text); background: var(--hover); }

/* status line */
.status { flex: 1; min-width: 0; padding: 0 6px; display: flex; align-items: center; gap: 10px; cursor: pointer; height: 40px; }
.status .txt { font-size: 14.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  background: linear-gradient(90deg, var(--faint) 0%, var(--text) 40%, var(--faint) 80%); background-size: 200% 100%;
  -webkit-background-clip: text; background-clip: text; color: transparent; animation: shimmer 1.8s linear infinite; }
.status .t { font: 500 12px var(--mono); color: var(--faint); margin-left: auto; flex: none; }

/* result line */
.result { flex: 1; min-width: 0; padding: 0 6px; display: flex; flex-direction: column; justify-content: center; cursor: pointer; min-height: 40px; }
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
.sheet { border-radius: 16px; max-height: min(52vh, 460px); overflow: auto; scrollbar-width: thin; scrollbar-color: var(--line-2) transparent; padding: 6px; animation: rise .32s var(--spring); }
@keyframes rise { from { opacity: 0; transform: translateY(8px) scale(.99); } to { opacity: 1; transform: none; } }
.head { display: flex; align-items: center; gap: 4px; padding: 4px 4px 4px 10px; min-height: 36px; }
.head .h { font-size: 12px; font-weight: 560; color: var(--faint); letter-spacing: .01em; }
.head .sp { flex: 1; }
.rowi { display: flex; align-items: center; gap: 10px; padding: 0 6px 0 10px; min-height: 40px; border-radius: 10px; cursor: pointer; position: relative; }
.rowi:hover, .rowi.sel { background: var(--hover); }
.rowi .lbl { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rowi .meta { font-size: 12px; color: var(--faint); white-space: nowrap; }
.rowi .acts { display: flex; gap: 2px; opacity: 0; transition: opacity .12s; }
.rowi:hover .acts, .rowi:focus-within .acts, .rowi.sel .acts { opacity: 1; }
.rowi .acts .ico { width: 28px; height: 28px; border-radius: 8px; }
.rowi .ic { color: var(--faint); }
.rowi kbd { margin-left: auto; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--faint); }
.dot.active { background: var(--ok); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 20%, transparent); }
.dot.idle { background: transparent; box-shadow: inset 0 0 0 1.5px var(--faint); }
.dot.off { background: var(--line-2); }
.dot.warn { background: var(--warn); }
.dot.bad { background: var(--bad); }
.dot.info { background: #70b8ff; }
.sw { width: 28px; height: 16px; border-radius: 8px; background: var(--line-2); position: relative; flex: none; transition: background .2s var(--ease); }
.sw::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: #fff; transition: transform .25s var(--spring); box-shadow: 0 1px 2px rgba(0, 0, 0, .3); }
.sw[aria-checked="true"] { background: var(--ok); }
.sw[aria-checked="true"]::after { transform: translateX(12px); }
.sub-list { margin: 0 0 6px 27px; display: flex; flex-direction: column; gap: 1px; }
.sub-list .rowi { min-height: 32px; font-size: 13px; }
.edit { flex: 1; min-width: 0; height: 28px; border: 0; outline: 0; border-radius: 7px; padding: 0 8px; font: inherit; color: var(--text); background: var(--hover); box-shadow: inset 0 0 0 1px var(--line-2); }
.empty { padding: 18px 12px 16px; color: var(--muted); text-align: center; font-size: 13.5px; }
.divider { height: 1px; background: var(--line); margin: 6px 8px; }
.detail { padding: 6px 10px 10px; display: flex; flex-direction: column; gap: 10px; }
.detail p { margin: 0; color: var(--muted); font-size: 13.5px; }
.detail.answer p, .detail.answer li { color: var(--text); line-height: 1.55; }
.detail strong { color: var(--text); font-weight: 600; }
.detail code { font: 500 12.5px var(--mono); background: var(--hover); padding: 1px 5px; border-radius: 5px; }
.detail ul { margin: 0; padding-left: 18px; color: var(--muted); font-size: 13.5px; display: flex; flex-direction: column; gap: 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 9px; border-radius: 999px; font-size: 12px; color: var(--muted); background: var(--hover); }
.chip.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.chip.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.chip.bad { color: var(--bad); background: color-mix(in srgb, var(--bad) 12%, transparent); }
pre { margin: 0; font: 12px/1.6 var(--mono); background: rgba(0, 0, 0, .25); border-radius: 10px; padding: 10px 12px; max-height: 220px; overflow: auto; white-space: pre; color: var(--text); box-shadow: inset 0 0 0 1px var(--line); tab-size: 2; }
.lq.light pre { background: rgba(0, 0, 0, .03); }
pre .k { color: #c792ea; } pre .s { color: #bdee63; } pre .c { color: var(--faint); font-style: italic; } pre .n { color: #ffb86b; } pre .f { color: #82aaff; }
.lq.light pre .k { color: #7c3aed; } .lq.light pre .s { color: #3f6212; } .lq.light pre .n { color: #c2410c; } .lq.light pre .f { color: #1d4ed8; }
.steps { list-style: none; margin: 0; padding: 4px 10px 8px; display: flex; flex-direction: column; gap: 7px; }
.steps li { display: grid; grid-template-columns: 16px 1fr; gap: 10px; font-size: 13px; color: var(--muted); align-items: start; }
.steps li svg { margin-top: 2px; }
.steps li.now { color: var(--text); }
.steps li.fail { color: var(--bad); }
.steps li .d { display: block; font: 11.5px var(--mono); color: var(--faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.steps .spin { width: 12px; height: 12px; margin-top: 3px; border-radius: 50%; border: 1.5px solid var(--line-2); border-top-color: var(--accent); animation: spin .8s linear infinite; }
.q { padding: 10px 12px 6px; font-weight: 560; font-size: 14.5px; letter-spacing: -0.01em; }
.notice { display: flex; align-items: center; gap: 8px; margin: 2px 2px 6px; padding: 6px 6px 6px 12px; border-radius: 12px; font-size: 13px; color: var(--text); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.notice .sp { flex: 1; }

/* ---------- menu ---------- */
.menu { position: absolute; right: 8px; bottom: calc(100% + 8px); min-width: 220px; border-radius: 12px; padding: 4px; animation: rise .2s var(--spring); z-index: 2; }
.menu .rowi { min-height: 34px; font-size: 13.5px; }

/* ---------- toasts ---------- */
.toasts { position: fixed; left: 50%; transform: translateX(-50%); bottom: 24px; transition: bottom .25s var(--ease); display: flex; flex-direction: column; align-items: center; gap: 6px; pointer-events: none; width: min(520px, calc(100vw - 24px)); }
.toast { pointer-events: auto; display: inline-flex; align-items: center; gap: 8px; max-width: 100%; padding: 8px 14px 8px 11px; border-radius: 999px; font-size: 13px; background: var(--solid); color: var(--text); box-shadow: var(--shadow); animation: rise .3s var(--spring); }
.toast span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.toast .i { color: var(--muted); } .toast.ok .i { color: var(--ok); } .toast.warn .i { color: var(--warn); } .toast.bad .i { color: var(--bad); }
.toast.out { opacity: 0; transform: translateY(4px); transition: opacity .2s, transform .2s; }

/* ---------- picker ---------- */
.pick-box { position: fixed; pointer-events: none; border-radius: 6px; box-shadow: 0 0 0 2px var(--accent), 0 0 0 6px var(--accent-soft); transition: all .07s linear; }
.lq.light .pick-box { box-shadow: 0 0 0 2px #8db654, 0 0 0 6px rgba(141, 182, 84, .2); }
.pick-tag { position: fixed; pointer-events: none; font: 500 11.5px var(--mono); padding: 3px 8px; border-radius: 7px; background: var(--solid); color: var(--text); box-shadow: var(--shadow); white-space: nowrap; max-width: 60vw; overflow: hidden; text-overflow: ellipsis; }
.pick-hint { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); padding: 8px 14px; border-radius: 999px; background: var(--solid); box-shadow: var(--shadow); font-size: 13px; display: flex; gap: 8px; align-items: center; pointer-events: none; }

@keyframes spin { to { transform: rotate(360deg); } }
@keyframes shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
@media (max-width: 560px) {
  .dock { bottom: calc(8px + env(safe-area-inset-bottom, 0px) + var(--kb, 0px)); width: calc(100vw - 16px); }
  .bar { border-radius: 16px; }
  .btn .label { display: none; }
}
/* Touch screens: 16px text so iOS Safari doesn't zoom the page when the field takes focus; the dock and its sheet
   stay above the on-screen keyboard (--kb, from visualViewport) and the home indicator. */
@media (pointer: coarse) {
  textarea, input { font-size: 16px !important; }
  .dock { bottom: calc(12px + env(safe-area-inset-bottom, 0px) + var(--kb, 0px)); }
  .sheet { max-height: min(52svh, 460px, calc(var(--vvh, 100svh) - 140px)); }
}
@media (prefers-reduced-motion: reduce) { * { animation-duration: .01ms !important; transition-duration: .01ms !important; } .status .txt { animation: none; color: var(--text); background: none; } }
`;
