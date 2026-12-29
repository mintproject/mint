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
  from it rewrites the read into ``{"model": <key>}`` (``link_model``);
* a link may end at a setting of the target node instead of an input: the steps that take that
  setting get a setting wire from the source's output (``link_setting``), and the setting is then
  fixed for the run;
* an edit stands in for one output of a node: a gather task of its own fetches the edited file
  (``edit_collection``), and every link from that output reads the gather's result instead
  (``link_edit`` for an input, ``link_setting`` for a setting). The file's address is a managed
  pipeline argument (``edit_url_arg``) filled in at submit, never part of the plan's pipeline.

A graph plan keeps a merged ``flow`` record in its plan_json, so the code that reads
``plan_json["flow"]`` works on it, and a ``graph`` record that says which node is which.

Everything here is pure: plans in, plans out. The route that reads flows, checks
who may run what and stores the plan is in ``main.py``.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
from typing import Any

from . import flow_settings, tapis
from .config import settings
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


class LinkError(ValueError):
    """A link that cannot be compiled into the plan (the message says why)."""


def reads_setting(step: dict[str, Any], argument: str) -> bool:
    """Whether a step of a namespaced plan reads pipeline argument ``argument`` in any way."""
    env = normalize_env_from_args(step.get("env_from_args") or {}) or {}
    return (argument in map(str, env.values()) or argument in map(str, (step.get("app_args") or {}).values())
            or step.get("max_minutes_arg") == argument
            or any(declared.get("from_arg") == argument for declared in step.get("file_inputs") or []))


def link_setting(plan: dict[str, Any], key: str, name: str, source: dict[str, Any]) -> list[int]:
    """Make every step of node ``key``'s plan that takes setting ``name`` read it from ``source``
    (a step's output, the model, or an edit's gather), and wait for that step, in place. The
    setting is then fixed for the run: its argument is managed, with no default, so a submit that
    sends it is refused and no flow default needs accepting for it, and each wire is recorded in
    the node's ``linked_settings`` (what a submitter accepts, by node, as for a flow's own links).

    Returns the steps wired. A setting a step reads other than through its environment (as an app's
    argument, a time limit or a file input) cannot be wired, and is refused (``LinkError``)."""
    argument = prefix_of(key) + name
    wired: list[int] = []
    for step in plan["steps"]:
        if not reads_setting(step, argument):
            continue
        env = normalize_env_from_args(step.get("env_from_args") or {}) or {}
        if argument not in map(str, env.values()):
            raise LinkError(f"step {step['node_step']} reads the setting {name} as an app argument or a file, "
                            "which a link cannot replace")
        step.setdefault("wires", []).append({"to": {"setting": argument}, "from": dict(source)})
        if "step" in source:
            step["depends_on"] = sorted({*(step.get("depends_on") or []), int(source["step"])})
        plan["flow"].setdefault("linked_settings", []).append(
            {"step": step["step"], "setting": argument, "from": dict(source)})
        wired.append(step["step"])
    if not wired:
        raise LinkError(f"no step of the flow takes the setting {name} through its environment")
    for parameter in plan.get("parameters") or []:
        if parameter["name"] == argument:
            parameter.update({
                "required": False, "managed": True, "managed_source": "graph_link",
                "description": "Set by a link from another node's output, when the run starts"})
            parameter.pop("default", None)
            parameter.pop("default_source", None)
    return wired


# An edit's gather task and the argument that carries its file's address (the key is the source node's).
_EDIT_ARGUMENT = re.compile(r"^n[a-z][a-z0-9]{0,15}__edit_[0-9]+_url$", re.IGNORECASE)


def edit_gather_id(key: str, output: int) -> str:
    return f"{prefix_of(key)}edit-{output}"


def edit_url_arg(key: str, output: int) -> str:
    return f"{prefix_of(key)}edit_{output}_url"


def is_edit_argument(name: Any) -> bool:
    """Whether ``name`` is one of the arguments an edit's file address enters a run under."""
    return bool(_EDIT_ARGUMENT.match(str(name).strip()))


def edit_collection(edit: dict[str, Any]) -> dict[str, Any]:
    """The collection the gather task of an edit is built from (``tapis._gather_task``): one file,
    its address read from a pipeline argument, checked before it is stored, and, when the plan
    recorded the file's content hash, refused if the fetched file is another. ``edit`` is the plan's
    edit record."""
    key, output = edit["node"], edit["output"]
    return {
        "input": "edit", "gather": edit_gather_id(key, output), "node": key, "single": True,
        "label": f"the edited copy of output {output + 1} of node {key}", "resources": [],
        "max_bytes": int(settings.flow_edit_max_bytes), "check": edit.get("check") or "",
        "url_arg": edit_url_arg(key, output),
        **({"expected_sha256": edit["expected_sha256"]} if edit.get("expected_sha256") else {})}


def edit_parameter(edit: dict[str, Any]) -> dict[str, Any]:
    """The managed pipeline argument for an edit's file address: no default, so the address is
    never part of the registered pipeline, and set by the server at submit from the plan."""
    return {"name": edit_url_arg(edit["node"], edit["output"]), "type": "string", "required": False,
            "managed": True, "managed_source": "edit",
            "description": "The address of the edited copy of a node's output; set by the server"}


def link_edit(plan: dict[str, Any], input_id: str, gather_id: str) -> None:
    """Make the steps of ``plan`` that read flow input ``input_id`` read the result of an edit's
    gather task instead of an output of another node, in place. They wait for the gather (the
    pipeline builder makes any step that reads a gather wait for it), not for the source."""
    for step in plan["steps"]:
        for wire in step.get("wires") or []:
            if wire["from"].get("flow_input") == input_id:
                wire["from"] = {"gather": gather_id, "gather_output": "result"}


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


def digest(nodes: list[dict[str, Any]], links: list[dict[str, Any]], defaults: dict[str, Any],
           edits: list[dict[str, Any]] | None = None) -> str:
    """A hash of everything the submitter is shown and agrees to: each node's flow (its row's
    hash), the data and files bound to it, the region, the links (a setting a link ends at
    included), the settings the flows' authors chose, and the edits (node, output, output id,
    address, resource and the file's fingerprint). A submit must name it, so what runs is what
    was planned. A plan with no edits hashes as it did before edits existed."""
    canonical = json.dumps({"nodes": nodes, "links": links, "settings": defaults, **({"edits": edits} if edits else {})},
                           sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()
