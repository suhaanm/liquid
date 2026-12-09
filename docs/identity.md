# Identity: who is who

Liquid keeps every change personal, so it needs to know who each person is. How you tell it depends on where it runs.

## Open (local use)

The default. The page says who the person is (`data-user-id`, `Liquid.init({ user })`), or Liquid uses an anonymous
per-browser id. Anyone can claim to be anyone, so use it on your own machine only; data connectors refuse open identity
when Liquid is reachable from other machines.

## Signed (real users)

Set `identity.mode: "signed"` and give Liquid a way to check tokens. The page passes the token as `data-token` (or
`Liquid.identify(user, token)`, or from `data-identity`, below). Any of these, in any mix:

**Straight from your sign-in provider (no backend code).** Point Liquid at the provider's JWKS and pass the ID token
(or access token) the app already has:

```json
"identity": {
  "mode": "signed",
  "jwksUrl": "https://YOUR_TENANT.auth0.com/.well-known/jwks.json",
  "issuer": "https://YOUR_TENANT.auth0.com/",
  "audience": "YOUR_CLIENT_ID"
}
```

| Provider | `jwksUrl` | `issuer` | id claim |
|---|---|---|---|
| Auth0 | `https://TENANT.auth0.com/.well-known/jwks.json` | `https://TENANT.auth0.com/` | `sub` |
| Okta | `https://ORG.okta.com/oauth2/default/v1/keys` | `https://ORG.okta.com/oauth2/default` | `sub` (or `uid`) |
| Microsoft Entra ID | `https://login.microsoftonline.com/TENANT_ID/discovery/v2.0/keys` | `https://login.microsoftonline.com/TENANT_ID/v2.0` | `oid` |
| Amazon Cognito | `https://cognito-idp.REGION.amazonaws.com/POOL_ID/.well-known/jwks.json` | `https://cognito-idp.REGION.amazonaws.com/POOL_ID` | `sub` |
| Clerk | `https://YOUR_APP.clerk.accounts.dev/.well-known/jwks.json` | `https://YOUR_APP.clerk.accounts.dev` | `sub` |
| Firebase Auth | `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com` | `https://securetoken.google.com/PROJECT_ID` | `user_id` / `sub` |
| Supabase | `https://PROJECT.supabase.co/auth/v1/.well-known/jwks.json` | `https://PROJECT.supabase.co/auth/v1` | `sub` |
| Keycloak | `https://HOST/realms/REALM/protocol/openid-connect/certs` | `https://HOST/realms/REALM` | `sub` |

RS256/384/512, PS256/384/512, ES256/384/512 and EdDSA are accepted; keys are cached and refetched when the provider
rotates them. `issuer` and `audience` (a string or a list) are checked when set, and tokens must carry an expiry.
`jwksUrl` may be a list (moving between providers, or workforce and customer sign-in side by side). Rejected sign-ins
are logged on the server with the reason (wrong issuer, audience, key), at most once a minute per reason.

Provider details that need more than the table:

- **Amazon Cognito access tokens** carry no `aud` (the app client is in `client_id`): leave `audience` out and require
  the claims instead, `"requiredClaims": [{ "claim": "token_use", "equals": "access" }, { "claim": "client_id", "in": ["YOUR_APP_CLIENT_ID"] }]`.
  `cognito:groups` works in owner rules as it is.
- **Microsoft Entra ID, multi-tenant apps**: `"issuer": "https://login.microsoftonline.com/{tenantid}/v2.0"` matches
  each token's own `tid`; to accept only some organisations, add `{ "claim": "tid", "in": ["…", "…"] }` to
  `requiredClaims`. Entra tokens carry no `email_verified`, so `ownerEmails`/`ownerDomains` don't make Entra users
  owners: use owner rules on `roles`, `groups` or `oid`.
- **Auth0 namespaced claims** and **Keycloak client roles**: claim paths may run through keys that contain dots or
  slashes, e.g. `"https://acme.com/app_metadata.org"` or `"resource_access.web.app.example.com.roles"`.
- **Sign-in proxies** (Cloudflare Access, Google IAP, oauth2-proxy): the proxy's token reaches Liquid in a header the
  page can't read. Name it, with the proxy's keys: `"header": "Cf-Access-Jwt-Assertion"`, `"jwksUrl":
  "https://TEAM.cloudflareaccess.com/cdn-cgi/access/certs"` (Google IAP: `x-goog-iap-jwt-assertion` and
  `https://www.gstatic.com/iap/verify/public_key-jwk`).
- **`requiredClaims`**: rules every token must meet, with the same operators as owner rules (`equals`, `includes`,
  `in`, `endsWith`, `matches`, `truthy`, `exists`).
- **`emailVerified: "required"`** counts emails for owners only when the token says `email_verified: true` (by default
  an email counts unless it is marked unverified, except for Microsoft, above).

**A public key** of your own: `"publicKey": "file:/run/secrets/liquid.pub"` (or the PEM text, or `env:NAME`).

**A shared secret** (HS256), signed by your backend: `LIQUID_SECRET` or `identity.secret`. Helpers: `signUserToken`
(`useliquid/node`), `signLiquidToken` (`useliquid/next`), `sign_token` (Python); any JWT library works, with `sub`,
`name`, `email`. To rotate, list both: `"secrets": ["new", "old"]` (or `LIQUID_SECRETS=new,old`), switch your backend
to the new one, then drop the old. Issuer and audience checks apply to your sign-in provider's tokens; tokens your own
backend signs with the shared secret are trusted by that secret (`"checkIssuerForSecretTokens": true` checks them too,
for a provider that signs HS256 tokens with a secret it shares with you).

**Liquid's calls to your backend** (server capabilities) are signed too. Give them their own secret,
`LIQUID_BACKEND_SECRET` (or `backendSecret`): a service that only verifies Liquid's calls then holds nothing that could
sign people in. Without it, `LIQUID_SECRET` signs them, as before. The helpers accept a list while you rotate.

A token checked one way is never checked another: a shared-secret (HS) token is only compared with secrets, never with a
public key.

## Claims, owners and tenants

```json
"identity": {
  "claims": { "id": "oid", "name": "name", "email": "preferred_username", "tenant": "org_id" },
  "owners": ["user-id-1"],
  "ownerRules": [{ "claim": "roles", "includes": "liquid-admin" }, { "claim": "https://acme.com/role", "equals": "owner" }],
  "ownerEmails": ["cto@acme.com"],
  "ownerDomains": ["acme.com"]
}
```

- **`claims`** maps Liquid's fields to your token's claim names (exact names first, so namespaced claims like
  `https://acme.com/roles` work, then paths like `app_metadata.org`, where keys may themselves contain dots). The id
  claim is permanent: changing `claims.id` later gives everyone a new id, and their changes stay with the old one. Other simple claims (strings, numbers,
  lists of strings such as `roles` and `groups`) are kept so data connectors can scope rows by them.
- **Owners** get Apply for everyone, Promote to code, and the dashboard from the widget. A person is an owner when their
  id is in `owners`, the token says `liquid_role: "owner"`, a rule matches (`equals`, `includes`, `in`, `endsWith`,
  `matches` a regular expression, `truthy`), or their verified email is in `ownerEmails` or `ownerDomains` (an
  `email_verified: false` claim never counts).
- **Tenants** (multi-tenant SaaS): with `claims.tenant` set (or `LIQUID_TENANT_CLAIM`), each person belongs to a tenant.
  An owner's "Apply for everyone" reaches everyone **in their tenant**, never another customer; an owner's dashboard
  shows only their tenant's people, changes, requests and runs; they can't change the AI provider (that is the
  operator's call). The admin token sees every tenant and can apply a change to one tenant or to all. A token without
  the tenant claim is refused (it would otherwise make an owner who sees every tenant); `"tenantOptional": true`
  allows people without a tenant on purpose, such as your own support staff.

## Signed-out visitors

On a public site, `"anonymous": true` gives signed-out visitors a personal session tied to their browser
(`anon:<id>`). They can make changes for themselves, never as owners, and never with data connectors that need a person.

## Sessions

Liquid exchanges the token for its own session (12 hours; `identity.sessionHours`). The browser renews it before it
expires and whenever Liquid answers 401, first with the same token, then with a fresh one: pass `getToken` and Liquid
asks for it (`Liquid.init({ getToken: async () => (await auth0.getTokenSilently()) })`), or it asks `data-identity`
again. Tabs left open all day keep working. The pages of one tab share a session for up to ten minutes (a multi-page
app doesn't sign in again on every page), so a change of role, tenant or claims applies within ten minutes on the next
page load, or at the next renewal in a tab that stays open.

## Telling Liquid who is signed in

- **In the page**: `data-token="…"` (signed), or `data-user-id` / `Liquid.init({ user })` (open).
- **In a single-page app**: call `Liquid.identify(user, token)` after sign-in and `Liquid.identify(null)` on sign-out.
- **From your app** (`data-identity="/api/me"`): when only the server knows who is signed in, Liquid asks this
  same-origin URL (with cookies) and asks again after navigation, so signing in and out without a reload works.
  It accepts `{ token }` (signed mode), `{ user }`, `{ customer }`, `{ data: { user } }` or the user object itself
  (`id`, `name` or `first_name`/`last_name`, `email`). Medusa's `/admin/users/me` works as is. Return 200 with
  `{ "user": null }` when signed out (a 401 also works, but browsers log it).

## The dashboard

The admin token (printed by `liquid dev`, `liquid token`, or set with `LIQUID_ADMIN_TOKEN`; several with
`LIQUID_ADMIN_TOKENS` while rotating) opens the dashboard for every project. Owners don't need it: **Owner dashboard**
in the widget opens it with their own session, limited to their project (and tenant), for as long as the session lasts.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
