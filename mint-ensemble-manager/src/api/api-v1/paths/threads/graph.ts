import { Response, Router } from "express";
import type { UnifiedExecutionService } from "@/api/api-v1/services/unifiedExecutionService";
import { HttpError, UnifiedExecutionError } from "@/classes/common/errors";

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

/** What a refusal says when the real cause is not for the caller. */
export const GENERIC_ERROR_MESSAGE = "The request could not be completed.";

const MAX_TEXT = 500;
const MAX_ITEMS = 50;

type Plain = string | number | boolean;
type Shape = (value: unknown) => unknown;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** A string (capped), number or boolean; anything else is dropped. */
function plain(value: unknown): Plain | undefined {
    if (typeof value === "string") return value.slice(0, MAX_TEXT);
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "boolean") return value;
    return undefined;
}

/** A plain value, or an array of them. */
function plainOrList(value: unknown): Plain | Plain[] | undefined {
    if (Array.isArray(value)) {
        return value
            .slice(0, MAX_ITEMS)
            .map(plain)
            .filter((item): item is Plain => item !== undefined);
    }
    return plain(value);
}

/** An object keeping only the listed keys, each read by its own shape. */
function pick(keys: Record<string, Shape>): Shape {
    return (value) => {
        if (!isRecord(value)) return undefined;
        const kept: Record<string, unknown> = {};
        for (const [key, shape] of Object.entries(keys)) {
            const next = shape(value[key]);
            if (next !== undefined) kept[key] = next;
        }
        return kept;
    };
}

/** An array whose items are each read by one shape. */
const listOf =
    (item: Shape): Shape =>
    (value) =>
        Array.isArray(value)
            ? value
                  .slice(0, MAX_ITEMS)
                  .map(item)
                  .filter((kept) => kept !== undefined)
            : undefined;

/** An object keyed by names the caller chose or the flow declared, each value read by one shape. */
const recordOf =
    (item: Shape): Shape =>
    (value) => {
        if (!isRecord(value)) return undefined;
        const kept: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value).slice(0, MAX_ITEMS)) {
            const next = item(entry);
            if (next !== undefined) kept[key.slice(0, MAX_TEXT)] = next;
        }
        return kept;
    };

/** A setting's value as the flow's author wrote it: plain, a list, or one level of plain fields. */
const settingValue: Shape = (value) =>
    isRecord(value) ? recordOf(plainOrList)(value) : plainOrList(value);

/** A refusal's reason for one setting, as text. */
const reason: Shape = (value) => plain(value) ?? "";

/** A run id, bare or wrapped as `{run_id}`. */
const runRef: Shape = (value) =>
    typeof value === "string" ? plain(value) : pick({ run_id: plain })(value);

/** The fields the UI reads from a refusal's details, and nothing else. */
const DETAIL_SHAPES: Record<string, Shape> = {
    // Which input, step, file, host or setting the refusal is about.
    input: plain,
    name: plain,
    step: plain,
    node: plain,
    index: plain,
    file: plain,
    host: plain,
    reason: plain,
    system_label: plain,
    // A run refused the run group: which group, and who to write to.
    group: plain,
    contact: plain,
    run_id: plain,
    datasets: plainOrList,
    arguments: plainOrList,
    fixed: plainOrList,
    hidden: plainOrList,
    defaults: recordOf(settingValue),
    links: listOf(
        pick({
            setting: plain,
            step: plain,
            from: pick({ step: plain, output: plain, label: plain })
        })
    ),
    problems: listOf(pick({ code: plain, message: plain, step: plain, node: plain })),
    secrets: listOf(pick({ name: plain, label: plain, fields: plainOrList, optional: plain })),
    parameters: recordOf(reason),
    reused_from: recordOf(runRef)
};

function keepDetails(value: unknown, nested: boolean): Record<string, unknown> | undefined {
    if (!isRecord(value)) return undefined;
    const kept: Record<string, unknown> = {};
    for (const [key, shape] of Object.entries(DETAIL_SHAPES)) {
        const next = shape(value[key]);
        if (next !== undefined) kept[key] = next;
    }
    // Some adapters nest the fields under `details` once.
    if (!nested) {
        const inner = keepDetails(value.details, true);
        if (inner) kept.details = inner;
    }
    return kept;
}

/**
 * The part of an error's details a person may see: the fields the UI reads, with plain
 * values. Paths, tokens, headers, upstream bodies and anything else are dropped.
 */
export function allowedErrorDetails(details: unknown): Record<string, unknown> | undefined {
    return keepDetails(details, false);
}

export function sendError(res: Response, error: unknown) {
    if (error instanceof UnifiedExecutionError) {
        return res.status(error.statusCode).json({
            message: error.message,
            code: error.code,
            details: allowedErrorDetails(error.details)
        });
    }
    if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ message: error.message, code: error.code });
    }
    // Anything else is a fault of ours: keep the cause in the log, not in the answer.
    console.error("Graph route failed:", error);
    return res.status(500).json({ message: GENERIC_ERROR_MESSAGE });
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
     *       The saved graph as `{graph: {nodes, links, edits, updated_by, updated_at} | null}`.
     *       Each edit carries the server's stamps `recorded_by` and `recorded_at`, which are left out of an
     *       edit whose stamp the server did not sign (a stamp written any other way names no recorder); a graph
     *       saved before edits existed answers `edits: []`. The caller must be able to read the thread.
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
     *       comes back as 422 GRAPH_DOES_NOT_CHECK_OUT with `details.problems`. Answers `{graph, gaps}`; each
     *       saved node carries its `kind`. A required flow input with neither a link nor a dataset does
     *       not refuse the save: it is listed in `gaps` as `{node, input}` (empty when none), and the
     *       graph cannot be planned until it is filled.
     *
     *       A node may carry `reuse_policy` ("if_identical" or "always_rerun"; anything else is 422
     *       GRAPH_REUSE_POLICY_INVALID). A link ends at one input (`to.input`) or one setting of the target
     *       flow (`to.setting`), exactly one of the two (422 GRAPH_LINK_INVALID otherwise). `edits` binds a copy
     *       of a node's output that the links reading it take instead; an edit is
     *       `{node, output (index), output_id, url, dataset_id, resource_id, from_run_id?}`. A malformed edit,
     *       more than 8 edits, or two for one (node, output) is 422 GRAPH_EDIT_INVALID. The server stamps
     *       `recorded_by` and `recorded_at` on a new edit, or one whose node, output, output_id, url or
     *       resource_id changed; an unchanged edit keeps its saved stamps, and stamps in the request are ignored.
     *       The stamps are signed (HMAC with the server's key) when saved; the signature is stored with the
     *       graph and never returned, and a stamp whose signature is missing or wrong counts as recorded by nobody.
     *       The body is at most 64 KB (413 GRAPH_TOO_LARGE). `base_updated_at` (the `updated_at` of the graph the
     *       client loaded) makes the save answer 409 GRAPH_STALE, with `details.updated_at` and `updated_by`, when
     *       the saved graph is newer. The adapter's own checks of edits (GRAPH_EDIT_*) come back as it
     *       answers them.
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
     *                     reuse_policy:
     *                       type: string
     *                       enum: [if_identical, always_rerun]
     *                       description: Left out, the adapter's default (always_rerun when the node calls with a secret).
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
     *                         input: { type: string, description: The target flow's input id. Exactly one of `input` and `setting`. }
     *                         setting: { type: string, description: The target flow's linkable setting name. Exactly one of `input` and `setting`. }
     *               edits:
     *                 type: array
     *                 maxItems: 8
     *                 items:
     *                   type: object
     *                   required: [node, output, output_id, url, dataset_id, resource_id]
     *                   properties:
     *                     node: { type: string }
     *                     output: { type: integer, description: Index into the node's declared outputs. }
     *                     output_id: { type: string, description: The declared output's id. }
     *                     url: { type: string }
     *                     dataset_id: { type: string }
     *                     resource_id: { type: string }
     *                     from_run_id: { type: string, description: The graph run the output was seen in (a `ue_` run id of this thread); a hint only. }
     *                     recorded_by: { type: string, readOnly: true, description: Set by the server. }
     *                     recorded_at: { type: string, readOnly: true, description: Set by the server. }
     *               base_updated_at: { type: string, description: The `updated_at` of the graph the client loaded. }
     *     responses:
     *       200:
     *         description: The saved graph.
     *         content:
     *           application/json:
     *             schema: {  type: object, additionalProperties: true }
     *       401:
     *         description: Authorization required.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       403:
     *         description: The caller may not change the thread.
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       409:
     *         description: The saved graph is newer than `base_updated_at` (GRAPH_STALE).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       413:
     *         description: The body is over 64 KB (GRAPH_TOO_LARGE).
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/UnifiedExecutionError'
     *       422:
     *         description: The graph does not check out (GRAPH_INVALID, GRAPH_LINK_INVALID, GRAPH_EDIT_INVALID, GRAPH_REUSE_POLICY_INVALID, GRAPH_DOES_NOT_CHECK_OUT, and the other codes above).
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
     *       `{plan_id, plan_hash, adapter_plan_id, graph_digest, nodes: [{key, model_id, kind, name, reuse?, settings: {defaults, links, sends_data, edits}}],
     *       edits, sends_data, parameters, parameter_values, required_secrets, secrets_ready, sends_data_to, steps}`. Each node's
     *       `settings.defaults` are the flow author's settings the runner must accept before running. The saved
     *       `edits` (with `recorded_by`/`recorded_at`, only where signed by this server: otherwise the edit has no recorder and
     *       counts as another user's), each node's `reuse_policy` and the setting links are sent to the
     *       adapter. An edit's `from_run_id` goes as the adapter's own run id for that graph run of this thread,
     *       or not at all. `edits` is the adapter's view of each: `{node, output, output_id, url, dataset_id, resource_id,
     *       recorded_by, recorded_at, check, fingerprint_known, stale?, original?: {run_id, location}}`. `sends_data` is
     *       the adapter's `[{node, service, what, step}]`. A node's `reuse` is `{policy, default, reasons}`: the policy
     *       in force, the default, and what the default came from (`secret`, ...). `settings.sends_data` lists what the
     *       node sends to outside services and `settings.edits` the edits another user recorded for it, `[{node, output,
     *       recorded_by}]`: both are what the runner accepts per node, taken from the adapter's `unaccepted` lists
     *       (a reused node has none). The plan freezes the edits and setting links as it freezes the links. A plain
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
     *       thread's graph, or any node's flow or plain model, has a run open. 409 GRAPH_CHANGED_SINCE_PLAN (details
     *       `nodes`, `links` or `edits`, each `{planned, current}`) when the saved graph's nodes, reuse policies, links
     *       (inputs and settings) or edits differ from the plan's. From the adapter: GRAPH_DIGEST_MISMATCH,
     *       GRAPH_SETTINGS_NOT_ACCEPTED (details `nodes`; a node with `sends_data` or an edit another user recorded
     *       is accepted like its defaults and links) and GRAPH_EDIT_CHANGED (an edit's file changed or vanished since
     *       the plan; plan again). 409 GRAPH_NOTHING_TO_RUN (details `reused_from`, node key to the run its outputs would come from) when every node would be reused.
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
     *       202:
     *         description: The run, started (as `POST /plans/submit` answers).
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
     *         description: A run is open, or the graph changed (GRAPH_CHANGED_SINCE_PLAN, GRAPH_DIGEST_MISMATCH, GRAPH_EDIT_CHANGED), or settings were not accepted (GRAPH_SETTINGS_NOT_ACCEPTED).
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
     *       node is. A node the adapter reused from an earlier run has status `reused` and `reused_from` `{run_id, node_key, completed_at, reason?, age_seconds?}`;
     *       `reason` is `identical` or `policy` and `age_seconds` is the earlier result's age when the node was first seen reused. A plain model node has `kind` "model" and the adapter's `job` `{uuid, verified, health}`. Answers `{run, nodes: [{key, model_id, kind, execution_id, status, steps, outputs, job?, reused_from?}]}`.
     *       An output the user replaced has `edited` `{recorded_by, recorded_at, dataset_id, resource_id, url, sha256?}` on its entry in `outputs`.
     *       A node's `steps` include the adapter's `edit:<output>` step (`{step: "edit:<output>", task_id, status, message}`) when an edit feeds from the node.
     *       While the run is open a node's `steps` and its outputs' `edited` follow the adapter after the node is filed
     *       (the edit step runs after it); a failed edit step's message is part of the failed run's `error_message`.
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
