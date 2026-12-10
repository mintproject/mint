/**
 * Marks a run that ran on another version of the model than the thread now holds. A run keeps the
 * configuration it ran with, so after an update the old runs stay under the model's card; this
 * says which ones are not from the current version.
 */
import { StatusBadge } from '@/components/ui/status-badge';
import { Tooltip } from '@/components/ui/tooltip';

export function EarlierVersionBadge({
  executionModelId,
  currentModelId,
}: {
  /** The configuration the execution ran with (`execution.modelcatalog_configuration_id`). */
  executionModelId: string | null | undefined;
  /** The configuration the thread model holds now. */
  currentModelId: string;
}) {
  if (!executionModelId || executionModelId === currentModelId) return null;
  return (
    <Tooltip content={`Ran on ${executionModelId}`}>
      <StatusBadge tone="neutral" data-testid="earlier-version">
        Earlier version
      </StatusBadge>
    </Tooltip>
  );
}
