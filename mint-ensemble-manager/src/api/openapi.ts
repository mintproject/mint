/**
 * The OpenAPI contract of the Ensemble Manager, in one place for the server and the tests.
 *
 * The server validates every request and every response against this spec. A route that
 * sends a status its spec does not declare does its work and then answers 500; a route
 * missing from the spec answers 404. Route tests mount the same validator (see
 * src/test/validatedApp.ts), so they fail where production would.
 */
import type { ErrorRequestHandler, RequestHandler } from "express";
import * as OpenApiValidator from "express-openapi-validator";
import { OpenAPISchemaValidator } from "express-openapi-validator/dist/framework/openapi.schema.validator";
import swaggerJSDoc from "swagger-jsdoc";
import apiDocComponents from "@/api/api-doc";

/**
 * The files swagger-jsdoc reads to build the spec (relative to the package root, where the
 * server runs).
 */
export const OPENAPI_SOURCES = [
    "./src/api/api-v1/paths/*.ts",
    "./src/api/api-v1/paths/**/*.ts",
    "./src/api/api-doc.ts"
];

export interface OpenApiServer {
    url: string;
    description?: string;
}

type OpenApiSpec = ReturnType<typeof swaggerJSDoc> & {
    paths?: Record<string, Record<string, unknown>>;
};

const HTTP_METHODS = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];

/**
 * The response for every status an operation does not list. Without it the response
 * validator turns such a 4xx into 500, so a 422 refusal looks like a crash (6b75a6c8). It
 * does not check a 5xx at all. Error statuses mostly come from error classes, so a route
 * cannot be checked to list them all.
 */
const DEFAULT_ERROR_RESPONSE = {
    description: "An error. The operation lists the statuses it documents; this covers the rest.",
    content: {
        "application/json": {
            schema: {
                type: "object",
                properties: {
                    message: { type: "string" },
                    code: { type: "string", nullable: true }
                }
            }
        }
    }
};

function addDefaultErrorResponses(spec: OpenApiSpec): OpenApiSpec {
    for (const item of Object.values(spec.paths ?? {})) {
        for (const [method, operation] of Object.entries(item)) {
            if (!HTTP_METHODS.includes(method)) continue;
            const responses = ((operation as { responses?: Record<string, unknown> }).responses ??=
                {});
            responses.default ??= structuredClone(DEFAULT_ERROR_RESPONSE);
        }
    }
    return spec;
}

/**
 * Build the spec from the route comments. A comment that is not valid YAML throws: by
 * default swagger-jsdoc drops the block, and its route then answers 404 in production.
 */
export function buildOpenApiSpec(servers: OpenApiServer[]): OpenApiSpec {
    const spec = swaggerJSDoc({
        definition: {
            openapi: "3.0.0",
            info: {
                title: "Mint Ensemble Manager API",
                version: "1.0.0",
                license: { name: "MIT", url: "https://opensource.org/license/mit" }
            },
            servers,
            components: apiDocComponents.components
        },
        apis: OPENAPI_SOURCES,
        failOnErrors: true
    }) as OpenApiSpec;
    return addDefaultErrorResponses(spec);
}

/**
 * Throw when the validator would refuse the spec. The validator reads the spec on the first
 * request, not at startup, so a refused spec leaves a running server that answers 500 to
 * every route. The server calls this before it listens, so it stops instead.
 */
export function assertValidOpenApiSpec(spec: OpenApiSpec): void {
    const validator = new OpenAPISchemaValidator({ version: "3.0.0", validateApiSpec: true });
    const { errors } = validator.validate(spec as never);
    if (errors && errors.length) {
        const details = errors.map((e) => `${e.instancePath} ${e.message}`).join("; ");
        throw new Error(`the OpenAPI spec is invalid: ${details}`);
    }
}

/** Validate requests and responses against the spec. */
export function openApiValidator(spec: OpenApiSpec): RequestHandler[] {
    return OpenApiValidator.middleware({
        apiSpec: spec as never,
        validateRequests: true,
        validateResponses: true,
        // The allowlisted adapter forward (paths.adapterFront): one catch-all route.
        ignorePaths: /\/adapter(\/|$)/
    });
}

/** Answer an error with its status and the validator's details. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const openApiErrorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    res.status(err.status || 500).json({ message: err.message, errors: err.errors });
};
