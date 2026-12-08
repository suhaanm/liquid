// A very small history-API router: real URLs, pushState navigation, back/forward support.
export const router = $state({ path: window.location.pathname, search: window.location.search });

function sync() {
  router.path = window.location.pathname;
  router.search = window.location.search;
}

export function navigate(to, { replace = false } = {}) {
  const url = new URL(to, window.location.href);
  if (url.pathname + url.search === window.location.pathname + window.location.search) return;
  window.history[replace ? 'replaceState' : 'pushState']({}, '', url.pathname + url.search + url.hash);
  sync();
  window.scrollTo(0, 0);
}

window.addEventListener('popstate', sync);

// Same-origin <a href> clicks become client-side navigations.
document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const a = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download') || a.origin !== window.location.origin) return;
  event.preventDefault();
  navigate(a.pathname + a.search + a.hash);
});

/** Match "/orders/:id" style patterns. Returns params or null. */
export function match(pattern, path) {
  const p = pattern.split('/').filter(Boolean);
  const s = path.split('/').filter(Boolean);
  if (p.length !== s.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}
