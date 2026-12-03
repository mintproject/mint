"""What a run of a flow looks like from outside: each step's status, and where
each of the flow's outputs ended up.

Tapis Workflows reports a task's status, messages and stdout, but not the named
outputs it set. So every flow step ends by printing one JSON line,
``{"svo_flow_outputs": {<task output id>: <value>}}``, and this module reads it
back. The adapter's own wrapper prints that line last, after the piece's code
has run, so the last such line in a task's stdout is the adapter's.
"""
from __future__ import annotations

import json
from typing import Any

from . import tapis

REPORT_KEY = "svo_flow_outputs"
# A report line is a handful of ids and locations. Anything longer is not one.
_MAX_REPORT_LINE = 100_000
MAX_VALUE = 20_000
# The gather task a resumed run starts with: it fetches the edited file (flow_segments).
EDIT_GATHER_ID = "gather-edit"
_MAX_LOCATION = 2_000

_STATUS = {
    "completed": "completed", "complete": "completed", "success": "completed", "succeeded": "completed",
    "failed": "failed", "error": "failed", "terminated": "cancelled", "cancelled": "cancelled",
    "active": "running", "running": "running", "staging": "running", "submitted": "running",
    "pending": "pending", "queued": "pending", "backoff": "running", "skipped": "skipped",
}


def task_status(task: dict[str, Any] | None) -> str:
    """A task's status in the words of a run view: ``pending`` for a task Tapis has no record of."""
    return _STATUS.get(str((task or {}).get("status") or "").lower(), "pending")


def task_id(step: dict[str, Any]) -> str:
    """The pipeline task a plan step became (see tapis.generate_tapis_workflow)."""
    return tapis.step_task_id(step)


def report_payload(stdout: Any) -> dict[str, Any] | None:
    """The whole last report line of a flow step, or None when it printed none. A step of a
    graph plan puts ``status`` (``ok``, ``error`` or ``skipped_upstream``) beside the outputs,
    and a ``message`` or ``code`` when it failed."""
    if not isinstance(stdout, str):
        return None
    for line in reversed(stdout.splitlines()):
        line = line.strip()
        if not line.startswith("{") or REPORT_KEY not in line or len(line) > _MAX_REPORT_LINE:
            continue
        try:
            payload = json.loads(line)
        except Exception:  # a piece's own output: malformed or nested past what json reads
            continue
        if isinstance(payload, dict) and isinstance(payload.get(REPORT_KEY), dict):
            return payload
    return None


def report(stdout: Any) -> dict[str, Any] | None:
    """The outputs a flow step reported on its last report line, or None when it
    printed none: a task that has not finished, or one that failed, prints no report."""
    payload = report_payload(stdout)
    return payload[REPORT_KEY] if payload is not None else None


def reported_outputs(stdout: Any) -> dict[str, Any]:
    """The outputs a flow step reported on its last report line, or {}."""
    return report(stdout) or {}


def location(value: Any) -> str | None:
    """Where an output is, from what its step reported.

    A piece written for a flow reports each output's location. A piece written
    for a chain reports one summary of everything it wrote, as JSON, for the next
    piece to read; the folder it wrote to is that summary's ``output_uri``.
    """
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text.startswith("{"):
        try:
            summary = json.loads(text)
        except Exception:
            return None
        text = summary.get("output_uri") if isinstance(summary, dict) else None
        if not isinstance(text, str):
            return None
    return text if text and len(text) <= _MAX_LOCATION else None


def _edit_file(editable: dict[str, Any], value: str | None) -> str | None:
    """Where the file to edit is: the place the step's summary names under the
    editable's ``key``, else that file's name in the folder the step wrote to, else
    the output's own location (a file written by an app)."""
    summary = None
    if isinstance(value, str) and value.strip().startswith("{"):
        try:
            summary = json.loads(value)
        except Exception:
            summary = None
    key = editable.get("key")
    if isinstance(summary, dict) and isinstance(key, str) and isinstance(summary.get(key), str):
        found = summary[key]
        return found if len(found) <= _MAX_LOCATION else None
    folder = location(value)
    if folder and isinstance(summary, dict) and isinstance(editable.get("file"), str):
        return f"{folder.rstrip('/')}/{editable['file']}"
    return folder


def view(plan_json: dict[str, Any], detail: dict[str, Any], *, awaiting_edit: bool = False) -> dict[str, Any] | None:
    """Steps and outputs of a flow run, or None when the plan is not a flow.

    ``detail`` is tapis.get_run_detail's answer. A step Tapis has not started yet
    is ``pending``. An output whose step has not reported is given with no value.
    ``value`` is what the step reported; ``location`` is where the output is.

    ``awaiting_edit`` is a run stopped at its pause: the steps that have not run are
    ``waiting``, not ``pending``, and an editable output carries ``key`` (how a
    resume names it) and ``file_location`` (the file to download and edit).
    """
    flow = plan_json.get("flow")
    if not isinstance(flow, dict):
        return None
    tasks = {str(task.get("task_id")): task for task in detail.get("tasks") or [] if isinstance(task, dict)}
    by_number: dict[int, dict[str, Any]] = {}
    reported: dict[int, dict[str, Any]] = {}
    steps = []
    # A flow input that takes a collection is gathered first, by a task of the
    # adapter's own. It is shown as a step, ahead of the flow's, named by its id.
    for collection in flow.get("collections") or []:
        gather_id = str(collection.get("gather"))
        task = tasks.get(gather_id) or {}
        steps.append({
            "step": gather_id,
            "name": f"Gather {collection.get('label')}",
            "task_id": gather_id,
            "depends_on": [],
            "status": _STATUS.get(str(task.get("status") or "").lower(), "pending"),
            "message": task.get("last_message"),
        })
    if EDIT_GATHER_ID in tasks:
        task = tasks[EDIT_GATHER_ID]
        steps.append({
            "step": EDIT_GATHER_ID, "name": "Fetch the edited file", "task_id": EDIT_GATHER_ID,
            "depends_on": [], "status": _STATUS.get(str(task.get("status") or "").lower(), "pending"),
            "message": task.get("last_message"),
        })
    for step in plan_json.get("steps") or []:
        number = int(step["step"])
        task = tasks.get(task_id(step)) or {}
        by_number[number] = step
        reported[number] = reported_outputs(task.get("stdout"))
        status = _STATUS.get(str(task.get("status") or "").lower(), "pending")
        steps.append({
            "step": number,
            "name": step.get("name"),
            "task_id": task_id(step),
            # What it waits for: the gather tasks of the collections it reads, then
            # the steps it follows.
            "depends_on": [*tapis.gather_ids(step), *(step.get("depends_on") or [])],
            "status": "waiting" if awaiting_edit and status == "pending" else status,
            "message": task.get("last_message"),
        })
    outputs = []
    for declared in flow.get("outputs") or []:
        if not isinstance(declared, dict) or type(declared.get("step")) is not int:
            continue
        step = by_number.get(declared["step"])
        ids = (tapis.flow_output_ids(step) if step else None) or {"outputs": {}, "values": {}}
        if "output" in declared:
            output_id = ids["outputs"].get(str(declared["output"]))
        elif "value" in declared:
            output_id = ids["values"].get(str(declared["value"]))
        else:
            output_id = None  # a published record: reported by the publication, not here
        value = reported.get(declared["step"], {}).get(output_id) if output_id else None
        value = value if isinstance(value, str) and len(value) <= MAX_VALUE else None
        entry = {**declared, "value": value, "location": location(value)}
        if isinstance(declared.get("editable"), dict):
            entry["key"] = f"{declared['step']}:{declared.get('output')}"
            if awaiting_edit:
                entry["file_location"] = _edit_file(declared["editable"], value)
        outputs.append(entry)
    return {"configuration_id": flow.get("configuration_id"), "steps": steps, "outputs": outputs}
