/**
 * Credentials the signed-in user provides for their own pieces: one read-only GitHub token per
 * private repository that holds a piece's code. Every approved run of the user's pieces uses it,
 * so the people who run them store nothing. They are not shown it, but a run's arguments are
 * readable by whoever submits it, so anyone who runs the pieces could obtain it.
 *
 * The token is typed into a password field, sent once and never shown again. The owner says, each
 * time, that it is read-only (the repository's own permission list cannot show that for a token),
 * and acknowledges once that anyone who runs their approved pieces could obtain it. What the page
 * shows of its use is counts, times and run ids, never who ran them. A token that may have leaked
 * can be revoked at once, even while runs are using it.
 */
import { useCallback, useEffect, useState } from 'react';

import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatDateTime, serverTimeMs } from '@/lib/datetime';
import {
  DEFAULT_PIECE_CREDENTIAL_NAME,
  deletePieceOwnerCredential,
  expiryNotice,
  getPieceOwnerCredential,
  listPieceOwnerCredentials,
  normalizeRepositoryText,
  savePieceOwnerCredential,
  NAME_PATTERN,
  type PieceOwnerCredential,
} from '@/lib/user-secrets';

interface FormState {
  mode: 'add' | 'replace';
  repository: string;
  name: string;
  token: string;
  readOnly: boolean;
  acknowledged: boolean;
}

const blank = (over: Partial<FormState> = {}): FormState => ({
  mode: 'add',
  repository: '',
  name: DEFAULT_PIECE_CREDENTIAL_NAME,
  token: '',
  readOnly: false,
  acknowledged: false,
  ...over,
});

const key = (c: Pick<PieceOwnerCredential, 'repository' | 'name'>) => `${c.repository}/${c.name}`;

function formatTime(iso?: string | null): string {
  return Number.isNaN(serverTimeMs(iso)) ? 'never' : formatDateTime(iso);
}

function sentence(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

interface Props {
  /** A link may open the add form for a repository (never a value). */
  prefillRepository?: string | null;
  prefillName?: string | null;
}

export function PieceOwnerCredentials({ prefillRepository, prefillName }: Props) {
  const [items, setItems] = useState<PieceOwnerCredential[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [toDelete, setToDelete] = useState<PieceOwnerCredential | null>(null);
  const [toRevoke, setToRevoke] = useState<PieceOwnerCredential | null>(null);
  const [shown, setShown] = useState(false);
  const [usage, setUsage] = useState<Record<string, PieceOwnerCredential>>({});

  const reload = useCallback(async () => {
    try {
      setItems(await listPieceOwnerCredentials());
      setLoadError(null);
    } catch (error) {
      setLoadError(sentence(error));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // A link from a piece's approval page opens the add form once, when nothing is stored for it.
  const [prefilled, setPrefilled] = useState(false);
  useEffect(() => {
    if (prefilled || items === null) return;
    setPrefilled(true);
    const repository = normalizeRepositoryText(prefillRepository ?? '');
    if (!repository) return;
    const name = NAME_PATTERN.test(prefillName ?? '')
      ? prefillName!
      : DEFAULT_PIECE_CREDENTIAL_NAME;
    if (items.some((c) => c.repository === repository.toLowerCase() && c.name === name)) {
      setNotice(`You already provide ${name} for ${repository}. Replace it to change it.`);
      return;
    }
    setForm(blank({ repository, name }));
  }, [items, prefillRepository, prefillName, prefilled]);

  const open = (next: FormState) => {
    setForm(next);
    setShown(false);
    setFormError(null);
    setNotice(null);
  };
  const close = () => {
    setForm(null);
    setShown(false);
    setFormError(null);
  };

  const save = async () => {
    if (!form) return;
    const repository = normalizeRepositoryText(form.repository);
    if (!repository) return setFormError('Write the repository as owner/name.');
    if (!NAME_PATTERN.test(form.name)) {
      return setFormError(
        'The name must be 1 to 64 characters: lowercase letters, digits, hyphen or underscore.',
      );
    }
    if (form.token.trim() === '') return setFormError('Paste the token.');
    if (!form.readOnly) {
      return setFormError(
        'Confirm that the token is fine-grained, read-only on contents, limited to this repository and has an expiry date.',
      );
    }
    if (form.mode === 'add' && !form.acknowledged) {
      return setFormError(
        'Acknowledge that anyone who runs your approved pieces could obtain this token.',
      );
    }
    setSaving(true);
    setFormError(null);
    try {
      await savePieceOwnerCredential(repository, form.name, form.token, {
        readOnlyConfirmed: form.readOnly,
        acknowledged: form.acknowledged,
      });
      const verb = form.mode === 'replace' ? 'replaced' : 'saved';
      // Drop the typed token from state before anything else happens.
      setForm(null);
      setShown(false);
      setNotice(`The credential for ${repository} was ${verb}.`);
      await reload();
    } catch (error) {
      setFormError(sentence(error));
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    const target = toDelete;
    if (!target) return;
    setNotice(null);
    try {
      await deletePieceOwnerCredential(target.repository, target.name);
      setNotice(`The credential for ${target.repository} was deleted.`);
      await reload();
    } catch (error) {
      setLoadError(sentence(error));
    }
  };

  const confirmRevoke = async () => {
    const target = toRevoke;
    if (!target) return;
    setNotice(null);
    try {
      await deletePieceOwnerCredential(target.repository, target.name, { revoke: true });
      setNotice(
        `The credential for ${target.repository} was revoked. Runs that were using it will fail. Revoke the token on GitHub too.`,
      );
      await reload();
    } catch (error) {
      setLoadError(sentence(error));
    }
  };

  const showUsage = async (credential: PieceOwnerCredential) => {
    try {
      const detail = await getPieceOwnerCredential(credential.repository, credential.name);
      setUsage((u) => ({ ...u, [key(credential)]: detail }));
    } catch (error) {
      setLoadError(sentence(error));
    }
  };

  return (
    <section aria-label="Credentials for your pieces" className="space-y-3">
      <header className="space-y-2">
        <h2 className="text-xl font-semibold">Credentials for your pieces</h2>
        <p className="text-sm text-muted-foreground">
          If the code of a piece you own is in a private GitHub repository, save one read-only token
          here. Every approved run of your pieces uses it to load the code, so the people who run
          them store nothing. They are not shown the token, but anyone who runs your approved pieces
          could obtain it, so give it read access to nothing else. Create the token as a
          fine-grained token with read-only access to contents, for that one repository only, and
          give it an expiry date.
        </p>
      </header>

      {notice && <Alert variant="success">{notice}</Alert>}
      {loadError && <Alert variant="error">{loadError}</Alert>}

      {items === null && !loadError && <p className="text-sm">Loading...</p>}
      {items?.length === 0 && (
        <p className="text-sm text-muted-foreground">You provide no credentials for your pieces.</p>
      )}
      {items?.map((c) => {
        const warning = expiryNotice(c);
        const detail = usage[key(c)];
        return (
          <div
            key={key(c)}
            data-testid={`piece-credential-${key(c)}`}
            className="space-y-2 rounded border border-border p-3"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1 text-sm">
                <div className="font-medium">{c.repository}</div>
                <div>Name: {c.name}</div>
                <div className="text-muted-foreground">
                  Last changed: {formatTime(c.updated_at)} · Last used: {formatTime(c.last_used_at)}
                </div>
                <div className="text-muted-foreground">
                  {c.expires_at
                    ? `Expires: ${formatTime(c.expires_at)}`
                    : 'No expiry date recorded'}
                  {' · '}
                  Runs using it now: {c.active_runs ?? 0}
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button variant="outline" size="sm" onClick={() => void showUsage(c)}>
                  Show use
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    open(blank({ mode: 'replace', repository: c.repository, name: c.name }))
                  }
                >
                  Replace
                </Button>
                <Button variant="outline" size="sm" onClick={() => setToDelete(c)}>
                  Delete
                </Button>
                <Button variant="outline" size="sm" onClick={() => setToRevoke(c)}>
                  Revoke
                </Button>
              </div>
            </div>
            {warning && (
              <Alert variant="warning" data-testid={`piece-credential-warning-${key(c)}`}>
                {warning}
              </Alert>
            )}
            {detail && (
              <div className="text-sm" data-testid={`piece-credential-use-${key(c)}`}>
                <p>
                  Handed to a step {detail.issued_count ?? 0} time
                  {detail.issued_count === 1 ? '' : 's'} recently.
                </p>
                {(detail.issued ?? []).length > 0 && (
                  <ul className="list-disc pl-5 text-muted-foreground">
                    {(detail.issued ?? []).map((e, i) => (
                      <li key={`${e.run_id}-${i}`}>
                        {formatTime(e.at)} · run {e.run_id ?? 'unknown'}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })}

      {!form && <Button onClick={() => open(blank())}>Provide a credential for a piece</Button>}

      {form && (
        <form
          aria-label={form.mode === 'replace' ? 'Replace piece credential' : 'Add piece credential'}
          autoComplete="off"
          className="space-y-3 rounded border border-border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <h3 className="text-lg font-medium">
            {form.mode === 'replace'
              ? `Replace the credential for ${form.repository}`
              : 'Provide a credential for a piece'}
          </h3>
          {form.mode === 'replace' && (
            <p className="text-sm text-muted-foreground">
              The token is never shown. Runs already planned keep using the one they started with.
            </p>
          )}
          <div className="space-y-1">
            <Label htmlFor="piece-credential-repository">Repository (owner/name)</Label>
            <Input
              id="piece-credential-repository"
              value={form.repository}
              readOnly={form.mode === 'replace'}
              autoComplete="off"
              onChange={(e) => setForm({ ...form, repository: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="piece-credential-name">Name the piece declares</Label>
            <Input
              id="piece-credential-name"
              value={form.name}
              readOnly={form.mode === 'replace'}
              autoComplete="off"
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="piece-credential-token">GitHub token</Label>
            <div className="flex gap-1">
              <Input
                id="piece-credential-token"
                type={shown ? 'text' : 'password'}
                value={form.token}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setForm({ ...form, token: e.target.value })}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-pressed={shown}
                onClick={() => setShown((v) => !v)}
              >
                {shown ? 'Hide' : 'Show'}
              </Button>
            </div>
          </div>
          <Checkbox
            checked={form.readOnly}
            onChange={(e) => setForm({ ...form, readOnly: e.target.checked })}
            label="This token is fine-grained, read-only on contents, limited to this one repository, and has an expiry date."
          />
          {form.mode === 'add' && (
            <Checkbox
              checked={form.acknowledged}
              onChange={(e) => setForm({ ...form, acknowledged: e.target.checked })}
              label="I understand that anyone who runs my approved pieces could obtain this token."
            />
          )}
          {formError && <Alert variant="error">{formError}</Alert>}
          <div className="flex gap-2">
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving...' : 'Save'}
            </Button>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(o) => !o && setToDelete(null)}
        title="Delete this credential?"
        description={`The credential for "${toDelete?.repository ?? ''}" will be removed. Runs of your pieces that need it will not start until you provide it again. It cannot be deleted while a run is using it.`}
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={() => void confirmDelete()}
      />
      <ConfirmDialog
        open={toRevoke !== null}
        onOpenChange={(o) => !o && setToRevoke(null)}
        title="Revoke this credential now?"
        description={`The credential for "${toRevoke?.repository ?? ''}" will be removed at once, even while runs are using it. Those runs will fail. Use this if the token may have leaked, and revoke the token on GitHub too.`}
        confirmLabel="Revoke"
        variant="destructive"
        onConfirm={() => void confirmRevoke()}
      />
    </section>
  );
}
