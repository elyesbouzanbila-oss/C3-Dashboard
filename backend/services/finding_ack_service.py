"""Persistent acknowledgements (dismissals) for exposure findings.

Findings are recomputed on every request, so an acknowledged finding is saved
by its stable finding id. The file is replaced atomically (like the user and
baseline stores) and can be moved with FINDINGS_ACK_FILE.
"""

import json
import os
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

_LOCK = threading.Lock()


class AckStoreError(Exception):
    """Raised when an existing acknowledgement file cannot be read or is malformed."""


def ack_file() -> Path:
    """Path of the JSON acknowledgement file (FINDINGS_ACK_FILE overrides)."""
    configured = os.environ.get("FINDINGS_ACK_FILE", "").strip()
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parent.parent / "data" / "finding_acks.json"


def _read_acks(path: Path) -> Dict[str, Dict[str, Any]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise AckStoreError(f"Acknowledgement file {path} is unreadable: {exc}") from exc
    acks = raw.get("acks") if isinstance(raw, dict) else None
    if not isinstance(acks, dict) or any(not isinstance(v, dict) for v in acks.values()):
        raise AckStoreError(f"Acknowledgement file {path} has an invalid format")
    return acks


def _write_acks(path: Path, acks: Dict[str, Dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".acks-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"acks": acks}, fh, indent=2, sort_keys=True)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def load_acks() -> Dict[str, Dict[str, Any]]:
    """Return saved acknowledgements keyed by finding id (empty when missing)."""
    with _LOCK:
        return _read_acks(ack_file())


def set_ack(finding_id: str, acknowledged: bool, actor: str) -> Optional[Dict[str, Any]]:
    """Dismiss (or restore) a finding. Returns the stored record, or None when restored."""
    path = ack_file()
    with _LOCK:
        acks = dict(_read_acks(path))
        if acknowledged:
            record: Optional[Dict[str, Any]] = {
                "acknowledged_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "acknowledged_by": actor or "unknown",
            }
            acks[finding_id] = record
        else:
            record = None
            acks.pop(finding_id, None)
        try:
            _write_acks(path, acks)
        except OSError as exc:
            raise AckStoreError(f"Acknowledgement file could not be written: {exc}") from exc
        return record
