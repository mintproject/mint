import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WizardRail } from '../WizardRail';
import type { StepStateMap } from '../deriveStepStates';

const states: StepStateMap = {
  framing: { status: 'done', locked: false, summary: 'Flood extent · Texas Gulf' },
  models: { status: 'upcoming', locked: false, summary: 'None' },
  datasets: { status: 'locked', locked: true, summary: 'Add a model first' },
  parameters: { status: 'locked', locked: true, summary: 'Add a model first' },
  review: { status: 'locked', locked: true, summary: 'Add a model first' },
  runs: { status: 'locked', locked: true, summary: 'Start a run in Review & run' },
};

describe('WizardRail', () => {
  it('renders each step name and its one-line summary', () => {
    render(<WizardRail states={states} currentStep="models" onSelect={vi.fn()} />);
    expect(screen.getByText('Framing')).toBeInTheDocument();
    expect(screen.getByText('Flood extent · Texas Gulf')).toBeInTheDocument();
    expect(screen.getByText('Inputs')).toBeInTheDocument();
  });

  it('reads the new step order', () => {
    render(<WizardRail states={states} currentStep="models" onSelect={vi.fn()} />);
    const labels = screen
      .getAllByTestId(/^rail-step-/)
      .map((row) => row.querySelector('.font-medium')?.textContent);
    expect(labels).toEqual([
      'Framing',
      'Models & links',
      'Inputs',
      'Settings',
      'Review & run',
      'Monitor & results',
    ]);
  });

  it('groups the steps under three phase headings', () => {
    render(<WizardRail states={states} currentStep="models" onSelect={vi.fn()} />);
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Problem formulation',
      'Build the run',
      'Monitor results',
    ]);
    const build = screen.getByRole('group', { name: 'Build the run' });
    expect(within(build).getAllByTestId(/^rail-step-/)).toHaveLength(4);
    expect(within(build).getByText('Models & links')).toBeInTheDocument();
  });

  it('says why a locked step is locked', () => {
    render(<WizardRail states={states} currentStep="models" onSelect={vi.fn()} />);
    expect(screen.getByTestId('rail-step-runs')).toHaveTextContent('Start a run in Review & run');
  });

  it('marks the current step with aria-current', () => {
    render(<WizardRail states={states} currentStep="models" onSelect={vi.fn()} />);
    expect(screen.getByTestId('rail-step-models')).toHaveAttribute('aria-current', 'step');
  });

  it('calls onSelect for an unlocked step', async () => {
    const onSelect = vi.fn();
    render(<WizardRail states={states} currentStep="models" onSelect={onSelect} />);
    await userEvent.click(screen.getByTestId('rail-step-framing'));
    expect(onSelect).toHaveBeenCalledWith('framing');
  });

  it('does not call onSelect for a locked step and disables it', async () => {
    const onSelect = vi.fn();
    render(<WizardRail states={states} currentStep="models" onSelect={onSelect} />);
    const locked = screen.getByTestId('rail-step-datasets');
    expect(locked).toBeDisabled();
    await userEvent.click(locked);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
