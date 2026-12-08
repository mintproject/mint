import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchRunPrerequisites,
  resetRunPrerequisitesCache,
  runPrerequisiteProblem,
  RUN_PREREQUISITES_REUSE_MS,
  type RunPrerequisites,
} from '@/lib/run-prerequisites';
import { setMintConfig } from '@/test/utils/mint-config';

const answer = (overrides: Partial<RunPrerequisites> = {}): RunPrerequisites => ({
  system: 'ls6',
  system_label: 'Lonestar6',
  allocation: 'PT2050-DataX',
  contact: 'dso@tacc.utexas.edu',
  ready: false,
  checks: [
    { id: 'system_access', status: 'ok' },
    { id: 'scratch_folder', status: 'ok' },
  ],
  ...overrides,
});

const withChecks = (access: string, scratch: string) =>
  answer({
    checks: [
      { id: 'system_access', status: access },
      { id: 'scratch_folder', status: scratch },
    ],
  });

describe('fetchRunPrerequisites', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    resetRunPrerequisitesCache();
    setMintConfig({ ENSEMBLE_MANAGER_API: 'https://em.example.org/v1/' });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    fetchMock.mockReset();
    setMintConfig();
  });

  it('asks the adapter through the Ensemble Manager forward, with the token', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(answer({ ready: true }))));
    const result = await fetchRunPrerequisites('tok');
    expect(result?.ready).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://em.example.org/v1/adapter/run-prerequisites',
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    );
  });

  it('asks nothing without a token or an Ensemble Manager', async () => {
    expect(await fetchRunPrerequisites(null)).toBeNull();
    setMintConfig();
    expect(await fetchRunPrerequisites('tok')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is null for a refusal, a malformed answer or a network error', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    expect(await fetchRunPrerequisites('tok', { fresh: true })).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ready: 'yes' })));
    expect(await fetchRunPrerequisites('tok', { fresh: true })).toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await fetchRunPrerequisites('tok', { fresh: true })).toBeNull();
  });

  it('shares one answer for a while, unless asked afresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(answer())));
    await Promise.all([fetchRunPrerequisites('tok'), fetchRunPrerequisites('tok')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fetchRunPrerequisites('tok', { fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + RUN_PREREQUISITES_REUSE_MS + 1);
    await fetchRunPrerequisites('tok');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await fetchRunPrerequisites('other-token');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('falls back to the system id when no label is sent', async () => {
    const { system_label: _label, ...unlabelled } = answer();
    fetchMock.mockResolvedValue(new Response(JSON.stringify(unlabelled)));
    expect((await fetchRunPrerequisites('tok'))?.system_label).toBe('ls6');
  });
});

describe('runPrerequisiteProblem', () => {
  it('says nothing when the user is ready or the check failed', () => {
    expect(runPrerequisiteProblem(null, true)).toBeNull();
    expect(runPrerequisiteProblem(answer({ ready: true }), true)).toBeNull();
  });

  it('names the system and the allocation when the login is rejected', () => {
    const problem = runPrerequisiteProblem(withChecks('rejected', 'not_checked'), false);
    expect(problem?.title).toBe('Tapis could not sign in to Lonestar6 as you');
    expect(problem?.lines.join(' ')).toContain('PT2050-DataX');
    expect(problem?.lines.join(' ')).toContain('ask dso@tacc.utexas.edu to add you');
    expect(problem?.lines.join(' ')).toContain('check again');
  });

  it('still explains a rejected login when no allocation is known', () => {
    const problem = runPrerequisiteProblem(
      answer({
        allocation: '',
        contact: '',
        checks: [{ id: 'system_access', status: 'rejected' }],
      }),
      false,
    );
    expect(problem?.lines.join(' ')).toContain('Ask your project contact for access');
  });

  it('mentions a missing scratch folder only for a run with a flow', () => {
    const missing = withChecks('ok', 'missing');
    expect(runPrerequisiteProblem(missing, false)).toBeNull();
    const problem = runPrerequisiteProblem(missing, true);
    expect(problem?.title).toBe('We cannot find your Lonestar6 scratch folder yet');
    expect(problem?.lines.join(' ')).toContain('Run any job on Lonestar6 once');
  });

  it('says nothing when the access check could not tell', () => {
    expect(runPrerequisiteProblem(withChecks('unknown', 'ok'), true)).toBeNull();
  });
});
