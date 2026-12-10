# Identity: who is who

Liquid keeps every change personal, so it needs to know who each person is. How you tell it depends on where it runs.

## Open (local use)

The default. The page says who the person is (`data-user-id`, or `identify` through `window.liquidQueue`, below), or Liquid uses an anonymous
per-browser id. Anyone can claim to be anyone, so use it on your own machine only; data connectors refuse open identity
when Liquid is reachable from other machines.

## Signed (real users)

Set `identity.mode: "signed"` and give Liquid a way to check tokens. The page passes the token as `data-token` (or
`window.liquidQueue.push(['identify', user, token])`, or from `data-identity`, below). Any of these, in any mix:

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
- **Sign-in proxies that pass a token** (Cloudflare Access, Google IAP): the proxy's token reaches Liquid in a header
  the page can't read. Name it, with the proxy's keys: `"header": "Cf-Access-Jwt-Assertion"`, `"jwksUrl":
  "https://TEAM.cloudflareaccess.com/cdn-cgi/access/certs"` (Google IAP: `x-goog-iap-jwt-assertion` and
  `https://www.gstatic.com/iap/verify/public_key-jwk`).
- **AWS Application Load Balancer** (OIDC authentication): its `x-amzn-oidc-data` token is signed with a key published
  per key id, so `keyUrl` takes `{kid}`: `"header": "x-amzn-oidc-data"`, `"keyUrl":
  "https://public-keys.auth.elb.REGION.amazonaws.com/{kid}"`, and `"signer": "arn:aws:elasticloadbalancing:…"` (your
  load balancer's ARN, which the token names, so tokens from another load balancer are refused). The signer and the
  algorithm are checked before any key is fetched; keys are cached for an hour (200 at most), a key id is one path
  segment (`.`, `..`, `/`, `%`… are refused), and lookups of new key ids are rate-limited per key URL (10 at once,
  then one every 2 seconds) and per client address (3, then one a minute), so made-up key ids can't flood the key URL
  or the server's memory, and one client sending them can't hold up everyone else's sign-in. Known keys never wait.
- **Sign-in proxies that pass plain headers** (oauth2-proxy, Authelia, Pomerium, Traefik/nginx forward-auth): name the
  headers and the proxy's addresses. The headers count only on requests that come straight from those addresses (the
  proxy must overwrite them on every request, as these do; anything reaching Liquid another way could otherwise claim
  any identity):
  ```json
  "identity": {
    "mode": "signed",
    "trustedHeaders": { "id": "X-Forwarded-User", "email": "X-Forwarded-Email", "name": "X-Forwarded-Preferred-Username", "groups": "X-Forwarded-Groups" },
    "trustedProxies": ["10.0.0.0/8"],
    "ownerRules": [{ "claim": "groups", "includes": "liquid-admins" }]
  }
  ```
  Authelia and forward-auth use `Remote-User`, `Remote-Email`, `Remote-Name`, `Remote-Groups`. `trustedProxies` takes
  addresses and CIDR ranges, `"loopback"` (a proxy on the same machine) and `"private"` (all private ranges:
  convenient, but anything else on those networks could set the headers). `groups`, `roles` and any other field you
  map become claims (comma-separated values become lists) for owner rules and data connector scopes; `tenant` maps the
  tenant. They are ignored when `trustProxy` is `false`.
- **Opaque access tokens** (not JWTs: many OAuth servers, Okta and Auth0 opaque tokens, Keycloak with lightweight
  tokens): Liquid asks the provider. `"introspectionUrl"` (RFC 7662; `"clientId"` and `"clientSecret"`, e.g.
  `env:OAUTH_CLIENT_SECRET`, authenticate Liquid) says whether the token is active and whose it is, and checks
  `issuer` and `audience` when set; `"userinfoUrl"` (OpenID Connect) gives the profile, alone or to fill in email and
  name. Answers are cached by a hash of the token for `tokenCacheSec` (60, never past the token's expiry; refusals for
  10 seconds; 10,000 answers at most), and the provider is asked at most 20 times a second after a burst of 100 (per
  client address: 2 a second after 20), so a stream of made-up tokens can't turn into as many requests to it, or lock
  out other people. Userinfo
  alone can't tell which app a token was issued to: prefer introspection, with
  `"requiredClaims": [{ "claim": "client_id", "in": ["YOUR_CLIENT_ID"] }]`. JWTs still go to `jwksUrl`/`publicKey`
  when those are set.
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

### Minting tokens in your backend

With a shared secret, your backend signs a short-lived HS256 JWT for the signed-in person and the page passes it to
Liquid (`data-token="…"` on the script tag, or a same-origin `data-identity` endpoint answering `{ "token": "…" }`).
Claims: `sub` (the person's id, permanent), `name`, `email`, and as needed `tenant` (with `identity.claims.tenant =
"tenant"`), `liquid_role: "owner"`, or any claim your owner rules read (`roles`). Keep tokens short (an hour); Liquid
asks for a new one when its session must be renewed. `liquid sign <id> [--owner] [--tenant t] [--claim k=v]` mints one
from the command line to test with.

```js
// Node (useliquid/node); without expiresIn a token lasts 12 hours
import { signUserToken } from 'useliquid/node';
const token = signUserToken({ id: user.id, name: user.name, email: user.email, tenant: user.orgId }, process.env.LIQUID_SECRET, { expiresIn: 3600 });

// Next middleware, Vercel Edge, Cloudflare Workers (useliquid/edge: WebCrypto, so it is async)
import { signUserToken as signOnTheEdge } from 'useliquid/edge';
const edgeToken = await signOnTheEdge({ id: user.id, name: user.name }, env.LIQUID_SECRET, { expiresIn: 3600 });
```

```python
# Python (python/liquid_software.py from the useliquid package: one file, no dependencies)
from liquid_software import sign_token
token = sign_token(user.pk, name=user.get_full_name(), email=user.email, tenant=user.org_id, expires_in=3600)
```

```ruby
# Ruby (gem "jwt")
token = JWT.encode({ sub: current_user.id.to_s, name: current_user.name, email: current_user.email,
                     tenant: current_user.account_id.to_s, exp: Time.now.to_i + 3600 }, ENV.fetch("LIQUID_SECRET"), "HS256")
```

```php
// PHP (composer require firebase/php-jwt)
use Firebase\JWT\JWT;
$token = JWT::encode(['sub' => (string) $user->id, 'name' => $user->name, 'email' => $user->email,
    'tenant' => (string) $user->team_id, 'exp' => time() + 3600], getenv('LIQUID_SECRET'), 'HS256');
```

```java
// Java (com.auth0:java-jwt)
String token = JWT.create().withSubject(user.getId()).withClaim("name", user.getName()).withClaim("email", user.getEmail())
    .withClaim("tenant", user.getTenantId()).withExpiresAt(Instant.now().plusSeconds(3600))
    .sign(Algorithm.HMAC256(System.getenv("LIQUID_SECRET")));
```

```go
// Go (github.com/golang-jwt/jwt/v5)
claims := jwt.MapClaims{"sub": user.ID, "name": user.Name, "email": user.Email, "tenant": user.TenantID,
	"exp": time.Now().Add(time.Hour).Unix()}
token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(os.Getenv("LIQUID_SECRET")))
```

```csharp
// C# (System.IdentityModel.Tokens.Jwt; it refuses HS256 keys shorter than 32 bytes: openssl rand -hex 32 gives 64)
var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(Environment.GetEnvironmentVariable("LIQUID_SECRET")!));
var jwt = new JwtSecurityToken(claims: new[] { new Claim("sub", user.Id), new Claim("name", user.Name),
        new Claim("email", user.Email), new Claim("tenant", user.TenantId) },
    expires: DateTime.UtcNow.AddHours(1), signingCredentials: new SigningCredentials(key, SecurityAlgorithms.HmacSha256));
var token = new JwtSecurityTokenHandler().WriteToken(jwt);
```

The secret must be the same bytes on both sides: Liquid uses `LIQUID_SECRET` as UTF-8 text (a hex string from
`openssl rand -hex 32` is used as text, not decoded). A token from your sign-in provider (Auth0, Okta, Entra ID,
Cognito…) needs no minting at all: pass the provider's ID token and set `LIQUID_JWKS_URL` instead.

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
asks for it (`window.liquidSettings = { getToken: async () => (await auth0.getTokenSilently()) }`, set before the
script tag), or it asks `data-identity`
again. Tabs left open all day keep working. The pages of one tab share a session for up to ten minutes (a multi-page
app doesn't sign in again on every page), so a change of role, tenant or claims applies within ten minutes on the next
page load, or at the next renewal in a tab that stays open.

## Telling Liquid who is signed in

- **In the page**: `data-token="…"` (signed), or `data-user-id` (open).
- **In a single-page app**: tell Liquid after sign-in and on sign-out, through the queue, which works whether
  `liquid.js` has loaded yet, loads later, or is blocked (an ad blocker, a consent manager) and never throws:

  ```js
  (window.liquidQueue = window.liquidQueue || []).push(['identify', { id: user.id, name: user.name }, token]); // signed in
  (window.liquidQueue = window.liquidQueue || []).push(['identify', null]);                                   // signed out
  ```

  An `identify` queued before Liquid starts is who it starts with. (Code bundled with `useliquid/client`, or running
  after the script's `load`, may call `Liquid.identify(…)` directly; see [Browser API](browser-api.md#calling-liquid-from-your-code).)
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
