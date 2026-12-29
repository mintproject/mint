import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/lib/auth/useAuth';
import {
  fetchRunPrerequisites,
  runPrerequisiteProblem,
  setUpScratchFolder,
  type RunPrerequisiteProblem,
} from '@/lib/run-prerequisites';

export interface RunPrerequisitesState {
  /** What to tell the user, or null when nothing needs saying or the check failed. */
  problem: RunPrerequisiteProblem | null;
  checking: boolean;
  /** Ask the adapter again now, such as after the user was given access. */
  recheck: () => void;
  /** Set up the user's scratch folder (see `setUpScratchFolder`), then check afresh. */
  setUp: () => void;
  settingUp: boolean;
  /** The name of the computing system, such as Lonestar6, for the setup button. */
  systemLabel: string;
  /**
   * Why the last setup failed, until the next attempt or the user checks again.
   * Shown only while setup is still on offer.
   */
  setUpError: RunPrerequisiteProblem | null;
}

/**
 * What the signed-in user still needs before their run can execute (see
 * `run-prerequisites`).
 *
 * Nothing is requested while `enabled` is false or nobody is signed in. While
 * there is something to tell the user, the check runs again when the window
 * regains focus, since access is usually granted in another tab; that re-check
 * reuses an answer less than `RUN_PREREQUISITES_REUSE_MS` old, so switching tabs
 * does not cost a Tapis login each time. `recheck` always asks afresh.
 *
 * `setUp` runs the adapter's scratch-folder setup (about 20 seconds); only one runs
 * at a time, and a successful one re-checks afresh so the notice clears.
 */
export function useRunPrerequisites(
  enabled: boolean,
  needsRunFolder: boolean,
): RunPrerequisitesState {
  const { isAuthenticated, accessToken } = useAuth();
  const token = enabled && isAuthenticated && accessToken ? accessToken : null;
  const [request, setRequest] = useState({ attempt: 0, fresh: false });
  // The last answer is kept while a check runs again, so the notice does not flicker
  // away; it is only ever shown for the token it was asked with.
  const [answer, setAnswer] = useState<{
    token: string;
    value: Awaited<ReturnType<typeof fetchRunPrerequisites>>;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [setUpError, setSetUpError] = useState<RunPrerequisiteProblem | null>(null);
  // A ref, not the state, so two clicks before a render still submit once.
  const settingUpRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setChecking(true);
    void fetchRunPrerequisites(token, { fresh: request.fresh }).then((value) => {
      if (cancelled) return;
      setAnswer({ token, value });
      setChecking(false);
    });
    return () => {
      cancelled = true;
      setChecking(false);
    };
  }, [token, request]);

  // The user's own check (and the one after a setup) starts over: a setup error
  // from before no longer applies. The focus re-check below keeps it.
  const recheck = useCallback(() => {
    setSetUpError(null);
    setRequest((r) => ({ attempt: r.attempt + 1, fresh: true }));
  }, []);
  const prerequisites = token !== null && answer?.token === token ? answer.value : null;
  const problem = runPrerequisiteProblem(prerequisites, needsRunFolder);
  const setUp = useCallback(() => {
    if (!token || settingUpRef.current) return;
    settingUpRef.current = true;
    setSettingUp(true);
    setSetUpError(null);
    void setUpScratchFolder(token, prerequisites).then((result) => {
      settingUpRef.current = false;
      if (!mounted.current) return;
      setSettingUp(false);
      if (result.ok) recheck();
      else setSetUpError(result.message);
    });
  }, [token, prerequisites, recheck]);
  const showing = problem !== null;

  useEffect(() => {
    if (!token || !showing) return;
    const onFocus = () => setRequest((r) => ({ attempt: r.attempt + 1, fresh: false }));
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [token, showing]);

  const systemLabel = prerequisites?.system_label || prerequisites?.system || '';
  return {
    problem,
    checking,
    recheck,
    setUp,
    settingUp,
    setUpError: problem?.canSetUp ? setUpError : null,
    systemLabel,
  };
}
