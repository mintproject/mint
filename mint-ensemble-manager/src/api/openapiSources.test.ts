import swaggerJSDoc from "swagger-jsdoc";
import { OPENAPI_SOURCES } from "@/api/openapiSources";

function buildSpec() {
    return swaggerJSDoc({
        definition: {
            openapi: "3.0.0",
            info: { title: "Mint Ensemble Manager API", version: "test" }
        },
        apis: OPENAPI_SOURCES,
        // The server builds with the default (false), which drops a block that fails to
        // parse and leaves its route answering 404. Here a parse error fails the test.
        failOnErrors: true
    }) as { paths?: Record<string, Record<string, unknown>> };
}

describe("OpenAPI spec built from the route comments", () => {
    it("parses every route comment", () => {
        expect(() => buildSpec()).not.toThrow();
    });

    it("documents POST /regions, so the request validator lets it through", () => {
        expect(buildSpec().paths?.["/regions"]?.post).toBeDefined();
    });

    it("documents the four run-group operations", () => {
        const paths = buildSpec().paths ?? {};
        expect(paths["/admin/run-group"]?.get).toBeDefined();
        expect(paths["/admin/run-group/members"]?.post).toBeDefined();
        expect(paths["/admin/run-group/members/{username}"]?.delete).toBeDefined();
        expect(paths["/admin/run-group/admins"]?.post).toBeDefined();
    });
});
