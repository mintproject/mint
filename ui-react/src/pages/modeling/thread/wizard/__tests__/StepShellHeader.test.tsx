import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { useState } from 'react';

import { StepShell } from '../StepShell';
import { StepHeaderSlot } from '../stepHeaderSlot';

function WithSlot() {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setSlot} data-testid="header-row" />
      <StepHeaderSlot.Provider value={slot}>
        <StepShell title="Build the run" description="Add the models to the run.">
          <p>content</p>
        </StepShell>
      </StepHeaderSlot.Provider>
    </>
  );
}

describe('StepShell header', () => {
  it('draws the title and description above the content when there is no header row', () => {
    render(
      <StepShell title="Build the run" description="Add the models to the run.">
        <p>content</p>
      </StepShell>,
    );
    const shell = screen.getByTestId('step-shell');
    expect(within(shell).getByRole('heading', { name: 'Build the run' })).toBeInTheDocument();
    expect(shell).toHaveTextContent('Add the models to the run.');
  });

  it("draws them in the page's header row when the page gives one", () => {
    render(<WithSlot />);
    const row = screen.getByTestId('header-row');
    expect(within(row).getByRole('heading', { name: 'Build the run' })).toBeInTheDocument();
    expect(row).toHaveTextContent('Add the models to the run.');
    expect(screen.getByTestId('step-shell')).not.toHaveTextContent('Build the run');
    expect(screen.getByTestId('step-shell')).toHaveTextContent('content');
  });
});
