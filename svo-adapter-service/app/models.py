"""Pydantic request/response models and the core DataObjectContract."""
from __future__ import annotations

from enum import Enum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator


# ---------------------------------------------------------------------------
# Contract — the normalized, comparable description of a variable. Both a data
# object's variable and a model input's requirement are projected onto this
# shape so the planner compares like-for-like.
# ---------------------------------------------------------------------------
class DataObjectContract(BaseModel):
    standard_variable_uri: str | None = None  # SVO / StandardVariable
    local_name: str | None = None
    unit: str | None = None
    format: str | None = None
    extension: str | None = None
    mime_type: str | None = None
    dimensionality: str | None = None
    spatial_type: str | None = None
    crs: str | None = None
    grid_id: str | None = None
    grid_description: str | None = None
    temporal_resolution: str | None = None
    schema_json: dict[str, Any] | None = None
    metadata_json: dict[str, Any] | None = None
    resource_uri: str | None = None
    # Catalog/discoverability state: which catalogs the product is registered in
    # (e.g. "ckan", "stac", "ckan+stac"). None/empty = not registered. A target
    # that requires registration is satisfied only once a catalog_register
    # transform (stac-publish) has run.
    catalog: str | None = None


class CompatibilityDimension(str, Enum):
    semantic = "semantic"      # SVO / standard variable
    unit = "unit"
    spatial = "spatial"        # grid / CRS
    temporal = "temporal"      # time resolution
    format = "format"          # file format / schema
    accessibility = "accessibility"  # is the file actually reachable
    catalog = "catalog"        # registered / discoverable in CKAN / STAC


class ReadinessStatus(str, Enum):
    ready = "ready"
    transform_required = "transform_required"
    incompatible = "incompatible"


# ---- Requests --------------------------------------------------------------
class DataObjectVariableIn(BaseModel):
    standard_variable_uri: str | None = None
    local_name: str | None = None
    unit: str | None = None
    dimensionality: str | None = None
    spatial_type: str | None = None
    crs: str | None = None
    grid_id: str | None = None
    grid_description: str | None = None
    temporal_resolution: str | None = None
    schema_json: dict[str, Any] | None = None
    metadata_json: dict[str, Any] | None = None


class DataObjectIn(BaseModel):
    id: str | None = None
    label: str
    description: str | None = None
    resource_uri: str
    filename: str | None = None
    format: str | None = None
    extension: str | None = None
    mime_type: str | None = None
    checksum: str | None = None
    source_catalog: str | None = None
    # Set only by the server-owned model-output handoff. Catalog objects leave
    # these fields empty and remain globally discoverable.
    owner_execution_id: str | None = None
    owner_model_child_id: str | None = None
    owner_tenant: str | None = None
    variables: list[DataObjectVariableIn] = Field(default_factory=list)


class ReadinessCheckIn(BaseModel):
    data_object_id: str
    model_configuration_id: str | None = None
    # Either point at a model-catalog DatasetSpecification (read from Hasura) OR
    # supply the target requirement inline (handy for demos / catalog-less checks).
    dataset_specification_id: str | None = None
    target_contract: DataObjectContract | None = None


class FlowStepIn(BaseModel):
    position: int
    etl_process_id: str | None = None
    settings: dict[str, Any] = Field(default_factory=dict)
    wires: list[Any] = Field(default_factory=list, max_length=64)
    pause_after: bool = False


class FlowCheckIn(BaseModel):
    """A flow to check before it is registered. Pieces are named by catalog id."""
    inputs: list[dict[str, Any]] = Field(default_factory=list, max_length=64)
    parameters: list[dict[str, Any]] = Field(default_factory=list, max_length=64)
    steps: list[FlowStepIn] = Field(max_length=24)
    outputs: list[Any] = Field(default_factory=list, max_length=64)
    thread_bindings: dict[str, Any] = Field(default_factory=dict)
    # What the author decided about each setting: {name: {"visibility", "fixed"}}.
    settings: dict[str, Any] = Field(default_factory=dict)
    # Settings the thread fills in (the dates), by name, when the bindings cannot name
    # flow parameters yet (a flow that is not saved).
    thread_settings: list[str] = Field(default_factory=list, max_length=64)


class FlowProposeIn(BaseModel):
    """A flow as far as it is built, and one question about it (see flow_propose)."""
    inputs: list[dict[str, Any]] = Field(default_factory=list, max_length=64)
    parameters: list[dict[str, Any]] = Field(default_factory=list, max_length=64)
    steps: list[FlowStepIn] = Field(default_factory=list, max_length=24)
    outputs: list[Any] = Field(default_factory=list, max_length=64)
    # {"step": n, "input": k} | {"step": n, "output": j} | {"contract": {...}} | None
    purpose: Any = None
    # Both are held to flow_propose's own limits, whatever is asked.
    max_chain: int = 3
    max_results: int = 20


class FlowCollectionResourceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(max_length=255)
    url: str = Field(min_length=1, max_length=2000)


class FlowCollectionIn(BaseModel):
    """The files bound to one flow input that takes a collection: one input made of
    many files, in the order the thread holds them. The most it may hold is the
    ``flow_collection_max_resources`` setting (checked where the plan is made)."""
    model_config = ConfigDict(extra="forbid")
    label: str = Field(max_length=200)
    resources: list[FlowCollectionResourceIn] = Field(min_length=1)


class FlowPlanIn(BaseModel):
    """Plan a flow stored on a model configuration."""
    flow_id: str = Field(min_length=1, max_length=500)
    # flow input id (a dataset specification of the configuration) -> data object id
    inputs: dict[str, str] = Field(default_factory=dict)
    # flow input id -> its files, for an input the flow marks as taking a collection.
    # Such an input is not also given in ``inputs``.
    collections: dict[str, FlowCollectionIn] = Field(default_factory=dict)
    # flow input id -> the catalog dataset (CKAN id or name) the thread bound to that
    # collection. Only read when ``flow_collection_bind_to_dataset`` is on: each file
    # must then be one of that dataset's resources.
    collection_datasets: dict[str, str] = Field(default_factory=dict)
    # The thread's region, for the flow input the flow marks as its region:
    # {"input": <flow input id>, "source": {"kind": "geojson", "geometry": ...} or
    # {"kind": "bbox", "bbox": [...]}}. The piece receives it as GeoJSON text.
    region: dict[str, Any] | None = None
    allow_unapproved_piece_ids: list[str] = Field(default_factory=list)


GRAPH_NODE_KEY = r"^[a-z][a-z0-9]{0,15}$"
GRAPH_MAX_NODES = 16
GRAPH_MAX_LINKS = 64


class GraphNodeIn(FlowPlanIn):
    """One node of a graph plan. A "flow" node is planned as a ``FlowPlanIn`` is. A "model" node
    names a model configuration (``configuration_id``) and takes none of the flow fields: its job
    arrives at submit, as ``model_task``. Other kinds are named and refused by name."""
    key: str = Field(pattern=GRAPH_NODE_KEY)
    kind: str = "flow"
    # Required for a flow node and refused on a model node (a graph problem, so it is reported
    # with the rest), hence optional here.
    flow_id: str | None = Field(default=None, min_length=1, max_length=500)
    configuration_id: str | None = Field(default=None, min_length=1, max_length=500)
    # Whether an earlier identical result may stand in for this node ("if_identical") or the node always
    # runs ("always_rerun"). Unset, a node that calls a service with the runner's secret always runs and any
    # other node is reused when identical. Any other value is a graph problem (GRAPH_REUSE_POLICY_INVALID).
    reuse_policy: str | None = Field(default=None, max_length=40)


class GraphLinkEndIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    node: str = Field(max_length=16)


class GraphLinkFromIn(GraphLinkEndIn):
    # The index of the source flow's declared ``outputs`` entry (a data output).
    output: int = Field(ge=0)


class GraphLinkToIn(GraphLinkEndIn):
    # A flow input id of the target flow, or (exactly one of the two) a setting the flow exposes:
    # the setting is then read from the source's output (a location, as a string).
    input: str | None = Field(default=None, min_length=1, max_length=500)
    setting: str | None = Field(default=None, min_length=1, max_length=200)

    @model_validator(mode="after")
    def _one_target(self) -> "GraphLinkToIn":
        if (self.input is None) == (self.setting is None):
            raise ValueError("a link's target names an input or a setting of the node, not both and not neither")
        return self


class GraphLinkIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # ``from`` is a Python keyword, so the field is aliased.
    source: GraphLinkFromIn = Field(alias="from")
    target: GraphLinkToIn = Field(alias="to")


class GraphEditIn(BaseModel):
    """A file in the data catalog that stands in for one output of a node (an edited copy). Read by the
    nodes that link to that output. ``recorded_by`` and ``recorded_at`` are what the Ensemble Manager
    stamped: advisory, shown and asked about, never trusted to decide who may do what."""
    node: str = Field(max_length=16)
    # The index of the node's declared ``outputs`` entry (as a link's ``from.output``).
    output: int = Field(ge=0)
    # The output's declared id, as the editor saw it: refused when the flow has moved on.
    output_id: str = Field(min_length=1, max_length=500)
    url: str = Field(min_length=1, max_length=2000)
    dataset_id: str | None = Field(default=None, max_length=200)
    resource_id: str | None = Field(default=None, max_length=200)
    # A graph run (this thread, planned by the caller) the edited output came from: a hint for ``original``.
    from_run_id: str | None = Field(default=None, max_length=200)
    recorded_by: str | None = Field(default=None, max_length=200)
    recorded_at: str | None = Field(default=None, max_length=64)


class GraphPlanIn(BaseModel):
    """Plan a graph of flows, linked output to input, as one plan (one pipeline)."""
    # Recorded with the plan, and nothing more.
    thread_id: str | None = Field(default=None, max_length=200)
    # Validate and report, insert nothing.
    check_only: bool = False
    nodes: list[GraphNodeIn] = Field(min_length=1, max_length=GRAPH_MAX_NODES)
    links: list[GraphLinkIn] = Field(default_factory=list, max_length=GRAPH_MAX_LINKS)
    # Edited copies standing in for node outputs. How many is checked in the plan (graph_max_edits).
    edits: list[GraphEditIn] = Field(default_factory=list, max_length=64)


class PlanIn(BaseModel):
    data_object_id: str
    target_model_configuration_id: str | None = None
    target_dataset_specification_id: str | None = None
    target_contract: DataObjectContract | None = None
    # Shared or public pieces whose stored code has NOT been approved, that the
    # caller agrees to run with their own Tapis token. Never chosen otherwise.
    allow_unapproved_piece_ids: list[str] = Field(default_factory=list)
    # The pieces to run, in order, by catalog id. Given, the planner does not
    # search: it checks that the named chain fits and plans exactly that.
    piece_ids: list[str] | None = Field(default=None, min_length=1, max_length=12)


class DeferredPlanIn(BaseModel):
    """Plan an adapter chain before its model-output source exists."""

    source_contract: DataObjectContract
    target_dataset_specification_id: str | None = None
    target_contract: DataObjectContract | None = None
    model_output_key: str
    # Values the caller intends for the plan's publish step (stac_collection,
    # ckan_org), checked against the deployment allow-lists at plan time.
    parameter_values: dict[str, Any] | None = None


class PlanModelInputsIn(BaseModel):
    """Plan the input-side ETL steps for a model's unfilled, bound file inputs."""

    configuration_id: str
    # Source objects are validated by app.input_plan so errors carry a code.
    sources: list[dict[str, Any]] = Field(min_length=1, max_length=4)
    filled_app_inputs: list[str] = Field(default_factory=list)


class BindDeferredPlanIn(BaseModel):
    data_object_id: str
    plan_hash: str
    parent_execution_id: str
    model_child_id: str
    parameter_values_hash: str


class TransformContractIn(BaseModel):
    id: str | None = None
    role: str  # "input" | "output"
    standard_variable_uri: str | None = None
    # Some registration helpers describe bundle contracts as a list of SVO names.
    # The adapter stores those in metadata_json unless a single SVO can be carried
    # directly by standard_variable_uri.
    standard_variables: list[str] | None = None
    data_type: str | None = None
    unit: str | None = None
    format: str | None = None
    dimensionality: str | None = None
    spatial_type: str | None = None
    crs_requirement: str | None = None
    temporal_resolution: str | None = None
    schema_requirement_json: dict[str, Any] | None = None
    catalog: str | None = None  # catalog(s) this contract requires / produces


class TransformSpecIn(BaseModel):
    id: str | None = None
    name: str
    version: str | None = None
    description: str | None = None
    transform_type: str | None = None
    is_lossy: bool = False
    method: str | None = None
    tapis_function_id: str | None = None
    tapis_app_id: str | None = None
    tapis_app_version: str | None = None
    app_version: str | None = None
    stage: str | None = None
    container_image: str | None = None
    parameters_schema_json: dict[str, Any] | None = None
    metadata: dict[str, Any] | None = None
    env_from_args: dict[str, str] | None = None
    file_inputs: list[dict[str, Any]] | None = None
    # Fixed task inputs of a registered built-in step (e.g. geo_toolkit's OPERATION);
    # checked by etl_contract.normalize_constants in _spec_insert_obj (422 if invalid).
    constants: dict[str, Any] | None = None
    # Secrets the piece asks the runner for, and a plain statement of where it sends
    # data (validated where a plan reads them; see app/step_secrets.py).
    secrets: list[dict[str, Any]] | None = None
    sends_data_to: list[dict[str, Any]] | None = None
    contracts: list[TransformContractIn] = Field(default_factory=list)


class SpecApprovalIn(BaseModel):
    # Spec ids are URIs, so the id travels in the body rather than the path.
    spec_id: str
    approved: bool


class AppApprovalIn(BaseModel):
    """Approve, or withdraw approval of, a Tapis app piece. An approval names the app id and the
    version the admin reviewed; it is refused if the piece names others now. ``reason`` is kept
    with the audit event."""
    approved: bool
    tapis_app_id: str | None = None
    app_version: str | None = None
    reason: str | None = Field(default=None, max_length=500)


class PieceContractIn(BaseModel):
    """One input or output of a piece, by standard variable."""
    model_config = ConfigDict(extra="forbid")
    standard_variable_uri: str
    format: str | None = None
    unit: str | None = None
    dimensionality: str | None = None
    spatial_type: str | None = None
    crs_requirement: str | None = None
    temporal_resolution: str | None = None


class PieceArgumentIn(BaseModel):
    """A run argument the piece declares."""
    model_config = ConfigDict(extra="forbid")
    name: str
    type: str = "string"
    default: Any | None = None
    description: str | None = None
    required: bool = False


class PieceFromRepositoryIn(BaseModel):
    """Register a piece whose code is one file of a public GitHub repository at a
    pinned commit. ``dry_run`` (the default) fetches and checks, and writes nothing."""
    model_config = ConfigDict(extra="forbid")
    label: str
    description: str = ""
    version: str = "1.0.0"
    visibility: str = "private"
    repository: str
    commit: str
    path: str
    entrypoint: str
    inputs: list[PieceContractIn]
    outputs: list[PieceContractIn]
    arguments: list[PieceArgumentIn] = Field(default_factory=list)
    env_from_args: dict[str, str] | None = None
    secrets: list[dict[str, Any]] | None = None
    sends_data_to: list[dict[str, Any]] | None = None
    dry_run: bool = True


class PieceApprovalIn(BaseModel):
    """Approve, or withdraw approval of, a piece from its page. ``reviewed_sha256``
    is the approval hash the approver was shown; approval is refused if the piece
    no longer has it."""
    model_config = ConfigDict(extra="forbid")
    approved: bool
    reviewed_sha256: str | None = None


class ModelRunIn(BaseModel):
    # Plan an ETL DAG that resolves EVERY input of a multi-input model (run_spec)
    # from the registered data objects, then runs it. source_ids optionally
    # restricts which data objects may be used as sources (default: all).
    run_spec_id: str
    source_ids: list[str] | None = None


class GenerateWorkflowIn(BaseModel):
    plan_id: str


class SubmitWorkflowIn(BaseModel):
    plan_id: str
    # Run args keyed by pipeline param name, SUBSIDE-style: {"start_date": {"value": ...}}.
    # Plain {"start_date": "..."} is also accepted and wrapped.
    args: dict[str, Any] = Field(default_factory=dict)
    run_name: str | None = None
    recreate: bool = False  # delete + recreate the pipeline so task changes re-sync
    dry_run: bool = False   # register/generate only; do not trigger a run
    # Server-generated model task for a composite MINT run. This is deliberately
    # an opaque provider job definition: the Ensemble Manager builds it from the
    # catalog and strips credentials before handing it to the adapter.
    model_task: dict[str, Any] | None = None
    # When set, the poller will auto-bind the run's output to this EM execution
    # on completion (upserts resource + execution_data_binding rows).
    execution_id: str | None = None
    idempotency_key: str | None = None
    # A flow's author chose defaults and links for settings of pieces that run with
    # the submitter's token. They are used only when the submitter says so here.
    accept_flow_settings: bool = False
    # A flow that pauses: run only up to this step (a position), the one the flow
    # pauses after. Omitted, a flow whose plan pauses runs up to its pause anyway
    # when pausing is enabled; the rest runs when the run is resumed.
    through_step: int | None = None
    # A graph plan: the digest the submitter was shown (it must be the stored one), and the
    # nodes whose defaults and links from their flow's author the submitter accepts.
    graph_digest: str | None = None
    accepted_nodes: list[str] = Field(default_factory=list)
    # A graph plan: nodes to run even if an earlier run of the same graph completed them with the
    # same identity (see graph_reuse). Reuse is decided by the server; there is no way to name an identity.
    force_fresh: list[str] = Field(default_factory=list, max_length=GRAPH_MAX_NODES)


class ReplacementIn(BaseModel):
    """A file the user uploaded to the data catalog to stand in for an editable output."""
    model_config = ConfigDict(extra="forbid")
    # The catalog's download address for the file (https, on the catalog's own host).
    url: str = Field(min_length=1, max_length=2000)
    # Recorded with the replacement; checked against the address when given.
    dataset_id: str | None = Field(default=None, max_length=200)
    resource_id: str | None = Field(default=None, max_length=200)


class ResumeRunIn(BaseModel):
    """Resume a run stopped at its pause. Nothing else may be changed at a resume."""
    model_config = ConfigDict(extra="forbid")
    # Editable output key (``<step>:<output>``) -> the file that replaces it.
    replacements: dict[str, ReplacementIn]


class RegisterOutputIn(BaseModel):
    output_data_object: DataObjectIn
    # When set, the adapter upserts a `resource` row and inserts an
    # `execution_data_binding` row so the output is immediately visible as a
    # bound input on the target Ensemble Manager execution.
    execution_id: str | None = None


# ---- Responses -------------------------------------------------------------
class DimensionResult(BaseModel):
    dimension: CompatibilityDimension
    compatible: bool
    detail: str
    source: str | None = None
    target: str | None = None


class ReadinessResult(BaseModel):
    status: ReadinessStatus
    dimensions: list[DimensionResult]
    missing_requirements: list[str]
    suggested_plan_id: str | None = None
