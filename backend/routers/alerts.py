"""Threshold alert endpoint — evaluated on demand for the dashboard banner.

``GET /api/alerts`` gathers the current IPAM utilization, BGP/Calico node
health, Felix BGP-session gauge (only when needed) and recent threat events,
then evaluates the alert rules and delivers new alerts to the configured
webhook. Individual source failures are reported via ``degraded`` so a partial
view still surfaces the alerts that can be evaluated.
"""

import asyncio
from typing import Any, Dict, List

from fastapi import APIRouter, Depends

from config import Settings
from dependencies import fallback_response, get_k8s_client, get_settings_dep, is_mock_mode
from models.mock_data import (
    MOCK_BGP_PEERS,
    MOCK_CALICO_NODES,
    MOCK_FELIX_METRICS,
    MOCK_IPAM_BLOCKS,
)
from services import alerts_service, calico_service
from services.felix_metrics_service import get_felix_metrics
from services.logging_service import get_logger
from services.threat_service import ThreatService

logger = get_logger(__name__)

router = APIRouter(prefix="/api/alerts", tags=["Alerts"])

_FELIX_WAIT_SECONDS = 2.0


async def _safe_gather(api_client, settings: Settings):
    """Fetch alert inputs in parallel; each result is a list/dict or Exception."""
    async def _ipam():
        return await calico_service.get_ipam_utilization(api_client)

    async def _peers():
        return await calico_service.get_bgp_peers(api_client)

    async def _nodes():
        return await calico_service.get_calico_nodes(api_client)

    async def _threats():
        return await ThreatService(settings).get_recent_events(limit=200)

    results = await asyncio.gather(
        _ipam(), _peers(), _nodes(), _threats(), return_exceptions=True
    )
    return results


def _source_value(result: Any, name: str, mock_value: Any, degraded: List[str], mock_mode: bool):
    if isinstance(result, Exception):
        logger.warning(f"Alerts source '{name}' unavailable: {result}")
        degraded.append(name)
        return mock_value if mock_mode else []
    return result if result is not None else []


@router.get("")
async def get_alerts(
    settings: Settings = Depends(get_settings_dep),
    api_client=Depends(get_k8s_client),
) -> Dict[str, Any]:
    """Evaluate IPAM, BGP and threat-burst threshold alerts."""
    if api_client is None:
        results = [
            RuntimeError("Kubernetes API unavailable"),
            RuntimeError("Kubernetes API unavailable"),
            RuntimeError("Kubernetes API unavailable"),
            await _safe_threats(settings),
        ]
    else:
        results = await _safe_gather(api_client, settings)

    ipam_res, peers_res, nodes_res, threats_res = results
    mock_mode = is_mock_mode()
    degraded: List[str] = []

    ipam_blocks = _source_value(ipam_res, "ipam", MOCK_IPAM_BLOCKS, degraded, mock_mode)
    bgp_peers = _source_value(peers_res, "bgp_peers", MOCK_BGP_PEERS, degraded, mock_mode)
    calico_nodes = _source_value(nodes_res, "calico_nodes", MOCK_CALICO_NODES, degraded, mock_mode)
    threats = _source_value(threats_res, "threats", [], degraded, mock_mode)

    # Every source failed: mirror the other endpoints' mock/error envelope.
    if len(degraded) == 4:
        mock_data = alerts_service.evaluate_alerts(
            ipam_blocks=MOCK_IPAM_BLOCKS,
            bgp_peers=MOCK_BGP_PEERS,
            calico_nodes=MOCK_CALICO_NODES,
            felix_metrics=MOCK_FELIX_METRICS,
            threats=[],
            settings=settings,
        )
        return fallback_response(
            {"status": "mock", "data": mock_data},
            {
                "status": "error",
                "data": {
                    "alerts": [],
                    "counts": {"total": 0, "critical": 0, "warning": 0},
                    "degraded": degraded,
                },
                "error": "Request failed — see server logs for details",
            },
        )

    felix_metrics = None
    if alerts_service.needs_felix_bgp_check(bgp_peers, calico_nodes):
        try:
            felix_metrics = await asyncio.wait_for(
                get_felix_metrics(settings), timeout=_FELIX_WAIT_SECONDS
            )
        except Exception as exc:
            logger.warning(f"Alerts Felix metrics unavailable: {exc}")
            degraded.append("felix_metrics")

    result = alerts_service.evaluate_alerts(
        ipam_blocks=ipam_blocks,
        bgp_peers=bgp_peers,
        calico_nodes=calico_nodes,
        felix_metrics=felix_metrics,
        threats=threats,
        settings=settings,
    )
    webhook = await alerts_service.dispatch_alert_webhook(result["alerts"], settings)
    result["webhook"] = webhook
    result["degraded"] = degraded

    response: Dict[str, Any] = {"status": "success", "data": result}
    if degraded:
        response["degraded"] = degraded
    return response


async def _safe_threats(settings: Settings):
    try:
        return await ThreatService(settings).get_recent_events(limit=200)
    except Exception as exc:
        return exc
