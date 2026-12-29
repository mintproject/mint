import request from "supertest";
import { validatedApp } from "@/test/validatedApp";
import graphRouter, { allowedErrorDetails, GENERIC_ERROR_MESSAGE } from "../graph";
import { HttpError, UnifiedExecutionError } from "@/classes/common/errors";

function appFailingWith(error: unknown) {
    const app = validatedApp((app) => {
        app.use(
            "/threads",
            graphRouter({
                createGraphPlan: jest.fn().mockRejectedValue(error),
                getThreadGraph: jest.fn().mockRejectedValue(error)
            })
        );
    }, "");
    return app;
}

describe("graph route error bodies", () => {
    let consoleError: jest.SpyInstance;

    beforeEach(() => {
        consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
        consoleError.mockRestore();
    });

    it("sends exactly message, code and details for a coded refusal", async () => {
        const error = new UnifiedExecutionError(422, "Refused", "FLOW_SECRET_MISSING", {
            secrets: [{ name: "twdb", fields: ["user", "key"] }]
        });
        const response = await request(appFailingWith(error)).post("/threads/t1/graph/plan");
        expect(response.status).toBe(422);
        expect(Object.keys(response.body).sort()).toEqual(["code", "details", "message"]);
        expect(response.body).toEqual({
            message: "Refused",
            code: "FLOW_SECRET_MISSING",
            details: { secrets: [{ name: "twdb", fields: ["user", "key"] }] }
        });
    });

    it("keeps message and code for an http error", async () => {
        const error = new HttpError(404, "Thread not found", "THREAD_NOT_FOUND");
        const response = await request(appFailingWith(error)).get("/threads/t1/graph");
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ message: "Thread not found", code: "THREAD_NOT_FOUND" });
    });

    it("sends a fixed message for an unexpected failure and logs the cause", async () => {
        const error = new Error("connect ECONNREFUSED 10.0.0.5:5432 at /srv/app/db.js:12");
        const response = await request(appFailingWith(error)).get("/threads/t1/graph");
        expect(response.status).toBe(500);
        expect(response.body).toEqual({ message: GENERIC_ERROR_MESSAGE });
        expect(JSON.stringify(response.body)).not.toContain("ECONNREFUSED");
        expect(consoleError).toHaveBeenCalledWith("Graph route failed:", error);
    });

    it("drops fields the UI does not read before sending", async () => {
        const error = new UnifiedExecutionError(
            502,
            "Upstream",
            "TAPIS_WORKFLOW_SUBMISSION_FAILED",
            {
                code: "TAPIS_WORKFLOW_SUBMISSION_FAILED",
                run_id: "r1",
                path: "/scratch/someone/run",
                token: "abc",
                headers: { authorization: "Bearer abc" },
                upstream: { body: "internal text" },
                stack: "Error: x\n at y"
            }
        );
        const response = await request(appFailingWith(error)).post("/threads/t1/graph/plan");
        expect(response.body.details).toEqual({ run_id: "r1" });
    });
});

describe("allowedErrorDetails", () => {
    it("returns nothing for details that are not an object", () => {
        expect(allowedErrorDetails(undefined)).toBeUndefined();
        expect(allowedErrorDetails("text")).toBeUndefined();
        expect(allowedErrorDetails(["a"])).toBeUndefined();
    });

    it("keeps only the listed keys with plain values", () => {
        const kept = allowedErrorDetails({
            input: "dem",
            name: "twdb",
            step: 3,
            index: 2,
            reason: "not_signed_in",
            system_label: "Lonestar6",
            run_id: "r9",
            host: "example.org",
            file: 1,
            datasets: ["a", "b"],
            arguments: ["x"],
            fixed: ["f"],
            hidden: ["h"],
            token: "secret",
            owner: "another-user",
            path: "/home/x",
            headers: { a: "b" },
            nested: { deep: true }
        });
        expect(kept).toEqual({
            input: "dem",
            name: "twdb",
            step: 3,
            index: 2,
            reason: "not_signed_in",
            system_label: "Lonestar6",
            run_id: "r9",
            host: "example.org",
            file: 1,
            datasets: ["a", "b"],
            arguments: ["x"],
            fixed: ["f"],
            hidden: ["h"]
        });
    });

    it("keeps only the listed sub-keys of secrets, problems and links", () => {
        const kept = allowedErrorDetails({
            secrets: [
                { name: "twdb", label: "TWDB", fields: ["key"], optional: false, value: "hunter2" }
            ],
            problems: [{ code: "X", message: "m", step: 1, node: "n1", trace: "t" }],
            links: [
                { setting: "s", step: 2, from: { step: 1, output: 0, label: "L", url: "u" }, id: 4 }
            ],
            defaults: {
                lexicon: "SUBSIDE",
                limits: { top: 5, evil: { nope: 1 } },
                tags: ["a", "b"]
            }
        });
        expect(kept).toEqual({
            secrets: [{ name: "twdb", label: "TWDB", fields: ["key"], optional: false }],
            problems: [{ code: "X", message: "m", step: 1, node: "n1" }],
            links: [{ setting: "s", step: 2, from: { step: 1, output: 0, label: "L" } }],
            defaults: { lexicon: "SUBSIDE", limits: { top: 5 }, tags: ["a", "b"] }
        });
    });

    it("keeps a setting's reason as text and a reused run as its id", () => {
        const kept = allowedErrorDetails({
            parameters: { nn1__problem_statement: "is required", n2__x: { raw: "object" } },
            reused_from: { n1: "run-1", n2: { run_id: "run-2", location: "/p", token: "t" } }
        });
        expect(kept).toEqual({
            parameters: { nn1__problem_statement: "is required", n2__x: "" },
            reused_from: { n1: "run-1", n2: { run_id: "run-2" } }
        });
    });

    it("reads one level of nested details with the same list", () => {
        const kept = allowedErrorDetails({
            details: { run_id: "r1", token: "t", details: { run_id: "deeper" } }
        });
        expect(kept).toEqual({ details: { run_id: "r1" } });
    });

    it("keeps the run group and contact a run-group refusal names", () => {
        const kept = allowedErrorDetails({
            code: "RUN_GROUP_NOT_MEMBER",
            message: "not a member",
            group: "adapter-ops",
            contact: "help@example.org",
            run_id: "ue_1"
        });
        expect(kept).toEqual({
            group: "adapter-ops",
            contact: "help@example.org",
            run_id: "ue_1"
        });
    });

    it("caps long strings", () => {
        const kept = allowedErrorDetails({ reason: "x".repeat(2000) });
        expect((kept?.reason as string).length).toBe(500);
    });
});
