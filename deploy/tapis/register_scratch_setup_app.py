#!/usr/bin/env python3
"""Register the workspace setup app (``apps/dynamo-scratch-setup.json``) and share it.

The SVO adapter submits this app as each user who presses "Set up my Lonestar6
workspace" (``POST /run-prerequisites/scratch-folder``; see
docs/design/2026-12-08-scratch-folder-setup-job.md). Run it signed in as the
service account that owns the app (``tasclient_dsso``), with ``TAPIS_USERNAME`` and
``TAPIS_PASSWORD`` set for that account, or ``--env-file`` naming a dotenv file that
holds them (only those two keys are read from it).

Without ``--apply`` it only reads: it says whether the app is registered, and whether
the registered version matches the file. With ``--apply`` it registers the version
when it is absent. It never edits a registered version: a change to the file means a
new version, and the adapter's ``SVO_ADAPTER_SCRATCH_SETUP_APP_VERSION`` with it.

``--share-public`` lets every user of the tenant read and submit the app, which the
setup needs. ``--unshare-public`` takes that back (rollback). Both need ``--apply``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from getpass import getpass
from pathlib import Path
from typing import Any

APP_FILE = Path(__file__).resolve().parent / "apps" / "dynamo-scratch-setup.json"
# The service account that owns the app; the adapter's scratch_setup_app_owner. Fixed
# here, not an option, so the app is never registered or shared under a person.
OWNER = "tasclient_dsso"

# The fields the adapter checks before every submit (scratch_setup_app_error), compared
# here between the file and the registered version.
CHECKED_FIELDS = ("containerImage", "runtime", "runtimeVersion", "runtimeOptions", "jobType")
CHECKED_JOB_ATTRIBUTES = ("execSystemId", "dynamicExecSystem", "execSystemLogicalQueue",
                          "execSystemExecDir", "execSystemInputDir", "execSystemOutputDir",
                          "archiveSystemId", "archiveSystemDir", "cmdPrefix", "isMpi", "mpiCmd",
                          "nodeCount", "coresPerNode", "maxMinutes", "memoryMB", "subscriptions",
                          "fileInputs", "fileInputArrays")
CHECKED_PARAMETERS = ("appArgs", "containerArgs", "envVariables", "schedulerOptions")


def drift(registered: dict[str, Any], wanted: dict[str, Any]) -> list[str]:
    """The checked fields whose registered value differs from the file's."""
    def scheduler_args(options: Any) -> list[str]:
        return [str((option or {}).get("arg") or "") for option in options or []]

    def filter_entries(value: Any) -> tuple[Any, Any]:
        value = value if isinstance(value, dict) else {}
        return (value.get("includes") or None, value.get("excludes") or None)

    changed = [name for name in CHECKED_FIELDS if registered.get(name) != wanted.get(name)]
    have, want = registered.get("jobAttributes") or {}, wanted.get("jobAttributes") or {}
    changed += [f"jobAttributes.{name}" for name in CHECKED_JOB_ATTRIBUTES
                if (have.get(name) or None) != (want.get(name) or None)]
    have_params, want_params = have.get("parameterSet") or {}, want.get("parameterSet") or {}
    for name in CHECKED_PARAMETERS:
        a, b = have_params.get(name), want_params.get(name)
        if name == "schedulerOptions":
            a, b = scheduler_args(a), scheduler_args(b)
        if (a or None) != (b or None):
            changed.append(f"jobAttributes.parameterSet.{name}")
    if filter_entries(have_params.get("archiveFilter")) != filter_entries(want_params.get("archiveFilter")):
        changed.append("jobAttributes.parameterSet.archiveFilter")
    return changed


def tapis_base_url(value: str) -> str:
    """The Tapis tenant URL the password is sent to: https on a tapis.io host only."""
    parsed = urllib.parse.urlparse(value)
    host = parsed.hostname or ""
    if parsed.scheme != "https" or not (host == "tapis.io" or host.endswith(".tapis.io")):
        sys.exit(f"refusing to send a password to {value}: use an https://*.tapis.io tenant URL")
    return f"https://{parsed.netloc}"


def call(base: str, method: str, path: str, token: str | None = None,
         body: Any = None) -> tuple[int, dict[str, Any]]:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if token:
        headers["X-Tapis-Token"] = token
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(base + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read().decode() or "{}")
        except ValueError:
            return error.code, {}


def sign_in(base: str, username: str, password: str) -> str:
    status, payload = call(base, "POST", "/v3/oauth2/tokens", body={
        "username": username, "password": password, "grant_type": "password"})
    if status >= 300:
        sys.exit(f"could not sign in as {username}: HTTP {status} {payload.get('message')}")
    return payload["result"]["access_token"]["access_token"]


def env_file_credentials(path: str) -> dict[str, str]:
    """``TAPIS_USERNAME`` and ``TAPIS_PASSWORD`` from a dotenv file; nothing else is read."""
    found: dict[str, str] = {}
    for line in Path(path).read_text().splitlines():
        name, separator, value = line.strip().partition("=")
        name = name.removeprefix("export ").strip()
        if separator and name in ("TAPIS_USERNAME", "TAPIS_PASSWORD"):
            found[name] = value.strip().strip('"').strip("'")
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--base-url", default=os.environ.get("TAPIS_BASE_URL", "https://portals.tapis.io"))
    parser.add_argument("--apply", action="store_true", help="write; without it nothing changes")
    parser.add_argument("--env-file", help="read TAPIS_USERNAME and TAPIS_PASSWORD from this dotenv file")
    share = parser.add_mutually_exclusive_group()
    share.add_argument("--share-public", action="store_true")
    share.add_argument("--unshare-public", action="store_true")
    args = parser.parse_args(argv)

    wanted = json.loads(APP_FILE.read_text())
    app_id, version = wanted["id"], wanted["version"]
    base = tapis_base_url(args.base_url)
    credentials = env_file_credentials(args.env_file) if args.env_file else dict(os.environ)
    username = credentials.get("TAPIS_USERNAME") or input("Tapis username: ")
    if username != OWNER:
        sys.exit(f"sign in as the owner {OWNER}, not {username}: the app must not belong to a person")
    password = credentials.get("TAPIS_PASSWORD") or getpass(f"Tapis password for {username}: ")
    token = sign_in(base, username, password)

    path = f"/v3/apps/{urllib.parse.quote(app_id, safe='')}/{urllib.parse.quote(version, safe='')}"
    status, payload = call(base, "GET", path, token)
    if status == 200:
        registered = payload.get("result") or {}
        changed = drift(registered, wanted)
        print(f"{app_id} {version} is registered, owner {registered.get('owner')}.")
        if registered.get("owner") != OWNER:
            sys.exit(f"it is owned by {registered.get('owner')}, not {OWNER}: stopping")
        if changed:
            sys.exit("the registered version differs from the file in: " + ", ".join(changed)
                     + ". Publish a new version; never edit this one.")
        print("It matches the file.")
    elif status == 404:
        print(f"{app_id} {version} is not registered.")
        if args.apply:
            status, payload = call(base, "POST", "/v3/apps", token, wanted)
            if status >= 300:
                sys.exit(f"could not register it: HTTP {status} {payload.get('message')}")
            print(f"Registered it (HTTP {status}).")
    else:
        sys.exit(f"could not read the app: HTTP {status} {payload.get('message')}")

    if args.share_public or args.unshare_public:
        action = "share_public" if args.share_public else "unshare_public"
        if not args.apply:
            print(f"Would {action.replace('_', ' ')} {app_id} (add --apply).")
        else:
            status, payload = call(base, "POST", f"/v3/apps/{action}/{urllib.parse.quote(app_id, safe='')}", token)
            if status >= 300:
                sys.exit(f"could not {action.replace('_', ' ')}: HTTP {status} {payload.get('message')}")
            print(f"Done: {action.replace('_', ' ')} {app_id} (HTTP {status}).")
    if not args.apply:
        print("Nothing was written (no --apply).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
