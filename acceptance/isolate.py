"""Turn the platform's Compose configuration into one that a single run owns.

`isolate` is a pure function: it takes the output of `docker compose config --format json`
and returns a new configuration. It never calls Docker, so `test_isolate.py` covers it.

Two runs, and a developer's own `mint` project, can then run on one Docker host at the same
time: each run has its own project name, volumes, networks, image tags and host ports.
"""

from __future__ import annotations

import copy
import os
from typing import Any

FAKE_TAPIS = "fake-tapis"
FAKE_TAPIS_IMAGE = "nginx:1.27-alpine"
TENANT = "portals"
JWKS_URI = f"http://{FAKE_TAPIS}/v3/tenants/{TENANT}"
TOKEN_ISSUER = f"http://{FAKE_TAPIS}/v3/tokens"
TAPIS_CLIENTS = ("auth-webhook", "model-catalog-api")
FORBIDDEN_ENV = "MINT_E2E_MODE"


class IsolationError(ValueError):
    """The configuration cannot be made safe for a run."""


def project_name(run_id: str) -> str:
    return f"mint-acceptance-{run_id}"


def image_tag(run_id: str, service: str) -> str:
    return f"{project_name(run_id)}-{service}"


def _inside(path: str, root: str) -> bool:
    path = os.path.realpath(path)
    root = os.path.realpath(root)
    return path == root or path.startswith(root + os.sep)


def isolate(
    config: dict[str, Any],
    *,
    run_id: str,
    services: list[str],
    root: str,
    www: str,
) -> dict[str, Any]:
    """Return a copy of `config` that belongs to the run `run_id` only.

    `services` are the services that the tests call; only they publish ports.
    `root` is the run's temporary directory. No bind mount or build context may
    leave it. `www` is the directory that `fake-tapis` serves.
    """
    project = project_name(run_id)
    out = copy.deepcopy(config)
    svcs: dict[str, Any] = out.get("services", {})

    missing = [s for s in services if s not in svcs]
    if missing:
        raise IsolationError(f"unknown services: {', '.join(missing)}")
    if FAKE_TAPIS in svcs:
        raise IsolationError(f"the configuration already has a service named {FAKE_TAPIS}")
    if not _inside(www, root):
        raise IsolationError(f"{www} is outside {root}")

    out["name"] = project

    for key, volume in (out.get("volumes") or {}).items():
        volume = volume or {}
        if volume.get("external"):
            raise IsolationError(f"volume {key} is external")
        volume["name"] = f"{project}_{key}"
        out["volumes"][key] = volume

    for key, network in (out.get("networks") or {}).items():
        network = network or {}
        if network.get("external"):
            raise IsolationError(f"network {key} is external")
        network["name"] = f"{project}_{key}"
        out["networks"][key] = network

    for name, svc in svcs.items():
        env = svc.get("environment") or {}
        if FORBIDDEN_ENV in env:
            raise IsolationError(f"{name} sets {FORBIDDEN_ENV}; writes would skip the row permissions")
        if "container_name" in svc:
            raise IsolationError(f"{name} sets container_name; two runs would collide")

        build = svc.get("build")
        if build:
            context = build.get("context", "")
            if not _inside(context, root):
                raise IsolationError(f"{name} builds from {context}, outside {root}")
            svc["image"] = image_tag(run_id, name)

        for mount in svc.get("volumes") or []:
            if mount.get("type") == "bind" and not _inside(mount.get("source", ""), root):
                raise IsolationError(f"{name} mounts {mount.get('source')}, outside {root}")

        svc.pop("ports", None)
        if name in services:
            targets = sorted({int(p["target"]) for p in config["services"][name].get("ports") or []})
            if targets:
                svc["ports"] = [
                    {"target": t, "host_ip": "127.0.0.1", "protocol": "tcp"} for t in targets
                ]

        if name == "redis" and svc.get("platform") == "linux/arm64":
            del svc["platform"]

        if name in TAPIS_CLIENTS:
            env = svc.setdefault("environment", {})
            env["TAPIS_JWKS_URI"] = JWKS_URI
            env["TAPIS_TOKEN_ISSUER"] = TOKEN_ISSUER
            depends = svc.get("depends_on") or {}
            depends[FAKE_TAPIS] = {"condition": "service_healthy", "required": True}
            svc["depends_on"] = depends

    svcs[FAKE_TAPIS] = {
        "image": FAKE_TAPIS_IMAGE,
        "volumes": [
            {
                "type": "bind",
                "source": www,
                "target": "/usr/share/nginx/html",
                "read_only": True,
                "bind": {},
            }
        ],
        "networks": {"default": None},
        "healthcheck": {
            "test": ["CMD-SHELL", f"wget -qO- http://127.0.0.1/v3/tenants/{TENANT} >/dev/null || exit 1"],
            "interval": "2s",
            "timeout": "5s",
            "retries": 15,
        },
    }
    out["services"] = svcs
    return out


def built_images(config: dict[str, Any]) -> list[str]:
    """The image tags that the run builds, so cleanup can delete them by name."""
    return sorted(
        svc["image"] for svc in config.get("services", {}).values() if svc.get("build") and svc.get("image")
    )
