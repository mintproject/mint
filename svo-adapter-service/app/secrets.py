"""Adapter-held secrets store (design: docs/design/2026-11-04-svo-adapter-secrets-store.md).

A model configuration declares the secrets it needs (``parameter_type="secret"``
catalog rows); the model's owner stores them encrypted in ``adapter.secret``;
the adapter resolves them at submit time and hands them to the composite model
task through ``GET /runs/{id}/credentials``. Nothing here is ever readable back
through an API: values exist in memory only inside ``put`` (to encrypt) and the
credentials endpoint (to decrypt and return).

Fernet has no associated-data parameter, so the encrypted JSON embeds the row's
binding tuple and ``open`` verifies it against the row after decrypting (the
``run_tokens.encrypt_run_token`` pattern): a ciphertext copied onto another row,
owner, configuration, name or version is refused.
"""
from __future__ import annotations

import contextvars
import json
import logging
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Protocol

from .config import settings
from .hasura import (
    ACTIVE_RUNS_BOUND, DELETE_SECRET, DELETE_SECRET_VERSIONS, DELETE_UNBOUND_SECRET, FIND_SECRET,
    GET_SECRET, GET_SECRET_CONFIGURATION, GET_SECRET_VERSION, INSERT_SECRET, INSERT_SECRET_EVENT,
    INSERT_SECRET_VERSION, LIST_OWNER_SECRETS, LIST_SECRET_ISSUED, LIST_USER_SECRETS,
    PURGE_SUPERSEDED_SECRET_VERSIONS, SECRET_VERSION_KEPT, TOUCH_SECRET, UPDATE_SECRET,
    USER_ACTIVE_RUN,
)

SCOPE_MODEL_OWNER = "model_owner"
SCOPE_USER = "user"  # a runner's own secret: configuration_id is always ""
# A piece owner's credential for the repository their pieces' code lives in
# (docs/design/2026-12-08-owner-credentials-for-flow-pieces.md). configuration_id is
# the repository (owner/name, lower case); every approved run of the owner's pieces
# whose code is in that repository uses it.
SCOPE_PIECE_OWNER = "piece_owner"
SOURCE_OWNER_ONLY = "owner_only"
SECRET_PARAMETER_TYPE = "secret"

NAME_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
FIELD_RE = re.compile(r"^[a-z0-9_]{1,32}$")
OWNER_UNSET_MESSAGE = "the model configuration has no owner; set owner_username before storing a secret"
ENV_KEY_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
MAX_FIELDS = 16
MAX_TOTAL_BYTES = 4096


class SecretError(Exception):
    """Storage failure; the message never carries a value or key material."""


class SecretValidationError(SecretError):
    pass


class SecretResolutionError(Exception):
    """A submit-time resolution failure, carrying the HTTP status and detail."""

    def __init__(self, status: int, detail: dict[str, Any]) -> None:
        super().__init__(detail.get("code", "SECRET_ERROR"))
        self.status = status
        self.detail = detail


# --------------------------------------------------------------------------
# Validation
# --------------------------------------------------------------------------

def pg_text_array(items) -> str:
    """Postgres array literal for a text[] column.

    Hasura exposes text[] as the ``_text`` scalar and rejects a JSON list
    ("A string is expected for type: _text"); the literal form is what the UI's
    toPgTextArray and the catalog registration scripts send too.
    """
    def q(x) -> str:
        return '"' + str(x).replace("\\", "\\\\").replace('"', '\\"') + '"'
    return "{" + ",".join(q(x) for x in items) + "}"


def text_array(value) -> list[str]:
    """Normalise a text[] value: Hasura returns a JSON list, the in-memory demo
    store (and a raw literal) may hold the ``{"a","b"}`` string."""
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x) for x in value]
    text = str(value).strip()
    if text.startswith("{") and text.endswith("}"):
        inner = text[1:-1]
        out, cur, quoted, esc = [], "", False, False
        for ch in inner:
            if esc:
                cur += ch; esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                quoted = not quoted
            elif ch == "," and not quoted:
                out.append(cur); cur = ""
            else:
                cur += ch
        if cur or inner.endswith(","):
            out.append(cur)
        return [x for x in out if x != ""] if inner else []
    return [text]

def validate_name(name: str) -> str:
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise SecretValidationError("secret name must match [a-z0-9_-]{1,64}")
    return name


def validate_fields(fields: dict[str, str]) -> dict[str, str]:
    """Field names ``[a-z0-9_]{1,32}``, at most 16, 4 KiB total, no NUL/newline.

    Returns the fields with spaces at either end of each value removed: they are
    never part of a key or an address, and sent along they make a server reject a
    key that looks right (a pasted " sk-..."). Store what this returns."""
    if not isinstance(fields, dict) or not fields:
        raise SecretValidationError("fields must be a non-empty object")
    if len(fields) > MAX_FIELDS:
        raise SecretValidationError(f"at most {MAX_FIELDS} fields are allowed")
    total = 0
    cleaned: dict[str, str] = {}
    for key, value in fields.items():
        if not isinstance(key, str) or not FIELD_RE.match(key):
            raise SecretValidationError("field names must match [a-z0-9_]{1,32}")
        if not isinstance(value, str):
            raise SecretValidationError(f"field {key!r} must be a non-empty string")
        if "\x00" in value or "\n" in value or "\r" in value:
            raise SecretValidationError(f"field {key!r} must not contain NUL or newlines")
        value = value.strip()
        if not value:
            raise SecretValidationError(f"field {key!r} must be a non-empty string")
        cleaned[key] = value
        total += len(key.encode()) + len(value.encode())
    if total > MAX_TOTAL_BYTES:
        raise SecretValidationError(f"fields exceed {MAX_TOTAL_BYTES} bytes in total")
    return cleaned


# --------------------------------------------------------------------------
# Encryption
# --------------------------------------------------------------------------
def secrets_configured() -> bool:
    """True when a dedicated key ring is set. Independent of the token keeper."""
    return bool(settings.secrets_encryption_key_list)


def _ring():
    from cryptography.fernet import Fernet, MultiFernet  # noqa: PLC0415

    keys = settings.secrets_encryption_key_list
    if not keys:
        raise SecretError("no secrets encryption key configured")
    return MultiFernet([Fernet(k.encode()) for k in keys])


def _binding(row: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(row["id"]), "scope": row["scope"], "owner": row["owner_username"],
            "name": row["name"], "configuration_id": row["configuration_id"],
            "version": int(row["version"])}


def seal(row: dict[str, Any], fields: dict[str, str]) -> str:
    """Ciphertext of ``fields`` bound to the identity tuple in ``row``."""
    payload = json.dumps({**_binding(row), "fields": fields}).encode()
    return _ring().encrypt(payload).decode("ascii")


def open_(row: dict[str, Any], ciphertext: str | None = None) -> dict[str, str]:
    """Inverse of ``seal``; every binding field must match the row."""
    from cryptography.fernet import InvalidToken  # noqa: PLC0415

    try:
        data = json.loads(_ring().decrypt((ciphertext or row["ciphertext"]).encode("ascii")).decode())
    except (InvalidToken, ValueError, TypeError, KeyError) as exc:
        raise SecretError("stored secret could not be decrypted") from exc
    if not isinstance(data, dict) or any(data.get(k) != v for k, v in _binding(row).items()):
        raise SecretError("stored secret does not belong to this row")
    fields = data.get("fields")
    if not isinstance(fields, dict):
        raise SecretError("stored secret is malformed")
    return {str(k): str(v) for k, v in fields.items()}


def _metadata(row: dict[str, Any]) -> dict[str, Any]:
    """The row without its ciphertext: all that any API ever returns.

    ``fields`` is normalised to a list whether it came back from Hasura (JSON
    list) or from the in-memory demo store (the array literal we sent).
    """
    out = {k: v for k, v in row.items() if k != "ciphertext"}
    if "fields" in out:
        out["fields"] = text_array(out.get("fields"))
    return out


# --------------------------------------------------------------------------
# Store
# --------------------------------------------------------------------------
class SecretStore(Protocol):
    async def put(self, *, scope: str, owner: str, name: str, configuration_id: str,
                  pinned_app_id: str, pinned_app_version: str,
                  fields: dict[str, str], actor: str, repository: str | None = None,
                  expires_at: str | None = None) -> dict[str, Any]: ...

    async def get(self, secret_id: str, version: int | None = None) -> tuple[dict[str, Any], dict[str, str]] | None: ...

    async def delete(self, row: dict[str, Any], *, actor: str, event: str = "deleted") -> None: ...


class FernetSecretStore:
    """Phase A backend: Fernet ciphertext in ``adapter.secret`` through Hasura."""

    def __init__(self, hasura) -> None:
        self._h = hasura

    async def find(self, scope: str, owner: str, name: str, configuration_id: str) -> dict[str, Any] | None:
        """Metadata row for an identity tuple; never decrypts."""
        rows = (await self._h.execute(FIND_SECRET, {
            "scope": scope, "owner": owner, "name": name, "cfg": configuration_id,
        }))["adapter_secret"]
        return rows[0] if rows else None

    async def put(self, *, scope, owner, name, configuration_id, pinned_app_id,
                  pinned_app_version, fields, actor, repository=None,
                  expires_at=None) -> dict[str, Any]:
        validate_name(name)
        fields = validate_fields(fields)
        existing = await self.find(scope, owner, name, configuration_id)
        now = datetime.now(tz=timezone.utc).isoformat()
        row = {
            "id": existing["id"] if existing else str(uuid.uuid4()),
            "scope": scope, "owner_username": owner, "name": name,
            "configuration_id": configuration_id,
            "version": int(existing["version"]) + 1 if existing else 1,
        }
        columns = {
            "pinned_app_id": pinned_app_id, "pinned_app_version": pinned_app_version,
            "ciphertext": seal(row, fields), "fields": pg_text_array(sorted(fields)),
            "acknowledged_at": now, "updated_at": now,
        }
        if scope == SCOPE_PIECE_OWNER:
            columns.update(repository=repository, expires_at=expires_at)
            if existing:
                # Runs already planned keep the version they bound: keep it readable
                # until the last of them ends. Before the live row changes, so a failure
                # here leaves the credential as it was.
                await self._retain(existing)
        if existing:
            saved = (await self._h.execute(UPDATE_SECRET, {
                "id": row["id"], "set": {"version": row["version"], **columns},
            }))["update_adapter_secret_by_pk"]
        else:
            saved = (await self._h.execute(INSERT_SECRET, {"obj": {
                **row, **columns,
                "configuration_ref": configuration_id if scope == SCOPE_MODEL_OWNER else None,
            }}))["insert_adapter_secret_one"]
        saved = _metadata(saved)
        await record_event(self._h, "replaced" if existing else "created", saved, actor=actor)
        return saved

    async def _retain(self, existing: dict[str, Any]) -> None:
        """Keep the current version's ciphertext as a superseded version."""
        row = (await self._h.execute(GET_SECRET, {"id": existing["id"]}))["adapter_secret_by_pk"]
        if not row:
            return
        await self._h.execute(INSERT_SECRET_VERSION, {"obj": {
            "secret_id": row["id"], "version": int(row["version"]), "ciphertext": row["ciphertext"],
            "fields": pg_text_array(text_array(row.get("fields"))),
            "superseded_at": datetime.now(tz=timezone.utc).isoformat()}})

    async def get(self, secret_id: str, version: int | None = None):
        """(row, decrypted fields) or None when the row is gone.

        With ``version``, the fields of that version: the live row's when it is the
        current one, else the retained superseded version (None when it was purged).
        The returned row is always the live one, so its version is the current one."""
        row = (await self._h.execute(GET_SECRET, {"id": secret_id}))["adapter_secret_by_pk"]
        if not row:
            return None
        if version is None or int(row["version"]) == int(version):
            fields = open_(row)
        else:
            old = (await self._h.execute(GET_SECRET_VERSION, {
                "id": secret_id, "version": int(version)}))["adapter_secret_version_by_pk"]
            if not old:
                return None
            fields = open_({**row, "version": int(version)}, old["ciphertext"])
        register_values(fields.values())
        return _metadata(row), fields

    async def readable(self, secret_id: str, version: int) -> bool:
        """Whether ``get(secret_id, version)`` would find the version: the row exists and
        is at it, or a retained copy of it is kept. Never decrypts."""
        found = await self._h.execute(SECRET_VERSION_KEPT, {"id": secret_id, "version": int(version)})
        live = found["adapter_secret_by_pk"]
        return bool(live) and (int(live["version"]) == int(version)
                               or found["adapter_secret_version_by_pk"] is not None)

    async def delete(self, row: dict[str, Any], *, actor: str, event: str = "deleted") -> None:
        """``event`` is ``deleted``, or ``revoked`` for an owner's emergency stop."""
        await self._h.execute(DELETE_SECRET, {"id": row["id"]})
        if row.get("scope") == SCOPE_PIECE_OWNER:
            await self._h.execute(DELETE_SECRET_VERSIONS, {"id": row["id"]})
        await record_event(self._h, event, row, actor=actor)

    async def delete_unbound(self, row: dict[str, Any], *, actor: str) -> bool:
        """Delete a piece_owner credential and its retained versions unless an active run
        is bound to any version of it. The check and the delete are one call, so a run
        cannot bind the credential between them. False when a run is bound."""
        deleted = (await self._h.execute(DELETE_UNBOUND_SECRET, {"id": row["id"]}))[
            "adapter_delete_unbound_secret"]
        if deleted:
            await record_event(self._h, "deleted", row, actor=actor)
        return bool(deleted)

    async def touch(self, secret_id: str) -> None:
        await self._h.execute(TOUCH_SECRET, {
            "id": secret_id, "at": datetime.now(tz=timezone.utc).isoformat()})


async def list_user_secrets(hasura, owner: str) -> list[dict[str, Any]]:
    """The caller's own ``user``-scope rows, metadata only, sorted by name."""
    rows = (await hasura.execute(LIST_USER_SECRETS, {"owner": owner}))["adapter_secret"]
    return [_metadata(r) for r in rows]


async def list_owner_secrets(hasura, owner: str) -> list[dict[str, Any]]:
    """The caller's own ``piece_owner`` rows, metadata only, sorted by repository and name."""
    rows = (await hasura.execute(LIST_OWNER_SECRETS, {"owner": owner}))["adapter_secret"]
    return [_metadata(r) for r in rows]


ACTIVE_RUN_LIMIT = 1000


def _bound_filter(secret_id: str, version: int | None) -> dict[str, Any]:
    item: dict[str, Any] = {"id": str(secret_id)}
    if version is not None:
        item["version"] = int(version)
    return {"steps": [{"secrets": [item]}]}


async def active_run_rows_bound(hasura, secret_id: str, version: int | None = None) -> list[dict[str, Any]]:
    """The runs, by anyone, still active whose steps are bound to this secret (to one
    version when given): id and Tapis ids, enough to reconcile them. Stored status, not
    live: a run that finished in Tapis counts until the poller closes it."""
    return (await hasura.execute(ACTIVE_RUNS_BOUND, {
        "contains": _bound_filter(secret_id, version), "limit": ACTIVE_RUN_LIMIT}))["adapter_workflow_run"]


async def active_runs_bound(hasura, secret_id: str, version: int | None = None) -> list[str]:
    """Ids of the runs, by anyone, still active whose steps are bound to this secret
    (to one version when given). Stored status, see ``active_run_rows_bound``."""
    return [r["id"] for r in await active_run_rows_bound(hasura, secret_id, version)]


async def issued_events(hasura, secret_id: str, limit: int = 50) -> list[dict[str, Any]]:
    """When a credential was handed to a step: run id, time and version. Not who ran it."""
    return (await hasura.execute(LIST_SECRET_ISSUED, {"id": secret_id, "limit": limit}))["adapter_secret_event"]


async def purge_superseded(hasura) -> int:
    """Delete each superseded version no active run is bound to any more. Returns the
    number deleted. A version with a run still bound stays, whatever its age, and so does
    one that is still live. The check and the delete are one call, so a run cannot bind
    a version between them."""
    return len((await hasura.execute(PURGE_SUPERSEDED_SECRET_VERSIONS))[
        "adapter_purge_superseded_secret_versions"])


async def user_active_runs(hasura, username: str) -> list[dict[str, Any]]:
    """The runs ``username`` submitted that are still ``submitting`` or ``running``, as
    stored. (Stored, not live: a run Tapis finished days ago stays here until something
    reconciles it, see poller.reconcile_open_runs.)"""
    return (await hasura.execute(USER_ACTIVE_RUN, {"user": username}))["adapter_workflow_run"]


async def record_event(hasura, event: str, row: dict[str, Any], *, run_id: str | None = None,
                       actor: str = "system", token_kind: str | None = None,
                       version: int | None = None) -> None:
    """Insert-only audit trail; carries ids and names, never a value."""
    await hasura.execute(INSERT_SECRET_EVENT, {"obj": {
        "secret_id": row.get("id"), "scope": row.get("scope"),
        "owner_username": row.get("owner_username"), "name": row.get("name"),
        "configuration_id": row.get("configuration_id"), "event": event,
        "run_id": run_id, "actor": actor, "actor_token_kind": token_kind,
        "secret_version": version if version is not None else row.get("version"),
    }})


async def rotate_all(hasura, *, apply: bool) -> dict[str, int]:
    """Re-encrypt every row under the ring's first key (``MultiFernet.rotate``).

    Every row is decrypted and its binding verified first, so a corrupt row is
    counted, not silently carried. Dry-run counts only. Returns
    ``{"rows", "rotated", "failed"}``.
    """
    from .hasura import LIST_SECRETS  # noqa: PLC0415

    rows = (await hasura.execute(LIST_SECRETS, {}))["adapter_secret"]
    counts = {"rows": len(rows), "rotated": 0, "failed": 0}
    ring = _ring()
    for row in rows:
        try:
            open_(row)
            if apply:
                rotated = ring.rotate(row["ciphertext"].encode("ascii")).decode("ascii")
                await hasura.execute(UPDATE_SECRET, {"id": row["id"], "set": {"ciphertext": rotated}})
                await record_event(hasura, "replaced", row, actor="rotate")
            counts["rotated"] += 1
        except SecretError:
            counts["failed"] += 1
    return counts


# --------------------------------------------------------------------------
# Catalog declarations and resolution
# --------------------------------------------------------------------------
@dataclass
class Declaration:
    name: str
    env: dict[str, str]  # field -> env key
    source: str = SOURCE_OWNER_ONLY

    @property
    def fields(self) -> list[str]:
        return sorted(self.env)


def parse_declarations(configuration: dict[str, Any] | None) -> list[Declaration]:
    """``parameter_type == "secret"`` rows: label = name, ``has_accepted_values``
    = ``field=ENV_KEY`` entries. Phase A: every source is ``owner_only``."""
    out: list[Declaration] = []
    for wrapper in (configuration or {}).get("parameters") or []:
        param = wrapper.get("parameter") or wrapper
        if param.get("parameter_type") != SECRET_PARAMETER_TYPE:
            continue
        label = str(param.get("label") or "")
        invalid = lambda why: SecretResolutionError(422, {  # noqa: E731
            "code": "SECRET_DECLARATION_INVALID",
            "message": f"secret parameter {label!r}: {why}"})
        if not NAME_RE.match(label):
            raise invalid("label must match [a-z0-9_-]{1,64}")
        env: dict[str, str] = {}
        for entry in param.get("has_accepted_values") or []:
            field_name, sep, env_key = str(entry).partition("=")
            if not sep or not FIELD_RE.match(field_name) or not ENV_KEY_RE.match(env_key):
                raise invalid("has_accepted_values entries must be field=ENV_KEY")
            env[field_name] = env_key
        if not env:
            raise invalid("has_accepted_values must map at least one field")
        out.append(Declaration(label, env, SOURCE_OWNER_ONLY))
    return out


@dataclass
class Resolution:
    bound: list[dict[str, Any]] = field(default_factory=list)  # {id, version, name, env, app}
    missing: list[dict[str, Any]] = field(default_factory=list)
    mismatched: list[dict[str, Any]] = field(default_factory=list)  # secret rows
    incomplete: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not (self.missing or self.mismatched or self.incomplete)

    def raise_if_failed(self) -> None:
        if self.mismatched:
            raise SecretResolutionError(403, {
                "code": "SECRET_APP_MISMATCH",
                "message": "a stored secret is pinned to a different Tapis app than this "
                           "configuration now runs; the owner must store it again",
                "names": [r["name"] for r in self.mismatched]})
        if self.incomplete:
            raise SecretResolutionError(422, {
                "code": "SECRET_FIELDS_INCOMPLETE",
                "message": "a stored secret lacks fields the configuration maps to the app",
                "names": self.incomplete})
        if self.missing:
            raise SecretResolutionError(422, {
                "code": "SECRET_REQUIRED",
                "message": "this model needs credentials provided by the model owner",
                "missing": self.missing})


def check_required_hint(required: Any, declarations: list[Declaration]) -> None:
    """The EM's ``required_secrets`` is a hint; its names must be a subset of the catalog's."""
    if required in (None, [], ()):
        return
    names = {d.name for d in declarations}
    hinted = {str(r.get("name")) for r in required if isinstance(r, dict)} if isinstance(required, list) else None
    if hinted is None or not hinted <= names:
        raise SecretResolutionError(422, {
            "code": "SECRET_DECLARATION_MISMATCH",
            "message": "required_secrets must be a subset of the configuration's secret declarations"})


async def fetch_configuration(hasura, configuration_id: str) -> dict[str, Any] | None:
    return (await hasura.execute(GET_SECRET_CONFIGURATION, {"id": configuration_id}))[
        "modelcatalog_configuration_by_pk"]


async def resolve(store: FernetSecretStore, configuration: dict[str, Any],
                  declarations: list[Declaration], job_definition: dict[str, Any]) -> Resolution:
    """Resolve each declaration to its stored row without decrypting anything."""
    result = Resolution()
    owner = configuration.get("owner_username")
    if declarations and not owner:
        raise SecretResolutionError(422, {"code": "SECRET_OWNER_UNSET", "message": OWNER_UNSET_MESSAGE})
    app = (str(job_definition.get("appId") or ""), str(job_definition.get("appVersion") or ""))
    for decl in declarations:
        row = await store.find(SCOPE_MODEL_OWNER, owner, decl.name, configuration["id"]) if owner else None
        if row is None:
            result.missing.append({"name": decl.name, "source": decl.source, "fields": decl.fields})
        elif (row.get("pinned_app_id"), str(row.get("pinned_app_version"))) != app:
            result.mismatched.append(row)
        elif not set(decl.env) <= set(text_array(row.get("fields"))):
            result.incomplete.append(decl.name)
        else:
            result.bound.append({"id": str(row["id"]), "version": int(row["version"]),
                                 "name": decl.name, "env": decl.env,
                                 "app": f"{app[0]}@{app[1]}"})
    return result


# --------------------------------------------------------------------------
# By-value redaction
# --------------------------------------------------------------------------
_scrub_values: contextvars.ContextVar[frozenset[str] | None] = contextvars.ContextVar(
    "svo_adapter_scrub_values", default=None)


def register_values(values) -> None:
    """Remember decrypted values for this request so any text that would carry
    one (log record, error message) is scrubbed. Values under 4 chars are
    skipped: replacing them would shred unrelated text."""
    current = _scrub_values.get() or frozenset()
    _scrub_values.set(current | {v for v in values if isinstance(v, str) and len(v) >= 4})


def scrub_text(text: str) -> str:
    values = _scrub_values.get()
    if not values:
        return text
    for value in sorted(values, key=len, reverse=True):
        text = text.replace(value, "[redacted]")
    return text


class ValueScrubber:
    """Request-scoped scrubber facade over the shared context variable."""

    register = staticmethod(register_values)
    scrub = staticmethod(scrub_text)

    @staticmethod
    def clear() -> None:
        _scrub_values.set(None)


_factory_installed = False


def install_log_scrubber() -> None:
    """Scrub registered values out of every log record created afterwards.

    A record factory (not a handler filter) so it covers every logger and
    handler, including ones added later by the server.
    """
    global _factory_installed
    if _factory_installed:
        return
    base = logging.getLogRecordFactory()

    def factory(*args, **kwargs):
        record = base(*args, **kwargs)
        if _scrub_values.get():
            record.msg = scrub_text(record.getMessage())
            record.args = None
        return record

    logging.setLogRecordFactory(factory)
    _factory_installed = True
