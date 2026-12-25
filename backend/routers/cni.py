"""CNI (Calico) diagnostic endpoints."""

import asyncio
import os
import re
import uuid
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from slowapi import Limiter

from config import Settings
from dependencies import get_k8s_client, get_settings_dep, fallback_response, is_mock_mode, real_client_ip
from models.mock_data import (
    MOCK_BGP_PEERS,
    MOCK_CALICO_NODES,
    MOCK_CNI_POLICIES,
    MOCK_CNI_POLICY_DETAILS,
    MOCK_FELIX_METRICS,
    MOCK_IPAM_BLOCKS,
    MOCK_IP_POOLS,
    MOCK_STALE_IPAM_BLOCKS,
)
from routers.config import _raise_k8s_error, require_super_user
from services import calico_service
from services.felix_metrics_service import get_felix_metrics, get_felix_metrics_time_series
from services.logging_service import get_logger

logger = get_logger(__name__)

# ── Security configuration ──────────────────────────────────────
# Namespace whitelist for the diagnostics endpoint (ephemeral pod creation).
# Only namespaces in this list are allowed as source/target for connectivity tests.
# Set via env var DIAG_NAMESPACE_WHITELIST (comma-separated, defaults to "default,k8s-dashboard").
_DIAG_NS_WHITELIST = frozenset(
    ns.strip()
    for ns in os.getenv("DIAG_NAMESPACE_WHITELIST", "default,k8s-dashboard").split(",")
    if ns.strip()
)

# Rate limiter for the diagnostics POST endpoint: 10 requests/minute per IP
# to prevent creating a flood of ephemeral pods. Keyed on the real client IP
# (not X-Forwarded-For) so the counter cannot be reset by header rotation.
diag_limiter = Limiter(key_func=real_client_ip)


# RFC 1123 subdomain: lowercase alphanumeric, hyphens, max 253 chars, start/end with alphanumeric
_NAME_RE = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")


def _validate_k8s_name(value: str, field: str) -> str:
    """Validate that a Kubernetes resource name conforms to RFC 1123 subdomain."""
    if not value or len(value) > 253 or not _NAME_RE.match(value):
        raise HTTPException(status_code=400, detail=f"Invalid {field}: {value!r}")
    return value


def _validate_diag_namespace(ns: str, field: str) -> str:
    """Validate that a namespace is in the diagnostics whitelist."""
    _validate_k8s_name(ns, field)
    if ns not in _DIAG_NS_WHITELIST:
        raise HTTPException(
            status_code=403,
            detail=f"Namespace {ns!r} is not in the diagnostics whitelist "
                   f"(allowed: {', '.join(sorted(_DIAG_NS_WHITELIST))})",
        )
    return ns


router = APIRouter(prefix="/api/cni", tags=["CNI / Calico"])


@router.get("/nodes")
async def list_cni_nodes(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Per-node Calico agent status (Felix ready, BIRD/BGP ready, IP, uptime)."""
    try:
        data = await calico_service.get_calico_nodes(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI nodes failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_CALICO_NODES},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


@router.get("/bgp-peers")
async def list_bgp_peers(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """BGP peer list with session state per node."""
    try:
        data = await calico_service.get_bgp_peers(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI BGP peers failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_BGP_PEERS},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


class StaleBlockReleaseRequest(BaseModel):
    names: list[str] = Field(default_factory=list, max_length=500)
    all: bool = False


@router.get("/ipam/stale-blocks")
async def list_stale_ipamblocks(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """IPAM blocks with no allocations and no pod endpoints in their CIDR."""
    try:
        data = await calico_service.get_stale_ipamblocks(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI stale IPAM blocks failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_STALE_IPAM_BLOCKS},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


@router.post("/ipam/stale-blocks/release")
async def release_stale_ipamblocks(
    body: StaleBlockReleaseRequest,
    api_client=Depends(get_k8s_client),
    _su: str = Depends(require_super_user),
) -> Dict[str, Any]:
    """Release stale IPAM blocks (admin only, audited by require_super_user).

    Only blocks that are still stale are deleted; any requested name that has
    allocations or pod endpoints is skipped and reported back.
    """
    if not body.all and not body.names:
        raise HTTPException(
            status_code=400,
            detail="Provide block names to release or set all=true",
        )
    try:
        data = await calico_service.release_stale_ipamblocks(
            api_client, names=body.names, release_all=body.all
        )
        return {"status": "success", "data": data}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as e:
        logger.warning(f"CNI stale IPAM release failed: {e}")
        return fallback_response(
            {
                "status": "mock",
                "data": {
                    "released": list(body.names),
                    "released_count": len(body.names),
                    "skipped": [],
                    "skipped_count": 0,
                    "errors": [],
                    "stale_count": len(body.names),
                },
            },
            {
                "status": "error",
                "data": {
                    "released": [],
                    "released_count": 0,
                    "skipped": list(body.names),
                    "skipped_count": len(body.names),
                    "errors": [],
                    "stale_count": 0,
                },
                "error": "Request failed — see server logs for details",
            },
        )


@router.get("/ippools")
async def list_ip_pools(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """IP pool definitions (CIDR, mode, disabled, NAT outgoing)."""
    try:
        data = await calico_service.get_ip_pools(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI IP pools failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_IP_POOLS},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


@router.get("/ipam/utilization")
async def ipam_utilization(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Allocated vs. free IPs per pool / per node block."""
    try:
        data = await calico_service.get_ipam_utilization(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI IPAM utilization failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_IPAM_BLOCKS},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


@router.get("/policies")
async def list_cni_policies(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """All NetworkPolicy + GlobalNetworkPolicy, which pods/namespaces they select."""
    if is_mock_mode():
        return {"status": "mock", "data": MOCK_CNI_POLICIES}
    try:
        data = await calico_service.get_cni_policies(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI policies failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_CNI_POLICIES},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


@router.get("/policies/coverage")
async def policy_coverage(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Per-pod policy coverage: which policies select each pod.

    Surfaces pods with no NetworkPolicy selecting them ("exposed" pods)
    that accept traffic from anywhere by default in Calico's allow-all
    default behavior.
    """
    try:
        # Fetch pods, policies and namespace labels in parallel
        from services.network_service import get_namespace_labels, get_pods
        from services.utils import compute_policy_coverage, find_unsupported_selectors

        pods, policies_raw, namespace_labels = await asyncio.gather(
            get_pods(api_client),
            calico_service.get_cni_policies(api_client),
            get_namespace_labels(api_client),
        )

        # Convert PodNetwork models to dicts
        pod_dicts = [
            {
                "name": p.name,
                "namespace": p.namespace,
                "labels": p.labels,
            }
            for p in pods
        ]

        data = compute_policy_coverage(pod_dicts, policies_raw, namespace_labels)
        response: Dict[str, Any] = {"status": "success", "data": data}

        # Policies whose selector syntax this analyzer can't evaluate are
        # surfaced explicitly so the UI can warn about them by name instead
        # of silently misclassifying their coverage.
        unsupported = find_unsupported_selectors(policies_raw)
        if unsupported:
            response["unsupported_selectors"] = unsupported

        return response
    except Exception as e:
        logger.warning(f"Policy coverage failed: {e}")
        from models.mock_data import MOCK_COVERAGE
        return fallback_response(
            {"status": "mock", "data": MOCK_COVERAGE},
            {"status": "error", "data": [], "error": "Request failed — see server logs for details"},
        )


@router.get("/policy-matrix")
async def policy_matrix(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Policy ↔ pod matrix: per-pod workload endpoint state + per-policy impact.

    Two views from one engine (services/policy_engine.py):
      - ``workload_endpoints`` — per-pod: selecting policies, exposure,
        interface status, per-direction rule digest
      - ``policy_impacts`` — per-policy: selected pods + rule-by-rule breakdown
    """
    try:
        from services.network_service import get_namespace_labels, get_pods
        from services.policy_engine import compute_policy_impact, compute_workload_endpoints

        pods, policies, namespace_labels = await asyncio.gather(
            get_pods(api_client),
            calico_service.get_cni_policies_detailed(api_client),
            get_namespace_labels(api_client),
        )

        pod_dicts = [
            {
                "name": p.name,
                "namespace": p.namespace,
                "labels": p.labels,
                "node_name": p.node_name,
                "pod_ip": p.pod_ip,
                "phase": p.phase,
            }
            for p in pods
        ]

        data = {
            "workload_endpoints": compute_workload_endpoints(pod_dicts, policies, namespace_labels),
            "policy_impacts": compute_policy_impact(policies, pod_dicts, namespace_labels),
        }
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"Policy matrix failed: {e}")
        from models.mock_data import build_mock_policy_matrix
        return fallback_response(
            {"status": "mock", "data": build_mock_policy_matrix()},
            {
                "status": "error",
                "data": {"workload_endpoints": [], "policy_impacts": []},
                "error": "Request failed — see server logs for details",
            },
        )


_VERDICT_PROTOCOLS = frozenset({"TCP", "UDP", "ICMP", "ICMPV6", "ICMP6", "SCTP", "ANY"})


@router.get("/policy-verdict")
async def policy_verdict(
    source_namespace: str = Query(..., description="Source pod namespace"),
    source_pod: str = Query(..., description="Source pod name"),
    target_namespace: str = Query(..., description="Target pod namespace"),
    target_pod: str = Query(..., description="Target pod name"),
    protocol: str = Query("TCP", description="TCP, UDP, ICMP, ICMPv6, SCTP, or ANY"),
    port: Optional[int] = Query(None, ge=1, le=65535, description="Destination port"),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Static policy verdict between two pods: allowed or denied, and which rule decides.

    Read-only: no test pods are created and no traffic is sent. Evaluates the
    egress rules of policies selecting the source pod and the ingress rules of
    policies selecting the target pod, in Calico order.
    """
    _validate_k8s_name(source_namespace, "source_namespace")
    _validate_k8s_name(source_pod, "source_pod")
    _validate_k8s_name(target_namespace, "target_namespace")
    _validate_k8s_name(target_pod, "target_pod")

    normalized_protocol = protocol.strip().upper() or "ANY"
    if normalized_protocol not in _VERDICT_PROTOCOLS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported protocol: {protocol!r} (use TCP, UDP, ICMP, ICMPv6, SCTP, or ANY)",
        )
    effective_port = None if normalized_protocol in ("ICMP", "ICMPV6", "ICMP6") else port

    try:
        from services.policy_verdict import evaluate_policy_verdict

        pod_dicts, policies, ns_labels = await _load_pods_policies(api_client)
        source = next(
            (p for p in pod_dicts if p["namespace"] == source_namespace and p["name"] == source_pod),
            None,
        )
        if source is None:
            raise HTTPException(status_code=404, detail=f"Source pod {source_namespace}/{source_pod} not found")
        target = next(
            (p for p in pod_dicts if p["namespace"] == target_namespace and p["name"] == target_pod),
            None,
        )
        if target is None:
            raise HTTPException(status_code=404, detail=f"Target pod {target_namespace}/{target_pod} not found")

        data = evaluate_policy_verdict(
            source,
            target,
            policies,
            protocol=normalized_protocol,
            port=effective_port,
            namespace_labels=ns_labels,
        )
        return {"status": "success", "data": data}
    except HTTPException:
        raise
    except Exception as e:
        logger.warning(f"Policy verdict failed: {e}")
        from models.mock_data import build_mock_policy_verdict

        mock = build_mock_policy_verdict(
            source_namespace,
            source_pod,
            target_namespace,
            target_pod,
            protocol=normalized_protocol,
            port=effective_port,
        )
        if mock is not None:
            return fallback_response(
                {"status": "mock", "data": mock},
                {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
            )
        return fallback_response(
            {"status": "mock", "data": None, "error": "Pod not found in demo data"},
            {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
        )


# ─── Policy what-if simulator, apply, baseline and drift ──────────

class PolicyDraft(BaseModel):
    """Draft Calico policy used by the simulator and the apply step."""

    name: str = Field(..., min_length=1, max_length=253, pattern=r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
    type: Literal["NetworkPolicy", "GlobalNetworkPolicy"] = "GlobalNetworkPolicy"
    namespace: Optional[str] = Field(None, max_length=63, pattern=r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
    selector: str = Field("", max_length=2048)
    order: Optional[float] = None
    tier: Optional[str] = Field(None, max_length=63)
    namespace_selector: Optional[str] = Field(None, max_length=2048)
    policy_type: List[Literal["Ingress", "Egress"]] = Field(default_factory=lambda: ["Ingress"], min_length=1)
    ingress: List[Dict[str, Any]] = Field(default_factory=list)
    egress: List[Dict[str, Any]] = Field(default_factory=list)


def _validated_draft(draft: PolicyDraft) -> Dict[str, Any]:
    """Check name, scope and selector syntax; return the normalized draft dict."""
    from services.policy_simulator import normalize_policy, validate_policy_draft

    _validate_k8s_name(draft.name, "name")
    data = draft.model_dump()
    if draft.namespace:
        _validate_k8s_name(draft.namespace, "namespace")
    errors = validate_policy_draft(data)
    if errors:
        raise HTTPException(status_code=400, detail="; ".join(errors))
    return normalize_policy(data)


async def _load_pods_policies(api_client):
    """Fetch pods, detailed policies and namespace labels from the cluster."""
    from services.network_service import get_namespace_labels, get_pods

    pods, policies, ns_labels = await asyncio.gather(
        get_pods(api_client),
        calico_service.get_cni_policies_detailed(api_client),
        get_namespace_labels(api_client),
    )
    pod_dicts = [
        {
            "name": p.name,
            "namespace": p.namespace,
            "labels": p.labels or {},
            "pod_ip": p.pod_ip,
            "node_name": p.node_name,
            "phase": p.phase,
        }
        for p in pods
    ]
    return pod_dicts, policies, ns_labels


@router.post("/policies/simulate")
async def simulate_policy_endpoint(
    draft: PolicyDraft,
    _su=Depends(require_super_user),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Simulate a draft policy (admin only, read-only): who it selects and how
    coverage changes if it replaces an existing policy or adds a new one."""
    from services.policy_simulator import simulate_policy_change

    normalized = _validated_draft(draft)
    if is_mock_mode():
        from models.mock_data import build_mock_policy_simulation
        return {"status": "mock", "data": build_mock_policy_simulation(normalized)}
    try:
        pods, policies, ns_labels = await _load_pods_policies(api_client)
        data = simulate_policy_change(pods, policies, normalized, namespace_labels=ns_labels)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"Policy simulation failed: {e}")
        from models.mock_data import build_mock_policy_simulation

        return fallback_response(
            {"status": "mock", "data": build_mock_policy_simulation(normalized)},
            {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
        )


class PolicyRef(BaseModel):
    """Identity of an existing Calico policy (used to simulate removing it)."""

    name: str = Field(..., min_length=1, max_length=253, pattern=r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
    type: Literal["NetworkPolicy", "GlobalNetworkPolicy"] = "GlobalNetworkPolicy"
    namespace: Optional[str] = Field(None, max_length=63, pattern=r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")


@router.post("/policies/simulate-removal")
async def simulate_policy_removal_endpoint(
    ref: PolicyRef,
    _su=Depends(require_super_user),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Simulate removing an existing policy (admin only, read-only): who becomes
    exposed or covered if the policy is deleted from the cluster."""
    from services.policy_simulator import normalize_policy, simulate_policy_removal

    _validate_k8s_name(ref.name, "name")
    if ref.namespace:
        _validate_k8s_name(ref.namespace, "namespace")
    if ref.type == "NetworkPolicy" and not ref.namespace:
        raise HTTPException(status_code=400, detail="namespace is required for a NetworkPolicy")
    if ref.type == "GlobalNetworkPolicy" and ref.namespace:
        raise HTTPException(status_code=400, detail="namespace must be empty for a GlobalNetworkPolicy")
    target = normalize_policy({"name": ref.name, "type": ref.type, "namespace": ref.namespace})
    if is_mock_mode():
        from models.mock_data import build_mock_policy_removal
        return {"status": "mock", "data": build_mock_policy_removal(target)}
    try:
        pods, policies, ns_labels = await _load_pods_policies(api_client)
        data = simulate_policy_removal(pods, policies, target, namespace_labels=ns_labels)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"Policy removal simulation failed: {e}")
        from models.mock_data import build_mock_policy_removal

        return fallback_response(
            {"status": "mock", "data": build_mock_policy_removal(target)},
            {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
        )


@router.post("/policies/apply")
async def apply_policy_endpoint(
    draft: PolicyDraft,
    _su=Depends(require_super_user),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Create or replace the draft Calico policy (admin only, audited).

    The require_super_user dependency records the attempt and its outcome in
    the audit log with the policy name as the target.
    """
    from services import config_service

    normalized = _validated_draft(draft)
    if api_client is None:
        raise HTTPException(status_code=503, detail="Kubernetes API not available")
    try:
        await config_service.apply_calico_policy(api_client, normalized)
        return {
            "status": "success",
            "data": {
                "name": normalized["name"],
                "namespace": normalized["namespace"],
                "type": normalized["type"],
                "applied": True,
            },
        }
    except Exception as e:
        _raise_k8s_error(e, f"Apply policy {normalized['name']}")


@router.get("/policies/draft")
async def get_policy_draft_endpoint(
    name: str = Query(..., description="Policy name"),
    type: Literal["NetworkPolicy", "GlobalNetworkPolicy"] = Query("GlobalNetworkPolicy"),
    namespace: Optional[str] = Query(None, description="Policy namespace (NetworkPolicy only)"),
    _su=Depends(require_super_user),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Load an existing policy as an editable draft (admin only)."""
    from services.policy_simulator import normalize_policy

    _validate_k8s_name(name, "name")
    if namespace:
        _validate_k8s_name(namespace, "namespace")
    expected_ns = namespace if type == "NetworkPolicy" else None
    if is_mock_mode():
        policies = MOCK_CNI_POLICY_DETAILS
    else:
        try:
            policies = await calico_service.get_cni_policies_detailed(api_client)
        except Exception as e:
            logger.warning(f"Load policy draft failed: {e}")
            return fallback_response(
                {"status": "mock", "data": None, "error": "Policy not found in demo data"},
                {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
            )
    for policy in policies:
        if (
            policy.get("name") == name
            and policy.get("type") == type
            and (policy.get("namespace") or None) == expected_ns
        ):
            return {"status": "success", "data": normalize_policy(policy)}
    raise HTTPException(status_code=404, detail=f"Policy {name} not found")


async def _current_policies_for_baseline(api_client) -> List[Dict[str, Any]]:
    """Current policies; demo policies in mock mode; raises when live data fails."""
    if is_mock_mode():
        return MOCK_CNI_POLICY_DETAILS
    return await calico_service.get_cni_policies_detailed(api_client)


@router.post("/policies/baseline")
async def save_policy_baseline_endpoint(
    _su=Depends(require_super_user),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Save the current policies as the drift baseline (admin only, audited)."""
    from services import policy_baseline

    try:
        policies = await _current_policies_for_baseline(api_client)
        meta = policy_baseline.save_baseline(policies, saved_by=_su)
        return {"status": "success", "data": meta}
    except Exception as e:
        logger.warning(f"Save policy baseline failed: {e}")
        _raise_k8s_error(e, "Save policy baseline")


@router.delete("/policies/baseline")
async def delete_policy_baseline_endpoint(
    _su=Depends(require_super_user),
) -> Dict[str, Any]:
    """Delete the saved policy baseline (admin only, audited)."""
    from services import policy_baseline

    try:
        deleted = policy_baseline.delete_baseline()
        return {"status": "success", "data": {"deleted": deleted}}
    except Exception as e:
        logger.warning(f"Delete policy baseline failed: {e}")
        raise HTTPException(status_code=503, detail="Policy baseline could not be deleted")


@router.get("/policies/drift")
async def policy_drift_endpoint(
    baseline_at: Optional[str] = Query(None, description="Compare with this saved snapshot (saved_at)"),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Compare a saved baseline snapshot with the current policies.

    Read-only. Uses the latest baseline unless ``baseline_at`` picks an older
    snapshot from the history. Returns ``has_baseline: false`` when none was
    saved yet.
    """
    from services import policy_baseline
    from services.policy_baseline import BaselineStoreError, compute_policy_drift

    try:
        stored = policy_baseline.load_baseline()
    except BaselineStoreError as e:
        logger.warning(f"Policy baseline unreadable: {e}")
        raise HTTPException(status_code=503, detail="Policy baseline is unavailable")

    if stored is None:
        return {
            "status": "success",
            "data": {"has_baseline": False, "baseline": None, "history": [], "drift": None},
        }

    selected = policy_baseline.select_baseline(stored, baseline_at)
    if selected is None:
        raise HTTPException(status_code=404, detail="Baseline snapshot not found")
    baseline_meta = {
        "saved_at": selected.get("saved_at"),
        "saved_by": selected.get("saved_by"),
        "policy_count": selected.get("policy_count", len(selected.get("policies") or [])),
    }
    history = policy_baseline.list_snapshots(stored)
    try:
        current = await _current_policies_for_baseline(api_client)
        drift = compute_policy_drift(selected.get("policies") or [], current)
        return {
            "status": "success",
            "data": {
                "has_baseline": True,
                "baseline": baseline_meta,
                "history": history,
                "drift": drift,
            },
        }
    except Exception as e:
        logger.warning(f"Policy drift failed: {e}")
        return {
            "status": "error",
            "data": None,
            "error": "Request failed — see server logs for details",
        }


@router.get("/topology")
async def cni_topology(
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Node-to-node BGP mesh + pod overlay topology."""
    try:
        data = await calico_service.get_cni_topology(api_client)
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"CNI topology failed: {e}")
        from models.mock_data import build_mock_topology
        mock = build_mock_topology()
        return fallback_response(
            {"status": "mock", "data": mock},
            {"status": "error", "data": {"nodes": [], "edges": []}, "error": "Request failed — see server logs for details"},
        )


@router.get("/metrics/felix")
async def felix_metrics(
    include_series: bool = Query(False, description="Include time-series data for the past hour"),
    settings: Settings = Depends(get_settings_dep),
) -> Dict[str, Any]:
    """Felix performance counters: policy evaluations, dropped packets, denied connections, BGP sessions."""
    try:
        gauges = await get_felix_metrics(settings)
        response: Dict[str, Any] = {"status": "success", "data": gauges}

        if include_series:
            series = await get_felix_metrics_time_series(settings)
            response["time_series"] = series

        return response
    except Exception as e:
        logger.warning(f"Felix metrics query failed: {e}")
        return fallback_response(
            {"status": "mock", "data": MOCK_FELIX_METRICS, **({"time_series": {}} if include_series else {})},
            {"status": "error", "data": {}, **({"time_series": {}} if include_series else {}), "error": "Request failed — see server logs for details"},
        )


@router.post("/diagnostics/connectivity")
@diag_limiter.limit("10/minute")
async def connectivity_diagnostics(
    request: Request,
    source_pod: str = Query(..., description="Source pod name"),
    source_namespace: str = Query("default", description="Source pod namespace"),
    target_pod: Optional[str] = Query(None, description="Target pod name"),
    target_service: Optional[str] = Query(None, description="Target service name"),
    target_namespace: str = Query("default", description="Target namespace"),
    target_port: int = Query(80, description="Target port to test"),
    timeout_seconds: int = Query(30, description="Max time to wait for diagnostic pod (5-60)"),
    api_client=Depends(get_k8s_client),
    _su=Depends(require_super_user),
) -> Dict[str, Any]:
    """On-demand connectivity test between pods / services.

    Creates an ephemeral diagnostic pod in the source namespace that
    uses `nc` (netcat) to test TCP connectivity to the target.
    The pod is automatically deleted after the test completes.

    **Security:**
    - Requires a valid super-user session token (X-Super-User-Token)
    - Rate-limited to 10 requests/minute per IP
    - source_namespace and target_namespace must be in the whitelist
      (configurable via DIAG_NAMESPACE_WHITELIST env var)
    """
    try:
        from kubernetes_asyncio import client as k8s_client
        v1 = k8s_client.CoreV1Api(api_client)

        # ── Validate namespaces against whitelist ─────────────
        _validate_diag_namespace(source_namespace, "source_namespace")
        _validate_diag_namespace(target_namespace, "target_namespace")

        # Validate resource names (K8s RFC 1123 compliance)
        _validate_k8s_name(source_pod, "source_pod")

        # ── Resolve target host ──────────────────────────────
        target_host: Optional[str] = None
        target_display: str = ""

        if target_pod:
            _validate_k8s_name(target_pod, "target_pod")
            target_display = f"{target_namespace}/{target_pod}:{target_port}"
            try:
                pod_obj = await v1.read_namespaced_pod(name=target_pod, namespace=target_namespace)
                target_host = getattr(pod_obj.status, "pod_ip", None)
                if not target_host:
                    raise ValueError("Target pod has no IP assigned yet")
            except HTTPException:
                raise
            except Exception as e:
                raise HTTPException(status_code=400, detail=f"Cannot resolve target pod: {e}")
        elif target_service:
            _validate_k8s_name(target_service, "target_service")
            target_display = f"{target_namespace}/{target_service}:{target_port}"
            # Use DNS name for service (works across namespaces)
            target_host = f"{target_service}.{target_namespace}.svc.cluster.local"
        else:
            raise HTTPException(status_code=400, detail="Either target_pod or target_service is required")

        # ── Create ephemeral diagnostic pod ──────────────────
        pod_name = f"cni-diag-{uuid.uuid4().hex[:8]}"
        clamped_timeout = max(5, min(timeout_seconds, 60))
        nc_timeout = max(1, clamped_timeout - 5)

        # Build command: test TCP connectivity, measure latency, capture DNS
        # Use env vars instead of string interpolation to prevent shell injection.
        cmd = (
            "echo '=== DIAGNOSTIC START ===' && "
            "echo '--- DNS ---' && "
            'nslookup "$TARGET_HOST" 2>&1 | head -20 && '
            "echo '--- TCP CHECK ---' && "
            "START=$(awk '{print int($1*1000)}' /proc/uptime) && "
            'rc=0; nc -zv -w "$NC_TIMEOUT" "$TARGET_HOST" "$TARGET_PORT" 2>&1 || rc=$? && '
            "if [ $rc -eq 0 ]; then echo 'RESULT=OK'; else echo 'RESULT=FAIL'; fi && "
            "END=$(awk '{print int($1*1000)}' /proc/uptime) && "
            'echo "LATENCY_MS=$((END - START))" && '
            "echo '=== DIAGNOSTIC END ==='"
        )

        pod_manifest = {
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {
                "name": pod_name,
                "namespace": source_namespace,
                "labels": {
                    "app": "cni-diag",
                    "ephemeral": "true",
                    "source-pod": source_pod.replace(".", "-"),
                }
            },
            "spec": {
                "activeDeadlineSeconds": clamped_timeout + 10,
                "ttlSecondsAfterFinished": 60,
                "restartPolicy": "Never",
                "containers": [{
                    "name": "connectivity-check",
                    "image": "dashboard-backend:latest",
                    "imagePullPolicy": "Never",
                    "command": ["sh", "-c", cmd],
                    "env": [
                        {"name": "TARGET_HOST", "value": target_host},
                        {"name": "TARGET_PORT", "value": str(target_port)},
                        {"name": "NC_TIMEOUT", "value": str(nc_timeout)},
                    ],
                    "resources": {
                        "requests": {"cpu": "10m", "memory": "16Mi"},
                        "limits": {"cpu": "50m", "memory": "32Mi"},
                    }
                }],
                "terminationGracePeriodSeconds": 5,
            }
        }

        await v1.create_namespaced_pod(namespace=source_namespace, body=pod_manifest)

        # ── Wait for pod to finish ───────────────────────────
        elapsed = 0
        pod_phase = "Pending"
        while elapsed < clamped_timeout:
            await asyncio.sleep(1)
            elapsed += 1
            try:
                pod = await v1.read_namespaced_pod(name=pod_name, namespace=source_namespace)
                pod_phase = pod.status.phase
                if pod_phase in ("Succeeded", "Failed"):
                    break
            except Exception:
                # Pod might have been deleted externally
                break

        # ── Read logs ────────────────────────────────────────
        logs = ""
        try:
            logs = await v1.read_namespaced_pod_log(name=pod_name, namespace=source_namespace)
        except Exception:
            logs = "(Logs unavailable)"

        # ── Delete the pod ────────────────────────────────────
        try:
            await v1.delete_namespaced_pod(name=pod_name, namespace=source_namespace, grace_period_seconds=0)
        except Exception:
            pass

        # ── Parse results ────────────────────────────────────
        result = _parse_diag_logs(logs)

        return {
            "status": "success",
            "data": {
                "source": f"{source_namespace}/{source_pod}",
                "target": target_display,
                "target_host": target_host,
                "target_port": target_port,
                "reachable": result["reachable"],
                "latency_ms": result["latency_ms"],
                "dns_result": result["dns_result"],
                "connection_output": result["output"],
                "log_preview": result["log_preview"],
                "pod_phase": pod_phase,
                "test_duration_s": elapsed,
            },
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.warning(f"Connectivity diagnostics failed: {e}")
        target = (
            f"{target_namespace}/{target_service}:{target_port}" if target_service
            else f"{target_namespace}/{target_pod}:{target_port}"
        )
        return fallback_response(
            {
                "status": "mock",
                "data": {
                    "source": f"{source_namespace}/{source_pod}",
                    "target": target,
                    "reachable": True,
                    "latency_ms": 2.3,
                    "dns_result": "Mock DNS resolution successful",
                    "connection_output": "Connection to target succeeded",
                    "log_preview": "Mock diagnostic — K8s API not available",
                    "pod_phase": "Succeeded",
                    "test_duration_s": 1,
                },
            },
            {
                "status": "error",
                "data": {
                    "source": f"{source_namespace}/{source_pod}",
                    "target": target,
                    "reachable": None,
                    "latency_ms": None,
                    "note": "Diagnostic could not run",
                    "log_preview": "",
                },
                "error": "Diagnostic failed — see server logs for details",
            },
        )


def _parse_diag_logs(logs: str) -> Dict[str, Any]:
    """Parse the diagnostic pod's output to extract connectivity result."""
    result: Dict[str, Any] = {
        "reachable": None,
        "latency_ms": None,
        "dns_result": "",
        "output": "",
        "log_preview": logs[:500] if logs else "",
    }

    if not logs:
        result["reachable"] = False
        result["output"] = "No output from diagnostic pod"
        return result

    # Extract DNS result
    dns_lines = []
    in_dns = False
    for line in logs.split("\n"):
        if "--- DNS ---" in line:
            in_dns = True
            continue
        if "--- TCP CHECK ---" in line or "=== DIAGNOSTIC END ===" in line:
            in_dns = False
            continue
        if in_dns:
            dns_lines.append(line.strip())
    result["dns_result"] = "\n".join(dns_lines[:10])

    # Extract connectivity result
    if "RESULT=OK" in logs:
        result["reachable"] = True
    elif "RESULT=FAIL" in logs:
        result["reachable"] = False
    elif "nc: connect to" in logs and "refused" in logs:
        result["reachable"] = False
    elif "Connection refused" in logs:
        result["reachable"] = False
    elif "Network is unreachable" in logs:
        result["reachable"] = False
    elif "No route to host" in logs:
        result["reachable"] = False
    elif "timed out" in logs:
        result["reachable"] = False
    elif "succeeded" in logs.lower() or "open" in logs.lower():
        result["reachable"] = True

    # Extract latency
    lat_match = re.search(r"LATENCY_MS=(\d+)", logs)
    if lat_match:
        result["latency_ms"] = int(lat_match.group(1))

    # Extract nc output
    output_lines = []
    capture = False
    for line in logs.split("\n"):
        if "--- TCP CHECK ---" in line:
            capture = True
            continue
        if "=== DIAGNOSTIC END ===" in line or "RESULT=" in line or "LATENCY_MS=" in line:
            continue
        if capture and line.strip():
            output_lines.append(line.strip())
    result["output"] = "\n".join(output_lines[-10:])

    return result
