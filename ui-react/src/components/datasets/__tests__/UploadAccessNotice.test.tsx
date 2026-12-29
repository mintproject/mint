import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { setMintConfig } from '@/test/utils/mint-config';

import { UploadAccessNotice, accessRequestHref } from '../UploadAccessNotice';

describe('UploadAccessNotice', () => {
  it('says who to ask and for what, with the username and a mailto link', () => {
    setMintConfig({});
    render(<UploadAccessNotice username="jdoe" checking={false} onCheckAgain={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('You cannot upload to the catalog yet');
    expect(screen.getByText(/Ask dso@tacc\.utexas\.edu to add you as an editor/)).toBeVisible();
    expect(screen.getByText('Your username is jdoe.')).toBeVisible();
    const link = screen.getByRole('link', { name: 'Email dso@tacc.utexas.edu' });
    const url = new URL(link.getAttribute('href')!);
    expect(url.protocol).toBe('mailto:');
    expect(url.pathname).toBe('dso@tacc.utexas.edu');
    expect(url.searchParams.get('subject')).toBe('DYNAMO catalog access');
    expect(url.searchParams.get('body')).toBe(
      "Please add me as an editor of my project's organisation in the DYNAMO data catalog. My username is jdoe.",
    );
  });

  it('uses the configured contact and omits the username when unknown', () => {
    setMintConfig({ SUPPORT_CONTACT: 'help@example.org' });
    render(<UploadAccessNotice username={null} checking={false} onCheckAgain={vi.fn()} />);
    expect(screen.getByRole('link', { name: 'Email help@example.org' })).toBeVisible();
    expect(screen.queryByText(/Your username/)).not.toBeInTheDocument();
    expect(accessRequestHref('help@example.org')).not.toContain('username');
  });

  it('checks again on request, and is disabled while checking', async () => {
    setMintConfig({});
    const onCheckAgain = vi.fn();
    const { rerender } = render(
      <UploadAccessNotice username="jdoe" checking={false} onCheckAgain={onCheckAgain} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
    rerender(<UploadAccessNotice username="jdoe" checking onCheckAgain={onCheckAgain} />);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
  });
});
