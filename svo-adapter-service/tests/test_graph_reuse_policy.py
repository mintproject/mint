"""Phase 2b-2: a node's reuse policy (the default a secret gives, the explicit overrides, the one reason a
policy may waive), the reasons an identity is incomplete, E5 (another person's runs are never reused) and
E6 (what a node sends out, and the acceptance it needs)."""
from __future__ import annotations

import asyncio
import copy
import json
import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402

from app import graph_reuse, graph_run  # noqa: E402
from app import main as main_module  # noqa: E402
from app.config import settings  # noqa: E402
from app.store import STORE, InMemoryHasura  # noqa: E402
from test_flow_pause import CODE as STORED_CODE  # noqa: E402
from test_flow_routes import AUTH, V, client  # noqa: E402
from test_graph_model_node import MODEL_LINK, graph_nodes, model_spec  # noqa: E402
from test_graph_pipeline import refusal, submit  # noqa: E402
from test_graph_plan import LINK, fresh, graph, graph_flows, pieces, problems_of  # noqa: E402
from test_graph_reuse import NODES, OUT_A, THREAD, a_outputs, end_run, task_ids, world  # noqa: E402
from app.stored_source import approval_sha256  # noqa: E402

__all__ = ["fresh", "pieces", "world", "model_spec"]

VALUE = "SENTINEL-reuse-key-91"
SENDS = [{"service": "A scoring service", "what": "Passages of your documents"}]
OUT_B = "tapis://sys/runs/two/nb/outputs"


@pytest.fixture
def sworld(world, monkeypatch):
    """The two-node world of the reuse tests, with node a a piece that calls a service with the runner's
    secret ``scorer`` (and says what it sends), which the runner has stored."""
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    monkeypatch.setattr(settings, "secrets_encryption_keys", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "step_secret_key", "step-secret-test-key-0123456789-abcdef")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    body = {"name": "scorer", "method": "tapis_function", "transform_type": "etl_process",
            "contracts": [{"role": "input", "standard_variable_uri": V + "corpus"},
                          {"role": "output", "standard_variable_uri": V + "clean"}],
            "env_from_args": {"TAPIS_TOKEN": "tapis_token"},
            "metadata": {"source": {"language": "python", "code": STORED_CODE, "entrypoint": "run"}},
            "secrets": [{"name": "scorer", "label": "Scorer", "env": {"SCORE_KEY": "api_key"}}],
            "sends_data_to": SENDS}
    spec_id = client.post("/transform-specs", json=body).json()["id"]
    row = STORE.transform_spec[spec_id]
    row.update(owner_username="bob", visibility="public")
    row["approved_source_sha256"] = approval_sha256(row)
    world.flows["cfg-a"]["steps"][0].update(etl_process_id=spec_id, settings={})
    stored = client.put("/secrets/scorer", headers=AUTH, json={"fields": {"api_key": VALUE}})
    assert stored.status_code == 200, stored.text
    world.there.add(OUT_B)
    return world


def plan_graph(**over):
    nodes = over.pop("nodes", NODES)
    response = graph(nodes=nodes, thread_id=THREAD, **over)
    assert response.status_code == 200, response.text
    return response.json()


def run(accepted=("a", "b"), nodes=None, **fields):
    """Plan and submit the two-node graph, as the reuse tests do, naming who accepted what."""
    body = plan_graph(nodes=NODES if nodes is None else nodes)
    sent = submit(body["plan_id"], graph_digest=body["graph"]["digest"], accepted_nodes=list(accepted), **fields)
    return sent, body


def with_policy(**policies):
    return [{**node, **({"reuse_policy": policies[node["key"]]} if node["key"] in policies else {})} for node in NODES]


def node_of(body, key):
    return next(node for node in body["graph"]["nodes"] if node["key"] == key)


def b_outputs():
    return [{"step": 2, "output": 1, "node": "b", "value": OUT_B, "location": OUT_B}]


def finish(run_id):
    end_run(run_id, "completed", a=("completed", a_outputs()), b=("completed", b_outputs()))


# --- the default, and the reasons -------------------------------------------------------

def test_a_plain_node_defaults_to_if_identical_and_a_node_with_a_secret_to_always_rerun(sworld):
    body = plan_graph()
    assert node_of(body, "a")["reuse"] == {"policy": "always_rerun", "default": "always_rerun", "reasons": ["secret"]}
    assert node_of(body, "b")["reuse"] == {"policy": "if_identical", "default": "if_identical", "reasons": []}
    # the reuse block is the response's, not the stored plan's
    assert not any("reuse" in node for node in STORE.plan[body["plan_id"]]["plan_json"]["graph"]["nodes"])


def test_an_explicit_policy_is_the_nodes_policy_and_the_default_is_still_shown(sworld):
    body = plan_graph(nodes=with_policy(a="if_identical", b="always_rerun"))
    assert node_of(body, "a")["reuse"] == {"policy": "if_identical", "default": "always_rerun", "reasons": ["secret"]}
    assert node_of(body, "b")["reuse"] == {"policy": "always_rerun", "default": "if_identical", "reasons": []}
    stored = STORE.plan[body["plan_id"]]["plan_json"]["graph"]["nodes"]
    assert {node["key"]: node.get("reuse_policy") for node in stored} == {"a": "if_identical", "b": "always_rerun"}


def test_the_static_reasons_are_secret_publishes_and_an_unpinned_app(world):
    plan_json = graph(nodes=NODES).json()["plan_json"]
    node = plan_json["graph"]["nodes"][0]

    def reasons(change):
        changed = copy.deepcopy(plan_json)
        change(changed["steps"][0])
        return graph_reuse.static_reasons(node, [changed["steps"][0]])
    assert graph_reuse.static_reasons(node, plan_json["steps"][:1]) == set()
    assert reasons(lambda step: step.update(secrets=[{"name": "k", "env": {"A": "f"}}])) == {"secret"}
    assert reasons(lambda step: step.update(transform_type=graph_reuse.tapis.PUBLISH_STEP_TYPE)) == {"publishes"}
    assert reasons(lambda step: step.update(tapis_app_id="some-app", app_version=None)) == {"unpinned_app"}


def test_a_model_node_that_binds_a_secret_defaults_to_always_rerun(pieces, model_spec, monkeypatch):
    graph_flows(pieces, monkeypatch)
    plain = plan_graph(nodes=graph_nodes(), links=[MODEL_LINK, LINK])
    assert node_of(plain, "m")["reuse"] == {"policy": "if_identical", "default": "if_identical", "reasons": []}

    async def declared(h, configuration_id):
        return {"id": configuration_id, "parameters": [{"parameter": {
            "label": "earthdata", "parameter_type": "secret", "has_accepted_values": ["password=PASSWORD"]}}]}
    monkeypatch.setattr(main_module.secrets_store, "fetch_configuration", declared)
    secret = plan_graph(nodes=graph_nodes(), links=[MODEL_LINK, LINK])
    assert node_of(secret, "m")["reuse"] == {"policy": "always_rerun", "default": "always_rerun", "reasons": ["secret"]}


def test_an_invalid_policy_is_a_plan_problem(world):
    nodes = [{**NODES[0], "reuse_policy": "sometimes"}, NODES[1]]
    found = problems_of(graph(nodes=nodes))
    assert [(p["code"], p["node"]) for p in found] == [("GRAPH_REUSE_POLICY_INVALID", "a")]


def test_the_digest_covers_the_policy_and_is_unchanged_when_there_is_none(world):
    plain = plan_graph()["graph"]["digest"]
    assert plan_graph()["graph"]["digest"] == plain
    assert plan_graph(nodes=with_policy(a="always_rerun"))["graph"]["digest"] != plain
    assert plan_graph(nodes=with_policy(a="always_rerun"))["graph"]["digest"] != \
        plan_graph(nodes=with_policy(a="if_identical"))["graph"]["digest"]
    # no policy: the node records do not carry the key, so a plan made before policies existed hashes as it did
    assert not any("reuse_policy" in node for plan in STORE.plan.values() for node in plan["plan_json"]["graph"]["nodes"]
                   if plan["plan_json"]["graph"]["digest"] == plain)


def test_the_reasons_of_an_identity_are_listed_and_the_string_format_is_kept(world):
    plan_json = graph(nodes=NODES).json()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    details = graph_reuse.node_identity_details(plan_json, resolved, "tok", lambda url, token: "fp")
    assert {key: reasons for key, (_, reasons) in details.items()} == {"a": frozenset(), "b": frozenset()}
    unknown = graph_reuse.node_identity_details(plan_json, resolved, "tok", lambda url, token: None)
    assert unknown["a"][1] == {"unfingerprinted_input"} and unknown["a"][0].startswith("incomplete:")
    assert unknown["b"][1] == {"unfingerprinted_input", "upstream_incomplete"}
    secret = copy.deepcopy(plan_json)
    secret["steps"][0]["secrets"] = [{"name": "scorer", "env": {"KEY": "api_key"}}]
    marked = graph_reuse.node_identity_details(secret, resolved, "tok", lambda url, token: "fp")
    assert marked["a"][1] == {"secret"} and marked["b"][1] == {"upstream_incomplete"}
    assert graph_reuse.node_identities(secret, resolved, "tok", lambda url, token: "fp") == {
        key: identity for key, (identity, _) in marked.items()}


# --- the policy at submit -----------------------------------------------------------------

def test_always_rerun_runs_a_node_an_identical_earlier_run_completed(world):
    first, _ = run()
    assert first.status_code == 200, first.text
    finish(first.json()["run_id"])
    world.there.add(OUT_B)
    world.sent.clear()
    # the same graph again would reuse a, and b: with a policy on a it runs, and so does b downstream of it
    second, _ = run(nodes=with_policy(a="always_rerun"), force_fresh=[])
    assert second.status_code == 200, second.text
    assert task_ids(world) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    run_id = second.json()["run_id"]
    row = STORE.graph_run_node[(run_id, "a")]
    assert row["status"] == "queued" and len(row["identity_hash"]) == 64  # the identity is still written
    # the same graph, no policy: a is reused again
    world.sent.clear()
    third, _ = run(force_fresh=["b"])
    assert third.status_code == 200 and task_ids(world) == ["nb__step-2-unit_convert"]


def test_if_identical_on_a_node_with_a_secret_runs_once_then_reuses_and_says_policy(sworld):
    w = sworld
    # the default: a runs and its identity is incomplete, so nothing matches later
    first, _ = run(accepted=("a", "b"))
    assert first.status_code == 200, first.text
    first_id = first.json()["run_id"]
    assert STORE.graph_run_node[(first_id, "a")]["identity_hash"].startswith("incomplete:")
    finish(first_id)
    w.sent.clear()
    # the first run after the switch: the earlier rows are incomplete, so a runs, with a complete identity
    second, _ = run(nodes=with_policy(a="if_identical"), force_fresh=["b"])
    assert second.status_code == 200, second.text
    second_id = second.json()["run_id"]
    identity = STORE.graph_run_node[(second_id, "a")]["identity_hash"]
    assert len(identity) == 64 and task_ids(w)[0].startswith("na__")
    finish(second_id)
    w.sent.clear()
    # the next run takes it
    third, _ = run(nodes=with_policy(a="if_identical"), force_fresh=["b"])
    assert third.status_code == 200, third.text
    third_id = third.json()["run_id"]
    assert task_ids(w) == ["nb__step-2-unit_convert"]
    row = STORE.graph_run_node[(third_id, "a")]
    assert row["status"] == "reused" and row["reused_from_run_id"] == second_id and row["identity_hash"] == identity
    (event,) = [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"
                and e["workflow_run_id"] == third_id]
    assert event["payload_json"]["reuse_reason"] == "policy" and event["payload_json"]["age_seconds"] >= 0
    # the view says why, and how old the result was
    plan_json = STORE.plan[next(p["id"] for p in STORE.plan.values()
                                if p["id"] == STORE.run[third_id]["workflow_plan_id"])]["plan_json"]
    reused = asyncio.run(graph_reuse.load_reused(InMemoryHasura(), third_id))
    shown = graph_run.view(plan_json, {"tasks": []}, reused=reused)
    from_ = next(node for node in shown["nodes"] if node["key"] == "a")["reused_from"]
    assert from_["reason"] == "policy" and from_["age_seconds"] >= 0 and from_["run_id"] == second_id
    # an identical plain node says identical
    assert not [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"
                and e["payload_json"]["reuse_reason"] == "identical"]


def test_a_node_reused_by_identity_says_identical(world):
    first, _ = run()
    run_id = first.json()["run_id"]
    end_run(run_id, "failed", a=("completed", a_outputs()), b=("failed", []))
    second, _ = run()
    (event,) = [e for e in STORE.provenance if e.get("event_type") == "graph.node.reused"
                and e["workflow_run_id"] == second.json()["run_id"]]
    assert event["payload_json"]["reuse_reason"] == "identical" and event["payload_json"]["reason"] == "identity match"
    reused = asyncio.run(graph_reuse.load_reused(InMemoryHasura(), second.json()["run_id"]))
    assert reused["a"]["reuse_reason"] == "identical" and reused["a"]["reuse_age_seconds"] > 0


def identities_with(plan_json, policy, names=("scorer",), **steps):
    changed = copy.deepcopy(plan_json)
    changed["steps"][0]["secrets"] = [{"name": name, "env": {"KEY": "api_key"}} for name in names]
    for field, value in steps.items():
        changed["steps"][0][field] = value
    resolved = main_module._validate_plan_args(changed, {}, "tok", require_required=False)
    return graph_reuse.node_identity_details(
        changed, resolved, "tok", lambda url, token: "fp", policies={"a": policy} if policy else {})


def test_the_waiver_covers_a_secret_and_nothing_else(world):
    plan_json = graph(nodes=NODES).json()["plan_json"]
    plain = identities_with(plan_json, None)["a"]
    assert plain[0].startswith("incomplete:") and plain[1] == {"secret"}
    # always_rerun waives nothing
    assert identities_with(plan_json, "always_rerun")["a"][0].startswith("incomplete:")
    waived, reasons = identities_with(plan_json, "if_identical")["a"]
    assert reasons == {"secret"} and not waived.startswith("incomplete:")
    # downstream of a waived node is complete too (it depends on a result a policy accepted)
    assert not identities_with(plan_json, "if_identical")["b"][0].startswith("incomplete:")
    # a different secret name is a different identity; the same names the same
    assert identities_with(plan_json, "if_identical", names=("scorer",))["a"][0] == waived
    assert identities_with(plan_json, "if_identical", names=("other",))["a"][0] != waived
    # an input nobody can vouch for: never waived (a publishing step and an unpinned app: the next test)
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    unfingerprinted = copy.deepcopy(plan_json)
    unfingerprinted["steps"][0]["secrets"] = [{"name": "scorer", "env": {"KEY": "api_key"}}]
    unknown = graph_reuse.node_identity_details(
        unfingerprinted, resolved, "tok", lambda url, token: None, policies={"a": "if_identical"})["a"]
    assert unknown[1] == {"secret", "unfingerprinted_input"} and unknown[0].startswith("incomplete:")


def test_a_publishing_or_unpinned_node_is_never_waived(world):
    plan_json = graph(nodes=NODES).json()["plan_json"]
    for step in ({"transform_type": graph_reuse.tapis.PUBLISH_STEP_TYPE},
                 {"tapis_app_id": "some-app", "app_version": None}):
        identity, why = identities_with(plan_json, "if_identical", **step)["a"]
        assert len(why - {"secret"}) == 1 and identity.startswith("incomplete:")


def test_a_model_secret_is_waived_only_with_names_to_record(model_spec, pieces, monkeypatch):
    graph_flows(pieces, monkeypatch)
    plan_json = graph(nodes=graph_nodes(), links=[MODEL_LINK, LINK]).json()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    task = {"node": "m", "job_definition": {"appId": "modflow6", "appVersion": "1.0.0", "fileInputs": []},
            "output_name": "Corpus"}

    def identity(names, policy="if_identical"):
        return graph_reuse.node_identity_details(
            plan_json, resolved, "tok", lambda url, token: "fp", model_task=task, model_secrets=True,
            policies={"m": policy}, model_secret_names=names)["m"]
    assert identity(["earthdata"])[0].startswith("incomplete:") is False and identity(["earthdata"])[1] == {"secret"}
    assert identity(None)[0].startswith("incomplete:") and identity([])[0].startswith("incomplete:")
    assert identity(["earthdata"], "always_rerun")[0].startswith("incomplete:")


def test_no_secret_value_reaches_an_identity_a_log_or_the_view(sworld, caplog):
    w = sworld
    with caplog.at_level("DEBUG"):
        first, _ = run(nodes=with_policy(a="if_identical"))
        assert first.status_code == 200, first.text
        finish(first.json()["run_id"])
        w.sent.clear()
        second, _ = run(nodes=with_policy(a="if_identical"), force_fresh=["b"])
        assert second.status_code == 200, second.text
    run_id = second.json()["run_id"]
    plan_json = STORE.plan[STORE.run[run_id]["workflow_plan_id"]]["plan_json"]
    reused = asyncio.run(graph_reuse.load_reused(InMemoryHasura(), run_id))
    shown = graph_run.view(plan_json, {"tasks": []}, reused=reused)
    stored = json.dumps([list(STORE.graph_run_node.values()), STORE.provenance, shown, plan_json], default=str)
    assert VALUE not in stored and VALUE not in caplog.text
    # the identity records the name of the secret, in the hash's input only
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    seen = []
    real = graph_reuse._hash
    graph_reuse._hash = lambda value: (seen.append(json.dumps(value, default=str)), real(value))[1]
    try:
        graph_reuse.node_identity_details(plan_json, resolved, "tok", lambda url, token: "fp", policies={"a": "if_identical"})
    finally:
        graph_reuse._hash = real
    text = " ".join(seen)
    assert '"waived": ["secret"]' in text and '"secret_names": ["scorer"]' in text and VALUE not in text


# --- E5: another person's runs are never reused ------------------------------------------

def test_another_persons_run_is_never_a_candidate_whatever_the_identity(world, monkeypatch):
    first, body = run()
    first_id = first.json()["run_id"]
    end_run(first_id, "failed", a=("completed", a_outputs()), b=("failed", []))
    seen = []
    real = InMemoryHasura.execute

    async def spy(self, query, variables=None):
        if "GraphReuseCandidates" in query:
            seen.append(variables)
        return await real(self, query, variables)
    monkeypatch.setattr(InMemoryHasura, "execute", spy)
    # the earlier run is another person's: the query asks for the caller's runs of this thread only, so none come back
    STORE.plan[body["plan_id"]]["plan_json"]["planned_by"] = "mallory"
    sent, _ = run()
    assert sent.status_code == 200 and task_ids(world) == ["na__step-1-unit_convert", "nb__step-2-unit_convert"]
    assert seen and all(item["contains"]["planned_by"] == "demo" and item["contains"]["graph"] == {"thread_id": THREAD}
                        for item in seen)
    assert "plan_json: {_contains: $contains}" in graph_reuse.GRAPH_REUSE_CANDIDATES


class Lying:
    """A catalog that hands back another person's completed node whatever it was asked (a filter that failed)."""

    def __init__(self, planned_by, thread=THREAD, identity=None):
        self.row = {"run_id": "run-x", "node_key": "a", "status": "completed", "identity_hash": identity,
                    "outputs_json": a_outputs(), "updated_at": "2026-12-03T10:00:00+00:00",
                    "workflow_run": {"id": "run-x", "status": "completed", "completed_at": "2026-12-03T10:00:00+00:00",
                                     "workflow_plan": {"planned_by": planned_by, "thread_id": thread}}}

    async def execute(self, query, variables=None):
        return {"adapter_graph_run_node": [self.row]}


async def exists(location):
    return True


def decided(world, who, waived=frozenset(), thread=THREAD):
    plan_json = graph(nodes=NODES, thread_id=THREAD).json()["plan_json"]
    resolved = main_module._validate_plan_args(plan_json, {}, "tok", require_required=False)
    identities = graph_reuse.node_identities(plan_json, resolved, "tok", lambda url, token: "fp")
    lying = Lying(who, thread, identities["a"])
    return asyncio.run(graph_reuse.decide(
        lying, plan_json, identities, force_fresh=set(), caller="demo", verify=exists, waived=waived))


def test_the_python_check_refuses_another_persons_row_the_query_let_through(world):
    assert "a" in decided(world, "demo")  # the check admits the caller's own
    assert decided(world, "mallory") == {}
    assert decided(world, "demo", thread="another-thread") == {}


def test_a_waived_identity_never_matches_another_person_either(world):
    plan_json = graph(nodes=NODES, thread_id=THREAD).json()["plan_json"]
    waived, _ = identities_with(plan_json, "if_identical")["a"]
    # the waiver is part of the hash input and nothing about a person is: only the planner filter keeps it apart
    identities = {"a": waived, "b": "x" * 64}
    lying = Lying("mallory", identity=waived)
    changed = copy.deepcopy(plan_json)
    changed["steps"][0]["secrets"] = [{"name": "scorer", "env": {"KEY": "api_key"}}]
    reused = asyncio.run(graph_reuse.decide(
        lying, changed, identities, force_fresh=set(), caller="demo", verify=exists, waived={"a"}))
    assert "a" not in reused
    assert "a" in asyncio.run(graph_reuse.decide(
        Lying("demo", identity=waived), changed, identities, force_fresh=set(), caller="demo", verify=exists, waived={"a"}))


# --- E6: what a node sends out -------------------------------------------------------------

def test_the_plan_lists_what_each_node_sends_and_the_node_says_it_is_unaccepted(sworld):
    body = plan_graph()
    sends = [{"node": "a", "service": SENDS[0]["service"], "what": SENDS[0]["what"], "step": 1}]
    assert body["graph"]["sends_data"] == sends
    assert node_of(body, "a")["unaccepted"]["sends_data"] == [
        {"service": SENDS[0]["service"], "what": SENDS[0]["what"], "step": 1}]
    assert node_of(body, "b")["unaccepted"]["sends_data"] == []
    # edits stay where they were, at the top of the graph, only when there are edits
    assert "edits" not in body["graph"]


def test_a_node_that_sends_data_must_be_accepted(sworld):
    refused, _ = run(accepted=("b",))
    detail = refusal(refused, 409, "GRAPH_SETTINGS_NOT_ACCEPTED")
    assert detail["nodes"]["a"]["sends_data"] == [{"service": SENDS[0]["service"], "what": SENDS[0]["what"], "step": 1}]
    assert "b" not in detail["nodes"] and not sworld.sent
    accepted, _ = run(accepted=("a", "b"))
    assert accepted.status_code == 200, accepted.text


def test_a_node_reused_in_this_run_needs_no_acceptance_for_what_it_sends(sworld):
    w = sworld
    first, _ = run(nodes=with_policy(a="if_identical"))
    assert first.status_code == 200, first.text
    finish(first.json()["run_id"])
    w.sent.clear()
    # a is taken from the first run (its policy accepts the identical result), b runs again: nothing is sent now
    second, _ = run(nodes=with_policy(a="if_identical"), accepted=("b",), force_fresh=["b"])
    assert second.status_code == 200, second.text
    assert STORE.graph_run_node[(second.json()["run_id"], "a")]["status"] == "reused"
    assert task_ids(w) == ["nb__step-2-unit_convert"]
    # unless it runs: not accepted, refused
    third, _ = run(nodes=with_policy(a="always_rerun"), accepted=("b",))
    refusal(third, 409, "GRAPH_SETTINGS_NOT_ACCEPTED")
