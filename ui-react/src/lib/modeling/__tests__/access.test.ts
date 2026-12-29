import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { modelingAccess, type AccessLevel } from '@/lib/modeling/access';

interface CaseLevel {
  owner?: string | null;
  grants?: AccessLevel['grants'];
}

interface Case {
  name: string;
  actor: string | null;
  problem_statement: CaseLevel;
  task?: CaseLevel;
  thread?: CaseLevel;
  expect: unknown;
}

// ui-react/src/lib/modeling/__tests__ -> repository root is five levels up.
const CASES_PATH = path.resolve(
  __dirname,
  '../../../../../graphql_engine/tests/fixtures/modeling_access_cases.json',
);
const { cases } = JSON.parse(fs.readFileSync(CASES_PATH, 'utf8')) as { cases: Case[] };

const toLevel = (l?: CaseLevel): AccessLevel | undefined =>
  l ? { owner: l.owner ?? null, grants: l.grants ?? [] } : undefined;

describe('modelingAccess against the shared case table', () => {
  it('loads the case table', () => {
    expect(cases.length).toBeGreaterThanOrEqual(13);
  });

  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const result = modelingAccess(
      {
        problem_statement: toLevel(c.problem_statement) ?? {},
        task: toLevel(c.task),
        thread: toLevel(c.thread),
      },
      c.actor,
    );
    expect(result).toEqual(c.expect);
  });

  it('gives a signed-out visitor nothing', () => {
    const result = modelingAccess(
      { problem_statement: { owner: 'olive', grants: [{ user_id: '*', read: true }] } },
      null,
    );
    expect(result.problem_statement.read).toBe(false);
    expect(result.thread.read).toBe(false);
  });
});
