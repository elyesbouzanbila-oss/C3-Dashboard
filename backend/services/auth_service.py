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
import secrets
import time
from typing import Any, Dict, Optional

from services import session_service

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
    """Mint a signed token valid for TOKEN_TTL_SECONDS for an account.

    Every token carries a unique ``jti`` claim so individual sessions can be
    listed and revoked without affecting other sessions of the same account.
    """
    now = int(time.time())
    payload = base64.urlsafe_b64encode(
        json.dumps(
            {
                "sub": username,
                "role": role,
                "iat": now,
                "exp": now + TOKEN_TTL_SECONDS,
                "jti": secrets.token_urlsafe(16),
            }
        ).encode("utf-8")
    ).decode("ascii")
    signature = hmac.new(_signing_key(password), payload.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = base64.urlsafe_b64encode(signature).decode("ascii")
    return f"{payload}.{sig_b64}"


def get_token_claims(token: str) -> Optional[Dict[str, Any]]:
    """Decode a token's payload WITHOUT verifying its signature.

    Only for reading non-security metadata (jti/exp) after a token has already
    been verified, or right after minting it. Never use this for auth checks.
    """
    if not token or "." not in token:
        return None
    try:
        payload_b64 = token.split(".", 1)[0]
        payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode("ascii")))
    except (ValueError, TypeError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def issue_session_token(
    password: str,
    username: str = "super-user",
    role: str = "admin",
    ip: str = "",
) -> str:
    """Mint a token and register it as an active session for listing/revocation."""
    token = create_token(password, username=username, role=role)
    claims = get_token_claims(token) or {}
    jti = claims.get("jti")
    if isinstance(jti, str) and jti:
        session_service.register_session(
            jti=jti,
            username=username,
            role=role,
            ip=ip,
            issued_at=int(claims.get("iat", int(time.time()))),
            expires_at=int(claims.get("exp", int(time.time()) + TOKEN_TTL_SECONDS)),
        )
    return token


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
    the token, so it cannot go stale. Revoked token ids are rejected.
    """
    if not token:
        return None
    payload = get_token_claims(token)
    if not payload:
        return None
    username = payload.get("sub")
    if not isinstance(username, str) or not username:
        return None

    from config import get_settings
    from services import user_service

    if username == user_service.BUILTIN_USER:
        password = get_settings().SUPER_USER_PASSWORD
        if not password:
            return None
        verified = decode_token(token, password)
        if verified is None:
            return None
        role = "admin"
    else:
        record = user_service.get_user(username)
        if not record:
            return None
        verified = decode_token(token, user_service.token_material(record))
        if verified is None:
            return None
        role = record.get("role", "viewer")
        role = role if role in user_service.ROLES else "viewer"

    jti = verified.get("jti")
    if isinstance(jti, str) and jti:
        if session_service.is_revoked(jti):
            return None
        session_service.touch_session(jti)
    return {"username": username, "role": role, "access": role}
