/**
 * The server validates its responses against the OpenAPI spec. Before every operation had a
 * `default` response, an error status the operation did not list reached the client as 500:
 * a 422 refusal looked like a crash (6b75a6c8). Error statuses mostly come from error
 * classes, not literals, so no scan of the code can list them. The spec therefore covers every
 * error status of every operation, and each route lists only the statuses it documents.
 */
import request from "supertest";
import { buildOpenApiSpec } from "@/api/openapi";
import { validatedApp } from "@/test/validatedApp";
import graphRouter from "../threads/graph";
import { UnifiedExecutionError } from "@/classes/common/errors";

const METHODS = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];

describe("error statuses an operation does not list", () => {
    const operations = Object.entries(buildOpenApiSpec([]).paths ?? {}).flatMap(([path, item]) =>
        Object.entries(item as Record<string, { responses?: Record<string, unknown> }>)
            .filter(([method]) => METHODS.includes(method))
            .map(([method, operation]) => ({
                operation: `${method.toUpperCase()} ${path}`,
                responses: operation.responses ?? {}
            }))
    );

    it("finds operations to check", () => {
        expect(operations.length).toBeGreaterThan(50);
    });

    it.each(operations)("$operation has a default response", ({ responses }) => {
        expect(responses).toHaveProperty("default");
    });

    // 409 is not in the plan route's spec. 403, 422 and 502 were not before 6b75a6c8, and
    // scripts/replay-fixes.sh runs this test with that fix undone.
    it.each([403, 409, 422, 502])(
        "the graph plan route answers %s with that status, not 500",
        async (status) => {
            jest.spyOn(console, "error").mockImplementation(() => undefined);
            const refusal = new UnifiedExecutionError(status, "Refused", "SOME_NEW_REFUSAL");
            const app = validatedApp((server) => {
                server.use(
                    "/threads",
                    graphRouter({ createGraphPlan: jest.fn().mockRejectedValue(refusal) })
                );
            }, "");

            const response = await request(app).post("/threads/t1/graph/plan");

            expect(response.status).toBe(status);
            expect(response.body).toEqual({ message: "Refused", code: "SOME_NEW_REFUSAL" });
        }
    );
});
