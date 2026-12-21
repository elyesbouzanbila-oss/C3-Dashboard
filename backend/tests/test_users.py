"""Tests for username/password login and account management.

Accounts are stored in a JSON file (USERS_FILE). Each test points USERS_FILE
at a temp file, so no test touches a real user store.
"""

import itertools
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

from config import Settings
from main import app
from services import auth_service, user_service

client = TestClient(app)

# Unique X-Real-IP per request so the 5/min login limiter buckets never
# collide across tests sharing the in-memory limiter storage.
_ips = itertools.count(10)


def _ip() -> dict:
    return {"X-Real-IP": f"198.51.100.{next(_ips) % 250}"}


@pytest.fixture(autouse=True)
def isolated_users(tmp_path, monkeypatch):
    monkeypatch.setenv("USERS_FILE", str(tmp_path / "users.json"))


def _settings(password: str = "s3cret-password") -> Settings:
    return Settings(API_KEY="test-key", SUPER_USER_PASSWORD=password)


def _super_token(password: str = "s3cret-password") -> str:
    return auth_service.create_token(password, username="super-user", role="admin")


def _login(username: str, password: str):
    return client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
        headers=_ip(),
    )


# ─── user_service unit tests ──────────────────────────────────────


class TestUserService:
    def test_create_list_delete(self):
        user = user_service.create_user("operator", "pw-operator", "admin")
        assert user == {
            "username": "operator",
            "role": "admin",
            "builtin": False,
            "created": user["created"],
        }
        assert [u["username"] for u in user_service.list_users()] == ["operator"]

        assert user_service.delete_user("operator") is True
        assert user_service.delete_user("operator") is False
        assert user_service.list_users() == []

    def test_password_is_hashed_and_verified(self):
        user_service.create_user("viewer1", "pw-viewer1", "viewer")
        record = user_service.get_user("viewer1")
        assert record is not None
        assert "pw-viewer1" not in str(record)
        assert "password" not in record

        assert user_service.verify_user("viewer1", "pw-viewer1") is not None
        assert user_service.verify_user("viewer1", "wrong-password") is None
        assert user_service.verify_user("missing", "pw-viewer1") is None

    def test_duplicate_user_rejected(self):
        user_service.create_user("ops", "pw-ops-1", "viewer")
        with pytest.raises(user_service.UserExistsError):
            user_service.create_user("ops", "pw-ops-2", "viewer")

    def test_validation(self):
        with pytest.raises(ValueError):
            user_service.create_user("super-user", "pw-12345", "admin")
        with pytest.raises(ValueError):
            user_service.create_user("Bad Name", "pw-12345", "admin")
        with pytest.raises(ValueError):
            user_service.create_user("ops", "short", "admin")
        with pytest.raises(ValueError):
            user_service.create_user("ops", "pw-12345", "owner")

    def test_users_persist_in_file(self, tmp_path):
        user_service.create_user("persisted", "pw-persisted", "viewer")
        data = (tmp_path / "users.json").read_text(encoding="utf-8")
        assert "persisted" in data
        assert "pw-persisted" not in data

    def test_missing_user_still_runs_password_hash(self):
        with patch.object(user_service, "_hash_password", wraps=user_service._hash_password) as hashed:
            assert user_service.verify_user("missing", "pw-12345") is None
        hashed.assert_called_once()

    def test_corrupt_store_fails_closed_without_overwrite(self, tmp_path):
        path = tmp_path / "users.json"
        path.write_text("{not-json", encoding="utf-8")
        with pytest.raises(user_service.UserStoreError):
            user_service.list_users()
        with pytest.raises(user_service.UserStoreError):
            user_service.create_user("newuser", "pw-newuser", "viewer")
        assert path.read_text(encoding="utf-8") == "{not-json"


# ─── API tests ────────────────────────────────────────────────────


class TestLoginApi:
    def test_builtin_login_mints_admin_token(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = _login("super-user", "s3cret-password")
        assert resp.status_code == 200, resp.text[:200]
        body = resp.json()
        assert body["authenticated"] is True
        assert body["username"] == "super-user"
        assert body["role"] == "admin"
        with patch("config.get_settings", return_value=_settings()):
            assert auth_service.verify_session_token(body["token"]) == {
                "username": "super-user",
                "role": "admin",
                "access": "admin",
            }

    def test_wrong_password_401(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = _login("super-user", "nope")
        assert resp.status_code == 401

    def test_user_login_and_me(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        resp = _login("alice", "pw-alice-1")
        assert resp.status_code == 200, resp.text[:200]
        body = resp.json()
        assert body["username"] == "alice"
        assert body["role"] == "admin"

        me = client.get("/api/auth/me", headers={"X-Super-User-Token": body["token"]})
        assert me.status_code == 200
        assert me.json()["data"] == {"username": "alice", "role": "admin", "access": "admin"}

    def test_user_login_wrong_password_401(self):
        user_service.create_user("alice", "pw-alice-1", "viewer")
        assert _login("alice", "wrong-pw").status_code == 401

    def test_unknown_user_401(self):
        assert _login("nobody", "whatever").status_code == 401

    def test_corrupt_store_returns_503_and_preserves_file(self, tmp_path):
        path = tmp_path / "users.json"
        path.write_text("corrupt", encoding="utf-8")
        assert _login("alice", "pw-alice-1").status_code == 503
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/auth/users",
                json={"username": "bob", "password": "pw-bob-123", "role": "viewer"},
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 503, resp.text[:200]
        assert path.read_text(encoding="utf-8") == "corrupt"


class TestUsersApi:
    def test_list_users_requires_admin(self):
        assert client.get("/api/auth/users").status_code == 401

    def test_list_users_includes_builtin(self):
        user_service.create_user("ops", "pw-ops-1", "viewer")
        with patch("config.get_settings", return_value=_settings()):
            resp = client.get("/api/auth/users", headers={"X-Super-User-Token": _super_token()})
        assert resp.status_code == 200, resp.text[:200]
        names = [u["username"] for u in resp.json()["data"]]
        assert names == ["super-user", "ops"]
        builtin = resp.json()["data"][0]
        assert builtin["builtin"] is True and builtin["role"] == "admin"

    def test_create_user_with_role(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/auth/users",
                json={"username": "bob", "password": "pw-bob-123", "role": "viewer"},
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 201, resp.text[:200]
        assert resp.json()["data"]["username"] == "bob"
        assert resp.json()["data"]["role"] == "viewer"

        # The new account can log in and gets its role.
        login = _login("bob", "pw-bob-123")
        assert login.status_code == 200
        assert login.json()["role"] == "viewer"

    def test_create_user_duplicate_409(self):
        user_service.create_user("bob", "pw-bob-123", "viewer")
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/auth/users",
                json={"username": "bob", "password": "pw-bob-456", "role": "admin"},
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 409

    def test_create_user_without_token_401(self):
        resp = client.post(
            "/api/auth/users",
            json={"username": "bob", "password": "pw-bob-123", "role": "viewer"},
        )
        assert resp.status_code == 401

    def test_viewer_cannot_list_or_create_users(self):
        user_service.create_user("watcher", "pw-watcher", "viewer")
        viewer_token = _login("watcher", "pw-watcher").json()["token"]
        headers = {"X-Super-User-Token": viewer_token}
        assert client.get("/api/auth/users", headers=headers).status_code == 403
        resp = client.post(
            "/api/auth/users",
            json={"username": "bob", "password": "pw-bob-123", "role": "admin"},
            headers=headers,
        )
        assert resp.status_code == 403

    def test_delete_user_ends_session(self):
        user_service.create_user("temp", "pw-temp-1", "admin")
        temp_token = _login("temp", "pw-temp-1").json()["token"]

        with patch("config.get_settings", return_value=_settings()):
            resp = client.delete(
                "/api/auth/users/temp",
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 200, resp.text[:200]
        assert user_service.get_user("temp") is None

        # Removed account: its token stops working and it can no longer log in.
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": temp_token}).status_code == 401
        assert _login("temp", "pw-temp-1").status_code == 401

    def test_admin_cannot_remove_own_account(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        token = _login("alice", "pw-alice-1").json()["token"]
        resp = client.delete("/api/auth/users/alice", headers={"X-Super-User-Token": token})
        assert resp.status_code == 400
        assert user_service.get_user("alice") is not None

    def test_delete_builtin_rejected(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = client.delete(
                "/api/auth/users/super-user",
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 400

    def test_delete_missing_user_404(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = client.delete(
                "/api/auth/users/ghost",
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 404


class TestRoleAccessOnWrites:
    def test_viewer_token_cannot_write(self):
        user_service.create_user("watcher", "pw-watcher", "viewer")
        viewer_token = _login("watcher", "pw-watcher").json()["token"]
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/config/namespaces",
                json={"name": "test-ns"},
                headers={"X-Super-User-Token": viewer_token},
            )
        assert resp.status_code == 403, resp.text[:200]
        assert "admin role" in resp.json()["detail"]

    def test_admin_role_token_can_read_audit(self):
        user_service.create_user("operator", "pw-operator", "admin")
        admin_token = _login("operator", "pw-operator").json()["token"]
        fake_redis = AsyncMock()
        fake_redis.lrange.return_value = []
        with patch("config.get_settings", return_value=_settings()), \
             patch("services.audit_service._redis", return_value=fake_redis):
            resp = client.get("/api/config/audit", headers={"X-Super-User-Token": admin_token})
        assert resp.status_code == 200, resp.text[:200]

    def test_viewer_token_cannot_read_audit_or_secret_values(self):
        user_service.create_user("watcher", "pw-watcher", "viewer")
        viewer_token = _login("watcher", "pw-watcher").json()["token"]
        fake_redis = AsyncMock()
        with patch("config.get_settings", return_value=_settings()), \
             patch("services.audit_service._redis", return_value=fake_redis):
            audit = client.get("/api/config/audit", headers={"X-Super-User-Token": viewer_token})
            secret = client.get(
                "/api/config/secrets/default/demo",
                headers={"X-Super-User-Token": viewer_token},
            )
        assert audit.status_code == 403, audit.text[:200]
        assert "admin role" in audit.json()["detail"]
        assert secret.status_code == 403, secret.text[:200]
