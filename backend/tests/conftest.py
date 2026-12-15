"""
Pytest configuration and shared fixtures for CNI Command Center tests.

Provides reusable fixtures to avoid duplicating mock setup across
async service tests, router tests, and unit tests.
"""

import os
from unittest.mock import AsyncMock, MagicMock, patch
from typing import AsyncGenerator, Tuple

import pytest

# ─── Isolate tests from the developer's real .env ─────────────────
# connection/models.py calls dotenv.load_dotenv() at import time, and
# python-dotenv walks UP from the working directory — so a real .env in the
# repository root injects real SUPER_USER_PASSWORD / FALCO_WEBHOOK_SECRET
# values into the test session. Tests that check the "nothing configured"
# behaviour then fail on any machine that has a .env. Disable the loader and
# drop the values before any test imports the app.
import dotenv  # noqa: E402

dotenv.load_dotenv = lambda *args, **kwargs: False  # type: ignore[assignment]
try:  # already imported by another plugin? neutralise its binding too
    import connection.models as _connection_models

    _connection_models.load_dotenv = lambda *args, **kwargs: False  # type: ignore[assignment]
except Exception:  # pragma: no cover - module not importable yet
    pass
for _var in ("SUPER_USER_PASSWORD", "FALCO_WEBHOOK_SECRET"):
    os.environ.pop(_var, None)

# Set test environment variables BEFORE any test imports happen.
# main.py calls get_settings() at import time, which requires API_KEY.
# This default is only used in tests; production uses real env vars.
os.environ.setdefault("API_KEY", "test-key-not-real")
os.environ.setdefault("FRONTEND_URL", "http://localhost:5173")

from config import Settings  # noqa: E402

# Settings also reads env_file=".env" directly — never do that in tests.
Settings.model_config["env_file"] = None


# ─── Settings ─────────────────────────────────────────────────────

@pytest.fixture
def test_settings() -> Settings:
    """Shared Settings instance with a known API key.

    All tests that need a Settings object should use this fixture
    rather than constructing Settings() directly, since the latter may
    attempt to read environment variables.
    """
    return Settings(API_KEY="test-key")


# ─── Mock K8s API client ─────────────────────────────────────────

@pytest.fixture
def mock_k8s_client() -> AsyncMock:
    """Return a bare AsyncMock suitable as a kubernetes_asyncio ApiClient.

    Usage in async service tests:

        async def test_something(mock_k8s_client):
            mock_custom = AsyncMock()
            with patch("services.calico_service.k8s_client.CustomObjectsApi",
                       return_value=mock_custom):
                mock_custom.list_cluster_custom_object.return_value = {"items": []}
                ...
    """
    return AsyncMock()


@pytest.fixture
def mock_k8s_custom_api() -> AsyncMock:
    """Patch ``services.calico_service.k8s_client.CustomObjectsApi`` and yield
    a prepared ``CustomObjectsApi`` mock.

    The fixture activates the patch at test start and tears it down
    automatically.  The returned ``custom_api`` AsyncMock has
    ``list_cluster_custom_object`` pre-configured so tests can set
    ``side_effect`` or ``return_value``.
    """
    custom_api = AsyncMock()
    custom_api.list_cluster_custom_object = AsyncMock()
    with patch(
        "services.calico_service.k8s_client.CustomObjectsApi",
        return_value=custom_api,
    ):
        yield custom_api
