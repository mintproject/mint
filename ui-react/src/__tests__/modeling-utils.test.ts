/**
 * Tests for modeling utility functions in graphql/generated/modeling.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  getLatestEvent,
  getLatestEventOfType,
  generateModelingId,
  type ProblemStatementProvenance,
} from '@/graphql/generated/modeling';

// ─── getLatestEvent ───────────────────────────────────────────────────────────

describe('getLatestEvent', () => {
  it('returns null for empty array', () => {
    expect(getLatestEvent([])).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(getLatestEvent(undefined)).toBeNull();
  });

  it('returns the event with the latest timestamp', () => {
    const events: ProblemStatementProvenance[] = [
      { event: 'CREATE', userid: 'alice', timestamp: '2024-01-01T00:00:00Z', notes: null },
      { event: 'UPDATE', userid: 'bob', timestamp: '2024-06-01T00:00:00Z', notes: null },
      { event: 'UPDATE', userid: 'carol', timestamp: '2024-03-01T00:00:00Z', notes: null },
    ];
    const result = getLatestEvent(events);
    expect(result?.userid).toBe('bob');
    expect(result?.event).toBe('UPDATE');
  });

  it('returns the single event when array has one item', () => {
    const events: ProblemStatementProvenance[] = [
      { event: 'CREATE', userid: 'alice', timestamp: '2024-01-01T00:00:00Z', notes: null },
    ];
    expect(getLatestEvent(events)?.userid).toBe('alice');
  });
});

// ─── getLatestEventOfType ─────────────────────────────────────────────────────

describe('getLatestEventOfType', () => {
  const events: ProblemStatementProvenance[] = [
    { event: 'CREATE', userid: 'alice', timestamp: '2024-01-01T00:00:00Z', notes: null },
    { event: 'UPDATE', userid: 'bob', timestamp: '2024-06-01T00:00:00Z', notes: 'note1' },
    { event: 'UPDATE', userid: 'carol', timestamp: '2024-03-01T00:00:00Z', notes: null },
  ];

  it('filters to the latest matching event', () => {
    const result = getLatestEventOfType(['UPDATE'], events);
    expect(result?.userid).toBe('bob');
  });

  it('returns null when no events match the type', () => {
    const result = getLatestEventOfType(['ADD_TASK'], events);
    expect(result).toBeNull();
  });

  it('handles CREATE type correctly', () => {
    const result = getLatestEventOfType(['CREATE'], events);
    expect(result?.userid).toBe('alice');
  });

  it('handles multiple types', () => {
    const result = getLatestEventOfType(['CREATE', 'UPDATE'], events);
    expect(result?.userid).toBe('bob');
  });
});

// ─── generateModelingId ───────────────────────────────────────────────────────

describe('generateModelingId', () => {
  // IDs are stored verbatim as the table primary key and embedded in URLs.
  // The DB convention (and existing rows) use a bare short token like
  // 'uPOdCNpNNscghQbJda73' — NOT a 'mint://problem_statement/...' URI, which
  // both breaks the by_pk lookup and collapses the '//' in the route URL.
  it('generates a bare short id with no URI prefix or path separators', () => {
    const id = generateModelingId('problem_statement');
    expect(id).not.toContain('mint://');
    expect(id).not.toContain('/');
    expect(id).not.toContain(':');
    expect(id).toMatch(/^[a-z0-9]+$/i);
    expect(id.length).toBeGreaterThan(8);
  });

  it('generates different IDs on each call', () => {
    const id1 = generateModelingId('task');
    const id2 = generateModelingId('task');
    expect(id1).not.toBe(id2);
  });

  it('generates a bare id for every supported type', () => {
    for (const type of ['problem_statement', 'task', 'thread'] as const) {
      expect(generateModelingId(type)).toMatch(/^[a-z0-9]+$/i);
    }
  });
});
