"""What a user needs before a run can execute: GET /run-prerequisites, and the
Tapis login check behind it (issue #524)."""
from __future__ import annotations

import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

import pytest  # noqa: E402
import requests  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import main as main_module  # noqa: E402
from app import tapis  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402

client = TestClient(app)
AUTH = {"Authorization": "Bearer tok"}


@pytest.fixture(autouse=True)
def fresh_callers():
    main_module._CALLER_CACHE.clear()


@pytest.fixture
def tapis_answers(monkeypatch):
    """The three Tapis reads the route makes, each set per test."""
    state = {"user": "alice", "access": "ok", "root": "/scratch/01234/alice", "group": "ok",
             "calls": []}
    monkeypatch.setattr(main_module.tapis, "userinfo_username",
                        lambda token: state["user"] if token == "tok" else None)

    def access(token, system):
        state["calls"].append(("access", system))
        return state["access"]

    def root(token, user, system):
        state["calls"].append(("root", user, system))
        return state["root"]

    def group(token, group_id):
        state["calls"].append(("group", group_id))
        return state["group"]

    monkeypatch.setattr(main_module.tapis, "run_group_membership", group)
    monkeypatch.setattr(main_module.tapis, "check_system_access", access)
    monkeypatch.setattr(main_module.tapis, "resolve_scratch_root", root)
    return state


def statuses(body):
    return {check["id"]: check["status"] for check in body["checks"]}


def test_a_ready_user_gets_every_check_ok(tapis_answers):
    response = client.get("/run-prerequisites", headers=AUTH)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert body["ready"] is True
    assert statuses(body) == {"system_access": "ok", "scratch_folder": "ok", "run_group": "ok"}
    assert body["system"] == settings.tapis_exec_system
    assert body["allocation"] == settings.tapis_allocation
    assert body["contact"] == settings.support_contact
    assert body["run_group"] == settings.tapis_workflow_group
    assert sorted(tapis_answers["calls"]) == [("access", settings.tapis_exec_system),
                                              ("group", settings.tapis_workflow_group),
                                              ("root", "alice", settings.tapis_exec_system)]


def test_a_rejected_login_leaves_the_scratch_folder_unreported(tapis_answers):
    tapis_answers["access"] = "rejected"
    body = client.get("/run-prerequisites", headers=AUTH).json()
    assert body["ready"] is False
    assert statuses(body) == {"system_access": "rejected", "scratch_folder": "not_checked",
                            "run_group": "ok"}


def test_a_user_with_no_job_history_is_missing_the_scratch_folder(tapis_answers):
    tapis_answers["root"] = None
    body = client.get("/run-prerequisites", headers=AUTH).json()
    assert body["ready"] is False
    assert statuses(body) == {"system_access": "ok", "scratch_folder": "missing", "run_group": "ok"}


def test_an_access_check_that_cannot_tell_still_looks_for_the_folder(tapis_answers):
    tapis_answers["access"] = "unknown"
    body = client.get("/run-prerequisites", headers=AUTH).json()
    assert body["ready"] is False
    assert statuses(body) == {"system_access": "unknown", "scratch_folder": "ok", "run_group": "ok"}


def test_the_check_needs_a_token_tapis_accepts(tapis_answers):
    assert client.get("/run-prerequisites").status_code == 401
    assert client.get("/run-prerequisites", headers={"Authorization": "Bearer bad"}).status_code == 401
    assert tapis_answers["calls"] == []


def test_ls6_is_shown_as_lonestar6_and_an_unknown_system_as_itself():
    assert tapis.system_label("ls6") == "Lonestar6"
    assert tapis.system_label("my-cluster") == "my-cluster"


# --- check_system_access ----------------------------------------------------------

class _Resp:
    def __init__(self, status_code, payload=None, text=""):
        self.status_code = status_code
        self.ok = 200 <= status_code < 300
        self._payload = payload
        self.text = text

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


def _listing(monkeypatch, response):
    seen = []

    def fake_get(url, params=None, headers=None, timeout=None):
        seen.append({"url": url, "params": params, "headers": headers})
        if isinstance(response, Exception):
            raise response
        return response

    monkeypatch.setattr(requests, "get", fake_get)
    return seen


def test_access_is_ok_when_one_entry_of_the_system_lists(monkeypatch):
    seen = _listing(monkeypatch, _Resp(200, {"result": [{"name": "home1"}]}))
    assert tapis.check_system_access("tok", "ls6") == "ok"
    assert seen[0]["url"] == f"{settings.tapis_base_url.rstrip('/')}/v3/files/ops/ls6/"
    assert seen[0]["params"] == {"limit": "1"}
    assert seen[0]["headers"]["X-Tapis-Token"] == "tok"


@pytest.mark.parametrize("status,message", [
    (500, "SYSAPI_CRED_VALID_FAIL Credential validation failed. System: ls6 User: u "
          "AuthnMethod: TMS_KEYS Invalid credentials No more authentication methods available"),
    (500, "FILES_CLIENT_SSH_CONN_ERR No more authentication methods available"),
    (403, "Auth fail"),
    (500, "Permission denied (publickey,keyboard-interactive)."),
    # What Files answered on ls6 for an account with no keys there (2026-12-08).
    (401, "SSH_POOL_MISSING_CREDENTIALS Missing credentials Tenant: portals, Host: "
          "ls6.tacc.utexas.edu, Port: 22, EffectiveUserId: someone, AuthnMethod: TMS_KEYS"),
])
def test_access_is_rejected_when_tapis_cannot_sign_in_as_the_user(monkeypatch, status, message):
    _listing(monkeypatch, _Resp(status, {"status": "error", "message": message}))
    assert tapis.check_system_access("tok", "ls6") == "rejected"


@pytest.mark.parametrize("response", [
    # Tapis refusing the token itself is not the system refusing the login.
    _Resp(401, {"status": "error", "message": "TAPIS_SECURITY_JWT_EXPIRED authentication failed"}),
    # A word such as "credential" in some other error says nothing about the login.
    _Resp(500, {"status": "error", "message": "SYSAPI_CRED_ERROR could not read credential store"}),
    _Resp(503, {"status": "error", "message": "Service unavailable"}),
    _Resp(404, {"status": "error", "message": "SYSLIB_NOT_FOUND system not found"}),
    _Resp(502, None, text="<html>Bad gateway</html>"),
    requests.ConnectionError("down"),
])
def test_access_is_unknown_when_the_check_cannot_tell(monkeypatch, response):
    _listing(monkeypatch, response)
    assert tapis.check_system_access("tok", "ls6") == "unknown"
