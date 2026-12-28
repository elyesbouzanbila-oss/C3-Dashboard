"""Tests for node type classification (services/node_types.py)."""

from models.mock_data import MOCK_NODES, build_mock_topology
from services.node_types import get_node_role, get_node_types


class TestGetNodeRole:
    def test_control_plane_label_is_master(self):
        assert get_node_role({"node-role.kubernetes.io/control-plane": ""}) == "master"

    def test_legacy_master_label_is_master(self):
        assert get_node_role({"node-role.kubernetes.io/master": ""}) == "master"

    def test_plain_node_is_worker(self):
        assert get_node_role({}) == "worker"


class TestGetNodeTypes:
    def test_control_plane_node(self):
        labels = {"node-role.kubernetes.io/control-plane": ""}
        assert get_node_types(labels) == ["control-plane"]

    def test_plain_worker_is_general(self):
        assert get_node_types({}) == ["general"]

    def test_node_role_label_gives_type(self):
        labels = {"node-role.kubernetes.io/storage": ""}
        assert get_node_types(labels) == ["storage"]

    def test_gpu_capacity_gives_gpu_type(self):
        assert get_node_types({}, {"cpu": "16", "nvidia.com/gpu": "2"}) == ["gpu"]

    def test_zero_gpu_capacity_is_not_gpu(self):
        assert get_node_types({}, {"nvidia.com/gpu": "0"}) == ["general"]

    def test_gpu_label_flag(self):
        assert get_node_types({"gpu": "true"}) == ["gpu"]

    def test_storage_label_flag(self):
        assert get_node_types({"storage-node": "true"}) == ["storage"]

    def test_type_label_with_multiple_values(self):
        labels = {"node-type": "storage, gpu"}
        assert get_node_types(labels) == ["gpu", "storage"]

    def test_kubernetes_role_label(self):
        assert get_node_types({"kubernetes.io/role": "storage"}) == ["storage"]

    def test_worker_role_label_is_ignored(self):
        assert get_node_types({"node-role.kubernetes.io/worker": ""}) == ["general"]

    def test_unknown_custom_type_is_kept(self):
        assert get_node_types({"node-role.kubernetes.io/ingress": ""}) == ["ingress"]


class TestMockNodes:
    def test_mock_nodes_have_node_types(self):
        by_name = {n["name"]: n["node_types"] for n in MOCK_NODES}
        assert by_name["master-1"] == ["control-plane"]
        assert by_name["worker-1"] == ["general"]
        assert by_name["worker-2"] == ["storage"]
        assert by_name["gpu-worker-1"] == ["gpu"]

    def test_mock_topology_carries_node_types(self):
        topology = build_mock_topology()
        cluster_nodes = {n["name"]: n for n in topology["nodes"] if n["type"] == "node"}
        assert cluster_nodes["gpu-worker-1"]["node_types"] == ["gpu"]
        assert cluster_nodes["worker-2"]["node_types"] == ["storage"]
