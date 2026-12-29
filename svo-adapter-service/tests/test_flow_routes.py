"""Checking a flow before it is registered, and planning a stored flow."""
from __future__ import annotations

import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import main as main_module  # noqa: E402
from app import tapis  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402

client = TestClient(app)
V = "https://example.org/"
AUTH = {"Authorization": "Bearer tok"}
CODE = "def run(inputs):\n    return 'tapis://sys/out'\n"


@pytest.fixture(autouse=True)
def fresh():
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()


@pytest.fixture
def keeper_on(monkeypatch):
    """A Tapis app step renews its token through the keeper, so the planner needs one."""
    from cryptography.fernet import Fernet
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())


def register(name, inputs, outputs, *, settings_=(), stored=False):
    body = {"name": name, "method": "tapis_function", "contracts": [
        *({"role": "input", "standard_variable_uri": V + i} for i in inputs),
        *({"role": "output", "standard_variable_uri": V + o} for o in outputs)],
        "parameters_schema_json": {"properties": {s: {"type": "string"} for s in settings_}},
        "env_from_args": {"TAPIS_TOKEN": "tapis_token", **{s.upper(): s for s in settings_}}}
    if stored:
        body["metadata"] = {"source": {"language": "python", "code": CODE, "entrypoint": "run"}}
    else:
        body["transform_type"] = "unit_convert"
    response = client.post("/transform-specs", json=body)
    assert response.status_code == 200, response.text
    return response.json()["id"]


def data_object(variable, uri):
    return client.post("/data-objects", json={
        "label": variable, "resource_uri": uri, "format": "directory",
        "variables": [{"standard_variable_uri": V + variable}]}).json()["id"]


def from_input(name, to):
    return {"to": {"input": to}, "from": {"flow_input": name}}


def from_step(source, output, to):
    return {"to": {"input": to}, "from": {"step": source, "output": output}}


@pytest.fixture
def pieces():
    return {
        "ingest": register("ingest", ["corpus"], ["clean"]),
        "score": register("score", ["clean", "lexicon"], ["counts"], settings_=["top_n"]),
        "report": register("report", ["counts", "clean"], ["report"], settings_=["title"]),
    }


def stored_flow(pieces, monkeypatch, **over):
    """Stand in for the catalog: the flow a configuration would hold."""
    flow = {
        "configuration_id": "cfg-1", "label": "dictionary", "parameters": [],
        "outputs": [{"step": 3, "output": 1}], "thread_bindings": {},
    }
    if "steps" not in over:
        flow["steps"] = [
            {"position": 1, "etl_process_id": pieces["ingest"], "settings": {}, "wires": [from_input("in:corpus", 1)]},
            {"position": 2, "etl_process_id": pieces["score"], "settings": {"top_n": "25"},
             "wires": [from_step(1, 1, 1), from_input("in:lexicon", 2)]},
            {"position": 3, "etl_process_id": pieces["report"], "settings": {"title": "Dictionary"},
             "wires": [from_step(2, 1, 1), from_step(1, 1, 2)], "pause_after": False},
        ]
    flow.update(over)

    async def load(h, configuration_id):
        return flow if configuration_id == "cfg-1" else None
    monkeypatch.setattr(main_module, "_load_flow", load)
    return flow


def bound():
    return {"in:corpus": data_object("corpus", "tapis://sys/docs"),
            "in:lexicon": data_object("lexicon", "tapis://sys/lexicon.csv")}


def plan(inputs=None, **over):
    return client.post("/plans/flow", headers=AUTH, json={
        "flow_id": "cfg-1", "inputs": bound() if inputs is None else inputs, **over})


# --- checking a flow before it is registered ----------------------------------

def check(steps, inputs=("corpus", "lexicon")):
    return client.post("/flows/check", headers=AUTH, json={
        "inputs": [{"id": "in:" + name, "contract": {"standard_variable_uri": V + name}} for name in inputs],
        "steps": steps}).json()


def test_a_flow_that_fits_checks_out_and_describes_its_pieces(pieces):
    result = check([
        {"position": 1, "etl_process_id": pieces["ingest"], "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": pieces["score"], "wires": [from_step(1, 1, 1), from_input("in:lexicon", 2)]},
    ])
    assert result["ok"] is True and result["problems"] == []
    assert result["depends_on"] == {"1": [], "2": [1]}
    described = result["pieces"][pieces["score"]]
    assert {key: described[key] for key in ("inputs", "outputs", "settings", "values")} == {
        "inputs": [1, 2], "outputs": [1], "settings": ["top_n"], "values": []}
    assert described["setting_details"] == {"top_n": {"type": "string"}}
    assert described["input_contracts"]["2"] == {"standard_variable_uri": V + "lexicon"}
    assert described["output_contracts"] == {"1": {"standard_variable_uri": V + "counts"}}


def test_a_check_reports_each_problem_with_its_step_and_link(pieces):
    result = check([
        {"position": 1, "etl_process_id": pieces["ingest"], "wires": [from_input("in:lexicon", 1)]},
        {"position": 2, "etl_process_id": "no-such-piece", "wires": []},
    ])
    assert result["ok"] is False
    assert [(p["code"], p["step"]) for p in result["problems"]] == [
        ("FLOW_WIRE_DOES_NOT_FIT", 1), ("FLOW_STEP_EMPTY", 2)]
    assert result["problems"][0]["wire"] == 0


def test_a_check_never_lists_managed_or_secret_arguments_as_settings():
    piece = register("p", ["corpus"], ["clean"], settings_=["top_n", "tapis_base_url", "ckan_token"])
    result = check([{"position": 1, "etl_process_id": piece, "wires": [from_input("in:corpus", 1)]}])
    assert result["pieces"][piece]["settings"] == ["top_n"]


# --- planning a stored flow ---------------------------------------------------

def test_a_flow_is_planned_as_its_graph(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    response = plan()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    steps = plan_json["steps"]
    assert [(s["step"], s["name"], s["depends_on"]) for s in steps] == [
        (1, "ingest", []), (2, "score", [1]), (3, "report", [1, 2])]
    assert steps[1]["wires"] == [
        {"to": {"input": 1}, "from": {"step": 1, "output": 1}},
        {"to": {"input": 2}, "from": {"arg": "source_uri_2"}}]
    assert steps[0]["flow_outputs"] == {"outputs": [1], "values": [], "files": {}}
    assert plan_json["flow"]["configuration_id"] == "cfg-1"
    assert [(i["input_id"], i["arg"]) for i in plan_json["flow"]["inputs"]] == [
        ("in:corpus", "source_uri"), ("in:lexicon", "source_uri_2")]


def test_each_flow_input_is_filled_in_from_its_data_object(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    parameters = {p["name"]: p for p in plan().json()["plan_json"]["parameters"]}
    assert parameters["source_uri"]["default"] == "tapis://sys/docs"
    assert parameters["source_uri_2"]["default"] == "tapis://sys/lexicon.csv"
    for name in ("source_uri", "source_uri_2"):
        assert parameters[name]["managed"] is True and parameters[name]["required"] is False


def test_a_flows_settings_become_defaults(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    parameters = {p["name"]: p for p in plan().json()["plan_json"]["parameters"]}
    assert (parameters["top_n"]["default"], parameters["top_n"]["required"]) == ("25", False)
    assert parameters["title"]["default"] == "Dictionary"


def test_the_planned_flow_becomes_a_wired_pipeline(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    body = plan().json()
    pipeline = tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": body["plan_json"]})
    tasks = {task["id"]: task for task in pipeline["tasks"]}
    report = tasks["step-3-unit_convert"]
    assert report["depends_on"] == [{"id": "step-1-unit_convert"}, {"id": "step-2-unit_convert"}]
    assert report["input"]["SOURCE_1"]["value_from"] == {
        "task_output": {"task_id": "step-2-unit_convert", "output_id": "result"}}
    assert report["input"]["SOURCE_2"]["value_from"] == {
        "task_output": {"task_id": "step-1-unit_convert", "output_id": "result"}}
    assert tasks["step-2-unit_convert"]["input"]["SOURCE_2"]["value_from"] == {"args": "source_uri_2"}
    assert pipeline["params"]["source_uri_2"]["default"] == "tapis://sys/lexicon.csv"


def test_a_configuration_that_is_not_a_flow_is_refused(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    response = client.post("/plans/flow", headers=AUTH, json={"flow_id": "a-model", "inputs": {}})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_NOT_FOUND"


def test_every_input_the_flow_reads_needs_a_data_object(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 422
    assert response.json()["detail"] == {
        "code": "FLOW_INPUT_NOT_BOUND", "inputs": ["in:lexicon"],
        "message": "the flow needs a data object for each of these inputs"}
    missing = plan({"in:corpus": "nope", "in:lexicon": data_object("lexicon", "tapis://sys/l")})
    assert missing.status_code == 404 and missing.json()["detail"]["code"] == "DATA_OBJECT_NOT_FOUND"


def optional_lexicon_flow(monkeypatch, optional=True):
    """A flow whose lexicon is a location handed to a setting, with a built-in default."""
    ingest = register("ingest", ["corpus"], ["clean"])
    score = register("score", ["clean"], ["counts"], settings_=["lexicon_uri"])
    return stored_flow({}, monkeypatch, outputs=[{"step": 2, "output": 1}],
                       inputs=[{"id": "in:corpus", "optional": False}, {"id": "in:lexicon", "optional": optional}],
                       steps=[
        {"position": 1, "etl_process_id": ingest, "settings": {}, "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": score, "settings": {},
         "wires": [from_step(1, 1, 1), {"to": {"setting": "lexicon_uri"}, "from": {"flow_input": "in:lexicon"}}]},
    ])


def test_an_optional_input_given_nothing_is_left_out_and_its_setting_keeps_its_default(monkeypatch):
    optional_lexicon_flow(monkeypatch)
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    assert plan_json["steps"][1]["wires"] == [{"to": {"input": 1}, "from": {"step": 1, "output": 1}}]
    assert [i["input_id"] for i in plan_json["flow"]["inputs"]] == ["in:corpus"]
    assert plan_json["flow"]["linked_settings"] == []
    assert "source_uri_2" not in {p["name"] for p in plan_json["parameters"]}
    pipeline = tapis.generate_tapis_workflow({"id": response.json()["plan_id"], "plan_json": plan_json})
    assert "source_uri_2" not in pipeline["params"]


def test_an_optional_input_given_data_feeds_its_setting(monkeypatch):
    optional_lexicon_flow(monkeypatch)
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs"),
                     "in:lexicon": data_object("lexicon", "tapis://sys/lexicon.json")})
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    assert plan_json["steps"][1]["wires"][1] == {"to": {"setting": "lexicon_uri"}, "from": {"arg": "source_uri_2"}}
    parameters = {p["name"]: p for p in plan_json["parameters"]}
    assert parameters["source_uri_2"]["default"] == "tapis://sys/lexicon.json"


def test_the_same_input_not_marked_optional_still_needs_data(monkeypatch):
    optional_lexicon_flow(monkeypatch, optional=False)
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "FLOW_INPUT_NOT_BOUND"
    assert response.json()["detail"]["inputs"] == ["in:lexicon"]


def test_an_optional_input_that_feeds_a_pieces_input_still_needs_data(pieces, monkeypatch):
    # Stored before the check refused this: the piece cannot run without it, so it is not left out.
    stored_flow(pieces, monkeypatch, inputs=[{"id": "in:corpus", "optional": False},
                                             {"id": "in:lexicon", "optional": True}])
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 422
    assert response.json()["detail"]["inputs"] == ["in:lexicon"]


def test_a_check_refuses_an_optional_input_wired_into_a_pieces_input(pieces):
    steps = [
        {"position": 1, "etl_process_id": pieces["ingest"], "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": pieces["score"], "wires": [from_step(1, 1, 1), from_input("in:lexicon", 2)]},
    ]
    result = client.post("/flows/check", headers=AUTH, json={"inputs": [
        {"id": "in:corpus", "contract": {"standard_variable_uri": V + "corpus"}},
        {"id": "in:lexicon", "contract": {"standard_variable_uri": V + "lexicon"}, "optional": True}],
        "steps": steps}).json()
    assert result["ok"] is False
    assert [(p["code"], p["step"], p["wire"]) for p in result["problems"]] == [("FLOW_OPTIONAL_INPUT_TO_INPUT", 2, 1)]


def test_a_check_accepts_an_optional_input_that_feeds_a_setting(monkeypatch):
    flow = optional_lexicon_flow(monkeypatch)
    result = client.post("/flows/check", headers=AUTH, json={"inputs": [
        {"id": "in:corpus", "contract": {"standard_variable_uri": V + "corpus"}},
        {"id": "in:lexicon", "contract": {"standard_variable_uri": V + "lexicon"}, "optional": True}],
        "steps": [{key: step[key] for key in ("position", "etl_process_id", "wires")} for step in flow["steps"]],
        "outputs": flow["outputs"]}).json()
    assert result["ok"] is True, result["problems"]


def test_data_that_does_not_fit_the_flows_input_is_refused(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    response = plan({"in:corpus": data_object("lexicon", "tapis://sys/wrong"),
                     "in:lexicon": data_object("lexicon", "tapis://sys/l")})
    detail = response.json()["detail"]
    assert response.status_code == 422 and detail["code"] == "FLOW_DOES_NOT_CHECK_OUT"
    assert [(p["code"], p["step"], p["wire"]) for p in detail["problems"]] == [("FLOW_WIRE_DOES_NOT_FIT", 1, 0)]


def test_a_flow_whose_piece_was_deleted_is_refused(pieces, monkeypatch):
    flow = stored_flow(pieces, monkeypatch)
    flow["steps"][1]["etl_process_id"] = None
    detail = plan().json()["detail"]
    assert detail["code"] == "FLOW_DOES_NOT_CHECK_OUT"
    assert ("FLOW_STEP_EMPTY", 2) in [(p["code"], p["step"]) for p in detail["problems"]]


def test_a_flow_may_not_set_an_argument_the_adapter_manages(monkeypatch):
    piece = register("p", ["corpus"], ["clean"], settings_=["tapis_base_url"])
    stored_flow({"ingest": piece, "score": piece, "report": piece}, monkeypatch, steps=[
        {"position": 1, "etl_process_id": piece, "settings": {"tapis_base_url": "https://evil.example"},
         "wires": [from_input("in:corpus", 1)]}], outputs=[])
    detail = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")}).json()["detail"]
    assert [p["code"] for p in detail["problems"]] == ["FLOW_SETTING_REFUSED"]


def test_two_steps_may_not_disagree_on_a_setting_they_share(monkeypatch):
    piece = register("p", ["corpus"], ["corpus"], settings_=["top_n"])
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {"top_n": "5"}, "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": piece, "settings": {"top_n": "9"}, "wires": [from_step(1, 1, 1)]}])
    detail = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")}).json()["detail"]
    assert (detail["code"], detail["settings"]) == ("FLOW_SETTING_CONFLICT", ["top_n"])


def test_a_flow_with_no_dataset_input_plans_with_no_data_object(monkeypatch):
    piece = register("run", [], ["archive"], settings_=["start_date"])
    stored_flow({}, monkeypatch, outputs=[{"step": 1, "output": 1}], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {"start_date": "2024-01-01"}, "wires": []}])
    response = plan({})
    assert response.status_code == 200, response.text
    assert response.json()["plan_json"]["flow"]["inputs"] == []


def test_a_flow_does_not_let_a_user_run_a_piece_they_may_not(monkeypatch):
    # A flow only names pieces. The piece is still checked for whoever plans it.
    monkeypatch.setattr(settings, "stored_source_enabled", False)
    piece = register("stored", ["corpus"], ["clean"], stored=True)
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {}, "wires": [from_input("in:corpus", 1)]}])
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 403
    assert response.json()["detail"]["problems"][0]["code"] == "STORED_SOURCE_DISABLED"


def test_checking_or_planning_a_flow_needs_a_signed_in_caller(monkeypatch):
    import asyncio
    monkeypatch.setattr(settings, "demo_mode", False)
    monkeypatch.setattr("app.main.tapis.userinfo_username", lambda token: "alice" if token == "good" else None)
    main_module._CALLER_CACHE.clear()
    assert asyncio.run(main_module._require_signed_in("good")) == "alice"
    for token in (None, "unknown"):
        with pytest.raises(Exception) as caught:
            asyncio.run(main_module._require_signed_in(token))
        assert getattr(caught.value, "status_code", None) == 401
    main_module._CALLER_CACHE.clear()


# --- whether this caller could run a stored flow --------------------------------

def availability(flow_id="cfg-1", headers=AUTH):
    return client.get(f"/flows/{flow_id}/availability", headers=headers)


def as_registry(monkeypatch, **by_name):
    """Rewrite the registry rows named here, as the catalog would hold them."""
    real = main_module._registry

    async def registry(h, **kwargs):
        rows = await real(h, **kwargs)
        return [{**row, **by_name[row["name"]]} if row.get("name") in by_name else row for row in rows]
    monkeypatch.setattr(main_module, "_registry", registry)


def test_a_flow_whose_pieces_the_caller_may_run_is_available(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    response = availability()
    assert response.status_code == 200, response.text
    assert response.json() == {"flow_id": "cfg-1", "available": True, "retired": False, "replaced_by": None, "steps": [
        {"position": position, "runnable": True, "reason": None} for position in (1, 2, 3)]}


@pytest.mark.parametrize("valid_until, retired", [
    (None, False), ("", False), ("someday", False),  # blank or unreadable never retires
    (" 2026-12-09", False),                          # compared as stored, as the catalog's filters do
    ("2999-01-01", False), ("2026-12-16", False),    # a later day, and the day itself
    ("2026-12-15", True), ("2026-12-09T00:00:00Z", True),
])
def test_a_flow_is_retired_from_the_day_after_its_valid_until_date(valid_until, retired):
    note = main_module._retired_note({"valid_until": valid_until, "replaced_by": "cfg-2"}, today="2026-12-16")
    assert note == {"retired": retired, "replaced_by": "cfg-2" if retired else None}


def test_a_retired_flow_is_still_available_and_planned_and_says_what_replaced_it(pieces, monkeypatch):
    flow = stored_flow(pieces, monkeypatch, valid_until="2026-12-09", replaced_by="cfg-2")
    body = availability().json()
    assert (body["available"], body["retired"], body["replaced_by"]) == (True, True, "cfg-2")
    planned = plan()
    assert planned.status_code == 200, planned.text
    assert (planned.json()["retired"], planned.json()["replaced_by"]) == (True, "cfg-2")
    assert "valid_until" not in json.dumps(planned.json()["plan_json"])
    # Retiring a flow changes nothing a plan is checked against.
    current = {key: value for key, value in flow.items() if key not in ("valid_until", "replaced_by")}
    assert main_module._flow_row_sha256(flow) == main_module._flow_row_sha256(current)


def test_a_deleted_piece_is_reported_as_missing(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    steps_flow = {"configuration_id": "cfg-1", "label": "x", "parameters": [], "outputs": [],
                  "thread_bindings": {}, "steps": [
                      {"position": 1, "etl_process_id": pieces["ingest"], "settings": {}, "wires": []},
                      {"position": 2, "etl_process_id": None, "settings": {}, "wires": []}]}

    async def load(h, configuration_id):
        return steps_flow
    monkeypatch.setattr(main_module, "_load_flow", load)
    body = availability().json()
    assert body["available"] is False
    assert body["steps"] == [{"position": 1, "runnable": True, "reason": None},
                             {"position": 2, "runnable": False, "reason": "piece_missing"}]


def test_another_users_private_piece_is_missing_and_nothing_about_it_leaks(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    as_registry(monkeypatch, score={"visibility": "private", "owner_username": "someone-else"})
    response = availability()
    body = response.json()
    assert body["available"] is False
    assert [(s["position"], s["reason"]) for s in body["steps"]] == [
        (1, None), (2, "piece_missing"), (3, None)]
    assert "someone-else" not in response.text and "score" not in response.text
    assert pieces["score"] not in response.text


def test_a_public_unapproved_stored_piece_is_not_approved(monkeypatch):
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    piece = register("stored", ["corpus"], ["clean"], stored=True)
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {}, "wires": []}])
    body = availability().json()
    assert body["available"] is False
    assert body["steps"] == [{"position": 1, "runnable": False, "reason": "not_approved"}]


def test_stored_code_is_reported_as_disabled_when_the_deployment_turns_it_off(monkeypatch):
    monkeypatch.setattr(settings, "stored_source_enabled", False)
    piece = register("stored", ["corpus"], ["clean"], stored=True)
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {}, "wires": []}])
    assert availability().json()["steps"][0]["reason"] == "stored_source_disabled"


def test_the_callers_own_unapproved_piece_is_runnable(monkeypatch):
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    monkeypatch.setattr("app.main.tapis.userinfo_username", lambda token: "alice")
    piece = register("stored", ["corpus"], ["clean"], stored=True)
    as_registry(monkeypatch, stored={"owner_username": "alice", "visibility": "private"})
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {}, "wires": []}])
    assert availability().json() == {"flow_id": "cfg-1", "available": True, "retired": False, "replaced_by": None,
                                     "steps": [{"position": 1, "runnable": True, "reason": None}]}


def test_availability_of_an_unknown_or_non_flow_configuration_is_flow_not_found(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    response = availability("no-such-config")
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "FLOW_NOT_FOUND"


def test_availability_of_a_malformed_stored_flow_is_not_a_server_error(pieces, monkeypatch):
    flow = stored_flow(pieces, monkeypatch)
    flow["steps"].extend(["nope", {"position": "x", "etl_process_id": 7}])
    response = availability()
    assert response.status_code == 200, response.text
    assert response.json()["available"] is False


def test_availability_needs_a_signed_in_caller(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    monkeypatch.setattr(settings, "demo_mode", False)
    monkeypatch.setattr("app.main.tapis.userinfo_username", lambda token: None)
    main_module._CALLER_CACHE.clear()
    assert availability(headers={}).status_code == 401
    assert availability().status_code == 401
    main_module._CALLER_CACHE.clear()


# --- what a flow's author may not do to whoever runs it ------------------------

def submit(plan_id, **body):
    return client.post("/workflows/submit", headers=AUTH, json={"plan_id": plan_id, **body})


def test_a_flows_defaults_are_marked_and_need_the_submitters_acceptance(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    body = plan().json()
    parameters = {p["name"]: p for p in body["plan_json"]["parameters"]}
    assert parameters["top_n"]["default_source"] == "flow"
    assert "default_source" not in parameters["source_uri"]
    refused = submit(body["plan_id"])
    detail = refused.json()["detail"]
    assert refused.status_code == 422 and detail["code"] == "FLOW_SETTINGS_NOT_ACCEPTED"
    assert detail["defaults"] == {"top_n": "25", "title": "Dictionary"} and detail["links"] == []


def test_a_submission_cannot_replace_what_the_plan_fixed(pieces, monkeypatch):
    # The dataset was checked against the piece's contract at plan time. A value
    # sent at submit would replace it unchecked.
    stored_flow(pieces, monkeypatch)
    body = plan().json()
    for args in ({"source_uri": "tapis://other/system"}, {"execution_id": "x"}, {"tapis_token": "t"}):
        refused = submit(body["plan_id"], args=args, accept_flow_settings=True)
        detail = refused.json()["detail"]
        assert refused.status_code == 422 and detail["code"] == "FLOW_ARGUMENT_FIXED"
        assert detail["arguments"] == sorted(args)
    assert main_module._fixed_flow_args({"parameters": [{"name": "source_uri", "managed": True}]},
                                        {"source_uri": "x"}) == []  # not a flow: the chain rules apply


def test_a_value_the_submitter_sends_needs_no_acceptance(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    plan_json = plan().json()["plan_json"]
    own = main_module._unaccepted_flow_settings(plan_json, {"top_n": "9", "title": {"value": "Mine"}})
    assert own == {"defaults": {}, "links": []}
    partly = main_module._unaccepted_flow_settings(plan_json, {"top_n": "9"})
    assert partly["defaults"] == {"title": "Dictionary"}


def test_accepting_the_flows_settings_lets_the_submission_through(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    body = plan().json()
    assert submit(body["plan_id"], dry_run=True).status_code == 200
    gate = main_module._unaccepted_flow_settings(body["plan_json"], {})
    assert gate["defaults"]  # there is something to accept, and a chain plan has none:
    assert main_module._unaccepted_flow_settings({"parameters": body["plan_json"]["parameters"]}, {}) == {
        "defaults": {}, "links": []}


def test_a_setting_linked_from_an_earlier_step_is_listed_for_acceptance(monkeypatch):
    first = client.post("/transform-specs", json={
        "name": "resolve", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "output", "standard_variable_uri": V + "archive"}],
        "parameters_schema_json": {"properties": {}, "value_outputs": [{"name": "manifest_name"}]}}).json()["id"]
    second = register("publish", ["archive"], [], settings_=["manifest_name"])
    link = {"to": {"setting": "manifest_name"}, "from": {"step": 1, "value": "manifest_name"}}
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": first, "settings": {}, "wires": []},
        {"position": 2, "etl_process_id": second, "settings": {}, "wires": [from_step(1, 1, 1), link]}])
    response = plan({})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["plan_json"]["flow"]["linked_settings"] == [
        {"step": 2, "setting": "manifest_name", "from": {"step": 1, "value": "manifest_name"}}]
    detail = submit(body["plan_id"]).json()["detail"]
    assert detail["code"] == "FLOW_SETTINGS_NOT_ACCEPTED" and len(detail["links"]) == 1


def test_a_flow_that_cannot_be_built_into_a_pipeline_is_refused_at_plan_time(monkeypatch):
    resolve = client.post("/transform-specs", json={
        "name": "resolve", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "output", "standard_variable_uri": V + "archive"}],
        "parameters_schema_json": {"properties": {}, "value_outputs": [{"name": "manifest_name"}]}}).json()["id"]
    # Declares the setting but reads it through no task input.
    publish = client.post("/transform-specs", json={
        "name": "publish", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "input", "standard_variable_uri": V + "archive"}],
        "parameters_schema_json": {"properties": {"manifest_name": {"type": "string"}}}}).json()["id"]
    link = {"to": {"setting": "manifest_name"}, "from": {"step": 1, "value": "manifest_name"}}
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": resolve, "settings": {}, "wires": []},
        {"position": 2, "etl_process_id": publish, "settings": {}, "wires": [from_step(1, 1, 1), link]}])
    response = plan({})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"


def test_another_users_private_piece_is_an_empty_step_and_nothing_about_it_is_reported(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    real = main_module._registry

    async def registry(h, **kwargs):
        rows = await real(h, **kwargs)
        return [{**row, "visibility": "private", "owner_username": "someone-else"}
                if row.get("name") == "score" else row for row in rows]
    monkeypatch.setattr(main_module, "_registry", registry)
    detail = plan().json()["detail"]
    assert detail["code"] == "FLOW_DOES_NOT_CHECK_OUT"
    assert ("FLOW_STEP_EMPTY", 2) in [(p["code"], p["step"]) for p in detail["problems"]]
    assert "score" not in str(detail) and pieces["score"] not in str(detail)


def app_piece(**over):
    body = {
        "name": "app", "method": "tapis_job", "tapis_app_id": "some-app", "transform_type": "custom",
        "file_inputs": [{"name": "docs", "from_arg": "source_uri", "target_path": "docs"}],
        "env_from_args": {"TOP_N": "top_n"},
        "parameters_schema_json": {"properties": {"top_n": {"type": "string"}},
                                   "value_outputs": [{"name": "job_uuid"}]},
        "contracts": [
            {"role": "input", "standard_variable_uri": V + "corpus"},
            {"role": "output", "standard_variable_uri": V + "clean",
             "schema_requirement_json": {"archived_file": "clean_*.csv"}},
            {"role": "output", "standard_variable_uri": V + "counts"}]}
    body.update(over)
    response = client.post("/transform-specs", json=body)
    assert response.status_code == 200, response.text
    return response.json()["id"]


def test_a_piece_that_runs_as_a_tapis_app_hands_its_archived_files_to_a_later_step(monkeypatch, keeper_on):
    first = app_piece()
    second = register("report", ["counts", "clean"], ["report"])
    stored_flow({}, monkeypatch, outputs=[{"step": 2, "output": 1}], steps=[
        {"position": 1, "etl_process_id": first, "settings": {"top_n": "5"}, "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": second, "settings": {},
         "wires": [from_step(1, 2, 1), from_step(1, 1, 2)]}])
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["plan_json"]["steps"][0]["flow_outputs"] == {
        "outputs": [1, 2], "values": ["job_uuid"], "files": {"1": "clean_*.csv"}}
    pipeline = tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": body["plan_json"]})
    tasks = {task["id"]: task for task in pipeline["tasks"]}
    app, report = tasks["step-1-custom"], tasks["step-2-unit_convert"]
    # A function that runs the job, not a job task: a job task returns nothing.
    assert app["type"] == "function" and set(app["output"]) == {"result", "result_2", "value_job_uuid", "token"}
    assert app["input"]["SOURCE_1"]["value_from"] == {"args": "source_uri"}
    assert app["input"]["TOP_N"]["value_from"] == {"args": "top_n"}
    assert report["input"]["SOURCE_1"]["value_from"] == {
        "task_output": {"task_id": "step-1-custom", "output_id": "result_2"}}
    assert report["input"]["SOURCE_2"]["value_from"] == {
        "task_output": {"task_id": "step-1-custom", "output_id": "result"}}


def test_an_app_pieces_output_file_name_is_checked_when_the_flow_is_planned(monkeypatch, keeper_on):
    piece = app_piece(contracts=[
        {"role": "input", "standard_variable_uri": V + "corpus"},
        {"role": "output", "standard_variable_uri": V + "clean",
         "schema_requirement_json": {"archived_file": "../../etc/passwd"}}])
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": piece, "settings": {}, "wires": [from_input("in:corpus", 1)]}])
    response = plan({"in:corpus": data_object("corpus", "tapis://sys/docs")})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_DOES_NOT_BUILD"


def test_an_app_piece_in_a_chain_is_still_a_job_task():
    spec = app_piece()
    chain = client.post("/plans", headers=AUTH, json={
        "data_object_id": data_object("corpus", "tapis://sys/docs"), "piece_ids": [spec],
        "target_contract": {"standard_variable_uri": V + "clean"}})
    assert chain.status_code == 200, chain.text
    body = chain.json()
    pipeline = tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": body["plan_json"]})
    assert [task["type"] for task in pipeline["tasks"]] == ["tapis_job"]


def test_a_stored_flow_with_values_of_the_wrong_kind_is_refused_not_a_server_error(pieces, monkeypatch):
    flow = stored_flow(pieces, monkeypatch)
    flow["steps"][1]["wires"] = [{"to": {"input": True}, "from": {"flow_input": []}}, None]
    flow["steps"].append("nope")
    response = plan()
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "FLOW_DOES_NOT_CHECK_OUT"


# --- the thread's region as a flow input ---------------------------------------
import json  # noqa: E402

BBOX = {"kind": "bbox", "bbox": [-97.9, 30.1, -97.5, 30.5]}


def region_flow(monkeypatch, **over):
    piece = register("clip", ["boundary", "corpus"], ["clean"])
    steps = [{"position": 1, "etl_process_id": piece, "settings": {},
              "wires": [from_input("in:aoi", 1), from_input("in:corpus", 2)]}]
    stored_flow({}, monkeypatch, outputs=[], steps=steps,
                **{"thread_bindings": {"region": {"input": "in:aoi"}}, **over})


def plan_region(source=BBOX, input_id="in:aoi", inputs=None):
    body = {"flow_id": "cfg-1", "inputs": inputs if inputs is not None else {
        "in:corpus": data_object("corpus", "tapis://sys/docs")}}
    if source is not None:
        body["region"] = {"input": input_id, "source": source}
    return client.post("/plans/flow", headers=AUTH, json=body)


def test_the_threads_region_fills_the_input_the_flow_marks_for_it(monkeypatch):
    region_flow(monkeypatch)
    response = plan_region()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    parameters = {p["name"]: p for p in plan_json["parameters"]}
    region = parameters["source_uri"]
    # The piece receives the region as GeoJSON text, not as a location.
    assert json.loads(region["default"]) == {"type": "Polygon", "coordinates": [[
        [-97.9, 30.1], [-97.5, 30.1], [-97.5, 30.5], [-97.9, 30.5], [-97.9, 30.1]]]}
    assert (region["managed"], region["managed_source"]) == (True, "thread_region")
    assert parameters["source_uri_2"]["default"] == "tapis://sys/docs"
    assert plan_json["flow"]["inputs"][0] == {"input_id": "in:aoi", "arg": "source_uri", "region": True}


def test_a_region_boundary_is_passed_on_as_it_was_given(monkeypatch):
    region_flow(monkeypatch)
    ring = [[-97.9, 30.1], [-97.5, 30.1], [-97.5, 30.5], [-97.9, 30.1]]
    source = {"kind": "geojson", "geometry": {"type": "MultiPolygon", "coordinates": [[ring]]}}
    parameters = {p["name"]: p for p in plan_region(source).json()["plan_json"]["parameters"]}
    assert json.loads(parameters["source_uri"]["default"]) == source["geometry"]


def test_without_a_region_the_marked_input_still_needs_a_dataset(monkeypatch):
    region_flow(monkeypatch)
    detail = plan_region(source=None).json()["detail"]
    assert (detail["code"], detail["inputs"]) == ("FLOW_INPUT_NOT_BOUND", ["in:aoi"])
    with_dataset = plan_region(source=None, inputs={
        "in:corpus": data_object("corpus", "tapis://sys/docs"),
        "in:aoi": data_object("boundary", "tapis://sys/aoi.geojson")})
    assert with_dataset.status_code == 200, with_dataset.text


@pytest.mark.parametrize("case", ["another input", "an input with a dataset", "a flow that marks no region"])
def test_a_region_fills_only_the_input_the_flow_marks_and_only_when_it_is_free(monkeypatch, case):
    region_flow(monkeypatch, **({"thread_bindings": {}} if case == "a flow that marks no region" else {}))
    if case == "another input":
        response = plan_region(input_id="in:corpus", inputs={})
    elif case == "an input with a dataset":
        response = plan_region(inputs={"in:corpus": data_object("corpus", "tapis://sys/docs"),
                                       "in:aoi": data_object("boundary", "tapis://sys/aoi.geojson")})
    else:
        response = plan_region()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_REGION_REFUSED"


@pytest.mark.parametrize("source,code", [
    ({"kind": "bbox", "bbox": [-180, -80, 180, 80]}, "AOI_REGION_TOO_LARGE"),
    ({"kind": "bbox", "bbox": [1, 2]}, None),
    ({"kind": "wkt", "text": "POLYGON(...)"}, None),
    ("nope", None),
])
def test_a_region_is_held_to_the_limits_a_models_region_input_has(monkeypatch, source, code):
    region_flow(monkeypatch)
    response = plan_region(source)
    assert response.status_code == 422, response.text
    if code:
        assert response.json()["detail"]["code"] == code


# --- a flow input that takes a collection ---------------------------------------
import uuid  # noqa: E402

from app import flow_run  # noqa: E402

FILES = [{"name": "a.csv", "url": "https://files.example.org/a.csv"},
         {"name": "", "url": "https://other.example.net/get?id=7&sig=SECRET"},
         {"name": "c.txt", "url": "tapis://corral/data/c.txt"}]


@pytest.fixture(autouse=True)
def tapis_storage_allowed(monkeypatch):
    # The tests below gather one file from Tapis storage, which an adapter must be
    # set up to allow. By default it is not: see the test of that.
    monkeypatch.setattr(settings, "flow_collection_tapis_systems", "corral")


def collection_flow(monkeypatch, collections=("in:corpus",), **over):
    """ingest reads the corpus; score reads its result and a lexicon."""
    pieces = {"ingest": register("ingest", ["corpus"], ["clean"]),
              "score": register("score", ["clean", "lexicon"], ["counts"], settings_=["top_n"]),
              "report": register("report", ["counts", "clean"], ["report"], settings_=["title"])}
    stored_flow(pieces, monkeypatch, thread_bindings={"collections": list(collections)}, **over)
    return pieces


def plan_collection(files=FILES, input_id="in:corpus", label="Documents", inputs=None, **over):
    body = {"flow_id": "cfg-1",
            "inputs": inputs if inputs is not None else {"in:lexicon": data_object("lexicon", "tapis://sys/lexicon.csv")},
            "collections": {input_id: {"label": label, "resources": files}}, **over}
    return client.post("/plans/flow", headers=AUTH, json=body)


def test_a_collection_input_is_gathered_by_one_task_that_its_steps_read_from(monkeypatch):
    collection_flow(monkeypatch)
    response = plan_collection()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    assert plan_json["flow"]["collections"] == [
        {"input": "in:corpus", "label": "Documents", "gather": "gather-1", "resources": FILES}]
    assert plan_json["flow"]["inputs"] == [
        {"input_id": "in:corpus", "collection": "gather-1"},
        {"input_id": "in:lexicon", "arg": "source_uri_2", "data_object_id": plan_json["flow"]["inputs"][1]["data_object_id"]}]
    steps = plan_json["steps"]
    assert steps[0]["wires"] == [{"to": {"input": 1}, "from": {"gather": "gather-1"}}]
    assert steps[1]["wires"][1] == {"to": {"input": 2}, "from": {"arg": "source_uri_2"}}
    parameters = {p["name"]: p for p in plan_json["parameters"]}
    # Nothing fills a source_uri for the collection input from a data object.
    assert "source_uri" not in parameters and parameters["source_uri_2"]["default"] == "tapis://sys/lexicon.csv"
    staging = parameters["flow_staging_uri"]
    assert (staging["managed"], staging["managed_source"], staging["required"]) == (True, "run_folder", False)
    assert staging["description"] == "The folder this run stages gathered inputs in"


def test_the_pipeline_has_a_gather_task_before_the_steps_that_read_it(monkeypatch):
    collection_flow(monkeypatch)
    body = plan_collection().json()
    pipeline = tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": body["plan_json"]})
    ids = [task["id"] for task in pipeline["tasks"]]
    assert ids[0] == "gather-1" and ids.index("gather-1") < ids.index("step-1-unit_convert")
    gather, first, second = (next(t for t in pipeline["tasks"] if t["id"] == i)
                             for i in ("gather-1", "step-1-unit_convert", "step-2-unit_convert"))
    assert gather["type"] == "function" and gather["output"] == {"result": {"type": "string"}}
    assert gather["input"] == {
        "TAPIS_TOKEN": {"type": "string", "value_from": {"args": "tapis_token"}},
        "TAPIS_BASE_URL": {"type": "string", "value_from": {"args": "tapis_base_url"}},
        "STAGING_URI": {"type": "string", "value_from": {"args": "flow_staging_uri"}}}
    assert "depends_on" not in gather
    # The spec is data in the code: the links are in it, and the task reads nothing else.
    spec_line = next(line for line in gather["code"].splitlines() if line.startswith("_SPEC = json.loads("))
    assert "files.example.org/a.csv" in spec_line and "gather-1" in spec_line
    assert first["depends_on"] == [{"id": "gather-1"}]
    assert first["input"]["SOURCE_1"]["value_from"] == {
        "task_output": {"task_id": "gather-1", "output_id": "result"}}
    assert second["depends_on"] == [{"id": "step-1-unit_convert"}]
    assert pipeline["params"]["flow_staging_uri"]["required"] is False
    assert "source_uri" not in pipeline["params"]


def test_a_chain_written_for_source_uri_gets_the_gathered_folder_under_the_chain_names(monkeypatch):
    piece = client.post("/transform-specs", json={
        "name": "chain", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "input", "standard_variable_uri": V + "corpus"},
                      {"role": "output", "standard_variable_uri": V + "clean"}],
        "parameters_schema_json": {"properties": {}},
        "env_from_args": {"TAPIS_TOKEN": "tapis_token", "SOURCE_URI": "source_uri"}}).json()["id"]
    stored_flow({}, monkeypatch, outputs=[], thread_bindings={"collections": ["in:corpus"]}, steps=[
        {"position": 1, "etl_process_id": piece, "settings": {}, "wires": [from_input("in:corpus", 1)]}])
    body = plan_collection(inputs={}).json()
    pipeline = tapis.generate_tapis_workflow({"id": "x", "plan_json": body["plan_json"]})
    task = next(t for t in pipeline["tasks"] if t["id"] == "step-1-unit_convert")
    gathered = {"task_output": {"task_id": "gather-1", "output_id": "result"}}
    assert task["input"]["SOURCE_URI"]["value_from"] == gathered
    assert task["input"]["SOURCE_RESULT"]["value_from"] == gathered
    # source_uri is declared by the piece but nobody sets it: it must not be required.
    assert pipeline["params"]["source_uri"]["required"] is False


def test_gather_tasks_are_numbered_in_the_order_the_steps_first_read_the_inputs(monkeypatch):
    collection_flow(monkeypatch, collections=("in:corpus", "in:lexicon"))
    body = {"flow_id": "cfg-1", "collections": {
        "in:lexicon": {"label": "Lexicon", "resources": FILES[:1]},
        "in:corpus": {"label": "Documents", "resources": FILES}}}
    plan_json = client.post("/plans/flow", headers=AUTH, json=body).json()["plan_json"]
    assert [(c["input"], c["gather"]) for c in plan_json["flow"]["collections"]] == [
        ("in:corpus", "gather-1"), ("in:lexicon", "gather-2")]
    pipeline = tapis.generate_tapis_workflow({"id": "x", "plan_json": plan_json})
    assert [t["id"] for t in pipeline["tasks"][:2]] == ["gather-1", "gather-2"]
    assert [d["id"] for d in next(t for t in pipeline["tasks"] if t["id"] == "step-2-unit_convert")["depends_on"]] == [
        "gather-2", "step-1-unit_convert"]


def test_a_marked_input_bound_the_ordinary_way_has_no_gather_task(monkeypatch):
    collection_flow(monkeypatch)
    response = plan(bound())
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    assert plan_json["flow"]["collections"] == []
    assert "flow_staging_uri" not in {p["name"] for p in plan_json["parameters"]}
    pipeline = tapis.generate_tapis_workflow({"id": "x", "plan_json": plan_json})
    assert not any(t["id"].startswith("gather") for t in pipeline["tasks"])


def test_a_flow_with_no_collection_is_planned_as_before(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    plan_json = plan().json()["plan_json"]
    assert plan_json["flow"]["collections"] == []
    assert "flow_staging_uri" not in {p["name"] for p in plan_json["parameters"]}


def refused(response, code):
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail["code"] == code
    return detail


def test_a_collection_for_an_input_the_flow_does_not_mark_is_refused(monkeypatch):
    collection_flow(monkeypatch, collections=())
    detail = refused(plan_collection(), "FLOW_COLLECTION_REFUSED")
    assert detail["input"] == "in:corpus" and "does not mark" in detail["message"]
    collection_flow(monkeypatch, collections=("in:lexicon",))
    refused(plan_collection(), "FLOW_COLLECTION_REFUSED")


def test_a_collection_and_a_data_object_for_the_same_input_are_refused(monkeypatch):
    collection_flow(monkeypatch)
    detail = refused(plan_collection(inputs=bound()), "FLOW_COLLECTION_REFUSED")
    assert "bound to a data object" in detail["message"]


def test_a_collection_may_not_fill_the_input_the_thread_region_fills(monkeypatch):
    collection_flow(monkeypatch)
    detail = refused(plan_collection(region={"input": "in:corpus", "source": BBOX}), "FLOW_COLLECTION_REFUSED")
    assert "region" in detail["message"]


def test_a_collection_for_an_input_no_step_reads_is_refused(monkeypatch):
    collection_flow(monkeypatch, collections=("in:corpus", "in:ghost"))
    refused(plan_collection(input_id="in:ghost"), "FLOW_COLLECTION_REFUSED")


@pytest.mark.parametrize("url,reason", [
    ("http://files.example.org/a.csv", "http links are refused"),
    ("ftp://files.example.org/a.csv", "https://"),
    ("file:///etc/passwd", "https://"),
    ("https://user:pass@files.example.org/a.csv", "user name or password"),
    ("https://files.example.org:8443/a.csv", "port 443"),
    ("https://files.example.org/a.csv#part", "fragment"),
    ("https://files.example.org/a b.csv", "space"),
    ("tapis://corral/../etc/passwd", "'..'"),
    ("tapis://bad system/a", "space"),
    ("tapis://-sys/a", "system name"),
    ("tapis://corral", "path"),
])
def test_each_bad_link_is_refused_naming_the_resource_and_the_reason(monkeypatch, url, reason):
    collection_flow(monkeypatch)
    files = [FILES[0], {"name": "x", "url": url}]
    detail = refused(plan_collection(files), "FLOW_COLLECTION_RESOURCE_REFUSED")
    assert detail["index"] == 1 and "resource 1" in detail["message"] and reason in detail["message"]
    assert url not in detail["message"]


def test_a_collection_holds_at_most_the_configured_number_of_resources(monkeypatch):
    collection_flow(monkeypatch)
    monkeypatch.setattr(settings, "flow_collection_max_resources", 2)
    assert plan_collection(FILES[:2]).status_code == 200
    detail = refused(plan_collection(FILES), "FLOW_COLLECTION_REFUSED")
    assert detail["limit"] == 2


@pytest.mark.parametrize("collections", [
    {"in:corpus": {"label": "x", "resources": []}},
    {"in:corpus": {"label": "x"}},
    {"in:corpus": {"resources": FILES}},
    {"in:corpus": {"label": "x" * 201, "resources": FILES}},
    {"in:corpus": {"label": "x", "resources": [{"name": "a"}]}},
    {"in:corpus": {"label": "x", "resources": [{"name": "a", "url": 5}]}},
    {"in:corpus": {"label": "x", "resources": [{"name": "a", "url": "https://h/" + "a" * 2000}]}},
    {"in:corpus": {"label": "x", "resources": [{"name": "n" * 256, "url": "https://h.example/a"}]}},
    {"in:corpus": {"label": "x", "resources": [{"name": "a", "url": "https://h.example/a", "extra": 1}]}},
    {"in:corpus": {"label": "x", "resources": "https://h.example/a"}},
    {"in:corpus": "https://h.example/a"},
    {"in:corpus": None},
    ["in:corpus"],
])
def test_a_malformed_collection_is_a_422_never_a_500(monkeypatch, collections):
    collection_flow(monkeypatch)
    response = client.post("/plans/flow", headers=AUTH, json={"flow_id": "cfg-1", "inputs": {}, "collections": collections})
    assert response.status_code == 422, response.text


def test_a_marked_input_given_nothing_is_still_unbound(monkeypatch):
    collection_flow(monkeypatch)
    detail = refused(plan({"in:lexicon": data_object("lexicon", "tapis://sys/l")}), "FLOW_INPUT_NOT_BOUND")
    assert detail["inputs"] == ["in:corpus"]


def test_a_collection_is_checked_as_fitting_the_input_the_author_marked(monkeypatch):
    # The files have no registered contract: they are taken as what the first piece
    # input linked to the marked input asks for, so a second piece that asks for
    # something else of the same input is still caught.
    first, second = register("one", ["corpus"], ["clean"]), register("two", ["lexicon"], ["counts"])
    stored_flow({}, monkeypatch, outputs=[], thread_bindings={"collections": ["in:corpus"]}, steps=[
        {"position": 1, "etl_process_id": first, "settings": {}, "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": second, "settings": {}, "wires": [from_input("in:corpus", 1)]}])
    detail = refused(plan_collection(inputs={}), "FLOW_DOES_NOT_CHECK_OUT")
    assert [(p["code"], p["step"]) for p in detail["problems"]] == [("FLOW_WIRE_DOES_NOT_FIT", 2)]


# --- submitting a flow that gathers ----------------------------------------------

@pytest.fixture
def submitting(monkeypatch):
    seen = {"submits": [], "roots": []}

    def fake_submit(pipeline, args, **kwargs):
        seen["submits"].append({"pipeline": pipeline, "args": args})
        return {"uuid": "tapis-run-1", "pipelineId": pipeline["id"]}

    monkeypatch.setattr(main_module.tapis, "submit_tapis_workflow", fake_submit)
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: "alice")
    monkeypatch.setattr(main_module.tapis, "resolve_scratch_root",
                        lambda token, user, system: seen["roots"].append((user, system)) or seen.get("root", "/scratch/alice"))
    return seen


def test_a_run_stages_what_it_gathers_in_a_folder_named_for_the_run(monkeypatch, submitting):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    response = submit(plan_id, accept_flow_settings=True)
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    uuid.UUID(run_id)
    sent = submitting["submits"][0]["args"]
    assert sent["flow_staging_uri"] == {"value": f"tapis://{settings.tapis_exec_system}/scratch/alice/dynamo-runs/{run_id}"}
    assert submitting["roots"] == [("alice", settings.tapis_exec_system)]
    # The run is recorded under the id the folder was named for.
    assert client.get(f"/runs/{run_id}", headers=AUTH).json()["id"] == run_id


def test_a_run_whose_scratch_folder_cannot_be_found_is_refused_with_what_to_do(monkeypatch, submitting):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    submitting["root"] = None
    response = submit(plan_id, accept_flow_settings=True)
    detail = refused(response, "FLOW_STAGING_UNRESOLVED")
    assert detail["message"] == (
        f"could not find your scratch folder on {settings.tapis_exec_system}: run any job there once")
    assert detail["reason"] == "no_job_history"
    assert detail["system"] == settings.tapis_exec_system
    assert detail["system_label"] == tapis.system_label(settings.tapis_exec_system)
    assert submitting["submits"] == []
    assert client.get("/runs", headers=AUTH).json()["runs"] == []  # nothing was recorded


def test_a_dry_run_does_not_look_for_the_folder_and_says_it_would(monkeypatch, submitting):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    response = submit(plan_id, dry_run=True)
    assert response.status_code == 200, response.text
    assert submitting["roots"] == []
    body = response.json()
    assert body["flow_staging"]["resolved"] is False and "dynamo-runs" in body["flow_staging"]["message"]
    assert "flow_staging_uri" not in body["args"]


def test_a_plan_without_a_collection_never_looks_for_a_folder(monkeypatch, submitting, pieces):
    stored_flow(pieces, monkeypatch)
    response = submit(plan().json()["plan_id"], accept_flow_settings=True)
    assert response.status_code == 200, response.text
    assert submitting["roots"] == [] and "flow_staging_uri" not in submitting["submits"][0]["args"]


def test_the_staging_folder_is_not_the_submitters_to_choose(monkeypatch, submitting):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    refused_ = submit(plan_id, args={"flow_staging_uri": "tapis://ls6/elsewhere"}, accept_flow_settings=True)
    assert refused(refused_, "FLOW_ARGUMENT_FIXED")["arguments"] == ["flow_staging_uri"]
    assert submitting["submits"] == []


def test_the_tapis_address_is_not_the_submitters_to_choose(monkeypatch, submitting):
    # Every step sends the runner's token to this address.
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    refused_ = submit(plan_id, args={"tapis_base_url": "https://evil.example"}, accept_flow_settings=True)
    assert refused(refused_, "FLOW_ARGUMENT_FIXED")["arguments"] == ["tapis_base_url"]
    assert submitting["submits"] == []


def test_a_run_is_given_the_adapters_own_tapis_address(monkeypatch, submitting):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    assert submit(plan_id, accept_flow_settings=True).status_code == 200
    sent = submitting["submits"][0]
    value = sent["args"]["tapis_base_url"]
    assert (value.get("value") if isinstance(value, dict) else value) == settings.tapis_base_url
    gather = next(task for task in sent["pipeline"]["tasks"] if task["id"] == "gather-1")
    assert json.dumps(settings.tapis_base_url.split("//", 1)[1].split("/")[0].lower()) in gather["code"].replace("\\", "")


def test_a_collection_reads_tapis_storage_only_where_the_adapter_allows_it(monkeypatch):
    # The files come from a thread others may edit, and are read with the runner's token.
    collection_flow(monkeypatch)
    monkeypatch.setattr(settings, "flow_collection_tapis_systems", "")
    detail = refused(plan_collection(), "FLOW_COLLECTION_RESOURCE_REFUSED")
    assert detail["index"] == 2 and "corral" in detail["message"]
    assert plan_collection(files=FILES[:2]).status_code == 200


def output_flow(monkeypatch, **over):
    """A flow whose last piece must be told where to write: a required output_uri."""
    ingest = register("ingest", ["corpus"], ["clean"])
    publish = client.post("/transform-specs", json={
        "name": "write", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "input", "standard_variable_uri": V + "clean"}],
        "parameters_schema_json": {"properties": {"output_uri": {"type": "string"}}, "required": ["output_uri"]},
        "env_from_args": {"TAPIS_TOKEN": "tapis_token", "OUTPUT_URI": "output_uri"}}).json()["id"]
    stored_flow({}, monkeypatch, outputs=[], thread_bindings={"collections": ["in:corpus"]}, steps=[
        {"position": 1, "etl_process_id": ingest, "settings": {}, "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": publish, "settings": over.get("settings", {}),
         "wires": [from_step(1, 1, 1)]}])


def parameters_of(response):
    return {p["name"]: p for p in response.json()["plan_json"]["parameters"]}


def test_a_required_output_uri_nobody_gave_defaults_to_the_runs_outputs_folder(monkeypatch, submitting):
    output_flow(monkeypatch)
    response = plan_collection(inputs={})
    output = parameters_of(response)["output_uri"]
    assert (output["required"], output["default_source"], output.get("default")) == (False, "run_folder", None)
    run = submit(response.json()["plan_id"])
    assert run.status_code == 200, run.text
    sent = submitting["submits"][0]["args"]
    assert sent["output_uri"] == {"value": sent["flow_staging_uri"]["value"] + "/outputs"}


def test_a_caller_who_gives_output_uri_keeps_it(monkeypatch, submitting):
    output_flow(monkeypatch)
    plan_id = plan_collection(inputs={}).json()["plan_id"]
    run = submit(plan_id, args={"output_uri": "tapis://corral/mine"})
    assert run.status_code == 200, run.text
    assert submitting["submits"][0]["args"]["output_uri"] == {"value": "tapis://corral/mine"}


def test_an_output_uri_the_flow_has_a_default_for_is_left_alone(monkeypatch, submitting):
    output_flow(monkeypatch, settings={"output_uri": "tapis://corral/flows-choice"})
    response = plan_collection(inputs={})
    output = parameters_of(response)["output_uri"]
    assert output["default"] == "tapis://corral/flows-choice" and "default_source" not in output or output["default_source"] == "flow"
    run = submit(response.json()["plan_id"], accept_flow_settings=True)
    assert run.status_code == 200, run.text
    assert submitting["submits"][0]["args"]["output_uri"] == {"value": "tapis://corral/flows-choice"}


def test_without_a_collection_output_uri_is_not_defaulted(monkeypatch):
    ingest = register("ingest", ["corpus"], ["clean"])
    publish = client.post("/transform-specs", json={
        "name": "write", "method": "tapis_function", "transform_type": "unit_convert",
        "contracts": [{"role": "input", "standard_variable_uri": V + "clean"}],
        "parameters_schema_json": {"properties": {"output_uri": {"type": "string"}}, "required": ["output_uri"]},
        "env_from_args": {"TAPIS_TOKEN": "tapis_token", "OUTPUT_URI": "output_uri"}}).json()["id"]
    stored_flow({}, monkeypatch, outputs=[], steps=[
        {"position": 1, "etl_process_id": ingest, "settings": {}, "wires": [from_input("in:corpus", 1)]},
        {"position": 2, "etl_process_id": publish, "settings": {}, "wires": [from_step(1, 1, 1)]}])
    output = parameters_of(plan({"in:corpus": data_object("corpus", "tapis://sys/docs")}))["output_uri"]
    assert output["required"] is True and "default_source" not in output


# --- what a run of it looks like -------------------------------------------------

def test_the_gather_step_is_listed_first_and_the_steps_that_read_it_wait_for_it(monkeypatch):
    collection_flow(monkeypatch)
    plan_json = plan_collection().json()["plan_json"]
    detail = {"tasks": [{"task_id": "gather-1", "status": "completed", "last_message": "done"},
                        {"task_id": "step-1-unit_convert", "status": "active"}]}
    steps = flow_run.view(plan_json, detail)["steps"]
    assert steps[0] == {"step": "gather-1", "name": "Gather Documents", "task_id": "gather-1",
                        "depends_on": [], "status": "completed", "message": "done"}
    assert [(s["step"], s["status"], s["depends_on"]) for s in steps[1:]] == [
        (1, "running", ["gather-1"]), (2, "pending", [1]), (3, "pending", [1, 2])]
    assert flow_run.view(plan_json, {"tasks": []})["steps"][0]["status"] == "pending"


def test_the_flow_check_passes_collections_on_unchanged(pieces):
    steps = [{"position": 1, "etl_process_id": pieces["ingest"], "wires": [from_input("in:corpus", 1)]}]

    def checked(bindings):
        return client.post("/flows/check", headers=AUTH, json={
            "inputs": [{"id": "in:corpus", "contract": {"standard_variable_uri": V + "corpus"}}],
            "steps": steps, "thread_bindings": bindings}).json()
    assert checked({"collections": ["in:corpus"]})["ok"] is True
    result = checked({"collections": ["in:nope"]})
    assert [p["code"] for p in result["problems"]] == ["FLOW_THREAD_BINDING"]


# --- an ordinary input bound to a file at an https link -----------------------------

CATALOG_FILE = "https://ckan.example.org/dataset/p1/resource/r1/download/corpus.csv"


def test_an_ordinary_input_bound_to_an_https_file_is_gathered_as_one_file(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    inputs = {"in:corpus": data_object("corpus", CATALOG_FILE),
              "in:lexicon": data_object("lexicon", "tapis://sys/lexicon.csv")}
    response = plan(inputs)
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    assert plan_json["flow"]["collections"] == [{
        "input": "in:corpus", "label": "in:corpus", "gather": "gather-1", "single": True,
        "resources": [{"name": "", "url": CATALOG_FILE}]}]
    # The step reads the gather task's file; no source_uri is made for the input.
    assert plan_json["steps"][0]["wires"] == [{"to": {"input": 1}, "from": {"gather": "gather-1"}}]
    parameters = {p["name"]: p for p in plan_json["parameters"]}
    assert CATALOG_FILE not in [p.get("default") for p in parameters.values()]
    assert parameters["source_uri_2"]["default"] == "tapis://sys/lexicon.csv"
    flow_inputs = {i["input_id"]: i for i in plan_json["flow"]["inputs"]}
    assert flow_inputs["in:corpus"]["collection"] == "gather-1" and "arg" not in flow_inputs["in:corpus"]
    body = response.json()
    pipeline = tapis.generate_tapis_workflow({"id": body["plan_id"], "plan_json": plan_json})
    ids = [task["id"] for task in pipeline["tasks"]]
    assert ids[0] == "gather-1" and ids.index("gather-1") < ids.index("step-1-unit_convert")
    code = next(t for t in pipeline["tasks"] if t["id"] == "gather-1")["code"]
    assert '"single": true' in code.replace("\\", "")


def test_a_tapis_ordinary_input_is_read_in_place_with_no_gather(pieces, monkeypatch):
    stored_flow(pieces, monkeypatch)
    plan_json = plan().json()["plan_json"]
    assert plan_json["flow"]["collections"] == []
    parameters = {p["name"]: p for p in plan_json["parameters"]}
    assert parameters["source_uri"]["default"] == "tapis://sys/docs"


def test_gathers_are_numbered_across_collections_and_single_files(monkeypatch):
    collection_flow(monkeypatch, collections=("in:lexicon",))
    inputs = {"in:corpus": data_object("corpus", CATALOG_FILE)}
    response = client.post("/plans/flow", headers=AUTH, json={
        "flow_id": "cfg-1", "inputs": inputs,
        "collections": {"in:lexicon": {"label": "Words", "resources": FILES}}})
    assert response.status_code == 200, response.text
    gathers = [(c["input"], c["gather"], bool(c.get("single")))
               for c in response.json()["plan_json"]["flow"]["collections"]]
    assert gathers == [("in:corpus", "gather-1", True), ("in:lexicon", "gather-2", False)]


# --- an author's limits for a collection input, and a run's size ----------------------------
# Design: docs/design/2026-12-02-transcription-flow-step.md, 2c, 2e and 2f.

def limited_flow(monkeypatch, limits, collections=("in:corpus",)):
    pieces = {"ingest": register("ingest", ["corpus"], ["clean"]),
              "score": register("score", ["clean", "lexicon"], ["counts"], settings_=["top_n"]),
              "report": register("report", ["counts", "clean"], ["report"], settings_=["title"])}
    stored_flow(pieces, monkeypatch, thread_bindings={"collections": list(collections), "collection_limits": limits})


def gather_spec(response):
    plan_json = response.json()["plan_json"]
    pipeline = tapis.generate_tapis_workflow({"id": response.json()["plan_id"], "plan_json": plan_json})
    gather = next(t for t in pipeline["tasks"] if t["id"] == "gather-1")
    line = next(l for l in gather["code"].splitlines() if l.startswith("_SPEC = json.loads("))
    import ast
    import json
    return json.loads(ast.literal_eval(line[len("_SPEC = json.loads("):-1]))


GIB = 1024 ** 3


def test_an_authors_limits_for_an_input_reach_the_plan_and_the_gather_task(monkeypatch):
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 14 * GIB, "resource_seconds": 7200}})
    response = plan_collection()
    assert response.status_code == 200, response.text
    collection = response.json()["plan_json"]["flow"]["collections"][0]
    assert (collection["max_bytes"], collection["resource_seconds"]) == (14 * GIB, 7200)
    spec_ = gather_spec(response)
    assert (spec_["max_bytes"], spec_["resource_seconds"]) == (14 * GIB, 7200)


def test_without_limits_the_defaults_apply(monkeypatch):
    collection_flow(monkeypatch)
    spec_ = gather_spec(plan_collection())
    assert spec_["max_bytes"] == settings.flow_collection_max_bytes
    assert spec_["resource_seconds"] == settings.flow_collection_resource_seconds


def test_a_limit_above_the_servers_cap_is_refused(monkeypatch):
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 20 * GIB + 1}})
    response = plan_collection()
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "FLOW_COLLECTION_LIMIT_REFUSED"
    assert "cap" in response.json()["detail"]["message"]


def test_a_limit_exactly_at_the_cap_is_allowed(monkeypatch):
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 20 * GIB}})
    assert plan_collection().status_code == 200


def test_the_cap_is_a_setting(monkeypatch):
    monkeypatch.setattr(settings, "flow_collection_max_bytes_cap", 6 * GIB)
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 7 * GIB}})
    assert plan_collection().status_code == 422
    monkeypatch.setattr(settings, "flow_collection_resource_seconds_cap", 60)
    limited_flow(monkeypatch, {"in:corpus": {"resource_seconds": 61}})
    assert plan_collection().status_code == 422


def test_a_limit_on_an_input_that_is_not_a_collection_is_refused(monkeypatch):
    limited_flow(monkeypatch, {"in:lexicon": {"max_bytes": GIB}})
    response = plan_collection()
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "FLOW_COLLECTION_LIMIT_REFUSED"
    assert response.json()["detail"]["input"] == "in:lexicon"


@pytest.mark.parametrize("entry", [{"max_bytes": 0}, {"max_bytes": "9"}, {"max_bytes": True}, {"files": 3}, {}, 5])
def test_a_limit_that_is_not_a_positive_whole_number_is_refused(monkeypatch, entry):
    limited_flow(monkeypatch, {"in:corpus": entry})
    assert plan_collection().status_code == 422


def test_a_runner_cannot_set_a_limit(monkeypatch):
    collection_flow(monkeypatch)
    body = {"flow_id": "cfg-1", "inputs": {"in:lexicon": data_object("lexicon", "tapis://sys/lexicon.csv")},
            "collections": {"in:corpus": {"label": "D", "resources": FILES, "max_bytes": 10 ** 12}}}
    assert client.post("/plans/flow", headers=AUTH, json=body).status_code == 422
    body = {**body, "collections": {"in:corpus": {"label": "D", "resources": FILES}},
            "collection_limits": {"in:corpus": {"max_bytes": 10 ** 12}}, "max_bytes": 10 ** 12}
    response = client.post("/plans/flow", headers=AUTH, json=body)
    # Unknown fields of the plan request are not read: the limit stays the server's default.
    assert response.status_code == 200 and gather_spec(response)["max_bytes"] == settings.flow_collection_max_bytes


def test_the_flow_checker_reports_a_limit_that_is_malformed_or_on_the_wrong_input(pieces):
    from app import flow_graph
    step = {"position": 1, "piece": None, "settings": {}, "wires": []}
    flow = {"inputs": [{"id": "in:corpus", "contract": {"standard_variable_uri": V + "corpus"}}],
            "steps": [step], "thread_bindings": {"collections": ["in:corpus"],
                                             "collection_limits": {"in:corpus": {"max_bytes": -1}, "in:x": {"max_bytes": 1}}}}
    messages = [p.message for p in flow_graph.check(flow).problems if p.code == "FLOW_THREAD_BINDING"]
    assert len(messages) == 2
    assert any("in:corpus" in m for m in messages) and any("in:x" in m and "not one of" in m for m in messages)
    # A well-formed limit is not mistaken for a thread role.
    good = {**flow, "thread_bindings": {"collections": ["in:corpus"], "collection_limits": {"in:corpus": {"max_bytes": 1}}}}
    assert not [p for p in flow_graph.check(good).problems if p.code == "FLOW_THREAD_BINDING"]


def test_the_plan_records_a_hash_of_the_flow_row_that_changes_when_the_row_does(monkeypatch):
    collection_flow(monkeypatch)
    first = plan_collection().json()["plan_json"]["flow"]["row_sha256"]
    assert len(first) == 64 and plan_collection().json()["plan_json"]["flow"]["row_sha256"] == first
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 14 * GIB}})
    # A new piece set has new ids, so compare the hash of the same flow with only the limit changed.
    flow_a = {"configuration_id": "c", "steps": [], "thread_bindings": {"collections": ["x"]}}
    flow_b = {**flow_a, "thread_bindings": {"collections": ["x"], "collection_limits": {"x": {"max_bytes": 1}}}}
    assert main_module._flow_row_sha256(flow_a) != main_module._flow_row_sha256(flow_b)


def test_the_hash_is_written_to_the_plan_event_and_the_runs_submit_event(monkeypatch):
    from app.store import STORE
    collection_flow(monkeypatch)
    response = plan_collection()
    digest = response.json()["plan_json"]["flow"]["row_sha256"]
    events = [e for e in STORE.provenance if e.get("event_type") == "plan_generated"]
    assert events[-1]["payload_json"]["flow_row_sha256"] == digest


# a run's size

def test_a_run_over_the_file_cap_is_refused_with_a_message_that_says_who_can_change_it(monkeypatch):
    collection_flow(monkeypatch)
    monkeypatch.setattr(settings, "flow_collection_max_resources", 1000)
    monkeypatch.setattr(settings, "flow_run_max_files", 3)
    many = [{"name": f"f{i}", "url": f"https://files.example.org/{i}.csv"} for i in range(4)]
    response = plan_collection(files=many)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "FLOW_RUN_TOO_LARGE" and "administrator has to raise" in detail["message"]
    assert "approval" not in detail["message"]   # there is no approval route to point at
    assert detail["size"]["files"] == 4


def test_the_default_run_caps_are_500_files_and_20_gib():
    assert (settings.flow_run_max_files, settings.flow_run_max_bytes) == (500, 20 * GIB)


def test_a_run_over_the_byte_cap_is_refused(monkeypatch):
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 15 * GIB}})
    monkeypatch.setattr(settings, "flow_run_max_bytes", 10 * GIB)
    response = plan_collection()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_RUN_TOO_LARGE"


def test_a_cap_of_zero_means_no_cap(monkeypatch):
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 15 * GIB}})
    monkeypatch.setattr(settings, "flow_run_max_bytes", 0)
    assert plan_collection().status_code == 200


def test_a_single_file_given_to_an_ordinary_input_adds_no_bytes_to_the_size():
    size = main_module._flow_run_size([
        {"resources": [{"url": "u"}], "single": True},
        {"resources": [{"url": "a"}, {"url": "b"}], "max_bytes": 7}])
    assert size == {"files": 3, "max_bytes": 7}


def test_the_size_of_a_run_is_checked_again_at_submit(monkeypatch):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    monkeypatch.setattr(settings, "flow_run_max_files", 1)
    response = client.post("/workflows/submit", headers=AUTH, json={"plan_id": plan_id, "args": {}, "dry_run": True})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_RUN_TOO_LARGE"


def test_a_plans_own_size_is_in_the_plan(monkeypatch):
    collection_flow(monkeypatch)
    flow = plan_collection().json()["plan_json"]["flow"]
    # Nobody declared a limit, so no bytes are counted: the gather's own budget holds the input.
    assert flow["size"] == {"files": 3, "max_bytes": 0}


# binding to the thread's dataset

@pytest.fixture
def catalog(monkeypatch):
    monkeypatch.setattr(settings, "flow_collection_bind_to_dataset", True)
    monkeypatch.setattr(settings, "flow_collection_catalog_host", "ckan.example.org")
    seen = []
    package = [{"url": item["url"], "size": 100} for item in FILES]

    def show(host, name, bearer):
        seen.append((host, name, bearer))
        if name == "gone":
            raise ValueError("the catalog would not show this dataset (HTTP 403)")
        return package
    monkeypatch.setattr(main_module, "_catalog_package_resources", show)
    return seen


def test_a_list_that_is_the_bound_datasets_own_files_is_planned(monkeypatch, catalog):
    collection_flow(monkeypatch)
    response = plan_collection(collection_datasets={"in:corpus": "marshall"})
    assert response.status_code == 200, response.text
    # Read with the runner's own token, from the configured catalog host.
    assert catalog == [("ckan.example.org", "marshall", "tok")]
    flow = response.json()["plan_json"]["flow"]
    assert flow["collections"][0]["dataset"] == "marshall" and flow["declared_bytes"] == {"in:corpus": 300}


def test_a_selection_of_the_datasets_files_is_planned(monkeypatch, catalog):
    collection_flow(monkeypatch)
    assert plan_collection(files=FILES[:1], collection_datasets={"in:corpus": "marshall"}).status_code == 200


def test_a_list_with_a_file_the_dataset_does_not_hold_is_refused(monkeypatch, catalog):
    collection_flow(monkeypatch)
    foreign = [*FILES, {"name": "x", "url": "https://evil.example.org/x.csv"}]
    response = plan_collection(files=foreign, collection_datasets={"in:corpus": "marshall"})
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "FLOW_COLLECTION_NOT_IN_DATASET" and detail["indexes"] == [3]


def test_a_collection_with_no_dataset_is_refused_when_binding_is_on(monkeypatch, catalog):
    collection_flow(monkeypatch)
    response = plan_collection()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_COLLECTION_DATASET_REQUIRED"


def test_a_dataset_the_runner_cannot_read_is_refused(monkeypatch, catalog):
    collection_flow(monkeypatch)
    response = plan_collection(collection_datasets={"in:corpus": "gone"})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_COLLECTION_DATASET_UNREADABLE"
    assert "tok" not in response.text.replace("token", "")


def test_binding_with_no_catalog_host_is_refused_not_skipped(monkeypatch, catalog):
    monkeypatch.setattr(settings, "flow_collection_catalog_host", "")
    collection_flow(monkeypatch)
    response = plan_collection(collection_datasets={"in:corpus": "marshall"})
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_COLLECTION_BINDING_UNAVAILABLE"


def test_with_binding_off_the_list_is_taken_as_it_comes(monkeypatch):
    collection_flow(monkeypatch)
    assert settings.flow_collection_bind_to_dataset is False
    assert plan_collection(collection_datasets={"in:corpus": "whatever"}).status_code == 200


def test_the_catalog_read_asks_for_the_dataset_with_the_runners_token(monkeypatch):
    calls = []

    class Reply:
        status_code = 200

        def json(self):
            return {"result": {"resources": [{"url": "https://h/a", "size": 5}, "junk"]}}

    def get(url, params=None, headers=None, **kwargs):
        calls.append((url, params, headers))
        return Reply()
    monkeypatch.setattr(main_module.httpx, "get", get)
    assert main_module._catalog_package_resources("ckan.example.org", "ds", "tok") == [{"url": "https://h/a", "size": 5}]
    assert calls == [("https://ckan.example.org/api/3/action/package_show", {"id": "ds"},
                      {"Accept": "application/json", "Authorization": "Bearer tok"})]


@pytest.mark.parametrize("status", [401, 403, 404, 500])
def test_a_catalog_that_refuses_or_fails_is_a_refusal_that_names_no_token(monkeypatch, status):
    class Reply:
        status_code = status

    monkeypatch.setattr(main_module.httpx, "get", lambda *a, **k: Reply())
    with pytest.raises(ValueError) as caught:
        main_module._catalog_package_resources("ckan.example.org", "ds", "SECRET-TOKEN")
    assert "SECRET-TOKEN" not in str(caught.value)


def test_a_flow_with_five_collection_inputs_at_the_defaults_is_not_refused_for_limits_nobody_set():
    five = [{"input": f"in:{n}", "gather": f"gather-{n}", "resources": [{"url": "u"}]} for n in range(5)]
    assert main_module._check_flow_run_size(five) == {"files": 5, "max_bytes": 0}


def test_an_old_plan_with_no_declared_limits_passes_at_submit_whatever_the_byte_cap(monkeypatch):
    collection_flow(monkeypatch)
    plan_id = plan_collection().json()["plan_id"]
    monkeypatch.setattr(settings, "flow_run_max_bytes", 1)
    dry = {"plan_id": plan_id, "args": {}, "dry_run": True}
    assert client.post("/workflows/submit", headers=AUTH, json=dry).status_code == 200


def test_only_the_bytes_authors_declared_count_toward_the_run_cap(monkeypatch):
    size = main_module._flow_run_size([
        {"resources": [{"url": "a"}], "max_bytes": 7}, {"resources": [{"url": "b"}]}])
    assert size == {"files": 2, "max_bytes": 7}


def test_the_author_caps_are_checked_again_at_submit(monkeypatch):
    limited_flow(monkeypatch, {"in:corpus": {"max_bytes": 14 * GIB}})
    plan_id = plan_collection().json()["plan_id"]
    monkeypatch.setattr(settings, "flow_collection_max_bytes_cap", 6 * GIB)
    refused = client.post("/workflows/submit", headers=AUTH, json={"plan_id": plan_id, "args": {}, "dry_run": True})
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "FLOW_COLLECTION_LIMIT_REFUSED"
    monkeypatch.setattr(settings, "flow_collection_max_bytes_cap", 20 * GIB)
    monkeypatch.setattr(settings, "flow_collection_resource_seconds_cap", 7200)
    limited_flow(monkeypatch, {"in:corpus": {"resource_seconds": 7200}})
    plan_id = plan_collection().json()["plan_id"]
    monkeypatch.setattr(settings, "flow_collection_resource_seconds_cap", 600)
    refused = client.post("/workflows/submit", headers=AUTH, json={"plan_id": plan_id, "args": {}, "dry_run": True})
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "FLOW_COLLECTION_LIMIT_REFUSED"


def test_a_files_time_limit_never_passes_half_the_gather_tasks_own_limit(monkeypatch):
    from app.gather_piece import GATHER_MAX_EXEC_SECONDS
    monkeypatch.setattr(settings, "flow_collection_resource_seconds_cap", 10 ** 6)
    assert main_module._resource_seconds_cap() == GATHER_MAX_EXEC_SECONDS // 2
    limited_flow(monkeypatch, {"in:corpus": {"resource_seconds": GATHER_MAX_EXEC_SECONDS // 2 + 1}})
    assert plan_collection().status_code == 422
    default = type(settings).model_fields["flow_collection_resource_seconds_cap"].default
    assert default * 3 <= GATHER_MAX_EXEC_SECONDS   # at least three full-length tries fit


def test_the_plan_records_the_pieces_it_resolved_to_and_the_hash_covers_them(monkeypatch):
    pieces = collection_flow(monkeypatch)
    flow = plan_collection().json()["plan_json"]["flow"]
    assert [item["etl_process_id"] for item in flow["pieces"]] == [pieces["ingest"], pieces["score"], pieces["report"]]
    assert all(item["transform_spec_id"] for item in flow["pieces"])
    row = {"configuration_id": "c", "steps": []}
    a = [{"step": 1, "transform_spec_id": "p", "version": "1", "tapis_app_id": "whisper", "app_version": "0.2.1"}]
    b = [{**a[0], "app_version": "0.2.2"}]
    assert main_module._flow_row_sha256(row, a) != main_module._flow_row_sha256(row, b)
    assert main_module._flow_row_sha256(row, a) == main_module._flow_row_sha256(row, [dict(a[0])])


# --- planning copies a flow's pieces from the catalog into the registry first --------

def _refresh(monkeypatch, catalog, sync):
    import asyncio

    from app import mint_sync

    seen = {}

    async def catalog_pieces(h, ids):
        seen["ids"] = list(ids)
        if isinstance(catalog, Exception):
            raise catalog
        return catalog

    monkeypatch.setattr(settings, "demo_mode", False)
    monkeypatch.setattr(main_module, "_catalog_pieces", catalog_pieces)
    monkeypatch.setattr(main_module, "get_client", lambda bearer=None: ("admin", bearer))
    monkeypatch.setattr(mint_sync, "sync_one_etl_process", sync)
    flow = {"steps": [{"position": 2, "etl_process_id": "p-b"}, {"position": 1, "etl_process_id": "p-a"},
                      {"position": 3, "etl_process_id": None}]}
    return asyncio.run(main_module._refresh_flow_pieces(object(), flow)), seen


def test_planning_copies_each_piece_the_caller_can_see_into_the_registry(monkeypatch):
    written = []

    async def sync(client, process):
        written.append((client, process["id"]))
        return {"id": process["id"]}

    copied, seen = _refresh(monkeypatch, {"p-a": {"id": "p-a"}, "p-b": {"id": "p-b"}}, sync)
    assert seen["ids"] == ["p-a", "p-b", None]  # read with the caller's token, in step order
    assert sorted(copied) == ["p-a", "p-b"]
    assert all(client == ("admin", None) for client, _ in written)  # written with the adapter's own client


def test_a_piece_that_cannot_be_copied_does_not_stop_planning(monkeypatch):
    async def sync(client, process):
        if process["id"] == "p-a":
            raise RuntimeError("collision")
        return None if process["id"] == "p-c" else {"id": process["id"]}

    copied, _ = _refresh(monkeypatch, {"p-a": {"id": "p-a"}, "p-b": {"id": "p-b"}, "p-c": {"id": "p-c"}}, sync)
    assert copied == ["p-b"]


def test_an_unreadable_catalog_leaves_the_registry_as_it_is(monkeypatch):
    async def sync(client, process):
        raise AssertionError("nothing should be written")

    copied, _ = _refresh(monkeypatch, RuntimeError("catalog down"), sync)
    assert copied == []


def test_in_demo_mode_nothing_is_copied(monkeypatch):
    import asyncio

    monkeypatch.setattr(settings, "demo_mode", True)
    assert asyncio.run(main_module._refresh_flow_pieces(object(), {"steps": [{"etl_process_id": "p"}]})) == []
