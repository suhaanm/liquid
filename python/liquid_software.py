"""Liquid helpers for Python web apps (Flask, Django, FastAPI, ...). Standard library only.

    from liquid_software import sign_token, verify_request, script_tag

    token = sign_token(user.id, name=user.name, email=user.email, secret=os.environ["LIQUID_SECRET"])
    html  = script_tag("http://localhost:4400", "my-app", token=token)   # put in your base template <head>

Capability endpoints called by Liquid server functions (ctx.app.get/call):

    who = verify_request(request.headers, request.get_data(as_text=True), secret)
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

__all__ = ["sign_token", "verify_token", "verify_request", "script_tag"]


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _from_b64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sign_token(user_id, name=None, email=None, owner=False, secret=None, expires_in=12 * 3600):
    """Return an HS256 JWT identifying the signed-in user to Liquid (pass it as data-token)."""
    secret = secret or os.environ.get("LIQUID_SECRET")
    if not secret:
        raise ValueError("sign_token needs the shared secret (LIQUID_SECRET)")
    now = int(time.time())
    payload = {"sub": str(user_id), "name": name or str(user_id), "iat": now, "exp": now + int(expires_in)}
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


def verify_request(headers, body="", secret=None, max_age_ms=5 * 60 * 1000):
    """Check that a request to one of your capability endpoints came from your Liquid server.
    Returns {"user_id": ...} or None."""
    secret = secret or os.environ.get("LIQUID_SECRET")
    get = (lambda k: headers.get(k) or headers.get(k.lower())) if hasattr(headers, "get") else (lambda k: None)
    user, ts, sig = get("X-Liquid-User"), get("X-Liquid-Timestamp"), get("X-Liquid-Signature")
    if not (user and ts and sig and secret):
        return None
    try:
        ts_i = int(ts)
    except ValueError:
        return None
    if abs(time.time() * 1000 - ts_i) > max_age_ms:
        return None
    if isinstance(body, bytes):
        body = body.decode("utf-8")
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
