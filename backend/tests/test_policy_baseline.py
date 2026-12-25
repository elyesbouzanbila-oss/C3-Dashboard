"""Tests for policy baseline storage and drift comparison."""

import pytest

from services import policy_baseline
from services.policy_baseline import (
    BaselineStoreError,
    compute_policy_drift,
    delete_baseline,
    list_snapshots,
    load_baseline,
    save_baseline,
    select_baseline,
    snapshot_policy,
)


def policy(name="allow-web", namespace="production", ptype="NetworkPolicy", **overrides):
    base = {
        "name": name,
        "namespace": namespace,
        "type": ptype,
        "selector": "app == 'web'",
        "policy_type": ["Ingress"],
        "order": 500.0,
        "ingress": [{
            "action": "Allow", "protocol": "TCP",
            "source": {"selector": "app == 'api-server'"},
            "destination": {"ports": [80]},
        }],
        "egress": [],
    }
    base.update(overrides)
    return base


class TestSnapshot:
    def test_normalizes_defaults(self):
        snapshot = snapshot_policy({
            "name": "p", "type": "GlobalNetworkPolicy", "namespace": "ignored",
            "policy_type": ["Egress", "Ingress"], "order": 100, "tier": "default",
        })
        assert snapshot["namespace"] is None
        assert snapshot["policy_type"] == ["Ingress", "Egress"]
        assert snapshot["order"] == 100.0
        assert snapshot["tier"] is None
        assert snapshot["selector"] == ""


class TestDrift:
    def test_unchanged_policies_produce_no_changes(self):
        drift = compute_policy_drift([policy()], [policy()])
        assert drift["summary"] == {
            "added": 0, "removed": 0, "changed": 0, "unchanged": 1, "has_changes": False,
        }

    def test_added_and_removed_policies(self):
        added = policy("new-policy", ptype="GlobalNetworkPolicy", namespace=None)
        removed = policy("old-policy")
        drift = compute_policy_drift([removed], [added])
        assert drift["summary"]["added"] == 1
        assert drift["summary"]["removed"] == 1
        assert drift["added"][0]["name"] == "new-policy"
        assert drift["added"][0]["rule_count"] == 1
        assert drift["removed"][0]["name"] == "old-policy"
        assert drift["summary"]["has_changes"] is True

    def test_selector_and_order_changes(self):
        before = policy()
        after = policy(selector="app == 'frontend'", order=600.0)
        drift = compute_policy_drift([before], [after])
        changed = drift["changed"][0]
        changes = {c["field"]: c for c in changed["changes"]}
        assert changes["selector"]["before"] == "app == 'web'"
        assert changes["selector"]["after"] == "app == 'frontend'"
        assert changes["order"]["before"] == 500.0
        assert changes["order"]["after"] == 600.0

    def test_rule_modified_added_and_removed(self):
        before = policy(ingress=[
            {"action": "Allow", "protocol": "TCP", "destination": {"ports": [80]}},
            {"action": "Deny"},
        ])
        after = policy(ingress=[
            {"action": "Allow", "protocol": "TCP", "destination": {"ports": [8080]}},
            {"action": "Allow", "protocol": "UDP", "destination": {"ports": [53]}},
            {"action": "Deny"},
        ])
        drift = compute_policy_drift([before], [after])
        ingress_change = next(c for c in drift["changed"][0]["changes"] if c["field"] == "ingress")
        assert ingress_change["direction"] == "Ingress"
        assert len(ingress_change["modified"]) == 1
        assert ingress_change["modified"][0]["before"]["destination"]["ports"] == [80]
        assert ingress_change["modified"][0]["after"]["destination"]["ports"] == [8080]
        assert len(ingress_change["added"]) == 1
        assert ingress_change["added"][0]["rule"]["destination"]["ports"] == [53]
        assert ingress_change["removed"] == []

    def test_removed_rule_detected(self):
        before = policy(egress=[{"action": "Allow", "protocol": "UDP", "destination": {"ports": [53]}}])
        after = policy(egress=[])
        drift = compute_policy_drift([before], [after])
        egress_change = next(c for c in drift["changed"][0]["changes"] if c["field"] == "egress")
        assert len(egress_change["removed"]) == 1
        assert egress_change["added"] == []
        assert egress_change["modified"] == []

    def test_same_name_in_different_namespace_is_not_a_match(self):
        before = policy(namespace="production")
        after = policy(namespace="staging")
        drift = compute_policy_drift([before], [after])
        assert drift["summary"]["added"] == 1
        assert drift["summary"]["removed"] == 1
        assert drift["summary"]["changed"] == 0


class TestBaselineStorage:
    def test_save_load_delete_round_trip(self, tmp_path, monkeypatch):
        monkeypatch.setenv("POLICY_BASELINE_FILE", str(tmp_path / "baseline.json"))
        assert load_baseline() is None
        assert delete_baseline() is False

        meta = save_baseline([policy()], saved_by="super-user")
        assert meta["policy_count"] == 1
        assert meta["saved_by"] == "super-user"
        assert meta["saved_at"]

        loaded = load_baseline()
        assert loaded["policy_count"] == 1
        assert loaded["policies"][0]["name"] == "allow-web"

        # Saving again replaces the baseline.
        save_baseline([policy(), policy("other")], saved_by="ops")
        assert load_baseline()["policy_count"] == 2

        assert delete_baseline() is True
        assert load_baseline() is None

    def test_corrupt_baseline_raises(self, tmp_path, monkeypatch):
        path = tmp_path / "baseline.json"
        path.write_text("{broken", encoding="utf-8")
        monkeypatch.setenv("POLICY_BASELINE_FILE", str(path))
        with pytest.raises(BaselineStoreError):
            load_baseline()

    def test_wrong_shape_raises(self, tmp_path, monkeypatch):
        path = tmp_path / "baseline.json"
        path.write_text('{"policies": "nope"}', encoding="utf-8")
        monkeypatch.setenv("POLICY_BASELINE_FILE", str(path))
        with pytest.raises(BaselineStoreError):
            load_baseline()

    def test_save_keeps_previous_snapshots_in_history(self, tmp_path, monkeypatch):
        monkeypatch.setenv("POLICY_BASELINE_FILE", str(tmp_path / "baseline.json"))
        first = save_baseline([policy()], saved_by="alice")
        second = save_baseline([policy(), policy("other")], saved_by="bob")

        loaded = load_baseline()
        assert loaded["saved_by"] == "bob"
        assert loaded["policy_count"] == 2
        assert len(loaded["history"]) == 1
        previous = loaded["history"][0]
        assert previous["saved_by"] == "alice"
        assert previous["policy_count"] == 1
        assert previous["policies"][0]["name"] == "allow-web"

        snapshots = list_snapshots(loaded)
        assert [s["saved_by"] for s in snapshots] == ["bob", "alice"]
        assert select_baseline(loaded, first["saved_at"])["saved_by"] == "alice"
        assert select_baseline(loaded, second["saved_at"])["saved_by"] == "bob"
        assert select_baseline(loaded, None)["saved_by"] == "bob"
        assert select_baseline(loaded, "missing") is None

    def test_history_is_bounded(self, tmp_path, monkeypatch):
        monkeypatch.setenv("POLICY_BASELINE_FILE", str(tmp_path / "baseline.json"))
        monkeypatch.setattr("services.policy_baseline.MAX_HISTORY", 2)
        for i in range(4):
            save_baseline([policy(f"p-{i}")], saved_by=f"user-{i}")
        loaded = load_baseline()
        assert loaded["saved_by"] == "user-3"
        assert [item["saved_by"] for item in loaded["history"]] == ["user-2", "user-1"]
