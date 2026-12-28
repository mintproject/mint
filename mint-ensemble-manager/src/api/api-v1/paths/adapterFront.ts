import { Router, type Response } from "express";
import { UnifiedExecutionError } from "@/classes/common/errors";
import type { AdapterAnswer, AdapterFrontService } from "@/api/api-v1/services/adapterFrontService";

function sendError(res: Response, error: unknown) {
    if (error instanceof UnifiedExecutionError) {
        return res.status(error.statusCode).json({
            message: error.message,
            code: error.code,
            details: error.details
        });
    }
    // Never echo the request: the secret routes carry credential values.
    console.error("Adapter front route failed:", error instanceof Error ? error.message : "error");
    return res.status(502).json({ message: "The SVO adapter request failed" });
}

/**
 * @openapi
 * /spatial/layers:
 *   get:
 *     summary: Known backend spatial sources for ETL and map selection.
 *     description: >
 *       Served by the SVO adapter, which is not called by the browser. A public
 *       reference list; no token is needed.
 *     operationId: listSpatialLayers
 *     responses:
 *       200:
 *         description: The layers.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *               properties:
 *                 layers:
 *                   type: array
 *                   items:
 *                     type: object
 *                     additionalProperties: true
 *       default:
 *         description: The adapter is not configured or could not be reached.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 */
export function spatialRouter(service: AdapterFrontService) {
    const router = Router();

    router.get("/layers", async (req, res) => {
        try {
            const result = await service.spatialLayers(req.headers.authorization);
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    return router;
}

/**
 * @openapi
 * /secrets:
 *   get:
 *     summary: List the caller's own secrets.
 *     description: >
 *       Names, field names and dates. Never values. The SVO adapter checks the
 *       token and returns only the caller's own secrets.
 *     operationId: listUserSecrets
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     responses:
 *       200:
 *         description: The caller's secrets.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 additionalProperties: true
 *       default:
 *         description: Refused, or the adapter could not be reached.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 * /secrets/{name}:
 *   put:
 *     summary: Store or replace one of the caller's own secrets.
 *     description: >
 *       Returns names and dates, never values. Refused with 409 while the caller
 *       has a run in progress.
 *     operationId: putUserSecret
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *             properties:
 *               fields:
 *                 type: object
 *                 additionalProperties:
 *                   type: string
 *     responses:
 *       200:
 *         description: The stored secret's name, field names and dates.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       default:
 *         description: Refused, or the adapter could not be reached.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 *   delete:
 *     summary: Delete one of the caller's own secrets.
 *     operationId: deleteUserSecret
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: The deleted secret's name, field names and dates.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *       default:
 *         description: Refused (404 when there is none by that name), or the adapter could not be reached.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnifiedExecutionError'
 */
export function secretsRouter(service: AdapterFrontService) {
    const router = Router();
    // A response that names someone's secrets is never cached.
    router.use((_req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });

    router.get("/", async (req, res) => {
        try {
            return res.status(200).json(await service.listSecrets(req.headers.authorization));
        } catch (error) {
            return sendError(res, error);
        }
    });

    router.put("/:name", async (req, res) => {
        try {
            const result = await service.putSecret(
                req.params.name,
                req.body,
                req.headers.authorization
            );
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    router.delete("/:name", async (req, res) => {
        try {
            const result = await service.deleteSecret(req.params.name, req.headers.authorization);
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    return router;
}

/** Relay the adapter's answer as it came: status, `Retry-After` and body. */
function relay(res: Response, answer: AdapterAnswer) {
    if (answer.retryAfter) res.set("Retry-After", answer.retryAfter);
    return res.status(answer.status).type("application/json").send(answer.body);
}

/**
 * @openapi
 * /etl-pieces/from-repository:
 *   post:
 *     summary: Register an ETL piece from a pinned commit of a public repository.
 *     description: >
 *       With `dry_run` true it previews what would be stored. Served by the SVO
 *       adapter with the caller's own token; the adapter's status codes, error
 *       bodies and `Retry-After` are returned as they came.
 *     operationId: registerPieceFromRepository
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 * /etl-pieces/approvals:
 *   get:
 *     summary: The pieces the caller may review or approve.
 *     operationId: listPieceApprovals
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 * /etl-pieces/{specId}/approval:
 *   get:
 *     summary: One piece's approval state and source.
 *     operationId: getPieceApproval
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: specId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *   put:
 *     summary: Approve a piece (with the hash that was shown) or withdraw its approval.
 *     operationId: setPieceApproval
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: specId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 */
export function piecesRouter(service: AdapterFrontService) {
    const router = Router();
    router.use((_req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });

    router.post("/from-repository", async (req, res) =>
        relay(res, await service.registerPiece(req.body, req.headers.authorization))
    );
    // Static before the parameterised route below.
    router.get("/approvals", async (req, res) =>
        relay(res, await service.listPieceApprovals(req.headers.authorization))
    );
    router.get("/:specId/approval", async (req, res) =>
        relay(res, await service.getPieceApproval(req.params.specId, req.headers.authorization))
    );
    router.put("/:specId/approval", async (req, res) =>
        relay(
            res,
            await service.setPieceApproval(req.params.specId, req.body, req.headers.authorization)
        )
    );

    return router;
}

/**
 * @openapi
 * /piece-secrets:
 *   get:
 *     summary: The credentials the caller provides for their own pieces.
 *     description: >
 *       A piece owner stores one read-only credential per private repository; the steps
 *       of every approved run of the owner's pieces use it, and no runner stores it (anyone
 *       who runs the pieces could obtain it). Returns repository, name, field names, dates, expiry and how many runs are
 *       bound to each, never a value. Served by the SVO adapter with the caller's own
 *       token; its status codes and bodies are returned as they came.
 *     operationId: listPieceSecrets
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 * /piece-secrets/{githubOwner}/{repo}/{name}:
 *   get:
 *     summary: One credential and its use (run ids, times, counts; not who ran them).
 *     operationId: getPieceSecret
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: githubOwner
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: repo
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *   put:
 *     summary: Store or replace the caller's credential for a repository.
 *     description: >
 *       The adapter checks the token reads the repository and records its expiry. The
 *       body confirms the token is read-only and, the first time, acknowledges that
 *       anyone who runs the owner's approved pieces could obtain it. A classic token is
 *       refused. A replacement is refused while the caller has a run of their own in
 *       progress, never by other people's runs; runs already planned keep the version
 *       they bound.
 *     operationId: putPieceSecret
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: path
 *         name: githubOwner
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: repo
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *             properties:
 *               fields:
 *                 type: object
 *                 additionalProperties:
 *                   type: string
 *               read_only_confirmed:
 *                 type: boolean
 *               acknowledged:
 *                 type: boolean
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 *   delete:
 *     summary: Delete the caller's credential.
 *     description: >
 *       Refused with 409 while the caller has a run of their own in progress, or while any run,
 *       by anyone, is bound to it. With revoke=true it is deleted at once, even while runs are
 *       bound to it; their steps then fail.
 *     operationId: deletePieceSecret
 *     security:
 *       - BearerAuth: []
 *       - oauth2: []
 *     parameters:
 *       - in: query
 *         name: revoke
 *         required: false
 *         schema:
 *           type: boolean
 *       - in: path
 *         name: githubOwner
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: repo
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       default:
 *         description: The adapter's answer, unchanged.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties: true
 */
export function pieceSecretsRouter(service: AdapterFrontService) {
    const router = Router();
    // A response that names someone's credentials is never cached.
    router.use((_req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });

    router.get("/", async (req, res) =>
        relay(res, await service.listPieceSecrets(req.headers.authorization))
    );
    router.get("/:githubOwner/:repo/:name", async (req, res) =>
        relay(
            res,
            await service.getPieceSecret(
                req.params.githubOwner,
                req.params.repo,
                req.params.name,
                req.headers.authorization
            )
        )
    );
    router.put("/:githubOwner/:repo/:name", async (req, res) =>
        relay(
            res,
            await service.putPieceSecret(
                req.params.githubOwner,
                req.params.repo,
                req.params.name,
                req.body,
                req.headers.authorization
            )
        )
    );
    router.delete("/:githubOwner/:repo/:name", async (req, res) =>
        relay(
            res,
            await service.deletePieceSecret(
                req.params.githubOwner,
                req.params.repo,
                req.params.name,
                req.headers.authorization,
                // The validator coerces the boolean query parameter, so it arrives as true.
                String(req.query.revoke) === "true"
            )
        )
    );

    return router;
}

/**
 * The adapter's user routes that the dso-dynamo MCP used to call directly, forwarded
 * with the caller's token and the shared service secret. Only the fixed list in
 * `adapterAllowlist.ts` is served; anything else answers 404. Mounted at `/adapter`,
 * so `GET /v1/adapter/standard-variables` is the adapter's `GET /standard-variables`.
 * Documented here rather than as one OpenAPI path per route: the validator ignores
 * `/adapter/...` (see `server.ts`), and the adapter checks each body itself.
 */
export function adapterForwardRouter(service: AdapterFrontService) {
    const router = Router();
    router.use((_req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });
    router.all("/*", async (req, res) =>
        relay(
            res,
            await service.forwardAllowed(
                req.method,
                req.path,
                req.query as Record<string, unknown>,
                req.body,
                req.headers.authorization
            )
        )
    );
    return router;
}
