"""What a run of a graph plan looks like from outside: one entry per node, with the node's
status, its steps and where its outputs ended up.

Tapis Workflows' own bookkeeping is lossy: a task can stay recorded as active, with no
output, after the tasks that depend on it have run and finished, and a run can stay active
after every task has ended. So a node's status is read from what its tasks reported first
(the ``svo_flow_outputs`` line each step ends with, see ``flow_run``) and only then from the
status Tapis recorded:

* every task of a graph plan exits 0 and reports a ``status`` on its last line (see
  ``stored_source._OUTCOME_HEAD``): ``error`` makes the step failed (with the report's message)
  and ``skipped_upstream`` makes it skipped, whatever Tapis recorded for the task, which finished;
* a step that reported ``ok`` (or reported without a status) is completed, unless Tapis recorded
  it failed or cancelled (a report never turns those into success; it does override active,
  pending and a task Tapis has no record of: the canary rule);
* a step that did not report, but that a step depending on it did run past (in its own node or,
  through a link, in another), is completed too (``inferred``);
* once the run is over (``run_finished``), a step Tapis still has as active and that did not
  report is failed, with the message ``task status lost``.

A model node is not steps but the run's one model task (``tapis.MODEL_NODE_TASK_ID``). It is read
the same way, as one step entry named ``model`` (it reports and exits 0 like a step, see
``tapis._MODEL_OUTCOME``), and its output is the location the task reported under ``result``.
The run row says more about the model's job (``health``, ``model_job_uuid``, whether Tapis
confirmed it), shown with the node as ``job``; a model that signalled its own failure is failed
before its task has ended.

An edit (``graph.edits``) stands in for one output of a node; its gather task is shown under that
SOURCE node as a step ``edit:<output index>`` (not counted in the node's own status: the node ran, or was
reused, as it always does), the output it replaces is marked ``edited`` (who recorded it, when, the dataset
and resource, the address, the sha256 of what the task fetched once it ran, and ``original_location``, where
this run's own copy of the output is), and a failed edit step fails the run (``failures``), since its readers
are skipped.

A location a step reported is taken only when it is a ``tapis://`` location, on a system named in
``graph_output_tapis_systems`` when that is set (empty: any system). Confining it to the node's own
folder is not possible: the outputs of an app piece live in the Tapis job archive, not in the
run folder. Whatever reuses an output later (phase 2b) verifies the location with the runner's token.
"""
from __future__ import annotations

import re
from typing import Any

from . import flow_run, graph_plan, graph_reuse, run_state, tapis
from .config import settings

LOST = "task status lost"
EDIT_STEP_PREFIX = "edit:"
_DONE = frozenset({"completed", "failed", "cancelled", "skipped", "reused"})
_MAX_MESSAGE = 500
# The shape the Ensemble Manager takes a result location in.
_TAPIS_LOCATION = re.compile(r"^tapis://([A-Za-z0-9][A-Za-z0-9._-]*)/[^\s\x00-\x1f]*$")


def _steps_of(plan_json: dict[str, Any], key: str) -> list[dict[str, Any]]:
    return [step for step in plan_json.get("steps") or [] if step.get("node_key") == key]


def _model_entry(node: dict[str, Any], tasks: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """The step entry of a model node: its task, which every consumer's ``depends_on`` names."""
    task = tasks.get(tapis.MODEL_NODE_TASK_ID)
    return {"step": tapis.MODEL_NODE_TASK_ID, "name": node.get("name") or "Model",
            "task_id": tapis.MODEL_NODE_TASK_ID, "depends_on": [],
            "status": flow_run.task_status(task), "message": (task or {}).get("last_message")}


def _model_outputs(plan_json: dict[str, Any], key: str, tasks: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """The output a model node files: the location its task reported, under the declared output's id and label."""
    reported = flow_run.reported_outputs((tasks.get(tapis.MODEL_NODE_TASK_ID) or {}).get("stdout"))
    value = reported.get("result")
    value = value if isinstance(value, str) and len(value) <= flow_run.MAX_VALUE else None
    return [{**declared, "value": value, "location": flow_run.location(value)}
            for declared in graph_reuse.declared_outputs(plan_json, key)]


def _node_status(statuses: list[str]) -> str:
    if "failed" in statuses:
        return "failed"
    if "cancelled" in statuses:
        return "cancelled"
    if statuses and all(status in ("completed", "skipped") for status in statuses):
        # A step that was skipped for an upstream failure skips its node, unless a step failed.
        return "skipped" if "skipped" in statuses else "completed"
    if all(status == "pending" for status in statuses):
        return "pending"
    return "running"


def _location_accepted(location: str) -> bool:
    found = _TAPIS_LOCATION.match(location)
    if not found or ".." in location.split("/"):
        return False
    systems = {name.strip() for name in settings.graph_output_tapis_systems.split(",") if name.strip()}
    return not systems or found.group(1) in systems


def _settle(entries: list[dict[str, Any]], tasks: dict[str, dict[str, Any]], run_finished: bool) -> None:
    """Apply the rules above to the step entries of the whole graph, in place. A step's
    ``depends_on`` includes the source step of a link, so a source node's last step that fed a
    completed consumer is inferred completed."""
    for entry in entries:
        payload = flow_run.report_payload((tasks.get(entry["task_id"]) or {}).get("stdout"))
        if payload is None or entry["status"] == "cancelled":
            continue
        if payload.get("status") == "error":
            text = payload.get("message") or payload.get("code") or "the piece failed"
            entry.update({"status": "failed", "message": str(text)[:_MAX_MESSAGE]})
        elif payload.get("status") == "skipped_upstream":
            entry["status"] = "skipped"
        elif entry["status"] != "failed":
            entry["status"] = "completed"
    changed = True
    while changed:
        changed = False
        for entry in entries:
            if entry["status"] in _DONE:
                continue
            if any(other["status"] == "completed" and entry["step"] in other["depends_on"] for other in entries):
                entry.update({"status": "completed", "inferred": True})
                changed = True
    if run_finished:
        for entry in entries:
            if entry["status"] == "running":
                entry.update({"status": "failed", "message": LOST})


def _is_edit_step(entry: dict[str, Any]) -> bool:
    return str(entry.get("step")).startswith(EDIT_STEP_PREFIX)


def _edit_entry(edit: dict[str, Any], tasks: dict[str, dict[str, Any]]) -> dict[str, Any]:
    gather = graph_plan.edit_gather_id(edit["node"], edit["output"])
    task = tasks.get(gather)
    return {"step": f"{EDIT_STEP_PREFIX}{edit['output']}", "name": "Fetch the edited copy", "task_id": gather,
            "depends_on": [], "status": flow_run.task_status(task), "message": (task or {}).get("last_message")}


def _edited_note(edit: dict[str, Any], original: str | None, tasks: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """What an edited output says about its edit. The sha256 is the one the edit task reported for the
    bytes it fetched (only when it ran and said so)."""
    reported = flow_run.reported_outputs((tasks.get(graph_plan.edit_gather_id(edit["node"], edit["output"])) or {}).get("stdout"))
    sha256 = reported.get("sha256")
    return {**{name: edit.get(name) for name in ("recorded_by", "recorded_at", "dataset_id", "resource_id", "url")},
            **({"sha256": sha256} if isinstance(sha256, str) and sha256 else {}),
            "original_location": original}


def _is_edited_output(edit: dict[str, Any], output: dict[str, Any]) -> bool:
    """Whether a node's output entry is the one ``edit`` replaces. A flow's output is told by the step and
    position it has in the graph, a model node's one output by its index."""
    if output.get("node") != edit["node"]:
        return False
    if edit.get("step") is None:
        return output.get("output") == edit.get("output_position")
    return output.get("step") == edit["step"] and output.get("output") == edit.get("output_position")


def _reused_node(plan_json: dict[str, Any], key: str, row: dict[str, Any]) -> dict[str, Any]:
    """A node this run did not run: the outputs an earlier run made, under the declared outputs
    this plan gives the node (matched by position, as graph_reuse does)."""
    declared = graph_reuse.declared_outputs(plan_json, key)
    earlier = [item for item in row.get("outputs_json") or [] if isinstance(item, dict)]
    return {
        "steps": [],
        "outputs": [{**item, "value": found.get("value"), "location": found.get("location")}
                    for item, found in zip(declared, earlier)],
        "reused_from": {"run_id": row.get("reused_from_run_id"), "node_key": row.get("reused_from_node_key"),
                        "completed_at": row.get("reused_from_completed_at"),
                        "reason": row.get("reuse_reason") or "identical",
                        "age_seconds": row.get("reuse_age_seconds")},
    }


def view(
    plan_json: dict[str, Any], detail: dict[str, Any], *, run_finished: bool = False,
    reused: dict[str, dict[str, Any]] | None = None, run: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """The nodes of a graph run, or None when the plan is not a graph.

    ``detail`` is tapis.get_run_detail's answer; ``run_finished`` is true when the run's own
    status says it is over. A node's ``status`` is pending, running, completed, failed,
    cancelled, skipped (a node that never ran because a task it waits for failed or did not run)
    or reused. ``reused`` holds the ``graph_run_node`` rows of the nodes this run took from an
    earlier run (see graph_reuse), by node key: they have no tasks, and show as ``reused`` with
    ``reused_from`` (``run_id``, ``node_key``, ``completed_at``, ``reason`` -- ``identical``, or ``policy``
    when the node's policy waived its secret -- and ``age_seconds``, how old the earlier result was when this
    run took it) and the outputs they were given.
    ``run`` is the run's row, for what it knows of a model node's job.
    """
    reused = reused or {}
    graph = plan_json.get("graph")
    flow = plan_json.get("flow")
    if not isinstance(graph, dict) or not isinstance(flow, dict):
        return None
    tasks = {str(task.get("task_id")): task for task in detail.get("tasks") or [] if isinstance(task, dict)}
    shown_by_key: dict[str, dict[str, Any]] = {}
    for node in graph.get("nodes") or []:
        key = node["key"]
        if key in reused:
            shown_by_key[key] = _reused_node(plan_json, key, reused[key])
            continue
        if node.get("kind") == "model":
            shown_by_key[key] = {"steps": [_model_entry(node, tasks)], "outputs": _model_outputs(plan_json, key, tasks)}
            continue
        shown_by_key[key] = flow_run.view({
            "steps": _steps_of(plan_json, key),
            # An edit's gather is named for the node whose output it replaces, and shown as that node's edit step.
            "flow": {"collections": [item for item in flow.get("collections") or []
                                     if item.get("node") == key and item.get("input") != "edit"],
                     "outputs": [item for item in flow.get("outputs") or []
                                 if isinstance(item, dict) and item.get("node") == key]},
        }, detail) or {"steps": [], "outputs": []}
    # An edit's task is a step of the node whose output it replaces, unless the run took every node that
    # reads the edit from an earlier run (then the task was dropped from its pipeline).
    consumers: dict[tuple[str, int], set[str]] = {}
    for link in graph.get("links") or []:
        consumers.setdefault((link["from"]["node"], link["from"]["output"]), set()).add(link["to"]["node"])
    edited = [edit for edit in graph.get("edits") or []
              if not consumers.get((edit["node"], edit["output"]), set()) <= set(reused)]
    for edit in edited:
        if edit["node"] in shown_by_key:
            shown_by_key[edit["node"]]["steps"].append(_edit_entry(edit, tasks))
    # A step that reads the model waits for its task, as for a step of another node.
    readers = {step["step"] for step in plan_json.get("steps") or []
               if any("model" in (wire.get("from") or {}) for wire in step.get("wires") or [])}
    entries = [entry for shown in shown_by_key.values() for entry in shown["steps"]]
    for entry in entries:
        if entry["step"] in readers:
            entry["depends_on"] = [*entry["depends_on"], tapis.MODEL_NODE_TASK_ID]
    # A step that reads an edit waits for it: its gather task is named by the edit step.
    edit_steps = {entry["task_id"]: entry["step"] for entry in entries if _is_edit_step(entry)}
    for entry in entries:
        entry["depends_on"] = [edit_steps.get(dep, dep) for dep in entry["depends_on"]]
    # Settled together: a link makes a step of one node wait for a step of another.
    _settle(entries, tasks, run_finished)
    nodes: list[dict[str, Any]] = []
    status_of: dict[str, str] = {}
    for node in graph.get("nodes") or []:
        key = node["key"]
        shown = shown_by_key[key]
        for output in shown["outputs"]:
            if output.get("location") is not None and not _location_accepted(output["location"]):
                output.update({"location": None, "value": None})
        own_steps = [entry for entry in shown["steps"] if not _is_edit_step(entry)]
        for edit in edited:
            for output in shown["outputs"]:
                if _is_edited_output(edit, output):
                    output["edited"] = _edited_note(edit, output.get("location"), tasks)
        status = "reused" if key in reused else _node_status([entry["status"] for entry in own_steps])
        if run_finished and status == "pending" and any(
                status_of.get(link["from"]["node"]) in ("failed", "cancelled", "skipped")
                for link in graph.get("links") or [] if link["to"]["node"] == key):
            status = "skipped"
        status_of[key] = status
        failed = next((entry for entry in own_steps if entry["status"] == "failed"), None)
        job = None
        if node.get("kind") == "model" and run is not None and key not in reused:
            job = {"uuid": run.get("model_job_uuid"), "verified": bool(run.get("model_job_verified")),
                   "health": run.get("health")}
            if status in ("pending", "running") and run.get("health") == run_state.HEALTH_REPORTED_FAILED:
                # The model said it failed (its last signal) before its task ended.
                shown["steps"][0].update({"status": "failed", "message": "the model reported a failure"})
                status, failed = "failed", shown["steps"][0]
        nodes.append({
            "key": key,
            **({"kind": "model", "configuration_id": node.get("configuration_id")} if node.get("kind") == "model"
               else {"flow_id": node.get("flow_id")}),
            "status": status,
            "steps": shown["steps"], "outputs": shown["outputs"],
            **({"job": job} if job is not None else {}),
            **({"message": failed.get("message") or "task failed"} if failed else {}),
            **({"reused_from": shown["reused_from"]} if key in reused else {}),
        })
    return {"digest": graph.get("digest"), "nodes": nodes, "links": graph.get("links") or []}


def finished(shown: dict[str, Any] | None) -> bool:
    """Whether every node has ended, one way or another."""
    return bool(shown and shown["nodes"] and all(node["status"] in _DONE for node in shown["nodes"]))


def failures(shown: dict[str, Any] | None) -> list[str]:
    """One message for each node that failed or was cancelled, and for each edit that was refused (the
    nodes that read it were skipped, so the run did not do what it was asked to)."""
    found = [f"node {node['key']}: {node.get('message') or node['status']}"
             for node in (shown or {}).get("nodes") or [] if node["status"] in ("failed", "cancelled")]
    found += [f"node {node['key']}: edit of output {str(step['step'])[len(EDIT_STEP_PREFIX):]}: "
              f"{step.get('message') or step['status']}"
              for node in (shown or {}).get("nodes") or [] for step in node["steps"]
              if _is_edit_step(step) and step["status"] in ("failed", "cancelled")]
    return found
