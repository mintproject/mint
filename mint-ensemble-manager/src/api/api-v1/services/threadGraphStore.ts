/**
 * Where a thread's graph is kept: `thread.graph_json`. Both calls go to Hasura with
 * the caller's own token, so the thread's row permissions decide who may read the
 * graph and who may change it. Nothing here uses this service's identity.
 */
import { GraphQL } from "@/config/graphql";
import { ForbiddenError, InternalServerError, NotFoundError } from "@/classes/common/errors";
import { getTokenFromAuthorizationHeader } from "@/utils/authUtils";
import getThreadGraphGQL from "@/classes/graphql/queries/thread/get-graph.graphql";
import setThreadGraphGQL from "@/classes/graphql/queries/thread/set-graph.graphql";
import type { GraphSnapshot, ThreadGraphStore } from "./graphExecution";

export function createHasuraThreadGraphStore(): ThreadGraphStore {
    return {
        async read(threadId, authorization): Promise<GraphSnapshot | null> {
            const client = GraphQL.instanceUsingAccessToken(
                getTokenFromAuthorizationHeader(authorization)
            );
            const result = await client.query({
                query: getThreadGraphGQL,
                variables: { id: threadId },
                fetchPolicy: "no-cache"
            });
            if (result?.errors?.length) {
                throw new InternalServerError("Error getting thread graph");
            }
            const thread = result?.data?.thread_by_pk;
            if (!thread) throw new NotFoundError("Thread not found");
            return (thread.graph_json as GraphSnapshot | null) || null;
        },

        async write(threadId, snapshot, authorization): Promise<void> {
            const client = GraphQL.instanceUsingAccessToken(
                getTokenFromAuthorizationHeader(authorization)
            );
            const result = await client.mutate({
                mutation: setThreadGraphGQL,
                variables: { id: threadId, graph: snapshot }
            });
            if (result?.errors?.length) {
                throw new InternalServerError("Error saving thread graph");
            }
            // The update filter matched no row: the caller may not change this thread.
            if (!result?.data?.update_thread_by_pk) {
                throw new ForbiddenError("You may not change this thread");
            }
        }
    };
}
