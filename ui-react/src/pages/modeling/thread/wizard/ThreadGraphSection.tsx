/**
 * ThreadGraphSection — the thread's Run map, with a "Run graph" action.
 *
 * Draws every model on the thread (see `RunMap`) and saves what the user changes through the
 * Ensemble Manager's graph route: one snapshot in state, replaced by each save's response, and one
 * save at a time. Running plans the whole graph, asks the user to accept each node's author
 * settings one node at a time, then submits. Renders nothing when the thread has no models and no
 * graph.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  RunMap,
  RunMapDetails,
  RunMapLegend,
  type PendingOutput,
  type TargetPick,
} from '@/components/modeling/RunMap';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useFlowSettings } from '@/hooks/useFlowSettings';
import { useThreadGraph } from '@/hooks/useThreadGraph';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import {
  EnsembleManagerError,
  planThreadGraph,
  putThreadGraph,
  submitThreadGraph,
  type ThreadGraph,
  type ThreadGraphEdit,
  type ThreadGraphNode,
  type ThreadGraphReusePolicy,
  type ThreadGraphPlan,
  type ThreadGraphPlanNode,
  type UnifiedRunSnapshot,
} from '@/lib/ensemble-manager';
import type { AdapterTransform } from '@/lib/model-map';
import {
  addLinkBody,
  addNodeBody,
  addRefusal,
  buildRunMapView,
  graphBody,
  removeLinkBody,
  removeNodeBody,
  settingPorts,
  summaryText,
  type GraphBody,
  type RunMapModel,
  type RunMapNodeView,
  type RunMapLinkView,
  type RunMapSuggestionView,
} from '@/lib/run-map';
import {
  ageText,
  editFor,
  graphCodeMessage,
  reuseDefaultText,
  unprefixedSettings,
} from '@/lib/thread-graph';
import { FlowSettingsDialog, type FlowRunGate } from '../FlowSettingsDialog';
import { ThreadGraphRunPanel } from '../ThreadGraphRunPanel';

/** What the section needs to know about a thread model. */
export type GraphModelRow = RunMapModel;

/** Whether the node has anything the runner must accept: settings, outside sends, others' edits. */
function hasSettings(node: ThreadGraphPlanNode): boolean {
  const outside =
    (node.settings?.sends_data ?? []).length > 0 || (node.settings?.edits ?? []).length > 0;
  // A model node has no defaults or links, but can still carry a foreign edit or an outside send.
  if (node.kind === 'model') return outside;
  return (
    Object.keys(node.settings?.defaults ?? {}).length > 0 ||
    (node.settings?.links ?? []).length > 0 ||
    outside
  );
}

interface Problem {
  title: string;
  lines: string[];
  runId?: string;
  /** The adapter found every model's result reusable. */
  nothingToRun?: boolean;
}

const RUN_AGAIN_LABEL = 'Run every model again, even if nothing changed';

function problemFor(error: unknown): Problem {
  if (error instanceof EnsembleManagerError) {
    const details =
      error.details && typeof error.details === 'object'
        ? (error.details as Record<string, unknown>)
        : {};
    switch (error.code) {
      case 'GRAPH_ALREADY_RUNNING': {
        const runId = typeof details.run_id === 'string' ? details.run_id : undefined;
        return {
          title: 'This graph is already running',
          lines: [
            runId
              ? `Run ${runId} is still in progress. Wait for it to finish, or cancel it, before running again.`
              : 'A run is still in progress. Wait for it to finish, or cancel it, before running again.',
          ],
          ...(runId ? { runId } : {}),
        };
      }
      case 'GRAPH_DIGEST_MISMATCH':
      case 'GRAPH_CHANGED_SINCE_PLAN':
        return {
          title: 'The graph or a flow changed',
          lines: ['The graph or a flow changed since it was planned. Plan again to run it.'],
        };
      case 'GRAPH_NOTHING_TO_RUN': {
        // The adapter names the earlier run by id; a relay may wrap it as { run_id }.
        const earlier = Object.values(
          (details.reused_from as Record<string, unknown> | undefined) ?? {},
        )
          .map((from) =>
            typeof from === 'string' ? from : (from as { run_id?: unknown } | null)?.run_id,
          )
          .find((id): id is string => typeof id === 'string');
        return {
          title: 'Nothing has changed',
          lines: [
            `${earlier ? `Run ${earlier} already has` : 'An earlier run already has'} the result of every model, and nothing has changed since. Tick "${RUN_AGAIN_LABEL}" to run them anyway.`,
          ],
          nothingToRun: true,
        };
      }
      case 'GRAPH_TOO_MANY_MODELS':
        return {
          title: 'Too many models',
          lines: ['A graph can hold only one plain model, next to its flows. Remove the others.'],
        };
      case 'GRAPH_MODEL_LINK_TARGET':
        return {
          title: 'A model cannot take a link',
          lines: ['A plain model can only feed flows; no link may point into it.'],
        };
      case 'GRAPH_MODEL_ONE_OUTPUT':
        return {
          title: 'A model feeds on one output',
          lines: ['All links from a plain model must use the same output of that model.'],
        };
      case 'GRAPH_MODEL_TASK_MISSING':
        return {
          title: 'The model cannot run here',
          lines: ['This model has no runnable task, so the graph cannot run it.'],
        };
      case 'GRAPH_SETTINGS_NOT_ACCEPTED':
        return {
          title: 'Settings were not accepted',
          lines: ["Accept each flow author's settings to run the graph."],
        };
      default: {
        const known = graphCodeMessage(error);
        if (known) return known;
      }
    }
  }
  return {
    title: 'The graph could not be run',
    lines: [error instanceof Error ? error.message : String(error)],
  };
}

const SAVE_CODES_FROM_RUN = new Set([
  'GRAPH_TOO_MANY_MODELS',
  'GRAPH_MODEL_LINK_TARGET',
  'GRAPH_MODEL_ONE_OUTPUT',
]);

/**
 * The adapter's reasons for refusing a graph, one line each, naming the model by the
 * node key it was given in the body that was sent.
 */
function refusalLines(error: unknown, nodeNames: Record<string, string>): string[] {
  if (!(error instanceof EnsembleManagerError)) return [];
  const details =
    error.details && typeof error.details === 'object'
      ? (error.details as { problems?: unknown })
      : {};
  if (!Array.isArray(details.problems)) return [];
  return details.problems.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const found = item as { code?: unknown; message?: unknown; node?: unknown };
    const who = typeof found.node === 'string' ? (nodeNames[found.node] ?? found.node) : '';
    const what =
      found.code === 'FLOW_INPUT_NOT_BOUND'
        ? 'an input has no source. Link it from another model first, or bind data to it in the Datasets step.'
        : typeof found.message === 'string'
          ? found.message
          : String(found.code ?? 'refused');
    return [who ? `${who}: ${what}` : what];
  });
}

/** What a refused or failed save says. */
function saveProblemFor(error: unknown, nodeNames: Record<string, string> = {}): Problem {
  if (error instanceof EnsembleManagerError && error.code && SAVE_CODES_FROM_RUN.has(error.code)) {
    return problemFor(error);
  }
  const reasons = refusalLines(error, nodeNames);
  if (reasons.length) return { title: 'The graph could not be saved', lines: reasons };
  return (
    graphCodeMessage(error) ?? {
      title: 'The graph could not be saved',
      lines: [error instanceof Error ? error.message : String(error)],
    }
  );
}

/** The run options a model node offers, named `n<key>__<option>` in the plan. */
const MODEL_OPTIONS = [
  { option: 'max_minutes', label: 'Maximum run time (minutes)', numeric: true },
  { option: 'queue', label: 'Queue', numeric: false },
] as const;

/** The options the user filled in, as the plan's parameter values. */
function modelParameterValues(
  keys: string[],
  entered: Record<string, string>,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    for (const { option, numeric } of MODEL_OPTIONS) {
      const text = (entered[`n${key}__${option}`] ?? '').trim();
      if (!text) continue;
      values[`n${key}__${option}`] = numeric ? Number(text) : text;
    }
  }
  return values;
}

/** Output label by declared output id, from the plan's model node. */
function declaredLabels(plan: ThreadGraphPlan): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const node of plan.nodes) {
    if (node.kind !== 'model') continue;
    for (const output of node.outputs ?? []) {
      if (typeof output === 'string') continue;
      const id = output.id ?? output.name;
      if (id) labels[id] = output.label ?? id;
    }
  }
  return labels;
}

interface Acceptance {
  plan: ThreadGraphPlan;
  queue: ThreadGraphPlanNode[];
  accepted: string[];
}

const REUSE_CHOICE_NOTE =
  'Reuse by your policy: this node calls an external service with your secret, so its result is not guaranteed reproducible; an earlier result with the same inputs will be taken as the accepted one. The first run after this choice still runs.';

/** The node with its reuse choice set, or cleared (back to the default) for an empty one. */
function withReusePolicy(
  node: ThreadGraphNode,
  policy: '' | ThreadGraphReusePolicy,
): ThreadGraphNode {
  return Object.fromEntries(
    Object.entries({ ...node, reuse_policy: policy || undefined }).filter(
      ([, value]) => value !== undefined,
    ),
  ) as unknown as ThreadGraphNode;
}

export function ThreadGraphSection({
  threadId,
  rows,
  canRun = true,
  username = '',
  hasGraphRun = false,
  onRunStarted,
  transforms = [],
  outcome = null,
  outcomeLabel = null,
}: {
  threadId: string;
  rows: GraphModelRow[];
  canRun?: boolean;
  /** The signed-in user: needed to upload an edited copy of an output. */
  username?: string;
  /** The thread already has a graph run among its remembered runs. */
  hasGraphRun?: boolean;
  /** Called with the new run so the Runs step can show it too. */
  onRunStarted?: (run: UnifiedRunSnapshot) => void;
  /** Adapter conversions, shown as hints for a model outside the run. */
  transforms?: AdapterTransform[];
  /** The thread's desired outcome (a standard-variable id), and its label. */
  outcome?: string | null;
  outcomeLabel?: string | null;
}) {
  const { graph: fetched, loaded, refetch } = useThreadGraph(threadId);
  const api = getEnsembleManagerApiUrl();
  const [busy, setBusy] = useState(false);
  const [acceptance, setAcceptance] = useState<Acceptance | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  // Offered once there is an earlier run whose results could be reused.
  const [runAgain, setRunAgain] = useState(false);
  const [offerRunAgain, setOfferRunAgain] = useState(false);
  // A model node's run options, typed as text: blank means the plan's default.
  const [runOptions, setRunOptions] = useState<Record<string, string>>({});
  const [outputLabels, setOutputLabels] = useState<Record<string, string>>({});
  // The latest plan, for the reasons behind each node's default reuse choice.
  const [lastPlan, setLastPlan] = useState<ThreadGraphPlan | null>(null);
  const [saving, setSaving] = useState(false);
  // One save at a time: each carries the latest snapshot's time as its base.
  const savingRef = useRef(false);
  // The last saved snapshot. Each save's response replaces it; a reload replaces it too.
  const [snapshot, setSnapshot] = useState<{ graph: ThreadGraph | null } | null>(null);
  useEffect(() => {
    if (loaded) setSnapshot({ graph: fetched });
  }, [loaded, fetched]);
  // Keys removed during this session are not handed out again.
  const retiredKeys = useRef(new Set<string>());
  const [pending, setPending] = useState<PendingOutput | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const canRunAgain = hasGraphRun || offerRunAgain;
  const graph = snapshot?.graph ?? null;

  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const names = useMemo(() => Object.fromEntries(rows.map((row) => [row.id, row.name])), [rows]);
  const flowIds = useMemo(() => rows.filter((row) => row.isFlow).map((row) => row.id), [rows]);
  const flowSettings = useFlowSettings(flowIds);
  const portsByModel = useMemo(
    () => Object.fromEntries(flowIds.map((id) => [id, settingPorts(flowSettings[id])])),
    [flowIds, flowSettings],
  );

  const picking = useMemo(() => {
    if (!pending) return null;
    const modelId =
      graph?.nodes.find((node) => node.key === pending.nodeId)?.model_id ??
      pending.nodeId.replace(/^m:/, '');
    return { modelId, output: pending.output };
  }, [graph, pending]);

  const view = useMemo(
    () =>
      buildRunMapView({
        graph,
        models: rows,
        settingPortsByModel: portsByModel,
        transforms,
        outcome,
        picking,
      }),
    [graph, rows, portsByModel, transforms, outcome, picking],
  );

  const current = acceptance?.queue[0];
  const gate = useMemo<FlowRunGate | null>(
    () =>
      current
        ? {
            settings: unprefixedSettings(current),
            sendsDataTo: current.settings?.sends_data,
            edits: current.settings?.edits,
          }
        : null,
    [current],
  );

  if (!api || snapshot === null || (rows.length === 0 && (graph?.nodes.length ?? 0) === 0)) {
    return null;
  }
  const missing = view.nodes.filter((node) => node.missing);
  const summary = summaryText(graph, rows);
  const emptyGraph = (graph?.nodes.length ?? 0) === 0;
  const locked = !canRun || saving || busy || !loaded || acceptance !== null;

  const modelKeys = (graph?.nodes ?? [])
    .filter((node) => node.kind === 'model')
    .map((node) => node.key);
  const parameterValues = modelParameterValues(modelKeys, runOptions);

  async function submit(plan: ThreadGraphPlan, accepted: string[]) {
    setBusy(true);
    try {
      const run = await submitThreadGraph(api, threadId, {
        plan_id: plan.plan_id,
        graph_digest: plan.graph_digest,
        accepted_nodes: accepted,
        ...(runAgain ? { force_fresh: plan.nodes.map((node) => node.key) } : {}),
        ...(Object.keys(parameterValues).length > 0 ? { parameter_values: parameterValues } : {}),
      });
      setOutputLabels(declaredLabels(plan));
      setRunId(run.run_id ?? null);
      setOfferRunAgain(true);
      onRunStarted?.(run);
    } catch (error) {
      if (error instanceof EnsembleManagerError && error.code === 'GRAPH_SETTINGS_NOT_ACCEPTED') {
        // Reopen the dialog for the nodes the server named (all with settings if none).
        const named =
          error.details && typeof error.details === 'object'
            ? Object.keys((error.details as { nodes?: Record<string, unknown> }).nodes ?? {})
            : [];
        const queue = plan.nodes.filter(
          (node) => hasSettings(node) && (named.length === 0 || named.includes(node.key)),
        );
        if (queue.length > 0) {
          setProblem(problemFor(error));
          setAcceptance({
            plan,
            queue,
            accepted: accepted.filter((key) => !queue.some((node) => node.key === key)),
          });
          return;
        }
      }
      const next = problemFor(error);
      setProblem(next);
      if (next.nothingToRun) setOfferRunAgain(true);
      if (next.runId) setRunId(next.runId);
    } finally {
      setBusy(false);
    }
  }

  /** Save a changed body; the response becomes the snapshot. A refusal leaves the map as saved. */
  async function commit(next: GraphBody) {
    if (savingRef.current) return;
    savingRef.current = true;
    setProblem(null);
    setSaving(true);
    try {
      const saved = await putThreadGraph(api, threadId, next);
      setSnapshot({ graph: saved.graph });
      setPending(null);
    } catch (error) {
      if (error instanceof EnsembleManagerError && error.code === 'GRAPH_STALE') {
        setProblem({
          title: 'The graph changed elsewhere',
          lines: ['Someone else saved the graph. It was reloaded; make your change again.'],
        });
        setPending(null);
        refetch();
      } else {
        setProblem(
          saveProblemFor(
            error,
            Object.fromEntries(
              next.nodes.map((node) => [node.key, names[node.model_id] ?? node.key]),
            ),
          ),
        );
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  /** Save a changed snapshot (a reuse choice, or an edit taken off). */
  function saveGraph(change: { nodes?: ThreadGraph['nodes']; edits?: ThreadGraphEdit[] }) {
    return commit(graphBody(graph, change));
  }

  function refuse(title: string, reason: string) {
    setProblem({ title, lines: [reason] });
  }

  function modelOf(node: RunMapNodeView): GraphModelRow | undefined {
    return rowById.get(node.modelId);
  }

  function addToRun(node: RunMapNodeView) {
    const model = modelOf(node);
    if (!model) return;
    const change = addNodeBody(graph, model, rows, retiredKeys.current);
    if ('refusal' in change) refuse(`${node.name} cannot join the run`, change.refusal);
    else void commit(change.body);
  }

  function pickOutput(node: RunMapNodeView, output: number) {
    setProblem(null);
    if (pending?.nodeId === node.id && pending.output === output) {
      setPending(null);
      return;
    }
    const model = modelOf(node);
    const stopped = model ? addRefusal(graph, model, rows) : null;
    if (stopped) {
      refuse(`${node.name} cannot join the run`, stopped);
      return;
    }
    setPending({ nodeId: node.id, output });
  }

  function pickTarget(node: RunMapNodeView, pick: TargetPick) {
    const source = view.nodes.find((candidate) => candidate.id === pending?.nodeId);
    if (!pending || !source) return;
    const change = addLinkBody(
      graph,
      rows,
      { modelId: source.modelId, output: pending.output },
      { modelId: node.modelId, ...pick },
      retiredKeys.current,
    );
    if ('refusal' in change) refuse('That link cannot be made', change.refusal);
    else void commit(change.body);
  }

  function acceptSuggestion(item: RunMapSuggestionView) {
    const change = addLinkBody(
      graph,
      rows,
      item.suggestion.from,
      item.suggestion.to,
      retiredKeys.current,
    );
    if ('refusal' in change) refuse('That link cannot be made', change.refusal);
    else void commit(change.body);
  }

  function removeLink(link: RunMapLinkView) {
    if (graph) void commit(removeLinkBody(graph, link.index));
  }

  function removeNode(node: RunMapNodeView) {
    if (!graph || !node.key) return;
    const change = removeNodeBody(graph, node.key);
    if ('refusal' in change) {
      refuse('That model cannot be removed', change.refusal);
      return;
    }
    retiredKeys.current.add(node.key);
    setSelectedId((id) => (id === node.id ? null : id));
    void commit(change.body);
  }

  async function runGraph() {
    setProblem(null);
    setRunId(null);
    setBusy(true);
    let plan: ThreadGraphPlan;
    try {
      plan = await planThreadGraph(api, threadId);
      setLastPlan(plan);
    } catch (error) {
      setProblem(problemFor(error));
      setBusy(false);
      return;
    }
    setBusy(false);
    const queue = plan.nodes.filter(hasSettings);
    if (queue.length > 0) setAcceptance({ plan, queue, accepted: [] });
    else await submit(plan, []);
  }

  function answer(accepted: boolean) {
    if (!acceptance || !current) return;
    if (!accepted) {
      setAcceptance(null);
      return;
    }
    const nextAccepted = [...acceptance.accepted, current.key];
    const rest = acceptance.queue.slice(1);
    if (rest.length > 0) {
      setAcceptance({ ...acceptance, queue: rest, accepted: nextAccepted });
      return;
    }
    const { plan } = acceptance;
    setAcceptance(null);
    void submit(plan, nextAccepted);
  }

  const currentName = current ? (current.name ?? names[current.model_id] ?? current.key) : '';

  return (
    <section
      className="mb-4 rounded border border-gray-200 bg-gray-50 p-3"
      data-testid="thread-graph"
    >
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-900">Run map</h3>
          <p className="text-xs text-gray-600">
            Every model on this thread. What is drawn solid is what Run graph runs; link models by
            choosing an output, then an input.
          </p>
          <p className="mt-1 text-xs font-medium text-gray-800" data-testid="run-map-summary">
            {summary.run}
            {summary.notInRun && (
              <>
                {' '}
                <span className="font-normal">{summary.notInRun}</span>
              </>
            )}
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => void runGraph()}
          disabled={busy || !canRun || missing.length > 0 || acceptance !== null || emptyGraph}
          data-testid="run-graph"
        >
          {busy ? 'Working…' : 'Run graph'}
        </Button>
      </div>
      {emptyGraph && (
        <p className="mb-2 text-xs text-gray-600" data-testid="run-graph-reason">
          Nothing is in the run yet. Add a model to the run, or link two models, to enable Run
          graph.
        </p>
      )}
      {canRunAgain && (
        <label className="mb-2 flex items-center gap-2 text-xs text-gray-700">
          <input
            type="checkbox"
            checked={runAgain}
            onChange={(event) => setRunAgain(event.target.checked)}
            disabled={busy || acceptance !== null}
            data-testid="run-graph-again"
          />
          {RUN_AGAIN_LABEL}
        </label>
      )}
      {modelKeys.length > 0 && (
        <div className="mb-2 flex flex-wrap items-end gap-3" data-testid="thread-graph-run-options">
          {modelKeys.flatMap((key) =>
            MODEL_OPTIONS.map(({ option, label, numeric }) => {
              const name = `n${key}__${option}`;
              return (
                <label key={name} className="flex flex-col gap-1 text-xs text-gray-700">
                  <span>{label} (optional)</span>
                  <Input
                    className="h-8 w-40"
                    type={numeric ? 'number' : 'text'}
                    min={numeric ? 1 : undefined}
                    step={numeric ? 1 : undefined}
                    placeholder="default"
                    aria-label={`${label} for ${rowById.get(graph?.nodes.find((n) => n.key === key)?.model_id ?? '')?.name ?? key}`}
                    data-testid={`run-option-${name}`}
                    value={runOptions[name] ?? ''}
                    onChange={(event) =>
                      setRunOptions((values) => ({ ...values, [name]: event.target.value }))
                    }
                    disabled={busy || acceptance !== null}
                  />
                </label>
              );
            }),
          )}
        </div>
      )}
      {missing.length > 0 && (
        <p className="mb-2 text-xs text-amber-800" data-testid="thread-graph-missing">
          {missing.length === 1 ? 'A model in this graph is' : 'Models in this graph are'} missing
          from the thread, so the graph cannot run.
        </p>
      )}
      {pending && (
        <p className="mb-2 text-xs text-blue-900" role="status" data-testid="run-map-pending">
          Choose an input or setting to link{' '}
          {view.nodes.find((node) => node.id === pending.nodeId)?.outputs[pending.output]?.label ??
            'this output'}{' '}
          to, or press Escape to cancel.
        </p>
      )}
      <RunMap
        view={view}
        pending={pending}
        locked={locked}
        outcomeLabel={outcomeLabel}
        selectedId={selectedId}
        onPickOutput={pickOutput}
        onPickTarget={pickTarget}
        onAdd={addToRun}
        onRemoveNode={removeNode}
        onRemoveLink={removeLink}
        onAcceptSuggestion={acceptSuggestion}
        onSelect={(id) => setSelectedId((current) => (current === id ? null : id))}
        onCancel={() => setPending(null)}
      />
      <RunMapLegend />
      {selectedId && view.nodes.find((node) => node.id === selectedId) && (
        <RunMapDetails node={view.nodes.find((node) => node.id === selectedId) as RunMapNodeView} />
      )}
      {graph && graph.links.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-gray-700" data-testid="thread-graph-links">
          {graph.links.map((link, index) => {
            const edit = editFor(graph.edits, link.from.node, link.from.output);
            return (
              <li key={index}>
                {link.from.node} → {link.to.node}
                {'setting' in link.to ? ` (setting ${link.to.setting})` : ''}:{' '}
                {view.links[index]?.label}
                {edit && (
                  <span
                    className="ml-2 rounded bg-amber-50 px-1.5 py-0.5 text-amber-900"
                    data-testid={`thread-graph-edit-${link.from.node}-${link.from.output}`}
                  >
                    reads <code>{edit.dataset_id}</code>
                    {edit.recorded_by ? `, recorded by ${edit.recorded_by}` : ''}
                    {ageText(edit.recorded_at) ? ` ${ageText(edit.recorded_at)}` : ''}
                    <button
                      type="button"
                      className="ml-2 underline disabled:opacity-50"
                      disabled={locked}
                      onClick={() =>
                        void saveGraph({
                          edits: (graph.edits ?? []).filter((e) => e !== edit),
                        })
                      }
                      data-testid={`thread-graph-edit-remove-${link.from.node}-${link.from.output}`}
                    >
                      Remove
                    </button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ul className="mt-2 space-y-1 text-xs text-gray-700" data-testid="thread-graph-reuse">
        {(graph?.nodes ?? []).map((node) => {
          const planNode = lastPlan?.nodes.find((n) => n.key === node.key);
          const secret = (planNode?.reuse?.reasons ?? []).includes('secret');
          return (
            <li key={node.key} className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <span>Reuse for {names[node.model_id] ?? node.key}</span>
                <select
                  className="h-7 rounded border border-gray-300 bg-white px-1"
                  value={node.reuse_policy ?? ''}
                  disabled={locked}
                  data-testid={`thread-graph-reuse-${node.key}`}
                  onChange={(event) => {
                    const policy = event.target.value as '' | ThreadGraphReusePolicy;
                    void saveGraph({
                      nodes: (graph?.nodes ?? []).map((n) =>
                        n.key === node.key ? withReusePolicy(n, policy) : n,
                      ),
                    });
                  }}
                >
                  <option value="">{reuseDefaultText(planNode?.reuse)}</option>
                  <option value="if_identical">Reuse if identical</option>
                  <option value="always_rerun">Always rerun</option>
                </select>
              </label>
              {secret && node.reuse_policy === 'if_identical' && (
                <span
                  className="text-amber-800"
                  data-testid={`thread-graph-reuse-note-${node.key}`}
                >
                  {REUSE_CHOICE_NOTE}
                </span>
              )}
              {secret && node.reuse_policy !== 'if_identical' && (
                <span className="text-gray-600" data-testid={`thread-graph-reuse-note-${node.key}`}>
                  This node calls an external service with your secret, so it reruns unless you
                  choose to reuse an identical earlier result.
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {problem && (
        <div
          role="alert"
          className="mt-2 rounded border border-amber-200 bg-amber-50 px-2 py-2 text-xs text-amber-900"
          data-testid="thread-graph-problem"
        >
          <div className="font-medium">{problem.title}</div>
          {problem.lines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </div>
      )}
      {runId && api && (
        <div className="mt-2">
          <ThreadGraphRunPanel
            ensembleManagerApi={api}
            threadId={threadId}
            runId={runId}
            names={names}
            outputLabels={outputLabels}
            canEdit={canRun}
            username={username}
            onGraphChanged={refetch}
          />
        </div>
      )}
      <FlowSettingsDialog
        gate={gate}
        title={`${currentName}: settings chosen by the flow's author`}
        onConfirm={() => answer(true)}
        onCancel={() => answer(false)}
      />
    </section>
  );
}
