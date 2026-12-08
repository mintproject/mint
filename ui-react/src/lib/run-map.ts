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
import type { ThreadModel } from '@/graphql/generated/execution';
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
  /** Retired from the catalog but still on the thread. */
  retired?: boolean;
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
  /** The standard variable's label, else the input's name. */
  label: string;
  varIds: string[];
  /** Full text for a tooltip: the name and its standard variable. */
  title: string;
}

export interface SettingPort {
  name: string;
  label: string;
}

export interface OutputPort {
  index: number;
  /** The declared output label, else the standard-variable slug. */
  label: string;
  varIds: string[];
  /** Full text for a tooltip: the label and its standard variable. */
  title: string;
}

/** The last path segment of a standard-variable URI. */
function variableSlug(uri: string | undefined): string {
  return uri ? (uri.split(/[/#]/).filter(Boolean).pop() ?? uri) : '';
}

const withVariable = (label: string, varId: string | undefined) =>
  varId && varId !== label ? `${label}\n${varId}` : label;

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
    need.id
      ? [
          {
            id: need.id,
            label: need.varLabels[0] ?? need.name,
            varIds: need.varIds,
            title: withVariable(need.name, need.varIds[0]),
          },
        ]
      : [],
  );
}

export function outputPorts(model: RunMapModel): OutputPort[] {
  return model.outputLabels.map((declared, index) => {
    const contract = model.outputContracts?.[index];
    const varIds = model.outputVarIds?.[index] ?? [];
    const varId = varIds[0] ?? contract?.id;
    const label = contract?.label || declared || variableSlug(varId);
    return { index, label, varIds, title: withVariable(label, varId) };
  });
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

// ---- What runs -------------------------------------------------------------------------

/** The part of a model the selector reads. */
export type RunModelRef = Pick<RunMapModel, 'id' | 'isFlow'>;

function newNode(model: RunModelRef, key: string): ThreadGraphNode {
  return { key, model_id: model.id, kind: model.isFlow ? 'flow' : 'model' };
}

/**
 * The nodes that run: the saved graph's nodes when it has any, else one node per thread model
 * with no links (a thread without a saved graph runs each model on its own). Every reader of
 * "what runs" (the summary, the map, Review & run) takes its answer from here.
 */
export function effectiveNodes(
  graph: ThreadGraph | null,
  models: readonly RunModelRef[],
): ThreadGraphNode[] {
  if (graph && graph.nodes.length > 0) return graph.nodes;
  const nodes: ThreadGraphNode[] = [];
  for (const model of models) {
    nodes.push(newNode(model, nextNodeKey(nodes.map((node) => node.key))));
  }
  return nodes;
}

/** The saved graph with its nodes replaced by what runs, for drawing and counting. */
export function effectiveGraph(
  graph: ThreadGraph | null,
  models: readonly RunModelRef[],
): ThreadGraph {
  return {
    ...(graph ?? {}),
    nodes: effectiveNodes(graph, models),
    links: graph?.links ?? [],
    edits: graph?.edits ?? [],
  };
}

/** A model a graph keeps out, and why. */
export interface LeftOut {
  modelId: string;
  reason: string;
}

/**
 * The graph an edit starts from. A saved graph with nodes is its own base. Otherwise it is every
 * thread model, in thread order, that `addRefusal` lets in; the rest are returned as left out.
 */
export function editBase(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
): { graph: ThreadGraph; leftOut: LeftOut[] } {
  if (graph && graph.nodes.length > 0) return { graph, leftOut: [] };
  let base: ThreadGraph = { ...(graph ?? {}), nodes: [], links: [], edits: [] };
  const leftOut: LeftOut[] = [];
  // The keys are the ones the map shows, so a node keeps its key through the first save.
  const shown = effectiveNodes(null, models);
  models.forEach((model, index) => {
    const reason = addRefusal(base, model, models);
    if (reason) leftOut.push({ modelId: model.id, reason });
    else base = { ...base, nodes: [...base.nodes, shown[index] as ThreadGraphNode] };
  });
  return { graph: base, leftOut };
}

// ---- Summary ---------------------------------------------------------------------------

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/**
 * "This run: N models, M links." and, when some models are left out, how many. With no saved
 * graph it counts what Review & run sends. `leftOut` names the models editing the map will keep
 * out of a graph run (a pausing flow, a second plain model).
 */
export function summaryText(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
): { run: string; notInRun: string | null; leftOut: string | null } {
  const running = new Set(
    effectiveNodes(graph, models)
      .map((node) => node.model_id)
      .filter((id) => models.some((model) => model.id === id)),
  );
  const nodes = running.size;
  const links = graph?.links.length ?? 0;
  const left = models.filter((model) => !running.has(model.id)).length;
  const kept = editBase(graph, models).leftOut;
  const names = kept.map((item) => models.find((model) => model.id === item.modelId)?.name);
  return {
    run: `This run: ${nodes} ${plural(nodes, 'model', 'models')}, ${links} ${plural(links, 'link', 'links')}.`,
    notInRun:
      left > 0
        ? `${left} selected ${plural(left, 'model is', 'models are')} not in this run.`
        : null,
    leftOut:
      kept.length > 0
        ? `A graph run cannot take ${names.join(', ')}; editing the map leaves ${plural(kept.length, 'it', 'them')} out.`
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

/** The body after the models in `removed` leave the graph: their nodes, links and unread edits go. */
export function pruneBody(
  graph: ThreadGraph,
  removed: ReadonlySet<string>,
): { body: GraphBody; droppedNodes: ThreadGraphNode[]; droppedLinks: number } | null {
  const droppedNodes = graph.nodes.filter((node) => removed.has(node.model_id));
  if (droppedNodes.length === 0) return null;
  const gone = new Set(droppedNodes.map((node) => node.key));
  const links = graph.links.filter((link) => !gone.has(link.from.node) && !gone.has(link.to.node));
  const edits = readEdits(
    links,
    (graph.edits ?? []).filter((edit) => !gone.has(edit.node)),
  );
  return {
    body: graphBody(graph, {
      nodes: graph.nodes.filter((node) => !gone.has(node.key)),
      links,
      edits,
    }),
    droppedNodes,
    droppedLinks: graph.links.length - links.length,
  };
}

/**
 * Take every node whose model is not on the thread off the graph, in one body. A graph cannot
 * be empty: when every node is missing, the thread's own models become the nodes.
 */
export function removeMissingBody(graph: ThreadGraph, models: readonly RunMapModel[]): Change {
  const onThread = new Set(models.map((model) => model.id));
  const missing = new Set(
    graph.nodes.filter((node) => !onThread.has(node.model_id)).map((node) => node.model_id),
  );
  const pruned = pruneBody(graph, missing);
  if (!pruned) return { body: graphBody(graph) };
  if (pruned.body.nodes.length > 0) return { body: pruned.body };
  const base = editBase(null, models).graph;
  if (base.nodes.length === 0) return { refusal: LAST_NODE_REASON };
  return { body: graphBody(graph, { nodes: base.nodes, links: [], edits: [] }) };
}

/** Take a model off the run. With no saved graph, the body is the full set without it. */
export function removeModelBody(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  modelId: string,
): Change {
  const base = editBase(graph, models).graph;
  const node = nodeFor(base, modelId);
  if (node) return removeNodeBody(base, node.key);
  if (base.nodes.length === 0) return { refusal: LAST_NODE_REASON };
  return { body: graphBody(base) };
}

// ---- The drawn map ---------------------------------------------------------------------

export const RUN_MAP_NODE_WIDTH = 340;
// Kind line, a name clamped to two lines with its badge, and the status/control row.
export const RUN_MAP_HEAD_HEIGHT = 124;
export const RUN_MAP_ROW_HEIGHT = 40;
const FOOT_LINE_HEIGHT = 30;
/** Wide enough for an edge chip to sit between two columns without touching a card. */
export const RUN_MAP_COLUMN_GAP = 220;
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
  /** The configuration is retired from the catalog. */
  retired: boolean;
  inRun: boolean;
  model: RunMapModel | null;
  inputs: Array<InputPort & { linked: boolean }>;
  /** The setting ports drawn: linked ones, and every linkable one while an output is picked. */
  settings: Array<SettingPort & { linked: boolean }>;
  /** Linkable settings left off the card; the card says how many. */
  hiddenSettings: number;
  /** Their labels, so the card can name them (a link fills what the flow would default). */
  hiddenSettingLabels: string[];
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

/**
 * Each id's column: the longest path to it from a source. An id on a cycle goes to column 0, and
 * paths run through it from there. Edges to an unknown id are ignored.
 */
export function dataFlowColumns(
  ids: readonly string[],
  edges: ReadonlyArray<{ from: string; to: string }>,
): Map<string, number> {
  const known = new Set(ids);
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (!known.has(edge.from) || !known.has(edge.to) || edge.from === edge.to) continue;
    next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
  }
  const reaches = (start: string, goal: string): boolean => {
    const seen = new Set<string>();
    const stack = [...(next.get(start) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === goal) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(next.get(id) ?? []));
    }
    return false;
  };
  const cyclic = new Set(ids.filter((id) => reaches(id, id)));
  const feeders = new Map<string, string[]>();
  for (const [from, tos] of next) {
    for (const to of tos) feeders.set(to, [...(feeders.get(to) ?? []), from]);
  }
  const column = new Map<string, number>();
  const depth = (id: string): number => {
    const known = column.get(id);
    if (known !== undefined) return known;
    const value = cyclic.has(id)
      ? 0
      : Math.max(-1, ...(feeders.get(id) ?? []).map((from) => depth(from))) + 1;
    column.set(id, value);
    return value;
  };
  for (const id of ids) depth(id);
  return column;
}

export function buildRunMapView(args: {
  graph: ThreadGraph | null;
  models: readonly RunMapModel[];
  settingPortsByModel?: Record<string, SettingPort[]>;
  transforms?: AdapterTransform[];
  outcome?: string | null;
  /** The output the user has picked and is choosing a target for. */
  picking?: LinkSource | null;
  /** Catalog names (and retired flags) by model id, for a node whose model left the thread. */
  catalog?: Record<string, { name: string; retired?: boolean }>;
  /** Models a first edit will keep out of the graph, by model id, with the reason. */
  leftOut?: Record<string, string>;
}): RunMapView {
  const { graph, models, transforms = [], outcome = null, picking = null } = args;
  const catalog = args.catalog ?? {};
  const leftOut = args.leftOut ?? {};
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
    const settings = (model.isFlow ? (settingPortsByModel[model.id] ?? []) : []).map((port) => ({
      ...port,
      linked: touched(settingHandleId(port.name)),
    }));
    const shown = settings.filter(
      (port) =>
        port.linked ||
        (picking !== null &&
          linkRefusal(graph, models, picking, { modelId: model.id, setting: port.name }) === null),
    );
    entries.push({
      id: idOf(model.id),
      key,
      modelId: model.id,
      name: model.name,
      isFlow: model.isFlow,
      missing: false,
      retired: Boolean(model.retired),
      inRun: node !== undefined,
      model,
      inputs: inputPorts(model).map((port) => ({
        ...port,
        linked: touched(inputHandleId(port.id)),
      })),
      settings: shown,
      hiddenSettings: settings.length - shown.length,
      hiddenSettingLabels: settings.filter((port) => !shown.includes(port)).map((p) => p.label),
      outputs: outputPorts(model),
      status: node
        ? hasLinks
          ? null
          : leftOut[model.id]
            ? `runs on its own; a graph run cannot take it (${leftOut[model.id]})`
            : 'runs on its own'
        : 'not in this run',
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
      name: catalog[node.model_id]?.name ?? node.model_id,
      isFlow: node.kind !== 'model',
      missing: true,
      retired: Boolean(catalog[node.model_id]?.retired),
      inRun: true,
      model: null,
      inputs: [],
      settings: [],
      hiddenSettings: 0,
      hiddenSettingLabels: [],
      outputs: [],
      status: 'This model is not part of the thread.',
      addReason: null,
      removeReason: lastNode ? LAST_NODE_REASON : null,
      hint: null,
    });
  }

  // Columns: the longest chain from a source over saved links and suggestions.
  const suggested = suggestions(graph, models).map((item) => ({
    from: idOf(item.from.modelId),
    to: idOf(item.to.modelId),
  }));
  const column = dataFlowColumns(
    entries.map((entry) => entry.id),
    [...links.map((link) => ({ from: link.from.node, to: link.to.node })), ...suggested],
  );
  const used = new Map<number, number>();
  const placed = [...entries].sort(
    (a, b) =>
      (column.get(a.id) ?? 0) - (column.get(b.id) ?? 0) || Number(b.inRun) - Number(a.inRun),
  );
  const at = new Map<string, { x: number; y: number; height: number }>();
  for (const entry of placed) {
    const col = column.get(entry.id) ?? 0;
    const rows = Math.max(entry.inputs.length + entry.settings.length, entry.outputs.length);
    const foot = [
      entry.addReason,
      entry.removeReason,
      entry.hint,
      entry.missing ? entry.status : null,
      entry.hiddenSettings > 0 && picking === null ? 'settings' : null,
      // The settings note names them and says how to link one: allow it a second line.
      entry.hiddenSettings > 0 && picking === null ? 'settings, second line' : null,
    ].filter(Boolean).length;
    const height = RUN_MAP_HEAD_HEIGHT + 16 + rows * RUN_MAP_ROW_HEIGHT + foot * FOOT_LINE_HEIGHT;
    const top = used.get(col) ?? 24;
    used.set(col, top + height + ROW_GAP);
    at.set(entry.id, { x: 24 + col * (RUN_MAP_NODE_WIDTH + RUN_MAP_COLUMN_GAP), y: top, height });
  }
  const nodes: RunMapNodeView[] = entries.map((entry) => ({ ...entry, ...at.get(entry.id)! }));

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
    ...nodes.map((node) => (node.x - 24) / (RUN_MAP_NODE_WIDTH + RUN_MAP_COLUMN_GAP)),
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
          x: 24 + (columns + 1) * (RUN_MAP_NODE_WIDTH + RUN_MAP_COLUMN_GAP),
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

/**
 * A map row from a model of the thread's execution view. The Monitor step has these, not the
 * catalog rows of the Models step; both read the configuration through `extractModelIO`, so
 * inputs and outputs come in the same order, and a link's output index points at the same port.
 */
export function runMapModelFromThreadModel(model: ThreadModel): RunMapModel {
  const outputs = model.output_files ?? [];
  return {
    id: model.id,
    name: model.name ?? model.id,
    isFlow: Boolean(model.isFlow),
    outputLabels: outputs.map((output) => output.variableLabels?.[0] ?? output.name),
    outputVarIds: outputs.map((output) => output.variables ?? []),
    outputContracts: outputs.flatMap((output) => {
      const ids = (output.variables ?? []).length > 0 ? (output.variables as string[]) : [''];
      return ids.map((id, index) => ({
        id,
        label: output.variableLabels?.[index] ?? output.variableLabels?.[0] ?? output.name,
        format: output.format ?? null,
      }));
    }),
    needs: (model.input_files ?? []).map((input) => ({
      id: input.id,
      name: input.name,
      varIds: input.variableIds ?? [],
      varLabels: input.variables ?? [],
      optional: Boolean(input.isOptional),
    })),
  };
}

/**
 * The Run map of one graph run: the run's own nodes, and the links of the map now between
 * them (a run does not record its links; a link counts only where both ends are still the same
 * models under the same keys). Nothing to add, remove or suggest: it is a picture of the run.
 */
export function graphRunMapView(args: {
  nodes: ReadonlyArray<{ key: string; model_id: string; kind?: string }>;
  graph: ThreadGraph | null;
  models: readonly RunMapModel[];
  outcome?: string | null;
}): RunMapView {
  const modelOf = new Map(args.nodes.map((node) => [node.key, node.model_id]));
  const same = (key: string) =>
    modelOf.has(key) &&
    args.graph?.nodes.find((node) => node.key === key)?.model_id === modelOf.get(key);
  const graph: ThreadGraph = {
    nodes: args.nodes.map((node) => ({
      key: node.key,
      model_id: node.model_id,
      ...(node.kind === 'model' ? { kind: 'model' as const } : {}),
    })),
    links: (args.graph?.links ?? []).filter((link) => same(link.from.node) && same(link.to.node)),
  };
  const inRun = new Set(args.nodes.map((node) => node.model_id));
  const view = buildRunMapView({
    graph,
    models: args.models.filter((model) => inRun.has(model.id)),
    outcome: args.outcome ?? null,
  });
  return {
    ...view,
    suggestions: [],
    nodes: view.nodes.map((node) => ({
      ...node,
      status: node.missing ? node.status : null,
      addReason: null,
      removeReason: null,
      hint: null,
    })),
  };
}
