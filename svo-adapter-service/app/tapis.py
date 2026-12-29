"""Emit a Tapis Workflows pipeline from a stored plan, and submit it.

This deliberately mirrors how SUBSIDE registers + runs its pipelines
(subside/api/services/manager.py + subside/tapis/workflows/register.py) so an
adapter-generated pipeline is *interchangeable* with SUBSIDE's:

  * the generated definition has the same shape SUBSIDE registers — a workflow
    with a `params` block and chained tasks (here, one `tapis_job` task per
    transform step, depends_on'd into a DAG);
  * it is registered into a Tapis Workflows group via the V3 HTTP API (same as
    register.py), then run via `client.workflows.runPipeline(group_id,
    pipeline_id, name, args={param: {value: ...}})` — the exact call SUBSIDE's
    manager._trigger_pipeline makes;
  * run args use the same param names SUBSIDE uses (start_date, end_date,
    aoi_geojson_uri, earthdata_netrc_uri, allocation, tapis_base_url,
    tapis_token), so the same caller-side arg builder drives either pipeline.

The Tapis Workflows V3 surface is still moving; where tapipy lacks a typed
method we fall back to raw HTTP via the authenticated session (the same stance
register.py takes). Verify endpoint paths against the live tenant on first run.

Live execution additionally requires the caller to hold the Tapis `workflows`
service grant in the tenant — the documented SUBSIDE blocker. That is an
account grant, not a code gap: once granted, this path runs unchanged.
"""
from __future__ import annotations

import base64
import json
import logging
import re
import time
import urllib.parse
import textwrap
from dataclasses import dataclass
from typing import Any

from .config import settings
from .etl_contract import normalize_constants, normalize_env_from_args
from .run_tokens import RUN_TOKEN_FETCH_CODE, run_token_ttl
from . import step_secrets
from .stored_source import allowed_args, outcome_script, runnable_code

try:
    from .config import settings
except ImportError:  # pydantic-settings absent (e.g. offline generation tests)
    class _Defaults:
        tapis_base_url = "https://portals.tapis.io"
        tapis_tenant = None
        tapis_token = None
        tapis_workflow_group = "adapter-ops"
        tapis_workflow_owner = "${apiUserId}"
        tapis_exec_system = "ls6"
        tapis_allocation = "PT2050-DataX"
        request_timeout_seconds = 30.0
    settings = _Defaults()

log = logging.getLogger(__name__)

# Run params the generated pipeline declares. Names + intent match SUBSIDE's
# werc-opera.yaml so a SUBSIDE-style arg builder is interchangeable. Each task's
# tapis_job_def pulls concrete values from these at run time.
# Arguments that say what a run is about rather than how a piece works: the
# time period and the area it concerns. A plan lists them apart from a piece's
# own arguments, and what a caller supplies is recorded with the run.
FRAMING_PARAMS: dict[str, str] = {
    "start_date": "time_period",
    "end_date": "time_period",
    "aoi_geojson_uri": "area",
    "lat": "area",
    "lon": "area",
}

STANDARD_PARAMS: dict[str, dict[str, Any]] = {
    "start_date": {"type": "string", "required": True},
    "end_date": {"type": "string", "required": True},
    "aoi_geojson_uri": {"type": "string", "required": True},
    "earthdata_netrc_uri": {"type": "string", "default": "", "required": False},
    "allocation": {
        "type": "string",
        "default": settings.tapis_allocation,
        "required": False,
    },
    "tapis_base_url": {"type": "string", "default": "https://portals.tapis.io"},
    "tapis_token": {"type": "string", "required": True,
                    "description": "User Tapis bearer token for the job submissions"},
    # Run-signal wiring, server-injected at submit (see run_state.py). Blank
    # when signalling is not configured; the model task then skips it.
    "signal_url": {"type": "string", "default": "", "required": False},
    "signal_token": {"type": "string", "default": "", "required": False},
    "signal_expires": {"type": "string", "default": "", "required": False},
    # Run-secret fetch (main.fetch_run_credentials), authorised by the signal
    # token above. Blank when the run bound no secrets.
    "credentials_url": {"type": "string", "default": "", "required": False},
    # Token keeper (run_tokens.py): where the model task fetches a live Tapis
    # token when the one in its args has expired, plus its per-run credential.
    # Server-injected at submit; blank when the keeper is off.
    "token_url": {"type": "string", "default": "", "required": False},
    "token_fetch_token": {"type": "string", "default": "", "required": False},
    "token_fetch_expires": {"type": "string", "default": "", "required": False},
    # Point-location params — first-class pipeline params like any MINT model
    # parameter. Tasks that need them declare LAT/LON in their env_from_args.
    "lat": {"type": "number", "required": False, "description": "Point latitude (WGS84)"},
    "lon": {"type": "number", "required": False, "description": "Point longitude (WGS84)"},
    # Tapis Abaco actor ID for the dso-geo GDAL/MODFLOW actor (mcp-suite/servers/geo).
    "geo_actor_id": {
        "type": "string",
        "default": getattr(settings, "geo_actor_id", "") or "",
        "required": False,
    },
    # CKAN + STAC dual-write (the stac-publish piece). Blank disables publishing,
    # matching SUBSIDE's werc-opera.yaml.
    "stac_url": {"type": "string", "default": "", "required": False},
    "stac_collection": {"type": "string", "default": "subsidence-rates", "required": False},
    "ckan_url": {"type": "string", "default": "https://ckan.tacc.utexas.edu", "required": False},
    "ckan_token": {"type": "string", "default": "", "required": False},
}

# Output-side publication (design 2026-11-05-output-publish-etl.md). The arguments of
# a catalog_register step. The first group is bound by the adapter from settings and
# the run, never from user args; the second is the user-facing configuration, with
# allowed_values from the deployment allow-lists.
PUBLISH_STEP_TYPE = "catalog_register"
PUBLISH_MANAGED_ARGS = ("tapis_base_url", "stac_url", "ckan_url", "stac_item_id", "execution_id", "product_pattern",
                        "catalogs")
PUBLISH_USER_ARGS = ("stac_collection", "ckan_org", "public")
# Catalogs a publish step may leave out at the user's choice. CKAN is never optional:
# the STAC Item's assets are CKAN resource URLs, so STAC without CKAN has nothing to
# point at, while CKAN without STAC is a complete (if undiscoverable-by-map) dataset.
PUBLISH_REQUIRED_CATALOG = "ckan"
PUBLISH_OPTIONAL_CATALOGS = ("stac",)


def publish_catalog_options(tokens: list[str]) -> list[list[str]]:
    """The catalog combinations a user may pick for a publisher: the full set first,
    then the full set minus each optional catalog (``[["ckan", "stac"], ["ckan"]]``)."""
    full = sorted({str(t).lower() for t in tokens if t})
    options = [full]
    for optional in PUBLISH_OPTIONAL_CATALOGS:
        reduced = [t for t in full if t != optional]
        if reduced and reduced != full and reduced not in options:
            options.append(reduced)
    return options


def publish_params() -> dict[str, dict[str, Any]]:
    """Pipeline-param definitions of a publish step, from the current settings."""
    collections = list(getattr(settings, "publish_allowed_collection_list", []) or [])
    orgs = list(getattr(settings, "publish_allowed_org_list", []) or [])
    default_collection = getattr(settings, "publish_default_collection", "subsidence-rates-dev")
    default_org = getattr(settings, "publish_default_org", "dso-internal")
    return {
        "stac_url": {"type": "string", "default": "", "required": False},
        "ckan_url": {"type": "string", "default": "", "required": False},
        "stac_item_id": {"type": "string", "default": "", "required": False},
        "execution_id": {"type": "string", "required": False,
                         "description": "Ensemble Manager logical workflow execution"},
        # No default here: the piece's own parameters_schema_json carries the model's
        # filename patterns, and the task falls back to *.tif when it is empty.
        "product_pattern": {"type": "string", "required": False},
        # Bound from the plan's target contract; empty means every catalog the piece writes.
        "catalogs": {"type": "string", "default": "", "required": False,
                     "description": "Catalogs the step writes to (ckan or ckan+stac)"},
        "stac_collection": {"type": "string", "default": default_collection, "required": False,
                            "description": "STAC collection to publish into",
                            **({"allowed_values": collections} if collections else {})},
        "ckan_org": {"type": "string", "default": default_org, "required": False,
                     "description": "CKAN organisation that owns the dataset",
                     **({"allowed_values": orgs} if orgs else {})},
        "public": {"type": "boolean", "default": False, "required": False,
                   "description": "Make the CKAN dataset public"},
    }


def plan_publishes(steps: list[dict[str, Any]]) -> bool:
    return any(str(s.get("transform_type") or "").lower() == PUBLISH_STEP_TYPE for s in steps)


# The geo_toolkit built-in step (design 2026-12-12-geospatial-toolkit.md): one call to the
# toolkit actor, whose output goes to a folder of the run's staging folder on the exec system.
GEO_TOOLKIT_STEP_TYPE = "geo_toolkit"


def plan_uses_run_folder(steps: list[dict[str, Any]]) -> bool:
    """Whether a plan has a step that writes into the run's own staging folder, so that the
    submit must name one (flow_staging_uri) even when the plan is no flow."""
    return any(str(s.get("transform_type") or "").lower() == GEO_TOOLKIT_STEP_TYPE for s in steps)


def geo_toolkit_wait_seconds(constants: dict[str, str]) -> int:
    """How long a geo_toolkit step waits for the actor: its WAIT_SECONDS constant, held to the
    configured ceiling (which is also the default)."""
    ceiling = max(settings.geo_toolkit_wait_ceiling_seconds, 1)
    try:
        wanted = int(constants.get("WAIT_SECONDS") or ceiling)
    except ValueError:
        raise ValueError("WAIT_SECONDS must be a whole number of seconds")
    return max(1, min(wanted, ceiling))


# Staging of input-side ETL results (design 2026-11-05-aoi-etl-piece.md, section 3).
# Spliced into the (dedented) model task source only when a run has input steps.
_INPUT_STAGING_DEFS = textwrap.dedent(
    """
    import hashlib
    _input_stages = __INPUT_STAGES__
    _staging_dir = _input("INPUT_STAGING_DIR", "", allow_environment=False).strip()

    def _put_file(_system, _path, _data):
        # Tapis Files v3 insert: multipart POST; it creates missing parent
        # directories and overwrites, so a retry writes identical bytes.
        _url_path = "/v3/files/ops/%s/%s" % (_up.quote(_system, safe=""), _up.quote(_path.lstrip("/"), safe="/"))
        _crlf = chr(13) + chr(10)
        _mark = "svoinput" + hashlib.sha256(_data).hexdigest()[:24]
        _body = (("--%s" % _mark + _crlf
                  + 'Content-Disposition: form-data; name="file"; filename="%s"' % _path.rsplit("/", 1)[-1] + _crlf
                  + "Content-Type: application/octet-stream" + _crlf + _crlf).encode()
                 + _data + (_crlf + "--%s--" % _mark + _crlf).encode())
        for _try in range(3):
            _request_obj = _ur.Request(
                _base + _url_path, data=_body, method="POST",
                headers={"X-Tapis-Token": _auth["token"], "Accept": "application/json",
                         "Content-Type": "multipart/form-data; boundary=" + _mark})
            try:
                with _ur.urlopen(_request_obj, timeout=90) as _resp:
                    _note({"method": "POST", "path": _url_path, "status": _resp.getcode()})
                    return
            except _ue.HTTPError as exc:
                _note({"method": "POST", "path": _url_path, "status": exc.code})
                if exc.code == 401 and _try == 0 and _fetch_token():
                    continue
                if exc.code < 500 and exc.code != 429:
                    _die("could not write the produced input to Tapis Files (HTTP %s)" % exc.code,
                         "INPUT_STAGING_FAILED", {"http_status": exc.code})
            except (_ue.URLError, OSError, http.client.HTTPException):
                _note({"method": "POST", "path": _url_path, "status": "transport_error"})
            time.sleep(2 * (_try + 1))
        _die("could not write the produced input to Tapis Files", "INPUT_STAGING_FAILED")

    def _stage_inputs(_definition):
        _system = str(_definition.get("execSystemId") or "")
        if not (_system and _staging_dir):
            _die("input staging needs the job's execSystemId and the resolved input_staging_dir",
                 "INPUT_STAGING_FAILED")
        _list = _definition.get("fileInputs")
        if not isinstance(_list, list):
            _list = _definition["fileInputs"] = []
        for _stage in _input_stages:
            if any(isinstance(_i, dict) and _i.get("name") == _stage["app_input"] for _i in _list):
                _die("input %s is already supplied by a bound dataset; remove the input step or the binding"
                     % _stage["app_input"], code="INPUT_CONFLICT")
            _content = _input(_stage["env"], "", allow_environment=False)
            if not _content:
                _die("the input step for %s produced no content" % _stage["app_input"],
                     "INPUT_STAGING_FAILED")
            _data = str(_content).encode()
            _path = "%s/%s.%s" % (_staging_dir.rstrip("/"), _stage["name"], _stage["ext"])
            _put_file(_system, _path, _data)
            _uri = "tapis://%s/%s" % (_system, _path.lstrip("/"))
            _note({"method": "STAGE", "path": _stage["app_input"], "status": "ok",
                   "sha256": hashlib.sha256(_data).hexdigest(), "uri": _uri})
            _list.append({"name": _stage["app_input"], "sourceUrl": _uri})

    """).lstrip("\n")
OUTPUT_FILE_PATTERN = r"^[A-Za-z0-9._\-*?\[\]{}:]{1,255}$"


def output_file_error(value: Any) -> str | None:
    """Why ``value`` is not an acceptable ``model_task.output_file``, or None.

    A base name or glob in the job archive root. The generated model task
    applies the same pattern, so no layer trusts the previous one.
    """
    if not isinstance(value, str) or not re.fullmatch(OUTPUT_FILE_PATTERN, value):
        return "output_file must be a file name or glob of 1-255 characters from A-Za-z0-9._-*?[]{}:"
    if value in (".", ".."):
        return "output_file must not be . or .."
    if value.lower().startswith("tapisjob"):
        return "output_file must not name a Tapis job service file (tapisjob*)"
    if "{param:" in value:
        return "output_file is an unresolved {param:...} reference; the Ensemble Manager must resolve it"
    return None


_INPUT_STAGING_CALL = "    _stage_inputs(_definition)\n"

OUTPUT_DIRECTORY_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9._\-]{0,254}$"


def output_directory_error(value: Any) -> str | None:
    """Why ``value`` is not an acceptable archived output folder, or None.

    One plain folder name in the job archive root: no glob and no ``/``, so the
    file-name grammar (``OUTPUT_FILE_PATTERN``) is left as it is.
    """
    if not isinstance(value, str) or not re.fullmatch(OUTPUT_DIRECTORY_PATTERN, value) or value in (".", ".."):
        return "output directory must be one folder name of 1-255 characters from A-Za-z0-9._-"
    if value.lower().startswith("tapisjob"):
        return "output directory must not name a Tapis job service file (tapisjob*)"
    return None


# The model node of a graph plan (a descriptor with a ``node``) follows the outcome protocol of
# every task of a graph (see stored_source._OUTCOME_HEAD): the engine stops a whole pipeline at the
# first task that exits non-zero, so a failed model must end with exit 0 and say so in its own
# output ``outcome`` and on its last line, and the flow steps that read it skip themselves. The
# liveness signal ``finished`` goes out first, as it does for any model. Each pair is
# (text of the code above, what replaces it).
_MODEL_OUTCOME = (
    ('    raise RuntimeError("%s: %s" % (code, message))\n',
     '    _ctx_set("outcome", "error")\n'
     '    # Whoever waits for this task reads the token it ends with; it skips before using it.\n'
     '    _ctx_set("token", str(((globals().get("_auth") or {}).get("token")) or ""))\n'
     '    print(json.dumps({"status": "error", "code": code, "message": message[:500], "svo_flow_outputs": {}}))\n'
     '    raise SystemExit(0)\n'),
    ('        _ctx.set_output("token", _auth["token"])\n',
     '        _ctx.set_output("token", _auth["token"])\n'
     '        _ctx.set_output("outcome", "ok")\n'),
    ('print(json.dumps(_manifest))\n',
     'print(json.dumps(_manifest))\n'
     'print(json.dumps({"status": "ok", "svo_flow_outputs": {"result": _resource_uri}}))\n'),
    ('_attempts = []\n',
     '_attempts = []\n'
     '\n'
     'def _ctx_set(name, value):\n'
     '    if _ctx is not None:\n'
     '        try:\n'
     '            _ctx.set_output(name, value)\n'
     '        except Exception:\n'
     '            pass\n'),
)
# The id of the model task of a graph plan. It is the one the run signals under (run_state.SIGNAL_TASK_ID).
MODEL_NODE_TASK_ID = "model"


def _model_execution_code(model_task: dict[str, Any]) -> str:
    """Return the SVO-owned model submit/poll/output-discovery function.

    The function captures the provider UUID returned by ``/v3/jobs/submit``.
    Every later Jobs request uses that exact UUID; no workflow execution ID,
    job-name search, or guessed archive directory is used as identity.
    """
    job_definition = model_task.get("job_definition") or {}
    output_name = model_task.get("output_name") or ""
    output_format = model_task.get("output_format") or ""
    output_file = model_task.get("output_file") or ""
    # Renewal only when per-run tokens are on; otherwise the stage keeps the
    # token it was given for the whole wait, as before.
    renew_ttl = run_token_ttl() if settings.run_token_enabled else 0
    source = textwrap.dedent(
        """
        import base64, fnmatch, http.client, json, re, socket, time, urllib.error as _ue, urllib.parse as _up, urllib.request as _ur
        try:
            from owe_python_sdk.runtime import execution_context as _ctx
        except Exception:
            _ctx = None

        def _input(name, default="", allow_environment=True):
            value = None
            if _ctx is not None:
                try:
                    value = _ctx.get_input(name)
                except Exception:
                    value = None
            # Hosted composite tasks must receive the caller's token through
            # the workflow argument binding.  Environment fallback remains
            # useful for local/generated-code tests, but is never consulted
            # when the hosted execution context is present and the caller
            # token is requested with allow_environment=False.
            if value in (None, "") and (allow_environment or _ctx is None):
                import os
                value = os.environ.get(name, default)
            return default if value in (None, "") else value

        _signal_url = _input("SIGNAL_URL", "", allow_environment=False).strip()
        _signal_token = _input("SIGNAL_TOKEN", "", allow_environment=False).strip()
        _signal_expires = _input("SIGNAL_EXPIRES", "", allow_environment=False).strip()

        def _signal(event, retry_for=5, **fields):
            # Best-effort liveness report to the adapter (app/run_state.py). It
            # never changes this task's outcome, and never prints the request,
            # the token or an exception: Workflows captures stdout.
            if not (_signal_url and _signal_token):
                return
            payload = {"schema": 1, "event": event, "task_id": "model", "attempt": 1}
            payload.update({k: v for k, v in fields.items() if v is not None})
            request = _ur.Request(
                _signal_url, data=json.dumps(payload).encode(), method="POST",
                headers={"Content-Type": "application/json",
                         "X-Run-Signal-Token": _signal_token,
                         "X-Run-Signal-Expires": _signal_expires})
            deadline = time.time() + retry_for
            delay = 1
            while True:
                try:
                    with _ur.urlopen(request, timeout=5):
                        return
                except Exception:
                    if time.time() >= deadline:
                        return
                    time.sleep(delay)
                    delay = min(delay * 2, 10)

        # First action: the staleness sweep treats silence after dispatch as a
        # task that never ran, so this must go out before anything can fail.
        _signal("started", retry_for=60)

        _attempts = []

        def _die(message, code="MODEL_OUTPUT_DISCOVERY_FAILED", details=None):
            payload = {"schema_version": 1, "status": "error", "code": code,
                       "message": message, "attempts": _attempts[-40:]}
            if details:
                payload["details"] = details
            text = json.dumps(payload)
            if _ctx is not None:
                try:
                    _ctx.set_output("result", text)
                except Exception:
                    pass
            print(text)
            _signal("finished", code=code, message=message[:500],
                    job_uuid=(details or {}).get("job_uuid"),
                    job_status=(details or {}).get("status"))
            # SystemExit is rendered by Tapis Workflows as `Task Failed: []`,
            # discarding the structured diagnostic.  A bounded RuntimeError
            # keeps the task failed while preserving the safe category/message
            # in the workflow task's last_message.
            raise RuntimeError("%s: %s" % (code, message))

        _base = _input("TAPIS_BASE_URL", "https://portals.tapis.io").rstrip("/")
        _token = _input("TAPIS_TOKEN", "", allow_environment=False).strip()
        _job_definition = __JOB_DEFINITION__
        _job_name = __JOB_NAME__
        _output_name = __OUTPUT_NAME__.lower()
        _output_format = __OUTPUT_FORMAT__.lower()
        _output_file = __OUTPUT_FILE__
        _renew_ttl = __RENEW_TTL__
        if _output_file and (not re.fullmatch(__OUTPUT_FILE_PATTERN__, _output_file)
                             or _output_file in (".", "..") or "{param:" in _output_file
                             or _output_file.lower().startswith("tapisjob")):
            _die("model output file binding is not a valid archive file name",
                 "MODEL_OUTPUT_FILE_INVALID", {"output_file": _output_file[:255]})
        if not _token:
            _die("TAPIS_TOKEN is required for the composite model stage", "MODEL_SUBMISSION_AUTH_REQUIRED")
        # The live token sits in a dict so renewal can swap it without rebinding a global.
        _auth = {"token": _token, "retry_at": 0.0}

        def _claims(token):
            try:
                payload = token.split(".")[1]
                payload += "=" * (-len(payload) % 4)
                return json.loads(base64.urlsafe_b64decode(payload))
            except Exception:
                return {}

        def _renew_if_due(force=False):
            # Mint a fresh token from the live one before it expires, so the wait is
            # bounded by the job and not by any single token's lifetime. A failed
            # renewal is retried shortly; the current token keeps working until it
            # actually expires, and a rejected token still ends the stage.
            # force=True skips the due check; it is used once, at the end, to hand
            # the next stage a token with a full lifetime.
            if not _renew_ttl or (not force and time.time() < _auth["retry_at"]):
                return
            claims = _claims(_auth["token"])
            expires_at = claims.get("exp")
            if not force and (not expires_at or int(expires_at) - time.time() > max(300, _renew_ttl // 4)):
                return
            body = {
                "token_tenant_id": claims.get("tapis/tenant_id") or "portals",
                "account_type": "user",
                "token_username": claims.get("tapis/username"),
                "target_site_id": "__TARGET_PREFIX__-%x" % int(time.time()),
                "access_token_ttl": _renew_ttl,
            }
            request = _ur.Request(
                _base + "/v3/tokens", data=json.dumps(body).encode(),
                headers={"X-Tapis-Token": _auth["token"], "Content-Type": "application/json"},
                method="POST")
            try:
                with _ur.urlopen(request, timeout=90) as response:
                    fresh = (((json.loads(response.read().decode()) or {}).get("result") or {})
                             .get("access_token") or {}).get("access_token")
            except Exception:
                fresh = None
            if fresh:
                _auth["token"] = fresh
            else:
                _auth["retry_at"] = time.time() + 30

        # Token keeper (adapter run_tokens.py): the engine can start this task
        # hours after dispatch, after the token in the args has expired. The
        # adapter keeps a live copy and serves it at TOKEN_URL to the holder of
        # this run's fetch credential. Best effort and silent, like _signal:
        # nothing here prints, and a failed fetch just leaves the current token.
        _token_url = _input("TOKEN_URL", "", allow_environment=False).strip()
        _fetch_cred = _input("TOKEN_FETCH_TOKEN", "", allow_environment=False).strip()
        _fetch_expires = _input("TOKEN_FETCH_EXPIRES", "", allow_environment=False).strip()
        __RUN_TOKEN_FETCH__

        def _token_expired_or_due():
            expires_at = _claims(_auth["token"]).get("exp")
            if not expires_at:
                return False
            margin = max(300, (_renew_ttl or 0) // 4)
            return int(expires_at) - time.time() <= margin

        class _Transient(Exception):
            pass

        def _note(entry):
            _attempts.append(entry)
            del _attempts[:-200]

        def _request(path, method="GET", payload=None, tolerate=False, auth_retry=True):
            # tolerate=True raises _Transient for network errors and 5xx/429 so a
            # long wait can ride out an outage. A 401 (expired token) gets one
            # fetch from the adapter's token keeper and one retry; 403 is a real
            # authorization failure and ends the stage at once.
            body = None if payload is None else json.dumps(payload).encode()
            headers = {"X-Tapis-Token": _auth["token"], "Accept": "application/json"}
            if body is not None:
                headers["Content-Type"] = "application/json"
            request = _ur.Request(_base + path, data=body, headers=headers, method=method)
            try:
                with _ur.urlopen(request, timeout=90) as response:
                    _note({"method": method, "path": path, "status": response.getcode()})
                    return json.loads(response.read().decode())
            except _ue.HTTPError as exc:
                _note({"method": method, "path": path, "status": exc.code})
                if exc.code == 401 and auth_retry and _fetch_token():
                    if method == "POST" and path.endswith("/jobs/submit"):
                        # Tapis may have accepted the job before the 401 surfaced;
                        # attach to it by name rather than submit a duplicate.
                        _dup = _existing_job()
                        if _dup:
                            _note({"method": "ATTACH", "path": "/v3/jobs/" + _dup, "status": "existing_job"})
                            return {"result": {"uuid": _dup}}
                    return _request(path, method, payload, tolerate, auth_retry=False)
                if exc.code in (401, 403):
                    _die(
                        "the UI Tapis token was rejected during model %s (HTTP %s)"
                        % (method.lower(), exc.code),
                        "MODEL_PROVIDER_AUTH_FAILED",
                        {"http_status": exc.code, "operation": method.lower(), "path": path},
                    )
                if tolerate and (exc.code >= 500 or exc.code in (408, 429)):
                    raise _Transient()
                _die("Tapis model request failed with HTTP %s" % exc.code,
                     "MODEL_PROVIDER_REQUEST_FAILED")
            except (_ue.URLError, OSError, http.client.HTTPException, ValueError) as exc:
                _note({"method": method, "path": path,
                       "status": "transport_error", "error": type(exc).__name__})
                if tolerate:
                    raise _Transient()
                _die("Tapis model request failed: %s" % type(exc).__name__,
                     "MODEL_PROVIDER_REQUEST_FAILED")

        def _request_retry(path):
            # One-off reads after the job finished: a blip here must not discard the run.
            for _try in range(6):
                try:
                    return _request(path, tolerate=True)
                except _Transient:
                    time.sleep(10)
            _die("Tapis kept failing after the model job finished",
                 "MODEL_PROVIDER_REQUEST_FAILED")

        def _find(value, names):
            if isinstance(value, dict):
                for name in names:
                    if value.get(name):
                        return value[name]
                for child in value.values():
                    found = _find(child, names)
                    if found:
                        return found
            elif isinstance(value, list):
                for child in value:
                    found = _find(child, names)
                    if found:
                        return found
            return None

        def _existing_job():
            # The Workflows engine can fail this task (e.g. a Kubernetes 504 while it
            # polls) after the Tapis job was already submitted, and may then retry the
            # task. Attach to that job instead of submitting a duplicate. Job names are
            # unique per execution, and a failed/cancelled job is not worth attaching to.
            if not _job_name:
                return None
            _found = _request_retry(
                "/v3/jobs/list?search=name.eq.%s&select=uuid,name,status,created"
                "&orderBy=created(desc)" % _up.quote(_job_name, safe=""))
            for _candidate in ((_found or {}).get("result") or []):
                if not isinstance(_candidate, dict) or _candidate.get("name") != _job_name:
                    continue
                _state = str(_candidate.get("status") or "").upper()
                if _state in {"FAILED", "CANCELLED", "CANCELED", "KILLED", "SYSTEM_ERROR"}:
                    continue
                if _candidate.get("uuid"):
                    return str(_candidate["uuid"])
            return None

        # Late start (the engine held this task past the baked token's life):
        # swap in a live token before the first Tapis call, and say so clearly
        # if none can be had, instead of a misleading "token rejected".
        if _token_expired_or_due():
            _fetched = _fetch_token()
            _exp = _claims(_auth["token"]).get("exp")
            if not _fetched and _exp and int(_exp) <= time.time():
                _die("the run token expired before the model task started and no live "
                     "token could be fetched from the adapter",
                     "RUN_TOKEN_EXPIRED_BEFORE_START",
                     {"token_fetch_configured": bool(_token_url and _fetch_cred)})

        _credentials_url = _input("CREDENTIALS_URL", "", allow_environment=False).strip()

        __INPUT_STAGING_DEFS__
        def _submit_definition():
            # Copy of _job_definition for the submit call only: the secrets bound
            # to this run are fetched from the adapter (authorised by the signal
            # token) and added to the copy in memory. _job_definition itself,
            # and anything printed about it, never holds the values.
            _definition = json.loads(json.dumps(_job_definition))
            _inputs = _definition.get("fileInputs")
            if isinstance(_inputs, list):
                # A user-supplied netrc must never override the system credential.
                _definition["fileInputs"] = [
                    _i for _i in _inputs
                    if not (isinstance(_i, dict) and _i.get("name") == "earthdata-netrc")]
            __INPUT_STAGING_CALL__
            if not _credentials_url:
                return _definition
            if not _signal_token:
                _die("credential endpoint configured but no run signal token was issued",
                     code="SECRET_UNAVAILABLE")
            _creds = None
            for _try in range(3):
                try:
                    with _ur.urlopen(_ur.Request(
                            _credentials_url, method="GET",
                            headers={"X-Run-Signal-Token": _signal_token,
                                     "X-Run-Signal-Expires": _signal_expires,
                                     "Accept": "application/json"}), timeout=10) as _resp:
                        _creds = json.loads(_resp.read().decode()) or {}
                    break
                except _ue.HTTPError as exc:
                    _note({"method": "FETCH", "path": "run-credentials", "status": exc.code})
                    if exc.code < 500 and exc.code != 429:
                        break  # 404/403/409: the run bound secrets, so this is a failure
                except Exception:
                    _note({"method": "FETCH", "path": "run-credentials", "status": "transport_error"})
                time.sleep(2 * (_try + 1))
            _env_values = _creds.get("env") if isinstance(_creds, dict) else None
            if not (isinstance(_env_values, dict) and _env_values):
                _die("could not obtain the run's secrets from the adapter",
                     "SECRET_UNAVAILABLE")
            _params = _definition.setdefault("parameterSet", {})
            _env = _params.get("envVariables")
            if not isinstance(_env, list):
                _env = _params["envVariables"] = []
            for _key, _value in _env_values.items():
                # Replace, never duplicate: Tapis rejects repeated env keys.
                _env[:] = [_e for _e in _env if not (isinstance(_e, dict) and _e.get("key") == _key)]
                _env.append({"key": str(_key), "value": str(_value)})
            return _definition

        _job_uuid = _existing_job()
        if _job_uuid:
            _note({"method": "ATTACH", "path": "/v3/jobs/" + _job_uuid, "status": "existing_job"})
        else:
            _submitted = _request("/v3/jobs/submit", method="POST", payload=_submit_definition())
            _job_uuid = _find(_submitted, {"uuid", "jobUuid", "jobUUID"})
            if not _job_uuid:
                _die("Tapis did not return a model job UUID", "MODEL_PROVIDER_JOB_ID_MISSING")
            _job_uuid = str(_job_uuid)
        _signal("job_submitted", job_uuid=_job_uuid, job_name=_job_name,
                attached=bool(_attempts and _attempts[-1].get("status") == "existing_job"))
        _status_path = "/v3/jobs/%s/status" % _up.quote(_job_uuid, safe="")
        _terminal = None
        _outage_wait = 0
        while True:
            _renew_if_due()
            try:
                _status_payload = _request(_status_path, tolerate=True)
            except _Transient:
                # A Tapis or network outage says nothing about the job, which keeps running.
                # Keep asking, less often the longer it lasts, and end the stage only on the
                # job's own end, a refused token or an unknown job (the _request dies above).
                _outage_wait = min(300, max(15, _outage_wait * 2))
                time.sleep(_outage_wait)
                continue
            _outage_wait = 0
            _status_result = ((_status_payload or {}).get("result")
                              if isinstance(_status_payload, dict) else None)
            _status = str(_find(_status_result, {"status", "state", "job_status", "jobStatus"})
                          or _find(_status_payload, {"state", "job_status", "jobStatus"})
                          or "").upper().replace(" ", "_")
            if _status in {
                "FINISHED",
                "COMPLETED",
                "SUCCESS",
                "SUCCEEDED",
                "NORMAL_COMPLETION",
            }:
                _terminal = _status
                break
            if _status in {"FAILED", "CANCELLED", "CANCELED", "KILLED", "SYSTEM_ERROR"}:
                _die("model job %s ended with status %s" % (_job_uuid, _status),
                     "MODEL_PROVIDER_JOB_FAILED", {"job_uuid": _job_uuid, "status": _status})
            time.sleep(5)

        _detail = _request_retry("/v3/jobs/%s" % _up.quote(_job_uuid, safe=""))
        _job = (_detail.get("result") if isinstance(_detail, dict) else None) or {}
        # Tapis pages the listing (default 100 entries), so walk it until an empty page.
        _page_size, _max_pages = 1000, 5
        _listed = []
        _truncated = False
        for _page in range(_max_pages):
            _files_payload = _request_retry("/v3/jobs/%s/output/list/?limit=%d&skip=%d" % (
                _up.quote(_job_uuid, safe=""), _page_size, _page * _page_size))
            _files_result = (_files_payload or {}).get("result") or []
            if isinstance(_files_result, dict):
                _files_result = (_files_result.get("files") or _files_result.get("items") or
                                 _files_result.get("results") or [])
            _listed.extend(_files_result)
            # Stop on an empty page, not a short one: Tapis may cap ``limit``
            # below what was asked, and a short page would then hide the rest.
            if not _files_result:
                break
        else:
            _truncated = True
        _files = [entry for entry in _listed if isinstance(entry, dict) and entry.get("type") != "dir"
                  and not str(entry.get("name") or "").lower().startswith("tapisjob")]
        _names = [str(entry.get("name") or "") for entry in _files]

        def _output_details(**extra):
            details = {"job_uuid": _job_uuid, "output_file": _output_file or None,
                       "output_name": _output_name, "archived_files": _names[:40],
                       "listed": len(_files), "truncated": _truncated}
            details.update(extra)
            return details

        _selected_by = "name"
        if _output_file:
            _selected_by = "binding"
            _is_glob = "*" in _output_file or "?" in _output_file
            _matches = [entry for entry in _files if (
                fnmatch.fnmatchcase(str(entry.get("name") or ""), _output_file) if _is_glob
                else str(entry.get("name") or "") == _output_file)]
            if not _matches:
                # Near misses share a literal binding's extension; a glob has none to share.
                _ext = "" if _is_glob else (_output_file.rsplit(".", 1)[1] if "." in _output_file else "")
                _candidates = [n for n in _names if _ext and n.endswith("." + _ext)]
                _die("model output file %s was not found in the job archive" % _output_file,
                     "MODEL_OUTPUT_MISSING",
                     _output_details(candidates=_candidates[:20],
                                     hint="re-register the configuration's output binding"))
            if len(_matches) > 1:
                _die("model output file %s matched %d archived files" % (_output_file, len(_matches)),
                     "MODEL_OUTPUT_AMBIGUOUS", _output_details())
            _selected = _matches[0]
        else:
            _wanted = _output_name
            _exact = [entry for entry in _files if str(entry.get("name") or "").lower() == _wanted]
            if len(_exact) == 1:
                _selected = _exact[0]
            else:
                _extensions = ([".cbc", ".cbb"] if _wanted in {"cbc", "cbb"} or "cbc" in _output_format
                               else (["." + _wanted] if _wanted else []))
                _matches = [entry for entry in _files if any(
                    str(entry.get("name") or "").lower().endswith(ext) for ext in _extensions)]
                if len(_matches) != 1:
                    _die("model output %s was not uniquely matched" % _output_name,
                         "MODEL_OUTPUT_AMBIGUOUS", _output_details())
                _selected = _matches[0]

        _url = str(_selected.get("url") or _selected.get("uri") or "")
        _parsed = _up.urlparse(_url)
        if _parsed.scheme == "tapis" and _parsed.netloc and _parsed.path:
            _resource_uri = _url
        else:
            _system = str(_job.get("archiveSystemId") or _job.get("archive_system_id") or
                          _job_definition.get("archiveSystemId") or "")
            _path = str(_selected.get("path") or "").lstrip("/")
            if not _system or not _path:
                _die("Tapis did not return a complete path for the selected model output",
                     "MODEL_OUTPUT_PATH_MISSING", {"job_uuid": _job_uuid})
            _resource_uri = "tapis://%s/%s" % (_system, _path)
        _manifest = {"schema_version": 1, "status": "ok", "resource_uri": _resource_uri,
                     "model_output_key": _output_name, "model_job_name": _job_name,
                     "model_job_uuid": _job_uuid, "archived_name": _selected.get("name"),
                     "output_file": _output_file or None, "selected_by": _selected_by}
        # Later stages run after this wait, possibly past the lifetime of the token
        # the run was submitted with, so hand them this stage's live token. A failed
        # mint keeps the current token, which Tapis may still accept.
        _renew_if_due(force=True)
        if _ctx is not None:
            try:
                _ctx.set_output("result", _resource_uri)
                _ctx.set_output("token", _auth["token"])
            except Exception:
                pass
        _signal("finished", job_uuid=_job_uuid, job_status=_terminal,
                condition=str(_job.get("condition") or "") or None)
        print(json.dumps(_manifest))
        """
    )
    if model_task.get("node"):
        # The model node of a graph: it reports how it went and exits 0 (see _MODEL_OUTCOME).
        for before, after in _MODEL_OUTCOME:
            assert source.count(before) == 1, before
            source = source.replace(before, after, 1)
    stages = model_task.get("input_stages") or []
    # Without produced inputs both placeholders vanish and the code is unchanged.
    source = source.replace(
        "__INPUT_STAGING_DEFS__\n", _INPUT_STAGING_DEFS if stages else "", 1
    ).replace(
        "__RUN_TOKEN_FETCH__\n", RUN_TOKEN_FETCH_CODE, 1
    ).replace(
        "    __INPUT_STAGING_CALL__\n", _INPUT_STAGING_CALL if stages else "", 1
    )
    return (
        source.replace("__JOB_DEFINITION__", repr(job_definition))
        .replace("__INPUT_STAGES__", repr([
            {"env": f"INPUT_{k}", "name": st["name"], "app_input": st["app_input_name"],
             "ext": st["extension"]} for k, st in enumerate(stages)]))
        .replace("__JOB_NAME__", repr(job_definition.get("name") or ""))
        .replace("__OUTPUT_NAME__", repr(output_name))
        .replace("__OUTPUT_FORMAT__", repr(output_format))
        .replace("__RENEW_TTL__", str(renew_ttl))
        .replace("__TARGET_PREFIX__", settings.run_token_target_prefix)
        .replace("__OUTPUT_FILE_PATTERN__", repr(OUTPUT_FILE_PATTERN))
        # Last: the value is caller-controlled and must never be re-scanned
        # for another placeholder.
        .replace("__OUTPUT_FILE__", repr(output_file))
    )


# ---------------------------------------------------------------------------
# Input-side ETL: tasks that run before the model and hand it file inputs
# (design 2026-11-05-aoi-etl-piece.md, section 4).
# ---------------------------------------------------------------------------
_INPUT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_INPUT_EXT_RE = re.compile(r"^[a-z0-9]{1,8}$")


def _input_param_definitions(item: dict[str, Any]) -> list[dict[str, Any]]:
    """Chain-local parameters of one input step (pipeline-wide ones excluded)."""
    from .planner import parameter_definitions  # lazy: planner imports models
    return [d for d in parameter_definitions(item.get("steps") or [])
            if d["name"] not in STANDARD_PARAMS and d["name"] != "source_uri"]


def input_stage_arg_names(input_steps: list[dict[str, Any]] | None) -> set[str]:
    """Pipeline args a run's input steps may be given (`in<k>_source`, `in<k>_<param>`)."""
    names: set[str] = set()
    for k, item in enumerate(input_steps or []):
        names.add(f"in{k}_source")
        names.update(f"in{k}_{d['name']}" for d in _input_param_definitions(item))
    return names


# Server-injected, secret-bearing standard params an input step may never bind.
def _wire_geo_toolkit(task: dict[str, Any], inputs: dict[str, Any], params: dict[str, dict[str, Any]],
                      task_id: str, constants: dict[str, str]) -> None:
    """What a geo_toolkit task is given beyond its registration: where in the run's staging
    folder to write, the toolkit actor, the wait and a time limit to match. The actor, the
    Tapis address and the staging folder come from the adapter, never from a caller's args:
    the caller's token goes to that address."""
    wait = geo_toolkit_wait_seconds(constants)
    poll = max(settings.geo_toolkit_poll_seconds, 1)
    inputs.pop("WAIT_SECONDS", None)
    literal = lambda value: {"type": "string", "value": str(value)}  # noqa: E731
    inputs.setdefault("TAPIS_TOKEN", {"type": "string", "value_from": {"args": "tapis_token"}})
    inputs["TAPIS_BASE_URL"] = literal(settings.tapis_base_url)
    if settings.geo_toolkit_actor_id:
        inputs["GEO_ACTOR_ID"] = literal(settings.geo_toolkit_actor_id)
    inputs["OUTPUT_FOLDER"] = {"type": "string", "value_from": {"args": "flow_staging_uri"}}
    inputs["OUTPUT_STEP"] = literal(task_id)
    inputs["ACTOR_POLL_SECONDS"] = literal(poll)
    inputs["ACTOR_POLL_COUNT"] = literal(-(-wait // poll))
    params.setdefault("flow_staging_uri", {
        "type": "string", "default": "", "required": False,
        "description": "The run's staging folder; filled in at submit"})
    task["output"].setdefault("details", {"type": "string"})
    task["execution_profile"] = {
        "max_retries": 0, "max_exec_time": wait + max(settings.geo_toolkit_exec_margin_seconds, 0)}


def _function_code(step: dict[str, Any], inputs: dict[str, Any]) -> str:
    """Code for a hosted function task: the step's stored source (with a call to
    its entrypoint appended when it defines one), else the built-in transform.

    Tapis Workflows ignores a task-level ``entrypoint`` and runs the code as a
    script, so none is emitted.
    """
    source = step.get("python_source")
    # A step of a graph plan reports how it went and exits 0 (see stored_source._OUTCOME_HEAD).
    outcome = bool(step.get("node_key"))
    if not source:
        from . import task_code
        code = task_code.get_code(step.get("transform_type"))
        return outcome_script(code, inputs) if outcome else code
    # Every flow step, whatever it returns, reports its outputs where the adapter
    # can read them. A chain step is wrapped exactly as before.
    return runnable_code(source, step.get("python_entrypoint"), inputs, flow_output_ids(step),
                         secret_step=int(step["step"]) if step.get("secrets") else None, outcome=outcome)


# The output every task of a graph plan declares, and the inputs it reads it through: the
# task's outcome is ``ok``, ``error`` or ``skipped_upstream``, and a task waiting for others
# is given each one's as ``UPSTREAM_<n>``, ``n`` being the position in its ``depends_on``.
OUTCOME_OUTPUT = "outcome"


def upstream_inputs(dependency_ids: list[str]) -> dict[str, dict[str, Any]]:
    return {f"UPSTREAM_{n}": {"type": "string", "value_from": {
                "task_output": {"task_id": dep_id, "output_id": OUTCOME_OUTPUT}}}
            for n, dep_id in enumerate(dependency_ids)}


def step_task_id(step: dict[str, Any]) -> str:
    """The pipeline task a plan step becomes. A step of a graph plan carries its node's
    key, which names the task so that two nodes' steps never share an id."""
    base = f"step-{step['step']}-{(step.get('transform_type') or 'transform')}"
    return f"n{step['node_key']}__{base}" if step.get("node_key") else base


def flow_output_ids(step: dict[str, Any]) -> dict[str, dict[str, str]] | None:
    """Task output ids for a flow step's outputs, or None for a step that is not
    part of a flow.

    The first data output keeps the id ``result`` that a chain uses, so a piece
    written for a chain works in a flow unchanged. Further data outputs are
    ``result_<position>`` and values are ``value_<name>``.
    """
    declared = step.get("flow_outputs")
    if not isinstance(declared, dict):
        return None
    positions = sorted(int(p) for p in declared.get("outputs") or [])
    return {
        "outputs": {str(p): ("result" if p == positions[0] else f"result_{p}") for p in positions},
        "values": {str(name): f"value_{name}" for name in sorted(declared.get("values") or [])},
    }


# Pipeline arguments the keeper fills (see STANDARD_PARAMS) that an app piece's task reads
# to renew the runner's token. Task inputs only, never the Tapis job's environment.
_APP_PIECE_KEEPER_INPUTS = {
    "TOKEN_URL": "token_url", "TOKEN_FETCH_TOKEN": "token_fetch_token",
    "TOKEN_FETCH_EXPIRES": "token_fetch_expires"}
_APP_ARG_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
_APP_PIECE_OWN_INPUTS = frozenset({"TAPIS_BASE_URL", "TAPIS_TOKEN", "ALLOCATION", *_APP_PIECE_KEEPER_INPUTS})


def flow_app_steps(plan_json: dict[str, Any]) -> list[dict[str, Any]]:
    """The steps of a flow plan that run as a Tapis app (none for a chain)."""
    if not isinstance(plan_json.get("flow"), dict):
        return []
    return [step for step in plan_json.get("steps") or [] if step.get("tapis_app_id")]


def _app_piece_task(
    step: dict[str, Any],
    pipeline_id: str,
    task_id: str,
    exec_system: str,
    task_ids_by_step: dict[int, str],
    steps_by_number: dict[int, dict[str, Any]],
    params: dict[str, dict[str, Any]],
    upstream: list[str] | None = None,
    model_ids_by_node: dict[str, str] | None = None,
) -> dict[str, Any]:
    """The function task for a flow step whose piece is a Tapis app.

    ``upstream`` is given for a step of a graph plan: the ids of the tasks it waits for. The
    task then reports an outcome (see ``OUTCOME_OUTPUT``) and exits 0 when the job fails."""
    from .app_piece import app_piece_code

    env_map = normalize_env_from_args(step.get("env_from_args") or {}) or {}
    refused = sorted(set(map(str, env_map.values())) & (_INPUT_SECRET_PARAMS - {"tapis_token"}))
    if refused:
        raise ValueError(f"an app piece in a flow may not bind: {', '.join(refused)}")
    keeper_envs = sorted(str(env) for env in env_map if str(env) in _APP_PIECE_KEEPER_INPUTS)
    if keeper_envs:
        raise ValueError(f"an app piece in a flow may not set the task input: {', '.join(keeper_envs)}")
    inputs: dict[str, dict[str, Any]] = {
        env: {"type": "string", "value_from": {"args": str(arg)}} for env, arg in env_map.items()}
    for env, arg in (("TAPIS_BASE_URL", "tapis_base_url"), ("TAPIS_TOKEN", "tapis_token"), ("ALLOCATION", "allocation"),
                     *_APP_PIECE_KEEPER_INPUTS.items()):
        inputs[env] = {"type": "string", "value_from": {"args": arg}}
    _declare_wire_params(step, params)
    linked, taken_away = _flow_inputs(step, env_map, task_ids_by_step, steps_by_number, model_ids_by_node)
    for env in taken_away:
        inputs.pop(env, None)
    inputs.update(linked)

    linked_positions = sorted(int(name.split("_", 1)[1]) for name in linked
                              if name.startswith("SOURCE_") and name != "SOURCE_RESULT")
    file_inputs = []
    for index, declared in enumerate(step.get("file_inputs") or []):
        if "from_input" in declared:
            task_input = f"SOURCE_{int(declared['from_input'])}"
        elif declared.get("from_arg") == "source_uri" and linked_positions:
            # Written for a chain: its source is this step's first linked input.
            task_input = f"SOURCE_{linked_positions[0]}"
        else:
            arg = str(declared["from_arg"])
            if arg in _INPUT_SECRET_PARAMS:
                raise ValueError(f"an app piece in a flow may not bind: {arg}")
            task_input = f"FILE_{index}"
            inputs[task_input] = {"type": "string", "value_from": {"args": arg}}
        if task_input not in inputs:
            raise ValueError(f"the app's file input {declared.get('name')} is linked to nothing")
        file_inputs.append({"name": str(declared["name"]), "target_path": declared.get("target_path"),
                            "task_input": task_input})

    # Settings the piece maps to the app's own arguments, and to a per-run time limit.
    app_args = []
    for index, (name, arg) in enumerate(sorted((step.get("app_args") or {}).items())):
        if not _APP_ARG_NAME.match(str(name)) or str(arg) in _INPUT_SECRET_PARAMS:
            raise ValueError(f"an app piece may not map {arg!r} to the app argument {name!r}")
        inputs[f"APPARG_{index}"] = {"type": "string", "value_from": {"args": str(arg)}}
        app_args.append({"name": str(name), "task_input": f"APPARG_{index}"})
    minutes_arg = step.get("max_minutes_arg")
    if minutes_arg:
        if str(minutes_arg) in _INPUT_SECRET_PARAMS:
            raise ValueError(f"an app piece may not bind: {minutes_arg}")
        inputs["MAX_MINUTES"] = {"type": "string", "value_from": {"args": str(minutes_arg)}}

    ids = flow_output_ids(step) or {"outputs": {}, "values": {}}
    files = (step.get("flow_outputs") or {}).get("files") or {}
    directories = (step.get("flow_outputs") or {}).get("directories") or {}
    outputs = []
    for position, output_id in sorted(ids["outputs"].items(), key=lambda item: int(item[0])):
        wanted = files.get(position)
        folder = directories.get(position)
        if wanted is not None and output_file_error(wanted):
            raise ValueError(f"output {position}: {output_file_error(wanted)}")
        if folder is not None and output_directory_error(folder):
            raise ValueError(f"output {position}: {output_directory_error(folder)}")
        if wanted is not None and folder is not None:
            raise ValueError(f"output {position}: an output is a file or a folder, not both")
        outputs.append({"id": output_id, "directory": folder} if folder is not None
                       else {"id": output_id, "file": wanted})
    spec = {
        "app_id": str(step["tapis_app_id"]),
        "app_version": str(step.get("app_version") or "${LATEST}"),
        "exec_system": exec_system,
        "job_name": f"{pipeline_id}-{task_id}"[:64],
        "stage": str(step.get("stage") or step.get("name") or "run"),
        # Never an input the adapter owns, and never an env bound to a credential under
        # another name (MY_TOKEN: tapis_token): the job's environment is the app's, and the
        # runner's token and the keeper's address and credential stay in this task.
        "env_keys": sorted(env for env, arg in env_map.items()
                           if env in inputs and env not in _APP_PIECE_OWN_INPUTS and not _carries_secret(arg)),
        "file_inputs": file_inputs,
        "app_args": app_args,
        "max_minutes_input": "MAX_MINUTES" if minutes_arg else None,
        "max_minutes_cap": max(1, int(settings.app_piece_max_minutes_cap)),
        "approved_app": step.get("approved_app"),
        "outputs": outputs,
        "job_uuid_output": ids["values"].get("job_uuid"),
        "poll_seconds": 15,
    }
    declared_outputs = {output["id"] for output in outputs} | set(ids["values"].values()) or {"result"}
    if upstream is not None:
        spec["outcome"] = True
        spec["upstream"] = [f"UPSTREAM_{n}" for n in range(len(upstream))]
        inputs.update(upstream_inputs(upstream))
    return {
        "id": task_id,
        "type": "function",
        "runtime": "python:3.11",
        "installer": "pip",
        "description": step.get("name"),
        # ``token``: the run's token as this step ends, renewed while it waited. The steps
        # after it take this one (_hand_on_app_tokens), not the run's starting token.
        "output": {output_id: {"type": "string"}
                   for output_id in sorted(declared_outputs | {APP_TOKEN_OUTPUT}
                                           | ({OUTCOME_OUTPUT} if upstream is not None else set()))},
        # The job may queue for hours. One attempt: a retry would submit it again.
        "execution_profile": {"max_retries": 0, "max_exec_time": int(settings.model_task_max_exec_seconds)},
        "input": inputs,
        "code": app_piece_code(spec),
    }


APP_TOKEN_OUTPUT = "token"


def _hand_on_app_tokens(tasks: list[dict[str, Any]], app_piece_ids: set[str]) -> None:
    """Give each hosted task that runs after an app step the token that step ended with.

    An app step's job can queue and run for longer than the run token lives. The step
    renews its own copy from the token keeper while it waits, but a task after it reads
    ``tapis_token``, the token minted at submit, and would start with it expired. So a
    function task that takes the run's starting token and runs after an app step takes
    the ``token`` output of the nearest app step before it instead, as the steps after a
    composite model stage take the model's. App steps are left alone: each fetches a live
    token from the keeper when it starts late.
    """
    by_id = {task["id"]: task for task in tasks}
    nearest: dict[str, str | None] = {}

    def app_step_before(task_id: str) -> str | None:
        if task_id not in nearest:
            found = None
            for dependency in by_id.get(task_id, {}).get("depends_on") or []:
                dep_id = dependency.get("id")
                found = dep_id if dep_id in app_piece_ids else app_step_before(dep_id)
                if found:
                    break
            nearest[task_id] = found
        return nearest[task_id]

    for task in tasks:
        if task.get("type") != "function" or task["id"] in app_piece_ids:
            continue
        token_input = (task.get("input") or {}).get("TAPIS_TOKEN") or {}
        if token_input.get("value_from") != {"args": "tapis_token"}:
            continue
        source = app_step_before(task["id"])
        if not source:
            continue
        task["input"]["TAPIS_TOKEN"] = {
            "type": "string",
            "value_from": {"task_output": {"task_id": source, "output_id": APP_TOKEN_OUTPUT}},
        }
        # The step is already upstream; name it, as the model-token handoff does.
        if all(dependency.get("id") != source for dependency in task.get("depends_on") or []):
            task.setdefault("depends_on", []).append({"id": source})


# Put first in the code of every task of a graph plan. Tapis Workflows fails a task whose
# input reads an output the task before it never set ("No output found for task ..."), and
# one failed task stops the whole pipeline. A graph task that fails or skips sets ``outcome``
# but not its data outputs, so the task reading them could not start, never got to skip
# itself, and every other branch of the run stopped with it. So the moment a task reports
# an outcome other than ``ok``, each output it declares and has not set is set empty; the
# task reading one gets None (the SDK's get_input) and skips on its upstream outcome. A
# task that reports ``ok`` without setting an output is left to stop the pipeline as
# before, so a missing value is never passed on as an empty one.
_FILL_OUTPUTS_UNLESS_OK = '''# --- written by the SVO adapter: a task that fails or skips still sets every output it declares ---
from owe_python_sdk.runtime import execution_context as _svo_declared_ctx


def _svo_declared_outputs(_set_output, _declared):
    _done = set()

    def _set_and_fill(_id, _value, *_args, **_kwargs):
        _result = _set_output(_id, _value, *_args, **_kwargs)
        _done.add(_id)
        if _id == "outcome" and _value != "ok":
            for _other in _declared:
                if _other not in _done:
                    _set_output(_other, "")
                    _done.add(_other)
        return _result
    return _set_and_fill


_svo_declared_ctx.set_output = _svo_declared_outputs(_svo_declared_ctx.set_output, __OUTPUT_IDS__)
del _svo_declared_ctx, _svo_declared_outputs

'''


def _fill_outputs_unless_ok(tasks: list[dict[str, Any]]) -> None:
    """Have each task of a graph plan (one that reports an ``outcome``) set every output it
    declares and has not set when it reports a failure or a skip (see ``_FILL_OUTPUTS_UNLESS_OK``).
    A pipeline of a single flow is left as it is: there a failed task is meant to stop it."""
    for task in tasks:
        output_ids = sorted(task.get("output") or {})
        if task.get("type") != "function" or OUTCOME_OUTPUT not in output_ids or not task.get("code"):
            continue
        task["code"] = _FILL_OUTPUTS_UNLESS_OK.replace("__OUTPUT_IDS__", json.dumps(output_ids)) + task["code"]


def _declare_wire_params(step: dict[str, Any], params: dict[str, dict[str, Any]]) -> None:
    """Declare the pipeline arguments a flow step's links read: a flow input, or a
    value an earlier segment of the run reported."""
    for wire in step.get("wires") or []:
        source = wire.get("from") or {}
        if source.get("arg") and source["arg"] not in params:
            params[str(source["arg"])] = {
                "type": "string", "required": True, "description": "A dataset the flow takes as an input"}
        if source.get("resume") and source["resume"] not in params:
            params[str(source["resume"])] = {
                "type": "string", "required": True, "managed": True, "managed_source": "resume",
                "description": "What an earlier segment of this run reported; set when the run resumes"}


def gather_ids(step: dict[str, Any]) -> list[str]:
    """The gather tasks a flow step reads, in the order its links name them."""
    found: list[str] = []
    for wire in step.get("wires") or []:
        gather = (wire.get("from") or {}).get("gather") if isinstance(wire, dict) else None
        if isinstance(gather, str) and gather not in found:
            found.append(gather)
    return found


def _model_task_id(node: Any, model_ids_by_node: dict[str, str] | None) -> str:
    """The task that runs the graph's model node ``node``; ValueError when the plan has no such node."""
    try:
        return (model_ids_by_node or {})[str(node)]
    except KeyError:
        raise ValueError(f"a link reads the model node {node!r}, which the plan does not have") from None


def model_wire_ids(step: dict[str, Any], model_ids_by_node: dict[str, str]) -> list[str]:
    """The model tasks a flow step reads, in the order its links name them."""
    found: list[str] = []
    for wire in step.get("wires") or []:
        node = (wire.get("from") or {}).get("model") if isinstance(wire, dict) else None
        if node is not None and (task_id := _model_task_id(node, model_ids_by_node)) not in found:
            found.append(task_id)
    return found


def _gather_task(collection: dict[str, Any]) -> dict[str, Any]:
    """The function task that copies one collection input into a folder."""
    from .gather_piece import GATHER_MAX_EXEC_SECONDS, gather_code

    spec = {
        "gather_id": str(collection["gather"]),
        "label": str(collection.get("label") or ""),
        "resources": [{"name": str(r.get("name") or ""), "url": str(r["url"])}
                      for r in collection.get("resources") or []],
        "max_bytes": int(collection.get("max_bytes") or settings.flow_collection_max_bytes),
        # An edited file is checked before it is stored (gather_fetch.check_edit), and
        # may be put into the summary a later step is handed (see flow_segments).
        "check": str(collection["check"]) if collection.get("check") else "",
        "merge_key": str((collection.get("merge") or {}).get("key") or ""),
        # An edited file's address is handed to the task as an argument of the run, so a
        # link that carries a credential never sits in the registered pipeline.
        "url_input": bool(collection.get("url_arg")),
        # The content hash the plan recorded for an edited file: a fetched file with another is refused.
        **({"expected_sha256": str(collection["expected_sha256"])} if collection.get("expected_sha256") else {}),
        # What the task itself holds the run to, whatever its inputs say.
        "tapis_host": (urllib.parse.urlsplit(settings.tapis_base_url).hostname or "").lower(),
        "tapis_systems": [name.strip() for name in settings.flow_collection_tapis_systems.split(",")
                          if name.strip()],
        # An input's own limit, set by the flow's author and capped by the server, else the default.
        "resource_seconds": int(collection.get("resource_seconds") or settings.flow_collection_resource_seconds),
        "tries": max(1, int(settings.flow_collection_resource_tries)),
        "backoff_seconds": float(settings.flow_collection_retry_backoff_seconds),
        "backoff_cap_seconds": float(settings.flow_collection_retry_backoff_cap_seconds),
        "resume": bool(settings.flow_collection_resume_enabled),
        # The one https host that gets the runner's token (the catalog); empty = none.
        # One file for an ordinary input: the result is the staged file, not the folder.
        "single": bool(collection.get("single")),
        "catalog_host": (settings.flow_collection_catalog_host or "").strip().lower(),
    }
    inputs = {
        "TAPIS_TOKEN": {"type": "string", "value_from": {"args": "tapis_token"}},
        "TAPIS_BASE_URL": {"type": "string", "value_from": {"args": "tapis_base_url"}},
        "STAGING_URI": {"type": "string", "value_from": {"args": "flow_staging_uri"}},
    }
    outputs = {"result": {"type": "string"}}
    if collection.get("node"):
        # A gather of a graph plan: it reports how it went and exits 0 (see OUTCOME_OUTPUT).
        spec["outcome"] = True
        outputs[OUTCOME_OUTPUT] = {"type": "string"}
        if collection.get("url_arg"):
            spec["graph_edit"] = True  # an edited copy: its failures are reported without an address
    if spec["url_input"]:
        inputs["EDIT_URL"] = {"type": "string", "value_from": {"args": str(collection["url_arg"])}}
    if spec["merge_key"]:
        inputs["CARRIED"] = {"type": "string", "value_from": {"args": str(collection["merge"]["carried_arg"])}}
        outputs["carried"] = {"type": "string"}
    return {
        "id": spec["gather_id"],
        "type": "function",
        "runtime": "python:3.11",
        "installer": "pip",
        "description": f"Gather {spec['label']}"[:200],
        "output": outputs,
        "input": inputs,
        # Each file is retried inside the task; a second run of the whole task would
        # only copy it all again.
        "execution_profile": {"max_retries": 0, "max_exec_time": GATHER_MAX_EXEC_SECONDS},
        "code": gather_code(spec),
    }


def _flow_inputs(
    step: dict[str, Any],
    env_map: dict[str, Any],
    task_ids_by_step: dict[int, str],
    steps_by_number: dict[int, dict[str, Any]],
    model_ids_by_node: dict[str, str] | None = None,
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Task inputs for what a flow step receives through its links, and the
    inputs to take away.

    Each linked input ``k`` of the piece arrives as ``SOURCE_<k>``, from a pipeline
    argument (a flow input) or from an earlier task's output. The first linked
    input is also given under the names a chain uses: the input the piece bound
    to ``source_uri``, and ``SOURCE_RESULT`` when it comes from an earlier task (a
    step, the gather task of a collection input, or the model node of a graph, read
    through its ``result``: the location of the output it filed).
    A step with no linked input is handed no dataset at all, so the input it
    bound to ``source_uri`` is taken away. A linked setting replaces the argument
    the piece would otherwise have read for it.

    Raises ValueError for a link the piece cannot receive.
    """
    def value_from(source: dict[str, Any]) -> dict[str, Any]:
        if "arg" in source:
            return {"args": str(source["arg"])}
        if "resume" in source:
            # Made by a segment that ran before this one (flow_segments): carried
            # in as a pipeline argument, since a task of another pipeline cannot be named.
            return {"args": str(source["resume"])}
        if "gather" in source:
            # A flow input that takes a collection: the folder its gather task wrote.
            # An edited file's task also hands on the summary it was put into.
            return {"task_output": {
                "task_id": str(source["gather"]), "output_id": str(source.get("gather_output") or "result")}}
        if "model" in source:
            return {"task_output": {"task_id": _model_task_id(source["model"], model_ids_by_node),
                                    "output_id": "result"}}
        number = int(source["step"])
        ids = flow_output_ids(steps_by_number[number]) or {"outputs": {}, "values": {}}
        output_id = (ids["values"][str(source["value"])] if "value" in source
                     else ids["outputs"][str(source["output"])])
        return {"task_output": {"task_id": task_ids_by_step[number], "output_id": output_id}}

    inputs: dict[str, dict[str, Any]] = {}
    wires = [w for w in step.get("wires") or [] if w.get("to")]
    data = sorted((w for w in wires if "input" in w["to"]), key=lambda w: int(w["to"]["input"]))
    # A piece written for a chain reads its source from the argument source_uri.
    # In a flow that argument is the flow's first input, which is not this
    # step's input for every step.
    source_envs = [env for env, arg in env_map.items() if str(arg) == "source_uri"]
    for index, wire in enumerate(data):
        bound = {"type": "string", "value_from": value_from(wire["from"])}
        inputs[f"SOURCE_{int(wire['to']['input'])}"] = bound
        if index == 0:
            for env in source_envs:
                inputs[env] = dict(bound)
            if any(kind in wire["from"] for kind in ("step", "gather", "resume", "model")):
                inputs["SOURCE_RESULT"] = dict(bound)
    for wire in wires:
        if "setting" not in wire["to"]:
            continue
        name = str(wire["to"]["setting"])
        envs = [env for env, arg in env_map.items() if str(arg) == name]
        if not envs:
            # No guessing at a name: a made-up input could replace one the
            # adapter fills in, such as the runner's token.
            raise ValueError(f"the piece reads the setting {name} through no task input")
        for env in envs:
            if env in inputs or str(env).upper().startswith(("SOURCE_", "TAPIS_")):
                raise ValueError(f"a link may not replace the task input {env}")
            inputs[env] = {"type": "string", "value_from": value_from(wire["from"])}
    return inputs, ([] if data else source_envs)


_INPUT_SECRET_PARAMS = frozenset({
    "credentials_url", "signal_url", "signal_token", "signal_expires", "token_url",
    "token_fetch_token", "token_fetch_expires", "ckan_token", "stac_token", "tapis_token"})


def _carries_secret(arg: Any) -> bool:
    """Whether a pipeline argument is one the adapter fills with a credential."""
    return str(arg).strip().lower() in _INPUT_SECRET_PARAMS


def _input_stage_tasks(
    input_steps: list[dict[str, Any]],
    params: dict[str, dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Emit each input chain as hosted function tasks; return ``(tasks, stages)``.

    Task ids are ``in<k>-step-<n>-<type>`` and args ``in<k>_<param>`` so chains
    never collide with each other or with the post-model steps. The first task
    reads ``in<k>_source``, later ones the previous task's ``result``. Pipeline-wide
    args (the token, base URL) bind unprefixed. ``stages`` names each chain's
    last task for the model task to read.
    """
    from . import task_code as _task_code
    tasks: list[dict[str, Any]] = []
    stages: list[dict[str, Any]] = []
    for k, item in enumerate(input_steps):
        name = str(item.get("name") or "")
        extension = str(item.get("extension") or "geojson")
        if not _INPUT_NAME_RE.match(name) or not _INPUT_EXT_RE.match(extension):
            raise ValueError(f"input step {k} needs a file-safe name and extension")
        if not item.get("app_input_name") or not item.get("steps"):
            raise ValueError(f"input step {k} needs app_input_name and steps")
        params[f"in{k}_source"] = {
            "type": "string", "required": True,
            "description": "Source for the input-side ETL chain",
        }
        for d in _input_param_definitions(item):
            params[f"in{k}_{d['name']}"] = {
                "type": d.get("type", "string"), "required": False,
                **{key: d[key] for key in ("default", "description") if d.get(key) is not None},
            }
        previous: str | None = None
        for n, step in enumerate(item["steps"]):
            if step.get("tapis_app_id"):
                raise ValueError("input steps must be hosted function pieces")
            if step.get("secrets"):
                step_secrets.check_supported(step, in_flow=False)
            task_id = f"in{k}-step-{n}-{step.get('transform_type') or 'transform'}"
            env_map = normalize_env_from_args(step.get("env_from_args") or {}) or {}
            if secret := sorted(set(map(str, env_map.values())) & _INPUT_SECRET_PARAMS):
                raise ValueError(f"input steps may not bind secret params: {', '.join(secret)}")
            inputs: dict[str, Any] = {
                key: {"type": "string", "value_from": {
                    "args": arg if arg in STANDARD_PARAMS else f"in{k}_{arg}"}}
                for key, arg in env_map.items()
            }
            inputs["SOURCE"] = {"type": "string", "value_from": (
                {"args": f"in{k}_source"} if previous is None else
                {"task_output": {"task_id": previous, "output_id": "result"}})}
            task: dict[str, Any] = {
                "id": task_id,
                "type": "function",
                "runtime": "python:3.11",
                "installer": "pip",
                "description": step.get("name"),
                "code": _function_code(step, inputs),
                "output": {"result": {"type": "string"}},
                "input": inputs,
                "execution_profile": {"max_retries": 1, "max_exec_time": 600},
            }
            if previous:
                task["depends_on"] = [{"id": previous}]
            tasks.append(task)
            previous = task_id
        stages.append({"name": name, "extension": extension,
                       "app_input_name": str(item["app_input_name"]), "task_id": previous})
    return tasks, stages


# ---------------------------------------------------------------------------
# Generation
# ---------------------------------------------------------------------------
def generate_tapis_workflow(
    plan: dict[str, Any],
    *,
    group_id: str | None = None,
    owner: str | None = None,
    tenant: str | None = None,
    exec_system: str | None = None,
    params: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Turn a stored plan's plan_json into a Tapis Workflows pipeline definition.

    Each transform step → one `tapis_job` task running the step's Tapis app,
    chained to the previous step via depends_on. Steps that declare no
    tapis_app_id fall back to a `function` task placeholder (the transform runs
    as hosted code rather than a batch job).
    """
    plan_json = plan.get("plan_json") or {}
    steps = plan_json.get("steps", [])
    pipeline_id = str(plan.get("id") or "adapter-plan")
    group_id = group_id or settings.tapis_workflow_group
    owner = owner or settings.tapis_workflow_owner
    exec_system = exec_system or settings.tapis_exec_system
    params = {
        name: dict(definition)
        for name, definition in (params or STANDARD_PARAMS).items()
    }
    # Transform-specific defaults (including CBC label candidates) are stored
    # in the immutable plan snapshot.  Declare them in the workflow alongside
    # the standard runtime params so task env bindings resolve for new plans;
    # old plans remain supported by the task-code fallback candidates.
    if plan_publishes(steps):
        # Publish arguments are declared even when the stored plan predates them.
        params.update({name: dict(d) for name, d in publish_params().items()})
    for definition in plan_json.get("parameters") or []:
        name = definition.get("name") if isinstance(definition, dict) else None
        if name and name not in params:
            params[name] = dict(definition)

    # A composite MINT run supplies a server-generated model job definition.
    # Keep it in the same provider pipeline as the adapter transforms. The
    # bearer token is intentionally not part of this descriptor; it is injected
    # by the submission client at the Tapis boundary.
    # The API stores composite metadata inside the immutable plan snapshot;
    # keep the top-level form for direct generator callers and older tests.
    model_task = plan_json.get("model_task") or plan.get("model_task")
    if model_task:
        params.setdefault("execution_id", {
            "type": "string",
            "required": True,
            "description": "Ensemble Manager logical workflow execution",
        })
        # A composite model produces this URI inside the workflow.  A saved
        # adapter plan may still carry the legacy `required: true` contract,
        # so setdefault is not sufficient here: Tapis validates pipeline args
        # before it can evaluate the model task's task_output handoff.
        params["source_uri"] = {
            **params.get("source_uri", {}),
            "type": "string",
            "required": False,
            "description": "Server-owned model-output handoff URI",
        }

    tasks: list[dict[str, Any]] = []
    prev_id: str | None = None
    model_id: str | None = None
    # The model of a graph plan carries the key its node has in the graph (``node``). The steps of
    # a graph read it through their links, so nothing is chained to it, and only the steps that
    # come after it take the token it ends with.
    model_node = str(model_task["node"]) if model_task and model_task.get("node") else None
    model_ids_by_node: dict[str, str] = {}
    after_model: set[int] = set()
    input_stages: list[dict[str, Any]] = []
    if model_task and model_task.get("input_steps"):
        # Input chains run before the model and never touch prev_id, so the
        # first post-model step still reads the model's result.
        params["input_staging_dir"] = {
            "type": "string", "required": False,
            "description": "Server-resolved scratch directory for produced model inputs",
        }
        input_tasks, input_stages = _input_stage_tasks(model_task["input_steps"], params)
        tasks.extend(input_tasks)
    if model_task:
        job_definition = dict(model_task.get("job_definition") or {})
        if not job_definition.get("appId") or not job_definition.get("appVersion"):
            raise ValueError("composite model task requires appId and appVersion")
        job_definition.setdefault("execSystemInputDir", "${JobWorkingDir}")
        job_definition.setdefault("execSystemOutputDir", "${JobWorkingDir}/output")
        model_id = MODEL_NODE_TASK_ID if model_node else str(model_task.get("stage_id") or "model")
        if model_node:
            model_ids_by_node[model_node] = model_id
        tasks.append({
            "id": model_id,
            "type": "function",
            "runtime": "python:3.11",
            "installer": "pip",
            "description": "Run the model and resolve its declared output for adapter stages",
            "output": {"result": {"type": "string"}, "token": {"type": "string"},
                       **({OUTCOME_OUTPUT: {"type": "string"}} if model_node else {})},
            "code": _model_execution_code({
                **model_task, "job_definition": job_definition, "input_stages": input_stages}),
            "input": {
                "TAPIS_BASE_URL": {
                    "type": "string",
                    "value_from": {"args": "tapis_base_url"},
                },
                "TAPIS_TOKEN": {
                    "type": "string",
                    "value_from": {"args": "tapis_token"},
                },
                # Liveness reports back to the adapter (run_state.py). Blank
                # when signalling is not configured.
                "SIGNAL_URL": {"type": "string", "value_from": {"args": "signal_url"}},
                "SIGNAL_TOKEN": {"type": "string", "value_from": {"args": "signal_token"}},
                "SIGNAL_EXPIRES": {"type": "string", "value_from": {"args": "signal_expires"}},
                "CREDENTIALS_URL": {"type": "string", "value_from": {"args": "credentials_url"}},
                # Live-token fetch for a task the engine starts late (run_tokens.py).
                "TOKEN_URL": {"type": "string", "value_from": {"args": "token_url"}},
                "TOKEN_FETCH_TOKEN": {"type": "string", "value_from": {"args": "token_fetch_token"}},
                "TOKEN_FETCH_EXPIRES": {"type": "string", "value_from": {"args": "token_fetch_expires"}},
            },
            "execution_profile": {
                # Safe to retry: the task re-attaches to the job it already submitted.
                "max_retries": settings.model_task_max_retries,
                "max_exec_time": settings.model_task_max_exec_seconds,
            },
        })
        if input_stages:
            tasks[-1]["input"]["INPUT_STAGING_DIR"] = {
                "type": "string", "value_from": {"args": "input_staging_dir"}}
            for k, stage in enumerate(input_stages):
                tasks[-1]["input"][f"INPUT_{k}"] = {"type": "string", "value_from": {
                    "task_output": {"task_id": stage["task_id"], "output_id": "result"}}}
            tasks[-1]["depends_on"] = [{"id": stage["task_id"]} for stage in input_stages]
        prev_id = None if model_node else model_id
    # Keep each transform as its own task. Hosted function tasks publish a
    # named `result` output, and scalar-consuming transforms bind explicitly to
    # that output. Task ordering alone is not a data handoff.
    from . import task_code as _task_code
    task_ids_by_step: dict[int, str] = {}
    function_task_ids_by_step: dict[int, str] = {}
    app_piece_ids: set[str] = set()
    steps_by_number = {int(s["step"]): s for s in steps}
    # Flow inputs that take a collection are gathered before the steps that read them.
    for collection in (plan_json.get("flow") or {}).get("collections") or []:
        tasks.append(_gather_task(collection))
    for s in steps:
        task_id = step_task_id(s)
        app_id = s.get("tapis_app_id")
        if s.get("secrets"):
            step_secrets.check_supported(s, in_flow=isinstance(plan_json.get("flow"), dict))
        declared_dependencies = [int(dep) for dep in (s.get("depends_on") or [])]
        dependency_ids = [
            *gather_ids(s),
            *model_wire_ids(s, model_ids_by_node),
            *(task_ids_by_step[dep] for dep in declared_dependencies if dep in task_ids_by_step),
        ]
        # In a graph, the steps that read the model, and those that follow them.
        reads_model = bool(model_wire_ids(s, model_ids_by_node)) or any(
            dep in after_model for dep in declared_dependencies)
        takes_model_token = bool(model_task) and (reads_model or not model_node)
        if app_id and s.get("wires") is not None:
            # A flow step: a Tapis Workflows job task returns nothing a later
            # task can read, so the app runs through a function that submits
            # the job and finds its outputs in the archive.
            task = _app_piece_task(
                s, pipeline_id, task_id, exec_system, task_ids_by_step, steps_by_number, params,
                upstream=dependency_ids if s.get("node_key") else None, model_ids_by_node=model_ids_by_node)
            app_piece_ids.add(task_id)
        elif app_id:
            task = {
                "id": task_id,
                "type": "tapis_job",
                "execution_profile": {"max_retries": 1},
                "tapis_job_def": {
                    "name": f"{pipeline_id}-{task_id}",
                    "appId": app_id,
                    "appVersion": s.get("app_version") or "${LATEST}",
                    "nodeCount": 1,
                    "execSystemId": exec_system,
                    "archiveOnAppError": True,
                    # fileInputs / envVariables are bound from the pipeline `args`
                    # at run time. Values use Tapis Workflows arg interpolation
                    # (${args.<name>}); VERIFY the exact syntax against the live
                    # tenant on first run, as register.py warns.
                    "fileInputs": _file_inputs(s),
                    "parameterSet": {
                        "envVariables": _env_variables(s),
                        "schedulerOptions": [
                            {"name": "TACC Allocation", "arg": "-A ${args.allocation}"}
                        ],
                    },
                },
            }
        else:
            # No Tapis app → hosted OWE function task. Code is looked up from
            # task_code.get_code(transform_type) so MINT-sourced transforms get
            # the right builder. env_from_args wires pipeline args into the
            # task's env at runtime.
            transform_type = s.get("transform_type")
            task = {
                "id": task_id,
                "type": "function",
                "runtime": "python:3.11",
                "installer": "pip",
                "description": s.get("name"),
                # Built-in and custom hosted transforms use this stable output
                # name for typed task-to-task handoffs. Custom code populates it
                # by returning a value from its entrypoint function, or by
                # calling ctx.set_output("result", json_text) itself.
                "output": {"result": {"type": "string"}},
            }
            # A flow step declares every output it has; a later step reads each by id.
            for group in (flow_output_ids(s) or {}).values():
                for output_id in group.values():
                    task["output"].setdefault(output_id, {"type": "string"})
            if s.get("node_key"):
                task["output"][OUTCOME_OUTPUT] = {"type": "string"}
            if s.get("python_source"):
                task["execution_profile"] = {
                    "max_retries": 0, "max_exec_time": settings.stored_source_max_exec_seconds}
            env_map = normalize_env_from_args(s.get("env_from_args") or {}) or {}
            if s.get("secrets"):
                # Said first, whatever else is wrong with the mapping.
                step_secrets.step_inputs_check(s, [], env_map)
            if s.get("python_source"):
                # The piece's author chose this mapping, so stored code may only
                # be handed the args it is allowed to see.
                allowed = allowed_args(s, _INPUT_SECRET_PARAMS)
                if s.get("node_key"):
                    # A graph names a node's declared settings for the node (graph_plan.namespace).
                    allowed |= {f"n{s['node_key']}__{name}"
                                for name in (s.get("parameters_schema_json") or {}).get("properties") or {}}
                refused = sorted(set(map(str, env_map.values())) - allowed)
                if refused:
                    raise ValueError(
                        f"stored-source pieces may not bind: {', '.join(refused)}")
            inputs = {
                key: {"type": "string", "value_from": {"args": arg}}
                for key, arg in env_map.items()
            }
            # unit_convert is the first scalar consumer in the transform
            # registry. Its input is the preceding function's named result,
            # not another copy of the original pipeline argument.
            source_task_id = next(
                (
                    function_task_ids_by_step[dep]
                    for dep in declared_dependencies
                    if dep in function_task_ids_by_step
                ),
                None,
            )
            if s.get("wires") is not None:
                # A flow step: what it receives is stated link by link.
                _declare_wire_params(s, params)
                linked, taken_away = _flow_inputs(s, env_map, task_ids_by_step, steps_by_number, model_ids_by_node)
                for env in taken_away:
                    inputs.pop(env, None)
                inputs.update(linked)
            elif (transform_type in ("unit_convert", GEO_TOOLKIT_STEP_TYPE)
                  or s.get("python_source")) and source_task_id:
                # Stored code keeps any SOURCE_URI it bound and also receives the
                # preceding function's result. So does a geo_toolkit step, which reads
                # SOURCE_RESULT first (the location the earlier step filed).
                if transform_type == "unit_convert" and not s.get("python_source"):
                    inputs.pop("SOURCE_URI", None)
                inputs["SOURCE_RESULT"] = {
                    "type": "string",
                    "value_from": {
                        "task_output": {
                            "task_id": source_task_id,
                            "output_id": "result",
                        }
                    },
                }
            # The model task publishes the verified URI as a named output. A
            # planned source_uri is only a descriptor and must never be passed
            # directly to the first adapter transform.
            if model_task and prev_id == model_id:
                inputs["SOURCE_URI"] = {
                    "type": "string",
                    "value_from": {
                        "task_output": {
                            "task_id": model_id,
                            "output_id": "result",
                        }
                    },
                }
            # The model stage can outlast the token the run was submitted with, so
            # every hosted stage after it takes the token the model stage ends with.
            if takes_model_token and "TAPIS_TOKEN" in inputs:
                inputs["TAPIS_TOKEN"] = {
                    "type": "string",
                    "value_from": {
                        "task_output": {"task_id": model_id, "output_id": "token"}
                    },
                }
            if s.get("secrets"):
                # The destination rule is checked on what the step finally receives.
                step_secrets.step_inputs_check(s, inputs, env_map)
                inputs.update(step_secrets.fixed_inputs(int(s["step"])))
                params.update(step_secrets.fixed_params(int(s["step"])))
            if not s.get("python_source"):
                # Fixed values a registered built-in step carries (runtime.constants).
                constants = normalize_constants(s.get("constants"))
                clash = sorted(set(constants) & set(inputs))
                if clash:
                    raise ValueError(f"constants may not replace task inputs: {', '.join(clash)}")
                inputs.update({name: {"type": "string", "value": value} for name, value in constants.items()})
                if str(transform_type or "").lower() == GEO_TOOLKIT_STEP_TYPE:
                    _wire_geo_toolkit(task, inputs, params, task_id, constants)
            if s.get("node_key"):
                # The outcome of each task this one waits for (see upstream_inputs).
                inputs.update(upstream_inputs(dependency_ids))
            if inputs:
                task["input"] = inputs
            task["code"] = _function_code(s, inputs)
            if str(transform_type or "").lower() == PUBLISH_STEP_TYPE:
                # The catalog choice postdates the registered piece's env mapping;
                # wire it here so a live piece needs no re-registration.
                task.setdefault("input", {}).setdefault(
                    "CATALOGS", {"type": "string", "value_from": {"args": "catalogs"}})
                # Downloads, uploads and upserts the whole product set; a retry
                # would only repeat a refusal, so none.
                task["execution_profile"] = {
                    "max_retries": 0,
                    "max_exec_time": getattr(settings, "publish_max_exec_seconds", 1800),
                }
        if dependency_ids:
            if (
                takes_model_token
                and not app_id
                and model_id not in dependency_ids
                and "TAPIS_TOKEN" in (task.get("input") or {})
            ):
                # The token handoff reads the model task's output, so it must run first.
                dependency_ids = [model_id, *dependency_ids]
            task["depends_on"] = [{"id": dep_id} for dep_id in dependency_ids]
        elif prev_id and s.get("wires") is None:
            # Older plans omitted depends_on for a simple chain. Preserve that
            # compatibility while honoring explicit DAG edges above. A flow step
            # states its links, so one with none depends on nothing.
            task["depends_on"] = [{"id": prev_id}]
        tasks.append(task)
        task_ids_by_step[int(s["step"])] = task_id
        if reads_model:
            after_model.add(int(s["step"]))
        if not app_id:
            function_task_ids_by_step[int(s["step"])] = task_id
        prev_id = task_id

    # The SUBSIDE-compatible defaults declare a time period and an area of
    # interest as required. They frame a run, but Tapis refuses a submission
    # that lacks a required argument, so they are required only when a task
    # actually reads them. Otherwise a plan whose pieces need neither could
    # not be submitted without inventing values.
    referenced_args: set[str] = set()

    def collect_arg_references(value: Any) -> None:
        if isinstance(value, dict):
            arg_name = value.get("args")
            if isinstance(arg_name, str):
                referenced_args.add(arg_name)
            for child in value.values():
                collect_arg_references(child)
        elif isinstance(value, list):
            for child in value:
                collect_arg_references(child)
        elif isinstance(value, str):
            for name in params:
                if f"args.{name}" in value:
                    referenced_args.add(name)

    _hand_on_app_tokens(tasks, app_piece_ids)
    _fill_outputs_unless_ok(tasks)
    collect_arg_references(tasks)
    for name in FRAMING_PARAMS:
        if name in params and name not in referenced_args and params[name].get("required"):
            params[name] = {**params[name], "required": False}

    return {
        "id": pipeline_id,
        "type": "workflow",
        "description": f"svo-adapter generated ETL pipeline ({len(steps)} step(s))",
        "owner": owner,
        "group_id": group_id,
        **({"tenant_id": tenant or settings.tapis_tenant}
           if (tenant or settings.tapis_tenant) else {}),
        # Tapis Workflows' default for a second run of a pipeline is to TERMINATE
        # the first. A plan may be run again while an earlier run is in flight.
        "execution_profile": {"duplicate_submission_policy": "allow"},
        "params": params,
        "tasks": tasks,
        # TODO: append a final "bind-to-model-input" task once the target
        # ModelConfiguration + DatasetSpecification mapping is wired to the
        # Ensemble Manager. Left unbound, as in the first cut.
        "binds_model_input": plan.get("target_dataset_specification_id"),
    }


def _env_variables(step: dict[str, Any]) -> list[dict[str, str]]:
    """Per-step Tapis env vars. STAGE selects the app subcommand (SUBSIDE pattern:
    one image, many stages dispatched by STAGE); the rest bind from pipeline args."""
    env = [{"key": "STAGE", "value": step.get("stage") or step.get("name") or "run"}]
    for key, arg in (normalize_env_from_args(step.get("env_from_args") or {}) or {}).items():
        if _carries_secret(arg):
            continue  # a credential never goes to a job's environment, whatever the name
        env.append({"key": key, "value": f"${{args.{arg}}}"})
    return env


def _file_inputs(step: dict[str, Any]) -> list[dict[str, str]]:
    """Per-step Tapis fileInputs, bound from pipeline args (e.g. the AOI GeoJSON)."""
    inputs = []
    for spec in (step.get("file_inputs") or []):
        inputs.append({
            "name": spec["name"],
            "sourceUrl": f"${{args.{spec['from_arg']}}}",
            "targetPath": spec["target_path"],
        })
    return inputs


# ---------------------------------------------------------------------------
# NTGAM forecast pipeline — hosted function tasks that mirror the BFS plan's DAG:
# one function task per ETL input branch, then a converging forecast task.
# OWE transforms ctx.get_input() to os.environ[] but does NOT set those vars from
# value_from.args, so all values are embedded via base64 instead.
# ETL tasks write their output to the OWE shared work dir so the forecast task
# can optionally read them; the forecast task also embeds a full scenario fallback.
# ---------------------------------------------------------------------------
_OWE_WORK_DIR = "/mnt/open-workflow-engine/pipeline/work"

# Maps transform name → the scenario key that transform produces.
_TRANSFORM_OUTPUT_KEY: dict[str, str] = {
    "head-m-to-ft-msl": "current_water_level_ft_msl",
    "elevation-m-to-ft": "land_surface_ft_msl",
    "storativity-passthrough": "aquifer_storage_coefficient",
}


def _task_id(step_idx: int, name: str) -> str:
    safe = "".join(c if (c.isalnum() or c == "-") else "-" for c in name)
    return f"step{step_idx}-{safe[:30]}"


def _build_etl_task_code(
    step_idx: int,
    source_uri: str,
    transform_name: str,
    output_key: str,
    scenario_value: Any,
) -> str:
    """Function task for one input branch: records what data was fetched, applies
    the transform (using the pre-assembled scenario value since rasterio/GDAL aren't
    available in OWE function tasks), and writes the result to the shared work dir
    so the forecast task can override its fallback scenario."""
    result = {
        "step": step_idx,
        "transform": transform_name,
        "source_uri": source_uri,
        output_key: scenario_value,
    }
    result_b64 = base64.b64encode(json.dumps(result).encode()).decode()
    fname = repr(f"step{step_idx}.json")
    return (
        "import json, base64, os\n"
        f"os.makedirs({repr(_OWE_WORK_DIR)}, exist_ok=True)\n"
        f"result = json.loads(base64.b64decode({repr(result_b64)}))\n"
        f"open(os.path.join({repr(_OWE_WORK_DIR)}, {fname}), 'w').write(json.dumps(result))\n"
        "print(json.dumps(result))\n"
    )


def _build_forecast_code(scenario: dict[str, Any], repo: str) -> str:
    """Forecast function task: full scenario embedded as base64 fallback; also reads
    any step*.json files written by upstream ETL tasks from the shared work dir."""
    scenario_b64 = base64.b64encode(json.dumps(scenario).encode()).decode()
    repo_repr = repr(repo)
    _skip = repr({"step", "transform", "source_uri"})
    return (
        "import json, base64, glob, subprocess, sys, os\n"
        f"subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'numpy', 'pandas'], check=True)\n"
        f"subprocess.run(['git', 'clone', '--depth', '1', {repo_repr}, '/tmp/subside'], check=True)\n"
        "sys.path.insert(0, '/tmp/subside')\n"
        "from analysis.subsidence.forecast import run_forecast\n"
        f"scenario = json.loads(base64.b64decode({repr(scenario_b64)}))\n"
        # Merge in any ETL task outputs (best-effort — no-op if work dir absent)
        f"for p in glob.glob(os.path.join({repr(_OWE_WORK_DIR)}, 'step*.json')):\n"
        "    try:\n"
        f"        d = json.load(open(p)); skip = {_skip}\n"
        "        scenario.update({k: v for k, v in d.items() if k not in skip})\n"
        "    except Exception: pass\n"
        "result = run_forecast(scenario)\n"
        "print(json.dumps(result))\n"
    )


def build_forecast_pipeline(
    pipeline_id: str,
    *,
    scenario: dict[str, Any] | None = None,
    plan_steps: list[dict[str, Any]] | None = None,
    group_id: str | None = None,
    owner: str | None = None,
    tenant: str | None = None,
    subside_repo: str = "https://github.com/wmobley/subside.git",
) -> dict[str, Any]:
    """Build a Tapis Workflows pipeline for the SUBSIDE subsidence forecast.

    When `plan_steps` is supplied (from build_model_run_plan_json), the pipeline
    mirrors the BFS DAG: one function task per ETL input branch (all steps except
    the last), then a converging forecast task that depends on them all.
    Without plan_steps, falls back to a single forecast task."""
    group_id = group_id or settings.tapis_workflow_group
    owner = owner or settings.tapis_workflow_owner
    scen = scenario or {}
    tasks: list[dict[str, Any]] = []

    if plan_steps and len(plan_steps) > 1:
        # Split into ETL steps (all but last) + the model-run step (last)
        etl_steps = plan_steps[:-1]

        # step_idx → task_id for depends_on resolution
        sid: dict[int, str] = {}
        for s in etl_steps:
            idx = s["step"]
            name = s.get("name") or s.get("transform_type") or f"step{idx}"
            tid = _task_id(idx, name)
            sid[idx] = tid
            output_key = _TRANSFORM_OUTPUT_KEY.get(name, f"step{idx}_value")
            task: dict[str, Any] = {
                "id": tid,
                "type": "function",
                "runtime": "python:3.11",
                "installer": "pip",
                "description": f"{name} — source: {s.get('source') or 'unknown'}",
                "code": _build_etl_task_code(
                    idx,
                    s.get("source") or "",
                    name,
                    output_key,
                    scen.get(output_key),
                ),
            }
            deps = [sid[d] for d in (s.get("depends_on") or []) if d in sid]
            if deps:
                task["depends_on"] = [{"id": d} for d in deps]
            tasks.append(task)

        run_step = plan_steps[-1]
        run_idx = run_step["step"]
        forecast_task: dict[str, Any] = {
            "id": _task_id(run_idx, "forecast"),
            "type": "function",
            "runtime": "python:3.11",
            "installer": "pip",
            "description": "Run SUBSIDE subsidence forecast (converges all input branches)",
            "code": _build_forecast_code(scen, subside_repo),
        }
        if sid:
            forecast_task["depends_on"] = [{"id": tid} for tid in sid.values()]
        tasks.append(forecast_task)
    else:
        tasks.append({
            "id": "forecast",
            "type": "function",
            "runtime": "python:3.11",
            "installer": "pip",
            "description": "Run the SUBSIDE subsidence screening model",
            "code": _build_forecast_code(scen, subside_repo),
        })

    return {
        "id": pipeline_id,
        "type": "workflow",
        "description": f"svo-adapter NTGAM subsidence forecast ({len(tasks)} task(s))",
        "owner": owner,
        "group_id": group_id,
        **({"tenant_id": tenant or settings.tapis_tenant}
           if (tenant or settings.tapis_tenant) else {}),
        "tasks": tasks,
    }


# ---------------------------------------------------------------------------
# Submission — emulates SUBSIDE (register into a group, then runPipeline)
# ---------------------------------------------------------------------------
def _make_client(token: str | None = None):
    """Build a tapipy client. Lazy import so the module loads without tapipy
    (the planner/generation tests need neither tapipy nor a live tenant)."""
    try:
        from tapipy.tapis import Tapis
    except ImportError as exc:  # pragma: no cover - env-dependent
        raise RuntimeError(
            "tapipy is required to submit to Tapis Workflows. `pip install tapipy`."
        ) from exc
    tok = token or settings.tapis_token
    if not tok:
        raise RuntimeError(
            "No Tapis token: forward the caller's bearer token or set "
            "SVO_ADAPTER_TAPIS_TOKEN."
        )
    return Tapis(base_url=settings.tapis_base_url.rstrip("/"), jwt=tok)


def _session_token(client) -> str:
    access = getattr(client, "access_token", None)
    if access is not None:
        return getattr(access, "access_token", None) or str(access)
    return settings.tapis_token or ""


def _api_headers(client) -> dict[str, str]:
    return {"X-Tapis-Token": _session_token(client), "Content-Type": "application/json"}


def _api(client, method: str, path: str, body: dict | None = None):
    import requests
    url = f"{client.base_url.rstrip('/')}{path}"
    return requests.request(
        method, url, headers=_api_headers(client),
        data=json.dumps(body) if body is not None else None,
        timeout=settings.request_timeout_seconds,
    )


GROUP_NOT_MEMBER = "not_member"
GROUP_NO_ACCESS = "no_access"
# What Tapis Workflows says to a signed-in caller who is not in the group.
_GROUP_NOT_MEMBER_MESSAGE = "you do not have access to this group"


class RunGroupAccessError(RuntimeError):
    """The caller may not use the run group: not a member (``not_member``), or an
    account that cannot use Tapis Workflows at all (``no_access``). ``str()`` is the
    message to show the user; it never carries Tapis's own text."""

    def __init__(self, group: str, reason: str, status: int = 403):
        self.group = group
        self.reason = reason
        self.status = status
        if reason == GROUP_NOT_MEMBER:
            message = f"You are not in the run group {group}. Ask a DYNAMO admin to add you."
        else:
            # The 403 text is all that tells the two apart, so this wording covers both
            # in case Tapis words a non-member refusal differently.
            message = (f"You are not in the run group {group}, or your account cannot use "
                       f"Tapis Workflows. Ask a DYNAMO admin, or write to {settings.support_contact}.")
        super().__init__(message)


def _group_denial(resp) -> str:
    """Why a 403 on the group read: read from the JSON ``message`` field only."""
    try:
        message = str((resp.json() or {}).get("message") or "")
    except (ValueError, AttributeError):
        return GROUP_NO_ACCESS
    return GROUP_NOT_MEMBER if _GROUP_NOT_MEMBER_MESSAGE in message.strip().lower() else GROUP_NO_ACCESS


def run_group_membership(token: str, group_id: str) -> str:
    """Whether the caller is in the run group: ``ok``, ``not_member``, ``no_access``,
    or ``unknown`` for anything else (401, 404, 5xx, a timeout, a network error)."""
    import requests
    base = settings.tapis_base_url.rstrip("/")
    try:
        resp = requests.get(f"{base}/v3/workflows/groups/{urllib.parse.quote(group_id, safe='')}",
                            headers={"X-Tapis-Token": token, "Accept": "application/json"},
                            timeout=min(settings.request_timeout_seconds, 5))
        if 200 <= resp.status_code < 300:
            return "ok"
        if resp.status_code == 403:
            return _group_denial(resp)
    except Exception:  # noqa: BLE001 — any doubt is "unknown", which never blocks
        return "unknown"
    return "unknown"


def _ensure_group(client, group_id: str) -> None:
    resp = _api(client, "GET", f"/v3/workflows/groups/{group_id}")
    if 200 <= resp.status_code < 300:
        return
    if resp.status_code == 403:
        raise RunGroupAccessError(group_id, _group_denial(resp))
    if resp.status_code != 404:
        raise RuntimeError(
            f"Tapis Workflows did not answer (HTTP {resp.status_code}) while checking "
            f"the run group {group_id}. Try again.")
    create = _api(client, "POST", "/v3/workflows/groups",
                  {"id": group_id, "owner": getattr(client, "username", None) or "user"})
    if not (200 <= create.status_code < 300):
        # Tapis's text stays in the server log; it never reaches a run's error message.
        log.warning("could not create Workflows group %s: HTTP %s %s",
                    group_id, create.status_code, create.text[:300])
        raise RuntimeError(
            f"could not ensure Workflows group {group_id}: HTTP {create.status_code}"
        )


def _encode_function_code(pipeline: dict[str, Any]) -> dict[str, Any]:
    """Base64-encode any function-task `code` for the Workflows byte-string field
    (mirrors register._encode_function_task_code). Returns a shallow copy."""
    out = dict(pipeline)
    tasks = []
    for task in pipeline.get("tasks", []) or []:
        if task.get("type") == "function" and isinstance(task.get("code"), str):
            task = {**task, "code": base64.b64encode(task["code"].encode()).decode("ascii")}
        tasks.append(task)
    out["tasks"] = tasks
    return out


def userinfo_username(token: str) -> str | None:
    """Username for a bearer token, verified by Tapis itself (never decoded locally)."""
    try:
        resp = _api(_make_client(token), "GET", "/v3/oauth2/userinfo")
    except Exception:  # noqa: BLE001 — caller treats None as "unknown"
        return None
    if not (200 <= resp.status_code < 300):
        return None
    try:
        result = (resp.json() or {}).get("result") or {}
    except ValueError:
        return None
    username = result.get("username")
    return str(username) if username else None


# Learned scratch roots: (username, system) -> (when learned, on the monotonic clock,
# and the root), trusted for ``scratch_root_ttl_seconds``.
_SCRATCH_ROOTS: dict[tuple[str, str], tuple[float, str]] = {}

# Job records read in full (one request each) when a listing row lacks the exec dir.
_SCRATCH_DETAIL_READS = 3

# A segment of a scratch root: letters, digits, dot, underscore and hyphen only, so a
# root is used in a path or a tapis:// URI as it is, with nothing to encode or decode
# (no whitespace, control characters, %, ?, # or the like).
_SCRATCH_SEGMENT = re.compile(r"[A-Za-z0-9._-]+")


def scratch_root_error(root: Any, username: str) -> str | None:
    """Why ``root`` is not a scratch folder the adapter will use for ``username``, or None.

    A learned root becomes part of the staging path of every run the user sends, so
    it must be a plain absolute path: no empty, ``.`` or ``..`` segment, each segment
    made of letters, digits, ``.``, ``_`` and ``-`` alone, ending in the user's own
    name, as TACC's ``/scratch/<number>/<username>`` does.
    """
    text = root if isinstance(root, str) else ""
    if not text.startswith("/"):
        return "not an absolute path"
    segments = text[1:].split("/")
    if any(segment in ("", ".", "..") for segment in segments):
        return "has an empty, . or .. segment"
    if not all(_SCRATCH_SEGMENT.fullmatch(segment) for segment in segments):
        return "holds a character other than a letter, digit, ., _ or -"
    if segments[-1] != username:
        return "does not end in the user's name"
    return None


def scratch_root_from_exec_dir(exec_dir: Any, username: str, job_uuid: str | None = None) -> str:
    """``<scratch root>`` from a job's ``execSystemExecDir``, which on ls6 is
    ``<scratch root>/tapis/<uuid>``; '' when the directory has another shape, the root
    fails ``scratch_root_error``, or ``job_uuid`` is given and the directory is another
    job's."""
    text = exec_dir if isinstance(exec_dir, str) else ""
    root, separator, uuid = text.rstrip("/").rpartition("/tapis/")
    if not separator or not uuid or "/" in uuid:
        return ""
    if job_uuid is not None and uuid != job_uuid:
        return ""
    return root if scratch_root_error(root, username) is None else ""


def _scratch_root_ttl() -> float:
    return float(getattr(settings, "scratch_root_ttl_seconds", 86400))


def cached_scratch_root(username: str, system: str) -> str | None:
    """The root learned for (user, system) within ``scratch_root_ttl_seconds``, or None."""
    entry = _SCRATCH_ROOTS.get((username, system))
    if not entry:
        return None
    learned_at, root = entry
    if time.monotonic() - learned_at >= _scratch_root_ttl():
        _SCRATCH_ROOTS.pop((username, system), None)
        return None
    return root


# Past this many learned roots, the expired ones are dropped.
_SCRATCH_ROOTS_LIMIT = 4096


def _remember_scratch_root(username: str, system: str, root: str) -> None:
    now = time.monotonic()
    if len(_SCRATCH_ROOTS) > _SCRATCH_ROOTS_LIMIT:
        for key, (learned_at, _root) in list(_SCRATCH_ROOTS.items()):
            if now - learned_at >= _scratch_root_ttl():
                _SCRATCH_ROOTS.pop(key, None)
    _SCRATCH_ROOTS[(username, system)] = (now, root)


def resolve_scratch_root(token: str, username: str, system: str) -> str | None:
    """The submitter's ``$SCRATCH`` on ``system``, or None when it cannot be known.

    Tapis Files cannot expand ``$SCRATCH``, so read it off the user's most recent
    job there: ls6's ``jobWorkingDir`` is ``HOST_EVAL($SCRATCH)/tapis/${JobUUID}``,
    so ``execSystemExecDir`` is ``<scratch root>/tapis/<uuid>``. Only the Jobs
    search endpoint returns that field, and only when ``select`` asks for it;
    ``/v3/jobs/list`` is a fixed summary that names the system but not the
    directory, so it serves as the fallback and any row still missing the
    directory is read in full. A root that fails ``scratch_root_error`` is skipped,
    never cached. Cached per (user, system) for ``scratch_root_ttl_seconds``.
    """
    cached = cached_scratch_root(username, system)
    if cached:
        return cached
    import requests
    base = settings.tapis_base_url.rstrip("/")
    headers = {"X-Tapis-Token": token, "Accept": "application/json"}

    def rows_from(path: str, params: dict[str, str]) -> list[dict[str, Any]]:
        try:
            resp = requests.get(f"{base}{path}", params=params, headers=headers,
                                timeout=settings.request_timeout_seconds)
            return ((resp.json() or {}).get("result") or []) if resp.ok else []
        except (requests.RequestException, ValueError):
            return []

    rows = rows_from("/v3/jobs/search", {
        "execSystemId.eq": system, "select": "uuid,execSystemExecDir",
        "orderBy": "created(desc)", "limit": "20"})
    if not rows:
        rows = [row for row in rows_from("/v3/jobs/list", {"orderBy": "created(desc)", "limit": "50"})
                if (row or {}).get("execSystemId") == system]
    detail_reads = 0
    for row in rows:
        row = row or {}
        exec_dir = row.get("execSystemExecDir")
        if not exec_dir and row.get("uuid") and detail_reads < _SCRATCH_DETAIL_READS:
            detail_reads += 1
            exec_dir = (get_job(token, str(row["uuid"])) or {}).get("execSystemExecDir")
        root = scratch_root_from_exec_dir(exec_dir, username)
        if root:
            _remember_scratch_root(username, system, root)
            return root
        if isinstance(exec_dir, str) and "/tapis/" in exec_dir:
            log.warning("scratch root: skipped a job directory on %s for %s that is not a usable "
                        "scratch path", system, username)
    return None


# How a person knows the TACC systems a run can execute on; any other id is shown as is.
_SYSTEM_LABELS = {"ls6": "Lonestar6", "frontera": "Frontera", "stampede3": "Stampede3",
                  "vista": "Vista"}


def system_label(system: str) -> str:
    """The name a person knows ``system`` by, such as Lonestar6 for ls6."""
    return _SYSTEM_LABELS.get(system, system)


# What a Tapis error says when the system refused the user's own login (Tapis has
# no keys for them, or the system would not take them): the codes seen for ls6 in
# #524 (Jobs: SYSAPI_CRED_VALID_FAIL; Files, as a 401: SSH_POOL_MISSING_CREDENTIALS)
# and the SSH client's own words. Kept narrow on purpose: a 401 for the token itself,
# or anything else, is ``unknown``, not ``rejected``.
_LOGIN_REFUSED = re.compile(
    r"CRED_VALID_FAIL|MISSING_CREDENTIALS|no more authentication methods|\bauth fail\b"
    r"|permission denied \(publickey",
    re.IGNORECASE)


def login_refused(message: str) -> bool:
    """Whether a Tapis error message says the system refused the user's own login."""
    return bool(_LOGIN_REFUSED.search(message or ""))


def check_system_access(token: str, system: str) -> str:
    """Whether Tapis can sign in to ``system`` as the caller: ``ok``, ``rejected``
    or ``unknown``.

    Lists one entry of the system's root folder. Every job of a run signs in to the
    system the same way, so a refused login here is the one a run would meet (a new
    TACC account whose access to the system is not set up yet). On a TMS_KEYS system
    the listing may be what makes Tapis create the user's keys, as a first job would.
    The answer is read from Tapis's message, not its status: Files answers a missing
    login with a 401, the same status as a bad token. Anything that does not name a
    refused login is ``unknown``: the check cannot tell, and a run is still refused on
    its own if it must be.
    """
    import requests
    base = settings.tapis_base_url.rstrip("/")
    try:
        resp = requests.get(f"{base}/v3/files/ops/{urllib.parse.quote(system, safe='')}/",
                            params={"limit": "1"},
                            headers={"X-Tapis-Token": token, "Accept": "application/json"},
                            timeout=settings.request_timeout_seconds)
    except requests.RequestException:
        return "unknown"
    if resp.ok:
        return "ok"
    try:
        message = str((resp.json() or {}).get("message") or "")
    except ValueError:
        message = resp.text or ""
    return "rejected" if login_refused(message) else "unknown"


@dataclass
class ScratchSetup:
    """What one workspace setup did (``set_up_scratch_root``).

    ``outcome`` is ``ok`` (``root`` learned), ``rejected`` (the system refused the
    user's login), ``unavailable`` (the setup app is missing, not shared with the user,
    or not the app the adapter expects) or ``failed`` (anything else). ``job_uuid`` is
    the setup job, once Tapis created one; ``cancelled`` whether its cancel was
    accepted (None when there was no job). ``note`` says why, for the log only: it
    never carries Tapis's own text.
    """
    outcome: str
    root: str | None = None
    job_uuid: str | None = None
    cancelled: bool | None = None
    note: str = ""


# The one scheduler option the setup app may carry: the TACC apptainer profile.
_SETUP_SCHEDULER_OPTIONS = frozenset({"--tapis-profile tacc-apptainer"})
# Where the setup job's folders may be: its own working folder on the exec system, as
# in deploy/tapis/apps/dynamo-scratch-setup.json (unset means Tapis's default, which is
# the same for the working and input folders).
_SETUP_JOB_DIRS = {
    "execSystemExecDir": ("${JobWorkingDir}",),
    "execSystemInputDir": ("${JobWorkingDir}",),
    "execSystemOutputDir": ("${JobWorkingDir}/output",),
    "archiveSystemDir": ("${JobWorkingDir}/output",),
}
_SETUP_MAX_MEMORY_MB = 100


def _whole_number(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def scratch_setup_app_error(app: Any, system: str) -> str | None:
    """Why ``app`` is not the setup app the adapter expects to submit on ``system``, or
    None. The app runs as every user who sets up their workspace, so anything that
    could make it run something else, somewhere else, for longer, or tell anyone about
    the job is refused: the owner, image, runtime and its options, job type, system,
    queue, every job folder and the archive, command prefix and MPI, limits and memory,
    arguments, environment, file inputs, scheduler options and notification
    subscriptions. Descriptive fields (description, notes, tags) are not checked."""
    if not isinstance(app, dict):
        return "no app record"
    # Fail closed on a shape the check cannot read.
    attributes = app.get("jobAttributes")
    if not isinstance(attributes, dict):
        return "the job attributes are not a record"
    parameters = attributes.get("parameterSet") or {}
    if not isinstance(parameters, dict):
        return "the parameter set is not a record"
    expected = {
        "owner": settings.scratch_setup_app_owner,
        "containerImage": settings.scratch_setup_image,
        "runtime": "SINGULARITY",
        "jobType": "BATCH",
    }
    for name, value in expected.items():
        if app.get(name) != value:
            return f"{name} is not {value}"
    if app.get("runtimeOptions") != ["SINGULARITY_RUN"] or app.get("runtimeVersion"):
        return "the runtime options are not SINGULARITY_RUN alone"
    if app.get("enabled") is False:
        return "the app is disabled"
    if attributes.get("execSystemId") != system or attributes.get("dynamicExecSystem"):
        return f"the app does not run on {system} alone"
    if attributes.get("execSystemLogicalQueue") != settings.scratch_setup_queue:
        return f"the queue is not {settings.scratch_setup_queue}"
    for name, allowed in _SETUP_JOB_DIRS.items():
        if attributes.get(name) not in (None, "", *allowed):
            return f"{name} is not the job's own folder"
    if attributes.get("archiveSystemId") not in (None, "", system):
        return f"the archive is not on {system}"
    if attributes.get("cmdPrefix") or attributes.get("isMpi") or attributes.get("mpiCmd"):
        return "the app has a command prefix or MPI"
    if _whole_number(attributes.get("nodeCount")) != 1 or _whole_number(attributes.get("coresPerNode")) != 1:
        return "the app asks for more than one node or core"
    minutes = _whole_number(attributes.get("maxMinutes"))
    if minutes is None or not 0 < minutes <= 1:
        return "the app may run longer than one minute"
    memory = attributes.get("memoryMB")
    if memory is not None and (_whole_number(memory) is None or memory > _SETUP_MAX_MEMORY_MB):
        return f"the app asks for more than {_SETUP_MAX_MEMORY_MB} MB"
    if attributes.get("subscriptions"):
        return "the app has notification subscriptions"
    for name in ("appArgs", "containerArgs", "envVariables"):
        if parameters.get(name):
            return f"the app has {name}"
    archive_filter = parameters.get("archiveFilter")
    if isinstance(archive_filter, dict) and (archive_filter.get("includes") or archive_filter.get("excludes")):
        return "the app has an archive filter"
    for name in ("fileInputs", "fileInputArrays"):
        if attributes.get(name):
            return f"the app has {name}"
    options = parameters.get("schedulerOptions") or []
    if not isinstance(options, list):
        return "the scheduler options are not a list"
    for option in options:
        arg = option.get("arg") if isinstance(option, dict) else None
        if str(arg or "").strip() not in _SETUP_SCHEDULER_OPTIONS:
            return "the app has a scheduler option other than the TACC apptainer profile"
    return None


def _tapis_json(response) -> dict[str, Any]:
    try:
        payload = response.json()
    except ValueError:
        return {}
    return payload if isinstance(payload, dict) else {}


def _cancel_setup_job(token: str, job_uuid: str, timeout: float) -> bool:
    """Cancel the setup job once, best effort: True when Tapis accepted the cancel.
    Never raises, never retries; a miss costs at most the app's one minute."""
    import requests
    try:
        response = requests.post(
            f"{settings.tapis_base_url.rstrip('/')}/v3/jobs/{urllib.parse.quote(job_uuid, safe='')}/cancel",
            headers={"X-Tapis-Token": token, "Accept": "application/json"}, timeout=timeout)
    except requests.RequestException:
        log.warning("scratch setup: the cancel of job %s did not reach Tapis", job_uuid)
        return False
    if not response.ok:
        log.warning("scratch setup: Tapis refused the cancel of job %s (HTTP %s)",
                    job_uuid, response.status_code)
        return False
    return True


# Job statuses after which no directory will appear.
_JOB_ENDED = frozenset({"FINISHED", "CANCELLED", "FAILED"})


def set_up_scratch_root(token: str, username: str, system: str) -> ScratchSetup:
    """Learn the user's scratch root on ``system`` from a setup job, as the user.

    Reads the setup app (``scratch_setup_app_id`` at ``scratch_setup_app_version``) and
    checks it with ``scratch_setup_app_error``; submits it with a fixed body charged to
    ``tapis_allocation``; reads ``execSystemExecDir`` from the submit response (Tapis
    works it out before answering; the spike of 2026-12-08 found it there), or polls
    the job for it; validates the root against ``username`` and the submitted job;
    cancels the job; and caches the root. Everything runs within
    ``scratch_setup_deadline_seconds``. Every job submitted is cancelled before this
    returns, whatever the outcome. Never raises for a Tapis answer.
    """
    import requests
    deadline = time.monotonic() + settings.scratch_setup_deadline_seconds
    base = settings.tapis_base_url.rstrip("/")
    headers = {"X-Tapis-Token": token, "Accept": "application/json"}
    app_id, version = settings.scratch_setup_app_id, settings.scratch_setup_app_version

    def time_left(floor: float = 1.0) -> float:
        return max(floor, deadline - time.monotonic())

    try:
        response = requests.get(
            f"{base}/v3/apps/{urllib.parse.quote(app_id, safe='')}/{urllib.parse.quote(version, safe='')}",
            headers=headers, timeout=min(settings.request_timeout_seconds, time_left()))
    except requests.RequestException:
        return ScratchSetup("failed", note="the setup app could not be read")
    if response.status_code in (403, 404):
        return ScratchSetup("unavailable", note=f"the setup app answered HTTP {response.status_code}")
    if not response.ok:
        return ScratchSetup("failed", note=f"the setup app answered HTTP {response.status_code}")
    problem = scratch_setup_app_error(_tapis_json(response).get("result"), system)
    if problem:
        return ScratchSetup("unavailable", note=problem)

    body = {
        "name": app_id,
        "appId": app_id,
        "appVersion": version,
        "description": "DYNAMO workspace setup: finds your scratch folder, then is cancelled",
        "parameterSet": {"schedulerOptions": [
            {"name": "TACC Allocation", "arg": f"-A {settings.tapis_allocation}"}]},
    }
    try:
        response = requests.post(f"{base}/v3/jobs/submit", json=body, headers=headers,
                                 timeout=time_left(floor=5.0))
    except requests.RequestException:
        # Tapis may have created the job all the same; with no uuid it cannot be
        # cancelled, and it ends on its own within the app's one minute.
        return ScratchSetup("failed", note="the submit did not answer")
    payload = _tapis_json(response)
    if not response.ok:
        refused = login_refused(str(payload.get("message") or response.text or ""))
        return ScratchSetup("rejected" if refused else "failed",
                            note=f"the submit answered HTTP {response.status_code}")
    job = payload.get("result") if isinstance(payload.get("result"), dict) else {}
    job_uuid = str(job.get("uuid") or "")
    if not job_uuid:
        return ScratchSetup("failed", note="the submit answered with no job")

    exec_dir, outcome, note = job.get("execSystemExecDir"), "failed", ""
    while not exec_dir and time.monotonic() < deadline:
        time.sleep(min(2.0, max(0.0, deadline - time.monotonic())))
        try:
            response = requests.get(f"{base}/v3/jobs/{urllib.parse.quote(job_uuid, safe='')}",
                                    headers=headers, timeout=time_left())
        except requests.RequestException:
            continue
        job = _tapis_json(response).get("result") if response.ok else None
        if not isinstance(job, dict):
            continue
        exec_dir = job.get("execSystemExecDir")
        if not exec_dir and job.get("status") in _JOB_ENDED:
            if login_refused(str(job.get("lastMessage") or "")):
                outcome = "rejected"
            note = f"the job ended {job.get('status')} with no directory"
            break
    root = scratch_root_from_exec_dir(exec_dir, username, job_uuid) if exec_dir else ""
    cancelled = _cancel_setup_job(token, job_uuid, timeout=min(settings.request_timeout_seconds, 10.0))
    if not root:
        return ScratchSetup(outcome, job_uuid=job_uuid, cancelled=cancelled,
                            note=note or ("the job directory is not a usable scratch path" if exec_dir
                                          else "no job directory by the deadline"))
    _remember_scratch_root(username, system, root)
    return ScratchSetup("ok", root=root, job_uuid=job_uuid, cancelled=cancelled)


def get_job(token: str, job_uuid: str) -> dict[str, Any] | None:
    """Tapis Jobs record for ``job_uuid`` as the caller sees it, or None."""
    try:
        resp = _api(_make_client(token), "GET", f"/v3/jobs/{job_uuid}")
    except Exception:  # noqa: BLE001
        return None
    if not (200 <= resp.status_code < 300):
        return None
    try:
        return (resp.json() or {}).get("result") or None
    except ValueError:
        return None


def terminate_pipeline_run(token: str, pipeline_id: str, run_uuid: str,
                           group_id: str | None = None) -> tuple[bool, int]:
    """Ask Workflows to terminate a run. Returns (accepted, http_status).

    The Workflows API's ``terminatePipeline`` operation is a POST on the run
    resource itself (no ``/terminate`` suffix; that path 404s).
    """
    gid = group_id or settings.tapis_workflow_group
    resp = _api(_make_client(token), "POST",
                f"/v3/workflows/groups/{gid}/pipelines/{pipeline_id}/runs/{run_uuid}")
    return 200 <= resp.status_code < 300, resp.status_code


def cancel_job(token: str, job_uuid: str) -> tuple[bool, int]:
    """Cancel a Tapis job. Returns (accepted, http_status)."""
    resp = _api(_make_client(token), "POST", f"/v3/jobs/{job_uuid}/cancel")
    return 200 <= resp.status_code < 300, resp.status_code


def register_pipeline(client, pipeline: dict[str, Any], group_id: str, recreate: bool = False) -> None:
    """Create (or recreate) the pipeline in the Workflows group via the V3 API.

    Mirrors register._register_pipeline: PUT isn't supported, so a re-sync is
    delete + create. We default to create-if-absent / recreate-on-demand because
    a PATCH cannot update task definitions."""
    base = f"/v3/workflows/groups/{group_id}/pipelines"
    pid = pipeline["id"]
    body = _encode_function_code(pipeline)
    exists = 200 <= _api(client, "GET", f"{base}/{pid}").status_code < 300
    if exists and recreate:
        _api(client, "DELETE", f"{base}/{pid}")
        exists = False
    if not exists:
        resp = _api(client, "POST", base, body)
        if not (200 <= resp.status_code < 300):
            raise RuntimeError(
                f"failed to register pipeline {pid}: HTTP {resp.status_code} {resp.text[:300]}"
            )


def run_pipeline(client, group_id: str, pipeline_id: str, name: str,
                 args: dict[str, dict[str, Any]], description: str = "svo-adapter run") -> str | None:
    """Trigger the pipeline and return the run uuid. Falls back to diffing
    listPipelineRuns when runPipeline doesn't echo a uuid (SUBSIDE's pattern)."""
    before: set = set()
    try:
        prior = client.workflows.listPipelineRuns(group_id=group_id, pipeline_id=pipeline_id)
        before = {getattr(r, "uuid", None) for r in (prior or [])}
    except Exception:
        pass

    result = client.workflows.runPipeline(
        group_id=group_id, pipeline_id=pipeline_id,
        name=name, description=description, args=args,
    )
    run_uuid = getattr(result, "uuid", None)
    if run_uuid:
        return run_uuid
    for _ in range(8):
        time.sleep(1)
        try:
            now = client.workflows.listPipelineRuns(group_id=group_id, pipeline_id=pipeline_id)
        except Exception:
            continue
        new = {getattr(r, "uuid", None) for r in (now or [])} - before
        new.discard(None)
        if new:
            return sorted(new)[0]
    return None


def get_run_status(pipeline_id: str, run_uuid: str, *,
                   token: str | None = None, group_id: str | None = None) -> str | None:
    """Return just the Tapis pipeline run status string (e.g. 'RUNNING', 'COMPLETED').

    Cheaper than get_run_detail — used by the background poller to check whether
    a run has reached a terminal state without fetching full task logs.
    Returns None when the run cannot be fetched (connectivity/auth error).
    """
    client = _make_client(token)
    gid = group_id or settings.tapis_workflow_group
    try:
        run = client.workflows.getPipelineRun(
            group_id=gid, pipeline_id=pipeline_id, pipeline_run_uuid=run_uuid)
        return getattr(run, "status", None)
    except Exception:  # noqa: BLE001 — caller decides what to do with None
        return None


def get_run_detail(pipeline_id: str, run_uuid: str, *, token: str | None = None,
                   client=None, group_id: str | None = None) -> dict[str, Any]:
    """Fetch a pipeline run + its task executions (status, last_message, stdout, stderr)
    so the UI can show whether a run worked and why a task failed. Mirrors dump_run.py."""
    client = client or _make_client(token)
    group_id = group_id or settings.tapis_workflow_group
    out: dict[str, Any] = {"group_id": group_id, "pipeline_id": pipeline_id, "run_uuid": run_uuid}
    try:
        run = client.workflows.getPipelineRun(
            group_id=group_id, pipeline_id=pipeline_id, pipeline_run_uuid=run_uuid)
        out["status"] = getattr(run, "status", None)
        out["logs"] = getattr(run, "logs", None)
    except Exception as exc:  # noqa: BLE001
        out["run_error"] = f"{type(exc).__name__}: {exc}"
    try:
        execs = client.workflows.listTaskExecutions(
            group_id=group_id, pipeline_id=pipeline_id, pipeline_run_uuid=run_uuid) or []
        out["tasks"] = [{
            "task_id": getattr(e, "task_id", None), "status": getattr(e, "status", None),
            "last_message": getattr(e, "last_message", None),
            "stdout": getattr(e, "stdout", None), "stderr": getattr(e, "stderr", None),
        } for e in execs]
    except Exception as exc:  # noqa: BLE001
        out["tasks_error"] = f"{type(exc).__name__}: {exc}"
    return out


def validate_tapis(token: str | None = None, group_id: str | None = None) -> dict:
    """Walk each layer of the Tapis stack and report what works.

    Checks (in order):
    1. tapipy importable
    2. Token accepted (GET /v3/oauth2/userinfo)
    3. Workflows service reachable (GET /v3/workflows/groups)
    4. Target group exists or can be created
    5. Minimal pipeline can be dry-registered (POST + DELETE)

    Each check is independent: a failure stops that check but the rest still run.
    Returns a dict with one key per check, each either {"ok": true} or {"ok": false, "error": "..."}.
    """
    result: dict[str, dict] = {}

    # 1 — tapipy importable
    try:
        from tapipy.tapis import Tapis as _Tapis  # noqa: F401
        result["tapipy"] = {"ok": True}
    except ImportError as exc:
        result["tapipy"] = {"ok": False, "error": str(exc)}
        return result  # nothing else will work

    # 2 — token / auth
    try:
        client = _make_client(token)
        resp = _api(client, "GET", "/v3/oauth2/userinfo")
        if 200 <= resp.status_code < 300:
            username = resp.json().get("username") or resp.json().get("sub")
            result["auth"] = {"ok": True, "username": username,
                              "base_url": settings.tapis_base_url}
        else:
            result["auth"] = {"ok": False, "status": resp.status_code, "body": resp.text[:300]}
            return result
    except Exception as exc:  # noqa: BLE001
        result["auth"] = {"ok": False, "error": str(exc)}
        return result

    # 3 — Workflows service reachable
    gid = group_id or settings.tapis_workflow_group
    try:
        resp = _api(client, "GET", "/v3/workflows/groups")
        if 200 <= resp.status_code < 300:
            result["workflows_service"] = {"ok": True}
        elif resp.status_code == 403:
            result["workflows_service"] = {
                "ok": False,
                "error": "403 — workflows service grant missing; contact help@tacc.utexas.edu",
            }
            return result
        else:
            result["workflows_service"] = {"ok": False, "status": resp.status_code,
                                           "body": resp.text[:300]}
            return result
    except Exception as exc:  # noqa: BLE001
        result["workflows_service"] = {"ok": False, "error": str(exc)}
        return result

    # 4 — group exists / can be created
    try:
        resp = _api(client, "GET", f"/v3/workflows/groups/{gid}")
        if 200 <= resp.status_code < 300:
            result["group"] = {"ok": True, "group_id": gid, "action": "exists"}
        else:
            owner = getattr(client, "username", None) or "user"
            create = _api(client, "POST", "/v3/workflows/groups",
                          {"id": gid, "owner": owner})
            if 200 <= create.status_code < 300:
                result["group"] = {"ok": True, "group_id": gid, "action": "created"}
            else:
                result["group"] = {"ok": False, "group_id": gid,
                                   "status": create.status_code, "body": create.text[:300]}
    except Exception as exc:  # noqa: BLE001
        result["group"] = {"ok": False, "error": str(exc)}

    # 5 — dry pipeline registration (create a minimal pipeline then immediately delete it)
    probe_id = f"svo-adapter-probe-{gid}"
    probe = {
        "id": probe_id,
        "type": "workflow",
        "description": "svo-adapter connectivity probe — safe to delete",
        "owner": result.get("auth", {}).get("username") or "user",
        "group_id": gid,
        "params": {"probe": {"type": "string", "default": "ok"}},
        "tasks": [{
            "id": "probe-task",
            "type": "function",
            "runtime": "python:3.11",
            "installer": "pip",
            "code": base64.b64encode(b'print("probe ok")').decode(),
        }],
    }
    base = f"/v3/workflows/groups/{gid}/pipelines"
    try:
        reg = _api(client, "POST", base, probe)
        if 200 <= reg.status_code < 300:
            _api(client, "DELETE", f"{base}/{probe_id}")
            result["pipeline_registration"] = {"ok": True, "probe_id": probe_id}
        else:
            result["pipeline_registration"] = {
                "ok": False, "status": reg.status_code, "body": reg.text[:300],
            }
    except Exception as exc:  # noqa: BLE001
        result["pipeline_registration"] = {"ok": False, "error": str(exc)}

    return result


def get_output_uri(
    pipeline_id: str,
    run_uuid: str,
    *,
    token: str | None = None,
    group_id: str | None = None,
) -> str | None:
    """Best-effort: find the primary output URI from a completed pipeline run.

    Tries (in order):
    1. Parse the last https:// or tapis:// URI from any task stdout / last_message
       (publish/stac-publish tasks typically print the output URL).
    2. Tapis Jobs API archive path for tapis_job task executions when a job_uuid
       is present on the task execution object.

    Returns None when no URI can be determined — the caller should fall back to
    requiring a manual /register-output call.
    """
    import json
    import re

    URI_RE = re.compile(r'(?:https?|tapis)://[^\s"\'<>\]]+')
    client = _make_client(token)
    gid = group_id or settings.tapis_workflow_group

    try:
        execs = client.workflows.listTaskExecutions(
            group_id=gid, pipeline_id=pipeline_id, pipeline_run_uuid=run_uuid,
        ) or []
    except Exception:  # noqa: BLE001
        return None

    def field(execution: Any, *names: str) -> Any:
        if isinstance(execution, dict):
            for name in names:
                if execution.get(name) is not None:
                    return execution[name]
            return None
        for name in names:
            value = getattr(execution, name, None)
            if value is not None:
                return value
        return None

    from urllib.parse import quote

    def archived_stdout_uri(execution: Any) -> str | None:
        task_id = field(execution, "task_id", "taskId", "task_name", "taskName")
        if not task_id:
            return None
        data = field(execution, "data") or {}
        if isinstance(data, str):
            try:
                data = json.loads(data)
            except (TypeError, ValueError):
                data = {}
        archive_system = (
            field(execution, "archive_system_id", "archiveSystemId", "exec_system_id", "execSystemId")
            or (data.get("archive_system_id") if isinstance(data, dict) else None)
            or (data.get("archiveSystemId") if isinstance(data, dict) else None)
            or settings.tapis_exec_system
        )
        if not archive_system:
            return None
        return (
            f"tapis://{quote(str(archive_system), safe='')}"
            f"/workflows/archive/{quote(str(run_uuid), safe='')}"
            f"/{quote(str(task_id), safe='')}/output/.stdout"
        )

    # A scalar result is the durable output of a hosted transform. Prefer its
    # archived stdout over a URI in an earlier model-output handoff, because
    # that handoff URI identifies the input artifact rather than the result.
    scalar_keys = (
        "value", "spring_flow", "stream_flow", "baseflow", "flow",
        "total_flow", "mean", "average", "average_value", "modeled_value",
    )
    for execution in reversed(execs):
        text_value = field(execution, "stdout")
        if not text_value:
            continue
        try:
            payload = json.loads(str(text_value))
        except (TypeError, ValueError):
            continue
        node = payload.get("result", payload) if isinstance(payload, dict) else None
        if not isinstance(node, dict):
            continue
        if any(isinstance(node.get(key), (int, float)) and not isinstance(node.get(key), bool) for key in scalar_keys):
            result_uri = archived_stdout_uri(execution)
            if result_uri:
                return result_uri

    # Pass 1: any URI in stdout / last_message. The last URI in the last task's
    # output is typically the result (publish/stac-publish prints the CKAN/STAC URL).
    found: list[str] = []
    for e in execs:
        for text in (getattr(e, "stdout", None), getattr(e, "last_message", None)):
            if not text:
                continue
            text_value = str(text)
            # Hosted function tasks commonly print a JSON result whose URI
            # contains spaces (for example, a model output label). Parse that
            # structured value before falling back to the whitespace-delimited
            # URI scan, which would otherwise truncate the path.
            try:
                payload = json.loads(text_value)
            except (TypeError, ValueError):
                payload = None
            if isinstance(payload, dict):
                for key in ("output_uri", "resource_uri", "url"):
                    value = payload.get(key)
                    if isinstance(value, str) and value:
                        found.append(value.rstrip(".,;"))
                        break
                continue
            found.extend(URI_RE.findall(text_value))
    if found:
        return found[-1]

    # Pass 2: Tapis Jobs API archive path. tapipy may expose job_uuid on the
    # task execution object under different attribute names across versions.
    for e in execs:
        data = getattr(e, "data", None) or {}
        if isinstance(data, str):
            try:
                data = json.loads(data)
            except Exception:  # noqa: BLE001
                data = {}
        job_uuid = (
            data.get("job_uuid") or data.get("jobUuid")
            or getattr(e, "job_uuid", None) or getattr(e, "jobUuid", None)
        )
        if not job_uuid:
            continue
        try:
            job = client.jobs.getJob(jobUuid=str(job_uuid))
            sys_id = getattr(job, "archiveSystemId", None)
            sys_dir = getattr(job, "archiveSystemDir", None)
            if sys_id and sys_dir:
                return f"tapis://{sys_id}/{sys_dir.strip('/')}"
        except Exception:  # noqa: BLE001
            continue

    # Pass 3: hosted OWE function tasks do not have a Jobs API UUID, but their
    # stdout is archived by Tapis Workflows.  DFC transforms commonly return a
    # scalar JSON result rather than a URL, so the archived stdout is the
    # discoverable artifact that should be registered for the downstream model
    # output handoff.
    for execution in reversed(execs):
        result_uri = archived_stdout_uri(execution)
        if result_uri:
            return result_uri

    return None


def submit_tapis_workflow(
    pipeline: dict[str, Any],
    args: dict[str, dict[str, Any]],
    *,
    client=None,
    token: str | None = None,
    run_name: str | None = None,
    recreate: bool = False,
) -> dict[str, Any]:
    """Register the generated pipeline into its Workflows group and run it.

    `client` is injectable for tests; otherwise one is built from settings/token.
    Returns a descriptor mirroring SUBSIDE's submit_run result.
    """
    client = client or _make_client(token)
    group_id = pipeline.get("group_id") or settings.tapis_workflow_group
    pipeline_id = pipeline["id"]
    run_name = run_name or f"adapter-{pipeline_id}"

    _ensure_group(client, group_id)
    register_pipeline(client, pipeline, group_id, recreate=recreate)
    run_uuid = run_pipeline(client, group_id, pipeline_id, run_name, args)
    return {
        "uuid": run_uuid,
        "name": run_name,
        "pipelineId": pipeline_id,
        "groupId": group_id,
        "tapisStatus": "submitted",
    }
