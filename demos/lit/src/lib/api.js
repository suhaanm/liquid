export async function getJson(path, options = {}) {
  const res = await fetch(path, { headers: { Accept: 'application/json' }, credentials: 'same-origin', ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

let me;
export function getMe() {
  if (!me) {
    const as = new URLSearchParams(window.location.search).get('as');
    me = getJson(`/api/me${as ? `?as=${encodeURIComponent(as)}` : ''}`).catch((err) => { me = undefined; throw err; });
  }
  return me;
}

// Ask the <ops-app> router to navigate (events are composed, so they escape shadow roots).
export function navigate(from, path) {
  from.dispatchEvent(new CustomEvent('ops-navigate', { detail: path, bubbles: true, composed: true }));
}
