"""Policy what-if simulator and draft validation.

Pure over plain dicts (no I/O): given the current pods, the current detailed
policies and a draft policy, compute which pods the draft selects and how the
cluster-wide coverage (exposed vs covered) changes if the draft replaces an
existing policy (same type, namespace and name) or adds a new one.

The simulator reuses the same Calico selector engine as Policy Coverage, plus
GlobalNetworkPolicy ``namespaceSelector`` scoping.
"""

from typing import Any, Dict, List, Optional, Tuple

from services.utils import calico_selector_matches, find_unsupported_selectors, selector_is_supported

_RULE_ACTIONS = ("Allow", "Deny", "Log", "Pass")


def _normalize_rules(rules: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for rule in rules or []:
        if not isinstance(rule, dict):
            continue
        normalized = dict(rule)
        if isinstance(normalized.get("action"), str):
            normalized["action"] = normalized["action"].strip().capitalize()
        out.append(normalized)
    return out


def normalize_policy(policy: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize a policy dict into the shape used for simulation and apply."""
    ptype = policy.get("type") or "GlobalNetworkPolicy"
    namespace = None if ptype == "GlobalNetworkPolicy" else (policy.get("namespace") or None)
    types = [str(t).strip().capitalize() for t in (policy.get("policy_type") or ["Ingress"])]
    types = [t for t in ("Ingress", "Egress") if t in types]
    if not types:
        types = ["Ingress"]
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
        "policy_type": types,
        "order": order,
        "tier": tier,
        "namespace_selector": policy.get("namespace_selector") or None,
        "ingress": _normalize_rules(policy.get("ingress")),
        "egress": _normalize_rules(policy.get("egress")),
    }


def policy_identity(policy: Dict[str, Any]) -> Tuple[str, Optional[str], str]:
    """Calico identity: type + namespace (None for global) + name."""
    ptype = policy.get("type") or ""
    namespace = None if ptype == "GlobalNetworkPolicy" else (policy.get("namespace") or None)
    return (ptype, namespace, str(policy.get("name") or ""))


def policy_label(policy: Dict[str, Any]) -> str:
    namespace = policy.get("namespace")
    name = policy.get("name") or "(unnamed)"
    return f"{namespace}/{name}" if namespace else str(name)


def validate_policy_draft(draft: Dict[str, Any]) -> List[str]:
    """Return human-readable validation errors for a policy draft (empty = valid)."""
    errors: List[str] = []
    ptype = draft.get("type")
    if ptype not in ("NetworkPolicy", "GlobalNetworkPolicy"):
        errors.append("type must be NetworkPolicy or GlobalNetworkPolicy")
    if ptype == "NetworkPolicy" and not draft.get("namespace"):
        errors.append("namespace is required for a NetworkPolicy")
    if ptype == "GlobalNetworkPolicy" and draft.get("namespace"):
        errors.append("namespace must be empty for a GlobalNetworkPolicy")

    types = draft.get("policy_type") or []
    if not types:
        errors.append("policy_type must include Ingress and/or Egress")
    for t in types:
        if t not in ("Ingress", "Egress"):
            errors.append(f"invalid policy_type {t!r}")

    selector = draft.get("selector") or ""
    if isinstance(selector, str) and selector.strip() and not selector_is_supported(selector):
        errors.append(f"Unsupported selector syntax: {selector!r}")

    ns_selector = draft.get("namespace_selector")
    if ns_selector:
        if ptype != "GlobalNetworkPolicy":
            errors.append("namespace_selector is only valid for a GlobalNetworkPolicy")
        elif not selector_is_supported(ns_selector):
            errors.append(f"Unsupported namespace_selector syntax: {ns_selector!r}")

    for direction in ("ingress", "egress"):
        rules = draft.get(direction) or []
        if not isinstance(rules, list):
            errors.append(f"{direction} must be a list of rules")
            continue
        for idx, rule in enumerate(rules):
            label = f"{direction} rule #{idx + 1}"
            if not isinstance(rule, dict):
                errors.append(f"{label} must be an object")
                continue
            action = str(rule.get("action") or "Allow").strip().capitalize()
            if action not in _RULE_ACTIONS:
                errors.append(f"{label}: action must be Allow, Deny, Log or Pass")
            for block_name in ("source", "destination"):
                block = rule.get(block_name)
                if block is None:
                    continue
                if not isinstance(block, dict):
                    errors.append(f"{label}: {block_name} must be an object")
                    continue
                for key in ("selector", "notSelector", "namespaceSelector"):
                    sel = block.get(key)
                    if isinstance(sel, str) and sel.strip() and not selector_is_supported(sel):
                        errors.append(f"{label}: unsupported {block_name}.{key} selector: {sel!r}")
    return errors


def _policy_selects_pod(
    policy: Dict[str, Any],
    pod: Dict[str, Any],
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
) -> bool:
    ptype = policy.get("type")
    if ptype == "NetworkPolicy" and policy.get("namespace") != pod.get("namespace"):
        return False
    if ptype != "NetworkPolicy" and policy.get("namespace_selector"):
        namespace = pod.get("namespace", "")
        labels = dict((namespace_labels or {}).get(namespace) or {})
        labels.setdefault("projectcalico.org/name", namespace)
        if not calico_selector_matches(labels, policy["namespace_selector"]):
            return False
    return calico_selector_matches(pod.get("labels") or {}, policy.get("selector") or "")


def simulate_policy_change(
    pods: List[Dict[str, Any]],
    policies: List[Dict[str, Any]],
    draft: Dict[str, Any],
    namespace_labels: Optional[Dict[str, Dict[str, str]]] = None,
) -> Dict[str, Any]:
    """Simulate adding or replacing a policy and report the coverage delta.

    Args:
        pods: dicts with ``name``, ``namespace``, ``labels``.
        policies: current detailed policy dicts (``get_cni_policies_detailed``).
        draft: draft policy dict (validated by :func:`validate_policy_draft`).
        namespace_labels: optional namespace -> labels map for namespaceSelector.

    Returns:
        Dict with the draft policy summary, the pods it selects, the coverage
        change (newly covered / newly exposed / per-pod changes), before/after
        exposed counts, per-namespace summary and warnings.
    """
    draft_policy = normalize_policy(draft)
    current = [normalize_policy(p) for p in policies if isinstance(p, dict)]

    identities = {policy_identity(p) for p in current}
    replaces_existing = policy_identity(draft_policy) in identities

    after_policies = [p for p in current if policy_identity(p) != policy_identity(draft_policy)]
    after_policies.append(draft_policy)

    def _selection_map(policy_list: List[Dict[str, Any]]) -> Dict[Tuple[str, str], List[str]]:
        result: Dict[Tuple[str, str], List[str]] = {}
        for pod in pods:
            key = (pod.get("namespace", ""), pod.get("name", ""))
            result[key] = [
                policy_label(p)
                for p in policy_list
                if _policy_selects_pod(p, pod, namespace_labels)
            ]
        return result

    before = _selection_map(current)
    after = _selection_map(after_policies)

    selected_pods: List[Dict[str, str]] = []
    changes: List[Dict[str, Any]] = []
    newly_covered: List[Dict[str, str]] = []
    newly_exposed: List[Dict[str, str]] = []
    ns_summary: Dict[str, Dict[str, Any]] = {}
    exposed_before = 0
    exposed_after = 0

    for pod in pods:
        namespace = pod.get("namespace", "")
        name = pod.get("name", "")
        key = (namespace, name)
        ref = {"namespace": namespace, "pod_name": name}

        if _policy_selects_pod(draft_policy, pod, namespace_labels):
            selected_pods.append(ref)

        before_policies = before.get(key, [])
        after_policies_for_pod = after.get(key, [])
        before_exposed = len(before_policies) == 0
        after_exposed = len(after_policies_for_pod) == 0
        if before_exposed:
            exposed_before += 1
        if after_exposed:
            exposed_after += 1

        ns_entry = ns_summary.setdefault(
            namespace,
            {"namespace": namespace, "total": 0, "exposed_before": 0, "exposed_after": 0},
        )
        ns_entry["total"] += 1
        if before_exposed:
            ns_entry["exposed_before"] += 1
        if after_exposed:
            ns_entry["exposed_after"] += 1

        if before_exposed != after_exposed:
            change = "became_covered" if not after_exposed else "became_exposed"
            changes.append({
                "namespace": namespace,
                "pod_name": name,
                "change": change,
                "before_policies": before_policies,
                "after_policies": after_policies_for_pod,
            })
            (newly_covered if change == "became_covered" else newly_exposed).append(ref)

    warnings: List[str] = []
    for unsupported in find_unsupported_selectors(current):
        warnings.append(
            f"Policy '{unsupported['policy_name']}' uses selector syntax this tool cannot "
            "evaluate and is left out of the selection for that policy: "
            f"{unsupported['selector']}"
        )

    selected_pods.sort(key=lambda p: (p["namespace"], p["pod_name"]))
    changes.sort(key=lambda c: (c["namespace"], c["pod_name"]))
    newly_covered.sort(key=lambda p: (p["namespace"], p["pod_name"]))
    newly_exposed.sort(key=lambda p: (p["namespace"], p["pod_name"]))

    return {
        "policy": {
            "name": draft_policy["name"],
            "namespace": draft_policy["namespace"],
            "type": draft_policy["type"],
            "selector": draft_policy["selector"],
            "policy_type": draft_policy["policy_type"],
            "order": draft_policy["order"],
            "tier": draft_policy["tier"],
            "namespace_selector": draft_policy["namespace_selector"],
        },
        "replaces_existing": replaces_existing,
        "selected_pods": selected_pods,
        "selected_count": len(selected_pods),
        "newly_covered": newly_covered,
        "newly_covered_count": len(newly_covered),
        "newly_exposed": newly_exposed,
        "newly_exposed_count": len(newly_exposed),
        "changes": changes,
        "exposed_before": exposed_before,
        "exposed_after": exposed_after,
        "covered_before": len(pods) - exposed_before,
        "covered_after": len(pods) - exposed_after,
        "namespace_summary": sorted(ns_summary.values(), key=lambda e: e["namespace"]),
        "warnings": warnings,
    }
