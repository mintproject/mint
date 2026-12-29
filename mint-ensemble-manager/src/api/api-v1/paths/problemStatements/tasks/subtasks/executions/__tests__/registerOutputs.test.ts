import request from "supertest";
import express from "express";
import { validatedApp } from "@/test/validatedApp";
import { executionsRouter } from "../index";
import executionOutputsService from "@/api/api-v1/services/tapis/executionOutputsService";
import { requireThreadAccess } from "@/api/api-v1/services/threadAccess";
import { threadFromGQL } from "@/classes/graphql/graphql_adapter";
import {
    BadRequestError,
    ForbiddenError,
    NoOutputsDeclaredError,
    NotFoundError
} from "@/classes/common/errors";

jest.mock("@/api/api-v1/services/tapis/executionOutputsService");
jest.mock("@/classes/graphql/graphql_functions_v2");
jest.mock("@/api/api-v1/services/threadAccess");
jest.mock("@/classes/graphql/graphql_adapter");
jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({})
}));

const AUTH = "Bearer test-token";
// The path the server serves: this router hangs under problem statements, tasks and subtasks.
const EXECUTIONS = "/problemStatements/ps-1/tasks/task-1/subtasks/subtask-1/executions";
const URL = `${EXECUTIONS}/execution-1/outputs`;

describe("POST /executions/:executionId/outputs", () => {
    let app: express.Application;

    beforeEach(() => {
        app = validatedApp((app) => {
            app.use(
                "/problemStatements/:problemStatementId/tasks/:taskId/subtasks/:subtaskId/executions",
                executionsRouter()
            );
        }, "");
        // A caller with Edit on a subtask that ran execution-1.
        (requireThreadAccess as jest.Mock).mockResolvedValue({
            thread: {
                id: "subtask-1",
                thread_models: [{ executions: [{ execution: { id: "execution-1" } }] }]
            },
            caller: "alice",
            token: "test-token"
        });
        (threadFromGQL as jest.Mock).mockReturnValue({
            id: "subtask-1",
            dataset_id: "dataset-1",
            permissions: []
        });
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it("answers 422 NO_OUTPUTS_DECLARED when the model configuration declares no output", async () => {
        (executionOutputsService.registerOutputs as jest.Mock).mockRejectedValue(
            new NoOutputsDeclaredError()
        );

        const response = await request(app).post(URL).set("Authorization", AUTH).expect(422);

        expect(response.body).toEqual({
            code: "NO_OUTPUTS_DECLARED",
            message:
                "This model configuration declares no outputs. Promote a file from the execution first."
        });
    });

    it("keeps 404 for an execution that does not exist", async () => {
        (executionOutputsService.registerOutputs as jest.Mock).mockRejectedValue(
            new NotFoundError("Execution not found")
        );

        const response = await request(app).post(URL).set("Authorization", AUTH).expect(404);

        expect(response.body.message).toBe("Execution not found");
    });

    it("keeps 400 for an execution that did not succeed", async () => {
        (executionOutputsService.registerOutputs as jest.Mock).mockRejectedValue(
            new BadRequestError("Execution is not successful")
        );

        const response = await request(app).post(URL).set("Authorization", AUTH).expect(400);

        expect(response.body.message).toBe("Execution is not successful");
    });

    it("answers 403 and publishes nothing when the caller may only view the subtask", async () => {
        (requireThreadAccess as jest.Mock).mockRejectedValue(
            new ForbiddenError("You may not publish this subtask's outputs")
        );

        const response = await request(app).post(URL).set("Authorization", AUTH).expect(403);

        expect(response.body.message).toBe("You may not publish this subtask's outputs");
        expect(executionOutputsService.registerOutputs).not.toHaveBeenCalled();
    });

    it("answers 404 when the caller cannot read the subtask, as for a missing one", async () => {
        (requireThreadAccess as jest.Mock).mockRejectedValue(new NotFoundError("Thread not found"));

        const response = await request(app).post(URL).set("Authorization", AUTH).expect(404);

        expect(response.body.message).toBe("Thread not found");
        expect(executionOutputsService.registerOutputs).not.toHaveBeenCalled();
    });

    it("answers 404 and publishes nothing for an execution of another subtask", async () => {
        const response = await request(app)
            .post(`${EXECUTIONS}/execution-of-someone-else/outputs`)
            .set("Authorization", AUTH)
            .expect(404);

        expect(response.body.message).toBe("Execution not found in this subtask");
        expect(executionOutputsService.registerOutputs).not.toHaveBeenCalled();
    });

    it("answers 200 with the results when the execution publishes", async () => {
        (executionOutputsService.registerOutputs as jest.Mock).mockResolvedValue([
            { resource: { id: "r1", url: "https://data.test/r1" } }
        ]);

        const response = await request(app).post(URL).set("Authorization", AUTH).expect(200);

        expect(response.body).toEqual([{ resource: { id: "r1", url: "https://data.test/r1" } }]);
    });
});
