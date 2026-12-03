import { Response, Router } from "express";
import { UnifiedExecutionError } from "@/api/api-v1/services/unifiedExecutionService";
import type { UnifiedExecutionService } from "@/api/api-v1/services/unifiedExecutionService";
import { HttpError } from "@/classes/common/errors";

/** The service methods the routes call. Their answers are sent as JSON, so any shape will do. */
type GraphRoutes = {
    [
        Method in
            | "getThreadGraph"
            | "saveThreadGraph"
            | "createGraphPlan"
            | "submitGraphPlan"
            | "getGraphRun"
    ]?: (...args: Parameters<UnifiedExecutionService[Method]>) => Promise<unknown>;
};

function sendError(res: Response, error: unknown) {
    if (error instanceof UnifiedExecutionError) {
        return res.status(error.statusCode).json({
            message: error.message,
            code: error.code,
            details: error.details
        });
    }
    if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ message: error.message, code: error.code });
    }
    return res
        .status(500)
        .json({ message: error instanceof Error ? error.message : String(error) });
}

/** A thread's graph of models: save it, plan it, run it, follow it. */
export default function (service: GraphRoutes) {
    const router = Router();

    /**
     * @openapi
     * /threads/{id}/graph:
     *   get:
     *     summary: Get the thread's graph of models.
     *     description: >
     *       The saved graph as `{graph: {nodes, links, updated_by, updated_at} | null}`.
     *       The caller must be able to read the thread.
     *     operationId: getThreadGraph
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *     responses:
     *       200:
     *         description: The saved graph, or null.
     *         content:
     *           application/json:
     *             schema: {  type: object, additionalProperties: true }
     *       401:
     *         description: Authorization required.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       404:
     *         description: Thread not found or not accessible.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.get("/:id/graph", async (req, res) => {
        try {
            const result = await service.getThreadGraph!(req.params.id, req.headers.authorization);
            res.setHeader("Cache-Control", "private, no-store");
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    /**
     * @openapi
     * /threads/{id}/graph:
     *   put:
     *     summary: Save the thread's graph of models.
     *     description: >
     *       Replaces the saved graph. The caller must be able to change the thread; every node must be a
     *       model of it (GRAPH_NODE_NOT_IN_THREAD): a flow, or one plain (non-flow) model. A node declared
     *       `kind` "flow" that is not a flow is refused (GRAPH_NODE_NOT_A_FLOW); a flow declared "model" is
     *       GRAPH_INVALID. A plain model is a source only: a second one is GRAPH_TOO_MANY_MODELS, a link into
     *       it GRAPH_MODEL_LINK_TARGET, and links from different outputs of it GRAPH_MODEL_ONE_OUTPUT (all 422).
     *       Links are checked by the SVO adapter with a plan that inserts nothing, and what it finds wrong
     *       comes back as 422 GRAPH_DOES_NOT_CHECK_OUT with `details.problems`. Answers `{graph}`; each
     *       saved node carries its `kind`.
     *     operationId: putThreadGraph
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [nodes]
     *             properties:
     *               nodes:
     *                 type: array
     *                 description: One entry per model of the thread, flow or plain. `key` is lowercase letters and digits, starting with a letter, at most 16 long.
     *                 items:
     *                   type: object
     *                   required: [key, model_id]
     *                   properties:
     *                     key: { type: string }
     *                     model_id: { type: string, description: The thread model's configuration id. }
     *                     kind:
     *                       type: string
     *                       enum: [flow, model]
     *                       description: What the node is. Left out, it is read from the model; a graph holds at most one `model`.
     *               links:
     *                 type: array
     *                 items:
     *                   type: object
     *                   properties:
     *                     from:
     *                       type: object
     *                       properties:
     *                         node: { type: string }
     *                         output: { type: integer, description: Index into the source's declared outputs. A plain model's links all take the same one. }
     *                     to:
     *                       type: object
     *                       properties:
     *                         node: { type: string }
     *                         input: { type: string, description: The target flow's input id. }
     *     responses:
     *       200:
     *         description: The saved graph.
     *         content:
     *           application/json:
     *             schema: {  type: object, additionalProperties: true }
     *       403:
     *         description: The caller may not change the thread.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       422:
     *         description: The graph does not check out.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.put("/:id/graph", async (req, res) => {
        try {
            const result = await service.saveThreadGraph!(
                req.params.id,
                req.body,
                req.headers.authorization
            );
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    /**
     * @openapi
     * /threads/{id}/graph/plan:
     *   post:
     *     summary: Plan the thread's saved graph as one pipeline.
     *     description: >
     *       Registers each node's datasets and has the SVO adapter compile the graph. Answers
     *       `{plan_id, plan_hash, adapter_plan_id, graph_digest, nodes: [{key, model_id, kind, name, settings: {defaults, links}}],
     *       parameters, parameter_values, required_secrets, secrets_ready, sends_data_to, steps}`. Each node's
     *       `settings.defaults` are the flow author's settings the runner must accept before running. A plain
     *       model node has none, and sends `{key, kind: "model", configuration_id}` to the adapter; its datasets
     *       are the thread's own bindings. Its run options are offered as `parameters` named
     *       `n<key>__max_minutes` (positive integer, minutes) and `n<key>__queue` (a Tapis queue name).
     *     operationId: planThreadGraph
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *     responses:
     *       200:
     *         description: The graph plan.
     *         content:
     *           application/json:
     *             schema: {  type: object, additionalProperties: true }
     *       404:
     *         description: The thread has no saved graph (GRAPH_NOT_FOUND).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       422:
     *         description: A node's input is unbound, the graph does not check out, or the thread's values for a run-wide setting conflict (GRAPH_SHARED_VALUE_CONFLICT).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       403:
     *         description: The caller may not read the thread.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       502:
     *         description: The adapter returned an incomplete graph plan (GRAPH_PLAN_INVALID).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.post("/:id/graph/plan", async (req, res) => {
        try {
            const result = await service.createGraphPlan!(req.params.id, req.headers.authorization);
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    /**
     * @openapi
     * /threads/{id}/graph/submit:
     *   post:
     *     summary: Run a planned graph.
     *     description: >
     *       Only the user who planned it, and who can change the thread, may run it. One run record with
     *       `model_id` `graph` and one execution per node. A plain model node is built as a composite model
     *       task (its execution is recorded then) and sent to the adapter as `model_task` with its `node` key
     *       and `execution_id`; `parameter_values` may carry `n<key>__max_minutes` and `n<key>__queue` for it
     *       (422 INVALID_MAX_MINUTES, INVALID_QUEUE). The run's `output_handoff.graph` holds the digest and,
     *       per node, its key, thread model, execution id and last seen status. 409 GRAPH_ALREADY_RUNNING when the
     *       thread's graph, or any node's flow or plain model, has a run open; GRAPH_DIGEST_MISMATCH, GRAPH_CHANGED_SINCE_PLAN or
     *       GRAPH_SETTINGS_NOT_ACCEPTED (details `nodes`) from the adapter. 409 GRAPH_NOTHING_TO_RUN (details `reused_from`, node key to the run its outputs would come from) when every node would be reused.
     *     operationId: submitThreadGraph
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [plan_id, graph_digest]
     *             properties:
     *               plan_id: { type: string }
     *               graph_digest: { type: string, description: The `graph_digest` the plan returned. }
     *               accepted_nodes:
     *                 type: array
     *                 items: { type: string }
     *                 description: Keys of the nodes whose flow-author settings and linked settings the runner accepts.
     *               force_fresh:
     *                 type: array
     *                 items: { type: string }
     *                 description: Keys of nodes that must run even if an earlier run's result could be reused (422 GRAPH_FORCE_FRESH_INVALID for a key not in the plan).
     *               parameter_values:
     *                 type: object
     *                 additionalProperties: true
     *                 description: Settings keyed by their prefixed names (`n<key>__<name>`), and a model node's `n<key>__max_minutes` and `n<key>__queue`.
     *               idempotency_key: { type: string }
     *     responses:
     *       200:
     *         description: The run (as `POST /plans/submit` answers).
     *         content:
     *           application/json:
     *             schema: {  type: object, additionalProperties: true }
     *       403:
     *         description: The caller did not plan it (FLOW_PLAN_NOT_YOURS).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       503:
     *         description: Graphs, or the composite model task a plain model node needs, are not set up here (GRAPHS_UNAVAILABLE, COMPOSITE_WORKFLOW_UNAVAILABLE).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       409:
     *         description: A run is open, or the graph changed, or settings were not accepted.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       404:
     *         description: The thread has no saved graph, or the plan is unknown.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       422:
     *         description: accepted_nodes or force_fresh name a node the plan does not have, or the adapter refused the submission (GRAPH_ACCEPTANCE_REQUIRED, GRAPH_FORCE_FRESH_UNKNOWN).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.post("/:id/graph/submit", async (req, res) => {
        try {
            const result = await service.submitGraphPlan!(
                req.params.id,
                req.body,
                req.headers.authorization
            );
            return res.status(202).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    /**
     * @openapi
     * /threads/{id}/graph/runs/{runId}:
     *   get:
     *     summary: Get a graph run with one row per node.
     *     description: >
     *       Follows the run with the SVO adapter. Node status is read only from the adapter's graph view. A node
     *       that is completed has its outputs filed on its own thread model at once; the run is closed when every
     *       node is. A node the adapter reused from an earlier run has status `reused` and `reused_from` `{run_id, node_key, completed_at}`. A plain model node has `kind` "model" and the adapter's `job` `{uuid, verified, health}`. Answers `{run, nodes: [{key, model_id, kind, execution_id, status, steps, outputs, job?, reused_from?}]}`.
     *     operationId: getThreadGraphRun
     *     tags: [Threads]
     *     security:
     *       - BearerAuth: []
     *       - oauth2: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *       - in: path
     *         name: runId
     *         required: true
     *         schema: { type: string }
     *     responses:
     *       200:
     *         description: The run and its nodes.
     *         content:
     *           application/json:
     *             schema: {  type: object, additionalProperties: true }
     *       404:
     *         description: Run not found or not accessible.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       403:
     *         description: The caller may not read the thread.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     */
    router.get("/:id/graph/runs/:runId", async (req, res) => {
        try {
            const result = await service.getGraphRun!(
                req.params.id,
                req.params.runId,
                req.headers.authorization
            );
            res.setHeader("Cache-Control", "private, no-store");
            return res.status(200).json(result);
        } catch (error) {
            return sendError(res, error);
        }
    });

    return router;
}
