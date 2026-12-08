import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockAuthState } from '@/test/utils/auth-mocks';
import { setMintConfig } from '@/test/utils/mint-config';
import { renderWithProviders } from '@/test/utils/render';

import { AccessAdminPage } from '../AccessAdminPage';

const CKAN = 'https://ckan.example.org';
const EM = 'https://em.example.org/v1';

interface Member {
  username: string;
  is_admin: boolean;
  owner: boolean;
}

let orgs: Array<{ id: string; name: string; title: string }> = [];
let role: string = 'none';
let emStatus = 200;
let emBody: unknown = null;
let members: Member[] = [];
let verifies = false;
let sysadmins: Array<Record<string, unknown>> | 'denied' = [];
/** Requests the page sent to the EM: method, path, body, headers. */
let emCalls: Array<{ method: string; path: string; body: unknown; auth: string | null }> = [];
let writeResult: { status: number; body: unknown } = { status: 200, body: {} };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  orgs = [];
  role = 'none';
  emStatus = 200;
  emBody = null;
  members = [
    { username: 'boss', is_admin: true, owner: true },
    { username: 'testuser', is_admin: true, owner: false },
    { username: 'ann', is_admin: false, owner: false },
    { username: 'bob', is_admin: false, owner: false },
  ];
  verifies = false;
  sysadmins = [];
  emCalls = [];
  writeResult = { status: 200, body: {} };
  localStorage.setItem('mint.access_token', 'USER-TOKEN');
  setMintConfig({
    AUTH_PROVIDER: 'tapis',
    DATA_CATALOG_API: CKAN,
    ENSEMBLE_MANAGER_API: EM,
  } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith(EM)) {
        const path = u.slice(EM.length);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        emCalls.push({
          method,
          path,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          auth: headers.get('Authorization'),
        });
        if (method !== 'GET') return json(writeResult.status, writeResult.body);
        if (emStatus !== 200) return json(emStatus, emBody ?? { message: 'x' });
        return json(200, {
          group: 'adapter-ops',
          role,
          verifies_usernames: verifies,
          ...(role === 'owner' || role === 'admin' ? { members } : {}),
        });
      }
      const action = new URL(u).pathname.split('/').pop();
      if (action === 'organization_list_for_user') {
        return json(200, { success: true, result: orgs });
      }
      if (action === 'organization_show') {
        return json(200, { success: true, result: { id: 'o-a', users: [], groups: [] } });
      }
      if (action === 'user_list') {
        if (sysadmins === 'denied') {
          return json(403, { success: false, error: { __type: 'Authorization Error' } });
        }
        return json(200, { success: true, result: sysadmins });
      }
      return json(404, { success: false });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  setMintConfig();
});

const renderPage = () => renderWithProviders(<AccessAdminPage />, { authState: mockAuthState });

const sysadmin = (name: string) => ({ name, display_name: name, sysadmin: true });
const plain = (name: string) => ({ name, display_name: name, sysadmin: false });

describe('AccessAdminPage sections', () => {
  it('shows only catalog access to someone who manages a catalog organisation', async () => {
    orgs = [{ id: 'o-a', name: 'a', title: 'Alpha Org' }];
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Catalog access' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Alpha Org' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Run access' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('manages-nothing-anywhere')).not.toBeInTheDocument();
  });

  it('shows only run access to a run admin who manages no organisation', async () => {
    role = 'admin';
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Run access' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Catalog access' })).not.toBeInTheDocument();
  });

  it('shows both to someone who has both', async () => {
    orgs = [{ id: 'o-a', name: 'a', title: 'Alpha Org' }];
    role = 'owner';
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Run access' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Catalog access' })).toBeInTheDocument();
  });

  it('says there is nothing here when the person manages neither', async () => {
    role = 'member';
    renderPage();
    expect(await screen.findByTestId('manages-nothing-anywhere')).toHaveTextContent(
      'You do not manage catalog access or run access. If you expected to, sign in again.',
    );
    expect(screen.queryByRole('heading', { name: 'Run access' })).not.toBeInTheDocument();
  });

  it('says run access is not available yet when the Ensemble Manager has no routes', async () => {
    orgs = [{ id: 'o-a', name: 'a', title: 'Alpha Org' }];
    emStatus = 404;
    renderPage();
    expect(await screen.findByTestId('run-access-error')).toHaveTextContent(
      'Run access is not available on this deployment yet',
    );
    expect(screen.getByRole('heading', { name: 'Catalog access' })).toBeInTheDocument();
  });

  it('shows a failure with a Retry that asks again', async () => {
    orgs = [{ id: 'o-a', name: 'a', title: 'Alpha Org' }];
    emStatus = 503;
    emBody = { message: 'down', code: 'RUN_GROUP_UNAVAILABLE' };
    renderPage();
    const error = await screen.findByTestId('run-access-error');
    expect(error).toHaveTextContent('temporarily unavailable');
    emStatus = 200;
    role = 'admin';
    await userEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('list', { name: 'Run group members' })).toBeInTheDocument();
  });

  it('shows a loading line before the first answer', async () => {
    role = 'admin';
    renderPage();
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    await screen.findByRole('heading', { name: 'Run access' });
  });
});

describe('Run access', () => {
  beforeEach(() => {
    role = 'admin';
  });

  async function open() {
    renderPage();
    return screen.findByRole('list', { name: 'Run group members' });
  }

  it('lists members with a role badge and the group name', async () => {
    const list = await open();
    expect(screen.getByText('adapter-ops')).toBeInTheDocument();
    expect(
      within(within(list).getByTestId('run-member-boss')).getByText('Owner'),
    ).toBeInTheDocument();
    expect(
      within(within(list).getByTestId('run-member-testuser')).getByText('Run admin'),
    ).toBeInTheDocument();
    expect(
      within(within(list).getByTestId('run-member-ann')).getByText('Member'),
    ).toBeInTheDocument();
  });

  it('sends the person token to the Ensemble Manager', async () => {
    await open();
    expect(emCalls[0]).toMatchObject({ method: 'GET', path: '/admin/run-group' });
    expect(emCalls[0]?.auth).toBe('Bearer USER-TOKEN');
  });

  it('gives owner, admin and own rows no actions', async () => {
    sysadmins = [sysadmin('boss'), sysadmin('testuser'), sysadmin('ann')];
    await open();
    for (const name of ['boss', 'testuser']) {
      const row = screen.getByTestId(`run-member-${name}`);
      expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    }
    expect(within(screen.getByTestId('run-member-testuser')).getByText('You')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('run-member-ann')).getByRole('button', { name: 'Remove ann' }),
    ).toBeInTheDocument();
  });

  it('gives the person own row no actions even when it is only a member row', async () => {
    members = [
      { username: 'boss', is_admin: true, owner: true },
      { username: 'testuser', is_admin: false, owner: false },
    ];
    await open();
    expect(
      within(screen.getByTestId('run-member-testuser')).queryByRole('button'),
    ).not.toBeInTheDocument();
  });

  it('knows the person own row when the signed-in name differs in case', async () => {
    members = [
      { username: 'boss', is_admin: true, owner: true },
      { username: 'testuser', is_admin: false, owner: false },
    ];
    renderWithProviders(<AccessAdminPage />, {
      authState: { ...mockAuthState, user: { ...mockAuthState.user!, username: ' TestUser ' } },
    });
    const row = await screen.findByTestId('run-member-testuser');
    expect(within(row).getByText('You')).toBeInTheDocument();
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
  });

  it('asks before removing, then removes and reloads', async () => {
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Remove ann' }));
    expect(emCalls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Remove ann from the run group?');
    members = members.filter((m) => m.username !== 'ann');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(emCalls.find((c) => c.method === 'DELETE')).toMatchObject({
        path: '/admin/run-group/members/ann',
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('run-member-ann')).not.toBeInTheDocument());
    expect(await screen.findByTestId('run-access-done')).toHaveTextContent('Removed ann');
    expect(emCalls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2);
  });

  it('does not remove when the confirmation is cancelled', async () => {
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Remove ann' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(emCalls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  describe('adding a member', () => {
    it('trims and lower-cases, confirms, then sends the name', async () => {
      await open();
      await userEvent.type(screen.getByLabelText('Username'), '  JDoe ');
      await userEvent.click(screen.getByRole('button', { name: 'Add member' }));
      expect(emCalls.filter((c) => c.method === 'POST')).toHaveLength(0);
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Add jdoe to the run group as a member?');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
      await waitFor(() =>
        expect(emCalls.find((c) => c.method === 'POST')).toMatchObject({
          path: '/admin/run-group/members',
          body: { username: 'jdoe' },
        }),
      );
      expect(await screen.findByTestId('run-access-done')).toHaveTextContent('Added jdoe');
    });

    it.each(['a/b', '%2e%2e', '..', 'bad name'])(
      'refuses %j before sending anything',
      async (typed) => {
        await open();
        await userEvent.type(screen.getByLabelText('Username'), typed);
        await userEvent.click(screen.getByRole('button', { name: 'Add member' }));
        expect(screen.getByTestId('run-username-hint')).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(emCalls.filter((c) => c.method !== 'GET')).toHaveLength(0);
      },
    );

    it('does not offer to add someone already in the group, whatever the case', async () => {
      await open();
      await userEvent.type(screen.getByLabelText('Username'), 'ANN');
      await userEvent.click(screen.getByRole('button', { name: 'Add member' }));
      expect(screen.getByTestId('run-username-hint')).toHaveTextContent('already in the run group');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('warns that the account cannot be confirmed when the server cannot check', async () => {
      verifies = false;
      await open();
      expect(screen.getByTestId('run-unverified-warning')).toHaveTextContent(
        'DYNAMO cannot confirm this account exists; check the spelling.',
      );
    });

    it('does not warn when the server checks usernames', async () => {
      verifies = true;
      await open();
      expect(screen.queryByTestId('run-unverified-warning')).not.toBeInTheDocument();
    });

    it('shows the refusal message for an unknown account', async () => {
      writeResult = { status: 404, body: { code: 'RUN_GROUP_UNKNOWN_USER', message: 'raw' } };
      await open();
      await userEvent.type(screen.getByLabelText('Username'), 'nobody');
      await userEvent.click(screen.getByRole('button', { name: 'Add member' }));
      await userEvent.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Add' }),
      );
      expect(await screen.findByTestId('run-access-action-error')).toHaveTextContent(
        'No Tapis account with that username',
      );
      expect(screen.queryByText('raw')).not.toBeInTheDocument();
    });
  });

  describe('candidates', () => {
    it('lists sysadmins who are not run admins, and makes one a run admin after confirming', async () => {
      sysadmins = [sysadmin('boss'), sysadmin('testuser'), sysadmin('carol'), plain('dave')];
      await open();
      const list = await screen.findByRole('list', { name: 'Candidates' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(1);
      await userEvent.click(
        within(list).getByRole('button', { name: 'Make carol a run admin (candidate)' }),
      );
      expect(emCalls.filter((c) => c.method === 'POST')).toHaveLength(0);
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Make carol a run admin?');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Make run admin' }));
      await waitFor(() =>
        expect(emCalls.find((c) => c.method === 'POST')).toMatchObject({
          path: '/admin/run-group/admins',
          body: { username: 'carol' },
        }),
      );
    });

    it('offers a sysadmin who is already a member, and marks them', async () => {
      sysadmins = [sysadmin('ann')];
      await open();
      const row = await screen.findByTestId('run-candidate-ann');
      expect(within(row).getByText('Member')).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: /Make ann a run admin/ })).toBeInTheDocument();
      // The member row offers it too, since ann is a sysadmin; bob (not) does not.
      expect(
        within(screen.getByTestId('run-member-ann')).getByRole('button', {
          name: 'Make ann a run admin',
        }),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId('run-member-bob')).queryByRole('button', {
          name: /run admin/,
        }),
      ).not.toBeInTheDocument();
    });

    it('says the list is unavailable when the catalog refuses', async () => {
      sysadmins = 'denied';
      await open();
      expect(await screen.findByTestId('run-candidates-unavailable')).toHaveTextContent(
        'Candidate list unavailable',
      );
      expect(screen.queryByRole('list', { name: 'Candidates' })).not.toBeInTheDocument();
    });

    it('says the list is unavailable when the answer carries no sysadmin flags', async () => {
      sysadmins = [{ name: 'carol' }];
      await open();
      expect(await screen.findByTestId('run-candidates-unavailable')).toBeInTheDocument();
    });

    it('shows the promotion outcomes in plain words and reloads', async () => {
      sysadmins = [sysadmin('ann')];
      writeResult = { status: 502, body: { code: 'RUN_GROUP_PROMOTE_FAILED', message: 'raw' } };
      await open();
      await userEvent.click(await screen.findByRole('button', { name: /Make ann a run admin \(/ }));
      await userEvent.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Make run admin' }),
      );
      expect(await screen.findByTestId('run-access-action-error')).toHaveTextContent(
        'Could not make them a run admin; they are still a member',
      );
      await waitFor(() =>
        expect(emCalls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2),
      );

      writeResult = { status: 502, body: { code: 'RUN_GROUP_MEMBER_LOST', message: 'raw' } };
      await userEvent.click(await screen.findByRole('button', { name: /Make ann a run admin \(/ }));
      await userEvent.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Make run admin' }),
      );
      await waitFor(() =>
        expect(screen.getByTestId('run-access-action-error')).toHaveTextContent(
          'They may no longer be in the run group. Check the list and add them again if needed.',
        ),
      );
    });
  });
});
