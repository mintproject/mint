import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CatalogError,
  NO_ACCOUNT_MESSAGE,
  REFUSED_MESSAGE,
  UPLOAD_UNREACHABLE_MESSAGE,
  catalogRequest,
  parseCatalogError,
} from '@/lib/ckan-api';
import {
  ORGANIZATION_GONE_MESSAGE,
  adminManagedMessage,
  listAdministeredOrganizations,
  listCatalogSysadmins,
  listOrganizationMembers,
  lookUpCatalogUser,
  normalizeUsername,
  removeOrganizationMember,
  searchCatalogUsers,
  setMemberRole,
} from '@/lib/ckan-admin';
import { setMintConfig } from '@/test/utils/mint-config';

const CKAN = 'https://ckan.example.org';

// Answers recorded from CKAN 2.11.7.
const NO_USER_409 = {
  success: false,
  error: { __type: 'Validation Error', username: ['Not found: User'] },
};
const BAD_ROLE_409 = {
  success: false,
  error: { __type: 'Validation Error', role: ['role does not exist.'] },
};
const DENIED_403 = {
  success: false,
  error: {
    __type: 'Authorization Error',
    message: 'Access denied: User x not authorized to add members',
  },
};
const NOT_FOUND_404 = {
  success: false,
  error: { __type: 'Not Found Error', message: 'Not found: User was not found.' },
};

let calls: Array<{ url: string; init: RequestInit }> = [];
let answer: { status: number; body: unknown } | 'network' = { status: 200, body: {} };
/** Answers for one action (the last part of the URL path), used before `answer`. */
let byAction: Record<string, { status: number; body: unknown }> = {};

const actionOf = (url: string) => new URL(url).pathname.split('/').pop() ?? '';

beforeEach(() => {
  calls = [];
  answer = { status: 200, body: { success: true, result: [] } };
  byAction = {};
  localStorage.setItem('mint.access_token', 'USER-TOKEN');
  setMintConfig({ AUTH_PROVIDER: 'tapis', DATA_CATALOG_API: CKAN } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      const given = byAction[actionOf(String(url))] ?? answer;
      if (given === 'network') throw new TypeError('Failed to fetch');
      return {
        ok: given.status >= 200 && given.status < 300,
        status: given.status,
        text: async () => JSON.stringify(given.body),
      };
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const reply = (status: number, body: unknown) => {
  answer = { status, body };
};

/** The member list the admin check reads before every change. */
const roster = (users: Array<{ name: string; capacity: string }>) => {
  byAction['organization_show'] = { status: 200, body: { success: true, result: { users } } };
};

describe('parseCatalogError', () => {
  it.each([
    [409, NO_USER_409, 'no_account', NO_ACCOUNT_MESSAGE],
    [403, DENIED_403, 'refused', REFUSED_MESSAGE],
    [404, NOT_FOUND_404, 'no_account', NO_ACCOUNT_MESSAGE],
    [409, BAD_ROLE_409, 'failed', 'The catalog could not make this change (status 409).'],
    [500, null, 'failed', 'The catalog could not make this change (status 500).'],
  ])('maps %i %j to %s', (status, body, kind, message) => {
    const error = parseCatalogError(status as number, body);
    expect(error).toBeInstanceOf(CatalogError);
    expect(error.kind).toBe(kind);
    expect(error.message).toBe(message);
    expect(error.status).toBe(status);
  });

  it('goes by status and type, not by the message text', () => {
    const odd = { error: { __type: 'Authorization Error', message: 'Not found: User' } };
    expect(parseCatalogError(200, odd).kind).toBe('refused');
  });
});

describe('catalogRequest', () => {
  it('sends the token to the configured catalog only, with the hardened options', async () => {
    await catalogRequest('organization_list_for_user', { query: { permission: 'membership' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      `${CKAN}/api/3/action/organization_list_for_user?permission=membership`,
    );
    expect(calls[0]!.init).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      headers: { Authorization: 'Bearer USER-TOKEN' },
    });
  });

  it('posts a JSON body', async () => {
    await catalogRequest('organization_member_create', { body: { id: 'o', username: 'u' } });
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.body).toBe('{"id":"o","username":"u"}');
    expect(calls[0]!.init.headers).toMatchObject({ 'Content-Type': 'application/json' });
  });

  it('refuses a catalog address that is not https, unless it is local', async () => {
    setMintConfig({ DATA_CATALOG_API: 'http://ckan.example.org' } as never);
    await expect(catalogRequest('user_list')).rejects.toMatchObject({ kind: 'failed' });
    expect(calls).toHaveLength(0);

    setMintConfig({ DATA_CATALOG_API: 'http://localhost:5000' } as never);
    await catalogRequest('user_list');
    setMintConfig({ DATA_CATALOG_API: 'http://127.0.0.1:5000' } as never);
    await catalogRequest('user_list');
    expect(calls).toHaveLength(2);
  });

  it('does not call the catalog without a token', async () => {
    localStorage.clear();
    await expect(catalogRequest('user_list')).rejects.toMatchObject({ kind: 'refused' });
    expect(calls).toHaveLength(0);
  });

  it('reports a network failure as unreachable, in the upload wording', async () => {
    answer = 'network';
    await expect(catalogRequest('user_list')).rejects.toMatchObject({
      kind: 'unreachable',
      message: UPLOAD_UNREACHABLE_MESSAGE,
    });
  });

  it('counts a 200 with success: false as a failure', async () => {
    reply(200, { success: false, error: { __type: 'Validation Error', role: ['x'] } });
    await expect(catalogRequest('user_list')).rejects.toMatchObject({
      kind: 'failed',
      status: 200,
    });
  });

  it('does not log the token or the answer', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    reply(403, DENIED_403);
    await catalogRequest('user_list').catch(() => {});
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('listCatalogSysadmins', () => {
  it('returns only the names of sysadmins, dropping everything else', async () => {
    reply(200, {
      success: true,
      result: [
        { name: 'ann', sysadmin: true, email: 'x@y.z', apikey: 'k' },
        { name: 'bob', sysadmin: false },
      ],
    });
    expect(await listCatalogSysadmins()).toEqual(['ann']);
    expect(calls[0]!.url).toContain('user_list?limit=1000');
  });

  it('is null when the answer carries no sysadmin flags', async () => {
    reply(200, { success: true, result: [{ name: 'ann' }] });
    expect(await listCatalogSysadmins()).toBeNull();
  });

  it('throws when the catalog refuses', async () => {
    reply(403, DENIED_403);
    await expect(listCatalogSysadmins()).rejects.toMatchObject({ kind: 'refused' });
  });
});

describe('ckan-admin', () => {
  it('asks for organisations with permission=membership, sorted by title', async () => {
    reply(200, {
      success: true,
      result: [
        { id: '2', name: 'b', title: 'B org', email: 'x@y.z' },
        { id: '1', name: 'a', display_name: 'A org' },
      ],
    });
    const orgs = await listAdministeredOrganizations();
    expect(calls[0]!.url).toContain('organization_list_for_user?permission=membership');
    expect(orgs).toEqual([
      { id: '1', name: 'a', title: 'A org' },
      { id: '2', name: 'b', title: 'B org' },
    ]);
  });

  it('lists members and parents and drops every other field', async () => {
    reply(200, {
      success: true,
      result: {
        id: 'o1',
        users: [
          {
            name: 'jdoe',
            display_name: 'Jane Doe',
            fullname: 'J. Doe',
            capacity: 'editor',
            email_hash: 'abc',
            sysadmin: false,
            id: 'u1',
          },
          { name: 'bob', fullname: 'Bob B', capacity: 'admin', email: 'bob@example.org' },
        ],
        groups: [{ name: 'twdb', title: 'TWDB' }],
      },
    });
    const roster = await listOrganizationMembers('o1');
    expect(calls[0]!.url).toBe(
      `${CKAN}/api/3/action/organization_show?id=o1&include_users=true&include_datasets=false`,
    );
    expect(roster).toEqual({
      members: [
        { username: 'jdoe', displayName: 'Jane Doe', role: 'editor' },
        { username: 'bob', displayName: 'Bob B', role: 'admin' },
      ],
      parents: ['twdb'],
    });
    expect(JSON.stringify(roster)).not.toMatch(/email|sysadmin|abc/);
  });

  it('shows a 403 on the member list as refused', async () => {
    reply(403, DENIED_403);
    await expect(listOrganizationMembers('o1')).rejects.toMatchObject({ kind: 'refused' });
  });

  it('reports a missing organisation as gone, not as a missing account', async () => {
    reply(404, { success: false, error: { __type: 'Not Found Error', message: 'Not found' } });
    await expect(listOrganizationMembers('gone')).rejects.toMatchObject({
      kind: 'failed',
      message: ORGANIZATION_GONE_MESSAGE,
    });
  });

  it('searches with an encoded query and a limit, dropping emails and keys', async () => {
    reply(200, {
      success: true,
      result: [{ name: 'jdoe', display_name: 'Jane', email: 'j@x.org', apikey: 'KEY' }],
    });
    const users = await searchCatalogUsers('a b&c');
    expect(calls[0]!.url).toBe(`${CKAN}/api/3/action/user_list?q=a+b%26c&limit=20`);
    expect(users).toEqual([{ username: 'jdoe', displayName: 'Jane' }]);
    expect(JSON.stringify(users)).not.toMatch(/KEY|j@x/);
  });

  it('tells a refused search from an empty one', async () => {
    reply(200, { success: true, result: [] });
    await expect(searchCatalogUsers('zz')).resolves.toEqual([]);
    reply(403, DENIED_403);
    await expect(searchCatalogUsers('zz')).rejects.toMatchObject({ kind: 'refused' });
  });

  it.each([
    ['  JDoe ', 'jdoe'],
    ['a_b-c9', 'a_b-c9'],
    ['j doe', null],
    ['jd@e', null],
    ['j', null],
    ['', null],
    ['a'.repeat(101), null],
    ['a'.repeat(100), 'a'.repeat(100)],
  ])('normalizes %j to %j', (raw, expected) => {
    expect(normalizeUsername(raw)).toBe(expected);
  });

  it('looks a user up by encoded username, and returns null on 404', async () => {
    reply(200, { success: true, result: { name: 'jdoe', fullname: 'Jane', email: 'j@x.org' } });
    await expect(lookUpCatalogUser('jdoe')).resolves.toEqual({
      username: 'jdoe',
      displayName: 'Jane',
    });
    expect(calls[0]!.url).toBe(`${CKAN}/api/3/action/user_show?id=jdoe`);
    reply(404, NOT_FOUND_404);
    await expect(lookUpCatalogUser('nobody')).resolves.toBeNull();
    reply(403, DENIED_403);
    await expect(lookUpCatalogUser('jdoe')).rejects.toMatchObject({ kind: 'refused' });
  });

  it('reads the member list again, then sets a role with {id, username, role}', async () => {
    roster([{ name: 'jdoe', capacity: 'editor' }]);
    reply(200, { success: true, result: {} });
    await setMemberRole('o1', 'jdoe', 'member');
    expect(actionOf(calls[0]!.url)).toBe('organization_show');
    expect(calls[1]!.url).toBe(`${CKAN}/api/3/action/organization_member_create`);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      id: 'o1',
      username: 'jdoe',
      role: 'member',
    });
  });

  it.each(['admin', '', 'owner'])(
    'refuses the role %j without calling the catalog',
    async (role) => {
      await expect(setMemberRole('o1', 'jdoe', role as never)).rejects.toBeInstanceOf(CatalogError);
      expect(calls).toHaveLength(0);
    },
  );

  it('never changes or removes someone who is an admin now', async () => {
    roster([{ name: 'boss', capacity: 'admin' }]);
    await expect(setMemberRole('o1', 'boss', 'editor')).rejects.toMatchObject({
      kind: 'failed',
      message: adminManagedMessage('boss'),
    });
    await expect(removeOrganizationMember('o1', 'boss')).rejects.toMatchObject({
      message: adminManagedMessage('boss'),
    });
    expect(calls.map((c) => actionOf(c.url))).toEqual(['organization_show', 'organization_show']);
  });

  it('maps the add-failure answers to their messages', async () => {
    roster([]);
    reply(409, NO_USER_409);
    await expect(setMemberRole('o1', 'ghost', 'editor')).rejects.toMatchObject({
      kind: 'no_account',
      message: NO_ACCOUNT_MESSAGE,
    });
    reply(409, BAD_ROLE_409);
    await expect(setMemberRole('o1', 'jdoe', 'editor')).rejects.toMatchObject({ kind: 'failed' });
  });

  it('reads the member list again, then removes with {id, username}', async () => {
    roster([{ name: 'jdoe', capacity: 'member' }]);
    reply(200, { success: true, result: null });
    await removeOrganizationMember('o1', 'jdoe');
    expect(actionOf(calls[0]!.url)).toBe('organization_show');
    expect(calls[1]!.url).toBe(`${CKAN}/api/3/action/organization_member_delete`);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ id: 'o1', username: 'jdoe' });
  });
});
