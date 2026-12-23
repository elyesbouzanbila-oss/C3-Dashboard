"""Login and user management endpoints.

- POST   /api/auth/login            log in with username + password, mint a session token
- GET    /api/auth/me               check the current session
- GET    /api/auth/users            list accounts and their roles (admin only)
- POST   /api/auth/users            create an account with a password and role (admin only)
- DELETE /api/auth/users/{username} remove an account (admin only)
- PATCH  /api/auth/users/{username}/role  change an account's role (admin only)
- GET    /api/auth/sessions         list active sessions (admins see all, others see their own)
- DELETE /api/auth/sessions/{id}    revoke a session (admins: any; viewers: own only)
- POST   /api/auth/change-password  change the signed-in account's password
"""

import time
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from pydantic import BaseModel, Field
from slowapi import Limiter
from starlette.concurrency import run_in_threadpool

from dependencies import real_client_ip
from services import auth_service, session_service, user_service
from services.audit_service import log_audit

router = APIRouter(prefix="/api/auth", tags=["Authentication"])

# One limiter and scope shared with the legacy /api/config/auth endpoint so
# both password-checking routes count against the same per-IP bucket.
login_limiter = Limiter(key_func=real_client_ip)
LOGIN_LIMIT = "5/minute"
LOGIN_LIMIT_SCOPE = "super-user-login"

# Header carrying the short-lived session token minted by /login.
_TOKEN_HEADER = "X-Super-User-Token"

USERNAME_PATTERN = r"^[a-z][a-z0-9_-]{1,31}$"


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=40)
    password: str = Field(..., min_length=1, max_length=256)


class LoginResponse(BaseModel):
    authenticated: bool
    username: str
    role: str
    message: str
    token: str
    expires_at: Optional[int] = None
    expires_in: Optional[int] = None


class UserCreate(BaseModel):
    username: str = Field(..., pattern=USERNAME_PATTERN)
    password: str = Field(..., min_length=user_service.MIN_PASSWORD_LENGTH, max_length=256)
    role: str = Field(default="viewer", pattern="^(admin|viewer)$")


class RoleUpdate(BaseModel):
    role: str = Field(..., pattern="^(admin|viewer)$")


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=256)
    new_password: str = Field(..., min_length=user_service.MIN_PASSWORD_LENGTH, max_length=256)


def _token_meta(token: str) -> Dict[str, Optional[int]]:
    """Expiry metadata for a freshly minted token (for the countdown UI)."""
    claims = auth_service.get_token_claims(token) or {}
    exp = claims.get("exp")
    iat = claims.get("iat")
    expires_at = int(exp) if isinstance(exp, (int, float)) else None
    expires_in = (
        max(0, expires_at - int(time.time()))
        if expires_at is not None
        else None
    )
    return {"expires_at": expires_at, "expires_in": expires_in}


async def require_session(
    x_super_user_token: str = Header("", alias=_TOKEN_HEADER),
) -> Dict[str, str]:
    """FastAPI dependency: require any valid session (admin or viewer)."""
    session = auth_service.verify_session_token(x_super_user_token)
    if not session:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired session. Log in again.",
        )
    return session


async def require_admin(
    session: Dict[str, str] = Depends(require_session),
) -> Dict[str, str]:
    """FastAPI dependency: require a valid session with admin access."""
    if session["access"] != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This action requires an admin role.",
        )
    return session


@router.post("/login", response_model=LoginResponse)
@login_limiter.shared_limit(LOGIN_LIMIT, scope=LOGIN_LIMIT_SCOPE)
async def login(request: Request, body: LoginRequest) -> LoginResponse:
    """Check an account password and mint a short-lived signed session token."""
    from config import get_settings

    actor = real_client_ip(request)
    username = body.username.strip().lower()

    if username == user_service.BUILTIN_USER:
        password = get_settings().SUPER_USER_PASSWORD
        if not password:
            # Fail closed in every mode: without a configured password nobody
            # can sign in as the built-in admin. Mock mode is not a bypass.
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="SUPER_USER_PASSWORD is not configured",
            )
        if auth_service.passwords_match(body.password, password):
            token = auth_service.issue_session_token(
                password, username=username, role="admin", ip=actor
            )
            await log_audit(actor, "login", f"user {username}", success=True)
            return LoginResponse(
                authenticated=True,
                username=username,
                role="admin",
                message="Authenticated",
                token=token,
                **_token_meta(token),
            )
        await log_audit(actor, "login", f"user {username}", success=False, error="invalid password")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid username or password")

    record = await run_in_threadpool(user_service.verify_user, username, body.password)
    if not record:
        await log_audit(
            actor, "login", f"user {username}", success=False, error="invalid username or password"
        )
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid username or password")

    role = record.get("role", "viewer")
    token = auth_service.issue_session_token(
        user_service.token_material(record), username=username, role=role, ip=actor
    )
    await log_audit(actor, "login", f"user {username}", success=True)
    return LoginResponse(
        authenticated=True,
        username=username,
        role=role,
        message="Authenticated",
        token=token,
        **_token_meta(token),
    )


@router.get("/me")
async def whoami(x_super_user_token: str = Header("", alias=_TOKEN_HEADER)) -> Dict[str, Any]:
    """Return the username and role of the current session."""
    session = auth_service.verify_session_token(x_super_user_token)
    if not session:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired session. Log in again.",
        )
    return {"status": "success", "data": session}


@router.get("/users")
async def list_users(_admin: Dict[str, str] = Depends(require_admin)) -> Dict[str, Any]:
    """List accounts and their roles. Admin role required. No secrets."""
    users: list = [
        {"username": user_service.BUILTIN_USER, "role": "admin", "builtin": True, "created": ""}
    ]
    users.extend(user_service.list_users())
    return {"status": "success", "data": users}


@router.post("/users", status_code=201)
async def create_user(
    request: Request,
    body: UserCreate,
    _admin: Dict[str, str] = Depends(require_admin),
) -> Dict[str, Any]:
    """Create an account with a password and a role. Admin role required."""
    username = body.username.strip().lower()
    try:
        user = await run_in_threadpool(
            user_service.create_user, username, body.password, body.role
        )
    except user_service.UserExistsError:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=f"User '{username}' already exists"
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    await log_audit(real_client_ip(request), "create user", username, success=True)
    return {"status": "success", "data": user}


@router.delete("/users/{username}")
async def delete_user(
    username: str,
    request: Request,
    admin: Dict[str, str] = Depends(require_admin),
) -> Dict[str, Any]:
    """Remove an account. Admin role required.

    The built-in super-user account cannot be removed, and an admin cannot
    remove the account they are signed in with.
    """
    name = username.strip().lower()
    if name == user_service.BUILTIN_USER:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The built-in super-user account cannot be removed",
        )
    if name == admin.get("username"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="You cannot remove the account you are signed in with",
        )
    if not user_service.delete_user(name):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"User '{name}' not found")
    session_service.revoke_user_sessions(name)
    await log_audit(real_client_ip(request), "delete user", name, success=True)
    return {"status": "success", "data": {"username": name}}


@router.patch("/users/{username}/role")
@router.put("/users/{username}/role")
async def update_user_role(
    username: str,
    body: RoleUpdate,
    request: Request,
    admin: Dict[str, str] = Depends(require_admin),
) -> Dict[str, Any]:
    """Change an account's role. Admin role required; audited.

    Built-in and self accounts are protected, and an invalid/unknown account
    is rejected cleanly.
    """
    name = username.strip().lower()
    if name == user_service.BUILTIN_USER:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The built-in super-user account's role cannot be changed",
        )
    if name == admin.get("username"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="You cannot change the role of the account you are signed in with",
        )
    existing = await run_in_threadpool(user_service.get_user, name)
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"User '{name}' not found")
    try:
        updated = await run_in_threadpool(user_service.update_user_role, name, body.role)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    if updated is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"User '{name}' not found")
    session_service.update_user_role(name, body.role)
    await log_audit(real_client_ip(request), "change role", name, success=True)
    return {"status": "success", "data": updated}


@router.get("/sessions")
async def list_sessions(
    x_super_user_token: str = Header("", alias=_TOKEN_HEADER),
    session: Dict[str, str] = Depends(require_session),
) -> Dict[str, Any]:
    """List active sessions. Admins see all accounts; viewers only their own."""
    claims = auth_service.get_token_claims(x_super_user_token) or {}
    current_jti = claims.get("jti") if isinstance(claims.get("jti"), str) else None
    is_admin = session["access"] == "admin"
    entries = session_service.list_sessions(None if is_admin else session["username"])
    data = [{**entry, "current": entry["id"] == current_jti} for entry in entries]
    return {"status": "success", "data": data}


@router.delete("/sessions/{session_id}")
async def revoke_session(
    session_id: str,
    request: Request,
    session: Dict[str, str] = Depends(require_session),
) -> Dict[str, Any]:
    """Revoke an active session by id (jti). Audited.

    Admins may revoke any session; viewers may only revoke their own (for
    example to sign out another device). The revoked token stops verifying
    immediately.
    """
    target = session_service.get_session(session_id)
    if target is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Session not found or already inactive",
        )
    actor = real_client_ip(request)
    if session["access"] != "admin" and target.get("username") != session["username"]:
        await log_audit(
            actor,
            "revoke session",
            target.get("username", "unknown"),
            success=False,
            error=f"user '{session['username']}' ({session['access']}) is not allowed to revoke another user's session",
        )
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You can only revoke your own sessions.",
        )
    revoked = session_service.revoke_session(session_id)
    if not revoked:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Session not found or already inactive",
        )
    await log_audit(actor, "revoke session", target.get("username", "unknown"), success=True)
    return {"status": "success", "data": {"id": session_id, "revoked": True}}


@router.post("/change-password")
@login_limiter.shared_limit(LOGIN_LIMIT, scope="change-password")
async def change_password(
    request: Request,
    body: ChangePasswordRequest,
    x_super_user_token: str = Header("", alias=_TOKEN_HEADER),
    session: Dict[str, str] = Depends(require_session),
) -> Dict[str, Any]:
    """Change the signed-in account's own password. Audited.

    Requires the current password. Rotating the stored hash invalidates every
    existing session token for the account (including other devices); a fresh
    token for this client is returned so the current tab stays signed in.
    """
    username = session["username"]
    actor = real_client_ip(request)
    if username == user_service.BUILTIN_USER:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The built-in super-user password is configured via SUPER_USER_PASSWORD and cannot be changed here",
        )
    if body.new_password == body.current_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="New password must be different from the current password",
        )
    record = await run_in_threadpool(user_service.verify_user, username, body.current_password)
    if not record:
        await log_audit(actor, "change password", username, success=False, error="current password incorrect")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Current password is incorrect",
        )
    try:
        updated = await run_in_threadpool(user_service.change_password, username, body.new_password)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Account no longer exists. Log in again.",
        )
    # End every previously issued session for this account, then mint a
    # fresh one for the caller so they don't get abruptly signed out.
    session_service.revoke_user_sessions(username)
    fresh_record = await run_in_threadpool(user_service.get_user, username)
    if fresh_record is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Account no longer exists")
    token = await run_in_threadpool(
        auth_service.issue_session_token,
        user_service.token_material(fresh_record),
        username=username,
        role=updated.get("role", "viewer"),
        ip=actor,
    )
    await log_audit(actor, "change password", username, success=True)
    return {
        "status": "success",
        "data": {
            "username": username,
            "role": updated.get("role", "viewer"),
            "token": token,
            **_token_meta(token),
        },
    }
