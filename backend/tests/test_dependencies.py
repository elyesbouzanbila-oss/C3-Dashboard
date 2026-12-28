"""Tests for the Kubernetes client dependency."""

from unittest.mock import patch

import aiohttp
import pytest
from kubernetes_asyncio import client as k8s_client

from connection.models import ConnectionConfig
from dependencies import _UnavailableApiClient, get_k8s_client


@pytest.mark.asyncio
async def test_connection_failure_does_not_open_aiohttp_session(monkeypatch):
    """A failed K8s connection must not make handlers build a stray ApiClient.

    Passing None to CoreV1Api(None) creates a default ApiClient with an
    aiohttp ClientSession that is never closed. The dependency yields a
    sentinel instead, so no session is created.
    """

    async def _fail(_conn):
        raise RuntimeError("no kubeconfig")

    monkeypatch.setattr("dependencies.create_api_client", _fail)

    opened = []
    real_session = aiohttp.ClientSession

    def _track(*args, **kwargs):
        session = real_session(*args, **kwargs)
        opened.append(session)
        return session

    with patch.object(aiohttp, "ClientSession", side_effect=_track):
        agen = get_k8s_client(connection=ConnectionConfig(mode="kubeconfig"))
        api_client = await agen.__anext__()
        try:
            assert isinstance(api_client, _UnavailableApiClient)
            v1 = k8s_client.CoreV1Api(api_client)
            with pytest.raises(RuntimeError, match="Kubernetes API unavailable"):
                await v1.list_pod_for_all_namespaces()
        finally:
            with pytest.raises(StopAsyncIteration):
                await agen.__anext__()

    assert opened == []
