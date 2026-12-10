import { MockedProvider, type MockedResponse } from '@apollo/client/testing';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RetiredConfigurationsDocument } from '@/hooks/useRetiredConfigurationIds';
import { getThreadModelUpdate } from '@/lib/ensemble-manager';
import { useModelUpdates } from '../useModelUpdates';

vi.mock('@/lib/ensemble-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ensemble-manager')>()),
  getThreadModelUpdate: vi.fn(),
  postThreadModelUpdate: vi.fn(),
}));

const row = (id: string, replaced_by: string | null) => ({
  __typename: 'modelcatalog_configuration',
  id,
  valid_until: '2020-01-01',
  replaced_by,
});

const mocks: MockedResponse[] = [
  {
    request: { query: RetiredConfigurationsDocument },
    result: {
      data: {
        modelcatalog_configuration: [row('a', 'a2'), row('b', 'b2'), row('c', null)],
      },
    },
    maxUsageCount: Number.POSITIVE_INFINITY,
  },
];

const wrapper = ({ children }: { children: ReactNode }) => (
  <MockedProvider mocks={mocks}>{children}</MockedProvider>
);

const threadModels = [
  { id: 'tm-a', modelcatalog_configuration_id: 'a' },
  { id: 'tm-b', modelcatalog_configuration_id: 'b' },
  { id: 'tm-c', modelcatalog_configuration_id: 'c' },
  { id: 'tm-d', modelcatalog_configuration_id: 'd' },
];

function setup() {
  return renderHook(
    () =>
      useModelUpdates({
        api: '/v1',
        threadId: 't1',
        threadModels,
        nameOf: (id) => `Model ${id}`,
        onUpdated: vi.fn(),
      }),
    { wrapper },
  );
}

beforeEach(() => {
  vi.mocked(getThreadModelUpdate).mockResolvedValue({ update: null });
});

describe('useModelUpdates', () => {
  it('counts only the thread models whose retired configuration has a successor', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.updatable).toEqual(['a', 'b']));
    expect(result.current.targetFor('a')?.id).toBe('a2');
    expect(result.current.targetFor('c')).toBeNull();
    expect(result.current.targetFor('d')).toBeNull();
    // Not on the thread: no update is offered.
    expect(result.current.targetFor('a2')).toBeNull();
  });

  it('reviews each updatable model in turn, one dialog at a time', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.updatable.length).toBe(2));
    act(() => result.current.review());
    const { rerender } = render(<>{result.current.dialog}</>);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Update Model a');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(getThreadModelUpdate).toHaveBeenCalledWith('/v1', 't1', 'tm-a', expect.anything());
    rerender(<></>);
  });
});
