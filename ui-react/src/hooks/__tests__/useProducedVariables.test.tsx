// @vitest-environment jsdom
import { MockedProvider, type MockedResponse } from '@apollo/client/testing';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { ProducedVariablesDocument, useProducedVariables } from '@/hooks/useProducedVariables';

const variable = (id: string, label: string, description: string | null = null) => ({
  __typename: 'modelcatalog_standard_variable',
  id,
  label,
  description,
});

let outputCount = 0;
const output = (...variables: Array<ReturnType<typeof variable> | null>) => {
  const n = ++outputCount;
  return {
    __typename: 'modelcatalog_configuration_output',
    configuration_id: 'cfg',
    output_id: `out-${n}`,
    output: {
      __typename: 'modelcatalog_dataset_specification',
      id: `out-${n}`,
      presentations: variables.map((standard_variable, i) => ({
        __typename: 'modelcatalog_dataset_specification_presentation',
        dataset_specification_id: `out-${n}`,
        presentation_id: `p-${n}-${i}`,
        presentation: {
          __typename: 'modelcatalog_variable_presentation',
          id: `p-${n}-${i}`,
          standard_variable,
        },
      })),
    },
  };
};

const REPORT = variable('sv-report', 'document_collection__sensemaking_report', 'A report');
const WEIGHT = variable('sv-weight', 'document_collection_science_domain__weight');
const TERMS = variable('sv-terms', 'lexicon__term_set');

function mockFor(ids: string[], configurations: unknown[]): MockedResponse {
  return {
    request: { query: ProducedVariablesDocument, variables: { ids } },
    result: { data: { modelcatalog_configuration: configurations } },
  };
}

function wrap(mocks: MockedResponse[]) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <MockedProvider mocks={mocks}>{children}</MockedProvider>;
  };
}

describe('useProducedVariables', () => {
  it('counts the producers of each variable and sorts by count, then label', async () => {
    const mocks = [
      mockFor(
        ['cfg-a', 'cfg-b'],
        [
          {
            __typename: 'modelcatalog_configuration',
            id: 'cfg-a',
            // The same variable on two outputs of one configuration counts once.
            outputs: [output(REPORT, WEIGHT), output(REPORT), output(null)],
          },
          {
            __typename: 'modelcatalog_configuration',
            id: 'cfg-b',
            outputs: [output(TERMS, REPORT)],
          },
        ],
      ),
    ];
    const { result } = renderHook(() => useProducedVariables(['cfg-a', 'cfg-b']), {
      wrapper: wrap(mocks),
    });
    await waitFor(() => expect(result.current.variables).toHaveLength(3));
    expect(result.current.variables).toEqual([
      { id: 'sv-report', label: REPORT.label, description: 'A report', producers: 2 },
      { id: 'sv-weight', label: WEIGHT.label, description: null, producers: 1 },
      { id: 'sv-terms', label: TERMS.label, description: null, producers: 1 },
    ]);
    expect(result.current.loading).toBe(false);
  });

  it('asks nothing and returns nothing when there are no configurations', () => {
    const { result } = renderHook(() => useProducedVariables([]), { wrapper: wrap([]) });
    expect(result.current).toEqual({ variables: [], loading: false });
  });
});
