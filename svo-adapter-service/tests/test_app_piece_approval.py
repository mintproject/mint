"""An admin approves a Tapis app piece for its exact app and version.

Without the approval a catalog-registered app piece runs only for its owner. Demo mode.
Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3 and the decision "A".
"""
from __future__ import annotations

import asyncio
import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import app_approval  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.store import STORE  # noqa: E402

client = TestClient(app)
V = "https://example.org/"
ALICE = {"Authorization": "Bearer tok-alice"}
ROUTE = "/admin/transform-spec-app-approval"


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: {"tok-alice": "alice"}.get(token))
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())


def catalog_app_piece(version="0.2.2"):
    """An app piece a catalog author (bob) registered; the runner is alice."""
    body = {"name": "transcribe", "method": "tapis_job", "tapis_app_id": "whisper", "transform_type": "custom",
            "app_version": version,
            "file_inputs": [{"name": "recordings", "from_arg": "source_uri", "target_path": "recordings"}],
            "env_from_args": {}, "parameters_schema_json": {"properties": {}},
            "contracts": [{"role": "input", "standard_variable_uri": V + "audio"},
                          {"role": "output", "standard_variable_uri": V + "text"}]}
    response = client.post("/transform-specs", json=body)
    assert response.status_code == 200, response.text
    spec_id = response.json()["id"]
    STORE.transform_spec[spec_id].update(owner_username="bob", mint_etl_process_id="etl-1")
    return spec_id


def approve(spec_id, version="0.2.2", app_id="whisper", approved=True):
    return client.put(ROUTE, json={"spec_id": spec_id, "approved": approved,
                                   "tapis_app_id": app_id, "app_version": version})


def step_for(spec_id):
    spec = STORE.transform_spec[spec_id]
    return {"step": 1, "tapis_app_id": spec["tapis_app_id"], "app_version": app_approval.app_version(spec)}


def untrusted(spec_id, user="alice", step=None):
    return main_module._step_untrusted(step or step_for(spec_id), STORE.transform_spec[spec_id], user)


def test_an_unapproved_catalog_app_piece_is_untrusted_for_anyone_but_its_owner():
    spec_id = catalog_app_piece()
    assert untrusted(spec_id) is True
    assert untrusted(spec_id, user="bob") is False


def test_an_approved_piece_runs_for_a_non_owner():
    spec_id = catalog_app_piece()
    response = approve(spec_id)
    assert response.status_code == 200, response.text
    assert response.json() == {"spec_id": spec_id, "approved": True,
                               "approved_app_id": "whisper", "approved_app_version": "0.2.2"}
    assert untrusted(spec_id) is False
    assert any(e["event_type"] == "transform_spec_app_approval_set" for e in STORE.provenance)


def test_an_approval_is_refused_for_a_version_other_than_the_one_the_piece_names():
    spec_id = catalog_app_piece()
    refused = approve(spec_id, version="0.2.1")
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "APP_APPROVAL_MISMATCH"
    assert approve(spec_id, app_id="other").status_code == 409
    assert STORE.transform_spec[spec_id].get("approved_app_id") is None and untrusted(spec_id) is True


def test_a_piece_with_no_pinned_version_cannot_be_approved():
    spec_id = catalog_app_piece(version=None)
    refused = approve(spec_id, version=None)
    assert refused.status_code == 400 and refused.json()["detail"]["code"] == "APP_VERSION_REQUIRED"
    assert untrusted(spec_id) is True


def test_a_piece_that_runs_no_app_cannot_be_approved():
    spec_id = client.post("/transform-specs", json={
        "name": "plain", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "input", "standard_variable_uri": V + "a"},
                      {"role": "output", "standard_variable_uri": V + "b"}]}).json()["id"]
    refused = approve(spec_id, version="1", app_id="x")
    assert refused.status_code == 400 and refused.json()["detail"]["code"] == "NO_TAPIS_APP"


def test_an_approval_lapses_when_the_piece_moves_to_another_version_or_app():
    spec_id = catalog_app_piece()
    approve(spec_id)
    spec = STORE.transform_spec[spec_id]
    hints = spec["parameters_schema_json"]["tapis"]    # where a demo spec keeps its app version
    hints["app_version"] = "0.2.3"                     # a sync changed the piece
    assert untrusted(spec_id, step=step_for(spec_id)) is True
    hints["app_version"] = "0.2.2"
    assert untrusted(spec_id) is False
    spec["tapis_app_id"] = "another-app"
    assert untrusted(spec_id) is True


def test_a_step_that_runs_another_version_than_the_approved_one_is_untrusted():
    spec_id = catalog_app_piece()
    approve(spec_id)
    assert untrusted(spec_id, step={**step_for(spec_id), "app_version": "0.1.5"}) is True
    assert untrusted(spec_id, step={**step_for(spec_id), "app_version": None}) is True
    assert untrusted(spec_id, step={**step_for(spec_id), "tapis_app_id": "other"}) is True


def test_a_revoked_approval_is_refused_again():
    spec_id = catalog_app_piece()
    approve(spec_id)
    revoked = approve(spec_id, approved=False)
    assert revoked.status_code == 200
    assert revoked.json() == {"spec_id": spec_id, "approved": False,
                              "approved_app_id": None, "approved_app_version": None}
    assert untrusted(spec_id) is True
    assert [e["payload_json"]["action"] for e in STORE.provenance
            if e["event_type"] == "transform_spec_app_approval_set"] == ["approved", "withdrawn"]
    # Withdrawing what is not approved changes and records nothing.
    assert approve(spec_id, approved=False).status_code == 200
    assert len([e for e in STORE.provenance if e["event_type"] == "transform_spec_app_approval_set"]) == 2


def test_an_unknown_piece_is_a_404():
    assert approve("no-such-piece").status_code == 404


def test_a_sync_never_writes_the_approval():
    from app.hasura import UPSERT_ETL_TRANSFORM_SPEC_MUTATION
    assert "approved_app" not in UPSERT_ETL_TRANSFORM_SPEC_MUTATION
    spec_id = catalog_app_piece()
    approve(spec_id)
    synced = {key: value for key, value in STORE.transform_spec[spec_id].items() if not key.startswith("approved_")}
    asyncio.run(main_module.get_client(None).execute(UPSERT_ETL_TRANSFORM_SPEC_MUTATION, {"obj": synced}))
    assert app_approval.is_approved(STORE.transform_spec[spec_id])


# --- who may approve --------------------------------------------------------------------------

def test_the_route_is_an_operator_route():
    assert main_module._is_operator_route("PUT", ROUTE)


@pytest.mark.parametrize("headers", [{}, {"X-Admin-Secret": "wrong"}, ALICE])
def test_a_caller_without_the_admin_secret_cannot_approve(monkeypatch, headers):
    spec_id = catalog_app_piece()
    monkeypatch.setattr(settings, "demo_mode", False)  # a live adapter: the operator guard is on
    monkeypatch.setattr(settings, "admin_route_secret", "operator-secret")
    response = client.put(ROUTE, headers=headers, json={
        "spec_id": spec_id, "approved": True, "tapis_app_id": "whisper", "app_version": "0.2.2"})
    assert response.status_code == 403 and response.json()["detail"]["code"] == "ADMIN_AUTH_REQUIRED"
    assert STORE.transform_spec[spec_id].get("approved_app_id") is None


# --- a flow with the piece ----------------------------------------------------------------------

def flow_plan(monkeypatch, spec_id):
    flow = {"configuration_id": "cfg-1", "label": "t", "parameters": [], "outputs": [],
            "thread_bindings": {},
            "steps": [{"position": 1, "etl_process_id": spec_id, "settings": {},
                       "wires": [{"to": {"input": 1}, "from": {"flow_input": "in:audio"}}]}]}

    async def load(h, configuration_id):
        return flow
    monkeypatch.setattr(main_module, "_load_flow", load)
    audio = client.post("/data-objects", json={
        "label": "audio", "resource_uri": "tapis://sys/recordings", "format": "directory",
        "variables": [{"standard_variable_uri": V + "audio"}]}).json()["id"]
    return client.post("/plans/flow", headers=ALICE, json={"flow_id": "cfg-1", "inputs": {"in:audio": audio}})


def test_a_flow_plans_for_a_non_owner_only_once_the_piece_is_approved(monkeypatch):
    spec_id = catalog_app_piece()
    refused = flow_plan(monkeypatch, spec_id)
    assert refused.status_code == 403 and refused.json()["detail"]["code"] == "APP_STEP_NOT_APPROVED"
    approve(spec_id)
    accepted = flow_plan(monkeypatch, spec_id)
    assert accepted.status_code == 200, accepted.text
    piece = accepted.json()["plan_json"]["flow"]["pieces"][0]
    assert (piece["approved_app_id"], piece["approved_app_version"]) == ("whisper", "0.2.2")
    approve(spec_id, approved=False)
    assert flow_plan(monkeypatch, spec_id).status_code == 403
