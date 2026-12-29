import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { Alert } from '../alert';
import { Checkbox } from '../checkbox';
import { StatusBadge } from '../status-badge';
import { Tooltip } from '../tooltip';

describe('Alert', () => {
  it('announces errors and warnings, and states the rest politely', () => {
    const { rerender } = render(<Alert variant="error" title="Save failed" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Save failed');
    rerender(<Alert variant="success">Saved</Alert>);
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('uses the token colours for its meaning', () => {
    render(<Alert variant="warning">Careful</Alert>);
    expect(screen.getByRole('alert').className).toContain('text-warning-foreground');
  });
});

describe('StatusBadge', () => {
  it('always carries words, with the icon hidden from screen readers', () => {
    const { container } = render(<StatusBadge tone="linked">Linked</StatusBadge>);
    expect(screen.getByText('Linked')).toBeInTheDocument();
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('draws only a suggestion dashed', () => {
    const { rerender } = render(<StatusBadge tone="suggested">Suggested</StatusBadge>);
    expect(screen.getByText('Suggested').className).toContain('border-dashed');
    rerender(<StatusBadge tone="linked">Linked</StatusBadge>);
    expect(screen.getByText('Linked').className).not.toContain('border-dashed');
  });
});

describe('Checkbox', () => {
  it('is labelled, described, and toggles from its label', async () => {
    render(<Checkbox label="Send data to the language model" description="Used by Draft." />);
    const box = screen.getByRole('checkbox', { name: 'Send data to the language model' });
    expect(box).toHaveAccessibleDescription('Used by Draft.');
    await userEvent.click(screen.getByText('Send data to the language model'));
    expect(box).toBeChecked();
  });
});

describe('Tooltip', () => {
  it('shows its content on keyboard focus', async () => {
    render(
      <Tooltip content="Runs on a GPU">
        <button type="button">Transcribe</button>
      </Tooltip>,
    );
    await userEvent.tab();
    expect(await screen.findAllByText('Runs on a GPU')).not.toHaveLength(0);
  });
});
