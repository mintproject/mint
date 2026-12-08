import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/token-store', () => ({ getAccessToken: () => 'tok' }));

import {
  deletePieceOwnerCredential,
  deleteUserSecret,
  expiryNotice,
  getPieceOwnerCredential,
  listPieceOwnerCredentials,
  listUserSecrets,
  normalizeRepositoryText,
  savePieceOwnerCredential,
  saveUserSecret,
  UserSecretError,
  validateUserSecret,
} from '@/lib/user-secrets';

const respond = (status: number, body: unknown = {}) =>
  vi.fn(async () => ({ ok: status < 400, status, json: async () => body }));

beforeEach(() => {
  window.__MINT_CONFIG__ = { ENSEMBLE_MANAGER_API: 'http://em/v1/' } as never;
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as { __MINT_CONFIG__?: unknown }).__MINT_CONFIG__;
});

describe('user secrets API', () => {
  it('lists with the bearer token', async () => {
    const fetchMock = respond(200, [{ name: 'a', fields: ['x'] }]);
    vi.stubGlobal('fetch', fetchMock);
    expect(await listUserSecrets()).toEqual([{ name: 'a', fields: ['x'] }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://em/v1/secrets');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('puts the fields as the body to the named route', async () => {
    const fetchMock = respond(200, { name: 'model_server', fields: ['api_key'] });
    vi.stubGlobal('fetch', fetchMock);
    await saveUserSecret('model_server', { api_key: 'k' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://em/v1/secrets/model_server');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ fields: { api_key: 'k' } });
  });

  it('deletes by name', async () => {
    const fetchMock = respond(200);
    vi.stubGlobal('fetch', fetchMock);
    await deleteUserSecret('a');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://em/v1/secrets/a');
    expect(init.method).toBe('DELETE');
  });

  it.each([
    [401, 'TAPIS_AUTH_REQUIRED', /sign-in has expired/i],
    [503, 'SECRETS_NOT_CONFIGURED', /not available/i],
    [409, 'SECRET_LOCKED_BY_RUN', /run in progress.*finished/i],
    [429, 'SECRET_RATE_LIMITED', /too many times/i],
    [404, 'SECRET_NOT_FOUND', /no longer exists/i],
    [422, 'SECRET_INVALID', /not accepted/i],
  ])('maps %s %s to a sentence', async (status, code, pattern) => {
    vi.stubGlobal('fetch', respond(status, { detail: { code, message: 'SENTINEL-secret-value' } }));
    const error = await saveUserSecret('a', { f: 'SENTINEL-secret-value' }).catch((e) => e);
    expect(error).toBeInstanceOf(UserSecretError);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain('SENTINEL');
  });

  it('never repeats a value from a validation body', async () => {
    vi.stubGlobal('fetch', respond(422, { detail: [{ msg: 'bad', input: 'SENTINEL' }] }));
    const error = await saveUserSecret('a', { f: 'SENTINEL' }).catch((e) => e);
    expect(error.message).not.toContain('SENTINEL');
  });

  it('says so when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom SENTINEL')));
    const error = await listUserSecrets().catch((e) => e);
    expect(error.message).not.toContain('SENTINEL');
    expect(error.message).toMatch(/could not be reached/i);
  });
});

describe('validateUserSecret', () => {
  const ok = [{ name: 'api_key', value: 'v' }];
  it('accepts a valid credential', () => expect(validateUserSecret('model_server', ok)).toBeNull());
  it('refuses a bad name', () => expect(validateUserSecret('Bad Name', ok)).toMatch(/name/i));
  it('refuses no fields', () => expect(validateUserSecret('a', [])).toMatch(/at least one/i));
  it('refuses a bad field name', () =>
    expect(validateUserSecret('a', [{ name: 'API-Key', value: 'v' }])).toMatch(/field names/i));
  it('refuses a duplicate field', () =>
    expect(validateUserSecret('a', [...ok, ...ok])).toMatch(/only once/i));
  it('refuses an empty value', () =>
    expect(validateUserSecret('a', [{ name: 'k', value: '' }])).toMatch(/enter a value/i));
  it('refuses too many fields', () =>
    expect(
      validateUserSecret(
        'a',
        Array.from({ length: 17 }, (_, i) => ({ name: `f${i}`, value: 'v' })),
      ),
    ).toMatch(/at most 16/));
  it('refuses more than 4096 bytes', () =>
    expect(validateUserSecret('a', [{ name: 'k', value: 'x'.repeat(4096) }])).toMatch(/4096/));
});

describe("a piece owner's credential API", () => {
  const TOKEN = 'github_pat_SENTINELtoken0123456789abcdef';

  it('lists, reads, stores and deletes by repository and name', async () => {
    const fetchMock = respond(200, []);
    vi.stubGlobal('fetch', fetchMock);
    await listPieceOwnerCredentials();
    await getPieceOwnerCredential('acme/private-lib', 'github_read');
    await savePieceOwnerCredential('acme/private-lib', 'github_read', ` ${TOKEN} `, {
      readOnlyConfirmed: true,
      acknowledged: true,
    });
    await deletePieceOwnerCredential('acme/private-lib', 'github_read');
    const sent = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(sent.map(([url]) => url)).toEqual([
      'http://em/v1/piece-secrets',
      'http://em/v1/piece-secrets/acme/private-lib/github_read',
      'http://em/v1/piece-secrets/acme/private-lib/github_read',
      'http://em/v1/piece-secrets/acme/private-lib/github_read',
    ]);
    expect(sent[2]![1].method).toBe('PUT');
    expect(JSON.parse(String(sent[2]![1].body))).toEqual({
      fields: { token: TOKEN },
      read_only_confirmed: true,
      acknowledged: true,
    });
    expect(sent[3]![1].method).toBe('DELETE');
  });

  it.each([
    [422, 'PIECE_OWNER_CONFIRMATION_REQUIRED', /read-only/i],
    [422, 'PIECE_OWNER_ACKNOWLEDGEMENT_REQUIRED', /acknowledge/i],
    [422, 'PIECE_OWNER_TOKEN_REJECTED', /did not accept the token/i],
    [422, 'PIECE_OWNER_TOKEN_CLASSIC', /classic GitHub token/i],
    [409, 'PIECE_OWNER_CREDENTIAL_IN_USE', /using this credential/i],
  ])('maps %s %s to a sentence without the token', async (status, code, pattern) => {
    vi.stubGlobal('fetch', respond(status, { detail: { code, message: TOKEN } }));
    const error = await savePieceOwnerCredential('acme/lib', 'github_read', TOKEN, {
      readOnlyConfirmed: true,
      acknowledged: true,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(UserSecretError);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain('SENTINEL');
  });

  it('reads a pasted GitHub address as owner/name, or as nothing', () => {
    expect(normalizeRepositoryText('https://github.com/acme/private-lib.git')).toBe(
      'acme/private-lib',
    );
    expect(normalizeRepositoryText(' acme/private-lib ')).toBe('acme/private-lib');
    expect(normalizeRepositoryText('not a repo')).toBe('');
    expect(normalizeRepositoryText('-x/y')).toBe('');
  });

  it('warns at 14 days, on the day and after, and says nothing otherwise', () => {
    expect(expiryNotice({ expiry_warning: 'expires_soon', expires_in_days: 13 })).toMatch(
      /expires in 13 days/,
    );
    expect(expiryNotice({ expiry_warning: 'expires_soon', expires_in_days: 1 })).toMatch(
      /expires in 1 day\./,
    );
    expect(expiryNotice({ expiry_warning: 'expires_today' })).toMatch(/expires today/);
    expect(expiryNotice({ expiry_warning: 'expired' })).toMatch(/has expired/);
    expect(expiryNotice({ expiry_warning: null })).toBeNull();
    expect(expiryNotice({})).toBeNull();
  });
});
