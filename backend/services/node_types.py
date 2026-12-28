"""Classify Kubernetes nodes by worker type from labels and capacity.

Standard labels and conventions are used, so no extra configuration is needed:

- ``node-role.kubernetes.io/control-plane`` or ``node-role.kubernetes.io/master``
  marks a control-plane node. Its type is ``["control-plane"]``.
- ``node-role.kubernetes.io/<type>`` (for example ``.../gpu`` or ``.../storage``)
  adds ``<type>`` to the node types.
- ``node-type``, ``node_type``, ``node-type.kubernetes.io``, ``worker-type``,
  ``workload-type``, ``workload``, ``kubernetes.io/role`` or ``role`` labels
  give one or more comma-separated types (for example ``node-type=storage,gpu``).
- ``gpu=true``, ``gpu-node=true``, ``accelerator=true``, ``storage=true`` and
  ``storage-node=true`` mark the matching type.
- A capacity entry that contains ``gpu`` (for example ``nvidia.com/gpu: 2``)
  with a value above zero marks the node as ``gpu``.
- A worker with no special type is ``["general"]``.
"""

from typing import Any, Dict, List, Mapping, Optional

CONTROL_PLANE_LABELS = (
    "node-role.kubernetes.io/control-plane",
    "node-role.kubernetes.io/master",
)

_TYPE_LABEL_KEYS = (
    "node-type",
    "node_type",
    "node-type.kubernetes.io",
    "worker-type",
    "workload-type",
    "workload",
    "kubernetes.io/role",
    "role",
)

_FLAG_LABELS = {
    "gpu": "gpu",
    "gpu-node": "gpu",
    "accelerator": "gpu",
    "storage": "storage",
    "storage-node": "storage",
}

_IGNORED_TYPES = {"control-plane", "master", "worker", "true", "false"}
_TRUE_VALUES = {"true", "yes", "1", "enabled"}

# Known types come first, in this order. Other types follow in alphabetical order.
TYPE_ORDER = ("gpu", "storage")


def _normalize(value: str) -> str:
    return str(value).strip().lower().replace("_", "-").replace(" ", "-")


def get_node_role(labels: Optional[Mapping[str, Any]] = None) -> str:
    """Return ``"master"`` for control-plane nodes and ``"worker"`` otherwise."""
    labels = labels or {}
    if any(key in labels for key in CONTROL_PLANE_LABELS):
        return "master"
    return "worker"


def get_node_types(
    labels: Optional[Mapping[str, Any]] = None,
    capacity: Optional[Mapping[str, Any]] = None,
) -> List[str]:
    """Return the node types derived from node labels and capacity."""
    labels = labels or {}
    if any(key in labels for key in CONTROL_PLANE_LABELS):
        return ["control-plane"]

    types: set[str] = set()

    for key, value in labels.items():
        key_l = str(key).strip().lower()
        if key_l.startswith("node-role.kubernetes.io/"):
            suffix = _normalize(key_l.split("/", 1)[1])
            if suffix and suffix not in _IGNORED_TYPES:
                types.add(suffix)
            continue
        if key_l in _TYPE_LABEL_KEYS and value is not None:
            for part in str(value).split(","):
                part = _normalize(part)
                if part and part not in _IGNORED_TYPES:
                    types.add(part)
            continue
        if key_l in _FLAG_LABELS and _normalize(value) in _TRUE_VALUES:
            types.add(_FLAG_LABELS[key_l])

    # Extended resources such as nvidia.com/gpu or amd.com/gpu.
    for resource, quantity in (capacity or {}).items():
        if "gpu" not in str(resource).lower():
            continue
        try:
            if float(str(quantity)) > 0:
                types.add("gpu")
        except (TypeError, ValueError):
            continue

    if not types:
        return ["general"]

    return sorted(
        types,
        key=lambda t: (TYPE_ORDER.index(t) if t in TYPE_ORDER else len(TYPE_ORDER), t),
    )
