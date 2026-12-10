import { describe, expect, it } from 'vitest';

import type { ModelRow } from '@/lib/model-map';
import { withDescriptions, type DescribedRow } from '../useModelDescriptions';

const row: DescribedRow = {
  id: 'cfg-1',
  searchIds: ['cfg-1'],
  name: 'Compare',
  description: null,
  region: '',
  producesIds: [],
  producesLabels: [],
  producesNames: [],
  outputContracts: [],
  outputLabels: ['Report', 'Scores'],
  outputVarIds: [[], []],
  outputIds: ['out-report', 'out-scores'],
  needs: [{ id: 'in-lex', name: 'Lexicon', varIds: [], varLabels: [], optional: false }],
  isFlow: true,
  pauses: false,
  takesCollection: false,
} satisfies ModelRow & DescribedRow;

describe('withDescriptions', () => {
  it('keeps the rows as they are until the catalog answers', () => {
    expect(withDescriptions([row], undefined)).toEqual([row]);
  });

  it('adds what the model, each input and each output is, outputs in declaration order', () => {
    const [described] = withDescriptions([row], {
      modelcatalog_configuration: [
        {
          id: 'cfg-1',
          description: ' Compares a lexicon with the frames. ',
          usage_notes: ' How to read it. ',
          inputs: [{ input: { id: 'in-lex', description: 'The lexicon to compare' } }],
          outputs: [
            { output: { id: 'out-scores', description: 'One score per frame' } },
            { output: { id: 'out-report', description: '' } },
          ],
        },
      ],
    });
    expect(described!.description).toBe('Compares a lexicon with the frames.');
    expect(described!.usageNotes).toBe('How to read it.');
    expect(described!.needs[0]!.description).toBe('The lexicon to compare');
    expect(described!.outputDescriptions).toEqual([undefined, 'One score per frame']);
  });

  it('keeps a description the row already has, and a row the catalog does not return', () => {
    const own = { ...row, description: 'Its own words' };
    const other = { ...row, id: 'cfg-2' };
    const [first, second] = withDescriptions([own, other], {
      modelcatalog_configuration: [{ id: 'cfg-1', description: 'Catalog words' }],
    });
    expect(first!.description).toBe('Its own words');
    expect(second).toBe(other);
  });
});
