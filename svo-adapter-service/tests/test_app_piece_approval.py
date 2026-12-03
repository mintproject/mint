"""A catalog administrator approves a Tapis app piece for the app it names and how it runs it.

Without the approval a catalog-registered app piece runs only for its owner. The approval pins the
app's owner, container image and the image's registry digest, and a hash of the piece's job-shaping
fields; the pins are read again at plan, submit and resume. Demo mode, Tapis and the registry faked.
Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3 and the decision "A".
"""
from __future__ import annotations

import asyncio
import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import app_approval, app_pinning, tapis  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.hasura import SET_SPEC_APP_APPROVAL_MUTATION, UPSERT_ETL_TRANSFORM_SPEC_MUTATION  # noqa: E402
from app.main import app  # noqa: E402
from app.store import STORE, InMemoryHasura  # noqa: E402

client = TestClient(app)
V = "https://example.org/"
ALICE = {"Authorization": "Bearer tok-alice"}
ROOT = {"Authorization": "Bearer tok-root"}
IMAGE = "docker://ghcr.io/example/whisper:sha-36de5ff"
DIGEST = "sha256:" + "0" * 63 + "1"


class World:
    """What Tapis and the registry say about the app, changed by a test to make it drift."""
    def __init__(self):
        self.app = {"owner": "wmobley", "containerImage": IMAGE}
        self.digest = DIGEST
        self.registry_down = False
        self.tapis_down = False
        self.reads = []


@pytest.fixture
def world(monkeypatch):
    state = World()

    def fetch_app(token, app_id, version):
        state.reads.append((token, app_id, version))
        if state.tapis_down:
            raise app_pinning.PinError("APP_UNREADABLE", "down", 503)
        if state.app is None:
            raise app_pinning.PinError("APP_NOT_FOUND", "no such app")
        return state.app

    def resolve_digest(image):
        if state.registry_down:
            raise app_pinning.PinError("IMAGE_DIGEST_UNAVAILABLE", "down", 503)
        return state.digest
    monkeypatch.setattr(app_pinning, "fetch_app", fetch_app)
    monkeypatch.setattr(app_pinning, "resolve_digest", resolve_digest)
    return state


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(main_module.tapis, "userinfo_username",
                        lambda token: {"tok-alice": "alice", "tok-root": "root"}.get(token))

    async def is_admin(token, username, *, strict):
        return username == "root"
    monkeypatch.setattr(main_module, "_is_catalog_admin", is_admin)
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())


def catalog_app_piece(version="0.2.2", **more):
    """An app piece a catalog author (bob) registered; the runner is alice."""
    body = {"name": "transcribe", "method": "tapis_job", "tapis_app_id": "whisper", "transform_type": "custom",
            "app_version": version,
            "file_inputs": [{"name": "recordings", "from_arg": "source_uri", "target_path": "recordings"}],
            "env_from_args": {}, "parameters_schema_json": {"properties": {}},
            "contracts": [{"role": "input", "standard_variable_uri": V + "audio"},
                          {"role": "output", "standard_variable_uri": V + "text"}], **more}
    response = client.post("/transform-specs", json=body)
    assert response.status_code == 200, response.text
    spec_id = response.json()["id"]
    STORE.transform_spec[spec_id].update(owner_username="bob", mint_etl_process_id="etl-1")
    return spec_id


def approve(spec_id, version="0.2.2", app_id="whisper", approved=True, headers=ROOT, **more):
    return client.put(f"/transform-specs/{spec_id}/app-approval", headers=headers, json={
        "approved": approved, "tapis_app_id": app_id, "app_version": version, **more})


def step_for(spec_id):
    spec = STORE.transform_spec[spec_id]
    return {"step": 1, "tapis_app_id": spec["tapis_app_id"], "app_version": app_approval.app_version(spec)}


def untrusted(spec_id, user="alice", step=None):
    return main_module._step_untrusted(step or step_for(spec_id), STORE.transform_spec[spec_id], user)


def approved_piece(world, **more):
    spec_id = catalog_app_piece(**more)
    assert approve(spec_id).status_code == 200
    return spec_id


# --- who is trusted ---------------------------------------------------------------------------

def test_an_unapproved_catalog_app_piece_is_untrusted_for_anyone_but_its_owner():
    spec_id = catalog_app_piece()
    assert untrusted(spec_id) is True
    assert untrusted(spec_id, user="bob") is False


def test_the_runners_own_piece_and_an_ownerless_non_catalog_piece_stay_trusted_with_no_approval():
    own = catalog_app_piece()
    STORE.transform_spec[own]["owner_username"] = "alice"
    assert untrusted(own) is False
    seeded = catalog_app_piece()
    STORE.transform_spec[seeded].update(owner_username=None, mint_etl_process_id=None)
    assert untrusted(seeded) is False
    STORE.transform_spec[seeded]["mint_etl_process_id"] = "etl-9"      # an ownerless catalog piece is not
    assert untrusted(seeded) is True


def test_an_approved_piece_runs_for_a_non_owner(world):
    spec_id = catalog_app_piece()
    response = approve(spec_id, reason="reviewed the image")
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["approved_by"], body["approved_app_owner"], body["approved_app_image"],
            body["approved_app_digest"]) == ("root", "wmobley", IMAGE, DIGEST)
    row = STORE.transform_spec[spec_id]
    assert row["approved_spec_sha256"] == app_approval.job_fields_sha256(row) and row["approved_at"]
    assert untrusted(spec_id) is False
    (event,) = [e for e in STORE.provenance if e["event_type"] == "transform_spec_app_approval_set"]
    assert event["payload_json"]["approved_by"] == "root" and event["payload_json"]["reason"] == "reviewed the image"
    assert event["payload_json"]["approved_app_digest"] == DIGEST


def test_the_approval_and_its_event_are_one_request(world, monkeypatch):
    assert "update_adapter_transform_spec_by_pk" in SET_SPEC_APP_APPROVAL_MUTATION
    assert "insert_adapter_provenance_event_one" in SET_SPEC_APP_APPROVAL_MUTATION
    spec_id = catalog_app_piece()
    seen = []
    original = InMemoryHasura.execute

    async def spy(self, query, variables=None):
        seen.append(query.split("(")[0].split("{")[0].strip())
        return await original(self, query, variables)
    monkeypatch.setattr(InMemoryHasura, "execute", spy)
    assert approve(spec_id).status_code == 200
    assert seen.count("mutation SetSpecAppApproval") == 1 and "mutation Provenance" not in seen


# --- who may approve, and what is refused ---------------------------------------------------------

@pytest.mark.parametrize("headers,status", [({}, 401), (ALICE, 403)])
def test_only_a_signed_in_catalog_administrator_can_approve(world, headers, status):
    spec_id = catalog_app_piece()
    response = approve(spec_id, headers=headers)
    assert response.status_code == status
    assert STORE.transform_spec[spec_id].get("approved_app_id") is None and untrusted(spec_id) is True


def test_the_shared_secret_approval_route_is_gone():
    spec_id = catalog_app_piece()
    response = client.put("/admin/transform-spec-app-approval", json={"spec_id": spec_id, "approved": True})
    assert response.status_code == 404


def test_an_approval_is_refused_when_tapis_has_no_such_app(world):
    world.app = None
    spec_id = catalog_app_piece()
    refused = approve(spec_id)
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "APP_NOT_FOUND"
    assert STORE.transform_spec[spec_id].get("approved_app_id") is None


def test_an_approval_fails_closed_when_the_registry_cannot_be_asked(world):
    world.registry_down = True
    spec_id = catalog_app_piece()
    refused = approve(spec_id)
    assert refused.status_code == 503 and refused.json()["detail"]["code"] == "IMAGE_DIGEST_UNAVAILABLE"
    assert STORE.transform_spec[spec_id].get("approved_app_id") is None
    assert not [e for e in STORE.provenance if e["event_type"] == "transform_spec_app_approval_set"]


def test_an_approval_is_refused_for_a_version_other_than_the_one_the_piece_names(world):
    spec_id = catalog_app_piece()
    refused = approve(spec_id, version="0.2.1")
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "APP_APPROVAL_MISMATCH"
    assert approve(spec_id, app_id="other").status_code == 409
    assert untrusted(spec_id) is True


def test_a_piece_naming_another_image_than_the_app_has_is_refused(world):
    spec_id = catalog_app_piece()
    STORE.transform_spec[spec_id]["container_image"] = "docker://ghcr.io/example/other:sha-1"
    assert approve(spec_id).json()["detail"]["code"] == "APP_IMAGE_MISMATCH"


def test_a_piece_with_no_pinned_version_cannot_be_approved(world):
    spec_id = catalog_app_piece(version=None)
    refused = approve(spec_id, version=None)
    assert refused.status_code == 400 and refused.json()["detail"]["code"] == "APP_VERSION_REQUIRED"
    assert untrusted(spec_id) is True


def test_a_piece_that_runs_no_app_cannot_be_approved(world):
    spec_id = client.post("/transform-specs", json={
        "name": "plain", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "input", "standard_variable_uri": V + "a"},
                      {"role": "output", "standard_variable_uri": V + "b"}]}).json()["id"]
    refused = approve(spec_id, version="1", app_id="x")
    assert refused.status_code == 400 and refused.json()["detail"]["code"] == "NO_TAPIS_APP"


def test_an_unknown_piece_is_a_404(world):
    assert approve("no-such-piece").status_code == 404


def _catalog_with(monkeypatch, process):
    reads = []

    class Catalog:
        def __init__(self, token):
            self.token = token

        async def execute(self, query, variables):
            reads.append((self.token, variables))
            return {"modelcatalog_etl_process_by_pk": process}
    monkeypatch.setattr(main_module, "_caller_catalog", Catalog)
    return reads


def test_a_piece_not_yet_in_the_registry_is_copied_from_the_catalog_then_approved(world, monkeypatch):
    spec_id = catalog_app_piece()
    row = STORE.transform_spec.pop(spec_id)          # registered in the catalog, not yet synced
    reads = _catalog_with(monkeypatch, {"id": spec_id})
    synced = []

    async def sync_one(hasura_client, process):
        synced.append(process)
        STORE.transform_spec[spec_id] = row
        return row
    import app.mint_sync as mint_sync
    monkeypatch.setattr(mint_sync, "sync_one_etl_process", sync_one)
    response = approve(spec_id)
    assert response.status_code == 200, response.text
    assert reads == [("tok-root", {"id": spec_id})]   # read as the approver, one piece only
    assert synced == [{"id": spec_id}]
    assert STORE.transform_spec[spec_id]["approved_by"] == "root"


def test_a_piece_in_neither_the_registry_nor_the_catalog_is_still_a_404(world, monkeypatch):
    _catalog_with(monkeypatch, None)
    response = approve("https://w3id.org/okn/i/mint/etl/nothing")
    assert response.status_code == 404 and response.json()["detail"]["code"] == "PIECE_NOT_FOUND"


# --- what lapses an approval ------------------------------------------------------------------------

def test_an_approval_lapses_when_the_piece_moves_to_another_version_or_app(world):
    spec_id = approved_piece(world)
    spec = STORE.transform_spec[spec_id]
    hints = spec["parameters_schema_json"]["tapis"]       # where a demo spec keeps its app version
    hints["app_version"] = "0.2.3"
    assert untrusted(spec_id) is True
    hints["app_version"] = "0.2.2"
    assert untrusted(spec_id) is False
    spec["tapis_app_id"] = "another-app"
    assert untrusted(spec_id) is True


@pytest.mark.parametrize("change", [
    lambda s: s["parameters_schema_json"]["tapis"].update(env_from_args={"X": "x"}),
    lambda s: s["parameters_schema_json"]["tapis"].update(file_inputs=[{"name": "other", "from_arg": "source_uri"}]),
    lambda s: s["parameters_schema_json"]["tapis"].update(stage="another"),
    lambda s: s["parameters_schema_json"]["tapis"].update(app_args={"batch_size": "batch_size"}),
    lambda s: s.update(container_image="docker://ghcr.io/example/other:sha-1"),
    lambda s: s["contracts"][1].update(schema_requirement_json={"archived_directory": "elsewhere"}),
    lambda s: s["parameters_schema_json"].update(properties={"new": {"type": "string"}}),
    lambda s: s["parameters_schema_json"].setdefault("metadata", {}).setdefault("runtime", {}).update(secrets=[{"name": "k"}]),
], ids=["env", "files", "stage", "app_args", "image", "outputs", "arguments", "secrets"])
def test_an_approval_lapses_when_anything_that_shapes_the_job_changes(world, change):
    spec_id = approved_piece(world)
    assert untrusted(spec_id) is False
    change(STORE.transform_spec[spec_id])
    assert untrusted(spec_id) is True


def test_a_step_that_runs_another_version_than_the_approved_one_is_untrusted(world):
    spec_id = approved_piece(world)
    for odd in ({"app_version": "0.1.5"}, {"app_version": None}, {"app_version": ""}, {"app_version": "${LATEST}"},
                {"tapis_app_id": "other"}):
        assert untrusted(spec_id, step={**step_for(spec_id), **odd}) is True, odd
    # The step's own top-level version counts, not one resolved for it from the registry row.
    assert untrusted(spec_id, step={"step": 1, "tapis_app_id": "whisper"}) is True


def test_an_empty_version_never_wins_over_the_one_packed_with_the_hints():
    spec = {"app_version": "", "parameters_schema_json": {"tapis": {"app_version": "0.2.2"}}}
    assert app_approval.app_version(spec) == "0.2.2"
    from app.planner import _carry_job_hints
    step = {}
    _carry_job_hints(step, spec)
    assert step["app_version"] == "0.2.2"


def test_a_revoked_approval_is_refused_again(world):
    spec_id = approved_piece(world)
    revoked = approve(spec_id, approved=False, reason="image rebuilt")
    assert revoked.status_code == 200 and revoked.json()["approved"] is False
    row = STORE.transform_spec[spec_id]
    assert all(row[k] is None for k in ("approved_app_id", "approved_app_digest", "approved_spec_sha256"))
    assert untrusted(spec_id) is True
    assert [e["payload_json"]["action"] for e in STORE.provenance
            if e["event_type"] == "transform_spec_app_approval_set"] == ["approved", "withdrawn"]
    assert approve(spec_id, approved=False).status_code == 200      # nothing to withdraw: nothing recorded
    assert len([e for e in STORE.provenance if e["event_type"] == "transform_spec_app_approval_set"]) == 2


def test_a_non_admin_cannot_withdraw(world):
    spec_id = approved_piece(world)
    assert approve(spec_id, approved=False, headers=ALICE).status_code == 403
    assert untrusted(spec_id) is False


def test_a_sync_never_writes_the_approval(world):
    assert "approved_" not in UPSERT_ETL_TRANSFORM_SPEC_MUTATION
    spec_id = approved_piece(world)
    synced = {key: value for key, value in STORE.transform_spec[spec_id].items() if not key.startswith("approved_")}
    synced["contracts"] = {"data": synced["contracts"]}          # the shape a sync upsert sends
    asyncio.run(main_module.get_client(None).execute(UPSERT_ETL_TRANSFORM_SPEC_MUTATION, {"obj": synced}))
    assert app_approval.is_approved(STORE.transform_spec[spec_id])


# --- a flow with the piece: the pins are read again --------------------------------------------------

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


def dry_run(plan_id):
    return client.post("/workflows/submit", headers=ALICE, json={"plan_id": plan_id, "args": {}, "dry_run": True})


def code(response):
    return response.json()["detail"]["code"]


def test_a_flow_plans_for_a_non_owner_only_once_the_piece_is_approved(world, monkeypatch):
    spec_id = catalog_app_piece()
    refused = flow_plan(monkeypatch, spec_id)
    assert refused.status_code == 403 and code(refused) == "APP_STEP_NOT_APPROVED"
    approve(spec_id)
    accepted = flow_plan(monkeypatch, spec_id)
    assert accepted.status_code == 200, accepted.text
    plan_json = accepted.json()["plan_json"]
    piece = plan_json["flow"]["pieces"][0]
    assert (piece["approved_app_id"], piece["approved_app_version"], piece["approved_app_digest"]) == (
        "whisper", "0.2.2", DIGEST)
    assert plan_json["steps"][0]["approved_app"] == {"owner": "wmobley", "container_image": IMAGE}
    assert ("tok-alice", "whisper", "0.2.2") in world.reads              # read with the runner's token
    approve(spec_id, approved=False)
    assert flow_plan(monkeypatch, spec_id).status_code == 403


def test_the_task_checks_the_app_right_before_it_posts_the_job(world, monkeypatch):
    spec_id = approved_piece(world)
    body = flow_plan(monkeypatch, spec_id).json()
    pipeline = tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": body["plan_json"]})
    task = next(t for t in pipeline["tasks"] if "whisper" in t["code"])
    text = task["code"]
    assert "APP_CHANGED_SINCE_APPROVAL" in text and text.index("/v3/apps/%s/%s") < text.index("/v3/jobs/submit")
    assert "wmobley" in text and IMAGE in text


def test_a_changed_app_owner_or_image_is_refused_at_plan_and_submit(world, monkeypatch):
    spec_id = approved_piece(world)
    plan_id = flow_plan(monkeypatch, spec_id).json()["plan_id"]
    assert dry_run(plan_id).status_code == 200
    world.app = {"owner": "someone-else", "containerImage": IMAGE}
    refused = dry_run(plan_id)
    assert refused.status_code == 409 and code(refused) == "APP_CHANGED_SINCE_APPROVAL"
    assert code(flow_plan(monkeypatch, spec_id)) == "APP_CHANGED_SINCE_APPROVAL"
    world.app = {"owner": "wmobley", "containerImage": "docker://ghcr.io/example/whisper:sha-evil"}
    assert code(dry_run(plan_id)) == "APP_CHANGED_SINCE_APPROVAL"


def test_a_moved_image_digest_is_refused_at_submit_but_not_asked_at_plan(world, monkeypatch):
    spec_id = approved_piece(world)
    world.digest = "sha256:" + "f" * 64
    planned = flow_plan(monkeypatch, spec_id)                    # the digest is not read at plan
    assert planned.status_code == 200, planned.text
    refused = dry_run(planned.json()["plan_id"])
    assert refused.status_code == 409 and code(refused) == "APP_CHANGED_SINCE_APPROVAL"


def test_submit_fails_closed_when_the_registry_or_tapis_cannot_be_asked(world, monkeypatch):
    spec_id = approved_piece(world)
    plan_id = flow_plan(monkeypatch, spec_id).json()["plan_id"]
    world.registry_down = True
    refused = dry_run(plan_id)
    assert refused.status_code == 503 and code(refused) == "IMAGE_DIGEST_UNAVAILABLE"
    world.registry_down, world.tapis_down = False, True
    assert dry_run(plan_id).status_code == 503


def test_an_owners_own_run_is_not_held_to_the_pins(world, monkeypatch):
    spec_id = catalog_app_piece()
    STORE.transform_spec[spec_id]["owner_username"] = "alice"
    world.reads.clear()
    assert flow_plan(monkeypatch, spec_id).status_code == 200
    assert world.reads == []
