import { describe, expect, it } from 'vitest';
import type { ThreadGraph } from '@/lib/ensemble-manager';
import { isLinkedInput, linkedInputs } from '@/lib/thread-graph';

const graph: ThreadGraph = {
  nodes: [
    { key: 't', model_id: 'cfgTranscribe' },
    { key: 'n1', model_id: 'cfgDraft' },
    { key: 'n2', model_id: 'cfgFinish' },
  ],
  links: [
    { from: { node: 't', output: 0 }, to: { node: 'n1', input: 'transcript' } },
    { from: { node: 't', output: 0 }, to: { node: 'n2', input: 'transcript' } },
    { from: { node: 'n1', output: 1 }, to: { node: 'n2', setting: 'lexicon_uri' } },
  ],
};

describe('linkedInputs', () => {
  it('maps each linked input to the model and output that feed it', () => {
    expect(linkedInputs(graph)).toEqual({
      cfgDraft: { transcript: { modelId: 'cfgTranscribe', output: 0 } },
      cfgFinish: { transcript: { modelId: 'cfgTranscribe', output: 0 } },
    });
  });

  it('leaves out links into settings, which never took a dataset', () => {
    expect(isLinkedInput(linkedInputs(graph), 'cfgFinish', 'lexicon_uri')).toBe(false);
  });

  it('is empty with no graph, so every input still needs data', () => {
    expect(linkedInputs(null)).toEqual({});
  });

  it('skips a link whose node is missing from the graph', () => {
    expect(
      linkedInputs({
        nodes: [{ key: 'a', model_id: 'cfgA' }],
        links: [{ from: { node: 'gone', output: 0 }, to: { node: 'a', input: 'x' } }],
      }),
    ).toEqual({});
  });
});
