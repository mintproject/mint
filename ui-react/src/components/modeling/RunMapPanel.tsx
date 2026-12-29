/**
 * RunMapPanel — the side panel of the Build map: what the chosen model does, each input and
 * setting with what it takes and the sources it can take (where a source is chosen), what it
 * makes, how it is reused, the edits recorded on its outputs, and Remove from run. The contract
 * detail (standard-variable ids and formats) sits behind "Show variable ids".
 *
 * It draws and reports; the section that hosts it owns the saved graph and every save.
 */
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

import { FlowBadge } from '@/components/common/FlowBadge';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { displayVariable } from '@/lib/model-map';
import { ioDisplayName } from '@/lib/variable-names';
import type { ThreadGraph, ThreadGraphEdit, ThreadGraphReusePolicy } from '@/lib/ensemble-manager';
import {
  inputHandleId,
  settingHandleId,
  type RunMapNodeView,
  type RunMapView,
} from '@/lib/run-map';
import { ageText, reuseDefaultText } from '@/lib/thread-graph';

import type { RunMapBuildControls } from './RunMap';
import { nodeNeedRows, optionalInput, ATTENTION_KINDS } from './runMapNeeds';
import { RunMapSource } from './RunMapSources';
import { UsageNotes } from './UsageNotes';

export interface RunMapPanelProps {
  node: RunMapNodeView;
  view: RunMapView;
  graph: ThreadGraph | null;
  /** The Build map's controls: what has been chosen, and where a source choice goes. */
  build: RunMapBuildControls;
  /** The handle id of the row chosen on the card, whose details open first. */
  focusedPort?: string | null;
  /** Every control waits: a save is in flight, or the user may not write. */
  locked: boolean;
  /** Why Remove from run is unavailable, or null. */
  removeReason: string | null;
  onClose: () => void;
  onRemove: () => void;
  onReuse: (policy: '' | ThreadGraphReusePolicy) => void;
  onRemoveEdit: (edit: ThreadGraphEdit) => void;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-3">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h4>
      {children}
    </section>
  );
}

export function RunMapPanel(props: RunMapPanelProps) {
  const { node, view, graph, locked } = props;
  const [showIds, setShowIds] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const model = node.model;
  const graphNode = graph?.nodes.find((item) => item.key === node.key);
  const nameOf = (id: string) => view.nodes.find((item) => item.id === id)?.name ?? id;
  const map = { view, build: props.build };
  // The rows open in the panel: the one chosen on the card, else the first that needs the person.
  const [open, setOpen] = useState<ReadonlySet<string>>(() => {
    const first =
      props.focusedPort ??
      nodeNeedRows(node, map).find((row) => ATTENTION_KINDS.has(row.kind))?.port;
    return new Set(first ? [first] : []);
  });
  const focusedPort = props.focusedPort;
  useEffect(() => {
    if (!focusedPort) return;
    setOpen((current) => (current.has(focusedPort) ? current : new Set([...current, focusedPort])));
    document
      .querySelector(`[data-port-row="${CSS.escape(focusedPort)}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [focusedPort]);
  const toggle = (port: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(port)) next.delete(port);
      else next.add(port);
      return next;
    });

  const edits = view.links.flatMap((link) =>
    link.fromId === node.id && link.edit ? [{ link, edit: link.edit }] : [],
  );
  const removeButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-disabled={locked || props.removeReason !== null}
      onClick={() => {
        if (!locked && props.removeReason === null) props.onRemove();
      }}
      data-testid="run-map-panel-remove"
    >
      Remove from run
    </Button>
  );

  return (
    <aside
      className="min-w-0 rounded border border-border bg-background p-3 text-sm"
      aria-label={`${node.name}: details`}
      data-testid="run-map-details"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words font-semibold text-foreground">{node.name}</h3>
          <div className="mt-1 text-xs text-muted-foreground">
            {node.missing ? (
              'Missing model'
            ) : node.isFlow ? (
              <span className="inline-flex items-center gap-1">
                <FlowBadge /> a flow of pieces
              </span>
            ) : (
              'Model'
            )}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          aria-label="Close details"
          onClick={props.onClose}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
      {node.missing && (
        <p className="mt-2 text-warning-foreground">
          This model is not part of the thread, so the graph cannot run until it is removed from the
          graph or added back to the thread.
        </p>
      )}
      {model && (
        <Section title="What it does">
          <p
            className={
              model.description ? 'mt-1 text-foreground' : 'mt-1 italic text-muted-foreground'
            }
            data-testid="run-map-panel-description"
          >
            {model.description || 'No description yet.'}
          </p>
          {model.usageNotes && (
            <div className="mt-1">
              <Button
                type="button"
                variant="link"
                className="h-auto p-0 text-xs"
                aria-expanded={showNotes}
                onClick={() => setShowNotes((value) => !value)}
                data-testid="run-map-panel-notes-toggle"
              >
                {showNotes ? 'Hide how to read the results' : 'How to read the results'}
              </Button>
              {showNotes && (
                <div className="mt-1 text-foreground">
                  <UsageNotes text={model.usageNotes} />
                </div>
              )}
            </div>
          )}
        </Section>
      )}

      {model && (
        <>
          <Section title="Needs">
            {node.inputs.length + node.linkableSettings.length === 0 ? (
              <p className="mt-1 text-muted-foreground">Nothing declared</p>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                Open one to see what it takes and pick its source.
              </p>
            )}
            <ul className="mt-1 space-y-1" data-testid="run-map-panel-needs">
              {node.inputs.map((port) => {
                const handle = inputHandleId(port.id);
                return (
                  <RunMapSource
                    key={port.id}
                    node={node}
                    target={{ input: port.id }}
                    label={port.label}
                    description={port.description}
                    optional={optionalInput(node, port.id)}
                    map={map}
                    locked={locked}
                    expanded={open.has(handle)}
                    onToggle={() => toggle(handle)}
                    onChoose={(option) =>
                      props.build.onChooseSource(node, { input: port.id }, option)
                    }
                  />
                );
              })}
              {node.linkableSettings.map((port) => {
                const handle = settingHandleId(port.name);
                return (
                  <RunMapSource
                    key={port.name}
                    node={node}
                    target={{ setting: port.name }}
                    label={port.label}
                    description={port.description}
                    optional={false}
                    map={map}
                    locked={locked}
                    expanded={open.has(handle)}
                    onToggle={() => toggle(handle)}
                    onChoose={(option) =>
                      props.build.onChooseSource(node, { setting: port.name }, option)
                    }
                  />
                );
              })}
            </ul>
          </Section>

          <Section title="Makes">
            <ul className="mt-1 space-y-1" data-testid="run-map-panel-makes">
              {node.outputs.length === 0 && (
                <li className="text-muted-foreground">Nothing declared</li>
              )}
              {node.outputs.map((port) => {
                const feeds = [
                  ...new Set(
                    view.links
                      .filter((link) => link.fromId === node.id && link.output === port.index)
                      .map((link) => nameOf(link.toId)),
                  ),
                ];
                const outcome = view.outcomeEdges.some(
                  (edge) => edge.fromId === node.id && edge.output === port.index && edge.inRun,
                );
                const parts = [
                  ...(feeds.length > 0 ? [`Feeds ${feeds.join(', ')}`] : []),
                  ...(outcome ? ['The desired outcome'] : []),
                ];
                return (
                  <li key={port.index}>
                    <span className="font-medium">{port.label}</span>
                    {port.description && (
                      <span className="block text-foreground">{port.description}</span>
                    )}
                    <span className="block text-muted-foreground">
                      {parts.length > 0 ? parts.join('. ') : 'Not used by another model yet'}
                    </span>
                  </li>
                );
              })}
            </ul>
          </Section>
        </>
      )}

      {graphNode && (
        <Section title="Reuse an earlier result">
          <label className="mt-1 block">
            <span className="sr-only">Reuse for {node.name}</span>
            <select
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
              value={graphNode.reuse_policy ?? ''}
              disabled={locked}
              data-testid={`thread-graph-reuse-${graphNode.key}`}
              onChange={(event) => props.onReuse(event.target.value as '' | ThreadGraphReusePolicy)}
            >
              <option value="">{reuseDefaultText(undefined)}</option>
              <option value="if_identical">Reuse if identical</option>
              <option value="always_rerun">Always rerun</option>
            </select>
          </label>
        </Section>
      )}

      {edits.length > 0 && (
        <Section title="Edits">
          <ul className="mt-1 space-y-1">
            {edits.map(({ link, edit }) => (
              <li
                key={link.index}
                className="rounded bg-warning/10 px-2 py-1 text-warning-foreground"
                data-testid={`thread-graph-edit-${link.fromId}-${link.output}`}
              >
                Reads <code>{edit.dataset_id}</code>
                {edit.recorded_by ? `, recorded by ${edit.recorded_by}` : ''}
                {ageText(edit.recorded_at) ? ` ${ageText(edit.recorded_at)}` : ''}
                <Button
                  type="button"
                  variant="link"
                  className="ml-2 h-auto p-0 text-xs"
                  disabled={locked}
                  onClick={() => props.onRemoveEdit(edit)}
                  data-testid={`thread-graph-edit-remove-${link.fromId}-${link.output}`}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <div className="mt-4">
        {props.removeReason ? (
          <Tooltip content={props.removeReason}>{removeButton}</Tooltip>
        ) : (
          removeButton
        )}
        {props.removeReason && (
          <p className="mt-1 text-xs text-muted-foreground">{props.removeReason}</p>
        )}
      </div>

      {model && (
        <div className="mt-3">
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 text-xs"
            aria-expanded={showIds}
            onClick={() => setShowIds((value) => !value)}
          >
            {showIds ? 'Hide variable ids' : 'Show variable ids'}
          </Button>
          {showIds && (
            <div className="mt-2 space-y-2 text-xs" data-testid="run-map-panel-ids">
              <div>
                <div className="font-medium">Inputs</div>
                <ul className="mt-1 space-y-1">
                  {(model.needs ?? []).length === 0 && (
                    <li className="text-muted-foreground">none declared</li>
                  )}
                  {(model.needs ?? []).map((input, index) => (
                    <li key={input.id ?? `${input.name}-${index}`}>
                      {ioDisplayName({ label: input.name, variableLabel: input.varLabels[0] })}
                      {input.optional && <span className="text-muted-foreground"> · optional</span>}
                      {input.varIds[0] && (
                        <code className="block break-all text-muted-foreground">
                          {input.varIds[0]}
                        </code>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="font-medium">Outputs</div>
                <ul className="mt-1 space-y-1">
                  {(model.outputContracts ?? []).length === 0 && (
                    <li className="text-muted-foreground">none declared</li>
                  )}
                  {(model.outputContracts ?? []).map((output, index) => (
                    <li key={`${output.id}-${index}`}>
                      {displayVariable(output.id, output.label, output.format)}
                      {output.format && (
                        <span className="text-muted-foreground"> · {output.format}</span>
                      )}
                      {output.id && (
                        <code className="block break-all text-muted-foreground">{output.id}</code>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
