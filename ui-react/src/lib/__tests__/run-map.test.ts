import { describe, expect, it } from 'vitest';

import type { ThreadGraph } from '@/lib/ensemble-manager';
import type { FlowSettings } from '@/lib/flow-settings';
import {
  LAST_NODE_REASON,
  ONE_OUTPUT_REASON,
  ONE_PLAIN_MODEL_REASON,
  PAUSES_REASON,
  SECOND_LINK_REASON,
  addLinkBody,
  addNodeBody,
  adapterHint,
  buildRunMapView,
  dataFlowColumns,
  editBase,
  effectiveNodes,
  graphRunMapView,
  inputPorts,
  linkRefusal,
  nextNodeKey,
  NODE_KEY_PATTERN,
  outcomeReach,
  outputPorts,
  pruneBody,
  removeLinkBody,
  removeMissingBody,
  removeModelBody,
  removeNodeBody,
  runMapModelFromThreadModel,
  settingPorts,
  suggestions,
  summaryText,
  type RunMapModel,
} from '../run-map';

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
  needs: [need('in-n', 'sv:transcript')],
};
const pausing: RunMapModel = {
  id: 'pause',
  name: 'Formulation',
  isFlow: true,
  pauses: true,
  outputLabels: [],
  needs: [need('in-p', 'sv:transcript')],
};
const plainA: RunMapModel = {
  id: 'plainA',
  name: 'Plain A',
  isFlow: false,
  outputLabels: ['first', 'second'],
  outputVarIds: [['sv:first'], ['sv:second']],
  needs: [need('ignored', 'sv:transcript')],
};
const plainB: RunMapModel = { ...plainA, id: 'plainB', name: 'Plain B' };
const models = [trans, dict, narr, pausing, plainA, plainB];

const saved = (over: Partial<ThreadGraph> = {}): ThreadGraph => ({
  nodes: [
    { key: 'n1', model_id: 'trans', kind: 'flow' },
    { key: 'n2', model_id: 'dict', kind: 'flow' },
  ],
  links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
  edits: [],
  updated_at: '2026-12-03T00:00:00Z',
  ...over,
});

describe('keys', () => {
  it('takes n plus the first free counter and skips keys removed this session', () => {
    expect(nextNodeKey([])).toBe('n1');
    expect(nextNodeKey(['n1', 'n2'])).toBe('n3');
    expect(nextNodeKey(['n1'], ['n2'])).toBe('n3');
    expect(nextNodeKey(['n2'])).toBe('n1');
    expect(
      NODE_KEY_PATTERN.test(nextNodeKey(Array.from({ length: 50 }, (_, i) => `n${i + 1}`))),
    ).toBe(true);
  });
});

describe('ports', () => {
  it('gives a flow a port per input keyed by catalog id, and a port per output', () => {
    expect(inputPorts(dict)).toEqual([
      {
        id: 'in-t',
        label: 'sv:transcript',
        varIds: ['sv:transcript'],
        title: 'in-t\nsv:transcript',
      },
    ]);
    expect(outputPorts(trans)).toEqual([
      {
        index: 0,
        label: 'transcript',
        varIds: ['sv:transcript'],
        title: 'transcript\nsv:transcript',
      },
    ]);
  });

  it('gives a plain model no input ports', () => {
    expect(inputPorts(plainA)).toEqual([]);
    expect(outputPorts(plainA)).toHaveLength(2);
  });

  it('skips an input the catalog gave no id for', () => {
    expect(
      inputPorts({ ...dict, needs: [{ name: 'x', varIds: [], varLabels: [], optional: false }] }),
    ).toEqual([]);
  });

  it('offers a setting only when it is a string, not fixed, not hidden and not thread-filled', () => {
    const setting = (name: string, over: Record<string, unknown> = {}) => ({
      name,
      parameter_id: `p-${name}`,
      visibility: 'shown' as const,
      type: 'string',
      ...over,
    });
    const settings: FlowSettings = {
      settings: [
        setting('lexicon_uri'),
        setting('top_n', { type: 'integer' }),
        setting('locked', { fixed: true }),
        setting('secret', { visibility: 'hidden' }),
        setting('start_date'),
        setting('advanced_one', { visibility: 'advanced', title: 'Advanced one' }),
      ],
      thread_bound: ['start_date'],
    };
    expect(settingPorts(settings)).toEqual([
      { name: 'lexicon_uri', label: 'lexicon uri' },
      { name: 'advanced_one', label: 'Advanced one' },
    ]);
    expect(settingPorts(undefined)).toEqual([]);
  });
});

describe('adding a node', () => {
  it('adds a model on its own, with the first free key', () => {
    const change = addNodeBody(null, narr, models);
    expect(change).toEqual({
      body: { nodes: [{ key: 'n1', model_id: 'narr', kind: 'flow' }], links: [], edits: [] },
    });
  });

  it('carries the base time, the other nodes, links and edits unchanged', () => {
    const edit = {
      node: 'n1',
      output: 0,
      output_id: 'o',
      url: 'u',
      dataset_id: 'd',
      resource_id: 'r',
    };
    const graph = saved({ edits: [edit] });
    const change = addNodeBody(graph, narr, models, new Set(['n3']));
    if (!('body' in change)) throw new Error('refused');
    expect(change.body.nodes.map((n) => n.key)).toEqual(['n1', 'n2', 'n4']);
    expect(change.body.links).toBe(graph.links);
    expect(change.body.edits).toBe(graph.edits);
    expect(change.body.base_updated_at).toBe('2026-12-03T00:00:00Z');
  });

  it('refuses a flow that pauses and a second plain model', () => {
    expect(addNodeBody(null, pausing, models)).toEqual({ refusal: PAUSES_REASON });
    const withPlain = saved({
      nodes: [{ key: 'n1', model_id: 'plainA', kind: 'model' }],
      links: [],
    });
    expect(addNodeBody(withPlain, plainB, models)).toEqual({ refusal: ONE_PLAIN_MODEL_REASON });
  });
});

describe('linking', () => {
  const from = { modelId: 'trans', output: 0 };

  it('adds a link and the dimmed endpoint nodes in the same body', () => {
    const change = addLinkBody(null, models, from, { modelId: 'dict', input: 'in-t' });
    if (!('body' in change)) throw new Error('refused');
    expect(change.body.nodes).toEqual([
      { key: 'n1', model_id: 'trans', kind: 'flow' },
      { key: 'n2', model_id: 'dict', kind: 'flow' },
    ]);
    expect(change.body.links).toEqual([
      { from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } },
    ]);
    expect(change.body.base_updated_at).toBeUndefined();
  });

  it('adds one node when the other end is already in the run, and links a setting', () => {
    const graph = saved();
    const change = addLinkBody(graph, models, from, { modelId: 'narr', setting: 'lexicon_uri' });
    if (!('body' in change)) throw new Error('refused');
    expect(change.body.nodes.map((n) => n.key)).toEqual(['n1', 'n2', 'n3']);
    expect(change.body.links[1]).toEqual({
      from: { node: 'n1', output: 0 },
      to: { node: 'n3', setting: 'lexicon_uri' },
    });
  });

  it('refuses a second link into an input, and says to remove the existing one', () => {
    expect(
      linkRefusal(
        saved(),
        models,
        { modelId: 'narr', output: 0 },
        { modelId: 'dict', input: 'in-t' },
      ),
    ).toBe(SECOND_LINK_REASON);
  });

  it('refuses a second link into a setting', () => {
    const graph = saved({
      links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', setting: 's' } }],
    });
    expect(linkRefusal(graph, models, from, { modelId: 'dict', setting: 's' })).toBe(
      SECOND_LINK_REASON,
    );
  });

  it('refuses a link into a plain model, into a pausing flow, to itself and around a loop', () => {
    expect(linkRefusal(null, models, from, { modelId: 'plainA', input: 'x' })).toMatch(
      /plain model/,
    );
    expect(linkRefusal(null, models, from, { modelId: 'pause', input: 'in-p' })).toContain(
      PAUSES_REASON,
    );
    expect(linkRefusal(null, models, from, { modelId: 'trans', input: 'in-audio' })).toMatch(
      /itself/,
    );
    expect(
      linkRefusal(
        saved(),
        models,
        { modelId: 'dict', output: 0 },
        { modelId: 'trans', input: 'in-audio' },
      ),
    ).toMatch(/loop/);
  });

  it('lets a plain model feed from one output only', () => {
    const graph = saved({
      nodes: [
        { key: 'n1', model_id: 'plainA', kind: 'model' },
        { key: 'n2', model_id: 'dict', kind: 'flow' },
      ],
      links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
    });
    expect(
      linkRefusal(
        graph,
        models,
        { modelId: 'plainA', output: 1 },
        { modelId: 'narr', input: 'in-n' },
      ),
    ).toBe(ONE_OUTPUT_REASON);
    expect(
      linkRefusal(
        graph,
        models,
        { modelId: 'plainA', output: 0 },
        { modelId: 'narr', input: 'in-n' },
      ),
    ).toBeNull();
  });
});

describe('suggestions', () => {
  it('matches an output to another flow input by standard-variable URI only', () => {
    const list = suggestions(saved(), models);
    expect(list.map((s) => [s.from.modelId, s.to.modelId, s.to.input])).toEqual([
      ['trans', 'narr', 'in-n'],
    ]);
    expect(list[0]?.uri).toBe('sv:transcript');
  });

  it('suggests nothing from a format-only match', () => {
    const formatOnly: RunMapModel = {
      ...dict,
      needs: [{ id: 'in-t', name: 'in', varIds: [], varLabels: [], optional: false }],
    };
    expect(suggestions(null, [trans, formatOnly])).toEqual([]);
  });

  it('suggests nothing into a pausing flow, a plain model or a linked input', () => {
    const list = suggestions(saved(), models);
    expect(list.some((s) => s.to.modelId === 'pause')).toBe(false);
    expect(list.some((s) => s.to.modelId === 'plainA')).toBe(false);
    expect(list.some((s) => s.to.modelId === 'dict')).toBe(false);
  });
});

describe('removing', () => {
  const edit = {
    node: 'n1',
    output: 0,
    output_id: 'o',
    url: 'u',
    dataset_id: 'd',
    resource_id: 'r',
  };

  it('drops the edit on a removed link when no other link reads that output', () => {
    expect(removeLinkBody(saved({ edits: [edit] }), 0)).toMatchObject({
      links: [],
      edits: [],
      nodes: saved().nodes,
      base_updated_at: '2026-12-03T00:00:00Z',
    });
  });

  it('keeps the edit when another link still reads the output', () => {
    const graph = saved({
      edits: [edit],
      nodes: [...saved().nodes, { key: 'n3', model_id: 'narr', kind: 'flow' }],
      links: [
        ...saved().links,
        { from: { node: 'n1', output: 0 }, to: { node: 'n3', input: 'in-n' } },
      ],
    });
    const body = removeLinkBody(graph, 0);
    expect(body.links).toHaveLength(1);
    expect(body.edits).toEqual([edit]);
  });

  it('removes a node with its links and the edits on its outputs, never another node', () => {
    const change = removeNodeBody(saved({ edits: [edit] }), 'n1');
    if (!('body' in change)) throw new Error('refused');
    expect(change.body.nodes.map((n) => n.key)).toEqual(['n2']);
    expect(change.body.links).toEqual([]);
    expect(change.body.edits).toEqual([]);
  });

  it('refuses to remove the last node', () => {
    const one = saved({ nodes: [{ key: 'n1', model_id: 'trans', kind: 'flow' }], links: [] });
    expect(removeNodeBody(one, 'n1')).toEqual({ refusal: LAST_NODE_REASON });
  });
});

describe('summary, outcome and hints', () => {
  it('counts models and links in the run and the selected models left out', () => {
    expect(summaryText(saved(), [trans, dict, narr])).toMatchObject({
      run: 'This run: 2 models, 1 link.',
      notInRun: '1 selected model is not in this run.',
      leftOut: null,
    });
    expect(summaryText(saved(), [trans, dict]).notInRun).toBeNull();
  });

  it('counts every thread model while no graph is saved, as Review does', () => {
    expect(summaryText(null, [trans, dict])).toEqual({
      run: 'This run: 2 models, 0 links.',
      notInRun: null,
      leftOut: null,
    });
    const empty = { nodes: [], links: [] } as ThreadGraph;
    expect(summaryText(empty, [trans, dict, narr]).run).toBe('This run: 3 models, 0 links.');
  });

  it('names the models a first edit will keep out of a graph run', () => {
    const text = summaryText(null, [trans, pausing, plainA, plainB]);
    expect(text.run).toBe('This run: 4 models, 0 links.');
    expect(text.leftOut).toBe(
      'A graph run cannot take Formulation, Plain B; editing the map leaves them out.',
    );
  });

  it('finds the outputs whose standard variable is the outcome', () => {
    expect(outcomeReach(saved(), models, 'sv:transcript')).toEqual([
      { modelId: 'trans', output: 0, inRun: true },
    ]);
    expect(outcomeReach(saved(), models, 'sv:first')).toEqual([
      { modelId: 'plainA', output: 0, inRun: false },
      { modelId: 'plainB', output: 0, inRun: false },
    ]);
    expect(outcomeReach(saved(), models, null)).toEqual([]);
  });

  it('names the adapter stages as a hint', () => {
    const model: RunMapModel = {
      ...narr,
      outputContracts: [{ id: 'sv:frames', label: 'frames', format: null }],
    };
    const transforms = [
      {
        id: 't1',
        name: 'discover frames',
        contracts: [
          { role: 'input', standard_variable_uri: 'sv:frames' },
          { role: 'output', standard_variable_uri: 'sv:mid' },
        ],
      },
      {
        id: 't2',
        name: 'render report',
        contracts: [
          { role: 'input', standard_variable_uri: 'sv:mid' },
          { role: 'output', standard_variable_uri: 'sv:goal' },
        ],
      },
    ];
    expect(adapterHint(model, transforms, 'sv:goal')).toBe(
      'not part of this run: can reach the outcome through discover frames, then render report',
    );
    expect(adapterHint(model, transforms, null)).toBeNull();
    expect(adapterHint(model, transforms, 'sv:nowhere')).toBeNull();
  });
});

describe('dataFlowColumns', () => {
  const cols = (ids: string[], edges: [string, string][]) =>
    Object.fromEntries(
      dataFlowColumns(
        ids,
        edges.map(([from, to]) => ({ from, to })),
      ),
    );

  it('puts sources left and uses the longest chain', () => {
    expect(
      cols(
        ['c', 'b', 'a'],
        [
          ['a', 'b'],
          ['b', 'c'],
          ['a', 'c'],
        ],
      ),
    ).toEqual({ a: 0, b: 1, c: 2 });
  });

  it('falls back to column 0 for nodes in a cycle', () => {
    expect(
      cols(
        ['a', 'b', 'c'],
        [
          ['a', 'b'],
          ['b', 'a'],
          ['b', 'c'],
        ],
      ),
    ).toEqual({ a: 0, b: 0, c: 1 });
  });
});

describe('buildRunMapView layout and ports', () => {
  it('places a source left of its consumer, and a suggestion-only consumer right of its source', () => {
    const view = buildRunMapView({ graph: saved(), models });
    const x = (id: string) => view.nodes.find((n) => n.modelId === id)!.x;
    expect(x('trans')).toBeLessThan(x('dict'));
    // narr is not in the run, but the suggestion trans -> narr still puts it right of trans.
    expect(x('trans')).toBeLessThan(x('narr'));
  });

  it('shows a setting only when linked or while an output is picked', () => {
    const settingPortsByModel = { narr: [{ name: 'lexicon_uri', label: 'lexicon uri' }] };
    const idle = buildRunMapView({ graph: saved(), models, settingPortsByModel });
    expect(idle.nodes.find((n) => n.modelId === 'narr')).toMatchObject({
      settings: [],
      hiddenSettings: 1,
      hiddenSettingLabels: ['lexicon uri'],
    });
    const picking = buildRunMapView({
      graph: saved(),
      models,
      settingPortsByModel,
      picking: { modelId: 'trans', output: 0 },
    });
    expect(picking.nodes.find((n) => n.modelId === 'narr')!.settings).toHaveLength(1);
    expect(picking.nodes.find((n) => n.modelId === 'narr')!.height).toBeGreaterThan(
      idle.nodes.find((n) => n.modelId === 'narr')!.height - 31,
    );
  });

  it('prefers the declared output label, else the standard-variable slug', () => {
    const labelled: RunMapModel = {
      ...trans,
      outputContracts: [{ id: 'sv:transcript', label: 'Transcripts' }],
    };
    expect(outputPorts(labelled)[0]).toMatchObject({ label: 'Transcripts' });
    expect(outputPorts(labelled)[0]!.title).toContain('sv:transcript');
    const bare: RunMapModel = {
      ...trans,
      outputLabels: [''],
      outputVarIds: [['https://x.org/standard_variables/document_collection__text']],
    };
    expect(outputPorts(bare)[0]!.label).toBe('document_collection__text');
  });
});

describe('buildRunMapView', () => {
  it('draws every model: in-run ones live, the rest dimmed with their reasons', () => {
    const view = buildRunMapView({
      graph: saved(),
      models,
      settingPortsByModel: { narr: [{ name: 'lexicon_uri', label: 'lexicon uri' }] },
      outcome: 'sv:transcript',
    });
    const node = (id: string) => view.nodes.find((n) => n.modelId === id)!;
    expect(view.nodes).toHaveLength(6);
    expect(node('trans')).toMatchObject({ inRun: true, key: 'n1', status: null });
    expect(node('dict').inputs[0]).toMatchObject({ id: 'in-t', linked: true });
    expect(node('narr')).toMatchObject({
      inRun: false,
      status: 'not in this run',
      addReason: null,
    });
    expect(node('narr').settings).toEqual([]);
    expect(node('narr').hiddenSettings).toBe(1);
    expect(node('pause').addReason).toBe(PAUSES_REASON);
    expect(view.links).toEqual([
      expect.objectContaining({ index: 0, fromId: 'n1', toId: 'n2', label: 'transcript' }),
    ]);
    expect(view.suggestions).toHaveLength(1);
    expect(view.outcome).toMatchObject({ reached: true });
    expect(view.outcomeEdges).toHaveLength(1);
  });

  it('says a node with no links runs on its own, and disables removing the last node', () => {
    const view = buildRunMapView({
      graph: saved({ nodes: [{ key: 'n1', model_id: 'trans', kind: 'flow' }], links: [] }),
      models: [trans],
    });
    expect(view.nodes[0]).toMatchObject({
      status: 'runs on its own',
      removeReason: LAST_NODE_REASON,
    });
  });

  it('keeps a graph node whose model left the thread as a missing node', () => {
    const view = buildRunMapView({ graph: saved(), models: [trans] });
    expect(view.nodes.find((n) => n.key === 'n2')).toMatchObject({ missing: true, name: 'dict' });
  });

  it('says the outcome is not reached when no in-run output produces it', () => {
    const view = buildRunMapView({ graph: saved(), models, outcome: 'sv:first' });
    expect(view.outcome?.reached).toBe(false);
  });

  it('draws an empty map from no graph', () => {
    const view = buildRunMapView({ graph: null, models: [trans] });
    expect(view.nodes[0]).toMatchObject({ inRun: false, status: 'not in this run' });
    expect(view.links).toEqual([]);
  });
});

describe('the Run map of a graph run', () => {
  const a: RunMapModel = { id: 'a', name: 'A', isFlow: true, outputLabels: ['out'] };
  const b: RunMapModel = {
    id: 'b',
    name: 'B',
    isFlow: true,
    outputLabels: [],
    needs: [{ id: 'in', name: 'in', varIds: ['sv'], varLabels: ['sv'], optional: false }],
  };
  const c: RunMapModel = { id: 'c', name: 'C', isFlow: true, outputLabels: [] };

  it('draws the run’s own nodes, and only the links of the map now whose ends did not change', () => {
    const graph: ThreadGraph = {
      nodes: [
        { key: 'x', model_id: 'a' },
        { key: 'y', model_id: 'b' },
        { key: 'z', model_id: 'c' },
      ],
      links: [
        { from: { node: 'x', output: 0 }, to: { node: 'y', input: 'in' } },
        { from: { node: 'x', output: 0 }, to: { node: 'z', input: 'in' } },
      ],
    };
    const view = graphRunMapView({
      nodes: [
        { key: 'x', model_id: 'a' },
        { key: 'y', model_id: 'b' },
      ],
      graph,
      models: [a, b, c],
    });
    expect(view.nodes.map((node) => node.id)).toEqual(['x', 'y']);
    expect(view.links.map((link) => `${link.fromId}>${link.toId}`)).toEqual(['x>y']);
    expect(view.suggestions).toEqual([]);
    expect(view.nodes.every((node) => !node.addReason && !node.removeReason && !node.hint)).toBe(
      true,
    );
  });

  it('drops a link when a key now names another model', () => {
    const view = graphRunMapView({
      nodes: [
        { key: 'x', model_id: 'a' },
        { key: 'y', model_id: 'c' },
      ],
      graph: {
        nodes: [
          { key: 'x', model_id: 'a' },
          { key: 'y', model_id: 'b' },
        ],
        links: [{ from: { node: 'x', output: 0 }, to: { node: 'y', input: 'in' } }],
      },
      models: [a, b, c],
    });
    expect(view.links).toEqual([]);
  });

  it('makes a map row from a thread model, outputs labelled as the Models step labels them', () => {
    const row = runMapModelFromThreadModel({
      id: 'm',
      name: 'Model',
      isFlow: true,
      input_parameters: [],
      input_files: [
        { id: 'i1', name: 'recordings', variables: ['Audio'], variableIds: ['sv:audio'] },
      ],
      output_files: [
        { id: 'o1', name: 'transcripts', variables: ['sv:text'], variableLabels: ['Transcript'] },
        { id: 'o2', name: 'report', variables: [] },
      ],
    });
    expect(row.outputLabels).toEqual(['Transcript', 'report']);
    expect(row.outputVarIds).toEqual([['sv:text'], []]);
    expect(row.needs).toEqual([
      { id: 'i1', name: 'recordings', varIds: ['sv:audio'], varLabels: ['Audio'], optional: false },
    ]);
  });
});

describe('what runs: one selector', () => {
  it('is every thread model, linkless, when the graph is empty or missing', () => {
    expect(effectiveNodes(null, [trans, dict]).map((n) => [n.key, n.model_id, n.kind])).toEqual([
      ['n1', 'trans', 'flow'],
      ['n2', 'dict', 'flow'],
    ]);
    expect(effectiveNodes({ nodes: [], links: [] }, [trans])).toHaveLength(1);
    expect(effectiveNodes(saved(), [trans, dict, narr])).toEqual(saved().nodes);
  });

  it('draws every model of an unsaved thread as in the run, with nothing left to add', () => {
    const view = buildRunMapView({
      graph: { nodes: effectiveNodes(null, [trans, dict]), links: [] },
      models: [trans, dict],
    });
    expect(view.nodes.every((node) => node.inRun && node.addReason === null)).toBe(true);
    expect(view.nodes.map((node) => node.status)).toEqual(['runs on its own', 'runs on its own']);
  });
});

describe('the first edit saves the full set', () => {
  it('keeps out what addRefusal refuses, in thread order', () => {
    const base = editBase(null, models);
    expect(base.graph.nodes.map((n) => n.model_id)).toEqual(['trans', 'dict', 'narr', 'plainA']);
    expect(base.leftOut).toEqual([
      { modelId: 'pause', reason: PAUSES_REASON },
      { modelId: 'plainB', reason: ONE_PLAIN_MODEL_REASON },
    ]);
  });

  it('puts every accepted model, the link and base_updated_at in one body', () => {
    const empty: ThreadGraph = { nodes: [], links: [], updated_at: '2026-12-03T00:00:00Z' };
    const change = addLinkBody(
      editBase(empty, models).graph,
      models,
      { modelId: 'trans', output: 0 },
      { modelId: 'dict', input: 'in-t' },
    );
    expect(change).toMatchObject({
      body: {
        nodes: [
          { key: 'n1', model_id: 'trans' },
          { key: 'n2', model_id: 'dict' },
          { key: 'n3', model_id: 'narr' },
          { key: 'n5', model_id: 'plainA' },
        ],
        links: [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
        base_updated_at: '2026-12-03T00:00:00Z',
      },
    });
  });

  it('removing a model saves the rest; a refused model stays out', () => {
    const change = removeModelBody(null, models, 'narr');
    expect('body' in change && change.body.nodes.map((n) => n.model_id)).toEqual([
      'trans',
      'dict',
      'plainA',
    ]);
    const outside = removeModelBody(null, models, 'pause');
    expect('body' in outside && outside.body.nodes).toHaveLength(4);
  });
});

describe('pruning on deselect', () => {
  it('drops the node, its links and the edits nothing reads', () => {
    const edit = {
      node: 'n1',
      output: 0,
      output_id: 'o',
      url: 'u',
      dataset_id: 'd',
      resource_id: 'r',
    };
    const graph = saved({ edits: [edit] });
    const pruned = pruneBody(graph, new Set(['dict']))!;
    expect(pruned.body.nodes.map((n) => n.key)).toEqual(['n1']);
    expect(pruned.body.links).toEqual([]);
    expect(pruned.body.edits).toEqual([]);
    expect(pruned.droppedLinks).toBe(1);
    expect(pruned.body.base_updated_at).toBe('2026-12-03T00:00:00Z');
  });

  it('may prune every node, and does nothing for a model that is not on the graph', () => {
    expect(pruneBody(saved(), new Set(['trans', 'dict']))!.body.nodes).toEqual([]);
    expect(pruneBody(saved(), new Set(['narr']))).toBeNull();
  });
});

describe('missing nodes', () => {
  const withGone = (): ThreadGraph =>
    saved({
      nodes: [...saved().nodes, { key: 'n3', model_id: 'gone', kind: 'flow' }],
    });

  it('names a missing node from the catalog, and falls back to its URI', () => {
    const named = buildRunMapView({
      graph: withGone(),
      models: [trans, dict],
      catalog: { gone: { name: 'Old model', retired: true } },
    });
    const node = named.nodes.find((n) => n.missing)!;
    expect(node.name).toBe('Old model');
    expect(node.retired).toBe(true);
    const bare = buildRunMapView({ graph: withGone(), models: [trans, dict] });
    expect(bare.nodes.find((n) => n.missing)!.name).toBe('gone');
    expect(bare.nodes.find((n) => n.missing)!.retired).toBe(false);
  });

  it('removes every missing node in one body', () => {
    const change = removeMissingBody(withGone(), [trans, dict]);
    expect('body' in change && change.body.nodes.map((n) => n.key)).toEqual(['n1', 'n2']);
  });

  it('replaces the graph with the thread models when every node is missing', () => {
    const allGone: ThreadGraph = { nodes: [{ key: 'n1', model_id: 'gone' }], links: [] };
    const change = removeMissingBody(allGone, [trans, dict]);
    expect('body' in change && change.body.nodes.map((n) => n.model_id)).toEqual(['trans', 'dict']);
    expect(removeMissingBody(allGone, [])).toEqual({ refusal: LAST_NODE_REASON });
  });

  it('flags a retired configuration on its node', () => {
    const view = buildRunMapView({
      graph: saved(),
      models: [{ ...trans, retired: true }, dict],
    });
    expect(view.nodes.find((n) => n.modelId === 'trans')!.retired).toBe(true);
    expect(view.nodes.find((n) => n.modelId === 'dict')!.retired).toBe(false);
  });
});
