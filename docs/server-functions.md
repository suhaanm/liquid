# Server functions

A change can include per-person server code: scheduled jobs, outside data, emails to the person, notifications and calls to your own backend. It runs in a QuickJS WebAssembly sandbox with memory, CPU, network and output limits.

Configured under `functions` in `liquid.config.json`:

| Setting | Meaning |
|---|---|
| `enabled` | turn server functions on or off (default on) |
| `allowHosts` | hosts `ctx.fetch` may reach: `"api.example.com"` (ports 80 and 443), `"api.example.com:8443"` (that port), `"api.example.com:*"` (any port), `"*.example.com"` (subdomains), `"[2001:db8::1]:8080"`; e.g. `["api.exchangerate.host", "*.example.com", "localhost:5100"]` |
| `secrets` | `{ "FX_KEY": "env:FX_KEY" }` or `{ "FX_KEY": { "value": "file:/run/secrets/fx", "hosts": ["api.fx.com"] } }`. Functions write `{{secret:FX_KEY}}` in a header; it is substituted on the server, never visible, and masked if echoed back |
| `limits` | `memoryMB` (32), `timeoutMs` (5000), `cpuMs` (2000), `maxFetches` (8), `maxFetchBytes` (1 MB, also the most of a capability's answer that is read), `fetchTimeoutMs` (8000), `maxAppCalls` (25 `ctx.app` calls per run), `maxQueries` (25), `maxQueueMs` (30000, how long a run may wait for memory, below) |
| `defaultTimezone` | for schedules when the person's time zone is unknown |
| `maxEmailsPerDay` | per person (20) |
| `staleAfterDays` | a scheduled run for someone who hasn't signed in for this many days runs without their owner role and token claims (30; `0` turns it off) |

Schedules run once however many Liquid servers you run (each firing is claimed in the database), at most once a
minute, in the person's time zone. A change that was switched off or edited on another server is checked again before
each firing.

**What a scheduled run may do** comes from the person's last sign-in: their owner role and token claims (roles,
`customer_id`…) as their token said then. Those can go stale (a role removed in your sign-in provider, an account
closed), so after `staleAfterDays` without a sign-in their functions still run, as a plain person: owners-only
connectors and claim-scoped rows are refused until they sign in again (owners listed in `identity.owners` stay
owners). To cut someone off at once, `functions.deprovision(project, userId)` on the server object drops their stored
role and claims and switches their scheduled changes off on every server; nothing is deleted, and erasing a person is
a separate step.

**Memory.** Each run gets its own QuickJS WebAssembly instance; one that grew past 32 MB is dropped afterwards so the
memory goes back to the system (WebAssembly memory never shrinks). Runs at once are bounded by memory: each reserves
`memoryMB` + 18 MB against half of what the process may use (the container's limit from
`process.constrainedMemory()`, else the machine's memory; `LIQUID_SANDBOX_MEMORY_MB` sets it), and the rest wait up
to `maxQueueMs`.

**`ctx.fetch` can't impersonate anyone or call Liquid itself.** Identity headers a sign-in proxy would add
(`X-Forwarded-*`, `Forwarded`, `Remote-User`, `X-Auth-Request-*`, `X-Amzn-Oidc-*`, `Cf-Access-Jwt-Assertion`, the
headers named in `identity.trustedHeaders` and `identity.header`) and `X-Liquid-*` are dropped from its requests, and
requests to this Liquid server's own port on a loopback address are refused. A secret scoped to a host is filled in
for that host only: a redirect to another host gets neither the secret-bearing headers nor `Authorization`, and a
303 (or a 301/302 after a `POST`) continues as a `GET` without the body.

**`ctx.fetch`** returns `{ ok, status, url, headers, text(), json() }`; `headers.get(name)` reads content, caching,
paging and rate-limit headers (`content-type`, `etag`, `link`, `location`, `retry-after`, `x-total-count`,
`ratelimit-*`, `x-ratelimit-*`…), never cookies. Redirects are followed only to allowlisted hosts.

## Email

Email goes to the person who owns the change, never anyone else. Providers (`email.provider`):

| Provider | Settings |
|---|---|
| `outbox` (default) | stored, visible in the dashboard and copied to the person's Liquid inbox |
| `smtp` | `"smtp": { "host": "smtp.office365.com", "port": 587, "auth": { "user": "env:SMTP_USER", "pass": "env:SMTP_PASS" } }` (or a URL such as `"env:SMTP_URL"`). Works with Office 365, Google Workspace, Amazon SES, SendGrid, Postmark, Mailgun and any other SMTP service |
| `resend` | `RESEND_API_KEY` |
| `webhook` | POSTs `{ to, from, subject, text, html, id, project, userId }` to `webhook`, signed: `X-Liquid-Timestamp` and `X-Liquid-Signature` = hex HMAC-SHA256 of `<timestamp>.<body>` with `webhookSecret` (or `LIQUID_SECRET`) |

`email.from` is the sender. Sends that fail are tried again after 5, 30 and 120 minutes; the dashboard's outbox shows
each email's status.

## Your own backend

Server functions call your endpoints through `capabilities` (see [What the AI can see](agent-context.md)). Each call is
signed with `X-Liquid-User`, `X-Liquid-Timestamp` and `X-Liquid-Signature`, plus `X-Liquid-Signature-V3`, which also
covers the method, the path with its query string, the person's email, tenant and name (sent as `X-Liquid-Email`,
`X-Liquid-Tenant`, `X-Liquid-Name`) and `X-Liquid-Request-Id`. (`X-Liquid-Signature-V2`, without the name and request
id, is still sent for backends that check it.) The helpers check it and hand you the values decoded:
`liquidCapability()` / `verifyLiquidRequest()` (Node), `liquidRequest()` (edge runtimes), `verify_request()` (Python).

**Always pass the method and path.** Then the helpers never accept v1, which covers neither: a captured call (from a
log, a proxy, a mirror) with its v2 and v3 headers stripped could otherwise be replayed against another endpoint
(`POST /api/refunds/preview` as `POST /api/refunds/execute`). They accept v3, and v2, which also covers the method and
path and is what Liquid 0.4 sends, so a backend can upgrade its helper before its Liquid servers; a request that
carries `X-Liquid-Request-Id` comes from a v3 server and needs v3. Once every Liquid server you run is 0.5 or later,
pass `minVersion: 3` (`min_version=3` in Python) to accept only v3, which also covers the name and the request id.
Without a method and path the helpers can only check v1, which covers the person and the body, not the endpoint.
A signature header that isn't 64 hex digits is refused before it is compared.

- **Timeouts.** A capability can set `timeoutMs` (8000, up to 60000). While a call is waiting, the function's own
  clock (`limits.timeoutMs`) waits with it, so a slow `POST` isn't cut off, reported as failed and then run again.
- **Repeats.** `X-Liquid-Request-Id` is unique per call and covered by the signature: record it to recognise a call
  you have already handled.
- **Redirects are not followed**: a 3xx answer is an error naming the `Location` (usually a sign-in page or a
  trailing-slash rewrite). Point the capability's `url` at the final address.
- **Busy answers**: a 429 or 503 is an error that says when to try again (`Retry-After`), or that the backend is busy.
- **Answers** are read up to `limits.maxFetchBytes` (1 MB); bigger ones are an error.

The secret is `LIQUID_BACKEND_SECRET` (`backendSecret`) when set, else `LIQUID_SECRET`. On your side, the Node and
Python helpers read the same variables and accept a comma-separated list while you rotate.

- **Node/Express**: mount `liquidCapability()` before body parsers, or give the parser
  `verify: (req, _res, buf) => { req.rawBody = buf }`; it also reads the body itself when nothing has. It sets
  `req.liquidUser` and `req.liquidPerson` (`{ userId, email, tenant, name, requestId }`).
- **Fastify**: keep the raw body (`fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => { req.raw.rawBody = body; done(null, body ? JSON.parse(body) : {}) })`) and use `verifyLiquidRequest(req.headers, req.raw.rawBody, undefined, { method: req.method, path: req.url })` in a `preHandler`.
- **Koa** (koa-bodyparser): `verifyLiquidRequest(ctx.headers, ctx.request.rawBody, undefined, { method: ctx.method, path: ctx.originalUrl })`.
- **NestJS**: `NestFactory.create(AppModule, { rawBody: true })`, then `verifyLiquidRequest(req.headers, req.rawBody, undefined, { method: req.method, path: req.originalUrl })` in a guard.
- If the body was already read by a parser that kept no raw copy, `liquidCapability()` answers 500 saying so (it used
  to wait for the request to end, which never came).
- **Next.js route handlers, Remix, Hono** on Node: pass the Fetch `Headers` straight to
  `verifyLiquidRequest(request.headers, await request.text(), undefined, { method: request.method, path: url.pathname + url.search })`.
- **Edge runtimes** (Next.js middleware and Edge routes, Vercel Edge, Cloudflare Workers, Deno, Bun) have no
  `node:crypto` or `Buffer`: use `useliquid/edge`, on WebCrypto. Everything there is async, and the check has its own
  name so a missing `await` can't pass a request through:
  ```js
  import { liquidRequest } from 'useliquid/edge';
  const who = await liquidRequest(request, { secret: env.LIQUID_BACKEND_SECRET }); // { userId, email, tenant, name, requestId, body } or null
  if (!who) return new Response('not a signed Liquid request', { status: 401 });
  ```
  `signUserToken` is there too (async); `signLiquidToken` from `useliquid/next` already works in both runtimes.
- **Python**: `verify_request(request.headers, raw_body, method=request.method, path=request_path(request))`; the
  body may be `str` or `bytes` (Flask `request.get_data()`, Django `request.body`, FastAPI `await request.body()`).
  `request_path` works for Flask, Django, FastAPI/Starlette and WSGI (Flask's own `full_path` always ends in `?`).
- **Behind a proxy that strips a prefix** (Liquid calls `/api/liquid/orders`, your app sees `/orders`): verify against
  the path Liquid called, which is the capability's `url` (`liquidRequest(request, { path })`).

**A backend that only verifies Liquid's calls** doesn't need the whole package (it brings the server's dependencies
and, unless left out, a Claude Code binary of several hundred MB): `npm install useliquid --omit=optional` skips the
binary; `src/adapters/edge.js` is one file with no imports and can be copied into a project as it is (Node 20+ or any
edge runtime); `python/liquid_software.py` uses only the standard library; and the recipe below is a dozen lines in
any language.

### The signature, for other languages

```
X-Liquid-Signature-V3 = hex( HMAC-SHA256( secret, base ) )
base = "v3" \n timestamp \n METHOD \n path \n user \n tenant \n email \n name \n request-id \n body
```

- `timestamp` is `X-Liquid-Timestamp` (milliseconds); refuse requests more than 5 minutes off.
- `METHOD` in upper case; `path` is the path plus query string exactly as requested (`/x` or `/x?a=1`; for `GET`,
  Liquid puts the arguments in the query string). Use the raw request target, not a path your framework rebuilt.
- `user`, `tenant`, `email`, `name`, `request-id` are the `X-Liquid-User`, `X-Liquid-Tenant`, `X-Liquid-Email`,
  `X-Liquid-Name` and `X-Liquid-Request-Id` headers **exactly as received** (empty when absent).
- Most values arrive exactly as they are (`%` included). Only a value that can't travel in a header as it is
  (anything outside printable ASCII, leading or trailing spaces) is encoded, the way RFC 8187 writes header
  parameters: `UTF-8''` and then the percent-encoded UTF-8 (`zoë@example.de` arrives as
  `UTF-8''zo%C3%AB@example.de`). Verify first, then decode: a value starting with `UTF-8''` (any letter case) is the
  rest percent-decoded with a decoder that leaves `+` alone (`decodeURIComponent`, Go's `url.PathUnescape`, Python's
  `unquote`, Ruby's `URI.decode_uri_component`, PHP's `rawurldecode`, .NET's `Uri.UnescapeDataString`, Java's
  `URLDecoder` after replacing `+` with `%2B`); any other value is used as it is.
- `body` is the raw request body (`{}` for a call with no arguments; empty for `GET`).
- Compare in constant time.

Test vector: secret `test-secret`, timestamp `1700000000000`, `POST`, path `/api/liquid/orders?limit=5`, user `u_42`,
tenant header `UTF-8''M%C3%BCller%20GmbH`, email header `UTF-8''zo%C3%AB@example.de`, name header
`UTF-8''Zo%C3%AB%20M%C3%BCller`, request id `lq_42`, body `{"sku":"A-1"}` gives
`844824f8ba490a5473932f36b3f2a4fa6471d2582214a9797f6d3ac4abda5af2`.

v2 (`X-Liquid-Signature-V2`, sent alongside for existing backends) is the same without `name` and `request-id`:
`"v2" \n timestamp \n METHOD \n path \n user \n tenant \n email \n body`. With tenant `acme` and email
`pat@example.com` the vector above gives `b48d923023477a163ca063898cd0d4cc4bdd81db3e445e08555ec7facafbef3a`.

```ruby
# Ruby (Rails)
def liquid_v3(secret, h, method, path, body)
  base = ["v3", h["X-Liquid-Timestamp"], method.upcase, path, h["X-Liquid-User"], h["X-Liquid-Tenant"].to_s,
          h["X-Liquid-Email"].to_s, h["X-Liquid-Name"].to_s, h["X-Liquid-Request-Id"].to_s, body.to_s].join("\n")
  OpenSSL::HMAC.hexdigest("SHA256", secret, base)
end
# ok = ActiveSupport::SecurityUtils.secure_compare(liquid_v3(ENV["LIQUID_BACKEND_SECRET"], request.headers,
#   request.method, request.fullpath, request.raw_post), request.headers["X-Liquid-Signature-V3"].to_s)
# dec = ->(v) { v.to_s =~ /\Autf-8''/i ? URI.decode_uri_component(v[7..]) : v }   # Ruby < 3.2: URI::DEFAULT_PARSER.unescape(…).force_encoding("UTF-8")
```

```go
// Go
func liquidV3(secret string, r *http.Request, body string) string {
	h := r.Header.Get
	base := strings.Join([]string{"v3", h("X-Liquid-Timestamp"), strings.ToUpper(r.Method), r.RequestURI,
		h("X-Liquid-User"), h("X-Liquid-Tenant"), h("X-Liquid-Email"), h("X-Liquid-Name"), h("X-Liquid-Request-Id"), body}, "\n")
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(base))
	return hex.EncodeToString(m.Sum(nil))
}
// r.RequestURI is the path as requested (r.URL.RequestURI() loses a prefix that http.StripPrefix removed);
// compare with hmac.Equal; decode a value v: if strings.EqualFold(v[:min(7, len(v))], "UTF-8''") { v, _ = url.PathUnescape(v[7:]) }
```

```java
// Java (Spring)
static String liquidV3(String secret, HttpServletRequest r, String body) throws Exception {
  String path = r.getRequestURI() + (r.getQueryString() != null ? "?" + r.getQueryString() : "");
  String base = String.join("\n", "v3", r.getHeader("X-Liquid-Timestamp"), r.getMethod().toUpperCase(), path,
      r.getHeader("X-Liquid-User"), h(r, "X-Liquid-Tenant"), h(r, "X-Liquid-Email"), h(r, "X-Liquid-Name"),
      h(r, "X-Liquid-Request-Id"), body == null ? "" : body);
  Mac mac = Mac.getInstance("HmacSHA256");
  mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
  StringBuilder hex = new StringBuilder();
  for (byte b : mac.doFinal(base.getBytes(StandardCharsets.UTF_8))) hex.append(String.format("%02x", b));
  return hex.toString();
}
static String h(HttpServletRequest r, String name) { String v = r.getHeader(name); return v == null ? "" : v; }
// compare with MessageDigest.isEqual; decode a value starting with UTF-8'': URLDecoder.decode(v.substring(7).replace("+", "%2B"), StandardCharsets.UTF_8)
```

```php
// PHP (Laravel)
function liquid_v3($secret, $request) {
    $h = fn ($k) => $request->header($k) ?? "";
    $base = implode("\n", ["v3", $h("X-Liquid-Timestamp"), strtoupper($request->method()), $request->getRequestUri(),
        $h("X-Liquid-User"), $h("X-Liquid-Tenant"), $h("X-Liquid-Email"), $h("X-Liquid-Name"),
        $h("X-Liquid-Request-Id"), $request->getContent()]);
    return hash_hmac("sha256", $base, $secret);
}
// compare with hash_equals; decode: stripos($v, "UTF-8''") === 0 ? rawurldecode(substr($v, 7)) : $v
```

```csharp
// C# (ASP.NET Core)
static string LiquidV3(string secret, HttpRequest r, string body) {
    string H(string k) => r.Headers[k].ToString();
    // PathBase too: behind UsePathBase (or a sub-application) Request.Path alone drops the prefix Liquid called.
    var path = r.PathBase + r.Path + r.QueryString;
    var b = string.Join("\n", "v3", H("X-Liquid-Timestamp"), r.Method.ToUpperInvariant(), path, H("X-Liquid-User"),
        H("X-Liquid-Tenant"), H("X-Liquid-Email"), H("X-Liquid-Name"), H("X-Liquid-Request-Id"), body ?? "");
    using var h = new HMACSHA256(Encoding.UTF8.GetBytes(secret));
    return Convert.ToHexString(h.ComputeHash(Encoding.UTF8.GetBytes(b))).ToLowerInvariant();
}
// compare with CryptographicOperations.FixedTimeEquals; decode: v.StartsWith("UTF-8''", StringComparison.OrdinalIgnoreCase) ? Uri.UnescapeDataString(v[7..]) : v
```

```elixir
# Elixir (Phoenix)
def liquid_v3(secret, conn, body) do
  h = fn k -> conn |> Plug.Conn.get_req_header(k) |> List.first() || "" end
  path = conn.request_path <> if(conn.query_string != "", do: "?" <> conn.query_string, else: "")
  base = Enum.join(["v3", h.("x-liquid-timestamp"), String.upcase(conn.method), path, h.("x-liquid-user"),
    h.("x-liquid-tenant"), h.("x-liquid-email"), h.("x-liquid-name"), h.("x-liquid-request-id"), body || ""], "\n")
  :crypto.mac(:hmac, :sha256, secret, base) |> Base.encode16(case: :lower)
end
# compare with Plug.Crypto.secure_compare; decode a value starting with UTF-8'' with URI.decode(String.slice(v, 7..-1))
```


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
