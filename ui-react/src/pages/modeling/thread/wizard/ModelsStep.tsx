import { Search } from 'lucide-react';
import { Target } from 'lucide-react';
import { gql, useQuery } from '@apollo/client';
import { useCallback, useMemo, useState } from 'react';

import { FlowBadge } from '@/components/common/FlowBadge';
import { LoadingSpinner } from '@/components/common/LoadingSpinner';
import {
  ModelConfigInfo,
  ModelSetupInfo,
  Thread,
  ThreadModel,
  extractModelIO,
  useGetModelTreeWithRegionsQuery,
  useSetThreadModelsMutation,
} from '@/graphql/generated/modeling';
import { threadAccess } from '@/lib/modeling/thread-access';
import { useAuth } from '@/lib/auth/useAuth';
import { collectionInputsFromFlow } from '@/lib/thread-execution';
import { diffThreadModels } from '@/lib/thread-models';
import { slugFromUri } from '@/lib/uri';
import type { ModelRow } from '@/lib/model-map';
import { useRetiredConfigurationIds } from '@/hooks/useRetiredConfigurationIds';
import { withoutRetired } from '@/lib/retired-configurations';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { StatusBadge } from '@/components/ui/status-badge';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useDataCatalogVariableAvailability } from '@/hooks/useDataCatalog';
import { useSemanticSearch } from '@/hooks/useSemanticSearch';
import { useFlowAvailability } from '@/hooks/useFlowAvailability';
import { flowUnavailableMessage } from '@/lib/flow-availability';
import { useToast } from '@/components/ui/use-toast';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import { EnsembleManagerError, getThreadGraph, putThreadGraph } from '@/lib/ensemble-manager';
import { chosenKey, pruneBody, type GraphBody } from '@/lib/run-map';
import type {
  ExecutionSummaryMap,
  ModelEnsembleMap,
  ThreadExecutionData,
} from '@/graphql/generated/execution';
import { RUN_ACTIVE_REASON, useRunEditor, type ExecutionData } from '@/hooks/useRunEditor';
import { graphCodeMessage } from '@/lib/thread-graph';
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
    outputLabels: io.outputs.map((output) => output.variableLabels[0] ?? output.name),
    outputVarIds: io.outputs.map((output) => output.variableIds),
    outputContracts: io.outputs.flatMap((output) => {
      const ids = output.variableIds.length > 0 ? output.variableIds : [''];
      return ids.map((id, index) => ({
        id,
        label: output.variableLabels[index] ?? output.variableLabels[0] ?? output.name,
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

/** What deselecting models does to the saved Run map, shown for confirmation first. */
interface GraphPrune {
  /** The pruned graph to save, or null when nothing would be left (a graph needs a model). */
  body: GraphBody | null;
  names: string[];
  links: number;
}

/** Why a Run map save failed, in words for a toast. */
function graphSaveFailure(error: unknown): string {
  if (error instanceof EnsembleManagerError && error.code === 'GRAPH_STALE') {
    return 'Someone else saved the Run map. Reload the step and try again.';
  }
  const known = graphCodeMessage(error);
  if (known) return [known.title, ...known.lines].join(' ');
  return error instanceof Error ? error.message : String(error);
}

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

function ModelCard({
  row,
  checked,
  onToggle,
  outcomeMatch,
  outcomeLabel,
}: {
  row: ModelRow;
  checked: boolean;
  onToggle: (id: string, checked: boolean) => void;
  /** How the row reaches the chosen outcome, when one is chosen. */
  outcomeMatch?: OutcomeMatch | null;
  outcomeLabel?: string | null;
}) {
  // Asked only for a flow, and only once per flow per session. An unanswered or
  // failed check leaves the card pickable: plan and submit still refuse correctly.
  const unavailable = flowUnavailableMessage(useFlowAvailability(row.isFlow ? row.id : null));
  // An already-picked flow can still be unpicked.
  const blocked = unavailable !== null && !checked;
  return (
    <label
      className={cn(
        'flex gap-3 rounded border p-3 text-sm transition-colors',
        unavailable !== null && 'opacity-60',
        blocked ? 'cursor-not-allowed bg-gray-50' : 'cursor-pointer',
        checked ? 'border-blue-400 bg-blue-50' : !blocked && 'hover:bg-gray-50',
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={blocked}
        onChange={(e) => onToggle(row.id, e.target.checked)}
        aria-label={`Select ${row.name}`}
        className="mt-1"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 font-medium">
          {row.name}
          {row.isFlow && <FlowBadge />}
          {row.retired && <StatusBadge tone="warning">Retired</StatusBadge>}
        </div>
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
        {row.region && <div className="text-xs text-gray-500">{row.region}</div>}
        {row.description && (
          <p className="mt-0.5 line-clamp-2 text-xs text-gray-500">{row.description}</p>
        )}
        <div className="mt-1.5 flex flex-wrap gap-1">
          {row.producesLabels.length > 0 ? (
            row.producesLabels.map((p, index) => (
              <span
                key={`${row.id}-produces-${index}`}
                className="rounded bg-green-100 px-1.5 py-0.5 text-xs text-green-800"
              >
                Produces: {p}
              </span>
            ))
          ) : (
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">
              Output metadata unavailable
            </span>
          )}
          {row.needs.length > 0 ? (
            <span className="rounded bg-blue-100 px-1.5 py-0.5 text-xs text-blue-800">
              Model inputs ({row.needs.length}):{' '}
              {row.needs.map((n) => n.varLabels[0] ?? n.name).join(', ')}
            </span>
          ) : (
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">
              Input metadata unavailable
            </span>
          )}
        </div>
      </div>
    </label>
  );
}

export function ModelsStep({
  thread,
  onUpdated,
  onContinue,
  onBack,
  onEditIndicator,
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
  const [saving, setSaving] = useState(false);
  const [prune, setPrune] = useState<GraphPrune | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    const ids = new Set<string>();
    (thread.thread_models ?? []).forEach((tm: ThreadModel) => {
      if (tm.modelcatalog_configuration_id) ids.add(tm.modelcatalog_configuration_id);
    });
    return ids;
  });

  const indicator = thread.response_variable_id ?? null;
  const { data, loading, error } = useGetModelTreeWithRegionsQuery();
  const adapterInferenceQ = useQuery<ModelOutcomeAdapterInferenceData>(
    ModelOutcomeAdapterInferenceDocument,
    { fetchPolicy: 'cache-first', skip: !indicator },
  );
  const [setThreadModels] = useSetThreadModelsMutation();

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
  // Every catalog name, so a graph node whose model left the thread is still named.
  const catalog = useMemo(() => {
    const names: Record<string, { name: string; retired?: boolean }> = {};
    for (const row of flattenToRows(data, new Set(), new Set())) {
      names[row.id] = { name: row.name, retired: retiredIds.has(row.id) };
    }
    return names;
  }, [data, retiredIds]);
  // Inputs with a dataset chosen on the Inputs step: a link is never made into one.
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
    // Keep an already-selected model visible so a scope change never hides the
    // user's selection or makes it impossible to remove before continuing.
    for (const row of indicatorRows) {
      if (selectedIds.has(row.id)) visible.set(row.id, row);
    }
    return [...visible.values()];
  }, [dataFeasibleRows, indicatorRows, selectedIds, showAllDataModels]);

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
    const selected = new Set(selectedIds);
    return allRows.filter(
      (row) =>
        selected.has(row.id) &&
        !rowProducesOutcome(row, indicator, indicatorLabel) &&
        !inferredModelIds.has(row.id),
    );
  }, [allRows, indicator, indicatorLabel, inferredModelIds, selectedIds]);

  // A flow keeps its files in the user's scratch folder on the computing system.
  const selectionIncludesFlow = useMemo(
    () => allRows.some((row) => row.isFlow && selectedIds.has(row.id)),
    [allRows, selectedIds],
  );

  const toggleModel = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  /**
   * What deselecting does to the saved Run map: its nodes (with their links) that the new
   * selection drops. Null when there is no graph, no write route, or nothing to drop.
   */
  async function pruneForSelection(): Promise<GraphPrune | null> {
    const api = getEnsembleManagerApiUrl();
    if (!api) return null;
    const removedModels = new Set([...threadConfigurationIds].filter((id) => !selectedIds.has(id)));
    if (removedModels.size === 0) return null;
    let graph;
    try {
      graph = (await getThreadGraph(api, thread.id)).graph;
    } catch {
      // As on the Run map, a graph that cannot be read counts as none.
      return null;
    }
    if (!graph || graph.nodes.length === 0) return null;
    const pruned = pruneBody(graph, removedModels);
    if (!pruned) return null;
    const nameOf = (id: string) => catalog[id]?.name ?? slugFromUri(id);
    return {
      body: pruned.body.nodes.length > 0 ? pruned.body : null,
      names: pruned.droppedNodes.map((node) => nameOf(node.model_id)),
      links: pruned.droppedLinks,
    };
  }

  /** The graph first, then the selection: a refused graph save leaves the selection as it was. */
  async function saveSelection(plan: GraphPrune | null) {
    if (!user?.username) return;
    const changes = diffThreadModels(thread.id, thread.thread_models ?? [], selectedIds);
    setSaving(true);
    try {
      if (plan?.body) {
        try {
          await putThreadGraph(getEnsembleManagerApiUrl(), thread.id, plan.body);
        } catch (err) {
          toast({
            title: 'The Run map could not be updated',
            description: `${graphSaveFailure(err)} Your model selection was not changed.`,
            variant: 'destructive',
          });
          return;
        }
      }
      await setThreadModels({
        variables: {
          threadId: thread.id,
          removedIds: changes.removedIds,
          models: changes.added,
          userid: user.username,
          notes: null,
        },
      });
      onUpdated();
      onContinue();
    } catch (err) {
      toast({ title: 'Save failed', description: String(err), variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  }

  async function handleContinue() {
    if (!user?.username || selectedIds.size === 0) return;

    const changes = diffThreadModels(thread.id, thread.thread_models ?? [], selectedIds);
    // Nothing to write: walking back through the step must not touch the
    // bindings the later steps have already stored against these rows.
    if (changes.unchanged) {
      onContinue();
      return;
    }

    setSaving(true);
    const plan = await pruneForSelection();
    setSaving(false);
    if (plan) {
      setPrune(plan);
      return;
    }
    await saveSelection(null);
  }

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
              ? `produces or transforms to ${indicatorLabel}`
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

  const canContinue =
    selectedIds.size >= 1 && incompatibleSelectedRows.length === 0 && !saving && perm.write;

  return (
    <StepShell
      title="Build the run"
      description="Choose the models, then link outputs to inputs on the Run map. Nothing runs from this step: the run starts on Review & run."
      canContinue={canContinue}
      continueHint={
        incompatibleSelectedRows.length > 0
          ? `Remove ${incompatibleSelectedRows.length} model${incompatibleSelectedRows.length === 1 ? '' : 's'} that do not produce the desired outcome`
          : selectedIds.size === 0
            ? 'Select at least one model'
            : `${selectedIds.size} selected`
      }
      continueLabel={saving ? 'Saving…' : 'Continue'}
      onContinue={handleContinue}
      onBack={onBack}
    >
      <FilteredByBanner
        chips={banner.chips}
        onEdit={indicator ? onEditIndicator : undefined}
        editLabel="edit outcome"
      />

      <RunPrerequisitesNotice
        enabled={selectedIds.size > 0}
        needsRunFolder={selectionIncludesFlow}
        className="mb-3"
      />

      {!loading && (
        <ThreadGraphSection
          editor={editor}
          chosen={chosen}
          removeReason={execution?.runActive ? RUN_ACTIVE_REASON : null}
          rows={threadRows}
          transforms={adapterTransformDetails}
          outcome={indicator}
          outcomeLabel={indicatorLabel}
          canEdit={perm.write}
          catalog={catalog}
        />
      )}

      {!availabilityLoading && !availabilityError && unavailableModelCount > 0 && (
        <div className="mb-3 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
          {unavailableModelCount} model candidate{unavailableModelCount === 1 ? '' : 's'} have no
          usable input data for this spatial scope.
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
            {incompatibleSelectedRows.length === 1 ? 'One selected model' : 'Some selected models'}{' '}
            {incompatibleSelectedRows.length === 1 ? 'does' : 'do'} not produce{' '}
            {indicatorLabel ?? 'the desired outcome'}.
          </p>
          <p className="mt-1 text-xs">
            Remove {incompatibleSelectedRows.length === 1 ? 'it' : 'them'} or choose a different
            outcome before continuing.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {incompatibleSelectedRows.map((row) => (
              <button
                key={row.id}
                type="button"
                className="rounded border border-amber-400 bg-white px-2 py-1 text-xs text-amber-900 hover:bg-amber-100"
                onClick={() => toggleModel(row.id, false)}
                aria-label={`Remove ${row.name}`}
              >
                Remove {row.name}
              </button>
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
                    No model produces or transforms to <strong>{indicatorLabel}</strong>.
                  </p>
                  <p className="mt-1 text-xs">
                    This sub-task stores it as its indicator, but no configuration in the catalog
                    carries it as an output.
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
                checked={selectedIds.has(row.id)}
                onToggle={toggleModel}
                outcomeMatch={outcomeMatchById.get(row.id) ?? null}
                outcomeLabel={indicatorLabel}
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
      <AlertDialog open={prune !== null} onOpenChange={(open) => !open && setPrune(null)}>
        <AlertDialogContent data-testid="models-prune-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Take {prune?.names.length === 1 ? 'it' : 'them'} off the Run map?
            </AlertDialogTitle>
            <AlertDialogDescription>
              You deselected {prune?.names.join(', ')}, which{' '}
              {prune?.names.length === 1 ? 'is' : 'are'} on the Run map.
              {prune && prune.links > 0
                ? ` ${prune.links} link${prune.links === 1 ? '' : 's'} ${prune.links === 1 ? 'goes' : 'go'} with ${prune.names.length === 1 ? 'it' : 'them'}.`
                : ''}
              {prune && prune.body === null
                ? ' No model would be left on the map, so the map is kept as saved; remove its missing models from the Run map afterwards.'
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const plan = prune;
                setPrune(null);
                void saveSelection(plan);
              }}
              data-testid="models-prune-confirm-action"
            >
              Deselect and continue
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </StepShell>
  );
}
