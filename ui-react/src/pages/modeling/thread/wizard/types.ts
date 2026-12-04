/**
 * The wizard steps, in order. Ids are stable; labels are what the user reads. 'framing' holds
 * the outcome, 'runs' holds the runs and their results.
 */
export type WizardStepId = 'framing' | 'models' | 'datasets' | 'parameters' | 'review' | 'runs';

/** Per-step status. 'active' is layered on by the rail from currentStep, not by derivation. */
export type StepStatus = 'done' | 'upcoming' | 'locked';

export interface StepState {
  status: StepStatus;
  /** One-line summary of the choice made, shown under the step name in the rail. */
  summary: string;
  locked: boolean;
}

export interface WizardStep {
  id: WizardStepId;
  label: string;
}

export const WIZARD_STEPS: WizardStep[] = [
  { id: 'framing', label: 'Framing' },
  { id: 'models', label: 'Build the run' },
  { id: 'datasets', label: 'Inputs' },
  { id: 'parameters', label: 'Settings' },
  { id: 'review', label: 'Review & run' },
  { id: 'runs', label: 'Monitor & results' },
];
