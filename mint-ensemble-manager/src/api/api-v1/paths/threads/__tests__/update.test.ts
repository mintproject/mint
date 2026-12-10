import request from "supertest";
import express from "express";
import updateRouter from "../update";
import { ForbiddenError, UnifiedExecutionError } from "@/classes/common/errors";

function app(service: Parameters<typeof updateRouter>[0]) {
    const server = express();
    server.use(express.json());
    server.use("/threads", updateRouter(service));
    return server;
}

describe("the model update routes", () => {
    afterEach(() => jest.restoreAllMocks());

    it("previews with GET and passes the thread, the model and the token", async () => {
        const previewThreadModelUpdate = jest.fn().mockResolvedValue({ update: null });
        const response = await request(app({ previewThreadModelUpdate }))
            .get("/threads/t1/models/tm1/update")
            .set("Authorization", "Bearer tok");
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ update: null });
        expect(previewThreadModelUpdate).toHaveBeenCalledWith("t1", "tm1", "Bearer tok");
        expect(response.headers["cache-control"]).toBe("private, no-store");
    });

    it("updates with POST and sends the body on", async () => {
        const updateThreadModel = jest.fn().mockResolvedValue({ thread_model_id: "tm1", gaps: [] });
        const response = await request(app({ updateThreadModel }))
            .post("/threads/t1/models/tm1/update")
            .set("Authorization", "Bearer tok")
            .send({ to: "new", plan_hash: "h", confirmed: true });
        expect(response.status).toBe(200);
        expect(updateThreadModel).toHaveBeenCalledWith(
            "t1",
            "tm1",
            { to: "new", plan_hash: "h", confirmed: true },
            "Bearer tok"
        );
    });

    it.each([
        [404, "THREAD_MODEL_NOT_FOUND"],
        [403, "UPDATE_TARGET_FORBIDDEN"],
        [409, "UPDATE_TARGET_CHANGED"],
        [409, "THREAD_RUN_ACTIVE"],
        [409, "PLAN_CHANGED"],
        [409, "CONFIRMATION_REQUIRED"]
    ])("sends %s %s as {message, code}", async (status, code) => {
        const updateThreadModel = jest
            .fn()
            .mockRejectedValue(new UnifiedExecutionError(status, "Refused", code));
        const response = await request(app({ updateThreadModel }))
            .post("/threads/t1/models/tm1/update")
            .send({ to: "new", plan_hash: "h" });
        expect(response.status).toBe(status);
        expect(response.body).toEqual({ message: "Refused", code });
    });

    it("sends a read-only caller's refusal as 403", async () => {
        const updateThreadModel = jest
            .fn()
            .mockRejectedValue(new ForbiddenError("You may not change this thread"));
        const response = await request(app({ updateThreadModel }))
            .post("/threads/t1/models/tm1/update")
            .send({ to: "new", plan_hash: "h" });
        expect(response.status).toBe(403);
    });

    it("sends a fixed message for an unexpected failure", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        const previewThreadModelUpdate = jest
            .fn()
            .mockRejectedValue(new Error("ECONNREFUSED 10.0.0.5"));
        const response = await request(app({ previewThreadModelUpdate })).get(
            "/threads/t1/models/tm1/update"
        );
        expect(response.status).toBe(500);
        expect(JSON.stringify(response.body)).not.toContain("ECONNREFUSED");
    });
});
