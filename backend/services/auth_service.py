"""Session authentication helpers.

Constant-time password comparison and stateless signed session tokens
(HMAC-SHA256, stdlib only — no JWT dependency required). Tokens carry the
username and role and embed an expiry timestamp so a leaked token is only
usable for a short window.
"""

import base64
import hashlib
import hmac
import json
import time
from typing import Any, Dict, Optional

# Session lifetime: bounds the window a leaked token is usable.
TOKEN_TTL_SECONDS = 15 * 60

# Domain-separation constant for the HMAC key derivation.
_TOKEN_PURPOSE = b"k8s-dashboard-super-user-token-v1"


def _signing_key(secret: str) -> bytes:
    """Derive a stable HMAC key from the password or account secret material.

    Deterministic across restarts so sessions survive backend deploys.
    An attacker who knows the password can mint tokens anyway (via
    POST /api/auth/login), so deriving from it adds no meaningful weakness.
    """
    return hmac.new(secret.encode("utf-8"), _TOKEN_PURPOSE, hashlib.sha256).digest()


def passwords_match(candidate: str, expected: str) -> bool:
    """Constant-time string comparison — avoids timing side channels."""
    return hmac.compare_digest(
        candidate.encode("utf-8"),
        expected.encode("utf-8"),
    )


def create_token(password: str, username: str = "super-user", role: str = "admin") -> str:
    """Mint a signed token valid for TOKEN_TTL_SECONDS for an account."""
    now = int(time.time())
    payload = base64.urlsafe_b64encode(
        json.dumps(
            {"sub": username, "role": role, "iat": now, "exp": now + TOKEN_TTL_SECONDS}
        ).encode("utf-8")
    ).decode("ascii")
    signature = hmac.new(_signing_key(password), payload.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = base64.urlsafe_b64encode(signature).decode("ascii")
    return f"{payload}.{sig_b64}"


def decode_token(token: str, secret: str) -> Optional[Dict[str, Any]]:
    """Verify a token's signature (constant-time) and expiry. Returns the payload."""
    if not token or not secret:
        return None
    try:
        payload_b64, sig_b64 = token.split(".", 1)
        expected = hmac.new(
            _signing_key(secret), payload_b64.encode("ascii"), hashlib.sha256
        ).digest()
        provided = base64.urlsafe_b64decode(sig_b64.encode("ascii"))
        if not hmac.compare_digest(provided, expected):
            return None
        payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode("ascii")))
        if not isinstance(payload, dict):
            return None
        if int(payload.get("exp", 0)) <= int(time.time()):
            return None
        return payload
    except (ValueError, TypeError, json.JSONDecodeError):
        return None


def verify_token(token: str, password: str) -> bool:
    """Verify a token's signature (constant-time) and expiry."""
    return decode_token(token, password) is not None


def verify_session_token(token: str) -> Optional[Dict[str, str]]:
    """Resolve a session token to {"username", "role", "access"}, or None.

    The account named in the token must still exist: removing a user ends its
    sessions at once. The role comes from the live account record, not from
    the token, so it cannot go stale.
    """
    if not token:
        return None
    try:
        payload_b64 = token.split(".", 1)[0]
        payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode("ascii")))
    except (ValueError, TypeError, json.JSONDecodeError):
        return None
    username = payload.get("sub") if isinstance(payload, dict) else None
    if not isinstance(username, str) or not username:
        return None

    from config import get_settings
    from services import user_service

    if username == user_service.BUILTIN_USER:
        password = get_settings().SUPER_USER_PASSWORD
        if not password:
            return None
        if decode_token(token, password) is None:
            return None
        return {"username": username, "role": "admin", "access": "admin"}

    record = user_service.get_user(username)
    if not record:
        return None
    if decode_token(token, user_service.token_material(record)) is None:
        return None
    role = record.get("role", "viewer")
    role = role if role in user_service.ROLES else "viewer"
    return {"username": username, "role": role, "access": role}
