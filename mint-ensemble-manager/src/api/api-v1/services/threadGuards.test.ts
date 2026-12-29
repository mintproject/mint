/**
 * Every service entry point that reads or changes a thread with the service's own
 * credentials asks requireThreadAccess first, for the right access, and stops there when
 * the caller is refused. The guard itself is tested in threadAccess.test.ts.
 */
import { requireThreadAccess } from "./threadAccess";
import { getTask, getThread } from "@/classes/graphql/graphql_functions";
import { getThread as getThreadV2 } from "@/classes/graphql/graphql_functions_v2";
import { usernameFromToken } from "@/utils/authUtils";
import { ForbiddenError, NotFoundError } from "@/classes/common/errors";
import executionsService from "./executionsService";
import executionsLocalService from "./executionsLocalService";
import monitorsService from "./monitorsService";
import registrationService from "./registrationService";
import executionsTapisService from "./executionsTapisService";
import subTasksService from "./subTasksService";

jest.mock("./threadAccess", () => ({ requireThreadAccess: jest.fn() }));
jest.mock("@/utils/authUtils", () => ({
    ...jest.requireActual("@/utils/authUtils"),
    usernameFromToken: jest.fn()
}));
// The Keycloak adapter reads the configuration when it loads.
jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({}),
    fetchMintConfig: jest.fn().mockResolvedValue({})
}));
jest.mock("@/classes/graphql/graphql_functions");
jest.mock("@/classes/graphql/graphql_functions_v2");
jest.mock("@/classes/tapis/adapters/TapisExecutionService");

const TOKEN = "caller-token";
const AUTH = `Bearer ${TOKEN}`;
const THREAD = "thread-1";
const RUN_REFUSAL = "You may not run models in this thread";
const threadmodel = { thread_id: THREAD, model_id: "model-1" } as never;

type Access = "read" | "write";
const entryPoints: Array<[string, () => Promise<unknown>, Access, string?]> = [
    [
        "executionsService.submitExecution",
        () => executionsService.submitExecution(threadmodel, AUTH),
        "write",
        RUN_REFUSAL
    ],
    [
        "executionsLocalService.submitExecution",
        () => executionsLocalService.submitExecution(threadmodel, AUTH),
        "write",
        RUN_REFUSAL
    ],
    [
        "executionsLocalService.deleteExecutionCache",
        () => executionsLocalService.deleteExecutionCache(threadmodel, AUTH),
        "write"
    ],
    [
        "monitorsService.submitMonitor",
        () => monitorsService.submitMonitor(threadmodel, AUTH),
        "write"
    ],
    ["monitorsService.fetchRunStatus", () => monitorsService.fetchRunStatus(THREAD, AUTH), "read"],
    [
        "registrationService.registerExecutionOutputs",
        () => registrationService.registerExecutionOutputs(threadmodel, AUTH),
        "write"
    ],
    [
        "executionsTapisService.submitExecution",
        () => executionsTapisService.submitExecution(threadmodel, AUTH),
        "write",
        RUN_REFUSAL
    ],
    [
        "executionsTapisService.compositeModelContext",
        () => executionsTapisService.compositeModelContext(threadmodel, AUTH),
        "read"
    ],
    [
        "executionsTapisService.buildCompositeWorkflowModelTask",
        () => executionsTapisService.buildCompositeWorkflowModelTask(threadmodel, "wf/path", AUTH),
        "write",
        RUN_REFUSAL
    ],
    [
        "subTasksService.addModels",
        () => subTasksService.addModels(THREAD, ["model-1"], AUTH),
        "write"
    ],
    ["subTasksService.addData", () => subTasksService.addData(THREAD, {} as never, AUTH), "write"],
    [
        "subTasksService.addParameters",
        () => subTasksService.addParameters(THREAD, {} as never, AUTH),
        "write"
    ],
    [
        "subTasksService.setupModelConfigurationAndBindings",
        () => subTasksService.setupModelConfigurationAndBindings(THREAD, {} as never, AUTH),
        "write"
    ],
    ["subTasksService.getBlueprint", () => subTasksService.getBlueprint(THREAD, AUTH), "read"],
    [
        "subTasksService.submitSubtask",
        () => subTasksService.submitSubtask(THREAD, "model-1", AUTH),
        "write",
        RUN_REFUSAL
    ]
];

afterEach(() => {
    jest.clearAllMocks();
});

describe.each(entryPoints)("%s", (_name, call, access, refusal) => {
    it(`asks for ${access} access to the thread with the caller's header`, async () => {
        (requireThreadAccess as jest.Mock).mockRejectedValue(new ForbiddenError("refused"));

        await call().catch(() => undefined);

        const expected: unknown[] = [THREAD, AUTH, access];
        if (refusal) expected.push(refusal);
        expect((requireThreadAccess as jest.Mock).mock.calls[0]).toEqual(expected);
    });

    it("stops when refused, before the service's own credentials read the thread", async () => {
        const refused =
            access === "write"
                ? new ForbiddenError("refused")
                : new NotFoundError("Thread not found");
        (requireThreadAccess as jest.Mock).mockRejectedValue(refused);

        await expect(call()).rejects.toBe(refused);

        expect(getThread).not.toHaveBeenCalled();
        expect(getThreadV2).not.toHaveBeenCalled();
    });
});

describe("subTasksService.getSubtasksByTaskId", () => {
    it("reads the task with the caller's token", async () => {
        (usernameFromToken as jest.Mock).mockResolvedValue("alice");
        (getTask as jest.Mock).mockResolvedValue({ problem_statement_id: "ps-1", threads: {} });

        await subTasksService.getSubtasksByTaskId("ps-1", "task-1", AUTH);

        expect(getTask).toHaveBeenCalledWith("task-1", TOKEN);
    });

    it("answers 404 when the caller cannot see the task", async () => {
        (usernameFromToken as jest.Mock).mockResolvedValue("stranger");
        (getTask as jest.Mock).mockResolvedValue(null);

        await expect(
            subTasksService.getSubtasksByTaskId("ps-1", "task-1", AUTH)
        ).rejects.toMatchObject({
            statusCode: 404
        });
    });

    it("answers 401 for a token that does not verify, and reads nothing", async () => {
        const { UnauthorizedError } = jest.requireActual("@/classes/common/errors");
        (usernameFromToken as jest.Mock).mockRejectedValue(new UnauthorizedError("bad token"));

        await expect(
            subTasksService.getSubtasksByTaskId("ps-1", "task-1", AUTH)
        ).rejects.toMatchObject({
            statusCode: 401
        });
        expect(getTask).not.toHaveBeenCalled();
    });
});
