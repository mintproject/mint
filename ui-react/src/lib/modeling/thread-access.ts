import type { Thread } from '@/graphql/generated/modeling';
import { modelingAccess, type ItemAccess } from '@/lib/modeling/access';

/**
 * What the signed-in user may do with a thread, from the whole chain the
 * thread query carries: its own grants, its task's, and the problem
 * statement's owner and grants. A colleague with Edit on the problem statement
 * therefore gets edit controls here without being the thread's creator.
 */
export function threadAccess(thread: Thread, user: string | null | undefined): ItemAccess {
  const task = thread.task;
  const ps = task?.problem_statement;
  return modelingAccess(
    {
      problem_statement: { owner: ps?.owner_username, grants: ps?.permissions },
      task: { owner: task?.owner_username, grants: task?.permissions },
      thread: { owner: thread.owner_username, grants: thread.permissions },
    },
    user,
  ).thread;
}
