"""Fixtures for acceptance scenarios.

`run.py` starts the stack and passes these environment variables:

- ACCEPTANCE_URL_<SERVICE>: the host URL of each scenario service, for example
  ACCEPTANCE_URL_MODEL_CATALOG_API
- ACCEPTANCE_PRIVATE_KEY: the path of the run's private key (PEM)
- ACCEPTANCE_RESULTS: where to write one line per test for result.json

The unit tests in test_isolate.py use none of them.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path

import httpx
import jwt
import pytest

ISSUER = "http://fake-tapis/v3/tokens"
TENANT = "portals"
API_PREFIX = "/v2.0.0"


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        pytest.fail(f"{name} is not set. Start scenarios with run.py, not with pytest.", pytrace=False)
    return value


@pytest.fixture(scope="session")
def private_key() -> str:
    return Path(_required("ACCEPTANCE_PRIVATE_KEY")).read_text()


@pytest.fixture(scope="session")
def token(private_key):
    """Return a function that signs a Tapis-shaped RS256 JWT for a user.

    Keyword arguments override claims. `key=` signs with another private key.
    """

    def make(username: str, *, key: str | None = None, **overrides) -> str:
        now = int(time.time())
        claims = {
            "iss": ISSUER,
            "sub": f"{username}@{TENANT}",
            "tapis/tenant_id": TENANT,
            "tapis/username": username,
            "tapis/token_type": "access",
            "tapis/account_type": "user",
            "iat": now,
            "exp": now + 3600,
        }
        claims.update(overrides)
        return jwt.encode(claims, key or private_key, algorithm="RS256")

    return make


@pytest.fixture(scope="session")
def catalog():
    """An HTTP client for model-catalog-api, rooted at /v2.0.0."""
    base = _required("ACCEPTANCE_URL_MODEL_CATALOG_API").rstrip("/") + API_PREFIX
    with httpx.Client(base_url=base, timeout=30) as client:
        yield client


@pytest.fixture
def unique_id() -> str:
    """A model id that no other test or run uses."""
    return f"https://w3id.org/okn/i/mint/acceptance-{uuid.uuid4().hex}"


# -- results for result.json ------------------------------------------------------------

_results: list[dict] = []


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    if report.when == "call" or (report.when == "setup" and not report.passed):
        doc = (item.function.__doc__ or "").strip().splitlines()
        _results.append(
            {
                "test": item.nodeid,
                "behaviour": doc[0].strip() if doc else item.name,
                "outcome": report.outcome,
                "duration_s": round(report.duration, 3),
            }
        )


def pytest_sessionfinish(session, exitstatus):
    path = os.environ.get("ACCEPTANCE_RESULTS")
    if path:
        Path(path).write_text(json.dumps(_results, indent=2) + "\n")
