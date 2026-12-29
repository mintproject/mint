/**
 * The SVO adapter's contract, as the adapter states it: svo-adapter-service/openapi.json,
 * written by svo-adapter-service/scripts/export_openapi.py and kept current by the adapter's
 * own test. The Ensemble Manager's tests read it to check what this service sends there.
 */
import fs from "fs";
import path from "path";
import Ajv2020 from "ajv/dist/2020";

export const ADAPTER_SPEC_PATH = path.resolve(
    __dirname,
    "../../../svo-adapter-service/openapi.json"
);

interface Operation {
    parameters?: { name: string; in: string; required?: boolean }[];
    requestBody?: { content?: Record<string, { schema?: unknown }> };
}
interface AdapterSpec {
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
}

export const adapterSpec: AdapterSpec = JSON.parse(fs.readFileSync(ADAPTER_SPEC_PATH, "utf8"));

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

export interface AdapterOperation {
    method: string;
    /** The path as the adapter's spec spells it, e.g. `/runs/{run_id}/poll`. */
    template: string;
    /** `METHOD template`, the key NOT_FORWARDED_ADAPTER_ROUTES uses. */
    key: string;
    pattern: RegExp;
    params: number;
}

export const adapterOperations: AdapterOperation[] = Object.entries(adapterSpec.paths).flatMap(
    ([template, ops]) =>
        Object.keys(ops)
            .filter((m) => HTTP_METHODS.has(m))
            .map((m) => {
                const method = m.toUpperCase();
                const source = template
                    .split(/\{[^}]+\}/)
                    .map((part) => part.replace(/[.*+?^$()|[\]\\]/g, "\\$&"))
                    .join("[^/]+");
                return {
                    method,
                    template,
                    key: `${method} ${template}`,
                    pattern: new RegExp(`^${source}$`),
                    params: (template.match(/\{/g) ?? []).length
                };
            })
);

/** The adapter operation a request reaches: a literal segment wins over a parameter. */
export function findAdapterOperation(
    method: string,
    rawPath: string
): AdapterOperation | undefined {
    const pathOnly = rawPath.split("?")[0];
    return adapterOperations
        .filter((op) => op.method === method.toUpperCase() && op.pattern.test(pathOnly))
        .sort((a, b) => a.params - b.params)[0];
}

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(adapterSpec as object, "adapter.json");
const validators = new Map<string, ReturnType<typeof ajv.compile>>();

function pointer(...segments: string[]): string {
    return segments.map((s) => s.replace(/~/g, "~0").replace(/\//g, "~1")).join("/");
}

/**
 * What is wrong with this request, by the adapter's spec; empty when nothing is. A request to
 * a route the adapter does not have is wrong. A body is checked against the route's JSON
 * request schema, when it has one.
 */
export function adapterRequestProblems(method: string, rawPath: string, body: unknown): string[] {
    const op = findAdapterOperation(method, rawPath);
    if (!op) return [`the adapter has no ${method.toUpperCase()} ${rawPath.split("?")[0]}`];
    const operation = adapterSpec.paths[op.template][op.method.toLowerCase()];
    const problems = queryProblems(op, operation, rawPath);
    if (!operation.requestBody?.content?.["application/json"]?.schema) return problems;
    let validate = validators.get(op.key);
    if (!validate) {
        const ref = `adapter.json#/${pointer(
            "paths",
            op.template,
            op.method.toLowerCase(),
            "requestBody",
            "content",
            "application/json",
            "schema"
        )}`;
        validate = ajv.compile({ $ref: ref });
        validators.set(op.key, validate);
    }
    if (validate(body ?? {})) return problems;
    return problems.concat(
        (validate.errors ?? []).map(
            (e) => `${op.key}: body${e.instancePath} ${e.message ?? "is not valid"}`
        )
    );
}

/**
 * A required query parameter that is missing is wrong. So is one the route does not declare:
 * the adapter ignores it, so a misspelt name silently drops the value.
 */
function queryProblems(op: AdapterOperation, operation: Operation, rawPath: string): string[] {
    const declared = (operation.parameters ?? []).filter((p) => p.in === "query");
    const query = rawPath.includes("?") ? rawPath.slice(rawPath.indexOf("?") + 1) : "";
    const sent = new Set(Array.from(new URLSearchParams(query).keys()));
    const missing = declared
        .filter((p) => p.required && !sent.has(p.name))
        .map((p) => `${op.key}: query parameter ${p.name} is required`);
    const names = new Set(declared.map((p) => p.name));
    const unknown = Array.from(sent)
        .filter((name) => !names.has(name))
        .map((name) => `${op.key}: the adapter takes no query parameter ${name}`);
    return missing.concat(unknown);
}
