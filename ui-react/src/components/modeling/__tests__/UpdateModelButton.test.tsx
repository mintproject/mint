import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { UpdateModelButton, UpdatesBanner } from '../UpdateModelButton';

describe('UpdateModelButton', () => {
  it('shows nothing without a target', () => {
    render(<UpdateModelButton name="Flow v1" target={null} onClick={() => {}} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('names the target in its title and reports the click', async () => {
    const onClick = vi.fn();
    render(
      <UpdateModelButton
        name="Flow v1"
        target={{ id: 'x/new', label: 'Flow v2' }}
        onClick={onClick}
      />,
    );
    const button = screen.getByRole('button', { name: 'Update Flow v1 to Flow v2' });
    expect(button).toHaveAttribute('title', 'Update to Flow v2');
    await userEvent.click(button);
    expect(onClick).toHaveBeenCalled();
  });

  it('falls back to the id slug when the target has no label', () => {
    render(
      <UpdateModelButton
        name="Flow v1"
        target={{ id: 'a/b/new-flow', label: '' }}
        onClick={() => {}}
      />,
    );
    expect(screen.getByRole('button')).toHaveAttribute('title', 'Update to new-flow');
  });
});

describe('UpdatesBanner', () => {
  it('is hidden for none', () => {
    render(<UpdatesBanner count={0} onReview={() => {}} />);
    expect(screen.queryByTestId('updates-banner')).not.toBeInTheDocument();
  });

  it('counts the models and opens the review', async () => {
    const onReview = vi.fn();
    render(<UpdatesBanner count={3} onReview={onReview} />);
    expect(screen.getByTestId('updates-banner')).toHaveTextContent('3 models have newer versions');
    await userEvent.click(screen.getByRole('button', { name: 'Review updates' }));
    expect(onReview).toHaveBeenCalled();
  });

  it('says it in the singular for one', () => {
    render(<UpdatesBanner count={1} onReview={() => {}} />);
    expect(screen.getByTestId('updates-banner')).toHaveTextContent('1 model has a newer version');
  });
});
