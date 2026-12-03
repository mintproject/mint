"""A graph run as it is read from Tapis: node status from what the tasks reported first,
and a run whose bookkeeping Tapis lost is still closed."""
from __future__ import annotations

import asyncio
import os
import time

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402

from app import graph_run, poller  # noqa: E402
from app.store import STORE  # noqa: E402
from test_flow_routes import client  # noqa: E402
from test_graph_plan import fresh, graph, graph_flows, pieces  # noqa: E402

__all__ = ["fresh", "pieces"]

A, B = "na__step-1-unit_convert", "nb__step-2-unit_convert"


def reported(value="tapis://sys/out"):
    return f'working\n{{"svo_flow_outputs": {{"result": "{value}"}}}}\n'


def task(task_id, status, stdout=None, message=None):
    return {"task_id": task_id, "status": status, "stdout": stdout, "last_message": message}


@pytest.fixture
def plan_json(monkeypatch, pieces):
    graph_flows(pieces, monkeypatch)
    return graph().json()["plan_json"]


def statuses(shown):
    return {node["key"]: node["status"] for node in shown["nodes"]}


def test_a_plan_that_is_not_a_graph_has_no_graph_view():
    assert graph_run.view({"steps": [], "flow": {"outputs": []}}, {}) is None


def test_nodes_are_read_from_their_own_tasks(plan_json):
    assert statuses(graph_run.view(plan_json, {"tasks": []})) == {"a": "pending", "b": "pending"}
    shown = graph_run.view(plan_json, {"tasks": [task(A, "COMPLETED", reported()), task(B, "ACTIVE")]})
    assert statuses(shown) == {"a": "completed", "b": "running"}
    node_a, node_b = shown["nodes"]
    assert [s["task_id"] for s in node_a["steps"]] == [A] and [s["task_id"] for s in node_b["steps"]] == [B]
    assert node_a["outputs"][0]["location"] == "tapis://sys/out" and node_a["outputs"][0]["node"] == "a"
    assert node_b["outputs"][0]["value"] is None
    assert shown["digest"] == plan_json["graph"]["digest"] and shown["links"] == plan_json["graph"]["links"]


def test_a_node_that_reported_is_completed_though_tapis_says_active(plan_json):
    shown = graph_run.view(plan_json, {"tasks": [task(A, "COMPLETED", reported()), task(B, "ACTIVE", reported("tapis://sys/b"))]})
    assert statuses(shown) == {"a": "completed", "b": "completed"}
    assert shown["nodes"][1]["outputs"][0]["location"] == "tapis://sys/b"


def test_a_step_a_later_step_ran_past_is_completed(plan_json):
    # the first task is still recorded active, with no output; the one that reads it finished
    shown = graph_run.view(plan_json, {"tasks": [task(A, "ACTIVE"), task(B, "COMPLETED", reported())]})
    # b reads a's output through the link, so a's step ran past: completed, inferred (across nodes)
    assert statuses(shown) == {"a": "completed", "b": "completed"}
    assert shown["nodes"][0]["steps"][0]["inferred"] is True
    # within one node: a step another step of the node depends on
    plan = {**plan_json, "steps": [dict(plan_json["steps"][0]),
                                   {**plan_json["steps"][1], "node_key": "a", "node_step": 2, "depends_on": [1]}]}
    plan["graph"] = {**plan["graph"], "nodes": [plan["graph"]["nodes"][0]]}
    plan["flow"] = {**plan["flow"], "outputs": []}
    second_id = "na__step-2-unit_convert"
    shown = graph_run.view(plan, {"tasks": [task(A, "ACTIVE"), task(second_id, "COMPLETED", reported())]})
    first, second = shown["nodes"][0]["steps"]
    assert (first["status"], first.get("inferred"), second["status"]) == ("completed", True, "completed")
    assert statuses(shown) == {"a": "completed"}


def test_a_report_never_turns_a_failed_or_cancelled_task_into_success(plan_json):
    for tapis_status, expected in (("FAILED", "failed"), ("TERMINATED", "cancelled")):
        shown = graph_run.view(plan_json, {"tasks": [task(A, tapis_status, reported()), task(B, "PENDING")]})
        assert statuses(shown)["a"] == expected
        assert shown["nodes"][0]["steps"][0]["status"] == expected
    # but a report still overrides active, pending and a task Tapis has no record of
    for recorded in ("ACTIVE", "PENDING"):
        shown = graph_run.view(plan_json, {"tasks": [task(A, recorded, reported())]})
        assert statuses(shown)["a"] == "completed"
    assert statuses(graph_run.view(plan_json, {"tasks": []}))["a"] == "pending"


def test_a_failed_step_with_a_report_fails_its_node_and_the_run(plan_json):
    detail = {"tasks": [task(A, "FAILED", reported(), message="boom")]}
    shown = graph_run.view(plan_json, detail, run_finished=True)
    assert statuses(shown) == {"a": "failed", "b": "skipped"}
    adapter_status, _ = poller.graph_terminal(plan_json, "COMPLETED", detail)
    assert adapter_status == "failed"


@pytest.mark.parametrize("where", [
    "https://evil.example/x", "file:///etc/passwd", "javascript:alert(1)", "/local/path",
    "tapis://sys/a/../../b", "tapis://sys/with space"])
def test_only_a_tapis_location_is_taken_from_a_report(plan_json, where):
    shown = graph_run.view(plan_json, {"tasks": [task(A, "COMPLETED", reported(where))]})
    assert shown["nodes"][0]["outputs"][0]["location"] is None
    assert shown["nodes"][0]["outputs"][0]["value"] is None


def test_the_systems_a_location_may_be_on_can_be_limited(plan_json, monkeypatch):
    detail = {"tasks": [task(A, "COMPLETED", reported("tapis://other-sys/out"))]}
    assert graph_run.view(plan_json, detail)["nodes"][0]["outputs"][0]["location"] == "tapis://other-sys/out"
    monkeypatch.setattr(graph_run.settings, "graph_output_tapis_systems", "sys-a, sys-b")
    assert graph_run.view(plan_json, detail)["nodes"][0]["outputs"][0]["location"] is None
    ok = {"tasks": [task(A, "COMPLETED", reported("tapis://sys-b/out"))]}
    assert graph_run.view(plan_json, ok)["nodes"][0]["outputs"][0]["location"] == "tapis://sys-b/out"


def test_a_source_nodes_last_step_that_fed_a_completed_consumer_is_not_lost(plan_json):
    # a's task is still recorded active and never reported, b ran and reported: a is inferred completed
    detail = {"tasks": [task(A, "ACTIVE"), task(B, "COMPLETED", reported())]}
    shown = graph_run.view(plan_json, detail, run_finished=True)
    assert statuses(shown) == {"a": "completed", "b": "completed"}
    assert graph_run.failures(shown) == []


def test_when_the_run_is_over_an_active_task_that_never_reported_is_lost(plan_json):
    detail = {"tasks": [task(A, "COMPLETED", reported()), task(B, "ACTIVE")]}
    assert statuses(graph_run.view(plan_json, detail)) == {"a": "completed", "b": "running"}
    shown = graph_run.view(plan_json, detail, run_finished=True)
    assert statuses(shown) == {"a": "completed", "b": "failed"}
    assert shown["nodes"][1]["message"] == "task status lost"
    assert graph_run.failures(shown) == ["node b: task status lost"]
    kept = {"tasks": [task(A, "COMPLETED", reported()), task(B, "ACTIVE", reported())]}
    assert statuses(graph_run.view(plan_json, kept, run_finished=True)) == {"a": "completed", "b": "completed"}


def test_a_node_after_a_failed_node_is_skipped_once_the_run_is_over(plan_json):
    detail = {"tasks": [task(A, "FAILED", message="boom")]}
    assert statuses(graph_run.view(plan_json, detail)) == {"a": "failed", "b": "pending"}
    shown = graph_run.view(plan_json, detail, run_finished=True)
    assert statuses(shown) == {"a": "failed", "b": "skipped"}
    assert shown["nodes"][0]["message"] == "boom"
    assert graph_run.finished(shown) and not graph_run.finished(graph_run.view(plan_json, detail))


# --- the poller -------------------------------------------------------------------

@pytest.fixture
def running(plan_json, monkeypatch):
    plan_id = "plan-g"
    STORE.plan[plan_id] = {"id": plan_id, "status": "draft", "plan_json": plan_json}
    STORE.run["run-g"] = {"id": "run-g", "status": "running", "workflow_plan_id": plan_id,
                          "tapis_workflow_id": "pipe-g", "tapis_run_id": "uuid-g"}
    for key, flow_id in (("a", "cfg-a"), ("b", "cfg-b")):
        STORE.graph_run_node[("run-g", key)] = {"run_id": "run-g", "node_key": key, "node_kind": "flow",
                                                "configuration_id": flow_id, "status": "queued"}
    poller._FINISHED_SEEN.clear()
    monkeypatch.setattr(poller.settings, "graph_finish_grace_seconds", 300)
    return "run-g"


def tapis_says(monkeypatch, status, tasks):
    monkeypatch.setattr(poller.tapis_mod, "get_run_status", lambda *a, **k: status)
    monkeypatch.setattr(poller.tapis_mod, "get_run_detail", lambda *a, **k: {"status": status, "tasks": tasks})


def poll():
    return asyncio.run(poller.poll_once("token"))


def nodes(run_id="run-g"):
    return {key: row["status"] for (rid, key), row in STORE.graph_run_node.items() if rid == run_id}


def test_the_poller_fills_the_node_rows_on_each_pass(running, monkeypatch):
    tapis_says(monkeypatch, "ACTIVE", [task(A, "COMPLETED", reported()), task(B, "ACTIVE")])
    assert poll() == []
    assert nodes() == {"a": "completed", "b": "running"}
    row = STORE.graph_run_node[("run-g", "a")]
    assert row["outputs_json"][0]["location"] == "tapis://sys/out" and row["updated_at"]
    assert STORE.run["run-g"]["status"] == "running"


def test_a_run_whose_nodes_all_finished_is_closed_after_the_grace_period(running, monkeypatch):
    tapis_says(monkeypatch, "ACTIVE", [task(A, "COMPLETED", reported()), task(B, "ACTIVE", reported())])
    assert poll() == []  # first seen finished: the wait starts
    assert "run-g" in poller._FINISHED_SEEN and STORE.run["run-g"]["status"] == "running"
    poller._FINISHED_SEEN["run-g"] = time.monotonic() - 301
    closed = poll()
    assert [(u["run_id"], u["adapter_status"]) for u in closed] == [("run-g", "completed")]
    assert STORE.run["run-g"]["status"] == "completed" and "run-g" not in poller._FINISHED_SEEN
    event = [e for e in STORE.provenance if e.get("event_type") == "run_status_polled"][-1]
    assert event["payload_json"]["inferred"]


def test_the_wait_starts_again_when_a_node_is_not_finished(running, monkeypatch):
    tapis_says(monkeypatch, "ACTIVE", [task(A, "COMPLETED", reported()), task(B, "ACTIVE", reported())])
    poll()
    tapis_says(monkeypatch, "ACTIVE", [task(A, "COMPLETED", reported()), task(B, "ACTIVE")])
    poll()
    assert "run-g" not in poller._FINISHED_SEEN


def test_a_run_of_failed_nodes_is_closed_as_failed(running, monkeypatch):
    tapis_says(monkeypatch, "ACTIVE", [task(A, "COMPLETED", reported()), task(B, "FAILED", message="boom")])
    assert poll() == []
    poller._FINISHED_SEEN["run-g"] = time.monotonic() - 1000
    closed = poll()
    assert [(u["run_id"], u["adapter_status"]) for u in closed] == [("run-g", "failed")]
    assert "boom" in STORE.run["run-g"]["error_message"]
    assert nodes() == {"a": "completed", "b": "failed"}


def test_a_completed_run_with_a_task_still_active_is_not_left_running(running, monkeypatch):
    tapis_says(monkeypatch, "COMPLETED", [task(A, "COMPLETED", reported()), task(B, "ACTIVE")])
    closed = poll()
    assert [(u["run_id"], u["adapter_status"]) for u in closed] == [("run-g", "failed")]
    assert "task status lost" in STORE.run["run-g"]["error_message"]
    assert nodes() == {"a": "completed", "b": "failed"}


def test_a_completed_run_whose_active_task_reported_is_completed(running, monkeypatch):
    tapis_says(monkeypatch, "COMPLETED", [task(A, "COMPLETED", reported()), task(B, "ACTIVE", reported())])
    closed = poll()
    assert [(u["run_id"], u["adapter_status"]) for u in closed] == [("run-g", "completed")]
    assert nodes() == {"a": "completed", "b": "completed"}


def test_a_run_with_unreadable_task_detail_is_not_closed(running, monkeypatch):
    monkeypatch.setattr(poller.tapis_mod, "get_run_status", lambda *a, **k: "COMPLETED")
    monkeypatch.setattr(poller.tapis_mod, "get_run_detail", lambda *a, **k: {"tasks_error": "ApiException"})
    assert poll() == []
    assert STORE.run["run-g"]["status"] == "running"


def test_the_poll_route_returns_the_graph_beside_the_flow(running, monkeypatch):
    from app import main as main_module
    detail = {"status": "ACTIVE", "tasks": [task(A, "COMPLETED", reported()), task(B, "ACTIVE")]}
    monkeypatch.setattr(main_module.tapis, "get_run_detail", lambda *a, **k: detail)
    STORE.run["run-g"]["submitted_by"] = "alice"
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: "alice")
    main_module._CALLER_CACHE.clear()
    response = client.post("/runs/run-g/poll", headers={"Authorization": "Bearer tok"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert statuses(body["graph"]) == {"a": "completed", "b": "running"}
    assert [s["task_id"] for s in body["flow"]["steps"]] == [A, B]
    assert nodes() == {"a": "completed", "b": "running"}
    # the run is over for Tapis, one task is still recorded active and said nothing
    detail["status"] = "COMPLETED"
    body = client.post("/runs/run-g/poll", headers={"Authorization": "Bearer tok"}).json()
    assert body["status"] == "failed" and "task status lost" in body["error_message"]
    assert statuses(body["graph"]) == {"a": "completed", "b": "failed"}
