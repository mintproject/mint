import { useState } from 'react';

import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { StatusBadge } from '@/components/ui/status-badge';
import type { RunGroupAccess } from '@/hooks/useRunGroupAccess';
import { useAuth } from '@/lib/auth/useAuth';
import {
  USERNAME_HELP,
  addRunGroupMember,
  makeRunAdmin,
  normalizeRunGroupUsername,
  removeRunGroupMember,
  type RunGroupMember,
} from '@/lib/run-group';

export const UNVERIFIED_WARNING = 'DYNAMO cannot confirm this account exists; check the spelling.';

const roleLabel = (member: RunGroupMember) =>
  member.owner ? 'Owner' : member.isAdmin ? 'Run admin' : 'Member';

type Pending =
  | { kind: 'add'; username: string }
  | { kind: 'remove'; username: string }
  | { kind: 'admin'; username: string };

function MemberRow({
  member,
  isSelf,
  isCandidate,
  busy,
  onRemove,
  onMakeAdmin,
}: {
  member: RunGroupMember;
  isSelf: boolean;
  isCandidate: boolean;
  busy: boolean;
  onRemove: () => void;
  onMakeAdmin: () => void;
}) {
  // Owners and admins are never changed here, and neither is the person's own row.
  const editable = !isSelf && !member.owner && !member.isAdmin;
  return (
    <li
      className="flex flex-wrap items-center gap-3 py-2"
      data-testid={`run-member-${member.username}`}
    >
      <div className="min-w-0 flex-1">
        <p className="font-medium">{member.username}</p>
      </div>
      <StatusBadge tone="neutral">{roleLabel(member)}</StatusBadge>
      {isSelf && <span className="text-xs text-muted-foreground">You</span>}
      {editable && (
        <>
          {isCandidate && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Make ${member.username} a run admin`}
              onClick={onMakeAdmin}
            >
              Make run admin
            </Button>
          )}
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
      )}
    </li>
  );
}

/**
 * The "Run access" section of the Access page: who may run workflows (the members
 * of the Tapis Workflows run group), for the group's owner and admins. Every change
 * goes through the Ensemble Manager with the person's own token and Tapis decides.
 */
export function RunAccessSection({ access }: { access: RunGroupAccess }) {
  const { user } = useAuth();
  const { state, loading, error, busy, actionError, actionDone, candidates, perform } = access;
  const [typed, setTyped] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  const members = state?.members ?? [];
  const byName = new Map(members.map((m) => [m.username, m]));
  const candidateNames =
    candidates.status === 'ready'
      ? candidates.usernames.filter((name) => {
          const m = byName.get(name);
          return !m?.owner && !m?.isAdmin;
        })
      : [];
  const sysadmins = new Set(candidates.status === 'ready' ? candidates.usernames : []);

  function askAdd() {
    const username = normalizeRunGroupUsername(typed);
    if (!username) {
      setHint(USERNAME_HELP);
      return;
    }
    const existing = byName.get(username);
    if (existing) {
      setHint(`${username} is already in the run group as ${roleLabel(existing)}.`);
      return;
    }
    setHint(null);
    setPending({ kind: 'add', username });
  }

  function confirm() {
    if (!pending) return;
    const { kind, username } = pending;
    if (kind === 'add') {
      void perform(() => addRunGroupMember(username), `Added ${username} to the run group.`).then(
        (ok) => ok && setTyped(''),
      );
    } else if (kind === 'remove') {
      void perform(() => removeRunGroupMember(username), `Removed ${username}.`);
    } else {
      void perform(() => makeRunAdmin(username), `${username} is now a run admin.`);
    }
  }

  const dialog =
    pending?.kind === 'add'
      ? {
          title: `Add ${pending.username} to the run group as a member?`,
          description: state?.verifiesUsernames
            ? 'They will be able to run workflows.'
            : `They will be able to run workflows. ${UNVERIFIED_WARNING}`,
          confirmLabel: 'Add',
          destructive: false,
        }
      : pending?.kind === 'remove'
        ? {
            title: `Remove ${pending.username} from the run group?`,
            description:
              'They will no longer be able to start runs. Runs already started continue.',
            confirmLabel: 'Remove',
            destructive: true,
          }
        : pending?.kind === 'admin'
          ? {
              title: `Make ${pending.username} a run admin?`,
              description:
                'Run admins can add and remove members and make other run admins. Only the group owner can undo this.',
              confirmLabel: 'Make run admin',
              destructive: false,
            }
          : { title: '', description: '', confirmLabel: 'Confirm', destructive: false };

  return (
    <section className="space-y-4" aria-labelledby="run-access-heading">
      <header className="space-y-1">
        <h2 id="run-access-heading" className="text-xl font-semibold">
          Run access
        </h2>
        <p className="text-sm text-muted-foreground">
          Choose who can run workflows
          {state?.group ? (
            <>
              : members of the run group <span className="font-medium">{state.group}</span>
            </>
          ) : null}
          . Tapis checks every change.
        </p>
      </header>

      {loading && !state && (
        <p className="text-sm text-muted-foreground" role="status">
          Loading run access…
        </p>
      )}

      {error && (
        <Alert
          variant={error.kind === 'unavailable' ? 'info' : 'error'}
          data-testid="run-access-error"
        >
          <p>{error.message}</p>
          {error.kind !== 'unavailable' && (
            <p className="mt-2">
              <Button type="button" variant="outline" size="sm" onClick={access.reload}>
                Retry
              </Button>
            </p>
          )}
        </Alert>
      )}

      {actionError && (
        <Alert variant="error" data-testid="run-access-action-error">
          {actionError.message}
        </Alert>
      )}
      {actionDone && !actionError && (
        <Alert variant="success" data-testid="run-access-done">
          {actionDone}
        </Alert>
      )}

      {state && (
        <>
          {members.length === 0 ? (
            <p className="text-sm text-muted-foreground">The run group has no members.</p>
          ) : (
            <ul className="divide-y rounded-md border px-3" aria-label="Run group members">
              {members.map((member) => (
                <MemberRow
                  key={member.username}
                  member={member}
                  isSelf={member.username === user?.username?.trim().toLowerCase()}
                  isCandidate={sysadmins.has(member.username)}
                  busy={busy}
                  onRemove={() => setPending({ kind: 'remove', username: member.username })}
                  onMakeAdmin={() => setPending({ kind: 'admin', username: member.username })}
                />
              ))}
            </ul>
          )}

          <div className="space-y-2">
            <h3 className="text-base font-semibold">Add a member</h3>
            <Label htmlFor="run-username">Username</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="run-username"
                className="max-w-xs"
                value={typed}
                autoComplete="off"
                aria-describedby="run-username-help"
                onChange={(e) => {
                  setTyped(e.target.value);
                  setHint(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') askAdd();
                }}
              />
              <Button type="button" disabled={busy} onClick={askAdd}>
                Add member
              </Button>
            </div>
            <p id="run-username-help" className="text-sm text-muted-foreground">
              Ask them for their Tapis (TACC) username.
            </p>
            {!state.verifiesUsernames && (
              <p className="text-sm text-warning-foreground" data-testid="run-unverified-warning">
                {UNVERIFIED_WARNING}
              </p>
            )}
            {hint && (
              <p className="text-sm text-destructive" role="alert" data-testid="run-username-hint">
                {hint}
              </p>
            )}
          </div>

          <div className="space-y-2" aria-labelledby="run-candidates-heading" role="group">
            <h3 id="run-candidates-heading" className="text-base font-semibold">
              Candidates
            </h3>
            <p className="text-sm text-muted-foreground">
              Catalog sysadmins who are not run admins yet.
            </p>
            {candidates.status === 'loading' && (
              <p className="text-sm text-muted-foreground" role="status">
                Loading candidates…
              </p>
            )}
            {candidates.status === 'unavailable' && (
              <p className="text-sm text-muted-foreground" data-testid="run-candidates-unavailable">
                Candidate list unavailable
              </p>
            )}
            {candidates.status === 'ready' && candidateNames.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No one is waiting to be made a run admin.
              </p>
            )}
            {candidateNames.length > 0 && (
              <ul className="divide-y rounded-md border px-3" aria-label="Candidates">
                {candidateNames.map((name) => (
                  <li
                    key={name}
                    className="flex flex-wrap items-center gap-3 py-2"
                    data-testid={`run-candidate-${name}`}
                  >
                    <p className="min-w-0 flex-1 font-medium">{name}</p>
                    {byName.has(name) && <StatusBadge tone="neutral">Member</StatusBadge>}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      aria-label={`Make ${name} a run admin (candidate)`}
                      onClick={() => setPending({ kind: 'admin', username: name })}
                    >
                      Make run admin
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={dialog.title}
        description={dialog.description}
        confirmLabel={dialog.confirmLabel}
        variant={dialog.destructive ? 'destructive' : 'default'}
        onConfirm={confirm}
      />
    </section>
  );
}
