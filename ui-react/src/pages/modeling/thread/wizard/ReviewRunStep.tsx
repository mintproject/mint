/**
 * Review & run — the one place a run starts.
 *
 * Opening the step only reads what is saved: what runs, the data each input takes, the settings
 * that differ from their defaults, and anything still missing. Each section links back to the
 * step that changes it. With a saved Run map, "Prepare run" then "Start run" run the graph
 * (`GraphRunControls`). Without one, each model is sent on its own with the controls the caller
 * passes in (`perModelControls`).
 */
import { useState, type ReactNode } from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/status-badge';
import type { ThreadExecutionData } from '@/graphql/generated/execution';
import { useFlowSettings } from '@/hooks/useFlowSettings';
import { emptyUnlinkedSettings } from '@/lib/empty-settings';
import type { ThreadGraph, UnifiedRunSnapshot } from '@/lib/ensemble-manager';
import type { MissingRunSetting } from '@/lib/flow-errors';
import { settingTitle } from '@/lib/flow-settings';
import { effectiveNodes, runMapModelFromThreadModel, threadGraphDiff } from '@/lib/run-map';
import { userParameters } from '@/lib/secret-parameters';
import type { LinkedInputs } from '@/lib/thread-graph';
import { slugFromUri } from '@/lib/uri';
import { assignmentsFromBindings } from './DatasetsStep';
import { GraphRunControls } from './GraphRunControls';
import { RunPrerequisitesNotice } from './RunPrerequisitesNotice';
import { StepShell } from './StepShell';
import type { WizardStepId } from './types';

/** A required input of a model that will run, with neither a link nor a dataset. */
export interface ReviewGap {
  modelId: string;
  inputId: string;
}

/**
 * The models that run: the saved graph's nodes, or every model when there is no graph. The Run
 * map reads the same selector (`effectiveNodes`), so the two never disagree.
 */
export function runningModelIds(
  graph: ThreadGraph | null,
  threadData: ThreadExecutionData,
): string[] {
  const all = Object.keys(threadData.models);
  const models = all.map((id) => ({ id, isFlow: Boolean(threadData.models[id]?.isFlow) }));
  return effectiveNodes(graph, models)
    .map((node) => node.model_id)
    .filter((id) => all.includes(id));
}

/** What is still missing before the run can be prepared. */
export function reviewGaps(
  modelIds: string[],
  threadData: ThreadExecutionData,
  linked: LinkedInputs,
): ReviewGap[] {
  return modelIds.flatMap((modelId) => {
    const model = threadData.models[modelId];
    const bindings = threadData.model_ensembles[modelId]?.bindings ?? {};
    return (model?.input_files ?? [])
      .filter(
        (input) =>
          !input.isOptional &&
          linked[modelId]?.[input.id] === undefined &&
          (bindings[input.id] ?? []).length === 0,
      )
      .map((input) => ({ modelId, inputId: input.id }));
  });
}

function EditLink({
  step,
  onEdit,
  label,
  testId,
}: {
  step: WizardStepId;
  onEdit: (step: WizardStepId) => void;
  label: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      className="text-sm font-medium text-foreground underline hover:no-underline"
      onClick={() => onEdit(step)}
      data-testid={testId ?? `review-edit-${step}`}
    >
      {label}
    </button>
  );
}

function Section({
  title,
  edit,
  children,
  testId,
}: {
  title: string;
  edit?: ReactNode;
  children: ReactNode;
  testId: string;
}) {
  return (
    <section className="rounded-md border bg-background p-3" data-testid={testId}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {edit}
      </div>
      {children}
    </section>
  );
}

export function ReviewRunStep({
  threadId,
  threadData,
  graph,
  graphLoaded,
  linked,
  api,
  canRun,
  hasGraphRun,
  activeGraphRunId,
  onEdit,
  onGraphRunStarted,
  onFollowRun,
  onBack,
  perModelControls,
  missingSettings = [],
  onMissingSettingsChange,
}: {
  threadId: string;
  threadData: ThreadExecutionData;
  /** The saved Run map, or null when the sub-task has none. */
  graph: ThreadGraph | null;
  /** The graph read has answered. */
  graphLoaded: boolean;
  linked: LinkedInputs;
  /** The Ensemble Manager base URL, or empty when none is configured. */
  api: string;
  canRun: boolean;
  hasGraphRun: boolean;
  /** A run of this Run map that has not finished, if one is known. */
  activeGraphRunId?: string;
  onEdit: (step: WizardStepId) => void;
  onGraphRunStarted: (run: UnifiedRunSnapshot) => void;
  /** Open Monitor & results on a run already in progress. */
  onFollowRun: (runId: string) => void;
  onBack?: () => void;
  /** The per-model send controls, for a sub-task without a Run map. */
  perModelControls: ReactNode;
  /** Required settings the prepared run found empty, as "Flow: setting" (kept by the caller). */
  missingSettings?: string[];
  /** Told when that list changes, so the Settings step can show it too. */
  onMissingSettingsChange?: (missing: MissingRunSetting[]) => void;
}) {
  // Whether the run has been prepared: until then a flow's required settings are unchecked.
  const [prepared, setPrepared] = useState(false);
  const models = threadData.models;
  const hasGraph = Boolean(graph && graph.nodes.length > 0);
  const running = runningModelIds(graph, threadData);
  const offMap = hasGraph ? Object.keys(models).filter((id) => !running.includes(id)) : [];
  // Why each model off the graph is off it (§2a): a reason the graph cannot take it, or not yet.
  const offReasons = new Map<string, string>(
    hasGraph
      ? threadGraphDiff(
          graph,
          Object.values(models).map(runMapModelFromThreadModel),
        ).ineligible.map(({ model, reason }) => [model.id, reason])
      : [],
  );
  const missingFromThread = hasGraph
    ? (graph?.nodes ?? []).filter((node) => !models[node.model_id])
    : [];
  const gaps = reviewGaps(running, threadData, linked);
  const assignments = assignmentsFromBindings(threadData.model_ensembles, threadData.data);
  const names = Object.fromEntries(Object.entries(models).map(([id, m]) => [id, m.name ?? id]));
  // A flow's linkable settings left empty: the flow then uses whatever its piece has built in.
  const runningFlows = running.filter((id) => models[id]?.isFlow);
  const flowSettings = useFlowSettings(runningFlows);
  const emptySettings = emptyUnlinkedSettings({
    modelIds: runningFlows,
    names,
    settingsByModel: flowSettings,
    bindings: Object.fromEntries(
      runningFlows.map((id) => [id, threadData.model_ensembles[id]?.bindings ?? {}]),
    ),
    graph,
  }).filter(
    // A required one is already listed as needing a value.
    (item) => !missingSettings.includes(`${item.flowName}: ${settingTitle(item.setting)}`),
  );

  const missingNames = missingFromThread.map((node) => slugFromUri(node.model_id) || node.model_id);
  const missingText = missingNames.join(', ');

  const blockedReason = activeGraphRunId
    ? 'A run is still in progress. Wait for it to finish, or cancel it in Monitor & results.'
    : missingFromThread.length > 0
      ? `${missingText} ${missingFromThread.length === 1 ? 'is' : 'are'} on the Run map but no longer on this sub-task. Remove ${missingFromThread.length === 1 ? 'it' : 'them'} in Build the run first.`
      : gaps.length > 0
        ? `${gaps.length} input${gaps.length === 1 ? ' needs' : 's need'} a dataset first.`
        : null;

  if (running.length === 0) {
    return (
      <StepShell
        title="Review & run"
        description="Check what will run, then start it."
        onBack={onBack}
      >
        {missingFromThread.length > 0 ? (
          <Alert variant="warning" data-testid="review-missing-models">
            {missingText} {missingFromThread.length === 1 ? 'is' : 'are'} on the Run map but no
            longer on this sub-task.{' '}
            <EditLink
              step="models"
              onEdit={onEdit}
              label="Fix in Build the run"
              testId="review-fix-missing"
            />
          </Alert>
        ) : (
          <Alert variant="info">Add a model in Build the run first.</Alert>
        )}
      </StepShell>
    );
  }

  return (
    <StepShell
      title="Review & run"
      description="Check what will run, on what data, and with which settings. The run starts only from this page."
      canContinue={false}
      onBack={onBack}
    >
      <div className="space-y-3">
        <RunPrerequisitesNotice
          enabled={running.length > 0}
          needsRunFolder={running.some((id) => models[id]?.isFlow)}
        />
        <Section
          title="What runs"
          testId="review-what-runs"
          edit={<EditLink step="models" onEdit={onEdit} label="Edit the run" />}
        >
          <ul className="space-y-1 text-sm">
            {running.map((id) => (
              <li key={id} className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">{names[id]}</span>
                {models[id]?.isFlow && <StatusBadge tone="neutral">flow</StatusBadge>}
              </li>
            ))}
          </ul>
          {hasGraph && graph && graph.links.length > 0 && (
            <p className="mt-1 text-sm text-muted-foreground">
              {graph.links.length} link{graph.links.length === 1 ? '' : 's'} pass outputs between
              them.
            </p>
          )}
          {offMap.length > 0 && (
            <div className="mt-2 text-sm" data-testid="review-not-in-run">
              <p className="text-muted-foreground">Not in this run:</p>
              <ul className="list-disc pl-5 text-muted-foreground">
                {offMap.map((id) => (
                  <li key={id}>
                    {names[id]}: {offReasons.get(id) ?? 'Not in the run graph yet'}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {missingFromThread.length > 0 && (
            <Alert variant="warning" className="mt-2" data-testid="review-missing-models">
              {missingText} {missingFromThread.length === 1 ? 'is' : 'are'} on the Run map but no
              longer on this sub-task.{' '}
              <EditLink
                step="models"
                onEdit={onEdit}
                label="Fix in Build the run"
                testId="review-fix-missing"
              />
            </Alert>
          )}
        </Section>

        <Section
          title="Data"
          testId="review-data"
          edit={<EditLink step="datasets" onEdit={onEdit} label="Edit inputs" />}
        >
          <ul className="space-y-2 text-sm">
            {running.map((id) => (
              <li key={id}>
                <p className="font-medium text-foreground">{names[id]}</p>
                <ul className="mt-0.5 space-y-0.5 pl-4">
                  {(models[id]?.input_files ?? []).map((input) => {
                    const source = linked[id]?.[input.id];
                    const assignment = assignments[id]?.[input.id];
                    const gap = gaps.some((g) => g.modelId === id && g.inputId === input.id);
                    return (
                      <li key={input.id} className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground">{input.name}:</span>
                        {source ? (
                          <StatusBadge tone="linked">
                            Comes from {names[source.modelId] ?? source.modelId}
                          </StatusBadge>
                        ) : assignment ? (
                          <span className="text-foreground">{assignment.datasetName}</span>
                        ) : gap ? (
                          <StatusBadge tone="warning">no dataset yet</StatusBadge>
                        ) : (
                          <span className="text-muted-foreground">none (optional)</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        </Section>

        <Section
          title="Settings"
          testId="review-settings"
          edit={<EditLink step="parameters" onEdit={onEdit} label="Edit settings" />}
        >
          {(() => {
            const changed = running.flatMap((id) => {
              const model = models[id];
              const bindings = threadData.model_ensembles[id]?.bindings ?? {};
              return userParameters(model ?? { input_parameters: [] })
                .map((param) => ({ param, values: bindings[param.id] ?? [] }))
                .filter(
                  ({ param, values }) =>
                    values.length > 0 &&
                    !(values.length === 1 && values[0] === (param.default ?? '')),
                )
                .map(({ param, values }) => ({ id, param, values }));
            });
            const flowRuns = running.some((id) => models[id]?.isFlow);
            return (
              <div className="space-y-2">
                {missingSettings.length > 0 && (
                  <ul className="space-y-0.5 text-sm" data-testid="review-missing-settings">
                    {missingSettings.map((label) => (
                      <li key={label} className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground">{label}</span>
                        <StatusBadge tone="warning">needs a value</StatusBadge>
                      </li>
                    ))}
                  </ul>
                )}
                {changed.length > 0 && (
                  <ul className="space-y-0.5 text-sm">
                    {changed.map(({ id, param, values }) => (
                      <li key={`${id}-${param.id}`}>
                        <span className="text-muted-foreground">{names[id]} · </span>
                        <span className="text-foreground">
                          {param.name} = {values.join(', ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {emptySettings.length > 0 && (
                  <Alert
                    variant="info"
                    title="Left to the flow"
                    data-testid="review-empty-settings"
                  >
                    <p>
                      These settings have no value and no link from another flow, so each flow uses
                      its own built-in default, which may not suit your data. Link one from another
                      flow&apos;s output on the Run map, or give it a value in Settings.
                    </p>
                    <ul className="mt-1 list-disc pl-5">
                      {emptySettings.map((item) => (
                        <li key={`${item.modelId}:${item.setting}`}>{item.label}</li>
                      ))}
                    </ul>
                  </Alert>
                )}
                {changed.length === 0 && missingSettings.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    {flowRuns && !prepared
                      ? 'No setting differs from its default. Required flow settings are checked when you prepare the run.'
                      : 'Every setting is at its default.'}
                  </p>
                )}
              </div>
            );
          })()}
        </Section>

        {gaps.length > 0 && (
          <Alert variant="warning" title="Still missing" data-testid="review-gaps">
            {gaps.length} required input{gaps.length === 1 ? ' has' : 's have'} no link and no
            dataset. <EditLink step="datasets" onEdit={onEdit} label="Add datasets" />
          </Alert>
        )}

        <Section title="Start" testId="review-start">
          {hasGraph && activeGraphRunId && (
            <Alert
              variant="info"
              title="A run is in progress"
              className="mb-3"
              data-testid="review-run-in-progress"
            >
              <p>Run {activeGraphRunId} has not finished yet.</p>
              <Button
                size="sm"
                className="mt-2"
                onClick={() => onFollowRun(activeGraphRunId)}
                data-testid="review-open-monitor"
              >
                Watch it in Monitor &amp; results
              </Button>
            </Alert>
          )}
          {!graphLoaded ? (
            <p className="text-sm text-muted-foreground">Reading the Run map…</p>
          ) : hasGraph && graph && api ? (
            <GraphRunControls
              threadId={threadId}
              api={api}
              graph={graph}
              names={names}
              canRun={canRun}
              hasGraphRun={hasGraphRun}
              blockedReason={blockedReason}
              onRunStarted={onGraphRunStarted}
              onFollowRun={onFollowRun}
              onEditSettings={() => onEdit('parameters')}
              onMissingSettingsChange={onMissingSettingsChange}
              onPreparedChange={setPrepared}
            />
          ) : (
            perModelControls
          )}
        </Section>
      </div>
    </StepShell>
  );
}
