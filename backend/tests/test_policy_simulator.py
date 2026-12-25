"""Tests for the policy what-if simulator (services/policy_simulator.py)."""

from services.policy_simulator import (
    normalize_policy,
    policy_identity,
    simulate_policy_change,
    simulate_policy_removal,
    validate_policy_draft,
)


def make_pods():
    return [
        {"name": "api-1", "namespace": "production", "labels": {"app": "api-server"}},
        {"name": "web-1", "namespace": "production", "labels": {"app": "web"}},
        {"name": "db-1", "namespace": "production", "labels": {"app": "db"}},
    ]


def make_policies():
    return [{
        "name": "allow-api",
        "namespace": "production",
        "type": "NetworkPolicy",
        "policy_type": ["Ingress"],
        "selector": "app == 'api-server'",
        "ingress": [],
        "egress": [],
    }]


def draft(**overrides):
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


class TestValidation:
    def test_valid_global_and_namespaced_drafts(self):
        assert validate_policy_draft(draft()) == []
        assert validate_policy_draft(draft(
            name="allow-web", type="NetworkPolicy", namespace="production",
            selector="app == 'web'", policy_type=["Ingress"],
            ingress=[{"action": "Allow", "protocol": "TCP",
                      "source": {"selector": "app == 'api-server'"},
                      "destination": {"ports": [80]}}],
        )) == []

    def test_namespaced_policy_requires_namespace(self):
        errors = validate_policy_draft(draft(type="NetworkPolicy", namespace=None))
        assert any("namespace is required" in e for e in errors)

    def test_global_policy_rejects_namespace(self):
        errors = validate_policy_draft(draft(type="GlobalNetworkPolicy", namespace="production"))
        assert any("namespace must be empty" in e for e in errors)

    def test_unsupported_selector_rejected(self):
        errors = validate_policy_draft(draft(selector="app in {bad syntax"))
        assert any("Unsupported selector syntax" in e for e in errors)

    def test_unsupported_rule_selector_rejected(self):
        errors = validate_policy_draft(draft(
            ingress=[{"action": "Allow", "source": {"selector": "app in {bad"}}],
        ))
        assert any("unsupported source.selector" in e for e in errors)

    def test_invalid_action_rejected(self):
        errors = validate_policy_draft(draft(ingress=[{"action": "Drop"}]))
        assert any("action must be" in e for e in errors)

    def test_empty_policy_type_rejected(self):
        errors = validate_policy_draft(draft(policy_type=[]))
        assert any("policy_type must include" in e for e in errors)

    def test_namespace_selector_only_for_global(self):
        errors = validate_policy_draft(draft(
            type="NetworkPolicy", namespace="production",
            namespace_selector="projectcalico.org/name == 'production'",
        ))
        assert any("namespace_selector is only valid" in e for e in errors)


class TestNormalize:
    def test_normalizes_action_order_and_types(self):
        policy = normalize_policy({
            "name": "p", "type": "NetworkPolicy", "namespace": "ns",
            "policy_type": ["Egress", "Ingress", "Ingress"], "order": "100",
            "egress": [{"action": "allow"}],
        })
        assert policy["policy_type"] == ["Ingress", "Egress"]
        assert policy["order"] == 100.0
        assert policy["egress"][0]["action"] == "Allow"
        assert policy_identity(policy) == ("NetworkPolicy", "ns", "p")

    def test_global_identity_drops_namespace(self):
        policy = normalize_policy({"name": "g", "type": "GlobalNetworkPolicy", "namespace": "x"})
        assert policy["namespace"] is None
        assert policy_identity(policy) == ("GlobalNetworkPolicy", None, "g")


class TestSimulation:
    def test_new_global_policy_covers_exposed_pods(self):
        result = simulate_policy_change(make_pods(), make_policies(), draft())
        assert result["replaces_existing"] is False
        assert result["selected_count"] == 3
        assert [p["pod_name"] for p in result["newly_covered"]] == ["db-1", "web-1"]
        assert result["newly_exposed"] == []
        assert result["exposed_before"] == 2
        assert result["exposed_after"] == 0
        assert result["covered_before"] == 1
        assert result["covered_after"] == 3
        assert len(result["changes"]) == 2
        assert all(c["change"] == "became_covered" for c in result["changes"])
        ns = result["namespace_summary"][0]
        assert ns == {"namespace": "production", "total": 3, "exposed_before": 2, "exposed_after": 0}

    def test_replacing_policy_can_expose_pods(self):
        result = simulate_policy_change(
            make_pods(), make_policies(),
            draft(
                name="allow-api", type="NetworkPolicy", namespace="production",
                selector="app == 'other'", policy_type=["Ingress"], ingress=[],
            ),
        )
        assert result["replaces_existing"] is True
        assert result["selected_count"] == 0
        assert [p["pod_name"] for p in result["newly_exposed"]] == ["api-1"]
        assert result["exposed_before"] == 2
        assert result["exposed_after"] == 3
        assert result["changes"][0]["change"] == "became_exposed"

    def test_grouped_global_policy_selects_only_matching_namespace(self):
        pods = make_pods() + [{"name": "stage-1", "namespace": "staging", "labels": {"app": "web"}}]
        result = simulate_policy_change(
            pods, make_policies(),
            draft(namespace_selector="projectcalico.org/name == 'staging'"),
        )
        assert result["selected_count"] == 1
        assert result["selected_pods"] == [{"namespace": "staging", "pod_name": "stage-1"}]
        assert result["exposed_before"] == 3
        assert result["exposed_after"] == 2

    def test_namespaced_policy_does_not_select_other_namespaces(self):
        pods = make_pods() + [{"name": "stage-1", "namespace": "staging", "labels": {"app": "web"}}]
        result = simulate_policy_change(
            pods, make_policies(),
            draft(name="allow-web", type="NetworkPolicy", namespace="production",
                  selector="app == 'web'", policy_type=["Ingress"]),
        )
        assert result["selected_pods"] == [{"namespace": "production", "pod_name": "web-1"}]
        assert result["exposed_after"] == 2
        assert result["newly_covered"] == [{"namespace": "production", "pod_name": "web-1"}]

    def test_unsupported_existing_selector_produces_warning(self):
        policies = [{
            "name": "weird", "namespace": None, "type": "GlobalNetworkPolicy",
            "selector": "app in {bad", "policy_type": ["Ingress"], "ingress": [],
        }]
        result = simulate_policy_change(make_pods(), policies, draft())
        assert any("weird" in w for w in result["warnings"])

    def test_draft_summary_is_included(self):
        result = simulate_policy_change(make_pods(), make_policies(), draft(name="x", selector="all()"))
        assert result["policy"]["name"] == "x"
        assert result["policy"]["selector"] == "all()"
        assert result["policy"]["type"] == "GlobalNetworkPolicy"

    def test_new_policy_has_empty_diff(self):
        result = simulate_policy_change(make_pods(), make_policies(), draft())
        assert result["diff"] == []

    def test_replacing_policy_reports_diff(self):
        result = simulate_policy_change(
            make_pods(), make_policies(),
            draft(
                name="allow-api", type="NetworkPolicy", namespace="production",
                selector="app == 'api-server'", policy_type=["Ingress"],
                ingress=[{"action": "Allow", "source": {"selector": "app == 'web'"}}],
            ),
        )
        assert result["replaces_existing"] is True
        assert not any(c["field"] == "selector" for c in result["diff"])
        ingress_change = next(c for c in result["diff"] if c["field"] == "ingress")
        assert ingress_change["added"][0]["rule"]["action"] == "Allow"
        assert ingress_change["removed"] == []
        assert ingress_change["modified"] == []


class TestRemovalSimulation:
    def test_removal_exposes_previously_covered_pods(self):
        result = simulate_policy_removal(
            make_pods(), make_policies(),
            {"name": "allow-api", "type": "NetworkPolicy", "namespace": "production"},
        )
        assert result["removed"] is True
        assert result["removed_policy"]["name"] == "allow-api"
        assert [p["pod_name"] for p in result["newly_exposed"]] == ["api-1"]
        assert result["newly_exposed_count"] == 1
        assert result["exposed_before"] == 2
        assert result["exposed_after"] == 3
        assert result["changes"][0]["change"] == "became_exposed"
        assert result["namespace_summary"][0]["exposed_after"] == 3

    def test_removal_of_missing_policy_changes_nothing(self):
        result = simulate_policy_removal(
            make_pods(), make_policies(),
            {"name": "missing", "type": "GlobalNetworkPolicy"},
        )
        assert result["removed"] is False
        assert result["removed_policy"] is None
        assert result["changes"] == []
        assert result["exposed_after"] == result["exposed_before"] == 2
