"""Tests for the exposure findings engine (services/findings_service.py)."""

from datetime import datetime, timezone

from services.findings_service import compute_findings


def pod(name, namespace="production", labels=None):
    return {"name": name, "namespace": namespace, "labels": labels or {}}


def gnp(name="default-deny", **overrides):
    base = {
        "name": name,
        "namespace": None,
        "type": "GlobalNetworkPolicy",
        "selector": "all()",
        "policy_type": ["Ingress"],
        "ingress": [],
        "egress": [],
    }
    base.update(overrides)
    return base


def np(name="np", namespace="production", **overrides):
    base = {
        "name": name,
        "namespace": namespace,
        "type": "NetworkPolicy",
        "selector": "all()",
        "policy_type": ["Ingress"],
        "ingress": [],
        "egress": [],
    }
    base.update(overrides)
    return base


def by_category(report, category):
    return [f for f in report["findings"] if f["category"] == category]


class TestExposedPods:
    def test_exposed_pod_produces_high_finding(self):
        pods = [
            pod("api-1", labels={"app": "api"}),
            pod("lonely-1", labels={"app": "lonely"}),
        ]
        policies = [gnp(selector="app == 'api'")]
        report = compute_findings(pods, policies)
        exposed = by_category(report, "exposed-pod")
        assert len(exposed) == 1
        finding = exposed[0]
        assert finding["severity"] == "high"
        assert finding["target"] == "production/lonely-1"
        assert finding["namespace"] == "production"
        assert "not selected by any policy" in finding["title"]

    def test_pod_selected_by_namespaced_policy_is_not_exposed(self):
        pods = [pod("api-1", labels={"app": "api"})]
        policies = [np(selector="app == 'api'", namespace="production")]
        report = compute_findings(pods, policies)
        assert by_category(report, "exposed-pod") == []

    def test_exposed_pod_check_honors_grouped_global_policy(self):
        pods = [pod("web-1", namespace="dev", labels={"app": "web"})]
        policies = [gnp(selector="all()", namespace_selector="projectcalico.org/name == 'prod'")]
        report = compute_findings(pods, policies)
        assert len(by_category(report, "exposed-pod")) == 1


class TestDefaultDeny:
    def test_namespace_without_default_deny_is_flagged(self):
        pods = [pod("web-1", namespace="dev", labels={"app": "web"})]
        # A policy that allows traffic is not a default-deny.
        policies = [np(name="allow-web", namespace="dev", selector="app == 'web'",
                       ingress=[{"action": "Allow"}])]
        report = compute_findings(pods, policies)
        missing = by_category(report, "no-default-deny")
        assert [f["namespace"] for f in missing] == ["dev"]
        assert missing[0]["severity"] == "medium"

    def test_global_default_deny_covers_all_namespaces(self):
        pods = [pod("web-1", namespace="dev"), pod("api-1", namespace="prod")]
        report = compute_findings(pods, [gnp()])
        assert by_category(report, "no-default-deny") == []

    def test_global_policy_with_deny_rule_is_default_deny(self):
        pods = [pod("web-1", namespace="dev")]
        policies = [gnp(ingress=[{"action": "Deny"}])]
        report = compute_findings(pods, policies)
        assert by_category(report, "no-default-deny") == []

    def test_global_policy_with_allow_rule_is_not_default_deny(self):
        pods = [pod("web-1", namespace="dev")]
        policies = [gnp(ingress=[{"action": "Allow"}])]
        report = compute_findings(pods, policies)
        assert len(by_category(report, "no-default-deny")) == 1

    def test_egress_only_global_policy_is_not_ingress_default_deny(self):
        pods = [pod("web-1", namespace="dev")]
        policies = [gnp(policy_type=["Egress"])]
        report = compute_findings(pods, policies)
        assert len(by_category(report, "no-default-deny")) == 1

    def test_namespaced_default_deny_only_covers_its_namespace(self):
        pods = [pod("web-1", namespace="dev"), pod("api-1", namespace="prod")]
        policies = [np(namespace="dev")]
        report = compute_findings(pods, policies)
        assert [f["namespace"] for f in by_category(report, "no-default-deny")] == ["prod"]

    def test_global_policy_with_narrow_selector_is_not_default_deny(self):
        pods = [pod("web-1", namespace="dev", labels={"app": "web"})]
        policies = [gnp(selector="app == 'web'")]
        report = compute_findings(pods, policies)
        assert len(by_category(report, "no-default-deny")) == 1

    def test_grouped_global_default_deny_only_covers_matching_namespace(self):
        pods = [pod("web-1", namespace="dev"), pod("api-1", namespace="prod")]
        policies = [gnp(namespace_selector="projectcalico.org/name == 'dev'")]
        report = compute_findings(pods, policies)
        assert [f["namespace"] for f in by_category(report, "no-default-deny")] == ["prod"]

    def test_grouped_global_default_deny_uses_namespace_labels(self):
        pods = [pod("web-1", namespace="dev"), pod("api-1", namespace="prod")]
        policies = [gnp(namespace_selector="team == 'platform'")]
        report = compute_findings(
            pods, policies,
            namespace_labels={"dev": {"team": "platform"}, "prod": {"team": "apps"}},
        )
        assert [f["namespace"] for f in by_category(report, "no-default-deny")] == ["prod"]


class TestBgpPeers:
    def test_down_peer_is_high_finding(self):
        report = compute_findings([], [], bgp_peers=[{
            "name": "peer-1", "node": "worker-2", "peer_ip": "10.0.0.3", "session_state": "down",
        }])
        down = by_category(report, "bgp-down")
        assert len(down) == 1
        assert down[0]["severity"] == "high"
        assert down[0]["target"] == "peer-1"
        assert "worker-2" in down[0]["detail"]

    def test_up_and_established_peers_are_ignored(self):
        peers = [
            {"name": "a", "session_state": "up"},
            {"name": "b", "session_state": "Established"},
        ]
        report = compute_findings([], [], bgp_peers=peers)
        assert by_category(report, "bgp-down") == []
        assert report["warnings"] == []

    def test_unknown_state_adds_warning(self):
        peers = [{"name": "a", "session_state": None}, {"name": "b", "session_state": ""}]
        report = compute_findings([], [], bgp_peers=peers)
        assert by_category(report, "bgp-down") == []
        assert any("session state" in w for w in report["warnings"])


class TestIpamThreshold:
    def test_pool_above_threshold_is_flagged(self):
        blocks = [
            {"pool": "default", "blocks": 3, "allocated": 205, "total": 256, "utilization_pct": 80.1},
            {"pool": "full", "blocks": 3, "allocated": 250, "total": 256, "utilization_pct": 97.7},
            {"pool": "ok", "blocks": 1, "allocated": 20, "total": 256, "utilization_pct": 7.8},
        ]
        report = compute_findings([], [], ipam_blocks=blocks)
        flagged = {f["target"]: f for f in by_category(report, "ipam-high")}
        assert set(flagged) == {"default", "full"}
        assert flagged["default"]["severity"] == "medium"
        assert flagged["full"]["severity"] == "high"
        assert report["ipam_threshold_pct"] == 80.0

    def test_threshold_is_configurable(self):
        blocks = [{"pool": "p", "blocks": 1, "allocated": 60, "total": 100, "utilization_pct": 60.0}]
        assert by_category(compute_findings([], [], ipam_blocks=blocks), "ipam-high") == []
        report = compute_findings([], [], ipam_blocks=blocks, ipam_threshold=50.0)
        assert len(by_category(report, "ipam-high")) == 1


class TestPrivilegedPods:
    def test_privileged_and_root_containers_flagged(self):
        privileged = [
            {"name": "agent-1", "namespace": "kube-system", "container": "agent",
             "image": "agent:1", "privileged": True, "run_as_user": None},
            {"name": "root-1", "namespace": "default", "container": "app",
             "image": "app:1", "privileged": False, "run_as_user": 0},
            {"name": "safe-1", "namespace": "default", "container": "app",
             "image": "app:1", "privileged": False, "run_as_user": 1000},
        ]
        report = compute_findings([], [], privileged_pods=privileged)
        found = by_category(report, "privileged-pod")
        assert len(found) == 2
        severity = {f["target"]: f["severity"] for f in found}
        assert severity == {"kube-system/agent-1": "high", "default/root-1": "medium"}


class TestReportShape:
    def test_sorted_by_severity_and_summary_counts(self):
        pods = [pod("exposed-1", namespace="dev")]
        bgp = [{"name": "peer", "session_state": "down"}]
        ipam = [{"pool": "pool", "blocks": 1, "allocated": 85, "total": 100, "utilization_pct": 85.0}]
        report = compute_findings(
            pods, [], bgp_peers=bgp, ipam_blocks=ipam,
            now=datetime(2026, 1, 1, tzinfo=timezone.utc),
        )
        severities = [f["severity"] for f in report["findings"]]
        order = {"critical": 0, "high": 1, "medium": 2, "low": 3}
        assert severities == sorted(severities, key=lambda s: order[s])
        # High findings come before medium ones.
        assert severities[0] == "high" and severities[-1] == "medium"
        assert report["summary"]["total"] == len(report["findings"])
        assert report["summary"]["high"] == 2
        assert report["summary"]["medium"] == 2
        assert report["by_category"]["exposed-pod"] == 1
        assert report["by_category"]["bgp-down"] == 1
        assert report["generated_at"] == "2026-01-01T00:00:00+00:00"

    def test_empty_inputs(self):
        report = compute_findings([], [])
        assert report["findings"] == []
        assert report["summary"]["total"] == 0
