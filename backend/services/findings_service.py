"""Exposure findings — one prioritized list of policy and network problems.

Pure computation over plain dicts (no I/O). Categories:

  - exposed-pod: pod selected by no Calico policy (exposed to all traffic)
  - no-default-deny: namespace with pods but no default-deny ingress policy
  - bgp-down: BGP peer whose reported session state is not up
  - ipam-high: IP pool utilization at or above the threshold
  - privileged-pod: pod with a privileged container or running as root (UID 0)

Findings are sorted by severity (critical, high, medium, low), then by the
category order above, then by namespace and title.
"""

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from services.utils import calico_selector_matches, compute_policy_coverage, namespace_labels_for

DEFAULT_IPAM_THRESHOLD = 80.0

_SEVERITY_ORDER = {"critical": 0, "high": 1, "medium": 2, "low": 3}
_CATEGORY_ORDER = {
    "exposed-pod": 0,
    "bgp-down": 1,
    "privileged-pod": 2,
    "ipam-high": 3,
    "no-default-deny": 4,
}
_BGP_UP_STATES = ("up", "established", "healthy")


def _policy_types_lower(policy: Dict[str, Any]) -> List[str]:
    return [str(t).strip().lower() for t in (policy.get("policy_type") or [])]


def _rule_action(rule: Dict[str, Any]) -> str:
    return str(rule.get("action") or "Allow").strip().lower()


def _is_wildcard_selector(selector: Any) -> bool:
    text = str(selector or "").strip()
    return text == "" or text == "all()"


def _policy_denies_by_default(policy: Dict[str, Any], direction: str) -> bool:
    """True when the policy selects all pods in scope and allows nothing.

    A Calico policy that selects an endpoint denies every connection in a
    direction it covers unless a rule allows it. A selector all() policy with
    no Allow rule in that direction is therefore a default-deny.
    """
    if direction not in _policy_types_lower(policy):
        return False
    rules = policy.get(direction) or []
    if any(isinstance(r, dict) and _rule_action(r) == "allow" for r in rules):
        return False
    return True


def _namespace_in_scope(
    policy: Dict[str, Any],
    namespace: str,
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
) -> bool:
    """True when a default-deny policy applies to the whole namespace."""
    if policy.get("type") == "NetworkPolicy":
        return policy.get("namespace") == namespace
    namespace_selector = policy.get("namespace_selector")
    if not namespace_selector or _is_wildcard_selector(namespace_selector):
        return True
    return calico_selector_matches(namespace_labels_for(namespace_labels, namespace), namespace_selector)


def _has_default_deny_ingress(
    namespace: str,
    policies: List[Dict[str, Any]],
    namespace_labels: Optional[Dict[str, Dict[str, str]]] = None,
) -> bool:
    for policy in policies:
        if not isinstance(policy, dict):
            continue
        if not _policy_denies_by_default(policy, "ingress"):
            continue
        if not _is_wildcard_selector(policy.get("selector")):
            continue
        if _namespace_in_scope(policy, namespace, namespace_labels):
            return True
    return False


def compute_findings(
    pods: List[Dict[str, Any]],
    policies: List[Dict[str, Any]],
    bgp_peers: Optional[List[Dict[str, Any]]] = None,
    ipam_blocks: Optional[List[Dict[str, Any]]] = None,
    privileged_pods: Optional[List[Dict[str, Any]]] = None,
    coverage: Optional[List[Dict[str, Any]]] = None,
    ipam_threshold: float = DEFAULT_IPAM_THRESHOLD,
    now: Optional[datetime] = None,
    namespace_labels: Optional[Dict[str, Dict[str, str]]] = None,
) -> Dict[str, Any]:
    """Build the prioritized findings report.

    Args:
        pods: dicts with ``name``, ``namespace``, ``labels``.
        policies: detailed policy dicts (``get_cni_policies_detailed``).
        bgp_peers: BGP peer dicts (``session_state`` may be None when the
            cluster does not report live state).
        ipam_blocks: IPAM utilization dicts (``pool``, ``allocated``, ``total``,
            ``utilization_pct``).
        privileged_pods: privileged/root container dicts.
        coverage: optional precomputed ``compute_policy_coverage`` output.
        ipam_threshold: utilization percentage at which a pool is flagged.
        now: optional timestamp for deterministic tests.
        namespace_labels: optional namespace -> labels map for namespaceSelector.
    """
    bgp_peers = bgp_peers or []
    ipam_blocks = ipam_blocks or []
    privileged_pods = privileged_pods or []
    warnings: List[str] = []
    findings: List[Dict[str, Any]] = []

    if coverage is None:
        coverage = compute_policy_coverage(pods, policies, namespace_labels)

    # ── Exposed pods ─────────────────────────────────────────────
    for item in coverage:
        if not item.get("exposed"):
            continue
        namespace = item.get("namespace", "")
        pod_name = item.get("pod_name", "")
        findings.append({
            "id": f"exposed-pod:{namespace}/{pod_name}",
            "category": "exposed-pod",
            "severity": "high",
            "title": f"Pod {namespace}/{pod_name} is not selected by any policy",
            "detail": (
                "No Calico policy selects this pod. Calico's default then permits "
                "all ingress and egress traffic for it."
            ),
            "namespace": namespace,
            "target": f"{namespace}/{pod_name}",
            "suggestion": "Add a policy that selects this pod, or confirm it should stay open.",
        })

    # ── Namespaces without a default-deny ingress policy ─────────
    namespaces = sorted({p.get("namespace", "") for p in pods if p.get("namespace")})
    for namespace in namespaces:
        if _has_default_deny_ingress(namespace, policies, namespace_labels):
            continue
        findings.append({
            "id": f"no-default-deny:{namespace}",
            "category": "no-default-deny",
            "severity": "medium",
            "title": f"Namespace {namespace} has no default-deny ingress policy",
            "detail": (
                "No policy that selects all pods in this namespace denies ingress by "
                "default. New pods can receive any traffic unless another policy selects them."
            ),
            "namespace": namespace,
            "target": namespace,
            "suggestion": (
                "Add a GlobalNetworkPolicy or NetworkPolicy with selector all() and "
                "type Ingress with no Allow rules."
            ),
        })

    # ── BGP peers that are down ──────────────────────────────────
    unknown_bgp_state = 0
    for peer in bgp_peers:
        state = str(peer.get("session_state") or "").strip().lower()
        if not state:
            unknown_bgp_state += 1
            continue
        if state in _BGP_UP_STATES:
            continue
        name = peer.get("name") or "(unnamed)"
        node = peer.get("node") or "all nodes"
        peer_ip = peer.get("peer_ip") or ""
        findings.append({
            "id": f"bgp-down:{name}",
            "category": "bgp-down",
            "severity": "high",
            "title": f"BGP peer {name} is down",
            "detail": f"Session state is '{state}' for node {node}" + (f", peer IP {peer_ip}." if peer_ip else "."),
            "namespace": None,
            "target": name,
            "suggestion": "Check the network path to the peer, its AS number configuration, and BIRD logs on the node.",
        })
    if unknown_bgp_state:
        warnings.append(
            f"{unknown_bgp_state} BGP peer(s) do not report a session state, so they cannot be "
            "checked for down sessions."
        )

    # ── IPAM pools at or above the threshold ─────────────────────
    for pool in ipam_blocks:
        try:
            pct = float(pool.get("utilization_pct") or 0.0)
        except (TypeError, ValueError):
            pct = 0.0
        if pct < ipam_threshold:
            continue
        pool_name = pool.get("pool") or "(unnamed pool)"
        severity = "high" if pct >= 90.0 else "medium"
        findings.append({
            "id": f"ipam-high:{pool_name}",
            "category": "ipam-high",
            "severity": severity,
            "title": f"IP pool {pool_name} is {pct:.1f}% used",
            "detail": (
                f"{pool.get('allocated', 0)} of {pool.get('total', 0)} IPs allocated "
                f"across {pool.get('blocks', 0)} blocks (threshold {ipam_threshold:g}%)."
            ),
            "namespace": None,
            "target": pool_name,
            "suggestion": "Add or expand an IP pool, or release addresses that are no longer used.",
        })

    # ── Privileged / root containers ─────────────────────────────
    for item in privileged_pods:
        is_privileged = bool(item.get("privileged"))
        run_as_user = item.get("run_as_user")
        if not is_privileged and run_as_user != 0:
            continue
        namespace = item.get("namespace", "")
        pod_name = item.get("name", "")
        container = item.get("container", "")
        mode = "privileged" if is_privileged else "running as root (UID 0)"
        findings.append({
            "id": f"privileged-pod:{namespace}/{pod_name}/{container}",
            "category": "privileged-pod",
            "severity": "high" if is_privileged else "medium",
            "title": f"Container {container} in {namespace}/{pod_name} is {mode}",
            "detail": f"Image: {item.get('image') or 'unknown'}.",
            "namespace": namespace,
            "target": f"{namespace}/{pod_name}",
            "suggestion": "Run the container as a non-root user and drop privileged mode unless it is required.",
        })

    findings.sort(key=lambda f: (
        _SEVERITY_ORDER.get(f["severity"], 9),
        _CATEGORY_ORDER.get(f["category"], 9),
        f.get("namespace") or "",
        f.get("title") or "",
    ))

    summary = {"critical": 0, "high": 0, "medium": 0, "low": 0, "total": len(findings)}
    by_category = {category: 0 for category in _CATEGORY_ORDER}
    for finding in findings:
        summary[finding["severity"]] = summary.get(finding["severity"], 0) + 1
        by_category[finding["category"]] = by_category.get(finding["category"], 0) + 1

    generated = now or datetime.now(timezone.utc)
    return {
        "generated_at": generated.isoformat(timespec="seconds"),
        "ipam_threshold_pct": ipam_threshold,
        "summary": summary,
        "by_category": by_category,
        "findings": findings,
        "warnings": warnings,
    }
