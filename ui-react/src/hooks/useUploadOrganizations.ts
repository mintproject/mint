import { useCallback, useEffect, useRef, useState } from 'react';

import { UploadError, listUploadOrganizations, type UploadOrganization } from '@/lib/ckan-upload';

/** Shortest wait between two re-checks triggered by the window regaining focus. */
export const FOCUS_RECHECK_MS = 15_000;

export interface UploadOrganizations {
  /** The organisations the user may create datasets in; null until the first answer. */
  orgs: UploadOrganization[] | null;
  /** Why the list could not be read; null when it could, or has not been asked for yet. */
  error: string | null;
  /** A request is in flight. */
  checking: boolean;
  /** Ask the catalog again now. */
  recheck: () => void;
}

/**
 * The catalog organisations the signed-in user may upload into.
 *
 * Fetched once when `enabled`. While the list is empty, the window regaining
 * focus asks again (at most every {@link FOCUS_RECHECK_MS}), so an admin adding the
 * user in another tab is picked up without a reload. `recheck` always asks at once.
 */
export function useUploadOrganizations(enabled = true): UploadOrganizations {
  const [orgs, setOrgs] = useState<UploadOrganization[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // Only the newest request may set state; an unmount also retires every request.
  const latest = useRef(0);
  const lastAsked = useRef(0);

  const recheck = useCallback(() => {
    const mine = ++latest.current;
    lastAsked.current = Date.now();
    setChecking(true);
    listUploadOrganizations()
      .then((list) => {
        if (mine !== latest.current) return;
        setOrgs(list);
        setError(null);
      })
      .catch((err) => {
        if (mine !== latest.current) return;
        setError(err instanceof UploadError ? err.message : String(err));
      })
      .finally(() => {
        if (mine === latest.current) setChecking(false);
      });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    recheck();
    return () => {
      latest.current += 1;
      setChecking(false);
    };
  }, [enabled, recheck]);

  const empty = orgs !== null && orgs.length === 0;
  useEffect(() => {
    if (!enabled || !empty) return;
    function onFocus() {
      if (Date.now() - lastAsked.current >= FOCUS_RECHECK_MS) recheck();
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [enabled, empty, recheck]);

  return { orgs, error, checking, recheck };
}

/**
 * The choice to show in an organisation picker: what the user picked, else the
 * only organisation there is. A choice the user made is never replaced.
 */
export function resolveOrganization(chosen: string, orgs: UploadOrganization[] | null): string {
  if (chosen) return chosen;
  return orgs?.length === 1 ? orgs[0]!.id : '';
}
