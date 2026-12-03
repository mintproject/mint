/**
 * Pure helpers for a thread's model graph: node-prefixed setting names, and finding a
 * graph run among a thread's remembered runs.
 */
import type { FlowRunGate } from '@/pages/modeling/thread/FlowSettingsDialog';
import type { ThreadGraphPlanNode } from './ensemble-manager';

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
  const then = time ? Date.parse(time) : NaN;
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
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
  }
  return String(output);
}
