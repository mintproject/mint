/**
 * ThreadGraphSection — the sub-task's Run map.
 *
 * Draws every model on the sub-task (see `RunMap`) and saves what the user changes through the
 * Ensemble Manager's graph route: one snapshot in state, replaced by each save's response, and one
 * save at a time. A save may leave gaps (inputs with neither a link nor a dataset yet); they are
 * listed under the map. Nothing runs from here: a run starts only on Review & run. Renders nothing
 * when the sub-task has no models and no graph.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  RunMap,
  RunMapDetails,
  RunMapLegend,
  type PendingOutput,
  type TargetPick,
} from '@/components/modeling/RunMap';
import { Alert } from '@/components/ui/alert';
import { useFlowSettings } from '@/hooks/useFlowSettings';
import { useThreadGraph } from '@/hooks/useThreadGraph';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import {
  EnsembleManagerError,
  putThreadGraph,
  type ThreadGraph,
  type ThreadGraphEdit,
  type ThreadGraphGap,
  type ThreadGraphNode,
  type ThreadGraphReusePolicy,
} from '@/lib/ensemble-manager';
import type { AdapterTransform } from '@/lib/model-map';
import {
  addLinkBody,
  addNodeBody,
  addRefusal,
  buildRunMapView,
  editBase,
  effectiveGraph,
  graphBody,
  removeLinkBody,
  removeMissingBody,
  removeModelBody,
  removeNodeBody,
  settingPorts,
  summaryText,
  type GraphBody,
  type RunMapModel,
  type RunMapNodeView,
  type RunMapLinkView,
  type RunMapSuggestionView,
} from '@/lib/run-map';
import { ageText, editFor, graphCodeMessage, reuseDefaultText } from '@/lib/thread-graph';
import { problemFor, type Problem } from './graphRun';

/** What the section needs to know about a thread model. */
export type GraphModelRow = RunMapModel;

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
        ? 'an input has no source. Link it from another model, or add a dataset in the Inputs step.'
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
  canEdit = true,
  transforms = [],
  outcome = null,
  outcomeLabel = null,
  catalog = {},
}: {
  threadId: string;
  rows: GraphModelRow[];
  /** The user may change the map. */
  canEdit?: boolean;
  /** Adapter conversions, shown as hints for a model outside the run. */
  transforms?: AdapterTransform[];
  /** The thread's desired outcome (a standard-variable id), and its label. */
  outcome?: string | null;
  outcomeLabel?: string | null;
  /** Catalog names (and retired flags) by model id, for a node whose model left the thread. */
  catalog?: Record<string, { name: string; retired?: boolean }>;
}) {
  const { graph: fetched, loaded, refetch } = useThreadGraph(threadId);
  const api = getEnsembleManagerApiUrl();
  const [problem, setProblem] = useState<Problem | null>(null);
  // What the last save could not check yet: inputs with neither a link nor a dataset.
  const [gaps, setGaps] = useState<ThreadGraphGap[]>([]);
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
  const graph = snapshot?.graph ?? null;

  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const names = useMemo(() => Object.fromEntries(rows.map((row) => [row.id, row.name])), [rows]);
  const flowIds = useMemo(() => rows.filter((row) => row.isFlow).map((row) => row.id), [rows]);
  const flowSettings = useFlowSettings(flowIds);
  const portsByModel = useMemo(
    () => Object.fromEntries(flowIds.map((id) => [id, settingPorts(flowSettings[id])])),
    [flowIds, flowSettings],
  );

  // What the map draws and counts: the saved nodes, or every model while nothing is saved. The
  // first edit saves `base` (the models a graph accepts) plus the edit in one PUT.
  const drawn = useMemo(() => effectiveGraph(graph, rows), [graph, rows]);
  const base = useMemo(() => editBase(graph, rows), [graph, rows]);
  const leftOut = useMemo(
    () => Object.fromEntries(base.leftOut.map((item) => [item.modelId, item.reason])),
    [base],
  );

  const picking = useMemo(() => {
    if (!pending) return null;
    const modelId =
      drawn.nodes.find((node) => node.key === pending.nodeId)?.model_id ??
      pending.nodeId.replace(/^m:/, '');
    return { modelId, output: pending.output };
  }, [drawn, pending]);

  const view = useMemo(
    () =>
      buildRunMapView({
        graph: drawn,
        models: rows,
        settingPortsByModel: portsByModel,
        transforms,
        outcome,
        picking,
        catalog,
        leftOut,
      }),
    [drawn, rows, portsByModel, transforms, outcome, picking, catalog, leftOut],
  );

  if (!api || snapshot === null || (rows.length === 0 && (graph?.nodes.length ?? 0) === 0)) {
    return null;
  }
  const missing = view.nodes.filter((node) => node.missing);
  const summary = summaryText(graph, rows);
  const unsaved = (graph?.nodes.length ?? 0) === 0;
  const locked = !canEdit || saving || !loaded;

  /** Save a changed body; the response becomes the snapshot. A refusal leaves the map as saved. */
  async function commit(next: GraphBody) {
    if (savingRef.current) return;
    savingRef.current = true;
    setProblem(null);
    setSaving(true);
    try {
      const saved = await putThreadGraph(api, threadId, next);
      setSnapshot({ graph: saved.graph });
      setGaps(saved.gaps ?? []);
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
        const failed = saveProblemFor(
          error,
          Object.fromEntries(
            next.nodes.map((node) => [node.key, names[node.model_id] ?? node.key]),
          ),
        );
        setProblem({
          ...failed,
          lines: [...failed.lines, 'Nothing was saved; the map is as it was.'],
        });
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
    const change = addNodeBody(base.graph, model, rows, retiredKeys.current);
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
    const stopped = model ? addRefusal(base.graph, model, rows) : null;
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
      base.graph,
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
      base.graph,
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
    if (!node.key) return;
    const change =
      node.missing && graph
        ? removeNodeBody(graph, node.key)
        : removeModelBody(graph, rows, node.modelId);
    if ('refusal' in change) {
      refuse('That model cannot be removed', change.refusal);
      return;
    }
    retiredKeys.current.add(node.key);
    setSelectedId((id) => (id === node.id ? null : id));
    void commit(change.body);
  }

  function removeMissing() {
    if (!graph) return;
    const change = removeMissingBody(graph, rows);
    if ('refusal' in change) {
      refuse('The missing models cannot be removed', change.refusal);
      return;
    }
    setSelectedId(null);
    void commit(change.body);
  }

  const gapLines = gaps.map((gap) => {
    const node = graph?.nodes.find((candidate) => candidate.key === gap.node);
    const row = node ? rowById.get(node.model_id) : undefined;
    const need = row?.needs?.find((item) => item.id === gap.input);
    return `${row?.name ?? gap.node}: ${need?.varLabels[0] ?? need?.name ?? gap.input}`;
  });

  return (
    <section className="mb-4 rounded-md border bg-muted/30 p-3" data-testid="thread-graph">
      <div className="mb-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Run map</h3>
          <p className="text-sm text-muted-foreground">
            Every model on this sub-task. What is drawn solid is what will run; link models by
            choosing an output, then an input. You start the run on Review &amp; run.
          </p>
          <p className="mt-1 text-sm font-medium text-foreground" data-testid="run-map-summary">
            {summary.run}
            {summary.notInRun && (
              <>
                {' '}
                <span className="font-normal">{summary.notInRun}</span>
              </>
            )}
            {summary.leftOut && (
              <>
                {' '}
                <span className="font-normal">{summary.leftOut}</span>
              </>
            )}
          </p>
        </div>
      </div>
      {unsaved && (
        <p className="mb-2 text-sm text-muted-foreground" data-testid="run-graph-reason">
          No graph is saved yet, so each model runs on its own. Link two models, or remove one, to
          save them as a graph.
        </p>
      )}
      {missing.length > 0 && (
        <Alert variant="warning" className="mb-2" data-testid="thread-graph-missing">
          {missing.length === 1 ? 'A model in this graph is' : 'Models in this graph are'} missing
          from the sub-task, so the run cannot start.
        </Alert>
      )}
      {gapLines.length > 0 && (
        <Alert
          variant="info"
          className="mb-2"
          title="Inputs still to fill"
          data-testid="thread-graph-gaps"
        >
          <p>These inputs have no link and no dataset yet. Add a dataset in the Inputs step.</p>
          <ul className="mt-1 list-disc pl-5">
            {gapLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Alert>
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
        onRemoveMissing={missing.length > 0 ? removeMissing : undefined}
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
      <ul className="mt-2 space-y-1 text-sm text-foreground" data-testid="thread-graph-reuse">
        {(graph?.nodes ?? []).map((node) => (
          <li key={node.key} className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2">
              <span>Reuse for {names[node.model_id] ?? node.key}</span>
              <select
                className="h-8 rounded-md border border-input bg-background px-1"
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
                <option value="">{reuseDefaultText(undefined)}</option>
                <option value="if_identical">Reuse if identical</option>
                <option value="always_rerun">Always rerun</option>
              </select>
            </label>
          </li>
        ))}
      </ul>
      {problem && (
        <Alert
          variant="warning"
          className="mt-2"
          title={problem.title}
          data-testid="thread-graph-problem"
        >
          {problem.lines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </Alert>
      )}
    </section>
  );
}
