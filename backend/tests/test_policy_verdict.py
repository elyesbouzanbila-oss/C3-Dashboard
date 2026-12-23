"""Tests for the static Calico policy verdict engine (services/policy_verdict.py)."""

from services.policy_verdict import evaluate_policy_verdict


def pod(name, namespace="production", labels=None, pod_ip="10.244.1.10"):
    return {
        "name": name,
        "namespace": namespace,
        "labels": labels or {},
        "pod_ip": pod_ip,
    }


def make_api():
    return pod("api-1", labels={"app": "api-server"}, pod_ip="10.244.1.10")


def make_frontend():
    return pod("frontend-1", labels={"app": "frontend"}, pod_ip="10.244.1.11")


def make_db():
    return pod("db-1", labels={"app": "database"}, pod_ip="10.244.2.10")


class TestPolicySelection:
    def test_no_policies_allows_both_directions_by_default(self):
        result = evaluate_policy_verdict(make_api(), make_db(), [])
        assert result["allowed"] is True
        assert result["verdict"] == "Allowed"
        assert result["directions"]["egress"]["outcome"] == "allowed_by_default"
        assert result["directions"]["ingress"]["outcome"] == "allowed_by_default"
        assert result["directions"]["egress"]["deciding_rule"] is None

    def test_empty_selector_selects_all_pods(self):
        policies = [{
            "name": "default-deny", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "",
            "egress": [{"action": "Deny"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        egress = result["directions"]["egress"]
        assert egress["outcome"] == "denied_by_rule"
        assert egress["deciding_rule"]["policy_name"] == "default-deny"

    def test_namespaced_policy_only_selects_own_namespace(self):
        policies = [{
            "name": "deny-egress", "namespace": "staging", "type": "NetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [{"action": "Deny"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert result["allowed"] is True
        assert result["directions"]["egress"]["outcome"] == "allowed_by_default"

    def test_global_policy_namespace_selector_scopes_its_targets(self):
        policies = [{
            "name": "prod-deny", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "namespace_selector": "projectcalico.org/name == 'production'",
            "egress": [{"action": "Deny"}],
        }]
        prod = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert prod["directions"]["egress"]["outcome"] == "denied_by_rule"

        ns = {
            "production": {"projectcalico.org/name": "production"},
            "staging": {"projectcalico.org/name": "staging"},
        }
        staging_src = pod("api-2", namespace="staging", labels={"app": "api-server"})
        staging_dst = pod("db-2", namespace="staging", labels={"app": "database"})
        staging = evaluate_policy_verdict(staging_src, staging_dst, policies, namespace_labels=ns)
        assert staging["directions"]["egress"]["outcome"] == "allowed_by_default"


class TestRuleMatching:
    def test_allow_rule_by_selector_protocol_and_port(self):
        policies = [{
            "name": "allow-api-egress", "namespace": "production", "type": "NetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{
                "action": "Allow", "protocol": "TCP",
                "destination": {"selector": "app == 'database'", "ports": [5432]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=5432)
        egress = result["directions"]["egress"]
        assert egress["outcome"] == "allowed_by_rule"
        rule = egress["deciding_rule"]
        assert rule["policy_name"] == "allow-api-egress"
        assert rule["action"] == "Allow"
        assert rule["index"] == 0
        assert rule["ports"] == ["5432/tcp"]
        assert rule["peer_selector"] == "app == 'database'"

    def test_wrong_port_is_denied_by_default(self):
        policies = [{
            "name": "allow-api-egress", "namespace": "production", "type": "NetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{
                "action": "Allow", "protocol": "TCP",
                "destination": {"selector": "app == 'database'", "ports": [5432]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=3306)
        egress = result["directions"]["egress"]
        assert egress["outcome"] == "denied_by_default"
        assert egress["deciding_rule"] is None
        assert result["allowed"] is False

    def test_protocol_mismatch_skips_rule(self):
        policies = [{
            "name": "allow-api-egress", "namespace": "production", "type": "NetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{
                "action": "Allow", "protocol": "TCP",
                "destination": {"selector": "app == 'database'", "ports": [5432]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="UDP", port=5432)
        assert result["directions"]["egress"]["outcome"] == "denied_by_default"

    def test_rule_without_protocol_or_ports_matches_any(self):
        policies = [{
            "name": "allow-udp", "namespace": "production", "type": "NetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{"action": "Allow", "destination": {"selector": "app == 'database'"}}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="UDP", port=9999)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"

    def test_port_range_matches(self):
        policies = [{
            "name": "allow-range", "namespace": "production", "type": "NetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{
                "action": "Allow", "protocol": "TCP",
                "destination": {"selector": "app == 'database'", "ports": ["8000:9000"]},
            }],
        }]
        inside = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=8080)
        outside = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=9001)
        assert inside["directions"]["egress"]["outcome"] == "allowed_by_rule"
        assert outside["directions"]["egress"]["outcome"] == "denied_by_default"

    def test_missing_peer_block_matches_all_peers(self):
        policies = [{
            "name": "allow-all-egress", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{"action": "Allow"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=1234)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"
        assert result["directions"]["egress"]["deciding_rule"]["peer_selector"] is None

    def test_namespaced_policy_peer_selector_is_scoped_to_its_namespace(self):
        policies = [{
            "name": "allow-api-ingress", "namespace": "production", "type": "NetworkPolicy",
            "policy_type": ["Ingress"], "selector": "app == 'api-server'",
            "ingress": [{
                "action": "Allow", "protocol": "TCP",
                "source": {"selector": "app == 'frontend'"},
                "destination": {"ports": [8080]},
            }],
        }]
        same_ns = evaluate_policy_verdict(make_frontend(), make_api(), policies, protocol="TCP", port=8080)
        assert same_ns["directions"]["ingress"]["outcome"] == "allowed_by_rule"

        other_ns_src = pod("frontend-9", namespace="staging", labels={"app": "frontend"})
        cross_ns = evaluate_policy_verdict(other_ns_src, make_api(), policies, protocol="TCP", port=8080)
        assert cross_ns["directions"]["ingress"]["outcome"] == "denied_by_default"

    def test_cidr_peer_matches_pod_ip(self):
        policies = [{
            "name": "allow-db-subnet", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "app == 'api-server'",
            "egress": [{
                "action": "Allow", "protocol": "TCP",
                "destination": {"nets": ["10.244.2.0/24"], "ports": [5432]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=5432)
        egress = result["directions"]["egress"]
        assert egress["outcome"] == "allowed_by_rule"
        assert egress["deciding_rule"]["peer_nets"] == ["10.244.2.0/24"]

    def test_namespace_peer_selector_matches_namespace_labels(self):
        policies = [{
            "name": "allow-from-prod", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Ingress"], "selector": "app == 'database'",
            "ingress": [{
                "action": "Allow", "protocol": "TCP",
                "source": {"namespaceSelector": "env == 'prod'"},
                "destination": {"ports": [5432]},
            }],
        }]
        ns_labels = {"production": {"env": "prod", "projectcalico.org/name": "production"}}
        result = evaluate_policy_verdict(
            make_api(), make_db(), policies, protocol="TCP", port=5432, namespace_labels=ns_labels
        )
        assert result["directions"]["ingress"]["outcome"] == "allowed_by_rule"

        staging_src = pod("api-9", namespace="staging", labels={"app": "api-server"})
        ns_labels["staging"] = {"env": "dev", "projectcalico.org/name": "staging"}
        other = evaluate_policy_verdict(
            staging_src, make_db(), policies, protocol="TCP", port=5432, namespace_labels=ns_labels
        )
        assert other["directions"]["ingress"]["outcome"] == "denied_by_default"

    def test_icmp_ignores_rule_ports(self):
        policies = [{
            "name": "allow-ping", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [{
                "action": "Allow", "protocol": "ICMP",
                "destination": {"ports": [80]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="ICMP", port=80)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"

        tcp = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=80)
        assert tcp["directions"]["egress"]["outcome"] == "denied_by_default"


class TestRuleOrdering:
    def test_lower_order_policy_is_evaluated_first(self):
        allow = {
            "name": "allow-egress", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()", "order": 100,
            "egress": [{"action": "Allow"}],
        }
        deny = {
            "name": "deny-egress", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()", "order": 200,
            "egress": [{"action": "Deny"}],
        }
        allow_first = evaluate_policy_verdict(make_api(), make_db(), [deny, allow])
        assert allow_first["directions"]["egress"]["outcome"] == "allowed_by_rule"
        assert allow_first["directions"]["egress"]["deciding_rule"]["policy_name"] == "allow-egress"

        allow["order"] = 300
        deny_first = evaluate_policy_verdict(make_api(), make_db(), [allow, deny])
        assert deny_first["directions"]["egress"]["outcome"] == "denied_by_rule"
        assert deny_first["directions"]["egress"]["deciding_rule"]["policy_name"] == "deny-egress"

    def test_first_matching_rule_in_policy_decides(self):
        policies = [{
            "name": "mixed", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [
                {"action": "Allow", "protocol": "TCP", "destination": {"ports": [5432]}},
                {"action": "Deny"},
            ],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=5432)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"
        assert result["directions"]["egress"]["deciding_rule"]["index"] == 0

    def test_log_rule_does_not_decide(self):
        policies = [{
            "name": "log-then-deny", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [
                {"action": "Log", "protocol": "TCP", "destination": {"ports": [5432]}},
                {"action": "Deny"},
            ],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=5432)
        egress = result["directions"]["egress"]
        assert egress["outcome"] == "denied_by_rule"
        assert egress["deciding_rule"]["index"] == 1
        assert egress["deciding_rule"]["action"] == "Deny"

    def test_pass_rule_continues_with_next_policy(self):
        pass_policy = {
            "name": "pass-tier", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()", "order": 100,
            "egress": [
                {"action": "Pass", "protocol": "TCP", "destination": {"ports": [5432]}},
                {"action": "Deny"},
            ],
        }
        allow_policy = {
            "name": "allow-next", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()", "order": 200,
            "egress": [{"action": "Allow"}],
        }
        result = evaluate_policy_verdict(make_api(), make_db(), [pass_policy, allow_policy], protocol="TCP", port=5432)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"
        assert result["directions"]["egress"]["deciding_rule"]["policy_name"] == "allow-next"
        assert any("Pass" in w for w in result["warnings"])


class TestOverallVerdict:
    def test_denied_if_either_direction_denies(self):
        policies = [{
            "name": "allow-egress-deny-ingress", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Ingress", "Egress"], "selector": "all()",
            "egress": [{"action": "Allow"}],
            "ingress": [{"action": "Deny"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert result["directions"]["egress"]["allowed"] is True
        assert result["directions"]["ingress"]["allowed"] is False
        assert result["allowed"] is False
        assert result["verdict"] == "Denied"

    def test_allowed_when_both_directions_allow(self):
        policies = [{
            "name": "allow-all", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Ingress", "Egress"], "selector": "all()",
            "egress": [{"action": "Allow"}],
            "ingress": [{"action": "Allow"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert result["allowed"] is True
        assert result["verdict"] == "Allowed"
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"
        assert result["directions"]["ingress"]["outcome"] == "allowed_by_rule"

    def test_policy_type_limits_directions(self):
        # Ingress-only policy must not select the pod for egress.
        policies = [{
            "name": "ingress-only", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Ingress"], "selector": "all()",
            "ingress": [{"action": "Deny"}],
            "egress": [{"action": "Deny"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_default"
        assert result["directions"]["ingress"]["outcome"] == "denied_by_rule"

    def test_any_protocol_skips_protocol_filter(self):
        policies = [{
            "name": "allow-tcp-only", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [{"action": "Allow", "protocol": "TCP"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol=None, port=None)
        assert result["directions"]["egress"]["outcome"] == "allowed_by_rule"


class TestWarnings:
    def test_unsupported_selector_is_reported(self):
        policies = [{
            "name": "weird", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [{
                "action": "Allow",
                "destination": {"selector": "app in {bad syntax"},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert result["directions"]["egress"]["outcome"] == "denied_by_default"
        assert any("weird" in w for w in result["warnings"])

    def test_named_port_is_skipped_with_warning(self):
        policies = [{
            "name": "named-port", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()",
            "egress": [{
                "action": "Allow", "protocol": "TCP",
                "destination": {"ports": ["http"]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies, protocol="TCP", port=80)
        assert result["directions"]["egress"]["outcome"] == "denied_by_default"
        assert any("named port" in w for w in result["warnings"])

    def test_non_default_tier_is_reported(self):
        policies = [{
            "name": "tiered", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Egress"], "selector": "all()", "tier": "security",
            "egress": [{"action": "Allow"}],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert any("tier" in w for w in result["warnings"])

    def test_l7_http_rule_is_skipped_with_warning(self):
        policies = [{
            "name": "l7", "namespace": None, "type": "GlobalNetworkPolicy",
            "policy_type": ["Ingress"], "selector": "all()",
            "ingress": [{
                "action": "Allow",
                "http": {"methods": ["GET"], "paths": [{"prefix": "/api"}]},
            }],
        }]
        result = evaluate_policy_verdict(make_api(), make_db(), policies)
        assert result["directions"]["ingress"]["outcome"] == "denied_by_default"
        assert any("L7" in w for w in result["warnings"])
