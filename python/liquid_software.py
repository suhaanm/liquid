"""Liquid helpers for Python web apps (Flask, Django, FastAPI, ...). Standard library only.

    from liquid_software import sign_token, verify_request, script_tag

    token = sign_token(user.id, name=user.name, email=user.email, secret=os.environ["LIQUID_SECRET"])
    html  = script_tag("http://localhost:4400", "my-app", token=token)   # put in your base template <head>

Capability endpoints called by Liquid server functions (ctx.app.get/call):

    # Flask
    who = verify_request(request.headers, request.get_data(), method=request.method, path=request_path(request))
    # Django:  verify_request(request.headers, request.body, method=request.method, path=request_path(request))
    # FastAPI: verify_request(request.headers, await request.body(), method=request.method, path=request_path(request))
    if not who: abort(401)
    user_id = who["user_id"]   # also "email", "tenant", "name", "request_id" (decoded)
"""
import base64
import hashlib
import hmac
import html
import json
import os
import re
import time
from urllib.parse import unquote

__all__ = ["sign_token", "verify_token", "verify_request", "request_path", "script_tag"]


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _from_b64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sign_token(user_id, name=None, email=None, owner=False, secret=None, expires_in=12 * 3600, tenant=None, claims=None):
    """Return an HS256 JWT identifying the signed-in user to Liquid (pass it as data-token).

    tenant goes in the "tenant" claim (set identity.claims.tenant = "tenant" on the Liquid server); claims adds any
    others (customer_id, roles...) that owner rules and data connectors can use.
    """
    secret = secret or os.environ.get("LIQUID_SECRET")
    if not secret:
        raise ValueError("sign_token needs the shared secret (LIQUID_SECRET)")
    now = int(time.time())
    payload = dict(claims or {})
    payload.update({"sub": str(user_id), "name": name or str(user_id), "iat": now, "exp": now + int(expires_in)})
    if tenant:
        payload["tenant"] = str(tenant)
    if email:
        payload["email"] = email
    if owner:
        payload["liquid_role"] = "owner"
    header = _b64u(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    body = _b64u(json.dumps(payload, separators=(",", ":")).encode())
    sig = hmac.new(secret.encode(), f"{header}.{body}".encode(), hashlib.sha256).digest()
    return f"{header}.{body}.{_b64u(sig)}"


def verify_token(token, secret=None, clock_skew=60):
    """Verify a Liquid/HS256 token and return its claims, or raise ValueError."""
    secret = secret or os.environ.get("LIQUID_SECRET")
    try:
        header_b64, body_b64, sig_b64 = token.split(".")
    except ValueError:
        raise ValueError("malformed token")
    if json.loads(_from_b64u(header_b64)).get("alg") != "HS256":
        raise ValueError("unsupported algorithm")
    expected = hmac.new(secret.encode(), f"{header_b64}.{body_b64}".encode(), hashlib.sha256).digest()
    if not hmac.compare_digest(expected, _from_b64u(sig_b64)):
        raise ValueError("bad signature")
    claims = json.loads(_from_b64u(body_b64))
    if "exp" in claims and time.time() > claims["exp"] + clock_skew:
        raise ValueError("token expired")
    return claims


def _backend_secrets(secret):
    if secret:
        return [secret] if isinstance(secret, str) else [s for s in secret if s]
    if os.environ.get("LIQUID_BACKEND_SECRET"):  # a comma-separated list while rotating
        return [s.strip() for s in os.environ["LIQUID_BACKEND_SECRET"].split(",") if s.strip()]
    return [os.environ["LIQUID_SECRET"]] if os.environ.get("LIQUID_SECRET") else []


def request_path(environ_or_request):
    """The path plus query string exactly as Liquid signed it ("/x" or "/x?a=1"), for verify_request(path=...).

    Accepts a Flask/Werkzeug request, a Django HttpRequest, a Starlette/FastAPI Request or a WSGI environ. (Flask's
    request.full_path always ends in "?", even without a query string, so it can't be used as is.)
    """
    r = environ_or_request
    if isinstance(r, dict):  # WSGI environ
        q = r.get("QUERY_STRING", "")
        return r.get("PATH_INFO", "/") + (f"?{q}" if q else "")
    if hasattr(r, "get_full_path"):  # Django
        return r.get_full_path()
    url = getattr(r, "url", None)
    if url is not None and hasattr(url, "path"):  # Starlette
        return url.path + (f"?{url.query}" if url.query else "")
    q = getattr(r, "query_string", b"") or b""
    q = q.decode() if isinstance(q, bytes) else q
    return getattr(r, "path", "/") + (f"?{q}" if q else "")


def verify_request(headers, body="", secret=None, max_age_ms=5 * 60 * 1000, method=None, path=None, min_version=None):
    """Return {"user_id", "email", "tenant", "name", "request_id"} when the request really came from your Liquid
    server, else None.

    body is the raw request body, as str or bytes (Django's request.body and FastAPI's await request.body() are bytes).
    Pass method and path (with the query string; request_path(request) builds it) to check the stronger signature (v3,
    or v2 from older Liquid servers), which also covers them and the person's email, tenant and name. Non-ASCII values
    travel encoded (UTF-8'' + percent-encoding) and are returned decoded. secret defaults to LIQUID_BACKEND_SECRET,
    then LIQUID_SECRET; a list (or a comma-separated value) accepts several while you rotate.

    With method and path, v1 never counts (it covers neither, so a captured call replayed against another endpoint
    with its v2/v3 headers stripped would pass). v2, what Liquid 0.4 sends, counts unless the request carries
    X-Liquid-Request-Id (only v3 servers send it). min_version=3 accepts only v3: set it once every Liquid server you
    run is 0.5 or later.
    """
    if isinstance(body, (bytes, bytearray, memoryview)):
        body = bytes(body).decode("utf-8", "replace")
    for s in _backend_secrets(secret):
        who = _verify_one(headers, body, s, max_age_ms, method, path, min_version)
        if who:
            return who
    return None


def _header_decode(value):
    # Values Liquid had to encode (non-ASCII, leading or trailing spaces) arrive as UTF-8'' + percent-encoded UTF-8
    # (RFC 8187's form); every other value arrives exactly as it is, "%" included.
    if not value:
        return None
    if value[:7].lower() == "utf-8''":
        return unquote(value[7:], encoding="utf-8", errors="replace")
    return value


def _hmac_hex(secret, text):
    return hmac.new(secret.encode(), text.encode(), hashlib.sha256).hexdigest()


def _hex_equal(expected, given):
    # A signature header is 64 hex digits; anything else is refused before comparing (compare_digest raises TypeError
    # on a non-ASCII str, which would turn a forged header into a server error).
    return isinstance(given, str) and re.fullmatch(r"[0-9a-f]{64}", given) is not None and hmac.compare_digest(expected, given)


def _verify_one(headers, body, secret, max_age_ms, method, path, min_version=None):
    get = lambda k: headers.get(k) or headers.get(k.lower())
    user, ts, sig = get("X-Liquid-User"), get("X-Liquid-Timestamp"), get("X-Liquid-Signature")
    if not (user and ts and sig and secret):
        return None
    try:
        ts_i = int(ts)
    except (TypeError, ValueError):
        return None
    if abs(int(time.time() * 1000) - ts_i) > max_age_ms:
        return None
    v3, v2 = get("X-Liquid-Signature-V3"), get("X-Liquid-Signature-V2")
    dec = _header_decode  # the same for every signature: only UTF-8''... values are encoded, signed as sent
    scoped = bool(method) and path is not None
    minimum = max(2, int(min_version if min_version is not None else 2)) if scoped else int(min_version if min_version is not None else 1)
    if scoped and get("X-Liquid-Request-Id") and not v3:
        return None  # a v3 server's request with its v3 signature removed
    if scoped and not v3 and minimum >= 3:
        return None
    if v3 and scoped:
        email, tenant = get("X-Liquid-Email") or "", get("X-Liquid-Tenant") or ""
        name, request_id = get("X-Liquid-Name") or "", get("X-Liquid-Request-Id") or ""
        base = "\n".join(["v3", str(ts_i), method.upper(), path, user, tenant, email, name, request_id, body or ""])
        if not _hex_equal(_hmac_hex(secret, base), v3):
            return None
        return {"user_id": dec(user), "email": dec(email), "tenant": dec(tenant), "name": dec(name), "request_id": request_id or None}
    if v2 and scoped:
        email, tenant = get("X-Liquid-Email") or "", get("X-Liquid-Tenant") or ""
        base = f"v2\n{ts_i}\n{method.upper()}\n{path}\n{user}\n{tenant}\n{email}\n{body or ''}"
        if not _hex_equal(_hmac_hex(secret, base), v2):
            return None
        return {"user_id": dec(user), "email": dec(email), "tenant": dec(tenant)}
    if minimum >= 2:
        return None
    expected = _hmac_hex(secret, f"{ts_i}.{user}.{body or ''}")
    return {"user_id": dec(user)} if _hex_equal(expected, sig) else None


def script_tag(server, project, token=None, user_id=None, user_name=None, nonce=None):
    """The <script> tag for your base template."""
    attrs = {"src": f"{server.rstrip('/')}/liquid.js", "data-project": project}
    if token:
        attrs["data-token"] = token
    elif user_id:
        attrs["data-user-id"] = str(user_id)
        if user_name:
            attrs["data-user-name"] = user_name
    if nonce:
        attrs["nonce"] = nonce
    rendered = " ".join(f'{k}="{html.escape(str(v), quote=True)}"' for k, v in attrs.items())
    return f"<script {rendered} async></script>"
