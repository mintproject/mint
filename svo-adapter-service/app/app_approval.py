"""An admin's approval of a Tapis app piece, tied to the app and to how the piece runs it.

A catalog-registered app piece runs with its runner's Tapis token, so it counts as trusted
only for its owner (``main._step_untrusted``). A catalog administrator may approve it for
everyone, through ``PUT /transform-specs/{id}/app-approval``. The approval records:

* the app id and the pinned app version (a piece that pins none cannot be approved: Tapis
  would resolve ``${LATEST}`` at run time);
* the app's owner and ``containerImage`` as Tapis showed them, and the registry digest of that
  image tag (``app_pinning``), which are read again before a job is submitted;
* a hash over the piece's job-shaping fields (``job_fields_sha256``), so a change to what the
  piece passes to the app lapses the approval, and an A to B to A change does not revive it.

An approval holds only while the registry row still names exactly that app, version and hash,
and, for a plan step, the step's own top-level ``app_version`` is the approved one.

Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3 and the decision "A".
"""
from __future__ import annotations

import hashlib
import json
from typing import Any

from . import step_secrets


def job_hint(item: dict[str, Any] | None, key: str) -> Any:
    """A job-shaping value of a registry spec or a plan step: the field itself, else the one
    packed under ``parameters_schema_json.tapis`` (how it round-trips through Hasura). An empty
    string counts as missing in both places. The one resolver the planner, the approval and the
    submit all use."""
    item = item or {}
    value = item.get(key)
    if value is None or value == "":
        value = ((item.get("parameters_schema_json") or {}).get("tapis") or {}).get(key)
    return None if value == "" else value


def app_version(item: dict[str, Any] | None) -> str | None:
    value = job_hint(item, "app_version") or job_hint(item, "tapis_app_version")
    return str(value) if value else None


def trusted_without_approval(spec: dict[str, Any] | None, username: str | None) -> bool:
    """The runner's own piece, or a seeded one with no owner and no catalog author."""
    spec = spec or {}
    owner = spec.get("owner_username")
    return bool((owner and owner == username) or (not owner and not spec.get("mint_etl_process_id")))


_HASHED_HINTS = ("env_from_args", "file_inputs", "stage", "app_args", "max_minutes_arg")


def _contracts(spec: dict[str, Any]) -> list[dict[str, Any]]:
    contracts = spec.get("contracts") or []
    contracts = contracts.get("data") or [] if isinstance(contracts, dict) else contracts
    return sorted(({"role": c.get("role"), "standard_variable_uri": c.get("standard_variable_uri"),
                    "format": c.get("format"), "schema": c.get("schema_requirement_json"),
                    "position": (c.get("metadata_json") or {}).get("mint_position", c.get("position"))}
                   for c in contracts if isinstance(c, dict)),
                  key=lambda c: json.dumps(c, sort_keys=True, default=str))


def job_fields_sha256(spec: dict[str, Any]) -> str:
    """What the approval covers: the app and version, how the piece shapes the job (environment,
    file inputs, stage, app arguments), the secrets it asks for and where it sends data, the
    image it names, its outputs and its declared arguments. Not the source, which an app piece
    does not carry, and not the catalog's bookkeeping."""
    schema = spec.get("parameters_schema_json")
    schema = schema if isinstance(schema, dict) else {}
    covered = {
        "app_id": spec.get("tapis_app_id"), "app_version": app_version(spec),
        "container_image": spec.get("container_image"),
        **{key: job_hint(spec, key) for key in _HASHED_HINTS},
        "secrets": step_secrets.raw_declaration(spec, "secrets"),
        "sends_data_to": step_secrets.raw_declaration(spec, "sends_data_to"),
        "outputs": [c for c in _contracts(spec) if c["role"] == "output"],
        "inputs": [c for c in _contracts(spec) if c["role"] == "input"],
        "arguments": {k: v for k, v in schema.items() if k not in ("metadata", "tapis")},
    }
    text = json.dumps(covered, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def pins(spec: dict[str, Any] | None) -> dict[str, Any] | None:
    """What an approved piece's job is checked against, or None when it is not approved as it is."""
    if not is_approved(spec):
        return None
    return {"app_id": spec["approved_app_id"], "app_version": spec["approved_app_version"],
            "owner": spec.get("approved_app_owner"), "container_image": spec.get("approved_app_image"),
            "digest": spec.get("approved_app_digest")}


def is_approved(spec: dict[str, Any] | None, step: dict[str, Any] | None = None) -> bool:
    """Whether an admin approved this piece as it is now (app, version and job-shaping hash)
    and, given the plan ``step``, for the app and version that step itself runs."""
    spec = spec or {}
    app_id, version = spec.get("tapis_app_id"), app_version(spec)
    if not (app_id and version and spec.get("approved_app_digest") and spec.get("approved_app_owner")
            and spec.get("approved_app_image")):
        return False
    if (spec.get("approved_app_id"), spec.get("approved_app_version")) != (app_id, version):
        return False
    if spec.get("approved_spec_sha256") != job_fields_sha256(spec):
        return False
    if step is None:
        return True
    # The step's own top-level version, never one resolved for it: it is what the job is sent with.
    return (step.get("tapis_app_id"), step.get("app_version")) == (app_id, version)
