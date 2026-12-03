"""What a run of a graph plan looks like from outside: one entry per node, with the node's
status, its steps and where its outputs ended up.

Tapis Workflows' own bookkeeping is lossy: a task can stay recorded as active, with no
output, after the tasks that depend on it have run and finished, and a run can stay active
after every task has ended. So a node's status is read from what its tasks reported first
(the ``svo_flow_outputs`` line each step ends with, see ``flow_run``) and only then from the
status Tapis recorded:

* a step that reported is completed, unless Tapis recorded it failed or cancelled (a report
  never turns those into success; it does override active, pending and a task Tapis has no
  record of: the canary rule);
* a step that did not report, but that a step depending on it did run past (in its own node or,
  through a link, in another), is completed too (``inferred``);
* once the run is over (``run_finished``), a step Tapis still has as active and that did not
  report is failed, with the message ``task status lost``.

A location a step reported is taken only when it is a ``tapis://`` location, on a system named in
``graph_output_tapis_systems`` when that is set (empty: any system). Confining it to the node's own
folder is not possible: the outputs of an app piece live in the Tapis job archive, not in the
run folder. Whatever reuses an output later (phase 2b) verifies the location with the runner's token.
"""
from __future__ import annotations

import re
from typing import Any

from . import flow_run
from .config import settings

LOST = "task status lost"
_DONE = frozenset({"completed", "failed", "cancelled", "skipped"})
# The shape the Ensemble Manager takes a result location in.
_TAPIS_LOCATION = re.compile(r"^tapis://([A-Za-z0-9][A-Za-z0-9._-]*)/[^\s\x00-\x1f]*$")


def _steps_of(plan_json: dict[str, Any], key: str) -> list[dict[str, Any]]:
    return [step for step in plan_json.get("steps") or [] if step.get("node_key") == key]


def _node_status(statuses: list[str]) -> str:
    if "failed" in statuses:
        return "failed"
    if "cancelled" in statuses:
        return "cancelled"
    if statuses and all(status in ("completed", "skipped") for status in statuses):
        return "skipped" if all(status == "skipped" for status in statuses) else "completed"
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
        if entry["status"] not in ("failed", "cancelled") \
                and flow_run.report((tasks.get(entry["task_id"]) or {}).get("stdout")) is not None:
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


def view(plan_json: dict[str, Any], detail: dict[str, Any], *, run_finished: bool = False) -> dict[str, Any] | None:
    """The nodes of a graph run, or None when the plan is not a graph.

    ``detail`` is tapis.get_run_detail's answer; ``run_finished`` is true when the run's own
    status says it is over. A node's ``status`` is pending, running, completed, failed,
    cancelled or skipped (a node that never ran because a node linked into it did not finish).
    """
    graph = plan_json.get("graph")
    flow = plan_json.get("flow")
    if not isinstance(graph, dict) or not isinstance(flow, dict):
        return None
    tasks = {str(task.get("task_id")): task for task in detail.get("tasks") or [] if isinstance(task, dict)}
    shown_by_key: dict[str, dict[str, Any]] = {}
    for node in graph.get("nodes") or []:
        key = node["key"]
        shown_by_key[key] = flow_run.view({
            "steps": _steps_of(plan_json, key),
            "flow": {"collections": [item for item in flow.get("collections") or [] if item.get("node") == key],
                     "outputs": [item for item in flow.get("outputs") or []
                                 if isinstance(item, dict) and item.get("node") == key]},
        }, detail) or {"steps": [], "outputs": []}
    # Settled together: a link makes a step of one node wait for a step of another.
    _settle([entry for shown in shown_by_key.values() for entry in shown["steps"]], tasks, run_finished)
    nodes: list[dict[str, Any]] = []
    status_of: dict[str, str] = {}
    for node in graph.get("nodes") or []:
        key = node["key"]
        shown = shown_by_key[key]
        for output in shown["outputs"]:
            if output.get("location") is not None and not _location_accepted(output["location"]):
                output.update({"location": None, "value": None})
        status = _node_status([entry["status"] for entry in shown["steps"]])
        if run_finished and status == "pending" and any(
                status_of.get(link["from"]["node"]) in ("failed", "cancelled", "skipped")
                for link in graph.get("links") or [] if link["to"]["node"] == key):
            status = "skipped"
        status_of[key] = status
        failed = next((entry for entry in shown["steps"] if entry["status"] == "failed"), None)
        nodes.append({
            "key": key, "flow_id": node.get("flow_id"), "status": status,
            "steps": shown["steps"], "outputs": shown["outputs"],
            **({"message": failed.get("message") or "task failed"} if failed else {}),
        })
    return {"digest": graph.get("digest"), "nodes": nodes, "links": graph.get("links") or []}


def finished(shown: dict[str, Any] | None) -> bool:
    """Whether every node has ended, one way or another."""
    return bool(shown and shown["nodes"] and all(node["status"] in _DONE for node in shown["nodes"]))


def failures(shown: dict[str, Any] | None) -> list[str]:
    """One message for each node that failed or was cancelled."""
    return [f"node {node['key']}: {node.get('message') or node['status']}"
            for node in (shown or {}).get("nodes") or [] if node["status"] in ("failed", "cancelled")]
