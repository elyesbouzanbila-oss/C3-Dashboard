"""Threat timeline aggregation with audit-log correlation markers.

Turns the flat threat vault + audit log into time-bucketed series for the
Threat Timeline chart. Each audit entry (cluster change / privileged action)
is overlaid as a marker and annotated with how many threats occurred within
``CORRELATION_WINDOW_SECONDS`` of it.
"""

import math
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from services.threat_service import parse_event_time

SEVERITIES = ("Critical", "High", "Medium", "Warning")
CORRELATION_WINDOW_SECONDS = 60

# Preferred bucket widths (seconds), coarse enough to keep the chart readable
# while still giving roughly a day's view at 24 buckets.
_BUCKET_STEPS = (
    15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400,
)


def normalize_severity(priority: Any) -> str:
    """Map Falco priority strings onto the four dashboard severities."""
    value = str(priority or "").strip().lower()
    if value in ("critical", "emergency", "alert", "fatal"):
        return "Critical"
    if value in ("high", "error"):
        return "High"
    if value in ("medium", "notice"):
        return "Medium"
    if value in ("warning", "warn", "informational", "info", "debug"):
        return "Warning"
    return "Warning"


def choose_bucket_seconds(window_minutes: int) -> int:
    """Pick a clean bucket width targeting ~24 buckets for the window."""
    window_seconds = max(1, int(window_minutes)) * 60
    target = window_seconds / 24.0
    for step in _BUCKET_STEPS:
        if step >= target:
            return step
    return _BUCKET_STEPS[-1]


def _event_timestamp(event: Dict[str, Any], fallback: int) -> int:
    """Event time as epoch seconds. Unparseable/missing timestamps count as now."""
    parsed = parse_event_time(event.get("time"))
    if parsed is None:
        return fallback
    return int(parsed.timestamp())


def build_threat_timeline(
    events: Optional[List[Dict[str, Any]]],
    audit_entries: Optional[List[Dict[str, Any]]],
    window_minutes: int = 60,
    bucket_seconds: Optional[int] = None,
    now: Optional[int] = None,
    correlation_window_seconds: int = CORRELATION_WINDOW_SECONDS,
) -> Dict[str, Any]:
    """Bucket threats over time and overlay audit-log changes."""
    now_ts = int(now if now is not None else time.time())
    window_minutes = max(1, int(window_minutes))
    window_seconds = window_minutes * 60
    bucket_sec = max(1, int(bucket_seconds) if bucket_seconds else choose_bucket_seconds(window_minutes))
    start_ts = now_ts - window_seconds
    n_buckets = max(1, math.ceil(window_seconds / bucket_sec))
    future_tolerance = max(30, bucket_sec)

    def bucket_index(ts: int) -> int:
        if ts <= start_ts:
            return 0
        if ts >= now_ts:
            return n_buckets - 1
        return max(0, min(n_buckets - 1, int((ts - start_ts) // bucket_sec)))

    buckets: List[Dict[str, Any]] = []
    for i in range(n_buckets):
        bstart = start_ts + i * bucket_sec
        buckets.append({
            "start": bstart,
            "iso": datetime.fromtimestamp(bstart, tz=timezone.utc).isoformat(),
            "Critical": 0,
            "High": 0,
            "Medium": 0,
            "Warning": 0,
            "total": 0,
            "audit_changes": 0,
        })

    timeline_events: List[Dict[str, Any]] = []
    for idx, event in enumerate(events or []):
        if not isinstance(event, dict):
            continue
        raw_ts = _event_timestamp(event, now_ts)
        if raw_ts < start_ts or raw_ts > now_ts + future_tolerance:
            continue
        ts = min(max(raw_ts, start_ts), now_ts)
        severity = normalize_severity(event.get("priority"))
        bi = bucket_index(ts)
        buckets[bi][severity] += 1
        buckets[bi]["total"] += 1
        timeline_events.append({
            "id": event.get("id") or f"event-{idx}",
            "priority": severity,
            "original_priority": event.get("priority") or "",
            "rule": event.get("rule") or "",
            "output": event.get("output") or "",
            "time": event.get("time") or "",
            "ts": ts,
            "bucket_index": bi,
        })

    totals: Dict[str, int] = {sev: 0 for sev in SEVERITIES}
    for ev in timeline_events:
        totals[ev["priority"]] += 1
    totals["total"] = len(timeline_events)

    audit_changes: List[Dict[str, Any]] = []
    for idx, entry in enumerate(audit_entries or []):
        if not isinstance(entry, dict):
            continue
        try:
            raw_ts = int(entry.get("ts", 0))
        except (TypeError, ValueError):
            continue
        if raw_ts < start_ts or raw_ts > now_ts + future_tolerance:
            continue
        ts = min(max(raw_ts, start_ts), now_ts)
        bi = bucket_index(ts)
        related = sum(
            1 for ev in timeline_events if abs(ev["ts"] - ts) <= correlation_window_seconds
        )
        change: Dict[str, Any] = {
            "id": entry.get("id") or f"audit-{idx}",
            "ts": ts,
            "iso": entry.get("iso") or datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(),
            "actor": entry.get("actor") or "",
            "action": entry.get("action") or "",
            "target": entry.get("target") or "",
            "success": bool(entry.get("success", True)),
            "bucket_index": bi,
            "related_threats": related,
        }
        if entry.get("error"):
            change["error"] = entry["error"]
        audit_changes.append(change)
        buckets[bi]["audit_changes"] += 1

    audit_changes.sort(key=lambda c: c["ts"], reverse=True)
    totals["audit_changes"] = len(audit_changes)
    totals["correlated_changes"] = sum(1 for c in audit_changes if c["related_threats"] > 0)

    return {
        "window_minutes": window_minutes,
        "bucket_seconds": bucket_sec,
        "start": start_ts,
        "end": now_ts,
        "generated_at": now_ts,
        "buckets": buckets,
        "events": timeline_events,
        "audit_changes": audit_changes,
        "totals": totals,
        "correlation_window_seconds": correlation_window_seconds,
    }
