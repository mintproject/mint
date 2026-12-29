/**
 * Pure helpers for a thread's model graph: node-prefixed setting names, and finding a
 * graph run among a thread's remembered runs.
 */
import type { FlowRunGate } from '@/pages/modeling/thread/FlowSettingsDialog';
import {
  EnsembleManagerError,
  type ThreadGraph,
  type ThreadGraphEdit,
  type ThreadGraphPlanNode,
  type ThreadGraphReusedFrom,
} from './ensemble-manager';
import { serverTimeMs } from '@/lib/datetime';

/** Where a linked input's data comes from: the source node's model and its output index. */
export interface LinkedInputSource {
  modelId: string;
  output: number;
}

/** Model id -> input id -> source, for every input a saved graph link feeds. */
export type LinkedInputs = Record<string, Record<string, LinkedInputSource>>;

/**
 * The inputs another model's output feeds in the saved graph. They take no dataset:
 * the run reads the source's output, and the server refuses data plus a link on one input.
 * Links into settings are left out; they never had a dataset.
 */
export function linkedInputs(graph: ThreadGraph | null): LinkedInputs {
  const out: LinkedInputs = {};
  if (!graph) return out;
  const modelOf = new Map(graph.nodes.map((node) => [node.key, node.model_id]));
  for (const link of graph.links) {
    if (!('input' in link.to)) continue;
    const target = modelOf.get(link.to.node);
    const source = modelOf.get(link.from.node);
    if (!target || !source) continue;
    (out[target] ??= {})[link.to.input] = { modelId: source, output: link.from.output };
  }
  return out;
}

/** The input is fed by a link in the saved graph. */
export function isLinkedInput(linked: LinkedInputs, modelId: string, inputId: string): boolean {
  return linked[modelId]?.[inputId] !== undefined;
}

/** `n1__top_n` as `top_n`: the graph prefixes each node's setting names. */
export function stripNodePrefix(name: string, key: string): string {
  const prefix = `n${key}__`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** A node's settings with the node prefix taken off every setting name. */
export function unprefixedSettings(
  node: ThreadGraphPlanNode,
): NonNullable<FlowRunGate['settings']> {
  const defaults = Object.fromEntries(
    Object.entries(node.settings?.defaults ?? {}).map(([name, value]) => [
      stripNodePrefix(name, node.key),
      value,
    ]),
  );
  const links = (node.settings?.links ?? []).map((link) => {
    if (
      link &&
      typeof link === 'object' &&
      typeof (link as { setting?: unknown }).setting === 'string'
    ) {
      const setting = (link as { setting: string }).setting;
      return { ...link, setting: stripNodePrefix(setting, node.key) };
    }
    return link;
  });
  return { defaults, links };
}

/** The model id a graph run's record carries, and the key its snapshot is kept under. */
export const GRAPH_RUN_KEY = 'graph';

/** The graph run among a thread's remembered runs, if there is one. */
export function findGraphRun(
  runs: Record<string, { run_id?: string; [key: string]: unknown }> | undefined,
): { run_id?: string } | undefined {
  return (
    Object.values(runs ?? {}).find((run) => run.model_id === GRAPH_RUN_KEY) ?? runs?.[GRAPH_RUN_KEY]
  );
}

/** `3 h ago` style age of an ISO time, or an empty string when it is missing or unreadable. */
export function ageText(time: string | undefined, now: number = Date.now()): string {
  const then = serverTimeMs(time);
  if (Number.isNaN(then)) return '';
  return ageSecondsText(Math.max(0, Math.round((now - then) / 1000)));
}

/** The same wording for an age given in seconds. */
export function ageSecondsText(seconds: number): string {
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** One output as a short line: a string as is, an object by its label and location. */
export function graphOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>;
    const name = [o.label, o.name, o.key].find((v) => typeof v === 'string' && v) as
      | string
      | undefined;
    const where = [o.uri, o.url, o.location, o.path].find((v) => typeof v === 'string' && v) as
      | string
      | undefined;
    if (name && where) return `${name}: ${where}`;
    if (name ?? where) return (name ?? where) as string;
    // A run's entry for an output not made yet: its position, and no location (never "[object Object]").
    const label = typeof o.output === 'number' ? `Output ${o.output + 1}` : 'Output';
    const value = typeof o.value === 'string' && o.value ? o.value : undefined;
    return `${label}: ${value ?? 'not produced yet'}`;
  }
  return output === null || output === undefined ? '' : String(output);
}

/** The location an output entry carries, if any. */
export function outputLocation(output: unknown): string | undefined {
  if (!output || typeof output !== 'object') return undefined;
  const o = output as Record<string, unknown>;
  return [o.uri, o.url, o.location, o.path].find((v) => typeof v === 'string' && v) as
    | string
    | undefined;
}

/** What the user sees for an output: its label, name, or `output N`. */
export function outputLabel(output: unknown, index: number): string {
  if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>;
    const name = [o.label, o.name, o.key].find((v) => typeof v === 'string' && v) as
      | string
      | undefined;
    if (name) return name;
  }
  return `output ${index + 1}`;
}

/** The id the node's flow declares for an output entry (an entry may carry it as `id`). */
export function outputDeclaredId(output: unknown): string | undefined {
  if (!output || typeof output !== 'object') return undefined;
  const o = output as Record<string, unknown>;
  return [o.output_id, o.id, o.name].find((v) => typeof v === 'string' && v) as string | undefined;
}

/** The edit, if any, that stands in for a node's output. */
export function editFor(
  edits: ThreadGraphEdit[] | undefined,
  node: string,
  output: number,
): ThreadGraphEdit | undefined {
  return (edits ?? []).find((edit) => edit.node === node && edit.output === output);
}

const REASON_WORDS: Record<string, string> = {
  secret: 'it uses a saved credential',
  nondeterministic: 'its result can differ between runs',
};

/** The default reuse choice as words, with the reasons the server gave. */
export function reuseDefaultText(
  reuse: { default?: string; reasons?: string[] } | undefined,
): string {
  if (!reuse?.default) return 'Default';
  const reasons = (reuse.reasons ?? []).map((reason) => REASON_WORDS[reason] ?? reason);
  const choice = reuse.default === 'always_rerun' ? 'always rerun' : 'reuse if identical';
  return reasons.length > 0 ? `Default (${choice}: ${reasons.join(', ')})` : `Default (${choice})`;
}

/** The sentence for a node reused because the user chose "reuse if identical" despite a secret. */
export const REUSE_POLICY_NOTE =
  'Reused by your policy: this node calls an external service with your secret, so its result is not guaranteed reproducible; the earlier result with the same inputs is taken as the accepted one.';

/** Why a node was reused, in words; empty when the server gave no reason. */
export function reusedReasonText(from: ThreadGraphReusedFrom | undefined): string {
  if (from?.reason === 'policy') return REUSE_POLICY_NOTE;
  if (from?.reason === 'identical') return 'Same inputs, settings and code.';
  return '';
}

/** The age of a reused result, from the server's seconds or else the earlier run's time. */
export function reusedAgeText(from: ThreadGraphReusedFrom | undefined): string {
  if (typeof from?.age_seconds === 'number') return ageSecondsText(from.age_seconds);
  return ageText(from?.completed_at);
}

interface GraphMessage {
  title: string;
  line: string;
}

/** What each code the graph routes added in Phase 2 says to the user. */
const GRAPH_CODE_MESSAGES: Record<string, GraphMessage> = {
  GRAPH_STALE: {
    title: 'The graph changed',
    line: 'The graph changed; reload to see the latest, then try again.',
  },
  GRAPH_EDIT_CHANGED: {
    title: 'The edited file changed',
    line: 'The edited file changed or is gone since the graph was planned. Plan again to run it.',
  },
  GRAPH_EDIT_INVALID: { title: 'The edit is not valid', line: 'The edit could not be saved.' },
  GRAPH_EDIT_REFUSED: {
    title: 'The edited copy was refused',
    line: 'The edited copy was refused.',
  },
  GRAPH_EDIT_OUTPUT_MOVED: {
    title: 'The output moved',
    line: 'That output is no longer at the same place in its flow. Run the graph again, then edit the new result.',
  },
  GRAPH_EDIT_UNKNOWN_OUTPUT: {
    title: 'Unknown output',
    line: 'The flow declares no such output, so it cannot be edited.',
  },
  GRAPH_EDIT_UNREAD: {
    title: 'Nothing reads this output',
    line: 'No node reads this output. To review an output inside a flow, split the flow at that step.',
  },
  GRAPH_EDIT_DUPLICATE: {
    title: 'Two edits for one output',
    line: 'An output can have only one edit.',
  },
  GRAPH_TOO_MANY_EDITS: {
    title: 'Too many edits',
    line: 'A graph can hold at most 8 edits. Remove one first.',
  },
  GRAPH_EDIT_UNSUPPORTED: {
    title: 'This output cannot be edited',
    line: 'Only JSON, CSV and text outputs, or outputs the flow marks as editable, can be edited.',
  },
  GRAPH_EDIT_UNREADABLE: {
    title: 'The edited file cannot be read',
    line: 'The edited file could not be read. Check that it still exists and that you can read it.',
  },
  GRAPH_NODE_PAUSES: {
    title: 'This flow pauses',
    line: 'A flow that pauses for review cannot be a node of a graph.',
  },
  GRAPH_INPUT_TWO_SOURCES: {
    title: 'An input has two sources',
    line: 'An input or setting takes one link. Remove the existing link first.',
  },
  GRAPH_LINK_INVALID: { title: 'The link is not valid', line: 'The link could not be saved.' },
  GRAPH_LINK_SETTING_UNKNOWN: {
    title: 'Unknown setting',
    line: 'The flow has no such setting, so a link cannot feed it.',
  },
  GRAPH_LINK_SETTING_NOT_LINKABLE: {
    title: 'This setting cannot take a link',
    line: 'Only a text setting the flow marks as linkable can be fed by another node.',
  },
  GRAPH_REUSE_POLICY_INVALID: {
    title: 'Unknown reuse choice',
    line: 'The reuse choice must be reuse if identical, or always rerun.',
  },
  COMPOSITE_WORKFLOW_UNAVAILABLE: {
    title: 'The graph cannot run here',
    line: 'The service that runs graphs is not available right now. Try again later.',
  },
  INVALID_MAX_MINUTES: {
    title: 'Maximum run time is not valid',
    line: 'Enter a whole number of minutes, at least 1.',
  },
  INVALID_QUEUE: { title: 'Queue is not valid', line: 'That queue is not one this model can use.' },
  GRAPH_MODEL_UNKNOWN: {
    title: 'Unknown model',
    line: 'A model in this graph is not known to the catalog.',
  },
  GRAPH_MODEL_OUTPUT_UNKNOWN: {
    title: 'Unknown model output',
    line: 'The model does not declare the output a link reads.',
  },
};

/** The message for a graph error code added in Phase 2, or null for any other error. */
export function graphCodeMessage(error: unknown): { title: string; lines: string[] } | null {
  if (!(error instanceof EnsembleManagerError) || !error.code) return null;
  const known = GRAPH_CODE_MESSAGES[error.code];
  if (!known) return null;
  const refused = error.code === 'GRAPH_EDIT_REFUSED' && error.message ? [error.message] : [];
  return { title: known.title, lines: [known.line, ...refused] };
}
