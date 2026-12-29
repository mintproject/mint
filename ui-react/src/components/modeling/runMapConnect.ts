/**
 * What the Run map canvas does with a drag: one check (`connectionToLink`) for both
 * `isValidConnection` and `onConnect`, and the reason of a refused drop. Kept out of `RunMap.tsx`
 * so that file exports only components.
 */
import type { Connection, Edge, FinalConnectionState, NodeChange } from '@xyflow/react';

import { connectionToLink, type RunMapView } from '@/lib/run-map';
import type { RunMapBuildControls } from './RunMap';

/** The text for a refused drop that has no more specific reason. */
export const GENERIC_REFUSAL = 'That output cannot feed this input';

/** The connection a drag from `from` onto `to` makes, whichever end it started from. */
export function asConnection(
  from: { nodeId: string; id?: string | null; type: string },
  to: { nodeId: string; id?: string | null },
): Connection {
  const fromSource = from.type === 'source';
  return fromSource
    ? {
        source: from.nodeId,
        sourceHandle: from.id ?? null,
        target: to.nodeId,
        targetHandle: to.id ?? null,
      }
    : {
        source: to.nodeId,
        sourceHandle: to.id ?? null,
        target: from.nodeId,
        targetHandle: from.id ?? null,
      };
}

/**
 * What the canvas does with a drag: one check (`connectionToLink`) for `isValidConnection` and
 * `onConnect`, and the reason of a refused drop, which only reaches `onConnectEnd`.
 */
export function connectionHandlers(view: RunMapView, build: RunMapBuildControls) {
  return {
    isValidConnection: (connection: Connection | Edge) =>
      !('refusal' in connectionToLink(connection, view)),
    onConnect: (connection: Connection) => {
      const result = connectionToLink(connection, view);
      if (!('refusal' in result)) build.onConnectLink(result);
    },
    onConnectEnd: (_event: unknown, state: FinalConnectionState) => {
      if (state.isValid !== false || !state.fromHandle || !state.toHandle) return;
      const result = connectionToLink(asConnection(state.fromHandle, state.toHandle), view);
      build.onRefuseLink('refusal' in result ? result.refusal : GENERIC_REFUSAL);
    },
  };
}

/** Where the person has slid cards to, by node id. Only for looking: never saved. */
export type MovedCards = Readonly<Record<string, { x: number; y: number }>>;

/** The positions a drag reports, laid over the ones already moved. */
export function applyCardMoves(moved: MovedCards, changes: readonly NodeChange[]): MovedCards {
  let next: Record<string, { x: number; y: number }> | null = null;
  for (const change of changes) {
    if (change.type !== 'position' || !change.position) continue;
    next ??= { ...moved };
    next[change.id] = { x: change.position.x, y: change.position.y };
  }
  return next ?? moved;
}
