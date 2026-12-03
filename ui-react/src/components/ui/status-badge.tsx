import * as React from 'react';
import { cva } from 'class-variance-authority';
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Info,
  Link2,
  Loader2,
  Lock,
  XCircle,
  type LucideIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';

export type StatusTone =
  | 'neutral'
  | 'info'
  | 'warning'
  | 'error'
  | 'success'
  | 'suggested'
  | 'running'
  | 'locked'
  | 'linked';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium',
  {
    variants: {
      tone: {
        neutral: 'border-border bg-muted text-muted-foreground',
        info: 'border-info/40 bg-info/10 text-info-foreground',
        warning: 'border-warning/50 bg-warning/10 text-warning-foreground',
        error: 'border-destructive/40 bg-destructive/10 text-destructive',
        success: 'border-success/40 bg-success/10 text-success-foreground',
        suggested: 'border-dashed border-suggested/60 bg-suggested/10 text-suggested-foreground',
        running: 'border-info/40 bg-info/10 text-info-foreground',
        locked: 'border-border bg-muted text-muted-foreground',
        linked: 'border-success/40 bg-success/10 text-success-foreground',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

const ICONS: Record<StatusTone, LucideIcon> = {
  neutral: Circle,
  info: Info,
  warning: AlertTriangle,
  error: XCircle,
  success: CheckCircle2,
  suggested: Circle,
  running: Loader2,
  locked: Lock,
  linked: Link2,
};

export interface StatusBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: StatusTone;
  /** The words. Required: the badge never says something by colour or icon alone. */
  children: React.ReactNode;
}

/** A small status label: an icon and words, in the colour for that meaning. */
function StatusBadge({ tone = 'neutral', className, children, ...props }: StatusBadgeProps) {
  const Icon = ICONS[tone];
  return (
    <span className={cn(badgeVariants({ tone }), className)} {...props}>
      <Icon
        className={cn('h-3 w-3 shrink-0', tone === 'running' && 'animate-spin')}
        aria-hidden="true"
      />
      {children}
    </span>
  );
}

export { StatusBadge };
