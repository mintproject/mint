"""Replay of the TLC bug paths in ../model/PieceOwnerCredential.tla against the real code.

Each test asserts the promise: the step gets the token its run bound, or the submit is
refused (409 PIECE_OWNER_CREDENTIAL_CHANGED) before Tapis gets the run. A test fails when
the step's fetch answers 409 SECRET_REMOVED, the harm of findings F1 and F2 (../SKILL.md).

The owner's change is injected inside the submit, after piece_secrets.resolve returns
and before INSERT_RUN: the window that the model's Resolve and InsertRun actions leave
open. The injected calls are the ones the owner's routes make (store.put,
purge_superseded, active_runs_bound, store.delete), on the same in-memory store.

Run from svo-adapter-service/ (the conftest-free helpers come from tests/):
    uv run --python 3.12 --with-requirements requirements.txt --with pytest --with pyyaml \
        python -m pytest -q ../.claude/skills/verify-piece-owner-credentials/replay
"""
from __future__ import annotations

import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parents[4] / "svo-adapter-service" / "tests"
sys.path.insert(0, str(TESTS))
sys.path.insert(0, str(TESTS.parent))

import pytest  # noqa: E402
from test_piece_owner_secrets import (  # noqa: E402,F401  (fixtures are used by name)
    BOB, REPO, TOKEN, client, _configured, captured, fetch, github, owner_flow, plan, put_owner, submit,
)

from app import piece_secrets  # noqa: E402
from app import secrets as secrets_store  # noqa: E402
from app.hasura import get_client  # noqa: E402
from app.store import STORE  # noqa: E402


def _between_resolve_and_insert(monkeypatch, owner_change):
    real = piece_secrets.resolve

    async def resolve_then_owner_acts(*args, **kwargs):
        bound = await real(*args, **kwargs)  # model: Resolve
        await owner_change(get_client(None))
        return bound
    monkeypatch.setattr(piece_secrets, "resolve", resolve_then_owner_acts)


def _gets_bound_token_or_never_starts(plan_id, captured):
    response = submit(plan_id)  # model: InsertRun (run row, status submitting)
    if response.status_code == 409:
        assert response.json()["detail"]["code"] == "PIECE_OWNER_CREDENTIAL_CHANGED", response.text
        assert captured["submits"] == []
        assert not [r for r in STORE.run.values() if r.get("status") in ("submitting", "running")]
        return
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    credential = captured["submits"][0]["args"]["step_secret_token_1"]["value"]
    served = fetch(run_id, credential)  # model: FetchLive, FetchOld
    assert served.status_code == 200, served.text
    assert served.json() == {"inputs": {"SSM_GITHUB_TOKEN": TOKEN}}


def test_replace_keeps_bound_version(monkeypatch, captured, github):
    """ReplaceKeepsBoundVersion: Resolve, ReplFind, ReplRetain, ReplUpdate, PurgeList,
    PurgeCheck, PurgeDelete, InsertRun, FetchLive, FetchOld."""
    owner_flow(monkeypatch)
    assert put_owner().status_code == 200
    plan_id = plan().json()["plan_id"]

    async def replace_and_purge(h):
        store = secrets_store.FernetSecretStore(h)
        row = next(iter(STORE.secret.values()))
        await store.put(scope=row["scope"], owner="bob", name="github_read", configuration_id=REPO,
                        pinned_app_id="", pinned_app_version="",
                        fields={"token": TOKEN.replace("SENTINEL", "ROTATED00")}, actor="bob",
                        repository=REPO)
        await secrets_store.purge_superseded(h)  # the PUT route calls it, as does the poller
    _between_resolve_and_insert(monkeypatch, replace_and_purge)

    _gets_bound_token_or_never_starts(plan_id, captured)


def test_delete_waits_for_runs(monkeypatch, captured, github):
    """DeleteWaitsForRuns: Resolve, DelCheck, InsertRun, DelRow, FetchLive."""
    owner_flow(monkeypatch)
    assert put_owner().status_code == 200
    plan_id = plan().json()["plan_id"]

    async def plain_delete(h):
        row = next(iter(STORE.secret.values()))
        if not await secrets_store.active_run_rows_bound(h, row["id"]):  # the route's check
            await secrets_store.FernetSecretStore(h).delete(row, actor="bob")
    _between_resolve_and_insert(monkeypatch, plain_delete)

    _gets_bound_token_or_never_starts(plan_id, captured)


@pytest.mark.parametrize("replaced", [False, True], ids=["live_version", "retained_version"])
def test_revoke_cuts_off(monkeypatch, captured, github, replaced):
    """RevokeCutsOff (holds today): InsertRun, RevStart, RevRow, RevVersions, then
    FetchLive on the live version, or FetchOld after a replacement."""
    owner_flow(monkeypatch)
    assert put_owner().status_code == 200
    plan_id = plan().json()["plan_id"]
    response = submit(plan_id)
    assert response.status_code == 200, response.text
    run_id = response.json()["run_id"]
    credential = captured["submits"][0]["args"]["step_secret_token_1"]["value"]
    if replaced:
        assert put_owner(token=TOKEN.replace("SENTINEL", "ROTATED00")).status_code == 200
    assert client.delete(f"/piece-secrets/{REPO}/github_read?revoke=true", headers=BOB).status_code == 200
    served = fetch(run_id, credential)
    assert served.status_code == 409 and served.json()["detail"]["code"] == "SECRET_REMOVED", served.text
