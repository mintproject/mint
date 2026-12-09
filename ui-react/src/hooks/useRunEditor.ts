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
    chosen: argsRef.current.execution.chosen,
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

  /** Make `from` the source of `target` (or none), replacing what was there. */
  function chooseSource(target: LinkTarget, from: LinkSource | null): Promise<EditResult> {
    return locked<EditResult>(
      async () => {
        const wasGraph = (graphRef.current?.nodes.length ?? 0) > 0;
        const rows = argsRef.current.rows;
        const end = endOf(graphRef.current, target);
        const previous = (end && linkInto(graphRef.current, end)) || null;
        const label = targetLabel(target);
        let leftOut = editBase(graphRef.current, rows).leftOut;
        const saved = await save((snap) => {
          if (from) {
            leftOut = editBase(snap, rows).leftOut;
            return replaceSourceChange(snap, rows, from, target);
          }
          const fresh = endOf(snap, target);
          return snap && fresh && linkInto(snap, fresh) ? { body: unlinkBody(snap, fresh) } : null;
        });
        if (!saved.ok) return { ok: false, problem: saved.problem };
        const after = endOf(graphRef.current, target);
        if (after) {
          const oldName = previous
            ? nameOf(
                graphRef.current?.nodes.find((n) => n.key === previous.from.node)?.model_id ?? '',
              )
            : '';
          const text = from
            ? previous
              ? `${label} now comes from ${nameOf(from.modelId)} instead of ${oldName}`
              : `${label} now comes from ${nameOf(from.modelId)}`
            : `${label} no longer comes from ${oldName || 'a model'}`;
          setStatus({
            text,
            undo: () => restore(after, previous, `${label}: change undone`),
          });
        }
        return {
          ok: true,
          ...(from && !wasGraph ? { note: firstLinkNote(leftOut, rows) } : {}),
        };
      },
      { ok: false, busy: true },
    );
  }

  const setSource = (target: LinkTarget, option: FromOption) => {
    if (option.kind === 'output' && option.from) {
      return chooseSource(target, { modelId: option.from.modelId, output: option.from.output });
    }
    if (option.kind === 'unset') return Promise.resolve<EditResult>({ ok: true });
    return chooseSource(target, null).then((result) => {
      if (result.ok) {
        const label = targetLabel(target);
        const text =
          option.kind === 'dataset'
            ? `${label} will use a dataset you pick on Inputs`
            : option.kind === 'default'
              ? `${label} uses the flow's default`
              : `${label} is left empty; the flow's default is used`;
        setStatus((current) => ({ ...(current ?? {}), text }));
      }
      return result;
    });
  };

  const acceptOffer = (offer: { from: LinkSource; to: LinkTarget }) =>
    chooseSource(offer.to, offer.from);

  const undoAuto = (link: ThreadGraphLink) =>
    locked<EditResult>(
      async () => {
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
          const change = addModelChange(snap, model, existing);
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
        const saved = await save((snap) => {
          const node = snap?.nodes.find((item) => item.model_id === modelId);
          // A graph needs one node and cannot be deleted: the last node stays behind (§2).
          if (!snap || !node || snap.nodes.length <= 1) return null;
          return removeNodeBody(snap, node.key);
        });
        if (!saved.ok) return { status: 'failed', problem: saved.problem };
        try {
          await writeModels({ removedIds: [row.id], models: [] });
        } catch (error) {
          current.onUpdated();
          return {
            status: 'failed',
            problem: {
              title: 'The model could not be removed',
              lines: [error instanceof Error ? error.message : String(error)],
            },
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
        const count = threadGraphDiff(graphRef.current, argsRef.current.rows).addable.length;
        const saved = await save((snap) => (snap ? repairBody(snap, argsRef.current.rows) : null));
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
        const saved = await save(build);
        return saved.ok ? { ok: true } : { ok: false, problem: saved.problem };
      },
      { ok: false, busy: true },
    );

  const offers = useMemo(
    () => offeredLinks(graph, args.rows, { chosen: args.execution.chosen }),
    [graph, args.rows, args.execution.chosen],
  );
  const diff = useMemo(() => threadGraphDiff(graph, args.rows), [graph, args.rows]);

  return {
    graph,
    gaps,
    loaded,
    busy,
    status,
    clearStatus: () => setStatus(null),
    isAuto: (link) => autoKeys.has(linkKey(link)),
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
  };
}
