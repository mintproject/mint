import { ForbiddenError, NotFoundError, UnifiedExecutionError } from "@/classes/common/errors";
import { FlowThreadContext } from "./flowExecution";
import {
    GraphDeps,
    GraphPlan,
    GraphSnapshot,
    planGraph,
    reconcileGraph,
    saveGraph,
    submitGraph
} from "./graphExecution";
import { UnifiedExecutionRecord, UnifiedExecutionStore } from "./unifiedExecutionStore";

const AUTH = "Bearer user-token";
const THREAD = "thread-1";
const NODES = [
    { key: "a", model_id: "cfg-ingest" },
    { key: "b", model_id: "cfg-report" }
];
const LINKS = [{ from: { node: "a", output: 0 }, to: { node: "b", input: "in-text" } }];

function context(over: Partial<FlowThreadContext> = {}): FlowThreadContext {
    return {
        is_flow: true,
        caller: "alice",
        thread_bindings: {},
        inputs: [],
        parameters: [],
        outputs: [],
        ...over
    };
}

const CONTEXTS: Record<string, FlowThreadContext> = {
    "cfg-ingest": context({
        inputs: [
            {
                model_io_id: "in-docs",
                name: "Documents",
                format: "directory",
                standard_variables: ["sv:docs"],
                optional: false,
                resources: [{ id: "r1", name: "Wiki", url: "tapis://sys/docs" }]
            }
        ],
        parameters: [{ id: "p-top", name: "top_n", value: "9" }],
        outputs: [{ model_io_id: "out-text", name: "Text" }]
    }),
    "cfg-report": context({
        inputs: [
            {
                model_io_id: "in-text",
                name: "Text",
                standard_variables: [],
                optional: false,
                resources: [{ id: "r2", name: "Stale", url: "tapis://sys/stale" }]
            }
        ],
        parameters: [{ id: "p-top2", name: "top_n", value: "3" }],
        outputs: [{ model_io_id: "out-report", name: "Report" }]
    })
};

const PLAN_PARAMETERS = [
    { name: "na__top_n", default: "25", default_source: "flow" },
    { name: "na__style", default: "plain", default_source: "flow" },
    { name: "nb__top_n", default: "10", default_source: "flow" },
    { name: "nb__title", default: "Report", default_source: "flow" },
    { name: "output_uri", required: true }
];

function adapterPlanJson() {
    return {
        parameters: PLAN_PARAMETERS,
        steps: [
            { step: 1, name: "ingest", depends_on: [] },
            { step: 2, name: "report", depends_on: [1] }
        ],
        flow: { linked_settings: [{ node: "b", setting: "x" }] },
        graph: {
            nodes: [
                { key: "a", settings: ["na__top_n", "na__style"] },
                { key: "b", settings: ["nb__top_n", "nb__title"] }
            ]
        }
    };
}

describe("a thread's graph of flows", () => {
    let records: Map<string, UnifiedExecutionRecord>;
    let saved: GraphSnapshot | null;
    let flowContext: jest.Mock;
    let startFlowExecution: jest.Mock;
    let finishFlowExecution: jest.Mock;
    let adapterRequest: jest.Mock;
    let deps: GraphDeps;

    function fakeStore(): UnifiedExecutionStore {
        return {
            async getByPlanId(planId) {
                return [...records.values()].find((r) => r.plan_id === planId) || null;
            },
            async getById(id) {
                return records.get(id) || null;
            },
            async listByThread(threadId, modelId) {
                return [...records.values()].filter(
                    (r) => r.thread_id === threadId && (!modelId || r.model_id === modelId)
                );
            },
            async insert(input) {
                const record = { id: `run-${records.size + 1}`, ...input };
                records.set(record.id, record as UnifiedExecutionRecord);
                return record as UnifiedExecutionRecord;
            },
            async update(id, set) {
                const record = records.get(id);
                if (!record) return null;
                Object.assign(record, set);
                return record;
            },
            async compareAndSet(id, _expected, set) {
                const record = records.get(id);
                if (!record) return null;
                Object.assign(record, set);
                return record;
            }
        } as UnifiedExecutionStore;
    }

    const calls = (path: string) =>
        adapterRequest.mock.calls.filter(([called]) => String(called).startsWith(path));

    beforeEach(() => {
        records = new Map();
        saved = null;
        flowContext = jest.fn(async (threadmodel) => CONTEXTS[threadmodel.model_id]);
        startFlowExecution = jest.fn(async (_t, modelId) => `exec-${modelId}`);
        finishFlowExecution = jest.fn().mockResolvedValue(undefined);
        let objects = 0;
        adapterRequest = jest.fn(async (path: string) => {
            if (path === "/data-objects") return { id: `do-${++objects}` };
            if (path === "/plans/graph") {
                return {
                    status: "transform_required",
                    plan_id: "adapter-plan-1",
                    plan_json: adapterPlanJson(),
                    graph: { digest: "digest-1", nodes: [] }
                };
            }
            if (path === "/workflows/submit") return { run_id: "run-x", status: "running" };
            throw new Error(`unexpected adapter call ${path}`);
        });
        deps = {
            store: fakeStore(),
            adapterRequest,
            parentRunId: (id) => `ue_${id}`,
            flows: {
                flowContext,
                startFlowExecution,
                finishFlowExecution,
                recordFlowEdit: jest.fn()
            },
            graphs: {
                read: jest.fn(async () => saved),
                write: jest.fn(async (_t, snapshot) => {
                    saved = snapshot;
                })
            }
        };
    });

    describe("saving", () => {
        it("refuses a node that is not a flow", async () => {
            flowContext.mockResolvedValueOnce(context({ is_flow: false }));
            await expect(
                saveGraph(deps, THREAD, { nodes: [NODES[0]], links: [] }, AUTH)
            ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_NODE_NOT_A_FLOW" });
            expect(deps.graphs.write).not.toHaveBeenCalled();
        });

        it("refuses a node that is not a model of the thread", async () => {
            flowContext.mockRejectedValueOnce(new NotFoundError("Thread model not found"));
            await expect(
                saveGraph(deps, THREAD, { nodes: [NODES[0]], links: [] }, AUTH)
            ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_NODE_NOT_IN_THREAD" });
        });

        it("refuses a caller who may not change the thread", async () => {
            flowContext.mockRejectedValueOnce(new ForbiddenError("no write"));
            await expect(
                saveGraph(deps, THREAD, { nodes: NODES, links: LINKS }, AUTH)
            ).rejects.toMatchObject({ statusCode: 403 });
            expect(flowContext.mock.calls[0][2]).toBe("write");
            expect(deps.graphs.write).not.toHaveBeenCalled();
        });

        it("forwards the adapter's problems and saves nothing", async () => {
            const problems = [{ code: "LINK_CONTRACT_MISMATCH", message: "no", link: 0 }];
            adapterRequest.mockImplementation(async (path: string) => {
                if (path === "/data-objects") return { id: "do" };
                throw new UnifiedExecutionError(
                    422,
                    "does not check out",
                    "GRAPH_DOES_NOT_CHECK_OUT",
                    { problems }
                );
            });
            await expect(
                saveGraph(deps, THREAD, { nodes: NODES, links: LINKS }, AUTH)
            ).rejects.toMatchObject({
                statusCode: 422,
                code: "GRAPH_DOES_NOT_CHECK_OUT",
                details: { problems }
            });
            expect(deps.graphs.write).not.toHaveBeenCalled();
        });

        it("checks the links without inserting, leaves the linked input out, and records the caller", async () => {
            const { graph } = await saveGraph(deps, THREAD, { nodes: NODES, links: LINKS }, AUTH);

            const [, init] = calls("/plans/graph")[0];
            expect(init.body.check_only).toBe(true);
            expect(init.body.links).toEqual(LINKS);
            expect(init.body.nodes[0]).toMatchObject({
                key: "a",
                kind: "flow",
                flow_id: "cfg-ingest",
                inputs: { "in-docs": "do-1" }
            });
            // Fed by the link from node a: not bound to a data object.
            expect(init.body.nodes[1].inputs).toEqual({});
            expect(graph).toMatchObject({ nodes: NODES, links: LINKS, updated_by: "alice" });
            expect(saved).toEqual(graph);
        });
    });

    describe("planning", () => {
        beforeEach(() => {
            saved = { nodes: NODES, links: LINKS, updated_by: "alice", updated_at: "now" };
        });

        it("builds each node's inputs without the linked one, and sends the graph to the adapter", async () => {
            await planGraph(deps, THREAD, AUTH);

            expect(calls("/data-objects")).toHaveLength(1);
            const [, init] = calls("/plans/graph")[0];
            expect(init.body.check_only).toBeUndefined();
            expect(init.body.nodes.map((n: { inputs: object }) => n.inputs)).toEqual([
                { "in-docs": "do-1" },
                {}
            ]);
        });

        it("maps thread values onto the prefixed names and leaves them out of the defaults", async () => {
            const planned = await planGraph(deps, THREAD, AUTH);

            expect(planned.parameter_values).toEqual({ na__top_n: "9", nb__top_n: "3" });
            expect(planned.nodes.map((n) => n.settings.defaults)).toEqual([
                { na__style: "plain" },
                { nb__title: "Report" }
            ]);
            expect(planned.nodes[1].settings.links).toEqual([{ node: "b", setting: "x" }]);
            expect(planned.graph).toMatchObject({
                adapter_plan_id: "adapter-plan-1",
                graph_digest: "digest-1",
                planned_by: "alice",
                nodes: NODES
            });
        });

        it("refuses a thread with no saved graph", async () => {
            saved = null;
            await expect(planGraph(deps, THREAD, AUTH)).rejects.toMatchObject({
                code: "GRAPH_NOT_FOUND"
            });
        });
    });

    describe("submitting", () => {
        const plan = (over: Partial<GraphPlan> = {}) => ({
            thread_id: THREAD,
            execution_engine: "tapis",
            graph: {
                adapter_plan_id: "adapter-plan-1",
                graph_digest: "digest-1",
                planned_by: "alice",
                nodes: NODES,
                ...over
            }
        });
        const body = { graph_digest: "digest-1", accepted_nodes: ["a", "b"] };
        const submit = (over = {}, planId = "em_plan") =>
            submitGraph(deps, plan(over), planId, "hash", body, AUTH);
        const openRecord = (modelId: string, status = "adapter_running") =>
            records.set("old", {
                id: "old",
                plan_id: "em_old",
                thread_id: THREAD,
                model_id: modelId,
                status
            } as UnifiedExecutionRecord);

        it("refuses while a graph run is open", async () => {
            openRecord("graph");
            await expect(submit()).rejects.toMatchObject({
                statusCode: 409,
                code: "GRAPH_ALREADY_RUNNING"
            });
            expect(startFlowExecution).not.toHaveBeenCalled();
        });

        it("refuses while a node's own flow has a run open", async () => {
            openRecord("cfg-report");
            await expect(submit()).rejects.toMatchObject({ code: "GRAPH_ALREADY_RUNNING" });
        });

        it("lets a finished run be followed by another", async () => {
            openRecord("graph", "completed");
            await expect(submit()).resolves.toMatchObject({ status: "adapter_running" });
        });

        it("refuses a plan someone else made", async () => {
            await expect(submit({ planned_by: "bob" })).rejects.toMatchObject({
                statusCode: 403,
                code: "FLOW_PLAN_NOT_YOURS"
            });
            expect(adapterRequest).not.toHaveBeenCalled();
        });

        it("refuses a digest that is not the plan's", async () => {
            await expect(
                submitGraph(
                    deps,
                    plan(),
                    "em_plan",
                    "hash",
                    { graph_digest: "other", accepted_nodes: [] },
                    AUTH
                )
            ).rejects.toMatchObject({ statusCode: 409, code: "GRAPH_DIGEST_MISMATCH" });
        });

        it("sends the digest and accepted nodes, never accept_flow_settings, and starts one execution per node", async () => {
            const record = await submit();

            const [, init] = calls("/workflows/submit")[0];
            expect(init.body).toMatchObject({
                plan_id: "adapter-plan-1",
                graph_digest: "digest-1",
                accepted_nodes: ["a", "b"],
                args: { na__top_n: "9", nb__top_n: "3" }
            });
            expect(init.body).not.toHaveProperty("accept_flow_settings");
            expect(startFlowExecution.mock.calls.map((c) => c[1])).toEqual([
                "cfg-ingest",
                "cfg-report"
            ]);
            expect(record).toMatchObject({ model_id: "graph", status: "adapter_running" });
            expect(record.output_handoff).toMatchObject({
                graph: {
                    digest: "digest-1",
                    nodes: [
                        { key: "a", execution_id: "exec-cfg-ingest" },
                        { key: "b", execution_id: "exec-cfg-report" }
                    ]
                }
            });
        });

        it("marks the run and every started node failed when the adapter refuses", async () => {
            adapterRequest.mockRejectedValueOnce(
                new UnifiedExecutionError(409, "changed", "GRAPH_CHANGED_SINCE_PLAN")
            );
            await expect(submit()).rejects.toMatchObject({ code: "GRAPH_CHANGED_SINCE_PLAN" });

            expect([...records.values()][0]).toMatchObject({
                status: "failed",
                failure_code: "GRAPH_CHANGED_SINCE_PLAN"
            });
            expect(finishFlowExecution.mock.calls.map((c) => [c[1], c[3]])).toEqual([
                ["cfg-ingest", "failed"],
                ["cfg-report", "failed"]
            ]);
        });
    });

    describe("following a run", () => {
        const location = (name: string) => `tapis://sys/run/${name}`;
        const nodeView = (key: string, status: string, outputId?: string) => ({
            key,
            status,
            steps: [],
            outputs: outputId ? [{ output_id: outputId, location: location(key) }] : []
        });

        async function running(nodeKeys = ["a", "b"]) {
            const nodes = nodeKeys.map((key) => ({
                key,
                model_id: `cfg-${key}`,
                execution_id: `exec-${key}`,
                declared_outputs: [{ model_io_id: `out-${key}`, name: `Out ${key}` }],
                status: "running",
                steps: [],
                outputs: [],
                filed: false
            }));
            return deps.store.insert({
                plan_id: "em_plan",
                thread_id: THREAD,
                model_id: "graph",
                execution_engine: "tapis",
                status: "adapter_running",
                idempotency_key: "k",
                plan_hash: "h",
                adapter_steps: [],
                adapter_run_ids: [{ run_id: "run-x", status: "running" }],
                parameter_values: {},
                output_handoff: { graph: { digest: "digest-1", nodes } }
            });
        }

        const poll = (run: string, nodes: unknown[]) =>
            adapterRequest.mockImplementation(async () => ({
                status: run,
                graph: { digest: "digest-1", nodes }
            }));

        const filed = () =>
            finishFlowExecution.mock.calls.map((c) => ({
                model: c[1],
                execution: c[2],
                status: c[3],
                outputs: c[4]
            }));

        it("files each node's outputs on its own execution", async () => {
            const record = await running();
            poll("completed", [
                nodeView("a", "completed", "out-a"),
                nodeView("b", "completed", "out-b")
            ]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(filed()).toEqual([
                {
                    model: "cfg-a",
                    execution: "exec-a",
                    status: "completed",
                    outputs: [{ model_io_id: "out-a", name: "Out a", url: location("a") }]
                },
                {
                    model: "cfg-b",
                    execution: "exec-b",
                    status: "completed",
                    outputs: [{ model_io_id: "out-b", name: "Out b", url: location("b") }]
                }
            ]);
            expect(done.status).toBe("completed");
        });

        it("files a completed node at once while another still runs, and keeps the run open", async () => {
            const record = await running();
            poll("running", [nodeView("a", "completed", "out-a"), nodeView("b", "running")]);

            const open = await reconcileGraph(deps, record, AUTH);

            expect(filed().map((f) => [f.execution, f.status])).toEqual([["exec-a", "completed"]]);
            expect(open.status).toBe("adapter_running");

            // The next look files only what is new.
            poll("running", [
                nodeView("a", "completed", "out-a"),
                nodeView("b", "completed", "out-b")
            ]);
            const done = await reconcileGraph(deps, open, AUTH);
            expect(filed().map((f) => f.execution)).toEqual(["exec-a", "exec-b"]);
            expect(done.status).toBe("completed");
        });

        it("goes by the nodes when the run says running but every node is done", async () => {
            const record = await running(["a", "b", "c"]);
            poll("running", [
                nodeView("a", "completed", "out-a"),
                nodeView("b", "completed", "out-b"),
                nodeView("c", "failed")
            ]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(filed().map((f) => [f.execution, f.status])).toEqual([
                ["exec-a", "completed"],
                ["exec-b", "completed"],
                ["exec-c", "failed"]
            ]);
            expect(done).toMatchObject({ status: "failed", failure_code: "GRAPH_NODE_FAILED" });
        });

        it("fails the run when the adapter says completed but a node failed", async () => {
            const record = await running();
            poll("completed", [nodeView("a", "completed", "out-a"), nodeView("b", "failed")]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(done.status).toBe("failed");
            expect(filed().map((f) => [f.execution, f.status])).toEqual([
                ["exec-a", "completed"],
                ["exec-b", "failed"]
            ]);
        });

        it("does not close a node whose run says completed while its node is still running", async () => {
            const record = await running();
            poll("completed", [nodeView("a", "running"), nodeView("b", "running")]);

            const open = await reconcileGraph(deps, record, AUTH);

            expect(finishFlowExecution).not.toHaveBeenCalled();
            expect(open.status).toBe("adapter_running");
        });

        it("fails a completed node that did not say where its outputs are", async () => {
            const record = await running(["a"]);
            poll("completed", [nodeView("a", "completed")]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(filed()).toEqual([
                { model: "cfg-a", execution: "exec-a", status: "failed", outputs: [] }
            ]);
            expect(done.status).toBe("failed");
        });
    });
});
