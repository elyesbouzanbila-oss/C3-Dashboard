"""Static Calico policy verdict engine.

Answers one question without sending any traffic: for a source pod, a
target pod, a protocol and a port, do the Calico policies allow the
connection, and which rule decides it?

Calico evaluates a connection against two independent directions:

  - egress from the source pod (policies selecting the source, egress rules)
  - ingress to the target pod (policies selecting the target, ingress rules)

A direction with no selecting policy is allowed by default. A direction
with at least one selecting policy is allowed only by a matching Allow
rule; otherwise the implicit end-of-policy default denies the traffic.

Limitations
-----------
The evaluation is static and deliberately conservative about what it
claims. Features that cannot be evaluated from pod labels, pod IPs and
policy specs (tiers, L7 HTTP rules, serviceAccount peers, source ports,
named ports, notProtocol) are skipped and reported through ``warnings``.
"""

import ipaddress
from typing import Any, Dict, List, Optional, Tuple

from services.utils import calico_selector_matches, selector_is_supported

_PROTOCOL_NUMBERS = {
    "1": "ICMP",
    "6": "TCP",
    "17": "UDP",
    "58": "ICMPV6",
    "132": "SCTP",
}
_PROTOCOL_ALIASES = {
    "ICMP": "ICMP",
    "ICMPV6": "ICMPV6",
    "ICMP6": "ICMPV6",
    "TCP": "TCP",
    "UDP": "UDP",
    "SCTP": "SCTP",
}


def _norm_protocol(value: Any) -> Optional[str]:
    """Normalise a protocol name or number to TCP/UDP/ICMP/ICMPV6/SCTP."""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        raw = str(int(value))
    else:
        raw = str(value).strip().upper()
        if not raw:
            return None
    if raw.isdigit():
        return _PROTOCOL_NUMBERS.get(raw, raw)
    return _PROTOCOL_ALIASES.get(raw, raw)


def _policy_label(policy: Dict[str, Any]) -> str:
    """Human-readable policy name (namespace/name for namespaced policies)."""
    name = policy.get("name") or "(unnamed)"
    namespace = policy.get("namespace")
    return f"{namespace}/{name}" if namespace else str(name)


def _rule_action(rule: Dict[str, Any]) -> str:
    return str(rule.get("action") or "Allow").strip().capitalize()


def _policy_sort_key(policy: Dict[str, Any]) -> Tuple[int, float, str]:
    """Calico order: policies with ``order`` first (ascending), then by name."""
    name = str(policy.get("name") or "")
    order = policy.get("order")
    if order is None:
        return (1, 0.0, name)
    try:
        return (0, float(order), name)
    except (TypeError, ValueError):
        return (1, 0.0, name)


def _namespace_labels_for(namespace_labels: Optional[Dict[str, Dict[str, str]]], namespace: str) -> Dict[str, str]:
    labels = dict((namespace_labels or {}).get(namespace) or {})
    # Calico exposes the namespace name as projectcalico.org/name.
    labels.setdefault("projectcalico.org/name", namespace)
    return labels


def _namespace_selector_matches(
    policy: Dict[str, Any],
    namespace: str,
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
    warnings: List[str],
    seen_warnings: set,
) -> bool:
    selector = policy.get("namespace_selector")
    if not selector:
        return True
    if not selector_is_supported(selector):
        _warn(
            warnings,
            seen_warnings,
            f"Policy '{_policy_label(policy)}' uses a namespace selector this tool cannot evaluate: {selector}",
        )
        return False
    return calico_selector_matches(_namespace_labels_for(namespace_labels, namespace), selector)


def _warn(warnings: List[str], seen: set, message: str) -> None:
    if message not in seen:
        seen.add(message)
        warnings.append(message)


def _selector_matches_pod(
    policy: Dict[str, Any],
    selector: str,
    pod: Dict[str, Any],
    warnings: List[str],
    seen: set,
) -> bool:
    if not selector_is_supported(selector):
        _warn(
            warnings,
            seen,
            f"Policy '{_policy_label(policy)}' uses selector syntax this tool cannot evaluate: {selector}",
        )
        return False
    return calico_selector_matches(pod.get("labels") or {}, selector)


def _policy_selects_pod(
    policy: Dict[str, Any],
    pod: Dict[str, Any],
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
    warnings: List[str],
    seen: set,
) -> bool:
    """True when the policy's selector (and scope) covers the pod."""
    ptype = policy.get("type")
    # Namespaced NetworkPolicy only applies to pods in its own namespace.
    if ptype == "NetworkPolicy" and policy.get("namespace") != pod.get("namespace"):
        return False
    # GlobalNetworkPolicy may restrict its own scope with namespaceSelector.
    if ptype != "NetworkPolicy" and policy.get("namespace_selector"):
        if not _namespace_selector_matches(policy, pod.get("namespace", ""), namespace_labels, warnings, seen):
            return False
    selector = policy.get("selector") or ""
    return _selector_matches_pod(policy, selector, pod, warnings, seen)


def _policy_handles_direction(policy: Dict[str, Any], direction: str) -> bool:
    """True when the policy's ``types`` includes this direction."""
    types = policy.get("policy_type")
    if not types:
        # Calico / Kubernetes default when the type list is missing.
        types = ["Ingress"]
    return any(str(t).strip().lower() == direction for t in types)


def _port_matches(raw_ports: Any, port: Optional[int]) -> Tuple[bool, List[str]]:
    """Match a rule's destination ports against the queried port.

    Returns ``(matched, named_ports)``. ``named_ports`` lists port entries
    that are names (not numbers or ranges) and therefore cannot be checked
    statically.
    """
    if not raw_ports or port is None:
        return True, []
    named: List[str] = []
    for entry in raw_ports:
        if isinstance(entry, bool):
            continue
        if isinstance(entry, (int, float)):
            if int(entry) == port:
                return True, []
            continue
        text = str(entry).strip()
        if text.isdigit():
            if int(text) == port:
                return True, []
            continue
        if ":" in text:
            lo_text, _, hi_text = text.partition(":")
            if lo_text.strip().isdigit() and hi_text.strip().isdigit():
                if int(lo_text) <= port <= int(hi_text):
                    return True, []
                continue
        if text:
            named.append(text)
    return False, named


def _format_ports(raw_ports: Any, protocol: Any) -> List[str]:
    proto = _norm_protocol(protocol)
    out: List[str] = []
    for entry in raw_ports or []:
        if isinstance(entry, (int, float)) and not isinstance(entry, bool):
            text = str(int(entry))
        else:
            text = str(entry)
        out.append(f"{text}/{proto.lower()}" if proto else text)
    return out


def _ip_in_nets(ip: Optional[str], nets: List[Any]) -> bool:
    if not ip:
        return False
    try:
        addr = ipaddress.ip_address(str(ip))
    except ValueError:
        return False
    for net in nets:
        try:
            if addr in ipaddress.ip_network(str(net), strict=False):
                return True
        except ValueError:
            continue
    return False


def _peer_matches(
    policy: Dict[str, Any],
    block: Dict[str, Any],
    peer_pod: Dict[str, Any],
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
    direction: str,
    warnings: List[str],
    seen: set,
) -> bool:
    """True when a rule's source/destination peer block matches the other pod."""
    if not block:
        return True

    selector = block.get("selector")
    ns_selector = block.get("namespaceSelector")
    nets = block.get("nets") or []
    not_selector = block.get("notSelector")
    not_nets = block.get("notNets") or []
    service_accounts = block.get("serviceAccounts")

    has_selector = isinstance(selector, str) and selector.strip() != ""
    has_ns_selector = isinstance(ns_selector, str) and ns_selector.strip() != ""
    has_nets = bool(nets)
    has_service_accounts = bool(service_accounts)

    label = _policy_label(policy)
    if has_service_accounts:
        _warn(
            warnings,
            seen,
            f"Policy '{label}' uses serviceAccounts in a {direction.capitalize()} rule; not evaluated.",
        )

    if not (has_selector or has_ns_selector or has_nets or has_service_accounts):
        # Only negative matchers (and maybe ports) — matches all peers first.
        positive_match = True
    else:
        selector_part = False
        if has_selector or has_ns_selector:
            in_scope = True
            # A namespaced policy's peer selectors only see its own namespace.
            if policy.get("type") == "NetworkPolicy" and peer_pod.get("namespace") != policy.get("namespace"):
                in_scope = False
            if in_scope:
                sel_ok = True
                if has_selector:
                    sel_ok = _selector_matches_pod(policy, selector, peer_pod, warnings, seen)
                ns_ok = True
                if has_ns_selector:
                    ns_labels = _namespace_labels_for(namespace_labels, peer_pod.get("namespace", ""))
                    if selector_is_supported(ns_selector):
                        ns_ok = calico_selector_matches(ns_labels, ns_selector)
                    else:
                        _warn(
                            warnings,
                            seen,
                            f"Policy '{label}' uses a namespace selector this tool cannot evaluate: {ns_selector}",
                        )
                        ns_ok = False
                selector_part = sel_ok and ns_ok

        net_part = False
        if has_nets:
            if _ip_in_nets(peer_pod.get("pod_ip"), nets):
                net_part = True
            elif not peer_pod.get("pod_ip"):
                _warn(
                    warnings,
                    seen,
                    f"Policy '{label}' matches peers by IP range, but pod "
                    f"'{peer_pod.get('namespace')}/{peer_pod.get('name')}' has no IP; CIDR rule skipped.",
                )

        positive_match = selector_part or net_part

    if not positive_match:
        return False

    # Negative matchers narrow the match.
    if isinstance(not_selector, str) and not_selector.strip():
        if _selector_matches_pod(policy, not_selector, peer_pod, warnings, seen):
            return False
    if not_nets and _ip_in_nets(peer_pod.get("pod_ip"), not_nets):
        return False
    return True


def _rule_matches(
    policy: Dict[str, Any],
    rule: Dict[str, Any],
    direction: str,
    peer_pod: Dict[str, Any],
    protocol: Optional[str],
    port: Optional[int],
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
    warnings: List[str],
    seen: set,
) -> bool:
    """True when a single rule matches the queried traffic."""
    label = _policy_label(policy)
    cap_dir = direction.capitalize()

    if rule.get("http"):
        _warn(warnings, seen, f"Policy '{label}' has an L7 HTTP {cap_dir} rule; not evaluated.")
        return False
    if rule.get("notProtocol") is not None:
        _warn(warnings, seen, f"Policy '{label}' uses notProtocol in a {cap_dir} rule; not evaluated.")
        return False

    # Protocol: absent rule protocol means any protocol.
    rule_proto = _norm_protocol(rule.get("protocol"))
    if protocol is not None and rule_proto is not None and rule_proto != protocol:
        return False

    # Source ports cannot be checked: the source port is not known.
    if direction == "ingress":
        source_block = rule.get("source") or {}
        if source_block.get("ports"):
            _warn(warnings, seen, f"Policy '{label}' restricts source ports in an Ingress rule; not evaluated.")
            return False

    # Destination ports apply on the destination pod in both directions.
    dest_ports = (rule.get("destination") or {}).get("ports") or []
    port_ok, named = _port_matches(dest_ports, port)
    if named:
        _warn(
            warnings,
            seen,
            f"Policy '{label}' uses named port {named[0]!r} in a {cap_dir} rule; not evaluated.",
        )
    if not port_ok:
        return False

    peer_block = rule.get("source") if direction == "ingress" else rule.get("destination")
    return _peer_matches(
        policy, peer_block or {}, peer_pod, namespace_labels, direction, warnings, seen
    )


def _deciding_rule(policy: Dict[str, Any], rule: Dict[str, Any], direction: str, index: int) -> Dict[str, Any]:
    peer_block = (rule.get("source") if direction == "ingress" else rule.get("destination")) or {}
    return {
        "policy_name": policy.get("name"),
        "policy_namespace": policy.get("namespace"),
        "policy_type": policy.get("type"),
        "policy_order": policy.get("order"),
        "direction": direction.capitalize(),
        "index": index,
        "action": _rule_action(rule),
        "protocol": _norm_protocol(rule.get("protocol")),
        "ports": _format_ports((rule.get("destination") or {}).get("ports") or [], rule.get("protocol")),
        "peer_selector": peer_block.get("selector") or None,
        "peer_namespace_selector": peer_block.get("namespaceSelector") or None,
        "peer_nets": list(peer_block.get("nets") or []),
    }


def _evaluate_direction(
    pod: Dict[str, Any],
    peer_pod: Dict[str, Any],
    policies: List[Dict[str, Any]],
    direction: str,
    protocol: Optional[str],
    port: Optional[int],
    namespace_labels: Optional[Dict[str, Dict[str, str]]],
    warnings: List[str],
    seen: set,
) -> Dict[str, Any]:
    cap_dir = direction.capitalize()

    applicable = [
        policy
        for policy in policies
        if _policy_selects_pod(policy, pod, namespace_labels, warnings, seen)
        and _policy_handles_direction(policy, direction)
    ]
    applicable.sort(key=_policy_sort_key)

    selecting_policies = [
        {"name": p.get("name"), "namespace": p.get("namespace"), "type": p.get("type")}
        for p in applicable
    ]

    if not applicable:
        return {
            "direction": cap_dir,
            "allowed": True,
            "outcome": "allowed_by_default",
            "summary": (
                f"No policy selects {pod.get('namespace')}/{pod.get('name')} for {direction}; "
                "Calico's default allows this traffic."
            ),
            "deciding_rule": None,
            "selecting_policies": [],
        }

    for policy in applicable:
        label = _policy_label(policy)
        tier = policy.get("tier")
        if tier and tier != "default":
            _warn(
                warnings,
                seen,
                f"Policy '{label}' is in tier '{tier}'; tier order is not evaluated.",
            )
        for idx, rule in enumerate(policy.get(direction) or []):
            if not isinstance(rule, dict):
                continue
            if not _rule_matches(
                policy, rule, direction, peer_pod, protocol, port, namespace_labels, warnings, seen
            ):
                continue

            action = _rule_action(rule)
            if action == "Allow":
                return {
                    "direction": cap_dir,
                    "allowed": True,
                    "outcome": "allowed_by_rule",
                    "summary": f"Allowed by policy '{label}', {cap_dir} rule #{idx + 1}.",
                    "deciding_rule": _deciding_rule(policy, rule, direction, idx),
                    "selecting_policies": selecting_policies,
                }
            if action == "Deny":
                return {
                    "direction": cap_dir,
                    "allowed": False,
                    "outcome": "denied_by_rule",
                    "summary": f"Denied by policy '{label}', {cap_dir} rule #{idx + 1}.",
                    "deciding_rule": _deciding_rule(policy, rule, direction, idx),
                    "selecting_policies": selecting_policies,
                }
            if action == "Pass":
                _warn(
                    warnings,
                    seen,
                    f"Policy '{label}' {cap_dir} rule #{idx + 1} matched with action Pass; "
                    "evaluation continues with the next policy (tiers are not modelled).",
                )
                break
            if action == "Log":
                continue
            _warn(
                warnings,
                seen,
                f"Policy '{label}' {cap_dir} rule #{idx + 1} has unknown action {action!r}; skipped.",
            )

    count = len(applicable)
    return {
        "direction": cap_dir,
        "allowed": False,
        "outcome": "denied_by_default",
        "summary": (
            f"Selected by {count} {cap_dir.lower()} polic{'y' if count == 1 else 'ies'}, "
            "but no rule allowed the traffic; the implicit end-of-policy default denies it."
        ),
        "deciding_rule": None,
        "selecting_policies": selecting_policies,
    }


def evaluate_policy_verdict(
    source_pod: Dict[str, Any],
    target_pod: Dict[str, Any],
    policies: List[Dict[str, Any]],
    protocol: Optional[str] = "TCP",
    port: Optional[int] = 80,
    namespace_labels: Optional[Dict[str, Dict[str, str]]] = None,
) -> Dict[str, Any]:
    """Evaluate whether the Calico policies allow traffic from source to target.

    Args:
        source_pod: dict with ``name``, ``namespace``, ``labels``, ``pod_ip``.
        target_pod: same shape as ``source_pod``.
        policies: detailed policy dicts (see ``get_cni_policies_detailed``)
            with ``ingress`` / ``egress`` rule lists, ``policy_type``,
            ``order`` and optional ``tier`` / ``namespace_selector``.
        protocol: requested protocol (TCP, UDP, ICMP, ICMPv6, SCTP, or
            None / "ANY" for any protocol).
        port: destination port, or None for any port.
        namespace_labels: optional map namespace -> labels. The pseudo label
            ``projectcalico.org/name`` is always available.

    Returns:
        Dict with the overall verdict (``allowed`` / ``verdict``), the result
        of each direction (``directions.egress`` / ``directions.ingress``)
        including the deciding rule, and ``warnings`` for anything skipped.
    """
    warnings: List[str] = []
    seen: set = set()

    requested_protocol = _norm_protocol(protocol)
    if requested_protocol in ("ANY", ""):
        requested_protocol = None
    effective_port = port
    if requested_protocol in ("ICMP", "ICMPV6"):
        # ICMP has no ports; rule port constraints do not apply.
        effective_port = None

    egress = _evaluate_direction(
        source_pod,
        target_pod,
        policies,
        "egress",
        requested_protocol,
        effective_port,
        namespace_labels,
        warnings,
        seen,
    )
    ingress = _evaluate_direction(
        target_pod,
        source_pod,
        policies,
        "ingress",
        requested_protocol,
        effective_port,
        namespace_labels,
        warnings,
        seen,
    )

    allowed = bool(egress["allowed"] and ingress["allowed"])

    def _pod_info(pod: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "name": pod.get("name"),
            "namespace": pod.get("namespace"),
            "labels": pod.get("labels") or {},
            "pod_ip": pod.get("pod_ip"),
        }

    return {
        "source": _pod_info(source_pod),
        "target": _pod_info(target_pod),
        "protocol": requested_protocol or "ANY",
        "port": effective_port,
        "allowed": allowed,
        "verdict": "Allowed" if allowed else "Denied",
        "directions": {"egress": egress, "ingress": ingress},
        "warnings": warnings,
    }
