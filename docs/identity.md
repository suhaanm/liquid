# Identity: who is who

Liquid keeps every change personal, so it needs to know who each person is. How you tell it depends on where it runs.

- **Open** (default, for local use): the page says who the person is (`data-user-id`, `Liquid.init({ user })`),
  or Liquid uses an anonymous per-browser id.
- **Signed** (for real users): set `identity.mode: "signed"` and `LIQUID_SECRET`. Your backend signs a standard
  HS256 JWT with `sub`, `name`, `email`, and optionally `liquid_role: "owner"`; pass it as `data-token`. Any JWT
  library works; helpers: `signUserToken` (`useliquid/node`), `sign_token` (Python).
- **Owners** are listed in `identity.owners` or carry `liquid_role: "owner"`. They get Apply for everyone,
  Promote to code and the dashboard link in the widget. The dashboard itself uses the admin token printed by
  `liquid dev` (also `liquid token`).
- In a single-page app, call `Liquid.identify(user, token)` after sign-in and `Liquid.identify(null)` on sign-out.
- **From your app** (`data-identity="/api/me"`): when only the server knows who is signed in, Liquid asks this
  same-origin URL (with cookies) and asks again after navigation, so signing in and out without a reload works.
  It accepts `{ token }` (signed mode), `{ user }`, `{ customer }`, `{ data: { user } }` or the user object itself
  (`id`, `name` or `first_name`/`last_name`, `email`). Medusa's `/admin/users/me` works as is. Return 200 with
  `{ "user": null }` when signed out (a 401 also works, but browsers log it).


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
