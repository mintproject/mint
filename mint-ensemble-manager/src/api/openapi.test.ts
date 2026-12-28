import { assertValidOpenApiSpec, buildOpenApiSpec } from "@/api/openapi";

const buildSpec = () => buildOpenApiSpec([]);

describe("OpenAPI spec built from the route comments", () => {
    it("parses every route comment", () => {
        expect(() => buildSpec()).not.toThrow();
    });

    it("is a spec the validator accepts", () => {
        expect(() => assertValidOpenApiSpec(buildSpec())).not.toThrow();
    });

    it("refuses a spec the validator would refuse, so the server stops at startup", () => {
        const spec = buildSpec() as ReturnType<typeof buildSpec> & {
            components: { securitySchemes: Record<string, unknown> };
        };
        spec.components.securitySchemes.oauth2 = { type: "oauth2", flows: { implicit: {} } };
        expect(() => assertValidOpenApiSpec(spec)).toThrow(/the OpenAPI spec is invalid/);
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

    it("documents the model update routes, so the request validator lets them through", () => {
        const update = buildSpec().paths?.["/threads/{id}/models/{thread_model_id}/update"];
        expect(update?.get).toBeDefined();
        expect(update?.post).toBeDefined();
    });
});
