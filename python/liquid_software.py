"""Liquid helpers for Python web apps (Flask, Django, FastAPI, ...). Standard library only.

    from liquid_software import sign_token, verify_request, script_tag

    token = sign_token(user.id, name=user.name, email=user.email, secret=os.environ["LIQUID_SECRET"])
    html  = script_tag("http://localhost:4400", "my-app", token=token)   # put in your base template <head>

Capability endpoints called by Liquid server functions (ctx.app.get/call):

    who = verify_request(request.headers, request.get_data(as_text=True), method=request.method, path=request_path(request))
    if not who: abort(401)
    user_id = who["user_id"]
"""
import base64
import hashlib
import hmac
import html
import json
import os
import time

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


def verify_request(headers, body="", secret=None, max_age_ms=5 * 60 * 1000, method=None, path=None):
    """Return {"user_id", "email", "tenant"} when the request really came from your Liquid server, else None.

    Pass method and path (with the query string; request_path(request) builds it) to check the stronger v2 signature,
    which also covers them and the person's email and tenant. secret defaults to LIQUID_BACKEND_SECRET, then
    LIQUID_SECRET; a list (or a comma-separated value) accepts several while you rotate.
    """
    for s in _backend_secrets(secret):
        who = _verify_one(headers, body, s, max_age_ms, method, path)
        if who:
            return who
    return None


def _verify_one(headers, body, secret, max_age_ms, method, path):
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
    v2 = get("X-Liquid-Signature-V2")
    if v2 and method and path is not None:
        email, tenant = get("X-Liquid-Email") or "", get("X-Liquid-Tenant") or ""
        base = f"v2\n{ts_i}\n{method.upper()}\n{path}\n{user}\n{tenant}\n{email}\n{body or ''}"
        expected = hmac.new(secret.encode(), base.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, v2):
            return None
        return {"user_id": user, "email": email or None, "tenant": tenant or None}
    expected = hmac.new(secret.encode(), f"{ts_i}.{user}.{body or ''}".encode(), hashlib.sha256).hexdigest()
    return {"user_id": user} if hmac.compare_digest(expected, sig) else None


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
