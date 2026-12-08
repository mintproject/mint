import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RunPrerequisitesNotice } from '../RunPrerequisitesNotice';
import { resetRunPrerequisitesCache, RUN_PREREQUISITES_REUSE_MS } from '@/lib/run-prerequisites';
import { setMintConfig } from '@/test/utils/mint-config';

const auth = { isAuthenticated: true, accessToken: 'tok' as string | null };

vi.mock('@/lib/auth/useAuth', () => ({
  useAuth: () => auth,
}));

const rejected = {
  system: 'ls6',
  system_label: 'Lonestar6',
  allocation: 'PT2050-DataX',
  ready: false,
  checks: [
    { id: 'system_access', status: 'rejected' },
    { id: 'scratch_folder', status: 'not_checked' },
  ],
};

const ready = {
  ...rejected,
  ready: true,
  checks: [
    { id: 'system_access', status: 'ok' },
    { id: 'scratch_folder', status: 'ok' },
  ],
};

const noHistory = {
  ...rejected,
  checks: [
    { id: 'system_access', status: 'ok' },
    { id: 'scratch_folder', status: 'missing' },
  ],
};

const cannotTell = {
  ...rejected,
  checks: [
    { id: 'system_access', status: 'unknown' },
    { id: 'scratch_folder', status: 'ok' },
  ],
};

const respond = (body: unknown) => new Response(JSON.stringify(body));

const focusWindow = () =>
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });

describe('RunPrerequisitesNotice', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    resetRunPrerequisitesCache();
    setMintConfig({ ENSEMBLE_MANAGER_API: 'https://em.example.org/v1' });
    vi.stubGlobal('fetch', fetchMock);
    auth.isAuthenticated = true;
    auth.accessToken = 'tok';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    fetchMock.mockReset();
    setMintConfig();
  });

  it('warns what is missing and names the system', async () => {
    fetchMock.mockResolvedValue(respond(rejected));
    render(<RunPrerequisitesNotice enabled needsRunFolder />);
    expect(
      await screen.findByText('Tapis could not sign in to Lonestar6 as you'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('run-prerequisites')).toHaveTextContent('PT2050-DataX');
  });

  it('shows nothing when everything is in place', async () => {
    fetchMock.mockResolvedValue(respond(ready));
    render(<RunPrerequisitesNotice enabled needsRunFolder />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('run-prerequisites')).not.toBeInTheDocument();
  });

  it('asks nothing when there is nothing to run or nobody is signed in', () => {
    render(<RunPrerequisitesNotice enabled={false} needsRunFolder />);
    auth.isAuthenticated = false;
    auth.accessToken = null;
    render(<RunPrerequisitesNotice enabled needsRunFolder />);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks again on request, and clears once access is given', async () => {
    fetchMock.mockResolvedValueOnce(respond(rejected)).mockResolvedValueOnce(respond(ready));
    render(<RunPrerequisitesNotice enabled needsRunFolder />);
    await userEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByTestId('run-prerequisites')).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('checks again on focus while something is missing, at most once a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fetchMock.mockImplementation(async () => respond(rejected));
    render(<RunPrerequisitesNotice enabled needsRunFolder />);
    await screen.findByTestId('run-prerequisites');
    focusWindow();
    // Within the reuse window the shared answer serves: no second Tapis login.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    vi.setSystemTime(Date.now() + RUN_PREREQUISITES_REUSE_MS + 1);
    focusWindow();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('does not re-check on focus when there is nothing to show', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // An access check that could not tell, and a run with no flow but no job history.
    fetchMock.mockImplementationOnce(async () => respond(cannotTell));
    const { unmount } = render(<RunPrerequisitesNotice enabled needsRunFolder />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    unmount();
    resetRunPrerequisitesCache();
    fetchMock.mockImplementationOnce(async () => respond(noHistory));
    render(<RunPrerequisitesNotice enabled needsRunFolder={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    vi.setSystemTime(Date.now() + RUN_PREREQUISITES_REUSE_MS + 1);
    focusWindow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('run-prerequisites')).not.toBeInTheDocument();
  });
});
