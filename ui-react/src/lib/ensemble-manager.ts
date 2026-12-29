/**
 * Ensemble Manager REST calls.
 *
 * These are the only places the app talks to mint-ensemble-manager over REST
 * (everything else goes through Hasura). All of them need the user's access
 * token, so the Authorization header is built here, once.
 *
 * Why one place: the two call sites used to read the token from localStorage
 * by string literal, the literal did not match the key `token-store` writes,
 * and the header was spread conditionally — so every call went out anonymous
 * with no error (#85).
 */
import { getAccessToken } from './auth/token-store';
import { getEnsembleManagerApiUrl } from './config';

/**
 * A failed Ensemble Manager response, carrying the machine-readable `code` the
 * server sends beside the message.
 *
 * The status alone does not say what to do about it. `NO_OUTPUTS_DECLARED`
 * (422) means the model configuration declares no output — a state the user
 * fixes by promoting a file from a finished run, not an error to read and
 * dismiss (#267). `message` keeps the shape the Results step already renders.
 */
export class EnsembleManagerError extends Error {
  readonly status: number;
  /** The server's own error code, when it sends one. */
  readonly code?: string;
  /** Structured server details, when present. */
  readonly details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'EnsembleManagerError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** The code the server sends when a model configuration declares no output. */
export const NO_OUTPUTS_DECLARED = 'NO_OUTPUTS_DECLARED';

/**
 * Turn a failed response into an `EnsembleManagerError`.
 *
 * A body that is not JSON, or that carries no message, still yields the status
 * — the Results step showed a bare status before the server learned to explain
 * itself, and that path must keep working.
 */
function formatErrorValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value == null) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function toEnsembleManagerError(resp: Response): Promise<EnsembleManagerError> {
  const body = await resp
    .json()
    .then(
      (parsed: { message?: unknown; code?: unknown; detail?: unknown; details?: unknown }) =>
        parsed,
    )
    .catch(() => undefined);
  const baseMessage = formatErrorValue(body?.message ?? body?.detail ?? body?.details);
  // Validation errors carry the offending parameters as `details.fields`;
  // name them so "parameters are missing" says which ones. Only after the
  // server's own message: without one the details are the message already.
  const fields = (body?.details as { fields?: unknown } | undefined)?.fields;
  const fieldNames =
    body?.message !== undefined && Array.isArray(fields)
      ? fields
          .map((field: { name?: unknown } | null) =>
            typeof field?.name === 'string' ? field.name : '',
          )
          .filter(Boolean)
      : [];
  const serverMessage =
    baseMessage && fieldNames.length ? `${baseMessage} (${fieldNames.join(', ')})` : baseMessage;
  const message = serverMessage
    ? `Ensemble manager returned ${resp.status}: ${serverMessage}`
    : `Ensemble manager returned ${resp.status}`;
  return new EnsembleManagerError(
    resp.status,
    message,
    typeof body?.code === 'string' ? body.code : undefined,
    body?.details ?? body?.detail,
  );
}

/**
 * Request headers for the Ensemble Manager, carrying the stored access token
 * as a Bearer credential. The header is omitted when no token is stored, so
 * anonymous calls stay possible.
 */
export function ensembleManagerHeaders(base: Record<string, string> = {}): Record<string, string> {
  const token = getAccessToken();
  return { ...base, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

/**
 * Submission route for an execution engine.
 *
 * The Ensemble Manager does not serve one route per engine under a common
 * prefix: the two older backends predate `/executionEngines` and kept their
 * own paths (`server.ts` mounts `/executionsLocal`, `/executions` and
 * `/executionEngines` separately, and the last registers `/tapis` alone). So
 * `/executionEngines/${engine}` is right for Tapis and a 404 for the other
 * two — which is what #88 was. Same mapping the legacy UI makes in
 * `ui/src/screens/modeling/thread/mint-runs.ts`.
 *
 * An unrecognised engine falls through to `/executionEngines/<engine>`, where
 * any newer backend is mounted.
 */
export function executionEnginePath(executionEngine: string): string {
  if (executionEngine === 'localex') return '/executionsLocal';
  if (executionEngine === 'wings') return '/executions';
  return `/executionEngines/${executionEngine}`;
}

/** Submit a thread's model runs to an execution engine. */
export async function submitRuns(
  ensembleManagerApi: string,
  executionEngine: string,
  /** `thread_id` is optional only so an absent route param serialises as it did before. */
  body: { thread_id: string | undefined; model_id: string },
): Promise<void> {
  const resp = await fetch(`${ensembleManagerApi}${executionEnginePath(executionEngine)}`, {
    method: 'POST',
    headers: ensembleManagerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`Ensemble manager returned ${resp.status}`);
  }
}

/**
 * The region that stands for a CKAN dataset's own extent.
 *
 * The server reads the dataset as the caller, takes the box from CKAN (never from this request),
 * and makes the region if it is not there yet. The same dataset and extent always give the same
 * `region_id`, so calling it again is safe. Errors (401, 404, 409, 422, 500) carry the server's
 * message, which names what to fix.
 */
export async function ensureDatasetAreaRegion(
  datasetId: string,
): Promise<{ region_id: string; created: boolean }> {
  const resp = await fetch(`${getEnsembleManagerApiUrl()}/regions`, {
    method: 'POST',
    headers: ensembleManagerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ kind: 'dataset_area', dataset_id: datasetId }),
  });
  if (!resp.ok) throw await toEnsembleManagerError(resp);
  return (await resp.json()) as { region_id: string; created: boolean };
}

export type UnifiedExecutor = 'ensemble_manager' | 'svo_adapter';

export interface UnifiedParameterDefinition {
  name: string;
  type?: string;
  required?: boolean;
  default?: unknown;
  description?: string;
  allowed_values?: unknown[];
  minimum?: number;
  maximum?: number;
  source_transform?: string;
  transform_spec_id?: string;
  /** Supplied by the adapter/coordinator, not entered in the Parameters step. */
  managed?: boolean;
  managed_source?: string;
  /** `'flow'` when the default was set by the flow's author, not the catalog. */
  default_source?: 'flow' | string;
}

/** One step of a flow, as the plan lists it. */
export interface FlowStep {
  step: string;
  name?: string;
  depends_on: string[];
}

/**
 * What the flow's author chose, to be used with the caller's account: values
 * for settings (`defaults`) and settings linked to another step's value
 * (`links`). The run needs the caller's acceptance when either is present.
 */
export interface FlowSettings {
  defaults?: Record<string, unknown>;
  links?: unknown[];
}

/** A saved credential a flow's steps need, and whether the user has stored it. */
export interface RequiredSecret {
  name: string;
  label?: string;
  fields?: string[];
  /** Fields the flow uses only when the stored credential has them. */
  optional?: string[];
  steps?: string[];
  stored?: boolean;
}

/**
 * A credential a flow step takes from the piece's owner, not from the user: which piece and
 * steps, and whether the owner has provided it. It names no credential and carries no value.
 */
export interface OwnerCredential {
  piece: string;
  steps: number[];
  provided: boolean;
}

/** An outside service a flow step sends data to. */
export interface SendsDataTo {
  step?: string;
  piece?: string;
  service: string;
  what?: string;
}

export interface UnifiedExecutionPlan {
  plan_id: string | null;
  executor: UnifiedExecutor;
  version: number;
  status: string;
  parameters: UnifiedParameterDefinition[];
  parameter_values: Record<string, unknown>;
  /** Present for a flow only. */
  flow_steps?: FlowStep[];
  flow_settings?: FlowSettings;
  /** Absent on an older server, meaning none. */
  required_secrets?: RequiredSecret[];
  secrets_ready?: boolean;
  /** Credentials the piece owners provide; absent when no step uses one. */
  owner_credentials?: OwnerCredential[];
  owner_credentials_ready?: boolean;
  sends_data_to?: SendsDataTo[];
  [key: string]: unknown;
}

/**
 * Outcome of the optional publish step. Publication is an outcome of a
 * completed run, not a run status: a failed publish leaves the run completed.
 */
export interface UnifiedPublication {
  status: 'published' | 'failed' | 'awaiting_owner' | string;
  error?: string | null;
  /** Catalogs written, as the task reports them (`ckan+stac` or `ckan`). */
  catalog?: string | null;
  ckan_dataset?: string | null;
  /** Null when the user chose CKAN only. */
  stac_item?: string | null;
  public?: boolean | null;
}

/** One catalog an output can be published to, as offered by GET /plans/publishers. */
export interface PlanPublisher {
  transform_spec_id: string;
  name: string;
  catalog_tokens: string[];
  parameters: UnifiedParameterDefinition[];
  /**
   * Whether the caller may publish, why not, and the allow-listed CKAN
   * organisations they belong to (`orgs_ok`, absent on an older adapter).
   */
  can_publish: { ok: boolean; reason: string | null; orgs_ok?: string[] };
  /**
   * Declared formats of the model outputs this publisher can take, verbatim
   * from the model catalog. Absent on an older adapter.
   */
  output_formats?: string[];
  /**
   * The catalog token sets a user may choose for this publisher, e.g.
   * `[["ckan","stac"],["ckan"]]`. Absent on an older adapter, which offers
   * only `catalog_tokens`.
   */
  catalog_options?: string[][];
}

export interface PlanPublishersResponse {
  configuration_id: string | null;
  publishers: PlanPublisher[];
}

/** Liveness verdict the adapter keeps beside a run's lifecycle status. */
export type UnifiedRunHealth = 'ok' | 'stalled' | 'reported_failed' | string;

export interface UnifiedAdapterRun {
  adapter_plan_id?: string;
  model_io_id?: string;
  stage?: string;
  run_id?: string;
  status?: string;
  health?: UnifiedRunHealth | null;
  started_at?: string | null;
  model_job_id?: string | null;
  error_message?: string | null;
  execution_kind?: 'workflow' | 'composite_workflow' | string;
  tapis_workflow_id?: string | null;
  tapis_run_id?: string | null;
}

/** What a flow run stopped for an edit shows: the file to edit, and where to send the edit. */
export interface UnifiedRunPause {
  /** How the run names the output to replace: send the edit under this key. */
  output_key: string;
  /** The file's name, and its `tapis://` location (download it through the files route). */
  file: string | null;
  file_location: string | null;
  paused_after_step: number | null;
  paused_at: string | null;
  /** Why the last edit was refused or failed, when one was: another may be sent. */
  error?: string | null;
}

/** The edit a flow run continued on: who, when, which catalog file, and what the run fetched. */
export interface UnifiedRunReplacement {
  output: string;
  file?: string | null;
  /** What the file had to be (`lexicon`, `json`). */
  check?: string | null;
  url?: string;
  dataset_id?: string | null;
  resource_id?: string | null;
  replaced_by?: string;
  replaced_at?: string;
  sha256?: string;
  bytes?: number;
}

export interface UnifiedRunSnapshot {
  run_id?: string;
  parent_execution_id?: string | null;
  executor?: string;
  execution_mode?: 'job' | 'workflow' | 'workflow_pipeline' | string;
  tapis_workflow?: {
    provider: 'tapis-workflows' | string;
    workflow_id: string | null;
    run_id: string | null;
    stage_count: number;
  };
  /** Whether the adapter runs before the model or are deferred until its output. */
  adapter_stage?: 'none' | 'pre_model' | 'post_model' | 'flow' | string;
  workflow_stages?: Array<{
    stage_id: string;
    type: 'adapter_input' | 'model' | 'output_handoff' | 'adapter_output' | 'flow_step' | string;
    /** The step's name, on a `flow_step` stage. */
    name?: string;
    depends_on: string[];
    status: string;
    provider: string;
    provider_ids: Record<string, string>;
    output_reference?: unknown;
    error_message?: string | null;
  }>;
  status?: string;
  plan_id?: string;
  model_child_id?: string | null;
  model_job_id?: string | null;
  model_result?: {
    status?: string | null;
    /** What a flow produced, by output name: usually a `tapis://` location. */
    outputs?: Record<string, unknown>;
    [key: string]: unknown;
  } | null;
  output_handoff?: {
    final_output_data_object_id?: string | null;
    final_resource_uri?: string | null;
    result?: unknown;
    publication?: UnifiedPublication | null;
    [key: string]: unknown;
  } | null;
  adapter_runs?: UnifiedAdapterRun[];
  /** The user who started a flow run: only they may resume it. */
  started_by?: string;
  /** Set while the run is `awaiting_edit`. */
  pause?: UnifiedRunPause | null;
  /** Set once the run has continued on an edit. */
  replacement?: UnifiedRunReplacement | null;
  failure_code?: string | null;
  error_message?: string | null;
  [key: string]: unknown;
}

export interface RunHistorySummary {
  run_key: string;
  source: 'workflow' | 'legacy_execution';
  run_kind: 'workflow_pipeline' | 'legacy_model_job';
  status: string;
  effective_started_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  thread_id: string;
  model_id: string;
  model_name: string | null;
  execution_id: string | null;
  model_child_id: string | null;
  parent_execution_id: string | null;
  tapis_workflow?: {
    provider: 'tapis-workflows' | string;
    workflow_id: string | null;
    run_id: string | null;
    stage_count: number;
  } | null;
  plan_id: string | null;
  provenance_completeness: 'complete' | 'partial' | 'unavailable' | 'unknown';
  warnings: string[];
}

export interface RunHistoryDetail extends RunHistorySummary {
  schema_version: number;
  identity: {
    execution_engine: string | null;
    source_id: string;
    plan_hash: string | null;
    parameter_values_hash: string | null;
  };
  model: { id: string; name: string | null; configuration_id: string | null };
  inputs: Array<{ model_io_id: string; resource_id: string | null; name: string | null }>;
  parameters: Array<{
    parameter_id: string;
    requested_value: string | null;
    executed_value: unknown;
  }>;
  outputs: Array<{ model_io_id: string; resource_id: string | null; name: string | null }>;
  workflow: {
    adapter_steps: unknown[];
    adapter_runs: unknown[];
    tapis_workflow?: RunHistorySummary['tapis_workflow'];
    stages: Array<{
      id: string;
      execution_id: string;
      step_key: string;
      stage: string;
      external_id?: string | null;
      idempotency_key: string;
      plan_hash: string;
      parameter_values_hash?: string | null;
      status: string;
      attempt: number;
      output_reference?: unknown;
      error_message?: string | null;
    }>;
    output_handoff: unknown;
    failure_code: string | null;
    events: Array<{ type: string; availability: string; captured_at: string | null }>;
  } | null;
  artifacts: Array<{
    kind: string;
    provider: string;
    source_id: string;
    endpoint: string | null;
    availability: string;
  }>;
  errors: Array<{ code: string | null; message: string; source: string }>;
  status_history: Array<{ status: string; observed_at: string | null; source: string }>;
}

export interface RunHistoryResponse {
  schema_version: number;
  runs: RunHistorySummary[];
  next_cursor: string | null;
}

async function unifiedRequest<T>(
  ensembleManagerApi: string,
  path: string,
  method: 'GET' | 'POST' | 'PUT',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const resp = await fetch(`${ensembleManagerApi}${path}`, {
    method,
    signal,
    headers: ensembleManagerHeaders({ 'Content-Type': 'application/json' }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!resp.ok) throw await toEnsembleManagerError(resp);
  return (await resp.json()) as T;
}

/** Create one public plan for either the legacy engine or the SVO adapter. */
export function createExecutionPlan(
  ensembleManagerApi: string,
  body: {
    executor: UnifiedExecutor;
    thread_id?: string;
    model_id?: string;
    execution_engine?: string;
    adapter_request?: Record<string, unknown> & {
      data_object?: Record<string, unknown>;
    };
    adapter_steps?: Array<{
      adapter_plan_id: string;
      model_io_id: string;
      source_resource_id?: string;
      stage?: 'pre_model' | 'post_model';
      source?: Record<string, unknown>;
    }>;
    post_model_adapter?: {
      model_io_id: string;
      model_output_key: string;
      source_contract: Record<string, unknown>;
      target_contract: Record<string, unknown>;
      target_dataset_specification_id?: string;
    };
    /** Catalog tokens to publish the model output to; unknown tokens are a 422. */
    publish?: string[];
    /**
     * Which declared model output to publish (name or id). Without it the
     * Ensemble Manager takes the first output a requested publisher can take.
     */
    model_output_key?: string;
  },
): Promise<UnifiedExecutionPlan> {
  return unifiedRequest<UnifiedExecutionPlan>(ensembleManagerApi, '/plans', 'POST', body);
}

/** Catalogs a model's output can be published to, with their user-facing parameters. */
export function fetchPlanPublishers(
  ensembleManagerApi: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<PlanPublishersResponse> {
  return unifiedRequest<PlanPublishersResponse>(
    ensembleManagerApi,
    `/plans/publishers?model_id=${encodeURIComponent(modelId)}`,
    'GET',
    undefined,
    signal,
  );
}

/** Submit a previously-created plan; adapter validation happens server-side. */
export function submitExecutionPlan(
  ensembleManagerApi: string,
  body: {
    plan_id: string;
    parameter_values?: Record<string, unknown>;
    max_minutes?: number;
    queue?: string;
    run_name?: string;
    recreate?: boolean;
    dry_run?: boolean;
    execution_id?: string;
    idempotency_key?: string;
    adapter_parameter_values?: Record<string, Record<string, unknown>>;
    /** A flow only: the caller accepts the settings its author chose. */
    accept_flow_settings?: boolean;
  },
): Promise<UnifiedRunSnapshot> {
  return unifiedRequest<UnifiedRunSnapshot>(ensembleManagerApi, '/plans/submit', 'POST', body);
}

/** Retrieve the immutable plan snapshot and its adapter parameter definitions. */
export function fetchExecutionPlan(
  ensembleManagerApi: string,
  planId: string,
  signal?: AbortSignal,
): Promise<UnifiedExecutionPlan> {
  return unifiedRequest<UnifiedExecutionPlan>(
    ensembleManagerApi,
    `/plans/${encodeURIComponent(planId)}`,
    'GET',
    undefined,
    signal,
  );
}

/** Retrieve adapter child-run status through Ensemble Manager. */
export function fetchUnifiedRun(
  ensembleManagerApi: string,
  runId: string,
  signal?: AbortSignal,
): Promise<UnifiedRunSnapshot> {
  return unifiedRequest<UnifiedRunSnapshot>(
    ensembleManagerApi,
    `/plans/runs/${encodeURIComponent(runId)}`,
    'GET',
    undefined,
    signal,
  );
}

/**
 * Cancel a unified execution: Ensemble Manager terminates the adapter's
 * Tapis Workflows run (and its verified model job) as the calling user.
 */
export function cancelUnifiedRun(
  ensembleManagerApi: string,
  runId: string,
  signal?: AbortSignal,
): Promise<UnifiedRunSnapshot> {
  return unifiedRequest<UnifiedRunSnapshot>(
    ensembleManagerApi,
    `/plans/runs/${encodeURIComponent(runId)}/cancel`,
    'POST',
    undefined,
    signal,
  );
}

/**
 * Continue a flow run that stopped for an edit, on a file the user uploaded to the
 * catalog. Ensemble Manager checks the user started the run and may change the
 * thread; the adapter fetches the file as them and refuses one the flow cannot use.
 */
export function resumeUnifiedRun(
  ensembleManagerApi: string,
  runId: string,
  outputKey: string,
  edit: { url: string; dataset_id?: string; resource_id?: string },
  signal?: AbortSignal,
): Promise<UnifiedRunSnapshot> {
  return unifiedRequest<UnifiedRunSnapshot>(
    ensembleManagerApi,
    `/plans/runs/${encodeURIComponent(runId)}/resume`,
    'POST',
    { replacements: { [outputKey]: edit } },
    signal,
  );
}

/** One model in a thread's graph: `key` names it within the graph. */
export interface ThreadGraphNode {
  key: string;
  /** The thread model's configuration id. */
  model_id: string;
  /** A flow, or a plain model (a link source only; at most one per graph). */
  kind?: 'flow' | 'model';
  /** Unset means the default: rerun a node that uses a secret, reuse any other identical one. */
  reuse_policy?: ThreadGraphReusePolicy;
}

export type ThreadGraphReusePolicy = 'if_identical' | 'always_rerun';

/**
 * An edge: the source flow's declared output (by index) feeds a target flow input,
 * or a flow setting (a string setting the flow marks as linkable).
 */
export interface ThreadGraphLink {
  from: { node: string; output: number };
  to: { node: string; input: string } | { node: string; setting: string };
}

/** The name of what a link feeds: the input or the setting. */
export function threadGraphLinkTarget(link: ThreadGraphLink): string {
  return 'setting' in link.to ? link.to.setting : link.to.input;
}

/**
 * A file the user uploaded in place of one node's output; the links from that output
 * read it. `recorded_by` and `recorded_at` are stamped by the server, never the client.
 */
export interface ThreadGraphEdit {
  node: string;
  /** The output's index in the node's declared outputs. */
  output: number;
  output_id: string;
  url: string;
  dataset_id: string;
  resource_id: string;
  from_run_id?: string;
  recorded_by?: string;
  recorded_at?: string;
}

export interface ThreadGraph {
  nodes: ThreadGraphNode[];
  links: ThreadGraphLink[];
  edits?: ThreadGraphEdit[];
  updated_by?: string;
  updated_at?: string;
}

/** What one node of a planned graph carries for the user to accept. */
export interface ThreadGraphPlanNode {
  key: string;
  model_id: string;
  name?: string;
  kind?: 'flow' | 'model';
  /** A model node: its configuration, the declared output its links use, and all its outputs. */
  configuration_id?: string;
  output_index?: number;
  outputs?: Array<{ id?: string; label?: string; name?: string } | string>;
  /** Setting names carry an `n<key>__` prefix. */
  settings?: {
    defaults?: Record<string, unknown>;
    links?: unknown[];
    /** Outside services the node sends data to (a reused node lists none). */
    sends_data?: ThreadGraphSendsData[];
    /** Edits another user recorded that this run would fetch with the runner's token. */
    edits?: Array<{ node: string; output: number | string; recorded_by?: string }>;
  };
  /** Why the node reruns or is reused by default, and the policy in force. */
  reuse?: { policy?: ThreadGraphReusePolicy; default?: ThreadGraphReusePolicy; reasons?: string[] };
}

export interface ThreadGraphSendsData {
  node?: string;
  service: string;
  what?: string;
  step?: string;
}

/** An edit as the plan reads it back. */
export interface ThreadGraphPlanEdit extends ThreadGraphEdit {
  check?: string | null;
  fingerprint_known?: boolean;
  /** The edit was made against an older result of its source node. */
  stale?: boolean;
  original?: { run_id?: string; location?: string };
}

export interface ThreadGraphPlan {
  plan_id: string;
  plan_hash?: string;
  adapter_plan_id?: string;
  graph_digest: string;
  nodes: ThreadGraphPlanNode[];
  edits?: ThreadGraphPlanEdit[];
  sends_data?: ThreadGraphSendsData[];
  /** Saved credentials the whole run needs; absent from an older server. */
  required_secrets?: RequiredSecret[];
  secrets_ready?: boolean;
  owner_credentials?: OwnerCredential[];
  owner_credentials_ready?: boolean;
  /** Includes `n<key>__max_minutes` and `n<key>__queue` for a model node's run options. */
  parameters?: Array<{
    name?: string;
    default?: unknown;
    /** The run needs a value for it. */
    required?: boolean;
    /** The service fills it in (a link or the service itself): the runner gives nothing. */
    managed?: boolean;
    [key: string]: unknown;
  }>;
  /** The values the thread already holds for those parameters. */
  parameter_values?: Record<string, unknown>;
}

export type ThreadGraphNodeStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'reused';

/** Where a reused node's result came from: an earlier run of the same node. */
export interface ThreadGraphReusedFrom {
  run_id: string;
  node_key?: string;
  completed_at?: string;
  /** `identical` (same inputs, settings and code) or `policy` (the user's reuse policy). */
  reason?: 'identical' | 'policy' | string;
  age_seconds?: number;
}

/** The edit a run read in place of an output (from the plan record). */
export interface ThreadGraphOutputEdit {
  recorded_by?: string;
  recorded_at?: string;
  dataset_id?: string;
  resource_id?: string;
  url?: string;
  sha256?: string;
  /** Where the node's own result was in this run, which the copy replaced. */
  original_location?: string;
}

export interface ThreadGraphNodeJob {
  uuid?: string;
  verified?: boolean;
  health?: 'stalled' | string;
}

export interface ThreadGraphRunNode {
  key: string;
  model_id: string;
  execution_id?: string | null;
  status: ThreadGraphNodeStatus | string;
  steps?: Array<{ step: string | number; name?: string; status?: string; message?: string }>;
  /**
   * A flow node lists its outputs (each may carry `edited` when a run read an edit in
   * its place); a model node keys them by declared output id.
   */
  outputs?: unknown[] | Record<string, unknown>;
  kind?: 'flow' | 'model';
  /** A model node's Tapis job. */
  job?: ThreadGraphNodeJob;
  /** Set when the node was not run again: its outputs are those of an earlier run. */
  reused_from?: ThreadGraphReusedFrom;
  /** Why the node failed, when it did. */
  error_message?: string | null;
}

/** Whether a node step is the `edit:<output>` step an edit adds under its source node. */
export function isGraphEditStep(step: { step: string | number }): boolean {
  return String(step.step).startsWith('edit:');
}

export interface ThreadGraphRun {
  run: UnifiedRunSnapshot;
  nodes: ThreadGraphRunNode[];
}

/**
 * A required flow input with neither a link nor a dataset. A graph saves with gaps; it cannot be
 * planned until they are filled. An Ensemble Manager that predates gaps answers none.
 */
export interface ThreadGraphGap {
  node: string;
  input: string;
}

/** The configured base already ends in `/v1`, as for every other route here. */
function threadGraphPath(threadId: string, suffix = ''): string {
  return `/threads/${encodeURIComponent(threadId)}/graph${suffix}`;
}

/** The thread's graph, or `{graph: null}` when it has none. */
export function getThreadGraph(
  ensembleManagerApi: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<{ graph: ThreadGraph | null }> {
  return unifiedRequest(ensembleManagerApi, threadGraphPath(threadId), 'GET', undefined, signal);
}

/**
 * Replace the thread's graph. `base_updated_at` is the `updated_at` of the snapshot the
 * body was made from: the server answers `409 GRAPH_STALE` when the saved one is newer.
 */
export function putThreadGraph(
  ensembleManagerApi: string,
  threadId: string,
  body: {
    nodes: ThreadGraphNode[];
    links: ThreadGraphLink[];
    edits?: ThreadGraphEdit[];
    base_updated_at?: string;
  },
): Promise<{ graph: ThreadGraph; gaps?: ThreadGraphGap[] }> {
  return unifiedRequest(ensembleManagerApi, threadGraphPath(threadId), 'PUT', body);
}

/** One thing an update keeps, changes or asks about. */
export interface ThreadModelUpdateItem {
  kind: 'input' | 'setting' | 'link' | 'edit' | 'output';
  name: string;
  to_name?: string;
  reason?: string;
}

/** What moving a thread model to its replacement would do. Nothing is written to get it. */
export interface ThreadModelUpdatePreview {
  from: { id: string; label: string };
  to: { id: string; label: string; owner: string; pieces: Array<{ id: string; label: string }> };
  kept: ThreadModelUpdateItem[];
  /** Matched, but worth a look: `matched_by_variable` or `type_changed`. */
  check: ThreadModelUpdateItem[];
  /** Left behind: `no_match` or `tie`. */
  dropped: ThreadModelUpdateItem[];
  /** Reset to the new version's default: `value_rejected` or `new_setting`. */
  defaulted: ThreadModelUpdateItem[];
  /** Required by the new version and filled by nothing yet: `required`. */
  needs: ThreadModelUpdateItem[];
  new_secrets: Array<{ name: string; label?: string }>;
  plan_hash: string;
}

export interface ThreadModelUpdateResult {
  thread_model_id: string;
  from: { id: string; label: string };
  to: { id: string; label: string };
  graph: ThreadGraph | null;
  gaps: ThreadGraphGap[];
}

/** The server's codes for a refused update. */
export type ThreadModelUpdateErrorCode =
  | 'THREAD_MODEL_NOT_FOUND'
  | 'UPDATE_TARGET_FORBIDDEN'
  | 'UPDATE_TARGET_CHANGED'
  | 'THREAD_RUN_ACTIVE'
  | 'PLAN_CHANGED'
  | 'CONFIRMATION_REQUIRED';

function threadModelUpdatePath(threadId: string, threadModelId: string): string {
  return `/threads/${encodeURIComponent(threadId)}/models/${encodeURIComponent(threadModelId)}/update`;
}

/** What an update would do, or `{update: null}` when the model has no readable replacement. */
export function getThreadModelUpdate(
  ensembleManagerApi: string,
  threadId: string,
  threadModelId: string,
  signal?: AbortSignal,
): Promise<{ update: ThreadModelUpdatePreview | null }> {
  return unifiedRequest(
    ensembleManagerApi,
    threadModelUpdatePath(threadId, threadModelId),
    'GET',
    undefined,
    signal,
  );
}

/**
 * Move a thread model to `to`. `plan_hash` is the one the preview gave: the server answers
 * `409 PLAN_CHANGED` when the thread changed since. `confirmed` answers a preview that listed
 * items to check or new saved credentials; without it the server may answer
 * `409 CONFIRMATION_REQUIRED`.
 */
export function postThreadModelUpdate(
  ensembleManagerApi: string,
  threadId: string,
  threadModelId: string,
  body: { to: string; plan_hash: string; confirmed?: boolean },
): Promise<ThreadModelUpdateResult> {
  return unifiedRequest(
    ensembleManagerApi,
    threadModelUpdatePath(threadId, threadModelId),
    'POST',
    body,
  );
}

/** Plan the whole graph as one run; the plan lists what each node asks the user to accept. */
export function planThreadGraph(
  ensembleManagerApi: string,
  threadId: string,
): Promise<ThreadGraphPlan> {
  return unifiedRequest(ensembleManagerApi, threadGraphPath(threadId, '/plan'), 'POST', {});
}

/** Submit a planned graph with the nodes whose settings the user accepted. */
export function submitThreadGraph(
  ensembleManagerApi: string,
  threadId: string,
  body: {
    plan_id: string;
    graph_digest: string;
    accepted_nodes: string[];
    /** Node keys that must run again even if an earlier run's result could be reused. */
    force_fresh?: string[];
    parameter_values?: Record<string, unknown>;
  },
): Promise<UnifiedRunSnapshot> {
  return unifiedRequest(ensembleManagerApi, threadGraphPath(threadId, '/submit'), 'POST', body);
}

/** A graph run: the run record plus one row per node. */
export function getThreadGraphRun(
  ensembleManagerApi: string,
  threadId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<ThreadGraphRun> {
  return unifiedRequest(
    ensembleManagerApi,
    threadGraphPath(threadId, `/runs/${encodeURIComponent(runId)}`),
    'GET',
    undefined,
    signal,
  );
}

/** Statuses after which a unified run no longer changes on its own. */
export const UNIFIED_TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function isUnifiedRunTerminal(run: Pick<UnifiedRunSnapshot, 'status'> | undefined): boolean {
  return Boolean(run?.status && UNIFIED_TERMINAL_STATUSES.has(String(run.status)));
}

/** Read the server-owned run history for one problem-formulation subtask. */
export function fetchRunHistory(
  ensembleManagerApi: string,
  threadId: string,
  options: { modelId?: string; limit?: number; cursor?: string } = {},
  signal?: AbortSignal,
): Promise<RunHistoryResponse> {
  const params = new URLSearchParams();
  if (options.modelId) params.set('model_id', options.modelId);
  if (options.limit) params.set('limit', String(options.limit));
  if (options.cursor) params.set('cursor', options.cursor);
  const query = params.toString();
  return unifiedRequest<RunHistoryResponse>(
    ensembleManagerApi,
    `/threads/${encodeURIComponent(threadId)}/runs${query ? `?${query}` : ''}`,
    'GET',
    undefined,
    signal,
  );
}

/** Read one normalized provenance packet from the server-owned run history. */
export function fetchRunHistoryDetail(
  ensembleManagerApi: string,
  threadId: string,
  runKey: string,
  signal?: AbortSignal,
): Promise<RunHistoryDetail> {
  return unifiedRequest<RunHistoryDetail>(
    ensembleManagerApi,
    `/threads/${encodeURIComponent(threadId)}/runs/${encodeURIComponent(runKey)}`,
    'GET',
    undefined,
    signal,
  );
}

/** The three path segments that address one thread on the publish routes. */
export interface SubtaskIds {
  problemStatementId: string;
  taskId: string;
  threadId: string;
}

/**
 * Base URL of one subtask (thread) on the Ensemble Manager.
 *
 * Each id is one path segment. TACC's are opaque and need no escaping, but the
 * legacy `mint://…/…` form carries slashes, which would otherwise split into
 * extra segments and miss the route entirely.
 */
function subtaskUrl(ensembleManagerApi: string, ids: SubtaskIds): string {
  return (
    `${ensembleManagerApi}/problemStatements/${encodeURIComponent(ids.problemStatementId)}` +
    `/tasks/${encodeURIComponent(ids.taskId)}` +
    `/subtasks/${encodeURIComponent(ids.threadId)}`
  );
}

/**
 * Register a thread's run outputs in the data catalog, so the Results step can
 * show them.
 *
 * The route publishes every execution under the *subtask* (thread), not under
 * one model, which is why `modelId` is not a parameter — the legacy UI calls
 * the same route from its own per-model button
 * (`ui/src/screens/modeling/thread/mint-results.ts:_fetchAllResults`).
 *
 * The server answers 400 `No executions found to publish` when every
 * per-execution registration threw, because it catches each one and counts
 * successes — so a 400 here means "all of them failed", not "there were none".
 * The caller surfaces the message rather than dropping it (#110).
 */
export async function publishResults(ensembleManagerApi: string, ids: SubtaskIds): Promise<void> {
  const resp = await fetch(`${subtaskUrl(ensembleManagerApi, ids)}/outputs`, {
    method: 'POST',
    headers: ensembleManagerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({}),
  });
  if (!resp.ok) {
    throw await toEnsembleManagerError(resp);
  }
}

/**
 * Register the outputs of ONE execution.
 *
 * Nothing republishes by itself, so this is the call behind the per-run
 * "Publish this execution now" button: the user promotes a file, then presses
 * it (#261). The bulk route above walks every execution of the thread instead.
 *
 * It answers the same 422 `NO_OUTPUTS_DECLARED` as the bulk route when the
 * model configuration declares no output.
 */
export async function publishExecution(
  ensembleManagerApi: string,
  ids: SubtaskIds,
  executionId: string,
): Promise<void> {
  const url = `${subtaskUrl(ensembleManagerApi, ids)}/executions/${encodeURIComponent(executionId)}/outputs`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: ensembleManagerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({}),
  });
  if (!resp.ok) {
    throw await toEnsembleManagerError(resp);
  }
}

/** One file that an execution archived. Mirrors the server's `ExecutionFile`. */
export interface ExecutionFile {
  /** The file name, without the folder. */
  name: string;
  /** The path on the archive system. It tells two files of the same name apart. */
  path: string;
  /** The size in bytes. */
  size: number;
  /** The `tapis://` URI. CKAN reads this URI as it is. */
  url: string;
}

/**
 * List the files that an execution archived.
 *
 * MINT stores none of these files: the server reads them live from Tapis with
 * the user's own token. An execution that archived nothing answers an empty
 * list, which is not an error — the run may still be on its way.
 */
export async function fetchExecutionFiles(
  ensembleManagerApi: string,
  executionId: string,
  signal?: AbortSignal,
): Promise<ExecutionFile[]> {
  const url = `${ensembleManagerApi}/executions/${encodeURIComponent(executionId)}/files`;
  const resp = await fetch(url, { signal, headers: ensembleManagerHeaders() });
  if (!resp.ok) {
    throw await toEnsembleManagerError(resp);
  }
  const body = (await resp.json()) as { files?: ExecutionFile[] };
  return body.files ?? [];
}

/** A result of an execution that points at Tapis storage, marked by Tapis. */
export interface ExecutionResultLocation {
  name: string;
  /** The `tapis://` URI of the result. */
  url: string;
  /** Whether Tapis says the URI is a file or a folder. */
  kind: 'file' | 'folder';
}

/**
 * List an execution's archived files together with its results, each marked a
 * file or a folder by Tapis (the server asks with the user's own token).
 */
export async function fetchExecutionListing(
  ensembleManagerApi: string,
  executionId: string,
  signal?: AbortSignal,
): Promise<{ files: ExecutionFile[]; results: ExecutionResultLocation[] }> {
  const url = `${ensembleManagerApi}/executions/${encodeURIComponent(executionId)}/files`;
  const resp = await fetch(url, { signal, headers: ensembleManagerHeaders() });
  if (!resp.ok) {
    throw await toEnsembleManagerError(resp);
  }
  const body = (await resp.json()) as {
    files?: ExecutionFile[];
    results?: ExecutionResultLocation[];
  };
  return { files: body.files ?? [], results: body.results ?? [] };
}

/** Split a `tapis://<system>/<path>` URI into its system and path, or null. */
/**
 * Whether the download route will serve a listed file: it serves a run's result
 * files, what lies inside a result folder, and the files beside a result file.
 * The server decides; this only keeps a button from being offered that it
 * would refuse, as for a model job's archive that holds no result.
 */
export function isResultDownload(fileUrl: string, results: ExecutionResultLocation[]): boolean {
  const file = parseTapisUri(fileUrl);
  if (!file) return false;
  const parent = (path: string) => path.split('/').slice(0, -1).join('/');
  return results.some((result) => {
    const at = parseTapisUri(result.url);
    if (!at || at.systemId !== file.systemId) return false;
    if (file.path === at.path || file.path.startsWith(`${at.path}/`)) return true;
    return (
      result.kind === 'file' && parent(at.path) !== '' && parent(at.path) === parent(file.path)
    );
  });
}

export function parseTapisUri(uri: string): { systemId: string; path: string } | null {
  if (!uri.startsWith('tapis://')) return null;
  try {
    const parsed = new URL(uri);
    const path = parsed.pathname
      .split('/')
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment))
      .join('/');
    return parsed.hostname && path ? { systemId: parsed.hostname, path } : null;
  } catch {
    return null;
  }
}

const FORBIDDEN_FILE_MESSAGE = 'Your account cannot read this file in Tapis storage.';

function filenameFromDisposition(header: string | null, fallbackPath: string): string {
  const star = header?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star);
    } catch {
      // fall through to the plain form
    }
  }
  const plain = header?.match(/filename="([^"]+)"/i)?.[1];
  return plain ?? fallbackPath.split('/').pop() ?? 'download';
}

async function requestExecutionFile(
  ensembleManagerApi: string,
  executionId: string,
  file: { systemId: string; path: string },
  signal?: AbortSignal,
): Promise<Response> {
  const query = new URLSearchParams({ path: file.path, systemId: file.systemId });
  const url = `${ensembleManagerApi}/executions/${encodeURIComponent(executionId)}/files/content?${query}`;
  const resp = await fetch(url, { signal, headers: ensembleManagerHeaders() });
  if (!resp.ok) {
    const error = await toEnsembleManagerError(resp);
    if (resp.status === 403) {
      throw new EnsembleManagerError(403, FORBIDDEN_FILE_MESSAGE, error.code, error.details);
    }
    throw error;
  }
  return resp;
}

/**
 * Fetch one result file through the Ensemble Manager, with the user's token.
 * The server streams it from Tapis; the browser cannot open a `tapis://` URI.
 */
export async function downloadExecutionFile(
  ensembleManagerApi: string,
  executionId: string,
  file: { systemId: string; path: string },
  signal?: AbortSignal,
): Promise<{ blob: Blob; filename: string }> {
  const resp = await requestExecutionFile(ensembleManagerApi, executionId, file, signal);
  return {
    blob: await resp.blob(),
    filename: filenameFromDisposition(resp.headers?.get('Content-Disposition') ?? null, file.path),
  };
}

/**
 * Read only the start of a result file, for a preview. The route is the same as
 * the download's and it does not answer a `Range` request, so the body is read
 * as a stream and cancelled once `maxBytes` have arrived: the rest of a large
 * file is never pulled into the browser.
 */
export async function readExecutionFilePrefix(
  ensembleManagerApi: string,
  executionId: string,
  file: { systemId: string; path: string },
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const resp = await requestExecutionFile(ensembleManagerApi, executionId, file, signal);
  const reader = resp.body?.getReader?.();
  if (!reader) {
    // No streaming body (an old browser): read it, then keep the start.
    const blob = await resp.blob();
    const start = blob.slice(0, maxBytes);
    const buffer =
      typeof start.arrayBuffer === 'function'
        ? await start.arrayBuffer()
        : await new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(start);
          });
    return { bytes: new Uint8Array(buffer), truncated: blob.size > maxBytes };
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.length;
    }
    if (received > maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(received, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const room = bytes.length - offset;
    if (room <= 0) break;
    bytes.set(chunk.length > room ? chunk.subarray(0, room) : chunk, offset);
    offset += Math.min(chunk.length, room);
  }
  return { bytes, truncated };
}

/** Save a blob as a file through a temporary object URL. */
export function saveBlob(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(objectUrl);
}

/** Fetch the raw log text for one execution. Caller handles ANSI cleanup. */
export async function fetchExecutionLog(
  ensembleManagerApi: string,
  executionId: string,
  signal?: AbortSignal,
): Promise<string> {
  const resp = await fetch(`${ensembleManagerApi}/executions/${executionId}/logs`, {
    signal,
    headers: ensembleManagerHeaders(),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.text();
}
