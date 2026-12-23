"""Exposure findings endpoint — one prioritized list of problems to fix."""

import asyncio
import os
from typing import Any, Dict

from fastapi import APIRouter, Depends

from dependencies import fallback_response, get_k8s_client
from services import calico_service
from services.logging_service import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/api/findings", tags=["findings"])


def _ipam_threshold() -> float:
    raw = os.getenv("IPAM_FINDINGS_THRESHOLD", "").strip()
    if not raw:
        return 80.0
    try:
        value = float(raw)
    except ValueError:
        return 80.0
    return value if 0.0 <= value <= 100.0 else 80.0


@router.get("")
async def list_findings(api_client=Depends(get_k8s_client)) -> Dict[str, Any]:
    """Prioritized findings: exposed pods, missing default-deny, BGP down,
    IPAM pools above the threshold, and privileged / root containers.

    Read-only. A failure of the BGP, IPAM or privileged-pod query adds a
    warning instead of failing the whole report; a failure to read pods or
    policies falls back to the error envelope (or demo data in K8S_MODE=mock).
    """
    threshold = _ipam_threshold()
    try:
        from services.findings_service import compute_findings
        from services.network_service import get_pods
        from services.security_service import get_privileged_pods

        pods_r, policies_r, bgp_r, ipam_r, priv_r = await asyncio.gather(
            get_pods(api_client),
            calico_service.get_cni_policies_detailed(api_client),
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
        )
        data["warnings"] = warnings + data.get("warnings", [])
        return {"status": "success", "data": data}
    except Exception as e:
        logger.warning(f"Findings failed: {e}")
        from models.mock_data import build_mock_findings

        return fallback_response(
            {"status": "mock", "data": build_mock_findings(threshold)},
            {"status": "error", "data": None, "error": "Request failed — see server logs for details"},
        )
