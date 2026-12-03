"""A graph run after a failure takes the nodes the earlier run completed (identity unchanged,
outputs still there) from it, and runs the rest."""
from __future__ import annotations

import asyncio
import copy
import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import httpx  # noqa: E402
import pytest  # noqa: E402

from app import graph_reuse, graph_run  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.store import STORE, InMemoryHasura  # noqa: E402
from test_flow_routes import client, register  # noqa: E402
from test_graph_pipeline import refusal, submit  # noqa: E402
from test_graph_plan import fresh, graph, graph_flows, pieces, two_nodes  # noqa: E402

__all__ = ["fresh", "pieces"]

THREAD = "thread-1"
NODES: list = []
OUT_A = "tapis://sys/runs/one/na/outputs"


@pytest.fixture
def world(monkeypatch, pieces):
    NODES.clear()
    """Flow A (with a setting) feeds flow B. ``prints`` are the fingerprints the inputs have,
    ``there`` the Tapis locations that exist, ``sent`` the pipelines handed to Tapis."""
    flows = graph_flows(pieces, monkeypatch)
    limited = register("ingest-limited", ["corpus"], ["clean"], settings_=["limit"])
    flows["cfg-a"]["steps"][0].update(etl_process_id=limited, settings={"limit": "5"})
    w = type("World", (), {})()
    w.flows, w.pieces, w.sent, w.counter = flows, pieces, [], [0]
    w.prints = {"tapis://sys/docs": "etag-1", "tapis://sys/lexicon.csv": "etag-2"}
    w.there = {OUT_A}
    # The same data objects every time (a node's identity does not include their ids, but this keeps plans comparable).
    NODES.extend(two_nodes())
    monkeypatch.setattr(graph_reuse, "fingerprint", lambda url, token: w.prints.get(url))
    monkeypatch.setattr(graph_reuse, "stat_location", lambda token, location: [{}] if location in w.there else None)

    async def staging(token, run_id):
        return f"tapis://sys/root/dynamo-runs/{run_id}"

    def dispatch(pipeline, args, **kwargs):
        w.sent.append((pipeline, args))
        w.counter[0] += 1
        return {"uuid": f"tapis-run-{w.counter[0]}"}
    monkeypatch.setattr(main_module, "_resolve_flow_staging", staging)
    monkeypatch.setattr(main_module.tapis, "submit_tapis_workflow", dispatch)
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: "demo")
    return w


def run_graph(**fields):
    """Plan and submit the two-node graph; returns the response of the submit and the plan body."""
    plan = graph(nodes=fields.pop("nodes", NODES), thread_id=THREAD)
    assert plan.status_code == 200, plan.text
    body = plan.json()
    sent = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"], **fields)
    return sent, body


def end_run(run_id, status="failed", **nodes):
    STORE.run[run_id].update(status=status, completed_at="2026-12-03T10:00:00+00:00")
    for key, (node_status, outputs) in nodes.items():
        STORE.graph_run_node[(run_id, key)].update(status=node_status, outputs_json=outputs)


def a_outputs(location=OUT_A):
    return [{"step": 1, "output": 1, "node": "a", "value": location, "location": location}]


@pytest.fixture
def after_failure(world):
    """A first run that completed node a and failed node b."""
    sent, body = run_graph()
    assert sent.status_code == 200, sent.text
    run_id = sent.json()["run_id"]
    end_run(run_id, "failed", a=("completed", a_outputs()), b=("failed", []))
    world.first, world.first_plan = run_id, body
    world.sent.clear()
    return world


def task_ids(world, index=-1):
    return [task["id"] for task in world.sent[index][0]["tasks"]]


# --- the run is recorded with its identities --------------------------------------

def test_a_submit_writes_each_nodes_identity_and_a_client_cannot_supply_one(world):
    sent, body = run_graph(node_identities={"a": "0" * 64}, identity_hash="1" * 64)
    assert sent.status_code == 200, sent.text
    run_id = sent.json()["run_id"]
    rows = {key: row for (rid, key), row in STORE.graph_run_node.items() if rid == run_id}
    identities = {key: row["identity_hash"] for key, row in rows.items()}
    assert all(len(value) == 64 and set(value) != {"0"} for value in identities.values()) and "0" * 64 not in identities.values()
    assert identities["a"] != identities["b"]
    (event,) = [e for e in STORE.provenance if e.get("event_type") == "workflow_submit_requested"]
    assert event["payload_json"]["node_identities"] == identities
    # the field the client sent is not a field of the request
    assert "1" * 64 not in str(STORE.provenance) and "node_identities" not in main_module.SubmitWorkflowIn.model_fields


# --- reuse ----------------------------------------------------------------------------

def test_a_node_the_earlier_run_completed_is_reused_and_the_rest_runs(after_failure):
    w = after_failure
    sent, body = run_graph()
    assert sent.status_code == 200, sent.text
    assert task_ids(w) == ["nb__step-2-unit_convert"]
    pipeline, args = w.sent[-1]
    consumer = pipeline["tasks"][0]
    assert consumer["input"]["SOURCE_1"]["value_from"] == {"args": "na__reused_1"}
    assert "depends_on" not in consumer and "UPSTREAM_0" not in consumer["input"]
    assert pipeline["params"]["na__reused_1"]["default"] == OUT_A
    assert pipeline["params"]["na__reused_1"]["managed_source"] == "reused_output"
    assert not any(name.startswith("na__") and name != "na__reused_1" for name in pipeline["params"])
    assert args["na__reused_1"]["value"] == OUT_A
    run_id = sent.json()["run_id"]
    row = STORE.graph_run_node[(run_id, "a")]
    assert (row["status"], row["reused_from_run_id"], row["reused_from_node_key"]) == ("reused", w.first, "a")
    assert row["outputs_json"] == a_outputs() and row["identity_hash"] == STORE.graph_run_node[(w.first, "a")]["identity_hash"]
    assert STORE.graph_run_node[(run_id, "b")]["status"] == "queued"
    (event,) = [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"]
    assert event["workflow_run_id"] == run_id
    assert event["payload_json"]["reason"] == "identity match" and event["payload_json"]["reused_from_run_id"] == w.first
    assert event["payload_json"]["age_seconds"] > 0


def test_the_poll_view_shows_the_reused_node_with_where_it_came_from(after_failure):
    sent, body = run_graph()
    run_id = sent.json()["run_id"]
    plan_json = STORE.plan[body["plan_id"]]["plan_json"]
    reused = asyncio.run(graph_reuse.load_reused(InMemoryHasura(), run_id))
    detail = {"tasks": [{"task_id": "nb__step-2-unit_convert", "status": "ACTIVE", "stdout": None}]}
    shown = graph_run.view(plan_json, detail, reused=reused)
    node_a, node_b = shown["nodes"]
    assert node_a["status"] == "reused" and node_a["steps"] == [] and node_b["status"] == "running"
    assert {name: node_a["reused_from"][name] for name in ("run_id", "node_key", "completed_at", "reason")} == {
        "run_id": after_failure.first, "node_key": "a", "completed_at": "2026-12-03T10:00:00+00:00",
        "reason": "identical"}
    assert node_a["reused_from"]["age_seconds"] > 0
    assert node_a["outputs"][0]["location"] == OUT_A and node_a["outputs"][0]["node"] == "a"
    done = {"tasks": [{"task_id": "nb__step-2-unit_convert", "status": "COMPLETED",
                       "stdout": '{"status": "ok", "svo_flow_outputs": {"result": "tapis://sys/b"}}'}]}
    assert graph_run.finished(graph_run.view(plan_json, done, run_finished=True, reused=reused))


def changed_setting(w):
    return {"args": {"na__limit": "9"}}


def changed_etag(w):
    w.prints["tapis://sys/docs"] = "etag-changed"


def changed_piece(w):
    STORE.transform_spec[w.flows["cfg-a"]["steps"][0]["etl_process_id"]]["version"] = "2.0.0"


def changed_flow_row(w):
    w.flows["cfg-a"]["settings"] = {}


def weak_etag(w):
    w.prints["tapis://sys/docs"] = None  # what catalog_fingerprint answers for a weak or missing ETag


def unknown_tapis_fingerprint(w):
    w.prints["tapis://sys/docs"] = None


def other_users_run(w):
    STORE.plan[w.first_plan["plan_id"]]["plan_json"]["planned_by"] = "mallory"


def missing_output(w):
    w.there.clear()


def forced(w):
    return {"force_fresh": ["a"]}


@pytest.mark.parametrize("change", [
    changed_setting, changed_etag, changed_piece, changed_flow_row, weak_etag, unknown_tapis_fingerprint,
    other_users_run, missing_output, forced])
def test_each_change_forces_the_node_to_run(after_failure, change):
    w = after_failure
    fields = change(w) or {}
    sent, _ = run_graph(**fields)
    assert sent.status_code == 200, sent.text
    assert task_ids(w) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    assert STORE.graph_run_node[(sent.json()["run_id"], "a")]["status"] == "queued"
    assert not [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"]


def test_an_incomplete_identity_is_never_reused_but_a_complete_one_still_is(world):
    plan_json = graph(nodes=NODES).json()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    complete = graph_reuse.node_identities(plan_json, resolved, "tok", lambda url, token: "fp")
    assert not any(value.startswith("incomplete:") for value in complete.values())
    unknown = graph_reuse.node_identities(plan_json, resolved, "tok", lambda url, token: None)
    # a node with an input nobody can vouch for, and the node linked from it, both
    assert unknown["a"].startswith("incomplete:") and unknown["b"].startswith("incomplete:")
    secret = copy.deepcopy(plan_json)
    secret["steps"][0]["secrets"] = {"scorer": {"env": {"KEY": "api_key"}}}
    marked = graph_reuse.node_identities(secret, resolved, "tok", lambda url, token: "fp")
    assert marked["a"].startswith("incomplete:") and marked["b"].startswith("incomplete:")


def test_a_node_downstream_of_a_node_that_runs_is_never_reused(after_failure):
    w = after_failure
    # an earlier completed b with b's current identity exists, but a is forced to run
    run = STORE.run[w.first]
    STORE.graph_run_node[(w.first, "b")].update(status="completed", outputs_json=[
        {"step": 2, "output": 1, "node": "b", "value": "tapis://sys/b", "location": "tapis://sys/b"}])
    w.there.add("tapis://sys/b")
    sent, _ = run_graph(force_fresh=["a"])
    assert sent.status_code == 200, sent.text
    assert task_ids(w) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    assert run["status"] == "failed"


def test_every_node_reused_is_refused(after_failure):
    w = after_failure
    STORE.graph_run_node[(w.first, "b")].update(status="completed", outputs_json=[
        {"step": 2, "output": 1, "node": "b", "value": "tapis://sys/b", "location": "tapis://sys/b"}])
    w.there.add("tapis://sys/b")
    sent, _ = run_graph()
    detail = refusal(sent, 409, "GRAPH_NOTHING_TO_RUN")
    assert set(detail["reused_from"]) == {"a", "b"} and not w.sent
    # naming a node runs it again
    again, _ = run_graph(force_fresh=["b"])
    assert again.status_code == 200 and task_ids(w) == ["nb__step-2-unit_convert"]


def test_a_client_cannot_set_the_argument_a_reused_output_enters_under(after_failure):
    sent, _ = run_graph(args={"na__reused_1": "tapis://sys/elsewhere"})
    detail = refusal(sent, 422, "FLOW_ARGUMENT_FIXED")
    assert detail["arguments"] == ["na__reused_1"] and not after_failure.sent


def test_force_fresh_must_name_nodes_of_the_graph(after_failure):
    sent, _ = run_graph(force_fresh=["zz"])
    assert refusal(sent, 422, "GRAPH_FORCE_FRESH_UNKNOWN")["nodes"] == ["zz"]


def test_a_graph_with_no_thread_is_never_reused(world):
    plan = graph(nodes=NODES).json()
    first = submit(plan["plan_id"], graph_digest=plan["graph"]["digest"], accepted_nodes=["a", "b"])
    end_run(first.json()["run_id"], "failed", a=("completed", a_outputs()))
    world.sent.clear()
    plan = graph(nodes=NODES).json()
    assert submit(plan["plan_id"], graph_digest=plan["graph"]["digest"], accepted_nodes=["a", "b"]).status_code == 200
    assert len(task_ids(world)) == 2


def test_reuse_can_be_turned_off(after_failure, monkeypatch):
    monkeypatch.setattr(settings, "graph_reuse_enabled", False)
    sent, _ = run_graph()
    assert sent.status_code == 200 and len(task_ids(after_failure)) == 2
    assert "identity_hash" not in STORE.graph_run_node[(sent.json()["run_id"], "a")]


def identities_of(nodes, mutate=None):
    plan_json = graph(nodes=nodes).json()["plan_json"]
    if mutate:
        mutate(plan_json)
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    return graph_reuse.node_identities(plan_json, resolved, "tok", lambda url, token: "fp")


def test_the_data_object_id_is_not_part_of_an_identity(world):
    first, second = identities_of(two_nodes()), identities_of(two_nodes())
    ids = lambda nodes: [item for n in nodes for item in n["inputs"].values()]  # noqa: E731
    assert ids(two_nodes()) != ids(two_nodes())  # every plan registers new data objects
    assert first == second and not any(value.startswith("incomplete:") for value in first.values())


def test_an_output_whose_value_is_not_its_location_is_not_reused(after_failure):
    summary = '{"output_uri": "%s", "rows": 3}' % OUT_A
    STORE.graph_run_node[(after_failure.first, "a")]["outputs_json"] = [{**a_outputs()[0], "value": summary}]
    sent, _ = run_graph()
    assert sent.status_code == 200, sent.text
    assert task_ids(after_failure) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    assert not [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"]


def test_an_unpinned_app_step_makes_the_identity_incomplete(world):
    def unpinned(plan_json):
        plan_json["steps"][0].update(tapis_app_id="some-app")
        plan_json["steps"][0].pop("app_version", None)

    def pinned(plan_json):
        unpinned(plan_json)
        plan_json["steps"][0]["app_version"] = "1.2.0"
    assert identities_of(two_nodes(), unpinned)["a"].startswith("incomplete:")
    assert not identities_of(two_nodes(), pinned)["a"].startswith("incomplete:")


def test_a_changed_stored_source_changes_the_identity(world):
    def source(text):
        return lambda plan_json: plan_json["steps"][0].update(python_source=text)
    one, again, other = (identities_of(two_nodes(), source(text)) for text in ("a = 1\n", "a = 1\n", "a = 2\n"))
    assert one == again and one["a"] != other["a"] and one["b"] != other["b"]


def test_a_failure_deciding_reuse_runs_every_node_instead_of_failing_the_submit(after_failure, monkeypatch, caplog):
    async def broken(*args, **kwargs):
        raise RuntimeError("hasura is down")
    monkeypatch.setattr(graph_reuse, "decide", broken)
    with caplog.at_level("WARNING"):
        sent, _ = run_graph()
    assert sent.status_code == 200, sent.text
    assert task_ids(after_failure) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    assert "graph reuse could not be decided" in caplog.text
    assert STORE.graph_run_node[(sent.json()["run_id"], "a")]["status"] == "queued"


def test_the_candidate_query_sends_one_contains_variable(after_failure, monkeypatch):
    seen = []
    real = InMemoryHasura.execute

    async def spy(self, query, variables=None):
        if "GraphReuseCandidates" in query:
            seen.append((query, variables))
        return await real(self, query, variables)
    monkeypatch.setattr(InMemoryHasura, "execute", spy)
    run_graph()
    query, variables = seen[0]
    assert "$contains: jsonb!" in query and "_contains: $contains" in query and "$caller" not in query
    assert variables["contains"] == {"planned_by": "demo", "graph": {"thread_id": THREAD}}


# --- the readers ------------------------------------------------------------------------

class Answer:
    def __init__(self, status_code=200, headers=None, body=None):
        self.status_code, self.headers, self._body = status_code, headers or {}, body or {}

    def json(self):
        return self._body


CKAN_URL = "https://ckan.example/dataset/pkg/resource/0f0f0f0f-aaaa-bbbb-cccc-123456789012/download/a.csv"


@pytest.fixture
def catalog(monkeypatch):
    monkeypatch.setattr(settings, "flow_collection_catalog_host", "ckan.example")


def test_a_catalog_resource_is_fingerprinted_by_its_metadata(catalog, monkeypatch):
    meta = {"id": "0f0f0f0f-aaaa-bbbb-cccc-123456789012", "last_modified": "2026-01-01", "size": 5, "hash": "h"}
    monkeypatch.setattr(httpx, "get", lambda *a, **k: Answer(body={"result": meta}))
    first = graph_reuse.catalog_fingerprint(CKAN_URL, "tok")
    meta["size"] = 6
    assert first and graph_reuse.catalog_fingerprint(CKAN_URL, "tok") != first


@pytest.mark.parametrize("headers,expected", [
    ({"ETag": '"abc"'}, 'etag:"abc"'), ({"ETag": 'W/"abc"'}, None), ({}, None)])
def test_without_metadata_only_a_strong_etag_counts(catalog, monkeypatch, headers, expected):
    monkeypatch.setattr(httpx, "get", lambda *a, **k: Answer(body={"result": {"id": "x"}}))
    monkeypatch.setattr(httpx, "head", lambda *a, **k: Answer(headers=headers))
    assert graph_reuse.catalog_fingerprint(CKAN_URL, "tok") == expected


def test_only_the_catalog_host_is_read(catalog, monkeypatch):
    def never(*a, **k):
        raise AssertionError("no request may be made")
    monkeypatch.setattr(httpx, "get", never)
    monkeypatch.setattr(httpx, "head", never)
    assert graph_reuse.catalog_fingerprint("https://elsewhere.example/dataset/p/resource/abcdefgh/a.csv", "tok") is None
    assert graph_reuse.fingerprint("/local/path", "tok") is None


def test_a_tapis_file_is_fingerprinted_by_path_size_and_time_and_a_folder_is_not(monkeypatch):
    listing = [{"path": "docs/a.csv", "type": "file", "size": 5, "lastModified": "t1"}]
    monkeypatch.setattr(graph_reuse, "stat_location", lambda token, location: listing)
    assert graph_reuse.tapis_fingerprint("tapis://sys/docs/a.csv", "tok") == "tapis:sys/docs/a.csv:5:t1"
    listing[0]["size"] = 6
    assert graph_reuse.tapis_fingerprint("tapis://sys/docs/a.csv", "tok") == "tapis:sys/docs/a.csv:6:t1"
    monkeypatch.setattr(graph_reuse, "stat_location", lambda token, location: [{"path": "docs/a.csv/x", "type": "file"}])
    assert graph_reuse.tapis_fingerprint("tapis://sys/docs/a.csv", "tok") is None
    monkeypatch.setattr(graph_reuse, "stat_location", lambda token, location: None)
    assert graph_reuse.tapis_fingerprint("tapis://sys/docs/a.csv", "tok") is None


@pytest.mark.parametrize("url", ["https://ckan.example:notaport/dataset/p/resource/abcdefgh/a.csv",
                                 "https://[bad/dataset/p/resource/abcdefgh/a.csv", "tapis://[bad/x"])
def test_a_malformed_uri_has_an_unknown_fingerprint(catalog, url):
    assert graph_reuse.fingerprint(url, "tok") is None
    assert graph_reuse.catalog_fingerprint(url, "tok") is None


def test_an_invalid_url_error_from_the_http_client_is_an_unknown_fingerprint(catalog, monkeypatch):
    def invalid(*a, **k):
        raise httpx.InvalidURL("bad")
    monkeypatch.setattr(httpx, "get", invalid)
    assert graph_reuse.catalog_fingerprint(CKAN_URL, "tok") is None


def test_the_tapis_token_is_never_sent_across_a_redirect(monkeypatch):
    import requests
    seen = {}

    def get(url, **kwargs):
        seen.update(kwargs)
        return Answer(body={"result": []})
    monkeypatch.setattr(requests, "get", get)
    assert graph_reuse.stat_location("tok", "tapis://sys/docs/a.csv") == []
    assert seen["allow_redirects"] is False and seen["headers"]["X-Tapis-Token"] == "tok"
