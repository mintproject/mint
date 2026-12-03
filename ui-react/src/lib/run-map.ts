/**
 * Pure logic behind the Run map: what a thread's models offer as ports, which links
 * may be made, and the bodies that save a changed graph.
 *
 * The map draws every model on the thread. A model is "in the run" when the saved graph
 * has a node for it; only links and nodes in the saved graph run. Everything here takes
 * the last saved snapshot and returns a new body to PUT, or a reason the change is
 * refused. The server stays the backstop; these rules prevent the refusals it is known to
 * make (one plain model, no link into a plain model, one link per input, one output of a
 * plain model, an edit nothing reads).
 */
import {
  threadGraphLinkTarget,
  type ThreadGraph,
  ThreadGraphEdit,
  ThreadGraphLink,
  ThreadGraphNode,
} from '@/lib/ensemble-manager';
import type { FlowSetting, FlowSettings } from '@/lib/flow-settings';
import { settingTitle } from '@/lib/flow-settings';
import { findAdapterPath, contractUri, type AdapterTransform } from '@/lib/model-map';

/** What the map needs to know about a thread model. `ModelRow` of the Models step fits. */
export interface RunMapModel {
  id: string;
  name: string;
  isFlow: boolean;
  /** A step of the flow pauses for review, which a graph does not allow. */
  pauses?: boolean;
  description?: string | null;
  /** One label per declared output, in declaration order. */
  outputLabels: string[];
  /** The standard-variable ids of each declared output, in declaration order. */
  outputVarIds?: string[][];
  outputContracts?: { id: string; label?: string | null; format?: string | null }[];
  /** `id` is the input's catalog id: what a link's `to.input` takes. */
  needs?: { id?: string; name: string; varIds: string[]; varLabels: string[]; optional: boolean }[];
}

export interface InputPort {
  /** The input's catalog id. */
  id: string;
  label: string;
  varIds: string[];
}

export interface SettingPort {
  name: string;
  label: string;
}

export interface OutputPort {
  index: number;
  label: string;
  varIds: string[];
}

/** A node key is a letter then letters or digits, 16 at most. */
export const NODE_KEY_PATTERN = /^[a-z][a-z0-9]{0,15}$/;

/** `n` plus the first counter no node uses and no earlier removal of this session used. */
export function nextNodeKey(used: Iterable<string>, retired: Iterable<string> = []): string {
  const taken = new Set([...used, ...retired]);
  let counter = 1;
  while (taken.has(`n${counter}`)) counter += 1;
  return `n${counter}`;
}

// ---- Ports -----------------------------------------------------------------------------

/** A flow has a port per input; a plain model cannot take a link, so it has none. */
export function inputPorts(model: RunMapModel): InputPort[] {
  if (!model.isFlow) return [];
  return (model.needs ?? []).flatMap((need) =>
    need.id ? [{ id: need.id, label: need.varLabels[0] ?? need.name, varIds: need.varIds }] : [],
  );
}

export function outputPorts(model: RunMapModel): OutputPort[] {
  return model.outputLabels.map((label, index) => ({
    index,
    label,
    varIds: model.outputVarIds?.[index] ?? [],
  }));
}

/**
 * A setting a link may feed: reported as a string, not fixed, not hidden, and not filled in by
 * the thread. The adapter still decides; it refuses with `GRAPH_LINK_SETTING_NOT_LINKABLE`.
 */
export function isLinkableSetting(setting: FlowSetting, threadBound: readonly string[]): boolean {
  return (
    setting.type === 'string' &&
    !setting.fixed &&
    setting.visibility !== 'hidden' &&
    !threadBound.includes(setting.name)
  );
}

export function settingPorts(settings: FlowSettings | undefined): SettingPort[] {
  if (!settings) return [];
  return settings.settings
    .filter((setting) => isLinkableSetting(setting, settings.thread_bound))
    .map((setting) => ({ name: setting.name, label: settingTitle(setting.name, setting) }));
}

// ---- Rules -----------------------------------------------------------------------------

export const PAUSES_REASON = 'pauses for review; not allowed in a graph';
export const ONE_PLAIN_MODEL_REASON = 'a graph takes one plain model';
export const SECOND_LINK_REASON = 'remove the existing link first';
export const ONE_OUTPUT_REASON = 'a plain model feeds the graph from one output';
export const LAST_NODE_REASON =
  'a graph needs at least one model; add another before removing this one';

const isPlain = (model: RunMapModel) => !model.isFlow;

/** The node of the saved graph for a model, if it is in the run. */
function nodeFor(graph: ThreadGraph | null, modelId: string): ThreadGraphNode | undefined {
  return graph?.nodes.find((node) => node.model_id === modelId);
}

export function inRun(graph: ThreadGraph | null, modelId: string): boolean {
  return nodeFor(graph, modelId) !== undefined;
}

/** Why the model cannot join the run, or null when it can (or already has). */
export function addRefusal(
  graph: ThreadGraph | null,
  model: RunMapModel,
  models: readonly RunMapModel[],
): string | null {
  if (inRun(graph, model.id)) return null;
  if (model.isFlow && model.pauses) return PAUSES_REASON;
  if (isPlain(model)) {
    const another = (graph?.nodes ?? []).some((node) => {
      const other = models.find((m) => m.id === node.model_id);
      return node.model_id !== model.id && (node.kind === 'model' || (other && isPlain(other)));
    });
    if (another) return ONE_PLAIN_MODEL_REASON;
  }
  return null;
}

/** One end of a link, by the model it belongs to. */
export type LinkSource = { modelId: string; output: number };
export type LinkTarget = { modelId: string; input: string } | { modelId: string; setting: string };

function targetKey(target: LinkTarget): string {
  return 'setting' in target ? `setting:${target.setting}` : `input:${target.input}`;
}

/** Whether `to` can reach `from` along the saved links, so a new link from `from` to `to` loops. */
function wouldLoop(graph: ThreadGraph | null, fromModel: string, toModel: string): boolean {
  if (fromModel === toModel) return true;
  const keyOf = (modelId: string) => nodeFor(graph, modelId)?.key;
  const start = keyOf(toModel);
  const goal = keyOf(fromModel);
  if (!graph || !start || !goal) return false;
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const key = stack.pop() as string;
    if (key === goal) return true;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const link of graph.links) if (link.from.node === key) stack.push(link.to.node);
  }
  return false;
}

/** Why the link cannot be made, or null when it can. */
export function linkRefusal(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  from: LinkSource,
  to: LinkTarget,
): string | null {
  const source = models.find((model) => model.id === from.modelId);
  const target = models.find((model) => model.id === to.modelId);
  if (!source || !target) return 'that model is not on this thread';
  if (from.modelId === to.modelId) return 'a model cannot feed itself';
  if (!target.isFlow) return 'a plain model cannot take a link';
  const sourceStopped = addRefusal(graph, source, models);
  if (sourceStopped) return `${source.name}: ${sourceStopped}`;
  const targetStopped = addRefusal(graph, target, models);
  if (targetStopped) return `${target.name}: ${targetStopped}`;
  const targetNode = nodeFor(graph, to.modelId);
  if (
    targetNode &&
    (graph?.links ?? []).some(
      (link) =>
        link.to.node === targetNode.key &&
        targetKey({ modelId: to.modelId, ...link.to } as LinkTarget) === targetKey(to),
    )
  ) {
    return SECOND_LINK_REASON;
  }
  const sourceNode = nodeFor(graph, from.modelId);
  if (sourceNode && isPlain(source)) {
    const other = (graph?.links ?? []).some(
      (link) => link.from.node === sourceNode.key && link.from.output !== from.output,
    );
    if (other) return ONE_OUTPUT_REASON;
  }
  if (wouldLoop(graph, from.modelId, to.modelId)) return 'that link would make a loop';
  return null;
}

// ---- Suggestions -----------------------------------------------------------------------

export interface Suggestion {
  from: LinkSource;
  to: { modelId: string; input: string };
  /** The standard variable both ends share. */
  uri: string;
  label: string;
}

/**
 * A suggestion where an output and another flow's input share a standard-variable URI (never a
 * format-only match, never a setting). None into a node that could not join, a plain model, or an
 * input that already has a link.
 */
export function suggestions(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
): Suggestion[] {
  const found: Suggestion[] = [];
  for (const source of models) {
    for (const out of outputPorts(source)) {
      const outUris = out.varIds
        .map((id) => contractUri({ standard_variable_uri: id }))
        .filter(Boolean);
      if (outUris.length === 0) continue;
      for (const target of models) {
        if (target.id === source.id || !target.isFlow) continue;
        for (const input of inputPorts(target)) {
          const shared = input.varIds
            .map((id) => contractUri({ standard_variable_uri: id }))
            .find((uri) => outUris.includes(uri));
          if (!shared) continue;
          const from = { modelId: source.id, output: out.index };
          const to = { modelId: target.id, input: input.id };
          if (linkRefusal(graph, models, from, to) !== null) continue;
          found.push({ from, to, uri: shared, label: out.label });
        }
      }
    }
  }
  return found;
}

// ---- Outcome and hints ------------------------------------------------------------------

export interface OutcomeReach {
  modelId: string;
  output: number;
  inRun: boolean;
}

/** The outputs whose standard variable is the thread's desired outcome. */
export function outcomeReach(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  outcome: string | null | undefined,
): OutcomeReach[] {
  const wanted = outcome ? contractUri({ standard_variable_uri: outcome }) : '';
  if (!wanted) return [];
  return models.flatMap((model) =>
    outputPorts(model)
      .filter((port) =>
        port.varIds.some((id) => contractUri({ standard_variable_uri: id }) === wanted),
      )
      .map((port) => ({ modelId: model.id, output: port.index, inRun: inRun(graph, model.id) })),
  );
}

/** A note for a model outside the run that an adapter conversion could carry to the outcome. */
export function adapterHint(
  model: RunMapModel,
  transforms: AdapterTransform[],
  outcome: string | null | undefined,
): string | null {
  if (!outcome || !model.outputContracts) return null;
  const path = findAdapterPath({ outputContracts: model.outputContracts }, transforms, outcome);
  if (path.length === 0) return null;
  const names = path.map((step) => step.name ?? step.id ?? 'a conversion');
  return `not part of this run: can reach the outcome through ${names.join(', then ')}`;
}

// ---- Summary ---------------------------------------------------------------------------

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** "This run: N models, M links." and, when some models are left out, how many. */
export function summaryText(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
): { run: string; notInRun: string | null } {
  const nodes = graph?.nodes.length ?? 0;
  const links = graph?.links.length ?? 0;
  const left = models.filter((model) => !inRun(graph, model.id)).length;
  return {
    run: `This run: ${nodes} ${plural(nodes, 'model', 'models')}, ${links} ${plural(links, 'link', 'links')}.`,
    notInRun:
      left > 0
        ? `${left} selected ${plural(left, 'model is', 'models are')} not in this run.`
        : null,
  };
}

// ---- Saving ----------------------------------------------------------------------------

/** The body a PUT takes. `base_updated_at` is the snapshot's own time. */
export interface GraphBody {
  nodes: ThreadGraphNode[];
  links: ThreadGraphLink[];
  edits: ThreadGraphEdit[];
  base_updated_at?: string;
}

/** The graph body as a PUT sends it, from the snapshot with some parts changed. */
export function graphBody(
  graph: ThreadGraph | null,
  change: { nodes?: ThreadGraphNode[]; links?: ThreadGraphLink[]; edits?: ThreadGraphEdit[] } = {},
): GraphBody {
  return {
    nodes: change.nodes ?? graph?.nodes ?? [],
    links: change.links ?? graph?.links ?? [],
    edits: change.edits ?? graph?.edits ?? [],
    ...(graph?.updated_at ? { base_updated_at: graph.updated_at } : {}),
  };
}

/** The edits some link still reads (the adapter refuses an edit nothing reads). */
function readEdits(links: ThreadGraphLink[], edits: ThreadGraphEdit[]): ThreadGraphEdit[] {
  return edits.filter((edit) =>
    links.some((link) => link.from.node === edit.node && link.from.output === edit.output),
  );
}

function newNode(model: RunMapModel, key: string): ThreadGraphNode {
  return { key, model_id: model.id, kind: model.isFlow ? 'flow' : 'model' };
}

export type Change = { body: GraphBody } | { refusal: string };

/** Add a model to the run on its own. */
export function addNodeBody(
  graph: ThreadGraph | null,
  model: RunMapModel,
  models: readonly RunMapModel[],
  retired: ReadonlySet<string> = new Set(),
): Change {
  if (inRun(graph, model.id)) return { body: graphBody(graph) };
  const refusal = addRefusal(graph, model, models);
  if (refusal) return { refusal };
  const used = (graph?.nodes ?? []).map((node) => node.key);
  const key = nextNodeKey(used, retired);
  return { body: graphBody(graph, { nodes: [...(graph?.nodes ?? []), newNode(model, key)] }) };
}

/** Add a link; an endpoint that is not in the run joins it in the same save. */
export function addLinkBody(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  from: LinkSource,
  to: LinkTarget,
  retired: ReadonlySet<string> = new Set(),
): Change {
  const refusal = linkRefusal(graph, models, from, to);
  if (refusal) return { refusal };
  const nodes = [...(graph?.nodes ?? [])];
  const keyFor = (modelId: string): string => {
    const found = nodes.find((node) => node.model_id === modelId);
    if (found) return found.key;
    const model = models.find((m) => m.id === modelId) as RunMapModel;
    const key = nextNodeKey(
      nodes.map((node) => node.key),
      retired,
    );
    nodes.push(newNode(model, key));
    return key;
  };
  const fromKey = keyFor(from.modelId);
  const toKey = keyFor(to.modelId);
  const link: ThreadGraphLink = {
    from: { node: fromKey, output: from.output },
    to: 'setting' in to ? { node: toKey, setting: to.setting } : { node: toKey, input: to.input },
  };
  return { body: graphBody(graph, { nodes, links: [...(graph?.links ?? []), link] }) };
}

/** Remove a link (never its nodes), and an edit on its source output when no other link reads it. */
export function removeLinkBody(graph: ThreadGraph, index: number): GraphBody {
  const links = graph.links.filter((_, at) => at !== index);
  return graphBody(graph, { links, edits: readEdits(links, graph.edits ?? []) });
}

/** Remove a node with its links and the edits on its outputs; the last node stays. */
export function removeNodeBody(graph: ThreadGraph, key: string): Change {
  if (graph.nodes.length <= 1) return { refusal: LAST_NODE_REASON };
  const links = graph.links.filter((link) => link.from.node !== key && link.to.node !== key);
  const edits = readEdits(
    links,
    (graph.edits ?? []).filter((edit) => edit.node !== key),
  );
  return {
    body: graphBody(graph, { nodes: graph.nodes.filter((node) => node.key !== key), links, edits }),
  };
}

// ---- The drawn map ---------------------------------------------------------------------

export const RUN_MAP_NODE_WIDTH = 300;
export const RUN_MAP_HEAD_HEIGHT = 96;
export const RUN_MAP_ROW_HEIGHT = 40;
const FOOT_LINE_HEIGHT = 30;
const COLUMN_GAP = 120;
const ROW_GAP = 24;
export const OUTCOME_NODE_ID = 'outcome';

export const inputHandleId = (id: string) => `in:${id}`;
export const settingHandleId = (name: string) => `set:${name}`;
export const outputHandleId = (index: number) => `out:${index}`;

export interface RunMapNodeView {
  /** The node's key when it is in the run, else `m:` and the model id. */
  id: string;
  key: string | null;
  modelId: string;
  name: string;
  isFlow: boolean;
  /** The graph names a model that has left the thread. */
  missing: boolean;
  inRun: boolean;
  model: RunMapModel | null;
  inputs: Array<InputPort & { linked: boolean }>;
  settings: Array<SettingPort & { linked: boolean }>;
  outputs: OutputPort[];
  /** "runs on its own", "not in this run" and the like. */
  status: string | null;
  addReason: string | null;
  removeReason: string | null;
  hint: string | null;
  x: number;
  y: number;
  height: number;
}

export interface RunMapLinkView {
  index: number;
  fromId: string;
  output: number;
  toId: string;
  /** The handle the link ends at on the target. */
  targetHandle: string;
  label: string;
  edit: ThreadGraphEdit | undefined;
}

export interface RunMapSuggestionView {
  id: string;
  suggestion: Suggestion;
  fromId: string;
  toId: string;
  targetHandle: string;
}

export interface RunMapOutcomeEdge {
  id: string;
  fromId: string;
  output: number;
  inRun: boolean;
}

export interface RunMapView {
  nodes: RunMapNodeView[];
  links: RunMapLinkView[];
  suggestions: RunMapSuggestionView[];
  outcomeEdges: RunMapOutcomeEdge[];
  /** Where the Outcome marker sits; null when the thread has no desired outcome. */
  outcome: { x: number; y: number; reached: boolean } | null;
  height: number;
}

export function buildRunMapView(args: {
  graph: ThreadGraph | null;
  models: readonly RunMapModel[];
  settingPortsByModel?: Record<string, SettingPort[]>;
  transforms?: AdapterTransform[];
  outcome?: string | null;
}): RunMapView {
  const { graph, models, transforms = [], outcome = null } = args;
  const settingPortsByModel = args.settingPortsByModel ?? {};
  const links = graph?.links ?? [];
  const idOf = (modelId: string) => nodeFor(graph, modelId)?.key ?? `m:${modelId}`;
  const lastNode = (graph?.nodes.length ?? 0) <= 1;

  const entries: Array<Omit<RunMapNodeView, 'x' | 'y' | 'height'>> = [];
  for (const model of models) {
    const node = nodeFor(graph, model.id);
    const key = node?.key ?? null;
    const touched = (port: string) =>
      key !== null && links.some((link) => link.to.node === key && targetPort(link) === port);
    const hasLinks =
      key !== null && links.some((link) => link.from.node === key || link.to.node === key);
    const stopped = addRefusal(graph, model, models);
    entries.push({
      id: idOf(model.id),
      key,
      modelId: model.id,
      name: model.name,
      isFlow: model.isFlow,
      missing: false,
      inRun: node !== undefined,
      model,
      inputs: inputPorts(model).map((port) => ({
        ...port,
        linked: touched(inputHandleId(port.id)),
      })),
      settings: (model.isFlow ? (settingPortsByModel[model.id] ?? []) : []).map((port) => ({
        ...port,
        linked: touched(settingHandleId(port.name)),
      })),
      outputs: outputPorts(model),
      status: node ? (hasLinks ? null : 'runs on its own') : 'not in this run',
      addReason: node ? null : stopped,
      removeReason: node && lastNode ? LAST_NODE_REASON : null,
      hint: node ? null : adapterHint(model, transforms, outcome),
    });
  }
  for (const node of graph?.nodes ?? []) {
    if (models.some((model) => model.id === node.model_id)) continue;
    entries.push({
      id: node.key,
      key: node.key,
      modelId: node.model_id,
      name: node.model_id,
      isFlow: node.kind !== 'model',
      missing: true,
      inRun: true,
      model: null,
      inputs: [],
      settings: [],
      outputs: [],
      status: 'This model is not part of the thread.',
      addReason: null,
      removeReason: lastNode ? LAST_NODE_REASON : null,
      hint: null,
    });
  }

  // Columns: how long the longest chain of saved links into the node is.
  const column = new Map<string, number>();
  const depth = (id: string, trail: Set<string>): number => {
    const known = column.get(id);
    if (known !== undefined) return known;
    if (trail.has(id)) return 0;
    trail.add(id);
    const feeders = links.filter((link) => link.to.node === id).map((link) => link.from.node);
    const value = feeders.length === 0 ? 0 : Math.max(...feeders.map((f) => depth(f, trail))) + 1;
    trail.delete(id);
    column.set(id, value);
    return value;
  };
  const used = new Map<number, number>();
  const nodes: RunMapNodeView[] = entries.map((entry) => {
    const col = depth(entry.id, new Set());
    const rows = Math.max(entry.inputs.length + entry.settings.length, entry.outputs.length);
    const foot = [
      entry.addReason,
      entry.removeReason,
      entry.hint,
      entry.missing ? entry.status : null,
    ].filter(Boolean).length;
    const height = RUN_MAP_HEAD_HEIGHT + 16 + rows * RUN_MAP_ROW_HEIGHT + foot * FOOT_LINE_HEIGHT;
    const top = used.get(col) ?? 24;
    used.set(col, top + height + ROW_GAP);
    return { ...entry, x: 24 + col * (RUN_MAP_NODE_WIDTH + COLUMN_GAP), y: top, height };
  });

  const labelFor = (fromId: string, output: number, target: string) => {
    const node = nodes.find((n) => n.id === fromId);
    return node?.outputs[output]?.label || `output ${output + 1} → ${target}`;
  };
  const linkViews = links.map((link, index): RunMapLinkView => {
    const handle =
      'setting' in link.to ? settingHandleId(link.to.setting) : inputHandleId(link.to.input);
    return {
      index,
      fromId: link.from.node,
      output: link.from.output,
      toId: link.to.node,
      targetHandle: handle,
      label: labelFor(link.from.node, link.from.output, threadGraphLinkTarget(link)),
      edit: (graph?.edits ?? []).find(
        (edit) => edit.node === link.from.node && edit.output === link.from.output,
      ),
    };
  });

  const suggestionViews = suggestions(graph, models).map((suggestion): RunMapSuggestionView => {
    const fromId = idOf(suggestion.from.modelId);
    const toId = idOf(suggestion.to.modelId);
    return {
      id: `${fromId}:${suggestion.from.output}>${toId}:${suggestion.to.input}`,
      suggestion,
      fromId,
      toId,
      targetHandle: inputHandleId(suggestion.to.input),
    };
  });

  const reach = outcomeReach(graph, models, outcome);
  const columns = Math.max(
    0,
    ...nodes.map((node) => (node.x - 24) / (RUN_MAP_NODE_WIDTH + COLUMN_GAP)),
  );
  const bottom = Math.max(0, ...nodes.map((node) => node.y + node.height));
  const outcomeY = Math.max(24, Math.min(bottom / 2, bottom) - 40);
  return {
    nodes,
    links: linkViews,
    suggestions: suggestionViews,
    outcomeEdges: reach.map((item) => ({
      id: `outcome-${idOf(item.modelId)}-${item.output}`,
      fromId: idOf(item.modelId),
      output: item.output,
      inRun: item.inRun,
    })),
    outcome: outcome
      ? {
          x: 24 + (columns + 1) * (RUN_MAP_NODE_WIDTH + COLUMN_GAP),
          y: outcomeY,
          reached: reach.some((item) => item.inRun),
        }
      : null,
    height: Math.max(240, bottom + 24),
  };
}

function targetPort(link: ThreadGraphLink): string {
  return 'setting' in link.to ? settingHandleId(link.to.setting) : inputHandleId(link.to.input);
}
