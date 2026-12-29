/**
 * MintThread — Step workflow container for a modeling sub-task.
 *
 * Provides a left wizard rail (Framing → Variables → Models → Datasets →
 * Parameters → Runs → Results → Summary) and renders the appropriate atomic
 * step component based on the active section.
 *
 * Two queries feed it. GetThread holds the thread's metadata and permissions;
 * GetThreadExecution holds the execution pipeline — the selected models with
 * their catalog I/O, the data and parameter bindings, and the run summaries.
 * Everything downstream of the Models step reads the second one, so a step is
 * only ever as complete as what the database actually holds.
 */
import { Maximize2, Minimize2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApolloClient, useQuery } from '@apollo/client';
import { useParams } from 'react-router-dom';

import { Skeleton } from '@/components/ui/skeleton';
import { useGetThreadQuery } from '@/graphql/generated/modeling';
import {
  GET_PROBLEM_STATEMENT_TEXT,
  type GetProblemStatementTextData,
} from '@/graphql/queries/problem-statement';
import { threadAccess } from '@/lib/modeling/thread-access';
import {
  ExecutionSummaryMap,
  ModelEnsembleMap,
  ModelExecutionsMap,
  ThreadExecutionData,
} from '@/graphql/generated/execution';
import {
  GetThreadModelExecutionsDocument,
  useGetThreadExecutionQuery,
  useUpdateThreadParametersMutation,
  type GetThreadModelExecutionsQuery,
  type GetThreadModelExecutionsQueryVariables,
  type ThreadModelParameterInsert,
  type ThreadModelSummaryInsert,
} from '@/graphql/generated/thread-execution';
import {
  anyResults,
  changedParameterModelIds,
  datasetsComplete,
  finishedModelCount,
  executionFromGQL,
  hasUnfinishedRuns,
  parametersComplete,
  runsComplete,
  threadExecutionFromGQL,
} from '@/lib/thread-execution';
import { userParameters } from '@/lib/secret-parameters';
import {
  createExecutionPlan,
  EnsembleManagerError,
  cancelUnifiedRun,
  resumeUnifiedRun,
  fetchRunHistory,
  fetchUnifiedRun,
  isUnifiedRunTerminal,
  publishExecution,
  publishResults,
  submitExecutionPlan,
  type ThreadGraph,
  type UnifiedRunSnapshot,
} from '@/lib/ensemble-manager';
import {
  clearUnifiedRunSnapshots,
  loadUnifiedRunSnapshot,
  saveUnifiedRunSnapshot,
} from '@/lib/unified-run-storage';
import {
  adapterParameterDefaults,
  adapterParameterValuesForSubmission,
  adapterPlansByModel,
  adapterPlansSourceFingerprint,
  fetchThreadAdapterPlans,
  replaceThreadAdapterPlans,
  type ThreadAdapterPlan,
} from '@/lib/adapter-execution';
import { useAuth } from '@/lib/auth/useAuth';
import { cn } from '@/lib/utils';

import { FlowSettingsDialog, type FlowRunGate } from './thread/FlowSettingsDialog';
import {
  FlowSettingsMissingError,
  missingFlowSettings,
  type MissingRunSetting,
} from '@/lib/flow-errors';
import { MintParameters } from './thread/MintParameters';
import type { PublishRequest } from '@/lib/publish-outputs';
import type { SpatialSelection } from './thread/SpatialScopeMap';
import { MintRuns } from './thread/MintRuns';
import { GRAPH_RUN_KEY, findGraphRun, linkedInputs, type LinkedInputs } from '@/lib/thread-graph';
import { useThreadGraph } from '@/hooks/useThreadGraph';
import type { RestartOptions } from './thread/RestartRun';
import { MintResults } from './thread/MintResults';
import { StepHeaderSlot } from './thread/wizard/stepHeaderSlot';
import { WizardRail, type ThreadStepNav } from './thread/wizard/WizardRail';
import { deriveStepStates } from './thread/wizard/deriveStepStates';
import { WIZARD_STEPS, type WizardStepId } from './thread/wizard/types';
import { FramingStep } from './thread/wizard/FramingStep';
import { StepShell } from './thread/wizard/StepShell';
import { ModelsStep } from './thread/wizard/ModelsStep';
import { DatasetsStep } from './thread/wizard/DatasetsStep';
import { ReviewRunStep } from './thread/wizard/ReviewRunStep';

// ─── Step order (module scope so nav helpers have a stable reference) ───────────

const stepOrder = WIZARD_STEPS.map((s) => s.id);

/** How often to re-read the execution summary while runs are still in flight. */
const RUN_POLL_MS = 10_000;

// ─── MintThread ────────────────────────────────────────────────────────────────

interface MintThreadProps {
  /**
   * Thread to render. When provided, the component runs embedded (e.g. inside
   * the problem-statement detail panel) instead of reading the id from the
   * route. Falls back to the `:id` route param when omitted.
   */
  threadId?: string;
  /** Parent task name, available when the wizard is embedded in a problem statement. */
  taskName?: string | null;
  /** Dataset suggestions confirmed by guided setup and carried into the picker. */
  initialDatasetIds?: string[];
  /** Compatibility fallback for threads created before region propagation was fixed. */
  fallbackSpatialScopeId?: string | null;
  /**
   * When provided, the step rail is not rendered. The embedding page gets the
   * step state (derived here, once) through this callback and renders the steps
   * itself, e.g. nested in its task tree. Called with null on unmount.
   */
  onStepNavChange?: (nav: ThreadStepNav | null) => void;
}

/**
 * Publishes the step navigation to the embedding page. Lives in its own
 * component so the effect sits outside MintThread's early returns, and keys on
 * the serialised states so a fresh object per render cannot loop the parent.
 */
function StepNavPublisher({
  nav,
  onChange,
}: {
  nav: ThreadStepNav;
  onChange: (nav: ThreadStepNav | null) => void;
}) {
  const key = `${nav.currentStep}|${JSON.stringify(nav.states)}`;
  const latest = useRef(nav);
  latest.current = nav;
  useEffect(() => {
    onChange(latest.current);
  }, [key, onChange]);
  useEffect(() => () => onChange(null), [onChange]);
  return null;
}

export function MintThread({
  threadId: threadIdProp,
  taskName,
  initialDatasetIds = [],
  fallbackSpatialScopeId,
  onStepNavChange,
}: MintThreadProps = {}) {
  const { id: routeThreadId } = useParams<{ id: string }>();
  const threadId = threadIdProp ?? routeThreadId;
  const { user } = useAuth();
  const apollo = useApolloClient();
  const [maximized, setMaximized] = useState(false);
  const [stepHeader, setStepHeader] = useState<HTMLDivElement | null>(null);
  const [currentSection, setCurrentSection] = useState<WizardStepId>('framing');

  // The saved graph decides which inputs take data: an input a link feeds reads
  // another model's output. The Models step edits the graph, so it is read again on
  // entering Datasets. The last answer is kept while a reread is in flight, so the
  // rail does not flicker; a failed read leaves every input needing data.
  const {
    graph: fetchedGraph,
    loaded: fetchedGraphLoaded,
    refetch: refetchThreadGraph,
  } = useThreadGraph(threadId);
  // The latest graph either source knows: a fresh read, or what the Models step's editor last
  // saved (it does not reach this copy otherwise). Kept while a reread is in flight.
  const [latestGraph, setLatestGraph] = useState<{
    threadId: string | undefined;
    graph: ThreadGraph | null;
  } | null>(null);
  useEffect(() => {
    if (fetchedGraphLoaded) setLatestGraph({ threadId, graph: fetchedGraph });
  }, [threadId, fetchedGraph, fetchedGraphLoaded]);
  const handleEditorGraph = useCallback(
    (graph: ThreadGraph | null) => setLatestGraph({ threadId, graph }),
    [threadId],
  );
  const threadGraphLoaded = latestGraph !== null && latestGraph.threadId === threadId;
  const threadGraph = threadGraphLoaded ? latestGraph.graph : null;
  const [linked, setLinked] = useState<LinkedInputs>({});
  useEffect(() => {
    if (threadGraphLoaded) setLinked(linkedInputs(threadGraph));
  }, [threadGraph, threadGraphLoaded]);
  useEffect(() => {
    if (currentSection === 'datasets') refetchThreadGraph();
  }, [currentSection, refetchThreadGraph]);

  const goNext = useCallback(() => {
    setCurrentSection(
      (cur) => stepOrder[Math.min(stepOrder.indexOf(cur) + 1, stepOrder.length - 1)]!,
    );
  }, []);
  const goBack = useCallback(() => {
    setCurrentSection((cur) => stepOrder[Math.max(stepOrder.indexOf(cur) - 1, 0)]!);
  }, []);

  const [modelExecutions, setModelExecutions] = useState<ModelExecutionsMap>({});
  const [unifiedRuns, setUnifiedRuns] = useState<Record<string, UnifiedRunSnapshot>>({});
  const [unifiedRunErrors, setUnifiedRunErrors] = useState<Record<string, string>>({});
  const [unifiedRunRefreshing, setUnifiedRunRefreshing] = useState<Record<string, boolean>>({});
  const [unifiedRunCancelling, setUnifiedRunCancelling] = useState<Record<string, boolean>>({});
  // Per-model backoff for the periodic workflow refresh: after a failed fetch
  // (expired token, adapter down) wait 2, 4, 8… minutes before retrying.
  const refreshBackoff = useRef<Record<string, { failures: number; nextAt: number }>>({});
  const [adapterPlanRows, setAdapterPlanRows] = useState<ThreadAdapterPlan[]>([]);
  const [adapterPlansLoaded, setAdapterPlansLoaded] = useState(false);
  const [adapterPlanError, setAdapterPlanError] = useState<string | null>(null);
  const [adapterPlansLoading, setAdapterPlansLoading] = useState(false);
  const [spatialSelection, setSpatialSelection] = useState<SpatialSelection | null>(null);
  // Required flow settings the prepared run found empty ("Flow: setting"), from Review & run.
  const [missingRunSettings, setMissingSettings] = useState<MissingRunSetting[]>([]);
  const updateMissingSettings = useCallback((next: MissingRunSetting[]) => {
    setMissingSettings((current) =>
      current.length === next.length &&
      current.every(
        (item, i) =>
          item.label === next[i]!.label &&
          item.modelId === next[i]!.modelId &&
          item.setting === next[i]!.setting,
      )
        ? current
        : next,
    );
  }, []);
  const missingSettings = useMemo(
    () => missingRunSettings.map((item) => item.label),
    [missingRunSettings],
  );
  // What the user must settle before the flow run starts, while they decide.
  const [flowAcceptance, setFlowAcceptance] = useState<{
    gate: FlowRunGate;
    resolve: (accepted: boolean) => void;
  } | null>(null);
  const discoveredAdapterSources = useRef<string | null>(null);
  const hydratedWorkflowIdentity = useRef<string | null>(null);

  // Workflow metadata is not an application log and is safe to cache as a
  // small, user-scoped browser snapshot. The server remains authoritative for
  // refreshes; this cache only lets the details survive a page remount.
  const workflowUserKey = user?.sub || user?.username || 'anonymous';
  const workflowIdentity = threadId ? `${workflowUserKey}:${threadId}` : null;

  const adapterPlanningEnabled =
    window.__MINT_CONFIG__?.SVO_ADAPTER_ENABLED === 'true' ||
    window.__MINT_CONFIG__?.SVO_ADAPTER_ENABLED === '1';

  const { data, loading, error, refetch } = useGetThreadQuery({
    variables: { id: threadId! },
    skip: !threadId,
    fetchPolicy: 'cache-and-network',
  });

  const thread = data?.thread_by_pk ?? null;
  const spatialScopeId = thread?.region_id ?? fallbackSpatialScopeId ?? null;

  const savedAdapterSpatialContext = useMemo(() => {
    const values = adapterPlanRows.flatMap((plan) => Object.entries(plan.parameter_values ?? []));
    const value = (name: string): string | null => {
      const entry = values.find(([key]) => key === name)?.[1];
      return entry === undefined || entry === null || String(entry).trim() === ''
        ? null
        : String(entry);
    };
    return {
      geometry_source_uri: value('geometry_source_uri'),
      geometry_source_type: value('geometry_source_type'),
      geometry_filter_field: value('geometry_filter_field'),
      geometry_filter_value: value('geometry_filter_value'),
      geometry_crs: value('geometry_crs'),
      geometry_format: value('geometry_format'),
      spatial_scope_id: value('spatial_scope_id'),
      spatial_scope_name: value('spatial_scope_name'),
      spatial_scope_type: value('spatial_scope_type'),
      spatial_resolution: value('spatial_resolution'),
    };
  }, [adapterPlanRows]);

  const adapterSpatialContext = useMemo(
    () => ({
      geometry_source_uri:
        spatialSelection?.layer?.source_uri ??
        spatialSelection?.layer?.uri ??
        savedAdapterSpatialContext.geometry_source_uri,
      geometry_source_type:
        spatialSelection?.layer?.geometry_type ?? savedAdapterSpatialContext.geometry_source_type,
      geometry_filter_field:
        spatialSelection?.feature?.filterField ??
        spatialSelection?.layer?.default_filter_field ??
        savedAdapterSpatialContext.geometry_filter_field,
      geometry_filter_value:
        spatialSelection?.feature?.filterValue ?? savedAdapterSpatialContext.geometry_filter_value,
      geometry_crs: spatialSelection?.layer?.crs ?? savedAdapterSpatialContext.geometry_crs,
      geometry_format:
        spatialSelection?.layer?.format ?? savedAdapterSpatialContext.geometry_format,
      spatial_scope_id:
        spatialSelection?.feature?.filterValue ??
        savedAdapterSpatialContext.spatial_scope_id ??
        spatialScopeId,
      spatial_scope_name:
        spatialSelection?.feature?.label ??
        savedAdapterSpatialContext.spatial_scope_name ??
        thread?.region?.name,
      spatial_scope_type: spatialSelection?.layer?.tags?.includes('gma')
        ? 'gma'
        : savedAdapterSpatialContext.spatial_scope_type
          ? savedAdapterSpatialContext.spatial_scope_type
          : spatialScopeId
            ? 'custom'
            : null,
      spatial_resolution:
        spatialSelection?.layer?.geometry_type === 'polygon'
          ? 'polygon'
          : savedAdapterSpatialContext.spatial_resolution
            ? savedAdapterSpatialContext.spatial_resolution
            : spatialScopeId
              ? 'region'
              : null,
    }),
    [savedAdapterSpatialContext, spatialScopeId, spatialSelection, thread?.region?.name],
  );

  const {
    data: execRaw,
    refetch: refetchExecution,
    startPolling,
    stopPolling,
  } = useGetThreadExecutionQuery({
    variables: { id: threadId! },
    skip: !threadId,
    fetchPolicy: 'cache-and-network',
  });

  const rememberUnifiedRun = useCallback(
    (modelId: string, snapshot: UnifiedRunSnapshot) => {
      setUnifiedRuns((current) => ({ ...current, [modelId]: snapshot }));
      if (threadId) saveUnifiedRunSnapshot(workflowUserKey, threadId, modelId, snapshot);
      setUnifiedRunErrors((current) => {
        if (!current[modelId]) return current;
        const next = { ...current };
        delete next[modelId];
        return next;
      });
    },
    [threadId, workflowUserKey],
  );

  const refreshUnifiedRun = useCallback(
    async (modelId: string, cachedSnapshot: UnifiedRunSnapshot) => {
      const runId = cachedSnapshot.run_id;
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      if (!threadId || !runId?.startsWith('ue_') || !ensembleManagerApi) return;

      setUnifiedRunRefreshing((current) => ({ ...current, [modelId]: true }));
      try {
        const refreshed = await fetchUnifiedRun(ensembleManagerApi, runId);
        rememberUnifiedRun(modelId, refreshed);
        return refreshed;
      } catch (error) {
        // Keep the cached workflow visible when the service is temporarily
        // unavailable; the error tells the user the displayed state is stale.
        setUnifiedRunErrors((current) => ({
          ...current,
          [modelId]: error instanceof Error ? error.message : 'Could not refresh workflow status',
        }));
        throw error;
      } finally {
        setUnifiedRunRefreshing((current) => ({ ...current, [modelId]: false }));
      }
    },
    [rememberUnifiedRun, threadId],
  );

  const baseThreadExecutionData = useMemo(
    () => threadExecutionFromGQL(execRaw?.thread_by_pk),
    [execRaw],
  );

  // Restore the latest pipeline snapshot for this sub-task/model after a
  // problem-statement navigation remount, then reconcile it with the server.
  useEffect(() => {
    if (
      !workflowIdentity ||
      !threadId ||
      !baseThreadExecutionData ||
      baseThreadExecutionData.id !== threadId ||
      hydratedWorkflowIdentity.current === workflowIdentity
    ) {
      return;
    }
    hydratedWorkflowIdentity.current = workflowIdentity;

    // The graph run is kept under its own key, beside one per model.
    const restored = Object.fromEntries(
      [...Object.keys(baseThreadExecutionData.models), GRAPH_RUN_KEY]
        .map((modelId) => [modelId, loadUnifiedRunSnapshot(workflowUserKey, threadId, modelId)])
        .filter((entry): entry is [string, UnifiedRunSnapshot] => entry[1] !== null),
    );
    setUnifiedRuns(restored);
    setUnifiedRunErrors({});
    for (const [modelId, snapshot] of Object.entries(restored)) {
      void refreshUnifiedRun(modelId, snapshot).catch(() => undefined);
    }
  }, [baseThreadExecutionData, refreshUnifiedRun, threadId, workflowIdentity, workflowUserKey]);

  // The browser may not hold the graph run: another browser, cleared storage, or a run started
  // before it was saved here. Ask the server for the sub-task's latest graph run, once.
  const askedGraphRun = useRef<string | null>(null);
  const graphRunIdRef = useRef<string | undefined>(undefined);
  graphRunIdRef.current = unifiedRuns[GRAPH_RUN_KEY]?.run_id;
  useEffect(() => {
    const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
    if (
      !ensembleManagerApi ||
      !threadId ||
      !workflowIdentity ||
      !baseThreadExecutionData ||
      !threadGraphLoaded ||
      (threadGraph?.nodes?.length ?? 0) === 0 ||
      // Wait for the saved runs to be restored, so a newer saved copy is not overwritten.
      hydratedWorkflowIdentity.current !== workflowIdentity ||
      askedGraphRun.current === workflowIdentity
    ) {
      return;
    }
    askedGraphRun.current = workflowIdentity;
    void fetchRunHistory(ensembleManagerApi, threadId, { modelId: GRAPH_RUN_KEY, limit: 1 })
      .then(async (history) => {
        const latest = history.runs[0];
        const runId = latest?.parent_execution_id;
        if (!latest || !runId || graphRunIdRef.current === runId) return;
        try {
          rememberUnifiedRun(GRAPH_RUN_KEY, await fetchUnifiedRun(ensembleManagerApi, runId));
        } catch {
          rememberUnifiedRun(GRAPH_RUN_KEY, { run_id: runId, status: latest.status });
        }
      })
      .catch(() => undefined);
  }, [
    baseThreadExecutionData,
    rememberUnifiedRun,
    threadGraph,
    threadGraphLoaded,
    threadId,
    workflowIdentity,
  ]);

  // Existing executions already retain the Ensemble Manager parent id in
  // Hasura. Recover the workflow snapshot from that durable id when the Runs
  // table is loaded, even if the browser cache was cleared or the page was
  // opened on a different route first.
  useEffect(() => {
    const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
    if (!ensembleManagerApi) return;

    for (const [modelId, group] of Object.entries(modelExecutions)) {
      const runId = group.executions.find((execution) =>
        execution.run_id?.startsWith('ue_'),
      )?.run_id;
      if (!runId || unifiedRuns[modelId]?.run_id === runId) continue;

      void fetchUnifiedRun(ensembleManagerApi, runId)
        .then((snapshot) => rememberUnifiedRun(modelId, snapshot))
        .catch((error) => {
          setUnifiedRunErrors((current) => ({
            ...current,
            [modelId]: error instanceof Error ? error.message : 'Could not load workflow status',
          }));
        });
    }
  }, [modelExecutions, rememberUnifiedRun, unifiedRuns]);

  // Follow a graph run already in progress: load it, then open Monitor & results on it.
  const followGraphRun = useCallback(
    async (runId: string) => {
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      try {
        rememberUnifiedRun(GRAPH_RUN_KEY, await fetchUnifiedRun(ensembleManagerApi, runId));
      } catch {
        // Show it as running; the Monitor step's refresh fills in the rest.
        if (findGraphRun(unifiedRuns)?.run_id !== runId) {
          rememberUnifiedRun(GRAPH_RUN_KEY, { run_id: runId, status: 'running' });
        }
      }
      setCurrentSection('runs');
    },
    [rememberUnifiedRun, unifiedRuns],
  );
  const graphRun = unifiedRuns[GRAPH_RUN_KEY];
  const activeGraphRunId =
    graphRun?.run_id && !isUnifiedRunTerminal(graphRun) ? graphRun.run_id : undefined;

  // Keep an open Runs step honest. Ensemble Manager reconciles a unified run
  // against Tapis with this user's token every time it is fetched, so while
  // any run is still moving, fetch it every 60 s; this is also what settles a
  // run that finished while nobody was looking.
  useEffect(() => {
    if (currentSection !== 'runs') return;
    const active = Object.entries(unifiedRuns).filter(([, run]) => !isUnifiedRunTerminal(run));
    if (active.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      for (const [modelId, snapshot] of active) {
        const backoff = refreshBackoff.current[modelId];
        if (backoff && backoff.nextAt > now) continue;
        void refreshUnifiedRun(modelId, snapshot)
          .then((refreshed) => {
            delete refreshBackoff.current[modelId];
            // The run settled while the user watched. Read the thread's record
            // once, so the Results step is not left stale for a run that
            // outlived the submit-time loop.
            if (isUnifiedRunTerminal(refreshed)) void refetchExecution();
          })
          .catch(() => {
            const failures = (refreshBackoff.current[modelId]?.failures ?? 0) + 1;
            refreshBackoff.current[modelId] = {
              failures,
              nextAt: now + Math.min(2 ** failures, 16) * 60_000,
            };
          });
      }
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [currentSection, refetchExecution, refreshUnifiedRun, unifiedRuns]);

  const threadExecutionData = useMemo(() => {
    if (!baseThreadExecutionData) return null;
    const contextualPlans = adapterPlanRows.map((plan) => ({
      ...plan,
      parameter_values: {
        ...adapterParameterDefaults(plan.plan_json?.parameters ?? [], adapterSpatialContext),
        ...plan.parameter_values,
      },
    }));
    const plansByThreadModelId = adapterPlansByModel(contextualPlans);
    return {
      ...baseThreadExecutionData,
      adapter_plans: Object.fromEntries(
        Object.entries(baseThreadExecutionData.model_ensembles).map(([modelId, ensemble]) => [
          modelId,
          plansByThreadModelId[ensemble.id] ?? [],
        ]),
      ),
    };
  }, [adapterPlanRows, adapterSpatialContext, baseThreadExecutionData]);

  // The problem statement's text, read only where the Settings step can offer it: a flow is
  // on the thread and the step is open.
  const problemStatementId = thread?.task?.problem_statement_id;
  const hasFlowModel = Object.values(threadExecutionData?.models ?? {}).some(
    (model) => model.isFlow,
  );
  const { data: statementData } = useQuery<GetProblemStatementTextData>(
    GET_PROBLEM_STATEMENT_TEXT,
    {
      variables: { id: problemStatementId },
      skip: currentSection !== 'parameters' || !problemStatementId || !hasFlowModel,
    },
  );
  const problemStatementText = statementData?.problem_statement_by_pk?.name?.trim() || null;

  const loadAdapterPlans = useCallback(async () => {
    if (!threadId || !adapterPlanningEnabled) {
      setAdapterPlansLoaded(false);
      return;
    }
    setAdapterPlansLoaded(false);
    try {
      const rows = await fetchThreadAdapterPlans(apollo, threadId);
      setAdapterPlanRows(rows);
    } finally {
      setAdapterPlansLoaded(true);
    }
  }, [adapterPlanningEnabled, apollo, threadId]);

  useEffect(() => {
    if (!adapterPlanningEnabled || !threadId) {
      setAdapterPlanRows([]);
      setAdapterPlansLoaded(false);
      return;
    }
    void loadAdapterPlans().catch((err: unknown) => {
      setAdapterPlanError(err instanceof Error ? err.message : String(err));
    });
  }, [adapterPlanningEnabled, loadAdapterPlans, threadId]);

  // The geometry the Datasets step narrows on. A selected catalog boundary is
  // the active extent; otherwise retain the thread's stored region geometry.
  const regionGeometry = useMemo(
    () =>
      spatialSelection?.feature?.geometry
        ? [spatialSelection.feature.geometry]
        : (thread?.region?.geometries ?? []).map((g) => g.geometry).filter(Boolean),
    [spatialSelection, thread?.region],
  );

  // The execution engine writes the run counters; nothing pushes them back, so
  // poll while a submitted run is still unfinished and stop as soon as it is.
  const runsInFlight = hasUnfinishedRuns(threadExecutionData?.execution_summary ?? {});
  useEffect(() => {
    if (runsInFlight) startPolling(RUN_POLL_MS);
    else stopPolling();
    return () => stopPolling();
  }, [runsInFlight, startPolling, stopPolling]);

  // The Build the run step reads the execution data fresh before Remove counts what it would lose.
  const refetchRunEditorData = useCallback(async () => {
    const result = await refetchExecution();
    const fresh = threadExecutionFromGQL(result.data?.thread_by_pk);
    if (!fresh) return undefined;
    return {
      summary: fresh.execution_summary,
      ensembles: fresh.model_ensembles,
      runActive: hasUnfinishedRuns(fresh.execution_summary) || activeGraphRunId !== undefined,
    };
  }, [activeGraphRunId, refetchExecution]);

  const handleThreadUpdated = useCallback(async () => {
    await Promise.all([refetch(), refetchExecution(), loadAdapterPlans()]);
  }, [loadAdapterPlans, refetch, refetchExecution]);

  const [updateThreadParameters] = useUpdateThreadParametersMutation();

  // ── Execution handlers ──────────────────────────────────────────────────

  const handleSaveParameters = useCallback(
    async (
      ensembles: ModelEnsembleMap,
      summary: ExecutionSummaryMap,
      notes: string,
      adapterPlans: ThreadAdapterPlan[],
    ) => {
      if (!threadId || !threadExecutionData) return;
      const modelParams: ThreadModelParameterInsert[] = [];
      const summaries: ThreadModelSummaryInsert[] = [];
      // Only models whose parameters changed are rewritten; the rest keep their
      // runs and counts (see UpdateThreadParametersDocument).
      const changedIds = new Set(changedParameterModelIds(threadExecutionData, ensembles, summary));

      for (const [modelId, ensemble] of Object.entries(ensembles)) {
        const model = threadExecutionData.models[modelId];
        // `bindings` holds data and parameter bindings side by side; only the
        // adjustable parameters belong in thread_model_parameter.
        if (!model || !ensemble.id || !changedIds.has(ensemble.id)) continue;
        for (const param of userParameters(model).filter((p) => !p.value)) {
          for (const value of ensemble.bindings[param.id] ?? []) {
            modelParams.push({
              thread_model_id: ensemble.id,
              model_parameter_id: param.id,
              parameter_value: value,
            });
          }
        }
        const counters = summary[modelId];
        summaries.push({
          thread_model_id: ensemble.id,
          total_runs: counters?.total_runs ?? 0,
          submitted_runs: 0,
          successful_runs: 0,
          failed_runs: 0,
        });
      }

      // Provenance is written in the signed-in user's own name only.
      if (!user?.username) throw new Error('Sign in to save your changes.');
      await updateThreadParameters({
        variables: {
          event: {
            thread_id: threadId,
            event: 'SELECT_PARAMETERS',
            userid: user.username,
            notes: notes || null,
          },
          changedThreadModelIds: [...changedIds],
          summaries,
          modelParams,
        },
      });
      if (adapterPlanningEnabled) {
        const savedPlans = await replaceThreadAdapterPlans(apollo, threadId, adapterPlans);
        setAdapterPlanRows(savedPlans);
      }
      await handleThreadUpdated();
      // A saved value may fill what the last prepared run found empty: prepare again to check.
      setMissingSettings([]);
    },
    [
      adapterPlanningEnabled,
      apollo,
      handleThreadUpdated,
      threadExecutionData,
      threadId,
      updateThreadParameters,
      user,
    ],
  );

  const adapterSourceFingerprint = useMemo(() => {
    if (!baseThreadExecutionData) return '';
    // A flow is planned once, at Run: it has no per-input or per-output plans.
    const adapterModels = Object.entries(baseThreadExecutionData.models).filter(
      ([, model]) => !model.isFlow,
    );
    const inputSources = adapterModels.flatMap(([modelId, model]) =>
      model.input_files.flatMap((input) => {
        const slices = baseThreadExecutionData.model_ensembles[modelId]?.bindings[input.id] ?? [];
        return slices.flatMap((sliceId) => {
          const resources = baseThreadExecutionData.data[sliceId]?.resources as
            | Array<{ id: string; selected?: boolean }>
            | undefined;
          return (resources ?? [])
            .filter((resource) => resource.selected !== false)
            .map((resource) => {
              const threadModelId = baseThreadExecutionData.model_ensembles[modelId]?.id ?? modelId;
              return `${threadModelId}:${input.id}:${resource.id}`;
            });
        });
      }),
    );
    const target = baseThreadExecutionData.response_variables?.[0] ?? '';
    const outputSources = adapterModels.flatMap(([modelId, model]) => {
      const threadModelId = baseThreadExecutionData.model_ensembles[modelId]?.id ?? modelId;
      return model.output_files
        .filter((output) => !output.variables?.length || !output.variables.includes(target))
        .map((output) => `${threadModelId}:post_model:${output.id}:${target}`);
    });
    return [...inputSources, ...outputSources].sort().join('|');
  }, [baseThreadExecutionData]);

  const savedAdapterPlansMatchSources = useMemo(
    () =>
      adapterPlansLoaded &&
      Boolean(adapterSourceFingerprint) &&
      adapterPlansSourceFingerprint(adapterPlanRows) === adapterSourceFingerprint,
    [adapterPlanRows, adapterPlansLoaded, adapterSourceFingerprint],
  );

  const discoverAdapterPlans = useCallback(async () => {
    if (!threadId || !baseThreadExecutionData || !adapterSourceFingerprint) return;
    setAdapterPlansLoading(true);
    try {
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      const discovered: ThreadAdapterPlan[] = [];
      const seen = new Set<string>();
      const savedByKey = new Map(
        adapterPlanRows.map((saved) => {
          const key =
            saved.stage === 'post_model' || saved.source_kind === 'model_output'
              ? `${saved.thread_model_id}:post_model:${saved.model_io_id}`
              : `${saved.thread_model_id}:${saved.model_io_id}:${saved.source_resource_id ?? ''}`;
          return [key, saved] as const;
        }),
      );

      for (const [modelId, model] of Object.entries(baseThreadExecutionData.models)) {
        const threadModelId = baseThreadExecutionData.model_ensembles[modelId]?.id;
        if (!threadModelId || model.isFlow) continue;
        for (const input of model.input_files) {
          const slices = baseThreadExecutionData.model_ensembles[modelId]?.bindings[input.id] ?? [];
          for (const sliceId of slices) {
            const resources = baseThreadExecutionData.data[sliceId]?.resources as
              | Array<{ id: string; name?: string; url?: string; selected?: boolean }>
              | undefined;
            for (const resource of (resources ?? []).filter((item) => item.selected !== false)) {
              const key = `${threadModelId}:${input.id}:${resource.id}`;
              if (seen.has(key)) continue;
              seen.add(key);
              const plan = await createExecutionPlan(ensembleManagerApi, {
                executor: 'svo_adapter',
                thread_id: threadId,
                model_id: modelId,
                adapter_request: {
                  data_object_id: resource.id.startsWith('ckan-')
                    ? resource.id
                    : `ckan-${resource.id}`,
                  data_object: {
                    id: resource.id.startsWith('ckan-') ? resource.id : `ckan-${resource.id}`,
                    label: resource.name || resource.id,
                    resource_uri: resource.url,
                    format: input.format ?? undefined,
                    variables: (input.variableIds ?? []).map((standardVariableUri) => ({
                      standard_variable_uri: standardVariableUri,
                    })),
                  },
                  target_dataset_specification_id: input.id,
                },
              });
              const saved = savedByKey.get(`${threadModelId}:${input.id}:${resource.id}`);
              discovered.push({
                thread_model_id: threadModelId,
                model_io_id: input.id,
                source_resource_id: resource.id,
                executor: 'svo_adapter',
                adapter_plan_id: plan.plan_id?.replace(/^svo_/, '') ?? null,
                status: plan.plan_id ? 'transform_required' : plan.status || 'ready',
                plan_json: plan,
                parameter_values: {
                  ...(saved?.parameter_values ?? {}),
                  ...adapterParameterDefaults(plan.parameters ?? [], adapterSpatialContext),
                },
              });
            }
          }
        }

        const targetVariable = baseThreadExecutionData.response_variables?.[0];
        const postModelCandidates: Array<{
          output: (typeof model.output_files)[number];
          plan: Awaited<ReturnType<typeof createExecutionPlan>>;
        }> = [];
        if (targetVariable) {
          for (const output of model.output_files) {
            if (output.variables?.includes(targetVariable)) continue;
            const key = `${threadModelId}:post_model:${output.id}:${targetVariable}`;
            if (seen.has(key)) continue;
            seen.add(key);
            try {
              const saved = savedByKey.get(`${threadModelId}:post_model:${output.id}`);
              const savedTargetContract = (
                saved?.plan_json?.post_model_adapter as
                  | { target_contract?: Record<string, unknown> }
                  | undefined
              )?.target_contract;
              const plan = await createExecutionPlan(ensembleManagerApi, {
                executor: 'ensemble_manager',
                thread_id: threadId,
                model_id: modelId,
                execution_engine: window.__MINT_CONFIG__?.EXECUTION_ENGINE ?? 'localex',
                post_model_adapter: {
                  model_io_id: output.id,
                  model_output_key: output.id,
                  source_contract: {
                    standard_variable_uri: output.variables?.[0] ?? output.id,
                    format: output.format ?? undefined,
                  },
                  target_contract: {
                    standard_variable_uri: targetVariable,
                    ...(savedTargetContract?.unit ? { unit: savedTargetContract.unit } : {}),
                  },
                },
              });
              postModelCandidates.push({ output, plan });
            } catch (error) {
              // A model can declare several outputs. Only the output that has
              // a valid path to the selected response variable belongs in the
              // deferred plan; unrelated outputs are not discovery failures.
              if (
                error instanceof EnsembleManagerError &&
                error.code === 'NO_DEFERRED_TRANSFORM_PATH'
              ) {
                continue;
              }
              throw error;
            }
          }
        }
        if (postModelCandidates.length > 1) {
          throw new Error(
            `Multiple model outputs can produce ${targetVariable}; select a model with one unambiguous output path.`,
          );
        }
        for (const { output, plan } of postModelCandidates) {
          const postModel = plan.post_model_adapter as
            | { adapter_plan_id?: string; plan_hash?: string }
            | undefined;
          discovered.push({
            thread_model_id: threadModelId,
            model_io_id: output.id,
            source_resource_id: null,
            stage: 'post_model',
            source_kind: 'model_output',
            executor: 'svo_adapter',
            adapter_plan_id: postModel?.adapter_plan_id ?? null,
            status: postModel?.adapter_plan_id ? 'transform_required' : plan.status || 'ready',
            plan_json: plan,
            parameter_values: {
              ...(savedByKey.get(`${threadModelId}:post_model:${output.id}`)?.parameter_values ??
                {}),
              ...adapterParameterDefaults(plan.parameters ?? [], adapterSpatialContext),
            },
          });
        }
      }

      const savedPlans = await replaceThreadAdapterPlans(apollo, threadId, discovered);
      setAdapterPlanRows(savedPlans);
      setAdapterPlanError(null);
      discoveredAdapterSources.current = adapterSourceFingerprint;
    } finally {
      setAdapterPlansLoading(false);
    }
  }, [
    adapterPlanRows,
    adapterSourceFingerprint,
    adapterSpatialContext,
    apollo,
    baseThreadExecutionData,
    threadId,
  ]);

  useEffect(() => {
    if (
      currentSection !== 'parameters' ||
      !adapterPlanningEnabled ||
      !adapterPlansLoaded ||
      !baseThreadExecutionData ||
      !datasetsComplete(baseThreadExecutionData, linked) ||
      !adapterSourceFingerprint ||
      savedAdapterPlansMatchSources ||
      discoveredAdapterSources.current === adapterSourceFingerprint
    ) {
      return;
    }
    discoveredAdapterSources.current = adapterSourceFingerprint;
    void discoverAdapterPlans().catch((err: unknown) => {
      discoveredAdapterSources.current = null;
      setAdapterPlanError(err instanceof Error ? err.message : String(err));
    });
  }, [
    adapterPlanningEnabled,
    adapterPlansLoaded,
    adapterSourceFingerprint,
    baseThreadExecutionData,
    currentSection,
    discoverAdapterPlans,
    linked,
    savedAdapterPlansMatchSources,
  ]);

  const handleFetchRuns = useCallback(
    (modelId: string, page: number, pageSize: number) => {
      const threadModelId = threadExecutionData?.model_ensembles[modelId]?.id;
      if (!threadModelId) return;
      setModelExecutions((prev) => ({
        ...prev,
        [modelId]: { executions: prev[modelId]?.executions ?? [], loading: true },
      }));
      apollo
        .query<GetThreadModelExecutionsQuery, GetThreadModelExecutionsQueryVariables>({
          query: GetThreadModelExecutionsDocument,
          variables: { threadModelId, offset: (page - 1) * pageSize, limit: pageSize },
          fetchPolicy: 'network-only',
        })
        .then((res) => {
          setModelExecutions((prev) => ({
            ...prev,
            [modelId]: {
              executions: (res.data?.execution ?? []).map(executionFromGQL),
              loading: false,
            },
          }));
        })
        .catch(() => {
          setModelExecutions((prev) => ({
            ...prev,
            [modelId]: { executions: prev[modelId]?.executions ?? [], loading: false },
          }));
        });
    },
    [apollo, threadExecutionData],
  );

  // Ask the user about the run; resolves with their answer.
  const askFlowAcceptance = useCallback(
    (gate: FlowRunGate) => new Promise<boolean>((resolve) => setFlowAcceptance({ gate, resolve })),
    [],
  );
  const answerFlowAcceptance = useCallback(
    (accepted: boolean) => {
      flowAcceptance?.resolve(accepted);
      setFlowAcceptance(null);
    },
    [flowAcceptance],
  );

  /** Send a model's runs. Resolves true once a run is sent, false when the user declines. */
  const handleSubmitRuns = useCallback(
    async (
      modelId: string,
      maxMinutes: number,
      publish?: PublishRequest,
      queue?: string,
    ): Promise<boolean> => {
      const isFlow = Boolean(threadExecutionData?.models[modelId]?.isFlow);
      if (!isFlow && (adapterPlansLoading || adapterPlanError)) {
        throw new Error('SVO adapter plan discovery must complete before workflow submission.');
      }
      const adapterPlans = isFlow ? [] : (threadExecutionData?.adapter_plans?.[modelId] ?? []);
      // POST to the ensemble manager REST API
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      // Which backend this deployment's Ensemble Manager runs. Read at call
      // time, like the API base above. The fallback matches the one in
      // scripts/generate-env-config.mjs, and only fires against an env-config.js
      // generated before this key existed.
      const executionEngine = window.__MINT_CONFIG__?.EXECUTION_ENGINE ?? 'localex';
      const adapterSteps = adapterPlans
        .filter(
          (plan) =>
            plan.stage !== 'post_model' &&
            plan.adapter_plan_id &&
            plan.status === 'transform_required',
        )
        .map((plan) => ({
          adapter_plan_id: plan.adapter_plan_id!,
          model_io_id: plan.model_io_id,
          source_resource_id: plan.source_resource_id!,
        }));
      const postModelPlan = adapterPlans.find((item) => item.stage === 'post_model');
      const postModelSpec = postModelPlan?.plan_json?.post_model_adapter as
        | {
            model_io_id: string;
            model_output_key: string;
            source_contract: Record<string, unknown>;
            target_contract: Record<string, unknown>;
            target_dataset_specification_id?: string;
          }
        | undefined;
      if (postModelPlan && !postModelSpec) {
        throw new Error('Deferred SVO adapter plan is missing its source contract.');
      }
      if (postModelPlan && adapterSteps.length) {
        throw new Error('A model cannot submit both pre-model and post-model adapters yet.');
      }
      if (postModelPlan && (!thread?.start_date || !thread?.end_date)) {
        throw new Error(
          'Set both a start date and an end date from the selected archive before sending runs.',
        );
      }
      if (isFlow) {
        // A flow is planned once, here, and the same plan is submitted: a plan
        // can be run only once and planning registers the flow's datasets. The
        // Ensemble Manager reads the thread's own stored values itself.
        const flowPlan = await createExecutionPlan(ensembleManagerApi, {
          executor: 'ensemble_manager',
          thread_id: threadId,
          model_id: modelId,
        });
        if (!flowPlan.plan_id)
          throw new Error('Ensemble Manager did not return an execution plan.');
        // Settings the run must supply and the thread has no value for. Asked
        // of the plan, before anything is submitted, so that a missing output
        // folder is a message and not a failed run.
        const missing = missingFlowSettings(flowPlan);
        if (missing.length > 0) throw new FlowSettingsMissingError(missing);
        const authorSettings = flowPlan.flow_settings;
        const hasAuthorSettings =
          Object.keys(authorSettings?.defaults ?? {}).length > 0 ||
          (authorSettings?.links ?? []).length > 0;
        // An older server sends none of these fields; absent means nothing to do.
        const sendsDataTo = flowPlan.sends_data_to ?? [];
        const secretsNotReady = flowPlan.secrets_ready === false;
        // A step that takes the piece owner's credential: the run waits when the owner has not
        // provided it, and the user can do nothing but ask them.
        const ownerCredentials = flowPlan.owner_credentials ?? [];
        const ownerNotReady = flowPlan.owner_credentials_ready === false;
        if (secretsNotReady || ownerNotReady || hasAuthorSettings || sendsDataTo.length > 0) {
          const proceed = await askFlowAcceptance({
            ...(hasAuthorSettings
              ? { settings: authorSettings, steps: flowPlan.flow_steps ?? [] }
              : {}),
            ...(sendsDataTo.length > 0 ? { sendsDataTo } : {}),
            ...(secretsNotReady ? { requiredSecrets: flowPlan.required_secrets ?? [] } : {}),
            ...(ownerCredentials.length > 0 ? { ownerCredentials } : {}),
          });
          // Not ready is never submitted: the dialog only offers to close.
          if (!proceed || secretsNotReady || ownerNotReady) return false;
        }
        const flowRun = await submitExecutionPlan(ensembleManagerApi, {
          plan_id: flowPlan.plan_id,
          accept_flow_settings: hasAuthorSettings,
        });
        const flowRunId = flowRun.run_id?.startsWith('ue_') ? flowRun.run_id : null;
        if (flowRunId) {
          rememberUnifiedRun(modelId, flowRun);
          // A flow's steps move on only when the run is asked about. Follow it
          // closely for ten minutes, as a model's run is; after that the Runs
          // step's own slower check takes over.
          void (async () => {
            for (let attempt = 0; attempt < 120; attempt += 1) {
              await new Promise((resolve) => window.setTimeout(resolve, 5000));
              const state = await fetchUnifiedRun(ensembleManagerApi, flowRunId);
              rememberUnifiedRun(modelId, state);
              if (isUnifiedRunTerminal(state)) {
                await refetchExecution();
                return;
              }
            }
          })().catch(() => undefined);
        }
        await refetchExecution();
        return true;
      }
      const plan = await createExecutionPlan(ensembleManagerApi, {
        executor: 'ensemble_manager',
        execution_engine: executionEngine,
        thread_id: threadId,
        model_id: modelId,
        adapter_steps: adapterSteps,
        ...(postModelSpec ? { post_model_adapter: postModelSpec } : {}),
        ...(publish ? { publish: publish.tokens } : {}),
        ...(publish?.model_output_key ? { model_output_key: publish.model_output_key } : {}),
      });
      if (!plan.plan_id) throw new Error('Ensemble Manager did not return an execution plan.');
      const defaultBoundaryUri = adapterPlans
        .flatMap((adapterPlan) => adapterPlan.plan_json?.parameters ?? [])
        .map((parameter) =>
          parameter.name === 'geometry_source_uri' ? parameter.default : undefined,
        )
        .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      const selectedBoundaryUri =
        adapterPlans
          .map((adapterPlan) => adapterPlan.parameter_values?.geometry_source_uri)
          .find((value): value is string => typeof value === 'string' && value.trim().length > 0) ??
        spatialSelection?.layer?.source_uri ??
        spatialSelection?.layer?.uri ??
        defaultBoundaryUri;
      const adapterParameterValues = adapterParameterValuesForSubmission(adapterPlans, plan, {
        start_date: thread?.start_date?.split('T')[0],
        end_date: thread?.end_date?.split('T')[0],
        // The DFC budget workflow consumes geometry_source_uri. Older generated
        // workflow definitions also retain the SUBSIDE-compatible AOI argument;
        // provide the selected boundary URI so validation does not reject a
        // valid DFC run before its actual boundary argument is read.
        aoi_geojson_uri: selectedBoundaryUri,
      });
      const submitted = await submitExecutionPlan(ensembleManagerApi, {
        plan_id: plan.plan_id,
        max_minutes: maxMinutes,
        ...(queue ? { queue } : {}),
        adapter_parameter_values: adapterParameterValues,
        ...(publish && Object.keys(publish.values).length > 0
          ? { parameter_values: publish.values }
          : {}),
      });
      if (submitted.run_id?.startsWith('ue_')) {
        rememberUnifiedRun(modelId, submitted);
      } else {
        // A normal model job has no workflow parent. Do not leave an older
        // pipeline snapshot attached to this new submission.
        setUnifiedRuns((current) => {
          const next = { ...current };
          delete next[modelId];
          return next;
        });
        if (threadId) clearUnifiedRunSnapshots(workflowUserKey, threadId, modelId);
      }
      const parentRunId = typeof submitted.run_id === 'string' ? submitted.run_id : null;
      if (parentRunId?.startsWith('ue_')) {
        // Reconciliation is server-owned, but it needs a status read to drive
        // the child -> output -> model state machine when no worker is enabled.
        void (async () => {
          for (let attempt = 0; attempt < 120; attempt += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 5000));
            const state = await fetchUnifiedRun(ensembleManagerApi, parentRunId);
            rememberUnifiedRun(modelId, state);
            if (
              ['completed', 'failed', 'unknown', 'cancelled', 'model_submitted'].includes(
                String(state.status),
              )
            ) {
              await refetchExecution();
              return;
            }
          }
        })().catch(() => undefined);
      }
      // The engine writes the counters itself; read them back rather than
      // guessing at them locally.
      await refetchExecution();
      return true;
    },
    [
      adapterPlanError,
      adapterPlansLoading,
      askFlowAcceptance,
      refetchExecution,
      rememberUnifiedRun,
      thread?.end_date,
      threadExecutionData,
      threadId,
      thread?.start_date,
      workflowUserKey,
    ],
  );

  // A restart of a model, from the Runs or the Results step. Kept here so that a
  // send started in one step shows as in flight in the other, and a second one
  // for the same model is ignored until the first is done.
  const [restartingModels, setRestartingModels] = useState<Record<string, boolean>>({});
  const restartingNow = useRef<Record<string, boolean>>({});
  const handleRestartRuns = useCallback(
    async (modelId: string, options: RestartOptions) => {
      if (restartingNow.current[modelId]) return;
      restartingNow.current[modelId] = true;
      setRestartingModels((current) => ({ ...current, [modelId]: true }));
      try {
        await handleSubmitRuns(modelId, options.maxMinutes, options.publish, options.queue);
      } finally {
        restartingNow.current[modelId] = false;
        setRestartingModels((current) => ({ ...current, [modelId]: false }));
      }
    },
    [handleSubmitRuns],
  );

  // Show the run a flow refused to duplicate, so the user can follow it.
  const handleOpenFlowRun = useCallback(
    async (modelId: string, runId: string) => {
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      rememberUnifiedRun(modelId, await fetchUnifiedRun(ensembleManagerApi, runId));
    },
    [rememberUnifiedRun],
  );

  const handleRefreshWorkflow = useCallback(
    async (modelId: string) => {
      const persistedRunId = modelExecutions[modelId]?.executions
        .map((execution) => execution.run_id)
        .find((runId): runId is string => typeof runId === 'string' && runId.startsWith('ue_'));
      const snapshot =
        unifiedRuns[modelId] ??
        (persistedRunId
          ? { run_id: persistedRunId, execution_mode: 'workflow_pipeline' as const }
          : undefined);
      if (!snapshot) return;
      await refreshUnifiedRun(modelId, snapshot);
    },
    [modelExecutions, refreshUnifiedRun, unifiedRuns],
  );

  const handleCancelWorkflow = useCallback(
    async (modelId: string) => {
      const runId = unifiedRuns[modelId]?.run_id;
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      if (!runId?.startsWith('ue_') || !ensembleManagerApi) return;
      setUnifiedRunCancelling((current) => ({ ...current, [modelId]: true }));
      try {
        const cancelled = await cancelUnifiedRun(ensembleManagerApi, runId);
        rememberUnifiedRun(modelId, cancelled);
        setUnifiedRunErrors((current) => {
          const next = { ...current };
          delete next[modelId];
          return next;
        });
      } catch (error) {
        setUnifiedRunErrors((current) => ({
          ...current,
          [modelId]: error instanceof Error ? error.message : 'Could not cancel the run',
        }));
      } finally {
        setUnifiedRunCancelling((current) => ({ ...current, [modelId]: false }));
      }
    },
    [rememberUnifiedRun, unifiedRuns],
  );

  /**
   * Send a flow run's edited file on. The run was started by this user, and the
   * Ensemble Manager and the adapter check that again. A refusal is thrown to the
   * paused panel, which says why in its own words; the run stays paused.
   */
  const handleResumeWorkflow = useCallback(
    async (modelId: string, edit: { url: string; dataset_id: string; resource_id: string }) => {
      const run = unifiedRuns[modelId];
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      if (!run?.run_id?.startsWith('ue_') || !run.pause || !ensembleManagerApi) return;
      rememberUnifiedRun(
        modelId,
        await resumeUnifiedRun(ensembleManagerApi, run.run_id, run.pause.output_key, edit),
      );
    },
    [rememberUnifiedRun, unifiedRuns],
  );

  /**
   * Register this thread's run outputs, then read the counters back.
   *
   * `MintResults` treats the absence of this prop as "publishing is not
   * available" and returns before making any request, so leaving it unpassed
   * makes the Fetch results button silently dead — which is what #110 was.
   */
  const handlePublishResults = useCallback(async () => {
    const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
    const problemStatementId = thread?.task?.problem_statement_id;
    const taskId = thread?.task_id;
    if (!ensembleManagerApi || !problemStatementId || !taskId || !threadId) return;
    await publishResults(ensembleManagerApi, { problemStatementId, taskId, threadId });
    // The server writes published_runs and the execution_result rows; read them
    // back rather than guessing at them locally.
    await refetchExecution();
  }, [thread, threadId, refetchExecution]);

  /**
   * Register the outputs of one execution, then read the counters back.
   *
   * The Runs step offers this beside the archived files of a single run:
   * nothing republishes by itself, so a user who has just promoted a file
   * presses Publish for that run alone (#261).
   */
  const handlePublishExecution = useCallback(
    async (executionId: string) => {
      const ensembleManagerApi = window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? '';
      const problemStatementId = thread?.task?.problem_statement_id;
      const taskId = thread?.task_id;
      if (!ensembleManagerApi || !problemStatementId || !taskId || !threadId) {
        // Saying nothing here would read as a successful publication.
        throw new Error('This deployment has no Ensemble Manager configured.');
      }
      await publishExecution(
        ensembleManagerApi,
        { problemStatementId, taskId, threadId },
        executionId,
      );
      await refetchExecution();
    },
    [thread, threadId, refetchExecution],
  );

  /**
   * Re-read the thread after the user promotes a file.
   *
   * The declared outputs of a model configuration reach the steps through the
   * execution query, so a promotion is invisible until that query runs again.
   */
  const handleOutputsChanged = useCallback(async () => {
    await refetchExecution();
  }, [refetchExecution]);

  // ── render ─────────────────────────────────────────────────────────────────

  if (loading && !data) {
    return (
      <div className="space-y-3 p-4">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (error) {
    return (
      <p className="p-4 text-sm text-destructive" role="alert">
        Failed to load thread: {error.message}
      </p>
    );
  }

  if (!thread) {
    return (
      <p className="p-4 text-sm text-muted-foreground">No sub-task selected or thread not found.</p>
    );
  }

  const perm = threadAccess(thread, user?.username ?? null);

  // Until the execution query resolves, the pipeline is empty rather than
  // wrong: the steps that read it show their "nothing selected yet" state.
  const execData: ThreadExecutionData = threadExecutionData ?? {
    id: thread.id,
    models: {},
    model_ensembles: {},
    execution_summary: {},
    data: {},
    response_variables: thread.response_variable_id ? [thread.response_variable_id] : [],
    adapter_plans: {},
  };

  const stepStates = deriveStepStates(thread, {
    ...(threadGraph ? { graphLinks: threadGraph.links.length } : {}),
    missingSettings,
    datasetsComplete: datasetsComplete(threadExecutionData, linked),
    parametersComplete:
      !adapterPlansLoading && !adapterPlanError && parametersComplete(threadExecutionData),
    runsComplete: runsComplete(threadExecutionData),
    resultsAvailable: anyResults(threadExecutionData),
    finishedModels: finishedModelCount(threadExecutionData),
    runStarted:
      Object.keys(unifiedRuns).length > 0 ||
      Object.values(threadExecutionData?.execution_summary ?? {}).some((summary) =>
        Boolean(summary?.submitted_for_execution || summary?.submission_time),
      ),
  });

  // Results and runs share one step: a result's "open runs" scrolls to them.
  const scrollToRuns = () =>
    document.getElementById('monitor-runs')?.scrollIntoView({ behavior: 'smooth' });

  function renderStep() {
    switch (currentSection) {
      case 'framing':
        return (
          <FramingStep
            thread={thread!}
            onUpdated={() => void handleThreadUpdated()}
            onContinue={goNext}
            spatialSelection={spatialSelection}
            onSpatialSelectionChange={setSpatialSelection}
            taskName={taskName}
            hasPlainModel={Object.values(execData.models).some((model) => !model.isFlow)}
          />
        );
      case 'models':
        return (
          <ModelsStep
            thread={thread!}
            onUpdated={() => void handleThreadUpdated()}
            onContinue={goNext}
            onBack={goBack}
            onEditIndicator={() => setCurrentSection('framing')}
            onGraphChange={handleEditorGraph}
            regionGeometry={regionGeometry}
            execution={{
              summary: execData.execution_summary,
              ensembles: execData.model_ensembles,
              persistedData: execData.data,
              runActive: runsInFlight || activeGraphRunId !== undefined,
            }}
            refetchExecution={refetchRunEditorData}
          />
        );
      case 'datasets':
        return (
          <DatasetsStep
            thread={thread!}
            models={execData.models}
            ensembles={execData.model_ensembles}
            persistedData={execData.data}
            regionGeometry={regionGeometry}
            spatialScopeName={spatialSelection?.feature?.label ?? thread?.region?.name ?? null}
            initialDatasetIds={initialDatasetIds}
            linkedInputs={linked}
            onUpdated={handleThreadUpdated}
            onContinue={goNext}
            onBack={goBack}
          />
        );
      case 'parameters':
        return (
          <StepShell
            title="Settings"
            description="Set each model's values. Defaults are a valid starting point."
            onBack={goBack}
          >
            <MintParameters
              threadData={execData}
              canWrite={perm.write}
              canExecute={perm.write}
              onSave={handleSaveParameters}
              onContinue={goNext}
              adapterPlanError={adapterPlanError}
              adapterPlanLoading={adapterPlansLoading}
              spatialScopeName={thread?.region?.name ?? spatialScopeId}
              spatialScopeId={spatialScopeId}
              spatialSelection={spatialSelection}
              problemStatementText={problemStatementText}
              missingSettings={missingRunSettings}
            />
          </StepShell>
        );
      case 'review':
        return (
          <ReviewRunStep
            threadId={threadId ?? ''}
            threadData={execData}
            graph={threadGraph}
            graphLoaded={threadGraphLoaded}
            linked={linked}
            api={window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? ''}
            canRun={perm.write}
            hasGraphRun={Boolean(findGraphRun(unifiedRuns))}
            activeGraphRunId={activeGraphRunId}
            onFollowRun={(runId) => void followGraphRun(runId)}
            onEdit={setCurrentSection}
            onBack={goBack}
            missingSettings={missingSettings}
            onMissingSettingsChange={updateMissingSettings}
            onGraphRunStarted={(run) => {
              rememberUnifiedRun(GRAPH_RUN_KEY, run);
              setCurrentSection('runs');
            }}
            perModelControls={
              <MintRuns
                mode="submit"
                threadId={threadId}
                threadData={execData}
                executions={modelExecutions}
                canWrite={perm.write}
                canExecute={perm.write}
                ensembleManagerApi={window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? ''}
                unifiedRuns={unifiedRuns}
                onContinue={goNext}
                onFetchRuns={handleFetchRuns}
                onSubmitRuns={async (...args) => {
                  // A sent run is followed on the Runs step.
                  if (await handleSubmitRuns(...args)) setCurrentSection('runs');
                }}
                onOpenFlowRun={handleOpenFlowRun}
                currentUsername={user?.username ?? ''}
                adapterPlansLoading={adapterPlansLoading}
                adapterPlanError={adapterPlanError}
              />
            }
          />
        );
      case 'runs':
        return (
          <StepShell
            title="Monitor & results"
            description="Follow the runs, then open, compare and publish what they produced."
            onBack={goBack}
          >
            <div id="monitor-runs">
              <MintRuns
                mode="monitor"
                graphModelIds={(threadGraph?.nodes ?? []).map((node) => node.model_id)}
                onOpenReview={() => setCurrentSection('review')}
                threadId={threadId}
                threadData={execData}
                executions={modelExecutions}
                canWrite={perm.write}
                canExecute={perm.write}
                ensembleManagerApi={window.__MINT_CONFIG__?.ENSEMBLE_MANAGER_API ?? ''}
                unifiedRuns={unifiedRuns}
                onFetchRuns={handleFetchRuns}
                onSubmitRuns={handleSubmitRuns}
                onRestartRuns={perm.write ? handleRestartRuns : undefined}
                restartingModels={restartingModels}
                onOpenFlowRun={handleOpenFlowRun}
                onRefreshWorkflow={handleRefreshWorkflow}
                workflowRefreshErrors={unifiedRunErrors}
                workflowRefreshing={unifiedRunRefreshing}
                onCancelWorkflow={handleCancelWorkflow}
                workflowCancelling={unifiedRunCancelling}
                onResumeWorkflow={handleResumeWorkflow}
                currentUsername={user?.username ?? ''}
                onPublishExecution={handlePublishExecution}
                onOutputsChanged={handleOutputsChanged}
                adapterPlansLoading={adapterPlansLoading}
                adapterPlanError={adapterPlanError}
              />
            </div>
            <div className="mt-6 border-t pt-4" data-testid="monitor-results">
              <MintResults
                graphModelIds={(threadGraph?.nodes ?? []).map((node) => node.model_id)}
                threadData={execData}
                executions={modelExecutions}
                unifiedRuns={unifiedRuns}
                canWrite={perm.write}
                ingestionApiAvailable={false}
                onFetchRuns={handleFetchRuns}
                onPublishResults={handlePublishResults}
                onPromoteOutputs={scrollToRuns}
                onOpenRuns={scrollToRuns}
                onRestartRuns={perm.write ? handleRestartRuns : undefined}
                restartingModels={restartingModels}
              />
            </div>
          </StepShell>
        );
    }
  }

  const stepNavigation = (
    <WizardRail states={stepStates} currentStep={currentSection} onSelect={setCurrentSection} />
  );

  return (
    <div
      data-testid="mint-thread"
      className={cn(
        'flex flex-col overflow-hidden',
        maximized ? 'fixed inset-0 z-50 bg-white p-4' : 'h-full',
      )}
    >
      <div className="mb-3 flex items-start gap-3">
        {/* The current step's title and description are drawn here, beside the button. */}
        <div ref={setStepHeader} className="min-w-0 flex-1" data-testid="step-header" />
        <button
          type="button"
          aria-label={maximized ? 'Restore size' : 'Maximize'}
          onClick={() => setMaximized((m) => !m)}
          className="rounded p-1.5 text-gray-500 hover:bg-gray-100"
        >
          {maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
        </button>
      </div>
      <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
        {onStepNavChange ? (
          <StepNavPublisher
            nav={{ states: stepStates, currentStep: currentSection, onSelect: setCurrentSection }}
            onChange={onStepNavChange}
          />
        ) : (
          <aside
            className="w-56 shrink-0 overflow-y-auto border-r border-gray-200 pr-3"
            aria-label="Sub-task step navigation"
          >
            {stepNavigation}
          </aside>
        )}
        <main className="min-w-0 flex-1 overflow-y-auto pr-1">
          <StepHeaderSlot.Provider value={stepHeader}>{renderStep()}</StepHeaderSlot.Provider>
        </main>
      </div>
      <FlowSettingsDialog
        gate={flowAcceptance?.gate ?? null}
        onConfirm={() => answerFlowAcceptance(true)}
        onCancel={() => answerFlowAcceptance(false)}
      />
    </div>
  );
}
