/**
 * UpdateModelDialog — move a retired model on a thread to its replacement.
 *
 * On open it asks the server what the update would do (nothing is written). The user reads what
 * is kept, ticks what needs a look and the new saved credentials, and only then can Update. A
 * server refusal is explained here; a changed plan or target loads the preview again.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  EnsembleManagerError,
  getThreadModelUpdate,
  postThreadModelUpdate,
  type ThreadModelUpdateItem,
  type ThreadModelUpdatePreview,
} from '@/lib/ensemble-manager';
import {
  itemKey,
  itemText,
  reasonText,
  updateRefusalText,
  type AppliedUpdate,
} from '@/lib/thread-model-update';

type Load =
  | { state: 'loading' }
  | { state: 'none' }
  | { state: 'error'; message: string }
  | { state: 'ready'; preview: ThreadModelUpdatePreview };

export interface UpdateModelDialogProps {
  open: boolean;
  /** The Ensemble Manager base URL, `/v1` included. */
  api: string;
  threadId: string;
  threadModelId: string;
  /** The retired model's name, for the title while the preview loads. */
  fromLabel: string;
  /** "2 of 3" while the banner steps through several models. */
  position?: string;
  onClose: () => void;
  /** Leave this model for now and go to the next one. Shown only when there is a next one. */
  onSkip?: () => void;
  /** The update is written. */
  onUpdated: (applied: AppliedUpdate) => void;
}

function Section({
  title,
  testId,
  items,
  children,
}: {
  title: string;
  testId: string;
  items: readonly ThreadModelUpdateItem[];
  children: (item: ThreadModelUpdateItem) => ReactNode;
}) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-1" data-testid={testId}>
      <h4 className="text-sm font-semibold text-foreground">{title}</h4>
      <ul className="space-y-1 text-sm">
        {items.map((item) => (
          <li key={itemKey(item)}>{children(item)}</li>
        ))}
      </ul>
    </section>
  );
}

function ItemLine({ item }: { item: ThreadModelUpdateItem }) {
  const reason = reasonText(item.reason);
  return (
    <span>
      {itemText(item)}
      {reason && <span className="text-muted-foreground"> ({reason})</span>}
    </span>
  );
}

export function UpdateModelDialog({
  open,
  api,
  threadId,
  threadModelId,
  fromLabel,
  position,
  onClose,
  onSkip,
  onUpdated,
}: UpdateModelDialogProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  // Why the list was read again, or why the last Update was refused.
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [secretsTicked, setSecretsTicked] = useState(false);
  const [saving, setSaving] = useState(false);

  const fetchPreview = useCallback(
    async (signal?: AbortSignal) => {
      setLoad({ state: 'loading' });
      setTicked(new Set());
      setSecretsTicked(false);
      try {
        const { update } = await getThreadModelUpdate(api, threadId, threadModelId, signal);
        if (signal?.aborted) return;
        setLoad(update ? { state: 'ready', preview: update } : { state: 'none' });
      } catch (error) {
        if (signal?.aborted) return;
        setLoad({
          state: 'error',
          message:
            updateRefusalText(error) ??
            (error instanceof Error ? error.message : 'The update could not be read.'),
        });
      }
    },
    [api, threadId, threadModelId],
  );

  useEffect(() => {
    if (!open) return undefined;
    setNotice(null);
    setProblem(null);
    const controller = new AbortController();
    void fetchPreview(controller.signal);
    return () => controller.abort();
  }, [open, fetchPreview]);

  const preview = load.state === 'ready' ? load.preview : null;
  const needsConfirm =
    preview !== null && (preview.check.length > 0 || preview.new_secrets.length > 0);
  const ready =
    preview !== null &&
    preview.check.every((item) => ticked.has(itemKey(item))) &&
    (preview.new_secrets.length === 0 || secretsTicked);

  async function update() {
    if (!preview || !ready || saving) return;
    setSaving(true);
    setProblem(null);
    try {
      const result = await postThreadModelUpdate(api, threadId, threadModelId, {
        // The server's own target, so a stale catalog read here can never pick another one.
        to: preview.to.id,
        plan_hash: preview.plan_hash,
        ...(needsConfirm ? { confirmed: true } : {}),
      });
      onUpdated({ result, attention: result.gaps.length + preview.needs.length });
    } catch (error) {
      const code = error instanceof EnsembleManagerError ? error.code : undefined;
      if (code === 'PLAN_CHANGED') {
        setNotice('The thread changed after you opened this. Check the list again.');
        await fetchPreview();
      } else if (code === 'UPDATE_TARGET_CHANGED') {
        setNotice('The newer version changed. Check the list again.');
        await fetchPreview();
      } else {
        setProblem(
          updateRefusalText(error) ??
            (error instanceof Error ? error.message : 'The model could not be updated.'),
        );
      }
    } finally {
      setSaving(false);
    }
  }

  const fromName = preview?.from.label || fromLabel;
  const toName = preview ? preview.to.label || preview.to.id : null;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="update-model-dialog">
        <DialogHeader>
          <DialogTitle>
            {toName ? `Update ${fromName} to ${toName}` : `Update ${fromName}`}
            {position && (
              <span className="ml-2 text-xs font-normal text-muted-foreground">{position}</span>
            )}
          </DialogTitle>
          <DialogDescription>
            {preview
              ? `Owner ${preview.to.owner}${
                  preview.to.pieces.length > 0
                    ? `. Pieces: ${preview.to.pieces.map((piece) => piece.label || piece.id).join(', ')}.`
                    : '.'
                }`
              : 'Nothing is changed until you press Update.'}
          </DialogDescription>
        </DialogHeader>

        {notice && (
          <Alert variant="info" data-testid="update-notice">
            {notice}
          </Alert>
        )}
        {load.state === 'loading' && (
          <p className="text-sm text-muted-foreground" role="status">
            Checking what would change…
          </p>
        )}
        {load.state === 'none' && (
          <p className="text-sm text-foreground" data-testid="update-none">
            No update available. This model has no newer version you can use.
          </p>
        )}
        {load.state === 'error' && (
          <Alert variant="error" data-testid="update-load-error">
            {load.message}
          </Alert>
        )}

        {preview && (
          <div className="space-y-4">
            <Section title="Kept" testId="update-kept" items={preview.kept}>
              {(item) => <ItemLine item={item} />}
            </Section>
            <Section title="Check this" testId="update-check" items={preview.check}>
              {(item) => (
                <Checkbox
                  checked={ticked.has(itemKey(item))}
                  onChange={(event) => {
                    const key = itemKey(item);
                    setTicked((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(key);
                      else next.delete(key);
                      return next;
                    });
                  }}
                  label={itemText(item)}
                  description={reasonText(item.reason) ?? undefined}
                />
              )}
            </Section>
            <Section
              title="Dropped or reset to default"
              testId="update-dropped"
              items={[...preview.dropped, ...preview.defaulted]}
            >
              {(item) => <ItemLine item={item} />}
            </Section>
            {preview.new_secrets.length > 0 && (
              <section className="space-y-1" data-testid="update-secrets">
                <h4 className="text-sm font-semibold text-foreground">
                  New saved credentials it will use
                </h4>
                <ul className="list-disc pl-5 text-sm">
                  {preview.new_secrets.map((secret) => (
                    <li key={secret.name}>{secret.label || secret.name}</li>
                  ))}
                </ul>
                <Checkbox
                  checked={secretsTicked}
                  onChange={(event) => setSecretsTicked(event.target.checked)}
                  label="It may use these saved credentials"
                />
              </section>
            )}
            <Section title="Still needed" testId="update-needs" items={preview.needs}>
              {(item) => <ItemLine item={item} />}
            </Section>
          </div>
        )}

        {problem && (
          <Alert variant="error" data-testid="update-problem">
            {problem}
          </Alert>
        )}

        <DialogFooter>
          {onSkip && (
            <Button variant="ghost" onClick={onSkip} disabled={saving}>
              Skip
            </Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {load.state === 'none' ? 'Close' : 'Cancel'}
          </Button>
          {load.state !== 'none' && (
            <Button onClick={() => void update()} disabled={!ready || saving}>
              {saving ? 'Updating…' : 'Update'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
