"""Background polling loop — checks Tapis run status for active adapter_workflow_run
rows and updates their status (and provenance) in the adapter schema.

Started as an asyncio task at application startup (see main.lifespan) whenever
SVO_ADAPTER_POLL_INTERVAL_SECONDS > 0 and demo mode is off. Two independent
halves run each tick: Tapis status polling (needs SVO_ADAPTER_TAPIS_TOKEN, or the
token keeper, which holds each flow run's own token) and
the staleness sweep (needs SVO_ADAPTER_RUN_SIGNAL_SECRETS; see run_state.py).

Design:
- Every poll_interval_seconds, query Hasura for runs in "running"/"submitting".
- For each, call tapis.get_run_status (lightweight — just the status string).
- On terminal status (COMPLETED / FAILED / etc.), call tapis.get_run_detail to
  collect per-task error messages, then update the adapter_workflow_run row.
- Emit a "run_status_polled" provenance event for every transition.
- Runs with an execution_id (owned by Ensemble Manager) are included unless
  SVO_ADAPTER_POLL_COORDINATOR_RUNS=0. The service token's account must be a
  member of the Workflows group; a run it cannot read is left unchanged. For
  those runs the poller syncs status only. Output registration stays with
  Ensemble Manager (/runs/{id}/poll).
- A success is not written when the task detail could not be read, because a
  failed child task would otherwise be recorded as "completed". It is retried
  on the next pass.
- Never raises: errors are logged and skipped; the loop keeps running.
"""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from starlette.concurrency import run_in_threadpool

from . import graph_reuse, graph_run, run_state, run_tokens
from .config import settings
from . import tapis as tapis_mod
from .result_contract import task_result
from .error_handling import safe_error_message

log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# GraphQL — self-contained so this module has no circular imports with main.py
# ---------------------------------------------------------------------------

_LIST_ACTIVE_RUNS = """
query ListActiveRuns {
  adapter_workflow_run(where: {status: {_in: ["running", "submitting"]}}) {
    id status tapis_workflow_id tapis_run_id execution_id workflow_plan_id
    health signals_armed dispatched_at started_at last_signal_at model_job_uuid
  }
}
"""

# Runs stopped at their pause: completed in the adapter's words, with the step they
# stopped after. The sweep reads only these.
_LIST_PAUSED_RUNS = """
query ListPausedRuns {
  adapter_workflow_run(where: {paused_after_step: {_is_null: false}, status: {_eq: "completed"}}) {
    id status completed_at resumed_run_id
  }
}
"""

# Which of these runs are runs of a graph plan: those that have node rows.
_LIST_GRAPH_RUNS = """
query ListGraphRuns($ids: [String!]!) {
  adapter_graph_run_node(where: {run_id: {_in: $ids}}, distinct_on: run_id) { run_id }
}
"""

# Written at submit (status queued) and on every poll of a graph run.
UPSERT_GRAPH_RUN_NODES = """
mutation UpsertGraphRunNodes($objs: [adapter_graph_run_node_insert_input!]!) {
  insert_adapter_graph_run_node(objects: $objs, on_conflict: {
    constraint: graph_run_node_pkey, update_columns: [status, outputs_json, updated_at]
  }) { affected_rows }
}
"""

_GET_RUN_STATUS = """
query GetRunStatus($id: String!) {
  adapter_workflow_run_by_pk(id: $id) { id status created_at dispatched_at completed_at }
}
"""

_UPDATE_RUN_IF = """
mutation UpdateRunIf($id: String!, $status: String!, $set: adapter_workflow_run_set_input!) {
  update_adapter_workflow_run(where: {id: {_eq: $id}, status: {_eq: $status}}, _set: $set) {
    affected_rows
  }
}
"""

_UPDATE_RUN = """
mutation UpdateRun($id: String!, $set: adapter_workflow_run_set_input!) {
  update_adapter_workflow_run_by_pk(pk_columns: {id: $id}, _set: $set) {
    id status
  }
}
"""

GET_RUN_TOKEN_STATE = """
query GetRunTokenState($id: String!) {
  adapter_workflow_run_by_pk(id: $id) {
    id status dispatched_at run_token_enc run_token_expires_at run_token_deadline_at run_token_renewals
  }
}
"""

_LIST_KEEPER_RUNS = """
query ListKeeperRuns {
  adapter_workflow_run(
    where: {status: {_in: ["running", "submitting", "cancelling"]}, run_token_enc: {_is_null: false}}
    order_by: {run_token_expires_at: asc}
  ) {
    id status dispatched_at run_token_enc run_token_expires_at run_token_deadline_at run_token_renewals
  }
}
"""

# Compare-and-set on the renewal counter so two renewers (a fetch and the
# sweep, or two replicas) cannot both store a successor for the same lineage.
_UPDATE_RUN_TOKEN_IF = """
mutation UpdateRunTokenIf($id: String!, $renewals: Int!, $set: adapter_workflow_run_set_input!) {
  update_adapter_workflow_run(where: {id: {_eq: $id}, run_token_renewals: {_eq: $renewals}}, _set: $set) {
    affected_rows
  }
}
"""

_INSERT_PROVENANCE = """
mutation Provenance($obj: adapter_provenance_event_insert_input!) {
  insert_adapter_provenance_event_one(object: $obj) { id }
}
"""

_GET_PLAN = """
query GetPlan($id: String!) {
  adapter_workflow_plan_by_pk(id: $id) {
    id target_dataset_specification_id plan_json
  }
}
"""

# EM binding mutations — local copies to avoid circular imports with main.py
_INSERT_DATA_OBJECT = """
mutation InsertDataObject($obj: adapter_data_object_insert_input!) {
  insert_adapter_data_object_one(object: $obj) { id label resource_uri }
}
"""

_UPSERT_RESOURCE = """
mutation UpsertResource($obj: resource_insert_input!) {
  insert_resource_one(object: $obj, on_conflict: {
    constraint: resource_pkey, update_columns: [name, url]
  }) { id }
}
"""

_INSERT_EXECUTION_DATA_BINDING = """
mutation InsertExecutionDataBinding($obj: execution_data_binding_insert_input!) {
  insert_execution_data_binding_one(object: $obj, on_conflict: {
    constraint: execution_data_binding_pkey, update_columns: []
  }) { execution_id model_io_id resource_id }
}
"""

# ---------------------------------------------------------------------------
# Tapis status → adapter status.  Statuses not in this map are still-in-progress
# (PENDING, STAGING_INPUTS, RUNNING, ARCHIVING) — no adapter update emitted.
# ---------------------------------------------------------------------------
_TERMINAL: dict[str, str] = {
    "COMPLETED": "completed",
    "FINISHED":  "completed",   # older Tapis tenants use FINISHED
    "NORMAL_COMPLETION": "completed",
    "FAILED":    "failed",
    "CANCELLED": "failed",
    "TERMINATED": "failed",
}


# A task in any of these states did not produce its result. A pipeline run that
# Tapis reports COMPLETED while one of its tasks is in one of them has not worked.
_FAILED_TASK_STATES = frozenset({"FAILED", "ERROR", "TERMINATED", "CANCELLED", "CANCELED"})


def _failed_task_messages(detail: dict[str, Any]) -> list[str]:
    """Extract child task failures from a Tapis run detail payload."""
    failed = []
    for task in detail.get("tasks") or []:
        if str(task.get("status") or "").strip().upper() not in _FAILED_TASK_STATES:
            continue
        task_id = task.get("task_id") or task.get("id") or "unknown-task"
        message = task.get("last_message") or task.get("stderr") or task.get("stdout") or "no detail"
        failed.append(f"{task_id}: {message}")
    return failed


def _terminal_update_set(
    tapis_status: str,
    detail: dict[str, Any] | None = None,
    *,
    now: datetime | None = None,
) -> tuple[str | None, dict[str, Any]]:
    """Map Tapis terminal status + child tasks to adapter status/update fields."""
    adapter_status = _TERMINAL.get(tapis_status.upper())
    if adapter_status is None:
        return None, {}

    detail = detail or {}
    if adapter_status == "completed" and (detail.get("tasks_error") or detail.get("run_error")):
        # Child-task failures are only visible in the task detail; without it a
        # failed run would be recorded as completed. Leave it open to retry.
        log.warning(
            "run reported %s but its task detail was unreadable (%s); not closing it",
            tapis_status, detail.get("tasks_error") or detail.get("run_error"),
        )
        return None, {}
    failed_tasks = _failed_task_messages(detail)
    _, result_error = task_result(detail)
    if result_error:
        failed_tasks.append(result_error)
    if failed_tasks:
        adapter_status = "failed"

    update_set: dict[str, Any] = {"status": adapter_status}
    if run_tokens.keeper_configured():
        # Drop the keeper's copy atomically with the status change. Gated so a
        # database without migration 1771300000035 keeps working with the keeper off.
        update_set.update(run_state.clear_token_update())
    if adapter_status == "completed":
        stamp = now or datetime.now(tz=timezone.utc)
        update_set["completed_at"] = stamp.isoformat()
    else:
        provider_message = next(
            (
                detail.get(key)
                for key in ("error", "message", "last_message", "status_message", "description")
                if detail and detail.get(key)
            ),
            None,
        )
        update_set["error_message"] = safe_error_message(
            "; ".join(failed_tasks)
            if failed_tasks
            else str(provider_message or f"Tapis workflow reported {tapis_status}")
        )
    return adapter_status, update_set


async def _auto_bind_completed_run(
    h, admin_h, run: dict[str, Any], token: str,
) -> dict[str, Any]:
    """After a run completes, attempt to auto-register its output and bind it to
    the Ensemble Manager execution stored on the run.

    Requires: run.execution_id set AND plan.target_dataset_specification_id set.
    Tries to locate the output URI from Tapis task stdout / Jobs archive path.
    Returns a summary dict; never raises.
    """
    run_id = run["id"]
    execution_id = run.get("execution_id")
    plan_id = run.get("workflow_plan_id")

    if not execution_id:
        return {"skipped": "no execution_id on run"}

    if not plan_id:
        log.warning("auto-bind: run %s has no workflow_plan_id", run_id)
        return {"skipped": "no workflow_plan_id"}

    try:
        plan_row = (await h.execute(_GET_PLAN, {"id": plan_id}))["adapter_workflow_plan_by_pk"]
    except Exception as exc:  # noqa: BLE001
        log.warning("auto-bind: could not fetch plan %s: %s", plan_id, exc)
        return {"error": f"plan fetch failed: {exc}"}

    if (plan_row or {}).get("plan_json", {}).get("orchestration_mode") == "em_deferred_post_model":
        return {"skipped": "ensemble_manager owns deferred post-model handoff"}

    ds_id = (plan_row or {}).get("target_dataset_specification_id")
    if not ds_id:
        log.warning("auto-bind: plan %s has no target_dataset_specification_id", plan_id)
        return {"skipped": "no target_dataset_specification_id"}

    # Try to find where Tapis archived the output.
    pipeline_id = run.get("tapis_workflow_id")
    run_uuid = run.get("tapis_run_id")
    output_uri: str | None = None
    if pipeline_id and run_uuid:
        try:
            output_uri = await run_in_threadpool(
                tapis_mod.get_output_uri, pipeline_id, run_uuid, token=token,
            )
        except Exception as exc:  # noqa: BLE001
            log.debug("auto-bind: get_output_uri failed for run %s: %s", run_id, exc)

    if not output_uri:
        log.warning("auto-bind: could not find output URI for run %s — manual /register-output required", run_id)
        await h.execute(_INSERT_PROVENANCE, {"obj": {
            "workflow_run_id": run_id,
            "event_type": "run_completed_output_not_found",
            "payload_json": {"execution_id": execution_id, "model_io_id": ds_id},
        }})
        return {"status": "no_output_uri", "execution_id": execution_id, "model_io_id": ds_id}

    # Register the output as a data object.
    do_id = f"auto-{run_id}"
    try:
        do_result = (await h.execute(_INSERT_DATA_OBJECT, {"obj": {
            "id": do_id,
            "label": f"Auto-registered output of run {run_id[:8]}",
            "resource_uri": output_uri,
            "source_catalog": "tapis",
        }}))["insert_adapter_data_object_one"]
    except Exception as exc:  # noqa: BLE001
        log.error("auto-bind: failed to create data object for run %s: %s", run_id, exc)
        return {"error": f"data_object insert failed: {exc}"}

    # Stamp the run's output_data_object_id.
    try:
        await h.execute(_UPDATE_RUN, {"id": run_id, "set": {"output_data_object_id": do_result["id"]}})
    except Exception as exc:  # noqa: BLE001
        log.warning("auto-bind: could not set output_data_object_id on run %s: %s", run_id, exc)

    # Upsert resource row (public MINT schema needs admin client).
    try:
        await admin_h.execute(_UPSERT_RESOURCE, {"obj": {
            "id": do_result["id"],
            "name": do_result.get("label") or do_result["id"],
            "url": output_uri,
        }})
        await admin_h.execute(_INSERT_EXECUTION_DATA_BINDING, {"obj": {
            "execution_id": execution_id,
            "model_io_id": ds_id,
            "resource_id": do_result["id"],
        }})
    except Exception as exc:  # noqa: BLE001
        log.error("auto-bind: EM binding failed for run %s: %s", run_id, exc)
        return {"error": f"EM binding failed: {exc}", "data_object_id": do_result["id"]}

    await h.execute(_INSERT_PROVENANCE, {"obj": {
        "workflow_run_id": run_id,
        "data_object_id": do_result["id"],
        "event_type": "output_bound_to_execution",
        "payload_json": {
            "execution_id": execution_id,
            "model_io_id": ds_id,
            "resource_id": do_result["id"],
            "output_uri": output_uri,
            "source": "auto_bind_poller",
        },
    }})
    log.info(
        "auto-bind: run %s → execution %s (ds_id=%s uri=%s)",
        run_id[:12], execution_id[:8], ds_id, output_uri[:60] if output_uri else "",
    )
    return {"execution_id": execution_id, "model_io_id": ds_id, "resource_id": do_result["id"]}


def graph_terminal(
    plan_json: dict[str, Any], tapis_status: str, detail: dict[str, Any], *, now: datetime | None = None,
    reused: dict[str, dict[str, Any]] | None = None,
) -> tuple[str | None, dict[str, Any]]:
    """``_terminal_update_set`` for a run of a graph plan: the same, except that a run Tapis
    reports completed while a node failed (its task reported an error, or is still recorded
    active and never reported: ``task status lost``) is failed, naming the nodes."""
    adapter_status, update = _terminal_update_set(tapis_status, detail, now=now)
    if adapter_status is None:
        return adapter_status, update
    # A task of a graph plan that fails exits 0 and says so (see graph_run), so Tapis can call
    # the run completed with a node failed: the run is failed, and names the nodes.
    lost = graph_run.failures(graph_run.view(plan_json, detail, run_finished=True, reused=reused))
    if not lost:
        return adapter_status, update
    if adapter_status == "completed":
        adapter_status, update = _terminal_update_set("FAILED", detail, now=now)
    update["error_message"] = safe_error_message("; ".join(lost))
    return adapter_status, update


async def sync_graph_nodes(h, run_id: str, shown: dict[str, Any] | None) -> None:
    """Write each node's status and outputs from the run view. Best effort: the run's
    own status does not wait on it."""
    if not shown:
        return
    stamp = datetime.now(tz=timezone.utc).isoformat()
    try:
        await h.execute(UPSERT_GRAPH_RUN_NODES, {"objs": [
            {"run_id": run_id, "node_key": node["key"], "node_kind": node.get("kind") or "flow",
             "configuration_id": node.get("flow_id") or node.get("configuration_id"),
             "status": node["status"], "outputs_json": node["outputs"], "updated_at": stamp}
            for node in shown["nodes"]]})
    except Exception as exc:  # noqa: BLE001
        log.warning("poller: could not write the nodes of run %s: %s", run_id, type(exc).__name__)


# Runs of a graph plan whose nodes were all seen finished while Tapis still had the run
# active, and when (monotonic seconds). In memory: after a restart the wait starts again.
_FINISHED_SEEN: dict[str, float] = {}


async def _close_run(
    h, run_id: str, tapis_status: str, adapter_status: str, update_set: dict[str, Any], *, inferred: bool = False,
) -> dict[str, Any] | None:
    try:
        await release_run_token(h, run_id, f"terminal:{adapter_status}")
        await h.execute(_UPDATE_RUN, {"id": run_id, "set": update_set})
        await h.execute(_INSERT_PROVENANCE, {"obj": {
            "workflow_run_id": run_id,
            "event_type": "run_status_polled",
            "payload_json": {
                "tapis_status": tapis_status,
                "adapter_status": adapter_status,
                **({"inferred": "every node of the graph had finished"} if inferred else {}),
            },
        }})
        log.info("poller: run %s → %s (tapis=%s)", run_id[:12], adapter_status, tapis_status)
        return {"run_id": run_id, "tapis_status": tapis_status, "adapter_status": adapter_status}
    except Exception as exc:  # noqa: BLE001
        log.error("poller: failed to write update for run %s: %s", run_id, exc)
        return None


async def _reconcile_graph_run(
    h, run: dict[str, Any], read, tapis_status: str, plan_json: dict[str, Any],
) -> dict[str, Any] | None:
    """A run of a graph plan: its task detail is read on every pass, since its nodes are
    written from it, and Tapis's own status is not taken alone as the truth (see graph_run)."""
    run_id = run["id"]
    terminal = _TERMINAL.get(tapis_status.upper()) is not None
    try:
        detail = await read(tapis_mod.get_run_detail)
    except Exception as exc:  # noqa: BLE001
        log.debug("poller: could not fetch task detail for run %s: %s", run_id, exc)
        detail = {"tasks_error": type(exc).__name__}
    readable = not (detail.get("tasks_error") or detail.get("run_error"))
    reused = await graph_reuse.load_reused(h, run_id)
    shown = graph_run.view(plan_json, detail, run_finished=terminal, reused=reused, run=run) if readable else None
    await sync_graph_nodes(h, run_id, shown)
    if terminal:
        _FINISHED_SEEN.pop(run_id, None)
        adapter_status, update_set = graph_terminal(plan_json, tapis_status, detail, reused=reused)
        if adapter_status is None:
            return None
        return await _close_run(h, run_id, tapis_status, adapter_status, update_set)
    if not graph_run.finished(shown):
        _FINISHED_SEEN.pop(run_id, None)
        return None
    # Every node has ended but Tapis has not closed the run. Give it a grace period first.
    first_seen = _FINISHED_SEEN.setdefault(run_id, time.monotonic())
    if time.monotonic() - first_seen < settings.graph_finish_grace_seconds:
        return None
    failed = graph_run.failures(shown)
    adapter_status, update_set = _terminal_update_set("FAILED" if failed else "COMPLETED", detail)
    if failed:
        update_set["error_message"] = safe_error_message("; ".join(failed))
    closed = await _close_run(h, run_id, tapis_status, adapter_status, update_set, inferred=True)
    if closed:
        _FINISHED_SEEN.pop(run_id, None)
    return closed


async def reconcile_run(
    h, run: dict[str, Any], token: str, *, timeout: float | None = None,
    graph_plan: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Check one active run against Tapis and close it when Tapis says it has ended.

    Returns {run_id, tapis_status, adapter_status} when the run was closed, else None
    (still active, no Tapis ids, Tapis unreachable or the task detail unreadable: the
    run is left as it was, never closed on a guess). ``timeout`` bounds each Tapis read.
    ``graph_plan`` is the plan_json of a run of a graph plan (see _reconcile_graph_run).
    """
    run_id = run["id"]
    pipeline_id = run.get("tapis_workflow_id")
    run_uuid = run.get("tapis_run_id")
    if not (pipeline_id and run_uuid):
        log.debug("poller: run %s missing pipeline_id/run_uuid, skipping", run_id)
        return None

    async def read(fn):
        call = run_in_threadpool(fn, pipeline_id, run_uuid, token=token)
        return await (asyncio.wait_for(call, timeout) if timeout else call)

    # --- status check (fast path — no task logs) -----------------------------
    try:
        tapis_status: str | None = await read(tapis_mod.get_run_status)
    except Exception as exc:  # noqa: BLE001
        log.warning("poller: Tapis unreachable for run %s: %s", run_id, type(exc).__name__)
        return None

    if not tapis_status:
        log.debug("poller: no status returned for run %s", run_id)
        return None

    if graph_plan is not None:
        return await _reconcile_graph_run(h, run, read, tapis_status, graph_plan)

    if _TERMINAL.get(tapis_status.upper()) is None:
        return None  # still active — no write needed

    # --- terminal: build the update payload ----------------------------------
    detail: dict[str, Any] = {}
    try:
        detail = await read(tapis_mod.get_run_detail)
    except Exception as exc:  # noqa: BLE001
        log.debug("poller: could not fetch task detail for run %s: %s", run_id, exc)
        detail = {"tasks_error": type(exc).__name__}
    adapter_status, update_set = _terminal_update_set(tapis_status, detail)
    if adapter_status is None:
        return None

    # --- write ---------------------------------------------------------------
    return await _close_run(h, run_id, tapis_status, adapter_status, update_set)


# What a credential change spends reconciling the caller's open runs before it is
# refused: at most this many runs, and this long, in total.
RECONCILE_MAX_RUNS = 10
RECONCILE_BUDGET_SECONDS = 20.0


async def reconcile_open_runs(h, runs: list[dict[str, Any]], token: str) -> list[dict[str, Any]]:
    """Reconcile some of ``runs`` against Tapis, with the caller's own token.

    Bounded by RECONCILE_MAX_RUNS and RECONCILE_BUDGET_SECONDS; runs past either
    bound are left untouched. Returns the transitions made.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + RECONCILE_BUDGET_SECONDS
    closed: list[dict[str, Any]] = []
    for run in runs[:RECONCILE_MAX_RUNS]:
        remaining = deadline - loop.time()
        if remaining <= 0:
            break
        update = await reconcile_run(h, run, token, timeout=remaining)
        if update:
            closed.append(update)
    return closed


async def _run_owner_token(h, run_id: str) -> str | None:
    """The live token the token keeper holds for a run, or None.

    The keeper stores the submitter's token for a run whose flow has app steps, so the
    steps can renew it. With no service token, the poller reads the run's status with it:
    the same person's run, read with the token that run already uses.
    """
    if not run_tokens.keeper_configured():
        return None
    try:
        row = (await h.execute(GET_RUN_TOKEN_STATE, {"id": run_id})).get("adapter_workflow_run_by_pk") or {}
        if not row.get("run_token_enc"):
            return None
        return run_tokens.decrypt_run_token(run_id, row["run_token_enc"])
    except Exception as exc:  # noqa: BLE001 — a run whose token cannot be read is left as it is
        log.debug("poller: no keeper token for run %s: %s", run_id[:12], type(exc).__name__)
        return None


async def poll_once(token: str | None) -> list[dict[str, Any]]:
    """Single poll pass.

    Fetches all active runs, checks each against Tapis, and writes status
    updates for any that have reached a terminal state.
    Returns a list of {run_id, tapis_status, adapter_status} dicts (one per
    transition made this pass).

    Each run is read with the service token when there is one, else with the
    token the keeper holds for that run (_run_owner_token); a run with neither
    is skipped.
    """
    from .hasura import get_client  # noqa: PLC0415 — deferred to avoid import cycle

    h = get_client(None)  # admin secret — reads + adapter-schema writes
    rows = (await h.execute(_LIST_ACTIVE_RUNS))["adapter_workflow_run"]
    if not rows:
        return []

    try:
        graph_ids = {
            row["run_id"] for row in
            (await h.execute(_LIST_GRAPH_RUNS, {"ids": [run["id"] for run in rows]})).get("adapter_graph_run_node") or []}
    except Exception as exc:  # noqa: BLE001 — a database without the table still has its other runs
        log.warning("poller: could not tell which runs are graphs: %s", type(exc).__name__)
        graph_ids = set()
    updates: list[dict[str, Any]] = []
    for run in rows:
        if run.get("execution_id") and not settings.poll_coordinator_runs:
            # Ensemble Manager polls these with the UI caller's bearer token,
            # and only while someone requests the run. Opt out of the service
            # token reading them (see poll_coordinator_runs in config).
            continue
        graph_plan = None
        if run["id"] in graph_ids:
            plan = (await h.execute(_GET_PLAN, {"id": run.get("workflow_plan_id")})).get("adapter_workflow_plan_by_pk")
            graph_plan = (plan or {}).get("plan_json") or None
        read_with = token or await _run_owner_token(h, run["id"])
        if not read_with:
            continue
        update = await reconcile_run(h, run, read_with, graph_plan=graph_plan)
        if update:
            updates.append(update)

    return updates


async def sweep_stalled(now: datetime | None = None) -> list[dict[str, Any]]:
    """Mark armed runs that have gone silent (see run_state.stall_decision).

    Writes ``health`` and ``error_message`` only; ``status`` is never touched,
    and a later signal or a /poll that sees the job alive clears the verdict.
    Needs no Tapis access, which is the point: it catches the task that never
    ran, which Tapis itself does not report.
    """
    from .hasura import get_client  # noqa: PLC0415 — deferred to avoid import cycle
    from . import run_state  # noqa: PLC0415

    now = now or datetime.now(tz=timezone.utc)
    h = get_client(None)
    rows = (await h.execute(_LIST_ACTIVE_RUNS))["adapter_workflow_run"]
    flagged: list[dict[str, Any]] = []
    for run in rows:
        decision = run_state.stall_decision(
            run, now,
            after_seconds=settings.stall_after_seconds,
            after_started_seconds=settings.stall_after_started_seconds,
        )
        if decision is None:
            continue
        phase, message = decision
        try:
            await h.execute(_UPDATE_RUN, {"id": run["id"], "set": run_state.stalled_update(message)})
            await h.execute(_INSERT_PROVENANCE, {"obj": {
                "workflow_run_id": run["id"],
                "event_type": "run.stalled",
                "payload_json": {
                    "phase": phase,
                    "dispatched_at": run.get("dispatched_at"),
                    "started_at": run.get("started_at"),
                    "last_signal_at": run.get("last_signal_at"),
                    "decided_at": now.isoformat(),
                },
            }})
        except Exception as exc:  # noqa: BLE001
            log.error("sweep: failed to mark run %s stalled: %s", run["id"], exc)
            continue
        flagged.append({"run_id": run["id"], "phase": phase})
        log.warning("sweep: run %s marked stalled (%s)", run["id"][:12], phase)
    return flagged


async def sweep_superseded_secrets() -> int:
    """Delete the retained earlier version of a piece owner's credential once no active
    run is bound to it (design D6). Returns the number deleted."""
    from .hasura import get_client  # noqa: PLC0415 — deferred to avoid import cycle
    from . import secrets as secrets_store  # noqa: PLC0415

    return await secrets_store.purge_superseded(get_client(None))


async def sweep_paused(now: datetime | None = None) -> list[str]:
    """Cancel runs left paused for an edit longer than ``flow_pause_max_days``.

    A paused run holds the thread's one open run of its flow, so one that is
    forgotten would block it. No Tapis run is open during a pause, so cancelling is
    one guarded write: it succeeds only on a run that is still ``completed``. A run
    that was resumed is left alone unless what resumed it failed (it is paused
    again). Returns the ids cancelled.
    """
    from .hasura import get_client  # noqa: PLC0415 — deferred to avoid import cycle

    now = now or datetime.now(tz=timezone.utc)
    limit = timedelta(days=max(1, int(settings.flow_pause_max_days)))
    h = get_client(None)
    cancelled: list[str] = []
    for run in (await h.execute(_LIST_PAUSED_RUNS))["adapter_workflow_run"]:
        since = run_state.parse_ts(run.get("completed_at"))
        if since is None:
            continue
        try:
            if run.get("resumed_run_id"):
                child = (await h.execute(_GET_RUN_STATUS, {"id": run["resumed_run_id"]}))["adapter_workflow_run_by_pk"]
                if child and str(child.get("status") or "") != "failed":
                    continue  # it is running or done: not paused
                # Waiting again since the continuation last failed (a child that was
                # never recorded counts as no later than the pause itself).
                stamps = [run_state.parse_ts((child or {}).get(k))
                          for k in ("completed_at", "dispatched_at", "created_at")]
                since = max([since, *[t for t in stamps if t]])
            if now - since < limit:
                continue
            claimed = await h.execute(_UPDATE_RUN_IF, {"id": run["id"], "status": "completed", "set": {
                "status": "cancelled",
                "error_message": f"Cancelled: paused for an edit for more than {limit.days} days"}})
            if (claimed.get("update_adapter_workflow_run") or {}).get("affected_rows", 0) != 1:
                continue
            await h.execute(_INSERT_PROVENANCE, {"obj": {
                "workflow_run_id": run["id"], "event_type": "run.cancelled",
                "payload_json": {"reason": "paused_too_long", "max_days": limit.days, "counted_from": since.isoformat(),
                                 "paused_at": run.get("completed_at"), "decided_at": now.isoformat()}}})
        except Exception as exc:  # noqa: BLE001
            log.error("sweep: failed to cancel paused run %s: %s", run["id"], type(exc).__name__)
            continue
        cancelled.append(run["id"])
        log.warning("sweep: paused run %s cancelled after %d days", run["id"][:12], limit.days)
    return cancelled


# ---------------------------------------------------------------------------
# Token keeper (run_tokens.py; token lifecycle design rev 2)
# ---------------------------------------------------------------------------
async def _provenance(h, run_id: str, event_type: str, payload: dict[str, Any]) -> None:
    # Keeper provenance never carries a token; assert it rather than trust callers.
    if any(run_tokens.looks_like_secret(str(v)) for v in payload.values()):
        payload = {"redacted": True}
    try:
        await h.execute(_INSERT_PROVENANCE, {"obj": {
            "workflow_run_id": run_id, "event_type": event_type, "payload_json": payload}})
    except Exception as exc:  # noqa: BLE001
        log.debug("keeper: provenance write failed for %s: %s", run_id[:12], type(exc).__name__)


async def release_run_token(h, run_id: str, reason: str, *, state: dict[str, Any] | None = None) -> bool | None:
    """Revoke the keeper's stored token (best effort) when a run ends.

    Returns None when there was nothing stored, else whether Tapis accepted
    the revoke. Clearing the columns is the caller's job so it can happen in
    the same update as the status change.
    """
    if not run_tokens.keeper_configured():
        return None
    try:
        row = state or (await h.execute(GET_RUN_TOKEN_STATE, {"id": run_id}))["adapter_workflow_run_by_pk"]
    except Exception as exc:  # noqa: BLE001
        log.debug("keeper: could not read token state for %s: %s", run_id[:12], type(exc).__name__)
        return None
    if not row or not row.get("run_token_enc"):
        return None
    try:
        token = run_tokens.decrypt_run_token(run_id, row["run_token_enc"])
    except run_tokens.RunTokenError:
        await _provenance(h, run_id, "run.token.cleared", {"reason": reason, "revoked": False,
                                                            "note": "decrypt_failed"})
        return False
    revoked = await run_in_threadpool(run_tokens.revoke_token, token, token)
    await _provenance(h, run_id, "run.token.cleared", {"reason": reason, "revoked": revoked})
    return revoked


async def renew_stored_token(h, state: dict[str, Any], current: str, *, now: datetime | None = None,
                             ) -> tuple[str, datetime | None] | None:
    """Mint a successor from the live stored token and store it (CAS on the
    renewal counter). Returns (token, expires_at) or None when nothing changed.
    The predecessor is revoked only after the successor is stored, so a task
    holding the old token can still fetch the new one on its next 401."""
    now = now or datetime.now(tz=timezone.utc)
    run_id = state["id"]
    renewals = int(state.get("run_token_renewals") or 0)
    if renewals >= settings.run_token_keeper_max_renewals:
        await _provenance(h, run_id, "run.token.renew_capped", {"renewals": renewals})
        return None
    try:
        fresh = await run_in_threadpool(run_tokens.mint_run_token, current)
    except run_tokens.RunTokenError as exc:
        await _provenance(h, run_id, "run.token.renew_failed", {"renewals": renewals,
                                                                 "error": str(exc)[:200]})
        return None
    expires_at = run_tokens.token_expires_at(fresh)
    try:
        ciphertext = run_tokens.encrypt_run_token(run_id, fresh)
        result = await h.execute(_UPDATE_RUN_TOKEN_IF, {"id": run_id, "renewals": renewals, "set": {
            "run_token_enc": ciphertext,
            "run_token_expires_at": expires_at.isoformat() if expires_at else None,
            "run_token_renewals": renewals + 1,
        }})
    except Exception as exc:  # noqa: BLE001
        log.warning("keeper: could not store renewed token for %s: %s", run_id[:12], type(exc).__name__)
        await run_in_threadpool(run_tokens.revoke_token, fresh, fresh)
        return None
    if (result.get("update_adapter_workflow_run") or {}).get("affected_rows", 0) != 1:
        # Someone else renewed first and will revoke `current`; drop ours and
        # hand back theirs so the caller never receives a token about to die.
        await run_in_threadpool(run_tokens.revoke_token, fresh, fresh)
        try:
            winner = (await h.execute(GET_RUN_TOKEN_STATE, {"id": run_id}))["adapter_workflow_run_by_pk"] or {}
            if winner.get("run_token_enc"):
                token = run_tokens.decrypt_run_token(run_id, winner["run_token_enc"])
                return token, (run_state.parse_ts(winner.get("run_token_expires_at"))
                               or run_tokens.token_expires_at(token))
        except Exception as exc:  # noqa: BLE001
            log.debug("keeper: could not read winner token for %s: %s", run_id[:12], type(exc).__name__)
        return None
    await run_in_threadpool(run_tokens.revoke_token, fresh, current)
    await _provenance(h, run_id, "run.token.renewed", {
        "renewals": renewals + 1, "expires_at": expires_at.isoformat() if expires_at else None,
        "renewed_at": now.isoformat()})
    return fresh, expires_at


async def renew_run_tokens(now: datetime | None = None) -> list[str]:
    """Optional sweep: renew stored tokens that are due, clear ones past the
    deadline or already expired. Bounded per run by the deadline and the
    renewal cap; one bad row never blocks the others."""
    from .hasura import get_client  # noqa: PLC0415 — deferred to avoid import cycle

    if not run_tokens.keeper_configured():
        return []
    now = now or datetime.now(tz=timezone.utc)
    h = get_client(None)
    rows = (await h.execute(_LIST_KEEPER_RUNS))["adapter_workflow_run"]
    touched: list[str] = []
    for state in rows[:50]:
        run_id = state["id"]
        try:
            deadline = run_state.parse_ts(state.get("run_token_deadline_at"))
            expires_at = run_state.parse_ts(state.get("run_token_expires_at"))
            if deadline and now >= deadline:
                await release_run_token(h, run_id, "deadline", state=state)
                await h.execute(_UPDATE_RUN, {"id": run_id, "set": run_state.clear_token_update()})
                touched.append(run_id)
                continue
            if expires_at and expires_at <= now:
                await h.execute(_UPDATE_RUN, {"id": run_id, "set": run_state.clear_token_update()})
                await _provenance(h, run_id, "run.token.expired_unrenewed", {"expired_at": expires_at.isoformat()})
                touched.append(run_id)
                continue
            if not run_tokens.renewal_due(expires_at, now):
                continue
            try:
                current = run_tokens.decrypt_run_token(run_id, state["run_token_enc"])
            except run_tokens.RunTokenError:
                await h.execute(_UPDATE_RUN, {"id": run_id, "set": run_state.clear_token_update()})
                await _provenance(h, run_id, "run.token.cleared", {"reason": "decrypt_failed", "revoked": False})
                touched.append(run_id)
                continue
            if await renew_stored_token(h, state, current, now=now) is not None:
                touched.append(run_id)
        except Exception as exc:  # noqa: BLE001
            log.warning("keeper: run %s skipped: %s", run_id[:12], type(exc).__name__)
    return touched


async def run_poller() -> None:
    """Long-running asyncio task started by main.lifespan.

    Every settings.poll_interval_seconds: poll Tapis for active runs when a
    service token is configured, or else with each run's keeper-held token when
    the token keeper is configured, and sweep armed runs for staleness when run
    signals are configured. Either half can be absent; the loop still runs.
    """
    from . import run_state  # noqa: PLC0415

    token = settings.tapis_token
    tapis_poll = bool(token) or run_tokens.keeper_configured()
    interval = settings.poll_interval_seconds
    sweep_enabled = run_state.signals_configured() and settings.stall_after_seconds > 0
    keeper_sweep_enabled = run_tokens.keeper_configured() and settings.run_token_keeper_sweep_enabled
    log.info(
        "poller: started (interval=%ds, tapis_poll=%s, stall_sweep=%s, token_keeper_sweep=%s)",
        interval, ("on" if token else "on, with each run's own token") if tapis_poll else "off", "on" if sweep_enabled else "off",
        "on" if keeper_sweep_enabled else "off",
    )
    while True:
        if tapis_poll:
            try:
                updates = await poll_once(token or None)
                if updates:
                    log.info(
                        "poller: %d run(s) transitioned: %s",
                        len(updates),
                        [(u["run_id"][:8], u["adapter_status"]) for u in updates],
                    )
            except Exception as exc:  # noqa: BLE001
                log.error("poller: unexpected error: %s", exc)
        if sweep_enabled:
            try:
                await sweep_stalled()
            except Exception as exc:  # noqa: BLE001
                log.error("sweep: unexpected error: %s", exc)
        if settings.flow_pause_enabled:
            try:
                await sweep_paused()
            except Exception as exc:  # noqa: BLE001
                log.error("sweep: unexpected error in the paused-run sweep: %s", type(exc).__name__)
        try:
            await sweep_superseded_secrets()
        except Exception as exc:  # noqa: BLE001
            log.error("sweep: unexpected error in the superseded-secret purge: %s", type(exc).__name__)
        if keeper_sweep_enabled:
            try:
                await renew_run_tokens()
            except Exception as exc:  # noqa: BLE001
                log.error("keeper: unexpected error: %s", type(exc).__name__)
        await asyncio.sleep(interval)
