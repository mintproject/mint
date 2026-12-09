/**
 * Remove a model from the run through the run editor: the one place that turns the editor's answer
 * into what the user sees. A model with something to lose opens a confirm dialog naming it (the
 * text comes from fresh data); a blocked or failed removal is reported through `onProblem`.
 * The cards and the map both use it, so the two never disagree about when a Remove confirms.
 */
import { useState, type ReactNode } from 'react';

import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import type { Problem, RunEditor } from '@/hooks/useRunEditor';

interface Pending {
  modelId: string;
  name: string;
  text: string;
}

export function useRemoveModel(
  editor: Pick<RunEditor, 'remove'>,
  handlers: {
    /** A removal was blocked or failed; null clears an earlier problem. */
    onProblem: (problem: Problem | null) => void;
    /** The model is gone from the sub-task. */
    onRemoved?: (modelId: string) => void;
  },
): { removeModel: (modelId: string, confirmed?: boolean) => Promise<void>; dialog: ReactNode } {
  const [confirm, setConfirm] = useState<Pending | null>(null);

  async function removeModel(modelId: string, confirmed = false) {
    handlers.onProblem(null);
    const result = await editor.remove(modelId, confirmed ? { confirmed: true } : undefined);
    switch (result.status) {
      case 'removed':
        handlers.onRemoved?.(modelId);
        break;
      case 'confirm':
        setConfirm({ modelId, name: result.name, text: result.text });
        break;
      case 'blocked':
        handlers.onProblem({
          title: 'That model cannot be removed',
          lines: [result.reason],
        });
        break;
      case 'failed':
        handlers.onProblem(result.problem);
        break;
      default:
        break;
    }
  }

  const dialog = (
    <ConfirmDialog
      open={confirm !== null}
      onOpenChange={(open) => {
        if (!open) setConfirm(null);
      }}
      title={`Remove ${confirm?.name ?? 'model'} from the run?`}
      description={confirm?.text ?? ''}
      confirmLabel="Remove"
      variant="destructive"
      onConfirm={() => {
        if (confirm) void removeModel(confirm.modelId, true);
      }}
    />
  );

  return { removeModel, dialog };
}
