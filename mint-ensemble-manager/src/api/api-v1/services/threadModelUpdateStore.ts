/**
 * Where a model update reads and writes: Hasura, with the caller's own token. Hasura's
 * row permissions decide what the caller can read and change; nothing here uses this
 * service's identity.
 */
import { GraphQL } from "@/config/graphql";
import { InternalServerError } from "@/classes/common/errors";
import getThreadModelsGQL from "@/classes/graphql/queries/thread_model/get-for-update.graphql";
import updateVersionGQL from "@/classes/graphql/queries/thread_model/update-version.graphql";
import getConfigurationGQL from "@/classes/graphql/queries/model/get-configuration-for-update.graphql";
import {
    shapeFromRow,
    ThreadModelRow,
    ThreadModelUpdateStore,
    writeVariables
} from "./threadModelUpdate";

export function createHasuraThreadModelUpdateStore(): ThreadModelUpdateStore {
    return {
        async threadModels(threadId, token): Promise<ThreadModelRow[]> {
            const result = await GraphQL.instanceUsingAccessToken(token).query({
                query: getThreadModelsGQL,
                variables: { threadId },
                fetchPolicy: "no-cache"
            });
            if (result?.errors?.length)
                throw new InternalServerError("Error getting thread models");
            return (result?.data?.thread_model ?? []).map((row) => ({
                id: row.id,
                thread_id: row.thread_id,
                model_id: row.model_id ?? null,
                configuration_id: row.modelcatalog_configuration_id ?? null,
                data_bindings: row.data_bindings ?? [],
                parameter_bindings: row.parameter_bindings ?? []
            }));
        },

        async configuration(id, token) {
            const result = await GraphQL.instanceUsingAccessToken(token).query({
                query: getConfigurationGQL,
                variables: { id },
                fetchPolicy: "no-cache"
            });
            if (result?.errors?.length)
                throw new InternalServerError("Error getting configuration");
            const row = result?.data?.modelcatalog_configuration_by_pk;
            return row ? shapeFromRow(row) : null;
        },

        async apply(write, token) {
            const result = await GraphQL.instanceUsingAccessToken(token).mutate({
                mutation: updateVersionGQL,
                variables: writeVariables(write)
            });
            if (result?.errors?.length)
                throw new InternalServerError("Error updating thread model");
            const data = result?.data ?? {};
            return {
                model: data.moved_model?.affected_rows ?? 0,
                graph: write.graph ? (data.saved_graph?.affected_rows ?? 0) : null
            };
        }
    };
}
