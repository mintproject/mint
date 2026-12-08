import { describe, expect, it } from 'vitest';
import type { Thread } from '@/graphql/generated/modeling';
import { threadAccess } from '@/lib/modeling/thread-access';

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'th-1',
    task_id: 't-1',
    start_date: '2020-01-01',
    end_date: '2021-01-01',
    owner_username: 'olive',
    events: [],
    permissions: [],
    task: {
      id: 't-1',
      problem_statement_id: 'ps-1',
      owner_username: 'olive',
      permissions: [],
      problem_statement: {
        id: 'ps-1',
        owner_username: 'olive',
        permissions: [{ user_id: 'alice', read: true, write: true }],
      },
    },
    ...overrides,
  };
}

describe('threadAccess', () => {
  it('gives a problem-statement editor edit rights on a thread they neither own nor created', () => {
    const access = threadAccess(makeThread(), 'alice');
    expect(access).toEqual({ read: true, write: true, delete: false });
  });

  it('gives a problem-statement viewer read only', () => {
    const thread = makeThread();
    thread.task!.problem_statement!.permissions = [{ user_id: 'alice', read: true, write: false }];
    expect(threadAccess(thread, 'alice')).toEqual({ read: true, write: false, delete: false });
  });

  it('gives a stranger nothing, and the creator nothing without a grant', () => {
    const thread = makeThread({ owner_username: 'mallory' });
    expect(threadAccess(thread, 'mallory')).toEqual({ read: false, write: false, delete: false });
  });

  it('survives a thread loaded without its ancestors', () => {
    const thread = makeThread({ task: undefined });
    expect(threadAccess(thread, 'alice').write).toBe(false);
  });
});
