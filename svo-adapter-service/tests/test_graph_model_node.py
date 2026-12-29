"""A model node in a graph (thread model graphs, phase 2a): planned as a source of links, compiled
into the run's one model task, submitted with its job, shown in the run view, and reused."""
from __future__ import annotations

import json
import os
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402

from app import graph_reuse, graph_run, tapis  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.store import STORE  # noqa: E402
from test_flow_routes import AUTH, V, client, data_object  # noqa: E402
from test_graph_pipeline import refusal  # noqa: E402
from test_graph_plan import (  # noqa: E402
    LINK, codes, fresh, graph, graph_flows, node, pieces, problems_of, two_nodes)

__all__ = ["fresh", "pieces"]

GOLDEN = Path(__file__).parent / "golden" / "composite_pipeline_with_inputs.json"
THREAD = "thread-1"
CONFIG = "cfg-model"
MODEL_LINK = {"from": {"node": "m", "output": 1}, "to": {"node": "a", "input": "in:corpus"}}
OUT_M = "tapis://sys/jobs/one/output/corpus.nc"
OUTPUT_ID = "spec-corpus"


def model_node(**fields):
    return {"key": "m", "kind": "model", "configuration_id": CONFIG, **fields}


def graph_nodes(corpus=None, lexicon=None):
    """The model feeds flow a (its corpus), and a feeds flow b, as in the flow-only graph."""
    return [model_node(), node("a", "cfg-a"),
            two_nodes(corpus, lexicon)[1]]


def output_row(spec_id, label, position, *variables, fmt="nc"):
    return {"output": {"id": spec_id, "label": label, "has_format": fmt, "position": position, "presentations": [
        {"presentation": {"id": f"{spec_id}-p{i}", "standard_variable": {"id": V + name}, "unit": None}}
        for i, name in enumerate(variables)]}}


@pytest.fixture
def model_spec():
    """The model configuration as the catalog holds it, its outputs listed out of order on purpose:
    by position they are Clean, Corpus (two presentations), Late."""
    STORE.catalog_configuration[CONFIG] = {"id": CONFIG, "label": "The model", "parameters": [], "outputs": [
        output_row("spec-corpus", "Corpus", 2, "corpus", "other"),
        output_row("spec-clean", "Clean", 1, "clean"),
        output_row("spec-late", "Late", 3, "clean")]}
    return CONFIG


def model_graph(**over):
    return graph(nodes=over.pop("nodes", graph_nodes()), links=over.pop("links", [MODEL_LINK, LINK]), **over)


@pytest.fixture
def world(pieces, model_spec, monkeypatch):
    return graph_flows(pieces, monkeypatch)


def planned(**over):
    response = model_graph(thread_id=THREAD, **over)
    assert response.status_code == 200, response.text
    return response.json()


# --- planning ----------------------------------------------------------------------------

def test_a_model_node_is_a_source_with_its_declared_outputs_recorded(world):
    body = planned()
    plan_json = body["plan_json"]
    record = next(item for item in plan_json["graph"]["nodes"] if item["key"] == "m")
    assert record["kind"] == "model" and record["configuration_id"] == CONFIG
    assert record["task_id"] == "model" and record["output_index"] == 1 and "step_range" not in record
    # in position order, one entry for an output of two presentations; name is what the Ensemble Manager
    # sends back as model_task.output_name
    assert [(o["index"], o["id"], o["name"]) for o in record["outputs"]] == [
        (0, "spec-clean", "Clean"), (1, "spec-corpus", "Corpus"), (2, "spec-late", "Late")]
    assert record["outputs"][1]["contract"] == {"standard_variable_uri": V + "corpus", "format": "netcdf"}
    assert [p["standard_variable_uri"] for p in record["outputs"][1]["presentations"]] == [V + "corpus", V + "other"]
    assert "presentations" not in record["outputs"][0]
    # the model is no step: the flows keep their numbers, and a reads the model, with no step before it
    assert [(s["step"], s["node_key"]) for s in plan_json["steps"]] == [(1, "a"), (2, "b")]
    assert plan_json["steps"][0]["wires"][0] == {"to": {"input": 1}, "from": {"model": "m"}}
    assert plan_json["steps"][0]["depends_on"] == []
    assert plan_json["steps"][1]["depends_on"] == [1]
    assert {"from": {"node": "m", "output": 1, "task_id": "model"}, "to": {"node": "a", "input": "in:corpus"}} \
        in plan_json["graph"]["links"]
    # the corpus is not an argument of a: nothing is bound to it
    assert not any(p["name"].startswith("na__source_uri") for p in plan_json["parameters"])
    assert body["graph"]["nodes"][0]["key"] == "m" and body["graph"]["problems"] == []


def test_the_digest_follows_the_model_node(world):
    nodes = graph_nodes()
    same = planned(nodes=nodes)["graph"]["digest"]
    assert planned(nodes=nodes)["graph"]["digest"] == same
    STORE.catalog_configuration[CONFIG]["outputs"][2]["output"]["label"] = "Renamed"  # an output nothing links from
    assert planned(nodes=nodes)["graph"]["digest"] != same


def test_problems_of_a_model_node_are_reported_together(world):
    flow_fields = model_node(flow_id="cfg-a", inputs={"in:corpus": "x"})
    found = problems_of(model_graph(nodes=[flow_fields, *graph_nodes()[1:]]))
    assert [(p["code"], p["node"]) for p in found] == [("GRAPH_MODEL_NODE_FLOW_FIELDS", "m")]
    assert found[0]["fields"] == ["flow_id", "inputs"]
    assert "GRAPH_MODEL_CONFIGURATION_REQUIRED" in codes(model_graph(
        nodes=[{"key": "m", "kind": "model"}, *graph_nodes()[1:]]))
    unknown = model_graph(nodes=[model_node(configuration_id="cfg-nothing"), *graph_nodes()[1:]])
    assert codes(unknown) == ["GRAPH_MODEL_UNKNOWN"]
    # a flow node names a flow, and not a configuration
    assert "GRAPH_FLOW_NODE_MODEL_FIELDS" in codes(model_graph(
        nodes=[model_node(), node("a", "cfg-a", configuration_id=CONFIG), graph_nodes()[2]]))
    assert "GRAPH_NODE_FLOW_ID_REQUIRED" in codes(model_graph(
        nodes=[model_node(), {"key": "a", "kind": "flow"}, graph_nodes()[2]]))


def test_a_graph_has_at_most_one_model_node(world):
    two = [model_node(), model_node(key="n"), *graph_nodes()[1:]]
    found = problems_of(model_graph(nodes=two))
    assert [p["code"] for p in found] == ["GRAPH_TOO_MANY_MODELS"] and found[0]["nodes"] == ["m", "n"]


def test_a_model_is_never_the_target_of_a_link(world):
    into = {"from": {"node": "a", "output": 0}, "to": {"node": "m", "input": "in:anything"}}
    found = problems_of(model_graph(links=[MODEL_LINK, LINK, into]))
    assert [(p["code"], p["node"]) for p in found] == [("GRAPH_MODEL_LINK_TARGET", "m")]


def test_all_links_from_a_model_use_one_output(world):
    flows = world
    flows["cfg-c"] = {**flows["cfg-b"], "configuration_id": "cfg-c"}
    second = {"from": {"node": "m", "output": 0}, "to": {"node": "c", "input": "in:clean"}}
    nodes = [*graph_nodes(), node("c", "cfg-c", inputs={"in:lexicon": data_object("lexicon", "tapis://sys/l")})]
    found = problems_of(model_graph(nodes=nodes, links=[MODEL_LINK, LINK, second]))
    assert [(p["code"], p["node"]) for p in found] == [("GRAPH_MODEL_ONE_OUTPUT", "m")]
    assert "0, 1" in found[0]["message"]


def test_a_link_from_an_output_the_model_does_not_declare_or_that_does_not_fit_is_refused(world):
    assert codes(model_graph(links=[{**MODEL_LINK, "from": {"node": "m", "output": 5}}, LINK])) == ["GRAPH_LINK_UNKNOWN"]
    # output 0 is a clean corpus, and the input takes a corpus
    found = problems_of(model_graph(links=[{**MODEL_LINK, "from": {"node": "m", "output": 0}}, LINK]))
    assert [(p["code"], p["node"]) for p in found] == [("GRAPH_LINK_INCOMPATIBLE", "a")]
    assert "standard variable differs" in found[0]["message"]


# --- compiling ---------------------------------------------------------------------------

JOB = {"name": "mint-workflow-model-abc", "appId": "modflow6-simulation", "appVersion": "1.0.0",
       "fileInputs": [{"name": "mesh", "sourceUrl": "tapis://sys/mesh.dat"}]}


def descriptor(**over):
    return {"node": "m", "configuration_id": CONFIG, "output_name": "corpus", "output_format": "nc",
            "max_minutes": 30, "job_definition": json.loads(json.dumps(JOB)), **over}


def with_model(plan_json, **over):
    return {**plan_json, "model_task": descriptor(**over)}


def pipeline_of(plan_json, **over):
    pipeline = tapis.generate_tapis_workflow({"id": "plan-g", "plan_json": with_model(plan_json, **over)})
    return pipeline, {task["id"]: task for task in pipeline["tasks"]}


def test_the_model_node_is_the_runs_model_task_and_the_flows_read_it(world):
    pipeline, tasks = pipeline_of(planned()["plan_json"])
    first, second = "na__step-1-unit_convert", "nb__step-2-unit_convert"
    assert list(tasks) == ["model", first, second]
    assert "depends_on" not in tasks["model"]
    reader = tasks[first]
    assert reader["depends_on"] == [{"id": "model"}]
    assert reader["input"]["SOURCE_1"]["value_from"] == {"task_output": {"task_id": "model", "output_id": "result"}}
    assert reader["input"]["SOURCE_RESULT"]["value_from"] == reader["input"]["SOURCE_1"]["value_from"]
    # it skips itself unless the model reported ok, and nothing is handed on as the old chain's SOURCE_URI
    assert reader["input"]["UPSTREAM_0"]["value_from"] == {"task_output": {"task_id": "model", "output_id": "outcome"}}
    assert "SOURCE_URI" not in reader["input"]
    # steps after the model take the token it ends with, and wait for it
    token = {"task_output": {"task_id": "model", "output_id": "token"}}
    assert reader["input"]["TAPIS_TOKEN"]["value_from"] == token
    assert tasks[second]["input"]["TAPIS_TOKEN"]["value_from"] == token
    assert tasks[second]["depends_on"] == [{"id": "model"}, {"id": first}]
    assert tasks[second]["input"]["UPSTREAM_0"]["value_from"]["task_output"]["task_id"] == first
    # the model task is the one a composite run has: same arguments, same signals
    assert {"execution_id", "source_uri", "signal_url", "signal_token", "signal_expires"} <= set(pipeline["params"])
    assert pipeline["params"]["source_uri"]["required"] is False
    assert tasks["model"]["output"].keys() == {"result", "token", "outcome"}
    assert tasks["model"]["input"]["SIGNAL_URL"]["value_from"] == {"args": "signal_url"}


def test_a_node_that_does_not_read_the_model_runs_without_it(world):
    flows = world
    flows["cfg-c"] = {**flows["cfg-a"], "configuration_id": "cfg-c"}
    nodes = [*graph_nodes(), node("c", "cfg-c", inputs={"in:corpus": data_object("corpus", "tapis://sys/other")})]
    _, tasks = pipeline_of(planned(nodes=nodes)["plan_json"])
    unrelated = tasks["nc__step-3-unit_convert"]
    assert "depends_on" not in unrelated
    assert unrelated["input"]["TAPIS_TOKEN"]["value_from"] == {"args": "tapis_token"}
    assert unrelated["input"]["SOURCE_1"]["value_from"] == {"args": "nc__source_uri_1"}


def test_the_model_task_reports_how_it_went_and_exits_zero(world):
    _, tasks = pipeline_of(planned()["plan_json"])
    code = tasks["model"]["code"]
    compile(code, "model.py", "exec")
    assert "raise SystemExit(0)" in code and "raise RuntimeError" not in code
    assert '_ctx_set("outcome", "error")' in code and '_ctx.set_output("outcome", "ok")' in code
    # the liveness signal goes out before the outcome is reported, and stays under the one task id
    assert code.index('_signal("finished", code=code') < code.index('_ctx_set("outcome", "error")')
    assert '"task_id": "model"' in code
    # the last line is the report the run view reads
    assert 'print(json.dumps({"status": "ok", "svo_flow_outputs": {"result": _resource_uri}}))' in code


def test_a_failed_model_task_fills_its_outputs_so_its_readers_skip(world):
    # A failed model sets outcome and token but no result: the flow reading result must
    # still start, to skip itself, rather than stop the pipeline. The token it hands on
    # after reporting the error keeps its value (test_graph_outcome).
    _, tasks = pipeline_of(planned()["plan_json"])
    for task_id, task in tasks.items():
        assert task["code"].startswith(tapis._FILL_OUTPUTS_UNLESS_OK.replace(
            "__OUTPUT_IDS__", json.dumps(sorted(task["output"])))), task_id
        compile(task["code"], task_id, "exec")
    assert '["outcome", "result", "token"]' in tasks["model"]["code"]


def test_a_plain_composite_run_is_unchanged(world):
    """Golden: made by the builder before model nodes, so a composite run without a node stays byte-identical."""
    source = "def run(inputs):\n    return 'tapis://sys/out'\n"
    model_task = {
        "stage_id": "model", "output_name": "cbb", "output_format": "cbc", "max_minutes": 5,
        "job_definition": {"name": "mint-workflow-model-x", "appId": "modflow6-simulation", "appVersion": "0.0.test",
                           "archiveSystemId": "ls6", "fileInputs": [], "parameterSet": {"appArgs": []}},
        "input_steps": [{"name": "aoi", "app_input_name": "aoi-geojson", "steps": [
            {"step": 0, "name": "prepare", "transform_type": "custom", "python_source": source,
             "python_entrypoint": "run"}]}]}
    plan = {"id": "single-plan", "plan_json": {
        "steps": [{"step": 0, "name": "budget-extract", "transform_type": "budget_extract_drain",
                   "env_from_args": {"SOURCE_URI": "source_uri", "TAPIS_TOKEN": "tapis_token"}}],
        "parameters": [{"name": "source_uri", "required": True}], "model_task": model_task}}
    pipeline = tapis.generate_tapis_workflow(plan)
    assert json.dumps(pipeline, indent=1, sort_keys=True) + "\n" == GOLDEN.read_text()
    assert "raise RuntimeError" in pipeline["tasks"][1]["code"] and "outcome" not in pipeline["tasks"][1]["output"]


def test_a_link_to_a_model_the_plan_does_not_have_does_not_build(world):
    plan_json = planned()["plan_json"]
    with pytest.raises(ValueError, match="model node 'm'"):
        tapis.generate_tapis_workflow({"id": "x", "plan_json": plan_json})


# --- submitting --------------------------------------------------------------------------

@pytest.fixture
def run_world(world, monkeypatch):
    """Signals configured, Tapis stubbed; ``sent`` holds each pipeline handed to Tapis with its arguments."""
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "internal_service_secret", "em-secret")
    sent: list = []

    async def staging(token, run_id):
        return f"tapis://sys/root/dynamo-runs/{run_id}"

    def dispatch(pipeline, args, **kwargs):
        sent.append((pipeline, args))
        return {"uuid": f"tapis-run-{len(sent)}"}
    monkeypatch.setattr(main_module, "_resolve_flow_staging", staging)
    monkeypatch.setattr(main_module.tapis, "submit_tapis_workflow", dispatch)
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: "demo")
    world_ = type("World", (), {})()
    world_.sent, world_.flows = sent, world
    return world_


def submit_model(body, *, model_task=None, headers=None, **fields):
    payload = {"plan_id": body["plan_id"], "graph_digest": body["graph"]["digest"], "accepted_nodes": ["a", "b"],
               "execution_id": "ue_1", **fields}
    if model_task is not False:
        payload["model_task"] = descriptor() if model_task is None else model_task
    return client.post("/workflows/submit", headers={**AUTH, "X-Ensemble-Manager-Secret": "em-secret", **(headers or {})},
                       json=payload)


def test_a_graph_with_a_model_node_needs_its_job(run_world):
    body = planned()
    refusal(submit_model(body, model_task=False), 422, "GRAPH_MODEL_TASK_MISSING")
    refusal(submit_model(body, model_task=descriptor(node="other")), 422, "GRAPH_MODEL_TASK_UNSUPPORTED")
    refusal(submit_model(body, model_task=descriptor(node=None)), 422, "GRAPH_MODEL_TASK_UNSUPPORTED")
    refusal(submit_model(body, model_task=descriptor(configuration_id="cfg-other")), 422, "GRAPH_MODEL_TASK_MISMATCH")
    assert not run_world.sent
    # a dry run is held to the same checks
    refusal(submit_model(body, model_task=False, dry_run=True), 422, "GRAPH_MODEL_TASK_MISSING")


def test_a_graph_without_a_model_node_takes_no_model_task(run_world):
    plan = graph().json()
    sent = client.post("/workflows/submit", headers={**AUTH, "X-Ensemble-Manager-Secret": "em-secret"}, json={
        "plan_id": plan["plan_id"], "graph_digest": plan["graph"]["digest"], "accepted_nodes": ["b"],
        "model_task": descriptor(), "execution_id": "ue_1"})
    refusal(sent, 422, "GRAPH_MODEL_TASK_UNSUPPORTED")


def test_the_job_comes_only_from_the_execution_manager_and_names_its_execution(run_world):
    body = planned()
    no_secret = client.post("/workflows/submit", headers=AUTH, json={
        "plan_id": body["plan_id"], "graph_digest": body["graph"]["digest"], "accepted_nodes": ["a", "b"],
        "model_task": descriptor(), "execution_id": "ue_1"})
    assert no_secret.status_code in (401, 403), no_secret.text
    detail = refusal(submit_model(body, execution_id=None), 422, "COMPOSITE_EXECUTION_ID_REQUIRED")
    assert "execution_id" in detail["message"]
    assert not run_world.sent


def test_a_graph_submit_with_a_model_node_arms_signals_like_a_composite_run(run_world):
    from app import run_state
    body = planned()
    response = submit_model(body)
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    pipeline, args = run_world.sent[-1]
    assert [task["id"] for task in pipeline["tasks"]][0] == "model"
    assert args["signal_url"]["value"] == f"https://svo.example/runs/{run_id}/signal"
    assert run_state.verify_signal_token(run_id, args["signal_expires"]["value"], args["signal_token"]["value"])
    assert args["execution_id"]["value"] == "ue_1"
    row = STORE.run[run_id]
    assert row["signals_armed"] is True and row["dispatched_at"] and row["model_job_name"] == JOB["name"]
    assert row["execution_id"] == "ue_1" and row["submitted_by"] == "demo"
    assert [e for e in STORE.provenance if e.get("workflow_run_id") == run_id and e["event_type"] == "run.signal.armed"]
    assert "signal_token" not in response.text
    # the node rows say what each node is
    rows = {key: (row["node_kind"], row["configuration_id"]) for (rid, key), row in STORE.graph_run_node.items()
            if rid == run_id}
    assert rows == {"m": ("model", CONFIG), "a": ("flow", "cfg-a"), "b": ("flow", "cfg-b")}


def test_the_keeper_covers_a_graph_with_a_model_node(run_world, monkeypatch):
    from cryptography.fernet import Fernet
    from app import run_tokens
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())
    monkeypatch.setattr(run_tokens, "mint_run_token", lambda caller: "RUN.JWT.TOKEN")
    response = submit_model(planned())
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    args = run_world.sent[-1][1]
    assert args["token_url"]["value"] == f"https://svo.example/runs/{run_id}/token"
    assert STORE.run[run_id]["run_token_enc"] and "RUN.JWT.TOKEN" not in STORE.run[run_id]["run_token_enc"]


def test_a_dry_run_shows_the_pipeline_with_the_model_task_and_arms_nothing(run_world):
    response = submit_model(planned(), dry_run=True)
    assert response.status_code == 200, response.text
    definition = response.json()["tapis_workflow_definition"]
    assert [task["id"] for task in definition["tasks"]] == ["model", "na__step-1-unit_convert", "nb__step-2-unit_convert"]
    assert not run_world.sent


@pytest.mark.parametrize("name", [
    "input_staging_dir__nm", "in0_source__nm", "execution_id__nm", "signal_token__nm", "in3_source", "input_staging_dir",
    "nm__in0_source"])
def test_server_owned_names_of_a_model_are_reserved(name):
    assert main_module._RESERVED_INPUT_ARGS.match(name)


@pytest.mark.parametrize("name", ["top_n", "start_date", "executions", "nb"])
def test_ordinary_names_are_not_reserved(name):
    assert not main_module._RESERVED_INPUT_ARGS.match(name)


def test_a_caller_cannot_set_the_model_nodes_server_owned_arguments(run_world):
    body = planned()
    for name in ("input_staging_dir__nm", "execution_id__nm", "signal_url__nm"):
        sent = submit_model(body, args={name: "tapis://sys/elsewhere"})
        assert sent.status_code in (400, 422), (name, sent.text)
        assert not run_world.sent
    # and the run's own arguments are not the caller's either
    refusal(submit_model(body, args={"execution_id": "ue_2"}), 422, "FLOW_ARGUMENT_FIXED")


def test_a_model_job_with_produced_inputs_keeps_the_flow_nodes_arguments(run_world, monkeypatch):
    """The arguments the model's chains own are deleted from a caller's, and a flow node's are not."""
    async def derived(h, configuration_id, sources, filled):
        return {"registry": "ok", "tapis_app_id": JOB["appId"], "considered": [], "steps_digest": "d", "input_steps": []}
    monkeypatch.setattr(main_module, "_derive_input_plan", derived)
    body = planned()
    sent = submit_model(body, args={"nb__top_n": "7"}, model_task=descriptor(input_sources=[{"kind": "x"}]))
    assert sent.status_code == 200, sent.text
    assert run_world.sent[-1][1]["nb__top_n"]["value"] == "7"
    # the model's own are not the caller's to set: the plan declares none of them
    refused = submit_model(body, args={"in0_source": "x"}, model_task=descriptor(input_sources=[{"kind": "x"}]))
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "UNKNOWN_PARAMETERS"


# --- the run view ------------------------------------------------------------------------

def stdout(status, **outputs):
    return json.dumps({"status": status, "svo_flow_outputs": outputs})


def detail_of(**tasks):
    return {"tasks": [{"task_id": task_id, **fields} for task_id, fields in tasks.items()]}


A_TASK, B_TASK = "na__step-1-unit_convert", "nb__step-2-unit_convert"


def nodes_of(shown):
    return {node["key"]: node for node in shown["nodes"]}


def test_the_view_shows_the_model_from_its_task_and_its_job(world):
    plan_json = planned()["plan_json"]
    row = {"health": "ok", "model_job_uuid": "job-1", "model_job_verified": True}
    shown = graph_run.view(plan_json, detail_of(model={"status": "ACTIVE", "stdout": None}), run=row)
    nodes = nodes_of(shown)
    assert [node["key"] for node in shown["nodes"]] == ["m", "a", "b"]
    assert nodes["m"]["kind"] == "model" and nodes["m"]["configuration_id"] == CONFIG and "flow_id" not in nodes["m"]
    assert nodes["m"]["status"] == "running" and nodes["m"]["steps"][0]["task_id"] == "model"
    assert nodes["m"]["job"] == {"uuid": "job-1", "verified": True, "health": "ok"}
    assert nodes["m"]["outputs"] == [{"node": "m", "output": 1, "id": OUTPUT_ID, "output_id": OUTPUT_ID,
                                      "label": "Corpus", "value": None, "location": None}]
    assert nodes["a"]["status"] == "pending" and nodes["a"]["steps"][0]["depends_on"] == ["model"]
    assert nodes["a"]["flow_id"] == "cfg-a" and "kind" not in nodes["a"]


def test_a_model_that_finished_files_its_output_under_the_declared_one(world):
    plan_json = planned()["plan_json"]
    done = detail_of(model={"status": "COMPLETED", "stdout": "{}\n" + stdout("ok", result=OUT_M)},
                     **{A_TASK: {"status": "ACTIVE", "stdout": None}})
    nodes = nodes_of(graph_run.view(plan_json, done))
    assert nodes["m"]["status"] == "completed"
    assert nodes["m"]["outputs"][0]["location"] == OUT_M and nodes["m"]["outputs"][0]["id"] == OUTPUT_ID
    assert nodes["a"]["status"] == "running"
    # a location that is not a Tapis one is not taken
    odd = detail_of(model={"status": "COMPLETED", "stdout": stdout("ok", result="/etc/passwd")})
    assert nodes_of(graph_run.view(plan_json, odd))["m"]["outputs"][0]["location"] is None


def test_a_model_that_failed_fails_its_node_and_skips_what_reads_it(world):
    plan_json = planned()["plan_json"]
    message = "model job j ended with status FAILED"
    failed = detail_of(
        model={"status": "COMPLETED", "stdout": json.dumps(
            {"status": "error", "code": "MODEL_PROVIDER_JOB_FAILED", "message": message, "svo_flow_outputs": {}})},
        **{A_TASK: {"status": "COMPLETED", "stdout": stdout("skipped_upstream")},
           B_TASK: {"status": "COMPLETED", "stdout": stdout("skipped_upstream")}})
    shown = graph_run.view(plan_json, failed, run_finished=True)
    nodes = nodes_of(shown)
    assert (nodes["m"]["status"], nodes["m"]["message"]) == ("failed", message)
    assert nodes["a"]["status"] == "skipped" and nodes["b"]["status"] == "skipped"
    assert graph_run.finished(shown) and graph_run.failures(shown) == [f"node m: {message}"]


def test_a_node_waiting_on_a_failed_model_is_skipped_when_the_run_is_over(world):
    plan_json = planned()["plan_json"]
    failed = detail_of(model={"status": "FAILED", "stdout": None})
    nodes = nodes_of(graph_run.view(plan_json, failed, run_finished=True))
    assert nodes["m"]["status"] == "failed" and nodes["a"]["status"] == "skipped"


def test_a_model_nothing_links_from_files_its_first_output(world):
    """The Ensemble Manager builds the model task for the first output when no link names one; the
    node declares that output too, under its catalog id, so the model's result is filed and the node
    completes."""
    body = planned(nodes=[model_node()], links=[])
    record = body["plan_json"]["graph"]["nodes"][0]
    assert record["output_index"] == 0
    clean = "tapis://sys/jobs/one/output/clean.nc"
    shown = graph_run.view(body["plan_json"], detail_of(model={"status": "COMPLETED", "stdout": stdout("ok", result=clean)}),
                           run={"health": "ok", "model_job_uuid": "job-1", "model_job_verified": True})
    node = nodes_of(shown)["m"]
    assert node["status"] == "completed"
    assert node["outputs"] == [{"node": "m", "output": 0, "id": "spec-clean", "output_id": "spec-clean",
                                "label": "Clean", "value": clean, "location": clean}]


def test_a_model_that_signalled_its_failure_is_failed_before_its_task_ends(world):
    plan_json = planned()["plan_json"]
    running = detail_of(model={"status": "ACTIVE", "stdout": None})
    row = {"health": "reported_failed", "model_job_uuid": "job-1", "model_job_verified": False}
    node = nodes_of(graph_run.view(plan_json, running, run=row))["m"]
    assert node["status"] == "failed" and node["message"] == "the model reported a failure"
    assert node["job"]["verified"] is False


def test_a_consumer_that_ran_past_an_unreported_model_shows_it_completed(world):
    plan_json = planned()["plan_json"]
    detail = detail_of(model={"status": "ACTIVE", "stdout": None},
                       **{A_TASK: {"status": "COMPLETED", "stdout": stdout("ok", result="tapis://sys/a")}})
    nodes = nodes_of(graph_run.view(plan_json, detail))
    assert nodes["m"]["status"] == "completed" and nodes["m"]["steps"][0]["inferred"] is True


# --- reuse -------------------------------------------------------------------------------

@pytest.fixture
def reuse_world(run_world, monkeypatch):
    w = run_world
    w.prints = {"tapis://sys/mesh.dat": "etag-mesh", "tapis://sys/lexicon.csv": "etag-lex"}
    w.there = {OUT_M}
    monkeypatch.setattr(graph_reuse, "fingerprint", lambda url, token: w.prints.get(url))
    monkeypatch.setattr(graph_reuse, "stat_location", lambda token, location: [{}] if location in w.there else None)
    return w


def run_once(world, **fields):
    """Plan and submit the graph with the model; returns the submit and the node's rows afterwards."""
    body = planned(nodes=graph_nodes(lexicon=data_object("lexicon", "tapis://sys/lexicon.csv")))
    return submit_model(body, **fields), body


def model_outputs(location=OUT_M):
    return [{"node": "m", "output": 1, "id": OUTPUT_ID, "label": "Corpus", "value": location, "location": location}]


def end_run(run_id, **nodes):
    STORE.run[run_id].update(status="failed", completed_at="2026-12-03T10:00:00+00:00")
    for key, (status, outputs) in nodes.items():
        STORE.graph_run_node[(run_id, key)].update(status=status, outputs_json=outputs)


@pytest.fixture
def after_failure(reuse_world):
    sent, _ = run_once(reuse_world)
    assert sent.status_code == 200, sent.text
    reuse_world.first = sent.json()["run_id"]
    end_run(reuse_world.first, m=("completed", model_outputs()), a=("failed", []), b=("failed", []))
    reuse_world.sent.clear()
    return reuse_world


def task_ids(world):
    return [task["id"] for task in world.sent[-1][0]["tasks"]]


def test_a_submit_writes_the_model_nodes_identity(reuse_world):
    sent, _ = run_once(reuse_world)
    run_id = sent.json()["run_id"]
    identities = {key: row["identity_hash"] for (rid, key), row in STORE.graph_run_node.items() if rid == run_id}
    assert set(identities) == {"m", "a", "b"} and all(len(value) == 64 for value in identities.values())
    assert len(set(identities.values())) == 3


def test_a_model_the_earlier_run_completed_is_not_run_again(after_failure):
    w = after_failure
    sent, _ = run_once(w)
    assert sent.status_code == 200, sent.text
    run_id = sent.json()["run_id"]
    # no model task, and a reads where the earlier run put its output
    assert task_ids(w) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    pipeline, args = w.sent[-1]
    reader = pipeline["tasks"][0]
    assert reader["input"]["SOURCE_1"]["value_from"] == {"args": "nm__reused_0"}
    assert "depends_on" not in reader and "UPSTREAM_0" not in reader["input"]
    assert reader["input"]["TAPIS_TOKEN"]["value_from"] == {"args": "tapis_token"}
    assert pipeline["params"]["nm__reused_0"]["default"] == OUT_M and args["nm__reused_0"]["value"] == OUT_M
    # the descriptor is dropped: nothing armed, no model job to watch
    assert "signal_url" not in args and "execution_id" not in args
    row = STORE.run[run_id]
    assert row["signals_armed"] is False and "model_job_name" not in row
    node = STORE.graph_run_node[(run_id, "m")]
    assert (node["status"], node["reused_from_run_id"], node["node_kind"]) == ("reused", w.first, "model")
    assert node["identity_hash"] == STORE.graph_run_node[(w.first, "m")]["identity_hash"]
    (event,) = [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"
                and e["workflow_run_id"] == run_id and e["payload_json"]["node"] == "m"]
    assert event["payload_json"]["reused_from_node_key"] == "m"


def test_the_view_shows_the_reused_model_with_the_output_it_was_given(after_failure):
    import asyncio
    from app.store import InMemoryHasura
    sent, body = run_once(after_failure)
    run_id = sent.json()["run_id"]
    plan_json = STORE.plan[body["plan_id"]]["plan_json"]
    reused = asyncio.run(graph_reuse.load_reused(InMemoryHasura(), run_id))
    shown = graph_run.view(plan_json, detail_of(), reused=reused, run={"health": "ok"})
    model = nodes_of(shown)["m"]
    assert model["status"] == "reused" and model["steps"] == [] and "job" not in model
    assert model["reused_from"]["run_id"] == after_failure.first
    assert model["outputs"][0]["location"] == OUT_M and model["outputs"][0]["id"] == OUTPUT_ID


def test_the_identity_is_equal_across_submits_and_ignores_how_much_to_run(reuse_world):
    plan_json = planned()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)

    def identity(task):
        return graph_reuse.node_identities(
            plan_json, resolved, "tok", lambda url, token: "fp", model_task=task)["m"]
    base = identity(descriptor())
    assert not base.startswith("incomplete:") and identity(descriptor()) == base
    scheduled = descriptor(max_minutes=999)
    scheduled["job_definition"].update(maxMinutes=999, execSystemLogicalQueue="large", memoryMB=1)
    scheduled["job_definition"]["parameterSet"] = {"schedulerOptions": [{"name": "TACC Allocation", "arg": "-A X"}]}
    base_set = descriptor()
    base_set["job_definition"]["parameterSet"] = {"schedulerOptions": [{"name": "TACC Allocation", "arg": "-A Y"}]}
    assert identity(scheduled) == identity(base_set)
    # what decides the output does count
    for change in (
        lambda t: t["job_definition"].update(appVersion="1.0.1"),
        lambda t: t["job_definition"].update(appId="modflow6-other"),
        lambda t: t.update(output_name="other"),
        lambda t: t.update(approved_app_digest="sha256:abc"),
        lambda t: t["job_definition"]["fileInputs"].append({"name": "x", "sourceUrl": "tapis://sys/x"}),
        lambda t: t["job_definition"].update(parameterSet={"appArgs": [{"name": "n", "arg": "1"}]}),
    ):
        changed = descriptor()
        change(changed)
        assert identity(changed) != base


def test_a_credential_in_the_job_is_not_part_of_the_identity(reuse_world):
    plan_json = planned()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)

    def identity(token):
        task = descriptor()
        task["job_definition"]["parameterSet"] = {"envVariables": [{"key": "MODEL_MODE", "value": "fast"},
                                                                   {"key": "API_TOKEN", "value": token}]}
        return graph_reuse.node_identities(plan_json, resolved, "tok", lambda url, token: "fp", model_task=task)["m"]
    assert identity("one") == identity("two")


def test_a_model_with_no_job_a_secret_an_unpinned_app_or_produced_inputs_is_incomplete(reuse_world):
    plan_json = planned()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)

    def identity(task, secrets=False, read=lambda url, token: "fp"):
        return graph_reuse.node_identities(plan_json, resolved, "tok", read, model_task=task, model_secrets=secrets)

    assert identity(None)["m"].startswith("incomplete:")
    assert identity(descriptor(), secrets=True)["m"].startswith("incomplete:")
    unpinned = descriptor()
    unpinned["job_definition"].pop("appVersion")
    assert identity(unpinned)["m"].startswith("incomplete:")
    assert identity(descriptor(input_sources=[{"kind": "x"}]))["m"].startswith("incomplete:")
    # an input nobody can vouch for, and then the flows that read the model
    unknown = identity(descriptor(), read=lambda url, token: None)
    assert unknown["m"].startswith("incomplete:") and unknown["a"].startswith("incomplete:")
    assert not identity(descriptor())["m"].startswith("incomplete:")


@pytest.mark.parametrize("change", ["version", "input", "secret_hint", "secret_declared", "force", "output_gone"])
def test_each_change_forces_the_model_to_run(after_failure, monkeypatch, change):
    w = after_failure
    task = descriptor()
    fields = {}
    if change == "version":
        task["job_definition"]["appVersion"] = "1.0.1"
    elif change == "input":
        w.prints["tapis://sys/mesh.dat"] = "etag-changed"
    elif change == "secret_hint":
        task["required_secrets"] = ["earthdata"]
        fields["model_task"] = task
    elif change == "secret_declared":
        async def declared(h, configuration_id):
            return {"id": configuration_id, "parameters": [{"parameter": {
                "label": "earthdata", "parameter_type": "secret", "has_accepted_values": ["password=PASSWORD"]}}]}
        monkeypatch.setattr(main_module.secrets_store, "fetch_configuration", declared)
        monkeypatch.setattr(main_module.secrets_store, "resolve", lambda *a, **k: None)
    elif change == "force":
        fields["force_fresh"] = ["m"]
    elif change == "output_gone":
        w.there.clear()
    if change in ("version",):
        fields["model_task"] = task
    sent, _ = run_once(w, **fields)
    if change == "secret_declared":
        # a model that takes a secret cannot be run here without them: it was refused, not reused
        assert sent.status_code != 200 or task_ids(w)[0] == "model"
        return
    assert sent.status_code == 200, sent.text
    assert task_ids(w)[0] == "model"
    assert STORE.graph_run_node[(sent.json()["run_id"], "m")]["status"] == "queued"
    assert not [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"]


def test_a_model_can_be_the_only_node_reused_and_the_flows_still_run(after_failure):
    sent, _ = run_once(after_failure)
    assert sent.status_code == 200, sent.text
    assert [row["status"] for (rid, key), row in sorted(STORE.graph_run_node.items())
            if rid == sent.json()["run_id"]] == ["queued", "queued", "reused"]


def test_every_node_reused_is_refused(after_failure):
    w = after_failure
    out_a, out_b = "tapis://sys/a", "tapis://sys/b"
    STORE.graph_run_node[(w.first, "a")].update(status="completed", outputs_json=[
        {"step": 1, "output": 1, "node": "a", "value": out_a, "location": out_a}])
    STORE.graph_run_node[(w.first, "b")].update(status="completed", outputs_json=[
        {"step": 2, "output": 1, "node": "b", "value": out_b, "location": out_b}])
    w.there.update({out_a, out_b})
    sent, _ = run_once(w)
    detail = refusal(sent, 409, "GRAPH_NOTHING_TO_RUN")
    assert set(detail["reused_from"]) == {"m", "a", "b"} and not w.sent


def test_a_client_cannot_set_the_argument_a_reused_model_output_enters_under(after_failure):
    sent, _ = run_once(after_failure, args={"nm__reused_0": "tapis://sys/elsewhere"})
    assert refusal(sent, 422, "FLOW_ARGUMENT_FIXED")["arguments"] == ["nm__reused_0"]

