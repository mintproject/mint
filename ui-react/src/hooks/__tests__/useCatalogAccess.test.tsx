import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrganizationRoster } from '@/lib/ckan-admin';

const listAdministeredOrganizations = vi.fn();
const listOrganizationMembers = vi.fn();
vi.mock('@/lib/ckan-admin', () => ({
  listAdministeredOrganizations: () => listAdministeredOrganizations(),
  listOrganizationMembers: (id: string) => listOrganizationMembers(id),
}));

import { useCatalogAccess } from '../useCatalogAccess';

const roster = (name: string): OrganizationRoster => ({
  members: [{ username: name, displayName: name, role: 'member' }],
  parents: [],
});

beforeEach(() => {
  listAdministeredOrganizations.mockReset().mockResolvedValue([{ id: 'a', name: 'a', title: 'A' }]);
  listOrganizationMembers.mockReset();
});

describe('useCatalogAccess', () => {
  it('keeps only the newest organisation when answers arrive out of order', async () => {
    let finishA!: (r: OrganizationRoster) => void;
    listOrganizationMembers.mockImplementation((id: string) =>
      id === 'a'
        ? new Promise<OrganizationRoster>((resolve) => (finishA = resolve))
        : Promise.resolve(roster('from-b')),
    );
    const { result } = renderHook(() => useCatalogAccess());
    await waitFor(() => expect(result.current.orgs).not.toBeNull());

    act(() => result.current.selectOrganization('a'));
    act(() => result.current.selectOrganization('b'));
    await waitFor(() => expect(result.current.roster?.members[0]?.username).toBe('from-b'));
    await act(async () => finishA(roster('from-a')));
    expect(result.current.roster?.members[0]?.username).toBe('from-b');
  });

  it('reloads the members after a change, and not after a failed one', async () => {
    listOrganizationMembers.mockResolvedValue(roster('x'));
    const { result } = renderHook(() => useCatalogAccess());
    await waitFor(() => expect(result.current.orgs).not.toBeNull());
    act(() => result.current.selectOrganization('a'));
    await waitFor(() => expect(result.current.roster).not.toBeNull());
    expect(listOrganizationMembers).toHaveBeenCalledTimes(1);

    await act(async () => void (await result.current.perform(async () => {})));
    expect(listOrganizationMembers).toHaveBeenCalledTimes(2);

    await act(async () => {
      const outcome = await result.current.perform(async () => {
        throw new Error('boom');
      });
      expect(outcome.ok).toBe(false);
    });
    expect(listOrganizationMembers).toHaveBeenCalledTimes(2);
    expect(result.current.actionError?.kind).toBe('failed');
  });
});
