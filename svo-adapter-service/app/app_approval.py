"""An admin's approval of a Tapis app piece, tied to the exact app and version.

A catalog-registered app piece runs with its runner's Tapis token, so it counts as trusted
only for its owner (``main._step_untrusted``). An admin may approve it for everyone, through
``PUT /admin/transform-spec-app-approval``. The approval records the app id and the pinned app
version, and holds only while the piece still names exactly that app and version, in the
registry now and in the plan step being run. A piece that pins no version cannot be approved:
Tapis would resolve ``${LATEST}`` at run time, so the approval would not say what it approved.

Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3 and the decision "A".
"""
from __future__ import annotations

from typing import Any


def app_version(item: dict[str, Any] | None) -> str | None:
    """The pinned app version of a registry spec or a plan step (a column, or packed under
    ``parameters_schema_json.tapis`` the way the Tapis hints round-trip through Hasura)."""
    item = item or {}
    hints = (item.get("parameters_schema_json") or {}).get("tapis") or {}
    value = item.get("app_version") or item.get("tapis_app_version") or hints.get("app_version")
    return str(value) if value not in (None, "") else None


def is_approved(spec: dict[str, Any] | None, step: dict[str, Any] | None = None) -> bool:
    """Whether an admin approved this piece for the app and version it names now, and, given
    the plan ``step``, for the app and version that step runs."""
    spec = spec or {}
    app_id, version = spec.get("tapis_app_id"), app_version(spec)
    if not (app_id and version):
        return False
    if (spec.get("approved_app_id"), spec.get("approved_app_version")) != (app_id, version):
        return False
    if step is None:
        return True
    return (step.get("tapis_app_id"), app_version(step)) == (app_id, version)
