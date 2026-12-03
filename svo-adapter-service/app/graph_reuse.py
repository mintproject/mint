"""Identity of a graph node, and reuse of a node an earlier run completed (design
2026-12-03-thread-model-graphs.md, sections 3, 4 and 7).

After a graph run fails part way, the same graph can be run again: a node whose identity is
unchanged, and whose outputs still exist, is not run again. Its earlier outputs enter the new
pipeline as declared arguments instead.

A node's identity is the hash of a canonical record of everything that decides what it makes:
its flow row and pieces, each bound dataset (its link and a fingerprint of its content), the
region, the settings it will run with, and the identities of the nodes linked into it. It is
written by the server at submit and never read from a client. Anything that cannot be known
makes the identity ``incomplete:<hash>``, and such a node is always run (fail closed). Each node's
identity comes with the *reasons* it is incomplete (``REASONS``: ``secret``, ``publishes``,
``unpinned_app``, ``unfingerprinted_input``, ``upstream_incomplete``; an edited output nobody can
fingerprint counts as ``unfingerprinted_input``).

A node's reuse policy (``if_identical`` or ``always_rerun``; unset, ``always_rerun`` for a node that
uses a secret and ``if_identical`` for the rest) can waive only ``secret``: a node that explicitly says
``if_identical`` and whose one reason is ``secret`` has a complete identity whose hash holds the secret
names (never a value), so a second run after the switch can take the first's result. Nothing else is
waived, and a waived identity is one a policy produced: it matches only the same person's runs of the
same thread, like every identity.

What gets a fingerprint today (``fingerprint``):

* an ``https`` resource on the catalog host (``flow_collection_catalog_host``): the catalog's
  own metadata for the resource (id, last_modified, size, hash), read with the runner's token,
  when it has a ``last_modified`` or a ``hash``; else the strong ETag of a HEAD request to it.
  A weak ETag (``W/``), no ETag, or a failed read: unknown;
* a ``tapis://`` file: its path, size and last-modified time from Tapis Files with the
  runner's token. A folder, or a failed read: unknown;
* anything else (an ``https`` resource on another host, a local path): unknown.

A model node (phase 2a) has no flow row or pieces: its identity is made from the job it is submitted
with (``model_identity``): the configuration, the Tapis app and version (and the approved digest when the
job carries one), each file input's source and fingerprint, the parameters minus anything that looks like a
credential, and the output it files. How much to run (``max_minutes``, queue, allocation) is left out. A
model that takes a secret, or has inputs the run produces, is ``incomplete:``.

An edited copy standing in for a node's output (``graph.edits`` of the plan) is fingerprinted by
``edit_fingerprint``, which is stricter: only a content ``hash`` or a strong ETag vouches for it. A
consumer of an edited output has, in its ``upstream``, ``edit:<fingerprint>`` for that link in place
of the source node's identity (the consumer no longer depends on what the source made), and is
``incomplete:`` when the fingerprint is unknown.

The readers are small functions (``catalog_fingerprint``, ``tapis_fingerprint``,
``stat_location``, ``edit_fingerprint``) so that a test can replace them. None of them reads a body.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
import urllib.parse
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

import httpx

from . import graph_plan, tapis
from .config import settings
from .etl_contract import canonical_key

INCOMPLETE = "incomplete:"
# Why an identity is incomplete (a node with any of these is run again), and what a policy may waive.
SECRET, PUBLISHES, UNPINNED_APP = "secret", "publishes", "unpinned_app"
UNFINGERPRINTED_INPUT, UPSTREAM_INCOMPLETE = "unfingerprinted_input", "upstream_incomplete"
REASONS = (SECRET, PUBLISHES, UNPINNED_APP, UNFINGERPRINTED_INPUT, UPSTREAM_INCOMPLETE)
# The one reason a policy waives. Reserved for later: "nondeterministic". Never the others.
WAIVABLE = frozenset({SECRET})
IF_IDENTICAL, ALWAYS_RERUN = "if_identical", "always_rerun"
POLICIES = (IF_IDENTICAL, ALWAYS_RERUN)
# The run-wide arguments a piece may read that decide what it makes. The rest of the shared
# arguments are credentials, the adapter's own addresses, or where a run writes.
_SHARED_SETTINGS = frozenset({"start_date", "end_date", "aoi_geojson_uri", "lat", "lon"})
# The runs a node may be taken from: ended ones.
_ENDED_RUNS = ("completed", "failed", "cancelled")
_REUSED_ARGUMENT = re.compile(r"^n[a-z][a-z0-9]{0,15}__reused_[0-9]+$")
_CKAN_RESOURCE = re.compile(r"/dataset/[^/]+/resource/([0-9A-Za-z-]{8,64})(?:/|$)")
_TAPIS_LOCATION = re.compile(r"^tapis://([A-Za-z0-9][A-Za-z0-9._-]*)/([^\s\x00-\x1f?#]+)$")

GRAPH_REUSE_CANDIDATES = """
query GraphReuseCandidates($contains: jsonb!, $node: String!, $identity: String!) {
  adapter_graph_run_node(
    where: {node_key: {_eq: $node}, identity_hash: {_eq: $identity}, status: {_eq: "completed"},
            workflow_run: {status: {_in: ["completed", "failed", "cancelled"]},
                           workflow_plan: {plan_json: {_contains: $contains}}}}
    order_by: {updated_at: desc}, limit: 5
  ) {
    run_id node_key identity_hash status outputs_json updated_at
    workflow_run {
      id status completed_at
      workflow_plan { planned_by: plan_json(path: "planned_by") thread_id: plan_json(path: "graph.thread_id") }
    }
  }
}
"""

# What one node of one run holds, and whose run it is and for which thread (for the original of an edit).
GRAPH_EDIT_ORIGIN = """
query GraphEditOrigin($run: String!, $node: String!) {
  adapter_graph_run_node(where: {run_id: {_eq: $run}, node_key: {_eq: $node}}, limit: 1) {
    run_id node_key identity_hash outputs_json
    workflow_run {
      id
      workflow_plan { planned_by: plan_json(path: "planned_by") thread_id: plan_json(path: "graph.thread_id") }
    }
  }
}
"""

# The nodes of one run that were taken from earlier runs, and when those runs ended.
GRAPH_REUSED_NODES = """
query GraphReusedNodes($run: String!) {
  adapter_graph_run_node(where: {run_id: {_eq: $run}, status: {_eq: "reused"}}) {
    node_key outputs_json reused_from_run_id reused_from_node_key
  }
}
"""
GRAPH_REUSED_EVENTS = """
query GraphReusedEvents($run: String!) {
  adapter_provenance_event(where: {workflow_run_id: {_eq: $run}, event_type: {_eq: "graph.node.reused"}}) { payload_json }
}
"""
GRAPH_REUSED_FROM_RUNS = """
query GraphReusedFromRuns($ids: [String!]!) {
  adapter_workflow_run(where: {id: {_in: $ids}}) { id completed_at }
}
"""


def default_policy(reasons: Any) -> str:
    """The policy a node has when it names none: a node that uses a secret always runs (what it makes
    cannot be vouched for from what is hashed here), any other node is reused when identical."""
    return ALWAYS_RERUN if SECRET in reasons else IF_IDENTICAL


def secret_names(steps: list[dict[str, Any]]) -> list[str]:
    """The sorted names of the secrets the steps declare (names only, never a value)."""
    found: set[str] = set()
    for step in steps:
        declared = step.get("secrets")
        for item in (declared.keys() if isinstance(declared, dict) else declared or []):
            name = item.get("name") if isinstance(item, dict) else item
            if isinstance(name, str) and name:
                found.add(name)
    return sorted(found)


def static_reasons(node: dict[str, Any], steps: list[dict[str, Any]]) -> set[str]:
    """What a flow node's plan alone says about its identity: a step with a secret, a step that
    publishes, an app step with no pinned version (and no approved digest). The fingerprint reasons
    need the run's arguments and are known at submit."""
    reasons: set[str] = set()
    if any(step.get("secrets") for step in steps):
        reasons.add(SECRET)
    if any(str(step.get("transform_type") or "").lower() == tapis.PUBLISH_STEP_TYPE for step in steps):
        reasons.add(PUBLISHES)
    if any(step.get("tapis_app_id") and not step.get("app_version") and not any(
            piece.get("approved_app_digest") for piece in node.get("pieces") or [] if isinstance(piece, dict)
            and piece.get("tapis_app_id") == step["tapis_app_id"]) for step in steps):
        reasons.add(UNPINNED_APP)
    return reasons


def _waiver(policy: str | None, reasons: set[str], names: list[str] | None) -> dict[str, Any]:
    """The part of an identity's input that records a waived secret, or {}: only an explicit
    ``if_identical`` waives, only a secret, only when it is the one reason, and only with names to record."""
    if policy == IF_IDENTICAL and reasons and reasons <= WAIVABLE and names:
        return {"waived": sorted(reasons), "secret_names": sorted(names)}
    return {}


def _hash(value: Any) -> str:
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(text.encode()).hexdigest()


def edited_outputs(plan_json: dict[str, Any]) -> dict[tuple[str, int], dict[str, Any]]:
    """The plan's edits by (source node key, output index): the outputs whose readers read an
    edited copy of them."""
    return {(edit["node"], edit["output"]): edit for edit in (plan_json.get("graph") or {}).get("edits") or []}


def is_reused_argument(name: Any) -> bool:
    """Whether ``name`` is one of the arguments a reused node's outputs enter a run under."""
    return bool(_REUSED_ARGUMENT.match(str(name)))


def model_node(plan_json: dict[str, Any], key: str) -> dict[str, Any] | None:
    """The graph record of node ``key`` when it is a model node, else None."""
    return next((node for node in (plan_json.get("graph") or {}).get("nodes") or []
                 if node.get("key") == key and node.get("kind") == "model"), None)


def declared_outputs(plan_json: dict[str, Any], key: str) -> list[dict[str, Any]]:
    """A node's declared outputs in the order the run view shows them. A model node files the one
    output its links read (its first output when nothing links from it). The entry carries the
    output's catalog id as ``output_id`` too, the key under which a flow output is filed."""
    model = model_node(plan_json, key)
    if model is not None:
        index = model.get("output_index")
        declared = next((item for item in model.get("outputs") or [] if item.get("index") == index), None)
        return [{"node": key, "output": index, "id": declared.get("id"), "output_id": declared.get("id"),
                 "label": declared.get("label")}] if declared else []
    return [item for item in plan_json["flow"].get("outputs") or []
            if isinstance(item, dict) and item.get("node") == key and type(item.get("step")) is int]


def output_argument(key: str, index: int) -> str:
    """The argument the ``index``-th declared output of a reused node enters under (1-based for a
    flow node; a model node's one output is 0)."""
    return f"{graph_plan.prefix_of(key)}reused_{index}"


# --- fingerprints: each one a read that a test can replace ---------------------------

def _headers(token: str | None) -> dict[str, str]:
    return {"Accept": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})}


def _catalog_host() -> str:
    return (settings.flow_collection_catalog_host or "").strip().lower()


def catalog_fingerprint(url: str, token: str | None) -> str | None:
    """A fingerprint of a resource on the catalog host, or None when it cannot be vouched for."""
    host = _catalog_host()
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if not host or parts.scheme != "https" or (parts.hostname or "").lower() != host or port not in (None, 443) \
            or parts.username or parts.password:
        return None
    timeout = settings.request_timeout_seconds
    found = _CKAN_RESOURCE.search(parts.path)
    try:
        if found:
            response = httpx.get(f"https://{host}/api/3/action/resource_show", params={"id": found.group(1)},
                                 headers=_headers(token), timeout=timeout, follow_redirects=False)
            meta = (response.json().get("result") or {}) if response.status_code == 200 else {}
            if meta.get("id") == found.group(1) and (meta.get("hash") or meta.get("last_modified")):
                return "ckan:" + json.dumps({key: meta.get(key) for key in ("id", "last_modified", "size", "hash")},
                                            sort_keys=True, separators=(",", ":"))
        head = httpx.head(url, headers=_headers(token), timeout=timeout, follow_redirects=False)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, AttributeError):
        return None
    etag = head.headers.get("ETag") if head.status_code == 200 else None
    return f"etag:{etag}" if etag and not etag.startswith("W/") else None


# The reader's answer for an edit's file: how far it could be read, its fingerprint (or None) and the
# file's sha256 when the catalog's recorded hash is one.
EDIT_READABLE, EDIT_UNREADABLE = "readable", "unreadable"
_SHA256 = re.compile(r"^[0-9a-f]{64}$")


def edit_fingerprint(url: str, token: str | None) -> dict[str, Any]:
    """What can be said of an edited file at ``url``, read with ``token``: ``{"status", "fingerprint",
    "sha256"}``. ``status`` is ``unreadable`` when the catalog answers 401, 403 or 404 (no more is
    said of why), else ``readable``. The ``fingerprint`` is set only for a content ``hash`` the catalog
    records for the resource, or a strong ETag: a modification time or a weak ETag does not vouch for
    the bytes, so such a file is readable and unfingerprinted. ``sha256`` is the hash when it is a
    sha256 (what the edit task then holds the fetched file to)."""
    host = _catalog_host()
    unknown = {"status": EDIT_READABLE, "fingerprint": None, "sha256": None}
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        return unknown
    if not host or parts.scheme != "https" or (parts.hostname or "").lower() != host or port not in (None, 443) \
            or parts.username or parts.password:
        return unknown
    timeout = settings.request_timeout_seconds
    found = _CKAN_RESOURCE.search(parts.path)
    refused = {"status": EDIT_UNREADABLE, "fingerprint": None, "sha256": None}
    try:
        if found:
            response = httpx.get(f"https://{host}/api/3/action/resource_show", params={"id": found.group(1)},
                                 headers=_headers(token), timeout=timeout, follow_redirects=False)
            if response.status_code in (401, 403, 404):
                return refused
            meta = (response.json().get("result") or {}) if response.status_code == 200 else {}
            recorded = str(meta.get("hash") or "").strip()
            if meta.get("id") == found.group(1) and recorded:
                return {"status": EDIT_READABLE, "sha256": recorded.lower() if _SHA256.match(recorded.lower()) else None,
                        "fingerprint": "ckan:" + json.dumps({key: meta.get(key) for key in ("id", "size", "hash")},
                                                            sort_keys=True, separators=(",", ":"))}
        head = httpx.head(url, headers=_headers(token), timeout=timeout, follow_redirects=False)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, AttributeError):
        return unknown
    if head.status_code in (401, 403, 404):
        return refused
    etag = head.headers.get("ETag") if head.status_code == 200 else None
    return {**unknown, "fingerprint": f"etag:{etag}"} if etag and not etag.startswith("W/") else unknown


def stat_location(token: str | None, location: str) -> list[dict[str, Any]] | None:
    """What Tapis Files lists at ``location`` with the runner's token (at most one entry), or
    None when it is not there or cannot be read. A file lists as itself, a folder as its contents."""
    found = _TAPIS_LOCATION.match(str(location))
    if not found or not token or ".." in found.group(2).split("/"):
        return None
    import requests
    url = (f"{settings.tapis_base_url.rstrip('/')}/v3/files/ops/{urllib.parse.quote(found.group(1), safe='')}"
           f"/{urllib.parse.quote(found.group(2), safe='/')}")
    try:
        response = requests.get(url, params={"limit": 1}, headers={"X-Tapis-Token": token, "Accept": "application/json"},
                                timeout=settings.request_timeout_seconds, allow_redirects=False)
        result = (response.json() or {}).get("result") if response.status_code == 200 else None
    except (requests.RequestException, ValueError):
        return None
    return [item for item in result if isinstance(item, dict)] if isinstance(result, list) else None


def tapis_fingerprint(url: str, token: str | None) -> str | None:
    """A fingerprint of a Tapis file: its path, size and time of last change."""
    found = _TAPIS_LOCATION.match(url)
    listed = stat_location(token, url) if found else None
    if not found or not listed or len(listed) != 1:
        return None
    entry = listed[0]
    modified = entry.get("lastModified") or entry.get("modifyTime")
    if entry.get("type") == "dir" or str(entry.get("path") or "").strip("/") != found.group(2).strip("/") \
            or entry.get("size") is None or not modified:
        return None  # a folder lists its contents, not itself
    return f"tapis:{found.group(1)}/{found.group(2).strip('/')}:{entry['size']}:{modified}"


def fingerprint(url: Any, token: str | None) -> str | None:
    try:
        scheme = urllib.parse.urlsplit(str(url or "")).scheme
    except ValueError:
        return None
    if scheme == "tapis":
        return tapis_fingerprint(str(url), token)
    if scheme == "https":
        return catalog_fingerprint(str(url), token)
    return None


# --- identity ----------------------------------------------------------------------

def _resolved(resolved: dict[str, Any], name: str) -> Any:
    entry = resolved.get(name) or resolved.get(canonical_key(name) or name)
    return entry.get("value") if isinstance(entry, dict) else entry


def _node_settings(plan_json: dict[str, Any], key: str, steps: list[dict[str, Any]],
                   resolved: dict[str, Any]) -> dict[str, Any]:
    """The values a node will run with: its own arguments after defaults, and the run-wide
    ones its steps read. Left out: credentials, keeper and signal arguments, the arguments
    the adapter fills in, and where this run writes (the run's folder differs every run)."""
    prefix = graph_plan.prefix_of(key)
    names = {parameter["name"] for parameter in plan_json.get("parameters") or []
             if str(parameter.get("name")).startswith(prefix) and not parameter.get("managed")
             and not parameter.get("run_folder_path") and parameter.get("default_source") != "run_folder"}
    for step in steps:
        read = [*(step.get("env_from_args") or {}).values(), *(step.get("app_args") or {}).values(),
                step.get("max_minutes_arg")]
        names |= {str(name) for name in read if str(name) in _SHARED_SETTINGS}
    names -= tapis._INPUT_SECRET_PARAMS
    return {name: _resolved(resolved, name) for name in sorted(names)}


# A file input the adapter itself supplies to a model job (the system's credential), and so not an input of the node.
_CREDENTIAL_FILES = frozenset({"earthdata-netrc"})
_CREDENTIAL_WORDS = ("token", "secret", "password", "credential")


def _credential_name(name: Any) -> bool:
    text = str(name or "").lower()
    return text in tapis._INPUT_SECRET_PARAMS or any(word in text for word in _CREDENTIAL_WORDS)


def _job_parameters(parameter_set: Any) -> dict[str, Any]:
    """A job's parameter set as far as it decides what the model makes: not how it is scheduled
    (``schedulerOptions``: allocation, queue), and not an environment variable that carries a credential."""
    kept: dict[str, Any] = {}
    for group, value in (parameter_set if isinstance(parameter_set, dict) else {}).items():
        if group == "schedulerOptions":
            continue
        if group == "envVariables" and isinstance(value, list):
            value = sorted((item for item in value if not (isinstance(item, dict) and _credential_name(item.get("key")))),
                           key=lambda item: json.dumps(item, sort_keys=True, default=str))
        kept[group] = value
    return kept


def model_identity(
    node: dict[str, Any], task: dict[str, Any] | None, fingerprinted: Callable[[Any], str | None],
    *, binds_secrets: bool, policy: str | None = None, secret_names: list[str] | None = None,
) -> tuple[str, frozenset[str]]:
    """The identity of a graph's model node, from the model task it is submitted with, and the
    reasons it is not complete. Fails closed: no job or an unpinned app (``unpinned_app``), a file input
    nobody can vouch for (``unfingerprinted_input``), inputs the run produces (``upstream_incomplete``)
    or a secret (``secret``, waived only by an explicit ``if_identical`` policy) make it ``incomplete:``."""
    job = (task or {}).get("job_definition") or {}
    reasons: set[str] = set()
    if binds_secrets:
        reasons.add(SECRET)
    if not (task and job.get("appId") and job.get("appVersion")):
        reasons.add(UNPINNED_APP)
    if task and task.get("input_sources"):
        reasons.add(UPSTREAM_INCOMPLETE)
    files = []
    for item in job.get("fileInputs") or []:
        if not isinstance(item, dict) or item.get("name") in _CREDENTIAL_FILES:
            continue
        marked = fingerprinted(item.get("sourceUrl"))
        if not marked:
            reasons.add(UNFINGERPRINTED_INPUT)
        files.append({"name": item.get("name"), "source_url": item.get("sourceUrl"), "fingerprint": marked})
    waiver = _waiver(policy, reasons, secret_names)
    digest = _hash({
        "model": node["configuration_id"],
        "app": {"id": job.get("appId"), "version": job.get("appVersion"),
                "digest": (task or {}).get("approved_app_digest")},
        "file_inputs": sorted(files, key=lambda item: json.dumps(item, sort_keys=True, default=str)),
        "parameters": _job_parameters(job.get("parameterSet")),
        "output": {key: (task or {}).get(key) for key in ("output_name", "output_file", "output_format")},
        "input_sources": (task or {}).get("input_sources"), **waiver})
    return (digest if reasons <= set(waiver.get("waived") or ()) else INCOMPLETE + digest), frozenset(reasons)


def node_identities(
    plan_json: dict[str, Any], resolved: dict[str, Any], token: str | None,
    read: Callable[[Any, str | None], str | None] | None = None,
    *, model_task: dict[str, Any] | None = None, model_secrets: bool = False,
    policies: dict[str, str] | None = None, model_secret_names: list[str] | None = None,
) -> dict[str, str]:
    """The identity of each node of a graph plan, as of this submit (see ``node_identity_details``)."""
    return {key: identity for key, (identity, _) in node_identity_details(
        plan_json, resolved, token, read, model_task=model_task, model_secrets=model_secrets,
        policies=policies, model_secret_names=model_secret_names).items()}


def node_identity_details(
    plan_json: dict[str, Any], resolved: dict[str, Any], token: str | None,
    read: Callable[[Any, str | None], str | None] | None = None,
    *, model_task: dict[str, Any] | None = None, model_secrets: bool = False,
    policies: dict[str, str] | None = None, model_secret_names: list[str] | None = None,
) -> dict[str, tuple[str, frozenset[str]]]:
    """The identity of each node of a graph plan, as of this submit, and the reasons it is not
    complete: ``{key: (identity, reasons)}`` with reasons among ``REASONS``. ``resolved`` is the run's
    arguments after defaults (``_validate_plan_args``). Reads fingerprints, so it waits on the
    network. Nodes are in an order a node comes after the nodes linked into it.

    An identity is ``incomplete:<hash>`` when it has any reason, unless the node's explicit policy in
    ``policies`` is ``if_identical`` and the one reason is ``secret``: that is waived (the hash then
    includes ``waived`` and the sorted ``secret_names``, names only), and the reasons still list it.

    A model node's identity comes from ``model_task``, the job the run is submitted with, and
    ``model_secrets`` says whether that model takes a secret (``model_secret_names`` its names)."""
    policies = policies or {}
    read = read or fingerprint
    graph, flow = plan_json["graph"], plan_json["flow"]
    defined = {parameter["name"]: parameter for parameter in plan_json.get("parameters") or []}
    seen: dict[Any, str | None] = {}

    def fingerprinted(url: Any) -> str | None:
        if url not in seen:
            seen[url] = read(url, token)
        return seen[url]

    edits = edited_outputs(plan_json)
    identities: dict[str, tuple[str, frozenset[str]]] = {}
    for node in graph["nodes"]:
        key = node["key"]
        if node.get("kind") == "model":
            identities[key] = model_identity(
                node, model_task, fingerprinted, binds_secrets=model_secrets, policy=policies.get(key),
                secret_names=model_secret_names)
            continue
        steps = [step for step in plan_json["steps"] if step.get("node_key") == key]
        reasons: set[str] = set()
        inputs: list[dict[str, Any]] = []
        for item in flow.get("inputs") or []:
            if item.get("node") != key:
                continue
            if item.get("region"):
                inputs.append({"input_id": item["input_id"], "region": defined.get(item.get("arg"), {}).get("default")})
                continue
            if "collection" in item:
                collection = next((found for found in flow.get("collections") or []
                                   if found.get("gather") == item["collection"]), {})
                files = [{"name": resource.get("name"), "url": resource.get("url"),
                          "fingerprint": fingerprinted(resource.get("url"))}
                         for resource in collection.get("resources") or []]
                if not (files and all(file["fingerprint"] for file in files)):
                    reasons.add(UNFINGERPRINTED_INPUT)
                inputs.append({"input_id": item["input_id"], "resources": files})
                continue
            uri = defined.get(item.get("arg"), {}).get("default")
            marked = fingerprinted(uri)
            if not marked:
                reasons.add(UNFINGERPRINTED_INPUT)
            # The data object id is not part of the identity: the Ensemble Manager registers
            # a new data object for every plan, so the id would never match across runs. The
            # resource and its fingerprint are what identify an input.
            inputs.append({"input_id": item["input_id"], "resource_uri": uri, "fingerprint": marked})
        upstream = []
        for link in graph.get("links") or []:
            if link["to"]["node"] == key:
                # A link ends at an input or at a setting; an entry names which (an input's entry is as it was).
                target = {"input": link["to"]["input"]} if "input" in link["to"] else {"setting": link["to"]["setting"]}
                edit = edits.get((link["from"]["node"], link["from"]["output"]))
                if edit is not None:
                    # The consumer reads the edited file, not what the source made: it depends on that
                    # file's fingerprint (and is incomplete when there is none).
                    if not edit.get("fingerprint"):
                        reasons.add(UNFINGERPRINTED_INPUT)
                    upstream.append({**target, "output": link["from"]["output"],
                                     "identity": f"edit:{edit.get('fingerprint') or ''}"})
                    continue
                source = identities[link["from"]["node"]][0]
                if source.startswith(INCOMPLETE):
                    reasons.add(UPSTREAM_INCOMPLETE)
                upstream.append({**target, "output": link["from"]["output"], "identity": source})
        # An app step with no pinned version runs whatever the latest is at run time; a step used with a
        # secret, or publishing, makes what neither is captured by what is hashed here.
        reasons |= static_reasons(node, steps)
        waiver = _waiver(policies.get(key), reasons, secret_names(steps))
        digest = _hash({
            "flow": node["row_sha256"], "pieces": node["pieces"], "inputs": sorted(inputs, key=lambda i: i["input_id"]),
            "sources": [hashlib.sha256(str(step["python_source"]).encode()).hexdigest()
                        for step in steps if step.get("python_source")],
            "settings": _node_settings(plan_json, key, steps, resolved),
            "upstream": sorted(upstream, key=lambda u: (u.get("input") or "", u.get("setting") or "", u["output"], u["identity"])),
            **waiver})
        identities[key] = (digest if reasons <= set(waiver.get("waived") or ()) else INCOMPLETE + digest), frozenset(reasons)
    return identities


# --- the decision --------------------------------------------------------------------

def usable_outputs(plan_json: dict[str, Any], key: str, earlier: Any) -> list[dict[str, Any]] | None:
    """The outputs an earlier run recorded for a node, when they can stand in for it: every output
    the node declares is there, a data output as a ``tapis://`` location and a value as a text.
    None otherwise (a node with no outputs, or one that publishes a record, is run)."""
    declared = declared_outputs(plan_json, key)
    earlier = [item for item in earlier or [] if isinstance(item, dict)] if isinstance(earlier, list) else []
    if not declared or len(declared) != len(earlier):
        return None
    usable = []
    for want, found in zip(declared, earlier):
        # A fresh consumer reads the reported value; a reused one gets the location. They are the
        # same only when the value is the plain location (not, say, a JSON summary of it).
        if "output" in want and _TAPIS_LOCATION.match(str(found.get("location") or "")) \
                and found.get("value") == found["location"]:
            usable.append({"kind": "output", "location": found["location"], "value": found.get("value")})
        elif "value" in want and "output" not in want and isinstance(found.get("value"), str):
            usable.append({"kind": "value", "location": None, "value": found["value"]})
        else:
            return None
    return usable


def _wire_names(plan_json: dict[str, Any], key: str) -> dict[tuple[int, str, str], str]:
    """The argument each declared output of a node would enter under, by (step, kind, name).
    A model node has no steps: it is read by key (``reduce_plan``)."""
    names: dict[tuple[int, str, str], str] = {}
    if model_node(plan_json, key) is not None:
        return names
    for index, item in enumerate(declared_outputs(plan_json, key), start=1):
        kind, ident = ("output", item["output"]) if "output" in item else ("value", item.get("value"))
        names[(item["step"], kind, str(ident))] = output_argument(key, index)
    return names


def _consumers_wired(plan_json: dict[str, Any], key: str) -> bool:
    """Whether every wire from another node's step that reads this node's steps reads a declared output."""
    if model_node(plan_json, key) is not None:
        return True  # the one output the links read is the one it files
    mine = {step["step"] for step in plan_json["steps"] if step.get("node_key") == key}
    names = _wire_names(plan_json, key)
    for step in plan_json["steps"]:
        for wire in step.get("wires") or []:
            source = wire.get("from") or {}
            if step.get("node_key") != key and source.get("step") in mine:
                kind = "output" if "output" in source else "value"
                if (source["step"], kind, str(source.get(kind))) not in names:
                    return False
    return True


async def decide(
    h, plan_json: dict[str, Any], identities: dict[str, str], *, force_fresh: set[str], caller: str,
    verify: Callable[[str], Awaitable[bool]], now: datetime | None = None, waived: set[str] | frozenset[str] = frozenset(),
) -> dict[str, dict[str, Any]]:
    """The nodes to take from earlier runs, by key: ``{run_id, node_key, completed_at, outputs, age_seconds,
    reason}``. ``reason`` is ``policy`` for a node whose identity had a secret waived by its policy
    (``waived``) and ``identical`` for the rest.

    A candidate is a completed node of an ended run of this adapter, planned by the same person
    for the same thread, with the same identity, which was not named in ``force_fresh`` and whose
    outputs are all there still (``verify``, a read with the runner's token). A node linked from a
    node that runs is run as well: its identity includes the other's, so it would not match anyway,
    and that is asserted here. Another person's runs are never candidates.
    """
    graph = plan_json["graph"]
    thread = graph.get("thread_id")
    if not thread:
        return {}
    now = now or datetime.now(tz=timezone.utc)
    edited = edited_outputs(plan_json)
    reused: dict[str, dict[str, Any]] = {}
    for node in graph["nodes"]:
        key, identity = node["key"], identities.get(node["key"]) or ""
        # A consumer of an edited output no longer depends on the node that made it, so that node need
        # not be reused: its identity holds the edit's fingerprint instead (node_identities).
        sources = {link["from"]["node"] for link in graph.get("links") or []
                   if link["to"]["node"] == key and (link["from"]["node"], link["from"]["output"]) not in edited}
        if key in force_fresh or not identity or identity.startswith(INCOMPLETE) or not sources <= set(reused):
            continue
        found = (await h.execute(GRAPH_REUSE_CANDIDATES, {
            "contains": {"planned_by": caller, "graph": {"thread_id": thread}}, "node": key, "identity": identity}))["adapter_graph_run_node"]
        for row in found:
            run = row.get("workflow_run") or {}
            earlier = run.get("workflow_plan") or {}
            if row.get("status") != "completed" or row.get("identity_hash") != identity \
                    or run.get("status") not in _ENDED_RUNS or earlier.get("planned_by") != caller \
                    or earlier.get("thread_id") != thread:
                continue
            outputs = usable_outputs(plan_json, key, row.get("outputs_json"))
            if outputs is None or not _consumers_wired(plan_json, key):
                continue
            if not all([await verify(item["location"]) for item in outputs if item["location"]]):
                continue
            ended = run.get("completed_at") or row.get("updated_at")
            reused[key] = {"run_id": row["run_id"], "node_key": key, "completed_at": ended, "outputs": outputs,
                           "outputs_json": row.get("outputs_json"), "age_seconds": _age(ended, now),
                           "reason": "policy" if key in waived else "identical"}
            break
    return reused


def _age(stamp: Any, now: datetime) -> int | None:
    try:
        then = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except ValueError:
        return None
    return max(0, int((now - (then if then.tzinfo else then.replace(tzinfo=timezone.utc))).total_seconds()))


def reduce_plan(plan_json: dict[str, Any], reused: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """The plan of a run that takes ``reused`` nodes from earlier runs: no steps or gathers for
    them, their arguments gone, and each of their outputs a declared argument (managed, with the
    earlier location as its value) that every wire that read the dropped step reads instead.
    The ``graph`` record is kept whole: the run view lists every node."""
    if not reused:
        return plan_json
    plan = copy.deepcopy(plan_json)
    keys = [node["key"] for node in plan["graph"]["nodes"]]
    dropped = {step["step"] for step in plan["steps"] if step.get("node_key") in reused}
    names = {name: argument for key in reused for name, argument in _wire_names(plan, key).items()}
    models = {key for key in reused if model_node(plan, key) is not None}
    plan["steps"] = [step for step in plan["steps"] if step["step"] not in dropped]
    for step in plan["steps"]:
        step["depends_on"] = [dep for dep in step.get("depends_on") or [] if dep not in dropped]
        for wire in step.get("wires") or []:
            source = wire["from"]
            if source.get("step") in dropped:
                kind = "output" if "output" in source else "value"
                wire["from"] = {"arg": names[(source["step"], kind, str(source[kind]))]}
            elif source.get("model") in models:
                wire["from"] = {"arg": output_argument(source["model"], 0)}
    # An edit is named for the node whose output it replaces, but its readers are other nodes: it
    # stays when that node is taken from an earlier run (and goes only when no step reads it).
    plan["parameters"] = [parameter for parameter in plan.get("parameters") or []
                          if graph_plan.node_of_argument(parameter["name"], keys) not in reused
                          or parameter.get("managed_source") == "edit"]
    for key, found in reused.items():
        # A model node has the one output, numbered from 0; a flow node's are numbered from 1.
        for index, item in enumerate(found["outputs"], start=0 if key in models else 1):
            plan["parameters"].append({
                "name": output_argument(key, index), "type": "string", "required": False,
                "default": item["location"] or item["value"], "managed": True, "managed_source": "reused_output",
                "description": f"An output of node {key} taken from an earlier run; set by the server"})
    flow = plan["flow"]
    for field in ("collections", "inputs", "linked_settings"):
        flow[field] = [item for item in flow.get(field) or []
                       if item.get("node") not in reused or (field == "collections" and item.get("input") == "edit")]
    read = {gather for step in plan["steps"] for gather in tapis.gather_ids(step)}
    unread = {item["gather"]: item["url_arg"] for item in flow["collections"]
              if item.get("input") == "edit" and item["gather"] not in read}
    if unread:
        flow["collections"] = [item for item in flow["collections"] if item.get("gather") not in unread]
        plan["parameters"] = [parameter for parameter in plan["parameters"] if parameter["name"] not in unread.values()]
    return plan


async def load_reused(h, run_id: str) -> dict[str, dict[str, Any]]:
    """The ``graph_run_node`` rows of a run's reused nodes, by key, each with the time the run
    it came from ended (``reused_from_completed_at``) and, from the run's ``graph.node.reused``
    provenance events, why it was reused (``reuse_reason``) and how old the earlier result was
    (``reuse_age_seconds``). Empty when the run reused nothing."""
    rows = (await h.execute(GRAPH_REUSED_NODES, {"run": run_id}))["adapter_graph_run_node"]
    if not rows:
        return {}
    ended = {run["id"]: run.get("completed_at") for run in (await h.execute(
        GRAPH_REUSED_FROM_RUNS, {"ids": sorted({str(row["reused_from_run_id"]) for row in rows})}))["adapter_workflow_run"]}
    noted: dict[str, dict[str, Any]] = {}
    try:
        for event in (await h.execute(GRAPH_REUSED_EVENTS, {"run": run_id}))["adapter_provenance_event"]:
            payload = event.get("payload_json") or {}
            noted[str(payload.get("node"))] = payload
    except Exception:  # noqa: BLE001 — the reason is a convenience; the reuse itself is in the node rows
        noted = {}
    return {row["node_key"]: {**row, "reused_from_completed_at": ended.get(row.get("reused_from_run_id")),
                              "reuse_reason": noted.get(row["node_key"], {}).get("reuse_reason"),
                              "reuse_age_seconds": noted.get(row["node_key"], {}).get("age_seconds")}
            for row in rows}
