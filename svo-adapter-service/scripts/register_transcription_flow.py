"""Register the transcribe-recordings app piece and the "Transcribe only" flow.

Dry run by default: validates the definitions with the adapter's own checks and prints
the payloads. Nothing is sent. ``--live`` sends them, in this order, each with its own
credential from the environment (all three are required before anything is sent):

1. the piece, upserted into the catalog through Hasura   (MINT_HASURA_ADMIN_SECRET)
2. the adapter registry synced from the catalog, then the piece's app approved for its
   exact app id and version through the admin route       (SVO_ADAPTER_ADMIN_ROUTE_SECRET)
3. the flow, posted to the catalog API as the registering user (TAPIS_TOKEN)

Design: docs/design/2026-12-02-transcription-flow-step.md, Phase 3.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("SVO_ADAPTER_DEMO_MODE", "1")  # the checks below are pure; no live settings needed

from register_existing_etl_pieces import MUTATION, to_object  # noqa: E402

from app import app_approval, flow_graph  # noqa: E402

EXAMPLES = SERVICE / "examples"
PIECE_FILE = EXAMPLES / "transcribe_recordings_piece.json"
FLOW_FILE = EXAMPLES / "transcribe_only_flow.json"
CREDENTIALS = ("MINT_HASURA_ADMIN_SECRET", "SVO_ADAPTER_ADMIN_ROUTE_SECRET", "TAPIS_TOKEN")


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
    piece = {"contracts": contracts}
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


def _send(url: str, method: str, body: dict | None, headers: dict) -> dict:
    request = urllib.request.Request(
        url, json.dumps(body).encode() if body is not None else None,
        {"Content-Type": "application/json", **headers}, method=method)
    with urllib.request.urlopen(request) as response:
        return json.load(response)


def live(spec: dict, flow: dict, args: argparse.Namespace) -> None:
    missing = [name for name in CREDENTIALS if not os.environ.get(name)]
    urls = {"--hasura-endpoint": args.hasura_endpoint, "--adapter-url": args.adapter_url,
            "--catalog-api-url": args.catalog_api_url}
    missing += [name for name, value in urls.items() if not value]
    if missing:
        sys.exit(f"--live needs: {', '.join(missing)}. Nothing was sent.")
    row = to_object(spec)
    result = _send(args.hasura_endpoint, "POST", {"query": MUTATION, "variables": {"object": row}},
                   {"x-hasura-admin-secret": os.environ["MINT_HASURA_ADMIN_SECRET"]})
    if result.get("errors"):
        raise RuntimeError(result["errors"])
    print(f"REGISTERED piece {row['id']}")
    admin = {"X-Admin-Secret": os.environ["SVO_ADAPTER_ADMIN_ROUTE_SECRET"]}
    base = args.adapter_url.rstrip("/")
    _send(f"{base}/admin/sync-from-mint", "POST", None, admin)
    print("SYNCED adapter registry")
    approval = _send(f"{base}/admin/transform-spec-app-approval", "PUT", {
        "spec_id": row["id"], "approved": True,
        "tapis_app_id": spec["tapis_app_id"], "app_version": spec["app_version"]}, admin)
    print(f"APPROVED {approval['approved_app_id']} {approval['approved_app_version']}")
    created = _send(f"{args.catalog_api_url.rstrip('/')}/flows", "POST", flow,
                    {"Authorization": f"Bearer {os.environ['TAPIS_TOKEN']}"})
    print(f"REGISTERED flow {json.dumps(created)[:300]}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="validate and print the payloads (the default)")
    mode.add_argument("--live", action="store_true", help="send them; needs the credentials in the environment")
    parser.add_argument("--hasura-endpoint", help="the catalog's GraphQL endpoint")
    parser.add_argument("--adapter-url", help="the SVO adapter's base URL")
    parser.add_argument("--catalog-api-url", help="the model catalog API's base URL")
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
