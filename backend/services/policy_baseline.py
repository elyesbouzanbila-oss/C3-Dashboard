"""Policy baseline snapshots and drift comparison.

A baseline is a JSON file with a normalized snapshot of every Calico policy at
save time. Drift compares the baseline with the current policies and reports
policies that were added, removed, or changed (fields and rules).

Storage uses an atomic file replace (like the user store) so a crash never
leaves a half-written snapshot. The path can be set with POLICY_BASELINE_FILE.
"""

import json
import os
import tempfile
import threading
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_LOCK = threading.Lock()

_SCALAR_FIELDS = ("selector", "order", "policy_type", "tier", "namespace_selector")


class BaselineStoreError(Exception):
    """Raised when an existing baseline file cannot be read or is malformed."""


def baseline_file() -> Path:
    """Path of the JSON baseline file (POLICY_BASELINE_FILE overrides)."""
    configured = os.environ.get("POLICY_BASELINE_FILE", "").strip()
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parent.parent / "data" / "policy_baseline.json"


def snapshot_policy(policy: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize the fields that matter for drift comparison."""
    ptype = policy.get("type") or "GlobalNetworkPolicy"
    namespace = None if ptype == "GlobalNetworkPolicy" else (policy.get("namespace") or None)
    raw_types = [str(t).strip().capitalize() for t in (policy.get("policy_type") or ["Ingress"])]
    policy_types = [t for t in ("Ingress", "Egress") if t in raw_types] or ["Ingress"]
    order = policy.get("order")
    if order is not None:
        try:
            order = float(order)
        except (TypeError, ValueError):
            order = None
    tier = policy.get("tier") or None
    if tier == "default":
        tier = None
    return {
        "name": policy.get("name"),
        "namespace": namespace,
        "type": ptype,
        "selector": policy.get("selector") or "",
        "policy_type": policy_types,
        "order": order,
        "tier": tier,
        "namespace_selector": policy.get("namespace_selector") or None,
        "ingress": [dict(r) for r in (policy.get("ingress") or []) if isinstance(r, dict)],
        "egress": [dict(r) for r in (policy.get("egress") or []) if isinstance(r, dict)],
    }


def _key(policy: Dict[str, Any]) -> Tuple[str, Optional[str], str]:
    return (str(policy.get("type") or ""), policy.get("namespace") or None, str(policy.get("name") or ""))


def load_baseline() -> Optional[Dict[str, Any]]:
    """Return the saved baseline, or None when no baseline exists yet."""
    path = baseline_file()
    with _LOCK:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as exc:
            raise BaselineStoreError(f"Baseline file {path} is unreadable: {exc}") from exc
    if not isinstance(raw, dict) or not isinstance(raw.get("policies"), list):
        raise BaselineStoreError(f"Baseline file {path} has an invalid format")
    return raw


def save_baseline(policies: List[Dict[str, Any]], saved_by: str = "") -> Dict[str, Any]:
    """Write a new baseline snapshot and return its metadata."""
    snapshot = [snapshot_policy(p) for p in policies if isinstance(p, dict)]
    payload = {
        "saved_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "saved_by": saved_by or "unknown",
        "policy_count": len(snapshot),
        "policies": snapshot,
    }
    path = baseline_file()
    with _LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".baseline-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, indent=2, sort_keys=True)
            os.replace(tmp_name, path)
        except BaseException:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    return {k: payload[k] for k in ("saved_at", "saved_by", "policy_count")}


def delete_baseline() -> bool:
    """Remove the baseline file. Returns False when there was no baseline."""
    path = baseline_file()
    with _LOCK:
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return False


def _diff_rules(before: List[Dict[str, Any]], after: List[Dict[str, Any]]) -> Tuple[list, list, list]:
    """Diff two rule lists. Returns (added, removed, modified)."""
    a = [json.dumps(rule, sort_keys=True, default=str) for rule in before]
    b = [json.dumps(rule, sort_keys=True, default=str) for rule in after]
    matcher = SequenceMatcher(None, a, b, autojunk=False)
    added: list = []
    removed: list = []
    modified: list = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        if tag == "insert":
            for j in range(j1, j2):
                added.append({"index": j, "rule": after[j]})
        elif tag == "delete":
            for i in range(i1, i2):
                removed.append({"index": i, "rule": before[i]})
        else:  # replace
            paired = min(i2 - i1, j2 - j1)
            for k in range(paired):
                modified.append({
                    "index": j1 + k,
                    "before": before[i1 + k],
                    "after": after[j1 + k],
                })
            for i in range(i1 + paired, i2):
                removed.append({"index": i, "rule": before[i]})
            for j in range(j1 + paired, j2):
                added.append({"index": j, "rule": after[j]})
    return added, removed, modified


def _summary_policy(snapshot: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "name": snapshot.get("name"),
        "namespace": snapshot.get("namespace"),
        "type": snapshot.get("type"),
        "selector": snapshot.get("selector"),
        "policy_type": snapshot.get("policy_type"),
        "order": snapshot.get("order"),
        "rule_count": len(snapshot.get("ingress") or []) + len(snapshot.get("egress") or []),
    }


def compute_policy_drift(
    baseline_policies: List[Dict[str, Any]],
    current_policies: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Compare the baseline policies with the current ones.

    Returns ``summary`` counts plus ``added``, ``removed`` and ``changed``
    lists. Each changed policy carries field-level ``changes`` (scalar values
    before/after) and per-direction rule diffs (added / removed / modified).
    """
    base = {_key(s): s for s in (snapshot_policy(p) for p in baseline_policies if isinstance(p, dict))}
    curr = {_key(s): s for s in (snapshot_policy(p) for p in current_policies if isinstance(p, dict))}

    added = [_summary_policy(curr[k]) for k in sorted(curr) if k not in base]
    removed = [_summary_policy(base[k]) for k in sorted(base) if k not in curr]

    changed: List[Dict[str, Any]] = []
    unchanged = 0
    for k in sorted(curr):
        if k not in base:
            continue
        before, after = base[k], curr[k]
        changes: List[Dict[str, Any]] = []
        for field in _SCALAR_FIELDS:
            if before[field] != after[field]:
                changes.append({"field": field, "before": before[field], "after": after[field]})
        for direction in ("ingress", "egress"):
            added_rules, removed_rules, modified_rules = _diff_rules(before[direction], after[direction])
            if added_rules or removed_rules or modified_rules:
                changes.append({
                    "field": direction,
                    "direction": direction.capitalize(),
                    "added": added_rules,
                    "removed": removed_rules,
                    "modified": modified_rules,
                })
        if changes:
            changed.append({
                "name": after["name"],
                "namespace": after["namespace"],
                "type": after["type"],
                "selector": after["selector"],
                "changes": changes,
            })
        else:
            unchanged += 1

    return {
        "summary": {
            "added": len(added),
            "removed": len(removed),
            "changed": len(changed),
            "unchanged": unchanged,
            "has_changes": bool(added or removed or changed),
        },
        "added": added,
        "removed": removed,
        "changed": changed,
    }
