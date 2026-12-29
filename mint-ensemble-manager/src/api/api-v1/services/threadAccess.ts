/**
 * The check every route makes before it touches a thread with the service's own
 * credentials. Those credentials see and change every thread, so the caller's right is
 * decided first: the token is verified, the thread is read with it (the database returns
 * it only to someone who may read it), and a write also needs the inherited write rule.
 * docs/design/2026-12-07-problem-statement-sharing.md, section 6.
 */
import { ForbiddenError, NotFoundError, UnauthorizedError } from "@/classes/common/errors";
import { checkedRawToken, type RawToken } from "@/utils/credentials";
import { getThread } from "@/classes/graphql/graphql_functions_v2";
import { usernameFromToken } from "@/utils/authUtils";
import { chainOfThread, modelingAccess, ThreadWithAncestors } from "./modelingAccess";

export interface ThreadAccessResult {
    // The thread as Hasura returns it to the caller (queries/thread/get.graphql).
    thread: ThreadWithAncestors & Record<string, unknown>;
    caller: string;
    token: string;
}

/** The bearer token, or 401. */
export const bearerToken = (authorization?: string): RawToken => {
    const [scheme, token] = (authorization || "").split(" ");
    if (scheme !== "Bearer" || !token) {
        throw new UnauthorizedError("Invalid authorization header");
    }
    return checkedRawToken(token);
};

/**
 * 401 without a verified token, 404 when the caller cannot read the thread (the same as a
 * missing one), 403 when they may read but `access` is "write" and they may not change it.
 */
export async function requireThreadAccess(
    threadId: string,
    authorization: string | undefined,
    access: "read" | "write",
    refusal = "You may not change this thread"
): Promise<ThreadAccessResult> {
    const token = bearerToken(authorization);
    const caller = await usernameFromToken(token);
    const thread = (await getThread(threadId, token)) as unknown as
        ThreadAccessResult["thread"] | null;
    if (!thread) throw new NotFoundError("Thread not found");
    if (access === "write" && !modelingAccess(chainOfThread(thread), caller).thread.write) {
        throw new ForbiddenError(refusal);
    }
    return { thread, caller, token };
}
