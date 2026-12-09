/**
 * ThreadGraphRunPanel — a thread-graph run, drawn as the Run map the user built.
 *
 * A graph run is one run of several models. This asks the Ensemble Manager for the run's
 * nodes and draws them with the Run map's boxes and links, each with its state; choosing a box
 * shows that model's steps, its error and the edits it offers. The files a run made are listed
 * under Results, not here. It keeps asking every few seconds until the run ends.
 */
import { useEffect, useMemo, useState } from 'react';

import { RunMapMonitor, type RunMapNodeRun } from '@/components/modeling/RunMap';

import { StatusBadge } from '@/components/ui/status-badge';
import { useThreadGraph } from '@/hooks/useThreadGraph';
import type { UploadedDataset } from '@/lib/ckan-upload';
import {
  getThreadGraphRun,
  isGraphEditStep,
  isUnifiedRunTerminal,
  putThreadGraph,
  type ThreadGraph,
  type ThreadGraphEdit,
  type ThreadGraphOutputEdit,
  type ThreadGraphRun,
  type ThreadGraphRunNode,
} from '@/lib/ensemble-manager';
import { graphRunMapView, type RunMapModel } from '@/lib/run-map';
import {
  graphCodeMessage,
  outputDeclaredId,
  outputLabel,
  outputLocation,
  reusedAgeText,
  reusedReasonText,
} from '@/lib/thread-graph';
import { EditedOutputNote } from './EditedInputNote';
import { flowStepState } from './FlowRunPanel';
import { UploadFiles } from './wizard/UploadFiles';

const POLL_MS = 5000;

const STATUS_CLASS = {
  waiting: 'bg-gray-100 text-gray-700',
  running: 'bg-blue-100 text-blue-800',
  completed: 'bg-green-100 text-green-800',
  failed: 'bg-red-100 text-red-800',
  cancelled: 'bg-red-100 text-red-800',
  skipped: 'bg-gray-100 text-gray-500',
  reused: 'bg-teal-100 text-teal-800',
} as const;

const STATUS_WORD: Record<string, string> = {
  waiting: 'Pending',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
  reused: 'Reused',
};

function stepsDone(node: ThreadGraphRunNode): { done: number; total: number } {
  // The edit step is not one of the flow's own steps.
  const steps = (node.steps ?? []).filter((step) => !isGraphEditStep(step));
  return {
    done: steps.filter((step) => flowStepState(step.status) === 'completed').length,
    total: steps.length,
  };
}

/** How a node is doing, for its box on the map. */
function nodeRunOf(node: ThreadGraphRunNode): RunMapNodeRun {
  const state = node.status === 'reused' ? 'reused' : flowStepState(node.status);
  const { done, total } = stepsDone(node);
  const detail =
    node.kind === 'model'
      ? node.job?.health === 'stalled'
        ? 'job stalled'
        : undefined
      : total > 0
        ? state === 'running'
          ? `Step ${Math.min(done + 1, total)} of ${total}`
          : `${done} of ${total} steps`
        : undefined;
  return {
    state,
    word: state === 'waiting' ? 'Waiting' : (STATUS_WORD[state] ?? state),
    ...(detail ? { detail } : {}),
    ...(node.kind !== 'model' && total > 0 ? { progress: { done, total } } : {}),
  };
}

/** A model node's Tapis job as one line while it runs: short uuid, verified, health. */
function ModelJob({ node }: { node: ThreadGraphRunNode }) {
  const job = node.job;
  if (!job || (!job.uuid && job.verified === undefined && !job.health)) return null;
  const stalled = job.health === 'stalled';
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-2 text-gray-600"
      data-testid={`graph-run-job-${node.key}`}
    >
      {job.uuid && (
        <span>
          Job <code>{job.uuid.slice(0, 8)}</code>
        </span>
      )}
      {job.verified !== undefined && <span>{job.verified ? 'verified' : 'not yet verified'}</span>}
      {job.health && (
        <span className={stalled ? 'rounded bg-amber-100 px-1.5 py-0.5 text-amber-800' : undefined}>
          {job.health}
        </span>
      )}
    </div>
  );
}

export interface ThreadGraphRunPanelProps {
  ensembleManagerApi: string;
  threadId: string;
  runId: string;
  /** Model names by configuration id, for the node rows. */
  names?: Record<string, string>;
  /**
   * Offer "Edit this output and continue" on outputs a link reads. The panel loads the
   * thread's graph itself, to bind the edit into it; the server checks write access.
   */
  canEdit?: boolean;
  /** The signed-in user, for the upload. Without one no edit is offered. */
  username?: string;
  /** Called after an edit was saved into the graph, so a view of the graph can reload. */
  onGraphChanged?: () => void;
  /** Where the graph can be run; when given, the "Bound" message offers a button to it. */
  onShowGraph?: () => void;
  /** The models on the Run map now, to say when this run used an earlier map. */
  currentModelIds?: string[];
  /**
   * The thread's models as map rows. Given, the run is drawn as the Run map with one box per
   * model and the chosen box's details in a side panel; without them, each model is one card.
   */
  models?: RunMapModel[];
  /** The thread's desired outcome and its label, drawn as on the Run map. */
  outcome?: string | null;
  outcomeLabel?: string | null;
}

/** The run as a whole: still going, or how it ended. */
function runStateOf(status: string | undefined, ended: boolean) {
  if (!ended) return { tone: 'running' as const, word: 'In progress' };
  const state = flowStepState(status);
  if (state === 'completed') return { tone: 'success' as const, word: 'Completed' };
  if (state === 'cancelled') return { tone: 'error' as const, word: 'Cancelled' };
  return { tone: 'error' as const, word: 'Failed' };
}

/** The edit a new upload makes, replacing any earlier edit of the same output. */
function graphWithEdit(graph: ThreadGraph, edit: ThreadGraphEdit): ThreadGraph['edits'] {
  return [
    ...(graph.edits ?? []).filter((e) => !(e.node === edit.node && e.output === edit.output)),
    edit,
  ];
}

interface Problem {
  title: string;
  lines: string[];
}

function problemOf(error: unknown): Problem {
  return (
    graphCodeMessage(error) ?? {
      title: 'The edit could not be saved',
      lines: [error instanceof Error ? error.message : String(error)],
    }
  );
}

export function ThreadGraphRunPanel({
  ensembleManagerApi,
  threadId,
  runId,
  names = {},
  canEdit = false,
  username = '',
  onGraphChanged,
  onShowGraph,
  currentModelIds,
  models,
  outcome = null,
  outcomeLabel = null,
}: ThreadGraphRunPanelProps) {
  // Read for the links the map draws, and for binding an edit.
  const { graph, refetch } = useThreadGraph(threadId);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [bound, setBound] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [result, setResult] = useState<{ runId: string; run: ThreadGraphRun } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = result?.runId === runId ? result.run : null;
  const ended = run ? isUnifiedRunTerminal(run.run) : false;
  const overall = run ? runStateOf(run.run.status, ended) : null;
  const rowById = useMemo(() => new Map((models ?? []).map((row) => [row.id, row])), [models]);
  const runNodes = run?.nodes;
  const view = useMemo(
    () =>
      models && runNodes && runNodes.length > 0
        ? graphRunMapView({ nodes: runNodes, graph, models, outcome })
        : null,
    [models, runNodes, graph, outcome],
  );
  const nodeRuns = useMemo(
    () => Object.fromEntries((runNodes ?? []).map((node) => [node.key, nodeRunOf(node)])),
    [runNodes],
  );
  // The chosen box, else the one most worth a look: a failed model, a running one, the first.
  const selected =
    (runNodes ?? []).find((node) => node.key === selectedKey) ??
    (runNodes ?? []).find((node) => flowStepState(node.status) === 'failed') ??
    (runNodes ?? []).find((node) => flowStepState(node.status) === 'running') ??
    runNodes?.[0];

  useEffect(() => {
    if (!ensembleManagerApi || !runId || ended) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = () => {
      getThreadGraphRun(ensembleManagerApi, threadId, runId)
        .then((response) => {
          if (cancelled) return;
          setResult({ runId, run: response });
          setError(null);
          if (!isUnifiedRunTerminal(response.run)) timer = window.setTimeout(poll, POLL_MS);
        })
        .catch((e: unknown) => {
          if (cancelled) return;
          setError(e instanceof Error ? e.message : String(e));
          timer = window.setTimeout(poll, POLL_MS);
        });
    };
    poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [ensembleManagerApi, threadId, runId, ended]);

  /** Bind an uploaded copy in place of one output; the next graph run reads it. */
  async function bind(
    nodeKey: string,
    index: number,
    outputId: string,
    label: string,
    dataset: UploadedDataset,
  ) {
    const resource = dataset.resources[0];
    if (!resource) return;
    if (!graph) {
      setProblem({
        title: 'The graph is not loaded',
        lines: ['The graph has not loaded yet; try again in a moment.'],
      });
      return;
    }
    setProblem(null);
    setBound(null);
    setSaving(true);
    const edit: ThreadGraphEdit = {
      node: nodeKey,
      output: index,
      output_id: outputId,
      url: resource.url,
      dataset_id: dataset.datasetId,
      resource_id: resource.id,
      from_run_id: runId,
    };
    try {
      await putThreadGraph(ensembleManagerApi, threadId, {
        nodes: graph.nodes,
        links: graph.links,
        edits: graphWithEdit(graph, edit),
        ...(graph.updated_at ? { base_updated_at: graph.updated_at } : {}),
      });
      setBound(label);
      refetch();
      onGraphChanged?.();
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setSaving(false);
    }
  }

  const nameOf = (node: ThreadGraphRunNode) => names[node.model_id] ?? node.model_id;
  /** What the user sees for output `index` of a node: its declared label, else `output N`. */
  const labelOf = (node: ThreadGraphRunNode, output: unknown, index: number) => {
    const position =
      output &&
      typeof output === 'object' &&
      typeof (output as { output?: unknown }).output === 'number'
        ? (output as { output: number }).output
        : index;
    return rowById.get(node.model_id)?.outputLabels[position] ?? outputLabel(output, index);
  };

  function renderNode(node: ThreadGraphRunNode) {
    const reused = node.status === 'reused';
    const state = reused ? 'reused' : flowStepState(node.status);
    const age = reusedAgeText(node.reused_from);
    const reason = reusedReasonText(node.reused_from);
    const editSteps = (node.steps ?? []).filter(isGraphEditStep);
    const steps = (node.steps ?? []).filter((step) => !isGraphEditStep(step));
    const finished = node.status === 'completed' || reused;
    const readIndexes = new Set(
      (graph?.links ?? [])
        .filter((link) => link.from.node === node.key)
        .map((link) => link.from.output),
    );
    const { done, total } = stepsDone(node);
    const isModel = node.kind === 'model';
    // Only the outputs there is something to do or know about here: one edited, or one a link
    // reads that the user may replace. The files themselves are listed under Results.
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    const shownOutputs = outputs
      .map((output, index) => {
        const edited = (output as { edited?: ThreadGraphOutputEdit } | null)?.edited;
        const declared = outputDeclaredId(output);
        const editable =
          canEdit &&
          Boolean(username) &&
          !isModel &&
          finished &&
          Boolean(outputLocation(output)) &&
          Boolean(declared) &&
          readIndexes.has(index);
        return { index, label: labelOf(node, output, index), edited, declared, editable };
      })
      .filter((item) => item.edited || item.editable);
    return (
      <div
        key={node.key}
        className="rounded border border-gray-200 bg-white p-2"
        data-testid={`graph-run-node-${node.key}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-gray-900">
            {nameOf(node)}
            {isModel && (
              <span
                className="ml-2 rounded bg-sky-100 px-1.5 py-0.5 font-normal text-sky-800"
                data-testid={`graph-run-model-${node.key}`}
              >
                Model
              </span>
            )}
          </span>
          <span className="flex items-center gap-2">
            {!isModel && (
              <span className="text-gray-600" data-testid={`graph-run-steps-${node.key}`}>
                {done}/{total} steps
              </span>
            )}
            <span
              className={`rounded px-2 py-0.5 ${STATUS_CLASS[state]}`}
              data-testid={`graph-run-status-${node.key}`}
            >
              {STATUS_WORD[state]}
            </span>
          </span>
        </div>
        {node.error_message && (
          <div
            role="alert"
            className="mt-1 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-destructive"
            data-testid={`graph-run-error-${node.key}`}
          >
            {node.error_message}
          </div>
        )}
        {isModel && state === 'running' && <ModelJob node={node} />}
        {reused && (
          <div className="mt-1 text-gray-600" data-testid={`graph-run-reused-${node.key}`}>
            {node.reused_from?.run_id
              ? `from run ${node.reused_from.run_id}`
              : 'from an earlier run'}
            {age ? `, ${age}` : ''}
            {reason && <div data-testid={`graph-run-reused-reason-${node.key}`}>{reason}</div>}
          </div>
        )}
        {!isModel && steps.length > 0 && (
          <ol className="mt-2 space-y-1" data-testid={`graph-run-step-list-${node.key}`}>
            {steps.map((step, index) => {
              const stepState = flowStepState(step.status);
              return (
                <li key={String(step.step)} className="flex flex-wrap items-baseline gap-2">
                  <span className="text-muted-foreground">{index + 1}.</span>
                  <span className="text-gray-900">{step.name ?? `Step ${String(step.step)}`}</span>
                  <span className={`rounded px-1.5 py-0.5 ${STATUS_CLASS[stepState]}`}>
                    {STATUS_WORD[stepState]}
                  </span>
                  {stepState === 'failed' && step.message && (
                    <span className="basis-full text-destructive">{step.message}</span>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        {editSteps.map((step) => (
          <div
            key={String(step.step)}
            className={
              flowStepState(step.status) === 'failed'
                ? 'mt-1 rounded border border-red-200 bg-red-50 px-2 py-1 text-red-800'
                : 'mt-1 text-gray-600'
            }
            data-testid={`graph-run-edit-step-${node.key}-${String(step.step).slice(5)}`}
          >
            {step.message || `Edit step ${String(step.step).slice(5)}: ${step.status ?? ''}`}
          </div>
        ))}
        {shownOutputs.length > 0 && (
          <ul
            className="mt-2 space-y-1 text-gray-700"
            data-testid={`graph-run-outputs-${node.key}`}
          >
            {shownOutputs.map(({ index, label, edited, declared, editable }) => (
              <li key={index}>
                <span className="font-medium">{label}</span>
                {edited && (
                  <EditedOutputNote
                    edited={edited}
                    runner={run?.run.started_by}
                    testId={`graph-run-edited-${node.key}-${index}`}
                  />
                )}
                {editable && (
                  <div data-testid={`graph-run-edit-${node.key}-${index}`}>
                    <UploadFiles
                      flowName="Edited graph output"
                      inputName={label}
                      variables={[]}
                      variableOptional
                      forcePrivate
                      multiple={false}
                      username={username}
                      buttonLabel="Edit this output and continue"
                      hint={`One file: your edited copy of ${label}.`}
                      datasetNotes={`The user's edited copy of ${label} (node ${node.key}), from graph run ${runId}, uploaded through DYNAMO to continue a graph.`}
                      disabled={saving}
                      onUploaded={(dataset) =>
                        void bind(node.key, index, declared as string, label, dataset)
                      }
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2 text-xs" data-testid="thread-graph-run">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-gray-900">
          Graph run <code>{runId}</code>
        </div>
        {overall && (
          <StatusBadge tone={overall.tone} data-testid="graph-run-overall-status">
            {overall.word}
          </StatusBadge>
        )}
      </div>
      {run &&
        currentModelIds &&
        (() => {
          const inRun = new Set((run.nodes ?? []).map((node) => node.model_id));
          const notInRun = currentModelIds.filter((id) => !inRun.has(id));
          if (notInRun.length === 0) return null;
          const onMap = new Set(currentModelIds);
          const shared = [...inRun].filter((id) => onMap.has(id)).length;
          return (
            <p className="text-sm text-muted-foreground" data-testid="graph-run-earlier-map">
              This run used an earlier Run map: {shared} of the {currentModelIds.length} models on
              it now. Not in this run: {notInRun.map((id) => names[id] ?? id).join(', ')}.
            </p>
          );
        })()}
      {error && (
        <div className="rounded border border-amber-200 bg-amber-50 px-2 py-2 text-amber-800">
          Could not read the graph run: {error}
        </div>
      )}
      {!run && !error && <div className="text-gray-500">Loading graph run…</div>}
      {bound && (
        <div
          role="status"
          className="rounded border border-green-200 bg-green-50 px-2 py-2 text-green-900"
          data-testid="graph-run-bound"
        >
          Bound: the next run of this graph reads your copy of {bound}. Run graph to continue.
          {onShowGraph && (
            <button type="button" className="ml-2 underline" onClick={onShowGraph}>
              Go to the graph
            </button>
          )}
        </div>
      )}
      {problem && (
        <div
          role="alert"
          className="rounded border border-amber-200 bg-amber-50 px-2 py-2 text-amber-900"
          data-testid="graph-run-problem"
        >
          <div className="font-medium">{problem.title}</div>
          {problem.lines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </div>
      )}
      {run && view && (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_300px]">
          <div className="min-w-0">
            <RunMapMonitor
              view={view}
              runs={nodeRuns}
              selectedId={selected?.key ?? null}
              onSelect={setSelectedKey}
              outcomeLabel={outcomeLabel}
            />
            <p className="mt-2 text-muted-foreground">
              Choose a box to see its steps. What the run made is listed under Results below.
            </p>
          </div>
          {selected && (
            <aside aria-label="Selected model details" data-testid="graph-run-side-panel">
              {renderNode(selected)}
            </aside>
          )}
        </div>
      )}
      {run && !view && <ul className="space-y-2">{(run.nodes ?? []).map(renderNode)}</ul>}
    </div>
  );
}
