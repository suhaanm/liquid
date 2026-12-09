# Server functions

A change can include per-person server code: scheduled jobs, outside data, emails to the person, notifications and calls to your own backend. It runs in a QuickJS WebAssembly sandbox with memory, CPU, network and output limits.

Configured under `functions` in `liquid.config.json`:

| Setting | Meaning |
|---|---|
| `enabled` | turn server functions on or off (default on) |
| `allowHosts` | hosts `ctx.fetch` may reach, e.g. `["api.exchangerate.host", "*.example.com", "localhost:5100"]` |
| `secrets` | `{ "FX_KEY": "env:FX_KEY" }` or `{ "FX_KEY": { "value": "file:/run/secrets/fx", "hosts": ["api.fx.com"] } }`. Functions write `{{secret:FX_KEY}}` in a header; it is substituted on the server, never visible, and masked if echoed back |
| `limits` | `memoryMB` (32), `timeoutMs` (5000), `cpuMs` (2000), `maxFetches` (8), `maxFetchBytes` (1 MB) |
| `defaultTimezone` | for schedules when the person's time zone is unknown |
| `maxEmailsPerDay` | per person (20) |

Schedules run once however many Liquid servers you run (each firing is claimed in the database), at most once a
minute, in the person's time zone. A change that was switched off or edited on another server is checked again before
each firing.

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
signed with `X-Liquid-User`, `X-Liquid-Timestamp` and `X-Liquid-Signature`, plus `X-Liquid-Signature-V2`, which also
covers the method, the path with its query string, and the person's email and tenant (sent as `X-Liquid-Email` and
`X-Liquid-Tenant`). `liquidCapability()` (Node) and `verify_request(headers, body, method=…, path=…)` (Python) check
it. A capability can set `timeoutMs` (8000, up to 60000).

The secret is `LIQUID_BACKEND_SECRET` (`backendSecret`) when set, else `LIQUID_SECRET`. On your side, the Node and
Python helpers read the same variables and accept a comma-separated list while you rotate.

- **Node/Express**: mount `liquidCapability()` before body parsers, or give the parser
  `verify: (req, _res, buf) => { req.rawBody = buf }`; it also reads the body itself when nothing has. In Next.js route
  handlers, Remix or Hono, pass the Fetch `Headers` straight to `verifyLiquidRequest(request.headers, await request.text(), undefined, { method: request.method, path: url.pathname + url.search })`.
- **Python**: `verify_request(request.headers, raw_body, method=request.method, path=request_path(request))`.
  `request_path` works for Flask, Django, FastAPI/Starlette and WSGI (Flask's own `full_path` always ends in `?`).
- **Behind a proxy that strips a prefix** (Liquid calls `/api/liquid/orders`, your app sees `/orders`): verify against
  the path Liquid called, which is the capability's `url`.

### The signature, for other languages

```
X-Liquid-Signature-V2 = hex( HMAC-SHA256( secret, base ) )
base = "v2" \n timestamp \n METHOD \n path \n user \n tenant \n email \n body
```

- `timestamp` is `X-Liquid-Timestamp` (milliseconds); refuse requests more than 5 minutes off.
- `METHOD` in upper case; `path` is the path plus query string exactly as requested (`/x` or `/x?a=1`; for `GET`,
  Liquid puts the arguments in the query string).
- `user`, `tenant`, `email` are `X-Liquid-User`, `X-Liquid-Tenant`, `X-Liquid-Email` (empty when absent).
  `X-Liquid-Name` is informational (URI-encoded) and not signed.
- `body` is the raw request body (`{}` for a call with no arguments; empty for `GET`).
- Compare in constant time.

Test vector: secret `test-secret`, timestamp `1700000000000`, `POST`, path `/api/liquid/orders?limit=5`, user `u_42`,
tenant `acme`, email `pat@example.com`, body `{"sku":"A-1"}` gives
`b48d923023477a163ca063898cd0d4cc4bdd81db3e445e08555ec7facafbef3a`.

```ruby
# Ruby (Rails)
def liquid_v2(secret, ts, method, path, user, tenant, email, body)
  base = ["v2", ts, method.upcase, path, user, tenant.to_s, email.to_s, body.to_s].join("\n")
  OpenSSL::HMAC.hexdigest("SHA256", secret, base)
end
# expected = liquid_v2(ENV["LIQUID_BACKEND_SECRET"], request.headers["X-Liquid-Timestamp"], request.method,
#   request.fullpath, request.headers["X-Liquid-User"], request.headers["X-Liquid-Tenant"],
#   request.headers["X-Liquid-Email"], request.raw_post)
# ActiveSupport::SecurityUtils.secure_compare(expected, request.headers["X-Liquid-Signature-V2"].to_s)
```

```go
// Go
func liquidV2(secret, ts, method, path, user, tenant, email, body string) string {
	base := strings.Join([]string{"v2", ts, strings.ToUpper(method), path, user, tenant, email, body}, "\n")
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(base))
	return hex.EncodeToString(m.Sum(nil))
}
// path: r.URL.RequestURI(); compare with hmac.Equal
```

```java
// Java (Spring)
static String liquidV2(String secret, String ts, String method, String path, String user, String tenant, String email, String body) throws Exception {
  String base = String.join("\n", "v2", ts, method.toUpperCase(), path, user, tenant == null ? "" : tenant, email == null ? "" : email, body == null ? "" : body);
  Mac mac = Mac.getInstance("HmacSHA256");
  mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
  StringBuilder hex = new StringBuilder();
  for (byte b : mac.doFinal(base.getBytes(StandardCharsets.UTF_8))) hex.append(String.format("%02x", b));
  return hex.toString();
}
// path: request.getRequestURI() + (request.getQueryString() != null ? "?" + request.getQueryString() : "");
// compare with MessageDigest.isEqual
```

```php
// PHP (Laravel)
function liquid_v2($secret, $ts, $method, $path, $user, $tenant, $email, $body) {
    $base = implode("\n", ["v2", $ts, strtoupper($method), $path, $user, $tenant ?? "", $email ?? "", $body ?? ""]);
    return hash_hmac("sha256", $base, $secret);
}
// path: $request->getRequestUri(); body: $request->getContent(); compare with hash_equals
```

```csharp
// C# (ASP.NET Core)
static string LiquidV2(string secret, string ts, string method, string path, string user, string? tenant, string? email, string? body) {
    var b = string.Join("\n", "v2", ts, method.ToUpperInvariant(), path, user, tenant ?? "", email ?? "", body ?? "");
    using var h = new HMACSHA256(Encoding.UTF8.GetBytes(secret));
    return Convert.ToHexString(h.ComputeHash(Encoding.UTF8.GetBytes(b))).ToLowerInvariant();
}
// path: Request.Path + Request.QueryString; compare with CryptographicOperations.FixedTimeEquals
```

```elixir
# Elixir (Phoenix)
def liquid_v2(secret, ts, method, path, user, tenant, email, body) do
  base = Enum.join(["v2", ts, String.upcase(method), path, user, tenant || "", email || "", body || ""], "\n")
  :crypto.mac(:hmac, :sha256, secret, base) |> Base.encode16(case: :lower)
end
# path: conn.request_path <> if(conn.query_string != "", do: "?" <> conn.query_string, else: "")
# compare with Plug.Crypto.secure_compare
```


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
