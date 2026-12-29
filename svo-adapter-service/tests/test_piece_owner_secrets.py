"""A piece owner's credential for a private repository (scope ``piece_owner``): the
``source: owner`` declaration, the owner's routes, the plan and submit binding, the
step fetch, rotation and deletion, and that no value reaches anything stored or answered
(demo mode, Tapis and GitHub stubbed).

Design: docs/design/2026-12-08-owner-credentials-for-flow-pieces.md."""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config
sys.path.insert(0, str(Path(__file__).resolve().parent))

import pytest  # noqa: E402
from cryptography.fernet import Fernet  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import main as main_module  # noqa: E402
from app import piece_authoring, piece_secrets, step_secrets  # noqa: E402
from app import secrets as secrets_store  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.store import STORE  # noqa: E402
from app.stored_source import approval_sha256  # noqa: E402
from test_step_secrets import (  # noqa: E402,F401  (captured is a fixture)
    ADAPTER, ALICE, BOB, KEY, USERS, captured, credential_for, data_object, fetch, piece, plan, step,
    stored_flow, stored_plan_text, submit,
)

client = TestClient(app)
REPO = "acme/private-lib"
TOKEN = "github_pat_SENTINELtoken0123456789abcdef"
CODE = ('ARCHIVE = "https://api.github.com/repos/Acme/Private-Lib/tarball/0123abc"\n'
        'def run(inputs):\n    return "ok"\n')
OWNER_DECL = [{"name": "github_read", "label": "GitHub read token",
               "env": {"SSM_GITHUB_TOKEN": "token"}, "source": "owner"}]


@pytest.fixture(autouse=True)
def _configured(monkeypatch):
    monkeypatch.setattr(settings, "secrets_encryption_keys", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "step_secret_key", KEY)
    monkeypatch.setattr(settings, "public_base_url", ADAPTER)
    monkeypatch.setattr(settings, "stored_source_enabled", True)
    monkeypatch.setattr("app.main.tapis.userinfo_username", lambda token: USERS.get(token))
    client.post("/admin/reset")
    main_module._CALLER_CACHE.clear()
    main_module._SECRET_CHANGE_RATE.clear()
    main_module._CREDENTIALS_RATE.clear()
    main_module._STEP_FETCH_RATE.clear()
    yield
    secrets_store.ValueScrubber.clear()


@pytest.fixture
def github(monkeypatch):
    """GitHub stubbed: the probe answers for the repository and records what it was asked."""
    seen = {"probes": [], "expires_at": None}

    def probe(repository, token):
        seen["probes"].append((repository, token))
        return {"expires_at": seen["expires_at"]}
    monkeypatch.setattr(piece_authoring, "probe_repository", probe)
    return seen


def put_owner(headers=BOB, repo=REPO, name="github_read", token=TOKEN, **over):
    body = {"fields": {"token": token}, "read_only_confirmed": True, "acknowledged": True, **over}
    return client.put(f"/piece-secrets/{repo}/{name}", headers=headers, json=body)


def owner_flow(monkeypatch, *, code=CODE, secrets=None, **over):
    piece_id = piece("lib", secrets=secrets or OWNER_DECL, sends=None, code=code, owner="bob", **over)
    stored_flow(monkeypatch, [step(1, piece_id)])
    return piece_id


def no_token(*texts):
    for text in texts:
        assert TOKEN not in text


# --- declaration -------------------------------------------------------------------
def test_an_absent_source_normalises_as_it_always_did_and_owner_is_kept():
    base = {"name": "a", "env": {"X_KEY": "f"}}
    assert step_secrets.parse_secrets([base]) == [{"name": "a", "label": "a", "env": {"X_KEY": "f"}}]
    # The default spelled out is not carried into the declaration.
    assert step_secrets.parse_secrets([{**base, "source": "runner"}]) == step_secrets.parse_secrets([base])
    assert step_secrets.parse_secrets([{**base, "source": "owner"}]) == [
        {"name": "a", "label": "a", "env": {"X_KEY": "f"}, "source": "owner"}]


@pytest.mark.parametrize("source", ["admin", "", None, 1, ["owner"]])
def test_a_bad_source_is_refused(source):
    with pytest.raises(step_secrets.StepSecretError) as raised:
        step_secrets.parse_secrets([{"name": "a", "env": {"X_KEY": "f"}, "source": source}])
    assert raised.value.status == 422 and raised.value.detail["code"] == "SECRET_DECLARATION_INVALID"


def test_approval_hashes_of_existing_pieces_are_unchanged():
    # Computed with the code before this feature existed (an absent key adds nothing).
    def spec(**extra):
        return {"id": "s1", "env_from_args": {"TAPIS_TOKEN": "tapis_token"},
                "parameters_schema_json": {"type": "object", "metadata": {"runtime": {
                    "source": {"language": "python", "code": "def run(inputs):\n    return 1\n"},
                    "entrypoint": "run", **extra}}}}
    declared = [{"name": "model_server", "label": "Model server", "env": {"MODEL_API_KEY": "api_key"}}]
    assert approval_sha256(spec()) == "61bcb180f6f5ad0873f1e15761eb1c148d580dd28757410256735586daf570fb"
    assert approval_sha256(spec(secrets=declared, sends_data_to=[{"service": "S", "what": "W"}])) == (
        "dfa00d7235c1fc3ff4fae7cca4e4c8aa59cd7a7a3b584e022ba118d90bcf7f7c")
    # Naming the owner source is a change an approval does not survive.
    assert approval_sha256(spec(secrets=[{**declared[0], "source": "owner"}])) != approval_sha256(spec(secrets=declared))


def test_one_name_may_not_be_both_a_runners_and_an_owners_credential():
    owner = {"step": 1, "secrets": [{"name": "x", "env": {"A_KEY": "f"}, "source": "owner"}]}
    runner = {"step": 2, "secrets": [{"name": "x", "env": {"B_KEY": "f"}}]}
    with pytest.raises(step_secrets.StepSecretError) as raised:
        step_secrets.needs([owner, runner])
    assert raised.value.status == 422 and raised.value.detail["code"] == "SECRET_NAME_BOTH_SOURCES"
    assert step_secrets.needs([owner]) == {}  # an owner's credential is not the runner's to store
    assert list(step_secrets.owner_needs([{**owner, "transform_spec_id": "p"}])) == ["p:x"]


def test_a_plan_with_one_name_under_both_sources_is_refused(monkeypatch):
    owner_piece = piece("lib", secrets=OWNER_DECL, sends=None, code=CODE, owner="bob")
    runner_piece = piece("other", secrets=[{"name": "github_read", "env": {"OTHER_KEY": "api_key"}}], sends=None,
                         owner="bob", inputs=("clean",), outputs=("report",))
    stored_flow(monkeypatch, [step(1, owner_piece),
                              step(2, runner_piece, wires=[{"to": {"input": 1}, "from": {"step": 1, "output": 1}}])])
    refused = plan()
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "SECRET_NAME_BOTH_SOURCES"


# --- the owner's routes -------------------------------------------------------------
def test_the_owner_stores_a_credential_and_is_told_names_and_dates_only(github):
    github["expires_at"] = (datetime.now(timezone.utc) + timedelta(days=60)).strftime("%Y-%m-%dT%H:%M:%SZ")
    saved = put_owner()
    assert saved.status_code == 200, saved.text
    assert saved.headers["cache-control"] == "no-store"
    body = saved.json()
    assert body["repository"] == REPO and body["name"] == "github_read" and body["version"] == 1
    assert body["fields"] == ["token"] and body["expires_at"] == github["expires_at"]
    assert body["expiry_warning"] is None and body["active_runs"] == 0
    assert github["probes"] == [(REPO, TOKEN)]
    row = next(iter(STORE.secret.values()))
    assert row["scope"] == "piece_owner" and row["configuration_id"] == REPO and row["repository"] == REPO
    assert row["owner_username"] == "bob"
    no_token(saved.text, json.dumps(STORE.secret_event))
    listed = client.get("/piece-secrets", headers=BOB)
    assert [r["name"] for r in listed.json()] == ["github_read"]
    assert client.get("/piece-secrets", headers=ALICE).json() == []  # nobody else's
    no_token(listed.text)


def test_the_repository_is_normalised_so_one_repository_has_one_credential(github):
    assert put_owner(repo="Acme/Private-Lib").status_code == 200
    assert put_owner(repo="acme/private-lib").json()["version"] == 2
    assert len(STORE.secret) == 1


@pytest.mark.parametrize("over,code", [
    ({"read_only_confirmed": False}, "PIECE_OWNER_CONFIRMATION_REQUIRED"),
    ({"acknowledged": False}, "PIECE_OWNER_ACKNOWLEDGEMENT_REQUIRED"),
    ({"fields": {"other": TOKEN}}, "PIECE_OWNER_TOKEN_INVALID"),
    ({"fields": {"token": "short"}}, "PIECE_OWNER_TOKEN_INVALID"),
    ({"fields": {"token": TOKEN + "\\nX-Evil: 1"}}, "PIECE_OWNER_TOKEN_INVALID"),
])
def test_the_owner_must_confirm_read_only_and_acknowledge_on_first_store(github, over, code):
    refused = put_owner(**over)
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == code
    assert not STORE.secret and github["probes"] == []
    no_token(refused.text)


def test_the_acknowledgement_is_asked_once_on_first_store_only(github):
    assert put_owner().status_code == 200
    assert put_owner(acknowledged=False).status_code == 200  # a replacement
    assert put_owner(acknowledged=False, read_only_confirmed=False).status_code == 422  # Q5 every time


def test_a_token_github_does_not_accept_is_not_stored(monkeypatch):
    def reject(repository, token):
        raise piece_authoring.PieceError(422, "PIECE_OWNER_TOKEN_REJECTED", "GitHub did not accept the token")
    monkeypatch.setattr(piece_authoring, "probe_repository", reject)
    refused = put_owner()
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "PIECE_OWNER_TOKEN_REJECTED"
    assert not STORE.secret
    no_token(refused.text)


@pytest.mark.parametrize("prefix", ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"])
def test_a_classic_github_token_is_refused_before_github_is_asked(github, prefix):
    refused = put_owner(token=prefix + "SENTINELtoken0123456789abcdef")
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "PIECE_OWNER_TOKEN_CLASSIC"
    assert not STORE.secret and github["probes"] == []
    assert "SENTINEL" not in refused.text


class _Response:
    def __init__(self, headers):
        self._headers = {k.lower(): v for k, v in headers.items()}

    def getheader(self, name, default=None):
        return self._headers.get(name.lower(), default)


@pytest.mark.parametrize("headers,code", [
    ({"X-OAuth-Scopes": "repo"}, "PIECE_OWNER_TOKEN_CLASSIC"),
    ({"X-OAuth-Scopes": ""}, "PIECE_OWNER_TOKEN_CLASSIC"),   # present and empty is still a classic token
    ({}, None),
])
def test_the_probe_refuses_a_token_github_describes_with_scopes(monkeypatch, headers, code):
    monkeypatch.setattr(piece_authoring, "_get", lambda *a, **k: (200, _Response(headers), b"{}"))
    if code is None:
        assert piece_authoring.probe_repository(REPO, TOKEN) == {"expires_at": None}
        return
    with pytest.raises(piece_authoring.PieceError) as raised:
        piece_authoring.probe_repository(REPO, TOKEN)
    assert raised.value.status == 422 and raised.value.detail["code"] == code


def test_a_signed_out_caller_and_a_bad_name_or_repository_are_refused(github):
    assert client.put(f"/piece-secrets/{REPO}/github_read", json={"fields": {"token": TOKEN}}).status_code == 401
    assert put_owner(name="Bad Name").status_code == 422
    assert put_owner(repo="-bad/lib").status_code == 422
    assert not STORE.secret and github["probes"] == []


def test_the_validation_error_does_not_echo_the_token():
    refused = client.put(f"/piece-secrets/{REPO}/github_read", headers=BOB,
                         json={"fields": {"token": TOKEN}, "read_only_confirmed": "maybe-" + TOKEN})
    assert refused.status_code == 422
    no_token(refused.text)


def test_expiry_warning_at_fourteen_days_and_on_the_day(github):
    now = datetime.now(timezone.utc)
    for days, expected in ((60, None), (13, "expires_soon"), (0, "expires_today"), (-2, "expired")):
        github["expires_at"] = (now + timedelta(days=days, minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        shown = put_owner().json()
        assert shown["expiry_warning"] == expected, (days, shown)
    assert piece_secrets.warning_of(14) == "expires_soon" and piece_secrets.warning_of(15) is None
    assert piece_secrets.warning_of(None) is None


def test_usage_is_counts_times_and_run_ids_and_names_no_runner(monkeypatch, captured, github):
    owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    run_id = submit(plan_id).json()["run_id"]
    credential = captured["submits"][0]["args"]["step_secret_token_1"]["value"]
    assert fetch(run_id, credential).status_code == 200
    usage = client.get(f"/piece-secrets/{REPO}/github_read", headers=BOB)
    assert usage.status_code == 200
    body = usage.json()
    assert body["active_runs"] == 1 and body["issued_count"] == 1
    assert body["issued"][0]["run_id"] == run_id and body["issued"][0]["version"] == 1
    assert "alice" not in usage.text
    no_token(usage.text)
    assert client.get(f"/piece-secrets/{REPO}/github_read", headers=ALICE).status_code == 404


# --- delete and rotation ------------------------------------------------------------
@pytest.fixture
def running(monkeypatch, captured, github):
    owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    response = submit(plan_id)
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    return {"run": run_id, "plan": plan_id,
            "credential": captured["submits"][0]["args"]["step_secret_token_1"]["value"]}


def test_delete_is_refused_while_anyones_run_is_bound_and_says_how_many(running):
    refused = client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB)
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "PIECE_OWNER_CREDENTIAL_IN_USE"
    assert refused.json()["detail"]["active_runs"] == 1
    assert "alice" not in refused.text and STORE.secret
    STORE.run[running["run"]]["status"] = "completed"
    done = client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB)
    assert done.status_code == 200 and not STORE.secret
    assert client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB).status_code == 404


def test_only_the_owner_can_delete_their_credential(running):
    assert client.delete(f"/piece-secrets/{REPO}/github_read", headers=ALICE).status_code == 404
    assert STORE.secret


def test_replacing_is_never_blocked_by_a_run_and_the_run_keeps_the_bound_version(running):
    first = next(iter(STORE.secret.values()))["id"]
    rotated = put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    assert rotated.status_code == 200 and rotated.json()["version"] == 2
    assert rotated.json()["active_runs"] == 1
    assert list(STORE.secret_version) == [(first, 1)]  # kept for the run that bound it
    served = fetch(running["run"], running["credential"])
    assert served.status_code == 200, served.text
    assert served.json() == {"inputs": {"SSM_GITHUB_TOKEN": TOKEN}}  # version 1, not the new one
    issued = [e for e in STORE.secret_event if e["event"] == "issued"]
    assert issued[0]["secret_version"] == 1 and issued[0]["scope"] == "piece_owner"
    # A plan made now binds the new version.
    assert plan().json()["plan_json"]["secret_bindings"][f"{next(iter(STORE.transform_spec))}:github_read"][
        "version"] == 2


def test_the_old_version_is_purged_only_after_its_last_bound_run_ends(running):
    first = next(iter(STORE.secret.values()))["id"]
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    import asyncio
    from app.hasura import get_client
    assert asyncio.run(secrets_store.purge_superseded(get_client(None))) == 0
    assert (first, 1) in STORE.secret_version
    STORE.run[running["run"]]["status"] = "completed"
    assert asyncio.run(secrets_store.purge_superseded(get_client(None))) == 1
    assert not STORE.secret_version


def test_a_submit_whose_bound_version_is_gone_when_its_run_row_is_written_never_reaches_tapis(
        monkeypatch, captured, github):
    # The owner deletes the credential after the submit bound it and before the run row
    # existed to keep it: the run fails before Tapis gets it, never at the step's fetch.
    from app.hasura import get_client
    owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    resolve = piece_secrets.resolve

    async def resolve_then_owner_deletes(*args, **kwargs):
        bound = await resolve(*args, **kwargs)
        assert await secrets_store.FernetSecretStore(get_client(None)).delete_unbound(
            next(iter(STORE.secret.values())), actor="bob")
        return bound
    monkeypatch.setattr(piece_secrets, "resolve", resolve_then_owner_deletes)
    refused = submit(plan_id)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"]["code"] == "PIECE_OWNER_CREDENTIAL_CHANGED" and refused.json()["detail"]["step"] == 1
    assert captured["submits"] == []
    [run] = STORE.run.values()
    assert run["status"] == "failed" and "plan again" in run["error_message"]


def test_a_replacement_with_no_run_bound_purges_the_old_version_at_once(github):
    put_owner()
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    assert not STORE.secret_version


def test_deleting_removes_the_retained_versions_too(github):
    put_owner()
    row = next(iter(STORE.secret.values()))
    STORE.secret_version[(row["id"], 0)] = {"secret_id": row["id"], "version": 0, "ciphertext": "x"}
    assert client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB).status_code == 200
    assert not STORE.secret_version


def test_the_poller_sweep_purges(running):
    import asyncio
    from app import poller
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    STORE.run[running["run"]]["status"] = "completed"
    assert asyncio.run(poller.sweep_superseded_secrets()) == 1


def _owners_own_run(status="running"):
    STORE.run["bobs-run"] = {"id": "bobs-run", "status": status, "submitted_by": "bob",
                             "tapis_workflow_id": None, "tapis_run_id": None}


def test_the_owner_cannot_replace_or_delete_while_they_have_a_run_of_their_own(github):
    put_owner()
    _owners_own_run()
    for refused in (put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00")),
                    client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB)):
        assert refused.status_code == 409 and refused.json()["detail"]["code"] == "SECRET_LOCKED_BY_RUN"
    assert next(iter(STORE.secret.values()))["version"] == 1
    STORE.run["bobs-run"]["status"] = "completed"
    assert put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00")).status_code == 200


def test_the_owners_own_run_is_reconciled_first_so_a_finished_one_does_not_block(github, monkeypatch):
    from app import poller
    put_owner()
    _owners_own_run()

    async def finished(h, runs, token):
        for run in runs:
            STORE.run[run["id"]]["status"] = "completed"
        return []
    monkeypatch.setattr(poller, "reconcile_open_runs", finished)
    assert put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00")).status_code == 200


def test_other_peoples_runs_never_block_a_replacement(running):
    # running: alice's run is bound to bob's credential.
    assert put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00")).status_code == 200


def test_delete_reconciles_the_runs_bound_to_it_before_counting(running, monkeypatch):
    from app import poller
    seen = []

    async def finished(h, runs, token):
        seen.append([run["id"] for run in runs])
        for run in runs:
            STORE.run[run["id"]]["status"] = "completed"
        return []
    monkeypatch.setattr(poller, "reconcile_open_runs", finished)
    done = client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB)
    assert done.status_code == 200 and seen == [[running["run"]]] and not STORE.secret


def test_revoke_deletes_the_credential_and_its_versions_even_while_runs_are_bound(running):
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    assert STORE.secret_version  # version 1 is kept for the bound run
    refused = client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB)
    assert refused.status_code == 409 and "revoke" in refused.json()["detail"]["message"]
    assert client.delete(f"/piece-secrets/{REPO}/github_read?revoke=true", headers=ALICE).status_code == 404
    revoked = client.delete(f"/piece-secrets/{REPO}/github_read?revoke=true", headers=BOB)
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["revoked"] is True and revoked.json()["runs_cut_off"] == 1
    assert not STORE.secret and not STORE.secret_version
    assert [e["event"] for e in STORE.secret_event if e.get("scope") == "piece_owner"][-1] == "revoked"
    gone = fetch(running["run"], running["credential"])
    assert gone.status_code != 200 and "SECRET_REMOVED" in gone.text
    no_token(revoked.text, gone.text)


# --- plan ---------------------------------------------------------------------------
def test_a_plan_tells_the_runner_the_owner_provides_it_and_names_no_secret(monkeypatch, github):
    spec_id = owner_flow(monkeypatch)
    put_owner()
    response = plan()
    assert response.status_code == 200, response.text
    plan_json = response.json()["plan_json"]
    assert plan_json["owner_credentials"] == [{"piece": "lib", "steps": [1], "provided": True}]
    assert plan_json["owner_credentials_ready"] is True
    assert plan_json["secrets"] == [] and plan_json["secrets_ready"] is True
    row = next(iter(STORE.secret.values()))
    assert plan_json["secret_bindings"] == {f"{spec_id}:github_read": {
        "scope": "piece_owner", "id": row["id"], "version": 1, "owner": "bob", "spec_id": spec_id,
        "repository": REPO, "approval_sha256": approval_sha256(STORE.transform_spec[spec_id])}}
    for text in (response.text, stored_plan_text()):
        no_token(text)
        assert "github_read" not in json.dumps(plan_json["owner_credentials"])


def test_a_plan_without_the_owners_credential_is_planned_not_ready(monkeypatch):
    owner_flow(monkeypatch)
    plan_json = plan().json()["plan_json"]
    assert plan_json["owner_credentials"][0]["provided"] is False
    assert plan_json["owner_credentials_ready"] is False
    assert "secret_bindings" not in plan_json


def test_a_runners_own_credential_of_the_same_name_is_never_used(monkeypatch, github):
    owner_flow(monkeypatch)
    stored = client.put("/secrets/github_read", headers=ALICE, json={"fields": {"token": TOKEN}})
    assert stored.status_code == 200
    assert plan().json()["plan_json"]["owner_credentials_ready"] is False


def test_the_credential_of_another_owner_or_repository_is_not_this_pieces(monkeypatch, github):
    owner_flow(monkeypatch)
    put_owner(headers=ALICE)  # the runner stores one for the same repository: not the piece owner's
    put_owner(repo="acme/other-lib")  # the owner's, for another repository
    assert plan().json()["plan_json"]["owner_credentials_ready"] is False


def test_a_credential_missing_a_needed_field_is_not_provided(monkeypatch, github):
    owner_flow(monkeypatch, secrets=[{**OWNER_DECL[0], "env": {"SSM_GITHUB_TOKEN": "token", "OTHER_KEY": "extra"}}])
    put_owner()
    assert plan().json()["plan_json"]["owner_credentials_ready"] is False


def test_an_unapproved_piece_is_not_provided(monkeypatch, github):
    owner_flow(monkeypatch, approved=False)
    put_owner()
    response = plan(allow_unapproved_piece_ids=[next(iter(STORE.transform_spec))])
    assert response.status_code == 200, response.text
    assert response.json()["plan_json"]["owner_credentials_ready"] is False


# --- submit -------------------------------------------------------------------------
def test_submit_binds_the_owners_row_and_records_who_it_belongs_to(running):
    row = next(iter(STORE.secret.values()))
    spec_id = next(iter(STORE.transform_spec))
    item = STORE.run[running["run"]]["bound_secrets"]["steps"][0]["secrets"][0]
    assert item == {"id": row["id"], "version": 1, "name": "github_read", "env": {"SSM_GITHUB_TOKEN": "token"},
                    "scope": "piece_owner", "owner": "bob", "spec_id": spec_id, "repository": REPO,
                    "approval_sha256": approval_sha256(STORE.transform_spec[spec_id])}
    bound = [e for e in STORE.secret_event if e["event"] == "bound"]
    assert bound[0]["scope"] == "piece_owner" and bound[0]["owner_username"] == "bob"
    assert bound[0]["configuration_id"] == REPO and bound[0]["run_id"] == running["run"]
    stored = json.dumps([STORE.run, STORE.plan, STORE.provenance, STORE.secret_event])
    no_token(stored)


def test_submit_refuses_when_the_owner_has_not_provided_it(monkeypatch, captured):
    owner_flow(monkeypatch)
    planned = plan()
    refused = submit(planned.json()["plan_id"])
    assert refused.status_code == 422
    assert refused.json()["detail"]["code"] == "PIECE_OWNER_CREDENTIAL_MISSING"
    assert "owner" in refused.json()["detail"]["message"]
    assert not STORE.run and not captured["submits"]


def test_submit_refuses_an_expired_credential(monkeypatch, captured, github):
    github["expires_at"] = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    next(iter(STORE.secret.values()))["expires_at"] = (
        datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    refused = submit(plan_id)
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "PIECE_OWNER_CREDENTIAL_EXPIRED"
    assert not captured["submits"]


def test_submit_refuses_when_the_piece_names_another_repository_than_the_credential(monkeypatch, captured, github):
    owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    row = next(iter(STORE.secret.values()))
    row.update(repository="acme/else", configuration_id="acme/else")
    refused = submit(plan_id)
    assert refused.status_code == 422
    assert refused.json()["detail"]["code"] in ("PIECE_OWNER_CREDENTIAL_MISSING", "PIECE_OWNER_REPOSITORY_MISMATCH")
    assert not captured["submits"]


def test_a_piece_whose_source_names_no_single_repository_gets_no_credential(monkeypatch, captured, github):
    owner_flow(monkeypatch, code="def run(inputs):\n    return 1\n")
    put_owner()
    refused = submit(plan().json()["plan_id"])
    assert refused.status_code == 422 and refused.json()["detail"]["code"] == "PIECE_OWNER_REPOSITORY_MISMATCH"
    owner_flow(monkeypatch, code=CODE + 'OTHER = "https://github.com/acme/second/archive/x.tar.gz"\n')
    assert submit(plan().json()["plan_id"]).json()["detail"]["code"] == "PIECE_OWNER_REPOSITORY_MISMATCH"


def test_submit_refuses_when_the_credential_was_replaced_since_the_plan(monkeypatch, captured, github):
    owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    refused = submit(plan_id)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "PIECE_OWNER_CREDENTIAL_CHANGED"
    assert not captured["submits"]


def test_submit_refuses_when_the_piece_changed_after_the_plan(monkeypatch, captured, github):
    spec_id = owner_flow(monkeypatch)
    put_owner()
    plan_id = plan().json()["plan_id"]
    row = STORE.transform_spec[spec_id]
    row["parameters_schema_json"]["tapis"]["secrets"] = [
        {**OWNER_DECL[0], "label": "A different label"}]
    row["approved_source_sha256"] = approval_sha256(row)  # approved again, as changed
    refused = submit(plan_id)
    assert refused.status_code in (409, 422) and not captured["submits"]
    assert refused.json()["detail"]["code"] in ("STEP_SECRET_DECLARATION_CHANGED", "PIECE_OWNER_CREDENTIAL_CHANGED")


# --- the fetch ------------------------------------------------------------------------
def test_the_step_gets_the_owners_value_the_way_a_runners_arrives(running):
    served = fetch(running["run"], running["credential"])
    assert served.status_code == 200, served.text
    assert served.headers["cache-control"] == "no-store"
    assert served.json() == {"inputs": {"SSM_GITHUB_TOKEN": TOKEN}}
    assert STORE.run[running["run"]]["bound_secrets"]["steps"][0]["issued"] is True
    events = json.dumps([STORE.secret_event, STORE.provenance, STORE.run])
    no_token(events)
    # Once: the credential is spent.
    assert fetch(running["run"], running["credential"]).status_code == 409


def test_the_runners_token_is_still_needed_not_the_owners(running):
    assert fetch(running["run"], running["credential"], headers=BOB).status_code == 403
    assert fetch(running["run"], running["credential"], headers=None).status_code in (401, 403)


@pytest.mark.parametrize("change", ["unapproved", "other_owner", "new_source", "other_repository", "denied"])
def test_a_piece_that_changed_since_the_plan_gets_no_credential(running, change):
    spec_id = next(iter(STORE.transform_spec))
    row = STORE.transform_spec[spec_id]
    source = row["parameters_schema_json"]["metadata"]["source"]
    if change == "unapproved":
        row["approved_source_sha256"] = None
    elif change == "other_owner":
        row["owner_username"] = "carol"
    elif change == "new_source":
        source["code"] = CODE + "# changed\n"
        row["approved_source_sha256"] = approval_sha256(row)  # approved again, as changed
    elif change == "other_repository":
        source["code"] = CODE.replace("Acme/Private-Lib", "acme/second")
        row["approved_source_sha256"] = approval_sha256(row)
    else:
        row["visibility"] = "private"  # another user's private piece
    served = fetch(running["run"], running["credential"])
    assert served.status_code in (403, 409), served.text
    assert served.json()["detail"]["code"] in (
        "PIECE_OWNER_APPROVAL_CHANGED", "PIECE_OWNER_CREDENTIAL_CHANGED", "PIECE_OWNER_REPOSITORY_MISMATCH",
        "SECRET_PIECE_NOT_TRUSTED", "STORED_SOURCE_NOT_PERMITTED"), served.text
    no_token(served.text)
    assert [e for e in STORE.secret_event if e["event"] == "issued"] == []


def test_a_row_that_moved_to_another_owner_gets_nothing(running):
    next(iter(STORE.secret.values()))["owner_username"] = "carol"
    served = fetch(running["run"], running["credential"])
    # Sealed to its owner: it does not even open, so it fails closed.
    assert served.status_code in (403, 409, 503) and "SSM_GITHUB_TOKEN" not in served.text
    no_token(served.text)


def test_a_deleted_credential_gets_nothing(running):
    STORE.secret.clear()
    served = fetch(running["run"], running["credential"])
    assert served.status_code == 409 and served.json()["detail"]["code"] == "SECRET_REMOVED"


def test_a_purged_old_version_gets_nothing_rather_than_the_new_value(running):
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    STORE.secret_version.clear()
    served = fetch(running["run"], running["credential"])
    assert served.status_code == 409 and served.json()["detail"]["code"] == "SECRET_REMOVED"
    no_token(served.text)
    assert "ROTATED00" not in served.text


def test_a_retained_version_is_bound_to_its_row_and_version(running):
    first = next(iter(STORE.secret.values()))["id"]
    put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00"))
    # The old ciphertext copied onto version 2 would not open: the binding includes the version.
    STORE.secret_version[(first, 2)] = {**STORE.secret_version[(first, 1)], "version": 2}
    row = next(iter(STORE.secret.values()))
    with pytest.raises(secrets_store.SecretError):
        secrets_store.open_({**row, "version": 2}, STORE.secret_version[(first, 1)]["ciphertext"])


# --- registration from a private repository ----------------------------------------------
def _registration_body(**over):
    return {"label": "lib", "repository": "Acme/Private-Lib", "commit": "a" * 40, "path": "lib.py",
            "entrypoint": "run", "secrets": OWNER_DECL,
            "inputs": [{"standard_variable_uri": "https://example.org/corpus"}],
            "outputs": [{"standard_variable_uri": "https://example.org/clean"}], **over}


def test_registration_reads_a_private_repository_with_the_owners_credential_only_after_a_public_miss(
        monkeypatch, github):
    put_owner()
    calls = []

    def fake(repository, commit, path, token=None):
        calls.append(token)
        if token is None:
            raise piece_authoring.PieceError(404, "PIECE_SOURCE_NOT_FOUND", "not found")
        return {"repository": repository.lower(), "commit": commit, "path": path, "url": "u",
                "code": CODE, "sha256": "0" * 64, "bytes": len(CODE), "fetched_at": "t",
                "verified_on_branch": "main"}
    monkeypatch.setattr(piece_authoring, "fetch_verified_source", fake)
    import asyncio

    class Body:
        repository, secrets = "Acme/Private-Lib", OWNER_DECL
    assert asyncio.run(main_module._owner_registration_token(Body, "bob")) == TOKEN
    assert asyncio.run(main_module._owner_registration_token(Body, "alice")) is None  # not alice's
    Body.secrets = None
    assert asyncio.run(main_module._owner_registration_token(Body, "bob")) is None  # declares none


def test_registration_credential_for_another_repository_is_not_used(github):
    put_owner(repo="acme/other-lib")
    import asyncio

    class Body:
        repository, secrets = "Acme/Private-Lib", OWNER_DECL
    assert asyncio.run(main_module._owner_registration_token(Body, "bob")) is None


def test_a_credentialed_registration_sends_the_catalog_the_callers_tapis_token_and_github_only_the_github_token(
        monkeypatch, github):
    """The route end to end, GitHub's transport and the catalog stubbed at their outermost points.
    The repository credential reaches the GitHub API host and nothing else; the catalog is
    asked as the caller."""
    from test_piece_routes import Catalog, V
    put_owner()
    github["probes"].clear()
    catalog = Catalog()
    catalog.variables = {V + "in", V + "out"}
    monkeypatch.setattr(main_module, "_caller_catalog", catalog.client)
    monkeypatch.setattr(piece_authoring, "registration_limiter", piece_authoring.RateLimiter(30, 3600.0))
    outbound = []

    def github_transport(host, target, *, limit, headers=None, too_large=""):
        outbound.append((host, target, dict(headers or {})))
        authorised = "Authorization" in (headers or {})
        if host == piece_authoring.GITHUB_RAW_HOST:
            return 404, _Response({}), b""          # a private repository reads as not found
        if "/contents/" in target:
            return (200, _Response({}), CODE.encode()) if authorised else (404, _Response({}), b"")
        if "/compare/" in target:
            return 200, _Response({}), json.dumps({"status": "identical"}).encode()
        return 200, _Response({}), json.dumps({"default_branch": "main"}).encode()
    monkeypatch.setattr(piece_authoring, "_get", github_transport)

    response = client.post("/pieces/from-repository", headers=BOB, json={
        "label": "lib", "repository": "Acme/Private-Lib", "commit": "a" * 40, "path": "lib.py",
        "entrypoint": "run", "secrets": OWNER_DECL, "dry_run": False,
        "inputs": [{"standard_variable_uri": V + "in"}], "outputs": [{"standard_variable_uri": V + "out"}]})
    assert response.status_code == 200, response.text
    assert catalog.processes, "the piece was written to the catalog"
    assert catalog.calls and {token for token, _ in catalog.calls} == {"tok-bob"}
    carried = [(host, headers) for host, _target, headers in outbound if TOKEN in json.dumps(headers)]
    assert carried and {host for host, _ in carried} == {piece_authoring.GITHUB_API_HOST}
    assert all(TOKEN not in json.dumps(headers) for host, _t, headers in outbound
               if host != piece_authoring.GITHUB_API_HOST)
    assert "tok-bob" not in json.dumps([headers for _h, _t, headers in outbound])
    assert TOKEN not in json.dumps([catalog.sent, catalog.calls]) and TOKEN not in response.text


# --- approval page -----------------------------------------------------------------------
def test_the_approval_page_shows_the_source_and_whether_the_owner_provided_it(monkeypatch, github):
    spec_id = owner_flow(monkeypatch)
    assert any(d.get("source") == "owner" for d in step_secrets.declared_secrets(STORE.transform_spec[spec_id]))
    import asyncio
    store = secrets_store.FernetSecretStore(main_module.get_client(None))
    spec = STORE.transform_spec[spec_id]
    before = asyncio.run(piece_secrets.credential_status(store, spec))
    assert before == [{"name": "github_read", "label": "GitHub read token", "repository": REPO, "provided": False}]
    put_owner()
    after = asyncio.run(piece_secrets.credential_status(store, spec))
    assert after[0]["provided"] is True and after[0]["version"] == 1
    no_token(json.dumps(after))


# --- the sentinel gate -----------------------------------------------------------------------
def test_the_token_is_in_no_log_answer_plan_run_event_or_provenance(monkeypatch, captured, github, caplog):
    import logging
    caplog.set_level(logging.DEBUG)
    owner_flow(monkeypatch)
    answers = [put_owner().text, client.get("/piece-secrets", headers=BOB).text,
               put_owner(read_only_confirmed=False).text,
               put_owner(fields={"token": TOKEN + " "}).text]
    planned = plan()
    answers.append(planned.text)
    run_id = submit(planned.json()["plan_id"]).json()["run_id"]
    credential = captured["submits"][0]["args"]["step_secret_token_1"]["value"]
    answers += [fetch(run_id, "forged").text, fetch(run_id, credential, headers=BOB).text]
    served = fetch(run_id, credential)
    assert served.json()["inputs"]["SSM_GITHUB_TOKEN"] == TOKEN  # the one place it is allowed
    answers += [fetch(run_id, credential).text,  # already issued
                client.get(f"/piece-secrets/{REPO}/github_read", headers=BOB).text,
                client.delete(f"/piece-secrets/{REPO}/github_read", headers=BOB).text]
    secrets_store.ValueScrubber.clear()
    stored = json.dumps([STORE.run, STORE.plan, STORE.provenance, STORE.secret_event, STORE.transform_spec,
                         captured["submits"]], default=str)
    no_token(*answers, stored, caplog.text)
