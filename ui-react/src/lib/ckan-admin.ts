/**
 * Catalog organisation access: who is in an organisation and in what role.
 *
 * Every call goes from the browser to CKAN with the signed-in person's own token,
 * through {@link catalogRequest}, and CKAN decides what is allowed. The limits here
 * (no Admin role, no change to an admin) are guard rails against mistakes, not a
 * security boundary. CKAN's answers are cut down to names and roles: emails,
 * `email_hash`, API keys and sysadmin flags are dropped in the mappers.
 */
import { CatalogError, catalogRequest } from './ckan-api';

export interface AdministeredOrganization {
  id: string;
  name: string;
  title: string;
}

export interface OrganizationMember {
  username: string;
  displayName: string;
  /** CKAN's role word: `admin`, `editor` or `member`. */
  role: string;
}

export interface OrganizationRoster {
  members: OrganizationMember[];
  /** Names of the organisations this one belongs to. */
  parents: string[];
}

export interface CatalogUser {
  username: string;
  displayName: string;
}

/** The roles this page may give. Admin stays in CKAN's own pages. */
export type GrantableRole = 'editor' | 'member';

type Row = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const rows = (value: unknown): Row[] =>
  Array.isArray(value) ? value.filter((v): v is Row => !!v && typeof v === 'object') : [];

function personName(row: Row): string {
  return text(row['display_name']) || text(row['fullname']) || text(row['name']);
}

export const ORGANIZATION_GONE_MESSAGE = 'This organisation is no longer in the catalog.';

/** Admins are managed in CKAN: this page never changes or removes one. */
export function adminManagedMessage(username: string): string {
  return `${username} is an admin of this organisation. Admins are managed in CKAN.`;
}

/** The organisations the person administers (a sysadmin gets every organisation). */
export async function listAdministeredOrganizations(): Promise<AdministeredOrganization[]> {
  // `membership` is the admin permission. `manage_group` also covers editors and members.
  const result = await catalogRequest('organization_list_for_user', {
    query: { permission: 'membership' },
  });
  return rows(result)
    .map((org) => ({
      id: text(org['id']),
      name: text(org['name']),
      title: text(org['title']) || text(org['display_name']) || text(org['name']),
    }))
    .filter((org) => org.id)
    .sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * The members of an organisation and the organisations it belongs to. A 403 comes
 * through as a `refused` CatalogError: the person may not see the members.
 */
export async function listOrganizationMembers(org: string): Promise<OrganizationRoster> {
  let result: Row | null;
  try {
    result = (await catalogRequest('organization_show', {
      query: { id: org, include_users: 'true', include_datasets: 'false' },
    })) as Row | null;
  } catch (err) {
    // A 404 here is the organisation, not an account.
    if (err instanceof CatalogError && err.status === 404) {
      throw new CatalogError('failed', ORGANIZATION_GONE_MESSAGE, 404);
    }
    throw err;
  }
  const members = rows(result?.['users'])
    .map((user) => ({
      username: text(user['name']),
      displayName: personName(user),
      role: text(user['capacity']),
    }))
    .filter((member) => member.username);
  const parents = rows(result?.['groups'])
    .map((group) => text(group['name']))
    .filter(Boolean);
  return { members, parents };
}

/**
 * Accounts matching the text (at most 20). A 403 comes through as a `refused`
 * CatalogError, which is not the same as no match.
 */
export async function searchCatalogUsers(search: string): Promise<CatalogUser[]> {
  const result = await catalogRequest('user_list', { query: { q: search, limit: '20' } });
  return rows(result)
    .map((user) => ({ username: text(user['name']), displayName: personName(user) }))
    .filter((user) => user.username);
}

/**
 * Usernames of the catalog's sysadmins, read as the caller, or null when the catalog
 * does not say (a caller who cannot see the flag gets none). Only names leave this
 * function; the rest of each answer is dropped. A guard rail for the run-access
 * candidate list, never an access control.
 */
export async function listCatalogSysadmins(): Promise<string[] | null> {
  const result = await catalogRequest('user_list', { query: { limit: '1000' } });
  const users = rows(result);
  if (!users.some((user) => typeof user['sysadmin'] === 'boolean')) return null;
  return users
    .filter((user) => user['sysadmin'] === true)
    .map((user) => text(user['name']))
    .filter(Boolean);
}

const USERNAME = /^[a-z0-9_-]{2,100}$/;

/** A typed username as CKAN wants it (trimmed, lower case), or null if it cannot be one. */
export function normalizeUsername(raw: string): string | null {
  const name = raw.trim().toLowerCase();
  return USERNAME.test(name) ? name : null;
}

/** The account with that username, or null when there is none. */
export async function lookUpCatalogUser(username: string): Promise<CatalogUser | null> {
  try {
    const user = (await catalogRequest('user_show', { query: { id: username } })) as Row | null;
    const name = text(user?.['name']);
    return name ? { username: name, displayName: personName(user ?? {}) } : null;
  } catch (err) {
    if (err instanceof CatalogError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Refuse to touch someone who is an admin of the organisation now. The member list
 * is read again first, so a list on screen that is out of date cannot demote or
 * remove an admin (CKAN's add action overwrites whatever role someone had).
 */
async function refuseIfAdmin(org: string, username: string): Promise<void> {
  const { members } = await listOrganizationMembers(org);
  if (members.some((m) => m.username === username && m.role === 'admin')) {
    throw new CatalogError('failed', adminManagedMessage(username));
  }
}

/** Add someone to an organisation, or change their role: one CKAN action. */
export async function setMemberRole(
  org: string,
  username: string,
  role: GrantableRole,
): Promise<void> {
  if (role !== 'editor' && role !== 'member') {
    throw new CatalogError('failed', 'Only the Editor and Member roles can be given here.');
  }
  await refuseIfAdmin(org, username);
  await catalogRequest('organization_member_create', { body: { id: org, username, role } });
}

export async function removeOrganizationMember(org: string, username: string): Promise<void> {
  await refuseIfAdmin(org, username);
  await catalogRequest('organization_member_delete', { body: { id: org, username } });
}
