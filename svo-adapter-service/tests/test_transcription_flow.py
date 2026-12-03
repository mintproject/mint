"""The transcribe-recordings piece and the Transcribe only flow, offline.

The definitions in examples/ must pass the adapter's own checks and plan, and the
registration script must send nothing unless --live, with every credential, is given.
Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import register_transcription_flow as script  # noqa: E402
from app import main as main_module  # noqa: E402
from app import tapis  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.mint_sync import etl_process_to_spec_row  # noqa: E402
from app.store import STORE  # noqa: E402

client = TestClient(app)
ALICE = {"Authorization": "Bearer tok-alice"}
GIB = 1024 ** 3
RECORDINGS = [{"name": "a.mp4", "url": "https://files.example.org/a.mp4"},
              {"name": "b.m4a", "url": "https://files.example.org/b.m4a"}]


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
    monkeypatch.setattr(settings, "flow_collection_tapis_systems", "")


def definitions():
    return script.load()


def test_the_definitions_pass_the_adapters_checks():
    spec, flow = definitions()
    assert script.problems(spec, flow) == []
    assert spec["app_version"] == "0.2.2" and spec["tapis_app_id"] == "whisper-transcription-folder"


def test_a_piece_with_no_pinned_version_or_a_wrong_wire_is_refused():
    spec, flow = definitions()
    assert any("pin its app_version" in p for p in script.problems({**spec, "app_version": None}, flow))
    bad = {**flow, "steps": [{**flow["steps"][0], "wires": [{"to": {"input": 3}, "from": {"flow_input": "recordings"}}]}]}
    assert script.problems(spec, bad)
    other = {**flow, "steps": [{**flow["steps"][0], "etl_process_id": "elsewhere"}]}
    assert any("must all name the piece" in p for p in script.problems(spec, other))


def synced_piece(spec):
    """The registry row a sync of the catalog row would make, as the adapter plans with it."""
    process = script.to_object(spec)
    row = etl_process_to_spec_row({**process, "contracts": process["contracts"]["data"]}, [])
    assert row is not None
    contracts = row["contracts"]["data"] if isinstance(row["contracts"], dict) else row["contracts"]
    row["contracts"] = [{**c, "id": f"c{i}"} for i, c in enumerate(contracts)]
    STORE.transform_spec[row["id"]] = row
    return row


def stored_flow(monkeypatch, flow, piece_id):
    """The flow as the catalog holds it: inputs and the thread bindings named by input id."""
    ids = {item["key"]: "in:" + item["key"] for item in flow["inputs"]}
    bindings = {"collections": [ids[k] for k in flow["thread_bindings"]["collections"]],
                "collection_limits": {ids[k]: v for k, v in flow["thread_bindings"]["collection_limits"].items()}}
    stored = {"configuration_id": "cfg-1", "label": flow["configuration"]["label"], "parameters": [],
              "outputs": [{"step": o["step"], "output": o["output"]} for o in flow["outputs"]],
              "thread_bindings": bindings,
              "steps": [{**step, "etl_process_id": piece_id, "wires": [
                  {**w, "from": {"flow_input": ids[w["from"]["flow_input"]]}} for w in step["wires"]]}
                  for step in flow["steps"]]}

    async def load(h, configuration_id):
        return stored if configuration_id == "cfg-1" else None
    monkeypatch.setattr(main_module, "_load_flow", load)


def plan():
    return client.post("/plans/flow", headers=ALICE, json={
        "flow_id": "cfg-1", "inputs": {},
        "collections": {"in:recordings": {"label": "Recordings", "resources": RECORDINGS}}})


def test_the_flow_gathers_the_recordings_then_transcribes_once_the_piece_is_approved(monkeypatch):
    spec, flow = definitions()
    row = synced_piece(spec)
    stored_flow(monkeypatch, flow, row["id"])
    refused = plan()
    assert refused.status_code == 403 and refused.json()["detail"]["code"] == "APP_STEP_NOT_APPROVED"

    approved = client.put("/admin/transform-spec-app-approval", json={
        "spec_id": row["id"], "approved": True, "tapis_app_id": spec["tapis_app_id"], "app_version": spec["app_version"]})
    assert approved.status_code == 200, approved.text
    response = plan()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]

    assert plan_json["flow"]["collections"][0]["gather"] == "gather-1"
    (step,) = plan_json["steps"]
    assert step["tapis_app_id"] == "whisper-transcription-folder" and step["app_version"] == "0.2.2"
    assert step["wires"] == [{"to": {"input": 0}, "from": {"gather": "gather-1"}}]
    assert step["flow_outputs"]["directories"] == {"0": "transcripts"}
    assert step["flow_outputs"]["files"] == {"1": "report.json"}
    assert plan_json["flow"]["pieces"][0]["approved_app_version"] == "0.2.2"

    pipeline = tapis.generate_tapis_workflow({"id": response.json()["plan_id"], "plan_json": plan_json})
    ids = [task["id"] for task in pipeline["tasks"]]
    assert ids[0] == "gather-1" and len(ids) == 2
    gather = next(t for t in pipeline["tasks"] if t["id"] == "gather-1")
    spec_line = next(l for l in gather["code"].splitlines() if l.startswith("_SPEC = json.loads("))
    assert str(20 * GIB) in spec_line
    # The allocation is the run's: the app task reads it from the run's arguments.
    app_task = next(t for t in pipeline["tasks"] if t["id"] != "gather-1")
    assert app_task["input"]["ALLOCATION"]["value_from"] == {"args": "allocation"}


def test_a_collection_above_the_twenty_gib_limit_is_refused(monkeypatch):
    spec, flow = definitions()
    row = synced_piece(spec)
    client.put("/admin/transform-spec-app-approval", json={
        "spec_id": row["id"], "approved": True, "tapis_app_id": spec["tapis_app_id"], "app_version": spec["app_version"]})
    flow["thread_bindings"]["collection_limits"]["recordings"]["max_bytes"] = settings.flow_collection_max_bytes_cap + 1
    stored_flow(monkeypatch, flow, row["id"])
    response = plan()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_COLLECTION_LIMIT_REFUSED"


# --- the registration script ----------------------------------------------------------------

@pytest.fixture
def no_network(monkeypatch):
    sent = []

    def refuse(request, *args, **kwargs):
        sent.append(request.full_url)
        raise AssertionError(f"a request was sent: {request.full_url}")
    monkeypatch.setattr(script.urllib.request, "urlopen", refuse)
    return sent


def test_the_default_is_a_dry_run_that_prints_both_payloads_and_sends_nothing(monkeypatch, capsys, no_network):
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py"])
    script.main()
    out = capsys.readouterr().out
    assert "DRY RUN" in out and "POST /flows body" in out and "transcribe-recordings" in out
    assert no_network == []


def test_live_needs_every_credential_and_sends_nothing_without_them(monkeypatch, no_network):
    for name in script.CREDENTIALS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py", "--live"])
    with pytest.raises(SystemExit) as stopped:
        script.main()
    assert "MINT_HASURA_ADMIN_SECRET" in str(stopped.value) and no_network == []
    monkeypatch.setenv("MINT_HASURA_ADMIN_SECRET", "x")
    monkeypatch.setenv("TAPIS_TOKEN", "x")
    with pytest.raises(SystemExit) as stopped:  # the adapter's admin secret is still missing
        script.main()
    assert "SVO_ADAPTER_ADMIN_ROUTE_SECRET" in str(stopped.value) and no_network == []


def test_dry_run_and_live_cannot_be_combined(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py", "--dry-run", "--live"])
    with pytest.raises(SystemExit):
        script.main()
