"""A graph run's tasks report how they went and exit 0, so one failed node skips what depends
on it and nothing else; the run view reads that report first."""
from __future__ import annotations

import json
import os
import sys
import types

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402

from app import gather_piece, graph_run, poller, tapis  # noqa: E402
from app.app_piece import app_piece_code  # noqa: E402
from app.stored_source import runnable_code  # noqa: E402
from test_graph_pipeline import tasks_of  # noqa: E402
from test_graph_plan import data_object, fresh, graph, graph_flows, node, pieces  # noqa: E402

__all__ = ["fresh", "pieces"]


def four_nodes(monkeypatch, pieces):
    """a feeds b and c; d stands alone."""
    flows = graph_flows(pieces, monkeypatch)
    flows["cfg-c"] = {**flows["cfg-b"], "configuration_id": "cfg-c"}
    flows["cfg-d"] = {**flows["cfg-a"], "configuration_id": "cfg-d"}
    lexicon = data_object("lexicon", "tapis://sys/lexicon.csv")
    nodes = [
        node("a", "cfg-a", inputs={"in:corpus": data_object("corpus", "tapis://sys/docs")}),
        node("b", "cfg-b", inputs={"in:lexicon": lexicon}),
        node("c", "cfg-c", inputs={"in:lexicon": lexicon}),
        node("d", "cfg-d", inputs={"in:corpus": data_object("corpus", "tapis://sys/other")}),
    ]
    links = [{"from": {"node": "a", "output": 0}, "to": {"node": key, "input": "in:clean"}} for key in ("b", "c")]
    response = graph(nodes=nodes, links=links)
    assert response.status_code == 200, response.text
    return response.json()["plan_json"]


def test_every_task_reports_an_outcome_and_waits_on_the_outcomes_it_depends_on(monkeypatch, pieces):
    tasks, _ = tasks_of(four_nodes(monkeypatch, pieces))
    assert len(tasks) == 4
    for task_id, task in tasks.items():
        assert task["output"]["outcome"] == {"type": "string"}
        waits = [dep["id"] for dep in task.get("depends_on", [])]
        upstream = {name: value["value_from"]["task_output"] for name, value in task["input"].items()
                    if name.startswith("UPSTREAM_")}
        # UPSTREAM_<n> is the outcome of the n-th task it waits for
        assert upstream == {f"UPSTREAM_{n}": {"task_id": dep, "output_id": "outcome"} for n, dep in enumerate(waits)}, task_id
        assert "UPSTREAM_0" in task["code"] if waits else True
    first = "na__step-1-unit_convert"
    assert [dep["id"] for dep in tasks["nb__step-2-unit_convert"]["depends_on"]] == [first]
    assert [dep["id"] for dep in tasks["nc__step-3-unit_convert"]["depends_on"]] == [first]
    assert "depends_on" not in tasks["nd__step-4-unit_convert"] and "depends_on" not in tasks[first]


def test_a_single_flow_task_has_no_outcome():
    from test_graph_plan import GOLDEN
    pipeline = json.loads(GOLDEN.read_text())["pipeline"]
    assert not any("outcome" in task.get("output", {}) or "UPSTREAM_0" in task.get("input", {})
                   for task in pipeline["tasks"])


# --- the generated code, run against a stand-in for the Workflows context --------------

@pytest.fixture
def run(monkeypatch, capsys):
    def _run(code, inputs):
        outputs = {}
        ctx = types.SimpleNamespace(get_input=inputs.get, set_output=outputs.__setitem__)
        runtime = types.ModuleType("owe_python_sdk.runtime")
        runtime.execution_context = ctx
        monkeypatch.setitem(sys.modules, "owe_python_sdk", types.ModuleType("owe_python_sdk"))
        monkeypatch.setitem(sys.modules, "owe_python_sdk.runtime", runtime)
        capsys.readouterr()
        with pytest.raises(SystemExit) as stopped:
            exec(compile(code, "piece.py", "exec"), {"__name__": "__main__"})
        lines = [line for line in capsys.readouterr().out.splitlines() if line.strip()]
        return stopped.value.code, outputs, json.loads(lines[-1])
    return _run


OK = "def run(inputs):\n    return 'tapis://sys/out'\n"
BOOM = "def run(inputs):\n    raise ValueError('bad rows at line 3')\n"
IDS = {"outputs": {"1": "result"}, "values": {}}


def code(source, **over):
    return runnable_code(source, "run", ["SOURCE_1", "UPSTREAM_0"], IDS, outcome=True, **over)


def test_a_piece_that_works_reports_ok_and_exits_zero(run):
    exit_code, outputs, last = run(code(OK), {"UPSTREAM_0": "ok"})
    assert exit_code == 0 and outputs == {"result": "tapis://sys/out", "outcome": "ok"}
    assert last == {"status": "ok", "svo_flow_outputs": {"result": "tapis://sys/out"}}


def test_a_piece_that_raises_reports_the_error_without_a_traceback_and_exits_zero(run):
    exit_code, outputs, last = run(code(BOOM), {"UPSTREAM_0": "ok"})
    assert exit_code == 0 and outputs == {"outcome": "error"}
    assert last == {"status": "error", "message": "ValueError: bad rows at line 3", "svo_flow_outputs": {}}


@pytest.mark.parametrize("source", [
    "import sys\n\n\ndef run(inputs):\n    sys.exit(3)\n",
    "import a_module_that_does_not_exist\n\n\ndef run(inputs):\n    return 'x'\n",
    "raise SystemExit('stop')\n\n\ndef run(inputs):\n    return 'x'\n"])
def test_an_exit_or_an_import_time_error_in_an_entrypoint_piece_is_reported_and_exits_zero(run, source):
    exit_code, outputs, last = run(code(source), {"UPSTREAM_0": "ok"})
    assert exit_code == 0 and outputs == {"outcome": "error"}
    assert last["status"] == "error" and last["svo_flow_outputs"] == {} and last["message"]


def test_a_piece_that_exits_zero_in_an_entrypoint_piece_is_not_an_error(run):
    exit_code, outputs, last = run(code("import sys\nsys.exit(0)\n\n\ndef run(inputs):\n    return 'x'\n"), {"UPSTREAM_0": "ok"})
    assert exit_code == 0 and last["status"] == "ok" and outputs["outcome"] == "ok"


def test_a_task_whose_upstream_did_not_succeed_skips_and_never_calls_the_piece(run):
    called = "def run(inputs):\n    raise AssertionError('must not be called')\n"
    for outcome in ("error", "skipped_upstream", None):
        exit_code, outputs, last = run(code(called), {"UPSTREAM_0": outcome})
        assert exit_code == 0 and outputs == {"outcome": "skipped_upstream"}
        assert last == {"status": "skipped_upstream", "svo_flow_outputs": {}}


def test_a_task_that_waits_for_nothing_runs(run):
    exit_code, outputs, _ = run(runnable_code(OK, "run", ["SOURCE_1"], IDS, outcome=True), {})
    assert exit_code == 0 and outputs["outcome"] == "ok"


def test_the_runners_token_is_not_put_in_an_error_message(run):
    source = "def run(inputs):\n    raise RuntimeError('rejected ' + inputs['TAPIS_TOKEN'])\n"
    text = runnable_code(source, "run", ["TAPIS_TOKEN", "UPSTREAM_0"], IDS, outcome=True)
    _, _, last = run(text, {"TAPIS_TOKEN": "secret-token-123", "UPSTREAM_0": "ok"})
    assert "secret-token-123" not in json.dumps(last) and "***" in last["message"]


def test_a_script_with_no_entrypoint_is_wrapped_too(run):
    script = "from owe_python_sdk.runtime import execution_context as ctx\nctx.set_output('result', 'done')\n"
    text = runnable_code(script, None, ["UPSTREAM_0"], outcome=True)
    assert run(text, {"UPSTREAM_0": "ok"})[1] == {"result": "done", "outcome": "ok"}
    assert run(runnable_code("raise KeyError('x')\n", None, [], outcome=True), {})[1] == {"outcome": "error"}
    assert run(text, {"UPSTREAM_0": "error"})[1] == {"outcome": "skipped_upstream"}


# --- a task that fails or skips sets every output, so what reads it can start and skip -----

DECLARED = {"result": {"type": "string"}, "frames_uri": {"type": "string"}, "outcome": {"type": "string"}}
HEADER = "# --- written by the SVO adapter: a task that fails or skips still sets every output it declares ---"


def graph_task(text):
    task = {"id": "t", "type": "function", "output": dict(DECLARED), "code": text}
    tapis._fill_outputs_unless_ok([task])
    return task


def test_a_failed_or_skipped_graph_task_still_sets_every_output_it_declares(run):
    # Workflows refuses to start a task whose input reads an output that was never set, and
    # one refused task stops the whole pipeline: the reader must get an empty value instead.
    exit_code, outputs, last = run(graph_task(code(BOOM))["code"], {"UPSTREAM_0": "ok"})
    assert exit_code == 0 and outputs == {"frames_uri": "", "result": "", "outcome": "error"}
    assert last["status"] == "error" and last["svo_flow_outputs"] == {}
    _, outputs, _ = run(graph_task(code(BOOM))["code"], {"UPSTREAM_0": "error"})
    assert outputs == {"frames_uri": "", "result": "", "outcome": "skipped_upstream"}


def test_a_task_that_reports_ok_without_an_output_is_not_given_an_empty_one(run):
    # Its reader is left to stop the pipeline, as before: a missing value is never handed on as "".
    exit_code, outputs, last = run(graph_task(code(OK))["code"], {"UPSTREAM_0": "ok"})
    assert exit_code == 0 and outputs == {"result": "tapis://sys/out", "outcome": "ok"}
    assert last == {"status": "ok", "svo_flow_outputs": {"result": "tapis://sys/out"}}


def test_an_output_set_after_the_failure_is_reported_keeps_its_value(run):
    # The model task reports its error first and then hands on the token it ends with.
    text = ("from owe_python_sdk.runtime import execution_context as _ctx\n"
            "_ctx.set_output('outcome', 'error')\n_ctx.set_output('frames_uri', 'live')\n"
            "print('{\"status\": \"error\"}')\nraise SystemExit(0)\n")
    _, outputs, _ = run(graph_task(text)["code"], {})
    assert outputs == {"outcome": "error", "result": "", "frames_uri": "live"}


def test_every_graph_task_carries_the_fill_and_reads_only_outputs_that_exist(monkeypatch, pieces):
    tasks, _ = tasks_of(four_nodes(monkeypatch, pieces))
    for task_id, task in tasks.items():
        first = tapis._FILL_OUTPUTS_UNLESS_OK.replace("__OUTPUT_IDS__", json.dumps(sorted(task["output"])))
        assert task["code"].startswith(first) and task["code"].count(HEADER) == 1, task_id
        compile(task["code"], task_id, "exec")
        for value in task["input"].values():
            source = (value.get("value_from") or {}).get("task_output")
            if source:
                assert source["output_id"] in tasks[source["task_id"]]["output"], (task_id, source)


def test_a_pipeline_of_one_flow_is_left_to_stop_at_a_failed_task():
    from test_graph_plan import GOLDEN
    plan = json.loads(GOLDEN.read_text())
    pipeline = tapis.generate_tapis_workflow({"id": "p", "plan_json": plan["plan_json"]})
    assert not any(HEADER in task.get("code", "") for task in pipeline["tasks"])


def test_without_outcome_the_wrapper_is_the_one_it_was():
    assert "_svo_finish" not in runnable_code(OK, "run", ["SOURCE_1"], IDS)
    assert "_svo_finish" not in runnable_code(OK, "run", ["SOURCE_1"], IDS, secret_step=2)
    text = runnable_code(OK, "run", ["SOURCE_1"], IDS, secret_step=2, outcome=True)
    compile(text, "p", "exec")
    assert "STEP_SECRET_FETCH_FAILED" in text and "_svo_sys.exit(1)" not in text


def test_app_piece_and_gather_code_report_outcomes_only_when_asked():
    spec = {"app_id": "a", "outputs": [], "upstream": ["UPSTREAM_0"], "outcome": True}
    text = app_piece_code(spec)
    compile(text, "app", "exec")
    assert "skipped_upstream" in text and "raise SystemExit(0)" in text and '"outcome", "ok"' in text
    assert "raise SystemExit(1)" not in text
    plain = app_piece_code({"app_id": "a", "outputs": []})
    assert "skipped_upstream" not in plain and "raise SystemExit(1)" in plain
    gather = gather_piece.gather_code({"gather_id": "g", "outcome": True})
    compile(gather, "gather", "exec")
    assert "raise SystemExit(0)" in gather and '"outcome", "ok"' in gather
    assert "outcome" not in gather_piece.gather_code({"gather_id": "g"})


# --- the view -------------------------------------------------------------------------

def report(status, outputs=None, **more):
    return json.dumps({"status": status, **more, "svo_flow_outputs": outputs or {}}) + "\n"


def task(task_id, stdout):
    return {"task_id": task_id, "status": "COMPLETED", "stdout": stdout, "last_message": None}


def test_a_failed_node_skips_what_depends_on_it_and_nothing_else(monkeypatch, pieces):
    plan_json = four_nodes(monkeypatch, pieces)
    detail = {"tasks": [
        task("na__step-1-unit_convert", report("error", message="ValueError: bad rows")),
        task("nb__step-2-unit_convert", report("skipped_upstream")),
        task("nc__step-3-unit_convert", report("skipped_upstream")),
        task("nd__step-4-unit_convert", report("ok", {"result": "tapis://sys/d"}))]}
    shown = graph_run.view(plan_json, detail, run_finished=True)
    assert {n["key"]: n["status"] for n in shown["nodes"]} == {
        "a": "failed", "b": "skipped", "c": "skipped", "d": "completed"}
    assert shown["nodes"][0]["message"] == "ValueError: bad rows"
    assert shown["nodes"][3]["outputs"][0]["location"] == "tapis://sys/d"
    assert graph_run.finished(shown)
    # Tapis says the run completed (every task exited 0); the run is failed, naming the node
    status, update = poller.graph_terminal(plan_json, "COMPLETED", detail)
    assert status == "failed" and "node a: ValueError: bad rows" in update["error_message"]
    assert "node d" not in update["error_message"]


def test_an_all_ok_run_stays_completed(monkeypatch, pieces):
    plan_json = four_nodes(monkeypatch, pieces)
    detail = {"tasks": [task(t, report("ok", {"result": "tapis://sys/x"})) for t in (
        "na__step-1-unit_convert", "nb__step-2-unit_convert", "nc__step-3-unit_convert", "nd__step-4-unit_convert")]}
    assert poller.graph_terminal(plan_json, "COMPLETED", detail)[0] == "completed"


def test_a_report_of_an_error_beats_the_status_tapis_recorded(monkeypatch, pieces):
    plan_json = four_nodes(monkeypatch, pieces)
    for recorded in ("ACTIVE", "COMPLETED"):
        detail = {"tasks": [{**task("na__step-1-unit_convert", report("error", message="x")), "status": recorded}]}
        assert graph_run.view(plan_json, detail)["nodes"][0]["status"] == "failed"
