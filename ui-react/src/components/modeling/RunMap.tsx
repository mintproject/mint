/**
 * RunMap — every model on a thread as a node with a port per input, setting and output.
 *
 * What is drawn solid is exactly what "Run graph" runs. A model that is not in the saved graph is
 * dimmed with an "Add to run" control. The user links by choosing an output port, then an input or
 * setting port (click, click; Tab and Enter work the same, Escape cancels). Dashed edges are
 * suggestions that need a click; the dotted edges into the Outcome marker are not links.
 *
 * The component draws and reports; the section that hosts it owns the saved snapshot and every PUT.
 */
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeHandle,
  type NodeProps,
} from '@xyflow/react';
import { createContext, useContext, type KeyboardEvent, type ReactNode } from 'react';
import '@xyflow/react/dist/style.css';

import { FlowBadge } from '@/components/common/FlowBadge';
import { Button } from '@/components/ui/button';
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge';
import { displayVariable } from '@/lib/model-map';
import {
  ONE_OUTPUT_REASON,
  OUTCOME_NODE_ID,
  RUN_MAP_COLUMN_GAP,
  RUN_MAP_HEAD_HEIGHT,
  RUN_MAP_NODE_WIDTH,
  RUN_MAP_ROW_HEIGHT,
  inputHandleId,
  outputHandleId,
  settingHandleId,
  type RunMapLinkView,
  type RunMapNodeView,
  type RunMapSuggestionView,
  type RunMapView,
} from '@/lib/run-map';
import { cn } from '@/lib/utils';

/** An output the user has picked and is about to link. */
export interface PendingOutput {
  nodeId: string;
  output: number;
}

/** How one node of a graph run is doing, for the map drawn in Monitor. */
export interface RunMapNodeRun {
  state: 'waiting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped' | 'reused';
  /** The state in words: "Running", "Failed". */
  word: string;
  /** A short second line: "1 of 2 steps". */
  detail?: string;
}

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
  waiting: 'border-gray-300 bg-white',
  running: 'border-info/60 bg-info/5',
  completed: 'border-success/60 bg-success/5',
  failed: 'border-destructive/60 bg-destructive/5',
  cancelled: 'border-destructive/60 bg-destructive/5',
  skipped: 'border-gray-300 bg-white',
  reused: 'border-success/60 bg-success/5',
};

/** The input or setting a pick lands on. */
export type TargetPick = { input: string } | { setting: string };

interface RunMapActions {
  view: RunMapView;
  pending: PendingOutput | null;
  /** The map cannot be changed right now: a save is in flight, or the user may not write. */
  locked: boolean;
  onPickOutput: (node: RunMapNodeView, output: number) => void;
  onPickTarget: (node: RunMapNodeView, pick: TargetPick) => void;
  onAdd: (node: RunMapNodeView) => void;
  onRemoveNode: (node: RunMapNodeView) => void;
  onRemoveLink: (link: RunMapLinkView) => void;
  onAcceptSuggestion: (item: RunMapSuggestionView) => void;
  onSelect: (id: string) => void;
  selectedId: string | null;
  /** Take every node whose model left the thread off the map in one save. */
  onRemoveMissing?: () => void;
  /**
   * Draw a run instead of the map to edit: each node's state by node id, and nothing to add,
   * remove or link. A node with no entry has not been heard from yet.
   */
  monitor?: Record<string, RunMapNodeRun>;
}

const ActionsContext = createContext<RunMapActions | null>(null);

/**
 * The card's note on settings a link can fill, by name: an empty one is left to the flow's own
 * default, so the person should see which they could link.
 */
function settingsNote(labels: string[], count: number): string {
  const named = labels.slice(0, 3);
  const more = count - named.length;
  const list =
    named.length === 0
      ? `${count} ${count === 1 ? 'setting' : 'settings'}`
      : `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  return `A link can fill ${list}. Pick an output to link one.`;
}

function useActions(): RunMapActions {
  const actions = useContext(ActionsContext);
  if (!actions) throw new Error('RunMap parts render inside RunMap');
  return actions;
}

/** Keep Enter and Space on a control from reaching the canvas; Escape still cancels a pick. */
function keepKey(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
}

const PORT_BUTTON =
  'min-w-0 max-w-full truncate rounded border px-1.5 py-0.5 text-left text-xs disabled:cursor-not-allowed disabled:opacity-50';

function RunMapNode({ data }: NodeProps<Node<{ node: RunMapNodeView }>>) {
  const actions = useActions();
  const { node } = data;
  const { view, pending, locked } = actions;
  const selected = actions.selectedId === node.id;
  const linkedOutputs = new Set(
    view.links.filter((link) => link.fromId === node.id).map((link) => link.output),
  );
  const plainFeeding = node.model !== null && !node.isFlow && linkedOutputs.size > 0;
  const rowStyle = { height: RUN_MAP_ROW_HEIGHT };
  const monitoring = actions.monitor !== undefined;
  const run = actions.monitor?.[node.id];

  return (
    <div
      className={cn(
        'rounded border text-xs',
        node.missing
          ? 'border-amber-300 bg-amber-50'
          : run
            ? RUN_BORDER[run.state]
            : 'border-gray-300 bg-white',
        !node.inRun && 'border-dashed opacity-60',
        selected && 'ring-2 ring-blue-400',
      )}
      style={{ width: RUN_MAP_NODE_WIDTH, minHeight: node.height }}
      data-testid={`run-map-node-${node.id}`}
      data-in-run={node.inRun ? 'true' : 'false'}
    >
      <div className="overflow-hidden px-3 py-2" style={{ height: RUN_MAP_HEAD_HEIGHT }}>
        <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">
          {node.missing ? 'Missing model' : 'Model'}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1 font-medium text-gray-900">
          <button
            type="button"
            className="line-clamp-2 min-w-0 break-words text-left underline-offset-2 hover:underline"
            title={node.name}
            aria-pressed={selected}
            onClick={() => actions.onSelect(node.id)}
            onKeyDown={keepKey}
            data-testid={`run-map-select-${node.id}`}
          >
            {node.name}
          </button>
          {node.isFlow && !node.missing && <FlowBadge />}
          {node.retired && (
            <StatusBadge tone="warning" data-testid={`run-map-retired-${node.id}`}>
              Retired
            </StatusBadge>
          )}
          {!node.isFlow && (
            <span
              className="rounded bg-sky-100 px-1.5 py-0.5 text-xs font-normal text-sky-800"
              data-testid={`thread-graph-model-badge-${node.id}`}
            >
              Model
            </span>
          )}
        </div>
        <div className="mt-1 flex items-center gap-2">
          {node.status && !node.missing && (
            <span className="text-xs text-gray-600" data-testid={`run-map-status-${node.id}`}>
              {node.status}
            </span>
          )}
          {run && (
            <>
              <StatusBadge tone={RUN_TONE[run.state]} data-testid={`run-map-run-${node.id}`}>
                {run.word}
              </StatusBadge>
              {run.detail && <span className="text-xs text-muted-foreground">{run.detail}</span>}
            </>
          )}
          {!monitoring && !node.inRun && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={locked || node.addReason !== null}
              aria-label={`Add ${node.name} to run`}
              onClick={() => actions.onAdd(node)}
              onKeyDown={keepKey}
              data-testid={`run-map-add-${node.id}`}
            >
              Add to run
            </Button>
          )}
          {!monitoring && node.inRun && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={locked || node.removeReason !== null}
              aria-label={`Remove ${node.name} from run`}
              onClick={() => actions.onRemoveNode(node)}
              onKeyDown={keepKey}
              data-testid={`run-map-remove-node-${node.id}`}
            >
              Remove from run
            </Button>
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-x-3 px-3 pb-2 pt-2">
        <ul className="min-w-0">
          {node.inputs.map((port) => (
            <li key={port.id} className="relative flex flex-col justify-center" style={rowStyle}>
              <Handle
                type="target"
                position={Position.Left}
                id={inputHandleId(port.id)}
                isConnectable={false}
                className="!h-2 !w-2 !border-gray-500 !bg-white"
              />
              <button
                type="button"
                className={cn(PORT_BUTTON, 'border-gray-300 bg-white')}
                disabled={!pending || locked}
                aria-label={`Input ${port.label} of ${node.name}`}
                title={pending ? port.title : `${port.title}\nPick an output first`}
                onClick={() => actions.onPickTarget(node, { input: port.id })}
                onKeyDown={keepKey}
                data-testid={`run-map-in-${node.id}-${port.id}`}
              >
                {port.label}
              </button>
              {node.inRun && !port.linked && (
                <span className="truncate text-xs text-gray-500">
                  not linked: the thread&apos;s data supplies it
                </span>
              )}
            </li>
          ))}
          {node.settings.map((port) => (
            <li key={port.name} className="relative flex flex-col justify-center" style={rowStyle}>
              <Handle
                type="target"
                position={Position.Left}
                id={settingHandleId(port.name)}
                isConnectable={false}
                className="!h-2 !w-2 !border-gray-500 !bg-white"
              />
              <button
                type="button"
                className={cn(PORT_BUTTON, 'border-gray-300 bg-gray-50')}
                disabled={!pending || locked}
                aria-label={`Setting ${port.label} of ${node.name}`}
                title={pending ? port.label : `${port.label}\nPick an output first`}
                onClick={() => actions.onPickTarget(node, { setting: port.name })}
                onKeyDown={keepKey}
                data-testid={`run-map-setting-${node.id}-${port.name}`}
              >
                {port.label}
              </button>
              <span className="text-xs text-gray-500">setting</span>
            </li>
          ))}
        </ul>
        <ul className="min-w-0">
          {node.outputs.map((port) => {
            const here = pending?.nodeId === node.id && pending.output === port.index;
            const blocked = plainFeeding && !linkedOutputs.has(port.index);
            return (
              <li
                key={port.index}
                className="relative flex flex-col items-end justify-center"
                style={rowStyle}
              >
                <button
                  type="button"
                  className={cn(
                    PORT_BUTTON,
                    here ? 'border-blue-500 bg-blue-100' : 'border-gray-300 bg-white',
                  )}
                  disabled={locked || blocked}
                  aria-pressed={here}
                  aria-label={`Output ${port.label} of ${node.name}`}
                  title={port.title}
                  onClick={() => actions.onPickOutput(node, port.index)}
                  onKeyDown={keepKey}
                  data-testid={`run-map-out-${node.id}-${port.index}`}
                >
                  {port.label}
                </button>
                {blocked && (
                  <span className="truncate text-xs text-gray-500">{ONE_OUTPUT_REASON}</span>
                )}
                <Handle
                  type="source"
                  position={Position.Right}
                  id={outputHandleId(port.index)}
                  isConnectable={false}
                  className="!h-2 !w-2 !border-gray-500 !bg-white"
                />
              </li>
            );
          })}
        </ul>
      </div>
      <div className="space-y-0.5 px-3 pb-2 text-xs">
        {node.hiddenSettings > 0 && !pending && (
          <p className="text-gray-600" data-testid={`run-map-settings-note-${node.id}`}>
            {settingsNote(node.hiddenSettingLabels, node.hiddenSettings)}
          </p>
        )}
        {node.missing && node.status && <p className="text-amber-800">{node.status}</p>}
        {node.addReason && (
          <p className="text-amber-800" data-testid={`run-map-add-reason-${node.id}`}>
            {node.addReason}
          </p>
        )}
        {node.removeReason && (
          <p className="text-gray-600" data-testid={`run-map-remove-reason-${node.id}`}>
            {node.removeReason}
          </p>
        )}
        {node.hint && (
          <p className="text-gray-600" data-testid={`run-map-hint-${node.id}`}>
            {node.hint}
          </p>
        )}
      </div>
    </div>
  );
}

function OutcomeNode({ data }: NodeProps<Node<{ label: string; reached: boolean }>>) {
  return (
    <div
      className="rounded border border-dotted border-gray-500 bg-white px-3 py-2 text-xs"
      style={{ width: 200 }}
      data-testid="run-map-outcome"
    >
      <Handle
        type="target"
        position={Position.Left}
        id="outcome-in"
        isConnectable={false}
        className="!h-2 !w-2 !border-gray-500 !bg-white"
      />
      <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Outcome</div>
      <div className="font-medium text-gray-900">{data.label}</div>
      <p className="text-xs text-gray-600">would satisfy the outcome (not a link)</p>
      {!data.reached && (
        <p className="mt-1 text-xs text-amber-800" data-testid="run-map-outcome-unreached">
          No model in this run produces it.
        </p>
      )}
    </div>
  );
}

interface EdgeData extends Record<string, unknown> {
  variant: 'saved' | 'suggestion' | 'outcome';
  link?: RunMapLinkView;
  suggestion?: RunMapSuggestionView;
  label?: string;
  fromName?: string;
  toName?: string;
}

function RunMapEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  data,
}: EdgeProps<Edge<EdgeData>>) {
  const actions = useActions();
  const [path] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    curvature: 0.25,
  });
  // The chip sits in the gap just right of the source column, never over a node card.
  const span = targetX - sourceX;
  const labelX = span > RUN_MAP_COLUMN_GAP ? sourceX + RUN_MAP_COLUMN_GAP / 2 : sourceX + span / 2;
  const labelY = sourceY + (targetY - sourceY) * (span > 0 ? (labelX - sourceX) / span : 0.5);
  const variant = data?.variant ?? 'saved';
  const style =
    variant === 'saved'
      ? { stroke: '#475569', strokeWidth: 2 }
      : variant === 'suggestion'
        ? { stroke: '#2563eb', strokeWidth: 2, strokeDasharray: '7 5' }
        : { stroke: '#64748b', strokeWidth: 2, strokeDasharray: '2 5' };
  const chip = (children: ReactNode) => (
    <EdgeLabelRenderer>
      <div
        className="nodrag nopan absolute z-10 flex max-w-[200px] items-center gap-1 rounded border border-slate-200 bg-white/95 px-1.5 py-0.5 text-xs font-medium text-slate-700 shadow-sm"
        style={{
          pointerEvents: 'all',
          transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
        }}
      >
        {children}
      </div>
    </EdgeLabelRenderer>
  );
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={variant === 'outcome' ? undefined : markerEnd}
        style={style}
      />
      {variant === 'saved' &&
        data?.link &&
        chip(
          <>
            <span className="truncate" title={data.label}>
              {data.label}
            </span>
            {!actions.monitor && (
              <button
                type="button"
                className="rounded border border-gray-300 px-1 text-xs disabled:opacity-50"
                disabled={actions.locked}
                aria-label={`Remove link ${data.label} from ${data.fromName} to ${data.toName}`}
                onClick={() => data.link && actions.onRemoveLink(data.link)}
                data-testid={`run-map-remove-link-${data.link.index}`}
              >
                Remove
              </button>
            )}
          </>,
        )}
      {variant === 'suggestion' &&
        data?.suggestion &&
        chip(
          <>
            <span className="truncate" title={data.label}>
              Suggested: {data.label}
            </span>
            <button
              type="button"
              className="rounded border border-blue-300 px-1 text-xs text-blue-800 disabled:opacity-50"
              disabled={actions.locked}
              aria-label={`Add suggested link ${data.label} from ${data.fromName} to ${data.toName}`}
              onClick={() => data.suggestion && actions.onAcceptSuggestion(data.suggestion)}
              data-testid={`run-map-accept-${data.suggestion.id}`}
            >
              Add link
            </button>
          </>,
        )}
    </>
  );
}

const nodeTypes = { runMapNode: RunMapNode, runMapOutcome: OutcomeNode };
const edgeTypes = { runMapEdge: RunMapEdge };

/** The handles a node will have, so its edges draw before the browser has measured it. */
function handlesFor(node: RunMapNodeView): NodeHandle[] {
  const base = RUN_MAP_HEAD_HEIGHT + 8;
  const at = (row: number) => base + row * RUN_MAP_ROW_HEIGHT + RUN_MAP_ROW_HEIGHT / 2 - 4;
  const left = [
    ...node.inputs.map((port) => inputHandleId(port.id)),
    ...node.settings.map((port) => settingHandleId(port.name)),
  ].map((id, row) => ({
    id,
    type: 'target' as const,
    position: Position.Left,
    x: -4,
    y: at(row),
    width: 8,
    height: 8,
  }));
  const right = node.outputs.map((port, row) => ({
    id: outputHandleId(port.index),
    type: 'source' as const,
    position: Position.Right,
    x: RUN_MAP_NODE_WIDTH - 4,
    y: at(row),
    width: 8,
    height: 8,
  }));
  return [...left, ...right];
}

const MARKER = { type: MarkerType.ArrowClosed, color: '#475569', width: 16, height: 16 };

function LegendLine({ className, children }: { className: string; children: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={cn('inline-block w-8 border-t-2', className)} aria-hidden="true" />
      {children}
    </span>
  );
}

export function RunMapLegend() {
  return (
    <div
      className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600"
      data-testid="run-map-legend"
    >
      <LegendLine className="border-solid border-slate-600">solid = in the run</LegendLine>
      <LegendLine className="border-dashed border-blue-600">dashed = suggestion</LegendLine>
      <LegendLine className="border-dotted border-slate-500">dotted = outcome</LegendLine>
      <span className="flex items-center gap-1.5">
        <span
          className="inline-block h-3 w-5 rounded border border-dashed border-gray-400 bg-white opacity-60"
          aria-hidden="true"
        />
        dimmed = not in the run
      </span>
    </div>
  );
}

/** The contracts of the chosen node: its inputs, outputs and formats. */
export function RunMapDetails({ node }: { node: RunMapNodeView }) {
  const model = node.model;
  return (
    <aside
      className="mt-2 rounded border border-blue-200 bg-blue-50/50 p-3 text-xs"
      data-testid="run-map-details"
    >
      <div className="font-semibold text-blue-950">{node.name}</div>
      {node.missing && (
        <p className="mt-1 text-amber-800">
          This model is not part of the thread, so the graph cannot run until it is removed from the
          graph or added back to the thread.
        </p>
      )}
      {model?.description && <p className="mt-1 text-gray-700">{model.description}</p>}
      {model && (
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <div>
            <div className="font-medium">Inputs</div>
            <ul className="mt-1 space-y-1">
              {(model.needs ?? []).length === 0 && <li className="text-gray-500">none declared</li>}
              {(model.needs ?? []).map((input, index) => (
                <li key={input.id ?? `${input.name}-${index}`}>
                  {input.varLabels[0] ?? input.name}
                  {input.optional && <span className="text-gray-500"> · optional</span>}
                  {input.varIds[0] && (
                    <code className="block break-all text-xs text-gray-500">{input.varIds[0]}</code>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <div className="font-medium">Outputs</div>
            <ul className="mt-1 space-y-1">
              {(model.outputContracts ?? []).length === 0 && (
                <li className="text-gray-500">none declared</li>
              )}
              {(model.outputContracts ?? []).map((output, index) => (
                <li key={`${output.id}-${index}`}>
                  {displayVariable(output.id, output.label, output.format)}
                  {output.format && <span className="text-gray-500"> · {output.format}</span>}
                  {output.id && (
                    <code className="block break-all text-xs text-gray-500">{output.id}</code>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {node.hint && <p className="mt-2 text-gray-600">{node.hint}</p>}
    </aside>
  );
}

export function RunMap(
  props: RunMapActions & { outcomeLabel?: string | null; onCancel: () => void },
) {
  const { view, outcomeLabel, onCancel, onRemoveMissing, locked, monitor } = props;
  const missingNames = view.nodes.filter((node) => node.missing).map((node) => node.name);
  const byId = new Map(view.nodes.map((node) => [node.id, node]));
  const nameOf = (id: string) => byId.get(id)?.name ?? id;

  const flowNodes: Node[] = view.nodes.map((node) => ({
    id: node.id,
    type: 'runMapNode',
    position: { x: node.x, y: node.y },
    data: { node },
    width: RUN_MAP_NODE_WIDTH,
    height: node.height,
    initialWidth: RUN_MAP_NODE_WIDTH,
    initialHeight: node.height,
    handles: handlesFor(node),
    draggable: false,
    // A node that is not selectable has pointer events switched off, and its ports must be clickable.
    selectable: true,
    connectable: false,
    focusable: false,
  }));
  if (view.outcome) {
    flowNodes.push({
      id: OUTCOME_NODE_ID,
      type: 'runMapOutcome',
      position: { x: view.outcome.x, y: view.outcome.y },
      data: { label: outcomeLabel ?? 'Desired outcome', reached: view.outcome.reached },
      width: 200,
      height: 96,
      initialWidth: 200,
      initialHeight: 96,
      handles: [
        {
          id: 'outcome-in',
          type: 'target',
          position: Position.Left,
          x: -4,
          y: 40,
          width: 8,
          height: 8,
        },
      ],
      draggable: false,
      selectable: true,
      connectable: false,
      focusable: false,
    });
  }

  const flowEdges: Edge<EdgeData>[] = [
    ...view.links.map(
      (link): Edge<EdgeData> => ({
        id: `link-${link.index}`,
        type: 'runMapEdge',
        source: link.fromId,
        sourceHandle: outputHandleId(link.output),
        target: link.toId,
        targetHandle: link.targetHandle,
        markerEnd: MARKER,
        focusable: false,
        data: {
          variant: 'saved',
          link,
          label: link.label,
          fromName: nameOf(link.fromId),
          toName: nameOf(link.toId),
        },
      }),
    ),
    ...view.suggestions.map(
      (item): Edge<EdgeData> => ({
        id: `suggestion-${item.id}`,
        type: 'runMapEdge',
        source: item.fromId,
        sourceHandle: outputHandleId(item.suggestion.from.output),
        target: item.toId,
        targetHandle: item.targetHandle,
        markerEnd: { ...MARKER, color: '#2563eb' },
        focusable: false,
        data: {
          variant: 'suggestion',
          suggestion: item,
          label: item.suggestion.label,
          fromName: nameOf(item.fromId),
          toName: nameOf(item.toId),
        },
      }),
    ),
    ...view.outcomeEdges.map(
      (edge): Edge<EdgeData> => ({
        id: edge.id,
        type: 'runMapEdge',
        source: edge.fromId,
        sourceHandle: outputHandleId(edge.output),
        target: OUTCOME_NODE_ID,
        targetHandle: 'outcome-in',
        focusable: false,
        data: { variant: 'outcome' },
      }),
    ),
  ];

  const interactive = import.meta.env.MODE !== 'test';
  const shape = view.nodes.map((node) => `${node.id}@${node.x},${node.y},${node.height}`).join('|');
  return (
    <ActionsContext.Provider value={props}>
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
      <div
        className="rounded border border-gray-200 bg-white"
        style={{ height: Math.min(900, Math.max(480, view.height)) }}
        data-testid="run-map-canvas"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel();
        }}
      >
        <ReactFlow
          key={shape}
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          minZoom={0.1}
          fitViewOptions={{ padding: 0.1, minZoom: 0.1, maxZoom: 1 }}
          nodesDraggable={false}
          nodesConnectable={false}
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
        </ReactFlow>
      </div>
    </ActionsContext.Provider>
  );
}

const ignore = () => {};

/**
 * The Run map of a run, as Monitor shows it: the same boxes, ports and links as the map the
 * user built, each box with how its model is doing. Choosing a box reports its id.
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
      pending={null}
      locked
      monitor={runs}
      onPickOutput={ignore}
      onPickTarget={ignore}
      onAdd={ignore}
      onRemoveNode={ignore}
      onRemoveLink={ignore}
      onAcceptSuggestion={ignore}
      onSelect={onSelect}
      selectedId={selectedId}
      outcomeLabel={outcomeLabel}
      onCancel={ignore}
    />
  );
}
