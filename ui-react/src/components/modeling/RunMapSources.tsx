/**
 * RunMapSources — one input or setting of the chosen model in the Run map's side panel: what it
 * takes, where its data comes from now and why, and every source it can take, each with what it
 * is. The card shows only the row's name and state; this is where a source is chosen.
 *
 * It draws and reports; the section that hosts the map owns every save.
 */
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import {
  OTHER_OUTPUTS_GROUP,
  fromOptions,
  inputHandleId,
  settingHandleId,
  type FromOption,
  type FromTarget,
  type RunMapNodeView,
} from '@/lib/run-map';
import { cn } from '@/lib/utils';

import { nameList, otherMemberNames } from '@/lib/shared-inputs';

import {
  NEED_KIND_STYLE,
  NEED_KIND_WORD,
  needState,
  sharedGroupOf,
  type NeedContext,
} from './runMapNeeds';

export interface RunMapSourceProps {
  node: RunMapNodeView;
  target: FromTarget;
  label: string;
  /** What the input takes, or what the setting does, in the author's words. */
  description?: string;
  optional: boolean;
  map: NeedContext;
  locked: boolean;
  expanded: boolean;
  onToggle: () => void;
  onChoose: (option: FromOption) => void;
}

const optionTitle = (option: FromOption) => option.outputLabel ?? option.label;

function OptionLine({
  option,
  name,
  checked,
  current,
  disabled,
  onPick,
}: {
  option: FromOption;
  name: string;
  checked: boolean;
  current: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <li>
      <label
        className={cn(
          'flex cursor-pointer gap-2 rounded px-2 py-1.5 hover:bg-muted',
          checked && 'bg-muted',
        )}
      >
        <input
          type="radio"
          name={name}
          className="mt-0.5 shrink-0"
          checked={checked}
          disabled={disabled}
          onChange={onPick}
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1">
            <span className="font-medium text-foreground">{optionTitle(option)}</span>
            {option.recommended && <StatusBadge tone="success">Recommended</StatusBadge>}
            {current && <StatusBadge tone="linked">Linked now</StatusBadge>}
          </span>
          {option.sourceName && (
            <span className="block text-xs text-muted-foreground">from {option.sourceName}</span>
          )}
          {option.kind === 'output' && (
            <span
              className={cn(
                'block text-xs',
                option.description ? 'text-foreground' : 'italic text-muted-foreground',
              )}
            >
              {option.description ??
                'No description yet. Ask the flow author what this output holds.'}
            </span>
          )}
        </span>
      </label>
    </li>
  );
}

export function RunMapSource(props: RunMapSourceProps) {
  const { node, target, label, map, locked, expanded } = props;
  const state = needState(node, target, map, props.optional);
  const style = NEED_KIND_STYLE[state.kind];
  const Icon = style.icon;
  const isSetting = 'setting' in target;
  const id = isSetting ? `setting-${target.setting}` : `in-${target.input}`;
  const options = fromOptions(map.view, node.id, target).filter((item) => item.kind !== 'unset');
  const shared = isSetting ? undefined : sharedGroupOf(map.view, node, target.input);
  const [picked, setPicked] = useState<string | null>(null);
  const [showOthers, setShowOthers] = useState(false);
  const choice = picked ?? state.value;
  // A setting takes any output (nothing to match it against), so none is set aside for it.
  const setAside = (item: FromOption) => !isSetting && item.group === OTHER_OUTPUTS_GROUP;
  const main = options.filter((item) => !setAside(item));
  const others = options.filter(setAside);
  const othersOpen =
    showOthers || others.some((item) => item.value === choice || item.value === state.value);
  const chosen = options.find((item) => item.value === choice);
  const canUse = Boolean(chosen) && choice !== state.value && !locked;
  const name = `run-map-source-${node.id}-${id}`;
  const line = (option: FromOption) => (
    <OptionLine
      key={option.value}
      option={option}
      name={name}
      checked={choice === option.value}
      current={state.value === option.value && option.kind === 'output'}
      disabled={locked}
      onPick={() => setPicked(option.value)}
    />
  );
  return (
    <li
      className="rounded border border-border"
      data-testid={`run-map-source-${node.id}-${id}`}
      data-kind={state.kind}
      data-port-row={isSetting ? settingHandleId(target.setting) : inputHandleId(target.input)}
    >
      <Button
        type="button"
        variant="ghost"
        className="h-auto w-full justify-start gap-2 whitespace-normal px-2 py-1.5 text-left"
        aria-expanded={expanded}
        onClick={props.onToggle}
        data-testid={`run-map-source-toggle-${node.id}-${id}`}
      >
        {expanded ? (
          <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-foreground">
            {label}
            {isSetting && <span className="font-normal text-muted-foreground"> · setting</span>}
          </span>
          {!expanded && (
            <span className="block truncate text-xs font-normal text-muted-foreground">
              {state.text}
            </span>
          )}
        </span>
        <span className={cn('flex shrink-0 items-center gap-1 text-xs', style.text)}>
          <Icon className={cn('h-3.5 w-3.5', style.icon_)} aria-hidden="true" />
          {NEED_KIND_WORD[state.kind]}
        </span>
      </Button>
      {expanded && (
        <div className="space-y-2 border-t border-border px-2 pb-2 pt-2 text-sm">
          <p className={props.description ? 'text-foreground' : 'italic text-muted-foreground'}>
            {props.description ? (
              <>
                <span className="font-medium">
                  {isSetting ? 'What it does: ' : 'This input takes: '}
                </span>
                {props.description}
              </>
            ) : (
              'No description yet.'
            )}
          </p>
          {shared && (
            <p
              className="rounded border border-info/40 bg-info/10 px-2 py-1.5 text-xs text-foreground"
              data-testid={`run-map-source-shared-${node.id}-${id}`}
            >
              {nameList(otherMemberNames(shared, node.modelId))} take the same input. When it comes
              from a dataset, they read one dataset, picked once on Inputs.
            </p>
          )}
          <div
            className={cn(
              'rounded px-2 py-1.5 text-xs',
              state.kind === 'needs' || state.kind === 'choose' || state.kind === 'check'
                ? 'bg-warning/10'
                : 'bg-muted',
            )}
            data-testid={`run-map-source-state-${node.id}-${id}`}
          >
            <p className={cn('font-medium', style.text)}>{state.text}</p>
            {state.why && <p className="mt-0.5 text-foreground">{state.why}</p>}
            {state.action && (
              <Button
                type="button"
                variant="link"
                className="h-auto p-0 text-xs"
                disabled={locked}
                aria-label={state.action.aria}
                onClick={state.action.run}
              >
                {state.action.label}
              </Button>
            )}
          </div>
          {node.isFlow ? (
            <fieldset>
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Sources
              </legend>
              <ul className="space-y-0.5">{main.map(line)}</ul>
              {others.length > 0 &&
                (othersOpen ? (
                  <>
                    <p className="mt-2 px-2 text-xs text-muted-foreground">
                      {OTHER_OUTPUTS_GROUP}: these do not make what this input takes
                    </p>
                    <ul className="space-y-0.5">{others.map(line)}</ul>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto px-2 py-1 text-xs"
                    onClick={() => setShowOthers(true)}
                  >
                    Show {others.length} other {others.length === 1 ? 'output' : 'outputs'}
                  </Button>
                ))}
              <div className="mt-2 flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={!canUse}
                  onClick={() => {
                    if (!chosen) return;
                    props.onChoose(chosen);
                    setPicked(null);
                  }}
                  data-testid={`run-map-source-use-${node.id}-${id}`}
                >
                  {chosen && choice !== state.value
                    ? `Use ${optionTitle(chosen)}`
                    : 'Choose a source above'}
                </Button>
              </div>
            </fieldset>
          ) : (
            <p className="text-xs text-muted-foreground">
              A plain model reads a dataset: pick it on Inputs.
            </p>
          )}
        </div>
      )}
    </li>
  );
}
