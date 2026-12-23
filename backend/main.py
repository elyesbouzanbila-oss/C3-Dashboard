from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import SlowAPIMiddleware
from slowapi import Limiter
from dependencies import real_client_ip

from config import get_settings
from routers import network as network_router
from routers import threats as threats_router
from routers import mock
from routers import cni as cni_router
from routers import security as security_router
from routers import ai as ai_router
from routers import config as config_router
from routers import auth as auth_router
from routers import findings as findings_router
from routers import alerts as alerts_router
from services.logging_service import get_logger
from services.user_service import UserStoreError

logger = get_logger(__name__)

settings = get_settings()

# Rate limiter: keyed on the real client IP (X-Real-IP from nginx, or the
# socket peer address) — never the client-writable X-Forwarded-For header.
limiter = Limiter(key_func=real_client_ip)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan — replaces deprecated @app.on_event("startup")."""
    # ── Startup checks ──────────────────────────────────────────
    from services.threat_service import ThreatService
    try:
        svc = ThreatService(get_settings())
        await svc.redis.ping()
        logger.info("Redis connection OK")
    except Exception as e:
        logger.error(f"Redis connection failed: {e} — threat streaming will not work")

    try:
        from connection.factory import create_api_client
        from connection.models import ConnectionConfig
        client = await create_api_client(ConnectionConfig.from_env())
        await client.close()
        logger.info("Kubernetes API connection OK")
    except Exception as e:
        logger.warning(
            f"Kubernetes API connection failed: {e} — endpoints will return error "
            "responses (mock data only in opt-in demo mode K8S_MODE=mock)"
        )

    # ── Falco webhook secret check ────────────────────────────
    settings_ = get_settings()
    if not settings_.FALCO_WEBHOOK_SECRET:
        logger.warning(
            "FALCO_WEBHOOK_SECRET is not set — the Falco webhook endpoint "
            "(/api/threats/falco) will accept events WITHOUT signature verification. "
            "Set FALCO_WEBHOOK_SECRET in production to prevent forged threat events."
        )
    else:
        logger.info("Falco webhook HMAC secret is configured")

    # ── Super-user password check ──────────────────────────────
    if not settings_.SUPER_USER_PASSWORD:
        logger.warning(
            "SUPER_USER_PASSWORD is not set — super-user login and all admin "
            "operations are disabled (fail closed). Set it in production to "
            "enable admin access."
        )
    else:
        logger.info("Super-user password is configured")

    # ── Diagnostics namespace whitelist ───────────────────────
    from routers.cni import _DIAG_NS_WHITELIST
    logger.info(f"Diagnostics namespace whitelist: {', '.join(sorted(_DIAG_NS_WHITELIST))}")

    yield
    # ── Shutdown (nothing to clean up yet) ──────────────────────


app = FastAPI(title="K8s Dashboard API", lifespan=lifespan)

# Register rate-limit exception handler
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
app.add_middleware(SlowAPIMiddleware)


@app.exception_handler(UserStoreError)
async def _user_store_error_handler(request, exc: UserStoreError) -> JSONResponse:
    """Fail closed (never treat a corrupt store as empty and overwrite it)."""
    logger.error(f"User store unavailable: {exc}")
    return JSONResponse(status_code=503, content={"detail": "User accounts are unavailable"})

# CORS configuration: restrict to frontend domain only
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.FRONTEND_URL],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type"],
)


@app.get("/")
def read_root():
    logger.info("Health check")
    return {"status": "ok", "message": "K8s Dashboard API is running"}


# ── Kubernetes probe endpoints ─────────────────────────────────
# /healthz (liveness) — the process is up and serving.
# /readyz (readiness) — lifespan startup finished; endpoints serve data.
# Both stay dependency-free on purpose: Redis / API failures are non-fatal by
# design (graceful degradation), so readiness must not flap on them.


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.get("/readyz")
def readyz():
    return {"status": "ready"}

# Include mock endpoints with prefixes (primary handlers when K8s not available)
app.include_router(mock.router, prefix="", tags=["mock"])

# Include real endpoints (will override mock if K8s available)
app.include_router(network_router.router, prefix="/api/network", tags=["network"])
app.include_router(threats_router.router, prefix="/api/threats", tags=["threats"])
app.include_router(cni_router.router)
app.include_router(security_router.router)
app.include_router(ai_router.router)
app.include_router(config_router.router)
app.include_router(auth_router.router)
app.include_router(findings_router.router)
app.include_router(alerts_router.router)