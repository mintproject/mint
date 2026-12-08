// @vitest-environment jsdom
import { MockedProvider, type MockedResponse } from '@apollo/client/testing';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import {
  RetiredConfigurationsDocument,
  useRetiredConfigurationIds,
} from '@/hooks/useRetiredConfigurationIds';

const row = (id: string, valid_until: string) => ({
  __typename: 'modelcatalog_configuration',
  id,
  valid_until,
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
});
