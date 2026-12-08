import { useState } from 'react';
import { Info, Plus, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/ui/use-toast';
import {
  useDeleteProblemStatementPermissionMutation,
  useUpsertProblemStatementPermissionMutation,
} from '@/graphql/generated/modeling';
import type { Grant } from '@/lib/modeling/access';

type Level = 'view' | 'edit';

const LEVEL_LABEL: Record<Level, string> = { view: 'View', edit: 'Edit' };

export interface ShareProblemStatementDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  problemStatementId: string;
  problemStatementName?: string | null;
  /** The statement's owner: always listed first, and cannot be added as a person. */
  owner: string | null | undefined;
  /** The grant rows the owner can see: every row. */
  grants: Grant[] | null | undefined;
  /** Called after every successful change so the caller refetches the statement. */
  onChanged: () => unknown;
}

/**
 * Why `name` cannot be a TACC username, or null. A TACC username has no spaces and no
 * `@`, and uses letters, digits, `.`, `_` and `-`; people often type a name or an email
 * address instead, and a grant to either reaches nobody.
 */
function usernameProblem(name: string): string | null {
  if (name.includes('@')) {
    return 'That looks like an email address. Enter their TACC username instead.';
  }
  if (/\s/.test(name)) {
    return 'A username has no spaces. Enter their TACC username, not their name.';
  }
  if (name.length > 64 || !/^[A-Za-z0-9._-]+$/.test(name)) {
    return 'A username uses only letters, digits, ".", "_" and "-".';
  }
  return null;
}

function levelOf(grant: Grant): Level {
  return grant.write ? 'edit' : 'view';
}

/**
 * Share a problem statement: who may view it, who may edit it, and whether
 * everyone signed in may view it. Only the owner sees this dialog's entry
 * points; Hasura refuses a grant from anyone else. Usernames are not looked
 * up, so a typo makes a grant to nobody, which the owner can remove.
 */
export function ShareProblemStatementDialog({
  open,
  onOpenChange,
  problemStatementId,
  problemStatementName,
  owner,
  grants,
  onChanged,
}: ShareProblemStatementDialogProps) {
  const { toast } = useToast();
  const [upsertGrant] = useUpsertProblemStatementPermissionMutation();
  const [deleteGrant] = useDeleteProblemStatementPermissionMutation();

  const [username, setUsername] = useState('');
  const [newLevel, setNewLevel] = useState<Level>('view');
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const people = (grants ?? []).filter((g) => g.user_id !== '*');
  const anyoneCanView = (grants ?? []).some((g) => g.user_id === '*' && g.read);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      await onChanged();
    } catch (err) {
      console.error(err);
      toast({ title: 'Sharing failed', description: String(err), variant: 'destructive' });
    } finally {
      setBusy(false);
    }
  }

  const setGrant = (userId: string, level: Level) =>
    upsertGrant({
      variables: { problemStatementId, userId, read: true, write: level === 'edit' },
    });

  async function handleAdd() {
    const name = username.trim();
    if (!name) {
      setFormError('Enter a username.');
      return;
    }
    if (name === '*') {
      setFormError('"*" is not a username. Use "Anyone signed in can view" instead.');
      return;
    }
    const problem = usernameProblem(name);
    if (problem) {
      setFormError(problem);
      return;
    }
    if (name === owner) {
      setFormError('You own this problem statement already.');
      return;
    }
    setFormError(null);
    await run(async () => {
      await setGrant(name, newLevel);
      setUsername('');
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Share problem statement</DialogTitle>
          <DialogDescription>
            {problemStatementName
              ? `Choose who can open and change "${problemStatementName}".`
              : 'Choose who can open and change this problem statement.'}
          </DialogDescription>
        </DialogHeader>

        <ul className="divide-y rounded-md border" aria-label="People with access">
          <li className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
            <span className="truncate font-medium">{owner ?? 'No owner'}</span>
            <span className="text-xs text-muted-foreground">Owner</span>
          </li>
          {people.map((grant) => (
            <li
              key={grant.user_id}
              className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
            >
              <span className="truncate">{grant.user_id}</span>
              <div className="flex items-center gap-1">
                <Select
                  value={levelOf(grant)}
                  disabled={busy}
                  onValueChange={(v) => run(() => setGrant(grant.user_id, v as Level))}
                >
                  <SelectTrigger className="h-8 w-24" aria-label={`Access for ${grant.user_id}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="view">{LEVEL_LABEL.view}</SelectItem>
                    <SelectItem value="edit">{LEVEL_LABEL.edit}</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  disabled={busy}
                  aria-label={`Remove ${grant.user_id}`}
                  onClick={() =>
                    run(() =>
                      deleteGrant({
                        variables: { problemStatementId, userId: grant.user_id },
                      }),
                    )
                  }
                >
                  <X className="h-4 w-4" aria-hidden />
                </Button>
              </div>
            </li>
          ))}
        </ul>

        <form
          className="grid gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void handleAdd();
          }}
        >
          <Label htmlFor="share-username">Add a person</Label>
          <div className="flex items-center gap-2">
            <Input
              id="share-username"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                setFormError(null);
              }}
              placeholder="Tapis username"
              autoComplete="off"
              aria-invalid={formError ? true : undefined}
              aria-describedby={
                formError ? 'share-username-help share-username-error' : 'share-username-help'
              }
            />
            <Select value={newLevel} onValueChange={(v) => setNewLevel(v as Level)}>
              <SelectTrigger className="w-24" aria-label="Access for the new person">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="view">{LEVEL_LABEL.view}</SelectItem>
                <SelectItem value="edit">{LEVEL_LABEL.edit}</SelectItem>
              </SelectContent>
            </Select>
            <Button type="submit" disabled={busy}>
              <Plus className="mr-1 h-4 w-4" aria-hidden />
              Add
            </Button>
          </div>
          <p id="share-username-help" className="text-sm text-muted-foreground">
            Their TACC username, as they sign in with. A name or an email address will not work.
          </p>
          {formError && (
            <p id="share-username-error" role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          )}
        </form>

        <div className="flex items-center gap-2">
          <Switch
            id="share-anyone"
            checked={anyoneCanView}
            disabled={busy}
            onCheckedChange={(on) =>
              run(() =>
                on
                  ? upsertGrant({
                      variables: {
                        problemStatementId,
                        userId: '*',
                        read: true,
                        write: false,
                      },
                    })
                  : deleteGrant({ variables: { problemStatementId, userId: '*' } }),
              )
            }
          />
          <Label htmlFor="share-anyone">Anyone signed in can view</Label>
        </div>

        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          People you share with run models with their own login, data access and stored credentials.
          Private pieces and private datasets are not shared.
        </p>
      </DialogContent>
    </Dialog>
  );
}
