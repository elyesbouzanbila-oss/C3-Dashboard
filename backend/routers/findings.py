"""Exposure findings endpoint — one prioritized list of problems to fix."""

import asyncio
import os
from typing import Any, Dict

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from dependencies import fallback_response, get_k8s_client
from routers.config import require_super_user
from services import calico_service
from services.logging_service import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/api/findings", tags=["findings"])


class FindingAckRequest(BaseModel):
    """Dismiss (or restore) one finding by its stable id."""

    id: str = Field(..., min_length=1, max_length=512)
    acknowledged: bool = True


def _ipam_threshold() -> float:
    raw = os.getenv("IPAM_FINDINGS_THRESHOLD", "").strip()
    if not raw:
        return 80.0
    try:
        value = float(raw)
    except ValueError:
        return 80.0
    return value if 0.0 <= value <= 100.0 else 80.0


def _apply_acks(data: Dict[str, Any]) -> Dict[str, Any]:
    """Mark findings saved as acknowledged (dismissed) and count them."""
    from services import finding_ack_service

    warnings = data.setdefault("warnings", [])
    try:
        acks = finding_ack_service.load_acks()
    except finding_ack_service.AckStoreError as e:
        logger.warning(f"Findings: acknowledgement store unreadable: {e}")
        acks = {}
        warnings.append(
            "Stored finding acknowledgements are unreadable; dismissals were not applied."
        )
    count = 0
    for finding in data.get("findings") or []:
        record = acks.get(finding.get("id"))
        finding["acknowledged"] = record is not None
        if record:
            count += 1
            finding["acknowledged_at"] = record.get("acknowledged_at")
            finding["acknowledged_by"] = record.get("acknowledged_by")
    data.setdefault("summary", {})["acknowledged"] = count
    return data


@router.post("/ack")
async def acknowledge_finding(
    body: FindingAckRequest,
    _su: str = Depends(require_super_user),
) -> Dict[str, Any]:
    """Dismiss or restore a finding (admin only, audited)."""
    from services import finding_ack_service

    try:
        record = finding_ack_service.set_ack(body.id, body.acknowledged, actor=_su)
    except finding_ack_service.AckStoreError as e:
        logger.warning(f"Finding acknowledgement failed: {e}")
        raise HTTPException(status_code=503, detail="Finding acknowledgements are unavailable")
    return {
        "status": "success",
        "data": {
            "id": body.id,
            "acknowledged": record is not None,
            **(
                {
                    "acknowledged_at": record["acknowledged_at"],
                    "acknowledged_by": record["acknowledged_by"],
                }
                if record
                else {}
            ),
        },
    }


@router.get("")
async def list_findings(api_client=Depends(get_k8s_client)) -> Dict[str, Any]:
    """Prioritized findings: exposed pods, missing default-deny, BGP down,
    IPAM pools above the threshold, and privileged / root containers.

    Read-only. A failure of the namespace-label, BGP, IPAM or privileged-pod
    query adds a warning (or falls back to the pseudo label) instead of failing
    the whole report; a failure to read pods or policies falls back to the
    error envelope (or demo data in K8S_MODE=mock).
    """
    threshold = _ipam_threshold()
    try:
        from services.findings_service import compute_findings
        from services.network_service import get_namespace_labels, get_pods
        from services.security_service import get_privileged_pods

        pods_r, policies_r, ns_r, bgp_r, ipam_r, priv_r = await asyncio.gather(
            get_pods(api_client),
            calico_service.get_cni_policies_detailed(api_client),
            get_namespace_labels(api_client),
            calico_service.get_bgp_peers(api_client),
            calico_service.get_ipam_utilization(api_client),
            get_privileged_pods(api_client),
            return_exceptions=True,
        )

        # Pods and policies are required for the whole report.
        for required in (pods_r, policies_r):
            if isinstance(required, Exception):
                raise required

        warnings = []
        if isinstance(ns_r, Exception):
            logger.warning(f"Findings: namespace label query failed: {ns_r}")
            ns_r = {}
        if isinstance(bgp_r, Exception):
            logger.warning(f"Findings: BGP peer query failed: {bgp_r}")
            bgp_r, _ = [], warnings.append("BGP peer data is unavailable; down peers were not checked.")
        if isinstance(ipam_r, Exception):
            logger.warning(f"Findings: IPAM utilization query failed: {ipam_r}")
            ipam_r, _ = [], warnings.append("IPAM utilization data is unavailable; pool usage was not checked.")
        if isinstance(priv_r, Exception):
            logger.warning(f"Findings: privileged pod query failed: {priv_r}")
            priv_r, _ = [], warnings.append("Privileged pod data is unavailable; container checks were skipped.")

        pod_dicts = [
            {"name": p.name, "namespace": p.namespace, "labels": p.labels or {}}
            for p in pods_r
        ]
        data = compute_findings(
            pod_dicts,
            policies_r,
            bgp_r,
            ipam_r,
            priv_r,
            ipam_threshold=threshold,
            namespace_labels=ns_r,
        )
        data["warnings"] = warnings + data.get("warnings", [])
        return {"status": "success", "data": _apply_acks(data)}
    except Exception as e:
        logger.warning(f"Findings failed: {e}")
        from models.mock_data import build_mock_findings

        return fallback_response(
            {"status": "mock", "data": _apply_acks(build_mock_findings(threshold))},
            {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
        )
