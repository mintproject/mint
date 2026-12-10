import bodyParser from "body-parser";
import express from "express";
import cors from "cors";
import { createBullBoard } from "@bull-board/api";
import { BullAdapter } from "@bull-board/api/bullAdapter";
import { ExpressAdapter } from "@bull-board/express";
import swaggerJSDoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";

import v1ExecutionsService from "@/api/api-v1/services/executionsService";
import v1ExecutionsLocalService from "@/api/api-v1/services/executionsLocalService";
import v1RegistrationService from "@/api/api-v1/services/registrationService";
import v1ExecutionQueueService from "@/api/api-v1/services/executionQueueService";
import v1MonitorsService from "@/api/api-v1/services/monitorsService";
import v1LogsService from "@/api/api-v1/services/logsService";
import v1ThreadsService from "@/api/api-v1/services/threadsService";
import v1ModelCacheService from "@/api/api-v1/services/modelCacheService";

import Queue from "bull";

import { DOWNLOAD_TAPIS_OUTPUT_QUEUE_NAME, EXECUTION_QUEUE_NAME, REDIS_URL } from "@/config/redis";
import { PORT, VERSION } from "@/config/app";

// Import route handlers
import executionQueueRoutes from "@/api/api-v1/paths/executionQueue";
import executionsRoutes from "@/api/api-v1/paths/executions";
import executionsLocalRoutes from "@/api/api-v1/paths/executionsLocal";
import logsRoutes from "@/api/api-v1/paths/logs";
import modelCacheRoutes from "@/api/api-v1/paths/modelCache";
import monitorsRoutes from "@/api/api-v1/paths/monitors";
import registrationRoutes from "@/api/api-v1/paths/registration";
import threadsRoutes from "@/api/api-v1/paths/threads";
import apiDocComponents from "@/api/api-doc";
import { OPENAPI_SOURCES } from "@/api/openapiSources";
import tapisRouter from "@/api/api-v1/paths/tapis";
import executionEnginesRouter from "@/api/api-v1/paths/executionEngines/tapis";
import problemStatementsRouter from "@/api/api-v1/paths/problemStatements";
import unifiedExecutionRouter from "@/api/api-v1/paths/unifiedExecution";
import regionsRouter from "@/api/api-v1/paths/regions";
import adminRunGroupRouter from "@/api/api-v1/paths/adminRunGroup";
import {
    adapterForwardRouter,
    pieceSecretsRouter,
    piecesRouter,
    secretsRouter,
    spatialRouter
} from "@/api/api-v1/paths/adapterFront";
import { warnIfAdapterSecretMissing } from "@/api/api-v1/services/adapterConfig";
import { createAdapterFrontService } from "@/api/api-v1/services/adapterFrontService";
import regionsService from "@/api/api-v1/services/regionsService";
import runGroupService from "@/api/api-v1/services/runGroupService";
import { createScenarioService, defaultScenarioDeps } from "@/api/api-v1/services/scenarioService";
import { createHasuraUnifiedExecutionStore } from "@/api/api-v1/services/unifiedExecutionStore";
import executionsTapisService from "@/api/api-v1/services/executionsTapisService";
import { getConfiguration } from "./classes/mint/mint-functions";
import { modelBindingsRouter } from "./api/api-v1/paths/modelBindings";
import executionsFlowService from "@/api/api-v1/services/executionsFlowService";
import { createHasuraThreadGraphStore } from "@/api/api-v1/services/threadGraphStore";
import threadGraphRouter from "@/api/api-v1/paths/threads/graph";
import threadUpdateRouter from "@/api/api-v1/paths/threads/update";
import { createHasuraThreadModelUpdateStore } from "@/api/api-v1/services/threadModelUpdateStore";
import { createUnifiedExecutionService } from "@/api/api-v1/services/unifiedExecutionService";
import runHistoryService from "@/api/api-v1/services/runHistoryService";
import * as OpenApiValidator from "express-openapi-validator";
import fs from "fs";

// Main Express Server
const app = express();
const port = PORT;
const version = VERSION;
const dashboard_url = "/admin/queues";
const CONFIG_SERVERS = getConfiguration().openapi?.servers || [];

// Swagger-jsdoc setup
const swaggerOptions = {
    definition: {
        openapi: "3.0.0",
        info: {
            title: "Mint Ensemble Manager API",
            version: "1.0.0",
            license: {
                name: "MIT",
                url: "https://opensource.org/license/mit"
            }
        },
        servers: CONFIG_SERVERS,
        components: apiDocComponents.components
    },
    apis: OPENAPI_SOURCES
};
const swaggerSpec = swaggerJSDoc(swaggerOptions);
fs.writeFileSync("./swagger.json", JSON.stringify(swaggerSpec, null, 2));
app.use(`/${version}/ui`, swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// Setup API
app.use(bodyParser.json());
app.use(cors());

try {
    const validator = OpenApiValidator.middleware({
        apiSpec: "./swagger.json",
        validateRequests: true, // (default)
        validateResponses: true, // false by default
        // The allowlisted adapter forward (paths.adapterFront): one catch-all route.
        ignorePaths: /\/adapter(\/|$)/
    });
    app.use(validator);
} catch (error) {
    console.error(error);
}

// Apply OpenAPI validator middleware to all routes

// Register routes
app.use(`/${version}/problemStatements`, problemStatementsRouter());
app.use(`/${version}/executionQueue`, executionQueueRoutes(v1ExecutionQueueService));
app.use(`/${version}/executions`, executionsRoutes(v1ExecutionsService));
app.use(`/${version}/executionsLocal`, executionsLocalRoutes(v1ExecutionsLocalService));
app.use(`/${version}/logs`, logsRoutes(v1LogsService));
app.use(`/${version}/modelCache`, modelCacheRoutes(v1ModelCacheService));
app.use(`/${version}/monitors`, monitorsRoutes(v1MonitorsService));
app.use(`/${version}/registration`, registrationRoutes(v1RegistrationService));
app.use(`/${version}/threads`, threadsRoutes(v1ThreadsService, runHistoryService));
app.use(`/${version}/executionEngines`, executionEnginesRouter());
app.use(`/${version}/modelBindings`, modelBindingsRouter());
app.use(`/${version}/tapis`, tapisRouter());
app.use(`/${version}/regions`, regionsRouter(regionsService));
app.use(`/${version}/admin/run-group`, adminRunGroupRouter(runGroupService));
warnIfAdapterSecretMissing(console);
const adapterFrontService = createAdapterFrontService();
app.use(`/${version}/spatial`, spatialRouter(adapterFrontService));
app.use(`/${version}/secrets`, secretsRouter(adapterFrontService));
app.use(`/${version}/piece-secrets`, pieceSecretsRouter(adapterFrontService));
app.use(`/${version}/etl-pieces`, piecesRouter(adapterFrontService));
app.use(`/${version}/adapter`, adapterForwardRouter(adapterFrontService));
const unifiedExecutionStore = createHasuraUnifiedExecutionStore();
const unifiedExecutionService = createUnifiedExecutionService(
    {
        local: v1ExecutionsLocalService,
        wings: v1ExecutionsService,
        tapis: executionsTapisService
    },
    {
        store: unifiedExecutionStore,
        flows: executionsFlowService,
        graphs: createHasuraThreadGraphStore(),
        modelUpdates: createHasuraThreadModelUpdateStore()
    }
);
app.use(`/${version}/threads`, threadGraphRouter(unifiedExecutionService));
app.use(`/${version}/threads`, threadUpdateRouter(unifiedExecutionService));
app.use(
    `/${version}/plans`,
    unifiedExecutionRouter(
        unifiedExecutionService,
        createScenarioService(defaultScenarioDeps(unifiedExecutionService, unifiedExecutionStore))
    )
);

// Setup Error Handler
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err, req, res, next) => {
    // format error
    res.status(err.status || 500).json({
        message: err.message,
        errors: err.errors
    });
});

// Setup Queue
const executionQueue = new Queue(EXECUTION_QUEUE_NAME, REDIS_URL);
const downloadTapisOutputQueue = new Queue(DOWNLOAD_TAPIS_OUTPUT_QUEUE_NAME, REDIS_URL);

// Setup Bull Dashboard
const serverAdapter = new ExpressAdapter();
serverAdapter.setBasePath(dashboard_url);

createBullBoard({
    queues: [new BullAdapter(executionQueue), new BullAdapter(downloadTapisOutputQueue)],
    serverAdapter: serverAdapter
});

app.use(dashboard_url, serverAdapter.getRouter());

// Express start
app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
});
