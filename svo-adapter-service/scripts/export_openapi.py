"""Write the adapter's OpenAPI spec to svo-adapter-service/openapi.json.

The Ensemble Manager tests read this file as the adapter's contract: the routes it may
forward, and the request bodies it may send. tests/test_openapi_snapshot.py fails when the
file and the app disagree, so a change to a route or a request model ships with its new spec.

Run from svo-adapter-service/:  python scripts/export_openapi.py
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

os.environ.setdefault("SVO_ADAPTER_DEMO_MODE", "1")  # MUST precede importing app.config

ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT = ROOT / "openapi.json"


def render() -> str:
    sys.path.insert(0, str(ROOT))
    from app.main import app  # noqa: E402

    return json.dumps(app.openapi(), indent=2, sort_keys=True) + "\n"


if __name__ == "__main__":
    SNAPSHOT.write_text(render())
    print(f"wrote {SNAPSHOT.relative_to(ROOT.parent)}")
