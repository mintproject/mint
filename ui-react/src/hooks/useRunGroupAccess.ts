import { useCallback, useEffect, useRef, useState } from 'react';

import { listCatalogSysadmins } from '@/lib/ckan-admin';
import {
  asRunGroupError,
  fetchRunGroup,
  type RunGroupError,
  type RunGroupState,
} from '@/lib/run-group';

/** CKAN sysadmins, the people who may be made run admins. A guard rail only. */
export type SysadminCandidates =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; usernames: string[] };

export interface RunGroupAccess {
  /** The group, the caller's role and members; null until the first answer. */
  state: RunGroupState | null;
  loading: boolean;
  candidates: SysadminCandidates;
  /** Why the last read failed. `kind: 'unavailable'` means the routes are not deployed. */
  error: RunGroupError | null;
  reload: () => void;
  /** A change is in flight. */
  busy: boolean;
  /** Why the last change failed; cleared by the next one. */
  actionError: RunGroupError | null;
  /** The last change worked (cleared by the next one). */
  actionDone: string | null;
  /**
   * Run a change as the person, then read the group again (also after a failure,
   * since a failed promotion can still have changed membership).
   */
  perform: (change: () => Promise<void>, doneMessage: string) => Promise<boolean>;
}

/**
 * State for the Run access section: the group and its members, and the changes
 * made to it. Only the newest read may set state.
 */
export function useRunGroupAccess(): RunGroupAccess {
  const [state, setState] = useState<RunGroupState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<RunGroupError | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<RunGroupError | null>(null);
  const [actionDone, setActionDone] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<SysadminCandidates>({ status: 'loading' });
  const latest = useRef(0);

  const load = useCallback((): Promise<void> => {
    const mine = ++latest.current;
    setLoading(true);
    return fetchRunGroup()
      .then((found) => {
        if (mine !== latest.current) return;
        setState(found);
        setError(null);
      })
      .catch((err) => {
        if (mine !== latest.current) return;
        setError(asRunGroupError(err));
      })
      .finally(() => {
        if (mine === latest.current) setLoading(false);
      });
  }, []);

  useEffect(() => {
    void load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  // Read the sysadmins once the person turns out to be a run admin. Any failure, or an
  // answer without sysadmin flags, leaves the list unavailable.
  const isAdmin = state?.role === 'owner' || state?.role === 'admin';
  useEffect(() => {
    if (!isAdmin) return;
    let live = true;
    listCatalogSysadmins()
      .then((usernames) => {
        if (live)
          setCandidates(usernames ? { status: 'ready', usernames } : { status: 'unavailable' });
      })
      .catch(() => live && setCandidates({ status: 'unavailable' }));
    return () => {
      live = false;
    };
  }, [isAdmin]);

  const reload = useCallback(() => void load(), [load]);

  const perform = useCallback(
    async (change: () => Promise<void>, doneMessage: string): Promise<boolean> => {
      setBusy(true);
      setActionError(null);
      setActionDone(null);
      let ok = false;
      try {
        await change();
        ok = true;
        setActionDone(doneMessage);
      } catch (err) {
        setActionError(asRunGroupError(err));
      }
      await load();
      setBusy(false);
      return ok;
    },
    [load],
  );

  return { state, loading, candidates, error, reload, busy, actionError, actionDone, perform };
}
