/**
 * FromSelect — the From menu of one input or setting on the Run map.
 *
 * A native `<select>`: it works with the keyboard and screen readers, and the `nodrag nopan
 * nowheel` classes keep the canvas from taking its clicks, drags and wheel. It lives here and not
 * in a page because the map's cards render it.
 */
import { OTHER_OUTPUTS_GROUP, type FromOption } from '@/lib/run-map';
import { cn } from '@/lib/utils';

export interface FromSelectProps {
  options: FromOption[];
  /** The `value` of the option shown as chosen. */
  value: string;
  /** "Where <input> of <model> comes from". */
  label: string;
  disabled?: boolean;
  onChoose: (option: FromOption) => void;
  className?: string;
  'data-testid'?: string;
}

export function FromSelect({
  options,
  value,
  label,
  disabled,
  onChoose,
  className,
  'data-testid': testId,
}: FromSelectProps) {
  const ungrouped = options.filter((option) => option.group !== OTHER_OUTPUTS_GROUP);
  const others = options.filter((option) => option.group === OTHER_OUTPUTS_GROUP);
  // The prompt and the outputs that fit come first, then the group of the rest, then a dataset or
  // the default.
  const lastFit = ungrouped.reduce(
    (last, option, index) => (option.kind === 'output' || option.kind === 'unset' ? index : last),
    -1,
  );
  const render = (option: FromOption) => (
    <option key={option.value} value={option.value}>
      {option.label}
    </option>
  );
  return (
    <select
      aria-label={label}
      className={cn(
        'nodrag nopan nowheel h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs',
        'disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      value={value}
      disabled={disabled}
      data-testid={testId}
      onChange={(event) => {
        const chosen = options.find((option) => option.value === event.target.value);
        if (chosen) onChoose(chosen);
      }}
    >
      {ungrouped.slice(0, lastFit + 1).map(render)}
      {others.length > 0 && <optgroup label={OTHER_OUTPUTS_GROUP}>{others.map(render)}</optgroup>}
      {ungrouped.slice(lastFit + 1).map(render)}
    </select>
  );
}
