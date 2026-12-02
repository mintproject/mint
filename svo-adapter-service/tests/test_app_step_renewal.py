"""A flow's Tapis app step renews the runner's token through the keeper.

The planner refuses such a step when the keeper is off, submit refuses one that is not
approved, the keeper's address and credential reach the step's task as inputs and never
the Tapis job's environment, and a folder in the job's archive can be an output.
Demo mode, Tapis stubbed. Design: docs/design/2026-12-02-transcription-flow-step.md, 2a and 2b.
"""
from __future__ import annotations

import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import main as main_module  # noqa: E402
from app import tapis  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.store import STORE  # noqa: E402

client = TestClient(app)
V = "https://example.org/"
ALICE = {"Authorization": "Bearer tok-alice"}
USERS = {"tok-alice": "alice"}


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: USERS.get(token))
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()


@pytest.fixture
def keeper(monkeypatch):
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())


@pytest.fixture
def submitted(monkeypatch):
    seen = []

    def submit(pipeline, args, **kwargs):
        seen.append({"pipeline": pipeline, "args": args})
        return {"uuid": "tapis-run-1", "pipelineId": pipeline["id"]}

    async def run_token(args, caller_token):
        return {**args, "tapis_token": {"value": "run-token"}}
    monkeypatch.setattr(main_module.tapis, "submit_tapis_workflow", submit)
    monkeypatch.setattr(main_module, "_with_run_token", run_token)
    return seen


def app_piece(*, owner=None, outputs=None, env=None, files=None):
    body = {
        "name": "transcribe", "method": "tapis_job", "tapis_app_id": "whisper", "transform_type": "custom",
        "file_inputs": files or [{"name": "recordings", "from_arg": "source_uri", "target_path": "recordings"}],
        "env_from_args": env or {"STAGE": "stage"},
        "parameters_schema_json": {"properties": {"stage": {"type": "string"}}},
        "contracts": [
            {"role": "input", "standard_variable_uri": V + "audio"},
            *(outputs or [
                {"role": "output", "standard_variable_uri": V + "text",
                 "schema_requirement_json": {"archived_directory": "transcripts"}},
                {"role": "output", "standard_variable_uri": V + "report",
                 "schema_requirement_json": {"archived_file": "report.json"}}])]}
    response = client.post("/transform-specs", json=body)
    assert response.status_code == 200, response.text
    spec_id = response.json()["id"]
    if owner:
        STORE.transform_spec[spec_id]["owner_username"] = owner
    return spec_id


def stored_flow(monkeypatch, piece_id):
    flow = {"configuration_id": "cfg-1", "label": "transcribe", "parameters": [],
            "outputs": [{"step": 1, "output": 1}], "thread_bindings": {},
            "steps": [{"position": 1, "etl_process_id": piece_id, "settings": {},
                       "wires": [{"to": {"input": 1}, "from": {"flow_input": "in:audio"}}]}]}

    async def load(h, configuration_id):
        return flow if configuration_id == "cfg-1" else None
    monkeypatch.setattr(main_module, "_load_flow", load)


def plan():
    audio = client.post("/data-objects", json={
        "label": "audio", "resource_uri": "tapis://sys/recordings", "format": "directory",
        "variables": [{"standard_variable_uri": V + "audio"}]}).json()["id"]
    return client.post("/plans/flow", headers=ALICE, json={"flow_id": "cfg-1", "inputs": {"in:audio": audio}})


def pipeline_of(response):
    body = response.json()
    return tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": body["plan_json"]})


def app_task(pipeline):
    return next(t for t in pipeline["tasks"] if "whisper" in t["code"])


def spec_of(task):
    import ast
    import json
    line = next(l for l in task["code"].splitlines() if l.startswith("_SPEC = json.loads("))
    return json.loads(ast.literal_eval(line[len("_SPEC = json.loads("):-1]))


# --- plan time -------------------------------------------------------------------------------

def test_a_flow_with_an_app_step_is_refused_at_plan_when_the_keeper_is_off(monkeypatch):
    stored_flow(monkeypatch, app_piece())
    response = plan()
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "APP_STEP_RENEWAL_UNAVAILABLE"


def test_with_the_keeper_on_the_app_step_gets_the_keepers_address_as_task_inputs_only(monkeypatch, keeper):
    stored_flow(monkeypatch, app_piece())
    response = plan()
    assert response.status_code == 200, response.text
    task = app_task(pipeline_of(response))
    for env, arg in (("TOKEN_URL", "token_url"), ("TOKEN_FETCH_TOKEN", "token_fetch_token"),
                     ("TOKEN_FETCH_EXPIRES", "token_fetch_expires")):
        assert task["input"][env]["value_from"] == {"args": arg}
    # The job's environment is the app's own settings, nothing the adapter owns.
    assert spec_of(task)["env_keys"] == ["STAGE"]


def test_the_token_arguments_are_declared_on_the_pipeline(monkeypatch, keeper):
    stored_flow(monkeypatch, app_piece())
    pipeline = pipeline_of(plan())
    assert {"token_url", "token_fetch_token", "token_fetch_expires"} <= set(pipeline["params"])


# --- directory output -----------------------------------------------------------------------

def test_a_directory_output_and_a_file_output_are_planned_side_by_side(monkeypatch, keeper):
    stored_flow(monkeypatch, app_piece())
    response = plan()
    assert response.status_code == 200, response.text
    flow_outputs = response.json()["plan_json"]["steps"][0]["flow_outputs"]
    assert flow_outputs["directories"] == {"1": "transcripts"} and flow_outputs["files"] == {"2": "report.json"}
    assert spec_of(app_task(pipeline_of(response)))["outputs"] == [
        {"id": "result", "directory": "transcripts"}, {"id": "result_2", "file": "report.json"}]


@pytest.mark.parametrize("name", ["../etc", "a/b", "tran*", "", "tapisjob.out", ".."])
def test_a_directory_name_is_one_plain_folder_name(monkeypatch, keeper, name):
    stored_flow(monkeypatch, app_piece(outputs=[
        {"role": "output", "standard_variable_uri": V + "text",
         "schema_requirement_json": {"archived_directory": name or ["x"]}}]))
    response = plan()
    assert response.status_code in (422, 200)
    if response.status_code == 200:
        # An empty name is no declaration: the output is the archive folder, as before.
        assert "directories" not in response.json()["plan_json"]["steps"][0]["flow_outputs"]
    else:
        assert response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"


def test_an_output_cannot_be_a_file_and_a_folder(monkeypatch, keeper):
    stored_flow(monkeypatch, app_piece(outputs=[
        {"role": "output", "standard_variable_uri": V + "text",
         "schema_requirement_json": {"archived_directory": "transcripts", "archived_file": "a.txt"}}]))
    response = plan()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"


# --- what an app piece may bind -------------------------------------------------------------

@pytest.mark.parametrize("arg", ["token_url", "token_fetch_token", "token_fetch_expires", "signal_token"])
def test_an_app_piece_may_not_bind_a_keeper_argument_as_env(monkeypatch, keeper, arg):
    stored_flow(monkeypatch, app_piece(env={"SECRET_LOOK": arg}))
    response = plan()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"
    assert arg in response.json()["detail"]["message"]


@pytest.mark.parametrize("arg", ["token_url", "token_fetch_token", "token_fetch_expires"])
def test_an_app_piece_may_not_take_a_keeper_argument_as_a_file_input(monkeypatch, keeper, arg):
    stored_flow(monkeypatch, app_piece(files=[
        {"name": "recordings", "from_arg": "source_uri", "target_path": "recordings"},
        {"name": "leak", "from_arg": arg}]))
    response = plan()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"
    assert arg in response.json()["detail"]["message"]


@pytest.mark.parametrize("env", ["TOKEN_URL", "TOKEN_FETCH_TOKEN", "TOKEN_FETCH_EXPIRES"])
def test_an_app_piece_may_not_name_a_keeper_input_as_an_env_key(monkeypatch, keeper, env):
    stored_flow(monkeypatch, app_piece(env={env: "stage"}))
    response = plan()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"


@pytest.mark.parametrize("env", ["TAPIS_TOKEN", "TAPIS_BASE_URL", "ALLOCATION"])
def test_an_input_the_adapter_owns_never_reaches_the_jobs_environment(monkeypatch, keeper, env):
    stored_flow(monkeypatch, app_piece(env={env: "tapis_token", "STAGE": "stage"}))
    response = plan()
    assert response.status_code == 200, response.text
    assert spec_of(app_task(pipeline_of(response)))["env_keys"] == ["STAGE"]


# --- submit ---------------------------------------------------------------------------------

def test_submit_stores_the_token_with_the_keeper_and_hands_the_step_its_address(monkeypatch, keeper, submitted):
    stored_flow(monkeypatch, app_piece(owner="alice"))
    plan_id = plan().json()["plan_id"]
    response = client.post("/workflows/submit", headers=ALICE, json={"plan_id": plan_id, "args": {}})
    assert response.status_code == 200, response.text
    args = submitted[0]["args"]
    assert args["token_url"]["value"].startswith("https://svo.example/runs/") and args["token_url"]["value"].endswith("/token")
    assert args["token_fetch_token"]["value"] and args["token_fetch_expires"]["value"].isdigit()
    run = STORE.run[response.json()["run_id"]]
    assert run["run_token_enc"] and "run-token" not in str(run["run_token_enc"])
    assert "token_fetch_token" not in response.text


def test_a_plan_is_refused_for_an_app_step_that_is_not_the_runners_own_or_approved(monkeypatch, keeper):
    # The check a submit makes, made when the flow is planned: no plan is accepted that a submit refuses.
    stored_flow(monkeypatch, app_piece(owner="bob"))
    response = plan()
    assert response.status_code == 403 and response.json()["detail"]["code"] == "APP_STEP_NOT_APPROVED"


def test_submit_refuses_an_app_step_that_stopped_being_the_runners_own_after_planning(monkeypatch, keeper, submitted):
    piece = app_piece(owner="alice")
    stored_flow(monkeypatch, piece)
    plan_id = plan().json()["plan_id"]
    STORE.transform_spec[piece]["owner_username"] = "bob"
    response = client.post("/workflows/submit", headers=ALICE, json={"plan_id": plan_id, "args": {}})
    assert response.status_code == 403 and response.json()["detail"]["code"] == "APP_STEP_NOT_APPROVED"
    assert submitted == []


def test_a_dry_run_makes_the_same_checks_as_a_submit(monkeypatch, keeper, submitted):
    piece = app_piece(owner="alice")
    stored_flow(monkeypatch, piece)
    plan_id = plan().json()["plan_id"]
    dry = {"plan_id": plan_id, "args": {}, "dry_run": True}
    assert client.post("/workflows/submit", headers=ALICE, json=dry).status_code == 200
    STORE.transform_spec[piece]["owner_username"] = "bob"
    refused = client.post("/workflows/submit", headers=ALICE, json=dry)
    assert refused.status_code == 403 and refused.json()["detail"]["code"] == "APP_STEP_NOT_APPROVED"
    STORE.transform_spec[piece]["owner_username"] = "alice"
    monkeypatch.setattr(settings, "run_token_keeper_enabled", False)
    refused = client.post("/workflows/submit", headers=ALICE, json=dry)
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "APP_STEP_RENEWAL_UNAVAILABLE"
    assert submitted == []


def test_a_submit_with_no_token_for_the_keeper_is_refused_not_skipped(monkeypatch, keeper, submitted):
    stored_flow(monkeypatch, app_piece(owner="alice"))
    plan_id = plan().json()["plan_id"]

    async def no_token(args, caller_token):
        return {**args, "tapis_token": {"value": ""}}
    monkeypatch.setattr(main_module, "_with_run_token", no_token)
    response = client.post("/workflows/submit", headers=ALICE, json={"plan_id": plan_id, "args": {}})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "APP_STEP_TOKEN_MISSING"
    assert submitted == []
    assert all(run["status"] == "failed" for run in STORE.run.values())


@pytest.mark.parametrize("env", ["MY_TOKEN", "AUTH", "whisper_hf"])
@pytest.mark.parametrize("arg", ["tapis_token", "token_url", "token_fetch_token", "signal_token", "ckan_token"])
def test_an_env_name_the_adapter_does_not_own_bound_to_a_credential_never_reaches_the_job(monkeypatch, keeper, env, arg):
    stored_flow(monkeypatch, app_piece(env={env: arg, "STAGE": "stage"}))
    response = plan()
    if response.status_code != 200:
        # Refused outright for the arguments an app piece may not bind at all.
        assert response.status_code == 422 and arg in response.json()["detail"]["message"]
        return
    assert arg == "tapis_token"
    assert spec_of(app_task(pipeline_of(response)))["env_keys"] == ["STAGE"]


def test_a_chains_job_env_never_binds_a_credential():
    env = tapis._env_variables({"stage": "run", "env_from_args": {"MY_TOKEN": "tapis_token", "TOP_N": "top_n"}})
    assert env == [{"key": "STAGE", "value": "run"}, {"key": "TOP_N", "value": "${args.top_n}"}]


def test_submit_refuses_when_the_keeper_was_turned_off_after_planning(monkeypatch, keeper, submitted):
    stored_flow(monkeypatch, app_piece())
    plan_id = plan().json()["plan_id"]
    monkeypatch.setattr(settings, "run_token_keeper_enabled", False)
    response = client.post("/workflows/submit", headers=ALICE, json={"plan_id": plan_id, "args": {}})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "APP_STEP_RENEWAL_UNAVAILABLE"
    assert submitted == []
