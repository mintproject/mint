import threadsService, { CreateThreadRequest } from "./threadsService";
import {
    addProblemStatement,
    addTask,
    addThread,
    getProblemStatement,
    getThreadV2
} from "@/classes/graphql/graphql_functions";
import { getThread as getThreadAsCaller } from "@/classes/graphql/graphql_functions_v2";
import { usernameFromToken } from "@/utils/authUtils";
import { UnauthorizedError } from "@/classes/common/errors";

jest.mock("@/utils/authUtils", () => ({
    ...jest.requireActual("@/utils/authUtils"),
    usernameFromToken: jest.fn()
}));
jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({}),
    fetchMintConfig: jest.fn().mockResolvedValue({ graphql: { username: "u", password: "p" } })
}));
jest.mock("@/config/keycloak-adapter", () => ({
    KeycloakAdapter: { signIn: jest.fn(), getAccessToken: jest.fn().mockReturnValue("svc") }
}));
// Stop right after the three creates: the model lookup that follows is not under test.
jest.mock("@/config/graphql", () => ({
    GraphQL: {
        instanceUsingAccessToken: jest.fn().mockReturnValue({
            query: jest.fn().mockRejectedValue(new Error("stop after the creates"))
        })
    }
}));
jest.mock("@/classes/graphql/graphql_functions", () => ({
    addProblemStatement: jest.fn().mockResolvedValue("ps-1"),
    addTask: jest.fn().mockResolvedValue("task-1"),
    addThread: jest.fn().mockResolvedValue("thread-1"),
    getProblemStatement: jest.fn(),
    getTask: jest.fn(),
    getRegionDetails: jest.fn().mockResolvedValue({ id: "r1" }),
    getThreadV2: jest.fn().mockResolvedValue({ id: "thread-1" })
}));
jest.mock("@/classes/graphql/graphql_functions_v2", () => ({ getThread: jest.fn() }));

const TOKEN = "caller-token";
const AUTH = `Bearer ${TOKEN}`;
const period = { from: "2024-01-01", to: "2024-12-31" };
const request = (): CreateThreadRequest => ({
    problem_statement: { name: "ps", regionid: "r1", time_period: period },
    task: { name: "t", regionid: "r1", indicatorid: "v" },
    thread: { modelid: "m", datasets: {}, parameters: {} }
});

describe("the legacy thread endpoints act as the caller", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (usernameFromToken as jest.Mock).mockResolvedValue("alice");
    });

    it("creates the problem statement, task and thread as the caller, with no grants", async () => {
        await expect(threadsService.createThread(request(), AUTH)).rejects.toThrow(
            "stop after the creates"
        );
        const [ps, psToken] = (addProblemStatement as jest.Mock).mock.calls[0];
        const [, task, taskToken] = (addTask as jest.Mock).mock.calls[0];
        const [, thread, threadToken] = (addThread as jest.Mock).mock.calls[0];
        expect([psToken, taskToken, threadToken]).toEqual([TOKEN, TOKEN, TOKEN]);
        for (const item of [ps, task, thread]) {
            expect(item.permissions).toEqual([]);
            expect(item.events).toEqual([
                expect.objectContaining({ event: "CREATE", userid: "alice" })
            ]);
        }
    });

    it("reads an existing problem statement as the caller and stops when they cannot", async () => {
        (getProblemStatement as jest.Mock).mockResolvedValue(null);
        const body = request();
        body.problem_statement = { id: "ps-theirs" };
        await expect(threadsService.createThread(body, AUTH)).resolves.toEqual({
            result: "error",
            message: "Problem statement not found"
        });
        expect(getProblemStatement).toHaveBeenCalledWith("ps-theirs", TOKEN);
        expect(addTask).not.toHaveBeenCalled();
        expect(addThread).not.toHaveBeenCalled();
    });

    it("refuses to create without a verified token", async () => {
        (usernameFromToken as jest.Mock).mockRejectedValue(new UnauthorizedError("no"));
        await expect(threadsService.createThread(request(), AUTH)).rejects.toThrow(
            UnauthorizedError
        );
        await expect(threadsService.createThread(request(), undefined)).rejects.toThrow(
            UnauthorizedError
        );
        expect(addProblemStatement).not.toHaveBeenCalled();
    });

    it("returns a thread only to a caller who can read it", async () => {
        (getThreadAsCaller as jest.Mock).mockResolvedValue(null);
        await expect(threadsService.getThread("thread-1", AUTH)).resolves.toBeUndefined();
        expect(getThreadV2).not.toHaveBeenCalled();

        (getThreadAsCaller as jest.Mock).mockResolvedValue({ id: "thread-1" });
        await expect(threadsService.getThread("thread-1", AUTH)).resolves.toEqual({
            id: "thread-1"
        });
        expect(getThreadAsCaller).toHaveBeenCalledWith("thread-1", TOKEN);
    });

    it("refuses to read a thread without a token", async () => {
        await expect(threadsService.getThread("thread-1", undefined)).rejects.toThrow(
            UnauthorizedError
        );
        expect(getThreadV2).not.toHaveBeenCalled();
    });
});
