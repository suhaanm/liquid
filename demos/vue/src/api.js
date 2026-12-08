// Thin client for the shared Ops Desk API (proxied to http://localhost:5100 by Vite).
async function request(path, options = {}) {
  const res = await fetch(path, { headers: { Accept: 'application/json' }, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const enc = encodeURIComponent;

export const api = {
  me() {
    // Forward ?as=u_2 from the page URL so the API can switch the demo user.
    const as = new URLSearchParams(window.location.search).get('as');
    return request(`/api/me${as ? `?as=${enc(as)}` : ''}`);
  },
  orders({ status = '', q = '' } = {}) {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (q) params.set('q', q);
    const qs = params.toString();
    return request(`/api/orders${qs ? `?${qs}` : ''}`);
  },
  order: (id) => request(`/api/orders/${enc(id)}`),
  ship: (id) => request(`/api/orders/${enc(id)}/ship`, { method: 'POST' }),
  stats: () => request('/api/stats'),
  activity: () => request('/api/activity'),
  fx: () => request('/api/fx'),
};
