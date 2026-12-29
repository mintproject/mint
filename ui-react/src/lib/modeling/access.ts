/**
 * Who may read, write, delete and share a problem statement, its task and its
 * thread. The same rule as the Hasura metadata and the ensemble manager's
 * `modelingAccess.ts` (docs/design/2026-12-07-problem-statement-sharing.md,
 * section 2), checked against one table of cases in
 * graphql_engine/tests/fixtures/modeling_access_cases.json.
 *
 * Hasura enforces the rule; this helper only decides which controls to show.
 */

export interface Grant {
  user_id: string;
  read?: boolean | null;
  write?: boolean | null;
}

export interface AccessLevel {
  owner?: string | null;
  grants?: Grant[] | null;
}

export interface AccessChain {
  problem_statement: AccessLevel;
  task?: AccessLevel;
  thread?: AccessLevel;
}

export interface ItemAccess {
  read: boolean;
  write: boolean;
  delete: boolean;
}

export interface ModelingAccess {
  problem_statement: ItemAccess & { share: boolean };
  task: ItemAccess;
  thread: ItemAccess;
}

const NONE: ModelingAccess = {
  problem_statement: { read: false, write: false, delete: false, share: false },
  task: { read: false, write: false, delete: false },
  thread: { read: false, write: false, delete: false },
};

export function modelingAccess(
  chain: AccessChain,
  user: string | null | undefined,
): ModelingAccess {
  if (!user) {
    return {
      problem_statement: { ...NONE.problem_statement },
      task: { ...NONE.task },
      thread: { ...NONE.thread },
    };
  }

  const ps = chain.problem_statement ?? {};
  const task = chain.task ?? {};
  const thread = chain.thread ?? {};

  const granted = (level: AccessLevel, flag: 'read' | 'write') =>
    (level.grants ?? []).some((g) => (g.user_id === user || g.user_id === '*') && g[flag] === true);
  const owns = (level: AccessLevel) => !!level.owner && level.owner === user;

  const psRead = owns(ps) || granted(ps, 'read');
  const psWrite = owns(ps) || granted(ps, 'write');
  const taskRead = psRead || granted(task, 'read');
  const taskWrite = psWrite || granted(task, 'write');
  const threadRead = taskRead || granted(thread, 'read');
  const threadWrite = taskWrite || granted(thread, 'write');
  const psOwner = owns(ps);

  return {
    problem_statement: {
      read: psRead,
      write: psWrite,
      delete: psOwner,
      share: psOwner,
    },
    task: {
      read: taskRead,
      write: taskWrite,
      delete: psOwner || (owns(task) && taskWrite),
    },
    thread: {
      read: threadRead,
      write: threadWrite,
      delete: psOwner || (owns(thread) && threadWrite),
    },
  };
}
