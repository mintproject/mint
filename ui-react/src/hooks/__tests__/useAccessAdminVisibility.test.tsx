import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthContext, type AuthState } from '@/lib/auth/AuthProvider';
import { RunGroupError, type RunGroupState } from '@/lib/run-group';
import { mockAuthState, mockUnauthenticatedState } from '@/test/utils/auth-mocks';

const listAdministeredOrganizations = vi.fn();
vi.mock('@/lib/ckan-admin', () => ({
  listAdministeredOrganizations: () => listAdministeredOrganizations(),
}));
const fetchRunGroup = vi.fn();
vi.mock('@/lib/run-group', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/run-group')>()),
  fetchRunGroup: () => fetchRunGroup(),
}));

import {
  resetAccessAdminVisibilityCache,
  useAccessAdminVisibility,
} from '../useAccessAdminVisibility';

const org = { id: 'o', name: 'o', title: 'O' };
const group = (role: RunGroupState['role']): RunGroupState => ({
  group: 'adapter-ops',
  role,
  verifiesUsernames: false,
  members: [],
});
const auth = (token: string): AuthState => ({ ...mockAuthState, accessToken: token });

function setup(initial: AuthState) {
  let current = initial;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AuthContext.Provider value={current}>{children}</AuthContext.Provider>
  );
  const hook = renderHook(() => useAccessAdminVisibility(), { wrapper });
  return {
    ...hook,
    signAs(next: AuthState) {
      current = next;
      hook.rerender();
    },
  };
}

beforeEach(() => {
  resetAccessAdminVisibilityCache();
  listAdministeredOrganizations.mockReset().mockResolvedValue([]);
  fetchRunGroup.mockReset().mockResolvedValue(group('none'));
});

describe('useAccessAdminVisibility', () => {
  it('starts hidden and never blocks: the checks resolve later', async () => {
    listAdministeredOrganizations.mockReturnValue(new Promise(() => {}));
    const { result } = setup(auth('t1'));
    expect(result.current).toBe(false);
  });

  it('shows when the person manages a catalog organisation', async () => {
    listAdministeredOrganizations.mockResolvedValue([org]);
    const { result } = setup(auth('t1'));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it.each(['owner', 'admin'] as const)('shows for a run group %s', async (role) => {
    fetchRunGroup.mockResolvedValue(group(role));
    const { result } = setup(auth('t1'));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('stays hidden when both say no, including a plain member', async () => {
    fetchRunGroup.mockResolvedValue(group('member'));
    const { result } = setup(auth('t1'));
    await waitFor(() => expect(fetchRunGroup).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current).toBe(false);
  });

  it('asks nothing when signed out', async () => {
    setup(mockUnauthenticatedState);
    await act(async () => {});
    expect(listAdministeredOrganizations).not.toHaveBeenCalled();
    expect(fetchRunGroup).not.toHaveBeenCalled();
  });

  it('does not take an error for "no": it asks again when the window regains focus', async () => {
    listAdministeredOrganizations.mockRejectedValueOnce(new Error('offline'));
    const { result } = setup(auth('t1'));
    await waitFor(() => expect(listAdministeredOrganizations).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(result.current).toBe(false);

    listAdministeredOrganizations.mockResolvedValue([org]);
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(result.current).toBe(true));
    expect(listAdministeredOrganizations).toHaveBeenCalledTimes(2);
  });

  it('treats an EM without the routes as "no", with no retry on focus', async () => {
    fetchRunGroup.mockRejectedValue(new RunGroupError('unavailable', 'not deployed'));
    setup(auth('t1'));
    await waitFor(() => expect(fetchRunGroup).toHaveBeenCalledTimes(1));
    await act(async () => {});
    act(() => void window.dispatchEvent(new Event('focus')));
    await act(async () => {});
    expect(fetchRunGroup).toHaveBeenCalledTimes(1);
  });

  it('keeps a yes for the same token, and checks again for another', async () => {
    listAdministeredOrganizations.mockResolvedValue([org]);
    const first = setup(auth('t1'));
    await waitFor(() => expect(first.result.current).toBe(true));
    first.unmount();
    expect(listAdministeredOrganizations).toHaveBeenCalledTimes(1);

    const again = setup(auth('t1'));
    await waitFor(() => expect(again.result.current).toBe(true));
    expect(listAdministeredOrganizations).toHaveBeenCalledTimes(1);
    again.unmount();

    const other = setup(auth('t2'));
    await waitFor(() => expect(other.result.current).toBe(true));
    expect(listAdministeredOrganizations).toHaveBeenCalledTimes(2);
  });

  it('forgets a yes after five minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      listAdministeredOrganizations.mockResolvedValue([org]);
      const first = setup(auth('t1'));
      await waitFor(() => expect(first.result.current).toBe(true));
      first.unmount();
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
      const later = setup(auth('t1'));
      await waitFor(() => expect(listAdministeredOrganizations).toHaveBeenCalledTimes(2));
      later.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a yes on sign-out', async () => {
    listAdministeredOrganizations.mockResolvedValue([org]);
    const { result, signAs } = setup(auth('t1'));
    await waitFor(() => expect(result.current).toBe(true));

    signAs(mockUnauthenticatedState);
    expect(result.current).toBe(false);
    listAdministeredOrganizations.mockResolvedValue([]);
    signAs(auth('t1'));
    await waitFor(() => expect(listAdministeredOrganizations).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(result.current).toBe(false);
  });
});
