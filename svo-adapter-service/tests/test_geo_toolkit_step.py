"""The geo_toolkit built-in step: the message it sends the toolkit actor (the design's
"Message contract"), what it hands on, how it fails, and how a registered step is wired."""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import time
import types
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402

from app import task_code, tapis  # noqa: E402
from app.config import settings  # noqa: E402
from app.etl_contract import normalize_constants  # noqa: E402

LOCATION = "tapis://ls6/scratch/06659/wmobley/dynamo-runs/run-1/step-1-geo_toolkit/cut_to_area.parquet"
BLOCKS = "https://ckan.tacc.utexas.edu/dataset/x/resource/y/download/blocks.parquet"
AREA = {"kind": "bbox", "bbox": [-105.17, 39.96, -105.15, 39.98]}


def _jwt(expires_in):
    def part(value):
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")
    return f"{part({'alg': 'none'})}.{part({'exp': time.time() + expires_in})}.signature"


TOKEN = _jwt(7200)
OK = {"schema_version": 1, "status": "ok", "operation": "cut_to_area", "output_location": LOCATION,
      "counts": {"rows_in": 140345, "rows_out": 8}, "bounds": [-105.17, 39.96, -105.15, 39.98]}
ENV = {
    "OPERATION": "cut_to_area", "SOURCE_URI": BLOCKS, "PARAMS_JSON": json.dumps({"key_field": "GEOID20"}),
    "STUDY_AREA": json.dumps(AREA), "OUTPUT_FOLDER": "tapis://ls6/scratch/06659/wmobley/dynamo-runs/run-1",
    "OUTPUT_STEP": "step-1-geo_toolkit", "TAPIS_TOKEN": TOKEN, "GEO_ACTOR_ID": "actor-1",
    "TAPIS_BASE_URL": "https://tapis.example", "ACTOR_POLL_COUNT": "3", "ACTOR_POLL_SECONDS": "1",
}


class _Actor:
    """Stands in for the Abaco actors API; records the message it is sent."""

    def __init__(self, logs, statuses=("RUNNING", "COMPLETE")):
        self.logs, self.statuses, self.messages, self.polls = logs, list(statuses), [], 0

    def __call__(self, request, timeout=None):
        path = request.full_url.replace("https://tapis.example", "")
        if request.get_method() == "POST":
            self.messages.append(json.loads(json.loads(request.data.decode())["message"]))
            return io.BytesIO(json.dumps({"result": {"execution_id": "e1"}}).encode())
        if path.endswith("/logs"):
            return io.BytesIO(json.dumps({"result": {"logs": self.logs}}).encode())
        self.polls += 1
        status = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
        return io.BytesIO(json.dumps({"result": {"status": status}}).encode())


class _Context:
    def __init__(self, inputs):
        self.inputs, self.outputs = inputs, {}

    def get_input(self, name):
        return self.inputs.get(name)

    def set_output(self, name, value):
        self.outputs[name] = value


def _run(monkeypatch, capsys, actor, env=None, code=None):
    """Run the generated code; return (outputs, stdout lines, exit code)."""
    context = _Context(dict(ENV if env is None else env))
    runtime = types.ModuleType("owe_python_sdk.runtime")
    runtime.execution_context = context
    monkeypatch.setitem(sys.modules, "owe_python_sdk", types.ModuleType("owe_python_sdk"))
    monkeypatch.setitem(sys.modules, "owe_python_sdk.runtime", runtime)
    monkeypatch.setattr("urllib.request.urlopen", actor)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    code = code or task_code.get_code("geo_toolkit")
    exit_code = 0
    try:
        exec(compile(code, "<geo_toolkit>", "exec"), {})
    except SystemExit as exc:
        exit_code = exc.code
    return context.outputs, capsys.readouterr().out.splitlines(), exit_code


def test_it_sends_the_actor_the_message_of_the_contract(monkeypatch, capsys):
    actor = _Actor(json.dumps(OK))
    _run(monkeypatch, capsys, actor)
    assert actor.messages == [{
        "schema_version": 1, "operation": "cut_to_area", "inputs": {"source": BLOCKS},
        "params": {"key_field": "GEOID20"}, "study_area": AREA,
        "output": {"location": ENV["OUTPUT_FOLDER"] + "/step-1-geo_toolkit/", "format": "parquet"},
        "read_token": TOKEN}]


def test_roles_read_the_numbered_sources_and_the_area_is_optional(monkeypatch, capsys):
    env = {k: v for k, v in ENV.items() if k not in ("SOURCE_URI", "STUDY_AREA")}
    env.update({"INPUT_ROLES": '["zones", "values"]', "SOURCE_1": "tapis://ls6/a/z.parquet",
                "SOURCE_2": "tapis://ls6/a/v.parquet", "OUTPUT_FORMAT": "geojson"})
    actor = _Actor(json.dumps(OK))
    _run(monkeypatch, capsys, actor, env)
    message = actor.messages[0]
    assert message["inputs"] == {"zones": "tapis://ls6/a/z.parquet", "values": "tapis://ls6/a/v.parquet"}
    assert "study_area" not in message and message["output"]["format"] == "geojson"



def test_csv_output_is_passed_to_the_actor(monkeypatch, capsys):
    env = dict(ENV, OUTPUT_FORMAT="csv")
    actor = _Actor(json.dumps(OK))
    _run(monkeypatch, capsys, actor, env)
    assert actor.messages[0]["output"]["format"] == "csv"

def test_the_result_is_the_bare_location_and_the_last_line_reports_it(monkeypatch, capsys):
    outputs, lines, code = _run(monkeypatch, capsys, _Actor("noise\n" + json.dumps(OK)))
    assert code == 0
    assert outputs["result"] == LOCATION
    assert json.loads(outputs["details"]) == OK
    assert json.loads(lines[-1]) == {"status": "ok", "svo_flow_outputs": {"result": LOCATION}}
    assert json.loads(lines[-2]) == OK
    assert TOKEN not in "\n".join(lines) and TOKEN not in json.dumps(outputs)


def test_an_actor_error_fails_the_step_with_the_actors_message_and_no_token(monkeypatch, capsys):
    error = {"schema_version": 1, "status": "error", "code": "ZERO_ROWS",
             "message": f"no rows in the area (read_token={TOKEN})"}
    outputs, lines, code = _run(monkeypatch, capsys, _Actor(json.dumps(error)))
    assert code == 1 and "result" not in outputs
    report = json.loads(lines[-1])
    assert report["status"] == "error" and "ZERO_ROWS" in report["message"] and "no rows in the area" in report["message"]
    assert TOKEN not in "\n".join(lines)


def test_a_failed_execution_fails_the_step_without_the_token(monkeypatch, capsys):
    actor = _Actor(f"Traceback ... token {TOKEN} ...", statuses=("FAILED",))
    _, lines, code = _run(monkeypatch, capsys, actor)
    assert code == 1 and "FAILED" in lines[-1] and TOKEN not in "\n".join(lines)


def test_a_reply_without_a_location_fails_closed(monkeypatch, capsys):
    bad = {"schema_version": 1, "status": "ok", "output_location": "/data/out/x.parquet"}
    _, lines, code = _run(monkeypatch, capsys, _Actor(json.dumps(bad)))
    assert code == 1 and "no output location" in lines[-1]


def test_a_token_that_expires_within_the_wait_is_refused_before_anything_is_sent(monkeypatch, capsys):
    short = {**ENV, "TAPIS_TOKEN": _jwt(60), "ACTOR_POLL_COUNT": "180", "ACTOR_POLL_SECONDS": "10"}
    actor = _Actor(json.dumps(OK))
    _, lines, code = _run(monkeypatch, capsys, actor, short)
    assert code == 1 and actor.messages == []
    assert "expires in" in lines[-1] and short["TAPIS_TOKEN"] not in "\n".join(lines)


def test_a_token_with_no_expiry_is_refused(monkeypatch, capsys):
    actor = _Actor(json.dumps(OK))
    _, lines, code = _run(monkeypatch, capsys, actor, {**ENV, "TAPIS_TOKEN": "not-a-jwt"})
    assert code == 1 and actor.messages == [] and "no readable expiry" in lines[-1]


@pytest.mark.parametrize("change,fragment", [
    ({"OPERATION": ""}, "OPERATION"), ({"OPERATION": "x; rm"}, "OPERATION"),
    ({"PARAMS_JSON": "[1]"}, "PARAMS_JSON"), ({"STUDY_AREA": "{"}, "STUDY_AREA"),
    ({"OUTPUT_FOLDER": "/local/dir"}, "tapis://"), ({"OUTPUT_FOLDER": ""}, "staging folder"),
    ({"OUTPUT_FORMAT": "shp"}, "OUTPUT_FORMAT"), ({"SOURCE_URI": ""}, "no source"),
    ({"INPUT_ROLES": '["Bad Role"]'}, "role"),
])
def test_bad_settings_fail_closed_before_anything_is_sent(monkeypatch, capsys, change, fragment):
    actor = _Actor(json.dumps(OK))
    _, lines, code = _run(monkeypatch, capsys, actor, {**ENV, **change})
    assert code == 1 and actor.messages == [] and fragment in lines[-1]


def test_other_steps_keep_their_wait_of_sixty_polls_five_seconds_apart():
    code = task_code.get_code("geo_aggregate") + task_code._GEO_ACTOR_SNIPPET
    assert '_input("ACTOR_POLL_COUNT", "60")' in code and '_input("ACTOR_POLL_SECONDS", "5")' in code


# --- constants ----------------------------------------------------------------
def test_constants_are_upper_case_names_with_string_values():
    assert normalize_constants({"OPERATION": "cut_to_area", "OUTPUT_FORMAT": "parquet"}) == {
        "OPERATION": "cut_to_area", "OUTPUT_FORMAT": "parquet"}
    assert normalize_constants(None) == {}


@pytest.mark.parametrize("constants", [
    {"operation": "x"}, {"1OP": "x"}, {"OPERATION": 1}, {"OPERATION": None}, ["OPERATION"], {"OP-X": "x"},
    {"TAPIS_TOKEN": "x"}, {"TAPIS_BASE_URL": "https://evil"}, {"MY_SECRET": "x"}, {"API_KEY": "x"},
    {"SOURCE_URI": "x"}, {"SIGNAL_TOKEN": "x"}, {"OUTPUT_FOLDER": "x"}, {"GEO_ACTOR_ID": "x"},
    {"OPERATION": "x" * 5000},
])
def test_constants_refuse_bad_names_values_and_credentials(constants):
    with pytest.raises(ValueError):
        normalize_constants(constants)


# --- how a registered step is wired --------------------------------------------
def _geo_step(number=0, **more):
    return {"step": number, "name": "cut census blocks", "transform_type": "geo_toolkit", "method": "tapis_function",
            "env_from_args": {"SOURCE_URI": "source_uri", "TAPIS_TOKEN": "tapis_token",
                              "PARAMS_JSON": "params_json", "STUDY_AREA": "study_area"},
            "constants": {"OPERATION": "cut_to_area", "OUTPUT_FORMAT": "parquet", **more.pop("constants", {})},
            "depends_on": [number - 1] if number else [], **more}


def _tasks(steps):
    pipeline = tapis.generate_tapis_workflow({"id": "plan-1", "plan_json": {"steps": steps}})
    return {task["id"]: task for task in pipeline["tasks"]}, pipeline


def test_a_registered_step_gets_its_constants_the_run_folder_and_the_wait():
    tasks, pipeline = _tasks([_geo_step()])
    task = tasks["step-0-geo_toolkit"]
    assert task["input"]["OPERATION"] == {"type": "string", "value": "cut_to_area"}
    assert task["input"]["OUTPUT_FOLDER"] == {"type": "string", "value_from": {"args": "flow_staging_uri"}}
    assert task["input"]["OUTPUT_STEP"] == {"type": "string", "value": "step-0-geo_toolkit"}
    assert pipeline["params"]["flow_staging_uri"]["required"] is False
    assert "details" in task["output"] and "result" in task["output"]
    compile(task["code"], "<task>", "exec")


def test_the_wait_comes_from_settings_with_a_ceiling_and_the_task_gets_a_time_limit(monkeypatch):
    monkeypatch.setattr(settings, "geo_toolkit_wait_ceiling_seconds", 1800)
    monkeypatch.setattr(settings, "geo_toolkit_poll_seconds", 10)
    monkeypatch.setattr(settings, "geo_toolkit_exec_margin_seconds", 300)
    default, _ = _tasks([_geo_step()])
    task = default["step-0-geo_toolkit"]
    assert (task["input"]["ACTOR_POLL_COUNT"]["value"], task["input"]["ACTOR_POLL_SECONDS"]["value"]) == ("180", "10")
    assert task["execution_profile"] == {"max_retries": 0, "max_exec_time": 2100}
    shorter, _ = _tasks([_geo_step(constants={"WAIT_SECONDS": "600"})])
    assert shorter["step-0-geo_toolkit"]["input"]["ACTOR_POLL_COUNT"]["value"] == "60"
    assert "WAIT_SECONDS" not in shorter["step-0-geo_toolkit"]["input"]
    longer, _ = _tasks([_geo_step(constants={"WAIT_SECONDS": "99999"})])
    assert longer["step-0-geo_toolkit"]["input"]["ACTOR_POLL_COUNT"]["value"] == "180"
    assert longer["step-0-geo_toolkit"]["execution_profile"]["max_exec_time"] == 2100


def test_the_actor_and_the_tapis_address_come_from_settings_not_from_args(monkeypatch):
    monkeypatch.setattr(settings, "geo_toolkit_actor_id", "toolkit-actor")
    tasks, _ = _tasks([_geo_step()])
    assert tasks["step-0-geo_toolkit"]["input"]["GEO_ACTOR_ID"] == {"type": "string", "value": "toolkit-actor"}
    assert tasks["step-0-geo_toolkit"]["input"]["TAPIS_BASE_URL"] == {"type": "string", "value": settings.tapis_base_url}


def test_a_constant_cannot_replace_an_input_the_step_maps_from_an_argument():
    with pytest.raises(ValueError, match="may not replace"):
        _tasks([_geo_step(constants={"PARAMS_JSON": "{}"})])
    with pytest.raises(ValueError, match="TAPIS_TOKEN"):
        _tasks([_geo_step(constants={"TAPIS_TOKEN": "x"})])


def test_a_step_after_another_reads_the_location_the_earlier_one_filed():
    first = {"step": 0, "name": "a", "transform_type": "geo_toolkit", "constants": {"OPERATION": "cut_to_area"},
             "env_from_args": {"SOURCE_URI": "source_uri", "TAPIS_TOKEN": "tapis_token"}}
    tasks, _ = _tasks([first, _geo_step(1)])
    second = tasks["step-1-geo_toolkit"]["input"]
    assert second["SOURCE_RESULT"]["value_from"] == {"task_output": {"task_id": "step-0-geo_toolkit", "output_id": "result"}}
    assert "SOURCE_URI" in second  # kept; the code reads SOURCE_RESULT first


def test_a_geo_toolkit_step_feeds_an_app_steps_file_input_a_bare_tapis_location(monkeypatch, capsys):
    steps = [
        {**_geo_step(1), "depends_on": [],
         "wires": [{"to": {"input": 1}, "from": {"arg": "source_uri"}}],
         "flow_outputs": {"outputs": [1], "values": []}},
        {"step": 2, "name": "dislocation", "transform_type": "custom", "method": "tapis_job",
         "tapis_app_id": "dislocation", "app_version": "1.0", "depends_on": [1],
         "env_from_args": {}, "file_inputs": [{"name": "faults", "target_path": "faults", "from_input": 1}],
         "wires": [{"to": {"input": 1}, "from": {"step": 1, "output": 1}}],
         "flow_outputs": {"outputs": [1], "values": []}},
    ]
    tasks, _ = _tasks(steps)
    app = tasks["step-2-custom"]
    # The app task is bound to the geo step's `result`, and its file input to that binding.
    assert app["input"]["SOURCE_1"]["value_from"] == {
        "task_output": {"task_id": "step-1-geo_toolkit", "output_id": "result"}}
    assert {"name": "faults", "target_path": "faults", "task_input": "SOURCE_1"} in json.loads(
        json.dumps(_file_inputs_of(app["code"])))
    # And what the geo step puts in `result` is the bare location, not JSON.
    outputs, lines, code = _run(monkeypatch, capsys, _Actor(json.dumps(OK)),
                                code=tasks["step-1-geo_toolkit"]["code"])
    assert code == 0 and outputs["result"] == LOCATION and not outputs["result"].startswith("{")


def _file_inputs_of(code):
    start = code.index('"file_inputs": ') + len('"file_inputs": ')
    return json.JSONDecoder().raw_decode(code[start:])[0]


def test_a_plan_with_a_geo_toolkit_step_needs_the_run_folder():
    assert tapis.plan_uses_run_folder([_geo_step()])
    assert not tapis.plan_uses_run_folder([{"step": 0, "transform_type": "unit_convert"}])
