// Fast tests (no browser): which class names and ids are generated, the warnings validation gives for them and for
// direct writes to the page, the agent's element paths, CSS selector extraction, and numbers read in many locales.
import assert from 'node:assert/strict';
import { isUnstableClass, isUnstableId, unstableTokens } from '../src/shared/selectors.js';
import { validateChange, lintClientCode, cssRuleSelectors } from '../src/server/validate.js';
import { pageDom } from '../src/server/agent/pagedom.js';

// runtime.js runs in browsers; parseNumber only needs the page's language
Object.defineProperty(globalThis, 'localStorage', { value: null, configurable: true, writable: true });
globalThis.document = { documentElement: { lang: 'en' } };
const { parseNumber, cssSelectors } = await import('../src/client/runtime.js');

let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };

t('generated class names are unstable, hand-written ones are not', () => {
  const generated = ['kGZsdx', 'bZkfAO', 'hRCcSf', 'jVrZxj', 'iOpJmP', 'sc-bdVaJa', 'css-1hw9j7s', 'css-1hw9j7s-MuiButtonBase-root', 'css-dev-only-do-not-override-1n4r9xu', 'jss12', 'makeStyles-root-12', 'MuiButton-root-34',
    '_table_x7f2a_12', '_nav-item_1x2y3_12', 'Home_card__nLjiQ', 'Home_card__a-B_c', 'page_main__3_xYz', 'page-module__E0kJGG__main', 'Fkd8Vz2N0yKXc7Qo8kH7', 'aBcDeFgHiJkLmNoP',
    '_1dsy8a30', 'styles_button__1hiof570', 'b1xyz9a', 'c-dhzjXW', 'c-PJLV', 'astro-J7PV25F6', 'svelte-1abc2de', 'jsx-123456789', 'm_77c9d27d'];
  const handWritten = ['btn', 'btn-primary', 'card-body', 'bg-red-500', 'md:flex', 'col-md-6', 'grid-cols-3', 'navItem', 'NavBar', 'btnLgUp', 'card__title', 'MuiButton-root', 'Mui-selected', 'ant-btn', 'chakra-button', 'orders-table', 'sr-only', 'iPhone', 'ProseMirror', 'c-card'];
  assert.deepEqual(generated.filter((c) => !isUnstableClass(c)), []);
  assert.deepEqual(handWritten.filter((c) => isUnstableClass(c)), []);
});

t('generated ids are unstable', () => {
  const generated = [':r1:', '«r1»', '_r_1_', 'mat-input-3', 'cdk-overlay-0', 'mat-mdc-form-field-label-2', 'ember12', '__BVID__12', 'el-id-1024-5', 'react-select-2-input', 'downshift-0-input', 'rc-tabs-0-tab-1', 'pv_id_3', 'input-12', 'menu-button--menu--1', 'headlessui-menu-button-1', 'radix-:r2:'];
  assert.deepEqual(generated.filter((id) => !isUnstableId(id)), []);
  assert.deepEqual(['main', 'search', 'orders-table', 'app', 'root', '__next', 'nav'].filter(isUnstableId), []);
  assert.deepEqual(unstableTokens('nav.sc-bdVaJa > a._nav-item_1x2y3_12[href=".x"], #mat-input-3:hover, .btn').map((x) => x.token), ['.sc-bdVaJa', '._nav-item_1x2y3_12', '#mat-input-3']);
});

t('validation warns about generated names in css, js selectors, anchors and checks (once each)', () => {
  const { errors, warnings } = validateChange({ title: 't', css: '.kGZsdx { color: red } nav.sc-bdVaJa a:hover { x: y } @keyframes k { from { a: b } }', js: "ctx.watch('.css-1hw9j7s', () => {}); ctx.$('#mat-input-3'); ctx.$('table.orders');", anchors: [{ selector: '.kGZsdx' }, { selector: 'table' }], checks: [{ type: 'exists', selector: 'h1.makeStyles-root-12' }] });
  assert.deepEqual(errors, []);
  const tokens = warnings.map((w) => w.split(' ')[0]);
  assert.deepEqual(tokens.sort(), ['#mat-input-3', '.css-1hw9j7s', '.kGZsdx', '.makeStyles-root-12', '.sc-bdVaJa'].sort());
  assert.match(warnings.find((w) => w.startsWith('.kGZsdx')), /\(css, anchor\)/);
  assert.deepEqual(validateChange({ title: 't', css: '.orders td { padding: 2px }', js: "ctx.watch('[data-testid=row]', () => {});", anchors: [{ selector: 'main table' }] }).warnings, []);
});

t('validation warns about writes to the page that turning the change off would not undo', () => {
  const w = lintClientCode("document.body.classList.add('compact'); ctx.$('#price').style.fontWeight = '700'; document.title = 'Orders (3)'; ctx.$('#price').setAttribute('data-x', '1');").warnings;
  assert.equal(w.length, 3);
  assert.match(w[0], /document\.body\.classList\.add\(…\) writes to the page directly.*ctx\.patch/);
  assert.match(w[1], /style\.fontWeight = … .*style/);
  assert.match(w[2], /document\.title/);
  // elements the change makes, writes undone by a cleanup the watch callback returns, and ctx.onCleanup are fine
  assert.deepEqual(lintClientCode("const b = ctx.create('div'); b.className = 'z'; b.style.color = 'red'; ctx.watch('tr', (el) => { el.classList.add('x'); return () => el.classList.remove('x'); });").warnings, []);
  assert.deepEqual(lintClientCode("const old = document.title; document.title = 'x'; ctx.onCleanup(() => { document.title = old; });").warnings, []);
  assert.equal(lintClientCode("ctx.watch('td', (td) => { td.textContent = 'y'; }); for (const r of ctx.$$('tr')) r.hidden = true;").warnings.length, 2);
});

t('selectors of a stylesheet (and what the health check looks for)', () => {
  const css = '/* c */ a, .b > .c { x: y } @media (min-width: 1px) { .d:hover::before { x: y } } @keyframes k { from { a: b } 50% { a: c } } .e { &:hover { x: y } }';
  assert.deepEqual(cssRuleSelectors(css), ['a, .b > .c', '.d:hover::before', '.e', '&:hover']);
  assert.deepEqual(cssSelectors(css), ['a', '.b > .c', '.d', '.e']);
  assert.deepEqual(cssSelectors('ul > :first-child span, ::selection, body { }'), ['ul > * span']);
});

t('element paths for the agent skip generated names and words when something steadier exists', () => {
  const d = pageDom('<body><main class="Home_main__a-B_c"><nav class="sc-bdVaJa kGZsdx"><a class="_nav-item_1x2y3_12" href="/r">Reports</a></nav><input id="mat-input-3" name="q" aria-label="Search orders"><button id="«r1»" class="css-1hw9j7s" aria-label="Export">Export</button><div id="orders"><span>x</span></div></main></body>');
  assert.deepEqual(d.find('Reports').matches.map((m) => m.path), ['main nav a']);
  assert.deepEqual(d.find('Search').matches.map((m) => m.path), ['main input[name="q"]']);
  assert.deepEqual(d.find('Export').matches.map((m) => m.path), ['main button[aria-label="Export"]']);
  assert.deepEqual(d.find('x', { selector: 'span' }).matches.map((m) => m.path), ['div#orders span']);
  assert.ok(!/\uD83D$/.test(pageDom('<body><p>ab😀😀</p></body>').inspect('p', { maxChars: 6 }).html.split('\n')[0]), 'never ends on half an emoji');
});

t('parseNumber reads numbers as people write them', () => {
  const cases = [['$1,234.56', 'en', 1234.56], ['1.234,56 €', 'en', 1234.56], ['Rp 1.500.000', 'en', 1500000], ['1.234 €', 'en', 1234], ['15.000 ₫', 'en', 15000], ['1’234.50', 'en', 1234.5],
    ['١٬٢٣٤٫٥', 'ar', 1234.5], ['(42)', 'en', -42], ['-$5.00', 'en', -5], ['1,234', 'en', 1234], ['1,234', 'de', 1.234], ['1.234', 'de', 1234], ['1.234', 'en', 1.234], ['12,50', 'de', 12.5],
    ['0.500', 'de', 0.5], ['1 234,56', 'fr', 1234.56], ['१२३४', 'hi', 1234], ['１２３', 'ja', 123], ['1,23,456.78', 'en-IN', 123456.78], ['1,234.56-', 'en', -1234.56], ['10-20', 'en', 10], ['15.000', 'vi', 15000], ['12 %', 'en', 12]];
  const bad = [];
  for (const [text, lang, want] of cases) { document.documentElement.lang = lang; const got = parseNumber(text); if (got !== want) bad.push(`${text} (${lang}) -> ${got}, want ${want}`); }
  document.documentElement.lang = 'en';
  assert.deepEqual(bad, []);
  assert.equal(parseNumber('1.234', { locale: 'de' }), 1234);
  assert.equal(parseNumber('1.234', 'en'), 1.234);
  assert.ok(Number.isNaN(parseNumber('n/a')));
  document.documentElement.lang = 'en_US'; assert.equal(parseNumber('1,234'), 1234); document.documentElement.lang = 'en';
});

t('parseNumber: a dash between two numbers is a range, not a minus; no page language means "1,234.5", not the browser\'s', () => {
  const ranges = { '10 – 20': 10, '$10 – $20': 10, '€10 – €20': 10, 'Order #12 – $45': 12, '2 - 3': 2, 'Pages 1–5': 1, 'Jan 5 – Feb 3': 5, '5 — 3': 5, '-7': -7, '−$5': -5, 'USD -5': -5, '(42)': -42, '1,234.56-': -1234.56 };
  assert.deepEqual(Object.fromEntries(Object.keys(ranges).map((k) => [k, parseNumber(k)])), ranges);
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'de-DE', languages: ['de-DE'] }, configurable: true, writable: true });
  try {
    document.documentElement.lang = '';
    assert.deepEqual(['$1,234', '1.234', '1,234', '1.234,56 €'].map((x) => parseNumber(x)), [1234, 1.234, 1234, 1234.56]);
    assert.equal(parseNumber('1.234', { locale: 'de' }), 1234, 'an explicit locale still wins');
  } finally { document.documentElement.lang = 'en'; if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator; }
});

console.log(`selectors: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
