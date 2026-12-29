import { readFileSync } from "fs";
import { resolve } from "path";
import { chainOfThread, modelingAccess, ModelingAccess } from "./modelingAccess";

interface CaseLevel {
    owner: string | null;
    grants: { user_id: string; read: boolean; write: boolean }[];
}

interface AccessCase {
    name: string;
    actor: string;
    problem_statement: CaseLevel;
    task: CaseLevel;
    thread: CaseLevel;
    expect: ModelingAccess;
}

// The same table the metadata tests and the UI's helper run.
const CASES = resolve(
    __dirname,
    "../../../../../graphql_engine/tests/fixtures/modeling_access_cases.json"
);
const cases: AccessCase[] = JSON.parse(readFileSync(CASES, "utf8")).cases;

describe("modelingAccess", () => {
    it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
        const chain = {
            problem_statement: c.problem_statement,
            task: c.task,
            thread: c.thread
        };
        expect(modelingAccess(chain, c.actor)).toEqual(c.expect);
    });

    it("gives nothing without a user", () => {
        const owned = { owner: "olive", grants: [{ user_id: "*", read: true, write: true }] };
        const access = modelingAccess({ problem_statement: owned }, undefined);
        expect(access.problem_statement.read).toBe(false);
        expect(access.thread.write).toBe(false);
    });

    it("reads the chain from a thread row with its ancestors", () => {
        const chain = chainOfThread({
            owner_username: "alice",
            permissions: [],
            task: {
                owner_username: "olive",
                permissions: [],
                problem_statement: {
                    owner_username: "olive",
                    permissions: [{ user_id: "alice", read: true, write: true }]
                }
            }
        });
        expect(modelingAccess(chain, "alice").thread).toEqual({
            read: true,
            write: true,
            delete: true
        });
        expect(modelingAccess(chain, "mallory").thread.read).toBe(false);
    });

    it("treats an ancestor the caller cannot read as granting nothing", () => {
        const chain = chainOfThread({
            owner_username: "olive",
            permissions: [{ user_id: "alice", read: true, write: false }],
            task: null
        });
        expect(modelingAccess(chain, "alice").thread).toEqual({
            read: true,
            write: false,
            delete: false
        });
    });
});
