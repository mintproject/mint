"""A graph plan as a pipeline, and as a submission."""
from __future__ import annotations

import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402

from app import graph_plan, tapis  # noqa: E402
from app.store import STORE  # noqa: E402
from test_flow_routes import AUTH, client, register  # noqa: E402
from test_graph_plan import (  # noqa: E402
    LINK, V, data_object, fresh, graph, graph_flows, main_module, node, pieces, two_nodes)

__all__ = ["fresh", "pieces"]


def planned(monkeypatch, pieces, **over):
    flows = graph_flows(pieces, monkeypatch, **over)
    response = graph()
    assert response.status_code == 200, response.text
    return flows, response.json()


def tasks_of(plan_json):
    pipeline = tapis.generate_tapis_workflow({"id": "plan-g", "plan_json": plan_json})
    return {task["id"]: task for task in pipeline["tasks"]}, pipeline


def test_two_flows_and_a_link_make_one_pipeline(monkeypatch, pieces):
    _, body = planned(monkeypatch, pieces)
    tasks, pipeline = tasks_of(body["plan_json"])
    first, second = "na__step-1-unit_convert", "nb__step-2-unit_convert"
    assert list(tasks) == [first, second]
    assert tasks[second]["depends_on"] == [{"id": first}]
    assert "depends_on" not in tasks[first]
    # the link: B's first input is A's result, B's second is its own data object
    assert tasks[second]["input"]["SOURCE_1"]["value_from"] == {
        "task_output": {"task_id": first, "output_id": "result"}}
    assert tasks[second]["input"]["SOURCE_2"]["value_from"] == {"args": "nb__source_uri_1"}
    assert tasks[first]["input"]["SOURCE_1"]["value_from"] == {"args": "na__source_uri_1"}
    # the setting B's author chose is B's argument
    assert tasks[second]["input"]["TOP_N"]["value_from"] == {"args": "nb__top_n"}
    assert {"nb__top_n", "nb__source_uri_1", "na__source_uri_1"} <= set(pipeline["params"] if "params" in pipeline
                                                                          else pipeline.get("args", {}))


def test_no_two_nodes_share_an_argument_except_the_run_wide_ones(monkeypatch, pieces):
    # both nodes use the same piece, with the same setting and the same kind of input
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-c"] = {**flows["cfg-b"], "configuration_id": "cfg-c"}
    nodes = [*two_nodes(), node("c", "cfg-b", inputs={"in:clean": data_object("clean", "tapis://sys/c"),
                                                      "in:lexicon": data_object("lexicon", "tapis://sys/l")})]
    response = graph(nodes=nodes)
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    shared = graph_plan.shared_arguments()
    owners: dict[str, set[str]] = {}
    for step in plan_json["steps"]:
        names = {str(arg) for arg in step["env_from_args"].values()}
        names |= {w["from"]["arg"] for w in step["wires"] if "arg" in w["from"]}
        for name in names - shared:
            owners.setdefault(name, set()).add(step["node_key"])
    assert owners and all(len(keys) == 1 for keys in owners.values()), owners
    for name, keys in owners.items():
        assert name.startswith(f"n{next(iter(keys))}__")
    declared = [p["name"] for p in plan_json["parameters"]]
    assert len(declared) == len(set(declared))
    assert "source_uri" not in declared
    assert tasks_of(plan_json)  # and it builds


def test_each_node_gets_its_own_output_folder(monkeypatch, pieces):
    flows = graph_flows(pieces, monkeypatch)
    # a piece that takes an output_uri setting the flow does not give
    body = {"name": "writer", "method": "tapis_function", "transform_type": "unit_convert",
            "contracts": [{"role": "input", "standard_variable_uri": V + "corpus"},
                          {"role": "output", "standard_variable_uri": V + "clean"}],
            "parameters_schema_json": {"properties": {"output_uri": {"type": "string"}}, "required": ["output_uri"]},
            "env_from_args": {"TAPIS_TOKEN": "tapis_token", "OUTPUT_URI": "output_uri"}}
    writer = client.post("/transform-specs", json=body).json()["id"]
    flows["cfg-a"]["steps"][0]["etl_process_id"] = writer
    plan_json = graph().json()["plan_json"]
    folders = {p["name"]: p.get("run_folder_path") for p in plan_json["parameters"] if p.get("run_folder_path")}
    assert folders == {"na__output_uri": "na/outputs"}


def test_a_step_task_id_is_the_old_one_without_a_node():
    assert tapis.step_task_id({"step": 3, "transform_type": "x"}) == "step-3-x"
    assert tapis.step_task_id({"step": 3, "transform_type": "x", "node_key": "ab"}) == "nab__step-3-x"


# --- submitting ----------------------------------------------------------------

def submit(plan_id, **fields):
    return client.post("/workflows/submit", headers=AUTH, json={"plan_id": plan_id, **fields})


def refusal(response, status, code):
    assert response.status_code == status, response.text
    detail = response.json()["detail"]
    assert detail["code"] == code
    return detail


def test_submit_refuses_a_wrong_or_missing_digest(monkeypatch, pieces):
    _, body = planned(monkeypatch, pieces)
    refusal(submit(body["plan_id"], accepted_nodes=["b"]), 409, "GRAPH_DIGEST_MISMATCH")
    detail = refusal(submit(body["plan_id"], graph_digest="0" * 64, accepted_nodes=["b"]), 409, "GRAPH_DIGEST_MISMATCH")
    assert body["graph"]["digest"] not in str(detail)  # the right digest is not handed to someone who guessed


def test_submit_refuses_a_flow_that_changed_since_the_plan(monkeypatch, pieces):
    flows, body = planned(monkeypatch, pieces)
    flows["cfg-b"]["steps"][0]["settings"] = {"top_n": "99"}
    detail = refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["b"]),
                     409, "GRAPH_CHANGED_SINCE_PLAN")
    assert detail["nodes"] == ["b"]


def test_submit_refuses_accept_flow_settings_for_a_graph(monkeypatch, pieces):
    _, body = planned(monkeypatch, pieces)
    refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accept_flow_settings=True),
            422, "GRAPH_ACCEPTANCE_REQUIRED")


def test_submit_wants_each_node_with_chosen_settings_accepted(monkeypatch, pieces):
    _, body = planned(monkeypatch, pieces)
    digest = body["graph"]["digest"]
    detail = refusal(submit(body["plan_id"], graph_digest=digest), 409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert detail["nodes"] == {"b": {"defaults": {"nb__top_n": "25"}, "links": []}}
    refusal(submit(body["plan_id"], graph_digest=digest, accepted_nodes=["a"]), 409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    # a value the submitter sends needs no acceptance
    sent = submit(body["plan_id"], graph_digest=digest, args={"nb__top_n": "5"})
    assert sent.status_code != 409, sent.text


def test_a_graph_run_can_be_generated_with_the_right_digest(monkeypatch, pieces):
    _, body = planned(monkeypatch, pieces)
    response = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["b"], dry_run=True)
    assert response.status_code == 200, response.text
    definition = response.json()["tapis_workflow_definition"]
    assert [task["id"] for task in definition["tasks"]] == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    (event,) = [e for e in STORE.provenance if e.get("event_type") == "workflow_submit_requested"]
    assert event["payload_json"]["graph_digest"] == body["graph"]["digest"]
    assert event["payload_json"]["accepted_nodes"] == ["b"]


def test_a_node_may_not_send_a_graphs_argument_names_as_chain_arguments(monkeypatch, pieces):
    assert main_module._RESERVED_INPUT_ARGS.match("nab__top_n")
    assert main_module._RESERVED_INPUT_ARGS.match("in0_source")
    assert not main_module._RESERVED_INPUT_ARGS.match("top_n")


def test_a_fixed_argument_of_a_node_is_refused_at_submit(monkeypatch, pieces):
    _, body = planned(monkeypatch, pieces)
    detail = refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["b"],
                            args={"nb__source_uri_1": "tapis://elsewhere"}), 422, "FLOW_ARGUMENT_FIXED")
    assert detail["arguments"] == ["nb__source_uri_1"]


def test_a_submitted_graph_run_gets_node_folders_and_one_row_per_node(monkeypatch, pieces):
    flows = graph_flows(pieces, monkeypatch)
    body = {"name": "writer", "method": "tapis_function", "transform_type": "unit_convert",
            "contracts": [{"role": "input", "standard_variable_uri": V + "corpus"},
                          {"role": "output", "standard_variable_uri": V + "clean"}],
            "parameters_schema_json": {"properties": {"output_uri": {"type": "string"}}, "required": ["output_uri"]},
            "env_from_args": {"TAPIS_TOKEN": "tapis_token", "OUTPUT_URI": "output_uri"}}
    flows["cfg-a"]["steps"][0]["etl_process_id"] = client.post("/transform-specs", json=body).json()["id"]
    plan = graph().json()
    sent: dict = {}

    async def staging(token, run_id):
        return f"tapis://sys/root/dynamo-runs/{run_id}"

    def dispatch(pipeline, args, **kwargs):
        sent.update(args)
        return {"uuid": "tapis-run-1"}
    monkeypatch.setattr(main_module, "_resolve_flow_staging", staging)
    monkeypatch.setattr(main_module.tapis, "submit_tapis_workflow", dispatch)
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: "demo")
    response = submit(plan["plan_id"], graph_digest=plan["graph"]["digest"], accepted_nodes=["b"])
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    assert sent["na__output_uri"]["value"] == f"tapis://sys/root/dynamo-runs/{run_id}/na/outputs"
    assert sent["flow_staging_uri"]["value"] == f"tapis://sys/root/dynamo-runs/{run_id}"
    rows = {key: row for (rid, key), row in STORE.graph_run_node.items() if rid == run_id}
    assert {key: (row["status"], row["configuration_id"], row["node_kind"]) for key, row in rows.items()} == {
        "a": ("queued", "cfg-a", "flow"), "b": ("queued", "cfg-b", "flow")}
