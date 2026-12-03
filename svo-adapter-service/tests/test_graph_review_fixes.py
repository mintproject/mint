"""Fixes after the review of graph plans: acceptance of empty values, stored-source, secret and
app pieces in a graph, run-wide settings, who may submit, what changed since the plan."""
from __future__ import annotations

import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402

from app import graph_plan, tapis  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.store import STORE  # noqa: E402
from app.stored_source import approval_sha256  # noqa: E402
from test_flow_pause import CODE as STORED_CODE  # noqa: E402
from test_flow_routes import (  # noqa: E402
    AUTH, V, app_piece, bound, client, data_object, from_input, plan, register, stored_flow)
from test_graph_pipeline import planned, refusal, submit, tasks_of  # noqa: E402
from test_graph_plan import fresh, graph, graph_flows, node, pieces, two_nodes  # noqa: E402

__all__ = ["fresh", "pieces"]

EMPTY = ["", None, {"value": ""}, {"value": None}]


# --- 1. an empty value is not acceptance -----------------------------------------

@pytest.mark.parametrize("empty", EMPTY)
def test_an_empty_value_for_a_flows_default_still_needs_acceptance(pieces, monkeypatch, empty):
    stored_flow(pieces, monkeypatch)
    body = plan().json()
    refused = submit(body["plan_id"], args={"top_n": empty})
    assert refused.status_code == 422, refused.text
    detail = refused.json()["detail"]
    assert detail["code"] == "FLOW_SETTINGS_NOT_ACCEPTED" and "top_n" in detail["defaults"]
    # a real value replaces the default and needs none
    sent = submit(body["plan_id"], args={"top_n": "5", "title": "T"})
    assert sent.status_code != 422 or sent.json()["detail"]["code"] != "FLOW_SETTINGS_NOT_ACCEPTED"


@pytest.mark.parametrize("empty", EMPTY)
def test_an_empty_value_for_a_graph_nodes_default_still_needs_acceptance(pieces, monkeypatch, empty):
    _, body = planned(monkeypatch, pieces)
    detail = refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], args={"nb__top_n": empty}),
                     409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert list(detail["nodes"]) == ["b"] and "nb__top_n" in detail["nodes"]["b"]["defaults"]


# --- 2. pieces of other kinds in a graph node ------------------------------------

def approved_stored(name, inputs, outputs, settings_=()):
    piece = register(name, inputs, outputs, settings_=settings_, stored=True)
    row = STORE.transform_spec[piece]
    row.update(owner_username="bob", visibility="public")
    row["approved_source_sha256"] = approval_sha256(row)
    return piece


def test_a_stored_source_piece_with_a_setting_builds_in_a_graph(pieces, monkeypatch):
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-a"]["steps"][0].update(
        etl_process_id=approved_stored("stored", ["corpus"], ["clean"], ["top_n"]), settings={"top_n": "7"})
    response = graph()
    assert response.status_code == 200, response.text
    tasks, _ = tasks_of(response.json()["plan_json"])
    stored = next(task for task_id, task in tasks.items() if task_id.startswith("na__step-1-"))
    assert stored["input"]["TOP_N"]["value_from"] == {"args": "na__top_n"}


def test_a_stored_source_piece_in_a_graph_may_bind_only_its_own_nodes_declared_settings(pieces, monkeypatch):
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-a"]["steps"][0].update(
        etl_process_id=approved_stored("stored", ["corpus"], ["clean"], ["top_n"]), settings={"top_n": "7"})
    plan_json = graph().json()["plan_json"]
    step = next(step for step in plan_json["steps"] if step["node_key"] == "a")
    for wrong in ("nb__top_n", "na__other", "na__execution_id"):
        changed = {**plan_json, "steps": [
            {**item, "env_from_args": {**item["env_from_args"], "TOP_N": wrong}} if item is step else item
            for item in plan_json["steps"]]}
        with pytest.raises(ValueError, match="stored-source pieces may not bind"):
            tapis.generate_tapis_workflow({"id": "x", "plan_json": changed})


def test_a_piece_that_uses_a_secret_keeps_its_managed_argument_names_in_a_graph(pieces, monkeypatch):
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    monkeypatch.setattr(settings, "secrets_encryption_keys", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "step_secret_key", "step-secret-test-key-0123456789-abcdef")
    flows = graph_flows(pieces, monkeypatch)
    body = {"name": "scorer", "method": "tapis_function", "transform_type": "etl_process",
            "contracts": [{"role": "input", "standard_variable_uri": V + "clean"},
                          {"role": "input", "standard_variable_uri": V + "lexicon"},
                          {"role": "output", "standard_variable_uri": V + "counts"}],
            "env_from_args": {"TAPIS_TOKEN": "tapis_token"},
            "metadata": {"source": {"language": "python", "code": STORED_CODE, "entrypoint": "run"}},
            "secrets": [{"name": "scorer", "label": "Scorer", "env": {"SCORE_KEY": "api_key"}}],
            "sends_data_to": [{"service": "A service", "what": "Passages of your documents"}]}
    spec_id = client.post("/transform-specs", json=body).json()["id"]
    row = STORE.transform_spec[spec_id]
    row.update(owner_username="bob", visibility="public")
    row["approved_source_sha256"] = approval_sha256(row)
    flows["cfg-b"]["steps"][0].update(etl_process_id=spec_id, settings={})
    response = graph()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    step = next(step for step in plan_json["steps"] if step["node_key"] == "b")
    assert step["secrets"] and step["step"] == 2
    assert not any(str(value).startswith("nb__step_secret") or str(value).startswith("nb__svo_")
                   for value in step["env_from_args"].values())
    tasks, pipeline = tasks_of(plan_json)
    secret_task = tasks["nb__step-2-etl_process"]
    assert secret_task["input"]["SVO_RUN_ID"]["value_from"] == {"args": "svo_run_id"}
    assert secret_task["input"]["SVO_STEP_SECRET_TOKEN"]["value_from"] == {"args": "step_secret_token_2"}
    declared = {*(pipeline.get("params") or {}), *(pipeline.get("args") or {})}
    assert {"svo_run_id", "svo_adapter_url", "step_secret_token_2"} <= declared


def test_a_piece_that_runs_as_a_tapis_app_builds_in_a_graph_with_its_keeper_inputs(pieces, monkeypatch):
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())
    flows = graph_flows(pieces, monkeypatch)
    app = app_piece(contracts=[{"role": "input", "standard_variable_uri": V + "corpus"},
                               {"role": "output", "standard_variable_uri": V + "clean"}])
    flows["cfg-a"]["steps"][0].update(etl_process_id=app, settings={"top_n": "5"})
    response = graph()
    assert response.status_code == 200, response.text
    tasks, _ = tasks_of(response.json()["plan_json"])
    task = tasks["na__step-1-custom"]
    assert task["type"] == "function"
    assert task["input"]["TOP_N"]["value_from"] == {"args": "na__top_n"}
    assert task["input"]["TAPIS_TOKEN"]["value_from"] == {"args": "tapis_token"}
    assert {env: task["input"][env]["value_from"] for env in ("TOKEN_URL", "TOKEN_FETCH_TOKEN", "TOKEN_FETCH_EXPIRES")} == {
        "TOKEN_URL": {"args": "token_url"}, "TOKEN_FETCH_TOKEN": {"args": "token_fetch_token"},
        "TOKEN_FETCH_EXPIRES": {"args": "token_fetch_expires"}}


# --- 3. run-wide settings ------------------------------------------------------------

def shared_piece_flows(pieces, monkeypatch, a="2020-01-01", b="2020-01-01"):
    """Both flows' pieces take a run-wide setting, start_date, which each author gives a default."""
    flows = graph_flows(pieces, monkeypatch)
    for key, name, outputs, inputs, value in (
            ("cfg-a", "dated-a", ["clean"], ["corpus"], a), ("cfg-b", "dated-b", ["counts"], ["clean", "lexicon"], b)):
        flows[key]["steps"][0].update(
            etl_process_id=register(name, inputs, outputs, settings_=["start_date"]),
            settings={"start_date": value})
    return flows


def test_a_default_on_a_run_wide_name_is_listed_under_its_node_and_needs_that_nodes_acceptance(pieces, monkeypatch):
    shared_piece_flows(pieces, monkeypatch, a="2020-01-01", b="2020-01-01")
    nodes = [two_nodes()[0], two_nodes()[1]]
    response = graph(nodes=nodes)
    assert response.status_code == 200, response.text
    body = response.json()
    assert "start_date" in graph_plan.shared_arguments()
    by_key = {item["key"]: item for item in body["graph"]["nodes"]}
    assert by_key["a"]["settings"]["defaults"]["start_date"] == "2020-01-01"
    assert by_key["b"]["settings"]["defaults"]["start_date"] == "2020-01-01"
    digest = body["graph"]["digest"]
    # accepting only a leaves b to accept: the name is attributed to the nodes that recorded it
    detail = refusal(submit(body["plan_id"], graph_digest=digest, accepted_nodes=["a"]),
                     409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert "None" not in detail["nodes"] and "start_date" in detail["nodes"]["b"]["defaults"]
    assert "a" not in detail["nodes"]
    both = submit(body["plan_id"], graph_digest=digest, accepted_nodes=["a", "b"])
    assert both.status_code != 409, both.text


def test_a_run_wide_default_of_one_node_is_accepted_by_that_node_alone(pieces, monkeypatch):
    flows = shared_piece_flows(pieces, monkeypatch)
    flows["cfg-b"]["steps"][0]["settings"] = {}
    body = graph().json()
    by_key = {item["key"]: item for item in body["graph"]["nodes"]}
    assert "start_date" in by_key["a"]["settings"]["defaults"]
    assert "start_date" not in by_key["b"]["settings"]["defaults"]
    detail = refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["b"]),
                     409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert list(detail["nodes"]) == ["a"]


def test_two_nodes_giving_a_run_wide_name_different_defaults_are_refused(pieces, monkeypatch):
    shared_piece_flows(pieces, monkeypatch, a="2020-01-01", b="2021-06-30")
    response = graph()
    assert response.status_code == 422
    (problem,) = [p for p in response.json()["detail"]["problems"] if p["code"] == "GRAPH_SHARED_SETTING_CONFLICT"]
    assert problem["name"] == "start_date" and problem["nodes"] == ["a", "b"]


def test_the_shared_names_are_published_with_the_graph(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    body = graph().json()
    expected = sorted(graph_plan.shared_arguments())
    assert body["graph"]["shared_arguments"] == expected
    assert body["plan_json"]["graph"]["shared_arguments"] == expected
    assert "start_date" in expected and "nb__top_n" not in expected


def test_the_digest_follows_a_run_wide_default(pieces, monkeypatch):
    flows = shared_piece_flows(pieces, monkeypatch)
    first = graph(check_only=True).json()["graph"]["digest"]
    flows["cfg-a"]["steps"][0]["settings"] = {"start_date": "2019-05-05"}
    flows["cfg-b"]["steps"][0]["settings"] = {"start_date": "2019-05-05"}
    assert graph(check_only=True).json()["graph"]["digest"] != first


# --- 4. only the planner submits ------------------------------------------------------

def test_a_graph_plan_is_run_only_by_the_one_who_planned_it(pieces, monkeypatch):
    _, body = planned(monkeypatch, pieces)
    monkeypatch.setattr(main_module.tapis, "userinfo_username",
                        lambda token: {"tok-alice": "alice", "tok-bob": "bob"}.get(token))
    main_module._CALLER_CACHE.clear()
    mine = client.post("/plans/graph", headers={"Authorization": "Bearer tok-alice"}, json={
        "nodes": two_nodes(), "links": [{"from": {"node": "a", "output": 0}, "to": {"node": "b", "input": "in:clean"}}]})
    assert mine.status_code == 200, mine.text
    plan = mine.json()
    assert STORE.plan[plan["plan_id"]]["plan_json"]["planned_by"] == "alice"
    fields = {"plan_id": plan["plan_id"], "graph_digest": plan["graph"]["digest"], "accepted_nodes": ["b"],
              "dry_run": True}
    other = client.post("/workflows/submit", headers={"Authorization": "Bearer tok-bob"}, json=fields)
    refusal(other, 403, "GRAPH_PLAN_NOT_YOURS")
    own = client.post("/workflows/submit", headers={"Authorization": "Bearer tok-alice"}, json=fields)
    assert own.status_code == 200, own.text


# --- 5. the digest is not given away, and pieces are checked again ---------------------

def test_a_wrong_digest_is_refused_without_the_right_one(pieces, monkeypatch):
    _, body = planned(monkeypatch, pieces)
    response = submit(body["plan_id"], graph_digest="0" * 64, accepted_nodes=["b"])
    assert response.status_code == 409
    assert body["graph"]["digest"] not in response.text


@pytest.mark.parametrize("change", ["code", "approval", "version"])
def test_a_piece_that_changed_after_the_plan_refuses_the_submit(pieces, monkeypatch, change):
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-b"]["steps"][0].update(
        etl_process_id=approved_stored("stored-score", ["clean", "lexicon"], ["counts"], ["top_n"]))
    plan = graph()
    assert plan.status_code == 200, plan.text
    body = plan.json()
    row = STORE.transform_spec[flows["cfg-b"]["steps"][0]["etl_process_id"]]
    if change == "code":
        row["approved_source_sha256"] = "f" * 64
    elif change == "approval":
        row.pop("approved_source_sha256")
    else:
        row["version"] = "99"
    detail = refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["b"]),
                     409, "GRAPH_CHANGED_SINCE_PLAN")
    assert detail["nodes"] == ["b"]


def test_an_unchanged_piece_does_not_refuse_the_submit(pieces, monkeypatch):
    _, body = planned(monkeypatch, pieces)
    response = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["b"], dry_run=True)
    assert response.status_code == 200, response.text


# --- 8. the node's name ----------------------------------------------------------------

def test_a_node_carries_its_flows_name(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-a"]["name"] = "Clean the corpus"
    body = graph().json()
    names = {item["key"]: item.get("name") for item in body["graph"]["nodes"]}
    assert names == {"a": "Clean the corpus", "b": "score"}  # b has only its label
    flows["cfg-b"].pop("label")
    assert "name" not in {item["key"]: item for item in graph().json()["graph"]["nodes"]}["b"]
