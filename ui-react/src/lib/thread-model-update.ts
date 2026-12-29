/**
 * Words and small helpers for updating a retired thread model to its replacement. The server's
 * preview lists what an update keeps, changes and asks about; the dialog and the status line
 * turn those into plain text here.
 */
import {
  EnsembleManagerError,
  type ThreadModelUpdateItem,
  type ThreadModelUpdateResult,
} from '@/lib/ensemble-manager';

/** What the page needs once an update has been written. */
export interface AppliedUpdate {
  result: ThreadModelUpdateResult;
  /** Gaps the graph reports plus the preview's `needs`: what the user still has to fill. */
  attention: number;
}

const KIND_WORD: Record<ThreadModelUpdateItem['kind'], string> = {
  input: 'Input',
  setting: 'Setting',
  link: 'Link',
  edit: 'Edit',
  output: 'Output',
};

const REASON_WORD: Record<string, string> = {
  matched_by_variable: 'matched by variable, not by name',
  type_changed: 'type changed',
  no_match: 'no match in the new version',
  tie: 'more than one possible match',
  value_rejected: 'the old value is not accepted',
  new_setting: 'new setting',
  required: 'required',
};

/** A stable key for an item, for tick boxes and React lists. */
export const itemKey = (item: ThreadModelUpdateItem): string =>
  `${item.kind}:${item.name}${item.to_name ? `>${item.to_name}` : ''}`;

/** "Input rainfall" or "Input rainfall to precipitation" when the name changed. */
export function itemText(item: ThreadModelUpdateItem): string {
  const renamed = item.to_name && item.to_name !== item.name ? ` to ${item.to_name}` : '';
  return `${KIND_WORD[item.kind]} ${item.name}${renamed}`;
}

/** The reason in plain words; an unknown reason is shown as the server sent it. */
export function reasonText(reason: string | undefined): string | null {
  if (!reason) return null;
  return REASON_WORD[reason] ?? reason.replace(/_/g, ' ');
}

/** "Updated A to B. 2 items need attention." The second sentence is left out for none. */
export function updatedStatusText({ result, attention }: AppliedUpdate): string {
  const head = `Updated ${result.from.label || result.from.id} to ${result.to.label || result.to.id}.`;
  if (attention <= 0) return head;
  return `${head} ${attention} ${attention === 1 ? 'item needs' : 'items need'} attention.`;
}

/** What a refused update says, for the codes the server sends. Null for any other error. */
export function updateRefusalText(error: unknown): string | null {
  if (!(error instanceof EnsembleManagerError)) return null;
  switch (error.code) {
    case 'THREAD_RUN_ACTIVE':
      return 'A run is in progress on this thread. Wait for it to end or cancel it, then update.';
    case 'THREAD_MODEL_NOT_FOUND':
      return 'This model is no longer on the thread.';
    case 'UPDATE_TARGET_FORBIDDEN':
      return 'You cannot use the newer version.';
    case 'CONFIRMATION_REQUIRED':
      return 'Tick every item to check, and the saved credentials, before updating.';
    default:
      return null;
  }
}
