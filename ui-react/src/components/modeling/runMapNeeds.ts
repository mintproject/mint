/**
 * What each input and setting row of the Run map means for the run: one of six states, with the
 * words a card and the side panel show and the reason behind them. Shared by `RunMap` (the cards
 * and the summary line) and `RunMapPanel` (the details of one model).
 */
import { AlertTriangle, CheckCircle2, Info, Lightbulb } from 'lucide-react';

import {
  chosenKey,
  fromOptions,
  inputHandleId,
  settingHandleId,
  type FromTarget,
  type RunMapNodeView,
  type RunMapView,
} from '@/lib/run-map';
import {
  groupByMember,
  membersDiffer,
  nameList,
  otherMemberNames,
  sharedInputGroups,
  sharedInputKey,
  type SharedInputGroup,
} from '@/lib/shared-inputs';
import { humanizeVariable } from '@/lib/variable-names';

import type { RunMapBuildControls } from './RunMap';

/** What the states read: the map, and on a Build map what the person has chosen. */
export interface NeedContext {
  view: RunMapView;
  build?: Pick<
    RunMapBuildControls,
    | 'autoIndexes'
    | 'offers'
    | 'datasetInputs'
    | 'datasetIds'
    | 'emptyInputs'
    | 'onUndoAuto'
    | 'onAcceptOffer'
  >;
}

/**
 * What a row means for the run. `needs`, `choose` and `check` ask something of the person, so
 * only they are drawn in the warning colour; a suggestion is dashed, a built-in value is info.
 */
export type NeedKind = 'ready' | 'needs' | 'choose' | 'check' | 'suggested' | 'fallback';

/** The kinds a person has to act on: what a card's badge and the summary count. */
export const ATTENTION_KINDS: ReadonlySet<NeedKind> = new Set(['needs', 'choose', 'check']);

export const NEED_KIND_WORD: Record<NeedKind, string> = {
  ready: 'Ready',
  needs: 'Needs you',
  choose: 'Choose',
  check: 'Check source',
  suggested: 'Suggested',
  fallback: 'Built-in',
};

const WARN = {
  icon: AlertTriangle,
  text: 'font-medium text-warning-foreground',
  icon_: 'text-warning-foreground',
};

export const NEED_KIND_STYLE: Record<
  NeedKind,
  { icon: typeof CheckCircle2; text: string; icon_: string }
> = {
  ready: { icon: CheckCircle2, text: 'text-muted-foreground', icon_: 'text-success-foreground' },
  needs: WARN,
  choose: WARN,
  check: WARN,
  suggested: {
    icon: Lightbulb,
    text: 'text-suggested-foreground',
    icon_: 'text-suggested-foreground',
  },
  fallback: { icon: Info, text: 'text-info-foreground', icon_: 'text-info-foreground' },
};

/** What one input or setting row says, and how its dot looks. */
export interface NeedState {
  /** The From menu's chosen entry. */
  value: string;
  kind: NeedKind;
  text: string;
  /** Why the row says what it says. */
  why?: string;
  dot: 'filled' | 'open' | 'needs';
  action?: { label: string; aria: string; run: () => void };
}

const FALLBACK_WHY =
  'Nothing is linked and no value is set, so the piece uses its own built-in value. Link an output to use yours instead.';

const sharedCache = new WeakMap<RunMapView, Map<string, SharedInputGroup>>();

/**
 * The map's shared inputs by `sharedInputKey(model, input)`: inputs on different models that take
 * the same variable and that no link feeds, so they read a dataset and should read the same one.
 */
export function sharedGroupsOf(view: RunMapView): Map<string, SharedInputGroup> {
  const known = sharedCache.get(view);
  if (known) return known;
  const groups = groupByMember(
    sharedInputGroups(
      view.nodes
        .filter((node) => node.model && !node.missing)
        .flatMap((node) =>
          node.inputs.map((port) => ({
            modelId: node.modelId,
            modelName: node.name,
            inputId: port.id,
            inputName: port.label,
            variableIds: port.varIds,
            linked: port.linked,
          })),
        ),
    ),
  );
  sharedCache.set(view, groups);
  return groups;
}

/** The input's shared group, if it has one. */
export function sharedGroupOf(
  view: RunMapView,
  node: RunMapNodeView,
  inputId: string,
): SharedInputGroup | undefined {
  return sharedGroupsOf(view).get(sharedInputKey(node.modelId, inputId));
}

/** The outputs that fit an input, as "Output — Model", for a row that has to choose. */
function fittingNames(map: NeedContext, node: RunMapNodeView, target: FromTarget): string[] {
  return fromOptions(map.view, node.id, target)
    .filter((option) => option.kind === 'output' && !option.group)
    .map((option) => option.label);
}

export function needState(
  node: RunMapNodeView,
  target: FromTarget,
  map: NeedContext,
  optional: boolean,
): NeedState {
  const { view, build } = map;
  const handle =
    'setting' in target ? settingHandleId(target.setting) : inputHandleId(target.input);
  const link = view.links.find((item) => item.toId === node.id && item.targetHandle === handle);
  const label =
    'setting' in target
      ? target.setting
      : (node.inputs.find((port) => port.id === target.input)?.label ?? target.input);
  if (link) {
    const source = view.nodes.find((item) => item.id === link.fromId);
    const value = `${link.fromId}#${link.output}`;
    const sourceName = source?.name ?? link.fromId;
    // The input's description names a source, and this link is not from it.
    const recommended = fromOptions(view, node.id, target).filter((option) => option.recommended);
    if (recommended.length > 0 && !recommended.some((option) => option.value === value)) {
      const named = [...new Set(recommended.map((option) => option.sourceName ?? option.label))];
      return {
        value,
        kind: 'check',
        text: `From ${sourceName}: check the source`,
        why: `What this input takes names ${named.join(' or ')}, but it is linked from ${sourceName}.`,
        dot: 'filled',
      };
    }
    if (build?.autoIndexes.has(link.index)) {
      return {
        value,
        kind: 'ready',
        text: `Linked automatically from ${sourceName}`,
        why: `${sourceName} is the only model on the map that makes what this takes.`,
        dot: 'filled',
        action: {
          label: 'Undo',
          aria: `Undo the automatic link of ${label} on ${node.name}`,
          run: () => build.onUndoAuto(link),
        },
      };
    }
    return { value, kind: 'ready', text: `From ${sourceName}`, dot: 'filled' };
  }
  if ('setting' in target) {
    const port = node.linkableSettings.find((item) => item.name === target.setting);
    if (port?.needsValue) {
      return {
        value: 'default',
        kind: 'needs',
        text: 'Needs a value: set it in Settings',
        why: 'The piece cannot run without it, and it has no default. Give it a value in the Settings step, or link an output to it.',
        dot: 'needs',
      };
    }
    if (port?.valueText) {
      return {
        value: 'default',
        kind: 'ready',
        text: `Uses "${port.valueText}"`,
        why: "The value set on this thread, or the flow's default. Change it in the Settings step.",
        dot: 'open',
      };
    }
    return {
      value: 'default',
      kind: 'fallback',
      text: 'Empty: the piece uses its built-in value',
      why: FALLBACK_WHY,
      dot: 'open',
    };
  }
  const key = chosenKey(node.modelId, target.input);
  const offer = build?.offers.find(
    (item) => item.to.modelId === node.modelId && item.to.input === target.input,
  );
  if (offer && build) {
    return {
      value: '',
      kind: 'suggested',
      text: `Suggested: from ${offer.fromName}`,
      why: `${offer.fromName} makes ${humanizeVariable(offer.uri)}, which this input takes. Accept to link it.`,
      dot: 'needs',
      action: {
        label: 'Accept',
        aria: `Link ${label} of ${node.name} from ${offer.fromName}`,
        run: () => build.onAcceptOffer(offer),
      },
    };
  }
  const group = sharedGroupOf(view, node, target.input);
  if (group && build) {
    const others = nameList(otherMemberNames(group, node.modelId));
    const datasetOf = (modelId: string, inputId: string) =>
      build.datasetIds?.get(chosenKey(modelId, inputId));
    if (membersDiffer(group, datasetOf)) {
      return {
        value: 'dataset',
        kind: 'check',
        text: `Reads a different dataset from ${others}`,
        why: `${others} take the same input. On Inputs, tick "Same dataset for all" to give them one dataset.`,
        dot: 'open',
      };
    }
    const anyChosen = group.members.some((member) =>
      build.datasetInputs.has(chosenKey(member.modelId, member.inputId)),
    );
    if (anyChosen) {
      return {
        value: 'dataset',
        kind: 'ready',
        text: `Same dataset as ${others}`,
        why: `${others} take the same input, so they read one dataset, chosen on Inputs.`,
        dot: 'open',
      };
    }
  }
  if (build?.datasetInputs.has(key)) {
    return { value: 'dataset', kind: 'ready', text: 'Files chosen on Inputs', dot: 'open' };
  }
  if (optional) {
    const leftEmpty = build?.emptyInputs.has(key) ?? false;
    return {
      value: leftEmpty ? 'empty' : '',
      kind: 'fallback',
      text: leftEmpty
        ? 'Left empty: the flow uses its built-in value'
        : 'Empty: the flow uses its built-in value',
      why: FALLBACK_WHY,
      dot: 'open',
    };
  }
  const fits = fittingNames(map, node, target);
  if (fits.length >= 2) {
    return {
      value: '',
      kind: 'choose',
      text: `${fits.length} sources fit: choose one`,
      why: `These all make what this input takes: ${fits.join('; ')}.`,
      dot: 'needs',
    };
  }
  return {
    value: '',
    kind: 'needs',
    text: 'Needs a source: link an output or pick a dataset on Inputs',
    why: 'No model on the map makes what this input takes. Choose a dataset in the Inputs step, or link an output.',
    dot: 'needs',
  };
}

/** Whether an input of the node is optional. */
export function optionalInput(node: RunMapNodeView, inputId: string): boolean {
  return Boolean(node.model?.needs?.find((need) => need.id === inputId)?.optional);
}

/** Every row a card draws, with its handle id and state: what the badge and summary read. */
export function nodeNeedRows(
  node: RunMapNodeView,
  map: NeedContext,
): { port: string; kind: NeedKind }[] {
  if (!node.isFlow || !node.model) return [];
  return [
    ...node.inputs.map((port) => ({
      port: inputHandleId(port.id),
      kind: needState(node, { input: port.id }, map, optionalInput(node, port.id)).kind,
    })),
    ...node.settings.map((port) => ({
      port: settingHandleId(port.name),
      kind: needState(node, { setting: port.name }, map, false).kind,
    })),
  ];
}

export function nodeNeedKinds(node: RunMapNodeView, map: NeedContext): NeedKind[] {
  return nodeNeedRows(node, map).map((row) => row.kind);
}
