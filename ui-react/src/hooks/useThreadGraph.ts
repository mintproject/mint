import { useCallback, useEffect, useState } from 'react';

import { getEnsembleManagerApiUrl } from '@/lib/config';
import { getThreadGraph, type ThreadGraph } from '@/lib/ensemble-manager';

/**
 * The thread's model graph snapshot, or null when it has none.
 *
 * Nothing is requested without a configured Ensemble Manager. A failed read
 * stays null: the graph view is an extra, and the wizard step works without it.
 */
export function useThreadGraph(threadId: string | undefined): {
  graph: ThreadGraph | null;
  /** The current read has answered (a failed read counts, as an empty one). */
  loaded: boolean;
  refetch: () => void;
} {
  const [state, setState] = useState<{ key: string; graph: ThreadGraph | null } | null>(null);
  const [revision, setRevision] = useState(0);
  const api = getEnsembleManagerApiUrl();
  const key = api && threadId ? `${api}\n${threadId}\n${revision}` : null;

  useEffect(() => {
    if (!key || !threadId) return;
    let cancelled = false;
    getThreadGraph(api, threadId)
      .then((response) => {
        if (!cancelled) setState({ key, graph: response.graph ?? null });
      })
      .catch(() => {
        if (!cancelled) setState({ key, graph: null });
      });
    return () => {
      cancelled = true;
    };
  }, [api, key, threadId]);

  const refetch = useCallback(() => setRevision((value) => value + 1), []);
  const loaded = key !== null && state?.key === key;
  return { graph: loaded ? state.graph : null, loaded, refetch };
}
