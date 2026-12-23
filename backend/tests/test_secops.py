"""Tests for the SecOps features: sessions/accounts, threat timeline,
threshold alerts and stale IPAM block cleanup.
"""

import itertools
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from config import Settings
from dependencies import get_k8s_client, get_settings_dep
from main import app
from services import alerts_service, auth_service, calico_service, session_service, user_service
from services.threat_timeline_service import build_threat_timeline

client = TestClient(app)

_ips = itertools.count(20)


def _ip() -> dict:
    return {"X-Real-IP": f"203.0.113.{next(_ips) % 250}"}


def _settings(password: str = "s3cret-password", **overrides) -> Settings:
    return Settings(API_KEY="test-key", SUPER_USER_PASSWORD=password, **overrides)


def _super_token(password: str = "s3cret-password") -> str:
    return auth_service.create_token(password, username="super-user", role="admin")


def _login(username: str, password: str):
    return client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
        headers=_ip(),
    )


@pytest.fixture(autouse=True)
def _isolate_state(tmp_path, monkeypatch):
    monkeypatch.setenv("USERS_FILE", str(tmp_path / "users.json"))
    session_service.clear_all()
    alerts_service.reset_webhook_state()
    saved_overrides = dict(app.dependency_overrides)
    app.dependency_overrides[get_k8s_client] = lambda: AsyncMock()
    app.dependency_overrides[get_settings_dep] = lambda: Settings(API_KEY="test-key")
    yield
    app.dependency_overrides.clear()
    app.dependency_overrides.update(saved_overrides)
    session_service.clear_all()
    alerts_service.reset_webhook_state()


# ─── Session controls ────────────────────────────────────────────


class TestSessionsApi:
    def test_login_returns_expiry_and_registers_session(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        resp = _login("alice", "pw-alice-1")
        assert resp.status_code == 200, resp.text[:200]
        body = resp.json()
        assert isinstance(body["expires_at"], int)
        assert 0 < body["expires_in"] <= auth_service.TOKEN_TTL_SECONDS
        claims = auth_service.get_token_claims(body["token"])
        assert claims["jti"]
        assert claims["exp"] - claims["iat"] == auth_service.TOKEN_TTL_SECONDS

        sessions = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": body["token"]}
        )
        assert sessions.status_code == 200
        entries = sessions.json()["data"]
        assert len(entries) == 1
        entry = entries[0]
        assert entry["username"] == "alice"
        assert entry["current"] is True
        assert entry["ip"]
        assert entry["expires_at"] == body["expires_at"]

    def test_admin_sees_all_sessions_viewer_sees_own_only(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        user_service.create_user("bob", "pw-bob-123", "viewer")
        alice_token = _login("alice", "pw-alice-1").json()["token"]
        bob_token = _login("bob", "pw-bob-123").json()["token"]

        admin_list = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": alice_token}
        ).json()["data"]
        assert {s["username"] for s in admin_list} == {"alice", "bob"}

        viewer_list = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": bob_token}
        ).json()["data"]
        assert [s["username"] for s in viewer_list] == ["bob"]
        assert viewer_list[0]["current"] is True

    def test_revoke_own_session_ends_token(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        token = _login("alice", "pw-alice-1").json()["token"]
        sessions = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": token}
        ).json()["data"]
        session_id = sessions[0]["id"]

        revoked = client.delete(
            f"/api/auth/sessions/{session_id}",
            headers={"X-Super-User-Token": token},
        )
        assert revoked.status_code == 200, revoked.text[:200]
        assert revoked.json()["data"]["revoked"] is True
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": token}).status_code == 401

    def test_admin_revokes_one_of_two_sessions(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        first = _login("alice", "pw-alice-1").json()["token"]
        second = _login("alice", "pw-alice-1").json()["token"]
        sessions = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": first}
        ).json()["data"]
        assert len(sessions) == 2
        target = next(s for s in sessions if not s["current"])

        resp = client.delete(
            f"/api/auth/sessions/{target['id']}",
            headers={"X-Super-User-Token": first},
        )
        assert resp.status_code == 200
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": first}).status_code == 200
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": second}).status_code == 401

    def test_viewer_cannot_revoke_another_accounts_session(self):
        user_service.create_user("alice", "pw-alice-1", "viewer")
        user_service.create_user("bob", "pw-bob-123", "viewer")
        alice_token = _login("alice", "pw-alice-1").json()["token"]
        bob_token = _login("bob", "pw-bob-123").json()["token"]
        bob_session = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": bob_token}
        ).json()["data"][0]

        resp = client.delete(
            f"/api/auth/sessions/{bob_session['id']}",
            headers={"X-Super-User-Token": alice_token},
        )
        assert resp.status_code == 403
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": bob_token}).status_code == 200

    def test_revoke_unknown_session_404(self):
        token = _super_token()
        with patch("config.get_settings", return_value=_settings()):
            resp = client.delete(
                "/api/auth/sessions/does-not-exist",
                headers={"X-Super-User-Token": token},
            )
        assert resp.status_code == 404


class TestRoleAndPasswordApi:
    def test_admin_changes_user_role_and_it_applies_immediately(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        user_service.create_user("bob", "pw-bob-123", "viewer")
        alice_token = _login("alice", "pw-alice-1").json()["token"]
        bob_token = _login("bob", "pw-bob-123").json()["token"]

        with patch("routers.auth.log_audit", new_callable=AsyncMock) as audit:
            resp = client.patch(
                "/api/auth/users/bob/role",
                json={"role": "admin"},
                headers={"X-Super-User-Token": alice_token},
            )
        assert resp.status_code == 200, resp.text[:200]
        assert resp.json()["data"]["role"] == "admin"
        assert any(call.args[1] == "change role" for call in audit.call_args_list)

        # Existing token reflects the live role from the account record.
        me = client.get("/api/auth/me", headers={"X-Super-User-Token": bob_token})
        assert me.json()["data"]["role"] == "admin"
        # Session listing metadata is updated too.
        sessions = client.get(
            "/api/auth/sessions", headers={"X-Super-User-Token": alice_token}
        ).json()["data"]
        assert next(s for s in sessions if s["username"] == "bob")["role"] == "admin"

    def test_role_change_protections(self):
        user_service.create_user("alice", "pw-alice-1", "admin")
        alice_token = _login("alice", "pw-alice-1").json()["token"]
        with patch("config.get_settings", return_value=_settings()):
            builtin = client.patch(
                "/api/auth/users/super-user/role",
                json={"role": "viewer"},
                headers={"X-Super-User-Token": _super_token()},
            )
        assert builtin.status_code == 400
        self_change = client.patch(
            "/api/auth/users/alice/role",
            json={"role": "viewer"},
            headers={"X-Super-User-Token": alice_token},
        )
        assert self_change.status_code == 400
        assert client.patch(
            "/api/auth/users/ghost/role",
            json={"role": "viewer"},
            headers={"X-Super-User-Token": alice_token},
        ).status_code == 404

    def test_viewer_cannot_change_roles(self):
        user_service.create_user("alice", "pw-alice-1", "viewer")
        user_service.create_user("bob", "pw-bob-123", "viewer")
        alice_token = _login("alice", "pw-alice-1").json()["token"]
        resp = client.patch(
            "/api/auth/users/bob/role",
            json={"role": "admin"},
            headers={"X-Super-User-Token": alice_token},
        )
        assert resp.status_code == 403

    def test_change_password_invalidates_old_sessions_and_returns_fresh_token(self):
        user_service.create_user("alice", "pw-alice-1", "viewer")
        old_token = _login("alice", "pw-alice-1").json()["token"]

        wrong = client.post(
            "/api/auth/change-password",
            json={"current_password": "not-it", "new_password": "pw-alice-2"},
            headers={"X-Super-User-Token": old_token, **_ip()},
        )
        assert wrong.status_code == 400

        resp = client.post(
            "/api/auth/change-password",
            json={"current_password": "pw-alice-1", "new_password": "pw-alice-2"},
            headers={"X-Super-User-Token": old_token, **_ip()},
        )
        assert resp.status_code == 200, resp.text[:200]
        data = resp.json()["data"]
        new_token = data["token"]
        assert new_token != old_token
        assert 0 < data["expires_in"] <= auth_service.TOKEN_TTL_SECONDS

        # Old token is rejected, fresh token works, old password no longer logs in.
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": old_token}).status_code == 401
        assert client.get("/api/auth/me", headers={"X-Super-User-Token": new_token}).status_code == 200
        assert _login("alice", "pw-alice-1").status_code == 401
        assert _login("alice", "pw-alice-2").status_code == 200

    def test_change_password_rejects_same_password(self):
        user_service.create_user("alice", "pw-alice-1", "viewer")
        token = _login("alice", "pw-alice-1").json()["token"]
        resp = client.post(
            "/api/auth/change-password",
            json={"current_password": "pw-alice-1", "new_password": "pw-alice-1"},
            headers={"X-Super-User-Token": token, **_ip()},
        )
        assert resp.status_code == 400

    def test_change_password_builtin_rejected(self):
        token = _super_token()
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/auth/change-password",
                json={"current_password": "s3cret-password", "new_password": "new-password-1"},
                headers={"X-Super-User-Token": token, **_ip()},
            )
        assert resp.status_code == 400

    def test_config_auth_returns_expiry_metadata(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/config/auth",
                json={"password": "s3cret-password"},
                headers=_ip(),
            )
        assert resp.status_code == 200, resp.text[:200]
        body = resp.json()
        assert body["authenticated"] is True
        assert isinstance(body["expires_at"], int)
        assert 0 < body["expires_in"] <= auth_service.TOKEN_TTL_SECONDS


# ─── Threat timeline ─────────────────────────────────────────────


class TestThreatTimelineService:
    def test_buckets_threats_and_correlates_audit_changes(self):
        now = 1_800_000_000
        events = [
            {"id": "e1", "priority": "Critical", "rule": "r1", "output": "o1", "time": now - 60},
            {"id": "e2", "priority": "Warning", "rule": "r2", "output": "o2", "time": now - 50},
            {"id": "e3", "priority": "High", "rule": "r3", "output": "o3", "time": now - 3000},
        ]
        audit = [
            {"ts": now - 55, "actor": "1.2.3.4", "action": "delete ip pool", "target": "pool-a", "success": True},
            {"ts": now - 2000, "actor": "1.2.3.4", "action": "login", "target": "user x", "success": True},
        ]
        timeline = build_threat_timeline(events, audit, window_minutes=60, now=now)
        assert timeline["window_minutes"] == 60
        assert timeline["totals"]["total"] == 3
        assert timeline["totals"]["Critical"] == 1
        assert timeline["totals"]["High"] == 1
        assert timeline["totals"]["Warning"] == 1
        assert sum(b["total"] for b in timeline["buckets"]) == 3
        assert sum(b["Critical"] for b in timeline["buckets"]) == 1
        assert sum(b["audit_changes"] for b in timeline["buckets"]) == 2

        correlated = [c for c in timeline["audit_changes"] if c["related_threats"] > 0]
        assert len(correlated) == 1
        assert correlated[0]["action"] == "delete ip pool"
        assert correlated[0]["related_threats"] == 2
        assert timeline["totals"]["correlated_changes"] == 1

    def test_old_events_outside_window_ignored(self):
        now = 1_800_000_000
        events = [{"id": "old", "priority": "Critical", "rule": "r", "output": "o", "time": now - 7200}]
        timeline = build_threat_timeline(events, [], window_minutes=60, now=now)
        assert timeline["totals"]["total"] == 0


class TestThreatTimelineApi:
    def test_admin_gets_audit_correlation_overlay(self):
        now = int(time.time())
        events = [{"id": "e1", "priority": "High", "rule": "r", "output": "o", "time": now - 30}]
        audit = [{"ts": now - 30, "actor": "1.2.3.4", "action": "create namespace", "target": "ns", "success": True}]
        fake_service = MagicMock()
        fake_service.get_recent_events = AsyncMock(return_value=events)
        with patch("routers.threats.ThreatService", return_value=fake_service), \
             patch("routers.threats.get_audit_log", new_callable=AsyncMock, return_value=audit), \
             patch("config.get_settings", return_value=_settings()):
            resp = client.get(
                "/api/threats/timeline",
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 200, resp.text[:200]
        data = resp.json()["data"]
        assert data["audit_restricted"] is False
        assert len(data["audit_changes"]) == 1
        assert data["audit_changes"][0]["related_threats"] == 1

    def test_viewer_and_anonymous_get_threats_without_audit_overlay(self):
        now = int(time.time())
        events = [{"id": "e1", "priority": "High", "rule": "r", "output": "o", "time": now - 30}]
        user_service.create_user("bob", "pw-bob-123", "viewer")
        viewer_token = _login("bob", "pw-bob-123").json()["token"]
        fake_service = MagicMock()
        fake_service.get_recent_events = AsyncMock(return_value=events)
        with patch("routers.threats.ThreatService", return_value=fake_service), \
             patch("routers.threats.get_audit_log", new_callable=AsyncMock) as audit_mock:
            viewer = client.get(
                "/api/threats/timeline", headers={"X-Super-User-Token": viewer_token}
            )
            anon = client.get("/api/threats/timeline")
        assert viewer.status_code == 200
        assert viewer.json()["data"]["audit_restricted"] is True
        assert viewer.json()["data"]["audit_changes"] == []
        assert viewer.json()["data"]["totals"]["total"] == 1
        assert anon.status_code == 200
        assert anon.json()["data"]["audit_changes"] == []
        audit_mock.assert_not_called()


# ─── Threshold alerts ────────────────────────────────────────────


class TestAlertRules:
    def test_ipam_threshold_is_strictly_greater_than_80(self):
        blocks = [
            {"pool": "at-80", "utilization_pct": 80.0, "allocated": 80, "total": 100},
            {"pool": "over-80", "utilization_pct": 81.2, "allocated": 81, "total": 100},
            {"pool": "near-full", "utilization_pct": 95.0, "allocated": 95, "total": 100},
        ]
        alerts = alerts_service.build_ipam_alerts(blocks)
        by_pool = {a["resource"]: a for a in alerts}
        assert set(by_pool) == {"over-80", "near-full"}
        assert by_pool["over-80"]["severity"] == "warning"
        assert by_pool["near-full"]["severity"] == "critical"
        assert by_pool["over-80"]["rule"] == "ipam_utilization"
        assert alerts_service.build_ipam_alerts([]) == []

    def test_bgp_explicit_peer_and_node_down(self):
        peers = [
            {"name": "peer-up", "node": "n1", "session_state": "up"},
            {"name": "peer-down", "node": "n2", "session_state": "down"},
        ]
        alerts = alerts_service.build_bgp_alerts(
            peers, [{"node": "n2", "bird_ready": False}, {"node": "n1", "bird_ready": True}]
        )
        ids = {a["id"] for a in alerts}
        assert "bgp-peer-down:peer-down" in ids
        assert "bgp-peer-down:peer-up" not in ids
        # n2's node outage is already covered by the peer bound to it.
        assert "bgp-node-down:n2" not in ids

    def test_bgp_node_down_without_peer(self):
        alerts = alerts_service.build_bgp_alerts(
            [{"name": "peer-a", "node": "n1", "session_state": "up"}],
            [{"node": "n3", "bird_ready": False}],
        )
        assert [a["id"] for a in alerts] == ["bgp-node-down:n3"]
        assert alerts[0]["rule"] == "bgp_peer_down"

    def test_bgp_felix_fallback_when_crd_has_no_session_state(self):
        # Two nodes, one global peer (applies to both) -> expects 2 sessions.
        peers = [{"name": "global", "node": None, "session_state": None}]
        nodes = [{"node": "n1", "bird_ready": True}, {"node": "n2", "bird_ready": True}]
        alerts = alerts_service.build_bgp_alerts(
            peers, nodes, felix_metrics={"bgp_sessions_active": 1}
        )
        assert [a["id"] for a in alerts] == ["bgp-sessions-low"]
        assert alerts[0]["value"] == 1
        assert alerts[0]["threshold"] == 2

        healthy = alerts_service.build_bgp_alerts(
            peers, nodes, felix_metrics={"bgp_sessions_active": 2}
        )
        assert healthy == []
        # No fallback signal available: no alert invented.
        assert alerts_service.build_bgp_alerts(peers, nodes, felix_metrics={}) == []

    def test_bgp_felix_node_mesh_fallback(self):
        nodes = [{"node": f"n{i}", "bird_ready": True} for i in range(3)]
        alerts = alerts_service.build_bgp_alerts(
            [], nodes, felix_metrics={"bgp_sessions_active": 4}
        )
        assert alerts and alerts[0]["threshold"] == 6

    def test_threat_burst_rule(self):
        now = 1_800_000_000
        recent = [
            {"rule": f"r{i % 2}", "priority": "High", "time": now - i * 10}
            for i in range(5)
        ]
        old = [{"rule": "old", "priority": "High", "time": now - 3600}]
        alerts = alerts_service.build_threat_burst_alerts(recent + old, threshold=5, window_seconds=300, now=now)
        assert len(alerts) == 1
        alert = alerts[0]
        assert alert["id"] == "threat-burst"
        assert alert["rule"] == "threat_burst"
        assert alert["severity"] == "warning"
        assert alert["value"] == 5
        assert len(alert["details"]["top_rules"]) == 2

        below = alerts_service.build_threat_burst_alerts(recent[:4], threshold=5, window_seconds=300, now=now)
        assert below == []
        severe = alerts_service.build_threat_burst_alerts(
            recent + recent, threshold=5, window_seconds=300, now=now
        )
        assert severe[0]["severity"] == "critical"

    def test_evaluate_alerts_combines_rules_and_thresholds(self):
        now = 1_800_000_000
        settings = _settings(ALERT_IPAM_THRESHOLD_PCT=70.0, ALERT_THREAT_BURST_COUNT=3)
        result = alerts_service.evaluate_alerts(
            ipam_blocks=[{"pool": "p", "utilization_pct": 75.0, "allocated": 75, "total": 100}],
            bgp_peers=[{"name": "x", "node": None, "session_state": "down"}],
            calico_nodes=[],
            felix_metrics=None,
            threats=[{"rule": "r", "time": now} for _ in range(3)],
            settings=settings,
            now=now,
        )
        rules = [a["rule"] for a in result["alerts"]]
        assert rules.count("ipam_utilization") == 1
        assert rules.count("bgp_peer_down") == 1
        assert rules.count("threat_burst") == 1
        assert result["counts"]["total"] == 3
        assert result["thresholds"]["ipam_utilization_pct"] == 70.0
        assert result["thresholds"]["threat_burst_count"] == 3


class TestAlertWebhook:
    @pytest.mark.asyncio
    async def test_webhook_dispatch_cooldown_and_failure(self):
        alert = [{"id": "test-alert", "rule": "r", "severity": "warning"}]
        calls = []

        class FakeResponse:
            status_code = 200

        class FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

            async def post(self, url, json=None):
                calls.append((url, json))
                return FakeResponse()

        settings = _settings(ALERT_WEBHOOK_URL="https://hooks.example.test/alerts")
        with patch("services.alerts_service.httpx.AsyncClient", FakeClient):
            first = await alerts_service.dispatch_alert_webhook(alert, settings, now=1000.0)
            second = await alerts_service.dispatch_alert_webhook(alert, settings, now=1010.0)
            third = await alerts_service.dispatch_alert_webhook(alert, settings, now=2000.0)
        assert first["sent"] == 1
        assert second["sent"] == 0 and second["skipped"] == 1
        assert third["sent"] == 1
        assert len(calls) == 2
        assert calls[0][1]["alerts"][0]["id"] == "test-alert"

        alerts_service.reset_webhook_state()

        class FailingClient(FakeClient):
            async def post(self, url, json=None):
                raise RuntimeError("boom")

        with patch("services.alerts_service.httpx.AsyncClient", FailingClient):
            failed = await alerts_service.dispatch_alert_webhook(alert, settings, now=1000.0)
        assert failed["sent"] == 0
        assert failed["failed"] == 1

    @pytest.mark.asyncio
    async def test_no_webhook_configured_is_noop(self):
        result = await alerts_service.dispatch_alert_webhook(
            [{"id": "a"}], _settings()
        )
        assert result["configured"] is False
        assert result["sent"] == 0


class TestAlertsApi:
    def test_alerts_endpoint_evaluates_sources_and_returns_banner_data(self):
        async def fake_ipam(_client):
            return [{"pool": "p1", "utilization_pct": 92.0, "allocated": 92, "total": 100}]

        async def fake_peers(_client):
            return [{"name": "peer-1", "node": "n1", "session_state": "down"}]

        async def fake_nodes(_client):
            return [{"node": "n1", "bird_ready": True}]

        fake_threat_service = MagicMock()
        fake_threat_service.get_recent_events = AsyncMock(return_value=[])
        with patch("routers.alerts.calico_service.get_ipam_utilization", side_effect=fake_ipam), \
             patch("routers.alerts.calico_service.get_bgp_peers", side_effect=fake_peers), \
             patch("routers.alerts.calico_service.get_calico_nodes", side_effect=fake_nodes), \
             patch("routers.alerts.ThreatService", return_value=fake_threat_service), \
             patch("routers.alerts.alerts_service.dispatch_alert_webhook", new_callable=AsyncMock,
                   return_value={"configured": False, "sent": 0, "failed": 0, "skipped": 0}):
            resp = client.get("/api/alerts")
        assert resp.status_code == 200, resp.text[:200]
        body = resp.json()
        assert body["status"] == "success"
        data = body["data"]
        ids = {a["id"] for a in data["alerts"]}
        assert "ipam-utilization:p1" in ids
        assert "bgp-peer-down:peer-1" in ids
        assert data["counts"]["total"] == 2
        assert data["degraded"] == []

    def test_alerts_endpoint_uses_felix_fallback_when_needed(self):
        async def empty(_client):
            return []

        async def peers_without_state(_client):
            return [{"name": "global", "node": None, "session_state": None}]

        async def nodes(_client):
            return [{"node": "n1", "bird_ready": True}, {"node": "n2", "bird_ready": True}]

        fake_threat_service = MagicMock()
        fake_threat_service.get_recent_events = AsyncMock(return_value=[])
        with patch("routers.alerts.calico_service.get_ipam_utilization", side_effect=empty), \
             patch("routers.alerts.calico_service.get_bgp_peers", side_effect=peers_without_state), \
             patch("routers.alerts.calico_service.get_calico_nodes", side_effect=nodes), \
             patch("routers.alerts.ThreatService", return_value=fake_threat_service), \
             patch("routers.alerts.get_felix_metrics", new_callable=AsyncMock,
                   return_value={"bgp_sessions_active": 1}), \
             patch("routers.alerts.alerts_service.dispatch_alert_webhook", new_callable=AsyncMock,
                   return_value={"configured": False, "sent": 0, "failed": 0, "skipped": 0}):
            resp = client.get("/api/alerts")
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert any(a["id"] == "bgp-sessions-low" for a in data["alerts"])

    def test_alerts_endpoint_error_fallback_when_all_sources_fail(self, monkeypatch):
        monkeypatch.delenv("K8S_MODE", raising=False)
        boom = AsyncMock(side_effect=RuntimeError("down"))
        fake_threat_service = MagicMock()
        fake_threat_service.get_recent_events = AsyncMock(side_effect=RuntimeError("redis down"))
        with patch("routers.alerts.calico_service.get_ipam_utilization", boom), \
             patch("routers.alerts.calico_service.get_bgp_peers", boom), \
             patch("routers.alerts.calico_service.get_calico_nodes", boom), \
             patch("routers.alerts.ThreatService", return_value=fake_threat_service):
            resp = client.get("/api/alerts")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "error"
        assert body["data"]["alerts"] == []

    def test_alerts_endpoint_mock_mode_fallback(self, monkeypatch):
        monkeypatch.setenv("K8S_MODE", "mock")
        boom = AsyncMock(side_effect=RuntimeError("down"))
        fake_threat_service = MagicMock()
        fake_threat_service.get_recent_events = AsyncMock(side_effect=RuntimeError("redis down"))
        with patch("routers.alerts.calico_service.get_ipam_utilization", boom), \
             patch("routers.alerts.calico_service.get_bgp_peers", boom), \
             patch("routers.alerts.calico_service.get_calico_nodes", boom), \
             patch("routers.alerts.ThreatService", return_value=fake_threat_service):
            resp = client.get("/api/alerts")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "mock"
        # Demo BGP data includes a down peer.
        assert any(a["rule"] == "bgp_peer_down" for a in body["data"]["alerts"])


# ─── Stale IPAM blocks ───────────────────────────────────────────


class TestStaleIpamBlocksService:
    @staticmethod
    def _api_with_blocks(pools, blocks):
        custom_api = AsyncMock()

        async def list_side_effect(group=None, version=None, plural=None, **kwargs):
            if plural == "ippools":
                return {"items": pools}
            if plural == "ipamblocks":
                return {"items": blocks}
            raise AssertionError(f"unexpected plural {plural}")

        custom_api.list_cluster_custom_object = AsyncMock(side_effect=list_side_effect)
        custom_api.delete_cluster_custom_object = AsyncMock()
        return custom_api

    @pytest.mark.asyncio
    async def test_finds_blocks_without_allocations_or_pod_endpoints(self):
        pools = [{"metadata": {"name": "pool-a"}, "spec": {"cidr": "10.0.0.0/16"}}]
        blocks = [
            {"metadata": {"name": "empty-block"}, "spec": {"cidr": "10.0.2.0/24", "allocations": [None, None]}},
            {"metadata": {"name": "allocated-block"}, "spec": {"cidr": "10.0.1.0/24", "allocations": [1, None]}},
            {"metadata": {"name": "pod-endpoint-block"}, "spec": {"cidr": "10.0.3.0/24", "allocations": [None]}},
            {"metadata": {"name": "no-slots-block"}, "spec": {"cidr": "10.0.4.0/24", "allocations": []}},
        ]
        custom_api = self._api_with_blocks(pools, blocks)
        pods = [SimpleNamespace(pod_ip="10.0.3.5")]
        with patch("services.calico_service.k8s_client.CustomObjectsApi", return_value=custom_api), \
             patch("services.network_service.get_pods", new_callable=AsyncMock, return_value=pods):
            stale = await calico_service.get_stale_ipamblocks(AsyncMock())
        names = [b["name"] for b in stale]
        assert names == ["empty-block", "no-slots-block"]
        assert all(b["allocations"] == 0 for b in stale)
        assert all(b["pool"] == "pool-a" for b in stale)

    @pytest.mark.asyncio
    async def test_release_skips_non_stale_requested_blocks(self):
        pools = [{"metadata": {"name": "pool-a"}, "spec": {"cidr": "10.0.0.0/16"}}]
        blocks = [
            {"metadata": {"name": "stale-1"}, "spec": {"cidr": "10.0.2.0/24", "allocations": [None]}},
            {"metadata": {"name": "active-1"}, "spec": {"cidr": "10.0.1.0/24", "allocations": [1]}},
        ]
        custom_api = self._api_with_blocks(pools, blocks)
        with patch("services.calico_service.k8s_client.CustomObjectsApi", return_value=custom_api), \
             patch("services.network_service.get_pods", new_callable=AsyncMock, return_value=[]):
            result = await calico_service.release_stale_ipamblocks(
                AsyncMock(), names=["stale-1", "active-1"]
            )
        assert result["released"] == ["stale-1"]
        assert result["released_count"] == 1
        assert result["skipped"] == ["active-1"]
        custom_api.delete_cluster_custom_object.assert_awaited_once()
        kwargs = custom_api.delete_cluster_custom_object.await_args.kwargs
        assert kwargs["name"] == "stale-1"

    @pytest.mark.asyncio
    async def test_release_all_and_validation(self):
        pools = [{"metadata": {"name": "pool-a"}, "spec": {"cidr": "10.0.0.0/16"}}]
        blocks = [
            {"metadata": {"name": "stale-1"}, "spec": {"cidr": "10.0.2.0/24", "allocations": [None]}},
            {"metadata": {"name": "stale-2"}, "spec": {"cidr": "10.0.3.0/24", "allocations": []}},
        ]
        custom_api = self._api_with_blocks(pools, blocks)
        with patch("services.calico_service.k8s_client.CustomObjectsApi", return_value=custom_api), \
             patch("services.network_service.get_pods", new_callable=AsyncMock, return_value=[]):
            result = await calico_service.release_stale_ipamblocks(AsyncMock(), release_all=True)
            assert result["released"] == ["stale-1", "stale-2"]
            assert custom_api.delete_cluster_custom_object.await_count == 2
            with pytest.raises(ValueError):
                await calico_service.release_stale_ipamblocks(AsyncMock())


class TestStaleIpamBlocksApi:
    def test_list_stale_blocks_success(self):
        with patch(
            "services.calico_service.get_stale_ipamblocks",
            new_callable=AsyncMock,
            return_value=[{"name": "stale-1", "cidr": "10.0.2.0/24"}],
        ):
            resp = client.get("/api/cni/ipam/stale-blocks")
        assert resp.status_code == 200
        assert resp.json()["data"][0]["name"] == "stale-1"

    def test_list_stale_blocks_error_fallback(self, monkeypatch):
        monkeypatch.delenv("K8S_MODE", raising=False)
        with patch(
            "services.calico_service.get_stale_ipamblocks",
            new_callable=AsyncMock,
            side_effect=RuntimeError("no k8s"),
        ):
            resp = client.get("/api/cni/ipam/stale-blocks")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "error"
        assert body["data"] == []

    def test_release_requires_admin_and_is_audited(self):
        user_service.create_user("bob", "pw-bob-123", "viewer")
        viewer_token = _login("bob", "pw-bob-123").json()["token"]
        payload = {"names": ["stale-1"]}

        # Anonymous / viewer rejected and audited as denied.
        with patch("routers.config.log_audit", new_callable=AsyncMock) as audit, \
             patch("config.get_settings", return_value=_settings()):
            anon = client.post("/api/cni/ipam/stale-blocks/release", json=payload)
            viewer = client.post(
                "/api/cni/ipam/stale-blocks/release",
                json=payload,
                headers={"X-Super-User-Token": viewer_token},
            )
        assert anon.status_code == 401
        assert viewer.status_code == 403
        assert any(call.kwargs.get("success") is False for call in audit.call_args_list)

        # Admin release succeeds, calls the service, and is audited.
        with patch("config.get_settings", return_value=_settings()), \
             patch(
                 "services.calico_service.release_stale_ipamblocks",
                 new_callable=AsyncMock,
                 return_value={
                     "released": ["stale-1"],
                     "released_count": 1,
                     "skipped": [],
                     "skipped_count": 0,
                     "errors": [],
                     "stale_count": 1,
                 },
             ) as release_mock, \
             patch("routers.config.log_audit", new_callable=AsyncMock) as audit:
            ok = client.post(
                "/api/cni/ipam/stale-blocks/release",
                json=payload,
                headers={"X-Super-User-Token": _super_token()},
            )
        assert ok.status_code == 200, ok.text[:200]
        assert ok.json()["data"]["released"] == ["stale-1"]
        release_mock.assert_awaited_once()
        assert any(
            call.kwargs.get("success") is True
            and "release stale ipamblocks" in call.args[1]
            for call in audit.call_args_list
        )

    def test_release_rejects_empty_selection(self):
        with patch("config.get_settings", return_value=_settings()):
            resp = client.post(
                "/api/cni/ipam/stale-blocks/release",
                json={"names": [], "all": False},
                headers={"X-Super-User-Token": _super_token()},
            )
        assert resp.status_code == 400
