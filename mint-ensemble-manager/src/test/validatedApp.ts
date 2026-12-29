/**
 * An Express app for route tests that checks the OpenAPI contract the way the server does.
 *
 * The server validates every request and response against the spec built from the route
 * comments. A route test without the validator passes where production answers 404 (the
 * route is not in the spec) or 500 (the route sends a status or a body its spec does not
 * declare). Mount the routers under test inside `mount`; the validator runs before them and
 * the server's error handler after them.
 *
 * `base` is the path the spec's paths hang from, as the server's `servers` url sets it in
 * production (`/v1`). Mount the routers under the same base.
 */
import express, { type Express } from "express";
import {
    buildOpenApiSpec,
    openApiErrorHandler,
    openApiValidator,
    type OpenApiServer
} from "@/api/openapi";

const specs = new Map<string, ReturnType<typeof buildOpenApiSpec>>();

function specFor(base: string) {
    let spec = specs.get(base);
    if (!spec) {
        const servers: OpenApiServer[] = [{ url: base || "/" }];
        spec = buildOpenApiSpec(servers);
        fillAuthorizationUrl(spec);
        specs.set(base, spec);
    }
    return spec;
}

/**
 * api-doc.ts reads the OAuth authorization URL from the configuration. A test that mocks
 * getConfiguration without `auth` leaves it undefined, and the validator then refuses the
 * whole spec. The URL is deployment data, not part of any route's contract.
 */
function fillAuthorizationUrl(spec: ReturnType<typeof buildOpenApiSpec>) {
    const implicit = (
        spec as {
            components?: {
                securitySchemes?: {
                    oauth2?: { flows?: { implicit?: { authorizationUrl?: string } } };
                };
            };
        }
    ).components?.securitySchemes?.oauth2?.flows?.implicit;
    if (implicit && !implicit.authorizationUrl) {
        implicit.authorizationUrl = "https://auth.test/authorize";
    }
}

export function validatedApp(mount: (app: Express) => void, base = "/v1"): Express {
    const app = express();
    app.use(express.json());
    app.use(openApiValidator(specFor(base)));
    mount(app);
    app.use(openApiErrorHandler);
    return app;
}
