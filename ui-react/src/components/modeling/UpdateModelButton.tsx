/**
 * The Update button that sits beside a "Retired" badge. It shows only when the model's
 * replacement is reachable, and its tooltip names it.
 */
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import type { UpdateTarget } from '@/hooks/useRetiredConfigurationIds';
import { slugFromUri } from '@/lib/uri';

export function UpdateModelButton({
  name,
  target,
  disabled,
  onClick,
  testId,
}: {
  /** The retired model's name. */
  name: string;
  target: UpdateTarget | null;
  disabled?: boolean;
  onClick: () => void;
  testId?: string;
}) {
  if (!target) return null;
  const to = target.label || slugFromUri(target.id);
  return (
    <Tooltip content={`Update to ${to}`}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="nodrag nopan h-6 px-2 text-xs"
        disabled={disabled}
        aria-label={`Update ${name} to ${to}`}
        onClick={onClick}
        onKeyDown={(event) => {
          // Inside a map card: keep Enter and Space from reaching the canvas.
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
        data-testid={testId}
      >
        Update
      </Button>
    </Tooltip>
  );
}

/** "N models have newer versions", with a button that reviews them one at a time. */
export function UpdatesBanner({
  count,
  disabled,
  onReview,
}: {
  count: number;
  disabled?: boolean;
  onReview: () => void;
}) {
  if (count === 0) return null;
  return (
    <div
      className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm text-warning-foreground"
      role="status"
      data-testid="updates-banner"
    >
      <span>
        {count} {count === 1 ? 'model has a newer version' : 'models have newer versions'}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={onReview}
        data-testid="updates-review"
      >
        Review updates
      </Button>
    </div>
  );
}
