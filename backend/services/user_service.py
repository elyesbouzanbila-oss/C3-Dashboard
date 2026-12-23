"""User account store for login.

Each account has a username, a password (stored as a salted PBKDF2-HMAC-SHA256
hash) and a role: "admin" (read, write, manage users) or "viewer" (read only).
Accounts are stored in a JSON file so they survive backend restarts.
The built-in "super-user" account comes from SUPER_USER_PASSWORD and is not
stored here.
"""

import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

BUILTIN_USER = "super-user"
ROLES = ("admin", "viewer")
PBKDF2_ITERATIONS = 200_000
MIN_PASSWORD_LENGTH = 6

_USERNAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")
_LOCK = threading.Lock()


class UserExistsError(Exception):
    """Raised when an account with the same username already exists."""


class UserStoreError(Exception):
    """Raised when an existing user store cannot be read or is malformed.

    Failing closed prevents callers from treating a corrupt store as empty
    and overwriting every account on the next create/delete operation.
    """


# Dummy salt for constant-work password checks on missing/malformed accounts.
_DUMMY_SALT = b"\x00" * 16


def users_file() -> Path:
    """Path of the JSON user store. Configurable with the USERS_FILE env var."""
    configured = os.environ.get("USERS_FILE", "").strip()
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parent.parent / "data" / "users.json"


def _load() -> Dict[str, Dict[str, Any]]:
    path = users_file()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise UserStoreError(f"User store {path} is unreadable: {exc}") from exc
    users = raw.get("users") if isinstance(raw, dict) else None
    if not isinstance(users, dict):
        raise UserStoreError(f"User store {path} has an invalid format")
    return users


def _save(users: Dict[str, Dict[str, Any]]) -> None:
    path = users_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    # Atomic replace: a crash never leaves a half-written user file.
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".users-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"users": users}, fh, indent=2, sort_keys=True)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def _hash_password(password: str, salt: bytes, iterations: int) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)


def _public(username: str, record: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "username": username,
        "role": record.get("role", "viewer"),
        "builtin": False,
        "created": record.get("created", ""),
    }


def list_users() -> List[Dict[str, Any]]:
    """All stored accounts without password material, sorted by username."""
    with _LOCK:
        users = _load()
    return [_public(username, record) for username, record in sorted(users.items())]


def get_user(username: str) -> Optional[Dict[str, Any]]:
    """Return the stored record for an account (includes hash material), or None."""
    with _LOCK:
        return _load().get(username)


def token_material(record: Dict[str, Any]) -> str:
    """Stable secret used to sign this account's session tokens.

    Derived from the stored hash, so no plaintext password is kept anywhere.
    """
    return f"{record.get('salt', '')}:{record.get('hash', '')}"


def create_user(username: str, password: str, role: str = "viewer") -> Dict[str, Any]:
    """Create an account with a hashed password. Returns the public record."""
    if username == BUILTIN_USER:
        raise ValueError(f"'{BUILTIN_USER}' is a built-in account")
    if not _USERNAME_RE.match(username):
        raise ValueError(
            "Username must be 2-32 characters: lowercase letters, digits, '-' or '_', starting with a letter"
        )
    if len(password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must have at least {MIN_PASSWORD_LENGTH} characters")
    if role not in ROLES:
        raise ValueError(f"Role must be one of: {', '.join(ROLES)}")

    salt = secrets.token_bytes(16)
    digest = _hash_password(password, salt, PBKDF2_ITERATIONS)
    record = {
        "salt": salt.hex(),
        "hash": digest.hex(),
        "iterations": PBKDF2_ITERATIONS,
        "role": role,
        "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    with _LOCK:
        users = _load()
        if username in users:
            raise UserExistsError(username)
        users[username] = record
        _save(users)
    return _public(username, record)


def delete_user(username: str) -> bool:
    """Remove an account. Returns False when the account does not exist."""
    with _LOCK:
        users = _load()
        if username not in users:
            return False
        del users[username]
        _save(users)
    return True


def update_user_role(username: str, role: str) -> Optional[Dict[str, Any]]:
    """Change an account's role. Returns the public record, or None if missing.

    Raises ValueError for the built-in account or an invalid role.
    """
    if username == BUILTIN_USER:
        raise ValueError(f"'{BUILTIN_USER}' is a built-in account")
    if role not in ROLES:
        raise ValueError(f"Role must be one of: {', '.join(ROLES)}")
    with _LOCK:
        users = _load()
        record = users.get(username)
        if record is None:
            return None
        record["role"] = role
        users[username] = record
        _save(users)
    return _public(username, record)


def change_password(username: str, new_password: str) -> Optional[Dict[str, Any]]:
    """Replace an account's password with a fresh salted hash.

    Rotating the stored salt/hash also rotates the token-signing material
    derived from it, so every existing session token for the account stops
    verifying immediately. Returns the public record, or None if missing.
    """
    if username == BUILTIN_USER:
        raise ValueError(f"'{BUILTIN_USER}' is a built-in account")
    if len(new_password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must have at least {MIN_PASSWORD_LENGTH} characters")
    salt = secrets.token_bytes(16)
    digest = _hash_password(new_password, salt, PBKDF2_ITERATIONS)
    with _LOCK:
        users = _load()
        record = users.get(username)
        if record is None:
            return None
        record.update({
            "salt": salt.hex(),
            "hash": digest.hex(),
            "iterations": PBKDF2_ITERATIONS,
            "password_changed": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        })
        users[username] = record
        _save(users)
    return _public(username, record)


def _burn_password_check(password: str) -> None:
    """Spend the same PBKDF2 work as a real account check (timing equalizer)."""
    _hash_password(password, _DUMMY_SALT, PBKDF2_ITERATIONS)


def verify_user(username: str, password: str) -> Optional[Dict[str, Any]]:
    """Return the stored record when the password matches, else None.

    Uses constant-time comparison. The returned record includes hash material
    for token signing — never send it to a client. Missing or malformed
    accounts still run one PBKDF2 so response time does not reveal usernames.
    """
    record = get_user(username)
    if not record:
        _burn_password_check(password)
        return None
    try:
        salt = bytes.fromhex(record["salt"])
        expected = bytes.fromhex(record["hash"])
        iterations = int(record.get("iterations", PBKDF2_ITERATIONS))
    except (KeyError, ValueError, TypeError):
        _burn_password_check(password)
        return None
    candidate = _hash_password(password, salt, iterations)
    if not hmac.compare_digest(candidate, expected):
        return None
    return record
