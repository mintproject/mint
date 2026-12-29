/**
 * Who may read, write, delete and share a problem statement, its tasks and its threads.
 *
 * The database enforces this rule (graphql_engine/metadata/tables.yaml); this copy lets the
 * service refuse early, before it writes run records with its own identity. The UI has the
 * same copy (ui-react/src/lib/modeling/access.ts). All three run the cases in
 * graphql_engine/tests/fixtures/modeling_access_cases.json.
 * docs/design/2026-12-07-problem-statement-sharing.md, section 2.
 *
 * - A problem statement is readable by its owner and by holders of a read grant (their own
 *   or `*`), writable by its owner and by holders of a write grant.
 * - A task or thread inherits from its parent. A legacy grant on the task or thread itself
 *   still counts.
 * - Creating a task or thread gives nothing by itself: its creator may delete it while they
 *   can still write it. The problem statement's owner may always delete it.
 * - Only the problem statement's owner shares.
 */

export interface Grant {
    user_id?: string | null;
    read?: boolean | null;
    write?: boolean | null;
}

export interface AccessLevel {
    owner?: string | null;
    grants?: Grant[] | null;
}

export interface AccessChain {
    problem_statement?: AccessLevel | null;
    task?: AccessLevel | null;
    thread?: AccessLevel | null;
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

const none = (): ModelingAccess => ({
    problem_statement: { read: false, write: false, delete: false, share: false },
    task: { read: false, write: false, delete: false },
    thread: { read: false, write: false, delete: false }
});

export function modelingAccess(
    chain: AccessChain,
    user: string | null | undefined
): ModelingAccess {
    if (!user) return none();
    const owns = (level?: AccessLevel | null) => !!level?.owner && level.owner === user;
    const granted = (level: AccessLevel | null | undefined, flag: "read" | "write") =>
        (level?.grants || []).some(
            (grant) => (grant?.user_id === user || grant?.user_id === "*") && grant?.[flag] === true
        );
    const { problem_statement: ps, task, thread } = chain;

    const psRead = owns(ps) || granted(ps, "read");
    const psWrite = owns(ps) || granted(ps, "write");
    const taskRead = psRead || granted(task, "read");
    const taskWrite = psWrite || granted(task, "write");
    const threadRead = taskRead || granted(thread, "read");
    const threadWrite = taskWrite || granted(thread, "write");

    return {
        problem_statement: {
            read: psRead,
            write: psWrite,
            delete: owns(ps),
            share: owns(ps)
        },
        task: { read: taskRead, write: taskWrite, delete: owns(ps) || (owns(task) && taskWrite) },
        thread: {
            read: threadRead,
            write: threadWrite,
            delete: owns(ps) || (owns(thread) && threadWrite)
        }
    };
}

/** A thread as Hasura returns it with its ancestors (queries/thread/get.graphql). */
export interface ThreadWithAncestors {
    owner_username?: string | null;
    permissions?: Grant[] | null;
    task?: {
        owner_username?: string | null;
        permissions?: Grant[] | null;
        problem_statement?: {
            owner_username?: string | null;
            permissions?: Grant[] | null;
        } | null;
    } | null;
}

/**
 * The chain for a thread read with the caller's token. Hasura returns only the grants the
 * caller may see (their own and `*`, or all of them to the problem statement's owner), and
 * omits an ancestor the caller cannot read; both are enough for the caller's own access.
 */
export function chainOfThread(thread: ThreadWithAncestors): AccessChain {
    const level = (
        row?: { owner_username?: string | null; permissions?: Grant[] | null } | null
    ) => (row ? { owner: row.owner_username ?? null, grants: row.permissions || [] } : null);
    return {
        problem_statement: level(thread.task?.problem_statement),
        task: level(thread.task),
        thread: level(thread)
    };
}
