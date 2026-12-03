/**
 * ThreadGraphSection — the thread's model graph, read-only, with a "Run graph" action.
 *
 * Links are made through the Ensemble Manager API, not here. This draws the
 * snapshot (one node per model, one labelled edge per link) in the same canvas
 * as the Model map, and runs it: plan the whole graph, ask the user to accept
 * each node's author settings one node at a time, then submit. Renders nothing
 * when the thread has no graph.
 */
import { useMemo, useState } from 'react';

import { FlowBadge } from '@/components/common/FlowBadge';
import { WorkflowCanvas } from '@/components/modeling/WorkflowCanvas';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useThreadGraph } from '@/hooks/useThreadGraph';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import {
  EnsembleManagerError,
  planThreadGraph,
  putThreadGraph,
  submitThreadGraph,
  threadGraphLinkTarget,
  type ThreadGraph,
  type ThreadGraphEdit,
  type ThreadGraphNode,
  type ThreadGraphReusePolicy,
  type ThreadGraphPlan,
  type ThreadGraphPlanNode,
  type UnifiedRunSnapshot,
} from '@/lib/ensemble-manager';
import { FLOW_LAYOUT_OPTIONS, flowCanvasHeight, layoutFlowGraph } from '@/lib/flow-graph-layout';
import {
  ageText,
  editFor,
  graphCodeMessage,
  reuseDefaultText,
  unprefixedSettings,
} from '@/lib/thread-graph';
import { cn } from '@/lib/utils';
import { FlowSettingsDialog, type FlowRunGate } from '../FlowSettingsDialog';
import { ThreadGraphRunPanel } from '../ThreadGraphRunPanel';

/** What the section needs to know about a thread model. */
export interface GraphModelRow {
  id: string;
  name: string;
  isFlow: boolean;
  /** One label per declared output, in declaration order. */
  outputLabels: string[];
}

interface GraphViewNode {
  id: string;
  name: string;
  isFlow: boolean;
  /** A plain model: only a link source, no acceptance dialog. */
  isModel: boolean;
  missing: boolean;
}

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

function GraphNodeCard({ node }: { node: GraphViewNode }) {
  return (
    <div
      className={cn(
        'h-[104px] w-full min-w-0 overflow-hidden rounded border px-3 py-2 text-left text-xs',
        node.missing ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white',
      )}
      data-testid={`thread-graph-node-${node.id}`}
    >
      <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
        {node.missing ? 'Missing model' : 'Model'}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1 break-words font-medium text-gray-900">
        {node.name}
        {node.isFlow && !node.isModel && <FlowBadge />}
        {node.isModel && (
          <span
            className="rounded bg-sky-100 px-1.5 py-0.5 text-xs font-normal text-sky-800"
            data-testid={`thread-graph-model-badge-${node.id}`}
          >
            Model
          </span>
        )}
      </div>
      {node.missing && (
        <div className="mt-1 text-[11px] text-amber-800">This model is not part of the thread.</div>
      )}
    </div>
  );
}

function linkLabels(graph: ThreadGraph, rows: Map<string, GraphModelRow>): string[] {
  const byKey = new Map(graph.nodes.map((node) => [node.key, node]));
  return graph.links.map((link) => {
    const source = byKey.get(link.from.node);
    const label = source ? rows.get(source.model_id)?.outputLabels[link.from.output] : undefined;
    return label || `output ${link.from.output + 1} → ${threadGraphLinkTarget(link)}`;
  });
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

/** The graph body as a PUT sends it, from the snapshot with its edits and nodes changed. */
function graphBody(
  graph: ThreadGraph,
  change: { nodes?: ThreadGraph['nodes']; edits?: ThreadGraphEdit[] },
) {
  return {
    nodes: change.nodes ?? graph.nodes,
    links: graph.links,
    edits: change.edits ?? graph.edits ?? [],
    ...(graph.updated_at ? { base_updated_at: graph.updated_at } : {}),
  };
}

export function ThreadGraphSection({
  threadId,
  rows,
  canRun = true,
  username = '',
  hasGraphRun = false,
  onRunStarted,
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
}) {
  const { graph, refetch } = useThreadGraph(threadId);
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
  const canRunAgain = hasGraphRun || offerRunAgain;

  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const names = useMemo(() => Object.fromEntries(rows.map((row) => [row.id, row.name])), [rows]);

  const view = useMemo(() => {
    if (!graph) return null;
    const nodes: GraphViewNode[] = graph.nodes.map((node) => {
      const row = rowById.get(node.model_id);
      return {
        id: node.key,
        name: row?.name ?? node.model_id,
        isFlow: row?.isFlow ?? false,
        isModel: node.kind === 'model',
        missing: !row,
      };
    });
    const labels = linkLabels(graph, rowById);
    const layout = layoutFlowGraph(
      nodes,
      graph.links.map((link, index) => ({
        from: link.from.node,
        to: link.to.node,
        label: labels[index],
      })),
    );
    return { nodes, labels, layout };
  }, [graph, rowById]);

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

  if (!graph || !view) return null;
  const missing = view.nodes.filter((node) => node.missing);

  const modelKeys = graph.nodes.filter((node) => node.kind === 'model').map((node) => node.key);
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

  /** Save a changed snapshot (a reuse choice, or an edit taken off); then reload it. */
  async function saveGraph(
    base: ThreadGraph,
    change: { nodes?: ThreadGraph['nodes']; edits?: ThreadGraphEdit[] },
  ) {
    setProblem(null);
    setSaving(true);
    try {
      await putThreadGraph(api, threadId, graphBody(base, change));
      refetch();
    } catch (error) {
      setProblem(
        graphCodeMessage(error) ?? {
          title: 'The graph could not be saved',
          lines: [error instanceof Error ? error.message : String(error)],
        },
      );
    } finally {
      setSaving(false);
    }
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
          <h3 className="text-sm font-semibold text-gray-900">Thread graph</h3>
          <p className="text-xs text-gray-600">
            These models feed each other and run together as one run. Links are set through the API.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => void runGraph()}
          disabled={busy || !canRun || missing.length > 0 || acceptance !== null}
          data-testid="run-graph"
        >
          {busy ? 'Working…' : 'Run graph'}
        </Button>
      </div>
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
                    aria-label={`${label} for ${rowById.get(graph.nodes.find((n) => n.key === key)?.model_id ?? '')?.name ?? key}`}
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
      <div className="rounded border border-gray-200 bg-white p-2">
        <WorkflowCanvas
          positions={view.layout.positions}
          edges={view.layout.edges}
          renderNode={(node) => <GraphNodeCard node={node} />}
          height={flowCanvasHeight(view.layout.positions)}
          layoutOptions={FLOW_LAYOUT_OPTIONS}
          markerId="thread-graph-arrow"
          testId="thread-graph-canvas"
        />
      </div>
      {graph.links.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-gray-700" data-testid="thread-graph-links">
          {graph.links.map((link, index) => {
            const edit = editFor(graph.edits, link.from.node, link.from.output);
            return (
              <li key={index}>
                {link.from.node} → {link.to.node}
                {'setting' in link.to ? ` (setting ${link.to.setting})` : ''}: {view.labels[index]}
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
                      disabled={!canRun || saving || busy}
                      onClick={() =>
                        void saveGraph(graph, {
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
        {graph.nodes.map((node) => {
          const planNode = lastPlan?.nodes.find((n) => n.key === node.key);
          const secret = (planNode?.reuse?.reasons ?? []).includes('secret');
          return (
            <li key={node.key} className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <span>Reuse for {names[node.model_id] ?? node.key}</span>
                <select
                  className="h-7 rounded border border-gray-300 bg-white px-1"
                  value={node.reuse_policy ?? ''}
                  disabled={!canRun || saving || busy || acceptance !== null}
                  data-testid={`thread-graph-reuse-${node.key}`}
                  onChange={(event) => {
                    const policy = event.target.value as '' | ThreadGraphReusePolicy;
                    void saveGraph(graph, {
                      nodes: graph.nodes.map((n) =>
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
