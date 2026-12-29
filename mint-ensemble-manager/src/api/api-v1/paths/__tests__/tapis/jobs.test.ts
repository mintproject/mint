import request from "supertest";
import express from "express";
import { validatedApp } from "@/test/validatedApp";
import jobsRouter from "../../tapis/jobs";
import jobsService from "@/api/api-v1/services/tapis/jobsService";

// Mock the jobsService
jest.mock("@/api/api-v1/services/tapis/jobsService");

// Mock getConfiguration
jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({
        tapis: {
            baseUrl: "https://test.tapis.io",
            tenant: "test-tenant"
        }
    })
}));

describe("Tapis Jobs Router", () => {
    let app: express.Application;

    beforeEach(() => {
        app = validatedApp((app) => app.use("/tapis/jobs", jobsRouter()), "");
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe("POST /tapis/jobs", () => {
        it("should return 200 with success message when job is submitted successfully", async () => {
            // Arrange
            const mockJob = "test-job-id";
            const mockAuth = "Bearer test-token";
            const mockJobData = { name: "test-job", appId: "test-app", appVersion: "1.0" };

            (jobsService.submitJob as jest.Mock).mockResolvedValue(mockJob);

            // Act
            const response = await request(app)
                .post("/tapis/jobs")
                .set("Authorization", mockAuth)
                .send(mockJobData)
                .expect(200);

            // Assert
            expect(response.body).toEqual({
                message: "Job submitted",
                job_id: mockJob
            });
            expect(jobsService.submitJob).toHaveBeenCalledTimes(1);
            expect(jobsService.submitJob).toHaveBeenCalledWith(mockJobData, mockAuth);
        });

        it("should return 500 when service throws an exception", async () => {
            // Arrange
            const errorMessage = "Failed to submit job";
            (jobsService.submitJob as jest.Mock).mockRejectedValue(new Error(errorMessage));

            // Act
            const response = await request(app)
                .post("/tapis/jobs")
                .send({ name: "test-job", appId: "test-app", appVersion: "1.0" })
                .expect(500);

            // Assert
            expect(response.body).toEqual({
                message: errorMessage
            });
            expect(jobsService.submitJob).toHaveBeenCalledTimes(1);
        });
    });

    describe("GET /tapis/jobs/:id", () => {
        it("should return 200 with job status when job is found", async () => {
            // Arrange
            const mockJobStatus = ["test-job-id"];
            const mockAuth = "Bearer test-token";
            const jobId = "test-job-id";

            (jobsService.get as jest.Mock).mockResolvedValue(mockJobStatus);

            // Act
            const response = await request(app)
                .get(`/tapis/jobs/${jobId}`)
                .set("Authorization", mockAuth)
                .expect(200);

            // Assert
            expect(response.body).toEqual({
                message: "Job Status"
            });
            expect(jobsService.get).toHaveBeenCalledTimes(1);
            expect(jobsService.get).toHaveBeenCalledWith(jobId, mockAuth);
        });

        it("should return 500 when service throws an exception", async () => {
            // Arrange
            const errorMessage = "Failed to get job status";

            (jobsService.get as jest.Mock).mockRejectedValue(new Error(errorMessage));

            // Act
            const response = await request(app).get("/tapis/jobs/test-job-id").expect(500);

            // Assert
            expect(response.body).toEqual({
                message: errorMessage
            });
            expect(jobsService.get).toHaveBeenCalledTimes(1);
        });
    });

    describe("Router Integration", () => {
        it("answers 405 for a method the spec does not list", async () => {
            await request(app).get("/tapis/jobs").expect(405);
            await request(app).put("/tapis/jobs/test-id").expect(405);
        });
    });
});
