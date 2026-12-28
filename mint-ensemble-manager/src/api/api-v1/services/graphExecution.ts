/**
 * Running a thread's graph of models.
 *
 * A thread may hold a graph: flow models (nodes) whose outputs feed other flows'
 * inputs (links), and at most one plain model, which may only be a source of links.
 * The SVO adapter compiles the whole graph into one Tapis Workflows pipeline; this
 * module is the thread's side of that, beside `flowExecution.ts`: it keeps the saved
 * graph, binds each flow node's datasets as `planFlow` does, runs the graph under one
 * lock, and files each node's outputs on that node's own thread model as soon as the
 * node is done. The model node runs as the composite path's model task: its datasets
 * are the thread's own bindings, read by the composite builder at submit.
 *
 * A graph run is one `unified_execution` record with `model_id` "graph". What is
 * particular to the graph lives in the record's `output_handoff` (a jsonb column no
 * graph run otherwise uses): `{ graph: { digest, nodes: [...] } }`, one entry per
 * node with its key, thread model, execution id, declared outputs and last seen
 * status, steps and outputs. No column is added.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { asBearerHeader, type BearerHeader } from "@/utils/credentials";
import { NotFoundError, UnifiedExecutionError } from "@/classes/common/errors";
import { adapterInternalSecret } from "./adapterConfig";
import {
    ageMs,
    bindFlowInputs,
    FlowDeps,
    FlowStage,
    FlowThreadContext,
    GRAPH_RUN_MODEL_ID,
    graphRunModelIds,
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

/** What the composite path allows a model's job, when the runner names no limit. */
const DEFAULT_MAX_MINUTES = 60;

export type GraphNodeKind = "flow" | "model";

export type ReusePolicy = "if_identical" | "always_rerun";

const REUSE_POLICIES: ReusePolicy[] = ["if_identical", "always_rerun"];

export interface GraphNode {
    key: string;
    /** The thread model's configuration id. */
    model_id: string;
    /** What the node is. A snapshot saved before models could be nodes has none: a flow. */
    kind?: GraphNodeKind;
    /** Absent: the adapter's default for the node (always_rerun when it calls with a secret). */
    reuse_policy?: ReusePolicy;
}

/** A link ends at one of the target flow's inputs or one of its (linkable) settings. */
export interface GraphLink {
    from: { node: string; output: number };
    to: { node: string; input?: string; setting?: string };
}

/**
 * A copy of a node's output the user bound in place of what the node made. The links that
 * read `(node, output)` read this file instead. `recorded_by` and `recorded_at` are the
 * server's stamps: whoever saved the edit, and when.
 */
export interface GraphEdit {
    node: string;
    output: number;
    output_id: string;
    url: string;
    dataset_id: string;
    resource_id: string;
    from_run_id?: string;
    recorded_by?: string;
    recorded_at?: string;
    /** HMAC of the edit and its stamps (see `signStamp`). Never sent to a client or the adapter. */
    recorded_sig?: string;
}

/** What `thread.graph_json` holds. */
export interface GraphSnapshot {
    nodes: GraphNode[];
    links: GraphLink[];
    /** Absent on a snapshot saved before edits existed: none. */
    edits?: GraphEdit[];
    updated_by: string;
    updated_at: string;
}

/** The parts of an edit a change after planning must not slip past. */
export type PlannedEdit = Pick<GraphEdit, "node" | "output" | "output_id" | "url" | "resource_id">;

/** The most edits a graph holds, and the largest a PUT body may be. */
const MAX_EDITS = 8;
const MAX_GRAPH_BODY_BYTES = 64 * 1024;
const MAX_EDIT_FIELD = 2048;

/** What the plan id carries for a graph. Small: the plan id is an indexed column. */
export interface GraphPlan {
    adapter_plan_id: string;
    graph_digest: string;
    /** Who planned it. The plan holds that user's datasets, so only they may run it. */
    planned_by: string;
    nodes: GraphNode[];
    /**
     * A digest of the links and of the edits as planned, to refuse a submit after the
     * saved graph has changed. Digests, not the lists: the plan is encoded into its id,
     * a uniquely indexed column, and full links pushed a five-node graph past its limit.
     */
    links_digest?: string;
    edits_digest?: string;
    /** A plan made before the digests carried the lists themselves. */
    links?: GraphLink[];
    edits?: PlannedEdit[];
    /** The model node and the declared output its links take, when the graph has one. */
    model?: { key: string; output_name: string };
    /**
     * The setting names the adapter keeps run-wide, unprefixed (start_date, publish
     * parameters, ...). The adapter's own list, so submit sends values by the same rule.
     */
    shared_arguments: string[];
}

/** Where a thread's graph is kept. Both calls act as the caller, so the thread's own permissions decide. */
export interface ThreadGraphStore {
    /** The saved graph, or null. Throws NotFoundError when the caller may not read the thread. */
    read(threadId: string, authorization: BearerHeader): Promise<GraphSnapshot | null>;
    /** Replace the saved graph. Throws ForbiddenError when the caller may not change the thread. */
    write(threadId: string, snapshot: GraphSnapshot, authorization: BearerHeader): Promise<void>;
}

/** The composite path's model task: what the adapter runs for a plain model. */
export interface ModelTaskDescriptor {
    execution_id: string;
    configuration_id: string;
    required_secrets: unknown[];
    output_uri: string;
    output_name: string;
    output_format?: string;
    output_file?: string;
    job_definition: unknown;
}

export interface GraphDeps extends FlowDeps {
    graphs: ThreadGraphStore;
    /**
     * Build a plain model's task as the composite path does: it records the model's
     * execution and returns the descriptor the adapter submit carries. `workflowPath`
     * names the run, to give its output a durable place.
     */
    buildModelTask?(
        body: {
            thread_id: string;
            model_id: string;
            output_name: string;
            max_minutes?: number;
            queue?: string;
        },
        workflowPath: string,
        authorization: string
    ): Promise<ModelTaskDescriptor>;
}

/** The client's request to submit a graph plan. Unvalidated: each field is checked where it is read. */
export interface GraphSubmitBody {
    [key: string]: unknown;
    graph_digest?: unknown;
    accepted_nodes?: unknown;
    force_fresh?: unknown;
    parameter_values?: Record<string, unknown>;
    idempotency_key?: string;
}

/** Where a reused node's result came from: an earlier run of the same node. */
export interface ReusedFrom {
    run_id: string;
    node_key: string;
    completed_at: string;
    /** "identical" or "policy": why the earlier result was taken. */
    reason?: string;
    /** How old the earlier result was when the adapter reported it. */
    age_seconds?: number;
}

/** What the adapter says about an edited output: whose copy it is and which file. */
export interface EditedOutput {
    recorded_by?: string;
    recorded_at?: string;
    dataset_id?: string;
    resource_id?: string;
    url?: string;
    sha256?: string;
    /** Where the node's own result was in this run, which the copy replaced. */
    original_location?: string;
}

/** One node of a graph run as the record keeps it. */
export interface GraphRunNode {
    key: string;
    model_id: string;
    execution_id: string | null;
    /** The outputs the node's flow declares, to file each as a result. */
    declared_outputs: { model_io_id: string; name: string }[];
    /** Absent on a run recorded before models could be nodes: a flow. */
    kind?: GraphNodeKind;
    /** The node's status as the adapter's graph view last reported it. */
    status: string;
    steps: unknown[];
    outputs: unknown[];
    /** Whether the node's execution has been closed. */
    filed: boolean;
    error_message?: string | null;
    /** Set when the adapter reused an earlier run's result instead of running the node. */
    reused_from?: ReusedFrom;
    /** A model node's job as the adapter's view reports it: {uuid, verified, health}. */
    job?: unknown;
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
    /** Why the node failed or was skipped. The adapter sends `message`. */
    message?: unknown;
    error_message?: unknown;
    /** A reused node says which earlier run its outputs came from. */
    reused_from?: unknown;
    /** A model node's job: {uuid, verified, health}. */
    job?: unknown;
}

function problem(status: number, message: string, code: string, details?: unknown) {
    return new UnifiedExecutionError(status, message, code, details);
}

const isString = (value: unknown): value is string => typeof value === "string" && value !== "";

/** One link: from {node, output: index} to {node, input} or {node, setting}, exactly one of the two. */
function readLink(raw: unknown): GraphLink {
    const link = raw as GraphLink | null;
    const to = link?.to as { node?: unknown; input?: unknown; setting?: unknown } | undefined;
    const input = to?.input ?? undefined;
    const setting = to?.setting ?? undefined;
    if (
        typeof link?.from?.node !== "string" ||
        !Number.isInteger(link.from.output) ||
        typeof to?.node !== "string" ||
        (input === undefined) === (setting === undefined) ||
        (input !== undefined && !isString(input)) ||
        (setting !== undefined && !isString(setting))
    ) {
        throw problem(
            422,
            "a link goes from {node, output: index} to {node, input: id} or {node, setting: name}, one of the two",
            "GRAPH_LINK_INVALID"
        );
    }
    return {
        from: { node: link.from.node, output: link.from.output },
        to: {
            node: to.node,
            ...(input === undefined ? { setting: setting as string } : { input: input as string })
        }
    };
}

/**
 * One edit, checked for shape. A stamp is kept only when it is a string: a PUT overwrites
 * the stamps of every edit it saves, so a client's own never survive; a saved snapshot's are read.
 */
function readEdit(raw: unknown, keys: Set<string>): GraphEdit {
    const edit = raw as Record<string, unknown> | null;
    const bad = (message: string) =>
        problem(422, message, "GRAPH_EDIT_INVALID", {
            node: typeof edit?.node === "string" ? edit.node : null,
            output: typeof edit?.output === "number" ? edit.output : null
        });
    if (!edit || typeof edit !== "object") throw bad("an edit is an object");
    if (!isString(edit.node) || !keys.has(edit.node)) {
        throw bad("an edit names a node of the graph");
    }
    if (!Number.isInteger(edit.output) || (edit.output as number) < 0) {
        throw bad("an edit names the output by its index, a non-negative integer");
    }
    for (const field of ["output_id", "url", "dataset_id", "resource_id"] as const) {
        const value = edit[field];
        if (!isString(value) || value.length > MAX_EDIT_FIELD) {
            throw bad(`an edit needs ${field}, a non-empty string`);
        }
    }
    if (
        edit.from_run_id !== undefined &&
        (!isString(edit.from_run_id) || edit.from_run_id.length > MAX_EDIT_FIELD)
    ) {
        throw bad("from_run_id is a run id");
    }
    return {
        node: edit.node,
        output: edit.output as number,
        output_id: edit.output_id as string,
        url: edit.url as string,
        dataset_id: edit.dataset_id as string,
        resource_id: edit.resource_id as string,
        ...(edit.from_run_id === undefined ? {} : { from_run_id: edit.from_run_id as string }),
        ...(typeof edit.recorded_by === "string" ? { recorded_by: edit.recorded_by } : {}),
        ...(typeof edit.recorded_at === "string" ? { recorded_at: edit.recorded_at } : {}),
        ...(typeof edit.recorded_sig === "string" ? { recorded_sig: edit.recorded_sig } : {})
    };
}

/**
 * The key stamps are signed with: the adapter shared secret, else a random key made once
 * per process, so a stamp is never trusted without a key only the server holds.
 */
let processKey: Buffer | undefined;
function stampKey(): string | Buffer {
    return adapterInternalSecret() || (processKey ??= randomBytes(32));
}

/**
 * The signature of an edit's stamp: HMAC-SHA256, hex, over
 * `thread_id|node|output|output_id|url|resource_id|recorded_by|recorded_at`.
 * `thread.graph_json` is writable by a thread's writers directly, so a stamp without a
 * valid signature is not evidence of who recorded the edit.
 */
export function signStamp(threadId: string, edit: GraphEdit): string {
    const input = [
        threadId,
        edit.node,
        edit.output,
        edit.output_id,
        edit.url,
        edit.resource_id,
        edit.recorded_by,
        edit.recorded_at
    ].join("|");
    return createHmac("sha256", stampKey()).update(input).digest("hex");
}

/**
 * The saved edits as they may be trusted and shown: `recorded_sig` is removed, and
 * `recorded_by`/`recorded_at` too when the signature is missing or does not verify (the
 * edit then has no recorder: foreign, so the runner must accept it).
 */
export function trustedEdits(threadId: string, edits: GraphEdit[]): GraphEdit[] {
    return edits.map((edit) => {
        const { recorded_sig: sig, ...rest } = edit;
        const expected = isString(sig) ? Buffer.from(signStamp(threadId, edit), "hex") : null;
        const given = isString(sig) ? Buffer.from(sig, "hex") : null;
        const valid =
            isString(edit.recorded_by) &&
            isString(edit.recorded_at) &&
            expected !== null &&
            given !== null &&
            expected.length === given.length &&
            timingSafeEqual(expected, given);
        if (valid) return rest;
        delete rest.recorded_by;
        delete rest.recorded_at;
        return rest;
    });
}

/**
 * The edits as the adapter is told them: a `from_run_id` that is a unified run id (`ue_...`)
 * becomes the adapter run id of that run, which the adapter looks up; one that is not a
 * graph run of this thread is dropped; any other id is passed as it is.
 */
async function adapterEdits(
    deps: GraphDeps,
    threadId: string,
    edits: GraphEdit[]
): Promise<GraphEdit[]> {
    let runs: UnifiedExecutionRecord[] | undefined;
    const out: GraphEdit[] = [];
    for (const edit of edits) {
        const from = edit.from_run_id;
        const rest: GraphEdit = { ...edit };
        delete rest.from_run_id;
        delete rest.recorded_sig;
        if (!isString(from)) {
            out.push(rest);
            continue;
        }
        if (!from.startsWith("ue_")) {
            out.push({ ...rest, from_run_id: from });
            continue;
        }
        runs ??= await deps.store.listByThread(threadId, GRAPH_MODEL_ID);
        const run = runs.find((candidate) => deps.parentRunId(candidate.id) === from);
        const adapterRun = (run?.adapter_run_ids as { run_id?: unknown }[] | undefined)?.[0]
            ?.run_id;
        out.push(isString(adapterRun) ? { ...rest, from_run_id: adapterRun } : rest);
    }
    return out;
}

/**
 * The body of a PUT, or a saved snapshot: nodes, links and edits, checked for shape only.
 * The adapter checks the rest. A snapshot saved before edits existed has none.
 */
export function readGraphBody(body: unknown): {
    nodes: GraphNode[];
    links: GraphLink[];
    edits: GraphEdit[];
} {
    const value = body as { nodes?: unknown; links?: unknown; edits?: unknown } | null | undefined;
    if (!value || !Array.isArray(value.nodes) || !value.nodes.length) {
        throw problem(422, "a graph needs at least one node", "GRAPH_INVALID");
    }
    const nodes: GraphNode[] = [];
    const keys = new Set<string>();
    const models = new Set<string>();
    for (const raw of value.nodes) {
        const node = raw as {
            key?: unknown;
            model_id?: unknown;
            kind?: unknown;
            reuse_policy?: unknown;
        } | null;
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
        if (node.kind !== undefined && node.kind !== "flow" && node.kind !== "model") {
            throw problem(422, 'a node is of kind "flow" or "model"', "GRAPH_INVALID", {
                key: node.key,
                kind: node.kind
            });
        }
        if (
            node.reuse_policy !== undefined &&
            !REUSE_POLICIES.includes(node.reuse_policy as ReusePolicy)
        ) {
            throw problem(
                422,
                'a node\'s reuse_policy is "if_identical" or "always_rerun"',
                "GRAPH_REUSE_POLICY_INVALID",
                { key: node.key, reuse_policy: node.reuse_policy }
            );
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
        nodes.push({
            key: node.key,
            model_id: node.model_id,
            ...(node.kind ? { kind: node.kind as GraphNodeKind } : {}),
            ...(node.reuse_policy ? { reuse_policy: node.reuse_policy as ReusePolicy } : {})
        });
    }
    const links = (Array.isArray(value.links) ? value.links : []).map(readLink);
    if (value.edits !== undefined && value.edits !== null && !Array.isArray(value.edits)) {
        throw problem(422, "edits is a list", "GRAPH_EDIT_INVALID");
    }
    const listed = (value.edits as unknown[] | undefined | null) || [];
    if (listed.length > MAX_EDITS) {
        throw problem(422, `a graph holds ${MAX_EDITS} edits at most`, "GRAPH_EDIT_INVALID", {
            max: MAX_EDITS
        });
    }
    const edits = listed.map((raw) => readEdit(raw, keys));
    const seen = new Set<string>();
    for (const edit of edits) {
        const id = `${edit.node}.${edit.output}`;
        if (seen.has(id)) {
            throw problem(422, "an output has one edit at most", "GRAPH_EDIT_INVALID", {
                node: edit.node,
                output: edit.output
            });
        }
        seen.add(id);
    }
    return { nodes, links, edits };
}

/**
 * Stamp each edit of a PUT with who saved it and when. An edit unchanged from the saved
 * snapshot (same node, output, output id, file) keeps its saved stamps; a new or changed one
 * is stamped from the caller. Whatever stamps the client sent are ignored.
 */
export function stampEdits(
    threadId: string,
    edits: GraphEdit[],
    previous: GraphEdit[],
    caller: string
): GraphEdit[] {
    const now = new Date().toISOString();
    return edits.map((edit) => {
        const bare: GraphEdit = { ...edit };
        delete bare.recorded_by;
        delete bare.recorded_at;
        delete bare.recorded_sig;
        const before = previous.find(
            (other) => other.node === edit.node && other.output === edit.output
        );
        const unchanged =
            before &&
            before.output_id === edit.output_id &&
            before.url === edit.url &&
            before.resource_id === edit.resource_id &&
            isString(before.recorded_by) &&
            isString(before.recorded_at);
        const stamped: GraphEdit = {
            ...bare,
            recorded_by: unchanged ? (before.recorded_by as string) : caller,
            recorded_at: unchanged ? (before.recorded_at as string) : now
        };
        return { ...stamped, recorded_sig: signStamp(threadId, stamped) };
    });
}

interface NodeContext {
    node: GraphNode;
    kind: GraphNodeKind;
    context: FlowThreadContext;
}

/**
 * Read each node's model as the caller. A node that is not a model of this thread, or
 * is not what it is declared to be, is refused here, before the adapter is asked
 * anything. A model that is not a flow is a plain model node.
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
        const kind: GraphNodeKind = context.is_flow ? "flow" : "model";
        if (node.kind === "flow" && kind !== "flow") {
            throw problem(
                422,
                `node ${node.key} is declared a flow but is not one`,
                "GRAPH_NODE_NOT_A_FLOW",
                { node: node.key, model_id: node.model_id }
            );
        }
        if (node.kind === "model" && kind !== "model") {
            throw problem(
                422,
                `node ${node.key} is declared a model but is a flow; declare it kind "flow"`,
                "GRAPH_INVALID",
                { node: node.key, model_id: node.model_id }
            );
        }
        if (kind === "model") {
            context = await readModelNode(deps, threadId, node, authorization, access);
        }
        if (!context.caller) {
            throw problem(401, "a Tapis token is required to use a graph", "AUTH_REQUIRED");
        }
        read.push({ node, kind, context });
    }
    return read;
}

/** A plain model node as a context: no inputs or settings of its own, the model's declared outputs. */
async function readModelNode(
    deps: GraphDeps,
    threadId: string,
    node: GraphNode,
    authorization: string,
    access: "read" | "write"
): Promise<FlowThreadContext> {
    try {
        const model = await deps.flows.modelContext(
            { thread_id: threadId, model_id: node.model_id },
            authorization,
            access
        );
        return {
            is_flow: false,
            caller: model.caller,
            thread_bindings: {},
            inputs: [],
            parameters: [],
            outputs: model.outputs
        };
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
}

/**
 * The graph's one model node, if it has one, and the output its links take. Refused: a
 * second model, a model that a link feeds, and links from a model's different outputs.
 * The adapter checks the same; this is so a saved graph never holds one.
 */
function checkModelNode(
    read: NodeContext[],
    links: GraphLink[]
): { key: string; output: number } | null {
    const models = read.filter((entry) => entry.kind === "model").map((entry) => entry.node.key);
    if (models.length > 1) {
        throw problem(422, "a graph holds one plain model at most", "GRAPH_TOO_MANY_MODELS", {
            nodes: models
        });
    }
    if (!models.length) return null;
    const [key] = models;
    const fed = links.find((link) => link.to.node === key);
    if (fed) {
        throw problem(
            422,
            `node ${key} is a plain model; it can only feed other nodes`,
            "GRAPH_MODEL_LINK_TARGET",
            { node: key, input: fed.to.input ?? null, setting: fed.to.setting ?? null }
        );
    }
    const outputs = [
        ...new Set(links.filter((link) => link.from.node === key).map((link) => link.from.output))
    ];
    if (outputs.length > 1) {
        throw problem(
            422,
            `links from model node ${key} must all take the same output`,
            "GRAPH_MODEL_ONE_OUTPUT",
            { node: key, outputs }
        );
    }
    return { key, output: outputs[0] ?? 0 };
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
    for (const { node, kind, context } of read) {
        if (kind === "model") {
            // Its datasets are the thread's own bindings, which the composite builder reads at submit.
            bound.push({
                node,
                kind,
                context,
                request: {
                    key: node.key,
                    kind: "model",
                    configuration_id: node.model_id,
                    ...(node.reuse_policy ? { reuse_policy: node.reuse_policy } : {})
                }
            });
            continue;
        }
        // Only a linked input is left out; a linked setting is no dataset.
        const fed = new Set(
            links
                .filter((link) => link.to.node === node.key && link.to.input !== undefined)
                .map((link) => link.to.input as string)
        );
        const { inputs, collections, region } = await bindFlowInputs(deps, context, authorization, {
            skip: fed,
            lenient
        });
        bound.push({
            node,
            kind,
            context,
            request: {
                key: node.key,
                kind: "flow",
                flow_id: node.model_id,
                ...(node.reuse_policy ? { reuse_policy: node.reuse_policy } : {}),
                inputs,
                ...(Object.keys(collections).length ? { collections } : {}),
                ...(region ? { region } : {})
            }
        });
    }
    return bound;
}

/** The parts of an edit a plan freezes. */
function plannedEdit(edit: GraphEdit): PlannedEdit {
    return {
        node: edit.node,
        output: edit.output,
        output_id: edit.output_id,
        url: edit.url,
        resource_id: edit.resource_id
    };
}

function requireAuthorization(authorization: string | undefined, what: string): BearerHeader {
    // A bare token is refused here, not passed on: the stores send this value as the
    // Authorization header, and a token without "Bearer " fails there instead (#555).
    const header = asBearerHeader(authorization);
    if (!header) {
        throw problem(401, `a Tapis token is required to ${what}`, "AUTH_REQUIRED");
    }
    return header;
}

/** The saved graph of a thread, as the caller may read it. */
export async function getGraph(
    deps: Pick<GraphDeps, "graphs">,
    threadId: string,
    authorization: string | undefined
): Promise<{ graph: GraphSnapshot | null }> {
    const graph = await deps.graphs.read(
        threadId,
        requireAuthorization(authorization, "read a graph")
    );
    return {
        graph: graph && {
            ...graph,
            edits: Array.isArray(graph.edits) ? trustedEdits(threadId, graph.edits) : []
        }
    };
}

/**
 * Save a thread's graph. The caller must be able to change the thread; every node
 * must be a model of it, a flow or (once) a plain model that only feeds others; the
 * adapter checks the links with a plan that inserts nothing, and what it finds wrong
 * comes back as a 422 with its problems.
 */
export async function saveGraph(
    deps: GraphDeps,
    threadId: string,
    body: unknown,
    authorization: string | undefined
): Promise<{ graph: GraphSnapshot; gaps: GraphGap[] }> {
    const token = requireAuthorization(authorization, "save a graph");
    if (Buffer.byteLength(JSON.stringify(body ?? null)) > MAX_GRAPH_BODY_BYTES) {
        throw problem(
            413,
            `a graph is ${MAX_GRAPH_BODY_BYTES / 1024} KB at most`,
            "GRAPH_TOO_LARGE"
        );
    }
    const { nodes, links, edits: sent } = readGraphBody(body);
    const base = (body as { base_updated_at?: unknown }).base_updated_at;
    if (base !== undefined && (typeof base !== "string" || Number.isNaN(Date.parse(base)))) {
        throw problem(422, "base_updated_at is a timestamp", "GRAPH_INVALID");
    }
    // A graph may be saved before every dataset is bound: the adapter checks the links.
    const read = await readNodes(deps, threadId, nodes, token, "write");
    checkModelNode(read, links);
    const caller = read[0].context.caller as string;
    const previous = await deps.graphs.read(threadId, token);
    // The graph was saved by someone else since the caller loaded it: theirs is not overwritten unseen.
    if (
        typeof base === "string" &&
        previous?.updated_at &&
        Date.parse(previous.updated_at) > Date.parse(base)
    ) {
        throw problem(
            409,
            "the thread's graph was saved by someone else since you loaded it; reload it",
            "GRAPH_STALE",
            { updated_at: previous.updated_at, updated_by: previous.updated_by }
        );
    }
    const edits = stampEdits(
        threadId,
        sent,
        Array.isArray(previous?.edits) ? trustedEdits(threadId, previous.edits) : [],
        caller
    );
    const bound = await bindNodes(deps, read, links, token, true);
    const checked = await deps.adapterRequest(
        "/plans/graph",
        {
            asUser: true,
            method: "POST",
            body: {
                thread_id: threadId,
                check_only: true,
                nodes: bound.map((entry) => entry.request),
                links,
                ...(edits.length ? { edits: await adapterEdits(deps, threadId, edits) } : {})
            }
        },
        token
    );
    const snapshot: GraphSnapshot = {
        nodes: read.map(({ node, kind }) => ({ ...node, kind })),
        links,
        edits,
        updated_by: caller,
        updated_at: new Date().toISOString()
    };
    await deps.graphs.write(threadId, snapshot, token);
    return {
        graph: { ...snapshot, edits: trustedEdits(threadId, edits) },
        gaps: readGaps(checked)
    };
}

/**
 * Check a saved graph with the adapter's plan that inserts nothing, and return its gaps.
 * The graph is not written. Used after something else rewrote the graph (a model's update).
 */
export async function checkGraphGaps(
    deps: GraphDeps,
    threadId: string,
    snapshot: Pick<GraphSnapshot, "nodes" | "links" | "edits">,
    authorization: BearerHeader
): Promise<GraphGap[]> {
    const read = await readNodes(deps, threadId, snapshot.nodes, authorization, "read");
    checkModelNode(read, snapshot.links);
    const bound = await bindNodes(deps, read, snapshot.links, authorization, true);
    const edits = Array.isArray(snapshot.edits) ? snapshot.edits : [];
    const checked = await deps.adapterRequest(
        "/plans/graph",
        {
            asUser: true,
            method: "POST",
            body: {
                thread_id: threadId,
                check_only: true,
                nodes: bound.map((entry) => entry.request),
                links: snapshot.links,
                ...(edits.length ? { edits: await adapterEdits(deps, threadId, edits) } : {})
            }
        },
        authorization
    );
    return readGaps(checked);
}

/** A required flow input with neither a link nor a dataset: the graph saves, and does not run yet. */
export interface GraphGap {
    node: string;
    input: string;
}

/** The adapter check's gaps, or none from an adapter that predates them. */
function readGaps(checked: unknown): GraphGap[] {
    const listed = (checked as { gaps?: unknown } | null | undefined)?.gaps;
    if (!Array.isArray(listed)) return [];
    return listed.flatMap((item) => {
        const { node, input } = (item ?? {}) as { node?: unknown; input?: unknown };
        return typeof node === "string" && typeof input === "string" ? [{ node, input }] : [];
    });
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

/**
 * Run-wide names an adapter from before it listed `shared_arguments` leaves unprefixed.
 * Only a fallback for such an adapter: the dates are the settings a thread always binds.
 */
const FALLBACK_SHARED_ARGUMENTS = ["start_date", "end_date"];

/** The adapter's list of unprefixed names from its plan response, else the fallback. */
function readSharedArguments(planned: AdapterResponse): string[] {
    const listed = [
        (planned?.plan_json?.graph as { shared_arguments?: unknown } | undefined)?.shared_arguments,
        (planned?.graph as { shared_arguments?: unknown } | undefined)?.shared_arguments
    ].find(Array.isArray) as unknown[] | undefined;
    return listed
        ? listed.filter((name): name is string => typeof name === "string")
        : FALLBACK_SHARED_ARGUMENTS;
}

/**
 * A node's thread values under the names the merged plan gives them: `n<key>__<name>`,
 * except a run-wide (shared) name, which the adapter takes as it is.
 */
function nodeValues(
    key: string,
    context: FlowThreadContext,
    shared: ReadonlySet<string>
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(threadValues(context)).map(([name, value]) => [
            shared.has(name) ? name : `n${key}__${name}`,
            value
        ])
    );
}

/**
 * Every node's values in one map. A shared name several nodes give the same value is
 * sent once; different values for it have no right answer. Those are refused when
 * `strict`, and left out otherwise (the caller has to give one).
 */
function mergedValues(
    entries: { node: GraphNode; context: FlowThreadContext }[],
    shared: ReadonlySet<string>,
    strict: boolean,
    overridden: ReadonlySet<string> = new Set()
): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    const owners = new Map<string, string[]>();
    const conflicts = new Set<string>();
    for (const { node, context } of entries) {
        for (const [name, value] of Object.entries(nodeValues(node.key, context, shared))) {
            if (!shared.has(name)) {
                values[name] = value;
                continue;
            }
            owners.set(name, [...(owners.get(name) || []), node.key]);
            if (name in values && JSON.stringify(values[name]) !== JSON.stringify(value)) {
                conflicts.add(name);
            }
            values[name] = name in values ? values[name] : value;
        }
    }
    for (const name of conflicts) {
        if (overridden.has(name)) continue;
        if (strict) {
            throw problem(
                422,
                `nodes give different values for the shared setting ${name}; give one value`,
                "GRAPH_SHARED_VALUE_CONFLICT",
                { setting: name, nodes: owners.get(name) }
            );
        }
        delete values[name];
    }
    return values;
}

interface AdapterGraphPlanNode {
    [key: string]: unknown;
    key?: unknown;
    name?: unknown;
    flow_name?: unknown;
    settings?: unknown;
    /** A model node: the declared outputs (ids and labels) and the one its links take. */
    outputs?: unknown;
    output_index?: unknown;
    /** {policy, default, reasons}: the reuse policy in force and what the default came from. */
    reuse?: unknown;
    /** What the planner must accept for this node: the adapter's lists. */
    unaccepted?: unknown;
}

/** One thing a node sends to an outside service, as the adapter lists it. */
interface SendsData {
    service?: unknown;
    what?: unknown;
    step?: unknown;
}

/** An edit that another user bound, which the planner must accept for the node it sits under. */
interface ForeignEdit {
    node?: unknown;
    output?: unknown;
    recorded_by?: unknown;
}

const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** A field of the adapter's graph block, wherever the response carries it. */
function graphField(planned: AdapterResponse, name: string): unknown {
    return (
        (planned?.graph as Record<string, unknown> | undefined)?.[name] ??
        (planned?.plan_json?.graph as Record<string, unknown> | undefined)?.[name]
    );
}

/** The node's reuse block as the adapter gives it: {policy, default, reasons}. */
function readReuse(raw: unknown) {
    const reuse = raw as { policy?: unknown; default?: unknown; reasons?: unknown } | null;
    if (!reuse || typeof reuse !== "object") return undefined;
    return {
        policy: reuse.policy ?? null,
        default: reuse.default ?? null,
        reasons: listOf<unknown>(reuse.reasons)
    };
}

/**
 * What a node's acceptance block lists beside its defaults and links: what it sends to an
 * outside service, and edits another user bound. The adapter's per-node `unaccepted` lists
 * decide (a reused node has none); an adapter that gives none leaves the whole lists.
 */
function acceptanceExtras(
    key: string,
    adapterNode: AdapterGraphPlanNode | undefined,
    sendsData: (SendsData & { node?: unknown })[],
    edits: ForeignEdit[],
    plannedBy: string
) {
    const unaccepted = adapterNode?.unaccepted as
        { sends_data?: unknown; edits?: unknown } | null | undefined;
    return {
        sends_data: Array.isArray(unaccepted?.sends_data)
            ? unaccepted.sends_data
            : sendsData
                  .filter((item) => item.node === key)
                  .map(({ service, what, step }) => ({ service, what, step })),
        edits: Array.isArray(unaccepted?.edits)
            ? unaccepted.edits
            : edits
                  .filter((edit) => edit.node === key && edit.recorded_by !== plannedBy)
                  .map(({ node, output, recorded_by }) => ({ node, output, recorded_by }))
    };
}

/** The run options of a model node the plan offers, under the plan's `n<key>__` names. */
function modelRunOptions(key: string): UnifiedParameterDefinition[] {
    return [
        {
            name: `n${key}__max_minutes`,
            type: "integer",
            required: false,
            minimum: 1,
            default: DEFAULT_MAX_MINUTES,
            default_source: "model",
            description: "The longest the model's job may run, in minutes."
        },
        {
            name: `n${key}__queue`,
            type: "string",
            required: false,
            default_source: "model",
            description: "The Tapis queue the model's job is submitted to; empty for the app's own."
        }
    ];
}

/**
 * The declared output the model node's links take, by the name the composite path files
 * it under (`model_output_key`). The adapter's declared list comes first, then the
 * model's own, both indexed as the links are.
 */
function modelOutputName(
    adapterNode: AdapterGraphPlanNode | undefined,
    own: { model_io_id: string; name: string }[],
    index: number
): string {
    const listed = Array.isArray(adapterNode?.outputs) ? adapterNode.outputs : [];
    const declared = listed[index] as
        { name?: unknown; label?: unknown; id?: unknown } | string | undefined;
    const fromAdapter =
        typeof declared === "string"
            ? declared
            : [declared?.name, declared?.label, declared?.id].find(
                  (value): value is string => typeof value === "string" && value !== ""
              );
    const name = fromAdapter || own[index]?.name || own[index]?.model_io_id;
    if (!name) {
        throw problem(
            422,
            `the model has no declared output number ${index}`,
            "GRAPH_MODEL_OUTPUT_UNKNOWN",
            { output: index }
        );
    }
    return name;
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
    if (!saved || (Array.isArray(saved.nodes) && !saved.nodes.length)) {
        throw problem(404, "this thread has no graph; save one first", "GRAPH_NOT_FOUND");
    }
    // A thread writer can write the column directly: check its shape as a PUT does.
    const { nodes: savedNodes, links: savedLinks, edits: shapedEdits } = readGraphBody(saved);
    // Only a stamp the server signed names who recorded an edit.
    const savedEdits = trustedEdits(threadId, shapedEdits);
    const read = await readNodes(deps, threadId, savedNodes, token, "read");
    const modelNode = checkModelNode(read, savedLinks);
    const bound = await bindNodes(deps, read, savedLinks, token, false);
    const planned = await deps.adapterRequest(
        "/plans/graph",
        {
            asUser: true,
            method: "POST",
            body: {
                thread_id: threadId,
                nodes: bound.map((entry) => entry.request),
                links: savedLinks,
                ...(savedEdits.length
                    ? { edits: await adapterEdits(deps, threadId, savedEdits) }
                    : {})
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
    // The adapter lists a node in `plan_json.graph.nodes` (its settings) and in `graph.nodes`
    // (its digest view: reuse, unaccepted): the two are read together, key by key.
    const adapterNodes: AdapterGraphPlanNode[] = [];
    const lists = [
        (planJson?.graph as { nodes?: unknown } | undefined)?.nodes,
        (planned.graph as { nodes?: unknown } | undefined)?.nodes
    ];
    for (const list of lists) {
        for (const item of listOf<AdapterGraphPlanNode>(list)) {
            const at = adapterNodes.findIndex((other) => other.key === item.key);
            if (at < 0) adapterNodes.push(item);
            else adapterNodes[at] = { ...adapterNodes[at], ...item };
        }
    }
    const linked = Array.isArray(planJson?.flow?.linked_settings)
        ? (planJson.flow.linked_settings as { node?: unknown }[])
        : [];

    const sharedArguments = readSharedArguments(planned);
    const shared = new Set(sharedArguments);
    const values = mergedValues(bound, shared, false);
    const plannedBy = bound[0].context.caller as string;
    const sendsData = listOf<SendsData & { node?: unknown }>(graphField(planned, "sends_data"));
    const planEdits = listOf<GraphEdit & ForeignEdit>(graphField(planned, "edits"));
    const nodes = bound.map(({ node, kind, context }) => {
        const own = nodeValues(node.key, context, shared);
        const adapterNode = adapterNodes.find((item) => item.key === node.key);
        const extras = acceptanceExtras(node.key, adapterNode, sendsData, planEdits, plannedBy);
        const reuse = readReuse(adapterNode?.reuse);
        if (kind === "model") {
            // No flow author chose anything here: the runner's own options are the parameters.
            return {
                key: node.key,
                model_id: node.model_id,
                kind,
                name: typeof adapterNode?.name === "string" ? adapterNode.name : null,
                ...(reuse ? { reuse } : {}),
                settings: { defaults: {}, links: [], ...extras }
            };
        }
        const names = nodeSettingNames(node.key, parameters, adapterNode?.settings);
        return {
            key: node.key,
            model_id: node.model_id,
            kind,
            name:
                typeof adapterNode?.name === "string"
                    ? adapterNode.name
                    : typeof adapterNode?.flow_name === "string"
                      ? adapterNode.flow_name
                      : null,
            ...(reuse ? { reuse } : {}),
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
                links: linked.filter((item) => item.node === node.key),
                ...extras
            }
        };
    });
    const modelEntry = modelNode && bound.find((entry) => entry.node.key === modelNode.key);
    const plan: GraphPlan = {
        adapter_plan_id: planned.plan_id,
        graph_digest: digest,
        planned_by: bound[0].context.caller as string,
        nodes: read.map(({ node, kind }) => ({ ...node, kind })),
        links_digest: listDigest(savedLinks.map(linkId)),
        edits_digest: listDigest(savedEdits.map(plannedEdit).map(editId)),
        shared_arguments: sharedArguments,
        ...(modelNode && modelEntry
            ? {
                  model: {
                      key: modelNode.key,
                      output_name: modelOutputName(
                          adapterNodes.find((item) => item.key === modelNode.key),
                          modelEntry.context.outputs,
                          modelNode.output
                      )
                  }
              }
            : {})
    };
    return {
        graph: plan,
        nodes,
        parameters: modelNode ? [...parameters, ...modelRunOptions(modelNode.key)] : parameters,
        parameter_values: values,
        // The adapter's view of each edit: original, check, fingerprint_known, stale.
        edits: Array.isArray(graphField(planned, "edits")) ? planEdits : savedEdits,
        sends_data: sendsData,
        ...readSecrets(planJson),
        steps: (planJson?.steps || []).map((step) => ({
            step: step.step,
            name: step.name,
            depends_on: step.depends_on || []
        }))
    };
}

/**
 * Records of this thread that keep a new graph run waiting: the graph's or any node's flow.
 *
 * Best effort: the callers check here and then insert, with nothing to make the two one
 * step, so two submits at the same moment can both pass. A partial unique index on the
 * open runs of a thread is the follow-up that closes that.
 */
export async function openRun(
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

/** An open run of the thread's graph that has this thread model as a node, if any. */
export async function openGraphHolding(
    store: Pick<GraphDeps["store"], "listByThread">,
    threadId: string,
    modelId: string,
    planId: string
): Promise<UnifiedExecutionRecord | undefined> {
    if (!store.listByThread) return undefined;
    return (await store.listByThread(threadId, GRAPH_MODEL_ID)).find(
        (other) => isOpenRun(other, planId) && graphRunModelIds(other).includes(modelId)
    );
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

/** A graph submission the adapter refused before it made a run: failed, with no adapter run. */
function refusedBeforeDispatch(record: UnifiedExecutionRecord): boolean {
    return (
        record.status === "failed" &&
        record.failure_code !== "CANCELLED_BY_USER" &&
        !(record.adapter_run_ids || []).length
    );
}

const linkId = (link: GraphLink) =>
    `${link.from.node}.${link.from.output}>${link.to.node}.${
        link.to.input ?? `setting:${link.to.setting}`
    }`;

const editId = (edit: PlannedEdit) =>
    `${edit.node}.${edit.output}=${edit.output_id}|${edit.url}|${edit.resource_id}`;

/** An order-free digest of a list of ids, for what a plan freezes without carrying it. */
function listDigest(ids: string[]): string {
    return createHash("sha256")
        .update([...ids].sort().join("\n"))
        .digest("hex")
        .slice(0, 32);
}

/**
 * Refuse to run the plan's frozen nodes when the thread's graph is no longer the one
 * that was planned: someone saved another graph in between.
 */
async function assertGraphUnchanged(
    deps: GraphDeps,
    plan: { thread_id: string; graph: GraphPlan },
    token: BearerHeader
): Promise<void> {
    const saved = await deps.graphs.read(plan.thread_id, token);
    const current = saved ? readGraphBody(saved) : { nodes: [], links: [], edits: [] };
    const nodeId = (node: GraphNode) =>
        `${node.key}=${node.model_id}${node.reuse_policy ? `:${node.reuse_policy}` : ""}`;
    const sameSet = (a: string[], b: string[]) =>
        a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
    const now = {
        nodes: current.nodes.map(nodeId),
        links: current.links.map(linkId),
        edits: current.edits.map(plannedEdit).map(editId)
    };
    const nodesDiffer = !sameSet(plan.graph.nodes.map(nodeId), now.nodes);
    // A plan made before the digests carries the lists: compare those.
    const differs = (["links", "edits"] as const).filter((part) => {
        const digest = plan.graph[`${part}_digest`];
        if (digest !== undefined) return digest !== listDigest(now[part]);
        const listed =
            part === "links"
                ? (plan.graph.links || []).map(linkId)
                : (plan.graph.edits || []).map(editId);
        return !sameSet(listed, now[part]);
    });
    if (nodesDiffer) differs.unshift("nodes" as never);
    if (differs.length) {
        throw problem(
            409,
            "the thread's graph was changed after this plan was made; plan it again",
            "GRAPH_CHANGED_SINCE_PLAN",
            Object.fromEntries(differs.map((part) => [part, { current: now[part] }]))
        );
    }
}

const QUEUE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * The model node's run options out of the submitted values (`n<key>__max_minutes`,
 * `n<key>__queue`), checked as the composite path checks them, and the values left for
 * the adapter, which knows no such settings.
 */
function takeModelOptions(
    key: string,
    values: Record<string, unknown>
): { args: Record<string, unknown>; maxMinutes?: number; queue?: string } {
    const minutesName = `n${key}__max_minutes`;
    const queueName = `n${key}__queue`;
    const empty = (value: unknown) => value === undefined || value === null || value === "";
    const rawMinutes = values[minutesName];
    const rawQueue = values[queueName];
    let maxMinutes: number | undefined;
    if (!empty(rawMinutes)) {
        const minutes = Number(rawMinutes);
        if (
            (typeof rawMinutes !== "number" && typeof rawMinutes !== "string") ||
            !/^\d+$/.test(String(rawMinutes)) ||
            !Number.isSafeInteger(minutes) ||
            minutes < 1
        ) {
            throw problem(422, "max_minutes must be a positive integer", "INVALID_MAX_MINUTES");
        }
        maxMinutes = minutes;
    }
    if (!empty(rawQueue) && (typeof rawQueue !== "string" || !QUEUE_NAME.test(rawQueue))) {
        throw problem(422, "queue must be a queue name", "INVALID_QUEUE");
    }
    return {
        args: Object.fromEntries(
            Object.entries(values).filter(([name]) => name !== minutesName && name !== queueName)
        ),
        ...(maxMinutes === undefined ? {} : { maxMinutes }),
        ...(empty(rawQueue) ? {} : { queue: rawQueue as string })
    };
}

/**
 * Start a planned graph: one run record, one execution per node (so each node's
 * outputs file on its own thread model), one pipeline. Only the user who planned it
 * may run it, and they must be able to change the thread. One graph runs at a time
 * per thread, and not while any of its flows, or its plain model, has a run open. The
 * plain model, if the graph has one, is built as the composite path builds its model
 * task: that records its execution, and the task goes to the adapter beside the graph.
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
    const forceFresh = body.force_fresh;
    if (
        forceFresh !== undefined &&
        (!Array.isArray(forceFresh) ||
            forceFresh.some((key) => typeof key !== "string" || !keys.includes(key)))
    ) {
        throw problem(
            422,
            "force_fresh lists node keys of this graph",
            "GRAPH_FORCE_FRESH_INVALID"
        );
    }
    const existing = await deps.store.getByPlanId(planId);
    // A refusal before dispatch (the adapter said no, so no run was made) leaves the plan
    // resubmittable: the UI's "accept and retry" sends the same plan id again. The record
    // is kept and claimed again, rather than deleted, so that two retries at once are
    // told apart by its revision: one wins the claim and the other gets the record back.
    const refused = Boolean(existing && refusedBeforeDispatch(existing));
    const resume =
        existing && (refused || (neverStarted(existing) && ageMs(existing) > DISPATCH_GRACE_MS));
    if (existing && !resume) return existing;
    const shared = new Set(plan.graph.shared_arguments || FALLBACK_SHARED_ARGUMENTS);
    const modelNode = bound.find((entry) => entry.kind === "model");
    if (modelNode && !plan.graph.model) {
        throw problem(
            409,
            "this graph plan has no model output; plan the graph again",
            "GRAPH_CHANGED_SINCE_PLAN"
        );
    }
    if (!existing || refused) {
        await assertGraphUnchanged(deps, plan, token);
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
    const given = body.parameter_values || {};
    const values =
        existing && !refused
            ? ((existing.parameter_values || {}) as Record<string, unknown>)
            : {
                  ...mergedValues(bound, shared, true, new Set(Object.keys(given))),
                  ...given
              };
    // The model node's options are checked before any record is made.
    const options = modelNode
        ? takeModelOptions(modelNode.node.key, values)
        : { args: values, maxMinutes: undefined, queue: undefined };
    const fresh = {
        graph: {
            digest: plan.graph.graph_digest,
            nodes: bound.map(({ node, kind, context }): GraphRunNode => ({
                key: node.key,
                model_id: node.model_id,
                kind,
                execution_id: null,
                declared_outputs: context.outputs,
                status: "queued",
                steps: [],
                outputs: [],
                filed: false
            }))
        }
    };

    let parent: UnifiedExecutionRecord;
    if (existing && refused) {
        const claimed = await deps.store.compareAndSet(existing.id, existing.state_revision ?? 0, {
            status: "adapter_dispatching",
            failure_code: null,
            error_message: null,
            parameter_values: values,
            output_handoff: fresh
        });
        // Someone else claimed it first: theirs is the submission.
        if (!claimed) return (await deps.store.getById(existing.id)) || existing;
        parent = claimed;
    } else {
        parent =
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
                output_handoff: fresh
            }));
    }
    const runId = deps.parentRunId(parent.id);
    const handoff = handoffOf(parent) as GraphRunHandoff;
    try {
        for (const node of handoff.graph.nodes) {
            // The model node's execution is made by its task builder, below.
            if (node.kind === "model" || node.execution_id) continue;
            node.execution_id = await deps.flows.startFlowExecution(
                plan.thread_id,
                node.model_id,
                runId,
                token
            );
            // Kept at once, so a submission taken up again reuses these records.
            await deps.store.update(parent.id, { output_handoff: handoff });
        }
        let modelTask: { node: string; descriptor: ModelTaskDescriptor } | undefined;
        const modelRun = handoff.graph.nodes.find((node) => node.kind === "model");
        if (modelRun && plan.graph.model) {
            if (!deps.buildModelTask) {
                throw problem(
                    503,
                    "composite Tapis workflow model task support is unavailable",
                    "COMPOSITE_WORKFLOW_UNAVAILABLE"
                );
            }
            // A submission taken up again: the earlier build's execution belongs to a task
            // that was never recorded as sent, so it is closed and the task built anew.
            if (modelRun.execution_id) {
                await deps.flows
                    .finishFlowExecution(
                        plan.thread_id,
                        modelRun.model_id,
                        modelRun.execution_id,
                        "failed",
                        []
                    )
                    .catch(() => undefined);
            }
            const descriptor = await deps.buildModelTask(
                {
                    thread_id: plan.thread_id,
                    model_id: modelRun.model_id,
                    output_name: plan.graph.model.output_name,
                    ...(options.maxMinutes === undefined
                        ? {}
                        : { max_minutes: options.maxMinutes }),
                    ...(options.queue === undefined ? {} : { queue: options.queue })
                },
                runId,
                token
            );
            modelRun.execution_id = descriptor.execution_id;
            await deps.store.update(parent.id, { output_handoff: handoff });
            modelTask = { node: modelRun.key, descriptor };
        }
        const idempotencyKey = `${runId}:${plan.graph.adapter_plan_id}`;
        const result = await deps.adapterRequest(
            "/workflows/submit",
            {
                method: "POST",
                body: {
                    plan_id: plan.graph.adapter_plan_id,
                    args: options.args,
                    graph_digest: plan.graph.graph_digest,
                    accepted_nodes: Array.isArray(accepted) ? accepted : [],
                    ...(Array.isArray(forceFresh) && forceFresh.length
                        ? { force_fresh: forceFresh }
                        : {}),
                    ...(modelTask
                        ? {
                              execution_id: modelTask.descriptor.execution_id,
                              model_task: modelTaskBody(
                                  modelTask.node,
                                  modelTask.descriptor,
                                  options.maxMinutes
                              )
                          }
                        : {}),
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

/** The model task as the composite path sends it, with the graph node it is. */
function modelTaskBody(node: string, task: ModelTaskDescriptor, maxMinutes: number | undefined) {
    return {
        node,
        stage_id: "model",
        configuration_id: task.configuration_id,
        required_secrets: task.required_secrets,
        output_uri: task.output_uri,
        output_name: task.output_name,
        output_format: task.output_format || "",
        ...(task.output_file === undefined ? {} : { output_file: task.output_file }),
        max_minutes: maxMinutes,
        job_definition: task.job_definition
    };
}

/** What a reused node's view says about the run it came from, or undefined if it says too little. */
function readReusedFrom(raw: unknown): ReusedFrom | undefined {
    const from = raw as Partial<Record<keyof ReusedFrom, unknown>> | null;
    if (!from || typeof from !== "object") return undefined;
    if (typeof from.run_id !== "string" || typeof from.node_key !== "string") return undefined;
    return {
        run_id: from.run_id,
        node_key: from.node_key,
        completed_at: typeof from.completed_at === "string" ? from.completed_at : "",
        ...(typeof from.reason === "string" ? { reason: from.reason } : {}),
        ...(typeof from.age_seconds === "number" && Number.isFinite(from.age_seconds)
            ? { age_seconds: from.age_seconds }
            : {})
    };
}

function nodeStatus(raw: unknown): string {
    const word = String(raw || "running").toLowerCase();
    return RUN_STATUS[word] || word;
}

/**
 * A node's outputs as a list. The adapter's view gives a list for every node, each entry
 * with the declared `output_id` and the `location` its step reported (a model node's one
 * entry is its filed output). A dict by output id, `{id: "tapis://..."}` or `{id: {location}}`,
 * is read too. Anything else is no report: undefined.
 */
function readOutputs(reported: unknown): unknown[] | undefined {
    if (Array.isArray(reported)) {
        return reported.map((output) => withEdited(output));
    }
    if (!reported || typeof reported !== "object") return undefined;
    return Object.entries(reported as Record<string, unknown>).map(([id, found]) => {
        const where = found as {
            location?: unknown;
            uri?: unknown;
            value?: unknown;
            edited?: unknown;
        } | null;
        return withEdited({
            output_id: id,
            location:
                typeof found === "string" ? found : (where?.location ?? where?.uri ?? where?.value),
            ...(where && typeof where === "object" ? { edited: where.edited } : {})
        });
    });
}

/**
 * An output the user replaced says so: `edited` {recorded_by, recorded_at, dataset_id,
 * resource_id, url, sha256?, original_location?}. Only those fields are kept, and an entry
 * without any is left alone.
 */
function withEdited<T>(output: T): T {
    const entry = output as { edited?: unknown } | null;
    if (!entry || typeof entry !== "object" || !("edited" in entry)) return output;
    const { edited, ...rest } = entry;
    const from = edited as Record<string, unknown> | null;
    if (!from || typeof from !== "object") return rest as T;
    const kept: Record<string, string> = {};
    for (const field of [
        "recorded_by",
        "recorded_at",
        "dataset_id",
        "resource_id",
        "url",
        "sha256",
        "original_location"
    ] as const) {
        if (typeof from[field] === "string") kept[field] = from[field] as string;
    }
    return { ...rest, edited: kept as EditedOutput } as T;
}

/** A node's outputs worth filing: those it declares and whose step said where they are. */
function filableOutputs(node: GraphRunNode, reported: unknown) {
    const names = new Map(node.declared_outputs.map((o) => [o.model_io_id, o.name]));
    return (readOutputs(reported) || [])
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
 * A node's status is read from the adapter's graph view (`nodes[].status`). A node that
 * is completed has its outputs filed at once, while other nodes still run; one that
 * failed, or was skipped because one it depends on failed, closes its execution as
 * failed. The adapter run's own status counts only when it is over (completed, failed
 * or cancelled): any node still open is then closed as failed, so the run cannot stay
 * open for good. The run is closed when every node is: completed if all are, failed
 * otherwise.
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
    let runStatus = polled?.status;
    if (!Array.isArray(view?.nodes)) {
        try {
            const read = await deps.adapterRequest(
                `/runs/${encodeURIComponent(child.run_id)}`,
                {},
                authorization
            );
            view = read?.graph as { nodes?: AdapterGraphNodeView[] } | undefined;
            runStatus = runStatus || read?.status;
        } catch {
            return record;
        }
    }
    const viewed = Array.isArray(view?.nodes) ? (view.nodes as AdapterGraphNodeView[]) : [];
    // The adapter run being over settles every node that is still open, so a run whose
    // nodes never all report cannot hold the thread's lock for good.
    const runEnded = ["completed", "failed", "cancelled"].includes(nodeStatus(runStatus));
    if (!viewed.length && !runEnded) return record;

    const nodes: GraphRunNode[] = [];
    for (const node of handoff.graph.nodes) {
        const seen = viewed.find((item) => item.key === node.key);
        if (node.filed) {
            nodes.push(seen ? refreshedFiled(node, seen) : node);
            continue;
        }
        let next: GraphRunNode = node;
        if (seen) {
            next = {
                ...node,
                status: nodeStatus(seen.status),
                steps: Array.isArray(seen.steps) ? seen.steps : node.steps,
                outputs: readOutputs(seen.outputs) ?? node.outputs,
                ...(seen.job === undefined || seen.job === null ? {} : { job: seen.job }),
                error_message:
                    typeof seen.message === "string"
                        ? seen.message
                        : typeof seen.error_message === "string"
                          ? seen.error_message
                          : null
            };
            const reusedFrom = readReusedFrom(seen.reused_from);
            if (next.status === "reused" && reusedFrom) next.reused_from = reusedFrom;
            // A reused node is done from the first look: its outputs are filed as a completed node's are.
            if (next.status === "completed" || next.status === "reused") {
                const outputs = filableOutputs(next, seen.outputs);
                if (next.declared_outputs.length && !outputs.length) {
                    // Every step finished, yet none said where an output is. Filing the node
                    // as done with nothing to show would hide that for good.
                    next.status = "failed";
                    delete next.reused_from;
                    next.error_message =
                        next.kind === "model"
                            ? "the model finished but did not report where its output is"
                            : "the flow finished but its steps did not report where its outputs are";
                    await closeNode(deps, record, next, "failed", []);
                } else {
                    await closeNode(deps, record, next, "completed", outputs);
                }
            } else if (next.status === "skipped") {
                // Never run, because a node it depends on failed: not filed.
                next.status = "failed";
                next.error_message = "upstream node failed";
                await closeNode(deps, record, next, "failed", []);
            } else if (next.status === "failed" || next.status === "cancelled") {
                next.status = "failed";
                await closeNode(deps, record, next, "failed", []);
            }
        }
        if (!next.filed && runEnded) {
            next = {
                ...next,
                status: "failed",
                error_message: "run ended before this node finished"
            };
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
        const failed = nodes.filter((node) => !["completed", "reused"].includes(node.status));
        next.status = failed.length ? "failed" : "completed";
        if (failed.length) {
            next.failure_code = "GRAPH_NODE_FAILED";
            next.error_message =
                [
                    ...failed.map((node) => `${node.key}: ${node.error_message || node.status}`),
                    ...failedEditSteps(nodes)
                ].join("; ") || "a node of the graph failed";
        } else {
            const reused = nodes.filter((node) => node.reused_from);
            next.model_result = {
                nodes: Object.fromEntries(
                    nodes.map((node) => [node.key, filableOutputs(node, node.outputs)])
                ),
                ...(reused.length
                    ? {
                          reused_from: Object.fromEntries(
                              reused.map((node) => [node.key, node.reused_from])
                          )
                      }
                    : {})
            };
        }
    }
    const updated = await deps.store.update(record.id, next);
    return updated || { ...record, ...next };
}

/**
 * A filed node still has things to say while the run is open: the edit steps that feed from
 * it run after it is done, and the copy they check gains its `sha256`. Its steps and the
 * `edited` of its outputs are refreshed from the adapter's view; its status, error and
 * filing are left as they were.
 */
function refreshedFiled(node: GraphRunNode, seen: AdapterGraphNodeView): GraphRunNode {
    const reported = readOutputs(seen.outputs) as
        { output_id?: unknown; edited?: unknown }[] | undefined;
    return {
        ...node,
        steps: Array.isArray(seen.steps) ? seen.steps : node.steps,
        outputs: (node.outputs as { output_id?: unknown }[]).map((output) => {
            const fresh = reported?.find(
                (other) => other?.output_id !== undefined && other.output_id === output?.output_id
            );
            return fresh?.edited ? { ...output, edited: fresh.edited } : output;
        })
    };
}

/** What the failed `edit:<output>` steps said, to name a refused edit in the run's error. */
function failedEditSteps(nodes: GraphRunNode[]): string[] {
    return nodes.flatMap((node) =>
        (node.steps as { step?: unknown; status?: unknown; message?: unknown }[])
            .filter(
                (step) =>
                    typeof step?.step === "string" &&
                    step.step.startsWith("edit:") &&
                    String(step.status).toLowerCase() === "failed"
            )
            .map((step) => `${node.key}: ${step.step}: ${step.message || "the edit failed"}`)
    );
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
        try {
            await deps.flows.finishFlowExecution(
                record.thread_id,
                node.model_id,
                node.execution_id,
                status,
                outputs
            );
        } catch (error) {
            // The node's model left the thread while the run went on, and its execution
            // went with it. There is nothing left to close, and a node that can never be
            // closed would hold the run, and the thread's lock, open for good.
            if (!(error instanceof NotFoundError)) throw error;
            node.error_message =
                node.error_message ||
                "this model was removed from the thread, so its result was not recorded";
        }
    }
    node.filed = true;
}

/** The nodes of a graph run, as the record last saw them from the adapter's graph view. */
export function graphRunNodes(record: UnifiedExecutionRecord) {
    return (handoffOf(record)?.graph.nodes || []).map((node) => ({
        key: node.key,
        model_id: node.model_id,
        kind: node.kind || "flow",
        execution_id: node.execution_id,
        status: node.status,
        steps: node.steps,
        outputs: node.outputs,
        ...(node.job === undefined ? {} : { job: node.job }),
        ...(node.error_message ? { error_message: node.error_message } : {}),
        ...(node.reused_from ? { reused_from: node.reused_from } : {})
    }));
}

/** One stage per step of each node; a model node, which has no steps, is one stage. */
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
                stage_id: `${node.key}-${node.kind === "model" ? "model" : "flow"}`,
                type: "flow_step",
                depends_on: [],
                status: node.status === "reused" ? "completed" : node.status,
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
