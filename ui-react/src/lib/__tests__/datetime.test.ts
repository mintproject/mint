import { describe, expect, it } from 'vitest';

import { formatDateTime, serverTimeMs } from '@/lib/datetime';
import { graphOutputText } from '@/lib/thread-graph';

describe('server times', () => {
  it('reads a time with no zone as UTC (Hasura and Tapis Workflows send them so)', () => {
    const utc = Date.UTC(2026, 11, 4, 13, 12, 21, 334);
    expect(serverTimeMs('2026-12-04T13:12:21.334')).toBe(utc);
    expect(serverTimeMs('2026-12-04 13:12:21.334')).toBe(utc);
    expect(serverTimeMs('2026-12-04T13:12:21.334Z')).toBe(utc);
    expect(serverTimeMs('2026-12-04T07:12:21.334-06:00')).toBe(utc);
  });

  it('shows a time in the user’s zone, named, and a fallback when there is none', () => {
    const shown = formatDateTime('2026-12-04T13:12:21');
    expect(shown).toBe(
      new Date(Date.UTC(2026, 11, 4, 13, 12, 21)).toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }),
    );
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime(undefined, 'Not recorded')).toBe('Not recorded');
    expect(formatDateTime('not a time')).toBe('not a time');
  });
});

describe('graph output text', () => {
  it('names an output not made yet by its position, never "[object Object]"', () => {
    const pending = { node: 't', step: 1, value: null, output: 1, location: null, output_id: 'x' };
    expect(graphOutputText(pending)).toBe('Output 2: not produced yet');
    expect(graphOutputText({ location: null })).toBe('Output: not produced yet');
    expect(graphOutputText({ output: 0, value: 'final' })).toBe('Output 1: final');
    expect(graphOutputText({ label: 'Transcripts', location: 'tapis://ls6/t' })).toBe(
      'Transcripts: tapis://ls6/t',
    );
  });
});
