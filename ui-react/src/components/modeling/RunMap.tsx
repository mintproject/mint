/**
 * RunMap — every model on a sub-task as a card with its needs on the left and what it makes on the
 * right.
 *
 * A model on the map is in the run. Each input has a From menu that says where its data comes
 * from; choosing an output links it. `BuildNode` is the card you edit, `MonitorNode` the same
 * card read-only; both are laid out by `lib/run-map` and share the rows, so the dots sit where the
 * layout says. On a Build map the dots are real handles: dragging from an output dot to an input
 * dot links them, through the same check (`connectionToLink`) and the same save as a From menu.
 * Monitor's dots are inert.
 *
 * The component draws and reports; the section that hosts it owns the saved graph and every save.
 */
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  useConnection,
  useReactFlow,
  type Edge,
  type Node,
  type NodeHandle,
  type NodeProps,
} from '@xyflow/react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Info,
  LayoutGrid,
  Lightbulb,
  Target,
  X,
} from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import '@xyflow/react/dist/style.css';

import { FlowBadge } from '@/components/common/FlowBadge';
import { Button } from '@/components/ui/button';
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge';
import { Tooltip } from '@/components/ui/tooltip';
import { FromSelect } from '@/components/modeling/FromSelect';
import {
  RUN_MAP_DISCLOSURE_HEIGHT,
  RUN_MAP_HEAD_HEIGHT,
  RUN_MAP_MAKE_ROW_HEIGHT,
  RUN_MAP_NEED_DOT_Y,
  RUN_MAP_NEED_ROW_HEIGHT,
  RUN_MAP_NODE_WIDTH,
  RUN_MAP_SECTION_HEIGHT,
  RUN_MAP_MAKE_DOT_Y,
  chosenKey,
  connectionToLink,
  fromOptions,
  inputHandleId,
  outputHandleId,
  settingHandleId,
  type FromOption,
  type FromTarget,
  type LinkSource,
  type LinkTarget,
  type OfferedLink,
  type RunMapLinkView,
  type RunMapNodeView,
  type RunMapView,
} from '@/lib/run-map';
import { cn } from '@/lib/utils';
import { humanizeVariable } from '@/lib/variable-names';
import { applyCardMoves, asConnection, connectionHandlers, type MovedCards } from './runMapConnect';

/** How one node of a graph run is doing, for the map drawn in Monitor. */
export interface RunMapNodeRun {
  state: 'waiting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped' | 'reused';
  /** The state in words: "Running", "Failed". */
  word: string;
  /** A short second line: "Step 2 of 3". */
  detail?: string;
  /** Steps done over total, for the progress bar. Absent when the node has no steps. */
  progress?: { done: number; total: number };
}

/** A source that has completed or been reused has produced what its links carry. */
const hasProduced = (run: RunMapNodeRun | undefined) =>
  run?.state === 'completed' || run?.state === 'reused';

const RUN_TONE: Record<RunMapNodeRun['state'], StatusTone> = {
  waiting: 'neutral',
  running: 'running',
  completed: 'success',
  failed: 'error',
  cancelled: 'error',
  skipped: 'neutral',
  reused: 'linked',
};

const RUN_BORDER: Record<RunMapNodeRun['state'], string> = {
  waiting: 'border-border bg-background',
  running: 'border-info/60 bg-info/5',
  completed: 'border-success/60 bg-success/5',
  failed: 'border-destructive/60 bg-destructive/5',
  cancelled: 'border-destructive/60 bg-destructive/5',
  skipped: 'border-border bg-background',
  reused: 'border-success/60 bg-success/5',
};

/** What the Build map does with the user's choices. Absent on a map drawn read-only. */
export interface RunMapBuildControls {
  /** Links offered on a sub-task with no saved graph: "Link from X?". */
  offers: readonly OfferedLink[];
  /** Indexes of the saved links that were made automatically this session. */
  autoIndexes: ReadonlySet<number>;
  /** `chosenKey(model, input)` of inputs whose data is picked on the Inputs step. */
  datasetInputs: ReadonlySet<string>;
  /** `chosenKey(model, input)` of optional inputs left empty on purpose. */
  emptyInputs: ReadonlySet<string>;
  /** Model ids whose "Settings a link can fill" disclosure is open. */
  openSettings: ReadonlySet<string>;
  onToggleSettings: (modelId: string) => void;
  onChooseSource: (node: RunMapNodeView, target: FromTarget, option: FromOption) => void;
  /** A drag ended on an input the check accepts: save it as the From menu would. */
  onConnectLink: (link: { from: LinkSource; to: LinkTarget }) => void;
  /** A drag ended on an input the check refused: the reason, or null for the generic one. */
  onRefuseLink: (reason: string | null) => void;
  onUndoAuto: (link: RunMapLinkView) => void;
  onAcceptOffer: (offer: OfferedLink) => void;
  onRemoveNode: (node: RunMapNodeView) => void;
  /** Why a node cannot be removed right now, or null. */
  removeReason: (node: RunMapNodeView) => string | null;
}

interface RunMapContext {
  view: RunMapView;
  /** The map cannot be changed right now: a save is in flight, or the user may not write. */
  locked: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  build?: RunMapBuildControls;
  /** Draw a run instead of the map to edit: each node's state by node id. */
  monitor?: Record<string, RunMapNodeRun>;
}

const MapContext = createContext<RunMapContext | null>(null);

function useMap(): RunMapContext {
  const context = useContext(MapContext);
  if (!context) throw new Error('RunMap parts render inside RunMap');
  return context;
}

/** Keep Enter and Space on a control from reaching the canvas. */
function keepKey(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
}

const DOT = '!h-3 !w-3 !border-2 !border-foreground';
const DOT_FILLED = `${DOT} !bg-foreground`;
const DOT_OPEN = `${DOT} !bg-background`;
const DOT_NEEDS = '!h-3 !w-3 !border-2 !border-warning !bg-warning/40';

/**
 * What a row means for the run, in one of five words. Only `needs` and `choose` stop the run, so
 * only they are drawn in the warning colour; a suggestion is dashed, a built-in value is info.
 */
type NeedKind = 'ready' | 'needs' | 'choose' | 'suggested' | 'fallback';

const NEED_KIND_WORD: Record<NeedKind, string> = {
  ready: 'Ready',
  needs: 'Needs you',
  choose: 'Choose',
  suggested: 'Suggested',
  fallback: 'Built-in',
};

const NEED_KIND_STYLE: Record<
  NeedKind,
  { icon: typeof CheckCircle2; text: string; icon_: string }
> = {
  ready: { icon: CheckCircle2, text: 'text-muted-foreground', icon_: 'text-success-foreground' },
  needs: {
    icon: AlertTriangle,
    text: 'font-medium text-warning-foreground',
    icon_: 'text-warning-foreground',
  },
  choose: {
    icon: AlertTriangle,
    text: 'font-medium text-warning-foreground',
    icon_: 'text-warning-foreground',
  },
  suggested: {
    icon: Lightbulb,
    text: 'text-suggested-foreground',
    icon_: 'text-suggested-foreground',
  },
  fallback: { icon: Info, text: 'text-info-foreground', icon_: 'text-info-foreground' },
};

/** What one input or setting row says under its menu, and how its dot looks. */
interface NeedState {
  /** The menu's chosen entry. */
  value: string;
  kind: NeedKind;
  text: string;
  /** Why the row says what it says: shown on hover and focus. */
  why?: string;
  dot: 'filled' | 'open' | 'needs';
  action?: { label: string; aria: string; run: () => void };
}

const FALLBACK_WHY =
  'Nothing is linked and no value is set, so the piece uses its own built-in value. Link an output to use yours instead.';

/** The outputs that fit an input, as "Output — Model", for a row that has to choose. */
function fittingNames(map: RunMapContext, node: RunMapNodeView, target: FromTarget): string[] {
  return fromOptions(map.view, node.id, target)
    .filter((option) => option.kind === 'output' && !option.group)
    .map((option) => option.label);
}

function needState(
  node: RunMapNodeView,
  target: FromTarget,
  map: RunMapContext,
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
    const port = node.settings.find((item) => item.name === target.setting);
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
      why: `These all make what this input takes: ${fits.join('; ')}. Pick the one you mean in the menu above.`,
      dot: 'needs',
    };
  }
  return {
    value: '',
    kind: 'needs',
    text: 'Needs a source: link an output or pick a dataset on Inputs',
    why: 'No model on the map makes what this input takes. Choose a dataset in the Inputs step, or link an output from the menu above.',
    dot: 'needs',
  };
}

/** Every row a card draws, each with its state: what the card's count and the map's summary read. */
function nodeNeedKinds(node: RunMapNodeView, map: RunMapContext): NeedKind[] {
  if (!node.isFlow || !node.model) return [];
  const optionalOf = (inputId: string) =>
    Boolean(node.model?.needs?.find((need) => need.id === inputId)?.optional);
  return [
    ...node.inputs.map(
      (port) => needState(node, { input: port.id }, map, optionalOf(port.id)).kind,
    ),
    ...node.settings.map((port) => needState(node, { setting: port.name }, map, false).kind),
  ];
}

const DOT_CLASS = { filled: DOT_FILLED, open: DOT_OPEN, needs: DOT_NEEDS };

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div
      className="flex items-center px-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
      style={{ height: RUN_MAP_SECTION_HEIGHT }}
    >
      {children}
    </div>
  );
}

/** A row's state: its icon and words, with the reason on hover and keyboard focus. */
function NeedLine({ state }: { state: NeedState }) {
  const style = NEED_KIND_STYLE[state.kind];
  const Icon = style.icon;
  const words = (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1',
        state.why && 'cursor-help rounded underline decoration-dotted underline-offset-2',
      )}
      tabIndex={state.why ? 0 : undefined}
    >
      <Icon className={cn('h-3.5 w-3.5 shrink-0', style.icon_)} aria-hidden="true" />
      <span className="sr-only">{NEED_KIND_WORD[state.kind]}: </span>
      <span className="min-w-0 truncate">{state.text}</span>
    </span>
  );
  return state.why ? <Tooltip content={state.why}>{words}</Tooltip> : words;
}

function NeedRow({
  node,
  target,
  label,
  isSetting,
  optional,
}: {
  node: RunMapNodeView;
  target: FromTarget;
  label: string;
  isSetting: boolean;
  optional: boolean;
}) {
  const map = useMap();
  const { build, locked, monitor } = map;
  const handle =
    'setting' in target ? settingHandleId(target.setting) : inputHandleId(target.input);
  const plain = !node.isFlow;
  const state = needState(node, target, map, optional);
  const drag = useConnection();
  // While an output is being dragged, a target that would take it is ringed and the rest fade.
  const dragTarget = (() => {
    if (!build || !drag.inProgress || drag.fromHandle?.type !== 'source') return '';
    const accepts = !(
      'refusal' in
      connectionToLink(asConnection(drag.fromHandle, { nodeId: node.id, id: handle }), map.view)
    );
    return accepts ? 'ring-2 ring-info ring-offset-1' : 'opacity-30';
  })();
  const options = build && !plain ? fromOptions(map.view, node.id, target) : [];
  const readOnlyLine = (() => {
    if (!monitor) return null;
    const link = map.view.links.find(
      (item) => item.toId === node.id && item.targetHandle === handle,
    );
    const source = link && map.view.nodes.find((item) => item.id === link.fromId);
    return source ? `← ${source.name}` : '';
  })();
  const testSuffix = 'setting' in target ? `setting-${target.setting}` : `in-${target.input}`;
  return (
    <li
      className="relative"
      style={{ height: RUN_MAP_NEED_ROW_HEIGHT }}
      data-testid={`run-map-need-${node.id}-${testSuffix}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        id={handle}
        isConnectable={Boolean(build) && !locked}
        className={cn(
          DOT_CLASS[plain || monitor ? (state.dot === 'filled' ? 'filled' : 'open') : state.dot],
          dragTarget,
        )}
        style={{ top: RUN_MAP_NEED_DOT_Y }}
        data-dot={plain || monitor ? (state.dot === 'filled' ? 'filled' : 'open') : state.dot}
      />
      <div className="flex h-7 items-center gap-1 px-3 text-xs font-medium text-foreground">
        <span className="min-w-0 truncate" title={label}>
          {label}
        </span>
        {isSetting && <span className="font-normal text-muted-foreground">· setting</span>}
      </div>
      {monitor ? (
        <p className="h-8 truncate px-3 text-xs text-muted-foreground">{readOnlyLine}</p>
      ) : plain ? (
        <p className="px-3 text-xs text-muted-foreground">From a dataset (pick it on Inputs)</p>
      ) : (
        <>
          <div className="h-8 px-3">
            <FromSelect
              options={options}
              value={state.value}
              label={`Where ${label} of ${node.name} comes from`}
              disabled={locked || !build}
              onChoose={(option) => build?.onChooseSource(node, target, option)}
              data-testid={`run-map-from-${node.id}-${testSuffix}`}
            />
          </div>
          <p
            className={cn(
              'flex h-5 items-center gap-1 px-3 text-xs',
              NEED_KIND_STYLE[state.kind].text,
            )}
            data-testid={`run-map-line-${node.id}-${testSuffix}`}
            data-kind={state.kind}
          >
            <NeedLine state={state} />
            {state.action && (
              <>
                <span aria-hidden="true">·</span>
                <Button
                  type="button"
                  variant="link"
                  className="nodrag nopan h-auto p-0 text-xs"
                  disabled={locked}
                  aria-label={state.action.aria}
                  onClick={state.action.run}
                  onKeyDown={keepKey}
                >
                  {state.action.label}
                </Button>
              </>
            )}
          </p>
        </>
      )}
    </li>
  );
}

function MakeRow({
  node,
  index,
  label,
  title,
  feedsOne,
  blocked,
}: {
  node: RunMapNodeView;
  index: number;
  label: string;
  title: string;
  feedsOne: boolean;
  blocked: boolean;
}) {
  const { view, build, locked } = useMap();
  const feeds = view.links.some((link) => link.fromId === node.id && link.output === index);
  const isOutcome = view.outcomeEdges.some(
    (edge) => edge.fromId === node.id && edge.output === index && edge.inRun,
  );
  return (
    <li
      className="relative flex items-center justify-between gap-2 px-3 text-xs"
      style={{ height: RUN_MAP_MAKE_ROW_HEIGHT }}
      data-testid={`run-map-make-${node.id}-${index}`}
    >
      <span className="min-w-0 truncate font-medium text-foreground" title={title}>
        {label}
      </span>
      {blocked && !feeds && (
        <span className="min-w-0 truncate text-muted-foreground">
          a plain model feeds the run from one output
        </span>
      )}
      {isOutcome && <StatusBadge tone="info">Outcome</StatusBadge>}
      {!(blocked && !feeds) && (
        <Handle
          type="source"
          position={Position.Right}
          id={outputHandleId(index)}
          isConnectable={Boolean(build) && !locked}
          className={feeds || feedsOne ? DOT_FILLED : DOT_OPEN}
          style={{ top: RUN_MAP_MAKE_DOT_Y }}
        />
      )}
    </li>
  );
}

/** The card's name, badges and, on a Build card, its remove button. Shared by both kinds. */
function NodeHeader({ node, children }: { node: RunMapNodeView; children?: ReactNode }) {
  const map = useMap();
  const selected = map.selectedId === node.id;
  const progress = map.monitor?.[node.id]?.progress;
  return (
    <div className="relative overflow-hidden px-3 pt-2" style={{ height: RUN_MAP_HEAD_HEIGHT }}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-sm font-medium text-foreground">
          <button
            type="button"
            className="min-w-0 break-words text-left underline underline-offset-2 hover:text-primary"
            title={node.name}
            aria-pressed={selected}
            aria-label={`${node.name}: details`}
            onClick={() => map.onSelect(node.id)}
            onKeyDown={keepKey}
            data-testid={`run-map-select-${node.id}`}
          >
            <span className="line-clamp-1">{node.name}</span>
          </button>
          {node.missing ? (
            <StatusBadge tone="warning">Missing model</StatusBadge>
          ) : node.isFlow ? (
            <FlowBadge />
          ) : (
            <span
              className="rounded bg-sky-100 px-1.5 py-0.5 text-xs font-normal text-sky-800"
              data-testid={`thread-graph-model-badge-${node.id}`}
            >
              Model
            </span>
          )}
          {node.retired && (
            <StatusBadge tone="warning" data-testid={`run-map-retired-${node.id}`}>
              Retired
            </StatusBadge>
          )}
        </div>
        {map.build && <RemoveButton node={node} build={map.build} locked={map.locked} />}
      </div>
      <div className="mt-1 flex items-center gap-2">{children}</div>
      {progress && progress.total > 0 && (
        <div
          role="progressbar"
          aria-label={`${node.name}: ${progress.done} of ${progress.total} steps done`}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          className="absolute inset-x-0 bottom-0 h-1 bg-muted"
          data-testid={`run-map-progress-${node.id}`}
        >
          <div
            className="h-full bg-success"
            style={{ width: `${(progress.done / progress.total) * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}

function RemoveButton({
  node,
  build,
  locked,
}: {
  node: RunMapNodeView;
  build: RunMapBuildControls;
  locked: boolean;
}) {
  const reason = build.removeReason(node);
  const blocked = locked || reason !== null;
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="nodrag nopan h-7 w-7 shrink-0"
      aria-label={`Remove ${node.name} from the run`}
      aria-disabled={blocked}
      onClick={() => {
        if (!blocked) build.onRemoveNode(node);
      }}
      onKeyDown={keepKey}
      data-testid={`run-map-remove-node-${node.id}`}
    >
      <X className="h-4 w-4" aria-hidden="true" />
    </Button>
  );
  return reason ? <Tooltip content={reason}>{button}</Tooltip> : button;
}

/** Everything under the header that Build and Monitor cards share: needs, makes and notes. */
function NodeBody({ node }: { node: RunMapNodeView }) {
  const map = useMap();
  const { build } = map;
  const model = node.model;
  const optionalOf = (inputId: string) =>
    Boolean(model?.needs?.find((need) => need.id === inputId)?.optional);
  const linkedOutputs = new Set(
    map.view.links.filter((link) => link.fromId === node.id).map((link) => link.output),
  );
  const plainFeeding = node.model !== null && !node.isFlow && linkedOutputs.size > 0;
  const needRows = node.inputs.length + node.settings.length;
  const open = build?.openSettings.has(node.modelId) ?? false;
  return (
    <>
      {needRows + node.offerableSettings > 0 && <SectionLabel>Needs</SectionLabel>}
      {needRows > 0 && (
        <ul>
          {node.inputs.map((port) => (
            <NeedRow
              key={port.id}
              node={node}
              target={{ input: port.id }}
              label={port.label}
              isSetting={false}
              optional={optionalOf(port.id)}
            />
          ))}
          {node.settings.map((port) => (
            <NeedRow
              key={port.name}
              node={node}
              target={{ setting: port.name }}
              label={port.label}
              isSetting
              optional={false}
            />
          ))}
        </ul>
      )}
      {node.offerableSettings > 0 && (
        <div className="px-3" style={{ height: RUN_MAP_DISCLOSURE_HEIGHT }}>
          {build ? (
            <Button
              type="button"
              variant="ghost"
              className="nodrag nopan h-8 gap-1 px-1 text-xs"
              aria-expanded={open}
              onClick={() => build.onToggleSettings(node.modelId)}
              onKeyDown={keepKey}
              data-testid={`run-map-settings-toggle-${node.id}`}
            >
              {open ? (
                <ChevronDown className="h-4 w-4" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              )}
              Settings a link can fill ({node.offerableSettings})
            </Button>
          ) : null}
        </div>
      )}
      {node.outputs.length > 0 && <SectionLabel>Makes</SectionLabel>}
      {node.outputs.length > 0 && (
        <ul>
          {node.outputs.map((port) => (
            <MakeRow
              key={port.index}
              node={node}
              index={port.index}
              label={port.label}
              title={port.title}
              feedsOne={false}
              blocked={plainFeeding}
            />
          ))}
        </ul>
      )}
      <div className="space-y-0.5 px-3 pb-2 text-xs">
        {node.status && (
          <p
            className={cn(
              node.missing || !node.inRun ? 'text-warning-foreground' : 'text-muted-foreground',
            )}
            data-testid={`run-map-status-${node.id}`}
          >
            {node.status}
          </p>
        )}
        {node.addReason && (
          <p className="text-warning-foreground" data-testid={`run-map-add-reason-${node.id}`}>
            {node.addReason}
          </p>
        )}
        {node.hint && (
          <p className="text-muted-foreground" data-testid={`run-map-hint-${node.id}`}>
            {node.hint}
          </p>
        )}
      </div>
    </>
  );
}

function frameClass(node: RunMapNodeView, selected: boolean, run?: RunMapNodeRun) {
  return cn(
    'rounded border text-xs',
    node.missing || !node.inRun
      ? 'border-warning/60 bg-warning/10'
      : run
        ? RUN_BORDER[run.state]
        : 'border-border bg-background',
    selected && 'ring-2 ring-info',
  );
}

/** "2 need you" on a card that has rows to settle, "Ready" on one that has none. */
function ReadinessBadge({ node }: { node: RunMapNodeView }) {
  const map = useMap();
  const kinds = nodeNeedKinds(node, map);
  if (!node.inRun || kinds.length === 0) return null;
  const open = kinds.filter((kind) => kind === 'needs' || kind === 'choose').length;
  return open > 0 ? (
    <StatusBadge tone="warning" data-testid={`run-map-readiness-${node.id}`}>
      {open} {open === 1 ? 'needs' : 'need'} you
    </StatusBadge>
  ) : (
    <StatusBadge tone="success" data-testid={`run-map-readiness-${node.id}`}>
      Ready
    </StatusBadge>
  );
}

function BuildNode({ data }: NodeProps<Node<{ node: RunMapNodeView }>>) {
  const map = useMap();
  const { node } = data;
  return (
    <div
      className={frameClass(node, map.selectedId === node.id)}
      style={{ width: RUN_MAP_NODE_WIDTH, minHeight: node.height }}
      data-testid={`run-map-node-${node.id}`}
      data-in-run={node.inRun ? 'true' : 'false'}
    >
      <NodeHeader node={node}>
        <ReadinessBadge node={node} />
      </NodeHeader>
      <NodeBody node={node} />
    </div>
  );
}

function MonitorNode({ data }: NodeProps<Node<{ node: RunMapNodeView }>>) {
  const map = useMap();
  const { node } = data;
  const run = map.monitor?.[node.id];
  return (
    <div
      className={frameClass(node, map.selectedId === node.id, run)}
      style={{ width: RUN_MAP_NODE_WIDTH, minHeight: node.height }}
      data-testid={`run-map-node-${node.id}`}
      data-in-run="true"
    >
      <NodeHeader node={node}>
        {run && (
          <>
            <StatusBadge tone={RUN_TONE[run.state]} data-testid={`run-map-run-${node.id}`}>
              {run.word}
            </StatusBadge>
            {run.detail && <span className="text-xs text-muted-foreground">{run.detail}</span>}
          </>
        )}
      </NodeHeader>
      <NodeBody node={node} />
    </div>
  );
}

const nodeTypes = { runMapBuild: BuildNode, runMapMonitor: MonitorNode };

/** The handles a node will have, so its edges draw before the browser has measured it. */
function handlesFor(node: RunMapNodeView): NodeHandle[] {
  const size = 12;
  return node.handles.map((handle) => ({
    id: handle.id,
    type: handle.type,
    position: handle.type === 'target' ? Position.Left : Position.Right,
    x: handle.type === 'target' ? -size / 2 : RUN_MAP_NODE_WIDTH - size / 2,
    y: handle.y - size / 2,
    width: size,
    height: size,
  }));
}

const MARKER = { type: MarkerType.ArrowClosed, color: '#475569', width: 16, height: 16 };

export function RunMapLegend() {
  return (
    <div
      className="mt-2 flex shrink-0 flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
      data-testid="run-map-legend"
    >
      <span className="flex items-center gap-1.5">
        <span
          className="inline-block w-8 border-t-2 border-solid border-slate-600"
          aria-hidden="true"
        />
        link
      </span>
      <span className="flex items-center gap-1.5">
        <span
          className="inline-block h-3 w-3 rounded-full border-2 border-foreground bg-foreground"
          aria-hidden="true"
        />
        linked
      </span>
      <span className="flex items-center gap-1.5">
        <span
          className="inline-block h-3 w-3 rounded-full border-2 border-warning bg-warning/40"
          aria-hidden="true"
        />
        needs you
      </span>
    </div>
  );
}

const SUMMARY_ORDER: NeedKind[] = ['needs', 'choose', 'suggested', 'fallback', 'ready'];
const SUMMARY_WORDS: Record<NeedKind, (count: number) => string> = {
  ready: (count) => `${count} ready`,
  needs: (count) => `${count} ${count === 1 ? 'needs' : 'need'} you`,
  choose: (count) => `${count} to choose`,
  suggested: (count) => `${count} suggested`,
  fallback: (count) => `${count} built-in`,
};

/**
 * One line for the whole map: how many rows are ready, need the person, have a choice to make,
 * a suggestion to accept, or fall back to a built-in value. A part that asks something of the
 * person opens the first card it counts.
 */
function ReadinessSummary() {
  const map = useMap();
  const counts = new Map<NeedKind, { count: number; first: string }>();
  for (const node of map.view.nodes) {
    if (!node.inRun) continue;
    for (const kind of nodeNeedKinds(node, map)) {
      const known = counts.get(kind);
      counts.set(kind, { count: (known?.count ?? 0) + 1, first: known?.first ?? node.id });
    }
  }
  if (counts.size === 0) return null;
  return (
    <div
      className="mb-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm"
      data-testid="run-map-readiness"
    >
      {SUMMARY_ORDER.flatMap((kind) => {
        const item = counts.get(kind);
        if (!item) return [];
        const style = NEED_KIND_STYLE[kind];
        const Icon = style.icon;
        const words = (
          <>
            <Icon className={cn('h-4 w-4', style.icon_)} aria-hidden="true" />
            {SUMMARY_WORDS[kind](item.count)}
          </>
        );
        return kind === 'ready' ? (
          <span key={kind} className="flex items-center gap-1 text-muted-foreground">
            {words}
          </span>
        ) : (
          <Button
            key={kind}
            type="button"
            variant="link"
            className={cn('h-auto gap-1 p-0 text-sm', style.text)}
            onClick={() => {
              if (map.selectedId !== item.first) map.onSelect(item.first);
            }}
            data-testid={`run-map-readiness-${kind}`}
          >
            {words}
          </Button>
        );
      })}
    </div>
  );
}

/** "Desired outcome X", then whether a model on the map makes it. */
function OutcomeStrip({ view, label }: { view: RunMapView; label: string | null | undefined }) {
  if (!view.outcome) return null;
  const makers = view.outcomeEdges
    .filter((edge) => edge.inRun)
    .map((edge) => view.nodes.find((node) => node.id === edge.fromId)?.name)
    .filter((name): name is string => Boolean(name));
  const names = [...new Set(makers)];
  return (
    <div
      className="mb-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm"
      data-testid="run-map-outcome"
    >
      <span className="flex items-center gap-1.5 text-foreground">
        <Target className="h-4 w-4" aria-hidden="true" />
        Desired outcome <strong>{label ?? 'set on this sub-task'}</strong>
      </span>
      {view.outcome.reached ? (
        <span className="flex items-center gap-1 text-success-foreground">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          {names.join(', ')} makes it
        </span>
      ) : (
        <span className="text-warning-foreground" data-testid="run-map-outcome-unreached">
          No model on the map makes it yet
        </span>
      )}
    </div>
  );
}

const FIT_OPTIONS = { padding: 0.1, minZoom: 0.1, maxZoom: 1 };

/**
 * Refits the view when the set of models on the map changes or the canvas is resized. A link
 * change keeps the viewport, so saving a link does not move what the user is looking at.
 */
function FitOnChange({
  nodeIds,
  containerRef,
}: {
  nodeIds: string;
  containerRef: RefObject<HTMLDivElement | null>;
}) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const frame = requestAnimationFrame(() => void fitView(FIT_OPTIONS));
    return () => cancelAnimationFrame(frame);
  }, [fitView, nodeIds]);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => void fitView(FIT_OPTIONS));
    });
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [fitView, containerRef]);
  return null;
}

/** Puts every slid card back where the layout has it, and fits the view. */
function RearrangeButton({ moved, onReset }: { moved: boolean; onReset: () => void }) {
  const { fitView } = useReactFlow();
  return (
    <Panel position="top-right">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="gap-1 bg-background"
        disabled={!moved}
        onClick={() => {
          onReset();
          requestAnimationFrame(() => void fitView(FIT_OPTIONS));
        }}
        data-testid="run-map-rearrange"
      >
        <LayoutGrid className="h-4 w-4" aria-hidden="true" />
        Rearrange
      </Button>
    </Panel>
  );
}

export function RunMap(
  props: RunMapContext & {
    /** Fill the height the parent gives instead of sizing from the layout (Build workspace). */
    fill?: boolean;
    outcomeLabel?: string | null;
    /** Drawn under the outcome strip: the status line and the like. */
    notice?: ReactNode;
    onCancel?: () => void;
    /** Take every node whose model left the thread off the map in one save. */
    onRemoveMissing?: () => void;
  },
) {
  const { view, outcomeLabel, notice, onCancel, onRemoveMissing, locked, monitor, build, fill } =
    props;
  const canvasRef = useRef<HTMLDivElement>(null);
  // Cards the person slid aside to see what is underneath. Rearrange puts them back.
  const [moved, setMoved] = useState<MovedCards>({});
  const nodeIds = view.nodes
    .map((node) => node.id)
    .sort()
    .join('|');
  const missingNames = view.nodes.filter((node) => node.missing).map((node) => node.name);
  const nodeType = monitor ? 'runMapMonitor' : 'runMapBuild';
  const interactive = import.meta.env.MODE !== 'test';

  const flowNodes: Node[] = view.nodes.map((node) => ({
    id: node.id,
    type: nodeType,
    position: moved[node.id] ?? { x: node.x, y: node.y },
    data: { node },
    width: RUN_MAP_NODE_WIDTH,
    height: node.height,
    initialWidth: RUN_MAP_NODE_WIDTH,
    initialHeight: node.height,
    handles: handlesFor(node),
    // Sliding a card is for looking. The test DOM cannot run the drag (it has no window on events).
    draggable: interactive,
    // A node that is not selectable has pointer events switched off, and its controls must work.
    selectable: true,
    connectable: Boolean(build) && !locked,
    focusable: false,
  }));

  const flowEdges: Edge[] = view.links.map((link) => ({
    id: `link-${link.index}`,
    ...(monitor
      ? {
          className: hasProduced(monitor[link.fromId])
            ? 'run-map-edge-solid'
            : 'run-map-edge-dashed',
        }
      : {}),
    source: link.fromId,
    sourceHandle: outputHandleId(link.output),
    target: link.toId,
    targetHandle: link.targetHandle,
    markerEnd: MARKER,
    style: {
      stroke: '#475569',
      strokeWidth: 2,
      ...(monitor && !hasProduced(monitor[link.fromId]) ? { strokeDasharray: '6 4' } : {}),
    },
    focusable: false,
  }));

  // Connecting is on for a writable Build map only; Monitor and a locked map stay inert.
  const connectable = Boolean(build) && !locked && !monitor;
  const handlers = build && connectable ? connectionHandlers(view, build) : null;
  return (
    <MapContext.Provider value={props}>
      <OutcomeStrip view={view} label={outcomeLabel} />
      {build && !monitor && <ReadinessSummary />}
      {notice}
      {onRemoveMissing && monitor === undefined && missingNames.length > 0 && (
        <div
          className="mb-2 flex flex-wrap items-center gap-2 text-sm"
          data-testid="run-map-missing"
        >
          <span className="text-foreground">
            Not on this sub-task any more: {missingNames.join(', ')}.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={onRemoveMissing}
            data-testid="run-map-remove-missing"
          >
            Remove missing models
          </Button>
        </div>
      )}
      {view.nodes.length === 0 ? (
        <p
          className="rounded border border-dashed border-border bg-background p-6 text-center text-sm text-muted-foreground"
          data-testid="run-map-empty"
        >
          Add a model from the list to start.
        </p>
      ) : (
        <div
          ref={canvasRef}
          className={
            fill
              ? 'min-h-[420px] flex-1 rounded border border-border bg-background'
              : 'rounded border border-border bg-background'
          }
          style={fill ? undefined : { height: Math.min(900, Math.max(480, view.height)) }}
          data-testid="run-map-canvas"
          onKeyDown={(event) => {
            if (event.key === 'Escape') onCancel?.();
          }}
        >
          <ReactFlow
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={nodeTypes}
            fitView
            minZoom={0.1}
            fitViewOptions={{ padding: 0.1, minZoom: 0.1, maxZoom: 1 }}
            nodesDraggable={interactive}
            onNodesChange={(changes) => setMoved((current) => applyCardMoves(current, changes))}
            nodesConnectable={connectable}
            isValidConnection={handlers?.isValidConnection}
            onConnect={handlers?.onConnect}
            onConnectEnd={handlers?.onConnectEnd}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            panOnDrag={interactive}
            zoomOnScroll={false}
            preventScrolling={false}
            zoomOnDoubleClick={false}
            proOptions={{ hideAttribution: true }}
            aria-label="Run map"
          >
            <Background variant={BackgroundVariant.Dots} gap={16} size={1.2} color="#cbd5e1" />
            <Controls showInteractive={false} position="bottom-left" />
            <FitOnChange nodeIds={nodeIds} containerRef={canvasRef} />
            <RearrangeButton moved={Object.keys(moved).length > 0} onReset={() => setMoved({})} />
          </ReactFlow>
        </div>
      )}
      {build && view.nodes.length >= 2 && (
        <p className="mt-2 shrink-0 text-xs text-muted-foreground" data-testid="run-map-drag-hint">
          Filled dot = linked. Change a source with an input&apos;s From menu, or drag from an
          output dot to an input dot. Drag a card to slide it aside; Rearrange puts them back.
        </p>
      )}
    </MapContext.Provider>
  );
}

const ignore = () => {};

/**
 * The Run map of a run, as Monitor shows it: the same cards and links as the map the user built,
 * read-only, each card with how its model is doing. Choosing a name reports its id.
 */
export function RunMapMonitor({
  view,
  runs,
  selectedId,
  onSelect,
  outcomeLabel,
}: {
  view: RunMapView;
  runs: Record<string, RunMapNodeRun>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  outcomeLabel?: string | null;
}) {
  return (
    <RunMap
      view={view}
      locked
      monitor={runs}
      onSelect={onSelect}
      selectedId={selectedId}
      outcomeLabel={outcomeLabel}
      onCancel={ignore}
    />
  );
}
