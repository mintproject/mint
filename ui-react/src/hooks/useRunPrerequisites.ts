import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/useAuth';
import {
  fetchRunPrerequisites,
  runPrerequisiteProblem,
  type RunPrerequisiteProblem,
} from '@/lib/run-prerequisites';

export interface RunPrerequisitesState {
  /** What to tell the user, or null when nothing needs saying or the check failed. */
  problem: RunPrerequisiteProblem | null;
  checking: boolean;
  /** Ask the adapter again now, such as after the user was given access. */
  recheck: () => void;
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

  const recheck = useCallback(
    () => setRequest((r) => ({ attempt: r.attempt + 1, fresh: true })),
    [],
  );
  const prerequisites = token !== null && answer?.token === token ? answer.value : null;
  const problem = runPrerequisiteProblem(prerequisites, needsRunFolder);
  const showing = problem !== null;

  useEffect(() => {
    if (!token || !showing) return;
    const onFocus = () => setRequest((r) => ({ attempt: r.attempt + 1, fresh: false }));
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [token, showing]);

  return { problem, checking, recheck };
}
