"""A piece owner's credential for the repository the piece's code lives in.

Design: docs/design/2026-12-08-owner-credentials-for-flow-pieces.md.

A secret declaration may carry ``source: owner``. The credential is then not the
runner's: it is one the piece's owner stored once (scope ``piece_owner`` in
``app/secrets.py``), keyed by owner, name and the GitHub repository (``owner/name``)
it may read. Every run of an approved piece of that owner whose source names that
repository uses it. Delivery to the step is the runner path's, unchanged: the step
wrapper fetches the values and merges them into its task inputs.

Nothing here reads or writes a value. The rules here decide whether a stored row may
be bound to a step (at plan and submit) and handed to it (at fetch), and what the
owner and the runner are told.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Iterable

from . import step_secrets, stored_source
from .secrets import SCOPE_PIECE_OWNER, SecretValidationError, text_array
from .step_secrets import StepSecretError

# The repository a piece's code is downloaded from, as the stored source names it:
# an address on GitHub's API, archive or raw hosts, or a plain github.com address.
_SOURCE_REPOSITORY = re.compile(
    r"(?:api\.github\.com/repos|codeload\.github\.com|raw\.githubusercontent\.com|github\.com)"
    r"/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})")
_OWNER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
# What a GitHub token looks like: nothing that could end a header line or escape it.
TOKEN_RE = re.compile(r"^[A-Za-z0-9_.-]{20,255}$")
TOKEN_FIELD = "token"
# Classic GitHub tokens (personal, OAuth, user-to-server, server-to-server, refresh) cannot
# be limited to one repository or to read-only contents; only fine-grained tokens can.
CLASSIC_TOKEN_PREFIXES = ("ghp_", "gho_", "ghu_", "ghs_", "ghr_")
CLASSIC_TOKEN_MESSAGE = ("this is a classic GitHub token, which cannot be limited to one repository or to "
                         "read-only contents; create a fine-grained token for this repository instead")


def is_classic_token(token: str) -> bool:
    return token.strip().startswith(CLASSIC_TOKEN_PREFIXES)

WARN_DAYS = 14


def normalize_repository(text: Any) -> str:
    """``owner/name`` in lower case (GitHub ignores case), or a validation error."""
    owner, slash, name = text.partition("/") if isinstance(text, str) else ("", "", "")
    name = name[:-4] if name.endswith(".git") else name
    if not (slash and _OWNER_RE.fullmatch(owner) and _NAME_RE.fullmatch(name) and name not in (".", "..")):
        raise SecretValidationError("the repository is written owner/name")
    return f"{owner}/{name}".lower()


def repository_of_source(source: str | None) -> str | None:
    """The one repository a piece's stored source downloads from, or None when it
    names none or more than one (then no credential may be bound to it)."""
    found: set[str] = set()
    for owner, name in _SOURCE_REPOSITORY.findall(source or ""):
        try:
            found.add(normalize_repository(f"{owner}/{name}"))
        except SecretValidationError:
            continue
    return next(iter(found)) if len(found) == 1 else None


def _expired(row: dict[str, Any], now: datetime | None = None) -> bool:
    text = row.get("expires_at")
    if not text:
        return False
    try:
        at = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return False
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return at <= (now or datetime.now(tz=timezone.utc))


def days_left(row: dict[str, Any], now: datetime | None = None) -> int | None:
    """Whole days until the credential expires (negative once it has), or None for one
    that does not expire."""
    text = row.get("expires_at")
    if not text:
        return None
    try:
        at = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return (at - (now or datetime.now(tz=timezone.utc))).days


def _refuse(status: int, code: str, message: str, **more: Any) -> StepSecretError:
    return StepSecretError(status, {"code": code, "message": message, **more})


MISSING_MESSAGE = ("this flow needs a credential the piece owner provides, and the piece owner has not "
                   "provided it yet; ask the owner of the piece")


def provided(row: dict[str, Any] | None, need: dict[str, Any]) -> bool:
    """A usable stored credential: present, covering the needed fields, not expired."""
    return bool(row) and set(need["fields"]) <= set(text_array(row.get("fields"))) and not _expired(row)


async def find_row(store, spec: dict[str, Any], name: str) -> dict[str, Any] | None:
    """The owner's stored credential for this piece: its owner, the declared name and the
    repository its source names. None when the source names no single repository."""
    repository = repository_of_source(stored_source.stored_source(spec))
    owner = spec.get("owner_username")
    if not (repository and owner):
        return None
    return await store.find(SCOPE_PIECE_OWNER, owner, name, repository)


def binding_of(row: dict[str, Any], spec: dict[str, Any]) -> dict[str, Any]:
    """What the plan and the run record about an owner credential: ids and hashes only."""
    return {"scope": SCOPE_PIECE_OWNER, "id": str(row["id"]), "version": int(row["version"]),
            "owner": row["owner_username"], "spec_id": spec.get("id"),
            "repository": row.get("repository"), "approval_sha256": stored_source.approval_sha256(spec)}


async def plan_listing(store, steps: list[dict[str, Any]],
                       registry: Iterable[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """What a flow plan says about the credentials its pieces take from their owners.

    ``(listed, bindings)``: each credential's piece, steps and whether the owner has
    provided it (no name, no field: the runner can do nothing about it), and the
    bindings of those that are, keyed ``<spec id>:<name>``. The runner is told only
    that the owner provides it."""
    by_id = {str(spec.get("id")): spec for spec in registry}
    listed: list[dict[str, Any]] = []
    bindings: dict[str, dict[str, Any]] = {}
    for key, need in step_secrets.owner_needs(steps).items():
        spec = by_id.get(str(need["spec_id"]))
        row = await find_row(store, spec, need["name"]) if spec else None
        ready = bool(spec) and stored_source.is_approved(spec) and provided(row, need)
        listed.append({"piece": need["piece"], "steps": need["steps"], "provided": ready})
        if ready:
            bindings[key] = binding_of(row, spec)
    return listed, bindings


async def resolve(store, steps: list[dict[str, Any]], registry: Iterable[dict[str, Any]],
                  submitter: str, recorded: dict[str, Any], *,
                  rebind: bool = False) -> dict[str, dict[str, Any]]:
    """Bind the piece owners' credentials to the steps of a run, or refuse.

    For each: the piece is approved as it is now and the submitter may run it; its
    source names one repository; the owner's row for that repository exists, covers the
    fields, has not expired and is the version the plan recorded. Returns the bindings
    by ``<spec id>:<name>``; ids, versions and hashes, never a value. A refusal names no
    value and no field.

    ``rebind`` is for resuming a paused flow: the owner may have replaced the credential
    while it was paused, and the resumed segment then takes the current version. The
    credential's owner and the piece's approval must still be what the plan recorded."""
    by_id = {str(spec.get("id")): spec for spec in registry}
    out: dict[str, dict[str, Any]] = {}
    for key, need in step_secrets.owner_needs(steps).items():
        spec = by_id.get(str(need["spec_id"]))
        if spec is None or not stored_source.is_approved(spec):
            raise _refuse(422, "PIECE_OWNER_PIECE_NOT_APPROVED",
                          "a piece that uses a credential its owner provides must be approved as it is now",
                          step=need["steps"][0])
        if stored_source.decision(spec, submitter, ()) not in ("own", "approved"):
            raise _refuse(403, "STORED_SOURCE_NOT_PERMITTED",
                          "you may not run this piece", step=need["steps"][0])
        if repository_of_source(stored_source.stored_source(spec)) is None:
            raise _refuse(422, "PIECE_OWNER_REPOSITORY_MISMATCH",
                          "the piece's source does not name exactly one repository, so no credential "
                          "can be used for it", step=need["steps"][0])
        row = await find_row(store, spec, need["name"])
        if row is not None and _expired(row):
            raise _refuse(422, "PIECE_OWNER_CREDENTIAL_EXPIRED",
                          "the credential the piece owner provided has expired; the owner must replace it",
                          step=need["steps"][0])
        if not provided(row, need):
            raise _refuse(422, "PIECE_OWNER_CREDENTIAL_MISSING", MISSING_MESSAGE, step=need["steps"][0])
        bound = binding_of(row, spec)
        was = recorded.get(key) or {}
        # No record at all means the credential was stored after the plan: plan again.
        compared = ("scope", "owner", "approval_sha256") if rebind else (
            "scope", "id", "version", "owner", "approval_sha256")
        if any(was.get(field) != bound[field] for field in compared):
            raise _refuse(409, "PIECE_OWNER_CREDENTIAL_CHANGED",
                          "the credential or the piece changed after the flow was planned; plan again",
                          step=need["steps"][0])
        out[key] = bound
    return out


async def check_still_readable(store, bound_steps: list[dict[str, Any]]) -> None:
    """Refuse a run whose bound owner credential can no longer be read at its version.

    Called right after the run row is written. Before it, nothing kept the version: the
    owner's purge or delete could take it between ``resolve`` and the row. From the row
    on, both keep it, so a version read here is still there when the step fetches it."""
    for entry in bound_steps:
        for item in entry["secrets"]:
            if item.get("scope") == SCOPE_PIECE_OWNER and not await store.readable(item["id"], item["version"]):
                raise _refuse(409, "PIECE_OWNER_CREDENTIAL_CHANGED",
                              "the credential the piece owner provides changed while the run was "
                              "submitted; plan again", step=entry["step"])


def bound_item(declaration: dict[str, Any], binding: dict[str, Any]) -> dict[str, Any]:
    """One declaration's entry in a step's ``bound_secrets``."""
    return {"id": binding["id"], "version": binding["version"], "name": declaration["name"],
            "env": declaration["env"], "scope": binding["scope"], "owner": binding["owner"],
            "spec_id": binding["spec_id"], "repository": binding["repository"],
            "approval_sha256": binding["approval_sha256"],
            **({"optional": declaration["optional"]} if declaration.get("optional") else {})}


def check_at_fetch(item: dict[str, Any], row: dict[str, Any], spec: dict[str, Any] | None,
                   caller: str) -> str | None:
    """Why a bound owner credential may not be handed to the step now, as a code; None when it may.

    The spec is read as the runner sees it. Delivery is authorised only for a piece that is
    still approved as it was when planned, still owned by the credential's owner, still
    in the repository the credential is for, and still runnable by the submitter."""
    if (row.get("scope") != SCOPE_PIECE_OWNER or row.get("name") != item.get("name")
            or row.get("configuration_id") != item.get("repository")
            or row.get("repository") != item.get("repository")
            or row.get("owner_username") != item.get("owner")):
        return "PIECE_OWNER_CREDENTIAL_CHANGED"
    if spec is None or not stored_source.is_approved(spec):
        return "PIECE_OWNER_APPROVAL_CHANGED"
    if stored_source.approval_sha256(spec) != item.get("approval_sha256"):
        return "PIECE_OWNER_APPROVAL_CHANGED"
    if spec.get("owner_username") != row.get("owner_username"):
        return "PIECE_OWNER_CREDENTIAL_CHANGED"
    if repository_of_source(stored_source.stored_source(spec)) != row.get("repository"):
        return "PIECE_OWNER_REPOSITORY_MISMATCH"
    if stored_source.decision(spec, caller, ()) not in ("own", "approved"):
        return "STORED_SOURCE_NOT_PERMITTED"
    return None


def summary(row: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """The owner's view of one credential: names and dates, never a value."""
    left = days_left(row, now)
    return {"name": row["name"], "repository": row.get("repository"),
            "fields": text_array(row.get("fields")), "version": row["version"],
            "created_at": row.get("created_at"), "updated_at": row.get("updated_at"),
            "last_used_at": row.get("last_used_at"), "expires_at": row.get("expires_at"),
            "expires_in_days": left, "expired": _expired(row, now),
            "expiry_warning": warning_of(left)}


def warning_of(left: int | None) -> str | None:
    """``expires_today`` on the day, ``expires_soon`` within ``WARN_DAYS`` before it,
    ``expired`` after it; None otherwise. Shown to the owner in DYNAMO only."""
    if left is None:
        return None
    if left < 0:
        return "expired"
    if left == 0:
        return "expires_today"
    return "expires_soon" if left <= WARN_DAYS else None


def owner_declarations(spec: dict[str, Any]) -> list[dict[str, Any]]:
    """The owner-source entries of a piece's declared secrets."""
    return [d for d in step_secrets.declared_secrets(spec) if step_secrets.is_owner_secret(d)]


async def credential_status(store, spec: dict[str, Any], *, now: datetime | None = None) -> list[dict[str, Any]]:
    """For an approval page: each owner credential the piece declares, the repository its
    source names, and whether the owner has provided it. No value."""
    repository = repository_of_source(stored_source.stored_source(spec))
    out = []
    for declaration in owner_declarations(spec):
        row = await find_row(store, spec, declaration["name"])
        out.append({"name": declaration["name"], "label": declaration.get("label"), "repository": repository,
                    "provided": provided(row, {"fields": sorted(
                        set(declaration["env"].values()) - set(declaration.get("optional") or []))}),
                    **({"expires_at": row.get("expires_at"), "version": row["version"],
                        "expiry_warning": warning_of(days_left(row, now))} if row else {})})
    return out
