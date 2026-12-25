"""Policy baseline snapshots, history and drift comparison.

A baseline is a JSON file with a normalized snapshot of every Calico policy at
save time, plus up to MAX_HISTORY previous snapshots so older baselines stay
available for comparison. Drift compares a chosen baseline snapshot with the
current policies and reports policies that were added, removed, or changed
(fields and rules).

Storage uses an atomic file replace (like the user store) so a crash never
leaves a half-written snapshot. The path can be set with POLICY_BASELINE_FILE.
"""

import json
import os
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from services.policy_simulator import diff_policies, normalize_policy, policy_identity

_LOCK = threading.Lock()
MAX_HISTORY = 10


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
    return normalize_policy(policy)


def _snapshot_entry(snapshot: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "saved_at": snapshot.get("saved_at"),
        "saved_by": snapshot.get("saved_by"),
        "policy_count": snapshot.get("policy_count", len(snapshot.get("policies") or [])),
        "policies": snapshot.get("policies") or [],
    }


def _snapshot_meta(snapshot: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "saved_at": snapshot.get("saved_at"),
        "saved_by": snapshot.get("saved_by"),
        "policy_count": snapshot.get("policy_count", len(snapshot.get("policies") or [])),
    }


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


def load_baseline() -> Optional[Dict[str, Any]]:
    """Return the saved baseline (with history), or None when none exists."""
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
    history = raw.get("history")
    if history is None:
        raw["history"] = []
    elif not isinstance(history, list):
        raise BaselineStoreError(f"Baseline file {path} has an invalid history")
    return raw


def list_snapshots(baseline: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Metadata for the current baseline and its history, newest first."""
    entries = [baseline] + [
        item for item in (baseline.get("history") or [])
        if isinstance(item, dict) and isinstance(item.get("policies"), list)
    ]
    return [_snapshot_meta(entry) for entry in entries]


def select_baseline(baseline: Dict[str, Any], saved_at: Optional[str]) -> Optional[Dict[str, Any]]:
    """Return the snapshot with ``saved_at``, or the current baseline when unset."""
    if not saved_at:
        return baseline
    if baseline.get("saved_at") == saved_at:
        return baseline
    for item in baseline.get("history") or []:
        if (
            isinstance(item, dict)
            and item.get("saved_at") == saved_at
            and isinstance(item.get("policies"), list)
        ):
            return item
    return None


def save_baseline(policies: List[Dict[str, Any]], saved_by: str = "") -> Dict[str, Any]:
    """Write a new baseline snapshot (keeping older ones in history) and return metadata."""
    snapshot = [snapshot_policy(p) for p in policies if isinstance(p, dict)]
    payload = {
        "saved_at": datetime.now(timezone.utc).isoformat(timespec="microseconds"),
        "saved_by": saved_by or "unknown",
        "policy_count": len(snapshot),
        "policies": snapshot,
        "history": [],
    }
    path = baseline_file()
    with _LOCK:
        existing = None
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("policies"), list):
                existing = raw
        except (OSError, ValueError):
            existing = None
        history: List[Dict[str, Any]] = []
        if existing is not None:
            history.append(_snapshot_entry(existing))
            for item in existing.get("history") or []:
                if isinstance(item, dict) and isinstance(item.get("policies"), list):
                    history.append(_snapshot_entry(item))
        payload["history"] = history[:MAX_HISTORY]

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
    return _snapshot_meta(payload)


def delete_baseline() -> bool:
    """Remove the baseline file (including history). False when there was none."""
    path = baseline_file()
    with _LOCK:
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return False


def compute_policy_drift(
    baseline_policies: List[Dict[str, Any]],
    current_policies: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Compare the baseline policies with the current ones.

    Returns ``summary`` counts plus ``added``, ``removed`` and ``changed``
    lists. Each changed policy carries field-level ``changes`` (scalar values
    before/after) and per-direction rule diffs (added / removed / modified).
    """
    base = {policy_identity(s): s for s in (snapshot_policy(p) for p in baseline_policies if isinstance(p, dict))}
    curr = {policy_identity(s): s for s in (snapshot_policy(p) for p in current_policies if isinstance(p, dict))}

    added = [_summary_policy(curr[k]) for k in sorted(curr) if k not in base]
    removed = [_summary_policy(base[k]) for k in sorted(base) if k not in curr]

    changed: List[Dict[str, Any]] = []
    unchanged = 0
    for k in sorted(curr):
        if k not in base:
            continue
        before, after = base[k], curr[k]
        changes = diff_policies(before, after)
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
