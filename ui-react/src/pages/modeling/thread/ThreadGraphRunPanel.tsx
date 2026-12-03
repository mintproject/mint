/**
 * ThreadGraphRunPanel — one row per model of a thread-graph run.
 *
 * A graph run is one run of several models. This asks the Ensemble Manager for
 * the run's nodes and shows each one's status, how many of its steps are done,
 * and what it produced. It keeps asking every few seconds until the run ends.
 */
import { useEffect, useState } from 'react';

import {
  getThreadGraphRun,
  isUnifiedRunTerminal,
  type ThreadGraphRun,
  type ThreadGraphRunNode,
} from '@/lib/ensemble-manager';
import { ageText, graphOutputText } from '@/lib/thread-graph';
import { flowStepState } from './FlowRunPanel';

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
  const steps = node.steps ?? [];
  return {
    done: steps.filter((step) => flowStepState(step.status) === 'completed').length,
    total: steps.length,
  };
}

/** A node's outputs as lines; a model node keys them by declared output id. */
function outputLines(node: ThreadGraphRunNode, labels: Record<string, string>): string[] {
  const outputs = node.outputs;
  if (!outputs) return [];
  if (Array.isArray(outputs)) return outputs.map(graphOutputText);
  return Object.entries(outputs).map(([id, value]) => {
    const where =
      value && typeof value === 'object'
        ? graphOutputText({
            uri: (value as { location?: unknown }).location ?? (value as { uri?: unknown }).uri,
          })
        : graphOutputText(value);
    return `${labels[id] ?? id}: ${where}`;
  });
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
  /** Declared output labels by output id, for a model node's outputs. */
  outputLabels?: Record<string, string>;
}

export function ThreadGraphRunPanel({
  ensembleManagerApi,
  threadId,
  runId,
  names = {},
  outputLabels = {},
}: ThreadGraphRunPanelProps) {
  const [result, setResult] = useState<{ runId: string; run: ThreadGraphRun } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = result?.runId === runId ? result.run : null;
  const ended = run ? isUnifiedRunTerminal(run.run) : false;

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

  return (
    <div className="space-y-2 text-xs" data-testid="thread-graph-run">
      <div className="font-semibold text-gray-900">
        Graph run <code>{runId}</code>
      </div>
      {error && (
        <div className="rounded border border-amber-200 bg-amber-50 px-2 py-2 text-amber-800">
          Could not read the graph run: {error}
        </div>
      )}
      {!run && !error && <div className="text-gray-500">Loading graph run…</div>}
      {run && (
        <ul className="space-y-2">
          {run.nodes.map((node) => {
            const reused = node.status === 'reused';
            const state = reused ? 'reused' : flowStepState(node.status);
            const age = ageText(node.reused_from?.completed_at);
            const { done, total } = stepsDone(node);
            const outputs = outputLines(node, outputLabels);
            const isModel = node.kind === 'model';
            return (
              <li
                key={node.key}
                className="rounded border border-gray-200 bg-white p-2"
                data-testid={`graph-run-node-${node.key}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-gray-900">
                    {names[node.model_id] ?? node.model_id}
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
                {isModel && state === 'running' && <ModelJob node={node} />}
                {reused && (
                  <div className="mt-1 text-gray-600" data-testid={`graph-run-reused-${node.key}`}>
                    {node.reused_from?.run_id
                      ? `from run ${node.reused_from.run_id}`
                      : 'from an earlier run'}
                    {age ? `, ${age}` : ''}
                  </div>
                )}
                {outputs.length > 0 && (
                  <ul
                    className="mt-1 space-y-0.5 text-gray-700"
                    data-testid={`graph-run-outputs-${node.key}`}
                  >
                    {outputs.map((line, index) => (
                      <li key={index} className="break-all">
                        {line}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
