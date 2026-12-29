import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mockAuthState } from '@/test/utils/auth-mocks';
import { setMintConfig } from '@/test/utils/mint-config';
import { renderWithProviders } from '@/test/utils/render';

import { useCatalogAccess } from '@/hooks/useCatalogAccess';

import { CatalogAccessPage } from '../CatalogAccessPage';

/** The page owns the hook; this stands in for it. */
function Harness() {
  return <CatalogAccessPage access={useCatalogAccess()} />;
}

const CKAN = 'https://ckan.example.org';

interface Org {
  id: string;
  name: string;
  title: string;
}
type Member = { name: string; display_name: string; capacity: string };

const ORG_A: Org = { id: 'o-a', name: 'a', title: 'Alpha Org' };
const ORG_B: Org = { id: 'o-b', name: 'b', title: 'Beta Org' };

let orgs: Org[] = [];
let members: Record<string, Member[]> = {};
let groups: Record<string, Array<{ name: string }>> = {};
let showStatus: Record<string, number> = {};
let searchStatus = 200;
let searchResult: Array<{ name: string; display_name: string }> = [];
let users: Record<string, { name: string; display_name: string }> = {};
let createStatus = 200;
let listOrgsStatus = 200;
let posts: Array<{ action: string; body: Record<string, string> }> = [];
let urls: string[] = [];

const DENIED = {
  success: false,
  error: { __type: 'Authorization Error', message: 'Access denied' },
};

function respond(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  orgs = [ORG_A, ORG_B];
  members = {
    'o-a': [
      { name: 'boss', display_name: 'Boss Admin', capacity: 'admin' },
      { name: 'testuser', display_name: 'Test User', capacity: 'editor' },
      { name: 'ed', display_name: 'Ed Itor', capacity: 'editor' },
      { name: 'mem', display_name: 'Mem Ber', capacity: 'member' },
    ],
    'o-b': [],
  };
  groups = {};
  showStatus = {};
  searchStatus = 200;
  searchResult = [];
  users = { jdoe: { name: 'jdoe', display_name: 'Jane Doe' } };
  createStatus = 200;
  listOrgsStatus = 200;
  posts = [];
  urls = [];
  localStorage.setItem('mint.access_token', 'USER-TOKEN');
  setMintConfig({ AUTH_PROVIDER: 'tapis', DATA_CATALOG_API: CKAN } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      const action = u.pathname.split('/').pop()!;
      urls.push(String(url));
      if (init?.method === 'POST') {
        posts.push({ action, body: JSON.parse(String(init.body)) });
        if (createStatus !== 200) return respond(createStatus, DENIED);
        return respond(200, { success: true, result: {} });
      }
      if (action === 'organization_list_for_user') {
        if (listOrgsStatus === 0) throw new TypeError('Failed to fetch');
        return respond(listOrgsStatus, { success: true, result: orgs });
      }
      if (action === 'organization_show') {
        const id = u.searchParams.get('id')!;
        if (showStatus[id]) return respond(showStatus[id]!, DENIED);
        return respond(200, {
          success: true,
          result: { id, users: members[id] ?? [], groups: groups[id] ?? [] },
        });
      }
      if (action === 'user_list') {
        if (searchStatus !== 200) return respond(searchStatus, DENIED);
        return respond(200, { success: true, result: searchResult });
      }
      if (action === 'user_show') {
        const user = users[u.searchParams.get('id')!];
        if (!user) {
          return respond(404, {
            success: false,
            error: { __type: 'Not Found Error', message: 'Not found: User was not found.' },
          });
        }
        return respond(200, { success: true, result: user });
      }
      return respond(404, { success: false });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const renderPage = (authState = mockAuthState) => renderWithProviders(<Harness />, { authState });

async function choose(title: string) {
  await userEvent.click(await screen.findByRole('button', { name: title }));
}

describe('CatalogAccessPage organisations', () => {
  it('lists the organisations the person administers, asking for membership', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: 'Alpha Org' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Beta Org' })).toBeInTheDocument();
    expect(urls[0]).toContain('permission=membership');
  });

  it('says when the person manages nothing', async () => {
    orgs = [];
    renderPage();
    expect(await screen.findByTestId('manages-nothing')).toHaveTextContent(
      'You do not manage any catalog organisation. If you expected to, sign in again: an expired session looks the same to the catalog.',
    );
  });

  it('shows the unreachable wording with a Retry that asks again', async () => {
    listOrgsStatus = 0;
    renderPage();
    const alert = await screen.findByTestId('catalog-access-error');
    expect(alert).toHaveTextContent('Your browser could not send files to the catalog');
    listOrgsStatus = 200;
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Alpha Org' })).toBeInTheDocument();
  });

  it('narrows the picker with the filter', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Alpha Org' });
    await userEvent.type(screen.getByLabelText('Filter organisations'), 'beta');
    expect(screen.queryByRole('button', { name: 'Alpha Org' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Beta Org' })).toBeInTheDocument();
  });
});

describe('CatalogAccessPage members', () => {
  it('lists members, shows the parent, and gives admin and own rows no actions', async () => {
    groups['o-a'] = [{ name: 'twdb' }];
    renderPage();
    await choose('Alpha Org');
    const boss = await screen.findByTestId('member-boss');
    expect(screen.getByText('Part of twdb')).toBeInTheDocument();
    expect(boss).toHaveTextContent('Boss Admin');
    expect(boss).toHaveTextContent('Admin');
    expect(boss).toHaveTextContent('Managed in CKAN');
    expect(within(boss).queryByRole('button')).not.toBeInTheDocument();
    expect(within(boss).queryByRole('combobox')).not.toBeInTheDocument();

    const self = screen.getByTestId('member-testuser');
    expect(self).toHaveTextContent('You');
    expect(within(self).queryByRole('button')).not.toBeInTheDocument();
    expect(within(self).queryByRole('combobox')).not.toBeInTheDocument();

    const ed = screen.getByTestId('member-ed');
    expect(within(ed).getByRole('combobox', { name: 'Role for ed' })).toBeInTheDocument();
    expect(within(ed).getByRole('button', { name: 'Remove ed' })).toBeInTheDocument();
  });

  it('shows "cannot see members" when the catalog refuses the list', async () => {
    showStatus['o-a'] = 403;
    renderPage();
    await choose('Alpha Org');
    expect(await screen.findByText("You cannot see this organisation's members.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
  });

  it('shows the member list of the organisation last chosen', async () => {
    renderPage();
    await choose('Alpha Org');
    await choose('Beta Org');
    expect(await screen.findByText('This organisation has no members.')).toBeVisible();
    expect(screen.queryByTestId('member-ed')).not.toBeInTheDocument();
  });

  it('changes a role and reloads the list', async () => {
    renderPage();
    await choose('Alpha Org');
    const ed = await screen.findByTestId('member-ed');
    await userEvent.click(within(ed).getByRole('combobox', { name: 'Role for ed' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    await waitFor(() =>
      expect(posts).toEqual([
        {
          action: 'organization_member_create',
          body: { id: 'o-a', username: 'ed', role: 'member' },
        },
      ]),
    );
    // The first read, the admin check before the change, and the reload after it.
    await waitFor(() =>
      expect(urls.filter((u) => u.includes('organization_show'))).toHaveLength(3),
    );
  });

  it('asks before removing, then removes and reloads', async () => {
    renderPage();
    await choose('Alpha Org');
    await userEvent.click(await screen.findByRole('button', { name: 'Remove ed' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Remove Ed Itor (ed)?');
    expect(dialog).toHaveTextContent(
      "They lose access to Alpha Org's private datasets and can no longer upload to it.",
    );
    expect(posts).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(posts).toEqual([
        { action: 'organization_member_delete', body: { id: 'o-a', username: 'ed' } },
      ]),
    );
  });

  it('shows a display name with HTML as text', async () => {
    members['o-a'] = [
      { name: 'evil', display_name: '<script>alert(1)</script>', capacity: 'member' },
    ];
    renderPage();
    await choose('Alpha Org');
    const row = await screen.findByTestId('member-evil');
    expect(row).toHaveTextContent('<script>alert(1)</script>');
    expect(row.querySelector('script')).toBeNull();
  });

  it('offers Sign in again when a change is refused', async () => {
    createStatus = 403;
    renderPage();
    await choose('Alpha Org');
    const ed = await screen.findByTestId('member-ed');
    await userEvent.click(within(ed).getByRole('combobox', { name: 'Role for ed' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    const alert = await screen.findByTestId('catalog-access-error');
    expect(alert).toHaveTextContent('The catalog refused this change.');
    expect(within(alert).getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
  });

  it('signs in again through the auth context', async () => {
    createStatus = 403;
    const login = vi.fn();
    renderPage({ ...mockAuthState, login });
    await choose('Alpha Org');
    const ed = await screen.findByTestId('member-ed');
    await userEvent.click(within(ed).getByRole('combobox', { name: 'Role for ed' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
    expect(login).toHaveBeenCalled();
  });
});

describe('CatalogAccessPage adding people', () => {
  it('searches, shows names, and shows the role of someone already in', async () => {
    searchResult = [
      { name: 'jdoe', display_name: 'Jane Doe' },
      { name: 'ed', display_name: 'Ed Itor' },
    ];
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.type(screen.getByLabelText('Search for people'), 'j');
    expect(urls.some((u) => u.includes('user_list'))).toBe(false);
    await userEvent.type(screen.getByLabelText('Search for people'), 'd');
    const jane = await screen.findByTestId('result-jdoe');
    expect(jane).toHaveTextContent('Jane Doe');
    expect(within(jane).getByRole('button', { name: 'Add jdoe' })).toBeInTheDocument();
    const ed = screen.getByTestId('result-ed');
    expect(ed).toHaveTextContent('Editor');
    expect(within(ed).queryByRole('button')).not.toBeInTheDocument();
  });

  it('adds a searched person as an editor by default, after confirming, and reloads', async () => {
    searchResult = [{ name: 'jdoe', display_name: 'Jane Doe' }];
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.type(screen.getByLabelText('Search for people'), 'jane');
    await userEvent.click(await screen.findByRole('button', { name: 'Add jdoe' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Add Jane Doe (jdoe) as Editor?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(posts).toEqual([
        {
          action: 'organization_member_create',
          body: { id: 'o-a', username: 'jdoe', role: 'editor' },
        },
      ]),
    );
    // The first read, the admin check before the change, and the reload after it.
    await waitFor(() =>
      expect(urls.filter((u) => u.includes('organization_show'))).toHaveLength(3),
    );
  });

  it('hides the search box when the catalog refuses searching, keeping the username field', async () => {
    searchStatus = 403;
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.type(screen.getByLabelText('Search for people'), 'jane');
    await waitFor(() => expect(screen.queryByLabelText('Search for people')).toBeNull());
    expect(screen.getByLabelText('Username')).toBeInTheDocument();
    expect(screen.getByText('Ask them for their DYNAMO username.')).toBeInTheDocument();
  });

  it('looks up a typed username, then confirms with the name and the chosen role', async () => {
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.click(screen.getByRole('combobox', { name: 'Role to give' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Member' }));
    await userEvent.type(screen.getByLabelText('Username'), '  JDoe ');
    await userEvent.click(screen.getByRole('button', { name: 'Find and add' }));
    const dialog = await screen.findByRole('dialog');
    expect(urls.some((u) => u.endsWith('user_show?id=jdoe'))).toBe(true);
    expect(dialog).toHaveTextContent('Add Jane Doe (jdoe) as Member?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(posts[0]).toEqual({
        action: 'organization_member_create',
        body: { id: 'o-a', username: 'jdoe', role: 'member' },
      }),
    );
  });

  it('shows a hint and sends nothing for an invalid username', async () => {
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.type(screen.getByLabelText('Username'), 'not valid!');
    await userEvent.click(screen.getByRole('button', { name: 'Find and add' }));
    expect(await screen.findByText(/2 to 100 lowercase letters/)).toBeVisible();
    expect(urls.some((u) => u.includes('user_show'))).toBe(false);
    expect(posts).toHaveLength(0);
  });

  it.each([
    ['boss', 'boss is an admin of this organisation. Admins are managed in CKAN.'],
    ['ED', 'ed is already in Alpha Org as Editor. Change their role in the list above.'],
  ])('does not offer to add %j, who is already in the organisation', async (typed, message) => {
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.type(screen.getByLabelText('Username'), typed);
    await userEvent.click(screen.getByRole('button', { name: 'Find and add' }));
    expect(await screen.findByTestId('username-hint')).toHaveTextContent(message);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(urls.some((u) => u.includes('user_show'))).toBe(false);
    expect(posts).toHaveLength(0);
  });

  it('says there is no such account when the lookup finds nobody', async () => {
    renderPage();
    await choose('Alpha Org');
    await screen.findByTestId('member-ed');
    await userEvent.type(screen.getByLabelText('Username'), 'ghost');
    await userEvent.click(screen.getByRole('button', { name: 'Find and add' }));
    expect(await screen.findByTestId('catalog-access-error')).toHaveTextContent(
      'No catalog account has that username. Ask them to open Datasets, Upload in DYNAMO once, then try again.',
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts).toHaveLength(0);
  });
});
