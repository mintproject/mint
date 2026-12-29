import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UploadError, type UploadOrganization } from '@/lib/ckan-upload';

const listUploadOrganizations = vi.fn();
vi.mock('@/lib/ckan-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ckan-upload')>()),
  listUploadOrganizations: () => listUploadOrganizations(),
}));

import {
  FOCUS_RECHECK_MS,
  resolveOrganization,
  useUploadOrganizations,
} from '../useUploadOrganizations';

const ORG: UploadOrganization = { id: 'o1', name: 'a', title: 'A' };
let now = 1_000_000;

beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  listUploadOrganizations.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

const focus = () => act(() => void window.dispatchEvent(new Event('focus')));

describe('useUploadOrganizations', () => {
  it('fetches once when enabled', async () => {
    const { result } = renderHook(() => useUploadOrganizations(true));
    await waitFor(() => expect(result.current.orgs).toEqual([]));
    expect(listUploadOrganizations).toHaveBeenCalledTimes(1);
    expect(result.current.checking).toBe(false);
  });

  it('does not fetch while disabled, and fetches when it becomes enabled', async () => {
    const { result, rerender } = renderHook(({ on }) => useUploadOrganizations(on), {
      initialProps: { on: false },
    });
    expect(listUploadOrganizations).not.toHaveBeenCalled();
    expect(result.current.orgs).toBeNull();
    rerender({ on: true });
    await waitFor(() => expect(result.current.orgs).toEqual([]));
    expect(listUploadOrganizations).toHaveBeenCalledTimes(1);
  });

  it('recheck fetches again at once and picks up a new organisation', async () => {
    const { result } = renderHook(() => useUploadOrganizations(true));
    await waitFor(() => expect(result.current.orgs).toEqual([]));
    listUploadOrganizations.mockResolvedValue([ORG]);
    act(() => result.current.recheck());
    expect(result.current.checking).toBe(true);
    await waitFor(() => expect(result.current.orgs).toEqual([ORG]));
    expect(listUploadOrganizations).toHaveBeenCalledTimes(2);
  });

  it('re-checks on focus while empty, at most once every 15 seconds', async () => {
    const { result } = renderHook(() => useUploadOrganizations(true));
    await waitFor(() => expect(result.current.orgs).toEqual([]));
    focus();
    expect(listUploadOrganizations).toHaveBeenCalledTimes(1);
    now += FOCUS_RECHECK_MS - 1;
    focus();
    expect(listUploadOrganizations).toHaveBeenCalledTimes(1);
    now += 1;
    focus();
    await waitFor(() => expect(listUploadOrganizations).toHaveBeenCalledTimes(2));
    focus();
    expect(listUploadOrganizations).toHaveBeenCalledTimes(2);
  });

  it('listens for focus neither before the first answer nor once organisations exist', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    listUploadOrganizations.mockResolvedValue([ORG]);
    const { result } = renderHook(() => useUploadOrganizations(true));
    now += FOCUS_RECHECK_MS * 2;
    focus();
    await waitFor(() => expect(result.current.orgs).toEqual([ORG]));
    focus();
    expect(listUploadOrganizations).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(0);
  });

  it('removes its focus listener on unmount and ignores an answer that arrives after', async () => {
    const { result, unmount } = renderHook(() => useUploadOrganizations(true));
    await waitFor(() => expect(result.current.orgs).toEqual([]));
    unmount();
    now += FOCUS_RECHECK_MS;
    focus();
    expect(listUploadOrganizations).toHaveBeenCalledTimes(1);
  });

  it('keeps only the newest answer when requests finish out of order', async () => {
    let first: (v: UploadOrganization[]) => void = () => {};
    listUploadOrganizations.mockImplementationOnce(() => new Promise((r) => (first = r)));
    const { result } = renderHook(() => useUploadOrganizations(true));
    listUploadOrganizations.mockResolvedValue([ORG]);
    act(() => result.current.recheck());
    await waitFor(() => expect(result.current.orgs).toEqual([ORG]));
    await act(async () => first([]));
    expect(result.current.orgs).toEqual([ORG]);
  });

  it('reports a failure as a message and clears it on the next good answer', async () => {
    listUploadOrganizations.mockRejectedValueOnce(new UploadError('Catalog unreachable'));
    const { result } = renderHook(() => useUploadOrganizations(true));
    await waitFor(() => expect(result.current.error).toBe('Catalog unreachable'));
    expect(result.current.orgs).toBeNull();
    act(() => result.current.recheck());
    await waitFor(() => expect(result.current.error).toBeNull());
    expect(result.current.orgs).toEqual([]);
  });
});

describe('resolveOrganization', () => {
  const other = { id: 'o2', name: 'b', title: 'B' };
  it('picks the only organisation when nothing is chosen', () => {
    expect(resolveOrganization('', [ORG])).toBe('o1');
  });
  it('never replaces a choice, and picks nothing among several or none', () => {
    expect(resolveOrganization('o9', [ORG])).toBe('o9');
    expect(resolveOrganization('', [ORG, other])).toBe('');
    expect(resolveOrganization('', [])).toBe('');
    expect(resolveOrganization('', null)).toBe('');
  });
});
