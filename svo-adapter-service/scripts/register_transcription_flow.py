"""Register the transcribe-recordings app piece and the "Transcribe only" flow.

Dry run by default: validates the definitions with the adapter's own checks and prints
the payloads. Nothing is sent. ``--live`` sends them, only after ``--yes`` and with every
credential in the environment, in this order (it stops at the first failure):

1. the Tapis app must exist (read with TAPIS_TOKEN)
2. the piece, inserted into the catalog through Hasura as that user (TAPIS_TOKEN; the catalog
   records the signed-in user as its owner), unless a piece with that id is already there
3. the piece's app approved as the signed-in catalog administrator (TAPIS_TOKEN). The adapter
   copies that one piece into its registry if it is not there yet, then pins the app's owner,
   container image and image digest
4. the flow, posted to the catalog API as that user (TAPIS_TOKEN), unless a flow with the same
   configuration id is already there. Registering twice is safe.

URLs must be https (localhost excepted). Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("SVO_ADAPTER_DEMO_MODE", "1")  # the checks below are pure; no live settings needed

from register_existing_etl_pieces import to_object  # noqa: E402

from app import app_approval, flow_graph  # noqa: E402

EXAMPLES = SERVICE / "examples"
PIECE_FILE = EXAMPLES / "transcribe_recordings_piece.json"
FLOW_FILE = EXAMPLES / "transcribe_only_flow.json"
CREDENTIALS = ("TAPIS_TOKEN",)
INSERT_PIECE = """mutation InsertPiece($object: modelcatalog_etl_process_insert_input!) {
  insert_modelcatalog_etl_process_one(object: $object) { id owner_username }
}"""
GET_PIECE = """query GetPiece($id: String!) {
  modelcatalog_etl_process_by_pk(id: $id) { id owner_username version }
}"""


def load() -> tuple[dict, dict]:
    spec = json.loads(PIECE_FILE.read_text())["transform_specs"][0]
    flow = {k: v for k, v in json.loads(FLOW_FILE.read_text()).items() if k != "_about"}
    return spec, flow


def problems(spec: dict, flow: dict) -> list[str]:
    """Everything that would make the adapter refuse the piece or the flow."""
    found: list[str] = []
    if not (spec.get("tapis_app_id") and app_approval.app_version(spec)):
        found.append("the piece must name a Tapis app and pin its app_version, or it cannot be approved")
    piece_id = to_object(spec)["id"]
    # A contract's position counts within its role, as the catalog stores it.
    seen: dict[str, int] = {}
    contracts = []
    for contract in spec["contracts"]:
        contracts.append({**contract, "position": seen.get(contract["role"], 0)})
        seen[contract["role"]] = seen.get(contract["role"], 0) + 1
    piece = {"contracts": contracts, "parameters_schema_json": spec.get("parameters_schema_json")}
    inputs = {i["key"]: i for i in flow["inputs"]}
    checked = flow_graph.check({
        "inputs": [{"id": key, "contract": {"standard_variable_uri": i.get("standard_variable"),
                                              "format": i.get("format")}} for key, i in inputs.items()],
        "steps": [{**{k: v for k, v in step.items() if k != "etl_process_id"}, "piece": piece}
                  for step in flow["steps"]],
        "outputs": flow["outputs"],
        "thread_bindings": flow["thread_bindings"],
    })
    found += [f"{p.code}: {p.message}" for p in checked.problems]
    if any(step["etl_process_id"] != piece_id for step in flow["steps"]):
        found.append(f"the flow's steps must all name the piece {piece_id}")
    return found


class SendError(Exception):
    """A request failed. ``body`` is the response body (never the headers); ``status`` is None
    when nothing answered."""

    def __init__(self, status: int | None, body: str) -> None:
        super().__init__(f"HTTP {status}: {body}" if status else body)
        self.status, self.body = status, body


def _send(url: str, method: str, body: dict | None, headers: dict) -> dict:
    request = urllib.request.Request(
        url, json.dumps(body).encode() if body is not None else None,
        {"Content-Type": "application/json", **headers}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            text = response.read().decode()
    except urllib.error.HTTPError as error:
        raise SendError(error.code, error.read().decode(errors="replace")[:1000]) from error
    except (urllib.error.URLError, OSError) as error:
        raise SendError(None, f"could not reach {urllib.parse.urlsplit(url).hostname}: {error.reason if hasattr(error, 'reason') else error}") from error
    return json.loads(text) if text else {}


def insert_object(row: dict) -> dict:
    """The row as a signed-in user may insert it: a new piece with its contracts, with no
    ``on_conflict`` (the user role may not update contracts, and a piece that exists is skipped)."""
    return {**row, "contracts": {"data": row["contracts"]["data"]}}


def _graphql(url: str, query: str, variables: dict, headers: dict) -> dict:
    result = _send(url, "POST", {"query": query, "variables": variables}, headers)
    if result.get("errors"):
        raise SendError(None, json.dumps(result["errors"])[:1000])
    return result.get("data") or {}


def _https(name: str, url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1")):
        sys.exit(f"{name} must be an https URL (http only for localhost): {url!r}. Nothing was sent.")
    return url.rstrip("/")


def live(spec: dict, flow: dict, args: argparse.Namespace) -> None:
    missing = [name for name in CREDENTIALS if not os.environ.get(name)]
    urls = {"--hasura-endpoint": args.hasura_endpoint, "--adapter-url": args.adapter_url,
            "--catalog-api-url": args.catalog_api_url, "--tapis-url": args.tapis_url}
    missing += [name for name, value in urls.items() if not value]
    if missing:
        sys.exit(f"--live needs: {', '.join(missing)}. Nothing was sent.")
    hasura, adapter, catalog, tapis = (_https(n, v) for n, v in urls.items())
    print("Targets:\n" + "\n".join(
        f"  {name}: {urllib.parse.urlsplit(url).hostname}" for name, url in urls.items()))
    if not args.yes:
        sys.exit("Nothing was sent. Check the targets above and run again with --yes.")

    row = to_object(spec)
    tapis_token = {"Authorization": f"Bearer {os.environ['TAPIS_TOKEN']}"}
    quoted = urllib.parse.quote
    try:
        found = _send(f"{tapis}/v3/apps/{quoted(spec['tapis_app_id'], safe='')}/{quoted(spec['app_version'], safe='')}",
                      "GET", None, {"X-Tapis-Token": os.environ["TAPIS_TOKEN"]}).get("result") or {}
        print(f"FOUND Tapis app {spec['tapis_app_id']} {spec['app_version']} "
              f"(owner {found.get('owner')}, image {found.get('containerImage')})")
        existing = _graphql(hasura, GET_PIECE, {"id": row["id"]}, tapis_token)["modelcatalog_etl_process_by_pk"]
        if existing:
            print(f"SKIPPED piece {row['id']}: already registered (owner {existing['owner_username']}, "
                  f"version {existing['version']}); the approval checks it against what is there")
        else:
            created = _graphql(hasura, INSERT_PIECE, {"object": insert_object(row)}, tapis_token)[
                "insert_modelcatalog_etl_process_one"]
            print(f"REGISTERED piece {created['id']} (owner {created['owner_username']})")
        approval = _send(f"{adapter}/transform-specs/{quoted(row['id'], safe='')}/app-approval", "PUT", {
            "approved": True, "tapis_app_id": spec["tapis_app_id"], "app_version": spec["app_version"],
            "reason": args.reason}, tapis_token)
        print(f"APPROVED {approval['approved_app_id']} {approval['approved_app_version']} "
              f"by {approval['approved_by']} (image digest {approval['approved_app_digest']})")
    except SendError as error:
        sys.exit(f"STOPPED: {error}\nNothing after this step was sent. Re-running is safe.")
    flow_url = f"{catalog}/flows/{quoted(flow['configuration']['id'], safe='')}"
    try:
        try:
            _send(f"{flow_url}/settings", "GET", None, tapis_token)
            print(f"SKIPPED flow {flow['configuration']['id']}: already registered")
            return
        except SendError as error:
            # the catalog answers a missing flow with 422 FLOW_NOT_FOUND, not only a 404
            if error.status != 404 and '"FLOW_NOT_FOUND"' not in error.body:
                raise
        created = _send(f"{catalog}/flows", "POST", flow, tapis_token)
        print(f"REGISTERED flow {json.dumps(created)[:300]}")
    except SendError as error:
        sys.exit(f"STOPPED: the piece is registered and approved, but the flow is not: {error}\n"
                 "Re-running is safe: it skips what exists.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="validate and print the payloads (the default)")
    mode.add_argument("--live", action="store_true", help="send them; needs the credentials in the environment")
    parser.add_argument("--hasura-endpoint", help="the catalog's GraphQL endpoint")
    parser.add_argument("--adapter-url", help="the SVO adapter's base URL")
    parser.add_argument("--catalog-api-url", help="the model catalog API's base URL")
    parser.add_argument("--tapis-url", help="the Tapis base URL, to check that the app exists")
    parser.add_argument("--yes", action="store_true", help="with --live: go ahead after reading the targets")
    parser.add_argument("--reason", default="transcribe-recordings reviewed", help="kept with the approval's audit event")
    args = parser.parse_args()
    spec, flow = load()
    found = problems(spec, flow)
    if found:
        sys.exit("refused:\n  " + "\n  ".join(found))
    if args.live:
        live(spec, flow, args)
        return
    print("DRY RUN: nothing is sent. Both definitions pass the adapter's checks.\n")
    print("piece (Hasura insert object):\n" + json.dumps(to_object(spec), indent=2))
    print("\nflow (POST /flows body):\n" + json.dumps(flow, indent=2))


if __name__ == "__main__":
    main()
