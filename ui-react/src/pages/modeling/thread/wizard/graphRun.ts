/**
 * Running a thread's graph: what each refusal says, which nodes need acceptance, and the
 * run options a model node takes. Shared by the Run map (save refusals) and Review & run.
 */
import {
  EnsembleManagerError,
  type ThreadGraphPlan,
  type ThreadGraphPlanNode,
} from '@/lib/ensemble-manager';
import { flowErrorMessage, type FlowErrorAction, type NodeNames } from '@/lib/flow-errors';
import { graphCodeMessage } from '@/lib/thread-graph';

/** Whether the node has anything the runner must accept: settings, outside sends, others' edits. */
export function hasSettings(node: ThreadGraphPlanNode): boolean {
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

export interface Problem {
  title: string;
  lines: string[];
  runId?: string;
  /** The adapter found every model's result reusable. */
  nothingToRun?: boolean;
  /** Somewhere to go to put it right. */
  action?: FlowErrorAction;
}

export const RUN_AGAIN_LABEL = 'Run every model again, even if nothing changed';

/** A code is shown to a person only when it looks like one: never free text from a server. */
const SHOWABLE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

/**
 * What a refusal says. A flow refusal is worded by `flowErrorMessage`, a graph refusal by
 * the cases below; anything else is a plain line with the code, never the server's own text.
 * `nodeNames` (flow names by node key) lets a line name the flow a setting belongs to.
 */
export function problemFor(error: unknown, nodeNames: NodeNames = {}): Problem {
  const flow = flowErrorMessage(error, nodeNames);
  if (flow) {
    return {
      title: flow.title,
      lines: flow.lines,
      ...(flow.runId ? { runId: flow.runId } : {}),
      ...(flow.action ? { action: flow.action } : {}),
    };
  }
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
  const code =
    error instanceof EnsembleManagerError && error.code && SHOWABLE_CODE.test(error.code)
      ? error.code
      : null;
  return {
    title: 'The graph could not be run',
    lines: [
      code
        ? `Try again. If it fails again, pass the code ${code} to your project contact.`
        : 'Try again. If it fails again, tell your project contact.',
    ],
  };
}

/** The run options a model node offers, named `n<key>__<option>` in the plan. */
export const MODEL_OPTIONS = [
  { option: 'max_minutes', label: 'Maximum run time (minutes)', numeric: true },
  { option: 'queue', label: 'Queue', numeric: false },
] as const;

/** The options the user filled in, as the plan's parameter values. */
export function modelParameterValues(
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
export function declaredLabels(plan: ThreadGraphPlan): Record<string, string> {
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
