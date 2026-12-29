/**
 * ThreadGraphSection — the sub-task's Run map.
 *
 * Draws every model on the sub-task (see `RunMap`): a model on the map is in the run. It reads and
 * writes only through the `editor` (`useRunEditor`), which owns the one lock, the graph snapshot
 * and every save. The section shows the outcome strip and the status line, the repair banner when
 * the sub-task and its graph disagree (nothing is written until its button is clicked), the map,
 * and the side panel of the chosen model. Nothing runs from here: a run starts on Review & run.
 */
import { useMemo, useState } from 'react';

import { RunMap, RunMapLegend, type RunMapBuildControls } from '@/components/modeling/RunMap';
import { RunMapPanel } from '@/components/modeling/RunMapPanel';
import { UpdatesBanner } from '@/components/modeling/UpdateModelButton';
import { useRemoveModel } from '@/components/modeling/useRemoveModel';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { useFlowSettings } from '@/hooks/useFlowSettings';
import type { ModelUpdates } from '@/hooks/useModelUpdates';
import type { RunEditor, EditResult } from '@/hooks/useRunEditor';
import { getEnsembleManagerApiUrl } from '@/lib/config';
import {
  type ThreadGraph,
  type ThreadGraphEdit,
  type ThreadGraphNode,
  type ThreadGraphReusePolicy,
} from '@/lib/ensemble-manager';
import type { AdapterTransform } from '@/lib/model-map';
import { ioDisplayName } from '@/lib/variable-names';
import {
  buildRunMapView,
  effectiveGraph,
  graphBody,
  removeMissingBody,
  removeNodeBody,
  settingPorts,
  type FromOption,
  type FromTarget,
  type LinkSource,
  type LinkTarget,
  type OfferedLink,
  type RunMapModel,
  type RunMapNodeView,
} from '@/lib/run-map';

import type { Problem } from '@/hooks/useRunEditor';

/** What the section needs to know about a thread model. */
export type GraphModelRow = RunMapModel;

/** The node with its reuse choice set, or cleared (back to the default) for an empty one. */
function withReusePolicy(
  node: ThreadGraphNode,
  policy: '' | ThreadGraphReusePolicy,
): ThreadGraphNode {
  return Object.fromEntries(
    Object.entries({ ...node, reuse_policy: policy || undefined }).filter(
      ([, value]) => value !== undefined,
    ),
  ) as unknown as ThreadGraphNode;
}

export function ThreadGraphSection({
  editor,
  rows,
  canEdit = true,
  transforms = [],
  outcome = null,
  outcomeLabel = null,
  catalog = {},
  chosen = new Set<string>(),
  chosenDatasets,
  removeReason = null,
  settingValues,
  updates,
}: {
  editor: RunEditor;
  rows: GraphModelRow[];
  /** The user may change the map. */
  canEdit?: boolean;
  /** Adapter conversions, shown as hints for a model the graph does not hold. */
  transforms?: AdapterTransform[];
  /** The thread's desired outcome (a standard-variable id), and its label. */
  outcome?: string | null;
  outcomeLabel?: string | null;
  /** Catalog names (and retired flags) by model id, for a node whose model left the thread. */
  catalog?: Record<string, { name: string; retired?: boolean }>;
  /** `chosenKey(model, input)` of each input with a dataset chosen on the Inputs step. */
  chosen?: ReadonlySet<string>;
  /** The dataset id each of those inputs reads, by the same key. */
  chosenDatasets?: ReadonlyMap<string, string>;
  /** Why Remove is unavailable (a run is moving), or null. */
  removeReason?: string | null;
  /** The thread's saved values by model, as each model ensemble binds them by parameter id. */
  settingValues?: Record<string, { bindings?: Record<string, readonly string[]> } | undefined>;
  /** Models with a newer version, and the dialog that updates one. Absent: no Update controls. */
  updates?: ModelUpdates;
}) {
  const api = getEnsembleManagerApiUrl();
  const [problem, setProblem] = useState<Problem | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Why the last drag was refused; it takes the status line until the next action.
  const [refusal, setRefusal] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The row chosen on a card, whose details the side panel opens.
  const [focusedPort, setFocusedPort] = useState<string | null>(null);
  // What the user chose from a From menu this session lives in the editor, so the next Add sees it.
  const { graph, loaded, diff, datasetPicks, emptyPicks } = editor;

  const flowIds = useMemo(() => rows.filter((row) => row.isFlow).map((row) => row.id), [rows]);
  const flowSettings = useFlowSettings(flowIds);
  const portsByModel = useMemo(
    () =>
      Object.fromEntries(
        flowIds.map((id) => [
          id,
          settingPorts(flowSettings[id], settingValues?.[id]?.bindings ?? {}),
        ]),
      ),
    [flowIds, flowSettings, settingValues],
  );

  // What the map draws: the saved nodes, or every model while nothing is saved. With no model
  // left, a node the graph kept behind (a graph cannot be emptied) stays hidden.
  const drawn = useMemo(
    () => effectiveGraph(rows.length === 0 ? null : graph, rows),
    [graph, rows],
  );
  const view = useMemo(
    () =>
      buildRunMapView({
        graph: drawn,
        models: rows,
        settingPortsByModel: portsByModel,
        transforms,
        outcome,
        catalog,
      }),
    [drawn, rows, portsByModel, transforms, outcome, catalog],
  );

  const { removeModel, dialog: removeDialog } = useRemoveModel(editor, {
    onProblem: (next) => {
      setProblem(next);
      if (next === null) setNote(null);
    },
    onRemoved: (modelId) =>
      setSelectedId((id) =>
        view.nodes.find((node) => node.id === id)?.modelId === modelId ? null : id,
      ),
  });

  if (!api || !loaded) return null;
  const missing = view.nodes.filter((node) => node.missing);
  const locked = !canEdit || editor.busy;
  const selected = view.nodes.find((node) => node.id === selectedId) ?? null;
  const autoIndexes = new Set(
    (graph?.links ?? []).flatMap((link, index) => (editor.isAuto(link) ? [index] : [])),
  );
  const datasetInputs = new Set([...chosen, ...datasetPicks]);

  function finish(result: EditResult) {
    if (result.busy) return;
    setRefusal(null);
    setProblem(result.problem ?? null);
    setNote(result.note ?? null);
  }

  async function chooseSource(node: RunMapNodeView, target: FromTarget, option: FromOption) {
    setRefusal(null);
    setProblem(null);
    setNote(null);
    const full = { modelId: node.modelId, ...target };
    finish(await editor.setSource(full, option));
  }

  /** A drop the check accepted: the same save as choosing that output in the input's From menu. */
  async function connectLink({ from, to }: { from: LinkSource; to: LinkTarget }) {
    const node = view.nodes.find((item) => item.modelId === to.modelId);
    const source = view.nodes.find((item) => item.modelId === from.modelId);
    if (!node || !source) return;
    const target: FromTarget = 'setting' in to ? { setting: to.setting } : { input: to.input };
    await chooseSource(node, target, {
      kind: 'output',
      value: `${source.id}#${from.output}`,
      label: '',
      from: { nodeId: source.id, modelId: from.modelId, output: from.output },
    });
  }

  async function acceptOffer(offer: OfferedLink) {
    setRefusal(null);
    setProblem(null);
    setNote(null);
    finish(await editor.acceptOffer({ from: offer.from, to: offer.to }));
  }

  function undoAuto(index: number) {
    const link = graph?.links[index];
    if (!link) return;
    setRefusal(null);
    setProblem(null);
    setNote(null);
    void editor.undoAuto(link).then(finish);
  }

  function removeNode(node: RunMapNodeView) {
    setRefusal(null);
    if (node.missing && node.key) {
      const key = node.key;
      setProblem(null);
      void editor.apply((snap) => (snap ? removeNodeBody(snap, key) : null)).then(finish);
      setSelectedId((id) => (id === node.id ? null : id));
      return;
    }
    void removeModel(node.modelId);
  }

  function removeMissing() {
    setRefusal(null);
    setProblem(null);
    setSelectedId(null);
    void editor.apply((snap) => (snap ? removeMissingBody(snap, rows) : null)).then(finish);
  }

  const nodeRemoveReason = (node: RunMapNodeView) => (node.missing ? null : removeReason);

  function setReuse(nodeKey: string, policy: '' | ThreadGraphReusePolicy) {
    setRefusal(null);
    setProblem(null);
    void editor
      .apply((snap) =>
        snap
          ? {
              body: graphBody(snap, {
                nodes: snap.nodes.map((n) => (n.key === nodeKey ? withReusePolicy(n, policy) : n)),
              }),
            }
          : null,
      )
      .then(finish);
  }

  function removeEdit(edit: ThreadGraphEdit) {
    setRefusal(null);
    setProblem(null);
    void editor
      .apply((snap: ThreadGraph | null) =>
        snap
          ? {
              body: graphBody(snap, {
                edits: (snap.edits ?? []).filter(
                  (item) => !(item.node === edit.node && item.output === edit.output),
                ),
              }),
            }
          : null,
      )
      .then(finish);
  }

  const gapLines = editor.gaps.map((gap) => {
    const node = graph?.nodes.find((candidate) => candidate.key === gap.node);
    const row = node ? rows.find((item) => item.id === node.model_id) : undefined;
    const need = row?.needs?.find((item) => item.id === gap.input);
    return `${row?.name ?? gap.node}: ${need ? ioDisplayName({ label: need.name, variableLabel: need.varLabels[0] }) : gap.input}`;
  });

  const outside = diff.addable.length + diff.ineligible.length;
  const status = editor.status;

  const notice = (
    <>
      {refusal ? (
        <p
          className="mb-2 flex flex-wrap items-center gap-2 text-sm text-foreground"
          role="status"
          data-testid="run-map-status-line"
        >
          <span>{refusal}</span>
        </p>
      ) : (
        status && (
          <p
            className="mb-2 flex flex-wrap items-center gap-2 text-sm text-foreground"
            role="status"
            data-testid="run-map-status-line"
          >
            <span>{status.text}</span>
            {status.undo && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={locked}
                onClick={() => {
                  setRefusal(null);
                  setNote(null);
                  void status.undo?.().then(finish);
                }}
                data-testid="run-map-status-undo"
              >
                Undo
              </Button>
            )}
          </p>
        )
      )}
      {note && (
        <Alert variant="info" className="mb-2" data-testid="run-map-first-link-note">
          {note}
        </Alert>
      )}
    </>
  );

  const build: RunMapBuildControls = {
    offers: editor.offers.offers,
    autoIndexes,
    datasetInputs,
    ...(chosenDatasets ? { datasetIds: chosenDatasets } : {}),
    emptyInputs: emptyPicks,
    onChooseSource: (node, target, option) => void chooseSource(node, target, option),
    onConnectLink: (link) => void connectLink(link),
    onRefuseLink: (reason) => setRefusal(reason),
    onUndoAuto: (link) => undoAuto(link.index),
    onAcceptOffer: (offer) => void acceptOffer(offer),
    onRemoveNode: removeNode,
    removeReason: nodeRemoveReason,
    ...(updates && canEdit
      ? {
          updateTarget: (node: RunMapNodeView) =>
            node.missing ? null : updates.targetFor(node.modelId),
          onUpdateNode: (node: RunMapNodeView) => updates.open(node.modelId),
        }
      : {}),
  };

  return (
    <section
      className="mb-4 rounded-md border bg-muted/30 p-3 lg:mb-0 lg:flex lg:h-full lg:flex-col"
      data-testid="thread-graph"
    >
      <div className="mb-3">
        <h3 className="text-sm font-semibold text-foreground">Run map</h3>
        <p className="text-sm text-muted-foreground">
          Every model on the map is in the run. Each input says where its data comes from; change it
          with the input&apos;s From menu. You start the run on Review &amp; run.
        </p>
      </div>
      {updates && canEdit && (
        <UpdatesBanner
          count={updates.updatable.length}
          disabled={locked}
          onReview={updates.review}
        />
      )}
      {outside > 0 && (
        <Alert variant="warning" className="mb-2" data-testid="run-map-repair">
          <p>
            {outside} {outside === 1 ? 'model' : 'models'} on this sub-task{' '}
            {outside === 1 ? 'is' : 'are'} not in the run graph.
          </p>
          {diff.ineligible.length > 0 && (
            <ul className="mt-1 space-y-1">
              {diff.ineligible.map(({ model, reason }) => (
                <li
                  key={model.id}
                  className="flex flex-wrap items-center gap-2"
                  data-testid={`run-map-ineligible-${model.id}`}
                >
                  <span>
                    {model.name}: {reason}
                  </span>
                  {removeReason ? (
                    <Tooltip content={removeReason}>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-disabled
                        aria-label={`Remove ${model.name} from this sub-task`}
                      >
                        Remove
                      </Button>
                    </Tooltip>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={locked}
                      aria-label={`Remove ${model.name} from this sub-task`}
                      onClick={() => {
                        setRefusal(null);
                        void removeModel(model.id);
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {diff.addable.length > 0 && (
            <Button
              type="button"
              size="sm"
              className="mt-2"
              disabled={locked}
              onClick={() => {
                setRefusal(null);
                setProblem(null);
                setNote(null);
                void editor.repair().then(finish);
              }}
              data-testid="run-map-repair-add"
            >
              Add them to the run
            </Button>
          )}
        </Alert>
      )}
      {missing.length > 0 && (
        <Alert variant="warning" className="mb-2" data-testid="thread-graph-missing">
          {missing.length === 1 ? 'A model in this graph is' : 'Models in this graph are'} missing
          from the sub-task, so the run cannot start.
        </Alert>
      )}
      {gapLines.length > 0 && (
        <Alert
          variant="info"
          className="mb-2"
          title="Inputs still to fill"
          data-testid="thread-graph-gaps"
        >
          <p>These inputs have no link and no dataset yet. Add a dataset in the Inputs step.</p>
          <ul className="mt-1 list-disc pl-5">
            {gapLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Alert>
      )}
      <div className="flex flex-col gap-3 lg:min-h-0 lg:flex-1 lg:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <RunMap
            fill
            view={view}
            locked={locked}
            outcomeLabel={outcomeLabel}
            selectedId={selectedId}
            notice={notice}
            focusedPort={focusedPort}
            onSelect={(id, port) => {
              // A row opens its card at that row; the card's name toggles the card.
              setFocusedPort(port ?? null);
              setSelectedId((current) => (port ? id : current === id ? null : id));
            }}
            onRemoveMissing={missing.length > 0 ? removeMissing : undefined}
            build={build}
          />
          <RunMapLegend />
        </div>
        {selected && (
          <div className="w-full shrink-0 lg:w-[360px] lg:overflow-y-auto">
            <RunMapPanel
              node={selected}
              view={view}
              key={selected.id}
              graph={graph}
              build={build}
              focusedPort={focusedPort}
              locked={locked}
              removeReason={nodeRemoveReason(selected)}
              onClose={() => {
                setSelectedId(null);
                setFocusedPort(null);
              }}
              onRemove={() => removeNode(selected)}
              onReuse={(policy) => selected.key && setReuse(selected.key, policy)}
              onRemoveEdit={removeEdit}
            />
          </div>
        )}
      </div>
      {problem && (
        <Alert
          variant="warning"
          className="mt-2"
          title={problem.title}
          data-testid="thread-graph-problem"
        >
          {problem.lines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </Alert>
      )}
      {removeDialog}
    </section>
  );
}
