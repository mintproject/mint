import { describe, expect, it } from 'vitest';

import { emptyUnlinkedSettings } from '@/lib/empty-settings';
import type { ThreadGraph } from '@/lib/ensemble-manager';
import type { FlowSetting, FlowSettings } from '@/lib/flow-settings';

const setting = (name: string, extra: Partial<FlowSetting> = {}): FlowSetting => ({
  name,
  parameter_id: `p-${name}`,
  visibility: 'shown',
  type: 'string',
  ...extra,
});

// Shaped like the sense-making flows: a lexicon file setting, a problem statement, a choice, a
// number, and the dates the thread fills in.
const finish: FlowSettings = {
  settings: [
    setting('lexicon', { title: 'Lexicon' }),
    setting('problem_statement'),
    setting('mode', { choices: [{ value: 'fast' }] }),
    setting('fixed_one', { fixed: true }),
    setting('top_n', { type: 'integer' }),
    setting('hidden_one', { visibility: 'hidden' }),
    setting('start_date'),
    setting('with_default', { default: 'x' }),
  ],
  thread_bound: ['start_date'],
};

const names = { finish: 'Formulation finish', draft: 'Formulation draft' };

const graphWith = (links: ThreadGraph['links']): ThreadGraph =>
  ({
    nodes: [
      { key: 'n1', model_id: 'draft', kind: 'flow' },
      { key: 'n2', model_id: 'finish', kind: 'flow' },
    ],
    links,
    edits: [],
  }) as ThreadGraph;

describe('emptyUnlinkedSettings', () => {
  it('names each empty, unlinked setting a link could fill, and nothing else', () => {
    const found = emptyUnlinkedSettings({
      modelIds: ['finish'],
      names,
      settingsByModel: { finish },
      bindings: {},
      graph: null,
    });
    expect(found.map((item) => item.label)).toEqual([
      'Formulation finish: Lexicon',
      'Formulation finish: problem statement',
    ]);
  });

  it('leaves out a setting with a value on the thread', () => {
    const found = emptyUnlinkedSettings({
      modelIds: ['finish'],
      names,
      settingsByModel: { finish },
      bindings: { finish: { 'p-problem_statement': ['How do airports plan?'], 'p-lexicon': [''] } },
      graph: null,
    });
    expect(found.map((item) => item.setting)).toEqual(['lexicon']);
  });

  it('leaves out a setting another node links into', () => {
    const found = emptyUnlinkedSettings({
      modelIds: ['finish'],
      names,
      settingsByModel: { finish },
      bindings: {},
      graph: graphWith([
        { from: { node: 'n1', output: 0 }, to: { node: 'n2', setting: 'lexicon' } },
      ]),
    });
    expect(found.map((item) => item.setting)).toEqual(['problem_statement']);
  });

  it('does not count a link into another node, or into an input', () => {
    const found = emptyUnlinkedSettings({
      modelIds: ['finish'],
      names,
      settingsByModel: { finish },
      bindings: {},
      graph: graphWith([
        { from: { node: 'n2', output: 0 }, to: { node: 'n1', setting: 'lexicon' } },
        { from: { node: 'n1', output: 0 }, to: { node: 'n2', input: 'lexicon' } },
      ]),
    });
    expect(found.map((item) => item.setting)).toEqual(['lexicon', 'problem_statement']);
  });

  it('claims nothing for a flow whose settings could not be read', () => {
    expect(
      emptyUnlinkedSettings({
        modelIds: ['finish', 'draft'],
        names,
        settingsByModel: {},
        bindings: {},
        graph: null,
      }),
    ).toEqual([]);
  });

  it('keeps the order of the flows given, and falls back to the model id for a name', () => {
    const draft: FlowSettings = { settings: [setting('corpus_note')], thread_bound: [] };
    const found = emptyUnlinkedSettings({
      modelIds: ['other', 'finish'],
      names,
      settingsByModel: { other: draft, finish },
      bindings: {},
      graph: null,
    });
    expect(found.map((item) => item.label)).toEqual([
      'other: corpus note',
      'Formulation finish: Lexicon',
      'Formulation finish: problem statement',
    ]);
  });
});
