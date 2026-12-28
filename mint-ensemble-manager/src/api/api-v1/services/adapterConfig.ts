import { getConfiguration } from "@/classes/mint/mint-functions";

/** The SVO adapter's base URL, without a trailing slash. Empty when none is configured. */
export function adapterBaseUrl(): string {
    const prefs = getConfiguration() as { svo_adapter_api?: string };
    return (prefs.svo_adapter_api || process.env.SVO_ADAPTER_API || "").replace(/\/$/, "");
}

/** A check every request to the adapter passes before it is sent. */
export type AdapterRequestCheck = (method: string, path: string, body: unknown) => void;

let adapterRequestCheck: AdapterRequestCheck | undefined;

/**
 * Set the check every adapter request passes. Production sets none. The Jest setup sets the
 * adapter's own contract (src/test/adapterContract.ts), so a test that drives a request the
 * adapter would refuse fails here, where a fake fetch would have accepted it.
 */
export function setAdapterRequestCheck(check: AdapterRequestCheck | undefined): void {
    adapterRequestCheck = check;
}

/** Run the request check, if one is set. */
export function checkAdapterRequest(method: string, path: string, body: unknown): void {
    adapterRequestCheck?.(method, path, body);
}

/**
 * `fetch` to the adapter at `base` + `path`, through the request check. A service that calls
 * the adapter outside `adapterRequest` and `adapterForward` uses this, so tests check its
 * requests against the adapter's spec too.
 */
export function adapterFetch(
    base: string,
    path: string,
    init: RequestInit = {}
): Promise<Response> {
    checkAdapterRequest(init.method || "GET", path, init.body);
    return fetch(base + path, init);
}

/**
 * The shared secret sent to the adapter as `X-Ensemble-Manager-Secret`. It is a
 * credential of its own: it never falls back to the Hasura admin secret
 * (`graphql.secret`), so a leak of one is not a leak of the other. Empty when it is
 * not set, and then the adapter answers 503 on the routes that need it.
 */
export function adapterInternalSecret(): string {
    return internalSecretFrom(getConfiguration() as { svo_adapter_internal_secret?: string });
}

/** The same secret, from a configuration object a caller already holds. */
export function internalSecretFrom(prefs: { svo_adapter_internal_secret?: string }): string {
    return (
        process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET || prefs.svo_adapter_internal_secret || ""
    );
}

/**
 * One startup warning when an adapter is configured but the shared service secret is
 * not: the Ensemble Manager would then call the adapter without it, and the adapter
 * answers 503 on its service-only routes (and refuses everything with its front door
 * on). Names the setting, never a value. Returns whether it warned.
 */
export function warnIfAdapterSecretMissing(log: { warn: (message: string) => void }): boolean {
    if (!adapterBaseUrl() || adapterInternalSecret()) return false;
    log.warn(
        "SVO adapter is configured but SVO_ADAPTER_INTERNAL_SERVICE_SECRET (or " +
            "svo_adapter_internal_secret) is not: calls to the adapter carry no shared service secret"
    );
    return true;
}
