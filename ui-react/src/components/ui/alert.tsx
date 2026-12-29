import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { AlertTriangle, CheckCircle2, Info, XCircle, type LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

const alertVariants = cva('flex gap-2 rounded-md border px-3 py-2 text-sm', {
  variants: {
    variant: {
      info: 'border-info/40 bg-info/10 text-info-foreground',
      warning: 'border-warning/50 bg-warning/10 text-warning-foreground',
      error: 'border-destructive/40 bg-destructive/10 text-destructive',
      success: 'border-success/40 bg-success/10 text-success-foreground',
    },
  },
  defaultVariants: { variant: 'info' },
});

const ICONS: Record<NonNullable<AlertProps['variant']>, LucideIcon> = {
  info: Info,
  warning: AlertTriangle,
  error: XCircle,
  success: CheckCircle2,
};

export interface AlertProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'>, VariantProps<typeof alertVariants> {
  /** A short first line, in bold. */
  title?: React.ReactNode;
}

/**
 * A status message: info, warning, error or success. Each has its own icon, so the
 * meaning never rests on colour alone. Errors and warnings are announced (role="alert").
 */
function Alert({ className, variant, title, children, role, ...props }: AlertProps) {
  const kind = variant ?? 'info';
  const Icon = ICONS[kind];
  return (
    <div
      role={role ?? (kind === 'error' || kind === 'warning' ? 'alert' : 'status')}
      className={cn(alertVariants({ variant: kind }), className)}
      {...props}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        {title && <p className="font-medium">{title}</p>}
        {children && <div>{children}</div>}
      </div>
    </div>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export { Alert, alertVariants };
