"""Planning a graph of flows into one plan: links, refusals, the digest, submit checks."""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402

from app import main as main_module  # noqa: E402
from app import tapis  # noqa: E402
from test_flow_routes import (  # noqa: E402
    AUTH, V, bound, client, data_object, from_input, from_step, plan, register, stored_flow)

GOLDEN = Path(__file__).parent / "golden" / "single_flow_plan_and_pipeline.json"


@pytest.fixture(autouse=True)
def fresh():
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()


@pytest.fixture
def pieces():
    return {
        "ingest": register("ingest", ["corpus"], ["clean"]),
        "score": register("score", ["clean", "lexicon"], ["counts"], settings_=["top_n"]),
        "report": register("report", ["counts", "clean"], ["report"], settings_=["title"]),
    }


def _normalised(value, names):
    text = json.dumps(value, indent=1, sort_keys=True)
    for real, name in names.items():
        text = text.replace(real, name)
    # A hash over the random ids of this run's own rows differs every time.
    return re.sub(r"\b[0-9a-f]{64}\b", "<sha256>", text) + "\n"


def test_a_single_flow_plan_and_pipeline_are_unchanged(pieces, monkeypatch):
    """Golden: made with the code as it was before graph plans, so a single flow's plan JSON and
    pipeline stay byte-identical. Set SVO_REGENERATE_GOLDEN=1 to rewrite it."""
    stored_flow(pieces, monkeypatch)
    inputs = bound()
    response = plan(inputs)
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    pipeline = tapis.generate_tapis_workflow({"id": "golden", "plan_json": plan_json})
    names = {**{value: f"<piece-{key}>" for key, value in pieces.items()},
             **{value: f"<data-{key}>" for key, value in inputs.items()}}
    text = _normalised({"plan_json": plan_json, "pipeline": pipeline}, names)
    if os.environ.get("SVO_REGENERATE_GOLDEN"):
        GOLDEN.write_text(text)
    assert text == GOLDEN.read_text()


# --- graphs ------------------------------------------------------------------

def graph_flows(pieces, monkeypatch, **over):
    """Stand in for the catalog: flow A cleans a corpus, flow B scores what A cleaned."""
    flows = {
        "cfg-a": {
            "configuration_id": "cfg-a", "label": "clean", "parameters": [], "thread_bindings": {},
            "outputs": [{"step": 1, "output": 1}],
            "steps": [{"position": 1, "etl_process_id": pieces["ingest"], "settings": {},
                       "wires": [from_input("in:corpus", 1)]}]},
        "cfg-b": {
            "configuration_id": "cfg-b", "label": "score", "parameters": [], "thread_bindings": {},
            "outputs": [{"step": 1, "output": 1}],
            "steps": [{"position": 1, "etl_process_id": pieces["score"], "settings": {"top_n": "25"},
                       "wires": [from_input("in:clean", 1), from_input("in:lexicon", 2)]}]},
    }
    flows.update(over)

    async def load(h, configuration_id):
        return flows.get(configuration_id)
    monkeypatch.setattr(main_module, "_load_flow", load)
    return flows


def node(key, flow_id, **fields):
    return {"key": key, "kind": "flow", "flow_id": flow_id, **fields}


def two_nodes(corpus=None, lexicon=None):
    return [
        node("a", "cfg-a", inputs={"in:corpus": corpus or data_object("corpus", "tapis://sys/docs")}),
        node("b", "cfg-b", inputs={"in:lexicon": lexicon or data_object("lexicon", "tapis://sys/lexicon.csv")}),
    ]


LINK = {"from": {"node": "a", "output": 0}, "to": {"node": "b", "input": "in:clean"}}


def graph(nodes=None, links=None, **over):
    return client.post("/plans/graph", headers=AUTH, json={
        "nodes": two_nodes() if nodes is None else nodes, "links": [LINK] if links is None else links, **over})


def problems_of(response):
    assert response.status_code == 422, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "GRAPH_DOES_NOT_CHECK_OUT"
    return detail["problems"]


def codes(response):
    return [problem["code"] for problem in problems_of(response)]


def test_two_flows_and_a_link_are_one_plan_with_namespaced_steps(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    response = graph(thread_id="thread-1")
    assert response.status_code == 200, response.text
    body = response.json()
    plan_json = body["plan_json"]
    assert body["status"] == "ok" and body["plan_id"]
    assert [(s["step"], s["node_key"], s["node_step"]) for s in plan_json["steps"]] == [(1, "a", 1), (2, "b", 1)]
    # B reads A's output, not a data object, and waits for it
    assert plan_json["steps"][1]["depends_on"] == [1]
    assert plan_json["steps"][1]["wires"][0] == {"to": {"input": 1}, "from": {"step": 1, "output": 1}}
    assert plan_json["steps"][1]["wires"][1]["from"] == {"arg": "nb__source_uri_1"}
    assert plan_json["flow"]["pause_after"] == [] and plan_json["flow"]["configuration_id"] is None
    assert [o["node"] for o in plan_json["flow"]["outputs"]] == ["a", "b"]
    assert plan_json["flow"]["outputs"][1]["step"] == 2
    record = plan_json["graph"]
    assert record["thread_id"] == "thread-1" and body["graph"]["digest"] == record["digest"]
    assert body["graph"]["problems"] == []
    assert [(n["key"], n["step_range"]) for n in record["nodes"]] == [("a", [1, 1]), ("b", [2, 2])]
    assert record["nodes"][1]["settings"]["defaults"] == {"nb__top_n": "25"}
    assert record["links"] == [{"from": {"node": "a", "output": 0, "step": 1, "output_position": 1},
                                "to": {"node": "b", "input": "in:clean"}}]
    # only the one data object is bound to B: the linked input declares no argument
    names = [p["name"] for p in plan_json["parameters"]]
    assert "nb__source_uri_1" in names and "nb__source_uri_2" not in names
    stored = client.get(f"/plans/{body['plan_id']}").json()
    assert stored["plan_json"]["graph"]["digest"] == record["digest"]


def test_check_only_reports_the_same_and_stores_nothing(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    response = graph(check_only=True)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ok" and body["plan_id"] is None and body["graph"]["digest"]
    from app.store import STORE
    assert STORE.plan == {}


def test_a_link_whose_contract_does_not_fit_is_refused_with_the_reason(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    found = problems_of(graph(links=[{**LINK, "to": {"node": "b", "input": "in:lexicon"}}],
                              nodes=[two_nodes()[0], node("b", "cfg-b", inputs={"in:clean": data_object("clean", "tapis://sys/c")})]))
    assert [p["code"] for p in found] == ["GRAPH_LINK_INCOMPATIBLE"]
    assert found[0]["link"] == 0 and found[0]["node"] == "b" and "standard variable differs" in found[0]["message"]


def test_a_loop_is_refused(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    back = {"from": {"node": "b", "output": 0}, "to": {"node": "a", "input": "in:corpus"}}
    nodes = [node("a", "cfg-a"), node("b", "cfg-b", inputs={"in:lexicon": data_object("lexicon", "tapis://sys/l")})]
    assert "GRAPH_HAS_LOOP" in codes(graph(nodes=nodes, links=[LINK, back]))


def test_two_sources_for_one_input_are_refused(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    nodes = [*two_nodes(), node("c", "cfg-a", inputs={"in:corpus": data_object("corpus", "tapis://sys/other")})]
    second = {"from": {"node": "c", "output": 0}, "to": {"node": "b", "input": "in:clean"}}
    assert "GRAPH_INPUT_TWO_SOURCES" in codes(graph(nodes=nodes, links=[LINK, second]))
    # a link into an input that is also bound to a data object
    bound_twice = [two_nodes()[0], node("b", "cfg-b", inputs={"in:clean": data_object("clean", "tapis://sys/c")})]
    assert "GRAPH_INPUT_TWO_SOURCES" in codes(graph(nodes=bound_twice))


@pytest.mark.parametrize("link", [
    {"from": {"node": "zz", "output": 0}, "to": {"node": "b", "input": "in:clean"}},
    {"from": {"node": "a", "output": 0}, "to": {"node": "zz", "input": "in:clean"}},
    {"from": {"node": "a", "output": 7}, "to": {"node": "b", "input": "in:clean"}},
    {"from": {"node": "a", "output": 0}, "to": {"node": "b", "input": "in:nothing"}},
])
def test_a_link_to_something_that_is_not_there_is_refused(pieces, monkeypatch, link):
    graph_flows(pieces, monkeypatch)
    assert codes(graph(links=[link])) == ["GRAPH_LINK_UNKNOWN"]


def test_only_a_data_output_links(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    body = {"name": "ingest-rows", "method": "tapis_function", "transform_type": "unit_convert",
            "contracts": [{"role": "input", "standard_variable_uri": V + "corpus"},
                          {"role": "output", "standard_variable_uri": V + "clean"}],
            "parameters_schema_json": {"properties": {}, "value_outputs": ["rows"]},
            "env_from_args": {"TAPIS_TOKEN": "tapis_token"}}
    flows["cfg-a"]["steps"][0]["etl_process_id"] = client.post("/transform-specs", json=body).json()["id"]
    flows["cfg-a"]["outputs"] = [{"step": 1, "output": 1}, {"step": 1, "value": "rows"}]
    value = {"from": {"node": "a", "output": 1}, "to": {"node": "b", "input": "in:clean"}}
    assert codes(graph(links=[value])) == ["GRAPH_LINK_INCOMPATIBLE"]


def test_a_node_that_pauses_is_refused(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-a"]["steps"][0]["pause_after"] = True
    monkeypatch.setattr(main_module.settings, "flow_pause_enabled", True)
    found = problems_of(graph())
    assert [(p["code"], p["node"]) for p in found] == [("GRAPH_NODE_PAUSES", "a")]


def test_a_graph_over_the_step_limit_is_refused(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    monkeypatch.setattr(main_module.settings, "graph_max_steps", 1)
    assert "GRAPH_TOO_LARGE" in codes(graph())


def test_keys_kinds_and_flows_are_checked_together(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    nodes = [node("a", "cfg-a"), node("a", "cfg-b"), node("c", "cfg-a", kind="dataset"), node("d", "no-such-flow")]
    assert sorted(codes(graph(nodes=nodes, links=[]))) == [
        "FLOW_NOT_FOUND", "GRAPH_DUPLICATE_NODE_KEY", "GRAPH_NODE_KIND_UNSUPPORTED"]
    assert client.post("/plans/graph", headers=AUTH, json={
        "nodes": [node("A", "cfg-a")], "links": []}).status_code == 422  # not a valid key


def test_a_node_that_cannot_be_planned_is_named(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    found = problems_of(graph(nodes=[node("a", "cfg-a"), two_nodes()[1]]))
    assert [(p["code"], p["node"]) for p in found] == [("FLOW_INPUT_NOT_BOUND", "a")]
    assert found[0]["detail"]["inputs"] == ["in:corpus"]


# --- a check with gaps ----------------------------------------------------------

def test_a_check_with_an_unbound_input_answers_the_gap_and_still_checks_the_rest(pieces, monkeypatch):
    """A graph may be saved before every dataset is bound: the check names the gap and goes on."""
    graph_flows(pieces, monkeypatch)
    response = graph(check_only=True, nodes=[node("a", "cfg-a"), two_nodes()[1]])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["plan_id"] is None
    assert body["gaps"] == [{"node": "a", "input": "in:corpus"}]


def test_a_check_with_a_gap_still_reports_a_link_that_does_not_fit(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    found = problems_of(graph(
        check_only=True,
        links=[{**LINK, "to": {"node": "b", "input": "in:lexicon"}}],
        nodes=[node("a", "cfg-a"),
               node("b", "cfg-b", inputs={"in:clean": data_object("clean", "tapis://sys/c")})]))
    assert sorted((p["code"], p.get("node")) for p in found) == [
        ("FLOW_INPUT_NOT_BOUND", "a"), ("GRAPH_LINK_INCOMPATIBLE", "b")]


def test_a_plan_still_refuses_an_unbound_input(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    assert codes(graph(nodes=[node("a", "cfg-a"), two_nodes()[1]])) == ["FLOW_INPUT_NOT_BOUND"]


def test_a_check_with_nothing_missing_answers_no_gaps(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    response = graph(check_only=True)
    assert response.status_code == 200, response.text
    assert response.json()["gaps"] == []


def optional_lexicon_b(pieces, monkeypatch):
    """Flow B reads its lexicon as a location handed to a setting, and the lexicon is optional."""
    scorer = register("score-at", ["clean"], ["counts"], settings_=["lexicon_uri"])
    return graph_flows(pieces, monkeypatch, **{"cfg-b": {
        "configuration_id": "cfg-b", "label": "score", "parameters": [], "thread_bindings": {},
        "inputs": [{"id": "in:clean", "optional": False}, {"id": "in:lexicon", "optional": True}],
        "outputs": [{"step": 1, "output": 1}],
        "steps": [{"position": 1, "etl_process_id": scorer, "settings": {},
                   "wires": [from_input("in:clean", 1),
                             {"to": {"setting": "lexicon_uri"}, "from": {"flow_input": "in:lexicon"}}]}]}})


def test_an_optional_input_left_empty_is_not_a_gap_and_the_graph_plans(pieces, monkeypatch):
    optional_lexicon_b(pieces, monkeypatch)
    nodes = [two_nodes()[0], node("b", "cfg-b")]
    checked = graph(check_only=True, nodes=nodes)
    assert checked.status_code == 200, checked.text
    assert checked.json()["gaps"] == []
    planned = graph(nodes=nodes)
    assert planned.status_code == 200, planned.text
    assert planned.json()["plan_json"]["steps"][1]["wires"] == [
        {"to": {"input": 1}, "from": {"step": 1, "output": 1}}]


def test_an_optional_input_given_data_in_a_graph_feeds_its_setting(pieces, monkeypatch):
    optional_lexicon_b(pieces, monkeypatch)
    lexicon = data_object("lexicon", "tapis://sys/lexicon.json")
    response = graph(nodes=[two_nodes()[0], node("b", "cfg-b", inputs={"in:lexicon": lexicon})])
    assert response.status_code == 200, response.text
    wires = response.json()["plan_json"]["steps"][1]["wires"]
    assert wires[1]["to"] == {"setting": "nb__lexicon_uri"} and "arg" in wires[1]["from"]


def test_an_optional_input_linked_from_an_earlier_node_reads_its_output(pieces, monkeypatch):
    optional_lexicon_b(pieces, monkeypatch)
    response = graph(nodes=[two_nodes()[0], node("b", "cfg-b")],
                     links=[LINK, {"from": {"node": "a", "output": 0}, "to": {"node": "b", "input": "in:lexicon"}}])
    assert response.status_code == 200, response.text
    wires = response.json()["plan_json"]["steps"][1]["wires"]
    assert wires[1] == {"to": {"setting": "nb__lexicon_uri"}, "from": {"step": 1, "output": 1}}


# --- the digest -----------------------------------------------------------------

def digest_of(**changes):
    response = graph(check_only=True, **changes)
    assert response.status_code == 200, response.text
    return response.json()["graph"]["digest"]


def test_the_digest_follows_what_the_plan_is_made_of(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    corpus = data_object("corpus", "tapis://sys/docs")
    lexicon = data_object("lexicon", "tapis://sys/lexicon.csv")
    same = digest_of(nodes=two_nodes(corpus, lexicon))
    assert digest_of(nodes=two_nodes(corpus, lexicon)) == same
    assert digest_of(nodes=two_nodes(data_object("corpus", "tapis://sys/docs"), lexicon)) != same  # data object id
    # the same object, at another place
    from app.store import STORE
    STORE.data_object[lexicon]["resource_uri"] = "tapis://sys/elsewhere.csv"
    assert digest_of(nodes=two_nodes(corpus, lexicon)) != same
    STORE.data_object[lexicon]["resource_uri"] = "tapis://sys/lexicon.csv"
    assert digest_of(nodes=two_nodes(corpus, lexicon)) == same
    # the flow's own row
    flows["cfg-b"]["steps"][0]["settings"] = {"top_n": "30"}
    assert digest_of(nodes=two_nodes(corpus, lexicon)) != same


def test_the_digest_follows_the_region(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-a"]["thread_bindings"] = {"region": {"input": "in:corpus"}}
    lexicon = data_object("lexicon", "tapis://sys/lexicon.csv")

    def digest(bbox):
        region = {"input": "in:corpus", "source": {"kind": "bbox", "bbox": bbox}}
        response = graph(check_only=True, nodes=[node("a", "cfg-a", region=region), two_nodes(None, lexicon)[1]])
        assert response.status_code == 200, response.text
        return response.json()["graph"]["digest"]
    assert digest([-98, 29, -97, 30]) == digest([-98, 29, -97, 30])
    assert digest([-98, 29, -97, 30]) != digest([-98, 29, -96, 30])


def test_the_digest_follows_the_links(pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    corpus = data_object("corpus", "tapis://sys/docs")
    clean = data_object("clean", "tapis://sys/clean")
    lexicon = data_object("lexicon", "tapis://sys/lexicon.csv")
    linked = digest_of(nodes=two_nodes(corpus, lexicon))
    unlinked = digest_of(nodes=[two_nodes(corpus, lexicon)[0],
                                node("b", "cfg-b", inputs={"in:clean": clean, "in:lexicon": lexicon})], links=[])
    assert linked != unlinked


def test_the_digest_follows_the_settings_defaults(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    corpus = data_object("corpus", "tapis://sys/docs")
    lexicon = data_object("lexicon", "tapis://sys/lexicon.csv")
    before = digest_of(nodes=two_nodes(corpus, lexicon))
    flows["cfg-b"]["steps"][0]["settings"] = {"top_n": "99"}
    assert digest_of(nodes=two_nodes(corpus, lexicon)) != before


def test_the_digest_follows_collection_files(pieces, monkeypatch):
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-a"]["thread_bindings"] = {"collections": ["in:corpus"]}

    def files(*names):
        return {"in:corpus": {"label": "docs", "resources": [
            {"name": n, "url": f"https://example.org/{n}"} for n in names]}}
    lexicon = data_object("lexicon", "tapis://sys/lexicon.csv")

    def digest(*names):
        response = graph(check_only=True, nodes=[node("a", "cfg-a", collections=files(*names)),
                                                 two_nodes(None, lexicon)[1]])
        assert response.status_code == 200, response.text
        return response.json()["graph"]["digest"]
    assert digest("one.txt") == digest("one.txt")
    assert digest("one.txt") != digest("one.txt", "two.txt")
