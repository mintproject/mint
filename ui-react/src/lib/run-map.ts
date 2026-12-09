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
import { humanizeVariable, ioDisplayName } from '@/lib/variable-names';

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
  needs?: {
    id?: string;
    name: string;
    varIds: string[];
    varLabels: string[];
    optional: boolean;
    /** What the input takes, in the flow author's words. */
    description?: string | null;
  }[];
  /** What each declared output is, in the flow author's words, in declaration order. */
  outputDescriptions?: (string | null | undefined)[];
  /** How to read what the model makes, in its author's words. */
  usageNotes?: string;
}

export interface InputPort {
  /** The input's catalog id. */
  id: string;
  /** The standard variable's label, else the input's name. */
  label: string;
  varIds: string[];
  /** Full text for a tooltip: the name and its standard variable. */
  title: string;
  /** What the input takes, in the flow author's words. */
  description?: string;
}

export interface SettingPort {
  name: string;
  label: string;
  /** What the setting does, in the piece's words. */
  description?: string;
  /** The piece cannot run without it, and nothing gives it a value: no default, none on the thread. */
  needsValue?: boolean;
  /** The value a run starts from when nothing is linked: the default or the thread's value. */
  valueText?: string;
}

export interface OutputPort {
  index: number;
  /** The declared output label, else the standard-variable slug. */
  label: string;
  varIds: string[];
  /** Full text for a tooltip: the label and its standard variable. */
  title: string;
  /** What the output is, in the flow author's words. */
  description?: string;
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

/**
 * The inputs a plain model's card lists. They take no link (`inputPorts` has none), so the card
 * shows each as a label that says its data comes from a dataset.
 */
function plainInputPorts(model: RunMapModel): InputPort[] {
  return (model.needs ?? []).flatMap((need) =>
    need.id
      ? [
          {
            id: need.id,
            label: ioDisplayName({ label: need.name, variableLabel: need.varLabels[0] }),
            varIds: need.varIds,
            title: withVariable(need.name, need.varIds[0]),
          },
        ]
      : [],
  );
}

/** A flow has a port per input; a plain model cannot take a link, so it has none. */
export function inputPorts(model: RunMapModel): InputPort[] {
  if (!model.isFlow) return [];
  return (model.needs ?? []).flatMap((need) =>
    need.id
      ? [
          {
            id: need.id,
            label: ioDisplayName({ label: need.name, variableLabel: need.varLabels[0] }),
            varIds: need.varIds,
            title: withVariable(need.name, need.varIds[0]),
            ...(need.description?.trim() ? { description: need.description.trim() } : {}),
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
    const label =
      contract?.label || declared || (varId ? humanizeVariable(variableSlug(varId)) : '');
    const description = model.outputDescriptions?.[index]?.trim();
    return {
      index,
      label,
      varIds,
      title: withVariable(label, varId),
      ...(description ? { description } : {}),
    };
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

const valueText = (value: unknown): string =>
  value === undefined || value === null ? '' : String(value).trim();

/**
 * The settings a link may feed, each with what fills it when nothing is linked. `values` are the
 * thread's saved values by parameter id (a model ensemble's bindings).
 */
export function settingPorts(
  settings: FlowSettings | undefined,
  values: Record<string, readonly string[]> = {},
): SettingPort[] {
  if (!settings) return [];
  return settings.settings
    .filter((setting) => isLinkableSetting(setting, settings.thread_bound))
    .map((setting) => {
      const saved = (values[setting.parameter_id] ?? []).map(valueText).filter(Boolean).join(', ');
      const text = saved || valueText(setting.default);
      return {
        name: setting.name,
        label: settingTitle(setting.name, setting),
        ...(setting.description?.trim() ? { description: setting.description.trim() } : {}),
        ...(text ? { valueText: text } : {}),
        ...(setting.required && !text ? { needsValue: true } : {}),
      };
    });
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

// ---- The match -------------------------------------------------------------------------

const uriOf = (id: string) => contractUri({ standard_variable_uri: id });

/**
 * The standard-variable URI an output and an input share, or null. This is the one match rule:
 * linking, offered links, the From menu and the cards' fit lines all read it. It never matches on
 * format alone, and a setting has no standard variable, so a setting never matches.
 */
export function sharedVariable(
  output: Pick<OutputPort, 'varIds'>,
  input: Pick<InputPort, 'varIds'>,
): string | null {
  const outUris = output.varIds.map(uriOf).filter(Boolean);
  if (outUris.length === 0) return null;
  return input.varIds.map(uriOf).find((uri) => uri !== '' && outUris.includes(uri)) ?? null;
}

export interface OutputMatch {
  modelId: string;
  modelName: string;
  output: OutputPort;
  /** The standard variable both ends share. */
  uri: string;
}

/**
 * The outputs of `models` that match an input of the model `targetModelId`: another model's output
 * with the same standard variable. Outputs of the target model itself never count.
 */
export function matchingOutputs(
  models: readonly RunMapModel[],
  targetModelId: string,
  input: Pick<InputPort, 'varIds'>,
): OutputMatch[] {
  const found: OutputMatch[] = [];
  for (const source of models) {
    if (source.id === targetModelId) continue;
    for (const output of outputPorts(source)) {
      const uri = sharedVariable(output, input);
      if (uri) found.push({ modelId: source.id, modelName: source.name, output, uri });
    }
  }
  return found;
}

/** The two ends of a link as the graph writes it, or null when an end has no node yet. */
export function linkBetween(
  graph: ThreadGraph | null,
  from: LinkSource,
  to: LinkTarget,
): ThreadGraphLink | null {
  const fromNode = nodeFor(graph, from.modelId);
  const toNode = nodeFor(graph, to.modelId);
  if (!fromNode || !toNode) return null;
  return {
    from: { node: fromNode.key, output: from.output },
    to:
      'setting' in to
        ? { node: toNode.key, setting: to.setting }
        : { node: toNode.key, input: to.input },
  };
}

/** A link as one string: from node and output, to node and input or setting. Not an index. */
export function linkKey(link: ThreadGraphLink): string {
  const target = 'setting' in link.to ? `set:${link.to.setting}` : `in:${link.to.input}`;
  return `${link.from.node}#${link.from.output}>${link.to.node}#${target}`;
}

function linkFeeds(link: ThreadGraphLink, key: string, port: string): boolean {
  return link.to.node === key && targetPort(link) === port;
}

/** Whether an input of a node has a link in the graph. */
function inputLinked(graph: ThreadGraph | null, modelId: string, inputId: string): boolean {
  const key = nodeFor(graph, modelId)?.key;
  const port = inputHandleId(inputId);
  return key !== undefined && (graph?.links ?? []).some((link) => linkFeeds(link, key, port));
}

/** The key a dataset choice is looked up by: a model and one of its inputs. */
export const chosenKey = (modelId: string, inputId: string) => `${modelId}\n${inputId}`;

/** What the automatic links need to know that the graph does not say. */
export interface LinkContext {
  /** Models whose node already has runs. Rewiring them is offered, never made. */
  modelsWithRuns: ReadonlySet<string>;
  /** `chosenKey(model, input)` for every input with a dataset chosen on the Inputs step. */
  chosen: ReadonlySet<string>;
}

/** The models with at least one run in an execution summary. */
export function modelsWithRuns(
  summary: Record<string, { total_runs?: number; submitted_runs?: number }> | undefined,
): Set<string> {
  return new Set(
    Object.entries(summary ?? {})
      .filter(([, item]) => (item.total_runs ?? 0) > 0 || (item.submitted_runs ?? 0) > 0)
      .map(([modelId]) => modelId),
  );
}

// ---- Automatic and offered links ---------------------------------------------------------

export interface AutoLink {
  link: ThreadGraphLink;
  from: LinkSource;
  to: { modelId: string; input: string };
  /** The input's label. */
  label: string;
  /** The link runs into the model that was just added (else out of it). */
  intoNew: boolean;
}

export interface AmbiguousInput {
  modelId: string;
  input: string;
  label: string;
  /** How many outputs fit. */
  count: number;
}

/** An input already linked that the new model could also feed. It is never moved. */
export interface LaterProducer {
  modelId: string;
  input: string;
  label: string;
  /** The model the input stays linked to. */
  keptFrom: string;
}

export interface AutoLinks {
  links: AutoLink[];
  ambiguous: AmbiguousInput[];
  later: LaterProducer[];
}

/**
 * The links a newly added model makes on a graph. `graph` already holds the new model's node and
 * `models` is every thread model including it.
 *
 * Into the new model: each input with exactly one match. Out of it: each unlinked input elsewhere
 * whose only match is now the new model, unless that model has runs or a reuse policy. Never into
 * an input that has a link or a chosen dataset, a plain model or a setting. Two or more matches are
 * reported, not guessed. Every link passes `linkRefusal` against the links made before it.
 */
export function autoLinks(
  graph: ThreadGraph,
  models: readonly RunMapModel[],
  newModelId: string,
  ctx: LinkContext,
): AutoLinks {
  const result: AutoLinks = { links: [], ambiguous: [], later: [] };
  const added = models.find((model) => model.id === newModelId);
  if (!added || !nodeFor(graph, newModelId)) return result;
  const onMap = models.filter((model) => nodeFor(graph, model.id) !== undefined);
  let work = graph;

  const consider = (target: RunMapModel, input: InputPort, intoNew: boolean) => {
    const matches = matchingOutputs(onMap, target.id, input);
    const fromNew = matches.filter((match) => match.modelId === newModelId);
    if (inputLinked(work, target.id, input.id)) {
      const key = nodeFor(work, target.id)?.key;
      const existing = work.links.find(
        (link) => key && linkFeeds(link, key, inputHandleId(input.id)),
      );
      const keptFrom = work.nodes.find((node) => node.key === existing?.from.node)?.model_id;
      if (!intoNew && fromNew.length > 0) {
        result.later.push({
          modelId: target.id,
          input: input.id,
          label: input.label,
          keptFrom: models.find((model) => model.id === keptFrom)?.name ?? '',
        });
      }
      return;
    }
    if (ctx.chosen.has(chosenKey(target.id, input.id))) return;
    if (matches.length >= 2) {
      if (intoNew || fromNew.length > 0) {
        result.ambiguous.push({
          modelId: target.id,
          input: input.id,
          label: input.label,
          count: matches.length,
        });
      }
      return;
    }
    const match = matches[0];
    if (!match || (!intoNew && match.modelId !== newModelId)) return;
    if (!intoNew && (ctx.modelsWithRuns.has(target.id) || nodeFor(work, target.id)?.reuse_policy)) {
      return;
    }
    const from = { modelId: match.modelId, output: match.output.index };
    const to = { modelId: target.id, input: input.id };
    if (linkRefusal(work, models, from, to) !== null) return;
    const link = linkBetween(work, from, to);
    if (!link) return;
    work = { ...work, links: [...work.links, link] };
    result.links.push({ link, from, to, label: input.label, intoNew });
  };

  for (const input of inputPorts(added)) consider(added, input, true);
  for (const target of onMap) {
    if (target.id === newModelId || !target.isFlow) continue;
    for (const input of inputPorts(target)) consider(target, input, false);
  }
  return result;
}

/** A link offered on a sub-task without a saved graph. */
export interface OfferedLink extends Suggestion {
  fromName: string;
  toName: string;
  /** The input's label. */
  inputLabel: string;
}

/**
 * The same matches as `autoLinks`, for a sub-task with no saved graph: one per input with exactly
 * one match, none into an input with a chosen dataset. Nothing is saved; the user accepts them
 * one at a time. A sub-task that has a graph makes its links itself, so it is offered none.
 */
export function offeredLinks(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  ctx: Pick<LinkContext, 'chosen'>,
): { offers: OfferedLink[]; ambiguous: AmbiguousInput[] } {
  const offers: OfferedLink[] = [];
  const ambiguous: AmbiguousInput[] = [];
  if (graph && graph.nodes.length > 0) return { offers, ambiguous };
  const base = editBase(null, models).graph;
  const onMap = models.filter((model) => nodeFor(base, model.id) !== undefined);
  for (const target of onMap) {
    if (!target.isFlow) continue;
    for (const input of inputPorts(target)) {
      if (ctx.chosen.has(chosenKey(target.id, input.id))) continue;
      const matches = matchingOutputs(onMap, target.id, input);
      if (matches.length >= 2) {
        ambiguous.push({
          modelId: target.id,
          input: input.id,
          label: input.label,
          count: matches.length,
        });
      }
      const match = matches[0];
      if (matches.length !== 1 || !match) continue;
      const from = { modelId: match.modelId, output: match.output.index };
      const to = { modelId: target.id, input: input.id };
      if (linkRefusal(base, models, from, to) !== null) continue;
      offers.push({
        from,
        to,
        uri: match.uri,
        label: match.output.label,
        fromName: match.modelName,
        toName: target.name,
        inputLabel: input.label,
      });
    }
  }
  return { offers, ambiguous };
}

const nameOf = (models: readonly RunMapModel[], id: string) =>
  models.find((model) => model.id === id)?.name ?? id;

/** The status line after a model is added: what it was, which inputs linked themselves, what did not. */
export function addedStatus(
  added: RunMapModel,
  models: readonly RunMapModel[],
  auto: AutoLinks,
): string {
  const parts = auto.links.map((item) =>
    item.intoNew
      ? `its ${item.label} input linked itself to ${nameOf(models, item.from.modelId)}`
      : `${nameOf(models, item.to.modelId)}'s ${item.label} input linked itself to ${added.name}`,
  );
  let text =
    parts.length > 0 ? `${added.name} was added: ${parts.join('; ')}.` : `${added.name} was added.`;
  for (const item of auto.later) {
    text += ` ${nameOf(models, item.modelId)}'s ${item.label} could also come from ${added.name}; it stays on ${item.keptFrom}.`;
  }
  for (const item of auto.ambiguous) {
    text += ` ${nameOf(models, item.modelId)}'s ${item.label}: ${outputsFitText(item.count)}.`;
  }
  return text;
}

export const outputsFitText = (count: number) => `${count} outputs fit: choose one`;

/** What accepting the first offered link says: the graph now runs together, and what it leaves out. */
export const FIRST_LINK_NOTE =
  'These models will now run together as one graph. A graph run takes one value per setting; to sweep a setting over several values, run models one by one instead.';

export function firstLinkNote(leftOut: readonly LeftOut[], models: readonly RunMapModel[]): string {
  if (leftOut.length === 0) return FIRST_LINK_NOTE;
  const names = leftOut.map((item) => nameOf(models, item.modelId)).join(', ');
  return `${FIRST_LINK_NOTE} The graph leaves out ${names}.`;
}

// ---- The From menu -----------------------------------------------------------------------

export type FromTarget = { input: string } | { setting: string };

export interface FromOption {
  kind: 'unset' | 'output' | 'dataset' | 'default' | 'empty';
  /** Unique within one menu; an output's is its node id and output index. */
  value: string;
  label: string;
  /** "Other outputs" for an output that does not match; unset otherwise. */
  group?: string;
  /** The output an `output` option chooses. */
  from?: LinkSource & { nodeId: string };
  /** An output option's parts and what the output is, for the side panel. */
  outputLabel?: string;
  sourceName?: string;
  description?: string;
  /** The input's own description names this source ("e.g. Formulation draft's lexicon"). */
  recommended?: boolean;
}

/**
 * Whether an input's description names a model: its name, or the part before a colon
 * ("Formulation draft" of "Formulation draft: read the documents..."), as words.
 */
export function namesSource(description: string | undefined, sourceName: string): boolean {
  if (!description) return false;
  const text = ` ${description.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  const short = sourceName
    .split(':')[0]!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return short.length >= 4 && text.includes(` ${short} `);
}

export const OTHER_OUTPUTS_GROUP = 'Other outputs';

function viewNode(view: RunMapView, nodeId: string): RunMapNodeView | undefined {
  return view.nodes.find((node) => node.id === nodeId);
}

/** The nodes whose outputs a menu may offer: every other model on the map that can be a source. */
function sourceNodes(view: RunMapView, nodeId: string): RunMapNodeView[] {
  return view.nodes.filter((node) => node.id !== nodeId && node.model && node.addReason === null);
}

/**
 * The From menu of one input or setting: "Choose a source…" while unset, the matching outputs,
 * every other output, then a dataset (input) or the flow's default (setting), and for an optional
 * input "Leave empty". A plain model has no menu.
 */
export function fromOptions(view: RunMapView, nodeId: string, target: FromTarget): FromOption[] {
  const node = viewNode(view, nodeId);
  if (!node || !node.model || !node.isFlow) return [];
  const isSetting = 'setting' in target;
  const handle = isSetting ? settingHandleId(target.setting) : inputHandleId(target.input);
  const linked = view.links.some((link) => link.toId === nodeId && link.targetHandle === handle);
  const sources = sourceNodes(view, nodeId);
  const port = isSetting ? undefined : inputPorts(node.model).find((p) => p.id === target.input);
  const matches = port
    ? matchingOutputs(
        sources.map((source) => source.model as RunMapModel),
        node.modelId,
        port,
      )
    : [];
  const matched = new Set(matches.map((match) => `${match.modelId}#${match.output.index}`));
  const optionFor = (source: RunMapNodeView, output: OutputPort, group?: string): FromOption => ({
    kind: 'output',
    value: `${source.id}#${output.index}`,
    label: `${output.label} — ${source.name}`,
    ...(group ? { group } : {}),
    from: { nodeId: source.id, modelId: source.modelId, output: output.index },
    outputLabel: output.label,
    sourceName: source.name,
    ...(output.description ? { description: output.description } : {}),
    ...(!group && namesSource(port?.description, source.name) ? { recommended: true } : {}),
  });
  const options: FromOption[] = [];
  if (!linked) options.push({ kind: 'unset', value: '', label: 'Choose a source…' });
  for (const match of matches) {
    const source = sources.find((item) => item.modelId === match.modelId);
    if (source) options.push(optionFor(source, match.output));
  }
  for (const source of sources) {
    for (const output of source.outputs) {
      if (!matched.has(`${source.modelId}#${output.index}`)) {
        options.push(optionFor(source, output, OTHER_OUTPUTS_GROUP));
      }
    }
  }
  options.push(
    isSetting
      ? { kind: 'default', value: 'default', label: "The flow's default" }
      : { kind: 'dataset', value: 'dataset', label: 'A dataset (pick it on Inputs)' },
  );
  const optional =
    !isSetting && node.model.needs?.find((need) => need.id === target.input)?.optional;
  if (optional) {
    options.push({ kind: 'empty', value: 'empty', label: "Leave empty (the flow's default)" });
  }
  return options;
}

/** "N outputs fit: choose one" for an input with two or more matching outputs, else null. */
export function fromFitText(view: RunMapView, nodeId: string, inputId: string): string | null {
  const node = viewNode(view, nodeId);
  if (!node?.model || !node.isFlow) return null;
  const port = inputPorts(node.model).find((p) => p.id === inputId);
  if (!port) return null;
  const count = matchingOutputs(
    sourceNodes(view, nodeId).map((source) => source.model as RunMapModel),
    node.modelId,
    port,
  ).length;
  return count >= 2 ? outputsFitText(count) : null;
}

// ---- Replacing and removing a link --------------------------------------------------------

const sameTarget = (a: ThreadGraphLink['to'], b: ThreadGraphLink['to']) =>
  a.node === b.node &&
  ('setting' in a
    ? 'setting' in b && a.setting === b.setting
    : 'input' in b && a.input === b.input);

/** The link now feeding a target, if any. */
export function linkInto(
  graph: ThreadGraph | null,
  to: ThreadGraphLink['to'],
): ThreadGraphLink | undefined {
  return graph?.links.find((link) => sameTarget(link.to, to));
}

/**
 * One body where the link's target takes this link, replacing any link already into it. An edit on
 * the old source output is dropped when no remaining link reads it.
 */
export function replaceLinkBody(graph: ThreadGraph, link: ThreadGraphLink): GraphBody {
  const links = [...graph.links.filter((item) => !sameTarget(item.to, link.to)), link];
  return graphBody(graph, { links, edits: readEdits(links, graph.edits ?? []) });
}

/** The body with nothing linked into the target (the dataset, default and leave-empty choices). */
export function unlinkBody(graph: ThreadGraph, to: ThreadGraphLink['to']): GraphBody {
  const links = graph.links.filter((item) => !sameTarget(item.to, to));
  return graphBody(graph, { links, edits: readEdits(links, graph.edits ?? []) });
}

/** A source chosen from a From menu or a drag: check it with the old link out of the way, then replace. */
export function replaceSourceChange(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  from: LinkSource,
  to: LinkTarget,
  retired: ReadonlySet<string> = new Set(),
): Change {
  const base = editBase(graph, models).graph;
  const target = nodeFor(base, to.modelId);
  const without: ThreadGraph = target
    ? {
        ...base,
        links: base.links.filter(
          (item) =>
            !sameTarget(
              item.to,
              'setting' in to
                ? { node: target.key, setting: to.setting }
                : { node: target.key, input: to.input },
            ),
        ),
      }
    : base;
  const refusal = linkRefusal(without, models, from, to);
  if (refusal) return { refusal };
  // The ends join the graph first (an end that is not a node yet), then the link replaces.
  const joined = addLinkBodyNodes(without, models, from, to, retired);
  const link = linkBetween(joined, from, to);
  if (!link) return { refusal: 'that model is not on this thread' };
  return { body: replaceLinkBody(joined, link) };
}

/** The graph with the nodes a link's ends need. */
function addLinkBodyNodes(
  graph: ThreadGraph,
  models: readonly RunMapModel[],
  from: LinkSource,
  to: LinkTarget,
  retired: ReadonlySet<string>,
): ThreadGraph {
  const nodes = [...graph.nodes];
  for (const modelId of [from.modelId, to.modelId]) {
    if (nodes.some((node) => node.model_id === modelId)) continue;
    const model = models.find((m) => m.id === modelId) as RunMapModel;
    nodes.push(
      newNode(
        model,
        nextNodeKey(
          nodes.map((node) => node.key),
          retired,
        ),
      ),
    );
  }
  return { ...graph, nodes };
}

// ---- A drag on the map --------------------------------------------------------------------

/** What xyflow hands `onConnect` and `isValidConnection`. */
export interface MapConnection {
  source: string | null;
  target: string | null;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export type ConnectionResult = { from: LinkSource; to: LinkTarget } | { refusal: string };

/** The graph the drawn map shows, rebuilt from its view (nodes with a key, and the links). */
function graphOfView(view: RunMapView): ThreadGraph {
  const nodes = view.nodes.flatMap((node) =>
    node.key
      ? [{ key: node.key, model_id: node.modelId, kind: node.isFlow ? 'flow' : 'model' }]
      : [],
  ) as ThreadGraphNode[];
  const links = view.links.flatMap((link): ThreadGraphLink[] => {
    const to = parseTargetHandle(link.targetHandle);
    return to
      ? [{ from: { node: link.fromId, output: link.output }, to: { node: link.toId, ...to } }]
      : [];
  });
  return { nodes, links, edits: [] };
}

/** The inverse of `inputHandleId` and `settingHandleId`. */
export function parseTargetHandle(handle: string | null | undefined): FromTarget | null {
  if (!handle) return null;
  if (handle.startsWith('in:') && handle.length > 3) return { input: handle.slice(3) };
  if (handle.startsWith('set:') && handle.length > 4) return { setting: handle.slice(4) };
  return null;
}

/** The inverse of `outputHandleId`. */
export function parseOutputHandle(handle: string | null | undefined): number | null {
  const match = handle ? /^out:(\d+)$/.exec(handle) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Read a dragged connection back into a link, or the reason it is refused. A drop onto a linked
 * input replaces its link, so the old one does not count against it.
 */
export function connectionToLink(connection: MapConnection, view: RunMapView): ConnectionResult {
  const source = connection.source ? viewNode(view, connection.source) : undefined;
  const target = connection.target ? viewNode(view, connection.target) : undefined;
  const output = parseOutputHandle(connection.sourceHandle);
  const port = parseTargetHandle(connection.targetHandle);
  if (!source?.model || !target?.model || output === null || !port) {
    return { refusal: 'that is not a link between an output and an input' };
  }
  const from: LinkSource = { modelId: source.modelId, output };
  const to: LinkTarget = { modelId: target.modelId, ...port };
  const graph = graphOfView(view);
  const targetNode = nodeFor(graph, target.modelId);
  const without: ThreadGraph = targetNode
    ? {
        ...graph,
        links: graph.links.filter(
          (item) =>
            !sameTarget(
              item.to,
              'setting' in port
                ? { node: targetNode.key, setting: port.setting }
                : { node: targetNode.key, input: port.input },
            ),
        ),
      }
    : graph;
  const models = view.nodes.flatMap((node) => (node.model ? [node.model] : []));
  const refusal = linkRefusal(without, models, from, to);
  return refusal ? { refusal } : { from, to };
}

// ---- Card fit lines -----------------------------------------------------------------------

/**
 * One line on a catalog card for a model not on the map: how it would fit. "Can take X from Y" for
 * an input a model on the map feeds, "Can fill X on Y" for an unlinked input it could feed, or
 * "Makes the desired outcome". Null when none applies, or when the model is on the map.
 */
export function fitLine(
  model: RunMapModel,
  onMap: readonly RunMapModel[],
  graph: ThreadGraph | null,
  outcome: string | null | undefined,
): string | null {
  if (onMap.some((item) => item.id === model.id)) return null;
  for (const input of inputPorts(model)) {
    const match = matchingOutputs(onMap, model.id, input)[0];
    if (match) return `Can take ${input.label} from ${match.modelName}`;
  }
  const outputs = outputPorts(model);
  for (const target of onMap) {
    if (!target.isFlow) continue;
    for (const input of inputPorts(target)) {
      if (inputLinked(graph, target.id, input.id)) continue;
      if (outputs.some((output) => sharedVariable(output, input))) {
        return `Can fill ${input.label} on ${target.name}`;
      }
    }
  }
  const wanted = outcome ? uriOf(outcome) : '';
  if (wanted && outputs.some((output) => output.varIds.some((id) => uriOf(id) === wanted))) {
    return 'Makes the desired outcome';
  }
  return null;
}

// ---- The last node, and the sub-task against its graph -----------------------------------

/**
 * Add a model to the saved graph on its own. `existing` is the thread's models before the add.
 *
 * When every node of the saved graph points at a model no longer on the thread (the last model
 * was removed and a graph cannot be emptied), `addNodeBody` and `editBase` would both leave the
 * graph as it is. The same model comes back as the node it was; another model replaces the stale
 * nodes: the body is the live thread models' nodes plus the new one, with no links.
 */
export function addModelChange(
  graph: ThreadGraph | null,
  model: RunMapModel,
  existing: readonly RunMapModel[],
  retired: ReadonlySet<string> = new Set(),
): Change {
  const stale =
    graph !== null &&
    graph.nodes.length > 0 &&
    graph.nodes.every((node) => !existing.some((item) => item.id === node.model_id));
  if (graph && stale) {
    const revived = graph.nodes.find((node) => node.model_id === model.id);
    if (revived) {
      const only = graph.nodes.length === 1;
      return {
        body: graphBody(graph, {
          nodes: [revived],
          ...(only ? {} : { links: [], edits: [] }),
        }),
      };
    }
    const live = [...existing, model];
    const base = editBase(null, live).graph;
    if (!nodeFor(base, model.id)) {
      return { refusal: addRefusal(base, model, live) ?? LAST_NODE_REASON };
    }
    return { body: graphBody(graph, { nodes: base.nodes, links: [], edits: [] }) };
  }
  return addNodeBody(graph, model, [...existing, model], retired);
}

export const RUN_GRAPH_PAUSES_REASON = 'pauses for review; a run graph cannot take it';
export const RUN_GRAPH_ONE_PLAIN_REASON = 'a run graph takes one plain model';

export interface GraphDiff {
  /** On the thread, not in the graph, and the graph can take it. */
  addable: RunMapModel[];
  /** On the thread, not in the graph, and the graph cannot take it. */
  ineligible: Array<{ model: RunMapModel; reason: string }>;
  /** Graph nodes whose model left the thread. */
  missing: ThreadGraphNode[];
}

/** How the thread's models and its saved graph disagree. Nothing when there is no saved graph. */
export function threadGraphDiff(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  retired: ReadonlySet<string> = new Set(),
): GraphDiff {
  const diff: GraphDiff = { addable: [], ineligible: [], missing: [] };
  if (!graph || graph.nodes.length === 0) return diff;
  diff.missing = graph.nodes.filter((node) => !models.some((model) => model.id === node.model_id));
  let work = graph;
  for (const model of models) {
    if (inRun(graph, model.id)) continue;
    const reason = addRefusal(work, model, models);
    if (reason) {
      diff.ineligible.push({
        model,
        reason: reason === PAUSES_REASON ? RUN_GRAPH_PAUSES_REASON : RUN_GRAPH_ONE_PLAIN_REASON,
      });
    } else {
      diff.addable.push(model);
      work = {
        ...work,
        nodes: [
          ...work.nodes,
          newNode(
            model,
            nextNodeKey(
              work.nodes.map((node) => node.key),
              retired,
            ),
          ),
        ],
      };
    }
  }
  return diff;
}

/** One body adding every model the graph can take (the repair banner's button). */
export function repairBody(
  graph: ThreadGraph,
  models: readonly RunMapModel[],
  retired: ReadonlySet<string> = new Set(),
): Change {
  const { addable } = threadGraphDiff(graph, models, retired);
  if (addable.length === 0) return { refusal: 'every model is already in the run graph' };
  const nodes = [...graph.nodes];
  for (const model of addable) {
    nodes.push(
      newNode(
        model,
        nextNodeKey(
          nodes.map((node) => node.key),
          retired,
        ),
      ),
    );
  }
  return { body: graphBody(graph, { nodes }) };
}

// ---- Open inputs ------------------------------------------------------------------------

/**
 * Inputs of the models that run which have no source: no link, no chosen dataset, and not
 * optional (an optional input uses the flow's default).
 */
export function openInputCount(
  graph: ThreadGraph | null,
  models: readonly RunMapModel[],
  chosen: ReadonlySet<string> = new Set(),
): number {
  let open = 0;
  for (const node of effectiveNodes(graph, models)) {
    const model = models.find((item) => item.id === node.model_id);
    if (!model?.isFlow) continue;
    for (const input of inputPorts(model)) {
      const optional = model.needs?.find((need) => need.id === input.id)?.optional;
      if (optional || chosen.has(chosenKey(model.id, input.id))) continue;
      if (!inputLinked(graph, model.id, input.id)) open += 1;
    }
  }
  return open;
}

/** "1 input needs a source", or null when nothing is open. */
export function openInputsText(count: number): string | null {
  if (count <= 0) return null;
  return `${count} ${plural(count, 'input needs', 'inputs need')} a source`;
}

// ---- Removing a model: what is lost ------------------------------------------------------

export interface RemoveLoss {
  runs: number;
  /** Inputs of the model with a dataset chosen. */
  datasetChoices: number;
  /** Values set for the model's settings. */
  settings: number;
  links: number;
}

/**
 * What removing a model deletes, from fresh execution data. Runs come from the execution summary,
 * dataset choices and settings from the model's ensemble bindings (an input's id is a dataset
 * choice, any other key a setting), links from the graph.
 */
export function removeLoss(
  model: RunMapModel,
  graph: ThreadGraph | null,
  data: {
    /** This model's execution summary. */
    summary?: { total_runs?: number };
    bindings?: Record<string, readonly string[] | undefined>;
  },
): RemoveLoss {
  const inputIds = new Set((model.needs ?? []).flatMap((need) => (need.id ? [need.id] : [])));
  const bound = Object.entries(data.bindings ?? {}).filter(([, value]) => (value ?? []).length > 0);
  const key = nodeFor(graph, model.id)?.key;
  return {
    runs: data.summary?.total_runs ?? 0,
    datasetChoices: bound.filter(([id]) => inputIds.has(id)).length,
    settings: bound.filter(([id]) => !inputIds.has(id)).length,
    links: key
      ? (graph?.links ?? []).filter((l) => l.from.node === key || l.to.node === key).length
      : 0,
  };
}

/** The Remove dialog's text, or null when nothing would be lost. */
export function removeConfirmText(name: string, loss: RemoveLoss): string | null {
  const lost: string[] = [];
  if (loss.runs > 0) lost.push(`${loss.runs} ${plural(loss.runs, 'run', 'runs')}`);
  if (loss.datasetChoices > 0) lost.push('dataset choices');
  if (loss.settings > 0) lost.push('settings');
  if (lost.length === 0 && loss.links === 0) return null;
  const sentences = [`Remove ${name}?`];
  if (lost.length > 0) {
    const items = lost.map((item, index) => `${index === 0 ? 'Its' : 'its'} ${item}`);
    const list =
      items.length > 1
        ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
        : (items[0] ?? '');
    sentences.push(`${list} on this sub-task are deleted.`);
  }
  if (loss.links > 0) {
    sentences.push(`${loss.links} ${plural(loss.links, 'link goes', 'links go')} with it.`);
  }
  return sentences.join(' ');
}

// ---- Suggestions -----------------------------------------------------------------------

/** A source and a target input that share a standard variable. */
export interface Suggestion {
  from: LinkSource;
  to: { modelId: string; input: string };
  /** The standard variable both ends share. */
  uri: string;
  label: string;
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

// ---- The drawn map ---------------------------------------------------------------------

/**
 * A card is a summary: its name, its state, and one short line per input and output. What each
 * input takes and where it comes from is chosen in the side panel, so a card stays small enough
 * for the whole map to fit at a readable size.
 */
export const RUN_MAP_NODE_WIDTH = 240;
/** The name on up to two lines, then the badges. */
export const RUN_MAP_HEAD_HEIGHT = 76;
/** The "Needs" and "Makes" labels. */
export const RUN_MAP_SECTION_HEIGHT = 20;
/** A need: its dot, its name and its state icon on one line. */
export const RUN_MAP_NEED_ROW_HEIGHT = 26;
/** A make: its label and the Outcome tag. */
export const RUN_MAP_MAKE_ROW_HEIGHT = 26;
const FOOT_LINE_HEIGHT = 20;
const NODE_PAD = 8;
/** Where a need's dot sits from the top of its row: the middle of the line. */
export const RUN_MAP_NEED_DOT_Y = RUN_MAP_NEED_ROW_HEIGHT / 2;
/** Where a make's dot sits from the top of its row. */
export const RUN_MAP_MAKE_DOT_Y = RUN_MAP_MAKE_ROW_HEIGHT / 2;
/** Wide enough for an edge to bend between two columns without touching a card. */
export const RUN_MAP_COLUMN_GAP = 120;
const ROW_GAP = 24;

export const inputHandleId = (id: string) => `in:${id}`;
export const settingHandleId = (name: string) => `set:${name}`;
export const outputHandleId = (index: number) => `out:${index}`;

/** A dot on a node's edge: where its handle sits, from the node's top. */
export interface RunMapHandleView {
  id: string;
  type: 'source' | 'target';
  y: number;
}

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
  /** The saved graph has a node for it. False only for a model the graph does not hold (§2a). */
  inRun: boolean;
  model: RunMapModel | null;
  inputs: Array<InputPort & { linked: boolean }>;
  /** The setting rows drawn on the card: the linked ones and the ones that need a value. */
  settings: Array<SettingPort & { linked: boolean }>;
  /** Every setting a link may feed, for the side panel. */
  linkableSettings: Array<SettingPort & { linked: boolean }>;
  outputs: OutputPort[];
  /** "Not in the run graph yet" and the like. */
  status: string | null;
  /** Why the run graph cannot take this model, when it cannot. */
  addReason: string | null;
  hint: string | null;
  /** The dots, so edges draw before the browser has measured the card. */
  handles: RunMapHandleView[];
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

export interface RunMapOutcomeEdge {
  id: string;
  fromId: string;
  output: number;
  inRun: boolean;
}

export interface RunMapView {
  nodes: RunMapNodeView[];
  links: RunMapLinkView[];
  outcomeEdges: RunMapOutcomeEdge[];
  /** The thread has a desired outcome; `reached` says whether a model in the run makes it. */
  outcome: { reached: boolean } | null;
  height: number;
}

/** A card's height and its dots, from what it shows. Mirrors what `RunMap` renders row by row. */
function nodeGeometry(entry: {
  inputs: unknown[];
  settings: unknown[];
  outputs: unknown[];
  footLines: number;
  handleIds: { inputs: string[]; settings: string[]; outputs: string[] };
}): { height: number; handles: RunMapHandleView[] } {
  const handles: RunMapHandleView[] = [];
  let y = RUN_MAP_HEAD_HEIGHT;
  const needRows = entry.inputs.length + entry.settings.length;
  if (needRows > 0) y += RUN_MAP_SECTION_HEIGHT;
  for (const id of [...entry.handleIds.inputs, ...entry.handleIds.settings]) {
    handles.push({ id, type: 'target', y: y + RUN_MAP_NEED_DOT_Y });
    y += RUN_MAP_NEED_ROW_HEIGHT;
  }
  if (entry.outputs.length > 0) y += RUN_MAP_SECTION_HEIGHT;
  for (const id of entry.handleIds.outputs) {
    handles.push({ id, type: 'source', y: y + RUN_MAP_MAKE_DOT_Y });
    y += RUN_MAP_MAKE_ROW_HEIGHT;
  }
  return { height: y + entry.footLines * FOOT_LINE_HEIGHT + NODE_PAD, handles };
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
  /** Catalog names (and retired flags) by model id, for a node whose model left the thread. */
  catalog?: Record<string, { name: string; retired?: boolean }>;
}): RunMapView {
  const { graph, models, transforms = [], outcome = null } = args;
  const catalog = args.catalog ?? {};
  const settingPortsByModel = args.settingPortsByModel ?? {};
  const links = graph?.links ?? [];
  const idOf = (modelId: string) => nodeFor(graph, modelId)?.key ?? `m:${modelId}`;

  type Entry = Omit<RunMapNodeView, 'x' | 'y' | 'height' | 'handles'> & { footLines: number };
  const entries: Entry[] = [];
  for (const model of models) {
    const node = nodeFor(graph, model.id);
    const key = node?.key ?? null;
    const touched = (port: string) =>
      key !== null && links.some((link) => link.to.node === key && targetPort(link) === port);
    const stopped = addRefusal(graph, model, models);
    const settings = (model.isFlow ? (settingPortsByModel[model.id] ?? []) : []).map((port) => ({
      ...port,
      linked: touched(settingHandleId(port.name)),
    }));
    // A linked setting has a link to draw; one the run cannot do without is drawn so what is
    // missing is in view. The rest are chosen in the side panel.
    const shown = settings.filter((port) => port.linked || port.needsValue);
    const addReason =
      node || stopped === null
        ? null
        : stopped === PAUSES_REASON
          ? RUN_GRAPH_PAUSES_REASON
          : stopped === ONE_PLAIN_MODEL_REASON
            ? RUN_GRAPH_ONE_PLAIN_REASON
            : stopped;
    const hint = node ? null : adapterHint(model, transforms, outcome);
    const status = node ? null : 'Not in the run graph yet';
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
      inputs: (model.isFlow ? inputPorts(model) : plainInputPorts(model)).map((port) => ({
        ...port,
        linked: touched(inputHandleId(port.id)),
      })),
      settings: shown,
      linkableSettings: settings,
      outputs: outputPorts(model),
      status,
      addReason,
      hint,
      footLines: [status, addReason, hint].filter(Boolean).length,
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
      linkableSettings: [],
      outputs: [],
      status: 'This model is not part of the thread.',
      addReason: null,
      hint: null,
      footLines: 1,
    });
  }

  // Columns: the longest chain from a source over saved links. A model with no link in or out
  // has no depth, so it fills the shortest column instead of stacking under the others in column 0.
  const linkEdges = links.map((link) => ({ from: link.from.node, to: link.to.node }));
  const column = dataFlowColumns(
    entries.map((entry) => entry.id),
    linkEdges,
  );
  const linkedIds = new Set(
    linkEdges.flatMap((edge) => (edge.from === edge.to ? [] : [edge.from, edge.to])),
  );
  const isLinked = (id: string) => linkedIds.has(id);
  const linkedColumns = Math.max(
    0,
    ...entries.filter((e) => isLinked(e.id)).map((e) => (column.get(e.id) ?? 0) + 1),
  );
  const isolatedCount = entries.filter((entry) => !isLinked(entry.id)).length;
  // With no links the isolated models form a grid; with links they use the columns that exist.
  const columnCount =
    linkedColumns > 0 ? linkedColumns : Math.min(3, Math.ceil(Math.sqrt(isolatedCount)));
  const used = new Map<number, number>();
  const placed = [...entries].sort(
    (a, b) =>
      Number(!isLinked(a.id)) - Number(!isLinked(b.id)) ||
      (column.get(a.id) ?? 0) - (column.get(b.id) ?? 0) ||
      Number(b.inRun) - Number(a.inRun),
  );
  const shortestColumn = () => {
    let best = 0;
    for (let col = 1; col < columnCount; col += 1) {
      if ((used.get(col) ?? 24) < (used.get(best) ?? 24)) best = col;
    }
    return best;
  };
  const at = new Map<
    string,
    { x: number; y: number; height: number; handles: RunMapHandleView[] }
  >();
  for (const entry of placed) {
    const col = isLinked(entry.id) ? (column.get(entry.id) ?? 0) : shortestColumn();
    const { height, handles } = nodeGeometry({
      ...entry,
      handleIds: {
        inputs: entry.inputs.map((port) => inputHandleId(port.id)),
        settings: entry.settings.map((port) => settingHandleId(port.name)),
        outputs: entry.outputs.map((port) => outputHandleId(port.index)),
      },
    });
    const top = used.get(col) ?? 24;
    used.set(col, top + height + ROW_GAP);
    at.set(entry.id, {
      x: 24 + col * (RUN_MAP_NODE_WIDTH + RUN_MAP_COLUMN_GAP),
      y: top,
      height,
      handles,
    });
  }
  const nodes: RunMapNodeView[] = entries.map(({ footLines: _foot, ...entry }) => ({
    ...entry,
    ...at.get(entry.id)!,
  }));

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

  const reach = outcomeReach(graph, models, outcome);
  const bottom = Math.max(0, ...nodes.map((node) => node.y + node.height));
  return {
    nodes,
    links: linkViews,
    outcomeEdges: reach.map((item) => ({
      id: `outcome-${idOf(item.modelId)}-${item.output}`,
      fromId: idOf(item.modelId),
      output: item.output,
      inRun: item.inRun,
    })),
    outcome: outcome ? { reached: reach.some((item) => item.inRun) } : null,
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
    pauses: Boolean(model.pauses),
    outputLabels: outputs.map((output) =>
      ioDisplayName({ label: output.name, variableLabel: output.variableLabels?.[0] }),
    ),
    outputVarIds: outputs.map((output) => output.variables ?? []),
    outputContracts: outputs.flatMap((output) => {
      const ids = (output.variables ?? []).length > 0 ? (output.variables as string[]) : [''];
      return ids.map((id, index) => ({
        id,
        label: ioDisplayName({
          label: output.name,
          variableLabel: output.variableLabels?.[index] ?? output.variableLabels?.[0],
        }),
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
    nodes: view.nodes.map((node) => ({
      ...node,
      status: node.missing ? node.status : null,
      addReason: null,
      hint: null,
    })),
  };
}
