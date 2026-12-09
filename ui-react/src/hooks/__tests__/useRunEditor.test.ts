// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RUN_ACTIVE_REASON,
  useRunEditor,
  type EditResult,
  type RemoveResult,
  type UseRunEditorArgs,
} from '@/hooks/useRunEditor';
import {
  EnsembleManagerError,
  getThreadGraph,
  putThreadGraph,
  type ThreadGraph,
} from '@/lib/ensemble-manager';
import { chosenKey, graphBody, type RunMapModel } from '@/lib/run-map';

const { mutate } = vi.hoisted(() => ({ mutate: vi.fn() }));

vi.mock('@/graphql/generated/modeling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/graphql/generated/modeling')>()),
  useSetThreadModelsMutation: () => [mutate],
}));
vi.mock('@/lib/ensemble-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ensemble-manager')>()),
  getThreadGraph: vi.fn(),
  putThreadGraph: vi.fn(),
}));

const get = vi.mocked(getThreadGraph);
const put = vi.mocked(putThreadGraph);

const need = (id: string, sv: string) => ({
  id,
  name: id,
  varIds: [sv],
  varLabels: [sv],
  optional: false,
});
const trans: RunMapModel = {
  id: 'trans',
  name: 'Transcribe',
  isFlow: true,
  outputLabels: ['transcript'],
  outputVarIds: [['sv:transcript']],
  needs: [need('in-audio', 'sv:audio')],
};
const dict: RunMapModel = {
  id: 'dict',
  name: 'Dictionary',
  isFlow: true,
  outputLabels: ['dictionary'],
  outputVarIds: [['sv:dictionary']],
  needs: [need('in-t', 'sv:transcript')],
};
const narr: RunMapModel = {
  id: 'narr',
  name: 'Narrative',
  isFlow: true,
  outputLabels: [],
  needs: [need('in-n', 'sv:other')],
};
const trans2: RunMapModel = { ...trans, id: 'trans2', name: 'Transcribe two' };

const T1 = '2026-12-08T00:00:00Z';
const graphOf = (
  nodes: ThreadGraph['nodes'],
  links: ThreadGraph['links'] = [],
  updated_at = T1,
): ThreadGraph => ({ nodes, links, edits: [], updated_at });
const flow = (key: string, model: RunMapModel) => ({
  key,
  model_id: model.id,
  kind: 'flow' as const,
});
const LINK = { from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } };

const stale = () => new EnsembleManagerError(409, 'stale', 'GRAPH_STALE');
const refusal = () => new EnsembleManagerError(422, 'no', 'GRAPH_NODE_PAUSES');

function setup(rows: RunMapModel[], over: Partial<UseRunEditorArgs> = {}) {
  const onUpdated = vi.fn();
  const base: UseRunEditorArgs = {
    api: 'http://em/v1',
    threadId: 't1',
    userid: 'u',
    threadModels: rows.map((row) => ({
      id: `row-${row.id}`,
      modelcatalog_configuration_id: row.id,
    })),
    rows,
    execution: { chosen: new Set<string>() },
    onUpdated,
    ...over,
  };
  const hook = renderHook((props: UseRunEditorArgs) => useRunEditor(props), {
    initialProps: base,
  });
  return { ...hook, onUpdated, base };
}

let calls: string[] = [];
let stamp = 0;

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  stamp = 0;
  get.mockResolvedValue({ graph: null });
  put.mockImplementation(async (_api, _id, body) => {
    calls.push('put');
    stamp += 1;
    return { graph: { ...body, updated_at: `2026-12-09T00:00:0${stamp}Z` } };
  });
  mutate.mockImplementation(async ({ variables }) => {
    calls.push(variables.removedIds.length > 0 ? 'remove' : 'insert');
    return { data: { insert_thread_model: { returning: [{ id: 'row-new' }] } } };
  });
});

const loaded = (result: { current: { loaded: boolean } }) =>
  waitFor(() => expect(result.current.loaded).toBe(true));

describe('useRunEditor', () => {
  it('reads the graph on mount and writes nothing', async () => {
    get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
    const { result } = setup([trans, dict]);
    await loaded(result);
    expect(result.current.graph?.nodes).toHaveLength(1);
    expect(put).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(result.current.diff.addable.map((m) => m.id)).toEqual(['dict']);
  });

  describe('add', () => {
    beforeEach(() => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
    });

    it('inserts the row, then PUTs the node and its links, then refetches once', async () => {
      const { result, onUpdated } = setup([trans]);
      await loaded(result);
      onUpdated.mockImplementation(() => calls.push('refetch'));
      let outcome;
      await act(async () => {
        outcome = await result.current.add(dict);
      });
      expect(outcome).toEqual({ ok: true });
      expect(calls).toEqual(['insert', 'put', 'refetch']);
      expect(mutate.mock.calls[0]?.[0].variables).toMatchObject({
        threadId: 't1',
        removedIds: [],
        models: [{ thread_id: 't1', modelcatalog_configuration_id: 'dict' }],
        userid: 'u',
      });
      expect(put.mock.calls[0]?.[2]).toEqual({
        nodes: [flow('n1', trans), flow('n2', dict)],
        links: [LINK],
        edits: [],
        base_updated_at: T1,
      });
      expect(result.current.graph?.links).toEqual([LINK]);
      expect(result.current.isAuto(LINK)).toBe(true);
      expect(result.current.status?.text).toBe(
        'Dictionary was added: its sv:transcript input linked itself to Transcribe.',
      );
      expect(result.current.status?.undo).toBeTypeOf('function');
    });

    it('retries once on a fresh snapshot after a stale answer', async () => {
      const fresh = graphOf([flow('n1', trans), flow('n5', narr)], [], '2026-12-09T09:00:00Z');
      put.mockRejectedValueOnce(stale());
      const { result } = setup([trans]);
      await loaded(result);
      get.mockResolvedValueOnce({ graph: fresh });
      await act(async () => {
        await result.current.add(dict);
      });
      expect(put).toHaveBeenCalledTimes(2);
      expect(put.mock.calls[1]?.[2]).toMatchObject({
        base_updated_at: '2026-12-09T09:00:00Z',
        nodes: [flow('n1', trans), flow('n5', narr), flow('n2', dict)],
      });
      expect(put.mock.calls[1]?.[2].links).toEqual([LINK]);
      expect(mutate).toHaveBeenCalledTimes(1);
    });

    it('takes the inserted row back by its id when the graph refuses', async () => {
      put.mockRejectedValueOnce(refusal());
      const { result, onUpdated } = setup([trans]);
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.add(dict);
      });
      expect(outcome).toMatchObject({ ok: false });
      expect(calls).toEqual(['insert', 'remove']);
      expect(mutate.mock.calls[1]?.[0].variables).toMatchObject({
        removedIds: ['row-new'],
        models: [],
      });
      expect(outcome).not.toHaveProperty('leftOnSubtask');
      expect(result.current.graph?.updated_at).toBe(T1);
      expect(onUpdated).toHaveBeenCalledTimes(1);
    });

    it('takes the row back after a second stale answer too', async () => {
      put.mockRejectedValue(stale());
      const { result } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      expect(put).toHaveBeenCalledTimes(2);
      expect(calls).toEqual(['insert', 'remove']);
    });

    it('leaves the row on the sub-task, and says so, when taking it back fails', async () => {
      put.mockRejectedValueOnce(refusal());
      mutate.mockImplementation(async ({ variables }) => {
        if (variables.removedIds.length > 0) throw new Error('hasura down');
        return { data: { insert_thread_model: { returning: [{ id: 'row-new' }] } } };
      });
      const { result, onUpdated } = setup([trans]);
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.add(dict);
      });
      expect(outcome).toMatchObject({ ok: false, leftOnSubtask: true });
      expect(result.current.status?.text).toMatch(/not in the run graph/);
      expect(onUpdated).toHaveBeenCalledTimes(1);
    });

    it('serialises a double add with the lock', async () => {
      const { result } = setup([trans]);
      await loaded(result);
      let first, second;
      await act(async () => {
        const a = result.current.add(dict);
        const b = result.current.add(narr);
        [first, second] = await Promise.all([a, b]);
      });
      expect(first).toEqual({ ok: true });
      expect(second).toEqual({ ok: false, busy: true });
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      expect(result.current.busy).toBe(false);
    });

    it('inserts only, and offers links, with no saved graph', async () => {
      get.mockResolvedValue({ graph: null });
      const { result, onUpdated, rerender, base } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      expect(calls).toEqual(['insert']);
      expect(put).not.toHaveBeenCalled();
      expect(onUpdated).toHaveBeenCalledTimes(1);
      rerender({ ...base, rows: [trans, dict] });
      expect(result.current.offers.offers.map((o) => [o.fromName, o.toName])).toEqual([
        ['Transcribe', 'Dictionary'],
      ]);
    });

    it('refuses without a signed-in user, before any write', async () => {
      const { result } = setup([trans], { userid: undefined });
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.add(dict);
      });
      expect(outcome).toMatchObject({ ok: false });
      expect(mutate).not.toHaveBeenCalled();
    });
  });

  describe('acceptOffer', () => {
    it('creates the graph from the base plus the link, and returns the first-link note', async () => {
      const { result } = setup([trans, dict]);
      await loaded(result);
      let outcome: { note?: string } | undefined;
      await act(async () => {
        outcome = await result.current.acceptOffer({
          from: { modelId: 'trans', output: 0 },
          to: { modelId: 'dict', input: 'in-t' },
        });
      });
      expect(put.mock.calls[0]?.[2]).toEqual({
        nodes: [flow('n1', trans), flow('n2', dict)],
        links: [LINK],
        edits: [],
      });
      expect(outcome?.note).toMatch(/run together as one graph/);
      expect(outcome?.note).toMatch(/sweep a setting/);
      expect(result.current.status?.text).toBe('sv:transcript now comes from Transcribe');
      // Once a graph exists, no more offers.
      expect(result.current.offers.offers).toEqual([]);
    });

    it('names the models the graph leaves out', async () => {
      const pausing: RunMapModel = { ...narr, id: 'pause', name: 'Formulation', pauses: true };
      const { result } = setup([trans, dict, pausing]);
      await loaded(result);
      let outcome: { note?: string } | undefined;
      await act(async () => {
        outcome = await result.current.acceptOffer({
          from: { modelId: 'trans', output: 0 },
          to: { modelId: 'dict', input: 'in-t' },
        });
      });
      expect(outcome?.note).toMatch(/leaves out Formulation/);
    });
  });

  describe('setSource', () => {
    const optionFor = (modelId: string, output: number) =>
      ({
        kind: 'output',
        value: 'x',
        label: 'x',
        from: { nodeId: 'k', modelId, output },
      }) as const;

    it('replaces the link and Undo puts the old one back', async () => {
      get.mockResolvedValue({
        graph: graphOf([flow('n1', trans), flow('n2', dict), flow('n3', trans2)], [LINK]),
      });
      const { result } = setup([trans, dict, trans2]);
      await loaded(result);
      await act(async () => {
        await result.current.setSource({ modelId: 'dict', input: 'in-t' }, optionFor('trans2', 0));
      });
      expect(put.mock.calls[0]?.[2].links).toEqual([
        { from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-t' } },
      ]);
      expect(result.current.status?.text).toBe(
        'sv:transcript now comes from Transcribe two instead of Transcribe',
      );
      await act(async () => {
        await result.current.status?.undo?.();
      });
      expect(put.mock.calls[1]?.[2].links).toEqual([LINK]);
    });

    it('removes the link for the dataset choice, and Undo restores it', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans), flow('n2', dict)], [LINK]) });
      const { result } = setup([trans, dict]);
      await loaded(result);
      await act(async () => {
        await result.current.setSource(
          { modelId: 'dict', input: 'in-t' },
          { kind: 'dataset', value: 'dataset', label: 'A dataset (pick it on Inputs)' },
        );
      });
      expect(put.mock.calls[0]?.[2].links).toEqual([]);
      expect(result.current.status?.text).toBe(
        'sv:transcript will use a dataset you pick on Inputs',
      );
      await act(async () => {
        await result.current.status?.undo?.();
      });
      expect(put.mock.calls[1]?.[2].links).toEqual([LINK]);
    });

    it('refuses a link the rules refuse, writing nothing', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans), flow('n2', dict)], [LINK]) });
      const { result } = setup([trans, dict]);
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.setSource(
          { modelId: 'trans', input: 'in-audio' },
          optionFor('dict', 0),
        );
      });
      expect(outcome).toMatchObject({ ok: false });
      expect(put).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    const twoNodes = () => graphOf([flow('n1', trans), flow('n2', dict)], [LINK]);

    it('PUTs the graph without the node, then removes the row, then refetches', async () => {
      get.mockResolvedValue({ graph: twoNodes() });
      const { result, onUpdated } = setup([trans, dict], {
        refetchExecution: async () => ({ summary: {}, ensembles: {} }),
      });
      await loaded(result);
      onUpdated.mockImplementation(() => calls.push('refetch'));
      let outcome;
      await act(async () => {
        outcome = await result.current.remove('trans');
      });
      // The link goes with the node, so there is something to confirm first.
      expect(outcome).toMatchObject({ status: 'confirm' });
      expect(calls).toEqual([]);
      await act(async () => {
        outcome = await result.current.remove('trans', { confirmed: true });
      });
      expect(outcome).toEqual({ status: 'removed' });
      expect(calls).toEqual(['put', 'remove', 'refetch']);
      expect(put.mock.calls[0]?.[2]).toEqual({
        nodes: [flow('n2', dict)],
        links: [],
        edits: [],
        base_updated_at: T1,
      });
      expect(mutate.mock.calls[0]?.[0].variables).toMatchObject({
        removedIds: ['row-trans'],
        models: [],
      });
    });

    it('removes with no dialog when nothing is lost', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans), flow('n2', dict)]) });
      const { result } = setup([trans, dict]);
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.remove('dict');
      });
      expect(outcome).toEqual({ status: 'removed' });
      expect(calls).toEqual(['put', 'remove']);
    });

    it('skips the PUT for the last node', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.remove('trans');
      });
      expect(calls).toEqual(['remove']);
      expect(put).not.toHaveBeenCalled();
    });

    it('removes with no graph at all', async () => {
      const { result } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.remove('trans');
      });
      expect(calls).toEqual(['remove']);
    });

    it('is blocked, writing nothing, while a run is active', async () => {
      get.mockResolvedValue({ graph: twoNodes() });
      const refetch = vi.fn();
      const { result } = setup([trans, dict], {
        execution: { chosen: new Set(), runActive: true },
        refetchExecution: refetch,
      });
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.remove('dict', { confirmed: true });
      });
      expect(outcome).toEqual({ status: 'blocked', reason: RUN_ACTIVE_REASON });
      expect(RUN_ACTIVE_REASON).toBe(
        'A run is in progress. Remove models after it ends or is cancelled.',
      );
      expect(calls).toEqual([]);
      expect(refetch).not.toHaveBeenCalled();
    });

    it('is blocked when the fresh read shows a run moving', async () => {
      get.mockResolvedValue({ graph: twoNodes() });
      const { result } = setup([trans, dict], {
        refetchExecution: async () => ({ runActive: true }),
      });
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.remove('dict');
      });
      expect(outcome).toMatchObject({ status: 'blocked' });
      expect(calls).toEqual([]);
    });

    it('counts what is lost from the refetched data, not the page copy', async () => {
      get.mockResolvedValue({ graph: twoNodes() });
      const refetch = vi.fn(async () => ({
        summary: { dict: { total_runs: 2 } } as never,
        ensembles: { dict: { id: 'e', bindings: { 'in-t': ['s'], depth: ['3'] } } },
      }));
      const { result } = setup([trans, dict], {
        // The page still shows nothing: stale.
        execution: { chosen: new Set(), summary: {}, ensembles: {} },
        refetchExecution: refetch,
      });
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.remove('dict');
      });
      expect(refetch).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        status: 'confirm',
        loss: { runs: 2, datasetChoices: 1, settings: 1, links: 1 },
        text: 'Remove Dictionary? Its 2 runs, its dataset choices and its settings on this sub-task are deleted. 1 link goes with it.',
      });
      expect(calls).toEqual([]);
    });

    it('writes nothing to the thread when the graph refuses the removal', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans), flow('n2', dict)]) });
      put.mockRejectedValueOnce(refusal());
      const { result } = setup([trans, dict]);
      await loaded(result);
      let outcome;
      await act(async () => {
        outcome = await result.current.remove('dict');
      });
      expect(outcome).toMatchObject({ status: 'failed' });
      expect(mutate).not.toHaveBeenCalled();
    });
  });

  describe('the automatic marker', () => {
    it('is keyed by the link and survives a removal elsewhere', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result, rerender, base } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      expect(result.current.isAuto(LINK)).toBe(true);
      rerender({ ...base, rows: [trans, dict] });

      await act(async () => {
        await result.current.add(narr);
      });
      rerender({
        ...base,
        rows: [trans, dict, narr],
        threadModels: [trans, dict, narr].map((row) => ({
          id: `row-${row.id}`,
          modelcatalog_configuration_id: row.id,
        })),
      });
      await act(async () => {
        await result.current.remove('narr');
      });
      expect(result.current.isAuto(LINK)).toBe(true);
      // The same ends on other keys are a different link.
      expect(
        result.current.isAuto({
          from: { node: 'n1', output: 0 },
          to: { node: 'n9', input: 'in-t' },
        }),
      ).toBe(false);
    });

    it('drops the marker when the link goes, so a link made by hand later is not automatic', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      await act(async () => {
        await result.current.undoAuto(LINK);
      });
      expect(result.current.graph?.links).toEqual([]);
      expect(result.current.isAuto(LINK)).toBe(false);
    });

    it('undoes every link of the add from the status line', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      await act(async () => {
        await result.current.status?.undo?.();
      });
      expect(result.current.graph?.links).toEqual([]);
      expect(result.current.status?.text).toBe('The automatic links were undone.');
    });
  });

  describe('automatic links into an input with a dataset chosen', () => {
    it('leaves it unlinked', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result } = setup([trans], {
        execution: { chosen: new Set([chosenKey('dict', 'in-t')]) },
      });
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      expect(put.mock.calls[0]?.[2].links).toEqual([]);
    });
  });

  describe('repair', () => {
    it('adds every addable model in one PUT, and not before it is asked', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result } = setup([trans, dict, narr]);
      await loaded(result);
      expect(put).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.repair();
      });
      expect(put).toHaveBeenCalledTimes(1);
      expect(put.mock.calls[0]?.[2].nodes.map((n: { model_id: string }) => n.model_id)).toEqual([
        'trans',
        'dict',
        'narr',
      ]);
      expect(result.current.status?.text).toBe('2 models were added to the run graph.');
    });
  });

  describe('apply and describeError', () => {
    it('saves what the builder makes from the snapshot, behind the lock, and skips a null body', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.apply(() => null);
      });
      expect(put).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.apply((snap) =>
          snap ? { body: { nodes: snap.nodes, links: [], edits: [], base_updated_at: T1 } } : null,
        );
      });
      expect(put).toHaveBeenCalledTimes(1);
    });

    it('words a refused save through describeError, with the node names of the body', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      put.mockRejectedValueOnce(refusal());
      const describeError = vi.fn(() => ({ title: 'Refused', lines: ['by the adapter'] }));
      const { result } = setup([trans], { describeError });
      await loaded(result);
      let outcome: Awaited<ReturnType<typeof result.current.apply>> | undefined;
      await act(async () => {
        outcome = await result.current.apply((snap) =>
          snap ? { body: { nodes: snap.nodes, links: [], edits: [] } } : null,
        );
      });
      expect(outcome).toMatchObject({ ok: false, problem: { title: 'Refused' } });
      expect(describeError).toHaveBeenCalledWith(expect.anything(), { n1: 'Transcribe' });
    });
  });

  describe('review fixes', () => {
    const optionFor = (modelId: string, output: number) =>
      ({
        kind: 'output',
        value: 'x',
        label: 'x',
        from: { nodeId: 'k', modelId, output },
      }) as const;
    const datasetOption = { kind: 'dataset', value: 'dataset', label: 'A dataset' } as const;

    it('never gives a new node the key a removed node had', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans), flow('n2', dict)]) });
      const { result, rerender, base } = setup([trans, dict]);
      await loaded(result);
      await act(async () => {
        await result.current.remove('dict', { confirmed: true });
      });
      rerender({
        ...base,
        rows: [trans],
        threadModels: [{ id: 'row-trans', modelcatalog_configuration_id: 'trans' }],
      });
      await act(async () => {
        await result.current.add(narr);
      });
      const keys = put.mock.calls[1]?.[2].nodes.map((node) => node.key);
      expect(keys).toEqual(['n1', 'n3']);
    });

    it('does not auto-link an input the user set to a dataset from the From menu', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', dict)]) });
      const { result } = setup([dict]);
      await loaded(result);
      await act(async () => {
        await result.current.setSource({ modelId: 'dict', input: 'in-t' }, datasetOption);
      });
      expect(result.current.datasetPicks.has(chosenKey('dict', 'in-t'))).toBe(true);
      await act(async () => {
        await result.current.add(trans);
      });
      expect(put.mock.calls.at(-1)?.[2].links).toEqual([]);
    });

    it('does not auto-link an input the user left empty from the From menu', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', dict)]) });
      const { result } = setup([dict]);
      await loaded(result);
      await act(async () => {
        await result.current.setSource(
          { modelId: 'dict', input: 'in-t' },
          { kind: 'empty', value: 'empty', label: 'Leave empty' },
        );
      });
      await act(async () => {
        await result.current.add(trans);
      });
      expect(put.mock.calls.at(-1)?.[2].links).toEqual([]);
    });

    describe('a failed row removal', () => {
      const withLink = () => graphOf([flow('n1', trans), flow('n2', dict)], [LINK]);

      it('puts the node and its link back', async () => {
        get.mockResolvedValue({ graph: withLink() });
        const { result, onUpdated } = setup([trans, dict]);
        await loaded(result);
        mutate.mockRejectedValueOnce(new Error('hasura down'));
        let outcome: RemoveResult | undefined;
        await act(async () => {
          outcome = await result.current.remove('dict', { confirmed: true });
        });
        expect(outcome).toMatchObject({ status: 'failed' });
        expect(put).toHaveBeenCalledTimes(2);
        expect(put.mock.calls[1]?.[2]).toMatchObject({
          nodes: [flow('n1', trans), flow('n2', dict)],
          links: [LINK],
        });
        expect(result.current.graph?.links).toEqual([LINK]);
        const lines = (outcome as Extract<RemoveResult, { status: 'failed' }>).problem.lines;
        expect(lines).toEqual(['hasura down', 'The run graph was put back as it was.']);
        expect(onUpdated).toHaveBeenCalledTimes(1);
      });

      it('says the links were lost when the restore also fails', async () => {
        get.mockResolvedValue({ graph: withLink() });
        const { result } = setup([trans, dict]);
        await loaded(result);
        mutate.mockRejectedValueOnce(new Error('hasura down'));
        put.mockImplementationOnce(async (_api, _id, body) => ({
          graph: { ...body, updated_at: 'x1' },
        }));
        put.mockRejectedValueOnce(refusal());
        let outcome: RemoveResult | undefined;
        await act(async () => {
          outcome = await result.current.remove('dict', { confirmed: true });
        });
        const lines = (outcome as Extract<RemoveResult, { status: 'failed' }>).problem.lines;
        expect(lines[0]).toBe('hasura down');
        expect(lines[1]).toContain('links of Dictionary were lost');
      });
    });

    it('shows no Undo for a dataset choice on an input with no link', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans)]) });
      const { result, rerender, base } = setup([trans]);
      await loaded(result);
      await act(async () => {
        await result.current.add(dict);
      });
      expect(result.current.status?.undo).toBeTypeOf('function');
      rerender({
        ...base,
        rows: [trans, dict],
        threadModels: [
          { id: 'row-trans', modelcatalog_configuration_id: 'trans' },
          { id: 'row-dict', modelcatalog_configuration_id: 'dict' },
        ],
      });
      await act(async () => {
        await result.current.setSource({ modelId: 'trans', input: 'in-audio' }, datasetOption);
      });
      expect(result.current.status?.text).toContain('will use a dataset');
      expect(result.current.status?.undo).toBeUndefined();
    });

    it('describes and undoes against the fresh graph after a stale retry', async () => {
      const freshLink = { from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-t' } };
      const nodes = [flow('n1', trans), flow('n2', dict), flow('n3', trans2)];
      get.mockResolvedValueOnce({ graph: graphOf(nodes) });
      const { result } = setup([trans, dict, trans2]);
      await loaded(result);
      get.mockResolvedValueOnce({ graph: graphOf(nodes, [freshLink], '2026-12-09T09:00:00Z') });
      put.mockRejectedValueOnce(stale());
      await act(async () => {
        await result.current.setSource({ modelId: 'dict', input: 'in-t' }, optionFor('trans', 0));
      });
      expect(result.current.status?.text).toBe(
        'sv:transcript now comes from Transcribe instead of Transcribe two',
      );
      await act(async () => {
        await result.current.status?.undo?.();
      });
      expect(put.mock.calls.at(-1)?.[2].links).toEqual([freshLink]);
    });

    it('refuses every graph write without a signed-in user', async () => {
      get.mockResolvedValue({ graph: graphOf([flow('n1', trans), flow('n2', dict)], [LINK]) });
      const { result } = setup([trans, dict], { userid: undefined });
      await loaded(result);
      const outcomes: EditResult[] = [];
      await act(async () => {
        outcomes.push(
          await result.current.setSource({ modelId: 'dict', input: 'in-t' }, datasetOption),
          await result.current.undoAuto(LINK),
          await result.current.apply((snap) => (snap ? { body: graphBody(snap) } : null)),
          await result.current.acceptOffer({
            from: { modelId: 'trans', output: 0 },
            to: { modelId: 'dict', input: 'in-t' },
          }),
        );
      });
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ ok: false, problem: { title: 'Sign in first' } });
      }
      expect(put).not.toHaveBeenCalled();
    });
  });
});
