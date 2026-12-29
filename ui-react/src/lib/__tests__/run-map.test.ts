import { describe, expect, it } from 'vitest';

import type { ThreadGraph } from '@/lib/ensemble-manager';
import type { FlowSettings } from '@/lib/flow-settings';
import {
  LAST_NODE_REASON,
  RUN_GRAPH_ONE_PLAIN_REASON,
  RUN_MAP_HEAD_HEIGHT,
  RUN_MAP_NEED_DOT_Y,
  RUN_MAP_SECTION_HEIGHT,
  RUN_GRAPH_PAUSES_REASON,
  addModelChange,
  addedStatus,
  autoLinks,
  chosenKey,
  connectionToLink,
  firstLinkNote,
  fitLine,
  fromFitText,
  fromOptions,
  linkKey,
  matchingOutputs,
  namesSource,
  modelsWithRuns,
  offeredLinks,
  openInputCount,
  openInputsText,
  removeConfirmText,
  removeLoss,
  repairBody,
  replaceLinkBody,
  replaceSourceChange,
  sharedVariable,
  threadGraphDiff,
  unlinkBody,
  ONE_OUTPUT_REASON,
  ONE_PLAIN_MODEL_REASON,
  PAUSES_REASON,
  SECOND_LINK_REASON,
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
  removeMissingBody,
  removeNodeBody,
  runMapModelFromThreadModel,
  settingPorts,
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
        label: 'in-t',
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

  it('says what fills a setting: the thread value, the default, or nothing a required one needs', () => {
    const setting = (name: string, over: Partial<FlowSettings['settings'][number]> = {}) => ({
      name,
      parameter_id: `cfg_setting_${name}`,
      visibility: 'shown' as const,
      type: 'string',
      ...over,
    });
    const settings: FlowSettings = {
      settings: [
        setting('problem_statement', { required: true }),
        setting('saved_one', { required: true }),
        setting('match_mode', { default: 'auto' }),
        setting('lexicon_uri', { default: '' }),
      ],
      thread_bound: [],
    };
    expect(settingPorts(settings, { cfg_setting_saved_one: ['from the thread'] })).toEqual([
      { name: 'problem_statement', label: 'problem statement', needsValue: true },
      { name: 'saved_one', label: 'saved one', valueText: 'from the thread' },
      { name: 'match_mode', label: 'match mode', valueText: 'auto' },
      { name: 'lexicon_uri', label: 'lexicon uri' },
    ]);
  });

  it('always draws a setting that needs a value, and leaves it out of the disclosure count', () => {
    const view = buildRunMapView({
      graph: null,
      models: [
        {
          id: 'draft',
          name: 'Draft',
          isFlow: true,
          outputLabels: [],
          needs: [],
        },
      ],
      settingPortsByModel: {
        draft: [
          { name: 'problem_statement', label: 'problem statement', needsValue: true },
          { name: 'lexicon_uri', label: 'lexicon uri' },
        ],
      },
    });
    const node = view.nodes[0]!;
    expect(node.settings.map((port) => port.name)).toEqual(['problem_statement']);
    expect(node.linkableSettings.map((port) => port.name)).toEqual([
      'problem_statement',
      'lexicon_uri',
    ]);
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

describe('removing', () => {
  const edit = {
    node: 'n1',
    output: 0,
    output_id: 'o',
    url: 'u',
    dataset_id: 'd',
    resource_id: 'r',
  };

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
  it('spreads models with no links over columns instead of one tall column', () => {
    const four = [trans, dict, plainA, plainB];
    const graph = saved({
      nodes: four.map((m, i) => ({ key: `n${i}`, model_id: m.id, kind: 'model' as const })),
      links: [],
    });
    const view = buildRunMapView({ graph, models: four });
    const xs = new Set(view.nodes.map((n) => n.x));
    expect(xs.size).toBeGreaterThanOrEqual(2);
    const stacked = view.nodes.reduce((sum, n) => sum + n.height + 24, 24);
    expect(view.height).toBeLessThan(stacked * 0.75);
  });

  it('keeps a linked chain in depth columns and puts a loose model in an existing column', () => {
    const graph = saved({
      nodes: [
        { key: 'n1', model_id: 'trans', kind: 'flow' },
        { key: 'n2', model_id: 'dict', kind: 'flow' },
        { key: 'n3', model_id: 'plainA', kind: 'model' },
      ],
    });
    const view = buildRunMapView({ graph, models });
    const x = (id: string) => view.nodes.find((n) => n.modelId === id)!.x;
    expect(x('trans')).toBeLessThan(x('dict'));
    expect([x('trans'), x('dict')]).toContain(x('plainA'));
  });

  it('places a source left of its consumer', () => {
    const view = buildRunMapView({ graph: saved(), models });
    const x = (id: string) => view.nodes.find((n) => n.modelId === id)!.x;
    expect(x('trans')).toBeLessThan(x('dict'));
  });

  it('draws a setting on the card only when linked, and lists it for the side panel', () => {
    const settingPortsByModel = { narr: [{ name: 'lexicon_uri', label: 'lexicon uri' }] };
    const idle = buildRunMapView({ graph: saved(), models, settingPortsByModel });
    const narr = idle.nodes.find((n) => n.modelId === 'narr')!;
    expect(narr.settings).toEqual([]);
    expect(narr.linkableSettings).toEqual([
      expect.objectContaining({ name: 'lexicon_uri', linked: false }),
    ]);
    expect(narr.handles.map((handle) => handle.id)).not.toContain('set:lexicon_uri');
  });

  it('puts a dot on each need row and each make row, at the row positions', () => {
    const view = buildRunMapView({ graph: saved(), models });
    const dict = view.nodes.find((n) => n.modelId === 'dict')!;
    const target = dict.handles.find((handle) => handle.id === 'in:in-t')!;
    expect(target.type).toBe('target');
    expect(target.y).toBe(RUN_MAP_HEAD_HEIGHT + RUN_MAP_SECTION_HEIGHT + RUN_MAP_NEED_DOT_Y);
    const source = view.nodes
      .find((n) => n.modelId === 'trans')!
      .handles.find((h) => h.type === 'source')!;
    expect(source.y).toBeGreaterThan(RUN_MAP_HEAD_HEIGHT);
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
    expect(outputPorts(bare)[0]!.label).toBe('Document collection text');
  });
});

describe('buildRunMapView', () => {
  it('draws every model: a node of the graph live, the rest as not in the run graph yet', () => {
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
      status: 'Not in the run graph yet',
      addReason: null,
    });
    expect(node('narr').settings).toEqual([]);
    expect(node('narr').linkableSettings).toHaveLength(1);
    expect(node('pause').addReason).toBe(RUN_GRAPH_PAUSES_REASON);
    expect(view.links).toEqual([
      expect.objectContaining({ index: 0, fromId: 'n1', toId: 'n2', label: 'transcript' }),
    ]);
    expect(view.outcome).toMatchObject({ reached: true });
    expect(view.outcomeEdges).toHaveLength(1);
  });

  it('says nothing about a node with no links', () => {
    const view = buildRunMapView({
      graph: saved({ nodes: [{ key: 'n1', model_id: 'trans', kind: 'flow' }], links: [] }),
      models: [trans],
    });
    expect(view.nodes[0]).toMatchObject({ status: null, addReason: null });
  });

  it('keeps a graph node whose model left the thread as a missing node', () => {
    const view = buildRunMapView({ graph: saved(), models: [trans] });
    expect(view.nodes.find((n) => n.key === 'n2')).toMatchObject({ missing: true, name: 'dict' });
  });

  it('says the outcome is not reached when no in-run output produces it', () => {
    const view = buildRunMapView({ graph: saved(), models, outcome: 'sv:first' });
    expect(view.outcome?.reached).toBe(false);
  });

  it('draws the models of a thread with no graph as not in the run graph yet', () => {
    const view = buildRunMapView({ graph: null, models: [trans] });
    expect(view.nodes[0]).toMatchObject({ inRun: false, status: 'Not in the run graph yet' });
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
    expect(view.nodes.every((node) => !node.addReason && !node.hint)).toBe(true);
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
    expect(row.outputLabels).toEqual(['transcripts', 'report']);
    expect(row.outputVarIds).toEqual([['sv:text'], []]);
    expect(row.needs).toEqual([
      { id: 'i1', name: 'recordings', varIds: ['sv:audio'], varLabels: ['Audio'], optional: false },
    ]);
  });
});

describe('readable names on a thread model', () => {
  it('prefers the dataset label over the standard-variable code name', () => {
    const row = runMapModelFromThreadModel({
      id: 'm',
      name: 'Sensemaking',
      isFlow: true,
      input_parameters: [],
      input_files: [
        {
          id: 'i1',
          name: 'Documents',
          variables: ['document_collection__text'],
          variableIds: ['sv:text'],
        },
      ],
      output_files: [
        {
          id: 'o1',
          name: 'Sensemaking report',
          variables: ['sv:report'],
          variableLabels: ['document_collection__sensemaking_report'],
        },
      ],
    });
    expect(row.outputLabels).toEqual(['Sensemaking report']);
    expect(outputPorts(row)[0]!.label).toBe('Sensemaking report');
    expect(inputPorts(row)[0]!.label).toBe('Documents');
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
    expect(view.nodes.map((node) => node.status)).toEqual([null, null]);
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

describe('the match', () => {
  it('matches a standard variable on another model, ignoring case, never the same model', () => {
    expect(sharedVariable({ varIds: ['SV:Transcript'] }, { varIds: ['sv:transcript'] })).toBe(
      'sv:transcript',
    );
    expect(sharedVariable({ varIds: [] }, { varIds: ['sv:transcript'] })).toBeNull();
    const input = inputPorts(dict)[0]!;
    expect(matchingOutputs([trans, dict, narr], 'dict', input).map((m) => m.modelId)).toEqual([
      'trans',
    ]);
    // dict makes sv:dictionary, so nothing but its own output could match itself: still excluded
    const selfish: RunMapModel = { ...dict, outputVarIds: [['sv:transcript']] };
    expect(matchingOutputs([selfish], 'dict', input)).toEqual([]);
  });

  it('never matches an input to a plain model (it has no input ports)', () => {
    expect(inputPorts(plainA)).toEqual([]);
  });
});

const trans2: RunMapModel = { ...trans, id: 'trans2', name: 'Transcribe two' };
const form: RunMapModel = {
  id: 'form',
  name: 'Formulation finish',
  isFlow: true,
  outputLabels: ['draft'],
  outputVarIds: [['sv:draft']],
  needs: [
    need('in-t2', 'sv:transcript'),
    {
      id: 'in-lex',
      name: 'in-lex',
      varIds: ['sv:dictionary'],
      varLabels: ['Lexicon'],
      optional: true,
    },
  ],
};
const none = { modelsWithRuns: new Set<string>(), chosen: new Set<string>() };
const nodeOf = (key: string, model: RunMapModel) => ({
  key,
  model_id: model.id,
  kind: model.isFlow ? ('flow' as const) : ('model' as const),
});
const graphOf = (nodes: ThreadGraph['nodes'], links: ThreadGraph['links'] = []): ThreadGraph => ({
  nodes,
  links,
  edits: [],
  updated_at: '2026-12-08T00:00:00Z',
});

describe('autoLinks', () => {
  it('links each input of the new model with exactly one match', () => {
    const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', dict)]);
    const result = autoLinks(graph, [trans, dict], 'dict', none);
    expect(result.links.map((l) => l.link)).toEqual([
      { from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } },
    ]);
    expect(result.links[0]?.intoNew).toBe(true);
  });

  it('does not guess between two matches, and reports them', () => {
    const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', trans2), nodeOf('n3', dict)]);
    const result = autoLinks(graph, [trans, trans2, dict], 'dict', none);
    expect(result.links).toEqual([]);
    expect(result.ambiguous).toEqual([{ modelId: 'dict', input: 'in-t', label: 'in-t', count: 2 }]);
  });

  it('skips an input with a dataset chosen', () => {
    const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', dict)]);
    const chosen = new Set([chosenKey('dict', 'in-t')]);
    expect(autoLinks(graph, [trans, dict], 'dict', { ...none, chosen }).links).toEqual([]);
  });

  it('links out of the new model into an unlinked input whose only match it is', () => {
    const graph = graphOf([nodeOf('n1', dict), nodeOf('n2', trans)]);
    const result = autoLinks(graph, [dict, trans], 'trans', none);
    expect(result.links.map((l) => [l.from.modelId, l.to.modelId, l.intoNew])).toEqual([
      ['trans', 'dict', false],
    ]);
  });

  it('leaves a node with runs, a reuse policy or a chosen dataset alone', () => {
    const base = [nodeOf('n1', dict), nodeOf('n2', trans)];
    const withRuns = { ...none, modelsWithRuns: new Set(['dict']) };
    expect(autoLinks(graphOf(base), [dict, trans], 'trans', withRuns).links).toEqual([]);
    const reuse = graphOf([{ ...nodeOf('n1', dict), reuse_policy: 'always_rerun' }, base[1]!]);
    expect(autoLinks(reuse, [dict, trans], 'trans', none).links).toEqual([]);
    const chosen = { ...none, chosen: new Set([chosenKey('dict', 'in-t')]) };
    expect(autoLinks(graphOf(base), [dict, trans], 'trans', chosen).links).toEqual([]);
  });

  it('leaves a linked input where it is and says a later producer could also feed it', () => {
    const graph = graphOf(
      [nodeOf('n1', trans), nodeOf('n2', dict), nodeOf('n3', trans2)],
      [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
    );
    const result = autoLinks(graph, [trans, dict, trans2], 'trans2', none);
    expect(result.links).toEqual([]);
    expect(result.later).toEqual([
      { modelId: 'dict', input: 'in-t', label: 'in-t', keptFrom: 'Transcribe' },
    ]);
    expect(addedStatus(trans2, [trans, dict, trans2], result)).toBe(
      "Transcribe two was added. Dictionary's in-t could also come from Transcribe two; it stays on Transcribe.",
    );
  });

  it('never links into a plain model, and reads the status line for a made link', () => {
    const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', plainA)]);
    expect(autoLinks(graph, [trans, plainA], 'plainA', none).links).toEqual([]);
    const g2 = graphOf([nodeOf('n1', trans), nodeOf('n2', dict)]);
    const made = autoLinks(g2, [trans, dict], 'dict', none);
    expect(addedStatus(dict, [trans, dict], made)).toBe(
      'Dictionary was added: its in-t input linked itself to Transcribe.',
    );
  });

  it('refuses a loop and a link out of a model that cannot join', () => {
    const a: RunMapModel = {
      ...trans,
      id: 'a',
      name: 'A',
      outputVarIds: [['sv:y']],
      needs: [need('a-in', 'sv:x')],
    };
    const b: RunMapModel = {
      ...trans,
      id: 'b',
      name: 'B',
      outputVarIds: [['sv:x']],
      needs: [need('b-in', 'sv:y')],
    };
    const result = autoLinks(graphOf([nodeOf('n1', a), nodeOf('n2', b)]), [a, b], 'b', none);
    // A feeds B (b-in), then B would feed A: a loop.
    expect(result.links.map((l) => l.to.modelId)).toEqual(['b']);
    const lone: RunMapModel = { ...a, needs: [need('self', 'sv:y')] };
    expect(autoLinks(graphOf([nodeOf('n1', lone)]), [lone], 'a', none).links).toEqual([]);
  });
});

describe('offeredLinks', () => {
  it('offers the same matches with no saved graph, and saves nothing', () => {
    const { offers } = offeredLinks(null, [trans, dict], { chosen: new Set() });
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      from: { modelId: 'trans', output: 0 },
      to: { modelId: 'dict', input: 'in-t' },
      fromName: 'Transcribe',
      toName: 'Dictionary',
    });
  });

  it('offers nothing once a graph exists, for a chosen input, or for two matches', () => {
    expect(offeredLinks(saved(), [trans, dict], { chosen: new Set() }).offers).toEqual([]);
    expect(
      offeredLinks(null, [trans, dict], { chosen: new Set([chosenKey('dict', 'in-t')]) }).offers,
    ).toEqual([]);
    const two = offeredLinks(null, [trans, trans2, dict], { chosen: new Set() });
    expect(two.offers.filter((o) => o.to.modelId === 'dict')).toEqual([]);
    expect(two.ambiguous).toEqual([{ modelId: 'dict', input: 'in-t', label: 'in-t', count: 2 }]);
  });

  it('names what the first link leaves out', () => {
    expect(firstLinkNote([], [trans])).toMatch(/run together as one graph/);
    expect(firstLinkNote([{ modelId: 'pause', reason: 'x' }], [pausing])).toMatch(
      /leaves out Formulation\./,
    );
  });
});

describe('fromOptions', () => {
  const view = buildRunMapView({
    graph: graphOf([nodeOf('n1', trans), nodeOf('n2', dict), nodeOf('n3', form)]),
    models: [trans, dict, form],
  });

  it('lists the matches, then every other output, then the dataset', () => {
    const options = fromOptions(view, 'n2', { input: 'in-t' });
    expect(options.map((o) => [o.kind, o.label, o.group])).toEqual([
      ['unset', 'Choose a source…', undefined],
      ['output', 'transcript — Transcribe', undefined],
      ['output', 'draft — Formulation finish', 'Other outputs'],
      ['dataset', 'A dataset (pick it on Inputs)', undefined],
    ]);
    expect(options[1]?.from).toEqual({ nodeId: 'n1', modelId: 'trans', output: 0 });
  });

  it('offers leave-empty for an optional input only, and no unset entry once linked', () => {
    const lexicon = fromOptions(view, 'n3', { input: 'in-lex' }).map((o) => o.kind);
    expect(lexicon).toContain('empty');
    expect(fromOptions(view, 'n3', { input: 'in-t2' }).map((o) => o.kind)).not.toContain('empty');
    const linked = buildRunMapView({
      graph: saved(),
      models: [trans, dict],
    });
    expect(fromOptions(linked, 'n2', { input: 'in-t' })[0]?.kind).toBe('output');
  });

  it('gives a setting the default and no match, and a plain model nothing', () => {
    const options = fromOptions(view, 'n2', { setting: 'lexicon' });
    expect(options.at(-1)).toMatchObject({ kind: 'default', label: "The flow's default" });
    expect(options.filter((o) => o.group === undefined && o.kind === 'output')).toEqual([]);
    const plainView = buildRunMapView({ graph: graphOf([nodeOf('n1', plainA)]), models: [plainA] });
    expect(fromOptions(plainView, 'n1', { input: 'ignored' })).toEqual([]);
  });

  it('says how many outputs fit when two do', () => {
    const two = buildRunMapView({
      graph: graphOf([nodeOf('n1', trans), nodeOf('n2', trans2), nodeOf('n3', dict)]),
      models: [trans, trans2, dict],
    });
    expect(fromFitText(two, 'n3', 'in-t')).toBe('2 outputs fit: choose one');
    expect(fromFitText(view, 'n2', 'in-t')).toBeNull();
  });
});

describe('replacing and removing a link', () => {
  const edit = {
    node: 'n1',
    output: 0,
    output_id: 'o',
    url: 'u',
    dataset_id: 'd',
    resource_id: 'r',
  };

  it('puts one link into a target, replacing the old one, and drops an edit nothing reads', () => {
    const graph = saved({
      nodes: [...saved().nodes, nodeOf('n3', trans2)],
      edits: [edit],
    });
    const next = replaceLinkBody(graph, {
      from: { node: 'n3', output: 0 },
      to: { node: 'n2', input: 'in-t' },
    });
    expect(next.links).toEqual([
      { from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-t' } },
    ]);
    expect(next.edits).toEqual([]);
    expect(next.base_updated_at).toBe('2026-12-03T00:00:00Z');
  });

  it('keeps an edit another link still reads', () => {
    const graph = saved({
      nodes: [...saved().nodes, nodeOf('n3', narr)],
      links: [
        ...saved().links,
        { from: { node: 'n1', output: 0 }, to: { node: 'n3', input: 'in-n' } },
      ],
      edits: [edit],
    });
    const next = unlinkBody(graph, { node: 'n2', input: 'in-t' });
    expect(next.links).toHaveLength(1);
    expect(next.edits).toEqual([edit]);
    expect(unlinkBody(next as unknown as ThreadGraph, { node: 'n3', input: 'in-n' }).edits).toEqual(
      [],
    );
  });

  it('checks a replacement with the old link out of the way', () => {
    const graph = saved({ nodes: [...saved().nodes, nodeOf('n3', trans2)] });
    const change = replaceSourceChange(
      graph,
      [trans, dict, trans2],
      { modelId: 'trans2', output: 0 },
      { modelId: 'dict', input: 'in-t' },
    );
    expect('body' in change && change.body.links).toEqual([
      { from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-t' } },
    ]);
    expect(
      replaceSourceChange(
        graph,
        [trans, dict, trans2],
        { modelId: 'dict', output: 0 },
        { modelId: 'dict', input: 'in-t' },
      ),
    ).toEqual({ refusal: 'a model cannot feed itself' });
  });

  it('keys a link by its ends, not its place in the list', () => {
    expect(linkKey({ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } })).toBe(
      'n1#0>n2#in:in-t',
    );
    expect(linkKey({ from: { node: 'n1', output: 1 }, to: { node: 'n2', setting: 'lex' } })).toBe(
      'n1#1>n2#set:lex',
    );
  });
});

describe('connectionToLink', () => {
  const view = buildRunMapView({
    graph: graphOf(
      [nodeOf('n1', trans), nodeOf('n2', dict), nodeOf('n3', form), nodeOf('n4', plainA)],
      [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
    ),
    models: [trans, dict, form, plainA],
  });

  it('reads handle ids back into a link', () => {
    expect(
      connectionToLink(
        { source: 'n2', target: 'n3', sourceHandle: 'out:0', targetHandle: 'in:in-lex' },
        view,
      ),
    ).toEqual({
      from: { modelId: 'dict', output: 0 },
      to: { modelId: 'form', input: 'in-lex' },
    });
    expect(
      connectionToLink(
        { source: 'n1', target: 'n3', sourceHandle: 'out:0', targetHandle: 'set:lex' },
        view,
      ),
    ).toEqual({ from: { modelId: 'trans', output: 0 }, to: { modelId: 'form', setting: 'lex' } });
  });

  it('gives the refusal linkRefusal gives, but lets a drop replace a linked input', () => {
    expect(
      connectionToLink(
        { source: 'n2', target: 'n2', sourceHandle: 'out:0', targetHandle: 'in:in-t' },
        view,
      ),
    ).toEqual({ refusal: 'a model cannot feed itself' });
    expect(
      connectionToLink(
        { source: 'n1', target: 'n4', sourceHandle: 'out:0', targetHandle: 'in:ignored' },
        view,
      ),
    ).toEqual({ refusal: 'a plain model cannot take a link' });
    // dict -> trans would loop (trans already feeds dict)
    expect(
      connectionToLink(
        { source: 'n2', target: 'n1', sourceHandle: 'out:0', targetHandle: 'in:in-audio' },
        view,
      ),
    ).toEqual({ refusal: 'that link would make a loop' });
    // n3's draft onto dict's already linked input replaces it
    expect(
      connectionToLink(
        { source: 'n3', target: 'n2', sourceHandle: 'out:0', targetHandle: 'in:in-t' },
        view,
      ),
    ).toEqual({ from: { modelId: 'form', output: 0 }, to: { modelId: 'dict', input: 'in-t' } });
  });

  it('refuses a handle it cannot read', () => {
    expect(
      connectionToLink(
        { source: 'n1', target: 'n2', sourceHandle: 'x', targetHandle: 'in:in-t' },
        view,
      ),
    ).toHaveProperty('refusal');
  });
});

describe('fit lines', () => {
  it('says how a model not on the map would fit', () => {
    const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', form)]);
    expect(fitLine(dict, [trans, form], graph, null)).toBe('Can take in-t from Transcribe');
    // dict makes sv:dictionary: form's Lexicon input is unlinked
    const maker: RunMapModel = { ...dict, needs: [] };
    expect(fitLine(maker, [trans, form], graph, null)).toBe(
      'Can fill in-lex on Formulation finish',
    );
    const outcomeOnly: RunMapModel = { ...dict, needs: [], outputVarIds: [['sv:goal']] };
    expect(fitLine(outcomeOnly, [trans, form], graph, 'SV:Goal')).toBe('Makes the desired outcome');
    expect(fitLine(outcomeOnly, [trans, form], graph, null)).toBeNull();
    expect(fitLine(trans, [trans, form], graph, null)).toBeNull();
  });

  it('does not offer to fill an input that already has a link', () => {
    const graph = graphOf(
      [nodeOf('n1', trans), nodeOf('n2', form), nodeOf('n3', dict)],
      [{ from: { node: 'n3', output: 0 }, to: { node: 'n2', input: 'in-lex' } }],
    );
    const maker: RunMapModel = { ...dict, id: 'dict2', needs: [] };
    expect(fitLine(maker, [trans, form, dict], graph, null)).toBeNull();
  });
});

describe('the last node', () => {
  const stale = graphOf([nodeOf('n1', dict)]);

  it('brings the same model back as the node it was', () => {
    const change = addModelChange(stale, dict, []);
    expect(change).toEqual({
      body: {
        nodes: [nodeOf('n1', dict)],
        links: [],
        edits: [],
        base_updated_at: '2026-12-08T00:00:00Z',
      },
    });
  });

  it('replaces the stale node with the live models plus the new one for a different model', () => {
    const change = addModelChange(stale, trans, [narr]);
    expect('body' in change && change.body.nodes.map((n) => [n.key, n.model_id])).toEqual([
      ['n1', 'narr'],
      ['n2', 'trans'],
    ]);
    expect('body' in change && change.body.base_updated_at).toBe('2026-12-08T00:00:00Z');
  });

  it('refuses a model the fresh graph cannot take', () => {
    expect(addModelChange(stale, pausing, [])).toEqual({ refusal: PAUSES_REASON });
  });

  it('adds beside the live nodes when the graph is not stale', () => {
    const change = addModelChange(saved(), narr, [trans, dict]);
    expect('body' in change && change.body.nodes.map((n) => n.model_id)).toEqual([
      'trans',
      'dict',
      'narr',
    ]);
  });
});

describe('the sub-task against its graph', () => {
  const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', plainA), nodeOf('n9', dict)]);

  it('splits models outside the graph into addable and ineligible, and lists missing nodes', () => {
    const diff = threadGraphDiff(graph, [trans, plainA, narr, pausing, plainB]);
    expect(diff.addable.map((m) => m.id)).toEqual(['narr']);
    expect(diff.ineligible.map((i) => [i.model.id, i.reason])).toEqual([
      ['pause', RUN_GRAPH_PAUSES_REASON],
      ['plainB', RUN_GRAPH_ONE_PLAIN_REASON],
    ]);
    expect(diff.missing.map((n) => n.model_id)).toEqual(['dict']);
  });

  it('lets only the first of two new plain models in, and says nothing without a graph', () => {
    const only = graphOf([nodeOf('n1', trans)]);
    const diff = threadGraphDiff(only, [trans, plainA, plainB]);
    expect(diff.addable.map((m) => m.id)).toEqual(['plainA']);
    expect(diff.ineligible.map((i) => i.model.id)).toEqual(['plainB']);
    expect(threadGraphDiff(null, [trans, plainA])).toEqual({
      addable: [],
      ineligible: [],
      missing: [],
    });
  });

  it('repairs with one body of every addable model', () => {
    const only = graphOf([nodeOf('n1', trans)]);
    const change = repairBody(only, [trans, narr, dict, pausing]);
    expect('body' in change && change.body.nodes.map((n) => [n.key, n.model_id])).toEqual([
      ['n1', 'trans'],
      ['n2', 'narr'],
      ['n3', 'dict'],
    ]);
    expect(repairBody(only, [trans])).toHaveProperty('refusal');
  });
});

describe('open inputs', () => {
  it('counts inputs with no link, no chosen dataset and not optional', () => {
    const graph = graphOf([nodeOf('n1', trans), nodeOf('n2', form)]);
    // trans: in-audio open; form: in-t2 open, in-lex optional
    expect(openInputCount(graph, [trans, form])).toBe(2);
    const linked = graphOf(
      [nodeOf('n1', trans), nodeOf('n2', form)],
      [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t2' } }],
    );
    expect(openInputCount(linked, [trans, form], new Set([chosenKey('trans', 'in-audio')]))).toBe(
      0,
    );
    expect(openInputCount(null, [trans, plainA])).toBe(1);
  });

  it('words the hint', () => {
    expect(openInputsText(1)).toBe('1 input needs a source');
    expect(openInputsText(3)).toBe('3 inputs need a source');
    expect(openInputsText(0)).toBeNull();
  });
});

describe('what Remove loses', () => {
  it('counts runs, dataset choices, settings and links, and words the dialog', () => {
    const graph = graphOf(
      [nodeOf('n1', trans), nodeOf('n2', dict)],
      [{ from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'in-t' } }],
    );
    const loss = removeLoss(dict, graph, {
      summary: { total_runs: 2 },
      bindings: { 'in-t': ['slice'], max_words: ['10'], empty: [] },
    });
    expect(loss).toEqual({ runs: 2, datasetChoices: 1, settings: 1, links: 1 });
    expect(removeConfirmText('Dictionary', loss)).toBe(
      'Remove Dictionary? Its 2 runs, its dataset choices and its settings on this sub-task are deleted. 1 link goes with it.',
    );
  });

  it('says nothing when nothing would be lost', () => {
    const loss = removeLoss(dict, null, {});
    expect(loss).toEqual({ runs: 0, datasetChoices: 0, settings: 0, links: 0 });
    expect(removeConfirmText('Dictionary', loss)).toBeNull();
    expect(removeConfirmText('Dictionary', { ...loss, links: 2 })).toBe(
      'Remove Dictionary? 2 links go with it.',
    );
  });

  it('reads the models with runs from a summary', () => {
    expect([
      ...modelsWithRuns({ a: { total_runs: 1 }, b: { total_runs: 0 }, c: { submitted_runs: 2 } }),
    ]).toEqual(['a', 'c']);
  });
});

describe('what an input says it takes', () => {
  it('names a source by its whole name or the part before a colon, as words', () => {
    const text = "The lexicon to compare, e.g. Formulation draft's lexicon";
    expect(namesSource(text, 'Formulation draft')).toBe(true);
    expect(namesSource(text, 'Formulation draft: read the documents')).toBe(true);
    expect(namesSource(text, 'Dictionary')).toBe(false);
    expect(namesSource(text, 'lex')).toBe(false);
    expect(namesSource(undefined, 'Formulation draft')).toBe(false);
  });

  it('carries descriptions to the ports, and recommends the source an input names', () => {
    const draft: RunMapModel = {
      id: 'draft',
      name: 'Formulation draft',
      isFlow: true,
      outputLabels: ['Draft lexicon'],
      outputVarIds: [['sv:lexicon']],
      outputDescriptions: ['The terms the draft found.'],
      needs: [],
    };
    const disc: RunMapModel = { ...draft, id: 'disc', name: 'Dictionary', outputDescriptions: [] };
    const cmp: RunMapModel = {
      id: 'cmp',
      name: 'Compare',
      isFlow: true,
      outputLabels: [],
      needs: [
        {
          id: 'in-lex',
          name: 'Lexicon',
          varIds: ['sv:lexicon'],
          varLabels: ['lexicon'],
          optional: false,
          description: 'e.g. Formulation draft lexicon',
        },
      ],
    };
    expect(outputPorts(draft)[0]!.description).toBe('The terms the draft found.');
    expect(inputPorts(cmp)[0]!.description).toBe('e.g. Formulation draft lexicon');
    const view = buildRunMapView({ graph: null, models: [draft, disc, cmp] });
    const options = fromOptions(view, 'm:cmp', { input: 'in-lex' }).filter(
      (option) => option.kind === 'output',
    );
    expect(options.map((option) => [option.sourceName, Boolean(option.recommended)])).toEqual([
      ['Formulation draft', true],
      ['Dictionary', false],
    ]);
    expect(options[0]).toMatchObject({
      outputLabel: 'Draft lexicon',
      description: 'The terms the draft found.',
    });
  });

  it("carries a setting's description", () => {
    const settings: FlowSettings = {
      settings: [
        {
          name: 'lexicon_uri',
          parameter_id: 'p1',
          type: 'string',
          visibility: 'shown',
          description: ' Drop weak pairs. ',
          default: 'file.json',
        },
      ],
      thread_bound: [],
    };
    expect(settingPorts(settings)[0]).toMatchObject({
      description: 'Drop weak pairs.',
      valueText: 'file.json',
    });
  });
});
