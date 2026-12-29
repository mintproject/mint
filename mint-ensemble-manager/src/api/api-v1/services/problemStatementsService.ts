import { MintPermission, ProblemStatement, ProblemStatementInfo } from "@/classes/mint/mint-types";
import { addProblemStatement, InsertOptions } from "@/classes/graphql/graphql_functions";
import { getTokenFromAuthorizationHeader, usernameFromToken } from "@/utils/authUtils";
import {
    UnauthorizedError,
    InternalServerError,
    NotFoundError,
    HttpError
} from "@/classes/common/errors";
import { getProblemStatements, getProblemStatement } from "@/classes/graphql/graphql_functions_v2";
import { problemStatementFromGQL } from "@/classes/graphql/adapters/problem_statement_adapter";

/**
 * What a caller may add when it creates a problem statement, task or thread.
 * `id` and `ifAbsent` make a create idempotent (see InsertOptions).
 *
 * A create runs with the caller's token, so the database sets `owner_username`
 * to the caller, and its CREATE event names the caller from the verified token.
 * docs/design/2026-12-07-problem-statement-sharing.md, section 6.
 */
export interface CreateOptions extends InsertOptions {
    // Grants written with the item. Default none: the item is private to its
    // owner until the owner shares it.
    permissions?: MintPermission[];
    // Write the row with the service's own credentials instead, so it has no
    // owner: nobody can delete it or change its access. Only the unified run
    // API's standing problem statements and tasks are created this way.
    asService?: boolean;
}

/** Everyone signed in may read and write: only the unified run API's standing statements. */
export const sharedPermissions = (): MintPermission[] => [
    { read: true, write: true, execute: true, owner: false, userid: "*" }
];

/** The verified caller, or 401. The name every CREATE event carries. */
export const callerOf = async (accessToken: string): Promise<string> => {
    if (!accessToken) throw new UnauthorizedError("Invalid authorization header");
    return usernameFromToken(accessToken);
};

export interface ProblemStatementsService {
    getProblemStatements(authorizationHeader: string): Promise<ProblemStatement[]>;
    getProblemStatementById(id: string, authorizationHeader: string): Promise<ProblemStatement>;
    createProblemStatement(
        problemStatement: ProblemStatementInfo,
        authorizationHeader: string,
        options?: CreateOptions
    ): Promise<string>;
}

const problemStatementsService: ProblemStatementsService = {
    async getProblemStatements(authorizationHeader: string) {
        const access_token = getTokenFromAuthorizationHeader(authorizationHeader);
        if (!access_token) {
            throw new UnauthorizedError("Invalid authorization header");
        }
        const problemStatements = await getProblemStatements(access_token);
        return problemStatements.map((problemStatement) =>
            problemStatementFromGQL(problemStatement)
        );
    },

    async getProblemStatementById(id: string, authorizationHeader: string) {
        const access_token = getTokenFromAuthorizationHeader(authorizationHeader);
        if (!access_token) {
            throw new UnauthorizedError("Invalid authorization header");
        }

        const problemStatement = await getProblemStatement(id, access_token);
        if (!problemStatement) {
            throw new NotFoundError("Problem statement not found");
        }
        return problemStatementFromGQL(problemStatement);
    },

    async createProblemStatement(
        problemStatement: ProblemStatementInfo,
        authorizationHeader: string,
        options: CreateOptions = {}
    ) {
        const access_token = getTokenFromAuthorizationHeader(authorizationHeader);
        const caller = await callerOf(access_token);

        problemStatement.permissions = options.permissions ?? [];
        problemStatement.events = [
            {
                event: "CREATE",
                timestamp: new Date(),
                userid: caller,
                notes: "Added problem statement from API"
            }
        ];
        try {
            const id = await addProblemStatement(
                problemStatement,
                options.asService ? undefined : access_token,
                options
            );
            if (!id) {
                throw new InternalServerError("Failed to create problem statement");
            }
            return id;
        } catch (error) {
            if (error instanceof HttpError) throw error;
            console.error("Error creating problem statement:", error);
            throw new InternalServerError("Error creating problem statement: " + error.message);
        }
    }
};

export default problemStatementsService;
