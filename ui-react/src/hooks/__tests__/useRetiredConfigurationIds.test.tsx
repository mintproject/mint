// @vitest-environment jsdom
import { MockedProvider, type MockedResponse } from '@apollo/client/testing';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import {
  ConfigurationLabelsDocument,
  RetiredConfigurationsDocument,
  useRetiredConfigurationIds,
} from '@/hooks/useRetiredConfigurationIds';

const row = (id: string, valid_until: string, replaced_by: string | null = null) => ({
  __typename: 'modelcatalog_configuration',
  id,
  valid_until,
  replaced_by,
});

function wrap(mocks: MockedResponse[]) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <MockedProvider mocks={mocks}>{children}</MockedProvider>;
  };
}

describe('useRetiredConfigurationIds', () => {
  it('collects the configurations whose valid_until has passed', async () => {
    const mocks: MockedResponse[] = [
      {
        request: { query: RetiredConfigurationsDocument },
        result: {
          data: {
            modelcatalog_configuration: [
              row('old', '2020-01-01'),
              row('future', '2999-01-01'),
              row('garbage', 'someday'),
            ],
          },
        },
      },
    ];
    const { result } = renderHook(() => useRetiredConfigurationIds(), { wrapper: wrap(mocks) });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect([...result.current.retiredIds]).toEqual(['old']);
  });

  it('keeps a stable set between renders', async () => {
    const mocks: MockedResponse[] = [
      {
        request: { query: RetiredConfigurationsDocument },
        result: { data: { modelcatalog_configuration: [row('old', '2020-01-01')] } },
      },
    ];
    const { result, rerender } = renderHook(() => useRetiredConfigurationIds(), {
      wrapper: wrap(mocks),
    });
    await waitFor(() => expect(result.current.retiredIds.size).toBe(1));
    const first = result.current.retiredIds;
    rerender();
    expect(result.current.retiredIds).toBe(first);
  });

  it('returns an empty set when the query fails', async () => {
    const mocks: MockedResponse[] = [
      { request: { query: RetiredConfigurationsDocument }, error: new Error('boom') },
    ];
    const { result } = renderHook(() => useRetiredConfigurationIds(), { wrapper: wrap(mocks) });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.retiredIds.size).toBe(0);
  });

  it('maps each retired configuration to its successor and names the end of the chain', async () => {
    const mocks: MockedResponse[] = [
      {
        request: { query: RetiredConfigurationsDocument },
        result: {
          data: {
            modelcatalog_configuration: [
              row('a', '2020-01-01', 'b'),
              row('b', '2020-02-01', 'c'),
              row('lone', '2020-01-01'),
              // Not retired: its successor is ignored.
              row('future', '2999-01-01', 'zzz'),
            ],
          },
        },
      },
      {
        request: { query: ConfigurationLabelsDocument, variables: { ids: ['b', 'c'] } },
        result: {
          data: {
            modelcatalog_configuration: [
              { __typename: 'modelcatalog_configuration', id: 'c', label: 'Model C' },
            ],
          },
        },
      },
    ];
    const { result } = renderHook(() => useRetiredConfigurationIds(), { wrapper: wrap(mocks) });

    await waitFor(() => expect(result.current.replacedBy.size).toBe(2));
    expect(Object.fromEntries(result.current.replacedBy)).toEqual({ a: 'b', b: 'c' });
    await waitFor(() =>
      expect(result.current.updateTarget('a')).toEqual({ id: 'c', label: 'Model C' }),
    );
    expect(result.current.updateTarget('lone')).toBeNull();
    expect(result.current.updateTarget('c')).toBeNull();
  });

  it('still names the target by id when the labels cannot be read', async () => {
    const mocks: MockedResponse[] = [
      {
        request: { query: RetiredConfigurationsDocument },
        result: { data: { modelcatalog_configuration: [row('a', '2020-01-01', 'b')] } },
      },
      {
        request: { query: ConfigurationLabelsDocument, variables: { ids: ['b'] } },
        error: new Error('boom'),
      },
    ];
    const { result } = renderHook(() => useRetiredConfigurationIds(), { wrapper: wrap(mocks) });

    await waitFor(() => expect(result.current.updateTarget('a')).toEqual({ id: 'b', label: '' }));
  });

  it('offers no update when the query fails', async () => {
    const mocks: MockedResponse[] = [
      { request: { query: RetiredConfigurationsDocument }, error: new Error('boom') },
    ];
    const { result } = renderHook(() => useRetiredConfigurationIds(), { wrapper: wrap(mocks) });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.replacedBy.size).toBe(0);
    expect(result.current.updateTarget('a')).toBeNull();
  });
});
