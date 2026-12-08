import problemStatementsService from "./problemStatementsService";
import tasksService from "./tasksService";
import subTasksService from "./subTasksService";
import { addProblemStatement, addTask, addThread } from "@/classes/graphql/graphql_functions";
import { usernameFromToken } from "@/utils/authUtils";
import { UnauthorizedError } from "@/classes/common/errors";

jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({})
}));
jest.mock("@/utils/authUtils", () => ({
    ...jest.requireActual("@/utils/authUtils"),
    usernameFromToken: jest.fn()
}));
jest.mock("@/classes/graphql/graphql_functions", () => ({
    addProblemStatement: jest.fn().mockResolvedValue("ps-1"),
    addTask: jest.fn().mockResolvedValue("task-1"),
    addThread: jest.fn().mockResolvedValue("thread-1"),
    getTask: jest.fn().mockResolvedValue({ id: "task-1", problem_statement_id: "ps-1" })
}));
jest.mock("@/classes/graphql/graphql_functions_v2", () => ({
    getProblemStatement: jest.fn().mockResolvedValue({
        id: "ps-1",
        name: "ps",
        start_date: "2024-01-01",
        end_date: "2024-12-31",
        region_id: "region-1",
        events: [],
        permissions: [],
        tasks: []
    }),
    checkVariableExistsById: jest.fn().mockResolvedValue(true),
    checkRegionExistsById: jest.fn().mockResolvedValue(true)
}));

type ProblemStatementInput = Parameters<typeof problemStatementsService.createProblemStatement>[0];
type TaskInput = Parameters<typeof tasksService.createTask>[1];
type ThreadInput = Parameters<typeof subTasksService.createSubtask>[2];

const TOKEN = "some-token";
const AUTH = `Bearer ${TOKEN}`;
const SHARED = [{ read: true, write: true, execute: true, owner: false, userid: "*" }];
const dates = { start_date: new Date("2024-01-01"), end_date: new Date("2024-12-31") };
const statement = () => ({ name: "ps", regionid: "region-1", dates }) as ProblemStatementInput;
const task = () =>
    ({
        name: "t",
        problem_statement_id: "ps-1",
        response_variables: [],
        driving_variables: [],
        dates
    }) as TaskInput;
const thread = () =>
    ({
        name: "th",
        task_id: "task-1",
        driving_variables: [],
        response_variables: [],
        dates
    }) as ThreadInput;

// docs/design/2026-12-07-problem-statement-sharing.md, section 6.
describe("creating problem statements, tasks and threads", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (usernameFromToken as jest.Mock).mockResolvedValue("alice");
    });

    it("writes no grant by default: the item is private to its owner", async () => {
        await problemStatementsService.createProblemStatement(statement(), AUTH);
        await tasksService.createTask("ps-1", task(), AUTH);
        await subTasksService.createSubtask("ps-1", "task-1", thread(), AUTH);
        expect((addProblemStatement as jest.Mock).mock.calls[0][0].permissions).toEqual([]);
        expect((addTask as jest.Mock).mock.calls[0][1].permissions).toEqual([]);
        expect((addThread as jest.Mock).mock.calls[0][1].permissions).toEqual([]);
    });

    it("writes as the caller, so the database makes them the owner", async () => {
        await problemStatementsService.createProblemStatement(statement(), AUTH);
        await tasksService.createTask("ps-1", task(), AUTH);
        await subTasksService.createSubtask("ps-1", "task-1", thread(), AUTH);
        expect((addProblemStatement as jest.Mock).mock.calls[0][1]).toBe(TOKEN);
        expect((addTask as jest.Mock).mock.calls[0][2]).toBe(TOKEN);
        expect((addThread as jest.Mock).mock.calls[0][2]).toBe(TOKEN);
    });

    it("names the verified caller in every CREATE event, never system", async () => {
        await problemStatementsService.createProblemStatement(statement(), AUTH);
        await tasksService.createTask("ps-1", task(), AUTH);
        await subTasksService.createSubtask("ps-1", "task-1", thread(), AUTH);
        for (const [mock, index] of [
            [addProblemStatement, 0],
            [addTask, 1],
            [addThread, 1]
        ] as const) {
            expect((mock as jest.Mock).mock.calls[0][index].events).toEqual([
                expect.objectContaining({ event: "CREATE", userid: "alice" })
            ]);
        }
        expect(usernameFromToken).toHaveBeenCalledWith(TOKEN);
    });

    it("uses the supplied grants, id and ifAbsent", async () => {
        await problemStatementsService.createProblemStatement(statement(), AUTH, {
            permissions: SHARED,
            id: "ps-x",
            ifAbsent: true
        });
        const [info, , options] = (addProblemStatement as jest.Mock).mock.calls[0];
        expect(info.permissions).toEqual(SHARED);
        expect(options).toMatchObject({ id: "ps-x", ifAbsent: true });
    });

    it("writes with the service credentials only when asked, leaving the row without an owner", async () => {
        await problemStatementsService.createProblemStatement(statement(), AUTH, {
            asService: true
        });
        await tasksService.createTask("ps-1", task(), AUTH, { asService: true });
        expect((addProblemStatement as jest.Mock).mock.calls[0][1]).toBeUndefined();
        expect((addTask as jest.Mock).mock.calls[0][2]).toBeUndefined();
    });

    it("creates a task with its thread as the caller", async () => {
        await tasksService.createTaskWithThread("ps-1", task(), thread(), AUTH);
        const [, createdTask, token] = (addTask as jest.Mock).mock.calls[0];
        expect(token).toBe(TOKEN);
        expect(createdTask.events[0]).toMatchObject({ event: "CREATE", userid: "alice" });
        expect(createdTask.permissions).toEqual([]);
        expect((addThread as jest.Mock).mock.calls[0][2]).toBe(TOKEN);
    });

    it("refuses a create without a verified token, and writes nothing", async () => {
        (usernameFromToken as jest.Mock).mockRejectedValue(
            new UnauthorizedError("Invalid or unverifiable token")
        );
        await expect(
            problemStatementsService.createProblemStatement(statement(), AUTH)
        ).rejects.toThrow(UnauthorizedError);
        await expect(tasksService.createTask("ps-1", task(), AUTH)).rejects.toThrow(
            UnauthorizedError
        );
        await expect(
            subTasksService.createSubtask("ps-1", "task-1", thread(), AUTH)
        ).rejects.toThrow(UnauthorizedError);
        await expect(
            problemStatementsService.createProblemStatement(statement(), "")
        ).rejects.toThrow(UnauthorizedError);
        expect(addProblemStatement).not.toHaveBeenCalled();
        expect(addTask).not.toHaveBeenCalled();
        expect(addThread).not.toHaveBeenCalled();
    });
});
