/**
 * Running a thread's graph of models.
 *
 * A thread may hold a graph: flow models (nodes) whose outputs feed other flows'
 * inputs (links). The SVO adapter compiles the whole graph into one Tapis Workflows
 * pipeline; this module is the thread's side of that, beside `flowExecution.ts`:
 * it keeps the saved graph, binds each node's datasets as `planFlow` does, runs the
 * graph under one lock, and files each node's outputs on that node's own thread
 * model as soon as the node is done.
 *
 * A graph run is one `unified_execution` record with `model_id` "graph". What is
 * particular to the graph lives in the record's `output_handoff` (a jsonb column no
 * graph run otherwise uses): `{ graph: { digest, nodes: [...] } }`, one entry per
 * node with its key, thread model, execution id, declared outputs and last seen
 * status, steps and outputs. No column is added.
 */
import { NotFoundError, UnifiedExecutionError } from "@/classes/common/errors";
import {
    ageMs,
    bindFlowInputs,
    FlowDeps,
    FlowStage,
    FlowThreadContext,
    GRAPH_RUN_MODEL_ID,
    isOpenRun,
    isResultLocation,
    neverStarted,
    readSecrets,
    RUN_STATUS,
    TERMINAL,
    threadValues,
    whereItIs
} from "./flowExecution";
import type { AdapterFlowOutput, AdapterResponse } from "./adapterTypes";
import { UnifiedExecutionRecord } from "./unifiedExecutionStore";
import type { UnifiedParameterDefinition } from "./unifiedExecutionService";

/** The model id a graph run's record carries in place of a thread model. */
export const GRAPH_MODEL_ID = GRAPH_RUN_MODEL_ID;

/** A graph run recorded but never started is taken up again after this long. */
const DISPATCH_GRACE_MS = 60 * 1000;

const NODE_KEY = /^[a-z][a-z0-9]{0,15}$/;

export interface GraphNode {
    key: string;
    /** The thread model's configuration id. */
    model_id: string;
}

export interface GraphLink {
    from: { node: string; output: number };
    to: { node: string; input: string };
}

/** What `thread.graph_json` holds. */
export interface GraphSnapshot {
    nodes: GraphNode[];
    links: GraphLink[];
    updated_by: string;
    updated_at: string;
}

/** What the plan id carries for a graph. Small: the plan id is an indexed column. */
export interface GraphPlan {
    adapter_plan_id: string;
    graph_digest: string;
    /** Who planned it. The plan holds that user's datasets, so only they may run it. */
    planned_by: string;
    nodes: GraphNode[];
}

/** Where a thread's graph is kept. Both calls act as the caller, so the thread's own permissions decide. */
export interface ThreadGraphStore {
    /** The saved graph, or null. Throws NotFoundError when the caller may not read the thread. */
    read(threadId: string, authorization: string): Promise<GraphSnapshot | null>;
    /** Replace the saved graph. Throws ForbiddenError when the caller may not change the thread. */
    write(threadId: string, snapshot: GraphSnapshot, authorization: string): Promise<void>;
}

export interface GraphDeps extends FlowDeps {
    graphs: ThreadGraphStore;
}

/** The client's request to submit a graph plan. Unvalidated: each field is checked where it is read. */
export interface GraphSubmitBody {
    [key: string]: unknown;
    graph_digest?: unknown;
    accepted_nodes?: unknown;
    parameter_values?: Record<string, unknown>;
    idempotency_key?: string;
}

/** One node of a graph run as the record keeps it. */
export interface GraphRunNode {
    key: string;
    model_id: string;
    execution_id: string | null;
    /** The outputs the node's flow declares, to file each as a result. */
    declared_outputs: { model_io_id: string; name: string }[];
    /** The node's status as the adapter's graph view last reported it. */
    status: string;
    steps: unknown[];
    outputs: unknown[];
    /** Whether the node's execution has been closed. */
    filed: boolean;
    error_message?: string | null;
}

interface GraphRunHandoff {
    graph: { digest: string; nodes: GraphRunNode[] };
}

interface GraphRunChild {
    adapter_plan_id: string;
    model_io_id: string;
    run_id: string;
    status?: string;
    execution_kind: "workflow";
    stage: "graph";
    tapis_workflow_id?: string | null;
    tapis_run_id?: string | null;
    error_message?: string | null;
}

interface AdapterGraphNodeView {
    [key: string]: unknown;
    key?: unknown;
    status?: unknown;
    steps?: unknown;
    outputs?: unknown;
    error_message?: unknown;
}

function problem(status: number, message: string, code: string, details?: unknown) {
    return new UnifiedExecutionError(status, message, code, details);
}

/** The body of a PUT: nodes and links, checked for shape only. The adapter checks the rest. */
export function readGraphBody(body: unknown): { nodes: GraphNode[]; links: GraphLink[] } {
    const value = body as { nodes?: unknown; links?: unknown } | null | undefined;
    if (!value || !Array.isArray(value.nodes) || !value.nodes.length) {
        throw problem(422, "a graph needs at least one node", "GRAPH_INVALID");
    }
    const nodes: GraphNode[] = [];
    const keys = new Set<string>();
    const models = new Set<string>();
    for (const raw of value.nodes) {
        const node = raw as { key?: unknown; model_id?: unknown } | null;
        if (typeof node?.key !== "string" || !NODE_KEY.test(node.key)) {
            throw problem(
                422,
                "a node key is lowercase letters and digits, starting with a letter, at most 16 long",
                "GRAPH_INVALID",
                { key: node?.key ?? null }
            );
        }
        if (typeof node.model_id !== "string" || !node.model_id) {
            throw problem(422, "a node names the thread model it is", "GRAPH_INVALID", {
                key: node.key
            });
        }
        if (keys.has(node.key)) {
            throw problem(422, `node key ${node.key} is used twice`, "GRAPH_INVALID", {
                key: node.key
            });
        }
        if (models.has(node.model_id)) {
            throw problem(
                422,
                "a thread model is one node of the graph at most",
                "GRAPH_DUPLICATE_MODEL",
                { key: node.key, model_id: node.model_id }
            );
        }
        keys.add(node.key);
        models.add(node.model_id);
        nodes.push({ key: node.key, model_id: node.model_id });
    }
    const links: GraphLink[] = [];
    for (const raw of Array.isArray(value.links) ? value.links : []) {
        const link = raw as GraphLink | null;
        if (
            typeof link?.from?.node !== "string" ||
            !Number.isInteger(link.from.output) ||
            typeof link.to?.node !== "string" ||
            typeof link.to.input !== "string"
        ) {
            throw problem(
                422,
                "a link goes from {node, output: index} to {node, input: id}",
                "GRAPH_INVALID"
            );
        }
        links.push({
            from: { node: link.from.node, output: link.from.output },
            to: { node: link.to.node, input: link.to.input }
        });
    }
    return { nodes, links };
}

interface NodeContext {
    node: GraphNode;
    context: FlowThreadContext;
}

/**
 * Read each node's model as the caller. A node that is not a model of this thread, or
 * not a flow, is refused here, before the adapter is asked anything.
 */
async function readNodes(
    deps: GraphDeps,
    threadId: string,
    nodes: GraphNode[],
    authorization: string,
    access: "read" | "write"
): Promise<NodeContext[]> {
    const read: NodeContext[] = [];
    for (const node of nodes) {
        let context: FlowThreadContext;
        try {
            context = await deps.flows.flowContext(
                { thread_id: threadId, model_id: node.model_id },
                authorization,
                access
            );
        } catch (error) {
            if (error instanceof NotFoundError) {
                throw problem(
                    422,
                    `node ${node.key} is not a model of this thread`,
                    "GRAPH_NODE_NOT_IN_THREAD",
                    { node: node.key, model_id: node.model_id }
                );
            }
            throw error;
        }
        if (!context.is_flow) {
            throw problem(
                422,
                `node ${node.key} is not a flow; a graph holds flows only`,
                "GRAPH_NODE_NOT_A_FLOW",
                { node: node.key, model_id: node.model_id }
            );
        }
        if (!context.caller) {
            throw problem(401, "a Tapis token is required to use a graph", "AUTH_REQUIRED");
        }
        read.push({ node, context });
    }
    return read;
}

interface BoundNode extends NodeContext {
    /** The node as `/plans/graph` takes it. */
    request: Record<string, unknown>;
}

/** Bind each node's datasets as `planFlow` does, leaving out an input a link feeds. */
async function bindNodes(
    deps: GraphDeps,
    read: NodeContext[],
    links: GraphLink[],
    authorization: string,
    lenient: boolean
): Promise<BoundNode[]> {
    const bound: BoundNode[] = [];
    for (const { node, context } of read) {
        const fed = new Set(
            links.filter((link) => link.to.node === node.key).map((link) => link.to.input)
        );
        const { inputs, collections, region } = await bindFlowInputs(deps, context, authorization, {
            skip: fed,
            lenient
        });
        bound.push({
            node,
            context,
            request: {
                key: node.key,
                kind: "flow",
                flow_id: node.model_id,
                inputs,
                ...(Object.keys(collections).length ? { collections } : {}),
                ...(region ? { region } : {})
            }
        });
    }
    return bound;
}

function requireAuthorization(authorization: string | undefined, what: string): string {
    if (!authorization) {
        throw problem(401, `a Tapis token is required to ${what}`, "AUTH_REQUIRED");
    }
    return authorization;
}

/** The saved graph of a thread, as the caller may read it. */
export async function getGraph(
    deps: Pick<GraphDeps, "graphs">,
    threadId: string,
    authorization: string | undefined
): Promise<{ graph: GraphSnapshot | null }> {
    return {
        graph: await deps.graphs.read(threadId, requireAuthorization(authorization, "read a graph"))
    };
}

/**
 * Save a thread's graph. The caller must be able to change the thread; every node
 * must be a flow model of it; the adapter checks the links with a plan that inserts
 * nothing, and what it finds wrong comes back as a 422 with its problems.
 */
export async function saveGraph(
    deps: GraphDeps,
    threadId: string,
    body: unknown,
    authorization: string | undefined
): Promise<{ graph: GraphSnapshot }> {
    const token = requireAuthorization(authorization, "save a graph");
    const { nodes, links } = readGraphBody(body);
    // A graph may be saved before every dataset is bound: the adapter checks the links.
    const read = await readNodes(deps, threadId, nodes, token, "write");
    const bound = await bindNodes(deps, read, links, token, true);
    await deps.adapterRequest(
        "/plans/graph",
        {
            asUser: true,
            method: "POST",
            body: {
                thread_id: threadId,
                check_only: true,
                nodes: bound.map((entry) => entry.request),
                links
            }
        },
        token
    );
    const snapshot: GraphSnapshot = {
        nodes,
        links,
        updated_by: bound[0].context.caller as string,
        updated_at: new Date().toISOString()
    };
    await deps.graphs.write(threadId, snapshot, token);
    return { graph: snapshot };
}

/** The names of a node's settings in the merged plan: the adapter's list, else the prefix. */
function nodeSettingNames(
    key: string,
    parameters: UnifiedParameterDefinition[],
    listed: unknown
): Set<string> {
    const names = new Set<string>();
    for (const item of Array.isArray(listed) ? listed : []) {
        const name = typeof item === "string" ? item : (item as { name?: unknown } | null)?.name;
        if (typeof name === "string") names.add(name);
    }
    if (names.size) return names;
    const prefix = `n${key}__`;
    for (const parameter of parameters) {
        if (parameter.name.startsWith(prefix)) names.add(parameter.name);
    }
    return names;
}

/** A node's thread values under the names the merged plan gives them: `n<key>__<name>`. */
function prefixedValues(key: string, context: FlowThreadContext): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(threadValues(context)).map(([name, value]) => [`n${key}__${name}`, value])
    );
}

interface AdapterGraphPlanNode {
    [key: string]: unknown;
    key?: unknown;
    name?: unknown;
    flow_name?: unknown;
    settings?: unknown;
}

/**
 * Plan the thread's saved graph: register each node's datasets, and have the adapter
 * compile one pipeline. Returns what the unified service stores in the plan id and
 * what the caller shows for acceptance: per node, the settings the flow's author
 * chose (never ones the thread gives a value for) and the linked settings.
 */
export async function planGraph(
    deps: GraphDeps,
    threadId: string,
    authorization: string | undefined
) {
    const token = requireAuthorization(authorization, "plan a graph");
    const saved = await deps.graphs.read(threadId, token);
    if (!saved?.nodes?.length) {
        throw problem(404, "this thread has no graph; save one first", "GRAPH_NOT_FOUND");
    }
    const read = await readNodes(deps, threadId, saved.nodes, token, "read");
    const bound = await bindNodes(deps, read, saved.links, token, false);
    const planned = await deps.adapterRequest(
        "/plans/graph",
        {
            asUser: true,
            method: "POST",
            body: {
                thread_id: threadId,
                nodes: bound.map((entry) => entry.request),
                links: saved.links
            }
        },
        token
    );
    const digest = (planned?.graph as { digest?: unknown } | undefined)?.digest;
    if (typeof planned?.plan_id !== "string" || typeof digest !== "string") {
        throw problem(502, "SVO adapter returned an incomplete graph plan", "GRAPH_PLAN_INVALID");
    }
    const planJson = planned.plan_json;
    const parameters: UnifiedParameterDefinition[] = planJson?.parameters || [];
    const planGraphNodes = (planJson?.graph as { nodes?: AdapterGraphPlanNode[] } | undefined)
        ?.nodes;
    const adapterNodes: AdapterGraphPlanNode[] =
        (Array.isArray(planGraphNodes)
            ? planGraphNodes
            : (planned.graph as { nodes?: AdapterGraphPlanNode[] }).nodes) || [];
    const linked = Array.isArray(planJson?.flow?.linked_settings)
        ? (planJson.flow.linked_settings as { node?: unknown }[])
        : [];

    const values: Record<string, unknown> = {};
    const nodes = bound.map(({ node, context }) => {
        const own = prefixedValues(node.key, context);
        Object.assign(values, own);
        const adapterNode = adapterNodes.find((item) => item.key === node.key);
        const names = nodeSettingNames(node.key, parameters, adapterNode?.settings);
        return {
            key: node.key,
            model_id: node.model_id,
            name:
                typeof adapterNode?.name === "string"
                    ? adapterNode.name
                    : typeof adapterNode?.flow_name === "string"
                      ? adapterNode.flow_name
                      : null,
            // What the flow's author chose for pieces that run with the runner's token. A
            // setting the thread has its own value for replaces it at submit, so it is not
            // listed: the adapter asks acceptance only for the rest.
            settings: {
                defaults: Object.fromEntries(
                    parameters
                        .filter(
                            (parameter) =>
                                names.has(parameter.name) &&
                                parameter.default_source === "flow" &&
                                !(parameter.name in own)
                        )
                        .map((parameter) => [parameter.name, parameter.default])
                ),
                links: linked.filter((item) => item.node === node.key)
            }
        };
    });
    const plan: GraphPlan = {
        adapter_plan_id: planned.plan_id,
        graph_digest: digest,
        planned_by: bound[0].context.caller as string,
        nodes: saved.nodes
    };
    return {
        graph: plan,
        nodes,
        parameters,
        parameter_values: values,
        ...readSecrets(planJson),
        steps: (planJson?.steps || []).map((step) => ({
            step: step.step,
            name: step.name,
            depends_on: step.depends_on || []
        }))
    };
}

/** Records of this thread that keep a new graph run waiting: the graph's or any node's flow. */
async function openRun(
    deps: GraphDeps,
    threadId: string,
    modelIds: string[],
    planId: string
): Promise<UnifiedExecutionRecord | undefined> {
    if (!deps.store.listByThread) return undefined;
    for (const modelId of [GRAPH_MODEL_ID, ...modelIds]) {
        const open = (await deps.store.listByThread(threadId, modelId)).find((other) =>
            isOpenRun(other, planId)
        );
        if (open) return open;
    }
    return undefined;
}

function handoffOf(record: UnifiedExecutionRecord): GraphRunHandoff | null {
    const handoff = record.output_handoff as GraphRunHandoff | null | undefined;
    return handoff?.graph && Array.isArray(handoff.graph.nodes) ? handoff : null;
}

/** Close each node's execution as failed. Best effort: the run is already failed. */
export async function failNodeExecutions(
    deps: Pick<FlowDeps, "flows">,
    record: UnifiedExecutionRecord
): Promise<void> {
    for (const node of handoffOf(record)?.graph.nodes || []) {
        if (!node.execution_id || node.filed) continue;
        await deps.flows
            .finishFlowExecution(record.thread_id, node.model_id, node.execution_id, "failed", [])
            .catch(() => undefined);
    }
}

/**
 * Start a planned graph: one run record, one execution per node (so each node's
 * outputs file on its own thread model), one pipeline. Only the user who planned it
 * may run it, and they must be able to change the thread. One graph runs at a time
 * per thread, and not while any of its flows has a run open.
 */
export async function submitGraph(
    deps: GraphDeps,
    plan: { thread_id: string; execution_engine: string; graph: GraphPlan },
    planId: string,
    planHash: string,
    body: GraphSubmitBody,
    authorization: string | undefined
): Promise<UnifiedExecutionRecord> {
    const token = requireAuthorization(authorization, "run a graph");
    const keys = plan.graph.nodes.map((node) => node.key);
    const bound = await readNodes(deps, plan.thread_id, plan.graph.nodes, token, "write");
    if (bound[0].context.caller !== plan.graph.planned_by) {
        throw problem(
            403,
            "this graph plan was made by someone else; plan the graph again to run it",
            "FLOW_PLAN_NOT_YOURS"
        );
    }
    if (body.graph_digest !== plan.graph.graph_digest) {
        throw problem(
            409,
            "the graph changed since it was planned; plan it again",
            "GRAPH_DIGEST_MISMATCH"
        );
    }
    const accepted = body.accepted_nodes;
    if (
        accepted !== undefined &&
        (!Array.isArray(accepted) ||
            accepted.some((key) => typeof key !== "string" || !keys.includes(key)))
    ) {
        throw problem(
            422,
            "accepted_nodes lists node keys of this graph",
            "GRAPH_ACCEPTED_NODES_INVALID"
        );
    }
    const existing = await deps.store.getByPlanId(planId);
    const resume = existing && neverStarted(existing) && ageMs(existing) > DISPATCH_GRACE_MS;
    if (existing && !resume) return existing;
    if (!existing) {
        const open = await openRun(
            deps,
            plan.thread_id,
            plan.graph.nodes.map((node) => node.model_id),
            planId
        );
        if (open) {
            throw problem(
                409,
                "this thread's graph, or one of its flows, already has a run in progress; wait for it or cancel it",
                "GRAPH_ALREADY_RUNNING",
                { run_id: deps.parentRunId(open.id) }
            );
        }
    }
    // The caller's values win over what the thread holds.
    const values = existing
        ? ((existing.parameter_values || {}) as Record<string, unknown>)
        : {
              ...Object.assign(
                  {},
                  ...bound.map((entry) => prefixedValues(entry.node.key, entry.context))
              ),
              ...(body.parameter_values || {})
          };

    const parent =
        existing ||
        (await deps.store.insert({
            plan_id: planId,
            thread_id: plan.thread_id,
            model_id: GRAPH_MODEL_ID,
            execution_engine: plan.execution_engine,
            status: "adapter_dispatching",
            idempotency_key: body.idempotency_key || planId,
            plan_hash: planHash,
            adapter_steps: [],
            adapter_run_ids: [],
            parameter_values: values,
            output_handoff: {
                graph: {
                    digest: plan.graph.graph_digest,
                    nodes: bound.map(({ node, context }): GraphRunNode => ({
                        key: node.key,
                        model_id: node.model_id,
                        execution_id: null,
                        declared_outputs: context.outputs,
                        status: "queued",
                        steps: [],
                        outputs: [],
                        filed: false
                    }))
                }
            }
        }));
    const runId = deps.parentRunId(parent.id);
    const handoff = handoffOf(parent) as GraphRunHandoff;
    try {
        for (const node of handoff.graph.nodes) {
            if (node.execution_id) continue;
            node.execution_id = await deps.flows.startFlowExecution(
                plan.thread_id,
                node.model_id,
                runId,
                token
            );
            // Kept at once, so a submission taken up again reuses these records.
            await deps.store.update(parent.id, { output_handoff: handoff });
        }
        const idempotencyKey = `${runId}:${plan.graph.adapter_plan_id}`;
        const result = await deps.adapterRequest(
            "/workflows/submit",
            {
                method: "POST",
                body: {
                    plan_id: plan.graph.adapter_plan_id,
                    args: values,
                    graph_digest: plan.graph.graph_digest,
                    accepted_nodes: Array.isArray(accepted) ? accepted : [],
                    idempotency_key: idempotencyKey
                },
                idempotencyKey
            },
            token
        );
        const child: GraphRunChild = {
            adapter_plan_id: plan.graph.adapter_plan_id,
            model_io_id: "",
            run_id: result.run_id as string,
            status: result.status || "running",
            execution_kind: "workflow",
            stage: "graph",
            tapis_workflow_id: result.tapis_workflow_id || null,
            tapis_run_id: result.tapis_run_id || null
        };
        const set = {
            status: "adapter_running",
            adapter_run_ids: [child],
            output_handoff: handoff
        };
        const updated = await deps.store.update(parent.id, set);
        return updated || { ...parent, ...set };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed = await deps.store.update(parent.id, {
            status: "failed",
            failure_code:
                error instanceof UnifiedExecutionError && error.code
                    ? error.code
                    : "GRAPH_SUBMISSION_FAILED",
            error_message: message,
            output_handoff: handoff
        });
        await failNodeExecutions(deps, failed || { ...parent, output_handoff: handoff });
        throw error;
    }
}

function nodeStatus(raw: unknown): string {
    const word = String(raw || "running").toLowerCase();
    return RUN_STATUS[word] || word;
}

/** A node's outputs worth filing: those it declares and whose step said where they are. */
function filableOutputs(node: GraphRunNode, reported: unknown) {
    const names = new Map(node.declared_outputs.map((o) => [o.model_io_id, o.name]));
    return (Array.isArray(reported) ? reported : [])
        .filter(
            (output: AdapterFlowOutput | null) =>
                typeof output?.output_id === "string" &&
                names.has(output.output_id) &&
                isResultLocation(whereItIs(output))
        )
        .map((output: AdapterFlowOutput) => ({
            model_io_id: output.output_id as string,
            name: names.get(output.output_id as string) as string,
            url: whereItIs(output) as string
        }));
}

/**
 * Ask the adapter how the graph run is doing and bring each node's records up to date.
 *
 * A node's status is read only from the adapter's graph view (`nodes[].status`): the
 * adapter run's own status and Tapis's task status are not relied on, as the engine's
 * bookkeeping can be wrong. A node that is completed has its outputs filed at once,
 * while other nodes still run; one that failed closes its execution as failed. The
 * run is closed when every node is: completed if all are, failed otherwise.
 */
export async function reconcileGraph(
    deps: GraphDeps,
    record: UnifiedExecutionRecord,
    authorization: string | undefined
): Promise<UnifiedExecutionRecord> {
    if (TERMINAL.has(record.status)) return record;
    const child = ((record.adapter_run_ids || []) as GraphRunChild[])[0];
    const handoff = handoffOf(record);
    if (!child?.run_id || !handoff) return record;

    let polled: AdapterResponse;
    try {
        polled = await deps.adapterRequest(
            `/runs/${encodeURIComponent(child.run_id)}/poll`,
            { method: "POST" },
            authorization
        );
    } catch {
        // The adapter could not be asked. Nothing is known to have failed.
        return record;
    }
    let view = polled?.graph as { nodes?: AdapterGraphNodeView[] } | undefined;
    if (!Array.isArray(view?.nodes)) {
        try {
            const read = await deps.adapterRequest(
                `/runs/${encodeURIComponent(child.run_id)}`,
                {},
                authorization
            );
            view = read?.graph as { nodes?: AdapterGraphNodeView[] } | undefined;
        } catch {
            return record;
        }
    }
    const viewed = Array.isArray(view?.nodes) ? (view.nodes as AdapterGraphNodeView[]) : [];
    if (!viewed.length) return record;

    const nodes: GraphRunNode[] = [];
    for (const node of handoff.graph.nodes) {
        const seen = viewed.find((item) => item.key === node.key);
        if (!seen || node.filed) {
            nodes.push(node);
            continue;
        }
        const next: GraphRunNode = {
            ...node,
            status: nodeStatus(seen.status),
            steps: Array.isArray(seen.steps) ? seen.steps : node.steps,
            outputs: Array.isArray(seen.outputs) ? seen.outputs : node.outputs,
            error_message: typeof seen.error_message === "string" ? seen.error_message : null
        };
        if (next.status === "completed") {
            const outputs = filableOutputs(next, seen.outputs);
            if (next.declared_outputs.length && !outputs.length) {
                // Every step finished, yet none said where an output is. Filing the node
                // as done with nothing to show would hide that for good.
                next.status = "failed";
                next.error_message =
                    "the flow finished but its steps did not report where its outputs are";
                await closeNode(deps, record, next, "failed", []);
            } else {
                await closeNode(deps, record, next, "completed", outputs);
            }
        } else if (next.status === "failed" || next.status === "cancelled") {
            next.status = "failed";
            await closeNode(deps, record, next, "failed", []);
        }
        nodes.push(next);
    }
    const settled = nodes.every((node) => node.filed);
    const next: Record<string, unknown> = {
        adapter_run_ids: [
            { ...child, status: String(polled?.status || child.status || "running") }
        ],
        output_handoff: { graph: { ...handoff.graph, nodes } }
    };
    if (settled) {
        const failed = nodes.filter((node) => node.status !== "completed");
        next.status = failed.length ? "failed" : "completed";
        if (failed.length) {
            next.failure_code = "GRAPH_NODE_FAILED";
            next.error_message =
                failed
                    .map((node) => `${node.key}: ${node.error_message || node.status}`)
                    .join("; ") || "a node of the graph failed";
        } else {
            next.model_result = {
                nodes: Object.fromEntries(
                    nodes.map((node) => [node.key, filableOutputs(node, node.outputs)])
                )
            };
        }
    }
    const updated = await deps.store.update(record.id, next);
    return updated || { ...record, ...next };
}

/** Close one node's execution, and remember it so it is not closed again. */
async function closeNode(
    deps: GraphDeps,
    record: UnifiedExecutionRecord,
    node: GraphRunNode,
    status: "completed" | "failed",
    outputs: { model_io_id: string; name: string; url: string }[]
): Promise<void> {
    if (node.execution_id) {
        await deps.flows.finishFlowExecution(
            record.thread_id,
            node.model_id,
            node.execution_id,
            status,
            outputs
        );
    }
    node.filed = true;
}

/** The nodes of a graph run, as the record last saw them from the adapter's graph view. */
export function graphRunNodes(record: UnifiedExecutionRecord) {
    return (handoffOf(record)?.graph.nodes || []).map((node) => ({
        key: node.key,
        model_id: node.model_id,
        execution_id: node.execution_id,
        status: node.status,
        steps: node.steps,
        outputs: node.outputs,
        ...(node.error_message ? { error_message: node.error_message } : {})
    }));
}

/** One stage per step of each node. A graph has no model stage. */
export function graphStages(record: UnifiedExecutionRecord): FlowStage[] {
    const child = ((record.adapter_run_ids || []) as GraphRunChild[])[0];
    const providerIds: Record<string, string> = {};
    if (child?.tapis_workflow_id) providerIds.workflow_id = child.tapis_workflow_id;
    if (child?.tapis_run_id) providerIds.run_id = child.tapis_run_id;
    const stages: FlowStage[] = [];
    for (const node of handoffOf(record)?.graph.nodes || []) {
        const steps = node.steps as {
            step?: number;
            name?: unknown;
            depends_on?: unknown;
            status?: unknown;
            task_id?: unknown;
            message?: string;
        }[];
        if (!steps.length) {
            stages.push({
                stage_id: `${node.key}-flow`,
                type: "flow_step",
                depends_on: [],
                status: node.status,
                provider: "tapis-workflows",
                provider_ids: providerIds,
                error_message: node.error_message || null
            });
            continue;
        }
        for (const step of steps) {
            stages.push({
                stage_id: `${node.key}-step-${step.step}`,
                type: "flow_step",
                name: typeof step.name === "string" ? step.name : undefined,
                depends_on: (Array.isArray(step.depends_on) ? step.depends_on : []).map(
                    (number: unknown) => `${node.key}-step-${number}`
                ),
                status: String(step.status || "pending"),
                provider: "tapis-workflows",
                provider_ids: {
                    ...providerIds,
                    ...(typeof step.task_id === "string" ? { task_id: step.task_id } : {})
                },
                error_message: step.status === "failed" ? step.message || null : null
            });
        }
    }
    return stages;
}
