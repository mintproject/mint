/**
 * The allowlisted adapter forward, checked against the adapter's own spec
 * (svo-adapter-service/openapi.json): every adapter route is forwarded or refused on
 * purpose, and every route the forward names exists.
 */
import {
    ALLOWED_ADAPTER_ROUTES,
    NOT_FORWARDED_ADAPTER_ROUTES,
    isForwardable
} from "@/api/api-v1/services/adapterAllowlist";
import { adapterOperations, adapterRequestProblems } from "@/test/adapterContract";

/** A concrete path for an operation: each path parameter becomes one plain segment. */
const sample = (template: string) => template.replace(/\{[^}]+\}/g, "id1");

describe("the adapter contract snapshot", () => {
    it("lists the adapter's routes", () => {
        expect(adapterOperations.length).toBeGreaterThan(50);
    });

    it("refuses a body that lacks a required field, and a route the adapter does not have", () => {
        expect(adapterRequestProblems("POST", "/workflows/submit", {})).toEqual([
            "POST /workflows/submit: body must have required property 'plan_id'"
        ]);
        expect(adapterRequestProblems("GET", "/no-such-route", undefined)).toEqual([
            "the adapter has no GET /no-such-route"
        ]);
        expect(adapterRequestProblems("POST", "/workflows/submit", { plan_id: "p" })).toEqual([]);
        expect(adapterRequestProblems("GET", "/runs/r1/provenance", undefined)).toEqual([]);
    });

    it("refuses a missing required query parameter, and one the route does not declare", () => {
        expect(adapterRequestProblems("GET", "/publishers?configuration_id=c1", undefined)).toEqual(
            []
        );
        expect(adapterRequestProblems("GET", "/publishers?model=c1", undefined)).toEqual([
            "GET /publishers: query parameter configuration_id is required",
            "GET /publishers: the adapter takes no query parameter model"
        ]);
    });
});

describe("the allowlisted adapter forward", () => {
    it.each(ALLOWED_ADAPTER_ROUTES.map((r) => [`${r.method} ${r.pattern.source}`, r] as const))(
        "forwards %s, a route the adapter has",
        (_name, allowed) => {
            const matches = adapterOperations.filter(
                (op) => op.method === allowed.method && allowed.pattern.test(sample(op.template))
            );
            expect(matches.map((op) => op.key)).not.toEqual([]);
        }
    );

    it.each(adapterOperations.map((op) => [op.key, op] as const))(
        "decides %s: forwarded or refused on purpose, not both",
        (key, op) => {
            const forwarded = isForwardable(op.method, sample(op.template));
            const refused = key in NOT_FORWARDED_ADAPTER_ROUTES;
            expect({ forwarded, refused }).toEqual({ forwarded: !refused, refused: !forwarded });
        }
    );

    it("refuses on purpose only routes the adapter has", () => {
        const known = new Set(adapterOperations.map((op) => op.key));
        expect(Object.keys(NOT_FORWARDED_ADAPTER_ROUTES).filter((k) => !known.has(k))).toEqual([]);
    });
});
