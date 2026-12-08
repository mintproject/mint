import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RunGroupError,
  addRunGroupMember,
  fetchRunGroup,
  makeRunAdmin,
  normalizeRunGroupUsername,
  removeRunGroupMember,
} from '@/lib/run-group';
import { setMintConfig } from '@/test/utils/mint-config';

const EM = 'https://em.example.org/v1';
const fetchMock = vi.fn();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

beforeEach(() => {
  localStorage.setItem('mint.access_token', 'USER-TOKEN');
  setMintConfig({ ENSEMBLE_MANAGER_API: `${EM}/` });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  localStorage.clear();
  setMintConfig();
});

describe('normalizeRunGroupUsername', () => {
  it('trims and lower-cases', () => {
    expect(normalizeRunGroupUsername('  JDoe ')).toBe('jdoe');
    expect(normalizeRunGroupUsername('j.doe_1-x')).toBe('j.doe_1-x');
  });

  it.each(['', '  ', 'a/b', 'a%2fb', '..', '../x', '.hidden', '-lead', 'a b', 'a'.repeat(65)])(
    'rejects %j',
    (raw) => {
      expect(normalizeRunGroupUsername(raw)).toBeNull();
    },
  );

  it('accepts exactly 64 characters', () => {
    expect(normalizeRunGroupUsername('a'.repeat(64))).toBe('a'.repeat(64));
  });
});

describe('fetchRunGroup', () => {
  it('reads the group as the person: token, no-store, no cookies, redirect an error', async () => {
    fetchMock.mockResolvedValue(
      json(200, {
        group: 'adapter-ops',
        role: 'admin',
        verifies_usernames: false,
        members: [
          { username: 'boss', is_admin: true, owner: true },
          { username: 'jdoe', is_admin: false, owner: false },
        ],
      }),
    );
    const state = await fetchRunGroup();
    expect(state).toEqual({
      group: 'adapter-ops',
      role: 'admin',
      verifiesUsernames: false,
      members: [
        { username: 'boss', isAdmin: true, owner: true },
        { username: 'jdoe', isAdmin: false, owner: false },
      ],
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${EM}/admin/run-group`);
    expect(init).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
    expect(init.headers.Authorization).toBe('Bearer USER-TOKEN');
  });

  it('gives a plain member no member list and an unknown role as none', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { group: 'g', role: 'member' }));
    expect(await fetchRunGroup()).toMatchObject({ role: 'member', members: [] });
    fetchMock.mockResolvedValueOnce(json(200, { group: 'g', role: 'surprise' }));
    expect((await fetchRunGroup()).role).toBe('none');
  });

  it('is unavailable on a 404 with no run-group code, and when no EM is set', async () => {
    fetchMock.mockResolvedValueOnce(json(404, { message: 'not found' }));
    await expect(fetchRunGroup()).rejects.toMatchObject({ kind: 'unavailable' });
    setMintConfig();
    await expect(fetchRunGroup()).rejects.toMatchObject({ kind: 'unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing without a token', async () => {
    localStorage.clear();
    await expect(fetchRunGroup()).rejects.toBeInstanceOf(RunGroupError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is unreachable on a network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await expect(fetchRunGroup()).rejects.toMatchObject({ kind: 'unreachable' });
  });
});

describe('changes', () => {
  it('adds a member with the normalised name', async () => {
    fetchMock.mockResolvedValue(json(201, { group: 'g', username: 'jdoe', is_admin: false }));
    await addRunGroupMember('  JDoe ');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${EM}/admin/run-group/members`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ username: 'jdoe' });
    expect(init.headers.Authorization).toBe('Bearer USER-TOKEN');
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error' });
  });

  it('removes a member by an encoded path', async () => {
    fetchMock.mockResolvedValue(json(200, { group: 'g', username: 'j.doe', removed: true }));
    await removeRunGroupMember('J.Doe');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${EM}/admin/run-group/members/${encodeURIComponent('j.doe')}`);
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
  });

  it('makes a run admin', async () => {
    fetchMock.mockResolvedValue(json(200, { group: 'g', username: 'jdoe', is_admin: true }));
    await makeRunAdmin('jdoe');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${EM}/admin/run-group/admins`);
    expect(JSON.parse(init.body)).toEqual({ username: 'jdoe' });
  });

  it.each(['a/b', '%2e%2e', '..', 'A B'])('never sends %j', async (raw) => {
    await expect(addRunGroupMember(raw)).rejects.toMatchObject({
      code: 'RUN_GROUP_INVALID_USERNAME',
    });
    await expect(removeRunGroupMember(raw)).rejects.toBeInstanceOf(RunGroupError);
    await expect(makeRunAdmin(raw)).rejects.toBeInstanceOf(RunGroupError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('error mapping', () => {
  const cases: Array<[number, string, string]> = [
    [400, 'RUN_GROUP_INVALID_USERNAME', 'not a valid username'],
    [401, 'RUN_GROUP_ACTOR_UNVERIFIED', 'Sign in again'],
    [403, 'RUN_GROUP_ADMIN_REQUIRED', 'Only run admins'],
    [409, 'RUN_GROUP_ADMIN_TARGET', 'already a run admin'],
    [409, 'RUN_GROUP_OWNER_TARGET', 'own the run group'],
    [409, 'RUN_GROUP_SELF_REMOVAL', 'remove yourself'],
    [409, 'RUN_GROUP_ALREADY_MEMBER', 'already in the run group'],
    [404, 'RUN_GROUP_NOT_A_MEMBER', 'not in the run group'],
    [404, 'RUN_GROUP_UNKNOWN_USER', 'No Tapis account with that username'],
    [403, 'RUN_GROUP_NOT_SYSADMIN', 'Only CKAN sysadmins'],
    [502, 'RUN_GROUP_PROMOTE_FAILED', 'Could not make them a run admin; they are still a member'],
    [
      502,
      'RUN_GROUP_MEMBER_LOST',
      'They may no longer be in the run group. Check the list and add them again if needed.',
    ],
    [429, 'RUN_GROUP_RATE_LIMITED', 'Too many changes'],
    [503, 'RUN_GROUP_UNAVAILABLE', 'temporarily unavailable'],
  ];

  it.each(cases)('maps %i %s to our own copy', async (status, code, text) => {
    fetchMock.mockResolvedValue(json(status, { message: 'RAW SERVER TEXT 10.0.0.7', code }));
    const err = await addRunGroupMember('jdoe').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunGroupError);
    expect((err as RunGroupError).code).toBe(code);
    expect((err as RunGroupError).message).toContain(text);
    expect((err as RunGroupError).message).not.toContain('RAW SERVER TEXT');
    // A coded 404 is a refusal about a person, not "routes not deployed".
    expect((err as RunGroupError).kind).not.toBe('unavailable');
  });

  it('never shows raw text for an unknown code or status', async () => {
    fetchMock.mockResolvedValue(json(500, { message: 'stack trace here', code: 'WHATEVER' }));
    const err = (await addRunGroupMember('jdoe').catch((e: unknown) => e)) as RunGroupError;
    expect(err.message).toBe('Run access could not be changed (status 500).');
    expect(err.code).toBeUndefined();
  });

  it('survives a body that is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }));
    const err = (await addRunGroupMember('jdoe').catch((e: unknown) => e)) as RunGroupError;
    expect(err.message).toBe('Run access could not be changed (status 502).');
  });
});
