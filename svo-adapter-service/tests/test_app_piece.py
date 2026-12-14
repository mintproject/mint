"""The code a flow runs for a piece that is a Tapis app: submit the job, wait for
it, find each output in the job's archive. Run here against a stand-in Tapis."""
from __future__ import annotations

import io
import json
import os
import sys
import types
import urllib.error
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402

from app.app_piece import app_piece_code  # noqa: E402

SPEC = {
    "app_id": "some-app", "app_version": "1.0", "exec_system": "ls6", "job_name": "plan-step-1",
    "stage": "run", "env_keys": ["TOP_N", "UNSET"],
    "file_inputs": [{"name": "docs", "target_path": "docs", "task_input": "SOURCE_1"}],
    "outputs": [{"id": "result", "file": "clean_*.csv"}, {"id": "result_2", "file": None}],
    "job_uuid_output": "value_job_uuid", "poll_seconds": 0,
}
KEEPER = "https://adapter.example/runs/r1/token"
INPUTS = {"TAPIS_BASE_URL": "https://tapis.example/", "TAPIS_TOKEN": "tok", "ALLOCATION": "ALLOC-1",
          "SOURCE_1": "tapis://sys/docs", "TOP_N": "5",
          "TOKEN_URL": KEEPER, "TOKEN_FETCH_TOKEN": "cred", "TOKEN_FETCH_EXPIRES": "9999999999"}
ARCHIVE = [{"name": "clean_2024.csv", "path": "/archive/job-1/clean_2024.csv", "type": "file"},
           {"name": "notes.txt", "path": "/archive/job-1/notes.txt", "type": "file"},
           {"name": "sub", "path": "/archive/job-1/sub", "type": "dir"}]


class _Tapis:
    """Answers the Jobs API calls the piece makes, and records them. Also stands in for
    the adapter's token keeper: it serves ``fresh`` at the keeper address. Tapis refuses
    (401) any token in ``expired``."""

    def __init__(self, statuses=("PENDING", "RUNNING", "FINISHED"), archive=ARCHIVE, errors=None,
                 expired=(), fresh="tok2", keeper_error=None):
        self.statuses, self.archive, self.errors = list(statuses), archive, dict(errors or {})
        self.expired, self.fresh, self.keeper_error = set(expired), fresh, keeper_error
        self.calls: list[tuple[str, str, dict | None, dict]] = []
        self.keeper_calls: list[dict] = []

    def __call__(self, request, timeout=None):
        if request.full_url == KEEPER:
            self.keeper_calls.append(dict(request.header_items()))
            if self.keeper_error:
                raise urllib.error.HTTPError(request.full_url, self.keeper_error, "no", {}, io.BytesIO(b""))
            return io.BytesIO(json.dumps({"token": self.fresh}).encode())
        path = request.full_url.replace("https://tapis.example", "")
        if dict(request.header_items()).get("X-tapis-token") in self.expired:
            self.calls.append((request.get_method(), path, None, dict(request.header_items())))
            raise urllib.error.HTTPError(request.full_url, 401, "expired", {}, io.BytesIO(b""))
        body = json.loads(request.data.decode()) if request.data else None
        self.calls.append((request.get_method(), path, body, dict(request.header_items())))
        for prefix, code in list(self.errors.items()):
            if path.startswith(prefix):
                raise urllib.error.HTTPError(request.full_url, code, "refused", {}, io.BytesIO(b""))
        if path == "/v3/jobs/submit":
            answer = {"result": {"uuid": "job-1"}}
        elif path == "/v3/jobs/job-1/status":
            answer = {"result": {"status": self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]}}
        elif path == "/v3/jobs/job-1":
            answer = {"result": {"archiveSystemId": "corral", "archiveSystemDir": "/archive/job-1"}}
        elif path.startswith("/v3/jobs/job-1/output/list/"):
            answer = {"result": self.archive if "skip=0" in path else []}
        else:
            raise AssertionError("unexpected call " + path)
        return io.BytesIO(json.dumps(answer).encode())


def run(monkeypatch, tapis, spec=SPEC, inputs=INPUTS, outputs=None):
    """Run the piece; ``outputs``, when given, collects what it sets even if it stops early."""
    outputs = {} if outputs is None else outputs
    context = types.SimpleNamespace(get_input=lambda name: inputs.get(name),
                                    set_output=lambda name, value: outputs.__setitem__(name, value))
    runtime = types.ModuleType("owe_python_sdk.runtime")
    runtime.execution_context = context
    monkeypatch.setitem(sys.modules, "owe_python_sdk", types.ModuleType("owe_python_sdk"))
    monkeypatch.setitem(sys.modules, "owe_python_sdk.runtime", runtime)
    monkeypatch.setattr("urllib.request.urlopen", tapis)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    exec(compile(app_piece_code(spec), "<app piece>", "exec"), {"__name__": "__piece__"})
    return outputs


def test_it_submits_the_job_with_the_linked_input_and_settings(monkeypatch):
    tapis = _Tapis()
    run(monkeypatch, tapis)
    method, path, job, headers = tapis.calls[0]
    assert (method, path) == ("POST", "/v3/jobs/submit")
    assert headers["X-tapis-token"] == "tok"
    assert (job["appId"], job["appVersion"], job["execSystemId"], job["name"]) == ("some-app", "1.0", "ls6", "plan-step-1")
    assert job["fileInputs"] == [{"name": "docs", "sourceUrl": "tapis://sys/docs", "targetPath": "docs"}]
    # A setting with no value is left out, not sent empty.
    assert job["parameterSet"]["envVariables"] == [{"key": "STAGE", "value": "run"}, {"key": "TOP_N", "value": "5"}]
    assert job["parameterSet"]["schedulerOptions"] == [{"name": "TACC Allocation", "arg": "-A ALLOC-1"}]


def test_each_output_is_found_in_the_jobs_archive(monkeypatch):
    outputs = run(monkeypatch, _Tapis())
    assert outputs == {
        "result": "tapis://corral/archive/job-1/clean_2024.csv",   # the file the piece named
        "result_2": "tapis://corral/archive/job-1",                # no file named: the archive folder
        "value_job_uuid": "job-1",
        "token": "tok2",                                           # the keeper's live copy, for the steps after
    }


def test_it_waits_for_the_job_and_submits_it_once(monkeypatch):
    tapis = _Tapis(statuses=("PENDING", "QUEUED", "RUNNING", "ARCHIVING", "FINISHED"))
    run(monkeypatch, tapis)
    paths = [path for _, path, _, _ in tapis.calls]
    assert paths.count("/v3/jobs/submit") == 1
    assert paths.count("/v3/jobs/job-1/status") == 5


@pytest.mark.parametrize("status", ["FAILED", "CANCELLED"])
def test_a_job_that_fails_fails_the_step_and_sets_no_output(monkeypatch, capsys, status):
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(statuses=("RUNNING", status)))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    # "status" is the step's ("error"), never the job's: the adapter reads it to fail the step.
    assert (report["status"], report["code"], report["job_uuid"], report["job_status"]) == (
        "error", "APP_PIECE_JOB_FAILED", "job-1", status)


LAUNCH_FAILURE = (
    "JOBS_WORKER_PROCESSING_ERROR An exception occurred on JobWorker wk2: JOBS_SUBMIT_ERROR2 "
    "SingularityRunSlurmLauncher received exit code 1. Result:\n\n"
    "--> Verifying access to desired queue (gpu-a100-small)...OK\n"
    "--> Error: filesystem /work/06659/someone/ls6 is over 95% allocated. Job aborted\n"
    "-->        Please, keep /work/06659/someone/ls6 under 90% of quota allocation\n")


class _FailedJob(_Tapis):
    """A job Tapis ended FAILED, with ``last_message`` as its reason."""

    def __init__(self, last_message, **kwargs):
        super().__init__(statuses=("RUNNING", "FAILED"), **kwargs)
        self.last_message = last_message

    def __call__(self, request, timeout=None):
        if request.full_url == "https://tapis.example/v3/jobs/job-1":
            self.calls.append(("GET", "/v3/jobs/job-1", None, dict(request.header_items())))
            return io.BytesIO(json.dumps({"result": {"lastMessage": self.last_message}}).encode())
        return super().__call__(request, timeout)


def test_a_failed_job_says_why_tapis_ended_it(monkeypatch, capsys):
    with pytest.raises(SystemExit):
        run(monkeypatch, _FailedJob(LAUNCH_FAILURE))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["status"] == "error"
    assert report["message"] == ("the job ended with status FAILED: Error: filesystem /work/06659/someone/ls6 "
                                 "is over 95% allocated. Job aborted")


def test_a_failed_job_whose_reason_cannot_be_read_still_fails_the_step(monkeypatch, capsys):
    class _Unreadable(_FailedJob):
        def __call__(self, request, timeout=None):
            if request.full_url == "https://tapis.example/v3/jobs/job-1":
                raise urllib.error.HTTPError(request.full_url, 500, "down", {}, io.BytesIO(b""))
            return super().__call__(request, timeout)

    with pytest.raises(SystemExit):
        run(monkeypatch, _Unreadable(""))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert (report["status"], report["message"]) == ("error", "the job ended with status FAILED")


def test_in_a_graph_a_failed_job_reports_error_and_sets_only_its_outcome_and_token(monkeypatch, capsys):
    # The adapter fails a graph step only on "status": "error". A step that exits 0 without it
    # was counted as finished with no output, and the job's failure was hidden.
    outputs: dict[str, str] = {}
    with pytest.raises(SystemExit) as stopped:
        run(monkeypatch, _FailedJob(LAUNCH_FAILURE), spec={**SPEC, "outcome": True, "upstream": []}, outputs=outputs)
    assert stopped.value.code == 0
    assert outputs == {"outcome": "error", "token": "tok"}   # the token, so the tasks after can skip
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert (report["status"], report["job_status"], report["svo_flow_outputs"]) == ("error", "FAILED", {})
    assert "over 95% allocated" in report["message"]


def test_no_detail_can_replace_the_steps_status_code_or_message():
    code = app_piece_code(SPEC)
    assert 'print(json.dumps({**details, "status": "error", "code": code, "message": message}))' in code
    graph = app_piece_code({**SPEC, "outcome": True, "upstream": []})
    assert '{**details, "status": "error", "code": code, "message": message, "svo_flow_outputs": {}}' in graph


@pytest.mark.parametrize("archive,code", [
    ([{"name": "notes.txt", "path": "/archive/job-1/notes.txt", "type": "file"}], "APP_PIECE_OUTPUT_MISSING"),
    (ARCHIVE + [{"name": "clean_2025.csv", "path": "/archive/job-1/clean_2025.csv", "type": "file"}],
     "APP_PIECE_OUTPUT_AMBIGUOUS"),
])
def test_an_output_file_that_is_missing_or_ambiguous_fails_the_step(monkeypatch, capsys, archive, code):
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(archive=archive))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == code and "notes.txt" in report["archived_files"]


def test_a_rejected_token_says_why(monkeypatch, capsys):
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(errors={"/v3/jobs/job-1/status": 403}))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == "APP_PIECE_AUTH_FAILED" and report["http_status"] == 403


def test_a_token_that_expires_during_the_wait_is_renewed_once_and_the_step_completes(monkeypatch):
    # Submitted with "tok"; Tapis refuses it after the queue wait; the keeper serves "tok2".
    class Aging(_Tapis):
        def __call__(self, request, timeout=None):
            if request.full_url != KEEPER and request.full_url.endswith("/status") and not self.expired:
                self.expired = {"tok"}   # the wait outlived the first token
            return super().__call__(request, timeout)

    tapis = Aging()
    outputs = run(monkeypatch, tapis)
    assert outputs["value_job_uuid"] == "job-1"
    assert len(tapis.keeper_calls) == 2   # the renewal, then the copy handed on at the end
    assert tapis.keeper_calls[0]["X-run-token-credential"] == "cred"
    assert tapis.keeper_calls[0]["X-run-token-expires"] == "9999999999"
    assert [path for _, path, _, _ in tapis.calls].count("/v3/jobs/submit") == 1  # never submitted twice
    after = [headers["X-tapis-token"] for _, path, _, headers in tapis.calls if path == "/v3/jobs/job-1"]
    assert after == ["tok2"]


def test_a_second_401_after_a_renewal_ends_the_step(monkeypatch, capsys):
    class Always(_Tapis):
        def __call__(self, request, timeout=None):
            if request.full_url != KEEPER and request.full_url.endswith("/status"):
                self.expired = {"tok", "tok2"}
            return super().__call__(request, timeout)

    always = Always()
    with pytest.raises(SystemExit):
        run(monkeypatch, always)
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == "APP_PIECE_AUTH_FAILED" and report["http_status"] == 401
    assert len(always.keeper_calls) == 1   # one fetch, one retry, then it stops


def test_a_403_ends_the_step_without_asking_the_keeper(monkeypatch, capsys):
    tapis = _Tapis(errors={"/v3/jobs/job-1/status": 403})
    with pytest.raises(SystemExit):
        run(monkeypatch, tapis)
    assert tapis.keeper_calls == []
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["http_status"] == 403


def test_a_401_the_keeper_cannot_answer_ends_the_step(monkeypatch, capsys):
    class Aging(_Tapis):
        def __call__(self, request, timeout=None):
            if request.full_url.endswith("/status"):
                self.expired = {"tok"}
            return super().__call__(request, timeout)

    with pytest.raises(SystemExit):
        run(monkeypatch, Aging(keeper_error=404))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == "APP_PIECE_AUTH_FAILED" and "no fresh one" in report["message"]


@pytest.mark.parametrize("missing", ["TOKEN_URL", "TOKEN_FETCH_TOKEN"])
def test_the_step_refuses_to_start_without_the_means_to_renew_its_token(monkeypatch, capsys, missing):
    tapis = _Tapis()
    with pytest.raises(SystemExit):
        run(monkeypatch, tapis, inputs={k: v for k, v in INPUTS.items() if k != missing})
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["code"] == "APP_PIECE_TOKEN_RENEWAL_REQUIRED"
    assert tapis.calls == []   # nothing was submitted


def test_a_token_already_near_expiry_is_replaced_before_the_job_is_submitted(monkeypatch):
    import base64
    claims = base64.urlsafe_b64encode(json.dumps({"exp": 1}).encode()).decode().rstrip("=")
    old = "h.%s.s" % claims
    tapis = _Tapis()
    run(monkeypatch, tapis, inputs={**INPUTS, "TAPIS_TOKEN": old})
    assert len(tapis.keeper_calls) == 2   # the renewal, then the copy handed on at the end
    assert tapis.calls[0][1] == "/v3/jobs/submit" and tapis.calls[0][3]["X-tapis-token"] == "tok2"


def test_a_submit_refused_as_expired_is_renewed_and_sent_once_more(monkeypatch):
    # A 401 means Tapis did not process the request, so the submit is repeated, once, with the new token.
    tapis = _Tapis(expired={"tok"})
    outputs = run(monkeypatch, tapis)
    submits = [(p, h["X-tapis-token"]) for _, p, _, h in tapis.calls if p == "/v3/jobs/submit"]
    assert submits == [("/v3/jobs/submit", "tok"), ("/v3/jobs/submit", "tok2")]
    assert len(tapis.keeper_calls) == 2 and outputs["value_job_uuid"] == "job-1"


def test_a_submit_that_keeps_being_refused_as_expired_ends_the_step(monkeypatch, capsys):
    tapis = _Tapis(expired={"tok", "tok2"})
    with pytest.raises(SystemExit):
        run(monkeypatch, tapis)
    assert [p for _, p, _, _ in tapis.calls].count("/v3/jobs/submit") == 2
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["code"] == "APP_PIECE_AUTH_FAILED"


def test_a_submit_refused_as_expired_with_no_fresh_token_says_so(monkeypatch, capsys):
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(expired={"tok"}, keeper_error=404))
    assert "no fresh one" in json.loads(capsys.readouterr().out.strip().splitlines()[-1])["message"]


DIR_ARCHIVE = [{"name": "transcripts", "path": "/archive/job-1/transcripts", "type": "dir"},
               {"name": "report.json", "path": "/archive/job-1/report.json", "type": "file"},
               {"name": "tapisjob.out", "path": "/archive/job-1/tapisjob.out", "type": "file"}]
DIR_SPEC = {**SPEC, "outputs": [{"id": "result", "directory": "transcripts"},
                                {"id": "result_2", "file": "report.json"}]}


def test_a_directory_output_is_the_archived_folder_and_the_report_a_separate_file(monkeypatch):
    outputs = run(monkeypatch, _Tapis(archive=DIR_ARCHIVE), spec=DIR_SPEC)
    assert outputs["result"] == "tapis://corral/archive/job-1/transcripts"
    assert outputs["result_2"] == "tapis://corral/archive/job-1/report.json"


def test_a_directory_output_matches_a_folder_not_a_file_of_the_same_name(monkeypatch, capsys):
    archive = [{"name": "transcripts", "path": "/archive/job-1/transcripts", "type": "file"}]
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(archive=archive), spec={**SPEC, "outputs": [{"id": "result", "directory": "transcripts"}]})
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == "APP_PIECE_OUTPUT_MISSING" and report["archived_files"] == ["transcripts"]


def test_a_file_output_does_not_match_a_folder(monkeypatch, capsys):
    archive = [{"name": "clean_dir.csv", "path": "/archive/job-1/clean_dir.csv", "type": "dir"}]
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(archive=archive))
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["code"] == "APP_PIECE_OUTPUT_MISSING"


def test_the_listing_runs_when_only_a_directory_is_declared(monkeypatch):
    tapis = _Tapis(archive=DIR_ARCHIVE)
    run(monkeypatch, tapis, spec={**SPEC, "outputs": [{"id": "result", "directory": "transcripts"}]})
    assert any(path.startswith("/v3/jobs/job-1/output/list/") for _, path, _, _ in tapis.calls)


class _Outage(_Tapis):
    """Tapis that cannot answer a status read ``failures`` times, then answers normally."""

    def __init__(self, failures, error, **kwargs):
        super().__init__(**kwargs)
        self.failures, self.error = failures, error

    def __call__(self, request, timeout=None):
        if request.full_url.endswith("/v3/jobs/job-1/status") and self.failures:
            self.failures -= 1
            self.calls.append((request.get_method(), "/v3/jobs/job-1/status", None, {}))
            raise self.error
        return super().__call__(request, timeout)


@pytest.mark.parametrize("error", [
    urllib.error.HTTPError("https://tapis.example/x", 502, "bad gateway", {}, io.BytesIO(b"")),
    urllib.error.URLError("timed out"),
])
def test_a_long_outage_does_not_end_the_step_and_the_finished_job_is_collected(monkeypatch, error):
    # 500 failed reads is over two hours at the slowest wait: far past the old 30 minutes.
    tapis = _Outage(500, error, statuses=("RUNNING", "FINISHED"))
    outputs = run(monkeypatch, tapis)
    assert outputs["result"] == "tapis://corral/archive/job-1/clean_2024.csv"
    assert [p for _, p, _, _ in tapis.calls].count("/v3/jobs/job-1/status") == 502


def test_a_job_that_fails_after_an_outage_fails_the_step_with_its_status(monkeypatch, capsys):
    tapis = _Outage(50, urllib.error.URLError("timed out"), statuses=("RUNNING", "FAILED"))
    with pytest.raises(SystemExit):
        run(monkeypatch, tapis)
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == "APP_PIECE_JOB_FAILED" and "FAILED" in report["message"]


def test_the_wait_grows_during_an_outage_and_resets_after_a_good_read(monkeypatch):
    waits = []
    tapis = _Outage(8, urllib.error.URLError("timed out"), statuses=("RUNNING", "RUNNING", "FINISHED"))
    spec = {**SPEC, "poll_seconds": 15}
    outputs = {}
    context = types.SimpleNamespace(get_input=lambda name: INPUTS.get(name),
                                    set_output=lambda name, value: outputs.__setitem__(name, value))
    runtime = types.ModuleType("owe_python_sdk.runtime")
    runtime.execution_context = context
    monkeypatch.setitem(sys.modules, "owe_python_sdk", types.ModuleType("owe_python_sdk"))
    monkeypatch.setitem(sys.modules, "owe_python_sdk.runtime", runtime)
    monkeypatch.setattr("urllib.request.urlopen", tapis)
    monkeypatch.setattr("time.sleep", waits.append)
    exec(compile(app_piece_code(spec), "<app piece>", "exec"), {"__name__": "__piece__"})
    assert waits[:8] == [15, 30, 60, 120, 240, 300, 300, 300]
    assert waits[8:] == [15, 15]   # back to the normal poll after the job answers
    assert outputs["value_job_uuid"] == "job-1"


def test_an_unknown_job_still_ends_the_step(monkeypatch, capsys):
    tapis = _Tapis(errors={"/v3/jobs/job-1/status": 404})
    with pytest.raises(SystemExit):
        run(monkeypatch, tapis)
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["code"] == "APP_PIECE_REQUEST_FAILED"


def test_a_token_near_expiry_is_renewed_while_waiting_before_any_401(monkeypatch):
    import base64
    def jwt(seconds):
        import time as _time
        claims = base64.urlsafe_b64encode(json.dumps({"exp": int(_time.time()) + seconds}).encode()).decode().rstrip("=")
        return "h.%s.s" % claims
    # Valid at the start (no renewal before the submit), then due once the wait begins.
    tapis = _Tapis(statuses=("RUNNING", "FINISHED"), fresh="tok2")
    start = jwt(400)
    clock = {"now": 0}
    import time as _t
    real = _t.time
    monkeypatch.setattr("time.time", lambda: real() + clock["now"])
    first = {"done": False}
    original = tapis.__call__

    def call(request, timeout=None):
        if request.full_url.endswith("/v3/jobs/submit") and not first["done"]:
            first["done"] = True
            clock["now"] = 200   # the token is now within five minutes of its end
        return original(request, timeout)

    run(monkeypatch, call, inputs={**INPUTS, "TAPIS_TOKEN": start})
    assert len(tapis.keeper_calls) == 2   # the renewal, then the copy handed on at the end
    status_tokens = [h.get("X-tapis-token") for _, p, _, h in tapis.calls if p == "/v3/jobs/job-1/status"]
    assert status_tokens and all(t == "tok2" for t in status_tokens)


def test_the_token_handed_on_is_the_keepers_live_copy_and_is_never_printed(monkeypatch, capsys):
    outputs = run(monkeypatch, _Tapis(fresh="tok-live"))
    assert outputs["token"] == "tok-live"
    assert "tok-live" not in capsys.readouterr().out


def test_a_graph_step_skipped_for_its_upstream_still_sets_a_token(monkeypatch):
    outputs: dict[str, str] = {}
    with pytest.raises(SystemExit):
        run(monkeypatch, _Tapis(), spec={**SPEC, "outcome": True, "upstream": ["UPSTREAM_0"]},
            inputs={**INPUTS, "UPSTREAM_0": "error"}, outputs=outputs)
    assert outputs == {"outcome": "skipped_upstream", "token": "tok"}


class _Refusing(_Tapis):
    """Refuses the job request with HTTP 400 and the error body Tapis sends."""

    def __init__(self, body: bytes):
        super().__init__()
        self.body = body

    def __call__(self, request, timeout=None):
        if request.full_url.endswith("/v3/jobs/submit"):
            raise urllib.error.HTTPError(request.full_url, 400, "bad request", {}, io.BytesIO(self.body))
        return super().__call__(request, timeout)


def test_a_refused_job_request_says_what_tapis_found_wrong(monkeypatch, capsys):
    body = json.dumps({"status": "error", "message": "JOBS_MISSING_ARG Argument pre_ground is missing",
                       "result": None}).encode()
    with pytest.raises(SystemExit):
        run(monkeypatch, _Refusing(body))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["code"] == "APP_PIECE_REQUEST_FAILED"
    assert report["message"] == "Tapis answered HTTP 400: JOBS_MISSING_ARG Argument pre_ground is missing"


@pytest.mark.parametrize("body", [b"", b"not json", b"[]", json.dumps({"message": None}).encode()])
def test_a_refusal_with_no_readable_reason_still_names_the_status(monkeypatch, capsys, body):
    with pytest.raises(SystemExit):
        run(monkeypatch, _Refusing(body))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["message"] == "Tapis answered HTTP 400"


def test_a_token_in_the_refusal_reason_is_cut_out(monkeypatch, capsys):
    jwt = "eyJhbGciOiJSUzI1NiJ9." + "a" * 40 + "." + "b" * 40
    body = json.dumps({"message": "bad token " + jwt + " given"}).encode()
    with pytest.raises(SystemExit):
        run(monkeypatch, _Refusing(body))
    out = capsys.readouterr().out
    assert jwt not in out
    assert json.loads(out.strip().splitlines()[-1])["message"] == "Tapis answered HTTP 400: bad token given"
