"""Threshold alert rules for the SecOps dashboard.

Three rule families are evaluated without requiring any external state:

- ``ipam_utilization`` — an IP pool is above the configured utilization threshold
  (default 80%, strictly greater).
- ``bgp_peer_down`` — a BGP peer reports a non-up session, a Calico node's BGP
  agent is down, or (when the BGPPeer CRD carries no live state) Felix reports
  fewer active BGP sessions than the configuration implies.
- ``threat_burst`` — a burst of Falco threat events inside a short window.

Alerts can additionally be delivered to a webhook (``ALERT_WEBHOOK_URL``) with a
per-alert cooldown so polling the endpoint does not spam the receiver.
"""

import threading
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import httpx

from services.logging_service import get_logger
from services.threat_service import parse_event_time

logger = get_logger(__name__)

DEFAULT_IPAM_THRESHOLD_PCT = 80.0
DEFAULT_THREAT_BURST_COUNT = 5
DEFAULT_THREAT_BURST_WINDOW_SECONDS = 300
DEFAULT_WEBHOOK_COOLDOWN_SECONDS = 300
DEFAULT_WEBHOOK_TIMEOUT_SECONDS = 5.0

_UP_SESSION_STATES = frozenset({"up", "established", "true", "1"})

# alert id -> epoch seconds when it was last delivered successfully
_LOCK = threading.Lock()
_LAST_SENT: Dict[str, float] = {}


def reset_webhook_state() -> None:
    """Clear webhook cooldown state (used by tests)."""
    with _LOCK:
        _LAST_SENT.clear()


def _setting(settings: Any, name: str, default: Any) -> Any:
    value = getattr(settings, name, None) if settings is not None else None
    return default if value is None else value


def _to_float(value: Any) -> Optional[float]:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def build_ipam_alerts(
    ipam_blocks: Optional[List[Dict[str, Any]]],
    threshold_pct: float = DEFAULT_IPAM_THRESHOLD_PCT,
) -> List[Dict[str, Any]]:
    """Alert for each pool whose utilization is strictly above ``threshold_pct``."""
    alerts: List[Dict[str, Any]] = []
    for block in ipam_blocks or []:
        if not isinstance(block, dict):
            continue
        pct = _to_float(block.get("utilization_pct"))
        if pct is None or pct <= threshold_pct:
            continue
        pool = str(block.get("pool") or "unknown")
        allocated = block.get("allocated", 0)
        total = block.get("total", 0)
        severity = "critical" if pct >= 90.0 else "warning"
        alerts.append({
            "id": f"ipam-utilization:{pool}",
            "rule": "ipam_utilization",
            "severity": severity,
            "title": f"IP pool '{pool}' utilization above {threshold_pct:g}%",
            "message": (
                f"Pool {pool} is at {pct:.1f}% utilization "
                f"({allocated} / {total} IPs allocated), above the {threshold_pct:g}% threshold."
            ),
            "value": round(pct, 2),
            "threshold": threshold_pct,
            "resource": pool,
            "details": {"pool": pool, "allocated": allocated, "total": total},
        })
    return alerts


def _expected_bgp_sessions(
    peers: List[Dict[str, Any]],
    nodes: List[Dict[str, Any]],
) -> int:
    """Number of BGP sessions implied by the configuration.

    A peer with a ``node`` applies to that one node; a peer without one applies
    to every node. With no peers, Calico's default node-to-node mesh expects
    ``N * (N - 1)`` sessions.
    """
    node_count = max(1, len(nodes)) if nodes else 0
    if peers:
        expected = 0
        for peer in peers:
            if peer.get("node"):
                expected += 1
            else:
                expected += node_count or 1
        return expected
    if node_count >= 2:
        return node_count * (node_count - 1)
    return 0


def build_bgp_alerts(
    peers: Optional[List[Dict[str, Any]]],
    calico_nodes: Optional[List[Dict[str, Any]]] = None,
    felix_metrics: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Detect BGP peer/node outages and too-few active BGP sessions."""
    alerts: List[Dict[str, Any]] = []
    peers_list = [p for p in (peers or []) if isinstance(p, dict)]
    nodes_list = [n for n in (calico_nodes or []) if isinstance(n, dict)]

    explicit_states = [
        p for p in peers_list
        if p.get("session_state") is not None
        and str(p.get("session_state")).strip() != ""
    ]

    peer_down_nodes: set[str] = set()
    for peer in explicit_states:
        state = str(peer.get("session_state")).strip()
        if state.lower() in _UP_SESSION_STATES:
            continue
        name = str(peer.get("name") or "unknown")
        node = peer.get("node")
        if node:
            peer_down_nodes.add(str(node))
        alerts.append({
            "id": f"bgp-peer-down:{name}",
            "rule": "bgp_peer_down",
            "severity": "critical",
            "title": f"BGP peer '{name}' is down",
            "message": (
                f"BGP peer {name}"
                + (f" on node {node}" if node else "")
                + f" reports session state '{state}'."
            ),
            "value": state,
            "threshold": "up",
            "resource": name,
            "details": {
                "peer": name,
                "node": node,
                "peer_ip": peer.get("peer_ip"),
                "session_state": state,
            },
        })

    node_down_found = False
    for node in nodes_list:
        node_name = node.get("node") or node.get("name")
        if not node_name:
            continue
        node_name = str(node_name)
        bird_ready = node.get("bird_ready")
        bgp_ready = node.get("bgp_ready")
        calico_ready = node.get("calico_ready")
        down = (
            bird_ready is False
            or bgp_ready is False
            or (calico_ready is False and bird_ready is None and bgp_ready is None)
        )
        if not down:
            continue
        node_down_found = True
        if node_name in peer_down_nodes:
            # Already reported via the peer bound to this node.
            continue
        alerts.append({
            "id": f"bgp-node-down:{node_name}",
            "rule": "bgp_peer_down",
            "severity": "critical",
            "title": f"BGP agent down on node '{node_name}'",
            "message": f"Calico BGP (BIRD) is not ready on node {node_name}.",
            "value": "down",
            "threshold": "ready",
            "resource": node_name,
            "details": {"node": node_name, "bird_ready": bird_ready, "calico_ready": calico_ready},
        })

    # Live BGPPeer CRDs carry config only (session_state None): fall back to
    # Felix's active-session gauge versus the expected session count. Skip when
    # explicit peer/node state already answered the question.
    if not explicit_states and not node_down_found and isinstance(felix_metrics, dict):
        active = _to_float(felix_metrics.get("bgp_sessions_active"))
        expected = _expected_bgp_sessions(peers_list, nodes_list)
        if active is not None and expected > 0 and active < expected:
            severity = "critical" if active == 0 or active / expected < 0.5 else "warning"
            alerts.append({
                "id": "bgp-sessions-low",
                "rule": "bgp_peer_down",
                "severity": severity,
                "title": "BGP sessions missing",
                "message": (
                    f"Only {active:g} of {expected} expected BGP sessions are active."
                ),
                "value": active,
                "threshold": expected,
                "resource": "bgp-mesh",
                "details": {"active": active, "expected": expected},
            })

    return alerts


def build_threat_burst_alerts(
    threats: Optional[List[Dict[str, Any]]],
    threshold: int = DEFAULT_THREAT_BURST_COUNT,
    window_seconds: int = DEFAULT_THREAT_BURST_WINDOW_SECONDS,
    now: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Alert when at least ``threshold`` threat events occurred in the window."""
    threshold = max(1, int(threshold))
    window_seconds = max(1, int(window_seconds))
    now_ts = float(now if now is not None else time.time())
    recent_rules: Dict[str, int] = {}
    count = 0

    for event in threats or []:
        if not isinstance(event, dict):
            continue
        raw_time = event.get("time", event.get("ts"))
        parsed = parse_event_time(raw_time) if raw_time is not None else None
        # Events in the bounded vault without a usable timestamp count as now.
        ts = parsed.timestamp() if parsed is not None else now_ts
        if ts < now_ts - window_seconds or ts > now_ts + 60:
            continue
        count += 1
        rule = str(event.get("rule") or "").strip()
        if rule:
            recent_rules[rule] = recent_rules.get(rule, 0) + 1

    if count < threshold:
        return []

    top_rules = sorted(recent_rules.items(), key=lambda item: (-item[1], item[0]))[:5]
    window_label = (
        f"{window_seconds // 60} min"
        if window_seconds % 60 == 0
        else f"{window_seconds}s"
    )
    severity = "critical" if count >= threshold * 2 else "warning"
    return [{
        "id": "threat-burst",
        "rule": "threat_burst",
        "severity": severity,
        "title": "Threat event burst detected",
        "message": (
            f"{count} threat events detected in the last {window_label} "
            f"(threshold: {threshold})."
        ),
        "value": count,
        "threshold": threshold,
        "resource": "threat-stream",
        "details": {
            "count": count,
            "threshold": threshold,
            "window_seconds": window_seconds,
            "top_rules": [{"rule": r, "count": c} for r, c in top_rules],
        },
    }]


def evaluate_alerts(
    ipam_blocks: Optional[List[Dict[str, Any]]] = None,
    bgp_peers: Optional[List[Dict[str, Any]]] = None,
    calico_nodes: Optional[List[Dict[str, Any]]] = None,
    felix_metrics: Optional[Dict[str, Any]] = None,
    threats: Optional[List[Dict[str, Any]]] = None,
    settings: Any = None,
    now: Optional[float] = None,
) -> Dict[str, Any]:
    """Evaluate every alert rule and return the alert list plus counts."""
    now_ts = float(now if now is not None else time.time())
    ipam_threshold = float(_setting(settings, "ALERT_IPAM_THRESHOLD_PCT", DEFAULT_IPAM_THRESHOLD_PCT))
    burst_count = int(_setting(settings, "ALERT_THREAT_BURST_COUNT", DEFAULT_THREAT_BURST_COUNT))
    burst_window = int(
        _setting(settings, "ALERT_THREAT_BURST_WINDOW_SECONDS", DEFAULT_THREAT_BURST_WINDOW_SECONDS)
    )

    alerts: List[Dict[str, Any]] = []
    alerts.extend(build_ipam_alerts(ipam_blocks, threshold_pct=ipam_threshold))
    alerts.extend(build_bgp_alerts(bgp_peers, calico_nodes, felix_metrics))
    alerts.extend(
        build_threat_burst_alerts(
            threats, threshold=burst_count, window_seconds=burst_window, now=now_ts
        )
    )

    rank = {"critical": 0, "warning": 1}
    alerts.sort(key=lambda a: (rank.get(a.get("severity", "warning"), 9), a.get("rule", ""), a["id"]))

    return {
        "alerts": alerts,
        "counts": {
            "total": len(alerts),
            "critical": sum(1 for a in alerts if a.get("severity") == "critical"),
            "warning": sum(1 for a in alerts if a.get("severity") == "warning"),
        },
        "thresholds": {
            "ipam_utilization_pct": ipam_threshold,
            "threat_burst_count": burst_count,
            "threat_burst_window_seconds": burst_window,
        },
        "evaluated_at": int(now_ts),
        "evaluated_at_iso": datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat(),
    }


def needs_felix_bgp_check(
    bgp_peers: Optional[List[Dict[str, Any]]],
    calico_nodes: Optional[List[Dict[str, Any]]],
) -> bool:
    """True when BGP health can only be judged from Felix active-session metrics."""
    peers = [p for p in (bgp_peers or []) if isinstance(p, dict)]
    for peer in peers:
        state = peer.get("session_state")
        if state is not None and str(state).strip() != "":
            return False
    for node in calico_nodes or []:
        if not isinstance(node, dict):
            continue
        if node.get("bird_ready") is False or node.get("bgp_ready") is False:
            return False
    return True


async def dispatch_alert_webhook(
    alerts: List[Dict[str, Any]],
    settings: Any,
    now: Optional[float] = None,
) -> Dict[str, Any]:
    """POST firing alerts to ``ALERT_WEBHOOK_URL``, with per-alert cooldown.

    Never raises: webhook delivery failures are logged and reported in the
    returned summary so the alerts endpoint still serves the UI banner.
    """
    url = getattr(settings, "ALERT_WEBHOOK_URL", None) if settings is not None else None
    if not url:
        return {"configured": False, "sent": 0, "failed": 0, "skipped": 0}

    now_ts = float(now if now is not None else time.time())
    cooldown = float(
        _setting(settings, "ALERT_WEBHOOK_COOLDOWN_SECONDS", DEFAULT_WEBHOOK_COOLDOWN_SECONDS)
    )
    timeout = float(
        _setting(settings, "ALERT_WEBHOOK_TIMEOUT_SECONDS", DEFAULT_WEBHOOK_TIMEOUT_SECONDS)
    )

    due: List[Dict[str, Any]] = []
    skipped = 0
    with _LOCK:
        # Bound memory: forget cooldowns that have expired.
        for key in [k for k, ts in _LAST_SENT.items() if now_ts - ts >= cooldown]:
            _LAST_SENT.pop(key, None)
        for alert in alerts:
            alert_id = alert.get("id")
            if not alert_id:
                continue
            last = _LAST_SENT.get(alert_id)
            if last is not None and now_ts - last < cooldown:
                skipped += 1
            else:
                due.append(alert)

    if not due:
        return {
            "configured": True,
            "sent": 0,
            "failed": 0,
            "skipped": skipped,
            "alerts": len(alerts),
        }

    payload = {
        "event": "alerts",
        "generated_at": datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat(),
        "count": len(due),
        "alerts": due,
    }
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(url, json=payload)
        if 200 <= response.status_code < 300:
            with _LOCK:
                for alert in due:
                    _LAST_SENT[alert["id"]] = now_ts
            return {
                "configured": True,
                "sent": len(due),
                "failed": 0,
                "skipped": skipped,
                "alerts": len(alerts),
            }
        logger.warning(f"Alert webhook returned HTTP {response.status_code}")
        return {
            "configured": True,
            "sent": 0,
            "failed": len(due),
            "skipped": skipped,
            "alerts": len(alerts),
            "error": f"HTTP {response.status_code}",
        }
    except Exception as exc:
        logger.warning(f"Alert webhook delivery failed: {exc}")
        return {
            "configured": True,
            "sent": 0,
            "failed": len(due),
            "skipped": skipped,
            "alerts": len(alerts),
            "error": "webhook delivery failed",
        }
