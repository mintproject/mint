"""The tasks after an app step take the token that step ends with, not the run's starting
token, which a long queue outlives (see tapis._hand_on_app_tokens)."""
from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.tapis import APP_TOKEN_OUTPUT, _hand_on_app_tokens  # noqa: E402

START = {"type": "string", "value_from": {"args": "tapis_token"}}


def function(task_id, *deps, token=START):
    task = {"id": task_id, "type": "function", "input": {"SOURCE_1": {"type": "string"}}}
    if token is not None:
        task["input"]["TAPIS_TOKEN"] = dict(token)
    if deps:
        task["depends_on"] = [{"id": dep} for dep in deps]
    return task


def from_app(task_id):
    return {"type": "string", "value_from": {"task_output": {"task_id": task_id, "output_id": APP_TOKEN_OUTPUT}}}


def test_a_step_right_after_an_app_step_takes_its_token():
    tasks = [function("app"), function("ingest", "app")]
    _hand_on_app_tokens(tasks, {"app"})
    assert tasks[1]["input"]["TAPIS_TOKEN"] == from_app("app")
    assert tasks[1]["depends_on"] == [{"id": "app"}]


def test_a_step_further_down_takes_the_nearest_app_steps_token_and_names_it():
    # The graph shape of the failed run: transcribe -> ingest -> score -> map.
    tasks = [function("gather"), function("transcribe", "gather"), function("ingest", "transcribe"),
             function("score", "ingest"), function("map", "score")]
    _hand_on_app_tokens(tasks, {"transcribe"})
    for task in tasks[2:]:
        assert task["input"]["TAPIS_TOKEN"] == from_app("transcribe"), task["id"]
    assert tasks[4]["depends_on"] == [{"id": "score"}, {"id": "transcribe"}]


def test_steps_before_or_beside_an_app_step_keep_the_starting_token():
    tasks = [function("gather"), function("app", "gather"), function("other")]
    _hand_on_app_tokens(tasks, {"app"})
    assert tasks[0]["input"]["TAPIS_TOKEN"] == START
    assert tasks[2]["input"]["TAPIS_TOKEN"] == START


def test_an_app_step_after_another_keeps_its_own_token_input():
    # It fetches a live token from the keeper itself when it starts late.
    tasks = [function("app1"), function("app2", "app1")]
    _hand_on_app_tokens(tasks, {"app1", "app2"})
    assert tasks[1]["input"]["TAPIS_TOKEN"] == START


def test_a_token_already_handed_on_or_absent_is_left_alone():
    model_token = {"type": "string", "value_from": {"task_output": {"task_id": "model", "output_id": "token"}}}
    tasks = [function("app"), function("after_model", "app", token=model_token),
             function("no_token", "app", token=None), {"id": "job", "type": "tapis_job", "depends_on": [{"id": "app"}]}]
    _hand_on_app_tokens(tasks, {"app"})
    assert tasks[1]["input"]["TAPIS_TOKEN"] == model_token
    assert "TAPIS_TOKEN" not in tasks[2]["input"]
    assert "input" not in tasks[3]


def test_no_app_step_changes_nothing():
    tasks = [function("a"), function("b", "a")]
    before = [dict(task, input=dict(task["input"])) for task in tasks]
    _hand_on_app_tokens(tasks, set())
    assert tasks == before
