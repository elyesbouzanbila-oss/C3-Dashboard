"""Active login-session registry and token revocation list.

Each session token embeds a unique ``jti`` claim. On login we register the
session metadata here so admins can list and revoke active sessions, and so
revoked tokens stop working immediately. The registry is process-local and
bounded by the token TTL (15 minutes): expired/revoked entries are pruned
whenever the registry is touched. Tokens minted before this registry existed
(or directly via ``auth_service.create_token`` in tests) still verify as long
as they are not expired or revoked.
"""

import threading
import time
from typing import Any, Dict, List, Optional

_LOCK = threading.Lock()
# jti -> {id, username, role, ip, created_at, expires_at, last_seen}
_SESSIONS: Dict[str, Dict[str, Any]] = {}
# jti -> expires_at (epoch seconds) for revoked tokens
_REVOKED: Dict[str, float] = {}


def _prune(now: float) -> None:
    """Drop expired sessions and revocation entries whose token has expired."""
    for jti, entry in list(_SESSIONS.items()):
        if float(entry.get("expires_at", 0)) <= now or jti in _REVOKED:
            _SESSIONS.pop(jti, None)
    for jti, exp in list(_REVOKED.items()):
        if exp <= now:
            _REVOKED.pop(jti, None)


def register_session(
    jti: str,
    username: str,
    role: str,
    ip: str,
    issued_at: int,
    expires_at: int,
) -> Dict[str, Any]:
    """Record a newly issued session token. Returns the stored entry."""
    now = int(time.time())
    entry: Dict[str, Any] = {
        "id": jti,
        "username": username,
        "role": role,
        "ip": ip or "",
        "created_at": int(issued_at),
        "expires_at": int(expires_at),
        "last_seen": now,
    }
    with _LOCK:
        _prune(time.time())
        _SESSIONS[jti] = entry
    return dict(entry)


def touch_session(jti: Optional[str]) -> None:
    """Update last_seen for an active session (best effort)."""
    if not jti:
        return
    now = int(time.time())
    with _LOCK:
        entry = _SESSIONS.get(jti)
        if entry is not None:
            entry["last_seen"] = now


def is_revoked(jti: Optional[str]) -> bool:
    """True when the token id has been explicitly revoked and is not expired."""
    if not jti:
        return False
    now = time.time()
    with _LOCK:
        exp = _REVOKED.get(jti)
        if exp is None:
            return False
        if exp <= now:
            _REVOKED.pop(jti, None)
            return False
        return True


def get_session(jti: str) -> Optional[Dict[str, Any]]:
    """Return a copy of a live (unexpired, unrevoked) session, or None."""
    now = time.time()
    with _LOCK:
        _prune(now)
        entry = _SESSIONS.get(jti)
        return dict(entry) if entry is not None else None


def list_sessions(username: Optional[str] = None) -> List[Dict[str, Any]]:
    """All live sessions, newest first. Optionally scoped to one username."""
    now = time.time()
    with _LOCK:
        _prune(now)
        entries = [
            dict(entry)
            for entry in _SESSIONS.values()
            if username is None or entry.get("username") == username
        ]
    entries.sort(key=lambda e: (e.get("created_at", 0), e.get("id", "")), reverse=True)
    return entries


def revoke_session(jti: str) -> bool:
    """Revoke one session. Returns False when it is not active/known."""
    now = time.time()
    with _LOCK:
        _prune(now)
        entry = _SESSIONS.pop(jti, None)
        if entry is None:
            return False
        expires_at = max(float(entry.get("expires_at", 0)), now + 1)
        _REVOKED[jti] = expires_at
    return True


def revoke_user_sessions(username: str) -> int:
    """Revoke every active session belonging to a username. Returns count."""
    now = time.time()
    count = 0
    with _LOCK:
        _prune(now)
        for jti, entry in list(_SESSIONS.items()):
            if entry.get("username") == username:
                _SESSIONS.pop(jti, None)
                _REVOKED[jti] = max(float(entry.get("expires_at", 0)), now + 1)
                count += 1
    return count


def update_user_role(username: str, role: str) -> None:
    """Reflect a live role change in the session list metadata."""
    with _LOCK:
        for entry in _SESSIONS.values():
            if entry.get("username") == username:
                entry["role"] = role


def clear_all() -> None:
    """Reset the registry (used by tests)."""
    with _LOCK:
        _SESSIONS.clear()
        _REVOKED.clear()
