import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchRunPrerequisites,
  resetRunPrerequisitesCache,
  runPrerequisiteProblem,
  setUpScratchFolder,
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
  scratch_setup: 'off',
  run_group: 'adapter-ops',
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

  it('reads scratch_setup, and treats an absent or unknown value as off', async () => {
    const { scratch_setup: _setup, ...old } = answer();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(old)));
    expect((await fetchRunPrerequisites('tok', { fresh: true }))?.scratch_setup).toBe('off');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...old, scratch_setup: 'maybe' })),
    );
    expect((await fetchRunPrerequisites('tok', { fresh: true }))?.scratch_setup).toBe('off');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...old, scratch_setup: 'available' })),
    );
    expect((await fetchRunPrerequisites('tok', { fresh: true }))?.scratch_setup).toBe('available');
  });

  it('reads run_group, and treats an absent field as empty', async () => {
    const { run_group: _group, ...old } = answer();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(old)));
    expect((await fetchRunPrerequisites('tok', { fresh: true }))?.run_group).toBe('');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(answer())));
    expect((await fetchRunPrerequisites('tok', { fresh: true }))?.run_group).toBe('adapter-ops');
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

  it('tells a user already on the allocation to have their keys set up, not to be added', () => {
    const problem = runPrerequisiteProblem(withChecks('rejected', 'not_checked'), false);
    const onAllocation = problem?.lines.find((line) => line.startsWith('If you are on '));
    expect(onAllocation).toBe(
      'If you are on PT2050-DataX, your Lonestar6 keys are probably not set up yet: ask dso@tacc.utexas.edu to set them up, then check again.',
    );
    expect(onAllocation).not.toContain('add you');
    // The wait after being added belongs to the not-on-allocation line only.
    expect(onAllocation).not.toContain('few hours');
    expect(problem?.lines.find((line) => line.startsWith('If you are not on '))).toContain(
      'few hours',
    );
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
    expect(problem?.lines.join(' ')).toContain(
      'Ask your project contact to check your Lonestar6 access and set up your keys',
    );
  });

  it('mentions a missing scratch folder only for a run with a flow', () => {
    const missing = withChecks('ok', 'missing');
    expect(runPrerequisiteProblem(missing, false)).toBeNull();
    const problem = runPrerequisiteProblem(missing, true);
    expect(problem?.title).toBe('We cannot find your Lonestar6 scratch folder yet');
    expect(problem?.lines.join(' ')).toContain('Run any job on Lonestar6 once');
  });

  it('offers setup for a missing folder only when the adapter can do it', () => {
    const available = answer({ ...withChecks('ok', 'missing'), scratch_setup: 'available' });
    const problem = runPrerequisiteProblem(available, true);
    expect(problem?.canSetUp).toBe(true);
    expect(problem?.title).toBe('We need to find your Lonestar6 scratch folder');
    expect(problem?.lines).toEqual([
      'Set it up once: DYNAMO submits a one-minute job named dynamo-scratch-setup as you and cancels it straight away.',
    ]);
    expect(runPrerequisiteProblem(available, false)).toBeNull();
    const off = runPrerequisiteProblem(withChecks('ok', 'missing'), true);
    expect(off?.canSetUp).toBeUndefined();
    expect(off?.title).toBe('We cannot find your Lonestar6 scratch folder yet');
  });

  it('never offers setup when the login is rejected', () => {
    const rejected = answer({
      ...withChecks('rejected', 'not_checked'),
      scratch_setup: 'available',
    });
    expect(runPrerequisiteProblem(rejected, true)?.canSetUp).toBeUndefined();
  });

  it('says nothing when the access check could not tell', () => {
    expect(runPrerequisiteProblem(withChecks('unknown', 'ok'), true)).toBeNull();
  });
});

describe('runPrerequisiteProblem: run group', () => {
  const withGroup = (status: string, overrides: Partial<RunPrerequisites> = {}) =>
    answer({
      checks: [
        { id: 'system_access', status: 'ok' },
        { id: 'scratch_folder', status: 'ok' },
        { id: 'run_group', status },
      ],
      ...overrides,
    });

  it('tells a non-member which group, whom to ask and whom to write to', () => {
    const problem = runPrerequisiteProblem(withGroup('not_member'), false);
    expect(problem?.title).toBe('You cannot run workflows yet');
    expect(problem?.lines).toEqual([
      'You are not in the run group adapter-ops. Ask a DYNAMO admin to add you.',
      'Or write to dso@tacc.utexas.edu.',
    ]);
  });

  it('is not gated on the run needing a scratch folder', () => {
    expect(runPrerequisiteProblem(withGroup('not_member'), false)).not.toBeNull();
    expect(runPrerequisiteProblem(withGroup('not_member'), true)).not.toBeNull();
  });

  it('falls back to "the run group" when no name is sent', () => {
    const problem = runPrerequisiteProblem(withGroup('not_member', { run_group: '' }), false);
    expect(problem?.lines[0]).toBe('You are not in the run group. Ask a DYNAMO admin to add you.');
  });

  it('covers both causes for any other refusal, and names the contact', () => {
    const problem = runPrerequisiteProblem(withGroup('no_access'), false);
    expect(problem?.title).toBe('You cannot run workflows yet');
    expect(problem?.lines).toEqual([
      'You are not in the run group adapter-ops, or your account cannot use Tapis Workflows.',
      'Ask a DYNAMO admin, or write to dso@tacc.utexas.edu.',
    ]);
  });

  it('says nothing for ok, unknown or a missing check', () => {
    expect(runPrerequisiteProblem(withGroup('ok'), true)).toBeNull();
    expect(runPrerequisiteProblem(withGroup('unknown'), true)).toBeNull();
    expect(runPrerequisiteProblem(answer(), true)).toBeNull();
  });
});

describe('setUpScratchFolder', () => {
  const fetchMock = vi.fn();
  const prerequisites = answer();

  beforeEach(() => {
    resetRunPrerequisitesCache();
    setMintConfig({ ENSEMBLE_MANAGER_API: 'https://em.example.org/v1' });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    setMintConfig();
  });

  const fail = (status: number, detail: Record<string, unknown> = {}) =>
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ detail }), { status }));

  it('posts to the Ensemble Manager forward with the token', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ outcome: 'ok' })));
    expect(await setUpScratchFolder('tok', prerequisites)).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://em.example.org/v1/adapter/run-prerequisites/scratch-folder',
      expect.objectContaining({ method: 'POST', headers: { Authorization: 'Bearer tok' } }),
    );
  });

  it('drops the shared answer on success so the next check is fresh', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/scratch-folder') ? new Response('{}') : new Response(JSON.stringify(answer())),
    );
    await fetchRunPrerequisites('tok');
    await fetchRunPrerequisites('tok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await setUpScratchFolder('tok', prerequisites);
    await fetchRunPrerequisites('tok');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('explains a login the computing system refused', async () => {
    fail(403, { code: 'SYSTEM_ACCESS_REJECTED', reason: 'system_access_rejected' });
    const result = await setUpScratchFolder('tok', prerequisites);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message.title).toBe('Tapis could not sign in to Lonestar6 as you');
    expect(result.message.lines.join(' ')).toContain('Lonestar6 keys may not be set up yet');
    expect(result.message.lines.join(' ')).toContain('Ask dso@tacc.utexas.edu to set them up');
  });

  it.each([
    [503, { code: 'SCRATCH_SETUP_UNAVAILABLE' }],
    [404, { code: 'SCRATCH_SETUP_OFF' }],
    [404, { code: 'ADAPTER_ROUTE_NOT_FORWARDED' }],
  ])('says setup is unavailable for %s', async (status, detail) => {
    fail(status, detail);
    const result = await setUpScratchFolder('tok', prerequisites);
    expect(result).toEqual({
      ok: false,
      message: {
        title: 'Workspace setup is not available right now',
        lines: ['Run any job on Lonestar6 once, then check again.'],
      },
    });
  });

  it.each([
    [1, '1 minute'],
    [90, '2 minutes'],
    [600, '10 minutes'],
    [601, '11 minutes'],
  ])('rounds a wait of %s seconds up to %s', async (seconds, text) => {
    fail(429, { code: 'SCRATCH_SETUP_COOLING_DOWN', retry_after_seconds: seconds });
    const result = await setUpScratchFolder('tok', prerequisites);
    if (result.ok) throw new Error('expected a failure');
    expect(result.message.title).toBe('Workspace setup failed a moment ago');
    expect(result.message.lines).toEqual([`Try again in ${text}.`]);
  });

  it.each([
    ['a failed setup', () => fail(502, { code: 'SCRATCH_SETUP_FAILED', message: 'raw words' })],
    [
      'a gateway error with no JSON',
      () => fetchMock.mockResolvedValue(new Response('', { status: 504 })),
    ],
    ['a network error', () => fetchMock.mockRejectedValue(new TypeError('offline'))],
  ])('gives the generic failure for %s, never raw server text', async (_name, arrange) => {
    arrange();
    const result = await setUpScratchFolder('tok', prerequisites);
    if (result.ok) throw new Error('expected a failure');
    expect(result.message.title).toBe('We could not set up your Lonestar6 workspace');
    expect(result.message.lines).toEqual([
      'Try again in a few minutes. If it fails again, ask dso@tacc.utexas.edu.',
    ]);
  });

  it('never throws without a token or an Ensemble Manager', async () => {
    expect((await setUpScratchFolder(null)).ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
