"""The run group (Tapis Workflows group runs are submitted under): the group check on
submit (_ensure_group), the caller's membership check, GET /run-group and the
run_group check of GET /run-prerequisites."""
from __future__ import annotations

import json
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
AUTH = {"Authorization": "Bearer tok-secret-value"}
NOT_MEMBER_BODY = {"message": "You do not have access to this group", "status": "error"}


class _Resp:
    def __init__(self, status_code, payload=None, text="Tapis said something private"):
        self.status_code = status_code
        self._payload = payload
        self.text = text

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


class _Client:
    base_url = "https://tapis.example"
    username = "alice"
    access_token = None


@pytest.fixture
def api(monkeypatch):
    """Tapis's answers to the group read and create; every call is recorded."""
    state = {"get": _Resp(200, {}), "create": _Resp(200, {}), "calls": []}

    def fake_api(client_, method, path, body=None):
        state["calls"].append((method, path))
        return state["get"] if method == "GET" else state["create"]

    monkeypatch.setattr(tapis, "_api", fake_api)
    return state


def _creates(state):
    return [c for c in state["calls"] if c[0] == "POST"]


# --- _ensure_group -------------------------------------------------------------------

def test_a_member_passes_and_nothing_is_created(api):
    tapis._ensure_group(_Client(), "adapter-ops")
    assert api["calls"] == [("GET", "/v3/workflows/groups/adapter-ops")]


def test_a_missing_group_is_created(api):
    api["get"] = _Resp(404, {"message": "not found"})
    tapis._ensure_group(_Client(), "adapter-ops")
    assert _creates(api) == [("POST", "/v3/workflows/groups")]


def test_a_failed_create_of_a_missing_group_keeps_its_old_error(api):
    api["get"] = _Resp(404, {})
    api["create"] = _Resp(409, {}, text="exists")
    with pytest.raises(RuntimeError, match="could not ensure Workflows group adapter-ops"):
        tapis._ensure_group(_Client(), "adapter-ops")


@pytest.mark.parametrize("body,reason", [
    (NOT_MEMBER_BODY, "not_member"),
    ({"message": "you do not have access to this group."}, "not_member"),
    ({"message": "Token is not allowed to use Workflows"}, "no_access"),
    ({"result": "You do not have access to this group"}, "no_access"),  # not in `message`
    (None, "no_access"),  # no JSON
])
def test_a_403_raises_the_clear_error_and_never_creates(api, body, reason):
    api["get"] = _Resp(403, body, text="You do not have access to this group")
    with pytest.raises(tapis.RunGroupAccessError) as caught:
        tapis._ensure_group(_Client(), "adapter-ops")
    exc = caught.value
    assert (exc.group, exc.reason, exc.status) == ("adapter-ops", reason, 403)
    assert _creates(api) == []
    if reason == "not_member":
        assert str(exc) == "You are not in the run group adapter-ops. Ask a DYNAMO admin to add you."
    else:
        assert str(exc) == ("You are not in the run group adapter-ops, or your account cannot use "
                            f"Tapis Workflows. Ask a DYNAMO admin, or write to {settings.support_contact}.")
    assert "Tapis said" not in str(exc)


@pytest.mark.parametrize("status", [401, 500, 502, 503])
def test_any_other_failure_says_try_again_and_never_creates(api, status):
    api["get"] = _Resp(status, {"message": "secret detail"}, text="secret detail")
    with pytest.raises(RuntimeError) as caught:
        tapis._ensure_group(_Client(), "adapter-ops")
    assert not isinstance(caught.value, tapis.RunGroupAccessError)
    assert str(caught.value) == (f"Tapis Workflows did not answer (HTTP {status}) while checking "
                                 "the run group adapter-ops. Try again.")
    assert "secret detail" not in str(caught.value)
    assert _creates(api) == []


# --- run_group_membership ------------------------------------------------------------

def _answer(monkeypatch, response):
    seen = []

    def fake_get(url, headers=None, timeout=None, **kw):
        seen.append({"url": url, "headers": headers, "timeout": timeout})
        if isinstance(response, Exception):
            raise response
        return response

    monkeypatch.setattr(requests, "get", fake_get)
    return seen


@pytest.mark.parametrize("response,expected", [
    (_Resp(200, {}), "ok"),
    (_Resp(403, NOT_MEMBER_BODY), "not_member"),
    (_Resp(403, {"message": "no Workflows for you"}), "no_access"),
    (_Resp(403, None), "no_access"),
    (_Resp(401, {}), "unknown"),
    (_Resp(404, {}), "unknown"),
    (_Resp(500, {}), "unknown"),
    (_Resp(503, {}), "unknown"),
    (requests.Timeout("slow"), "unknown"),
    (requests.ConnectionError("down"), "unknown"),
    (ValueError("anything"), "unknown"),
])
def test_membership_maps_the_answer(monkeypatch, response, expected):
    seen = _answer(monkeypatch, response)
    assert tapis.run_group_membership("tok", "adapter-ops") == expected
    assert seen[0]["url"].endswith("/v3/workflows/groups/adapter-ops")
    assert seen[0]["headers"]["X-Tapis-Token"] == "tok"
    assert seen[0]["timeout"] <= 5


# --- GET /run-group ------------------------------------------------------------------

def test_run_group_names_the_configured_group(monkeypatch):
    monkeypatch.setattr(settings, "tapis_workflow_group", "some-group")
    response = client.get("/run-group")
    assert response.status_code == 200
    assert response.json() == {"group": "some-group"}
    assert response.headers["cache-control"] == "no-store"


def test_run_group_is_behind_the_front_door_like_other_service_routes(monkeypatch):
    monkeypatch.setattr(settings, "demo_mode", False)
    monkeypatch.setattr(settings, "require_front_door", True)
    monkeypatch.setattr(settings, "internal_service_secret", "em-secret")
    assert client.get("/run-group").status_code == 403
    ok = client.get("/run-group", headers={"X-Ensemble-Manager-Secret": "em-secret"})
    assert ok.status_code == 200 and ok.json() == {"group": settings.tapis_workflow_group}
    # The Ensemble Manager reads the group through adapterForward, which sends this header.
    forwarded = client.get("/run-group", headers={"X-Front-Door-Secret": "em-secret"})
    assert forwarded.status_code == 200
    assert forwarded.json() == {"group": settings.tapis_workflow_group}


# --- GET /run-prerequisites: the run_group check -------------------------------------

@pytest.fixture
def prerequisites(monkeypatch):
    state = {"group": "ok", "order": []}
    main_module._CALLER_CACHE.clear()
    monkeypatch.setattr(main_module.tapis, "userinfo_username",
                        lambda token: "alice" if token == "tok-secret-value" else None)
    monkeypatch.setattr(main_module.tapis, "check_system_access", lambda token, system: "ok")
    monkeypatch.setattr(main_module.tapis, "resolve_scratch_root",
                        lambda token, user, system: "/scratch/alice")
    monkeypatch.setattr(main_module.tapis, "run_group_membership",
                        lambda token, group: state["group"])
    return state


def _checks(body):
    return {c["id"]: c["status"] for c in body["checks"]}


def test_a_member_is_ready(prerequisites):
    body = client.get("/run-prerequisites", headers=AUTH).json()
    assert body["ready"] is True and _checks(body)["run_group"] == "ok"
    assert body["run_group"] == settings.tapis_workflow_group


@pytest.mark.parametrize("status", ["not_member", "no_access"])
def test_a_refused_caller_is_not_ready_and_is_logged(prerequisites, caplog, status):
    prerequisites["group"] = status
    caplog.set_level("INFO", logger="app.main")
    body = client.get("/run-prerequisites", headers=AUTH).json()
    assert body["ready"] is False
    assert _checks(body) == {"system_access": "ok", "scratch_folder": "ok", "run_group": status}
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("run_group_check ")]
    assert len(lines) == 1
    record = json.loads(lines[0].split(" ", 1)[1])
    assert record["event"] == "run_group_check" and record["user"] == "alice"
    assert record["group"] == settings.tapis_workflow_group and record["reason"] == status
    assert record["status"] == 403 and record["time"]
    assert "tok-secret-value" not in lines[0] and "Bearer" not in lines[0]


@pytest.mark.parametrize("status", ["ok", "unknown"])
def test_ok_and_unknown_write_no_log_line(prerequisites, caplog, status):
    prerequisites["group"] = status
    caplog.set_level("INFO", logger="app.main")
    client.get("/run-prerequisites", headers=AUTH)
    assert not [r for r in caplog.records if r.getMessage().startswith("run_group_check")]


def test_the_group_check_runs_alongside_the_others(prerequisites, monkeypatch):
    import threading
    both = threading.Barrier(2, timeout=5)

    def access(token, system):
        both.wait()  # only passes if the group check runs at the same time
        return "ok"

    def group(token, group_id):
        both.wait()
        return "ok"

    monkeypatch.setattr(main_module.tapis, "check_system_access", access)
    monkeypatch.setattr(main_module.tapis, "run_group_membership", group)
    assert client.get("/run-prerequisites", headers=AUTH).json()["ready"] is True
