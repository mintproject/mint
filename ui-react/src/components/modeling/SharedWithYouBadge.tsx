import { StatusBadge } from '@/components/ui/status-badge';

/**
 * Marks an item the signed-in user can read but does not own. Write access
 * picks between "View" and "Edit".
 */
export function SharedWithYouBadge({ canWrite }: { canWrite: boolean }) {
  return <StatusBadge tone="info">Shared with you ({canWrite ? 'Edit' : 'View'})</StatusBadge>;
}
