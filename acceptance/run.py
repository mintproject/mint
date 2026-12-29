#!/usr/bin/env python3
"""Run acceptance scenarios against a disposable MINT stack.

    uv run --project acceptance acceptance/run.py list
    uv run --project acceptance acceptance/run.py run catalog
    uv run --project acceptance acceptance/run.py run catalog model-ownership

`run` clones the current commit to a temporary directory, starts an isolated Compose
project from it, runs pytest against the real services with real JWTs, and deletes the
project. Evidence goes to `.acceptance/runs/<run-id>/`: result.json, junit.xml, stack.log.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import isolate as iso

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
RUNS = REPO / ".acceptance" / "runs"
WAIT_TIMEOUT_S = 900


class RunError(RuntimeError):
    pass


class Interrupted(BaseException):
    """SIGINT or SIGTERM arrived. A BaseException, so no `except Exception` swallows it."""


def _on_signal(signum, _frame):
    raise Interrupted(signal.Signals(signum).name)


# -- scenarios ----------------------------------------------------------------------------


def discover(root: Path = HERE) -> list[dict]:
    scenarios = []
    for spec in sorted(root.glob("*/*/scenario.yml")):
        data = yaml.safe_load(spec.read_text()) or {}
        group, name = spec.parent.parent.name, spec.parent.name
        scenarios.append(
            {
                "id": f"{group}/{name}",
                "group": group,
                "name": name,
                "title": data.get("title", ""),
                "services": list(data.get("services") or []),
            }
        )
    return scenarios


def select(group: str | None, name: str | None) -> list[dict]:
    chosen = [
        s for s in discover() if (group is None or s["group"] == group) and (name is None or s["name"] == name)
    ]
    if not chosen:
        wanted = "/".join(p for p in (group, name) if p) or "any scenario"
        raise SystemExit(f"run.py: no scenario matches {wanted}. Try `run.py list`.")
    return chosen


def cmd_list(_args) -> int:
    for s in discover():
        print(f"{s['id']:<32} {s['title']}  [services: {', '.join(s['services'])}]")
    return 0


# -- processes ----------------------------------------------------------------------------

_current: subprocess.Popen | None = None


def _stop(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=20)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def sh(cmd, *, cwd=None, env=None, log=None, check=True, inherit=False) -> tuple[int, str]:
    """Run a command in its own session, so a Ctrl+C reaches only this runner.

    The runner then stops the child itself and cleans up. With `log`, output goes to that
    open file. With `inherit`, output goes to the terminal. Otherwise it is returned.
    """
    global _current
    if inherit:
        out = err = None
    elif log is not None:
        log.write(f"\n$ {' '.join(map(str, cmd))}\n")
        log.flush()
        out, err = log, subprocess.STDOUT
    else:
        out = err = subprocess.PIPE
    proc = subprocess.Popen(
        [str(c) for c in cmd], cwd=cwd, env=env, stdout=out, stderr=err, text=True, start_new_session=True
    )
    _current = proc
    try:
        stdout, stderr = proc.communicate()
    except BaseException:
        _stop(proc)
        raise
    finally:
        _current = None
    if check and proc.returncode != 0:
        detail = (stderr or stdout or "").strip()[-2000:]
        where = f" (see {log.name})" if log is not None else ""
        raise RunError(f"`{' '.join(map(str, cmd[:4]))} ...` exited {proc.returncode}{where}\n{detail}")
    if proc.returncode != 0 and stderr:
        return proc.returncode, (stdout or "") + stderr
    return proc.returncode, (stdout or "")


def docker_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """PATH, HOME and DOCKER_* only, so no developer secret enters the stack."""
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME") or k.startswith("DOCKER_")}
    env.update(extra or {})
    return env


def git(*args, cwd=REPO) -> str:
    return sh(["git", "-C", cwd, *args])[1].strip()


# -- the run ------------------------------------------------------------------------------


def write_keys(root: Path) -> Path:
    """Make the run's RSA key pair. Serve the public key as a Tapis tenant document."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private = root / "keys" / "private.pem"
    private.parent.mkdir(mode=0o700)
    private.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    private.chmod(0o600)
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    tenant = root / "www" / "v3" / "tenants" / iso.TENANT
    tenant.parent.mkdir(parents=True)
    tenant.write_text(json.dumps({"result": {"tenant_id": iso.TENANT, "public_key": public.decode()}}))
    # nginx's worker user reads these through the bind mount.
    for d in (root / "www", root / "www" / "v3", tenant.parent):
        d.chmod(0o755)
    tenant.chmod(0o644)
    return private


def compose(project: str, compose_file: Path, *args) -> list[str]:
    return ["docker", "compose", "-p", project, "-f", compose_file, *args]


def snapshot(project: str, compose_file: Path, clone: Path) -> dict:
    ids = sh(compose(project, compose_file, "ps", "-a", "-q"), env=docker_env())[1].split()
    return {
        "containers": sorted(ids),
        "commit": git("rev-parse", "HEAD", cwd=clone),
        "clean": git("status", "--porcelain", cwd=clone) == "",
    }


def cleanup(project: str, compose_file: Path | None, images: list[str], log) -> dict:
    """Delete everything of the run. Never prune: delete only what carries the run's name."""
    env = docker_env()
    errors = []
    if compose_file is not None and compose_file.exists():
        rc, _ = sh(compose(project, compose_file, "down", "-v", "--remove-orphans", "--timeout", "10"),
                   env=env, log=log, check=False)
        if rc:
            errors.append(f"compose down exited {rc}")
    # `down --rmi local` keeps images that carry an explicit tag, so delete the tags by name.
    named = sh(["docker", "image", "ls", "-q", "--format", "{{.Repository}}", "--filter",
                f"reference={project}-*"], env=env, check=False)[1].split()
    for tag in sorted(set(images) | set(named)):
        rc, out = sh(["docker", "image", "rm", tag], env=env, check=False)
        if rc and "No such image" not in out:
            errors.append(f"image rm {tag}: {out.strip()}")

    label = f"label=com.docker.compose.project={project}"
    leftovers = {
        "containers": sh(["docker", "ps", "-a", "-q", "--filter", label], env=env, check=False)[1].split(),
        "networks": sh(["docker", "network", "ls", "-q", "--filter", label], env=env, check=False)[1].split(),
        "volumes": sh(["docker", "volume", "ls", "-q", "--filter", label], env=env, check=False)[1].split(),
        "images": sh(["docker", "image", "ls", "-q", "--filter", f"reference={project}-*"], env=env,
                     check=False)[1].split(),
    }
    ok = not errors and not any(leftovers.values())
    return {"ok": ok, "errors": errors, "leftovers": leftovers}


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def cmd_run(args) -> int:
    scenarios = select(args.group, args.name)
    dirty = git("status", "--porcelain")
    if dirty:
        print("run.py: refusing to run: the checkout has uncommitted changes.\n"
              "A run tests one exact commit. Commit or stash first.\n" + dirty, file=sys.stderr)
        return 2

    commit = git("rev-parse", "HEAD")
    run_id = f"{dt.datetime.now(dt.timezone.utc):%Y%m%d-%H%M%S}-{secrets.token_hex(3)}"
    project = iso.project_name(run_id)
    services = sorted({svc for s in scenarios for svc in s["services"]})
    evidence = RUNS / run_id
    evidence.mkdir(parents=True)
    print(f"run {run_id}: commit {commit[:12]}, scenarios {', '.join(s['id'] for s in scenarios)}")
    print(f"evidence: {evidence}")

    result: dict = {
        "run_id": run_id,
        "commit": commit,
        "scenarios": [s["id"] for s in scenarios],
        "started_at": now(),
        "finished_at": None,
        "images": [],
        "pytest_exit": None,
        "results": [],
        "verified": False,
        "cleanup": None,
        "error": None,
    }
    interrupted = False
    compose_file: Path | None = None
    images: list[str] = []
    root = Path(tempfile.mkdtemp(prefix=f"{project}-"))
    log = open(evidence / "stack.log", "w")
    old = {s: signal.signal(s, _on_signal) for s in (signal.SIGINT, signal.SIGTERM)}
    try:
        clone = root / "repo"
        print("cloning the commit")
        sh(["git", "clone", "--quiet", "--no-checkout", REPO, clone])
        git("checkout", "--quiet", "--detach", commit, cwd=clone)

        private_key = write_keys(root)

        _, raw = sh(["docker", "compose", "config", "--format", "json"], cwd=clone, env=docker_env())
        config = iso.isolate(json.loads(raw), run_id=run_id, services=services, root=str(root),
                             www=str(root / "www"))
        images = iso.built_images(config)
        compose_file = root / "compose.json"
        compose_file.write_text(json.dumps(config, indent=2))

        print(f"building {', '.join(services)} and their dependencies (log: stack.log)")
        sh(compose(project, compose_file, "build", "--with-dependencies", *services), env=docker_env(), log=log)
        print("starting the stack")
        sh(compose(project, compose_file, "up", "-d", "--wait", "--wait-timeout", str(WAIT_TIMEOUT_S), *services),
           env=docker_env(), log=log)

        test_env = dict(os.environ)
        for svc in services:
            ports = sorted(int(p["target"]) for p in config["services"][svc].get("ports") or [])
            if not ports:
                continue
            host = sh(compose(project, compose_file, "port", svc, str(ports[0])), env=docker_env())[1].strip()
            host = host.replace("0.0.0.0", "127.0.0.1")
            test_env[f"ACCEPTANCE_URL_{svc.upper().replace('-', '_')}"] = f"http://{host}"
            print(f"{svc}: http://{host}")
        _, images_json = sh(compose(project, compose_file, "images", "--format", "json"), env=docker_env())
        result["images"] = json.loads(images_json or "[]")

        results_file = root / "results.json"
        test_env.update(
            ACCEPTANCE_PRIVATE_KEY=str(private_key),
            ACCEPTANCE_RESULTS=str(results_file),
            PYTHONDONTWRITEBYTECODE="1",
        )
        before = snapshot(project, compose_file, clone)
        targets = [str(Path(s["group"]) / s["name"]) for s in scenarios]
        rc, _ = sh([sys.executable, "-m", "pytest", "-v", f"--junitxml={evidence / 'junit.xml'}", *targets],
                   cwd=clone / "acceptance", env=test_env, check=False, inherit=True)
        result["pytest_exit"] = rc
        if results_file.exists():
            result["results"] = json.loads(results_file.read_text())

        after = snapshot(project, compose_file, clone)
        result["verified"] = before == after and before["clean"] and before["commit"] == commit
        if not result["verified"]:
            result["error"] = f"the stack or the clone changed during pytest: before={before} after={after}"
    except Interrupted as e:
        interrupted = True
        result["error"] = f"interrupted by {e}"
        print(f"\n{e}: stopping and cleaning up", file=sys.stderr)
    except Exception as e:  # noqa: BLE001 - every failure must still reach cleanup and result.json
        result["error"] = f"{type(e).__name__}: {e}"
        print(f"run.py: {result['error']}", file=sys.stderr)
    finally:
        # A second Ctrl+C must not stop the cleanup.
        for s in old:
            signal.signal(s, signal.SIG_IGN)
        if compose_file is not None and compose_file.exists():
            sh(compose(project, compose_file, "logs", "--no-color", "--timestamps"), env=docker_env(), log=log,
               check=False)
        print("deleting the stack")
        result["cleanup"] = cleanup(project, compose_file, images, log)
        log.close()
        shutil.rmtree(root, ignore_errors=True)
        result["finished_at"] = now()
        (evidence / "result.json").write_text(json.dumps(result, indent=2) + "\n")
        for s, handler in old.items():
            signal.signal(s, handler)

    report(result, evidence)
    if interrupted:
        return 130
    if result["pytest_exit"] is None:
        return 3
    if result["pytest_exit"] != 0:
        return result["pytest_exit"]
    if not result["verified"]:
        return 4
    if not result["cleanup"]["ok"]:
        return 5
    return 0


def report(result: dict, evidence: Path) -> None:
    print()
    for r in result["results"]:
        print(f"  {r['outcome'].upper():<7} {r['behaviour']}")
    print(f"\npytest exit: {result['pytest_exit']}  verified: {result['verified']}  "
          f"cleanup: {'ok' if result['cleanup']['ok'] else result['cleanup']}")
    if result["error"]:
        print(f"error: {result['error']}")
    print(f"evidence: {evidence}")


def main(argv=None) -> int:
    # Keep the runner's lines in order with pytest's when output goes to a file.
    sys.stdout.reconfigure(line_buffering=True)
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list", help="list the scenarios").set_defaults(func=cmd_list)
    run = sub.add_parser("run", help="run scenarios on a new stack")
    run.add_argument("group", nargs="?", help="a scenario group, such as catalog")
    run.add_argument("name", nargs="?", help="one scenario in the group, such as model-ownership")
    run.set_defaults(func=cmd_run)
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
