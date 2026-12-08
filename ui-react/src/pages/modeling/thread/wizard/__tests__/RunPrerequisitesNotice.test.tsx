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

const setupAvailable = { ...noHistory, scratch_setup: 'available', contact: 'dso@tacc.utexas.edu' };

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

  describe('workspace setup', () => {
    const SETUP = 'Set up my Lonestar6 workspace';
    const isSetup = (url: unknown) => String(url).endsWith('/scratch-folder');

    it('offers the button only for a missing folder the adapter can set up', async () => {
      fetchMock.mockResolvedValue(respond(setupAvailable));
      render(<RunPrerequisitesNotice enabled needsRunFolder />);
      expect(await screen.findByRole('button', { name: SETUP })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
      expect(screen.getByText('We need to find your Lonestar6 scratch folder')).toBeInTheDocument();
    });

    it.each([
      ['rejected access', { ...rejected, scratch_setup: 'available' }, true],
      ['setup off', { ...noHistory, scratch_setup: 'off' }, true],
      ['no scratch_setup field', noHistory, true],
      ['a run with no flow', setupAvailable, false],
    ])('offers no button for %s', async (_name, body, needsRunFolder) => {
      fetchMock.mockResolvedValue(respond(body));
      render(<RunPrerequisitesNotice enabled needsRunFolder={needsRunFolder} />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(screen.queryByRole('button', { name: SETUP })).not.toBeInTheDocument();
    });

    it('keeps the run any job copy when setup is off', async () => {
      fetchMock.mockResolvedValue(respond({ ...noHistory, scratch_setup: 'off' }));
      render(<RunPrerequisitesNotice enabled needsRunFolder />);
      expect(await screen.findByTestId('run-prerequisites')).toHaveTextContent(
        'Run any job on Lonestar6 once, then check again.',
      );
    });

    it('sets up, checks afresh and clears the notice', async () => {
      fetchMock.mockImplementation(async (url: unknown) =>
        isSetup(url)
          ? respond({ outcome: 'ok' })
          : respond(fetchMock.mock.calls.length > 2 ? ready : setupAvailable),
      );
      render(<RunPrerequisitesNotice enabled needsRunFolder />);
      await userEvent.click(await screen.findByRole('button', { name: SETUP }));
      await waitFor(() =>
        expect(screen.queryByTestId('run-prerequisites')).not.toBeInTheDocument(),
      );
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls).toEqual([
        'https://em.example.org/v1/adapter/run-prerequisites',
        'https://em.example.org/v1/adapter/run-prerequisites/scratch-folder',
        'https://em.example.org/v1/adapter/run-prerequisites',
      ]);
    });

    it('shows Setting up and disables both buttons while it runs, and submits once', async () => {
      let finish: (response: Response) => void = () => {};
      fetchMock.mockImplementation((url: unknown) =>
        isSetup(url)
          ? new Promise<Response>((resolve) => {
              finish = resolve;
            })
          : Promise.resolve(respond(setupAvailable)),
      );
      render(<RunPrerequisitesNotice enabled needsRunFolder />);
      const button = await screen.findByRole('button', { name: SETUP });
      await userEvent.dblClick(button);
      expect(await screen.findByRole('button', { name: 'Setting up…' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();
      expect(fetchMock.mock.calls.filter((call) => isSetup(call[0]))).toHaveLength(1);
      await act(async () => finish(new Response('{}', { status: 502 })));
    });

    it('shows why a setup failed inside the notice, and clears it when the user checks again', async () => {
      fetchMock.mockImplementation(async (url: unknown) =>
        isSetup(url)
          ? new Response(
              JSON.stringify({
                detail: { code: 'SCRATCH_SETUP_COOLING_DOWN', retry_after_seconds: 120 },
              }),
              { status: 429 },
            )
          : respond(setupAvailable),
      );
      render(<RunPrerequisitesNotice enabled needsRunFolder />);
      await userEvent.click(await screen.findByRole('button', { name: SETUP }));
      const error = await screen.findByTestId('run-prerequisites-setup-error');
      expect(error).toHaveTextContent('Workspace setup failed a moment ago');
      expect(error).toHaveTextContent('Try again in 2 minutes.');
      expect(screen.getByTestId('run-prerequisites')).toBeInTheDocument();
      // Switching tabs and back re-checks quietly and keeps the message.
      focusWindow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(screen.getByTestId('run-prerequisites-setup-error')).toBeInTheDocument();
      // The user's own check starts over.
      await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() =>
        expect(screen.queryByTestId('run-prerequisites-setup-error')).not.toBeInTheDocument(),
      );
    });

    it('does not update after unmount', async () => {
      let finish: (response: Response) => void = () => {};
      fetchMock.mockImplementation((url: unknown) =>
        isSetup(url)
          ? new Promise<Response>((resolve) => {
              finish = resolve;
            })
          : Promise.resolve(respond(setupAvailable)),
      );
      const { unmount } = render(<RunPrerequisitesNotice enabled needsRunFolder />);
      await userEvent.click(await screen.findByRole('button', { name: SETUP }));
      unmount();
      await act(async () => finish(new Response('{}')));
      expect(fetchMock.mock.calls.filter((call) => !isSetup(call[0]))).toHaveLength(1);
    });
  });
});
