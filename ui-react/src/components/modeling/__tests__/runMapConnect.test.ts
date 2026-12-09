import { describe, expect, it } from 'vitest';
import type { NodeChange } from '@xyflow/react';

import { applyCardMoves } from '../runMapConnect';

describe('applyCardMoves', () => {
  it('keeps where a card was slid, over earlier moves', () => {
    const moved = { n1: { x: 0, y: 0 } };
    const changes: NodeChange[] = [
      { type: 'position', id: 'n1', position: { x: 40, y: 10 }, dragging: true },
      { type: 'position', id: 'n2', position: { x: 5, y: 6 }, dragging: false },
    ];
    expect(applyCardMoves(moved, changes)).toEqual({ n1: { x: 40, y: 10 }, n2: { x: 5, y: 6 } });
  });

  it('returns the same moves for a change that is not a position', () => {
    const moved = { n1: { x: 1, y: 2 } };
    const changes: NodeChange[] = [
      { type: 'dimensions', id: 'n1', dimensions: { width: 10, height: 10 } },
      { type: 'position', id: 'n1', dragging: false },
    ];
    expect(applyCardMoves(moved, changes)).toBe(moved);
  });
});
