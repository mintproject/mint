"""A graph of flows planned as one plan: the pipeline of every node, joined by links.

Each node is a flow, planned on its own by the single-flow planner. This module
turns those plans into one:

* every pipeline argument of a node that is not shared by the whole run is renamed
  ``n<key>__<name>``, and its gather tasks ``n<key>__gather-<i>``, so two nodes can
  never read each other's arguments by accident;
* steps are renumbered across the graph (node A 1..n, node B n+1..), each step
  carrying its ``node_key`` and the ``node_step`` it had in its flow, and a task
  is named ``n<key>__step-<n>-<type>`` (``tapis.step_task_id``);
* a link rewrites the target node's reads of a flow input into reads of the source
  node's output, and makes the consuming step wait for the source step;
* a model node is no steps at all: it is the run's one model task (``tapis``), and a link
  from it rewrites the read into ``{"model": <key>}`` (``link_model``).

A graph plan keeps a merged ``flow`` record in its plan_json, so the code that reads
``plan_json["flow"]`` works on it, and a ``graph`` record that says which node is which.

Everything here is pure: plans in, plans out. The route that reads flows, checks
who may run what and stores the plan is in ``main.py``.
"""
from __future__ import annotations

import copy
import hashlib
import json
from typing import Any

from . import flow_settings, tapis
from .etl_contract import normalize_env_from_args
from .planner import MANAGED_PARAMS


def prefix_of(key: str) -> str:
    return f"n{key}__"


def shared_arguments() -> frozenset[str]:
    """Pipeline arguments that belong to the whole run, not to a node: the standard and
    publish arguments, the ones the adapter fills in and the ones that carry a credential,
    the run's one staging folder, and ``source_uri``, the name a chain reads its source
    under (a step's first data link replaces it)."""
    return frozenset({
        *tapis.STANDARD_PARAMS, *tapis.publish_params(), *MANAGED_PARAMS, *tapis._INPUT_SECRET_PARAMS,
        "flow_staging_uri", "source_uri"})


def node_of_argument(name: str, keys: list[str]) -> str | None:
    """The node an argument named by :func:`namespace` belongs to, or None."""
    head, separator, _ = str(name).partition("__")
    return head[1:] if separator and head.startswith("n") and head[1:] in keys else None


def order(keys: list[str], edges: set[tuple[str, str]]) -> list[str] | None:
    """The nodes in an order they can run in (a node after every node linked into it,
    otherwise as listed), or None when the links make a loop."""
    waiting = {key: {source for source, target in edges if target == key} for key in keys}
    done: list[str] = []
    while len(done) < len(keys):
        ready = next((key for key in keys if key not in done and waiting[key] <= set(done)), None)
        if ready is None:
            return None
        done.append(ready)
    return done


def namespace(plan_json: dict[str, Any], key: str) -> dict[str, Any]:
    """A node's plan with its arguments and gather ids named for the node."""
    shared = shared_arguments()
    prefix = prefix_of(key)
    plan = copy.deepcopy(plan_json)
    flow = plan["flow"]
    input_args = {item["arg"] for item in flow.get("inputs") or [] if "arg" in item}

    def argument(name: Any) -> Any:
        return name if not isinstance(name, str) or name in shared else prefix + name

    def input_argument(name: str) -> str:
        # The first flow input is the chain's ``source_uri``: it is numbered like the others.
        return prefix + ("source_uri_1" if name == "source_uri" else name)

    def gather(name: str) -> str:
        return prefix + name

    for step in plan["steps"]:
        env = normalize_env_from_args(step.get("env_from_args") or {}) or {}
        step["env_from_args"] = {
            name: (input_argument(value) if value in input_args and value != "source_uri" else argument(value))
            for name, value in env.items()}
        for wire in step.get("wires") or []:
            source, target = wire["from"], wire["to"]
            if "arg" in source:
                source["arg"] = input_argument(source["arg"])
            if "gather" in source:
                source["gather"] = gather(source["gather"])
            if "setting" in target:
                target["setting"] = argument(target["setting"])
        for declared in step.get("file_inputs") or []:
            if "from_arg" in declared:
                declared["from_arg"] = argument(declared["from_arg"])
        if step.get("app_args"):
            step["app_args"] = {name: argument(value) for name, value in step["app_args"].items()}
        if step.get("max_minutes_arg"):
            step["max_minutes_arg"] = argument(step["max_minutes_arg"])

    parameters = []
    for parameter in plan.get("parameters") or []:
        name = parameter["name"]
        if name == "source_uri" and "source_uri" not in input_args:
            continue  # nothing reads it: a step's own data links replace it
        parameter["name"] = input_argument(name) if name in input_args else argument(name)
        if parameter.get("default_source") == "run_folder":
            # Where, in the run's folder, this node's outputs go (filled in at submit).
            parameter["run_folder_path"] = f"{prefix_of(key)[:-2]}/outputs"
        parameters.append(parameter)
    plan["parameters"] = parameters

    for item in flow.get("inputs") or []:
        if "arg" in item:
            item["arg"] = input_argument(item["arg"])
        if "collection" in item:
            item["collection"] = gather(item["collection"])
    for collection in flow.get("collections") or []:
        collection["gather"] = gather(collection["gather"])
    for item in flow.get("linked_settings") or []:
        item["setting"] = argument(item["setting"])
    return plan


def renumber(plan: dict[str, Any], key: str, offset: int) -> dict[int, int]:
    """Give a node's steps their numbers in the graph, in place. Returns flow position -> number."""
    positions = sorted(int(step["step"]) for step in plan["steps"])
    mapping = {position: offset + rank for rank, position in enumerate(positions, start=1)}
    for step in plan["steps"]:
        step["node_key"] = key
        step["node_step"] = int(step["step"])
        step["step"] = mapping[step["node_step"]]
        step["depends_on"] = [mapping[int(dep)] for dep in step.get("depends_on") or []]
        for wire in step.get("wires") or []:
            if "step" in wire["from"]:
                wire["from"]["step"] = mapping[int(wire["from"]["step"])]
    flow = plan["flow"]
    for declared in flow.get("outputs") or []:
        if isinstance(declared, dict) and type(declared.get("step")) is int:
            declared["step"] = mapping[declared["step"]]
    for item in flow.get("linked_settings") or []:
        item["step"] = mapping[item["step"]]
        if "step" in (item.get("from") or {}):
            item["from"]["step"] = mapping[int(item["from"]["step"])]
    for item in flow.get("pieces") or []:
        if type(item.get("step")) is int:
            item["step"] = mapping[item["step"]]
    return mapping


def link(plan: dict[str, Any], input_id: str, source_step: int, output_position: int) -> None:
    """Make the steps of ``plan`` that read flow input ``input_id`` read an output of a
    step of another node instead, and wait for that step, in place."""
    for step in plan["steps"]:
        wired = False
        for wire in step.get("wires") or []:
            if wire["from"].get("flow_input") == input_id:
                wire["from"] = {"step": source_step, "output": output_position}
                wired = True
        if wired:
            step["depends_on"] = sorted({*(step.get("depends_on") or []), source_step})


def link_model(plan: dict[str, Any], input_id: str, node_key: str) -> None:
    """Make the steps of ``plan`` that read flow input ``input_id`` read the output the graph's
    model node files, in place. The pipeline builder makes them wait for the model task, so no
    step dependency is recorded (the model is a task of the run, not a step of a node)."""
    for step in plan["steps"]:
        for wire in step.get("wires") or []:
            if wire["from"].get("flow_input") == input_id:
                wire["from"] = {"model": node_key}


def shared_defaults(node_plan: dict[str, Any]) -> dict[str, Any]:
    """The run-wide arguments a node's flow gives a default for (in its plan, before it is
    namespaced). They keep their plain names in the graph, so they are recorded per node."""
    shared = shared_arguments()
    return {parameter["name"]: parameter.get("default") for parameter in node_plan.get("parameters") or []
            if parameter.get("default_source") == "flow" and parameter["name"] in shared}


def shared_conflicts(by_node: dict[str, dict[str, Any]]) -> dict[str, list[str]]:
    """Run-wide arguments that two nodes' flows give different defaults, by name: the nodes."""
    nodes: dict[str, list[str]] = {}
    values: dict[str, list[Any]] = {}
    for key, defaults in by_node.items():
        for name, value in defaults.items():
            nodes.setdefault(name, []).append(key)
            values.setdefault(name, []).append(value)
    return {name: keys for name, keys in nodes.items()
            if any(other != values[name][0] for other in values[name][1:])}


def settings_of(plan_json: dict[str, Any], key: str, shared: dict[str, Any] | None = None) -> dict[str, Any]:
    """What a node's flow author chose for it, under the names it has in the graph.
    ``shared`` is what its flow gave run-wide arguments (see :func:`shared_defaults`)."""
    prefix = prefix_of(key)
    return {
        "defaults": {**{parameter["name"]: parameter.get("default")
                        for parameter in plan_json.get("parameters") or []
                        if parameter.get("default_source") == "flow" and str(parameter["name"]).startswith(prefix)},
                     **(shared or {})},
        "links": [item for item in plan_json["flow"].get("linked_settings") or [] if item.get("node") == key],
    }


def merge(parts: list[dict[str, Any]]) -> dict[str, Any]:
    """One plan_json (without the ``graph`` record) from nodes namespaced and renumbered.

    Each part is ``{"key", "plan", "bindings"}``: the node's plan and the thread bindings of its flow.
    """
    plan: dict[str, Any] = {"steps": [], "lossy": False, "parameters": []}
    flow: dict[str, Any] = {
        "configuration_id": None, "linked_settings": [], "inputs": [], "collections": [], "outputs": [],
        "thread_bindings": {}, "pieces": [], "pause_after": []}
    names: set[str] = set()
    opt_in: set[str] = set()
    username = None
    for part in parts:
        key, node_plan = part["key"], part["plan"]
        node_flow = node_plan["flow"]
        plan["steps"].extend(node_plan["steps"])
        plan["lossy"] = plan["lossy"] or bool(node_plan.get("lossy"))
        for parameter in node_plan["parameters"]:
            if parameter["name"] not in names:
                names.add(parameter["name"])
                plan["parameters"].append(parameter)
        if node_plan.get("stored_source_opt_in"):
            username = node_plan["stored_source_opt_in"]["username"]
            opt_in.update(node_plan["stored_source_opt_in"]["piece_ids"])
        for field in ("linked_settings", "inputs", "collections", "pieces"):
            flow[field].extend({**item, "node": key} for item in node_flow.get(field) or [])
        flow["outputs"].extend(
            {**declared, "node": key} if isinstance(declared, dict) else declared
            for declared in node_flow.get("outputs") or [])
        # The settings the thread fills in, under the names they have in the graph.
        for role, target in (part["bindings"] or {}).items():
            parameter = target.get("parameter") if isinstance(target, dict) else None
            if role not in ("collections", "collection_limits") and isinstance(parameter, str) \
                    and flow_settings.PARAMETER_MARKER in parameter:
                head, marker, name = parameter.rpartition(flow_settings.PARAMETER_MARKER)
                renamed = name if name in shared_arguments() else prefix_of(key) + name
                flow["thread_bindings"][f"{prefix_of(key)}{role}"] = {"parameter": f"{head}{marker}{renamed}"}
    if opt_in:
        plan["stored_source_opt_in"] = {"username": username, "piece_ids": sorted(opt_in)}
    plan["flow"] = flow
    return plan


def digest(nodes: list[dict[str, Any]], links: list[dict[str, Any]], defaults: dict[str, Any]) -> str:
    """A hash of everything the submitter is shown and agrees to: each node's flow (its row's
    hash), the data and files bound to it, the region, the links, and the settings the flows'
    authors chose. A submit must name it, so what runs is what was planned."""
    canonical = json.dumps({"nodes": nodes, "links": links, "settings": defaults},
                           sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()
