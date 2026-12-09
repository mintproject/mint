import type { Thread } from '@/graphql/generated/modeling';
import type { StepState, WizardStepId } from './types';

export interface DeriveOpts {
  /** All required inputs assigned across all selected models. */
  datasetsComplete?: boolean;
  /** Parameter values valid for every model (defaults give a valid baseline). */
  parametersComplete?: boolean;
  /**
   * Required flow settings the prepared run found empty, as "Flow: setting". While there are
   * any, Settings is not done and its summary names the first.
   */
  missingSettings?: string[];
  /** Every model's runs have been submitted and have finished. */
  runsComplete?: boolean;
  /** >=1 model has a successful run to show; this alone unlocks Results. */
  resultsAvailable?: boolean;
  /** A run has been sent for at least one model, or for the Run map. */
  runStarted?: boolean;
  /** Links in the thread's saved graph; absent when no graph is saved. */
  graphLinks?: number;
  /** Models whose runs have all finished, out of the thread's models. */
  finishedModels?: { finished: number; total: number };
}

export type StepStateMap = Record<WizardStepId, StepState>;

export function deriveStepStates(thread: Thread, opts: DeriveOpts = {}): StepStateMap {
  const goalSet = !!thread.name?.trim();
  const modelCount = thread.thread_models?.length ?? 0;
  const modelsSet = modelCount >= 1;
  const datasetsSet = !!opts.datasetsComplete;
  const missingSettings = opts.missingSettings ?? [];
  const parametersSet = !!opts.parametersComplete && missingSettings.length === 0;
  const parametersSummary =
    missingSettings.length > 0
      ? `Needs a value: ${missingSettings[0]}${
          missingSettings.length > 1 ? ` +${missingSettings.length - 1} more` : ''
        }`
      : parametersSet
        ? 'Configured'
        : 'Pending';
  const runsSet = !!opts.runsComplete;
  const resultsAvailable = !!opts.resultsAvailable || runsSet;
  const { finished = 0, total = 0 } = opts.finishedModels ?? {};
  // Complete only when every model is done; a partial thread says how far it is.
  const runsSummary = runsSet
    ? 'Complete'
    : finished > 0 && total > 1
      ? `${finished} of ${total} complete`
      : 'Pending';

  const region = thread.region_id?.trim() || 'any region';
  // The stored outcome id is a standard variable URI (#106); the label is what a reader
  // recognises, so the summary prefers it.
  const outcome =
    thread.response_variable?.label?.trim() || thread.response_variable_id?.trim() || null;
  const framingSummary = goalSet
    ? [thread.name!.trim(), region, outcome].filter(Boolean).join(' · ')
    : 'Not set';

  // locked beats done beats upcoming; a locked step's summary says what unlocks it.
  const state = (done: boolean, lockReason: string | null, summary: string): StepState => ({
    status: lockReason ? 'locked' : done ? 'done' : 'upcoming',
    locked: Boolean(lockReason),
    summary: lockReason ?? summary,
  });

  const modelsText = `${modelCount} model${modelCount === 1 ? '' : 's'}`;
  const links = opts.graphLinks;
  const modelsSummary =
    links === undefined ? modelsText : `${modelsText}, ${links} link${links === 1 ? '' : 's'}`;

  const needsGoal = goalSet ? null : 'Set a goal in Framing first';
  const needsModel = modelsSet ? null : 'Add a model first';
  const monitorSummary = runsSet
    ? 'Complete'
    : resultsAvailable
      ? `Results ready · ${runsSummary}`
      : runsSummary;

  return {
    framing: state(goalSet, null, framingSummary),
    models: state(modelsSet, needsGoal, modelsSet ? modelsSummary : 'None'),
    datasets: state(
      datasetsSet,
      needsGoal ?? needsModel,
      datasetsSet ? 'All inputs have data' : 'Pending',
    ),
    parameters: state(
      parametersSet,
      needsGoal ?? needsModel ?? (datasetsSet ? null : 'Give every input data first'),
      parametersSummary,
    ),
    // Review & run checks the earlier steps itself, so only a sub-task with no model locks it.
    review: state(
      !!opts.runStarted,
      needsGoal ?? needsModel,
      opts.runStarted ? 'Run started' : 'Check and start',
    ),
    runs: state(
      runsSet,
      opts.runStarted || runsSet || resultsAvailable ? null : 'Start a run in Review & run',
      monitorSummary,
    ),
  };
}
