#!/usr/bin/env python3
"""Set ``replaced_by`` on configurations that were retired before the link existed.

Each entry of the mapping file names a retired configuration and the one that
replaced it: ``[{"from": "<id>", "to": "<id>"}, ...]``. The mapping is explicit,
taken from the registration results, never guessed from sibling versions (see
docs/design/2026-12-10-update-retired-thread-models.md, section 6).

It runs through the catalog API with the owner's token, so the catalog's own
ownership rules apply, and the database trigger checks the owner and software
rule once more. The token is read from the TAPIS_TOKEN environment variable and is
never printed.

Without ``--apply`` it only reads and prints the plan (``--dry-run`` is the
default). With ``--apply`` it PUTs ``replacedBy`` and nothing else on each row that
needs it, and appends one JSON line per changed row to ``--log``.

Revert: the log holds each row's previous value (always empty today, since a
non-empty link is skipped). The REST PUT cannot clear a value, so clear a mistaken
link with the admin GraphQL API:
``update_modelcatalog_configuration_by_pk(pk_columns: {id: ...}, _set: {replaced_by: null})``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

ID_PREFIX = "https://w3id.org/okn/i/mint/"
MAX_HOPS = 10


def full_id(value: str) -> str:
    return value if value.startswith(("http://", "https://")) else f"{ID_PREFIX}{value}"


def first(value):
    """The API wraps a scalar in a list: [x] -> x."""
    if isinstance(value, list):
        return value[0] if value else None
    return value


def parse_mapping(raw) -> list[tuple[str, str]]:
    """The mapping as full-id pairs; refuses anything malformed or repeated."""
    if not isinstance(raw, list) or not raw:
        raise ValueError("the mapping must be a non-empty list of {\"from\", \"to\"} objects")
    pairs: list[tuple[str, str]] = []
    seen: set[str] = set()
    for index, entry in enumerate(raw):
        if (not isinstance(entry, dict) or set(entry) != {"from", "to"}
                or not all(isinstance(entry[key], str) and entry[key] for key in ("from", "to"))):
            raise ValueError(f"entry {index} must be an object with a text \"from\" and \"to\"")
        old, new = full_id(entry["from"]), full_id(entry["to"])
        if old == new:
            raise ValueError(f"entry {index} replaces a configuration with itself")
        if old in seen:
            raise ValueError(f"entry {index}: {old} appears as \"from\" more than once")
        seen.add(old)
        pairs.append((old, new))
    return pairs


def find_cycle(pairs: list[tuple[str, str]]) -> list[str] | None:
    """A cycle across the whole mapping, as the ids along it, or None."""
    link = dict(pairs)
    for start in link:
        path = [start]
        node = link.get(start)
        while node is not None:
            if node in path:
                return path[path.index(node):] + [node]
            path.append(node)
            node = link.get(node)
    return None


def chain_end(start: str, link: dict[str, str]) -> tuple[str, int]:
    """Follow the mapping from ``start``; returns the last id and the hops taken."""
    node, hops = start, 0
    while node in link and hops < MAX_HOPS:
        node = link[node]
        hops += 1
    return node, hops


def check_pair(old: dict, new: dict, to_id: str) -> tuple[str, str | None]:
    """Decide one pair from the two rows as ``summarize`` describes them.

    Returns ("skip", why), ("refuse", why) or ("set", None). Owner is compared only
    when the API exposed it for both rows; the catalog and the database trigger
    enforce it either way.
    """
    if old.get("owner") is not None and new.get("owner") is not None and old["owner"] != new["owner"]:
        return "refuse", "the two configurations have different owners"
    if old["software"] != new["software"] or old["software"] is None:
        return "refuse", "the two configurations are not of the same software"
    if old["replaced_by"] == to_id:
        return "skip", "already set"
    if old["replaced_by"]:
        return "refuse", f"already replaced by {old['replaced_by']}"
    return "set", None


def summarize(config: dict, software_of_version) -> dict:
    """The few facts the checks need, from a GET of a configuration."""
    version = first(config.get("softwareVersion"))
    version_id = version.get("id") if isinstance(version, dict) else version
    owner = first(config.get("ownerUsername"))
    return {
        "id": config.get("id"),
        "owner": owner,
        "software": software_of_version(version_id) if version_id else None,
        "replaced_by": (lambda value: value.get("id") if isinstance(value, dict) else value)(
            first(config.get("replacedBy"))
        ),
    }


class Catalog:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.token = token
        self._software: dict[str, str | None] = {}

    def _call(self, method: str, path: str, body=None):
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(
            f"{self.base}{path}",
            data=data,
            method=method,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = response.read()
            return json.loads(payload) if payload else {}

    def configuration(self, config_id: str) -> dict | None:
        try:
            return self._call("GET", f"/modelconfigurations/{urllib.parse.quote(config_id, safe='')}")
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            raise

    def software_of_version(self, version_id: str) -> str | None:
        if version_id not in self._software:
            try:
                version = self._call("GET", f"/softwareversions/{urllib.parse.quote(version_id, safe='')}")
                self._software[version_id] = first(version.get("softwareId"))
            except urllib.error.HTTPError as error:
                if error.code != 404:
                    raise
                self._software[version_id] = None
        return self._software[version_id]

    def set_replaced_by(self, config_id: str, to_id: str) -> None:
        self._call("PUT", f"/modelconfigurations/{urllib.parse.quote(config_id, safe='')}",
                   {"replacedBy": [to_id]})


def plan(pairs: list[tuple[str, str]], catalog: Catalog) -> list[dict]:
    """One decision per pair, with the chain end each ``from`` resolves to."""
    link = dict(pairs)
    cycle = find_cycle(pairs)
    decisions = []
    for old_id, new_id in pairs:
        end, hops = chain_end(old_id, link)
        decision = {"from": old_id, "to": new_id, "chain_end": end, "hops": hops,
                    "action": "refuse", "why": None, "previous": None}
        decisions.append(decision)
        if cycle and old_id in cycle:
            decision["why"] = "the mapping has a cycle: " + " -> ".join(cycle)
            continue
        old_row, new_row = catalog.configuration(old_id), catalog.configuration(new_id)
        if old_row is None or new_row is None:
            decision["why"] = f"{old_id if old_row is None else new_id} does not exist"
            continue
        old = summarize(old_row, catalog.software_of_version)
        new = summarize(new_row, catalog.software_of_version)
        decision["action"], decision["why"] = check_pair(old, new, new_id)
        decision["previous"] = old["replaced_by"]
    return decisions


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--mapping", required=True, help="JSON file: a list of {\"from\": id, \"to\": id}")
    parser.add_argument("--api", required=True, help="catalog API base URL, e.g. https://host/v2.0.0")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="read and print the plan (the default)")
    mode.add_argument("--apply", action="store_true", help="write replacedBy on each row that needs it")
    parser.add_argument("--log", help="file that receives one JSON line per changed row (needed with --apply)")
    args = parser.parse_args(argv)

    token = os.environ.get("TAPIS_TOKEN", "")
    if not token:
        print("set TAPIS_TOKEN to the owner's Tapis token", file=sys.stderr)
        return 2
    if args.apply and not args.log:
        print("--apply needs --log", file=sys.stderr)
        return 2
    try:
        with open(args.mapping, encoding="utf-8") as handle:
            pairs = parse_mapping(json.load(handle))
    except (OSError, ValueError) as error:
        print(f"mapping: {error}", file=sys.stderr)
        return 2

    catalog = Catalog(args.api, token)
    try:
        decisions = plan(pairs, catalog)
    except urllib.error.URLError as error:
        print(f"the catalog could not be read: {error}", file=sys.stderr)
        return 1

    for decision in decisions:
        print(f"{decision['action'].upper():6} {decision['from']} -> {decision['to']}"
              f"  (chain end {decision['chain_end']}, {decision['hops']} hop(s))"
              + (f"  [{decision['why']}]" if decision["why"] else ""))
    refused = [d for d in decisions if d["action"] == "refuse"]
    todo = [d for d in decisions if d["action"] == "set"]
    print(f"{len(todo)} to set, {len(decisions) - len(todo) - len(refused)} already set, {len(refused)} refused")
    if refused:
        print("nothing is written while any pair is refused", file=sys.stderr)
        return 1
    if not args.apply:
        print("dry run: nothing written (use --apply)")
        return 0

    with open(args.log, "a", encoding="utf-8") as log:
        for decision in todo:
            try:
                catalog.set_replaced_by(decision["from"], decision["to"])
            except urllib.error.HTTPError as error:
                print(f"{decision['from']}: the catalog answered {error.code}; stopping", file=sys.stderr)
                return 1
            log.write(json.dumps({
                "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "id": decision["from"],
                "replaced_by": decision["to"],
                "previous": decision["previous"],
            }) + "\n")
            log.flush()
    print(f"set {len(todo)} row(s); logged to {args.log}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
