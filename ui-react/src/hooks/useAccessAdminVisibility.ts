import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/useAuth';
import { listAdministeredOrganizations } from '@/lib/ckan-admin';
import { fetchRunGroup, RunGroupError } from '@/lib/run-group';

/** How long a "yes" is believed before the checks run again. */
export const ACCESS_ADMIN_YES_TTL_MS = 5 * 60_000;

/** token -> when its "yes" expires. A "no" or an error is never stored here. */
const yesUntil = new Map<string, number>();

/** Forget every cached answer (tests, and a sign-out). */
export function resetAccessAdminVisibilityCache(): void {
  yesUntil.clear();
}

type Check = 'yes' | 'no' | 'error';

/** Whether the person manages any catalog organisation (an admin or a sysadmin). */
async function managesCatalog(): Promise<Check> {
  try {
    return (await listAdministeredOrganizations()).length > 0 ? 'yes' : 'no';
  } catch {
    return 'error';
  }
}

/** Whether the person is the run group's owner or an admin. */
async function managesRuns(): Promise<Check> {
  try {
    const { role } = await fetchRunGroup();
    return role === 'owner' || role === 'admin' ? 'yes' : 'no';
  } catch (err) {
    // Routes not deployed yet: there is nothing to manage, and nothing to retry.
    return err instanceof RunGroupError && err.kind === 'unavailable' ? 'no' : 'error';
  }
}

/**
 * Whether the Access page has anything for the signed-in person: they manage a
 * catalog organisation, or they are a run admin. The checks run in the background
 * and never block rendering; the answer is `false` until one says yes.
 *
 * A "yes" is kept for `ACCESS_ADMIN_YES_TTL_MS` per token and dropped on sign-out.
 * A failed check is never taken for "no": it runs again when the window regains focus.
 * This only decides whether to show a link. CKAN and Tapis decide what is allowed.
 */
export function useAccessAdminVisibility(): boolean {
  const { isAuthenticated, accessToken } = useAuth();
  const token = isAuthenticated && accessToken ? accessToken : null;
  const [answer, setAnswer] = useState<{ token: string; visible: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  const [errored, setErrored] = useState(false);

  useEffect(() => {
    if (!token) yesUntil.clear();
  }, [token]);

  useEffect(() => {
    if (!token) return;
    const until = yesUntil.get(token);
    if (until !== undefined && until > Date.now()) {
      setAnswer({ token, visible: true });
      setErrored(false);
      return;
    }
    yesUntil.delete(token);
    let live = true;
    void Promise.all([managesCatalog(), managesRuns()]).then((checks) => {
      if (!live) return;
      const yes = checks.includes('yes');
      if (yes) yesUntil.set(token, Date.now() + ACCESS_ADMIN_YES_TTL_MS);
      setAnswer({ token, visible: yes });
      setErrored(!yes && checks.includes('error'));
    });
    return () => {
      live = false;
    };
  }, [token, retry]);

  useEffect(() => {
    if (!token || !errored) return;
    const onFocus = () => setRetry((n) => n + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [token, errored]);

  return token !== null && answer?.token === token && answer.visible;
}
