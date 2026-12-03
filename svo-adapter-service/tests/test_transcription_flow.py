"""The transcribe-recordings piece and the Transcribe only flow, offline.

The definitions in examples/ must pass the adapter's own checks and plan, and the
registration script must send nothing unless --live, with every credential, is given.
Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import register_transcription_flow as script  # noqa: E402
from app import app_pinning  # noqa: E402
from app import main as main_module  # noqa: E402
from app import tapis  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.mint_sync import etl_process_to_spec_row  # noqa: E402
from app.store import STORE  # noqa: E402

client = TestClient(app)
ALICE = {"Authorization": "Bearer tok-alice"}
GIB = 1024 ** 3
RECORDINGS = [{"name": "a.mp4", "url": "https://files.example.org/a.mp4"},
              {"name": "b.m4a", "url": "https://files.example.org/b.m4a"}]


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(main_module.tapis, "userinfo_username", lambda token: {"tok-alice": "alice"}.get(token))
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()
    monkeypatch.setattr(settings, "run_signal_secrets", "current-secret")
    monkeypatch.setattr(settings, "public_base_url", "https://svo.example")
    monkeypatch.setattr(settings, "run_token_enabled", True)
    monkeypatch.setattr(settings, "run_token_keeper_enabled", True)
    monkeypatch.setattr(settings, "run_token_encryption_keys", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "flow_collection_tapis_systems", "")

    async def is_admin(token, username, *, strict):
        return username == "root"
    monkeypatch.setattr(main_module, "_is_catalog_admin", is_admin)
    monkeypatch.setattr(main_module.tapis, "userinfo_username",
                        lambda token: {"tok-alice": "alice", "tok-root": "root"}.get(token))
    monkeypatch.setattr(app_pinning, "fetch_app", lambda token, app_id, version: {
        "owner": "wmobley", "containerImage": "docker://ghcr.io/example/whisper:sha-36de5ff"})
    monkeypatch.setattr(app_pinning, "resolve_digest", lambda image: "sha256:" + "a" * 64)


def definitions():
    return script.load()


def test_the_definitions_pass_the_adapters_checks():
    spec, flow = definitions()
    assert script.problems(spec, flow) == []
    assert spec["app_version"] == "0.2.2" and spec["tapis_app_id"] == "whisper-transcription-folder"


def test_a_piece_with_no_pinned_version_or_a_wrong_wire_is_refused():
    spec, flow = definitions()
    assert any("pin its app_version" in p for p in script.problems({**spec, "app_version": None}, flow))
    bad = {**flow, "steps": [{**flow["steps"][0], "wires": [{"to": {"input": 3}, "from": {"flow_input": "recordings"}}]}]}
    assert script.problems(spec, bad)
    other = {**flow, "steps": [{**flow["steps"][0], "etl_process_id": "elsewhere"}]}
    assert any("must all name the piece" in p for p in script.problems(spec, other))


def synced_piece(spec):
    """The registry row a sync of the catalog row would make, as the adapter plans with it."""
    process = script.to_object(spec)
    row = etl_process_to_spec_row({**process, "contracts": process["contracts"]["data"]}, [])
    assert row is not None
    contracts = row["contracts"]["data"] if isinstance(row["contracts"], dict) else row["contracts"]
    row["contracts"] = [{**c, "id": f"c{i}"} for i, c in enumerate(contracts)]
    STORE.transform_spec[row["id"]] = row
    return row


def stored_flow(monkeypatch, flow, piece_id):
    """The flow as the catalog holds it: inputs and the thread bindings named by input id."""
    ids = {item["key"]: "in:" + item["key"] for item in flow["inputs"]}
    bindings = {"collections": [ids[k] for k in flow["thread_bindings"]["collections"]],
                "collection_limits": {ids[k]: v for k, v in flow["thread_bindings"]["collection_limits"].items()}}
    stored = {"configuration_id": "cfg-1", "label": flow["configuration"]["label"], "parameters": [],
              "outputs": [{"step": o["step"], "output": o["output"]} for o in flow["outputs"]],
              "thread_bindings": bindings,
              "steps": [{**step, "etl_process_id": piece_id, "wires": [
                  {**w, "from": {"flow_input": ids[w["from"]["flow_input"]]}} for w in step["wires"]]}
                  for step in flow["steps"]]}

    async def load(h, configuration_id):
        return stored if configuration_id == "cfg-1" else None
    monkeypatch.setattr(main_module, "_load_flow", load)


def plan():
    return client.post("/plans/flow", headers=ALICE, json={
        "flow_id": "cfg-1", "inputs": {},
        "collections": {"in:recordings": {"label": "Recordings", "resources": RECORDINGS}}})


def approve(row, spec):
    return client.put(f"/transform-specs/{row['id']}/app-approval", headers={"Authorization": "Bearer tok-root"}, json={
        "approved": True, "tapis_app_id": spec["tapis_app_id"], "app_version": spec["app_version"]})


def app_spec(pipeline):
    import ast
    import json
    task = next(t for t in pipeline["tasks"] if t["id"] != "gather-1")
    line = next(l for l in task["code"].splitlines() if l.startswith("_SPEC = json.loads("))
    return task, json.loads(ast.literal_eval(line[len("_SPEC = json.loads("):-1]))


def test_the_flow_gathers_the_recordings_then_transcribes_once_the_piece_is_approved(monkeypatch):
    spec, flow = definitions()
    row = synced_piece(spec)
    stored_flow(monkeypatch, flow, row["id"])
    refused = plan()
    assert refused.status_code == 403 and refused.json()["detail"]["code"] == "APP_STEP_NOT_APPROVED"

    approved = approve(row, spec)
    assert approved.status_code == 200, approved.text
    response = plan()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]

    assert plan_json["flow"]["collections"][0]["gather"] == "gather-1"
    (step,) = plan_json["steps"]
    assert step["tapis_app_id"] == "whisper-transcription-folder" and step["app_version"] == "0.2.2"
    assert step["wires"] == [{"to": {"input": 0}, "from": {"gather": "gather-1"}}]
    assert step["flow_outputs"]["directories"] == {"0": "transcripts"}
    assert step["flow_outputs"]["files"] == {"1": "report.json"}
    assert plan_json["flow"]["pieces"][0]["approved_app_version"] == "0.2.2"
    defaults = {p["name"]: p.get("default") for p in plan_json["parameters"]}
    assert (defaults["batch_size"], defaults["time_budget_min"], defaults["language"], defaults["max_minutes"]) == (
        8, 660, "en", 720)

    pipeline = tapis.generate_tapis_workflow({"id": response.json()["plan_id"], "plan_json": plan_json})
    ids = [task["id"] for task in pipeline["tasks"]]
    assert ids[0] == "gather-1" and len(ids) == 2
    gather = next(t for t in pipeline["tasks"] if t["id"] == "gather-1")
    spec_line = next(l for l in gather["code"].splitlines() if l.startswith("_SPEC = json.loads("))
    assert str(20 * GIB) in spec_line
    task, job = app_spec(pipeline)
    # The allocation is the run's: the app task reads it from the run's arguments.
    assert task["input"]["ALLOCATION"]["value_from"] == {"args": "allocation"}
    # Settings reach Tapis: each app argument by name, and the job's time limit, capped by the service.
    assert {a["name"]: task["input"][a["task_input"]]["value_from"]["args"] for a in job["app_args"]} == {
        "batch_size": "batch_size", "time_budget_min": "time_budget_min", "language": "language"}
    assert task["input"][job["max_minutes_input"]]["value_from"] == {"args": "max_minutes"}
    assert job["max_minutes_cap"] == settings.app_piece_max_minutes_cap
    assert job["approved_app"]["owner"] == "wmobley" and job["app_version"] == "0.2.2"
    assert '"appArgs"' in task["code"] and '"maxMinutes"' in task["code"]


def test_max_minutes_above_the_apps_own_limit_is_refused_at_submit(monkeypatch):
    spec, flow = definitions()
    row = synced_piece(spec)
    stored_flow(monkeypatch, flow, row["id"])
    approve(row, spec)
    plan_id = plan().json()["plan_id"]
    refused = client.post("/workflows/submit", headers=ALICE, json={
        "plan_id": plan_id, "args": {"max_minutes": 5000}, "dry_run": True})
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "INVALID_PARAMETERS"
    ok = client.post("/workflows/submit", headers=ALICE, json={
        "plan_id": plan_id, "args": {"max_minutes": 600}, "dry_run": True})
    assert ok.status_code == 200, ok.text


def test_a_collection_above_the_twenty_gib_limit_is_refused(monkeypatch):
    spec, flow = definitions()
    row = synced_piece(spec)
    approve(row, spec)
    flow["thread_bindings"]["collection_limits"]["recordings"]["max_bytes"] = settings.flow_collection_max_bytes_cap + 1
    stored_flow(monkeypatch, flow, row["id"])
    response = plan()
    assert response.status_code == 422 and response.json()["detail"]["code"] == "FLOW_COLLECTION_LIMIT_REFUSED"


# --- the registration script ----------------------------------------------------------------

@pytest.fixture
def no_network(monkeypatch):
    sent = []

    def refuse(request, *args, **kwargs):
        sent.append(request.full_url)
        raise AssertionError(f"a request was sent: {request.full_url}")
    monkeypatch.setattr(script.urllib.request, "urlopen", refuse)
    return sent


def test_the_default_is_a_dry_run_that_prints_both_payloads_and_sends_nothing(monkeypatch, capsys, no_network):
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py"])
    script.main()
    out = capsys.readouterr().out
    assert "DRY RUN" in out and "POST /flows body" in out and "transcribe-recordings" in out
    assert no_network == []


ENV = {"TAPIS_TOKEN": "tok"}
URLS = ["--hasura-endpoint", "https://hasura.example/v1/graphql", "--adapter-url", "https://adapter.example",
        "--catalog-api-url", "https://catalog.example", "--tapis-url", "https://tapis.example"]


def run_live(monkeypatch, *extra, env=ENV):
    for name in script.CREDENTIALS:
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py", "--live", *URLS, *extra])
    script.main()


def test_live_needs_every_credential_and_sends_nothing_without_them(monkeypatch, no_network):
    for name in ENV:
        with pytest.raises(SystemExit) as stopped:
            run_live(monkeypatch, "--yes", env={k: v for k, v in ENV.items() if k != name})
        assert name in str(stopped.value) and no_network == []


def test_dry_run_and_live_cannot_be_combined(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py", "--dry-run", "--live"])
    with pytest.raises(SystemExit):
        script.main()


@pytest.mark.parametrize("bad", ["http://hasura.example/v1/graphql", "ftp://x.example", "hasura.example"])
def test_live_refuses_a_url_that_is_not_https(monkeypatch, no_network, bad):
    urls = list(URLS)
    urls[1] = bad
    monkeypatch.setattr(sys, "argv", ["register_transcription_flow.py", "--live", *urls, "--yes"])
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    with pytest.raises(SystemExit) as stopped:
        script.main()
    assert "https" in str(stopped.value) and no_network == []


def test_localhost_may_be_plain_http():
    assert script._https("x", "http://localhost:8082/v1/graphql") == "http://localhost:8082/v1/graphql"


def test_nothing_is_sent_without_yes_and_the_targets_are_named(monkeypatch, capsys, no_network):
    with pytest.raises(SystemExit) as stopped:
        run_live(monkeypatch)
    out = capsys.readouterr().out
    assert "--yes" in str(stopped.value) and no_network == []
    assert "hasura.example" in out and "adapter.example" in out


def test_no_admin_secret_is_needed_or_sent():
    assert script.CREDENTIALS == ("TAPIS_TOKEN",)
    source = Path(script.__file__).read_text()
    assert "x-hasura-admin-secret" not in source and "sync-from-mint" not in source


class Server:
    """A fake for ``_send``: records every call, answers by route, fails where told to."""

    def __init__(self, monkeypatch, flow_exists=False, piece_exists=False, fail=None):
        self.calls, self.flow_exists, self.piece_exists, self.fail = [], flow_exists, piece_exists, fail or {}
        monkeypatch.setattr(script, "_send", self)

    def __call__(self, url, method, body, headers):
        self.calls.append((method, url, body, headers))
        step = self.step(method, url, body)
        if step in self.fail:
            raise script.SendError(self.fail[step], '{"detail": "refused"}')
        if step == "tapis":
            return {"result": {"owner": "wmobley", "containerImage": "docker://ghcr.io/x/y:sha-1"}}
        if step == "piece-lookup":
            found = {"id": "x", "owner_username": "wmobley", "version": "1.0.0"} if self.piece_exists else None
            return {"data": {"modelcatalog_etl_process_by_pk": found}}
        if step == "insert":
            return {"data": {"insert_modelcatalog_etl_process_one": {"id": "x", "owner_username": "wmobley"}}}
        if step == "approve":
            return {"approved_app_id": "whisper-transcription-folder", "approved_app_version": "0.2.2",
                    "approved_by": "root", "approved_app_digest": "sha256:" + "a" * 64}
        if step == "flow-lookup":
            if not self.flow_exists:
                raise script.SendError(404, '{"code": "FLOW_NOT_FOUND"}')
            return {}
        return {"configuration": "created"}

    @staticmethod
    def step(method, url, body=None):
        if "/v3/apps/" in url:
            return "tapis"
        if "hasura" in url:
            return "insert" if "mutation" in (body or {}).get("query", "") else "piece-lookup"
        if url.endswith("/app-approval"):
            return "approve"
        if url.endswith("/settings"):
            return "flow-lookup"
        return "flow"

    def steps(self):
        return [self.step(m, u, b) for m, u, b, _ in self.calls]


ORDER = ["tapis", "piece-lookup", "insert", "approve", "flow-lookup", "flow"]


def test_live_runs_in_order_and_approves_with_the_admins_tapis_token(monkeypatch, capsys):
    server = Server(monkeypatch)
    run_live(monkeypatch, "--yes")
    assert server.steps() == ORDER
    approve_call = server.calls[3]
    assert approve_call[3] == {"Authorization": "Bearer tok"} and approve_call[2]["tapis_app_id"] == "whisper-transcription-folder"
    # the id's slashes are encoded: a proxy merges a literal "//" and the piece is not found
    assert approve_call[1].startswith("https://adapter.example/transform-specs/https%3A%2F%2Fw3id.org%2F")
    # the piece is written with the user's own token, so the catalog records them as its owner
    assert server.calls[1][3] == server.calls[2][3] == {"Authorization": "Bearer tok"}
    inserted = server.calls[2][2]["variables"]["object"]
    assert "owner_username" not in inserted
    # the user role may not update contracts, so the insert carries no upsert clause
    assert set(inserted["contracts"]) == {"data"} and inserted["contracts"]["data"]
    assert "tok" not in capsys.readouterr().out.replace("token", "")


@pytest.mark.parametrize("failing", ["tapis", "piece-lookup", "insert", "approve"])
def test_live_stops_at_the_first_failure_and_sends_nothing_after_it(monkeypatch, capsys, failing):
    server = Server(monkeypatch, fail={failing: 500})
    with pytest.raises(SystemExit) as stopped:
        run_live(monkeypatch, "--yes")
    assert server.steps() == ORDER[:ORDER.index(failing) + 1]
    assert "refused" in str(stopped.value) and "HTTP 500" in str(stopped.value)   # the body, not headers
    assert "Bearer" not in str(stopped.value)


def test_a_piece_that_exists_is_not_inserted_again(monkeypatch, capsys):
    server = Server(monkeypatch, piece_exists=True)
    run_live(monkeypatch, "--yes")
    assert server.steps() == ["tapis", "piece-lookup", "approve", "flow-lookup", "flow"]
    assert "SKIPPED piece" in capsys.readouterr().out


def test_a_graphql_error_stops_before_the_approval(monkeypatch):
    server = Server(monkeypatch)
    original = server.__call__

    def refused_insert(url, method, body, headers):
        if "mutation" in (body or {}).get("query", ""):
            server.calls.append((method, url, body, headers))
            return {"errors": [{"message": "permission denied"}]}
        return original(url, method, body, headers)
    monkeypatch.setattr(script, "_send", refused_insert)
    with pytest.raises(SystemExit) as stopped:
        run_live(monkeypatch, "--yes")
    assert "permission denied" in str(stopped.value)
    assert "approve" not in server.steps()


def test_a_flow_failure_after_the_approval_says_what_was_done(monkeypatch):
    server = Server(monkeypatch, fail={"flow": 422})
    with pytest.raises(SystemExit) as stopped:
        run_live(monkeypatch, "--yes")
    assert server.steps() == ORDER
    assert "registered and approved, but the flow is not" in str(stopped.value) and "Re-running is safe" in str(stopped.value)


def test_the_catalogs_422_flow_not_found_counts_as_absent(monkeypatch):
    server = Server(monkeypatch)
    original = server.__call__

    def lookup_422(url, method, body, headers):
        if url.endswith("/settings"):
            server.calls.append((method, url, body, headers))
            raise script.SendError(422, '{"code":"FLOW_NOT_FOUND","message":"no such flow"}')
        return original(url, method, body, headers)
    monkeypatch.setattr(script, "_send", lookup_422)
    run_live(monkeypatch, "--yes")
    assert server.steps() == ORDER


def test_another_422_from_the_flow_lookup_stops(monkeypatch):
    server = Server(monkeypatch, fail={"flow-lookup": 422})
    with pytest.raises(SystemExit):
        run_live(monkeypatch, "--yes")
    assert server.steps() == ORDER[:-1]   # stopped at the lookup; nothing posted


def test_a_rerun_skips_a_flow_that_exists_and_posts_nothing_new(monkeypatch, capsys):
    server = Server(monkeypatch, flow_exists=True)
    run_live(monkeypatch, "--yes")
    assert server.steps() == ORDER[:-1]
    assert "already registered" in capsys.readouterr().out
    assert all(method != "POST" or "/flows" not in url for method, url, *_ in server.calls)
