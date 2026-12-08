import { api } from './api.js';

// The signed-in demo user (GET /api/me), shared by the top bar and Settings.
export const session = $state({ user: null, loaded: false });

export function loadSession() {
  return api.me()
    .then((user) => { session.user = user; })
    .catch(() => { session.user = null; })
    .finally(() => { session.loaded = true; });
}
