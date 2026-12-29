import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useSetThreadModelsMutation } from '@/graphql/generated/modeling';
import type { ExecutionSummaryMap, ModelEnsembleMap } from '@/graphql/generated/execution';
import {
  EnsembleManagerError,
  getThreadGraph,
  putThreadGraph,
  type ThreadGraph,
  type ThreadGraphGap,
  type ThreadGraphLink,
} from '@/lib/ensemble-manager';
import {
  addModelChange,
  addedStatus,
  autoLinks,
  chosenKey,
  editBase,
  firstLinkNote,
  graphBody,
  inputPorts,
  linkInto,
  linkKey,
  modelsWithRuns,
  offeredLinks,
  removeConfirmText,
  removeLoss,
  removeNodeBody,
  repairBody,
  replaceLinkBody,
  replaceSourceChange,
  threadGraphDiff,
  unlinkBody,
  type AutoLinks,
  type Change,
  type FromOption,
  type GraphDiff,
  type LinkSource,
  type LinkTarget,
  type RemoveLoss,
  type RunMapModel,
} from '@/lib/run-map';
import { graphCodeMessage } from '@/lib/thread-graph';
import { updatedStatusText, type AppliedUpdate } from '@/lib/thread-model-update';
import type { ExistingThreadModel } from '@/lib/thread-models';

/** What the Remove reason says while a run on the sub-task is moving. */
export const RUN_ACTIVE_REASON =
  'A run is in progress. Remove models after it ends or is cancelled.';

export interface Problem {
  title: string;
  lines: string[];
}

/** The execution data Remove reads fresh before it confirms. */
export interface ExecutionData {
  summary?: ExecutionSummaryMap;
  ensembles?: ModelEnsembleMap;
  /** A run on the sub-task is not terminal. */
  runActive?: boolean;
}

export interface UseRunEditorArgs {
  /** The Ensemble Manager base URL, `/v1` included. */
  api: string;
  threadId: string;
  /** The signed-in user; every write is refused without one. */
  userid: string | undefined;
  /** The thread's `thread_model` rows, for the id a removal needs. */
  threadModels: readonly ExistingThreadModel[];
  /** The models on the thread now. */
  rows: readonly RunMapModel[];
  /** The execution data the page holds now. */
  execution: ExecutionData & {
    /** `chosenKey(model, input)` of each input with a dataset chosen on the Inputs step. */
    chosen: ReadonlySet<string>;
  };
  /** Read the execution data again, before Remove counts what it would lose. */
  refetchExecution?: () => Promise<ExecutionData | undefined>;
  /** The thread refetch; runs once after the last write of an action. */
  onUpdated: () => void;
  /**
   * What a refused or failed graph save says. It gets the names of the body's nodes by key, so a
   * refusal can name its model. Without it, a known graph code or the error's own message.
   */
  describeError?: (error: unknown, nodeNames: Record<string, string>) => Problem;
}

export interface EditResult {
  ok: boolean;
  /** The action did not start: another write was in flight. */
  busy?: boolean;
  problem?: Problem;
  /** What changed for the user to know (the first link's note). */
  note?: string;
  /** An Add the graph refused whose row could not be taken back: the sub-task holds it outside the graph. */
  leftOnSubtask?: boolean;
}

export type RemoveResult =
  | { status: 'removed' }
  | { status: 'busy' }
  | { status: 'blocked'; reason: string }
  | { status: 'confirm'; modelId: string; name: string; loss: RemoveLoss; text: string }
  | { status: 'failed'; problem: Problem };

/** The status line: what the last action did, and how to undo a link change. */
export interface RunStatus {
  text: string;
  undo?: () => Promise<EditResult>;
}

export interface RunEditor {
  /** The last saved graph; each PUT response replaces it. */
  graph: ThreadGraph | null;
  gaps: ThreadGraphGap[];
  /** The first read of the graph has answered. */
  loaded: boolean;
  /** A write is in flight; every control waits. */
  busy: boolean;
  status: RunStatus | null;
  clearStatus: () => void;
  /** Whether a link was made automatically this session. */
  isAuto: (link: ThreadGraphLink) => boolean;
  /** Inputs the user set to "A dataset" from a From menu this session (picked on Inputs). */
  datasetPicks: ReadonlySet<string>;
  /** Inputs the user set to "Leave empty" from a From menu this session. */
  emptyPicks: ReadonlySet<string>;
  /** Links offered on a sub-task with no saved graph; nothing saved. */
  offers: ReturnType<typeof offeredLinks>;
  /** How the thread and its graph disagree (§2a). */
  diff: GraphDiff;
  add: (model: RunMapModel) => Promise<EditResult>;
  remove: (modelId: string, options?: { confirmed?: boolean }) => Promise<RemoveResult>;
  /** Accept an offered link: creates the graph on a sub-task without one. */
  acceptOffer: (offer: { from: LinkSource; to: LinkTarget }) => Promise<EditResult>;
  /** Choose a From-menu entry: an output replaces the link, any other entry removes it. */
  setSource: (target: LinkTarget, option: FromOption) => Promise<EditResult>;
  /** Take back one automatic link. */
  undoAuto: (link: ThreadGraphLink) => Promise<EditResult>;
  /** One PUT adding every model the graph can take. */
  repair: () => Promise<EditResult>;
  /**
   * One save of whatever `build` makes from the latest snapshot (a reuse choice, an edit taken
   * off, the missing nodes removed). `build` returns null when there is nothing to write.
   */
  apply: (build: (snap: ThreadGraph | null) => Change | null) => Promise<EditResult>;
  /** Read the graph again. */
  refresh: () => Promise<void>;
  /** A thread model was updated to a newer version: take its graph, reload the models, say so. */
  afterUpdate: (applied: AppliedUpdate) => void;
}

type Saved = { ok: true; skipped: boolean } | { ok: false; problem: Problem };

const isStale = (error: unknown) =>
  error instanceof EnsembleManagerError && error.code === 'GRAPH_STALE';

function plainProblem(error: unknown): Problem {
  return (
    graphCodeMessage(error) ?? {
      title: 'The graph could not be saved',
      lines: [error instanceof Error ? error.message : String(error)],
    }
  );
}

const refused = (reason: string): Problem => ({
  title: 'The graph could not be saved',
  lines: [reason],
});

/** The end of a link a target names, as the graph writes it; null when its model has no node. */
function endOf(graph: ThreadGraph | null, target: LinkTarget): ThreadGraphLink['to'] | null {
  const node = graph?.nodes.find((item) => item.model_id === target.modelId);
  if (!node) return null;
  return 'setting' in target
    ? { node: node.key, setting: target.setting }
    : { node: node.key, input: target.input };
}

/** A graph with every link whose key is in `keys` taken off, and the edits nothing then reads. */
function withoutLinks(graph: ThreadGraph, keys: ReadonlySet<string>) {
  let work = graph;
  for (const link of graph.links) {
    if (!keys.has(linkKey(link))) continue;
    const body = unlinkBody(work, link.to);
    work = { ...work, links: body.links, edits: body.edits };
  }
  return graphBody(graph, { links: work.links, edits: work.edits });
}

/**
 * The body that puts a removed node back on the graph `snap`, with the links that touched it (whose
 * other end is still a node) and the edits `before` held. Null when `snap` has the model already.
 */
function restoreNodeBody(
  snap: ThreadGraph | null,
  before: ThreadGraph,
  modelId: string,
): Change | null {
  const node = before.nodes.find((item) => item.model_id === modelId);
  if (!snap || !node) return null;
  if (snap.nodes.some((item) => item.key === node.key || item.model_id === modelId)) return null;
  const keys = new Set([...snap.nodes.map((item) => item.key), node.key]);
  const present = new Set(snap.links.map(linkKey));
  const links = before.links.filter(
    (link) => keys.has(link.from.node) && keys.has(link.to.node) && !present.has(linkKey(link)),
  );
  const held = new Set((snap.edits ?? []).map((edit) => `${edit.node}\n${edit.output}`));
  const edits = (before.edits ?? []).filter(
    (edit) => keys.has(edit.node) && !held.has(`${edit.node}\n${edit.output}`),
  );
  return {
    body: graphBody(snap, {
      nodes: [...snap.nodes, node],
      links: [...snap.links, ...links],
      edits: [...(snap.edits ?? []), ...edits],
    }),
  };
}

/**
 * Everything that writes in the Build the run step: `SetThreadModels` and the graph PUT, behind
 * one lock, with the graph snapshot, the stale retry, the compensation for a refused Add, and the
 * status line. The pure body builders stay in `lib/run-map.ts`.
 *
 * Nothing is written on load. A thread whose graph and models disagree is reported in `diff`;
 * only `repair` writes for it.
 */
export function useRunEditor(args: UseRunEditorArgs): RunEditor {
  const [setThreadModels] = useSetThreadModelsMutation();
  // Async actions read the latest props through this, so a retry sees what the page holds now.
  const argsRef = useRef(args);
  argsRef.current = args;
  const setThreadModelsRef = useRef(setThreadModels);
  setThreadModelsRef.current = setThreadModels;

  const [graph, setGraph] = useState<ThreadGraph | null>(null);
  const graphRef = useRef<ThreadGraph | null>(null);
  const [gaps, setGaps] = useState<ThreadGraphGap[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [status, setStatus] = useState<RunStatus | null>(null);
  const autoRef = useRef<Set<string>>(new Set());
  const [autoKeys, setAutoKeys] = useState<ReadonlySet<string>>(new Set());
  // Node keys a removal freed this session: a new node never takes one, so a key never means two models.
  const retiredRef = useRef<Set<string>>(new Set());
  // From-menu choices that leave an input to a dataset or to its default: no link is made into one.
  const [datasetPicks, setDatasetPicks] = useState<ReadonlySet<string>>(new Set());
  const [emptyPicks, setEmptyPicks] = useState<ReadonlySet<string>>(new Set());
  const picksRef = useRef({ dataset: datasetPicks, empty: emptyPicks });
  picksRef.current = { dataset: datasetPicks, empty: emptyPicks };

  /** A response (or a fresh read) becomes the snapshot; markers of links that are gone are dropped. */
  const applySnapshot = useCallback(
    (next: ThreadGraph | null, nextGaps: ThreadGraphGap[] | null) => {
      graphRef.current = next;
      setGraph(next);
      if (nextGaps) setGaps(nextGaps);
      const present = new Set((next?.links ?? []).map(linkKey));
      autoRef.current = new Set([...autoRef.current].filter((key) => present.has(key)));
      setAutoKeys(new Set(autoRef.current));
    },
    [],
  );

  const markAuto = useCallback((links: readonly ThreadGraphLink[]) => {
    for (const link of links) autoRef.current.add(linkKey(link));
    setAutoKeys(new Set(autoRef.current));
  }, []);

  const refresh = useCallback(async () => {
    const { api, threadId } = argsRef.current;
    if (!api || !threadId) {
      setLoaded(true);
      return;
    }
    try {
      applySnapshot((await getThreadGraph(api, threadId)).graph ?? null, null);
    } catch {
      // As on the Run map: a graph that cannot be read counts as none.
      applySnapshot(null, null);
    }
    setLoaded(true);
  }, [applySnapshot]);

  useEffect(() => {
    void refresh();
  }, [args.api, args.threadId, refresh]);

  async function locked<T>(run: () => Promise<T>, whenBusy: T): Promise<T> {
    if (busyRef.current) return whenBusy;
    busyRef.current = true;
    setBusy(true);
    try {
      return await run();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  /**
   * PUT what `build` makes from the snapshot. On `409 GRAPH_STALE` the graph is read again and
   * `build` runs once more on the fresh snapshot; a second stale answer is a failure. `build`
   * returns null when there is nothing to write.
   */
  async function save(build: (snap: ThreadGraph | null) => Change | null): Promise<Saved> {
    const { api, threadId } = argsRef.current;
    const problemOf = (error: unknown, body?: { nodes: ThreadGraph['nodes'] }): Problem => {
      const describe = argsRef.current.describeError;
      if (!describe) return plainProblem(error);
      const names = Object.fromEntries(
        (body?.nodes ?? graphRef.current?.nodes ?? []).map((node) => [
          node.key,
          argsRef.current.rows.find((row) => row.id === node.model_id)?.name ?? node.key,
        ]),
      );
      return describe(error, names);
    };
    let snap = graphRef.current;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const change = build(snap);
      if (change === null) return { ok: true, skipped: true };
      if ('refusal' in change) return { ok: false, problem: refused(change.refusal) };
      try {
        const saved = await putThreadGraph(api, threadId, change.body);
        const kept = new Set(change.body.nodes.map((node) => node.key));
        for (const node of snap?.nodes ?? []) {
          if (!kept.has(node.key)) retiredRef.current.add(node.key);
        }
        applySnapshot(saved.graph, saved.gaps ?? []);
        return { ok: true, skipped: false };
      } catch (error) {
        if (!isStale(error) || attempt === 1) {
          return { ok: false, problem: problemOf(error, change.body) };
        }
        try {
          snap = (await getThreadGraph(api, threadId)).graph ?? null;
        } catch (readError) {
          return { ok: false, problem: problemOf(readError) };
        }
        applySnapshot(snap, null);
      }
    }
    return { ok: false, problem: problemOf(new Error('The graph kept changing.')) };
  }

  const linkContext = () => ({
    modelsWithRuns: modelsWithRuns(argsRef.current.execution.summary),
    chosen: new Set([
      ...argsRef.current.execution.chosen,
      ...picksRef.current.dataset,
      ...picksRef.current.empty,
    ]),
  });

  const writeModels = (variables: { removedIds: string[]; models: string[] }) => {
    const { threadId, userid } = argsRef.current;
    return setThreadModelsRef.current({
      variables: {
        threadId,
        removedIds: variables.removedIds,
        models: variables.models.map((id) => ({
          thread_id: threadId,
          modelcatalog_configuration_id: id,
        })),
        userid: userid ?? '',
        notes: null,
      },
    });
  };

  const needsUser = (): EditResult | null =>
    argsRef.current.userid
      ? null
      : { ok: false, problem: { title: 'Sign in first', lines: ['Sign in to change the run.'] } };

  // ---- Links ---------------------------------------------------------------------------

  /** What an input or a setting is called in the status line. */
  function targetLabel(target: LinkTarget): string {
    if ('setting' in target) return target.setting;
    const model = argsRef.current.rows.find((row) => row.id === target.modelId);
    return (
      (model ? inputPorts(model).find((port) => port.id === target.input)?.label : undefined) ??
      target.input
    );
  }

  const nameOf = (modelId: string) =>
    argsRef.current.rows.find((row) => row.id === modelId)?.name ?? modelId;

  /** Put a link back as it was (or off, when it was none), for Undo. */
  const restore = (to: ThreadGraphLink['to'], previous: ThreadGraphLink | null, text: string) =>
    locked<EditResult>(
      async () => {
        const blocked = needsUser();
        if (blocked) return blocked;
        const saved = await save((snap) => {
          if (!snap) return null;
          const keys = new Set(snap.nodes.map((node) => node.key));
          if (previous) {
            if (!keys.has(previous.from.node) || !keys.has(previous.to.node)) return null;
            return { body: replaceLinkBody(snap, previous) };
          }
          return linkInto(snap, to) ? { body: unlinkBody(snap, to) } : null;
        });
        if (!saved.ok) return { ok: false, problem: saved.problem };
        setStatus({ text });
        return { ok: true };
      },
      { ok: false, busy: true },
    );

  /**
   * Make `from` the source of `target` (or none), replacing what was there. `noLinkText` words the
   * status of a choice that leaves no link (a dataset, the default, empty). The status is built
   * fresh each time and carries an Undo only when a link was made, replaced or removed.
   */
  function chooseSource(
    target: LinkTarget,
    from: LinkSource | null,
    noLinkText?: string,
  ): Promise<EditResult> {
    return locked<EditResult>(
      async () => {
        const blocked = needsUser();
        if (blocked) return blocked;
        const label = targetLabel(target);
        // Read from the snapshot each build runs on, so a stale retry describes the fresh graph.
        const seen: {
          wasGraph: boolean;
          previous: ThreadGraphLink | null;
          oldName: string;
          leftOut: ReturnType<typeof editBase>['leftOut'];
        } = { wasGraph: false, previous: null, oldName: '', leftOut: [] };
        const saved = await save((snap) => {
          const rows = argsRef.current.rows;
          const end = endOf(snap, target);
          seen.wasGraph = (snap?.nodes.length ?? 0) > 0;
          seen.previous = (end && linkInto(snap, end)) || null;
          seen.oldName = seen.previous
            ? nameOf(snap?.nodes.find((n) => n.key === seen.previous?.from.node)?.model_id ?? '')
            : '';
          seen.leftOut = editBase(snap, rows).leftOut;
          if (from) return replaceSourceChange(snap, rows, from, target, retiredRef.current);
          return snap && end && linkInto(snap, end) ? { body: unlinkBody(snap, end) } : null;
        });
        if (!saved.ok) return { ok: false, problem: saved.problem };
        const { previous, oldName, wasGraph, leftOut } = seen;
        const after = endOf(graphRef.current, target);
        const text = from
          ? previous
            ? `${label} now comes from ${nameOf(from.modelId)} instead of ${oldName}`
            : `${label} now comes from ${nameOf(from.modelId)}`
          : (noLinkText ?? `${label} no longer comes from ${oldName || 'a model'}`);
        setStatus({
          text,
          ...(after && (from || previous)
            ? { undo: () => restore(after, previous, `${label}: change undone`) }
            : {}),
        });
        return {
          ok: true,
          ...(from && !wasGraph ? { note: firstLinkNote(leftOut, argsRef.current.rows) } : {}),
        };
      },
      { ok: false, busy: true },
    );
  }

  /** Remember what a From-menu choice left the input to, for the map and for the auto-links. */
  function recordPick(target: LinkTarget, kind: FromOption['kind']) {
    if ('setting' in target) return;
    const key = chosenKey(target.modelId, target.input);
    const toggle = (set: ReadonlySet<string>, on: boolean) => {
      const next = new Set(set);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    };
    // Written through the ref too, so the next action in this tick reads it.
    picksRef.current = {
      dataset: toggle(picksRef.current.dataset, kind === 'dataset'),
      empty: toggle(picksRef.current.empty, kind === 'empty'),
    };
    setDatasetPicks(picksRef.current.dataset);
    setEmptyPicks(picksRef.current.empty);
  }

  const setSource = async (target: LinkTarget, option: FromOption): Promise<EditResult> => {
    if (option.kind === 'unset') return { ok: true };
    const label = targetLabel(target);
    const result =
      option.kind === 'output' && option.from
        ? await chooseSource(target, {
            modelId: option.from.modelId,
            output: option.from.output,
          })
        : await chooseSource(
            target,
            null,
            option.kind === 'dataset'
              ? `${label} will use a dataset you pick on Inputs`
              : option.kind === 'default'
                ? `${label} uses the flow's default`
                : `${label} is left empty; the flow's default is used`,
          );
    if (result.ok) recordPick(target, option.kind);
    return result;
  };

  const acceptOffer = (offer: { from: LinkSource; to: LinkTarget }) =>
    chooseSource(offer.to, offer.from);

  const undoAuto = (link: ThreadGraphLink) =>
    locked<EditResult>(
      async () => {
        const blocked = needsUser();
        if (blocked) return blocked;
        const saved = await save((snap) =>
          snap && linkInto(snap, link.to) ? { body: unlinkBody(snap, link.to) } : null,
        );
        if (!saved.ok) return { ok: false, problem: saved.problem };
        setStatus({ text: 'The automatic link was undone.' });
        return { ok: true };
      },
      { ok: false, busy: true },
    );

  // ---- Add -----------------------------------------------------------------------------

  const add = (model: RunMapModel) =>
    locked<EditResult>(
      async () => {
        const blocked = needsUser();
        if (blocked) return blocked;
        const current = argsRef.current;
        const existing = current.rows;
        if (existing.some((row) => row.id === model.id)) return { ok: true };

        let insertedId: string | undefined;
        try {
          const result = await writeModels({ removedIds: [], models: [model.id] });
          insertedId = result.data?.insert_thread_model?.returning[0]?.id;
        } catch (error) {
          return {
            ok: false,
            problem: {
              title: 'The model could not be added',
              lines: [error instanceof Error ? error.message : String(error)],
            },
          };
        }

        if ((graphRef.current?.nodes.length ?? 0) === 0) {
          // No saved graph: links are offered, not made.
          current.onUpdated();
          setStatus({ text: `${model.name} was added.` });
          return { ok: true };
        }

        const all = [...existing, model];
        const made: { auto: AutoLinks | null } = { auto: null };
        const saved = await save((snap) => {
          const change = addModelChange(snap, model, existing, retiredRef.current);
          if ('refusal' in change) return change;
          const { body } = change;
          const base: ThreadGraph = {
            nodes: body.nodes,
            links: body.links,
            edits: body.edits,
            ...(snap?.updated_at ? { updated_at: snap.updated_at } : {}),
          };
          const auto = autoLinks(base, all, model.id, linkContext());
          made.auto = auto;
          return {
            body: { ...body, links: [...body.links, ...auto.links.map((item) => item.link)] },
          };
        });

        if (!saved.ok) {
          // The graph refused: take the row back by its id. A row with no id cannot be taken back.
          let compensated = false;
          if (insertedId) {
            try {
              await writeModels({ removedIds: [insertedId], models: [] });
              compensated = true;
            } catch {
              compensated = false;
            }
          }
          current.onUpdated();
          if (!compensated) {
            setStatus({ text: `${model.name} is on this sub-task but not in the run graph.` });
          }
          return {
            ok: false,
            problem: saved.problem,
            ...(compensated ? {} : { leftOnSubtask: true }),
          };
        }

        const auto = made.auto ?? { links: [], ambiguous: [], later: [] };
        markAuto(auto.links.map((item) => item.link));
        const keys = new Set(auto.links.map((item) => linkKey(item.link)));
        setStatus({
          text: addedStatus(model, all, auto),
          ...(keys.size > 0
            ? {
                undo: () =>
                  locked<EditResult>(
                    async () => {
                      const denied = needsUser();
                      if (denied) return denied;
                      const undone = await save((snap) =>
                        snap ? { body: withoutLinks(snap, keys) } : null,
                      );
                      if (!undone.ok) return { ok: false, problem: undone.problem };
                      setStatus({ text: 'The automatic links were undone.' });
                      return { ok: true };
                    },
                    { ok: false, busy: true },
                  ),
              }
            : {}),
        });
        current.onUpdated();
        return { ok: true };
      },
      { ok: false, busy: true },
    );

  // ---- Remove --------------------------------------------------------------------------

  const remove = (modelId: string, options: { confirmed?: boolean } = {}) =>
    locked<RemoveResult>(
      async () => {
        const current = argsRef.current;
        if (!current.userid) {
          return {
            status: 'failed',
            problem: { title: 'Sign in first', lines: ['Sign in to change the run.'] },
          };
        }
        if (current.execution.runActive) return { status: 'blocked', reason: RUN_ACTIVE_REASON };
        const model = current.rows.find((row) => row.id === modelId);
        const row = current.threadModels.find(
          (item) => item.modelcatalog_configuration_id === modelId,
        );
        const name = model?.name ?? modelId;
        if (!model || !row) {
          return {
            status: 'failed',
            problem: {
              title: 'The model could not be removed',
              lines: ['It is not on this sub-task.'],
            },
          };
        }

        if (!options.confirmed) {
          let data: ExecutionData = current.execution;
          if (current.refetchExecution) {
            try {
              data = (await current.refetchExecution()) ?? data;
            } catch {
              // Count from what the page holds if the read fails.
            }
          }
          if (data.runActive) return { status: 'blocked', reason: RUN_ACTIVE_REASON };
          const loss = removeLoss(model, graphRef.current, {
            summary: data.summary?.[modelId],
            bindings: data.ensembles?.[modelId]?.bindings,
          });
          const text = removeConfirmText(name, loss);
          if (text) return { status: 'confirm', modelId, name, loss, text };
        }

        // The graph first, so a refused save leaves the sub-task as it was.
        let before: ThreadGraph | null = null;
        const saved = await save((snap) => {
          before = null;
          const node = snap?.nodes.find((item) => item.model_id === modelId);
          // A graph needs one node and cannot be deleted: the last node stays behind (§2).
          if (!snap || !node || snap.nodes.length <= 1) return null;
          const change = removeNodeBody(snap, node.key);
          if ('body' in change) before = snap;
          return change;
        });
        if (!saved.ok) return { status: 'failed', problem: saved.problem };
        try {
          await writeModels({ removedIds: [row.id], models: [] });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          // The graph already lost the node: put it back so the graph and the sub-task agree.
          const gone = before as ThreadGraph | null;
          const lines = [reason];
          if (gone) {
            const restored = await save((snap) => restoreNodeBody(snap, gone, modelId));
            lines.push(
              restored.ok
                ? 'The run graph was put back as it was.'
                : `The run graph could not be put back, so the links of ${name} were lost. Add them again on the map.`,
            );
          }
          current.onUpdated();
          return {
            status: 'failed',
            problem: { title: 'The model could not be removed', lines },
          };
        }
        current.onUpdated();
        setStatus({ text: `${name} was removed.` });
        return { status: 'removed' };
      },
      { status: 'busy' },
    );

  // ---- Repair --------------------------------------------------------------------------

  const repair = () =>
    locked<EditResult>(
      async () => {
        const blocked = needsUser();
        if (blocked) return blocked;
        const retired = retiredRef.current;
        const count = threadGraphDiff(graphRef.current, argsRef.current.rows, retired).addable
          .length;
        const saved = await save((snap) =>
          snap ? repairBody(snap, argsRef.current.rows, retired) : null,
        );
        if (!saved.ok) return { ok: false, problem: saved.problem };
        setStatus({
          text: `${count} ${count === 1 ? 'model was' : 'models were'} added to the run graph.`,
        });
        return { ok: true };
      },
      { ok: false, busy: true },
    );

  const apply = (build: (snap: ThreadGraph | null) => Change | null) =>
    locked<EditResult>(
      async () => {
        const blocked = needsUser();
        if (blocked) return blocked;
        const saved = await save(build);
        return saved.ok ? { ok: true } : { ok: false, problem: saved.problem };
      },
      { ok: false, busy: true },
    );

  // The update route wrote the graph itself: its answer replaces the snapshot, with no PUT.
  const afterUpdate = (applied: AppliedUpdate) => {
    if (applied.result.graph) applySnapshot(applied.result.graph, applied.result.gaps);
    else void refresh();
    setStatus({ text: updatedStatusText(applied) });
    argsRef.current.onUpdated();
  };

  const offers = useMemo(
    () =>
      offeredLinks(graph, args.rows, {
        chosen: new Set([...args.execution.chosen, ...datasetPicks, ...emptyPicks]),
      }),
    [graph, args.rows, args.execution.chosen, datasetPicks, emptyPicks],
  );
  const diff = useMemo(
    () => threadGraphDiff(graph, args.rows, retiredRef.current),
    [graph, args.rows],
  );

  return {
    graph,
    gaps,
    loaded,
    busy,
    status,
    clearStatus: () => setStatus(null),
    isAuto: (link) => autoKeys.has(linkKey(link)),
    datasetPicks,
    emptyPicks,
    offers,
    diff,
    add,
    remove,
    acceptOffer,
    setSource,
    undoAuto,
    repair,
    apply,
    refresh,
    afterUpdate,
  };
}
