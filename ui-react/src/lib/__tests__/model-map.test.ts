import { describe, expect, it } from 'vitest';

import { contractMatches, findAdapterPath, mapNodesForModel, type ModelRow } from '../model-map';

const transforms = [
  {
    id: 't1',
    name: 'discover frames',
    contracts: [
      { role: 'input', standard_variable_uri: 'sv:raw' },
      { role: 'output', standard_variable_uri: 'sv:frames' },
    ],
  },
  {
    id: 't2',
    name: 'render report',
    contracts: [
      { role: 'input', standard_variable_uri: 'sv:frames' },
      { role: 'output', standard_variable_uri: 'sv:report' },
    ],
  },
];

describe('contractMatches', () => {
  it('compares standard-variable URIs case-insensitively, and falls back to format', () => {
    expect(
      contractMatches({ standard_variable_uri: ' SV:A ' }, { standard_variable_uri: 'sv:a' }),
    ).toBe(true);
    expect(
      contractMatches({ standard_variable_uri: 'sv:a' }, { standard_variable_uri: 'sv:b' }),
    ).toBe(false);
    expect(contractMatches({ format: 'csv' }, { format: 'csv' })).toBe(true);
    expect(contractMatches({ format: 'csv' }, { standard_variable_uri: 'sv:a' })).toBe(false);
  });
});

describe('findAdapterPath', () => {
  const row = { outputContracts: [{ id: 'sv:raw', label: 'raw', format: null }] };

  it('finds the chain of transforms from an output to the outcome', () => {
    expect(findAdapterPath(row, transforms, 'sv:report').map((t) => t.id)).toEqual(['t1', 't2']);
  });

  it('is empty without an outcome, when the outcome is reached directly, or when it cannot be reached', () => {
    expect(findAdapterPath(row, transforms, null)).toEqual([]);
    expect(findAdapterPath(row, transforms, 'sv:raw')).toEqual([]);
    expect(findAdapterPath(row, transforms, 'sv:unreachable')).toEqual([]);
  });
});

describe('mapNodesForModel', () => {
  it('returns the model then one node per adapter stage', () => {
    const model = {
      id: 'm1',
      name: 'Model one',
      description: 'd',
      outputContracts: [{ id: 'sv:raw', label: 'raw', format: null }],
    } as unknown as ModelRow;
    const nodes = mapNodesForModel(model, transforms, 'sv:report');
    expect(nodes.map((node) => [node.id, node.kind])).toEqual([
      ['m1-model', 'model'],
      ['m1-etl-0', 'etl'],
      ['m1-etl-1', 'etl'],
    ]);
    expect(nodes[2]?.standardVariableUri).toBe('sv:report');
  });
});
