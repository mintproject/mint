"""The code a flow runs for a piece that is a Tapis app.

A Tapis Workflows job task returns nothing a later task can read. So in a flow
an app piece runs as a hosted function that submits the job itself, waits for
it, and then finds the piece's outputs in the job's archive on storage: each
output by the file name the piece declared, or the archive folder when it
declared none. Each becomes a named task output, like any other piece's.

This is separate from the model stage (``tapis._model_execution_code``), which
also reports liveness to the Ensemble Manager and fetches stored credentials. An
app piece does not. It does renew its token, the way the model stage does: on a
401 it fetches the run's live token from the adapter's token keeper (the snippet
in ``run_tokens`` is shared) and tries again once, so a job that queues for
hours can still be followed to its end. A 403 ends the step. The step refuses to
start without the keeper's address and credential, so no run holds a token that
cannot be renewed.
"""
from __future__ import annotations

import json
from typing import Any

from .run_tokens import RUN_TOKEN_FETCH_CODE

_TEMPLATE = r'''
import base64, fnmatch, json, time, urllib.error as _ue, urllib.parse as _up, urllib.request as _ur
from owe_python_sdk.runtime import execution_context as _ctx

_SPEC = json.loads(__SPEC__)


def _in(name):
    value = _ctx.get_input(name)
    return "" if value is None else str(value)


def _die(code, message, **details):
    print(json.dumps({**details, "status": "error", "code": code, "message": message}))
    raise SystemExit(1)


_base = _in("TAPIS_BASE_URL").rstrip("/")
_token = _in("TAPIS_TOKEN")
if not _base or not _token:
    _die("APP_PIECE_AUTH_REQUIRED", "the step was given no Tapis address or token")

# Token keeper (adapter run_tokens.py): a job may queue for hours, so the token this
# step started with can expire under it. The adapter keeps a live copy and serves it
# at TOKEN_URL to the holder of this run's fetch credential. These are inputs of this
# task only; the Tapis job never receives them. Without them the step does not start.
_token_url = _in("TOKEN_URL").strip()
_fetch_cred = _in("TOKEN_FETCH_TOKEN").strip()
_fetch_expires = _in("TOKEN_FETCH_EXPIRES").strip()
if not (_token_url and _fetch_cred):
    _die("APP_PIECE_TOKEN_RENEWAL_REQUIRED",
         "the step was given no way to renew the run's Tapis token, and a job that queues cannot be followed without one")
_auth = {"token": _token}
_attempts = []


def _note(entry):
    _attempts.append(entry)
    del _attempts[:-50]


__RUN_TOKEN_FETCH__


def _expired_or_due():
    try:
        _payload = _auth["token"].split(".")[1]
        _payload += "=" * (-len(_payload) % 4)
        _exp = json.loads(base64.urlsafe_b64decode(_payload)).get("exp")
    except Exception:
        return False
    return bool(_exp) and int(_exp) - time.time() <= 300


def _tapis_reason(error):
    # Why Tapis refused, from the "message" of its error body, so a refused job request
    # says what was wrong with it. Anything shaped like a token is cut out.
    try:
        _text = str((json.loads(error.read().decode(errors="replace")) or {}).get("message") or "")
    except Exception:
        return ""
    _text = " ".join(word for word in _text.split() if not (word.count(".") >= 2 and len(word) > 40))
    return (": " + _text[:400]) if _text else ""


class _Transient(Exception):
    pass


def _request(path, method="GET", payload=None, renew=True):
    body = None if payload is None else json.dumps(payload).encode()
    headers = {"X-Tapis-Token": _auth["token"], "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    try:
        with _ur.urlopen(_ur.Request(_base + path, data=body, headers=headers, method=method), timeout=90) as response:
            return json.loads(response.read().decode())
    except _ue.HTTPError as error:
        # A 401 is an expired token, and Tapis did not process the request (so a submit is
        # safe to repeat): one fetch from the keeper and one retry. A 403 is a real refusal
        # and ends the step. Any other failed submit is not repeated (see below).
        if error.code == 401 and renew and _fetch_token():
            return _request(path, method, payload, renew=False)
        if error.code in (401, 403):
            _die("APP_PIECE_AUTH_FAILED",
                 "Tapis rejected the run's token"
                 + ((" and no fresh one could be fetched" if renew else ", and the renewed one too")
                    if error.code == 401 else ""),
                 http_status=error.code, path=path, attempts=_attempts[-10:])
        if error.code >= 500 or error.code in (408, 429):
            _note({"method": method, "path": path, "status": error.code})
            raise _Transient()
        _die("APP_PIECE_REQUEST_FAILED", "Tapis answered HTTP %s%s" % (error.code, _tapis_reason(error)), path=path)
    except (_ue.URLError, OSError, ValueError) as error:
        _note({"method": method, "path": path, "status": "transport_error", "error": type(error).__name__})
        raise _Transient()


def _read(path):
    # A read after the job is done: a blip must not throw the run away.
    for _ in range(6):
        try:
            return _request(path)
        except _Transient:
            time.sleep(10)
    _die("APP_PIECE_REQUEST_FAILED", "Tapis kept failing", path=path)


if _expired_or_due():
    # The engine can start this task after the token it was given has expired.
    _fetch_token()

_env = [{"key": "STAGE", "value": _SPEC["stage"]}]
for _key in _SPEC["env_keys"]:
    if _in(_key) != "":
        _env.append({"key": _key, "value": _in(_key)})
_files = []
for _file in _SPEC["file_inputs"]:
    _source = _in(_file["task_input"])
    if not _source:
        _die("APP_PIECE_INPUT_MISSING", "no location was given for the app's file input %s" % _file["name"])
    _entry = {"name": _file["name"], "sourceUrl": _source}
    if _file.get("target_path"):
        _entry["targetPath"] = _file["target_path"]
    _files.append(_entry)
_job = {
    "name": _SPEC["job_name"], "appId": _SPEC["app_id"], "appVersion": _SPEC["app_version"],
    "execSystemId": _SPEC["exec_system"], "nodeCount": 1, "archiveOnAppError": True,
    "fileInputs": _files, "parameterSet": {"envVariables": _env},
}
# Settings the piece maps to the app's own arguments (appArgs), by the app's argument name.
_app_args = [{"name": _a["name"], "arg": _in(_a["task_input"])}
             for _a in _SPEC.get("app_args") or [] if _in(_a["task_input"]) != ""]
if _app_args:
    _job["parameterSet"]["appArgs"] = _app_args
if _SPEC.get("max_minutes_input") and _in(_SPEC["max_minutes_input"]) != "":
    try:
        _minutes = int(_in(_SPEC["max_minutes_input"]))
    except ValueError:
        _minutes = 0
    if not 1 <= _minutes <= int(_SPEC["max_minutes_cap"]):
        _die("APP_PIECE_MAX_MINUTES_INVALID",
             "max_minutes must be a whole number from 1 to %s" % _SPEC["max_minutes_cap"])
    _job["maxMinutes"] = _minutes
if _in("ALLOCATION"):
    _job["parameterSet"]["schedulerOptions"] = [{"name": "TACC Allocation", "arg": "-A " + _in("ALLOCATION")}]

if _SPEC.get("approved_app"):
    # This step runs for someone else's token only because an admin approved the app as it was:
    # read it again now, with the runner's token, and refuse if its owner or image changed.
    _pin = _SPEC["approved_app"]
    try:
        _app = (_request("/v3/apps/%s/%s" % (_up.quote(_SPEC["app_id"], safe=""),
                                             _up.quote(_SPEC["app_version"], safe=""))) or {}).get("result") or {}
    except _Transient:
        _die("APP_PIECE_APP_UNREADABLE", "Tapis could not be asked for the app, so it was not checked")
    if str(_app.get("owner")) != _pin["owner"] or str(_app.get("containerImage")) != _pin["container_image"]:
        _die("APP_CHANGED_SINCE_APPROVAL", "the Tapis app's owner or container image is not what was approved")

try:
    # Not retried: Tapis may have accepted the job before an error came back, and
    # a second submit would run it twice.
    _submitted = _request("/v3/jobs/submit", method="POST", payload=_job)
except _Transient:
    _die("APP_PIECE_SUBMIT_FAILED", "Tapis could not be reached to submit the job")
_uuid = str(((_submitted or {}).get("result") or {}).get("uuid") or "")
if not _uuid:
    _die("APP_PIECE_SUBMIT_FAILED", "Tapis returned no job id")
print(json.dumps({"status": "submitted", "job_uuid": _uuid}))

def _job_failure(uuid):
    # Why Tapis ended the job, from its lastMessage: the lines that name an error, after the
    # first (Tapis's own wrapper, e.g. "JOBS_WORKER_PROCESSING_ERROR ... SUBMIT_ERROR2"), or else
    # its start. Best effort and never retried: the job's failure is the report either way.
    try:
        with _ur.urlopen(_ur.Request(_base + "/v3/jobs/%s" % _up.quote(uuid, safe=""),
                                     headers={"X-Tapis-Token": _auth["token"], "Accept": "application/json"}),
                         timeout=60) as response:
            _text = str(((json.loads(response.read().decode()) or {}).get("result") or {}).get("lastMessage") or "")
    except Exception:
        return ""
    _lines = [line.strip(" ->\t") for line in _text.splitlines() if line.strip(" ->\t")]
    _errors = [line for line in _lines[1:] if "error" in line.lower()]
    return (" ".join(_errors) if _errors else " ".join(_lines))[:400]


_status_path = "/v3/jobs/%s/status" % _up.quote(_uuid, safe="")
_outage_wait = 0
_renew_after = 0.0
while True:
    if _expired_or_due() and time.time() >= _renew_after:
        # Renew before the token runs out, not after a 401: a job can wait in the queue for
        # hours. At most once a minute, so a keeper that cannot renew does not use up the
        # fetches a 401 still needs.
        _renew_after = time.time() + 60
        _fetch_token()
    try:
        _status = str((((_request(_status_path) or {}).get("result")) or {}).get("status") or "").upper()
    except _Transient:
        # A Tapis or network outage says nothing about the job, which keeps running. Keep
        # asking, less often the longer it lasts. The step ends only when the job does, or
        # when Tapis refuses the token or does not know the job (_request ends it then).
        _outage_wait = min(300, max(_SPEC["poll_seconds"], _outage_wait * 2))
        time.sleep(_outage_wait)
        continue
    _outage_wait = 0
    if _status == "FINISHED":
        break
    if _status in ("FAILED", "CANCELLED"):
        _why = _job_failure(_uuid)
        _die("APP_PIECE_JOB_FAILED", "the job ended with status %s%s" % (_status, ": " + _why if _why else ""),
             job_uuid=_uuid, job_status=_status)
    time.sleep(_SPEC["poll_seconds"])

_detail = (_read("/v3/jobs/%s" % _up.quote(_uuid, safe="")) or {}).get("result") or {}
_system = str(_detail.get("archiveSystemId") or "")
_folder = str(_detail.get("archiveSystemDir") or "").strip("/")
if not _system or not _folder:
    _die("APP_PIECE_ARCHIVE_UNKNOWN", "Tapis did not say where the job's archive is", job_uuid=_uuid)

_listed = []
if any(_output.get("file") or _output.get("directory") for _output in _SPEC["outputs"]):
    # Tapis pages the listing. Stop on an empty page, not a short one.
    for _page in range(5):
        _found = (_read("/v3/jobs/%s/output/list/?limit=1000&skip=%d" % (_up.quote(_uuid, safe=""), _page * 1000))
                  or {}).get("result") or []
        if not _found:
            break
        _listed.extend(entry for entry in _found if isinstance(entry, dict))
_files = [entry for entry in _listed if entry.get("type") != "dir"]
_dirs = [entry for entry in _listed if entry.get("type") == "dir"]
_names = [str(entry.get("name") or "") for entry in _listed]


def _location(entry):
    _path = str(entry.get("path") or "").lstrip("/")
    return "tapis://%s/%s" % (_system, _path or (_folder + "/" + str(entry.get("name"))))


_results = {}
for _output in _SPEC["outputs"]:
    _wanted = _output.get("file")
    _folder_name = _output.get("directory")
    if _folder_name:
        # A folder, matched by its exact name; only the listing's directories count.
        _matches = [entry for entry in _dirs if str(entry.get("name") or "") == _folder_name]
        if not _matches:
            _die("APP_PIECE_OUTPUT_MISSING", "the output folder %s is not in the job's archive" % _folder_name,
                 job_uuid=_uuid, archived_files=_names[:40])
        _results[_output["id"]] = _location(_matches[0])
        continue
    if not _wanted:
        _results[_output["id"]] = "tapis://%s/%s" % (_system, _folder)
        continue
    _matches = [entry for entry in _files if fnmatch.fnmatchcase(str(entry.get("name") or ""), _wanted)]
    if len(_matches) != 1:
        _die("APP_PIECE_OUTPUT_MISSING" if not _matches else "APP_PIECE_OUTPUT_AMBIGUOUS",
             "the output file %s matched %d files in the job's archive" % (_wanted, len(_matches)),
             job_uuid=_uuid, archived_files=_names[:40])
    _results[_output["id"]] = _location(_matches[0])
if _SPEC.get("job_uuid_output"):
    _results[_SPEC["job_uuid_output"]] = _uuid
for _id, _value in _results.items():
    _ctx.set_output(_id, _value)
# The steps after this one take the token it ends with, not the run's starting token, which
# a long queue outlives. Hand on the keeper's live copy (renewed when a quarter of its life
# is left). Set as an output only, never printed.
_fetch_token()
_ctx.set_output("token", _auth["token"])
# Tapis Workflows does not report a task's named outputs: print them, last, for the
# adapter to read back from the task's stdout.
print(json.dumps({"status": "ok", "job_uuid": _uuid, "svo_flow_outputs": _results}))
'''


# A step of a graph plan (``spec["outcome"]``) ends with exit 0 whatever happened and says how it
# went in its output ``outcome``, so the tasks after it run, and skip themselves, instead of the
# engine stopping the pipeline (see stored_source._OUTCOME_HEAD). Everything else is as above.
_DIE = '''    print(json.dumps({**details, "status": "error", "code": code, "message": message}))
    raise SystemExit(1)
'''
_DIE_OUTCOME = '''    print(json.dumps({**details, "status": "error", "code": code, "message": message, "svo_flow_outputs": {}}))
    _ctx.set_output("outcome", "error")
    # The tasks after this one read its token even to skip themselves.
    _ctx.set_output("token", str((globals().get("_auth") or {}).get("token") or _in("TAPIS_TOKEN")))
    raise SystemExit(0)
'''
_START = '_base = _in("TAPIS_BASE_URL").rstrip("/")\n'
_SKIP_OUTCOME = '''for _name in _SPEC.get("upstream") or []:
    if _in(_name) != "ok":
        print(json.dumps({"status": "skipped_upstream", "svo_flow_outputs": {}}))
        _ctx.set_output("outcome", "skipped_upstream")
        _ctx.set_output("token", _in("TAPIS_TOKEN"))
        raise SystemExit(0)
'''
_DONE = 'print(json.dumps({"status": "ok", "job_uuid": _uuid, "svo_flow_outputs": _results}))\n'


def app_piece_code(spec: dict[str, Any]) -> str:
    """The function task's code for one app piece. ``spec`` is plain data built by
    the pipeline generator; it reaches the code as one JSON string, never as
    interpolated source."""
    template = _TEMPLATE
    if spec.get("outcome"):
        assert all(text in template for text in (_DIE, _START, _DONE))
        template = template.replace(_DIE, _DIE_OUTCOME, 1).replace(_START, _SKIP_OUTCOME + _START, 1).replace(
            _DONE, '_ctx.set_output("outcome", "ok")\n' + _DONE, 1)
    # The spec goes in last: it is data from the pipeline generator and must never be
    # re-scanned for a placeholder.
    return template.replace("__RUN_TOKEN_FETCH__\n", RUN_TOKEN_FETCH_CODE, 1).replace(
        "__SPEC__", repr(json.dumps(spec, sort_keys=True)))
