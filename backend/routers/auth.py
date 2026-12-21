"""Login and user management endpoints.

- POST   /api/auth/login            log in with username + password, mint a session token
- GET    /api/auth/me               check the current session
- GET    /api/auth/users            list accounts and their roles (admin only)
- POST   /api/auth/users            create an account with a password and role (admin only)
- DELETE /api/auth/users/{username} remove an account (admin only)
"""

from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from pydantic import BaseModel, Field
from slowapi import Limiter
from starlette.concurrency import run_in_threadpool

from dependencies import is_mock_mode, real_client_ip
from services import auth_service, user_service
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
    token: Optional[str] = None


class UserCreate(BaseModel):
    username: str = Field(..., pattern=USERNAME_PATTERN)
    password: str = Field(..., min_length=user_service.MIN_PASSWORD_LENGTH, max_length=256)
    role: str = Field(default="viewer", pattern="^(admin|viewer)$")


async def require_admin(
    x_super_user_token: str = Header("", alias=_TOKEN_HEADER),
) -> Dict[str, str]:
    """FastAPI dependency: require a valid session with admin access."""
    session = auth_service.verify_session_token(x_super_user_token)
    if not session:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired session. Log in again.",
        )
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
            # Mirror the write path: with no password configured, only demo
            # mode allows access.
            if not is_mock_mode():
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="SUPER_USER_PASSWORD is not configured",
                )
            return LoginResponse(
                authenticated=True,
                username=username,
                role="admin",
                message="Demo mode — writes allowed without a password",
            )
        if auth_service.passwords_match(body.password, password):
            token = auth_service.create_token(password, username=username, role="admin")
            await log_audit(actor, "login", f"user {username}", success=True)
            return LoginResponse(
                authenticated=True, username=username, role="admin", message="Authenticated", token=token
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
    token = auth_service.create_token(user_service.token_material(record), username=username, role=role)
    await log_audit(actor, "login", f"user {username}", success=True)
    return LoginResponse(
        authenticated=True, username=username, role=role, message="Authenticated", token=token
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
    await log_audit(real_client_ip(request), "delete user", name, success=True)
    return {"status": "success", "data": {"username": name}}
