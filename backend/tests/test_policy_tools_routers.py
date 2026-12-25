"""Router tests for the policy simulator, policy baseline/drift, and findings."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient
from kubernetes_asyncio.client.exceptions import ApiException

from config import Settings
from dependencies import get_k8s_client
from main import app
from models.mock_data import MOCK_CNI_POLICY_DETAILS
from services import auth_service

app.dependency_overrides[get_k8s_client] = lambda: AsyncMock()
client = TestClient(app)

_PASSWORD = "test-pw"
_PATCH_PODS = "services.network_service.get_pods"
_PATCH_POLICIES = "routers.cni.calico_service.get_cni_policies_detailed"
_PATCH_NS = "services.network_service.get_namespace_labels"


def _settings() -> Settings:
    return Settings(API_KEY="test-key", SUPER_USER_PASSWORD=_PASSWORD)


def _headers() -> dict:
    return {"X-Super-User-Token": auth_service.create_token(_PASSWORD)}


def _pods():
    return [
        SimpleNamespace(
            name="api-1", namespace="production", labels={"app": "api-server"},
            node_name="worker-1", pod_ip="10.244.1.10", phase="Running",
        ),
        SimpleNamespace(
            name="web-1", namespace="production", labels={"app": "web"},
            node_name="worker-1", pod_ip="10.244.1.11", phase="Running",
        ),
    ]


def _policies():
    return [{
        "name": "allow-api", "namespace": "production", "type": "NetworkPolicy",
        "policy_type": ["Ingress"], "selector": "app == 'api-server'",
        "ingress": [], "egress": [],
    }]


def _draft(**overrides):
    base = {
        "name": "default-deny",
        "type": "GlobalNetworkPolicy",
        "namespace": None,
        "selector": "",
        "policy_type": ["Ingress", "Egress"],
        "ingress": [],
        "egress": [],
    }
    base.update(overrides)
    return base


@pytest.fixture(autouse=True)
def _configured(tmp_path, monkeypatch):
    monkeypatch.setattr("config.get_settings", lambda: _settings())
    monkeypatch.setenv("POLICY_BASELINE_FILE", str(tmp_path / "baseline.json"))
    monkeypatch.setenv("FINDINGS_ACK_FILE", str(tmp_path / "finding_acks.json"))
    monkeypatch.delenv("K8S_MODE", raising=False)
    with patch("services.audit_service._redis", return_value=AsyncMock()):
        yield


class TestPolicySimulateEndpoint:
    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_requires_admin(self, mock_pods, mock_policies, mock_ns):
        resp = client.post("/api/cni/policies/simulate", json=_draft())
        assert resp.status_code == 401

    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_simulate_success(self, mock_pods, mock_policies, mock_ns):
        mock_ns.return_value = {}
        mock_pods.return_value = _pods()
        mock_policies.return_value = _policies()
        with patch("services.audit_service._redis", return_value=AsyncMock()):
            resp = client.post("/api/cni/policies/simulate", json=_draft(), headers=_headers())
        assert resp.status_code == 200, resp.text[:300]
        body = resp.json()
        assert body["status"] == "success"
        data = body["data"]
        assert data["replaces_existing"] is False
        assert data["selected_count"] == 2
        assert [p["pod_name"] for p in data["newly_covered"]] == ["web-1"]
        assert data["exposed_before"] == 1
        assert data["exposed_after"] == 0

    def test_unsupported_selector_returns_400(self):
        resp = client.post(
            "/api/cni/policies/simulate",
            json=_draft(selector="app in {bad"),
            headers=_headers(),
        )
        assert resp.status_code == 400
        assert "selector" in resp.json()["detail"].lower()

    def test_namespaced_policy_without_namespace_returns_400(self):
        resp = client.post(
            "/api/cni/policies/simulate",
            json=_draft(type="NetworkPolicy", namespace=None),
            headers=_headers(),
        )
        assert resp.status_code == 400

    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_error_fallback(self, mock_pods, mock_policies, mock_ns):
        mock_pods.side_effect = RuntimeError("no cluster")
        resp = client.post("/api/cni/policies/simulate", json=_draft(), headers=_headers())
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "error"
        assert body["data"] is None
        assert "no cluster" not in body.get("error", "")

    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_mock_mode_uses_demo_data(self, mock_pods, mock_policies, mock_ns, monkeypatch):
        monkeypatch.setenv("K8S_MODE", "mock")
        mock_pods.side_effect = RuntimeError("no cluster")
        resp = client.post(
            "/api/cni/policies/simulate",
            json=_draft(
                name="allow-frontend-ingress", type="NetworkPolicy", namespace="production",
                selector="app == 'frontend'", policy_type=["Ingress"],
            ),
            headers=_headers(),
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "mock"
        data = body["data"]
        assert data["selected_count"] > 0
        assert data["replaces_existing"] is True
        assert "diff" in data
        mock_pods.assert_not_called()


class TestPolicyApplyEndpoint:
    @patch("services.config_service.apply_calico_policy", new_callable=AsyncMock)
    def test_apply_success_is_audited(self, mock_apply):
        with patch("routers.config.log_audit", new_callable=AsyncMock) as mock_audit:
            resp = client.post(
                "/api/cni/policies/apply",
                json=_draft(selector="app == 'web'"),
                headers=_headers(),
            )
        assert resp.status_code == 200, resp.text[:300]
        body = resp.json()
        assert body["status"] == "success"
        assert body["data"]["applied"] is True
        assert body["data"]["name"] == "default-deny"
        applied_policy = mock_apply.call_args[0][1]
        assert applied_policy["selector"] == "app == 'web'"
        assert applied_policy["policy_type"] == ["Ingress", "Egress"]
        assert any(
            "apply policy" in c.args[1] and c.args[2] == "default-deny" and c.kwargs.get("success") is True
            for c in mock_audit.call_args_list
        )

    def test_apply_requires_token_and_audits_failure(self):
        with patch("routers.config.log_audit", new_callable=AsyncMock) as mock_audit:
            resp = client.post("/api/cni/policies/apply", json=_draft())
        assert resp.status_code == 401
        assert any(c.kwargs.get("success") is False for c in mock_audit.call_args_list)

    @patch("services.config_service.apply_calico_policy", new_callable=AsyncMock)
    def test_apply_k8s_error_maps_status(self, mock_apply):
        exc = ApiException(status=403, reason="Forbidden")
        exc.body = json.dumps({"message": "networkpolicies is forbidden"})
        mock_apply.side_effect = exc
        with patch("routers.config.log_audit", new_callable=AsyncMock) as mock_audit:
            resp = client.post("/api/cni/policies/apply", json=_draft(), headers=_headers())
        assert resp.status_code == 403
        assert "RBAC" in resp.json()["detail"]
        assert any(c.kwargs.get("success") is False for c in mock_audit.call_args_list)

    def test_apply_without_password_fails_closed_503(self, monkeypatch):
        monkeypatch.setattr("config.get_settings", lambda: Settings(API_KEY="test-key"))
        with patch("routers.config.log_audit", new_callable=AsyncMock):
            resp = client.post("/api/cni/policies/apply", json=_draft(), headers=_headers())
        assert resp.status_code == 503


class TestPolicyDraftEndpoint:
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_returns_existing_policy(self, mock_policies):
        mock_policies.return_value = _policies()
        resp = client.get(
            "/api/cni/policies/draft",
            params={"name": "allow-api", "type": "NetworkPolicy", "namespace": "production"},
            headers=_headers(),
        )
        assert resp.status_code == 200, resp.text[:300]
        data = resp.json()["data"]
        assert data["name"] == "allow-api"
        assert data["selector"] == "app == 'api-server'"

    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_unknown_policy_returns_404(self, mock_policies):
        mock_policies.return_value = _policies()
        resp = client.get(
            "/api/cni/policies/draft",
            params={"name": "nope", "type": "GlobalNetworkPolicy"},
            headers=_headers(),
        )
        assert resp.status_code == 404

    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_mock_mode_returns_demo_policy(self, mock_policies, monkeypatch):
        monkeypatch.setenv("K8S_MODE", "mock")
        resp = client.get(
            "/api/cni/policies/draft",
            params={
                "name": "allow-frontend-ingress",
                "type": "NetworkPolicy",
                "namespace": "production",
            },
            headers=_headers(),
        )
        assert resp.status_code == 200, resp.text[:300]
        data = resp.json()["data"]
        assert data["name"] == "allow-frontend-ingress"
        assert data["selector"] == "app == 'frontend'"
        assert data["ingress"][0]["action"] == "Allow"
        mock_policies.assert_not_called()

    def test_requires_admin(self):
        resp = client.get(
            "/api/cni/policies/draft",
            params={"name": "allow-api", "type": "GlobalNetworkPolicy"},
        )
        assert resp.status_code == 401


class TestPolicyBaselineAndDrift:
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_save_drift_and_delete(self, mock_policies):
        mock_policies.return_value = _policies()

        rt = client.get("/api/cni/policies/drift")
        assert rt.status_code == 200
        assert rt.json()["data"]["has_baseline"] is False

        with patch("routers.config.log_audit", new_callable=AsyncMock) as mock_audit:
            saved = client.post("/api/cni/policies/baseline", headers=_headers())
        assert saved.status_code == 200, saved.text[:300]
        meta = saved.json()["data"]
        assert meta["policy_count"] == 1
        assert meta["saved_by"] == "super-user"
        assert any(
            "save policy baseline" in c.args[1] and c.kwargs.get("success") is True
            for c in mock_audit.call_args_list
        )

        # Change one policy and add another.
        current = _policies()
        current[0]["selector"] = "app == 'web'"
        current.append({
            "name": "deny-all", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Ingress"], "selector": "all()", "ingress": [], "egress": [],
        })
        mock_policies.return_value = current
        drift_resp = client.get("/api/cni/policies/drift")
        assert drift_resp.status_code == 200
        body = drift_resp.json()
        assert body["status"] == "success"
        data = body["data"]
        assert data["has_baseline"] is True
        assert data["baseline"]["saved_by"] == "super-user"
        assert data["drift"]["summary"]["added"] == 1
        assert data["drift"]["summary"]["changed"] == 1
        assert data["drift"]["changed"][0]["changes"][0]["field"] == "selector"

        with patch("routers.config.log_audit", new_callable=AsyncMock) as mock_audit:
            deleted = client.delete("/api/cni/policies/baseline", headers=_headers())
        assert deleted.status_code == 200
        assert deleted.json()["data"]["deleted"] is True
        assert any(
            "delete policy baseline" in c.args[1] and c.kwargs.get("success") is True
            for c in mock_audit.call_args_list
        )
        assert client.get("/api/cni/policies/drift").json()["data"]["has_baseline"] is False

    def test_save_requires_admin(self):
        assert client.post("/api/cni/policies/baseline").status_code == 401
        assert client.delete("/api/cni/policies/baseline").status_code == 401

    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_mock_mode_baseline_uses_demo_policies(self, mock_policies, monkeypatch):
        monkeypatch.setenv("K8S_MODE", "mock")
        with patch("routers.config.log_audit", new_callable=AsyncMock):
            saved = client.post("/api/cni/policies/baseline", headers=_headers())
        assert saved.status_code == 200, saved.text[:300]
        meta = saved.json()["data"]
        assert meta["policy_count"] == len(MOCK_CNI_POLICY_DETAILS)
        mock_policies.assert_not_called()

        drift = client.get("/api/cni/policies/drift")
        assert drift.status_code == 200
        data = drift.json()["data"]
        assert data["has_baseline"] is True
        assert data["baseline"]["policy_count"] == len(MOCK_CNI_POLICY_DETAILS)
        assert data["drift"]["summary"]["has_changes"] is False
        mock_policies.assert_not_called()

    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_drift_error_envelope_when_cluster_unreachable(self, mock_policies):
        mock_policies.return_value = _policies()
        with patch("routers.config.log_audit", new_callable=AsyncMock):
            client.post("/api/cni/policies/baseline", headers=_headers())
        mock_policies.side_effect = RuntimeError("no cluster")
        resp = client.get("/api/cni/policies/drift")
        assert resp.status_code == 200
        assert resp.json()["status"] == "error"
        assert resp.json()["data"] is None


class TestFindingsEndpoint:
    _PATCH_BGP = "services.calico_service.get_bgp_peers"
    _PATCH_IPAM = "services.calico_service.get_ipam_utilization"
    _PATCH_PRIV = "services.security_service.get_privileged_pods"

    @patch(_PATCH_PRIV, new_callable=AsyncMock)
    @patch(_PATCH_IPAM, new_callable=AsyncMock)
    @patch(_PATCH_BGP, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_success_combines_all_sources(self, mock_pods, mock_policies, mock_bgp, mock_ipam, mock_priv):
        mock_pods.return_value = _pods()
        mock_policies.return_value = _policies()
        mock_bgp.return_value = [{"name": "peer-1", "node": "w1", "peer_ip": "10.0.0.2", "session_state": "down"}]
        mock_ipam.return_value = [{"pool": "pool-a", "blocks": 1, "allocated": 92, "total": 100, "utilization_pct": 92.0}]
        mock_priv.return_value = [{
            "name": "agent-1", "namespace": "kube-system", "container": "agent",
            "image": "agent:1", "privileged": True, "run_as_user": None,
        }]
        resp = client.get("/api/findings")
        assert resp.status_code == 200, resp.text[:300]
        body = resp.json()
        assert body["status"] == "success"
        data = body["data"]
        cats = {f["category"] for f in data["findings"]}
        assert "exposed-pod" in cats
        assert "no-default-deny" in cats
        assert "bgp-down" in cats
        assert "ipam-high" in cats
        assert "privileged-pod" in cats
        assert data["summary"]["total"] == len(data["findings"])

    @patch(_PATCH_PRIV, new_callable=AsyncMock)
    @patch(_PATCH_IPAM, new_callable=AsyncMock)
    @patch(_PATCH_BGP, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_partial_source_failure_adds_warning(self, mock_pods, mock_policies, mock_bgp, mock_ipam, mock_priv):
        mock_pods.return_value = _pods()
        mock_policies.return_value = _policies()
        mock_bgp.side_effect = RuntimeError("bgp unavailable")
        mock_ipam.return_value = []
        mock_priv.return_value = []
        resp = client.get("/api/findings")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "success"
        assert any("BGP" in w for w in body["data"]["warnings"])

    @patch(_PATCH_PRIV, new_callable=AsyncMock)
    @patch(_PATCH_IPAM, new_callable=AsyncMock)
    @patch(_PATCH_BGP, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_error_fallback_without_mock_mode(self, mock_pods, mock_policies, mock_bgp, mock_ipam, mock_priv):
        mock_pods.side_effect = RuntimeError("no cluster")
        resp = client.get("/api/findings")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "error"
        assert body["data"] is None

    @patch(_PATCH_PRIV, new_callable=AsyncMock)
    @patch(_PATCH_IPAM, new_callable=AsyncMock)
    @patch(_PATCH_BGP, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_mock_mode_returns_demo_findings(self, mock_pods, mock_policies, mock_bgp, mock_ipam, mock_priv, monkeypatch):
        monkeypatch.setenv("K8S_MODE", "mock")
        mock_pods.side_effect = RuntimeError("no cluster")
        resp = client.get("/api/findings")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "mock"
        assert body["data"]["summary"]["total"] > 0
        cats = {f["category"] for f in body["data"]["findings"]}
        assert "exposed-pod" in cats
        assert "bgp-down" in cats


class TestPolicyRemovalSimulation:
    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_simulate_removal_success(self, mock_pods, mock_policies, mock_ns):
        mock_ns.return_value = {}
        mock_pods.return_value = _pods()
        mock_policies.return_value = _policies()
        with patch("services.audit_service._redis", return_value=AsyncMock()):
            resp = client.post(
                "/api/cni/policies/simulate-removal",
                json={"name": "allow-api", "type": "NetworkPolicy", "namespace": "production"},
                headers=_headers(),
            )
        assert resp.status_code == 200, resp.text[:300]
        data = resp.json()["data"]
        assert data["removed"] is True
        assert data["newly_exposed_count"] == 1
        assert [p["pod_name"] for p in data["newly_exposed"]] == ["api-1"]
        assert data["exposed_after"] == 2

    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_mock_mode_uses_demo_data(self, mock_pods, mock_policies, mock_ns, monkeypatch):
        monkeypatch.setenv("K8S_MODE", "mock")
        mock_ns.return_value = {}
        mock_pods.side_effect = RuntimeError("no cluster")
        with patch("services.audit_service._redis", return_value=AsyncMock()):
            resp = client.post(
                "/api/cni/policies/simulate-removal",
                json={
                    "name": "allow-frontend-ingress",
                    "type": "NetworkPolicy",
                    "namespace": "production",
                },
                headers=_headers(),
            )
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "mock"
        assert body["data"]["removed"] is True
        assert body["data"]["policy"]["name"] == "allow-frontend-ingress"
        mock_pods.assert_not_called()

    def test_requires_admin(self):
        resp = client.post(
            "/api/cni/policies/simulate-removal",
            json={"name": "allow-api", "type": "NetworkPolicy", "namespace": "production"},
        )
        assert resp.status_code == 401

    def test_namespace_required_for_networkpolicy(self):
        resp = client.post(
            "/api/cni/policies/simulate-removal",
            json={"name": "allow-api", "type": "NetworkPolicy"},
            headers=_headers(),
        )
        assert resp.status_code == 400
        assert "namespace is required" in resp.json()["detail"]


class TestBaselineHistoryEndpoint:
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    def test_compare_with_older_baseline(self, mock_policies):
        mock_policies.return_value = _policies()
        with patch("routers.config.log_audit", new_callable=AsyncMock):
            first = client.post("/api/cni/policies/baseline", headers=_headers()).json()["data"]

        changed = _policies()
        changed[0]["selector"] = "app == 'web'"
        mock_policies.return_value = changed
        with patch("routers.config.log_audit", new_callable=AsyncMock):
            second = client.post("/api/cni/policies/baseline", headers=_headers()).json()["data"]
        assert second["saved_at"] != first["saved_at"]

        # Current matches the first baseline, not the second.
        mock_policies.return_value = _policies()
        latest = client.get("/api/cni/policies/drift").json()["data"]
        assert latest["drift"]["summary"]["changed"] == 1
        assert [h["saved_at"] for h in latest["history"]] == [second["saved_at"], first["saved_at"]]

        older = client.get(
            "/api/cni/policies/drift", params={"baseline_at": first["saved_at"]}
        ).json()["data"]
        assert older["baseline"]["saved_at"] == first["saved_at"]
        assert older["drift"]["summary"]["has_changes"] is False

        missing = client.get("/api/cni/policies/drift", params={"baseline_at": "missing"})
        assert missing.status_code == 404


class TestFindingAcksEndpoint:
    _PATCH_BGP = "services.calico_service.get_bgp_peers"
    _PATCH_IPAM = "services.calico_service.get_ipam_utilization"
    _PATCH_PRIV = "services.security_service.get_privileged_pods"
    _FINDING_ID = "exposed-pod:production/web-1"

    @patch(_PATCH_NS, new_callable=AsyncMock)
    @patch(_PATCH_PRIV, new_callable=AsyncMock)
    @patch(_PATCH_IPAM, new_callable=AsyncMock)
    @patch(_PATCH_BGP, new_callable=AsyncMock)
    @patch(_PATCH_POLICIES, new_callable=AsyncMock)
    @patch(_PATCH_PODS, new_callable=AsyncMock)
    def test_dismiss_and_restore_finding(
        self, mock_pods, mock_policies, mock_bgp, mock_ipam, mock_priv, mock_ns
    ):
        mock_pods.return_value = _pods()
        mock_policies.return_value = _policies()
        mock_bgp.return_value = []
        mock_ipam.return_value = []
        mock_priv.return_value = []
        mock_ns.return_value = {}

        with patch("routers.config.log_audit", new_callable=AsyncMock):
            ack = client.post(
                "/api/findings/ack",
                json={"id": self._FINDING_ID, "acknowledged": True},
                headers=_headers(),
            )
        assert ack.status_code == 200, ack.text[:300]
        assert ack.json()["data"]["acknowledged"] is True

        data = client.get("/api/findings").json()["data"]
        finding = next(f for f in data["findings"] if f["id"] == self._FINDING_ID)
        assert finding["acknowledged"] is True
        assert finding["acknowledged_by"] == "super-user"
        assert data["summary"]["acknowledged"] == 1

        with patch("routers.config.log_audit", new_callable=AsyncMock):
            restored = client.post(
                "/api/findings/ack",
                json={"id": self._FINDING_ID, "acknowledged": False},
                headers=_headers(),
            )
        assert restored.status_code == 200
        assert restored.json()["data"]["acknowledged"] is False
        data = client.get("/api/findings").json()["data"]
        finding = next(f for f in data["findings"] if f["id"] == self._FINDING_ID)
        assert finding["acknowledged"] is False
        assert data["summary"]["acknowledged"] == 0

    def test_requires_admin(self):
        resp = client.post("/api/findings/ack", json={"id": "x", "acknowledged": True})
        assert resp.status_code == 401

    def test_invalid_ack_store_entry_raises_store_error(self, tmp_path, monkeypatch):
        from services import finding_ack_service

        path = tmp_path / "finding_acks.json"
        path.write_text(json.dumps({"acks": {"finding-id": True}}), encoding="utf-8")
        monkeypatch.setenv("FINDINGS_ACK_FILE", str(path))
        with pytest.raises(finding_ack_service.AckStoreError):
            finding_ack_service.load_acks()


class TestApplyCalicoPolicyDryRun:
    def _normalized(self, ptype="GlobalNetworkPolicy"):
        from services.policy_simulator import normalize_policy

        return normalize_policy(_draft(name="new-policy", type=ptype, namespace=None if ptype == "GlobalNetworkPolicy" else "production"))

    def test_create_runs_dry_run_before_write(self):
        from services.config_service import apply_calico_policy

        custom_api = AsyncMock()
        custom_api.get_cluster_custom_object.side_effect = ApiException(status=404)
        with patch("services.config_service.k8s_client.CustomObjectsApi", return_value=custom_api):
            asyncio.run(apply_calico_policy(AsyncMock(), self._normalized()))
        assert custom_api.create_cluster_custom_object.call_count == 2
        first, second = custom_api.create_cluster_custom_object.call_args_list
        assert first.kwargs.get("dry_run") == "All"
        assert "dry_run" not in second.kwargs

    def test_replace_runs_dry_run_with_resource_version(self):
        from services.config_service import apply_calico_policy

        custom_api = AsyncMock()
        custom_api.get_cluster_custom_object.return_value = {"metadata": {"resourceVersion": "7"}}
        with patch("services.config_service.k8s_client.CustomObjectsApi", return_value=custom_api):
            asyncio.run(apply_calico_policy(AsyncMock(), self._normalized()))
        assert custom_api.replace_cluster_custom_object.call_count == 2
        first, second = custom_api.replace_cluster_custom_object.call_args_list
        assert first.kwargs.get("dry_run") == "All"
        assert "dry_run" not in second.kwargs
        assert first.kwargs["body"]["metadata"]["resourceVersion"] == "7"
        assert second.kwargs["body"]["metadata"]["resourceVersion"] == "7"

    def test_dry_run_failure_stops_before_write(self):
        from services.config_service import apply_calico_policy

        custom_api = AsyncMock()
        custom_api.get_cluster_custom_object.side_effect = ApiException(status=404)
        custom_api.create_cluster_custom_object.side_effect = ApiException(status=422, reason="Unprocessable Entity")
        with patch("services.config_service.k8s_client.CustomObjectsApi", return_value=custom_api):
            with pytest.raises(ApiException):
                asyncio.run(apply_calico_policy(AsyncMock(), self._normalized()))
        assert custom_api.create_cluster_custom_object.call_count == 1
        assert custom_api.create_cluster_custom_object.call_args.kwargs.get("dry_run") == "All"
