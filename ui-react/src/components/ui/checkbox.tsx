import * as React from 'react';

import { cn } from '@/lib/utils';

export interface CheckboxProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /** The visible label. Required: a checkbox without one cannot be understood or clicked easily. */
  label: React.ReactNode;
  /** A second line under the label. */
  description?: React.ReactNode;
}

/** A labelled checkbox on the native input, so keyboard, forms and screen readers work as usual. */
const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ label, description, className, id, ...props }, ref) => {
    const generated = React.useId();
    const inputId = id ?? generated;
    const descriptionId = description ? `${inputId}-description` : undefined;
    return (
      <div className={cn('flex items-start gap-2', className)}>
        <input
          ref={ref}
          id={inputId}
          type="checkbox"
          aria-describedby={descriptionId}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-input accent-primary disabled:cursor-not-allowed disabled:opacity-50"
          {...props}
        />
        <div className="text-sm">
          <label htmlFor={inputId} className="cursor-pointer font-medium text-foreground">
            {label}
          </label>
          {description && (
            <p id={descriptionId} className="text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      </div>
    );
  },
);
Checkbox.displayName = 'Checkbox';

export { Checkbox };
