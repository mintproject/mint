"""openapi.json is the adapter contract the Ensemble Manager tests read. It must match the app."""
from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _export_module():
    spec = importlib.util.spec_from_file_location("export_openapi", ROOT / "scripts" / "export_openapi.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_openapi_snapshot_matches_the_app():
    module = _export_module()
    assert module.SNAPSHOT.read_text() == module.render(), (
        "openapi.json is stale: run `python scripts/export_openapi.py` in svo-adapter-service/"
    )
