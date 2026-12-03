"""Phase 2b-1: an edited copy stands in for one output of a node in a graph, and a link may end at a
setting of a node. Planning (every code), compiling (a gather per edit, the address only as a managed
argument), submitting, the edit task's own checks, identity and reuse, and the run view."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import sys
import types
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import httpx  # noqa: E402
import pytest  # noqa: E402

from app import graph_plan, graph_reuse, graph_run, tapis  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.gather_piece import gather_code  # noqa: E402
from app.store import STORE, InMemoryHasura  # noqa: E402
from test_flow_routes import AUTH, V, client, data_object, register  # noqa: E402
from test_gather import INPUTS, Network, Reply, install, last_line, spec as gather_spec, uploads  # noqa: E402
from test_graph_model_node import CONFIG, MODEL_LINK, graph_nodes, model_node, model_spec  # noqa: E402
from test_graph_pipeline import refusal, submit  # noqa: E402
from test_graph_plan import (  # noqa: E402
    LINK, codes, fresh, graph, graph_flows, node, pieces, problems_of, two_nodes)
from test_graph_reuse import (  # noqa: E402
    OUT_A, THREAD, a_outputs, end_run, task_ids, world)

__all__ = ["fresh", "pieces", "world", "model_spec"]

CATALOG = "ckan.example.org"
URL = f"https://{CATALOG}/dataset/ds-1/resource/res-1/download/draft.json"
OTHER_URL = f"https://{CATALOG}/dataset/ds-1/resource/res-2/download/draft2.json"
GOOD = b'{"groups": []}'
HASH = hashlib.sha256(GOOD).hexdigest()
OUT_B = "tapis://sys/runs/two/nb/outputs"
GOLDEN = Path(__file__).parent / "golden" / "graph_pipeline_with_edit.json"
UNREADABLE = {"status": "unreadable", "fingerprint": None, "sha256": None}
# The nodes of the current test: the same data objects each time, so plans of one test are comparable.
NODES: list = []
THREE: list = []


def readable(fingerprint="fp-1", sha256=HASH):
    return {"status": "readable", "fingerprint": fingerprint, "sha256": sha256}


def edit(**over):
    return {"node": "a", "output": 0, "output_id": "draft", "url": URL, "dataset_id": "ds-1",
            "resource_id": "res-1", "recorded_by": "demo", "recorded_at": "2026-12-03T10:00:00Z", **over}


@pytest.fixture
def ew(world, monkeypatch):
    """The two-node world of the reuse tests, with node a's output an editable draft: its flow declares the
    output as ``draft`` with a json check, and the catalog knows one file."""
    monkeypatch.setattr(settings, "flow_collection_catalog_host", CATALOG)
    world.flows["cfg-a"]["outputs"] = [
        {"step": 1, "output": 1, "id": "draft", "editable": {"file": "draft.json", "check": "json"}}]
    world.edits = {URL: readable(), OTHER_URL: readable("fp-other", None)}
    monkeypatch.setattr(graph_reuse, "edit_fingerprint", lambda url, token: world.edits.get(url, UNREADABLE))
    world.there.add(OUT_B)
    NODES[:] = two_nodes()
    return world


def plan_with(edits=None, nodes=None, links=None, **over):
    return graph(nodes=NODES if nodes is None else nodes, links=links,
                 thread_id=THREAD, edits=[edit()] if edits is None else edits, **over)


def planned(edits=None, **over):
    response = plan_with(edits, **over)
    assert response.status_code == 200, response.text
    return response.json()


def run_edited(edits=None, nodes=None, **fields):
    """Plan with ``edits`` (none when ``[]``) and submit; returns the submit response and the plan body."""
    body = planned(edits, nodes=nodes)
    sent = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b", "c"], **fields)
    return sent, body


def b_outputs(location=OUT_B):
    return [{"step": 2, "output": 1, "node": "b", "value": location, "location": location}]


def pipeline_of(plan_json):
    return tapis.generate_tapis_workflow({"id": "plan-g", "plan_json": plan_json})


# =========================================================================================
# planning: what an edit is and what the plan says of it
# =========================================================================================

def test_an_edit_is_one_gather_task_whose_address_is_only_a_managed_argument(ew):
    body = planned()
    plan_json = body["plan_json"]
    # what the plan says of the edit
    (shown,) = body["graph"]["edits"]
    assert {key: shown[key] for key in ("node", "output", "output_id", "url", "dataset_id", "resource_id",
                                        "recorded_by", "recorded_at", "check", "fingerprint_known")} == {
        "node": "a", "output": 0, "output_id": "draft", "url": URL, "dataset_id": "ds-1", "resource_id": "res-1",
        "recorded_by": "demo", "recorded_at": "2026-12-03T10:00:00Z", "check": "json", "fingerprint_known": True}
    assert "stale" not in shown and "original" not in shown
    assert body["graph"]["unaccepted"] == {"edits": []}
    # one collection per edit, named for the source node, read through the gather tasks as they are
    (collection,) = [c for c in plan_json["flow"]["collections"] if c["input"] == "edit"]
    assert {key: collection[key] for key in ("input", "gather", "node", "single", "max_bytes", "check", "url_arg",
                                              "expected_sha256")} == {
        "input": "edit", "gather": "na__edit-0", "node": "a", "single": True, "max_bytes": settings.flow_edit_max_bytes,
        "check": "json", "url_arg": "na__edit_0_url", "expected_sha256": HASH}
    # only the link from the edited output is rewired, and b no longer waits for a
    consumer = plan_json["steps"][1]
    assert consumer["wires"][0] == {"to": {"input": 1}, "from": {"gather": "na__edit-0", "gather_output": "result"}}
    assert consumer["wires"][1]["from"] == {"arg": "nb__source_uri_1"} and consumer["depends_on"] == []
    # the address is a managed argument, with no value in the plan
    (parameter,) = [p for p in plan_json["parameters"] if p["name"] == "na__edit_0_url"]
    assert parameter["managed"] is True and parameter["managed_source"] == "edit" and "default" not in parameter
    assert parameter["required"] is False
    assert URL not in json.dumps({key: value for key, value in plan_json.items() if key != "graph"})
    # and the pipeline: the gather runs ahead of its reader, which reads its result
    pipeline = pipeline_of(plan_json)
    tasks = {task["id"]: task for task in pipeline["tasks"]}
    assert set(tasks) == {"na__edit-0", "na__step-1-unit_convert", "nb__step-2-unit_convert"}
    reader = tasks["nb__step-2-unit_convert"]
    assert reader["input"]["SOURCE_1"]["value_from"] == {"task_output": {"task_id": "na__edit-0", "output_id": "result"}}
    assert {"id": "na__edit-0"} in reader["depends_on"] and {"id": "na__step-1-unit_convert"} not in reader["depends_on"]
    gather = tasks["na__edit-0"]
    assert gather["input"]["EDIT_URL"]["value_from"] == {"args": "na__edit_0_url"}
    assert set(gather["output"]) == {"result", "outcome"}
    assert "default" not in pipeline["params"]["na__edit_0_url"]
    assert URL not in json.dumps(pipeline) and "res-1" not in json.dumps(pipeline)
    code_spec = json.loads(ast_literal(gather["code"]))
    assert code_spec["single"] is True and code_spec["url_input"] and code_spec["expected_sha256"] == HASH
    assert code_spec["graph_edit"] is True and code_spec["outcome"] is True and code_spec["check"] == "json"
    assert code_spec["resources"] == []
    # the source still runs as it did
    assert plan_json["steps"][0]["node_key"] == "a"


def ast_literal(code):
    """The spec a gather task's code carries, as the JSON text it was embedded as."""
    import ast
    line = next(line for line in code.splitlines() if line.startswith("_SPEC = json.loads("))
    return ast.literal_eval(line[len("_SPEC = json.loads("):-1])


def test_the_pipeline_of_a_plan_with_an_edit_is_what_it_was_made_as(ew):
    """Golden. Set SVO_REGENERATE_GOLDEN=1 to rewrite it."""
    body = planned()
    plan_json = body["plan_json"]
    pipeline = pipeline_of(plan_json)
    for task in pipeline["tasks"]:
        if "code" in task and "_SPEC = json.loads(" in task["code"]:
            task["code"] = {"spec": json.loads(ast_literal(task["code"]))}
    names = {value: f"<piece-{key}>" for key, value in ew.pieces.items()}
    names[ew.flows["cfg-a"]["steps"][0]["etl_process_id"]] = "<piece-ingest-limited>"
    names.update({STORE_ID: f"<data-{n}>" for n, STORE_ID in enumerate(
        item["data_object_id"] for node_record in plan_json["graph"]["nodes"]
        for item in node_record["inputs"] if "data_object_id" in item)})
    text = json.dumps({"plan_json": {key: value for key, value in plan_json.items()
                                     if key not in ("secrets", "secrets_ready", "sends_data_to")},
                       "pipeline": pipeline}, indent=1, sort_keys=True)
    for real, name in names.items():
        text = text.replace(real, name)
    text = re.sub(r"\b[0-9a-f]{64}\b", "<sha256>", text) + "\n"
    if os.environ.get("SVO_REGENERATE_GOLDEN"):
        GOLDEN.write_text(text)
    assert text == GOLDEN.read_text()
    # the address is in the plan's record of the edit, and nowhere in the pipeline that gets registered
    assert URL in json.dumps(plan_json["graph"]["edits"]) and URL not in json.dumps(pipeline)


def test_a_plan_without_edits_is_what_it_was(ew):
    body = planned(edits=[])
    assert "edits" not in body["graph"] and "unaccepted" not in body["graph"]
    assert not [c for c in body["plan_json"]["flow"]["collections"] if c.get("input") == "edit"]
    assert not [p for p in body["plan_json"]["parameters"] if p.get("managed_source") == "edit"]


def test_an_edit_by_someone_else_or_by_nobody_is_listed_for_acceptance_and_nothing_more(ew):
    other = planned([edit(recorded_by="mallory")])
    assert other["graph"]["unaccepted"] == {"edits": [{"node": "a", "output": 0, "recorded_by": "mallory"}]}
    anonymous = planned([edit(recorded_by=None)])
    assert anonymous["graph"]["unaccepted"]["edits"] == [{"node": "a", "output": 0, "recorded_by": None}]
    # the same plan whoever recorded it: only what is shown differs
    mine = planned([edit()])
    assert other["graph"]["digest"] == mine["graph"]["digest"] == anonymous["graph"]["digest"]
    assert other["plan_json"]["steps"] == mine["plan_json"]["steps"]
    assert other["plan_json"]["flow"]["collections"] == mine["plan_json"]["flow"]["collections"]
    # the submitter accepts it by node (the node whose output is replaced)
    digest = other["graph"]["digest"]
    detail = refusal(submit(other["plan_id"], graph_digest=digest, accepted_nodes=["b"]), 409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert detail["nodes"]["a"]["edits"] == [{"node": "a", "output": 0, "recorded_by": "mallory"}]
    assert "b" not in detail["nodes"]  # b's own settings were accepted
    accepted = submit(other["plan_id"], graph_digest=digest, accepted_nodes=["a", "b"], dry_run=False)
    assert accepted.status_code != 409, accepted.text


# --- every plan code ---------------------------------------------------------------------

def found(response):
    return [(p["code"], p.get("edit")) for p in problems_of(response)]


def test_an_edit_of_an_output_that_is_not_there_is_refused(ew):
    assert found(plan_with([edit(output=7)])) == [("GRAPH_EDIT_UNKNOWN_OUTPUT", 0)]
    assert found(plan_with([edit(node="zz")])) == [("GRAPH_EDIT_UNKNOWN_OUTPUT", 0)]
    # a value output is not a file
    ew.flows["cfg-a"]["outputs"].append({"step": 1, "value": "rows"})
    assert found(plan_with([edit(output=1, output_id="1:None")])) == [("GRAPH_EDIT_UNKNOWN_OUTPUT", 0)]


def test_an_output_no_node_reads_cannot_be_edited(ew):
    refused = plan_with([edit()], links=[], nodes=[NODES[0], node("b", "cfg-b", inputs={
        "in:clean": data_object("clean", "tapis://sys/c"), "in:lexicon": data_object("lexicon", "tapis://sys/l")})])
    (problem,) = problems_of(refused)
    assert problem["code"] == "GRAPH_EDIT_UNREAD" and problem["node"] == "a"
    assert problem["message"] == "no node reads this output; to review an output inside a flow, split the flow at that step"


def test_two_edits_of_one_output_are_refused(ew):
    assert found(plan_with([edit(), edit(url=OTHER_URL, resource_id="res-2")])) == [("GRAPH_EDIT_DUPLICATE", 1)]


def test_too_many_edits_are_refused(ew, monkeypatch):
    monkeypatch.setattr(settings, "graph_max_edits", 1)
    flows = ew.flows
    flows["cfg-a"]["outputs"].append({"step": 1, "output": 1, "id": "second"})
    links = [LINK, {"from": {"node": "a", "output": 1}, "to": {"node": "c", "input": "in:clean"}}]
    flows["cfg-c"] = {**flows["cfg-b"], "configuration_id": "cfg-c"}
    nodes = [*NODES, node("c", "cfg-c", inputs={"in:lexicon": data_object("lexicon", "tapis://sys/l")})]
    response = plan_with([edit(), edit(output=1, output_id="second", url=OTHER_URL, resource_id="res-2")],
                         nodes=nodes, links=links)
    assert [p["code"] for p in problems_of(response)] == ["GRAPH_TOO_MANY_EDITS"]


def test_an_edit_made_against_another_version_of_the_flow_is_refused(ew):
    assert found(plan_with([edit(output_id="old-name")])) == [("GRAPH_EDIT_OUTPUT_MOVED", 0)]
    # a flow output that carries no id is known by its step and position
    ew.flows["cfg-a"]["outputs"] = [{"step": 1, "output": 1, "editable": {"file": "x", "check": "json"}}]
    assert found(plan_with([edit(output_id="draft")])) == [("GRAPH_EDIT_OUTPUT_MOVED", 0)]
    assert plan_with([edit(output_id="1:1")]).status_code == 200


@pytest.mark.parametrize("over", [
    {"url": f"https://elsewhere.example/dataset/ds-1/resource/res-1/download/d.json"},
    {"url": URL + "?sig=1"},
    {"url": f"https://{CATALOG}/dataset/ds-1/resource/res-1/../x/download/d.json"},
    {"resource_id": "res-9"},
    {"resource_id": None},
    {"dataset_id": "ds-2"},
])
def test_an_address_the_catalog_rules_refuse_is_refused(ew, over):
    (problem,) = problems_of(plan_with([edit(**over)]))
    assert problem["code"] == "GRAPH_EDIT_REFUSED" and problem["edit"] == 0


def test_the_graph_edit_refusal_says_what_a_resumes_refusal_says(ew):
    messages = {
        "dataset": main_module._replacement_url_problem(URL, "ds-2", "res-1"),
        "resource": main_module._replacement_url_problem(URL, "ds-1", "res-9"),
        "host": main_module._replacement_url_problem("https://other.example/x", "ds-1", "res-1")}
    assert "dataset_id is not the dataset at that address" == messages["dataset"]
    assert messages["resource"] == "resource_id is not the resource at that address"
    assert messages["host"].startswith("the edited file must be uploaded to the data catalog")
    (problem,) = problems_of(plan_with([edit(dataset_id="ds-2")]))
    assert problem["message"] == messages["dataset"]


def test_an_output_with_no_check_and_no_editable_format_is_unsupported(ew):
    ew.flows["cfg-a"]["outputs"] = [{"step": 1, "output": 1, "id": "draft"}]  # the piece's output has no format
    (problem,) = problems_of(plan_with())
    assert problem["code"] == "GRAPH_EDIT_UNSUPPORTED" and problem["edit"] == 0


@pytest.mark.parametrize("fmt, check", [("json", "json"), ("csv", ""), ("text", ""), ("application/json", "json")])
def test_an_output_whose_format_is_json_csv_or_text_can_be_edited(ew, fmt, check):
    piece = register_typed("ingest-typed", ["corpus"], [("clean", fmt)])
    ew.flows["cfg-a"]["steps"][0].update(etl_process_id=piece, settings={})
    ew.flows["cfg-a"]["outputs"] = [{"step": 1, "output": 1, "id": "draft"}]
    body = planned()
    assert body["graph"]["edits"][0]["check"] == check


def test_a_format_that_is_not_text_is_unsupported(ew):
    ew.flows["cfg-a"]["steps"][0].update(
        etl_process_id=register_typed("ingest-nc", ["corpus"], [("clean", "netcdf")]), settings={})
    ew.flows["cfg-a"]["outputs"] = [{"step": 1, "output": 1, "id": "draft"}]
    assert found(plan_with()) == [("GRAPH_EDIT_UNSUPPORTED", 0)]


def test_a_file_the_planner_cannot_read_is_refused_with_one_message(ew):
    ew.edits.pop(URL)
    first = problems_of(plan_with())
    assert [p["code"] for p in first] == ["GRAPH_EDIT_UNREADABLE"]
    # the same words however it is unreadable: nothing says whether the file exists
    ew.edits[URL] = UNREADABLE
    assert problems_of(plan_with()) == first
    assert URL not in json.dumps(first) and "res-1" not in json.dumps(first)


def test_problems_of_several_edits_are_reported_together(ew):
    response = plan_with([edit(output_id="x"), edit(output=7)])
    assert found(response) == [("GRAPH_EDIT_OUTPUT_MOVED", 0), ("GRAPH_EDIT_UNKNOWN_OUTPUT", 1)]


def test_a_file_with_no_content_hash_or_strong_etag_is_allowed_but_unfingerprinted(ew):
    ew.edits[URL] = {"status": "readable", "fingerprint": None, "sha256": None}
    body = planned()
    (shown,) = body["graph"]["edits"]
    assert shown["fingerprint_known"] is False and "expected_sha256" not in shown
    collection = next(c for c in body["plan_json"]["flow"]["collections"] if c["input"] == "edit")
    assert "expected_sha256" not in collection


def test_a_model_nodes_linked_output_may_be_edited_and_no_other(model_spec, pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    monkeypatch.setattr(settings, "flow_collection_catalog_host", CATALOG)
    monkeypatch.setattr(graph_reuse, "edit_fingerprint", lambda url, token: readable())
    STORE.catalog_configuration[CONFIG]["outputs"][0]["output"]["has_format"] = "json"  # Corpus, the linked output
    links = [MODEL_LINK, LINK]
    ok = graph(nodes=graph_nodes(), links=links, thread_id=THREAD, edits=[
        edit(node="m", output=1, output_id="spec-corpus")])
    assert ok.status_code == 200, ok.text
    body = ok.json()
    plan_json = body["plan_json"]
    assert plan_json["steps"][0]["wires"][0]["from"] == {"gather": "nm__edit-1", "gather_output": "result"}
    assert body["graph"]["edits"][0]["step"] is None and body["graph"]["edits"][0]["output_position"] == 1
    pipe = {task["id"] for task in tapis.generate_tapis_workflow({
        "id": "x", "plan_json": {**plan_json, "model_task": {"node": "m", "job_definition": {"appId": "a", "appVersion": "1"}}}})["tasks"]}
    assert {"model", "nm__edit-1"} <= pipe
    # an output nothing links from is not read
    unread = graph(nodes=graph_nodes(), links=links, thread_id=THREAD, edits=[
        edit(node="m", output=0, output_id="spec-clean")])
    assert [p["code"] for p in problems_of(unread)] == ["GRAPH_EDIT_UNREAD"]
    # and the model's format must be a text one
    STORE.catalog_configuration[CONFIG]["outputs"][0]["output"]["has_format"] = "nc"
    assert [p["code"] for p in problems_of(graph(nodes=graph_nodes(), links=links, thread_id=THREAD, edits=[
        edit(node="m", output=1, output_id="spec-corpus")]))] == ["GRAPH_EDIT_UNSUPPORTED"]


# --- the reader of a file's fingerprint -------------------------------------------------

class FakeResponse:
    def __init__(self, status, payload=None, headers=None):
        self.status_code, self._payload, self.headers = status, payload, headers or {}

    def json(self):
        return self._payload


def stub_catalog(monkeypatch, show=None, head=None):
    monkeypatch.setattr(settings, "flow_collection_catalog_host", CATALOG)
    monkeypatch.setattr(httpx, "get", lambda *a, **k: show)
    monkeypatch.setattr(httpx, "head", lambda *a, **k: head)


@pytest.mark.parametrize("status", [401, 403, 404])
def test_a_refused_or_missing_resource_is_unreadable(monkeypatch, status):
    stub_catalog(monkeypatch, show=FakeResponse(status, {}), head=FakeResponse(status))
    assert graph_reuse.edit_fingerprint(URL, "tok")["status"] == "unreadable"
    stub_catalog(monkeypatch, show=FakeResponse(200, {"result": {}}), head=FakeResponse(status))
    assert graph_reuse.edit_fingerprint(URL, "tok") == UNREADABLE


def test_only_a_sha256_content_hash_is_a_fingerprint(monkeypatch):
    global URL
    shown = URL
    URL = f"https://{CATALOG}/dataset/ds-1/resource/res-0001-abcd/download/draft.json"  # the catalog's ids are long
    try:
        _only_a_content_hash_or_a_strong_etag(monkeypatch)
    finally:
        URL = shown


def _only_a_content_hash_or_a_strong_etag(monkeypatch):
    meta = {"result": {"id": "res-0001-abcd", "hash": HASH, "size": 14, "last_modified": "2026-12-03T10:00:00"}}
    stub_catalog(monkeypatch, show=FakeResponse(200, meta), head=FakeResponse(200))
    hashed = graph_reuse.edit_fingerprint(URL, "tok")
    assert hashed["status"] == "readable" and hashed["sha256"] == HASH and hashed["fingerprint"].startswith("ckan:")
    assert "last_modified" not in hashed["fingerprint"]
    # a modification time alone does not vouch for the bytes
    only_time = {"result": {"id": "res-0001-abcd", "hash": "", "last_modified": "2026-12-03T10:00:00"}}
    stub_catalog(monkeypatch, show=FakeResponse(200, only_time), head=FakeResponse(200, headers={"ETag": 'W/"1"'}))
    assert graph_reuse.edit_fingerprint(URL, "tok") == {"status": "readable", "fingerprint": None, "sha256": None}
    # a strong ETag does not vouch for the bytes either: the edit task cannot check the file against it
    stub_catalog(monkeypatch, show=FakeResponse(200, only_time), head=FakeResponse(200, headers={"ETag": '"abc"'}))
    assert graph_reuse.edit_fingerprint(URL, "tok") == {"status": "readable", "fingerprint": None, "sha256": None}
    # nor does a hash that is not a sha256 (a user-settable catalog field the fetch cannot verify)
    odd = {"result": {"id": "res-0001-abcd", "hash": "md5-1234"}}
    stub_catalog(monkeypatch, show=FakeResponse(200, odd), head=FakeResponse(200))
    assert graph_reuse.edit_fingerprint(URL, "tok") == {"status": "readable", "fingerprint": None, "sha256": None}
    # an upper-case sha256 is taken, lower-cased
    upper = {"result": {"id": "res-0001-abcd", "hash": HASH.upper(), "size": 14}}
    stub_catalog(monkeypatch, show=FakeResponse(200, upper), head=FakeResponse(200))
    assert graph_reuse.edit_fingerprint(URL, "tok")["sha256"] == HASH


def test_a_slow_fingerprint_is_unknown_not_a_refusal(ew, monkeypatch):
    import time as time_module
    monkeypatch.setattr(settings, "graph_edit_fingerprint_timeout_seconds", 0.05)
    monkeypatch.setattr(graph_reuse, "edit_fingerprint", lambda url, token: (time_module.sleep(0.4), readable())[1])
    body = planned()
    assert body["graph"]["edits"][0]["fingerprint_known"] is False
    monkeypatch.setattr(graph_reuse, "edit_fingerprint", lambda url, token: 1 / 0)
    assert planned()["graph"]["edits"][0]["fingerprint_known"] is False


def register_typed(name, inputs, outputs, settings_=(), setting_types=None):
    """A piece whose outputs carry a format; settings may carry a schema of their own."""
    properties = {s: (setting_types or {}).get(s, {"type": "string"}) for s in settings_}
    body = {"name": name, "method": "tapis_function", "transform_type": "unit_convert", "contracts": [
        *({"role": "input", "standard_variable_uri": V + i} for i in inputs),
        *({"role": "output", "standard_variable_uri": V + o, "format": f} for o, f in outputs)],
        "parameters_schema_json": {"properties": properties},
        "env_from_args": {"TAPIS_TOKEN": "tapis_token", **{s.upper(): s for s in settings_}}}
    response = client.post("/transform-specs", json=body)
    assert response.status_code == 200, response.text
    return response.json()["id"]


# =========================================================================================
# submitting: the address is the server's, and the file is the file that was planned
# =========================================================================================

def test_a_caller_cannot_send_the_address_of_an_edit(ew):
    body = planned()
    digest = body["graph"]["digest"]
    refused = refusal(submit(body["plan_id"], graph_digest=digest, accepted_nodes=["a", "b"],
                             args={"na__edit_0_url": "https://evil.example/x"}), 422, "FLOW_ARGUMENT_FIXED")
    assert refused["arguments"] == ["na__edit_0_url"]
    for variant in ("NA__EDIT_0_URL", " na__edit_0_url "):
        again = submit(body["plan_id"], graph_digest=digest, accepted_nodes=["a", "b"], args={variant: "https://evil.example/x"})
        assert again.status_code == 422, again.text


def test_the_server_sets_the_address_last_from_the_plan_and_drops_anything_else(ew):
    plan_json = planned()["plan_json"]
    args = {"na__edit_0_url": "https://evil.example/x", "NA__EDIT_0_URL": "https://evil.example/y", "other": "kept"}
    main_module._bind_edit_urls(args, plan_json)
    assert args == {"na__edit_0_url": URL, "other": "kept"}
    # the stored address is checked again before it is set
    tampered = copy.deepcopy(plan_json)
    tampered["graph"]["edits"][0]["url"] = "https://evil.example/dataset/ds-1/resource/res-1/download/d.json"
    with pytest.raises(main_module.HTTPException) as refused:
        main_module._bind_edit_urls({}, tampered)
    assert refused.value.detail["code"] == "GRAPH_EDIT_REFUSED" and "evil" not in json.dumps(refused.value.detail["message"])
    tampered["graph"]["edits"][0].update(url=URL, dataset_id="ds-2")
    with pytest.raises(main_module.HTTPException):
        main_module._bind_edit_urls({}, tampered)


def test_a_submit_gives_the_run_the_address_and_the_registered_pipeline_has_none(ew):
    sent, _ = run_edited()
    assert sent.status_code == 200, sent.text
    pipeline, args = ew.sent[-1]
    assert args["na__edit_0_url"]["value"] == URL
    assert URL not in json.dumps(pipeline) and "res-1" not in json.dumps(pipeline)
    assert "default" not in pipeline["params"]["na__edit_0_url"]
    assert "na__edit-0" in task_ids(ew)


def test_a_file_changed_after_the_plan_stops_the_submit(ew):
    body = planned()
    ew.edits[URL] = readable("fp-changed")
    detail = refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"]),
                     409, "GRAPH_EDIT_CHANGED")
    assert detail["edits"] == [{"node": "a", "output": 0}] and not ew.sent
    assert URL not in json.dumps(detail)
    # a dry run is stopped too, and the same file as planned is not
    refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"], dry_run=True),
            409, "GRAPH_EDIT_CHANGED")
    ew.edits[URL] = readable()
    assert submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"]).status_code == 200


def test_a_file_that_is_gone_after_the_plan_stops_the_submit(ew):
    body = planned()
    ew.edits[URL] = UNREADABLE
    refusal(submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"]),
            409, "GRAPH_EDIT_CHANGED")


def test_the_digest_covers_the_edit(ew):
    base = planned()["graph"]["digest"]
    assert planned()["graph"]["digest"] == base
    assert planned(edits=[])["graph"]["digest"] != base
    ew.edits[URL] = readable("fp-2")
    assert planned()["graph"]["digest"] != base
    ew.edits[URL] = readable()
    assert planned([edit(url=OTHER_URL, resource_id="res-2")])["graph"]["digest"] != base
    assert planned([edit(recorded_by="mallory", recorded_at="2027-01-01T00:00:00Z", from_run_id="whatever")])["graph"]["digest"] == base


# =========================================================================================
# the edit task: what it checks at run time
# =========================================================================================

EDIT_PATH = "/dataset/ds-1/resource/res-1/download/draft.json"


def run_edit_task(monkeypatch, body=GOOD, **over):
    network = Network({(CATALOG, EDIT_PATH): Reply(body=body)})
    outputs = install(monkeypatch, network, {**INPUTS, "EDIT_URL": URL})
    exec(compile(gather_code(gather_spec([], single=True, catalog_host=CATALOG, check="json", url_input=True,
                                         outcome=True, graph_edit=True, **over)), "<gather>", "exec"),
         {"__name__": "__gather__"})
    return outputs, network


def test_the_edit_task_reports_the_hash_of_what_it_fetched(monkeypatch, capsys):
    outputs, network = run_edit_task(monkeypatch, expected_sha256=HASH)
    report = last_line(capsys)
    assert report["status"] == "ok" and report["svo_flow_outputs"]["sha256"] == HASH
    assert report["svo_flow_outputs"]["result"] == outputs["result"] and outputs["outcome"] == "ok"
    assert uploads(network) == {"draft.json": GOOD}


def test_the_edit_task_reports_a_hash_even_when_the_plan_recorded_none(monkeypatch, capsys):
    run_edit_task(monkeypatch)
    assert last_line(capsys)["svo_flow_outputs"]["sha256"] == HASH


def test_a_file_with_another_hash_than_the_plan_recorded_is_refused_with_an_error_outcome(monkeypatch, capsys):
    other = b'{"groups": ["changed"]}'
    network = Network({(CATALOG, EDIT_PATH): Reply(body=other)})
    outputs = install(monkeypatch, network, {**INPUTS, "EDIT_URL": URL})
    with pytest.raises(SystemExit) as stopped:
        exec(compile(gather_code(gather_spec([], single=True, catalog_host=CATALOG, check="json", url_input=True,
                                             outcome=True, graph_edit=True, expected_sha256=HASH)), "<gather>", "exec"),
             {"__name__": "__gather__"})
    assert stopped.value.code == 0  # a graph's task ends 0 and says how it went
    report = last_line(capsys)
    assert report["status"] == "error" and report["code"] == "GATHER_FILE_CHANGED"
    assert outputs["outcome"] == "error" and "result" not in outputs
    assert uploads(network) == {}  # nothing was stored
    assert report["message"] == "the edited copy was refused: the file is not the one the plan was made with"


@pytest.mark.parametrize("reply, text", [
    (Reply(body=b"not json"), "the file is not valid JSON"),
    (Reply(404), "the server answered HTTP 404"),
])
def test_what_the_edit_task_says_of_a_failure_holds_no_address_name_or_host(monkeypatch, capsys, reply, text):
    network = Network({(CATALOG, EDIT_PATH): reply})
    outputs = install(monkeypatch, network, {**INPUTS, "EDIT_URL": URL})
    with pytest.raises(SystemExit):
        exec(compile(gather_code(gather_spec([], single=True, catalog_host=CATALOG, check="json", url_input=True,
                                             outcome=True, graph_edit=True)), "<gather>", "exec"), {"__name__": "__gather__"})
    report = last_line(capsys)
    assert report["status"] == "error" and report["message"] == f"the edited copy was refused: {text}"
    for secret in (CATALOG, "draft.json", "res-1", "ds-1", "tok"):
        assert secret not in json.dumps(report)
    assert outputs["outcome"] == "error"


def test_a_resumes_gather_is_unchanged_by_all_this(monkeypatch, capsys):
    network = Network({(CATALOG, EDIT_PATH): Reply(body=b"not json")})
    install(monkeypatch, network, {**INPUTS, "EDIT_URL": URL})
    with pytest.raises(SystemExit) as stopped:
        exec(compile(gather_code(gather_spec([], single=True, catalog_host=CATALOG, check="json", url_input=True)),
                     "<gather>", "exec"), {"__name__": "__gather__"})
    assert stopped.value.code == 1
    assert "draft.json cannot be used" in last_line(capsys)["message"]


# =========================================================================================
# identity, reuse and the rerun after an edit
# =========================================================================================

@pytest.fixture
def three(ew):
    """Nodes a (the draft), b (reads it) and c (a sibling that reads nothing from them)."""
    ew.flows["cfg-c"] = {**ew.flows["cfg-a"], "configuration_id": "cfg-c", "outputs": [{"step": 1, "output": 1}]}
    THREE[:] = [*NODES, node("c", "cfg-c", inputs={"in:corpus": data_object("corpus", "tapis://sys/docs")})]
    return ew


def run_three(edits=None, **fields):
    return run_edited(edits, nodes=three_nodes(), **fields)


def three_nodes():
    return THREE


def finish(run_id, **only):
    """The run ended with every node it ran completed."""
    rows = {key: row for (rid, key), row in STORE.graph_run_node.items() if rid == run_id}
    nodes = {}
    for key, row in rows.items():
        if row["status"] == "reused":
            continue
        nodes[key] = ("completed", {"a": a_outputs(), "b": b_outputs(), "c": [
            {"step": 3, "output": 1, "node": "c", "value": OUT_A, "location": OUT_A}]}[key])
    end_run(run_id, "completed", **nodes)


@pytest.fixture
def first_run(three):
    """A first run, without an edit, that completed everything."""
    sent, body = run_three(edits=[])
    assert sent.status_code == 200, sent.text
    three.first = sent.json()["run_id"]
    finish(three.first)
    three.rows_before = copy.deepcopy({key: row for (rid, key), row in STORE.graph_run_node.items() if rid == three.first})
    three.sent.clear()
    return three


def statuses(run_id):
    return {key: row["status"] for (rid, key), row in STORE.graph_run_node.items() if rid == run_id}


def test_after_an_edit_only_its_readers_run_and_the_source_and_siblings_are_reused(first_run):
    w = first_run
    sent, body = run_three()
    assert sent.status_code == 200, sent.text
    run_id = sent.json()["run_id"]
    # a (the source, whose only reader reads the edit) and c (a sibling) come from the first run; b runs
    assert statuses(run_id) == {"a": "reused", "b": "queued", "c": "reused"}
    assert task_ids(w) == ["na__edit-0", "nb__step-2-unit_convert"]
    pipeline, args = w.sent[-1]
    assert args["na__edit_0_url"]["value"] == URL
    assert pipeline["tasks"][1]["input"]["SOURCE_1"]["value_from"] == {
        "task_output": {"task_id": "na__edit-0", "output_id": "result"}}
    assert STORE.graph_run_node[(run_id, "a")]["reused_from_run_id"] == w.first
    # the first run's rows are exactly as they were
    for key, before in w.rows_before.items():
        assert STORE.graph_run_node[(w.first, key)] == before


def test_the_identity_of_a_reader_holds_the_edit_not_the_source(first_run):
    w = first_run
    sent, _ = run_three()
    run_id = sent.json()["run_id"]
    identity = {key: STORE.graph_run_node[(run_id, key)]["identity_hash"] for key in "abc"}
    before = {key: STORE.graph_run_node[(w.first, key)]["identity_hash"] for key in "abc"}
    assert identity["a"] == before["a"] and identity["c"] == before["c"] and identity["b"] != before["b"]
    assert not identity["b"].startswith("incomplete:")


def test_a_different_file_changes_the_readers_identity_and_only_theirs(first_run):
    w = first_run
    first_edit, _ = run_three()
    run_one = first_edit.json()["run_id"]
    finish(run_one)
    w.edits[URL] = readable("fp-2", None)
    w.sent.clear()
    second, _ = run_three()
    run_two = second.json()["run_id"]
    assert statuses(run_two) == {"a": "reused", "b": "queued", "c": "reused"} and task_ids(w) == [
        "na__edit-0", "nb__step-2-unit_convert"]
    ident = lambda run: STORE.graph_run_node[(run, "b")]["identity_hash"]  # noqa: E731
    assert ident(run_two) != ident(run_one) != ident(w.first)
    finish(run_two)
    # the first file again: its readers' earlier result is taken, and there is nothing left to run
    w.edits[URL] = readable()
    w.sent.clear()
    third, _ = run_three()
    assert third.status_code == 409 and third.json()["detail"]["code"] == "GRAPH_NOTHING_TO_RUN"
    assert third.json()["detail"]["reused_from"] == {"a": w.first, "b": run_one, "c": w.first}
    assert not w.sent


def test_taking_the_edit_away_reuses_the_unedited_run_of_the_reader(first_run):
    w = first_run
    edited, _ = run_three()
    finish(edited.json()["run_id"])
    w.sent.clear()
    plain = submit_plain_three()
    assert plain.status_code == 409 and plain.json()["detail"]["code"] == "GRAPH_NOTHING_TO_RUN"
    assert plain.json()["detail"]["reused_from"] == {"a": w.first, "b": w.first, "c": w.first}
    assert not w.sent


def submit_plain_three():
    body = planned([], nodes=three_nodes())
    return submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b", "c"])


def test_a_file_with_no_fingerprint_makes_its_readers_run_every_time(first_run):
    w = first_run
    w.edits[URL] = {"status": "readable", "fingerprint": None, "sha256": None}
    sent, _ = run_three()
    run_id = sent.json()["run_id"]
    assert STORE.graph_run_node[(run_id, "b")]["identity_hash"].startswith("incomplete:")
    finish(run_id)
    w.sent.clear()
    again, _ = run_three()
    assert STORE.graph_run_node[(again.json()["run_id"], "b")]["status"] == "queued"
    assert task_ids(w)[-1] == "nb__step-2-unit_convert"
    # the source, which nothing here changed, is still taken from the first run
    assert STORE.graph_run_node[(again.json()["run_id"], "a")]["status"] == "reused"


def test_a_source_that_changed_is_run_again_and_its_edited_reader_still_runs_on_the_edit(first_run):
    w = first_run
    w.prints["tapis://sys/docs"] = "etag-new"
    sent, _ = run_three()
    run_id = sent.json()["run_id"]
    assert statuses(run_id)["a"] == "queued" and statuses(run_id)["b"] == "queued"
    assert "na__step-1-unit_convert" in task_ids(w) and "na__edit-0" in task_ids(w)


def test_an_edit_whose_every_reader_is_reused_adds_no_task(first_run):
    w = first_run
    edited, _ = run_three()
    finish(edited.json()["run_id"])
    w.sent.clear()
    # b is taken from the edited run, so nothing reads the edit; c is run again
    sent, _ = run_three(force_fresh=["c"])
    assert sent.status_code == 200, sent.text
    assert statuses(sent.json()["run_id"]) == {"a": "reused", "b": "reused", "c": "queued"}
    assert task_ids(w) == ["nc__step-3-unit_convert"]
    assert "na__edit_0_url" not in w.sent[-1][1] and "na__edit_0_url" not in w.sent[-1][0]["params"]


def test_the_edit_survives_the_reduction_when_its_source_is_reused(first_run):
    w = first_run
    body = planned()
    plan_json = body["plan_json"]
    reduced = graph_reuse.reduce_plan(plan_json, {"a": {"outputs": [{"kind": "output", "location": OUT_A, "value": OUT_A}]}})
    assert [c["gather"] for c in reduced["flow"]["collections"] if c.get("input") == "edit"] == ["na__edit-0"]
    assert "na__edit_0_url" in [p["name"] for p in reduced["parameters"]]
    # with the reader reused too, nothing reads it
    both = graph_reuse.reduce_plan(plan_json, {
        "a": {"outputs": [{"kind": "output", "location": OUT_A, "value": OUT_A}]},
        "b": {"outputs": [{"kind": "output", "location": OUT_B, "value": OUT_B}]}})
    assert not [c for c in both["flow"]["collections"] if c.get("input") == "edit"]
    assert "na__edit_0_url" not in [p["name"] for p in both["parameters"]]


def test_the_source_with_only_edited_readers_is_still_reusable(first_run):
    plan_json = planned()["plan_json"]
    assert graph_reuse._consumers_wired(plan_json, "a") is True
    # a link that still read the source's step (an undeclared output) would make it not reusable
    broken = copy.deepcopy(plan_json)
    broken["steps"][1]["wires"][0]["from"] = {"step": 1, "output": 99}
    assert graph_reuse._consumers_wired(broken, "a") is False


# =========================================================================================
# the original, staleness, and what a client cannot make up
# =========================================================================================

def test_original_comes_from_the_run_the_server_holds(first_run):
    w = first_run
    body = planned([edit(from_run_id=w.first)])
    (shown,) = body["graph"]["edits"]
    assert shown["original"] == {"run_id": w.first, "location": OUT_A} and "stale" not in shown
    # the source has changed since: the edit was made against an older result
    w.prints["tapis://sys/docs"] = "etag-new"
    assert planned([edit(from_run_id=w.first)])["graph"]["edits"][0]["stale"] is True


def test_an_original_of_another_person_another_thread_or_nowhere_is_ignored(first_run):
    w = first_run
    plan_id = STORE.run[w.first]["workflow_plan_id"]
    forged = {"original": {"run_id": w.first, "location": "tapis://elsewhere/secret"}, "stale": False}
    shown = planned([{**edit(from_run_id=w.first), **forged}])["graph"]["edits"][0]
    assert shown["original"] == {"run_id": w.first, "location": OUT_A}  # the server's, not the client's
    STORE.plan[plan_id]["plan_json"]["planned_by"] = "mallory"
    assert "original" not in planned([edit(from_run_id=w.first)])["graph"]["edits"][0]
    STORE.plan[plan_id]["plan_json"]["planned_by"] = "demo"
    STORE.plan[plan_id]["plan_json"]["graph"]["thread_id"] = "thread-other"
    assert "original" not in planned([edit(from_run_id=w.first)])["graph"]["edits"][0]
    STORE.plan[plan_id]["plan_json"]["graph"]["thread_id"] = THREAD
    assert "original" not in planned([{**edit(from_run_id="no-such-run"), **forged}])["graph"]["edits"][0]
    # a run of this thread whose node row holds no such output
    STORE.graph_run_node[(w.first, "a")]["outputs_json"] = []
    assert "original" not in planned([edit(from_run_id=w.first)])["graph"]["edits"][0]


def test_who_recorded_an_edit_is_shown_and_never_decides_anything(first_run):
    w = first_run
    mine = planned([edit(recorded_by="demo")])
    theirs = planned([edit(recorded_by="mallory")])
    assert mine["graph"]["digest"] == theirs["graph"]["digest"]
    assert mine["plan_json"]["steps"] == theirs["plan_json"]["steps"]
    assert mine["plan_json"]["parameters"] == theirs["plan_json"]["parameters"]
    # the identity a run writes is the same whoever recorded the edit: the second run finds the first's result
    mine_plan = planned([edit(recorded_by="demo")], nodes=three_nodes())
    first = submit(mine_plan["plan_id"], **accept(mine_plan))
    run_id = first.json()["run_id"]
    finish(run_id)
    body = planned([edit(recorded_by="mallory")], nodes=three_nodes())
    again = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b", "c"])
    assert again.status_code == 409 and again.json()["detail"]["code"] == "GRAPH_NOTHING_TO_RUN"
    assert again.json()["detail"]["reused_from"]["b"] == run_id


def accept(body):
    return {"graph_digest": body["graph"]["digest"], "accepted_nodes": ["a", "b", "c"]}


# =========================================================================================
# the run view
# =========================================================================================

def report(status="ok", outputs=None, **more):
    return json.dumps({"status": status, **more, "svo_flow_outputs": outputs or {}}) + "\n"


def done(task_id, stdout, status="COMPLETED"):
    return {"task_id": task_id, "status": status, "stdout": stdout, "last_message": None}


def view_of(plan_json, tasks, **kwargs):
    return graph_run.view(plan_json, {"tasks": tasks}, **kwargs)


def test_the_view_shows_the_edit_under_its_source_and_marks_the_output(ew):
    plan_json = planned([edit()])["plan_json"]
    tasks = [
        done("na__step-1-unit_convert", report(outputs={"result": OUT_A})),
        done("na__edit-0", report(outputs={"result": "tapis://sys/root/inputs/na__edit-0/draft.json", "sha256": HASH, "bytes": 14})),
        done("nb__step-2-unit_convert", report(outputs={"result": OUT_B}))]
    shown = view_of(plan_json, tasks, run_finished=True)
    node_a, node_b = shown["nodes"]
    assert [(s["step"], s["task_id"], s["status"]) for s in node_a["steps"]] == [
        (1, "na__step-1-unit_convert", "completed"), ("edit:0", "na__edit-0", "completed")]
    assert set(node_a["steps"][1]) == {"step", "name", "task_id", "depends_on", "status", "message"}
    (output,) = node_a["outputs"]
    assert output["location"] == OUT_A  # the node's own output is still what it made
    assert output["edited"] == {
        "recorded_by": "demo", "recorded_at": "2026-12-03T10:00:00Z", "dataset_id": "ds-1", "resource_id": "res-1",
        "url": URL, "sha256": HASH, "original_location": OUT_A}
    assert node_a["status"] == "completed" and node_b["status"] == "completed"
    assert "edited" not in node_b["outputs"][0]
    # the reader waits for the edit step
    reader_steps = [s for s in node_b["steps"]]
    assert "edit:0" in reader_steps[0]["depends_on"]
    assert graph_run.finished(shown) and graph_run.failures(shown) == []


def test_the_edit_step_before_it_runs_has_no_hash(ew):
    plan_json = planned([edit()])["plan_json"]
    shown = view_of(plan_json, [done("na__step-1-unit_convert", report(outputs={"result": OUT_A}))])
    assert "sha256" not in shown["nodes"][0]["outputs"][0]["edited"]
    assert shown["nodes"][0]["steps"][1]["status"] == "pending"


def test_a_refused_edit_fails_the_run_and_the_message_is_the_tasks(ew):
    plan_json = planned([edit()])["plan_json"]
    message = "the edited copy was refused: the file is not the one the plan was made with"
    tasks = [
        done("na__step-1-unit_convert", report(outputs={"result": OUT_A})),
        done("na__edit-0", report("error", code="GATHER_FILE_CHANGED", message=message)),
        done("nb__step-2-unit_convert", report("skipped_upstream"))]
    shown = view_of(plan_json, tasks, run_finished=True)
    node_a, node_b = shown["nodes"]
    assert node_a["steps"][1]["status"] == "failed" and node_a["steps"][1]["message"] == message
    assert node_a["status"] == "completed" and "message" not in node_a  # the source did what it was asked
    assert node_b["status"] == "skipped"
    assert graph_run.failures(shown) == [f"node a: edit of output 0: {message}"]


def test_a_reused_source_still_shows_its_edit_unless_every_reader_was_reused(ew, first_run):
    plan_json = planned([edit()])["plan_json"]
    tasks = [done("na__edit-0", report(outputs={"result": "tapis://sys/x", "sha256": HASH})),
             done("nb__step-2-unit_convert", report(outputs={"result": OUT_B}))]
    reused = {"a": {"outputs_json": a_outputs(), "reused_from_run_id": "r1", "reused_from_node_key": "a",
                    "reused_from_completed_at": None}}
    shown = view_of(plan_json, tasks, reused=reused, run_finished=True)
    assert [s["step"] for s in shown["nodes"][0]["steps"]] == ["edit:0"] and shown["nodes"][0]["status"] == "reused"
    assert shown["nodes"][0]["outputs"][0]["edited"]["sha256"] == HASH
    reused["b"] = {"outputs_json": b_outputs(), "reused_from_run_id": "r1", "reused_from_node_key": "b",
                   "reused_from_completed_at": None}
    both = view_of(plan_json, [], reused=reused, run_finished=True)
    assert both["nodes"][0]["steps"] == []


# =========================================================================================
# links that end at a setting
# =========================================================================================

SETTING_LINK = {"from": {"node": "a", "output": 0}, "to": {"node": "b", "setting": "lexicon_uri"}}


@pytest.fixture
def sw(ew):
    """Flow b's piece also takes a text setting ``lexicon_uri`` (and a number, and a choice)."""
    ew.flows["cfg-b"]["steps"][0]["etl_process_id"] = register_typed(
        "score-settings", ["clean", "lexicon"], [("counts", None)], ["top_n", "lexicon_uri", "limit", "mode", "api_token"],
        {"limit": {"type": "integer"}, "mode": {"type": "string", "enum": ["a", "b"]}})
    ew.flows["cfg-b"]["steps"][0]["settings"] = {"top_n": "25"}
    return ew


def plan_setting(link=SETTING_LINK, **over):
    return graph(nodes=NODES, links=[LINK, link], thread_id=THREAD, **over)


def test_a_link_into_a_setting_compiles_to_a_setting_wire_on_each_step_that_takes_it(sw):
    response = plan_setting()
    assert response.status_code == 200, response.text
    body = response.json()
    plan_json = body["plan_json"]
    reader = plan_json["steps"][1]
    assert {"to": {"setting": "nb__lexicon_uri"}, "from": {"step": 1, "output": 1}} in reader["wires"]
    assert reader["depends_on"] == [1]
    # the link is shown as it was made, and recorded for acceptance with the node's other links
    assert {"from": {"node": "a", "output": 0, "step": 1, "output_position": 1},
            "to": {"node": "b", "setting": "lexicon_uri"}} in body["graph"]["links"]
    node_b = next(n for n in body["graph"]["nodes"] if n["key"] == "b")
    assert node_b["settings"]["links"] == [{"step": 2, "setting": "nb__lexicon_uri", "from": {"step": 1, "output": 1}, "node": "b"}]
    assert "nb__lexicon_uri" not in node_b["settings"]["defaults"]
    # the argument is the server's: managed, with no default
    (parameter,) = [p for p in plan_json["parameters"] if p["name"] == "nb__lexicon_uri"]
    assert parameter["managed"] is True and parameter["managed_source"] == "graph_link" and "default" not in parameter
    # and the pipeline reads it from the source's task
    tasks = {task["id"]: task for task in pipeline_of(plan_json)["tasks"]}
    assert tasks["nb__step-2-unit_convert"]["input"]["LEXICON_URI"]["value_from"] == {
        "task_output": {"task_id": "na__step-1-unit_convert", "output_id": "result"}}
    assert tasks["nb__step-2-unit_convert"]["input"]["TOP_N"]["value_from"] == {"args": "nb__top_n"}


def test_a_linked_setting_is_fixed_for_the_run_and_accepted_by_node(sw):
    body = plan_setting().json()
    digest = body["graph"]["digest"]
    fixed = refusal(submit(body["plan_id"], graph_digest=digest, accepted_nodes=["b"],
                           args={"nb__lexicon_uri": "tapis://other/x"}), 422, "FLOW_ARGUMENT_FIXED")
    assert fixed["arguments"] == ["nb__lexicon_uri"]
    detail = refusal(submit(body["plan_id"], graph_digest=digest, args={"nb__top_n": "5"}), 409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert [item["setting"] for item in detail["nodes"]["b"]["links"]] == ["nb__lexicon_uri"]
    assert detail["nodes"]["b"]["defaults"] == {}
    assert submit(body["plan_id"], graph_digest=digest, accepted_nodes=["a", "b"]).status_code == 200


def test_the_digest_covers_where_a_link_ends(sw):
    first = plan_setting().json()["graph"]["digest"]
    other = plan_setting({**SETTING_LINK, "to": {"node": "b", "setting": "top_n"}}).json()["graph"]["digest"]
    assert first != other and plan_setting().json()["graph"]["digest"] == first
    assert graph(nodes=NODES, links=[LINK], thread_id=THREAD).json()["graph"]["digest"] != first


@pytest.mark.parametrize("setting, code", [
    ("nothing", "GRAPH_LINK_SETTING_UNKNOWN"),
    ("limit", "GRAPH_LINK_SETTING_NOT_LINKABLE"),     # not text
    ("mode", "GRAPH_LINK_SETTING_NOT_LINKABLE"),      # a choice
    ("api_token", "GRAPH_LINK_SETTING_NOT_LINKABLE"),  # looks like a credential
])
def test_a_setting_the_flow_does_not_have_or_that_cannot_take_a_link_is_refused(sw, setting, code):
    (problem,) = problems_of(plan_setting({**SETTING_LINK, "to": {"node": "b", "setting": setting}}))
    assert problem["code"] == code and problem["node"] == "b" and problem["link"] == 1


def test_a_setting_the_author_fixed_or_hid_or_the_thread_fills_in_is_not_linkable(sw):
    for rules in ({"lexicon_uri": {"fixed": True}}, {"lexicon_uri": {"visibility": "hidden"}}):
        sw.flows["cfg-b"]["settings"] = rules
        assert [p["code"] for p in problems_of(plan_setting())] == ["GRAPH_LINK_SETTING_NOT_LINKABLE"]
    sw.flows["cfg-b"]["settings"] = {}
    sw.flows["cfg-b"]["thread_bindings"] = {"start": {"parameter": "cfg-b_setting_lexicon_uri"}}
    assert [p["code"] for p in problems_of(plan_setting())] == ["GRAPH_LINK_SETTING_NOT_LINKABLE"]


def test_a_setting_the_adapter_fills_in_or_the_whole_run_shares_is_not_linkable(sw):
    for name in ("tapis_token", "allocation", "start_date"):
        sw.flows["cfg-b"]["steps"][0]["etl_process_id"] = register_typed(
            f"takes-{name}", ["clean", "lexicon"], [("counts", None)], [name])
        (problem,) = problems_of(plan_setting({**SETTING_LINK, "to": {"node": "b", "setting": name}}))
        assert problem["code"] == "GRAPH_LINK_SETTING_NOT_LINKABLE"


def test_a_setting_a_piece_reads_other_than_through_its_environment_cannot_be_wired(sw):
    body = {"name": "no-env", "method": "tapis_function", "transform_type": "unit_convert", "contracts": [
        {"role": "input", "standard_variable_uri": V + "clean"}, {"role": "input", "standard_variable_uri": V + "lexicon"},
        {"role": "output", "standard_variable_uri": V + "counts"}],
        "parameters_schema_json": {"properties": {"lexicon_uri": {"type": "string"}}},
        "env_from_args": {"TAPIS_TOKEN": "tapis_token"}}
    sw.flows["cfg-b"]["steps"][0]["etl_process_id"] = client.post("/transform-specs", json=body).json()["id"]
    sw.flows["cfg-b"]["steps"][0]["settings"] = {}
    (problem,) = problems_of(plan_setting())
    assert problem["code"] == "GRAPH_LINK_SETTING_NOT_LINKABLE" and "no step of the flow takes" in problem["message"]


def test_a_setting_has_one_source(sw):
    flows = sw.flows
    flows["cfg-c"] = {**flows["cfg-a"], "configuration_id": "cfg-c", "outputs": [{"step": 1, "output": 1}]}
    nodes = [*NODES, node("c", "cfg-c", inputs={"in:corpus": data_object("corpus", "tapis://sys/docs")})]
    second = {"from": {"node": "c", "output": 0}, "to": {"node": "b", "setting": "lexicon_uri"}}
    response = graph(nodes=nodes, links=[LINK, SETTING_LINK, second], thread_id=THREAD)
    assert "GRAPH_INPUT_TWO_SOURCES" in codes(response)


def test_a_setting_link_and_an_edit_of_its_source_both_read_the_edit(sw, monkeypatch):
    response = plan_setting(edits=[edit()])
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    reader = plan_json["steps"][1]
    sources = [wire["from"] for wire in reader["wires"]]
    assert sources.count({"gather": "na__edit-0", "gather_output": "result"}) == 2  # the input and the setting
    assert reader["depends_on"] == []
    assert len([c for c in plan_json["flow"]["collections"] if c.get("input") == "edit"]) == 1
    tasks = {task["id"]: task for task in pipeline_of(plan_json)["tasks"]}
    assert tasks["nb__step-2-unit_convert"]["input"]["LEXICON_URI"]["value_from"] == {
        "task_output": {"task_id": "na__edit-0", "output_id": "result"}}


def test_a_reused_source_hands_a_setting_its_earlier_location(sw):
    body = plan_setting().json()
    sent = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"])
    assert sent.status_code == 200, sent.text
    run_id = sent.json()["run_id"]
    end_run(run_id, "failed", a=("completed", a_outputs()), b=("failed", []))
    sw.sent.clear()
    again = plan_setting().json()
    second = submit(again["plan_id"], graph_digest=again["graph"]["digest"], accepted_nodes=["a", "b"])
    assert second.status_code == 200, second.text
    pipeline, args = sw.sent[-1]
    reader = pipeline["tasks"][0]
    assert reader["input"]["LEXICON_URI"]["value_from"] == {"args": "na__reused_1"}
    assert reader["input"]["SOURCE_1"]["value_from"] == {"args": "na__reused_1"}
    assert args["na__reused_1"]["value"] == OUT_A
    assert STORE.graph_run_node[(second.json()["run_id"], "a")]["status"] == "reused"


def test_a_setting_link_changes_the_readers_identity(sw):
    def identity_of(link_list):
        body = graph(nodes=NODES, links=link_list, thread_id=THREAD).json()
        sent = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=["a", "b"])
        assert sent.status_code == 200, sent.text
        return STORE.graph_run_node[(sent.json()["run_id"], "b")]["identity_hash"]
    assert identity_of([LINK]) != identity_of([LINK, SETTING_LINK])
