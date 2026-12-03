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
import { useThreadGraph } from '@/hooks/useThreadGraph';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import {
  EnsembleManagerError,
  planThreadGraph,
  submitThreadGraph,
  type ThreadGraph,
  type ThreadGraphPlan,
  type ThreadGraphPlanNode,
  type UnifiedRunSnapshot,
} from '@/lib/ensemble-manager';
import { FLOW_LAYOUT_OPTIONS, flowCanvasHeight, layoutFlowGraph } from '@/lib/flow-graph-layout';
import { unprefixedSettings } from '@/lib/thread-graph';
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
  missing: boolean;
}

function hasSettings(node: ThreadGraphPlanNode): boolean {
  return (
    Object.keys(node.settings?.defaults ?? {}).length > 0 || (node.settings?.links ?? []).length > 0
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
        {node.isFlow && <FlowBadge />}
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
    return label || `output ${link.from.output + 1} → ${link.to.input}`;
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
      case 'GRAPH_SETTINGS_NOT_ACCEPTED':
        return {
          title: 'Settings were not accepted',
          lines: ["Accept each flow author's settings to run the graph."],
        };
      default:
    }
  }
  return {
    title: 'The graph could not be run',
    lines: [error instanceof Error ? error.message : String(error)],
  };
}

interface Acceptance {
  plan: ThreadGraphPlan;
  queue: ThreadGraphPlanNode[];
  accepted: string[];
}

export function ThreadGraphSection({
  threadId,
  rows,
  canRun = true,
  hasGraphRun = false,
  onRunStarted,
}: {
  threadId: string;
  rows: GraphModelRow[];
  canRun?: boolean;
  /** The thread already has a graph run among its remembered runs. */
  hasGraphRun?: boolean;
  /** Called with the new run so the Runs step can show it too. */
  onRunStarted?: (run: UnifiedRunSnapshot) => void;
}) {
  const { graph } = useThreadGraph(threadId);
  const api = getEnsembleManagerApiUrl();
  const [busy, setBusy] = useState(false);
  const [acceptance, setAcceptance] = useState<Acceptance | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  // Offered once there is an earlier run whose results could be reused.
  const [runAgain, setRunAgain] = useState(false);
  const [offerRunAgain, setOfferRunAgain] = useState(false);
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
    () => (current ? { settings: unprefixedSettings(current) } : null),
    [current],
  );

  if (!graph || !view) return null;
  const missing = view.nodes.filter((node) => node.missing);

  async function submit(plan: ThreadGraphPlan, accepted: string[]) {
    setBusy(true);
    try {
      const run = await submitThreadGraph(api, threadId, {
        plan_id: plan.plan_id,
        graph_digest: plan.graph_digest,
        accepted_nodes: accepted,
        ...(runAgain ? { force_fresh: plan.nodes.map((node) => node.key) } : {}),
      });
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

  async function runGraph() {
    setProblem(null);
    setRunId(null);
    setBusy(true);
    let plan: ThreadGraphPlan;
    try {
      plan = await planThreadGraph(api, threadId);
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
          {graph.links.map((link, index) => (
            <li key={index}>
              {link.from.node} → {link.to.node}: {view.labels[index]}
            </li>
          ))}
        </ul>
      )}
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
