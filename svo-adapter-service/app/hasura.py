"""Thin async Hasura GraphQL client.

Reads use the admin secret. Writes triggered by an end user forward that user's
bearer token (JWT), matching the model-catalog-api convention:
  - read operations use admin secret
  - write operations forward the user's JWT
"""
from __future__ import annotations

from typing import Any

import httpx

from .config import settings


class HasuraError(RuntimeError):
    pass


def get_client(bearer_token: str | None = None):
    """Return the metadata client: the in-memory demo store when demo_mode is on,
    otherwise a real Hasura GraphQL client. Both expose ``execute``."""
    if settings.demo_mode:
        from .store import InMemoryHasura
        return InMemoryHasura(bearer_token)
    return HasuraClient(bearer_token)


class HasuraClient:
    def __init__(self, bearer_token: str | None = None, *, user_scoped: bool = False) -> None:
        self._bearer = bearer_token
        self._user_scoped = user_scoped

    def as_user(self) -> "HasuraClient":
        """A client that reads as the caller, so Hasura's own select permissions
        decide which rows come back. It never sends the admin secret; with no
        bearer token Hasura treats the request as anonymous. Returns this client
        unchanged while ``registry_user_scoped`` is off."""
        if not settings.registry_user_scoped:
            return self
        return HasuraClient(self._bearer, user_scoped=True)

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self._user_scoped:
            if self._bearer:
                headers["Authorization"] = f"Bearer {self._bearer}"
            return headers
        if settings.hasura_admin_secret:
            # Adapter schema tables have no user-level Hasura permissions; always
            # use admin secret so all adapter.* queries succeed.  Bearer token
            # forwarding is a future hook for row-level security once permissions
            # are defined on the adapter tables.
            headers["x-hasura-admin-secret"] = settings.hasura_admin_secret
        elif self._bearer:
            headers["Authorization"] = f"Bearer {self._bearer}"
        return headers

    async def execute(self, query: str, variables: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = {"query": query, "variables": variables or {}}
        async with httpx.AsyncClient(timeout=settings.request_timeout_seconds) as client:
            resp = await client.post(
                settings.hasura_graphql_url, json=payload, headers=self._headers()
            )
        resp.raise_for_status()
        body = resp.json()
        if "errors" in body:
            raise HasuraError(str(body["errors"]))
        return body["data"]


# ---------------------------------------------------------------------------
# Queries the planner relies on. The model-input requirement is read straight
# from the existing model catalog tables; the data-object contract from the
# adapter schema.
# ---------------------------------------------------------------------------

# Reads a DatasetSpecification + its variable presentation(s) so the planner can
# build the *target contract*. Names verified against the live Hasura schema:
#   dataset_specification.presentations -> junction -> .presentation
#   variable_presentation.has_standard_variable is a scalar URI (object rel: standard_variable)
#   variable_presentation.uses_unit is a scalar (object rel: unit)
#   has_dimensionality is an Int.
MODEL_INPUT_REQUIREMENT_QUERY = """
query ModelInputRequirement($ds_id: String!) {
  modelcatalog_dataset_specification(where: {id: {_eq: $ds_id}}) {
    id
    label
    has_format
    has_dimensionality
    presentations {
      presentation {
        id
        label
        has_standard_variable
        standard_variable { id label }
        uses_unit
        unit { id label }
      }
    }
  }
}
"""

# Lists all registered data objects (for the UI source picker + as model-run sources).
LIST_DATA_OBJECTS_QUERY = """
query ListDataObjects {
  adapter_data_object {
    id label description resource_uri format source_catalog owner_username owner_execution_id shared
    variables { standard_variable_uri local_name unit spatial_type crs }
  }
}
"""

# The data objects a user may use: their own and the shared catalog rows. An unshared
# row with no owner (made before owners were recorded) matches no user.
LIST_OWN_DATA_OBJECTS_QUERY = """
query ListOwnDataObjects($owner: String!) {
  adapter_data_object(where: {_or: [{owner_username: {_eq: $owner}}, {shared: {_eq: true}}]}) {
    id label resource_uri format source_catalog
    variables { standard_variable_uri local_name unit spatial_type crs }
  }
}
"""

# Reads a registered data object + its variable contract(s) from adapter schema.
DATA_OBJECT_CONTRACT_QUERY = """
query DataObjectContract($id: String!) {
  adapter_data_object(where: {id: {_eq: $id}}) {
    id label resource_uri format extension mime_type source_catalog
    owner_username owner_execution_id shared
    variables {
      id standard_variable_uri local_name unit dimensionality
      spatial_type crs grid_id grid_description temporal_resolution schema_json
    }
  }
}
"""

# Reads the transform registry (specs + their input/output contracts) so the
# planner can search for a path. For a large registry this would be filtered.
TRANSFORM_REGISTRY_QUERY = """
query TransformRegistry {
  adapter_transform_spec {
    id name version transform_type is_lossy method tapis_app_id app_version
    container_image parameters_schema_json
    stage env_from_args file_inputs
    mint_model_config_id mint_synced_at
    owner_username visibility mint_etl_process_id approved_source_sha256
    approved_app_id approved_app_version approved_app_owner approved_app_image
    approved_app_digest approved_spec_sha256
    contracts {
      id role standard_variable_uri format unit dimensionality
      spatial_type crs_requirement temporal_resolution schema_requirement_json
      metadata_json
    }
  }
}
"""

# Upsert a single transform_spec row from the MINT sync. ON CONFLICT on
# mint_model_config_id: update all mutable fields. Contracts are deleted and
# re-inserted via the nested insert so the set is always authoritative.
UPSERT_TRANSFORM_SPEC_MUTATION = """
mutation UpsertMintSyncSpec($obj: adapter_transform_spec_insert_input!) {
  insert_adapter_transform_spec_one(
    object: $obj
    on_conflict: {
      constraint: transform_spec_mint_model_config_id_key
      update_columns: [
        name description transform_type method tapis_app_id app_version
        stage env_from_args file_inputs mint_synced_at
      ]
    }
  ) { id mint_model_config_id }
}
"""

UPSERT_ETL_TRANSFORM_SPEC_MUTATION = """
mutation UpsertMintETLSpec($obj: adapter_transform_spec_insert_input!) {
  insert_adapter_transform_spec_one(
    object: $obj
    on_conflict: {
      constraint: transform_spec_pkey
      update_columns: [
        name description transform_type method tapis_app_id app_version
        stage parameters_schema_json env_from_args file_inputs mint_synced_at
        owner_username visibility mint_etl_process_id
      ]
    }
  ) { id }
}
"""

# Delete spec rows synced from catalog ETL processes that no longer exist.
DELETE_OBSOLETE_ETL_SPECS_MUTATION = """
mutation DeleteObsoleteEtlSpecs($live_ids: [String!]!) {
  delete_adapter_transform_spec(
    where: {
      _and: [
        { mint_etl_process_id: { _is_null: false } }
        { mint_etl_process_id: { _nin: $live_ids } }
      ]
    }
  ) { affected_rows }
}
"""

# Approval of a spec's stored source. approved_source_sha256 is written only
# here (an operator route) and is never part of a sync upsert.
GET_SPEC_FOR_APPROVAL_QUERY = """
query GetSpecForApproval($id: String!) {
  adapter_transform_spec_by_pk(id: $id) {
    id name owner_username visibility parameters_schema_json env_from_args approved_source_sha256
  }
}
"""

SET_SPEC_APPROVAL_MUTATION = """
mutation SetSpecApproval($id: String!, $sha: String) {
  update_adapter_transform_spec_by_pk(
    pk_columns: { id: $id }
    _set: { approved_source_sha256: $sha }
  ) { id approved_source_sha256 }
}
"""

# The approval of a Tapis app piece and its audit event, in one request (one transaction), so
# neither is ever written without the other. Written only by the approval route and never part
# of a sync upsert, so a change of app or version made by a sync lapses it.
SET_SPEC_APP_APPROVAL_MUTATION = """
mutation SetSpecAppApproval(
  $id: String!, $set: adapter_transform_spec_set_input!,
  $event: adapter_provenance_event_insert_input!
) {
  update_adapter_transform_spec_by_pk(pk_columns: { id: $id }, _set: $set) {
    id approved_app_id approved_app_version
  }
  insert_adapter_provenance_event_one(object: $event) { id }
}
"""

# The piece an approval is about: everything the approval hash covers, plus what
# the approval page shows. One query serves the page and the route that records it.
GET_APPROVAL_SPEC_QUERY = """
query GetApprovalSpec($id: String!) {
  adapter_transform_spec_by_pk(id: $id) {
    id name version description owner_username visibility mint_etl_process_id
    parameters_schema_json env_from_args approved_source_sha256
    tapis_app_id app_version container_image stage file_inputs
    approved_app_id approved_app_version approved_app_owner approved_app_image
    approved_app_digest approved_spec_sha256
    contracts { role standard_variable_uri unit format schema_requirement_json metadata_json }
  }
}
"""

# Approval events, newest first. ``contains`` is a jsonb fragment of the payload:
# {"transform_spec_id": "..."} for one piece, {} for all of them.
APPROVAL_EVENTS_QUERY = """
query ApprovalEvents($contains: jsonb!, $limit: Int!) {
  adapter_provenance_event(
    where: {event_type: {_eq: "transform_spec_approval_set"}, payload_json: {_contains: $contains}}
    order_by: {created_at: desc}
    limit: $limit
  ) { id payload_json created_at }
}
"""

# Read with the CALLER's token: is the caller a catalog admin? A user may read only
# their own row of this table.
CATALOG_ADMIN_QUERY = """
query CatalogAdmin($username: String!) {
  modelcatalog_admin(where: {username: {_eq: $username}}) { username }
}
"""

# The caller's own pieces, to apply the per-owner cap. A list, not an aggregate:
# the catalog does not allow aggregates on this table.
COUNT_OWN_PIECES_QUERY = """
query CountOwnPieces($owner: String!, $limit: Int!) {
  modelcatalog_etl_process(where: {owner_username: {_eq: $owner}}, limit: $limit) { id }
}
"""

STANDARD_VARIABLES_QUERY = """
query PieceStandardVariables($ids: [String!]!) {
  modelcatalog_standard_variable(where: {id: {_in: $ids}}) { id }
}
"""

# Written with the CALLER's token, so the catalog's insert permission applies and
# Hasura sets the owner from the token.
CREATE_ETL_PROCESS_MUTATION = """
mutation CreatePieceFromRepository($object: modelcatalog_etl_process_insert_input!) {
  insert_modelcatalog_etl_process_one(object: $object) { id label owner_username visibility }
}
"""

# One catalog piece in full, for putting it in the adapter's registry.
GET_ETL_PROCESS_QUERY = """
query GetEtlProcess($id: String!) {
  modelcatalog_etl_process_by_pk(id: $id) {
    id label description version owner_username visibility runtime_kind runtime_json
    contracts(order_by: [{role: asc}, {position: asc}]) {
      role position standard_variable_uri unit format dimensionality
      spatial_type crs_requirement temporal_resolution schema_requirement_json
    }
  }
}
"""

# Delete spec rows whose mint_model_config_id is NOT in the live MINT set.
# Rows with null mint_model_config_id (hand-created or legacy) are untouched.
DELETE_OBSOLETE_MINT_SPECS_MUTATION = """
mutation DeleteObsoleteMintSpecs($live_ids: [String!]!) {
  delete_adapter_transform_spec(
    where: {
      _and: [
        { mint_model_config_id: { _is_null: false } }
        { mint_model_config_id: { _nin: $live_ids } }
      ]
    }
  ) { affected_rows }
}
"""

# Returns all mint_model_config_ids currently stored so sync can track
# create vs update for the SyncResult counters.
GET_MINT_SPEC_IDS_QUERY = """
query GetMintSpecIds {
  adapter_transform_spec(where: { mint_model_config_id: { _is_null: false } }) {
    id
    mint_model_config_id
  }
}
"""

# The sync re-inserts a spec's contracts on every run (nested insert under an
# upserted spec appends), so it clears them first. Edges cascade and are
# recomputed after the sync.
# Replace one registry row and its contracts in one request. Hasura runs the root
# fields of a mutation in order inside one transaction, so the row is never seen
# without contracts: a flow checked during a sync no longer finds a piece with no
# inputs or outputs. `$ids` is the row's own id when its contracts are replaced,
# else empty (an `_in` of nothing deletes nothing).
REPLACE_TRANSFORM_SPEC_MUTATION = """
mutation ReplaceMintSyncSpec($ids: [String!]!, $obj: adapter_transform_spec_insert_input!) {
  delete_adapter_transform_contract(where: { transform_spec_id: { _in: $ids } }) {
    affected_rows
  }
  insert_adapter_transform_spec_one(
    object: $obj
    on_conflict: {
      constraint: transform_spec_mint_model_config_id_key
      update_columns: [
        name description transform_type method tapis_app_id app_version
        stage env_from_args file_inputs mint_synced_at
      ]
    }
  ) { id mint_model_config_id }
}
"""

REPLACE_ETL_TRANSFORM_SPEC_MUTATION = """
mutation ReplaceMintETLSpec($ids: [String!]!, $obj: adapter_transform_spec_insert_input!) {
  delete_adapter_transform_contract(where: { transform_spec_id: { _in: $ids } }) {
    affected_rows
  }
  insert_adapter_transform_spec_one(
    object: $obj
    on_conflict: {
      constraint: transform_spec_pkey
      update_columns: [
        name description transform_type method tapis_app_id app_version
        stage parameters_schema_json env_from_args file_inputs mint_synced_at
        owner_username visibility mint_etl_process_id
      ]
    }
  ) { id }
}
"""

DELETE_SPEC_CONTRACTS_MUTATION = """
mutation DeleteSpecContracts($ids: [String!]!) {
  delete_adapter_transform_contract(where: { transform_spec_id: { _in: $ids } }) {
    affected_rows
  }
}
"""

# The configurations that are flows. A flow is a graph of pieces, not a piece, so the
# MINT sync leaves it out of the transform registry.
LIST_FLOW_CONFIGURATION_IDS_QUERY = """
query ListFlowConfigurationIds {
  modelcatalog_configuration_flow { configuration_id }
}
"""

# Lists ModelConfigurations with their full I/O + parameter tree for the MINT sync.
# Paginated; caller increments offset until an empty page is returned.
LIST_MINT_CONFIGURATIONS_QUERY = """
query ListMintConfigurations($limit: Int!, $offset: Int!) {
  modelcatalog_configuration(limit: $limit, offset: $offset) {
    id
    label
    description
    has_software_image
    tapis_app_id
    tapis_app_version
    inputs {
      is_optional
      app_input_name
      input {
        id
        label
        has_format
        presentations {
          presentation {
            id
            standard_variable { id label }
            unit { id label }
          }
        }
      }
    }
    outputs {
      output {
        id
        label
        has_format
        presentations {
          presentation {
            id
            standard_variable { id label }
            unit { id label }
          }
        }
      }
    }
    parameters {
      parameter {
        id
        label
        has_data_type
        has_fixed_value
        has_default_value
        parameter_type
      }
    }
  }
}
"""

# One configuration's declared outputs, as the Ensemble Manager reads them (position order, ties by id),
# with the presentations the sync reads. A graph's model node lists its outputs from this.
GET_MODEL_OUTPUTS = """
query GetModelOutputs($id: String!) {
  modelcatalog_configuration_by_pk(id: $id) {
    id label
    outputs {
      output {
        id label has_format position
        presentations {
          presentation {
            id
            standard_variable { id label }
            unit { id label }
          }
        }
      }
    }
  }
}
"""

# A model configuration and, when it is a flow, its graph. `flow` is null for a model.
GET_FLOW = """
query GetFlow($id: String!) {
  modelcatalog_configuration_by_pk(id: $id) {
    id label valid_until replaced_by
    parameters { parameter { id label } }
    inputs { input_id is_optional }
    flow {
      outputs_json thread_bindings_json settings_json
      steps(order_by: {position: asc}) { position etl_process_id settings_json wires_json pause_after }
    }
  }
}
"""

# Catalog pieces by id, as the caller may see them, for checking a flow.
GET_FLOW_PIECES = """
query GetFlowPieces($ids: [String!]!) {
  modelcatalog_etl_process(where: {id: {_in: $ids}}) {
    id label description version owner_username visibility runtime_kind runtime_json
    contracts(order_by: [{role: asc}, {position: asc}]) {
      role position standard_variable_uri unit format dimensionality
      spatial_type crs_requirement temporal_resolution schema_requirement_json
    }
  }
}
"""

# Every piece the caller may see, for proposing what fits. Run with the caller's
# token, so Hasura's select rules hide another user's private piece.
GET_VISIBLE_PIECES = """
query GetVisiblePieces($limit: Int!) {
  modelcatalog_etl_process(limit: $limit, order_by: {id: asc}) {
    id label version owner_username visibility runtime_kind runtime_json
    contracts(order_by: [{role: asc}, {position: asc}]) {
      role position standard_variable_uri unit format dimensionality
      spatial_type crs_requirement temporal_resolution schema_requirement_json
    }
  }
}
"""

LIST_MINT_ETL_PROCESSES_QUERY = """
query ListMintETLProcesses($limit: Int!, $offset: Int!) {
  modelcatalog_etl_process(limit: $limit, offset: $offset, order_by: {id: asc}) {
    id label description version owner_username visibility runtime_kind runtime_json
    contracts(order_by: [{role: asc}, {position: asc}]) {
      role position standard_variable_uri unit format dimensionality
      spatial_type crs_requirement temporal_resolution schema_requirement_json
    }
  }
}
"""

# Returns summary fields for GET /admin/sync-status.
GET_SYNC_STATUS_QUERY = """
query GetSyncStatus {
  all: adapter_transform_spec_aggregate { aggregate { count } }
  synced: adapter_transform_spec_aggregate(
    where: { mint_model_config_id: { _is_null: false } }
  ) { aggregate { count } }
  function_tasks: adapter_transform_spec_aggregate(
    where: {
      _and: [
        { mint_model_config_id: { _is_null: false } }
        { tapis_app_id: { _is_null: true } }
      ]
    }
  ) { aggregate { count } }
  last_sync: adapter_transform_spec(
    where: { mint_synced_at: { _is_null: false } }
    order_by: { mint_synced_at: desc }
    limit: 1
  ) { mint_synced_at }
}
"""


# ---------------------------------------------------------------------------
# Secrets store (app/secrets.py). adapter.secret and adapter.secret_event carry
# no Hasura permissions for any role, so only the admin-secret client reads them.
# ---------------------------------------------------------------------------
_SECRET_META = """id scope owner_username name configuration_id pinned_app_id
    pinned_app_version fields version created_at updated_at last_used_at
    repository expires_at acknowledged_at"""

GET_SECRET_CONFIGURATION = """
query GetSecretConfiguration($id: String!) {
  modelcatalog_configuration_by_pk(id: $id) {
    id owner_username tapis_app_id tapis_app_version
    parameters {
      parameter { label parameter_type has_accepted_values }
    }
  }
}
"""

FIND_SECRET = """
query FindSecret($scope: String!, $owner: String!, $name: String!, $cfg: String!) {
  adapter_secret(
    where: {scope: {_eq: $scope}, owner_username: {_eq: $owner}, name: {_eq: $name},
            configuration_id: {_eq: $cfg}}
    limit: 1
  ) { %s }
}
""" % _SECRET_META

LIST_USER_SECRETS = """
query ListUserSecrets($owner: String!) {
  adapter_secret(
    where: {scope: {_eq: "user"}, owner_username: {_eq: $owner}}
    order_by: {name: asc}
  ) { %s }
}
""" % _SECRET_META

# Does this user submit any run that has not finished? Guards the user's secrets.
USER_ACTIVE_RUN = """
query UserActiveRun($user: String!) {
  adapter_workflow_run(
    where: {submitted_by: {_eq: $user}, status: {_in: ["submitting", "running"]}}
  ) { id tapis_workflow_id tapis_run_id }
}
"""

GET_SECRET = """
query GetSecret($id: uuid!) {
  adapter_secret_by_pk(id: $id) { %s ciphertext }
}
""" % _SECRET_META

LIST_SECRETS = """
query ListSecrets {
  adapter_secret { %s ciphertext }
}
""" % _SECRET_META

INSERT_SECRET = """
mutation InsertSecret($obj: adapter_secret_insert_input!) {
  insert_adapter_secret_one(object: $obj) { %s }
}
""" % _SECRET_META

UPDATE_SECRET = """
mutation UpdateSecret($id: uuid!, $set: adapter_secret_set_input!) {
  update_adapter_secret_by_pk(pk_columns: {id: $id}, _set: $set) { %s }
}
""" % _SECRET_META

TOUCH_SECRET = """
mutation TouchSecret($id: uuid!, $at: timestamptz!) {
  update_adapter_secret_by_pk(pk_columns: {id: $id}, _set: {last_used_at: $at}) { id }
}
"""

DELETE_SECRET = """
mutation DeleteSecret($id: uuid!) {
  delete_adapter_secret_by_pk(id: $id) { id }
}
"""

LIST_OWNER_SECRETS = """
query ListOwnerSecrets($owner: String!) {
  adapter_secret(
    where: {scope: {_eq: "piece_owner"}, owner_username: {_eq: $owner}}
    order_by: [{configuration_id: asc}, {name: asc}]
  ) { %s }
}
""" % _SECRET_META

# A replaced piece_owner credential keeps its previous version until no active run is
# bound to it (migration 1771300000054).
INSERT_SECRET_VERSION = """
mutation InsertSecretVersion($obj: adapter_secret_version_insert_input!) {
  insert_adapter_secret_version_one(
    object: $obj
    on_conflict: {constraint: secret_version_pkey, update_columns: [ciphertext, fields, superseded_at]}
  ) { secret_id version }
}
"""

GET_SECRET_VERSION = """
query GetSecretVersion($id: uuid!, $version: Int!) {
  adapter_secret_version_by_pk(secret_id: $id, version: $version) { secret_id version ciphertext }
}
"""

# Whether a run can still read the version it bound: the live row is at that version,
# or its retained copy is kept. Read once, right after the run row is written.
SECRET_VERSION_KEPT = """
query SecretVersionKept($id: uuid!, $version: Int!) {
  adapter_secret_by_pk(id: $id) { version }
  adapter_secret_version_by_pk(secret_id: $id, version: $version) { version }
}
"""

# The purge and the plain delete each check for bound runs (as ACTIVE_RUNS_BOUND does)
# and delete in one call: SQL functions that lock adapter.workflow_run first (migration
# 1771300000057), so a run row written meanwhile is either seen or waits for the delete.
# The purge keeps a version that is still live.
PURGE_SUPERSEDED_SECRET_VERSIONS = """
mutation PurgeSupersededSecretVersions {
  adapter_purge_superseded_secret_versions { secret_id version }
}
"""

# No row back when an active run is bound to any version of the credential.
DELETE_UNBOUND_SECRET = """
mutation DeleteUnboundSecret($id: uuid!) {
  adapter_delete_unbound_secret(args: {secret_id: $id}) { id }
}
"""

DELETE_SECRET_VERSIONS = """
mutation DeleteSecretVersions($id: uuid!) {
  delete_adapter_secret_version(where: {secret_id: {_eq: $id}}) { affected_rows }
}
"""

# Runs, by anyone, still submitting or running whose bound_secrets holds a secret
# (``contains`` is {"steps": [{"secrets": [{"id": ..., "version": ...}]}]}).
ACTIVE_RUNS_BOUND = """
query ActiveRunsBound($contains: jsonb!, $limit: Int!) {
  adapter_workflow_run(
    where: {status: {_in: ["submitting", "running"]}, bound_secrets: {_contains: $contains}}
    limit: $limit
  ) { id tapis_workflow_id tapis_run_id }
}
"""

# What a credential was used for: ids, times and versions only, never who ran it.
LIST_SECRET_ISSUED = """
query ListSecretIssued($id: uuid!, $limit: Int!) {
  adapter_secret_event(
    where: {secret_id: {_eq: $id}, event: {_eq: "issued"}}
    order_by: {at: desc}
    limit: $limit
  ) { run_id at secret_version }
}
"""

INSERT_SECRET_EVENT = """
mutation InsertSecretEvent($obj: adapter_secret_event_insert_input!) {
  insert_adapter_secret_event_one(object: $obj) { id }
}
"""
