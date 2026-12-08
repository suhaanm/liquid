import { css } from 'lit';

// Shared look for every page component. Design tokens are CSS custom properties set on
// <ops-app>'s :host, so they inherit through every nested shadow root.
export const base = css`
  :host { display: block; color: var(--ink); font: 14px/1.5 var(--font); }
  *, *::before, *::after { box-sizing: border-box; }
  h1, h2, h3, p, dl, dd, ul, ol { margin: 0; }
  ul, ol { padding: 0; list-style: none; }
  a { color: inherit; }
  button, input, select { font: inherit; color: inherit; }
  [hidden] { display: none !important; }

  .stack { display: flex; flex-direction: column; gap: 22px; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 20px 12px; }
  .card-title { font-size: 15px; font-weight: 650; letter-spacing: -0.005em; }
  .card-sub { margin-top: 2px; color: var(--ink-2); font-size: 13px; }
  .muted { color: var(--ink-2); }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .mono { font-family: var(--mono); font-size: 12.5px; }
  .link { color: var(--accent); font-weight: 600; text-decoration: none; }
  .link:hover { text-decoration: underline; }

  table { width: 100%; border-collapse: separate; border-spacing: 0; }
  th { padding: 10px 20px; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--surface-2); color: var(--ink-2); font-size: 12px; font-weight: 600; text-align: left; white-space: nowrap; }
  td { padding: 12px 20px; border-bottom: 1px solid var(--line-soft); vertical-align: middle; }
  tbody tr:last-child td { border-bottom: 0; }
  th.num, td.num { text-align: right; }
  .empty-row td { padding: 32px 20px; color: var(--ink-3); text-align: center; }
  .order-id { font-family: var(--mono); font-size: 12.5px; font-weight: 600; color: var(--ink); text-decoration: none; }
  .order-id:hover { color: var(--accent); text-decoration: underline; }

  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 38px; padding: 0 16px; border: 1px solid transparent; border-radius: 999px; font-weight: 600; text-decoration: none; cursor: pointer; white-space: nowrap; }
  .btn:disabled { opacity: 0.6; cursor: progress; }
  .btn-primary { background: var(--accent); color: #fff; box-shadow: 0 1px 2px rgba(59, 47, 160, 0.3); }
  .btn-primary:hover:not(:disabled) { background: var(--accent-strong); }
  .btn-ghost { background: var(--surface); border-color: var(--line); }
  .btn-ghost:hover { background: var(--surface-2); }

  .control { height: 38px; padding: 0 12px; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; outline: none; }
  .control:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-tint); }
`;
