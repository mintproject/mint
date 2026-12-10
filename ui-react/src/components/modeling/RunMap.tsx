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
import { CheckCircle2, Layers, LayoutGrid, Target, X } from 'lucide-react';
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
import { UpdateModelButton } from '@/components/modeling/UpdateModelButton';
import { Button } from '@/components/ui/button';
import type { UpdateTarget } from '@/hooks/useRetiredConfigurationIds';
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge';
import { Tooltip } from '@/components/ui/tooltip';
import {
  RUN_MAP_HEAD_HEIGHT,
  RUN_MAP_MAKE_ROW_HEIGHT,
  RUN_MAP_NEED_DOT_Y,
  RUN_MAP_NEED_ROW_HEIGHT,
  RUN_MAP_NODE_WIDTH,
  RUN_MAP_SECTION_HEIGHT,
  RUN_MAP_MAKE_DOT_Y,
  connectionToLink,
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
import {
  ATTENTION_KINDS,
  NEED_KIND_STYLE,
  NEED_KIND_WORD,
  needState,
  nodeNeedKinds,
  sharedGroupOf,
  nodeNeedRows,
  optionalInput,
  type NeedKind,
} from './runMapNeeds';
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
  /** The dataset id each of those inputs reads, by `chosenKey(model, input)`, when known. */
  datasetIds?: ReadonlyMap<string, string>;
  /** `chosenKey(model, input)` of optional inputs left empty on purpose. */
  emptyInputs: ReadonlySet<string>;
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
  /** Where a retired node's update leads, or null. Absent: no Update button is drawn. */
  updateTarget?: (node: RunMapNodeView) => UpdateTarget | null;
  onUpdateNode?: (node: RunMapNodeView) => void;
}

interface RunMapContext {
  view: RunMapView;
  /** The map cannot be changed right now: a save is in flight, or the user may not write. */
  locked: boolean;
  selectedId: string | null;
  /**
   * Choose a card. `port` is the handle id of the input or setting row that was chosen, so the
   * side panel can open that row's details.
   */
  onSelect: (id: string, port?: string) => void;
  /** The handle id of the row whose details the side panel shows, on the selected card. */
  focusedPort?: string | null;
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

/**
 * One input or setting of a card: its dot, its name and the icon of its state. The row is a
 * button that opens the card's details at this row, where its source is chosen; the state's words
 * and reason are on hover and keyboard focus.
 */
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
  const showState = Boolean(build) && !monitor && !plain;
  const shared =
    showState && 'input' in target ? sharedGroupOf(map.view, node, target.input) : undefined;
  const style = NEED_KIND_STYLE[state.kind];
  const Icon = style.icon;
  const dot = plain || monitor ? (state.dot === 'filled' ? 'filled' : 'open') : state.dot;
  const testSuffix = 'setting' in target ? `setting-${target.setting}` : `in-${target.input}`;
  const focused = map.selectedId === node.id && map.focusedPort === handle;
  const monitorSource = (() => {
    if (!monitor) return null;
    const link = map.view.links.find(
      (item) => item.toId === node.id && item.targetHandle === handle,
    );
    return link ? (map.view.nodes.find((item) => item.id === link.fromId)?.name ?? null) : null;
  })();
  const tip = showState
    ? `${label}: ${state.text}${state.why ? `. ${state.why}` : ''}`
    : plain && build
      ? `${label}: from a dataset (pick it on Inputs)`
      : label;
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
        className={cn(DOT_CLASS[dot], dragTarget)}
        style={{ top: RUN_MAP_NEED_DOT_Y }}
        data-dot={dot}
      />
      {monitor ? (
        <div className="flex h-full min-w-0 items-center gap-1 px-3 text-xs">
          <span className="min-w-0 truncate font-medium text-foreground">{label}</span>
          {monitorSource && (
            <span className="min-w-0 shrink truncate text-muted-foreground">← {monitorSource}</span>
          )}
        </div>
      ) : (
        <Tooltip content={tip}>
          <button
            type="button"
            className={cn(
              'nodrag nopan flex h-full w-full min-w-0 items-center gap-1 rounded-sm px-3 text-left text-xs hover:bg-muted',
              focused && 'bg-info/10',
            )}
            aria-label={
              showState ? `${label}: ${NEED_KIND_WORD[state.kind]}. ${state.text}` : label
            }
            onClick={() => map.onSelect(node.id, handle)}
            onKeyDown={keepKey}
            data-testid={`run-map-line-${node.id}-${testSuffix}`}
            data-kind={showState ? state.kind : undefined}
          >
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{label}</span>
            {isSetting && <span className="shrink-0 text-muted-foreground">setting</span>}
            {shared && (
              <Layers
                className="h-3.5 w-3.5 shrink-0 text-info-foreground"
                aria-hidden="true"
                data-testid={`run-map-shared-${node.id}-${testSuffix}`}
              />
            )}
            {showState && (
              <Icon className={cn('h-3.5 w-3.5 shrink-0', style.icon_)} aria-hidden="true" />
            )}
          </button>
        </Tooltip>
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
      <Tooltip
        content={
          blocked && !feeds ? `${title}. A plain model feeds the run from one output.` : title
        }
      >
        <span
          className={cn(
            'min-w-0 truncate font-medium',
            blocked && !feeds ? 'text-muted-foreground' : 'text-foreground',
          )}
          tabIndex={0}
        >
          {label}
        </span>
      </Tooltip>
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
      <div className="flex items-start justify-between gap-1">
        <div className="min-w-0 text-sm font-medium leading-tight text-foreground">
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
            <span className="line-clamp-2">{node.name}</span>
          </button>
        </div>
        {map.build && <RemoveButton node={node} build={map.build} locked={map.locked} />}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1">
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
        {node.retired && map.build?.updateTarget && map.build.onUpdateNode && (
          <UpdateModelButton
            name={node.name}
            target={map.build.updateTarget(node)}
            disabled={map.locked}
            onClick={() => map.build?.onUpdateNode?.(node)}
            testId={`run-map-update-${node.id}`}
          />
        )}
        {children}
      </div>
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
  const linkedOutputs = new Set(
    map.view.links.filter((link) => link.fromId === node.id).map((link) => link.output),
  );
  const plainFeeding = node.model !== null && !node.isFlow && linkedOutputs.size > 0;
  const needRows = node.inputs.length + node.settings.length;
  return (
    <>
      {needRows > 0 && <SectionLabel>Needs</SectionLabel>}
      {needRows > 0 && (
        <ul>
          {node.inputs.map((port) => (
            <NeedRow
              key={port.id}
              node={node}
              target={{ input: port.id }}
              label={port.label}
              isSetting={false}
              optional={optionalInput(node, port.id)}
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
  const open = kinds.filter((kind) => ATTENTION_KINDS.has(kind)).length;
  return open > 0 ? (
    <StatusBadge tone="warning" data-testid={`run-map-readiness-${node.id}`}>
      {open} to settle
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

const SUMMARY_ORDER: NeedKind[] = ['needs', 'choose', 'check', 'suggested', 'fallback', 'ready'];
const SUMMARY_WORDS: Record<NeedKind, (count: number) => string> = {
  ready: (count) => `${count} ready`,
  needs: (count) => `${count} ${count === 1 ? 'needs' : 'need'} you`,
  choose: (count) => `${count} to choose`,
  check: (count) => `${count} to check`,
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
  const counts = new Map<NeedKind, { count: number; first: { id: string; port: string } }>();
  for (const node of map.view.nodes) {
    if (!node.inRun) continue;
    for (const row of nodeNeedRows(node, map)) {
      const known = counts.get(row.kind);
      counts.set(row.kind, {
        count: (known?.count ?? 0) + 1,
        first: known?.first ?? { id: node.id, port: row.port },
      });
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
            onClick={() => map.onSelect(item.first.id, item.first.port)}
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
          Filled dot = linked. Choose an input to see what it takes and pick its source, or drag
          from an output dot to an input dot. Drag a card to slide it aside; Rearrange puts them
          back.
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
