import { Search } from 'lucide-react';
import { Target } from 'lucide-react';
import { gql, useQuery } from '@apollo/client';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { FlowBadge } from '@/components/common/FlowBadge';
import { LoadingSpinner } from '@/components/common/LoadingSpinner';
import {
  ModelConfigInfo,
  ModelSetupInfo,
  Thread,
  ThreadModel,
  extractModelIO,
  useGetModelTreeWithRegionsQuery,
} from '@/graphql/generated/modeling';
import { threadAccess } from '@/lib/modeling/thread-access';
import { useAuth } from '@/lib/auth/useAuth';
import { collectionInputsFromFlow } from '@/lib/thread-execution';
import { slugFromUri } from '@/lib/uri';
import type { ModelRow } from '@/lib/model-map';
import { useRetiredConfigurationIds, type UpdateTarget } from '@/hooks/useRetiredConfigurationIds';
import { useModelUpdates } from '@/hooks/useModelUpdates';
import { UpdateModelButton } from '@/components/modeling/UpdateModelButton';
import { withoutRetired } from '@/lib/retired-configurations';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import { Tooltip } from '@/components/ui/tooltip';
import { useRemoveModel } from '@/components/modeling/useRemoveModel';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useDataCatalogVariableAvailability } from '@/hooks/useDataCatalog';
import { useSemanticSearch } from '@/hooks/useSemanticSearch';
import { useFlowAvailability } from '@/hooks/useFlowAvailability';
import { useModelDescriptions } from '@/hooks/useModelDescriptions';
import { flowUnavailableMessage } from '@/lib/flow-availability';
import { useToast } from '@/components/ui/use-toast';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import type { ThreadGraph } from '@/lib/ensemble-manager';
import {
  RUN_GRAPH_ONE_PLAIN_REASON,
  RUN_GRAPH_PAUSES_REASON,
  PAUSES_REASON,
  addRefusal,
  chosenKey,
  fitLine,
  inRun,
  openInputCount,
  openInputsText,
} from '@/lib/run-map';
import type {
  ExecutionSummaryMap,
  ModelEnsembleMap,
  ThreadExecutionData,
} from '@/graphql/generated/execution';
import {
  RUN_ACTIVE_REASON,
  useRunEditor,
  type ExecutionData,
  type Problem,
} from '@/hooks/useRunEditor';
import { cn } from '@/lib/utils';
import {
  inferReachableModelConfigurationIds,
  type ContractTransform,
  type InferenceModelOutput,
} from '@/lib/modeling/outcome-driver-inference';
import { StepShell } from './StepShell';
import { FilteredByBanner } from './FilteredByBanner';
import { RunPrerequisitesNotice } from './RunPrerequisitesNotice';
import { assignmentsFromBindings } from './DatasetsStep';
import { saveProblemFor } from './graphRun';
import { ThreadGraphSection } from './ThreadGraphSection';
import { ioDisplayName, variableDisplayName } from '@/lib/variable-names';

export const ModelOutcomeAdapterInferenceDocument = gql`
  query GetModelOutcomeAdapterInference {
    adapterTransforms: adapter_transform_spec {
      id
      name
      description
      contracts {
        id
        role
        standard_variable_uri
        format
        unit
      }
    }
  }
`;

interface ModelOutcomeAdapterInferenceData {
  adapterTransforms: Array<{
    id?: string | null;
    name?: string | null;
    description?: string | null;
    contracts: Array<{
      id?: string | null;
      role: string;
      standard_variable_uri?: string | null;
      format?: string | null;
      unit?: string | null;
    }>;
  }>;
}

interface ModelsStepProps {
  thread: Thread;
  onUpdated: () => void;
  onContinue: () => void;
  onBack?: () => void;
  /** Optional: jump back to the Variables step (banner edit link). */
  onEditIndicator?: () => void;
  /** The run graph the editor last read or saved, so the rest of the page follows its edits. */
  onGraphChange?: (graph: ThreadGraph | null) => void;
  /** Geometry selected in Problem Framing, used for data-feasibility filtering. */
  regionGeometry?: unknown;
  /** What the Run map reads of the sub-task's runs, datasets and settings. */
  execution?: {
    summary?: ExecutionSummaryMap;
    ensembles?: ModelEnsembleMap;
    persistedData?: ThreadExecutionData['data'];
    /** A run on the sub-task is not terminal. */
    runActive?: boolean;
  };
  /** Read the execution data again, before a Remove counts what it would lose. */
  refetchExecution?: () => Promise<ExecutionData | undefined>;
}

function rowFromConfig(cfg: ModelConfigInfo | ModelSetupInfo, parent?: ModelConfigInfo): ModelRow {
  const io = extractModelIO(cfg);
  const regions = cfg.regions.length > 0 ? cfg.regions : (parent?.regions ?? []);
  const flow = ('flow' in cfg ? cfg.flow : null) ?? parent?.flow;
  return {
    id: cfg.id,
    searchIds: parent ? [cfg.id, parent.id] : [cfg.id],
    name: cfg.label ?? cfg.id,
    description: 'description' in cfg ? cfg.description : null,
    region: regions.map((r) => r.region.label ?? r.region.id).join(', '),
    producesIds: io.producesVariableIds,
    producesLabels: io.outputs.flatMap((o) => o.variableLabels),
    producesNames: io.outputs.flatMap((o) =>
      o.variableLabels.map((variableLabel) => ioDisplayName({ label: o.name, variableLabel })),
    ),
    outputLabels: io.outputs.map((output) =>
      ioDisplayName({ label: output.name, variableLabel: output.variableLabels[0] }),
    ),
    outputVarIds: io.outputs.map((output) => output.variableIds),
    outputIds: io.outputs.map((output) => output.id),
    outputContracts: io.outputs.flatMap((output) => {
      const ids = output.variableIds.length > 0 ? output.variableIds : [''];
      return ids.map((id, index) => ({
        id,
        label: ioDisplayName({
          label: output.name,
          variableLabel: output.variableLabels[index] ?? output.variableLabels[0],
        }),
        format: output.format,
      }));
    }),
    needs: io.inputs.map((i) => ({
      id: i.id,
      name: i.name,
      varIds: i.variableIds,
      varLabels: i.variableLabels,
      optional: i.optional,
    })),
    isFlow: Boolean(flow),
    pauses: (flow?.steps ?? []).some((step) => step.pause_after === true),
    takesCollection: collectionInputsFromFlow(flow).length > 0,
  };
}

type OutcomeMatch = 'produces' | 'transforms';

/** The part of a standard-variable id or label that names it, lower-cased. */
function outcomeName(value: string): string {
  return slugFromUri(value.trim()).toLowerCase();
}

/**
 * True when the row declares the outcome as one of its outputs. The id is
 * compared first; the name (the URI slug or the label) bridges a flow whose
 * output was registered under another namespace for the same variable.
 */
function rowProducesOutcome(
  row: Pick<ModelRow, 'producesIds' | 'producesLabels'>,
  outcome: string,
  outcomeLabel?: string | null,
): boolean {
  if (row.producesIds.includes(outcome)) return true;
  const names = new Set([outcomeName(outcome), outcomeLabel ? outcomeName(outcomeLabel) : '']);
  names.delete('');
  return [...row.producesIds, ...row.producesLabels].some(
    (value) => value && names.has(outcomeName(value)),
  );
}

function flattenToRows(
  data: ReturnType<typeof useGetModelTreeWithRegionsQuery>['data'],
  retiredIds: ReadonlySet<string>,
  keepIds: ReadonlySet<string>,
): ModelRow[] {
  if (!data) return [];
  const rows: ModelRow[] = [];
  for (const sw of withoutRetired(data, retiredIds, keepIds).modelcatalog_software) {
    for (const ver of sw.versions) {
      for (const cfg of ver.configurations) {
        if (cfg.child_configurations.length > 0) {
          for (const setup of cfg.child_configurations) {
            rows.push({ ...rowFromConfig(setup, cfg), retired: retiredIds.has(setup.id) });
          }
        } else {
          rows.push({ ...rowFromConfig(cfg), retired: retiredIds.has(cfg.id) });
        }
      }
    }
  }
  return rows;
}

/** Why a run graph cannot take a model, or null when it can (or there is no saved graph). */
function graphReason(
  graph: ThreadGraph | null,
  row: ModelRow,
  models: readonly ModelRow[],
): string | null {
  const reason = addRefusal(graph, row, [...models.filter((m) => m.id !== row.id), row]);
  if (!reason) return null;
  return reason === PAUSES_REASON ? RUN_GRAPH_PAUSES_REASON : RUN_GRAPH_ONE_PLAIN_REASON;
}

/** The Remove button of a model in the run: the cards and the outcome alert gate it the same way. */
function RemoveModelButton({
  busy,
  canEdit,
  removeReason,
  onRemove,
  label,
  children = 'Remove',
  className,
}: {
  busy: boolean;
  canEdit: boolean;
  /** Why Remove is unavailable (a run is moving), or null. */
  removeReason: string | null;
  onRemove: () => void;
  label: string;
  children?: ReactNode;
  className?: string;
}) {
  if (removeReason) {
    return (
      <Tooltip content={removeReason}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={className}
          aria-disabled
          aria-label={label}
        >
          {children}
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={className}
      disabled={busy || !canEdit}
      aria-label={label}
      onClick={onRemove}
    >
      {children}
    </Button>
  );
}

function ModelCard({
  row,
  onMap,
  fit,
  reason,
  offGraph,
  busy,
  canEdit,
  removeReason,
  onAdd,
  onRemove,
  outcomeMatch,
  outcomeLabel,
  updateTarget = null,
  onUpdate,
}: {
  row: ModelRow;
  /** The model is on the sub-task, so it is on the map and in the run. */
  onMap: boolean;
  /** How the model would fit the map, for a model not on it. */
  fit: string | null;
  /** On a sub-task with a saved graph: why the graph cannot take the model. */
  reason: string | null;
  /** On the sub-task but not in the saved graph (§2a); "Not in the run graph yet". */
  offGraph: boolean;
  busy: boolean;
  canEdit: boolean;
  /** Why Remove is unavailable (a run is moving), or null. */
  removeReason: string | null;
  onAdd: (row: ModelRow) => void;
  onRemove: (row: ModelRow) => void;
  /** How the row reaches the chosen outcome, when one is chosen. */
  outcomeMatch?: OutcomeMatch | null;
  outcomeLabel?: string | null;
  /** Where the update of a retired model on the sub-task leads. */
  updateTarget?: UpdateTarget | null;
  onUpdate?: () => void;
}) {
  // Asked only for a flow, and only once per flow per session. An unanswered or
  // failed check leaves the card addable: plan and submit still refuse correctly.
  const unavailable = flowUnavailableMessage(useFlowAvailability(row.isFlow ? row.id : null));
  // A model already on the map can still be removed.
  const blocked = unavailable !== null && !onMap;
  const removeButton = (
    <RemoveModelButton
      busy={busy}
      canEdit={canEdit}
      removeReason={removeReason}
      label={`Remove ${row.name} from the run`}
      onRemove={() => onRemove(row)}
    />
  );
  return (
    <div
      className={cn(
        'rounded border p-3 text-sm transition-colors',
        unavailable !== null && 'opacity-60',
        onMap ? 'border-info/50 bg-info/10' : blocked && 'bg-muted',
      )}
      data-testid={`model-card-${row.id}`}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2 font-medium">
          {row.name}
          {row.isFlow && <FlowBadge />}
          {row.retired && <StatusBadge tone="warning">Retired</StatusBadge>}
          {row.retired && onUpdate && (
            <UpdateModelButton
              name={row.name}
              target={updateTarget}
              disabled={busy || !canEdit}
              onClick={onUpdate}
              testId={`model-update-${row.id}`}
            />
          )}
        </div>
        {fit && (
          <div className="text-xs font-medium text-foreground" data-testid="model-fit-line">
            {fit}
          </div>
        )}
        {outcomeMatch && outcomeLabel && (
          <div
            className={cn(
              'text-xs font-medium',
              outcomeMatch === 'produces' ? 'text-green-800' : 'text-blue-800',
            )}
            data-testid="outcome-reason"
          >
            {outcomeMatch === 'produces'
              ? `Produces ${outcomeLabel}`
              : `Can be transformed into ${outcomeLabel}`}
          </div>
        )}
        {row.takesCollection && (
          <div className="text-xs text-purple-800">Takes a set of files as one input</div>
        )}
        {unavailable && (
          <div className="text-xs text-amber-800" data-testid="flow-unavailable">
            {unavailable}
          </div>
        )}
        {row.region && <div className="text-xs text-muted-foreground">{row.region}</div>}
        {row.description && (
          <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{row.description}</p>
        )}
        <div className="mt-1.5 flex flex-wrap gap-1">
          {row.producesLabels.length > 0 ? (
            row.producesLabels.map((code, index) => (
              <Tooltip key={`${row.id}-produces-${index}`} content={code}>
                <span className="rounded bg-green-100 px-1.5 py-0.5 text-xs text-green-800">
                  Produces: {row.producesNames[index] ?? code}
                </span>
              </Tooltip>
            ))
          ) : (
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">
              Output metadata unavailable
            </span>
          )}
          {row.needs.length > 0 ? (
            <span className="rounded bg-blue-100 px-1.5 py-0.5 text-xs text-blue-800">
              Model inputs ({row.needs.length}):{' '}
              {row.needs
                .map((n) => ioDisplayName({ label: n.name, variableLabel: n.varLabels[0] }))
                .join(', ')}
            </span>
          ) : (
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">
              Input metadata unavailable
            </span>
          )}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="model-card-action">
          {onMap ? (
            <>
              <span className="text-xs font-medium text-foreground">
                {reason
                  ? `Not in the run graph: ${reason}`
                  : offGraph
                    ? 'On the sub-task. Not in the run graph yet'
                    : 'On the map, in the run'}
              </span>
              {removeButton}
            </>
          ) : reason ? (
            <span className="text-xs text-muted-foreground" data-testid="model-card-reason">
              {reason}
            </span>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={busy || !canEdit || blocked}
              aria-label={`Add ${row.name} to the run`}
              onClick={() => onAdd(row)}
            >
              Add to run
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ModelsStep({
  thread,
  onUpdated,
  onContinue,
  onBack,
  onEditIndicator,
  onGraphChange,
  regionGeometry,
  execution,
  refetchExecution,
}: ModelsStepProps) {
  const { user } = useAuth();
  const { toast } = useToast();
  const perm = threadAccess(thread, user?.username ?? null);

  const [searchText, setSearchText] = useState('');
  const [showAllRegions, setShowAllRegions] = useState(false);
  const [showAllDataModels, setShowAllDataModels] = useState(false);
  const indicator = thread.response_variable_id ?? null;
  const { data, loading, error } = useGetModelTreeWithRegionsQuery();
  const adapterInferenceQ = useQuery<ModelOutcomeAdapterInferenceData>(
    ModelOutcomeAdapterInferenceDocument,
    { fetchPolicy: 'cache-first', skip: !indicator },
  );

  const { retiredIds } = useRetiredConfigurationIds();
  // Models already on the thread stay listed, marked Retired when they are.
  const threadConfigurationIds = useMemo(
    () =>
      new Set(
        (thread.thread_models ?? []).flatMap((tm: ThreadModel) =>
          tm.modelcatalog_configuration_id ? [tm.modelcatalog_configuration_id] : [],
        ),
      ),
    [thread.thread_models],
  );
  const allRows = useMemo(
    () => flattenToRows(data, retiredIds, threadConfigurationIds),
    [data, retiredIds, threadConfigurationIds],
  );
  // The models saved on the thread: what a graph's nodes must refer to.
  const threadRows = useMemo(
    () => allRows.filter((row) => threadConfigurationIds.has(row.id)),
    [allRows, threadConfigurationIds],
  );
  // The same rows with what each model, input and output is: the Run map panel's help text.
  const describedRows = useModelDescriptions(threadRows);
  // Every catalog name, so a graph node whose model left the thread is still named.
  const catalog = useMemo(() => {
    const names: Record<string, { name: string; retired?: boolean }> = {};
    for (const row of flattenToRows(data, new Set(), new Set())) {
      names[row.id] = { name: row.name, retired: retiredIds.has(row.id) };
    }
    return names;
  }, [data, retiredIds]);
  // Inputs with a dataset chosen on the Inputs step: a link is never made into one.
  // The dataset each of those inputs reads, so the map can tell when shared inputs differ.
  const chosenDatasets = useMemo(() => {
    const ids = new Map<string, string>();
    const found = assignmentsFromBindings(
      execution?.ensembles ?? {},
      execution?.persistedData ?? {},
    );
    for (const [modelId, inputs] of Object.entries(found)) {
      for (const [inputId, assignment] of Object.entries(inputs)) {
        ids.set(chosenKey(modelId, inputId), assignment.datasetId);
      }
    }
    return ids;
  }, [execution?.ensembles, execution?.persistedData]);
  const chosen = useMemo(() => {
    const keys = new Set<string>();
    const found = assignmentsFromBindings(
      execution?.ensembles ?? {},
      execution?.persistedData ?? {},
    );
    for (const [modelId, inputs] of Object.entries(found)) {
      for (const inputId of Object.keys(inputs)) keys.add(chosenKey(modelId, inputId));
    }
    return keys;
  }, [execution?.ensembles, execution?.persistedData]);
  // Every write of the map goes through this one editor.
  const editor = useRunEditor({
    api: getEnsembleManagerApiUrl(),
    threadId: thread.id,
    userid: user?.username,
    threadModels: thread.thread_models ?? [],
    rows: threadRows,
    execution: {
      summary: execution?.summary,
      ensembles: execution?.ensembles,
      runActive: execution?.runActive,
      chosen,
    },
    refetchExecution,
    onUpdated,
    describeError: saveProblemFor,
  });
  useEffect(() => {
    if (editor.loaded) onGraphChange?.(editor.graph);
  }, [editor.graph, editor.loaded, onGraphChange]);
  // A graph whose nodes all point at models no longer on the sub-task (the last model was
  // removed) is not one a new model must fit into: the next Add replaces it.
  const liveGraph = useMemo(
    () =>
      editor.graph && editor.graph.nodes.some((node) => threadConfigurationIds.has(node.model_id))
        ? editor.graph
        : null,
    [editor.graph, threadConfigurationIds],
  );
  const removeReason = execution?.runActive ? RUN_ACTIVE_REASON : null;
  const report = (problem: Problem | null) => {
    if (problem) {
      toast({
        title: problem.title,
        description: problem.lines.join(' '),
        variant: 'destructive',
      });
    }
  };
  const { removeModel, dialog: removeDialog } = useRemoveModel(editor, { onProblem: report });
  const updates = useModelUpdates({
    api: getEnsembleManagerApiUrl(),
    threadId: thread.id,
    threadModels: thread.thread_models ?? [],
    nameOf: (configurationId) =>
      threadRows.find((row) => row.id === configurationId)?.name ?? configurationId,
    onUpdated: editor.afterUpdate,
  });
  async function addModel(row: ModelRow) {
    const result = await editor.add(row);
    if (!result.ok && !result.busy) report(result.problem ?? null);
  }
  const totalCount = allRows.length;
  const candidateVariableNames = useMemo(
    () => [
      ...new Set(
        allRows.flatMap((row) => row.needs.flatMap((need) => [...need.varIds, ...need.varLabels])),
      ),
    ],
    [allRows],
  );
  const hasRegionGeometry = Array.isArray(regionGeometry)
    ? regionGeometry.length > 0
    : Boolean(regionGeometry);
  const {
    availableVariables,
    loading: availabilityLoading,
    error: availabilityError,
  } = useDataCatalogVariableAvailability({
    variableNames: candidateVariableNames,
    regionGeometry,
    skip:
      allRows.length === 0 ||
      (Array.isArray(regionGeometry) ? regionGeometry.length === 0 : !regionGeometry),
  });

  // The stored id is a standard-variable URI (#106), which is unreadable, so
  // prefer the label the relationship carries. A thread whose relationship did
  // not resolve falls back to the URI's trailing slug — never the whole URI.
  const indicatorLabel = thread.response_variable?.label ?? (indicator && slugFromUri(indicator));
  // What a person reads: an output of a catalog model that carries the variable names it, else
  // the code name in words. `indicatorLabel` stays the code name, for matching.
  const indicatorName = useMemo(
    () => (indicator ? variableDisplayName(indicator, allRows, indicatorLabel) : null),
    [indicator, allRows, indicatorLabel],
  );
  const debouncedSearchText = useDebouncedValue(searchText, 300);
  // Outcome compatibility is evaluated locally from model outputs and the
  // adapter graph. Applying the semantic endpoint's direct-output filter here
  // would hide a model that reaches the outcome through an adapter chain.
  const semanticFilters = useMemo(() => ({ outputVariableIds: undefined }), []);
  const semanticSearch = useSemanticSearch(debouncedSearchText, {
    target: 'model_configuration',
    limit: 100,
    filters: semanticFilters,
  });
  const adapterTransformDetails = useMemo(
    () => adapterInferenceQ.data?.adapterTransforms ?? [],
    [adapterInferenceQ.data],
  );
  const adapterTransforms = useMemo<ContractTransform[]>(
    () =>
      (adapterInferenceQ.data?.adapterTransforms ?? []).map((process) => ({
        kind: 'adapter' as const,
        outputs: process.contracts
          .filter((contract) => contract.role === 'output')
          .map((contract) => ({
            id: contract.standard_variable_uri?.trim() ?? '',
            format: contract.format,
          })),
        inputs: process.contracts
          .filter((contract) => contract.role === 'input')
          .map((contract) => ({
            id: contract.standard_variable_uri?.trim() ?? '',
            format: contract.format,
          })),
      })),
    [adapterInferenceQ.data],
  );
  const inferredModelIds = useMemo(() => {
    if (!indicator || !adapterInferenceQ.data) return new Set<string>();
    const modelOutputs: InferenceModelOutput[] = allRows.flatMap((row) =>
      row.outputContracts.map((output) => ({ configurationId: row.id, output })),
    );
    return inferReachableModelConfigurationIds(
      { id: indicator, label: indicatorLabel },
      modelOutputs,
      adapterTransforms,
    );
  }, [adapterInferenceQ.data, adapterTransforms, allRows, indicator, indicatorLabel]);
  const indicatorRows = useMemo(
    () =>
      indicator
        ? allRows.filter(
            (r) => rowProducesOutcome(r, indicator, indicatorLabel) || inferredModelIds.has(r.id),
          )
        : allRows,
    [allRows, indicator, indicatorLabel, inferredModelIds],
  );
  const dataFeasibleRows = useMemo(() => {
    if (!hasRegionGeometry || availabilityLoading || availabilityError) return indicatorRows;
    return indicatorRows.filter((row) =>
      row.needs
        .filter((need) => !need.optional)
        .every(
          (need) =>
            (need.varIds.length === 0 && need.varLabels.length === 0) ||
            [...need.varIds, ...need.varLabels].some((name) => availableVariables.has(name)),
        ),
    );
  }, [
    availabilityError,
    availabilityLoading,
    availableVariables,
    hasRegionGeometry,
    indicatorRows,
  ]);
  const unavailableModelCount = Math.max(indicatorRows.length - dataFeasibleRows.length, 0);
  const dataFilteredRows = useMemo(() => {
    if (showAllDataModels) return indicatorRows;
    const visible = new Map(dataFeasibleRows.map((row) => [row.id, row]));
    // Keep a model already on the map listed so a scope change never hides it or makes it
    // impossible to remove.
    for (const row of indicatorRows) {
      if (threadConfigurationIds.has(row.id)) visible.set(row.id, row);
    }
    return [...visible.values()];
  }, [dataFeasibleRows, indicatorRows, threadConfigurationIds, showAllDataModels]);

  const localSearchedRows = useMemo(() => {
    if (!searchText.trim()) return dataFilteredRows;
    const q = searchText.toLowerCase();
    return dataFilteredRows.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        (r.description ?? '').toLowerCase().includes(q) ||
        r.region.toLowerCase().includes(q),
    );
  }, [dataFilteredRows, searchText]);

  const matchedRows = useMemo(() => {
    if (!debouncedSearchText.trim() || !semanticSearch.results) return localSearchedRows;
    const rankById = new Map(semanticSearch.results.map((result, index) => [result.id, index]));
    const semanticRank = (row: ModelRow) =>
      Math.min(
        Infinity,
        ...row.searchIds
          .map((id) => rankById.get(id))
          .filter((rank): rank is number => rank !== undefined),
      );
    // The index may not carry a row (a flow's outputs, for one), so a row the
    // plain text filter finds is kept and follows the semantic hits.
    const found = new Set(localSearchedRows.map((row) => row.id));
    return dataFilteredRows
      .map((row) => ({ row, rank: semanticRank(row) }))
      .filter((item) => Number.isFinite(item.rank) || found.has(item.row.id))
      .sort((a, b) => (a.rank === b.rank ? 0 : a.rank < b.rank ? -1 : 1))
      .map((item) => item.row);
  }, [dataFilteredRows, debouncedSearchText, localSearchedRows, semanticSearch.results]);

  // Rows that declare the outcome as an output come first, models and flows
  // alike, whatever the search ranked them; then the rows reachable by a
  // transform. The sort is stable, so each group keeps its own order.
  const outcomeMatchById = useMemo(() => {
    const matches = new Map<string, OutcomeMatch>();
    if (!indicator) return matches;
    for (const row of allRows) {
      if (rowProducesOutcome(row, indicator, indicatorLabel)) matches.set(row.id, 'produces');
      else if (inferredModelIds.has(row.id)) matches.set(row.id, 'transforms');
    }
    return matches;
  }, [allRows, indicator, indicatorLabel, inferredModelIds]);
  const searchedRows = useMemo(() => {
    if (outcomeMatchById.size === 0) return matchedRows;
    const tier = (row: ModelRow) => {
      const match = outcomeMatchById.get(row.id);
      return match === 'produces' ? 0 : match === 'transforms' ? 1 : 2;
    };
    return [...matchedRows].sort((a, b) => tier(a) - tier(b));
  }, [matchedRows, outcomeMatchById]);

  const threadRegionId = thread.region_id ?? null;
  const { regionRows, otherRows } = useMemo(() => {
    if (!threadRegionId) return { regionRows: searchedRows, otherRows: [] as ModelRow[] };
    const matched: ModelRow[] = [];
    const others: ModelRow[] = [];
    for (const r of searchedRows) {
      const hasRegion = r.region.length > 0;
      if (!hasRegion || r.region.includes(threadRegionId)) matched.push(r);
      else others.push(r);
    }
    return { regionRows: matched, otherRows: others };
  }, [searchedRows, threadRegionId]);

  const displayedRows = showAllRegions ? searchedRows : regionRows;
  const incompatibleSelectedRows = useMemo(() => {
    if (!indicator) return [];
    return threadRows.filter(
      (row) => !rowProducesOutcome(row, indicator, indicatorLabel) && !inferredModelIds.has(row.id),
    );
  }, [threadRows, indicator, indicatorLabel, inferredModelIds]);

  // A flow keeps its files in the user's scratch folder on the computing system.
  const selectionIncludesFlow = useMemo(() => threadRows.some((row) => row.isFlow), [threadRows]);

  const banner = indicator
    ? {
        chips: [
          {
            icon: Target,
            label: 'Desired outcome',
            value:
              dataFilteredRows.length === totalCount
                ? `all ${totalCount} models`
                : `${dataFilteredRows.length} of ${totalCount} models`,
            source: indicatorLabel
              ? `produces or transforms to ${indicatorName}`
              : 'compatible with available data',
          },
        ],
      }
    : {
        chips: [
          {
            icon: Target,
            label: 'Desired outcome',
            value:
              dataFilteredRows.length === totalCount
                ? `all ${totalCount} models`
                : `${dataFilteredRows.length} of ${totalCount} models`,
            source: 'compatible with available data',
          },
        ],
      };

  const canContinue = threadRows.length >= 1 && incompatibleSelectedRows.length === 0 && perm.write;
  // Continue writes nothing: every Add and Remove saved as it happened.
  const openText = openInputsText(openInputCount(editor.graph, threadRows, chosen));

  return (
    <StepShell
      title="Build the run"
      description="Add the models to the run, then link outputs to inputs on the Run map. Nothing runs from this step: the run starts on Review & run."
      canContinue={canContinue}
      continueHint={
        incompatibleSelectedRows.length > 0
          ? `Remove ${incompatibleSelectedRows.length} model${incompatibleSelectedRows.length === 1 ? '' : 's'} that do not produce the desired outcome`
          : threadRows.length === 0
            ? 'Add at least one model'
            : (openText ?? `${threadRows.length} in the run · datasets to pick next`)
      }
      continueLabel="Continue"
      onContinue={onContinue}
      onBack={onBack}
    >
      <FilteredByBanner
        chips={banner.chips}
        onEdit={indicator ? onEditIndicator : undefined}
        editLabel="edit outcome"
      />

      <RunPrerequisitesNotice
        enabled={threadRows.length > 0}
        needsRunFolder={selectionIncludesFlow}
        className="mb-3"
      />

      <div
        className="flex flex-wrap items-start gap-4 lg:h-[calc(100dvh-7rem)] lg:min-h-[560px] lg:flex-nowrap lg:items-stretch"
        data-testid="build-workspace"
      >
        <div
          className="max-h-[60vh] w-full shrink-0 overflow-y-auto pr-1 lg:h-full lg:max-h-none lg:w-[300px]"
          data-testid="build-catalog"
        >
          {!availabilityLoading && !availabilityError && unavailableModelCount > 0 && (
            <div className="mb-3 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
              {unavailableModelCount} model candidate{unavailableModelCount === 1 ? '' : 's'} have
              no usable input data for this spatial scope.
              <button
                type="button"
                onClick={() => setShowAllDataModels((value) => !value)}
                className="ml-1 underline"
              >
                {showAllDataModels ? 'Show feasible models only' : 'Show all model candidates'}
              </button>
            </div>
          )}
          {availabilityLoading && (
            <p className="mb-3 text-xs text-gray-500">
              Checking data availability for this spatial scope…
            </p>
          )}
          {availabilityError && (
            <p className="mb-3 text-xs text-amber-700">
              Data availability could not be checked; showing all compatible models.
            </p>
          )}

          {indicator && !loading && !error && incompatibleSelectedRows.length > 0 && (
            <div
              className="mb-4 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
              role="alert"
            >
              <p className="font-medium">
                {incompatibleSelectedRows.length === 1
                  ? 'One model in the run'
                  : 'Some models in the run'}{' '}
                {incompatibleSelectedRows.length === 1 ? 'does' : 'do'} not produce{' '}
                {indicatorName ?? 'the desired outcome'}.
              </p>
              <p className="mt-1 text-xs">
                Remove {incompatibleSelectedRows.length === 1 ? 'it' : 'them'} or choose a different
                outcome before continuing.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {incompatibleSelectedRows.map((row) => (
                  <RemoveModelButton
                    key={row.id}
                    busy={editor.busy}
                    canEdit={perm.write}
                    removeReason={removeReason}
                    label={`Remove ${row.name}`}
                    onRemove={() => void removeModel(row.id)}
                  >
                    Remove {row.name}
                  </RemoveModelButton>
                ))}
              </div>
            </div>
          )}

          {!indicator && !loading && !error && (
            <p className="mb-4 text-xs text-gray-600" role="status">
              No desired outcome selected — all models are available. Choose an outcome in Outcome &
              drivers to narrow this list to models that produce it.
            </p>
          )}

          <div className="relative mb-3">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder="Filter models by name, region or description…"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              className="w-full rounded border py-2 pl-9 pr-3 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          {loading && (
            <div className="flex justify-center py-8">
              <LoadingSpinner />
            </div>
          )}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              Failed to load models: {error.message}
            </p>
          )}

          {!loading && !error && (
            <div className="space-y-2">
              {displayedRows.length === 0 ? (
                <div className="py-6 text-center text-sm text-muted-foreground">
                  {searchText ? (
                    'No models match your search.'
                  ) : indicator && indicatorRows.length === 0 ? (
                    // The Variables step now offers only producible indicators, so
                    // this is reachable for a stored value alone — a thread saved
                    // before that rule, or one whose model lost its output. Say
                    // which choice empties the list, rather than a bare "none".
                    <>
                      <p className="text-gray-600">
                        No model produces or transforms to <strong>{indicatorName}</strong>.
                      </p>
                      <p className="mt-1 text-xs">
                        This sub-task stores it as its indicator, but no configuration in the
                        catalog carries it as an output.
                      </p>
                      {onEditIndicator && (
                        <button
                          type="button"
                          onClick={onEditIndicator}
                          className="mt-2 text-xs text-blue-600 underline"
                        >
                          Choose a different indicator
                        </button>
                      )}
                    </>
                  ) : (
                    'No models found.'
                  )}
                </div>
              ) : (
                displayedRows.map((row) => (
                  <ModelCard
                    key={row.id}
                    row={row}
                    onMap={threadConfigurationIds.has(row.id)}
                    fit={fitLine(row, threadRows, liveGraph, indicator)}
                    reason={graphReason(liveGraph, row, threadRows)}
                    offGraph={
                      liveGraph !== null &&
                      threadConfigurationIds.has(row.id) &&
                      !inRun(liveGraph, row.id)
                    }
                    busy={editor.busy}
                    canEdit={perm.write}
                    removeReason={removeReason}
                    onAdd={(item) => void addModel(item)}
                    onRemove={(item) => void removeModel(item.id)}
                    outcomeMatch={outcomeMatchById.get(row.id) ?? null}
                    outcomeLabel={indicatorName}
                    updateTarget={updates.targetFor(row.id)}
                    onUpdate={() => updates.open(row.id)}
                  />
                ))
              )}

              {!searchText && otherRows.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAllRegions((v) => !v)}
                  className="text-sm text-blue-600 underline hover:text-blue-800"
                >
                  {showAllRegions ? 'Hide' : 'Show'} {otherRows.length} model
                  {otherRows.length !== 1 ? 's' : ''} calibrated for other regions
                </button>
              )}
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1 basis-full lg:h-full lg:basis-0" data-testid="build-map">
          {!loading && (
            <ThreadGraphSection
              editor={editor}
              chosen={chosen}
              chosenDatasets={chosenDatasets}
              removeReason={removeReason}
              rows={describedRows}
              transforms={adapterTransformDetails}
              outcome={indicator}
              outcomeLabel={indicatorName}
              canEdit={perm.write}
              catalog={catalog}
              settingValues={execution?.ensembles}
              updates={updates}
            />
          )}
        </div>
      </div>
      {removeDialog}
      {perm.write && updates.dialog}
    </StepShell>
  );
}
