import { useEffect, useState } from 'react';

import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { StatusBadge } from '@/components/ui/status-badge';
import { type CatalogAccess } from '@/hooks/useCatalogAccess';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useAuth } from '@/lib/auth/useAuth';
import {
  adminManagedMessage,
  lookUpCatalogUser,
  normalizeUsername,
  removeOrganizationMember,
  searchCatalogUsers,
  setMemberRole,
  type AdministeredOrganization,
  type CatalogUser,
  type GrantableRole,
  type OrganizationMember,
} from '@/lib/ckan-admin';
import { CatalogError, NO_ACCOUNT_MESSAGE, asCatalogError } from '@/lib/ckan-api';

const SEARCH_MIN_CHARS = 2;
const SEARCH_DELAY_MS = 300;

const ROLE_LABEL: Record<string, string> = { admin: 'Admin', editor: 'Editor', member: 'Member' };
const ROLE_HELP: Record<GrantableRole, string> = {
  editor: 'can upload and edit datasets',
  member: "can read the organisation's private datasets",
};

const roleLabel = (role: string) => ROLE_LABEL[role] ?? role;

/** An error in an Alert; a refusal also offers to sign in again. */
function ErrorAlert({
  error,
  onRetry,
  message,
}: {
  error: CatalogError;
  onRetry?: () => void;
  message?: string;
}) {
  const { login } = useAuth();
  return (
    <Alert variant="error" data-testid="catalog-access-error">
      <p>{message ?? error.message}</p>
      {(error.kind === 'refused' || onRetry) && (
        <p className="mt-2 flex gap-2">
          {error.kind === 'refused' && (
            <Button type="button" variant="outline" size="sm" onClick={() => login()}>
              Sign in again
            </Button>
          )}
          {onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )}
        </p>
      )}
    </Alert>
  );
}

function RoleSelect({
  value,
  onChange,
  label,
  disabled,
}: {
  value: GrantableRole;
  onChange: (role: GrantableRole) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => onChange(next as GrantableRole)}
    >
      <SelectTrigger className="h-8 w-28" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="editor">Editor</SelectItem>
        <SelectItem value="member">Member</SelectItem>
      </SelectContent>
    </Select>
  );
}

function MemberRow({
  member,
  isSelf,
  busy,
  onRole,
  onRemove,
}: {
  member: OrganizationMember;
  isSelf: boolean;
  busy: boolean;
  onRole: (role: GrantableRole) => void;
  onRemove: () => void;
}) {
  const editable = !isSelf && (member.role === 'editor' || member.role === 'member');
  return (
    <li
      className="flex flex-wrap items-center gap-3 py-2"
      data-testid={`member-${member.username}`}
    >
      <div className="min-w-0 flex-1">
        <p className="font-medium">{member.displayName}</p>
        <p className="text-xs text-muted-foreground">{member.username}</p>
      </div>
      {editable ? (
        <>
          <RoleSelect
            value={member.role as GrantableRole}
            onChange={onRole}
            label={`Role for ${member.username}`}
            disabled={busy}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={`Remove ${member.username}`}
            onClick={onRemove}
          >
            Remove
          </Button>
        </>
      ) : (
        <>
          <StatusBadge tone="neutral">{roleLabel(member.role)}</StatusBadge>
          <span className="text-xs text-muted-foreground">
            {isSelf ? 'You' : 'Managed in CKAN'}
          </span>
        </>
      )}
    </li>
  );
}

type SearchState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'refused' }
  | { status: 'error'; message: string }
  | { status: 'ready'; users: CatalogUser[] };

function AddPeople({
  org,
  access,
  onAsk,
}: {
  org: AdministeredOrganization;
  access: CatalogAccess;
  onAsk: (person: CatalogUser, role: GrantableRole) => void;
}) {
  const { perform, busy, roster } = access;
  const [role, setRole] = useState<GrantableRole>('editor');
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState<SearchState>({ status: 'idle' });
  const [typed, setTyped] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const debounced = useDebouncedValue(searchText.trim(), SEARCH_DELAY_MS);

  // Only the newest search may set state.
  useEffect(() => {
    if (search.status === 'refused') return;
    if (debounced.length < SEARCH_MIN_CHARS) {
      setSearch({ status: 'idle' });
      return;
    }
    let live = true;
    setSearch({ status: 'loading' });
    searchCatalogUsers(debounced)
      .then((users) => live && setSearch({ status: 'ready', users }))
      .catch((err) => {
        if (!live) return;
        const error = asCatalogError(err);
        setSearch(
          error.kind === 'refused'
            ? { status: 'refused' }
            : { status: 'error', message: error.message },
        );
      });
    return () => {
      live = false;
    };
    // `search.status` is read only to stop searching once the catalog has refused it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);

  const roleOf = new Map((roster?.members ?? []).map((m) => [m.username, m.role]));

  async function addTyped() {
    const username = normalizeUsername(typed);
    if (!username) {
      setHint('A username has 2 to 100 lowercase letters, numbers, hyphens or underscores.');
      return;
    }
    // Adding someone already here would overwrite their role (an admin's included).
    const already = roleOf.get(username);
    if (already) {
      setHint(
        already === 'admin'
          ? adminManagedMessage(username)
          : `${username} is already in ${org.title} as ${roleLabel(already)}. Change their role in the list above.`,
      );
      return;
    }
    setHint(null);
    const found = await perform(
      async () => {
        const person = await lookUpCatalogUser(username);
        if (!person) throw new CatalogError('no_account', NO_ACCOUNT_MESSAGE, 404);
        return person;
      },
      { reload: false },
    );
    if (!found.ok) return;
    setTyped('');
    onAsk(found.value, role);
  }

  return (
    <section className="space-y-4" aria-labelledby="add-people-heading">
      <h3 id="add-people-heading" className="text-base font-semibold">
        Add people to {org.title}
      </h3>

      <div className="space-y-1">
        <Label>Role to give</Label>
        <div className="flex flex-wrap items-center gap-3">
          <RoleSelect value={role} onChange={setRole} label="Role to give" />
          <p className="text-sm text-muted-foreground">
            {roleLabel(role)}: {ROLE_HELP[role]}.
          </p>
        </div>
      </div>

      {search.status !== 'refused' && (
        <div className="space-y-2">
          <Label htmlFor="catalog-user-search">Search for people</Label>
          <Input
            id="catalog-user-search"
            value={searchText}
            placeholder="Name or username"
            autoComplete="off"
            onChange={(e) => setSearchText(e.target.value)}
          />
          {search.status === 'loading' && (
            <p className="text-sm text-muted-foreground" role="status">
              Searching…
            </p>
          )}
          {search.status === 'error' && <p className="text-sm">{search.message}</p>}
          {search.status === 'ready' && search.users.length === 0 && (
            <p className="text-sm text-muted-foreground">No one matches.</p>
          )}
          {search.status === 'ready' && search.users.length > 0 && (
            <ul className="divide-y rounded-md border px-3" aria-label="Search results">
              {search.users.map((user) => {
                const existing = roleOf.get(user.username);
                return (
                  <li
                    key={user.username}
                    className="flex flex-wrap items-center gap-3 py-2"
                    data-testid={`result-${user.username}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{user.displayName}</p>
                      <p className="text-xs text-muted-foreground">{user.username}</p>
                    </div>
                    {existing ? (
                      <StatusBadge tone="neutral">{roleLabel(existing)}</StatusBadge>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        aria-label={`Add ${user.username}`}
                        onClick={() => onAsk(user, role)}
                      >
                        Add
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="catalog-username">Username</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="catalog-username"
            className="max-w-xs"
            value={typed}
            autoComplete="off"
            aria-describedby="catalog-username-help"
            onChange={(e) => {
              setTyped(e.target.value);
              setHint(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void addTyped();
            }}
          />
          <Button type="button" disabled={busy} onClick={() => void addTyped()}>
            Find and add
          </Button>
        </div>
        <p id="catalog-username-help" className="text-sm text-muted-foreground">
          Ask them for their DYNAMO username.
        </p>
        {hint && (
          <p className="text-sm text-destructive" role="alert" data-testid="username-hint">
            {hint}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * The "Catalog access" section of the Access page: who is in each catalog
 * organisation the person administers. The page owns the state (`useCatalogAccess`)
 * so it can tell whether the person manages any organisation at all.
 */
export function CatalogAccessPage({ access }: { access: CatalogAccess }) {
  const { user } = useAuth();
  const {
    orgs,
    orgsError,
    orgsLoading,
    organizationId,
    roster,
    rosterError,
    rosterLoading,
    busy,
    perform,
  } = access;
  const [filter, setFilter] = useState('');
  const [removing, setRemoving] = useState<OrganizationMember | null>(null);
  const [adding, setAdding] = useState<{ person: CatalogUser; role: GrantableRole } | null>(null);

  const org = orgs?.find((o) => o.id === organizationId) ?? null;
  const shown = (orgs ?? []).filter((o) =>
    `${o.title} ${o.name}`.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  return (
    <section className="space-y-6" aria-labelledby="catalog-access-heading">
      <header className="space-y-1">
        <h2 id="catalog-access-heading" className="text-xl font-semibold">
          Catalog access
        </h2>
        <p className="text-sm text-muted-foreground">
          Choose who can read and upload to your catalog organisations. The catalog checks every
          change.
        </p>
      </header>

      {orgsLoading && orgs === null && (
        <p className="text-sm text-muted-foreground" role="status">
          Loading your organisations…
        </p>
      )}

      {orgsError && <ErrorAlert error={orgsError} onRetry={access.reloadOrgs} />}

      {orgs && orgs.length === 0 && !orgsError && (
        <Alert variant="warning" data-testid="manages-nothing">
          You do not manage any catalog organisation. If you expected to, sign in again: an expired
          session looks the same to the catalog.
        </Alert>
      )}

      {orgs && orgs.length > 0 && (
        <section className="space-y-3" aria-labelledby="org-picker-heading">
          <h2 id="org-picker-heading" className="text-lg font-semibold">
            Organisation
          </h2>
          <div className="space-y-1">
            <Label htmlFor="org-filter">Filter organisations</Label>
            <Input
              id="org-filter"
              className="max-w-xs"
              value={filter}
              autoComplete="off"
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          {shown.length === 0 ? (
            <p className="text-sm text-muted-foreground">No organisation matches.</p>
          ) : (
            <ul className="flex flex-wrap gap-2" aria-label="Organisations">
              {shown.map((o) => (
                <li key={o.id}>
                  <Button
                    type="button"
                    size="sm"
                    variant={o.id === organizationId ? 'default' : 'outline'}
                    aria-pressed={o.id === organizationId}
                    disabled={busy}
                    onClick={() => {
                      setFilter('');
                      access.selectOrganization(o.id);
                    }}
                  >
                    {o.title}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {org && (
        <section className="space-y-4" aria-labelledby="members-heading">
          <div>
            <h2 id="members-heading" className="text-lg font-semibold">
              {org.title}
            </h2>
            {roster && roster.parents.length > 0 && (
              <p className="text-sm text-muted-foreground">Part of {roster.parents.join(', ')}</p>
            )}
          </div>

          {access.actionError && <ErrorAlert error={access.actionError} />}

          {rosterLoading && roster === null && (
            <p className="text-sm text-muted-foreground" role="status">
              Loading members…
            </p>
          )}
          {rosterError && (
            <ErrorAlert
              error={rosterError}
              message={
                rosterError.kind === 'refused'
                  ? "You cannot see this organisation's members."
                  : undefined
              }
              onRetry={rosterError.kind === 'refused' ? undefined : access.reloadRoster}
            />
          )}
          {roster && roster.members.length === 0 && (
            <p className="text-sm text-muted-foreground">This organisation has no members.</p>
          )}
          {roster && roster.members.length > 0 && (
            <ul className="divide-y rounded-md border px-3" aria-label="Members">
              {roster.members.map((member) => (
                <MemberRow
                  key={member.username}
                  member={member}
                  isSelf={member.username === user?.username}
                  busy={busy}
                  onRole={(role) =>
                    void perform(() => setMemberRole(org.id, member.username, role))
                  }
                  onRemove={() => setRemoving(member)}
                />
              ))}
            </ul>
          )}

          <AddPeople
            key={org.id}
            org={org}
            access={access}
            onAsk={(person, role) => setAdding({ person, role })}
          />
        </section>
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={removing ? `Remove ${removing.displayName} (${removing.username})?` : ''}
        description={`They lose access to ${org?.title ?? 'this organisation'}'s private datasets and can no longer upload to it.`}
        confirmLabel="Remove"
        variant="destructive"
        onConfirm={() => {
          if (org && removing) {
            const who = removing.username;
            void perform(() => removeOrganizationMember(org.id, who));
          }
        }}
      />

      <ConfirmDialog
        open={adding !== null}
        onOpenChange={(open) => !open && setAdding(null)}
        title={
          adding
            ? `Add ${adding.person.displayName} (${adding.person.username}) as ${roleLabel(adding.role)}?`
            : ''
        }
        description={adding ? `They ${ROLE_HELP[adding.role]}.` : ''}
        confirmLabel="Add"
        onConfirm={() => {
          if (org && adding) {
            const { person, role } = adding;
            void perform(() => setMemberRole(org.id, person.username, role));
          }
        }}
      />
    </section>
  );
}
