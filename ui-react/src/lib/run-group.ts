/**
 * Run access: who may run workflows. That is membership of the Tapis Workflows
 * group the SVO adapter submits under, managed through the Ensemble Manager's
 * `/admin/run-group` routes with the signed-in person's own token. Tapis decides
 * what is allowed; the rules here and in the Ensemble Manager are guard rails.
 *
 * Every request: bearer token (to the Ensemble Manager only), `no-store`, no
 * cookies, and a redirect is an error (so the token is never forwarded). Failures
 * become a {@link RunGroupError} whose message is our own copy, chosen by the
 * server's `code`; the server's text is never shown.
 */
import { getAccessToken } from './auth/token-store';
import { getEnsembleManagerApiUrl } from './config';

export type RunGroupRole = 'owner' | 'admin' | 'member' | 'none';

export interface RunGroupMember {
  username: string;
  isAdmin: boolean;
  owner: boolean;
}

export interface RunGroupState {
  group: string;
  /** The caller's own role in the group. */
  role: RunGroupRole;
  /** Whether the server can confirm a username is a real account. */
  verifiesUsernames: boolean;
  /** Present for the owner and admins only; empty otherwise. */
  members: RunGroupMember[];
}

export type RunGroupErrorKind =
  /** The routes are not deployed (EM 404 with no run-group code), or no EM is configured. */
  'unavailable' | 'unreachable' | 'refused' | 'failed';

export class RunGroupError extends Error {
  constructor(
    readonly kind: RunGroupErrorKind,
    message: string,
    /** The server's code, when it sent a known one. */
    readonly code?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RunGroupError';
  }
}

export const RUN_GROUP_NOT_DEPLOYED_MESSAGE = 'Run access is not available on this deployment yet.';
export const RUN_GROUP_UNREACHABLE_MESSAGE =
  'DYNAMO could not reach the service that manages run access. Try again in a few minutes.';

/** Plain copy for each code the Ensemble Manager sends. */
const CODE_MESSAGES: Record<string, string> = {
  RUN_GROUP_INVALID_USERNAME:
    'That is not a valid username. Use lowercase letters, numbers, dots, hyphens or underscores.',
  RUN_GROUP_ACTOR_UNVERIFIED:
    'DYNAMO could not confirm who you are. Sign in again, then try once more.',
  RUN_GROUP_ADMIN_REQUIRED: 'Only run admins can change run access.',
  RUN_GROUP_ADMIN_TARGET: 'They are already a run admin. Only the group owner can change that.',
  RUN_GROUP_OWNER_TARGET: 'They own the run group, so they cannot be changed here.',
  RUN_GROUP_SELF_REMOVAL: 'You cannot remove yourself from the run group.',
  RUN_GROUP_ALREADY_MEMBER: 'They are already in the run group.',
  RUN_GROUP_NOT_A_MEMBER: 'They are not in the run group.',
  RUN_GROUP_UNKNOWN_USER: 'No Tapis account with that username',
  RUN_GROUP_NOT_SYSADMIN: 'Only CKAN sysadmins can be made run admins.',
  RUN_GROUP_PROMOTE_FAILED: 'Could not make them a run admin; they are still a member',
  RUN_GROUP_MEMBER_LOST:
    'They may no longer be in the run group. Check the list and add them again if needed.',
  RUN_GROUP_RATE_LIMITED: 'Too many changes in a short time. Wait a minute, then try again.',
  RUN_GROUP_UNAVAILABLE: 'Run access is temporarily unavailable. Try again in a few minutes.',
};

/** The message for a server code, or null when it is not one we know. */
export function runGroupCodeMessage(code: string): string | null {
  return Object.prototype.hasOwnProperty.call(CODE_MESSAGES, code)
    ? (CODE_MESSAGES[code] ?? null)
    : null;
}

/** Any thrown value as a RunGroupError (others become a plain `failed`). */
export function asRunGroupError(err: unknown): RunGroupError {
  if (err instanceof RunGroupError) return err;
  return new RunGroupError('failed', 'Run access could not be changed.');
}

export const USERNAME_HELP =
  'A username has 1 to 64 lowercase letters, numbers, dots, hyphens or underscores, and starts with a letter or number.';

const USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * A typed username as the server wants it (trimmed, lower case), or null if it
 * cannot be one. Nothing else (a `/`, `%`, `..`, spaces) gets through to a URL.
 */
export function normalizeRunGroupUsername(raw: string): string | null {
  const name = raw.trim().toLowerCase();
  return USERNAME.test(name) ? name : null;
}

type Row = Record<string, unknown>;
const isRecord = (value: unknown): value is Row => typeof value === 'object' && value !== null;

async function request(
  path: string,
  options: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {},
): Promise<Row> {
  const base = getEnsembleManagerApiUrl();
  if (!base) throw new RunGroupError('unavailable', RUN_GROUP_NOT_DEPLOYED_MESSAGE);
  const token = getAccessToken();
  if (!token) throw new RunGroupError('refused', CODE_MESSAGES['RUN_GROUP_ACTOR_UNVERIFIED']!);
  const post = options.body !== undefined;
  let response: Response;
  try {
    response = await fetch(`${base}/admin/run-group${path}`, {
      method: options.method ?? (post ? 'POST' : 'GET'),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(post ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(post ? { body: JSON.stringify(options.body) } : {}),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
  } catch {
    throw new RunGroupError('unreachable', RUN_GROUP_UNREACHABLE_MESSAGE);
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) {
    if (!isRecord(json)) throw new RunGroupError('failed', 'Run access sent an unreadable answer.');
    return json;
  }
  const code = isRecord(json) && typeof json['code'] === 'string' ? json['code'] : '';
  const known = runGroupCodeMessage(code);
  if (known) {
    const kind = response.status === 401 || response.status === 403 ? 'refused' : 'failed';
    return Promise.reject(new RunGroupError(kind, known, code, response.status));
  }
  // A 404 with no run-group code is the router saying the path does not exist.
  if (response.status === 404) {
    throw new RunGroupError('unavailable', RUN_GROUP_NOT_DEPLOYED_MESSAGE, undefined, 404);
  }
  if (response.status === 401 || response.status === 403) {
    throw new RunGroupError(
      'refused',
      CODE_MESSAGES['RUN_GROUP_ACTOR_UNVERIFIED']!,
      undefined,
      response.status,
    );
  }
  throw new RunGroupError(
    'failed',
    `Run access could not be changed (status ${response.status}).`,
    undefined,
    response.status,
  );
}

function mapRole(value: unknown): RunGroupRole {
  return value === 'owner' || value === 'admin' || value === 'member' ? value : 'none';
}

/** The group, the caller's role in it and (for admins) its members. */
export async function fetchRunGroup(): Promise<RunGroupState> {
  const json = await request('');
  const members = (Array.isArray(json['members']) ? json['members'] : [])
    .filter(isRecord)
    .map((m) => ({
      username: typeof m['username'] === 'string' ? m['username'] : '',
      isAdmin: m['is_admin'] === true,
      owner: m['owner'] === true,
    }))
    .filter((m) => m.username);
  return {
    group: typeof json['group'] === 'string' ? json['group'] : '',
    role: mapRole(json['role']),
    verifiesUsernames: json['verifies_usernames'] === true,
    members,
  };
}

/** Add a member (the username is checked here before it goes in a request). */
export async function addRunGroupMember(raw: string): Promise<void> {
  const username = normalizeRunGroupUsername(raw);
  if (!username) {
    throw new RunGroupError(
      'failed',
      CODE_MESSAGES['RUN_GROUP_INVALID_USERNAME']!,
      'RUN_GROUP_INVALID_USERNAME',
    );
  }
  await request('/members', { body: { username } });
}

export async function removeRunGroupMember(raw: string): Promise<void> {
  const username = normalizeRunGroupUsername(raw);
  if (!username) {
    throw new RunGroupError(
      'failed',
      CODE_MESSAGES['RUN_GROUP_INVALID_USERNAME']!,
      'RUN_GROUP_INVALID_USERNAME',
    );
  }
  await request(`/members/${encodeURIComponent(username)}`, { method: 'DELETE' });
}

/** Make a run admin (any member or not yet a member). The server never demotes. */
export async function makeRunAdmin(raw: string): Promise<void> {
  const username = normalizeRunGroupUsername(raw);
  if (!username) {
    throw new RunGroupError(
      'failed',
      CODE_MESSAGES['RUN_GROUP_INVALID_USERNAME']!,
      'RUN_GROUP_INVALID_USERNAME',
    );
  }
  await request('/admins', { body: { username } });
}
