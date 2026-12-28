/**
 * The adapter routes the Ensemble Manager forwards for clients that used to call
 * the adapter directly (the dso-dynamo MCP). A fixed list of method and path pairs,
 * and nothing else: no operator or `/admin` route, no service-only route
 * (`register-output`, the deferred-plan bind, `/workflows/submit`), and no task
 * callback. Each route here is a user route: the adapter checks the caller's own
 * token on it, and the forward adds the shared secret only to prove the call came
 * through the front door.
 */

/** A path segment that is an id: no slash, and not a dot segment in any encoding. */
const ID = "[^/]+";

export interface AllowedRoute {
    method: "GET" | "POST";
    pattern: RegExp;
}

const route = (method: "GET" | "POST", path: string): AllowedRoute => ({
    method,
    pattern: new RegExp(`^${path}$`)
});

export const ALLOWED_ADAPTER_ROUTES: AllowedRoute[] = [
    // search
    route("GET", "/standard-variables"),
    route("GET", `/reachable/${ID}`),
    route("POST", "/plans/discover"),
    route("POST", "/plans/discover-sources"),
    route("POST", "/datasets/find"),
    route("GET", "/data-objects"),
    route("GET", "/transform-specs"),
    // configure
    route("POST", "/readiness/check"),
    route("POST", "/plans/model-run"),
    // flows
    route("POST", "/flows/check"),
    route("POST", "/flows/propose"),
    route("POST", "/plans/flow"),
    // authoring
    route("POST", "/data-objects"),
    route("POST", `/transform-specs/${ID}/test`),
    // monitor and run
    route("GET", "/runs"),
    route("POST", `/runs/${ID}/poll`),
    route("GET", `/runs/${ID}/provenance`),
    route("POST", "/workflows/generate"),
    // what the caller needs before a run can execute (read-only, as the caller)
    route("GET", "/run-prerequisites"),
    // set up the caller's scratch folder: the adapter runs a tiny job as the caller
    route("POST", "/run-prerequisites/scratch-folder")
];

/**
 * Why an adapter route is not in ALLOWED_ADAPTER_ROUTES. Every adapter route is either
 * forwarded or listed here, and adapterContract.test.ts checks both against the adapter's own
 * spec (svo-adapter-service/openapi.json). A route the adapter adds therefore fails that test
 * until someone decides whether users may reach it.
 *
 * - operator: an `/admin` route, for the people who run the adapter.
 * - ensemble-manager: the Ensemble Manager calls it itself, with its own checks, or behind a
 *   route of its own (secrets, pieces, run plans, run control).
 * - another-service: a client reaches it through another MINT service.
 * - not-offered: no client of the Ensemble Manager needs it.
 */
export type NotForwardedReason =
    "operator" | "ensemble-manager" | "another-service" | "not-offered";

/** Adapter routes the forward refuses, keyed by `METHOD path` as the adapter's spec spells them. */
export const NOT_FORWARDED_ADAPTER_ROUTES: Record<string, NotForwardedReason> = {
    "POST /admin/poll": "operator",
    "POST /admin/recompute-edges": "operator",
    "POST /admin/reset": "operator",
    "DELETE /admin/secrets": "operator",
    "PUT /admin/secrets": "operator",
    "POST /admin/seed-gma-dfc": "operator",
    "POST /admin/seed-subside-forecast": "operator",
    "POST /admin/seed-subside-h2i": "operator",
    "POST /admin/seed-subside-werc": "operator",
    "POST /admin/sync-from-ckan": "operator",
    "POST /admin/sync-from-mint": "operator",
    "GET /admin/sync-status": "operator",
    "PUT /admin/transform-spec-approval": "operator",
    "POST /admin/validate-tapis": "operator",
    "GET /data-objects/{object_id}": "ensemble-manager",
    "POST /datasets/dataset_resources": "ensemble-manager",
    "GET /piece-secrets": "ensemble-manager",
    "DELETE /piece-secrets/{github_owner}/{repo}/{name}": "ensemble-manager",
    "GET /piece-secrets/{github_owner}/{repo}/{name}": "ensemble-manager",
    "PUT /piece-secrets/{github_owner}/{repo}/{name}": "ensemble-manager",
    "GET /pieces/approvals": "ensemble-manager",
    "POST /pieces/from-repository": "ensemble-manager",
    "POST /plans": "ensemble-manager",
    "POST /plans/deferred": "ensemble-manager",
    "POST /plans/deferred/{plan_id}/bind": "ensemble-manager",
    "POST /plans/graph": "ensemble-manager",
    "POST /plans/model-inputs": "ensemble-manager",
    "GET /plans/{plan_id}": "ensemble-manager",
    "GET /publishers": "ensemble-manager",
    "GET /run-group": "ensemble-manager",
    "GET /runs/{run_id}": "ensemble-manager",
    "POST /runs/{run_id}/cancel": "ensemble-manager",
    "GET /runs/{run_id}/credentials": "ensemble-manager",
    "POST /runs/{run_id}/register-output": "ensemble-manager",
    "POST /runs/{run_id}/resume": "ensemble-manager",
    "POST /runs/{run_id}/signal": "ensemble-manager",
    "GET /runs/{run_id}/steps/{step}/secrets": "ensemble-manager",
    "POST /runs/{run_id}/token": "ensemble-manager",
    "GET /secrets": "ensemble-manager",
    "DELETE /secrets/{name}": "ensemble-manager",
    "PUT /secrets/{name}": "ensemble-manager",
    "GET /spatial/layers": "ensemble-manager",
    "PUT /transform-specs/{spec_id}/app-approval": "ensemble-manager",
    "GET /transform-specs/{spec_id}/approval": "ensemble-manager",
    "PUT /transform-specs/{spec_id}/approval": "ensemble-manager",
    "POST /workflows/submit": "ensemble-manager",
    "GET /flows/{configuration_id}/availability": "another-service",
    "GET /flows/{configuration_id}/settings": "another-service",
    "GET /dfc-targets": "not-offered",
    "GET /etl/common-variables": "not-offered",
    "GET /forecast/ntgam/options": "not-offered",
    "POST /forecast/plan": "not-offered",
    "POST /forecast/run": "not-offered",
    "POST /forecast/run-tapis": "not-offered",
    "GET /forecast/run-tapis/{run_uuid}": "not-offered",
    "POST /forecast/scenario": "not-offered",
    "GET /health": "not-offered",
    "GET /objectives": "not-offered",
    "GET /objectives/{objective_id}": "not-offered",
    "POST /objectives/{objective_id}/evaluate-plan": "not-offered",
    "POST /plans/dfc-fanout": "not-offered",
    "GET /qaqc/modflow6": "not-offered",
    "POST /qaqc/modflow6/tapis": "not-offered",
    "GET /qaqc/modflow6/tapis/{run_uuid}": "not-offered",
    "GET /runtime-defaults": "not-offered",
    // Pieces register from a repository commit (POST /pieces/from-repository) instead.
    "POST /transform-specs": "not-offered"
};

/** Body fields only the Ensemble Manager's own server-owned calls may set. */
export const SERVER_OWNED_BODY_KEYS = [
    "owner_execution_id",
    "owner_model_child_id",
    "owner_tenant"
];

const DOT_SEGMENT = /^(\.|%2e){1,2}$/i;

/** Whether this method and raw (still percent-encoded) path may be forwarded. */
export function isForwardable(method: string, path: string): boolean {
    if (path.split("/").some((segment) => DOT_SEGMENT.test(segment))) return false;
    return ALLOWED_ADAPTER_ROUTES.some(
        (allowed) => allowed.method === method && allowed.pattern.test(path)
    );
}
