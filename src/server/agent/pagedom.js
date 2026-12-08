// The page snapshot as a queryable DOM on the server, so the agent can zoom in and test selectors.
import { parseHTML } from 'linkedom';

const UNSTABLE = [/^css-[a-z0-9]+$/i, /^sc-[a-z0-9]+$/i, /^jsx-\d+$/, /^svelte-[a-z0-9]+$/i, /^_[a-zA-Z0-9]+_[a-z0-9]{5}(_\d+)?$/, /^[a-z0-9]{6,}$/i];

export function pageDom(snapshotHtml) {
  const html = String(snapshotHtml || '').trim();
  const doc = parseHTML(`<!doctype html><html>${html.startsWith('<body') ? html : `<body>${html}</body>`}</html>`).document;

  // ">>>" in live selectors maps to <l-shadow-root> in the snapshot.
  const translate = (sel) => {
    const s = String(sel).trim();
    if (!s.includes('>>>')) return s;
    const parts = s.split('>>>').map((p) => p.trim());
    if (parts[0] === '') parts.shift();
    return parts.reduce((acc, p, i) => (i === 0 ? p : `${acc} l-shadow-root ${p}`), '');
  };

  const queryAll = (sel) => {
    const t = translate(sel);
    try { return Array.from(doc.querySelectorAll(t)); } catch (e) { throw new Error(`invalid selector: ${sel}`); }
  };

  const pathOf = (el) => {
    const chain = [];
    let cur = el;
    while (cur && cur.tagName && cur.tagName.toLowerCase() !== 'body' && chain.length < 6) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'l-shadow-root') { chain.unshift('>>>'); cur = cur.parentElement; continue; }
      let part = tag;
      if (cur.id) { chain.unshift(`${tag}#${cur.id}`); break; }
      const aria = cur.getAttribute('aria-label'); const testid = cur.getAttribute('data-testid');
      if (testid) { chain.unshift(`${tag}[data-testid="${testid}"]`); break; }
      if (aria && aria.length < 40) part += `[aria-label="${aria}"]`;
      const cls = (cur.getAttribute('class') || '').split(/\s+/).filter((c) => c && !UNSTABLE.some((r) => r.test(c))).slice(0, 2);
      if (cls.length) part += '.' + cls.join('.');
      chain.unshift(part);
      cur = cur.parentElement;
    }
    return chain.join(' ').replace(/ >>> /g, ' >>> ').replace(/^>>> /, '>>> ');
  };

  const outer = (el, max) => { const s = el.outerHTML || ''; return s.length > max ? s.slice(0, max) + `\n<!-- …${s.length - max} more chars -->` : s; };

  return {
    inspect(selector, { limit = 3, maxChars = 7000 } = {}) {
      const els = queryAll(selector);
      if (!els.length) return { count: 0, html: '', hint: `Nothing matches "${selector}" in the snapshot. Try find_elements with visible text, or a broader selector.` };
      return { count: els.length, html: els.slice(0, limit).map((e) => outer(e, maxChars)).join('\n\n'), note: els.length > limit ? `showing ${limit} of ${els.length}` : undefined };
    },
    count(selector, text) {
      try {
        const els = queryAll(selector);
        if (!text) return els.length;
        const want = String(text).toLowerCase();
        return els.filter((e) => (e.textContent || '').toLowerCase().includes(want)).length;
      } catch (_) { return -1; }
    },
    find(text, { selector = '*', limit = 12 } = {}) {
      const want = String(text).toLowerCase().trim();
      let els;
      try { els = queryAll(selector === '*' ? 'body *' : selector); } catch (e) { return { error: e.message }; }
      const hits = els.filter((e) => {
        const tag = e.tagName.toLowerCase();
        if (tag === 'l-shadow-root') return false;
        const t = (e.textContent || '').toLowerCase();
        const attrs = ['placeholder', 'aria-label', 'title', 'alt', 'value', 'name'].map((a) => (e.getAttribute(a) || '').toLowerCase()).join(' ');
        return t.includes(want) || attrs.includes(want);
      });
      const deepest = hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)));
      return { count: deepest.length, matches: deepest.slice(0, limit).map((e) => ({ path: pathOf(e), html: outer(e, 400) })) };
    },
  };
}
