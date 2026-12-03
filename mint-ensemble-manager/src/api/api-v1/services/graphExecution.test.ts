import { ForbiddenError, NotFoundError, UnifiedExecutionError } from "@/classes/common/errors";
import { FlowThreadContext } from "./flowExecution";
import {
    GraphDeps,
    GraphPlan,
    GraphSnapshot,
    graphRunNodes,
    openGraphHolding,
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

const BASE_CONTEXTS: Record<string, FlowThreadContext> = {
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

// Tests that need other thread values replace entries; each test starts from the base.
let CONTEXTS: Record<string, FlowThreadContext> = BASE_CONTEXTS;

const MODEL_OUTPUTS = [
    { model_io_id: "out-log", name: "Log" },
    { model_io_id: "out-grid", name: "Grid" }
];
const MODEL_NODE = { key: "m", model_id: "cfg-model", kind: "model" as const };
const MODEL_LINKS = [{ from: { node: "m", output: 1 }, to: { node: "b", input: "in-text" } }];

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
            shared_arguments: ["start_date", "end_date"],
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
    let modelContext: jest.Mock;
    let buildModelTask: jest.Mock;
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
        CONTEXTS = { ...BASE_CONTEXTS };
        saved = null;
        flowContext = jest.fn(async (threadmodel) => CONTEXTS[threadmodel.model_id]);
        startFlowExecution = jest.fn(async (_t, modelId) => `exec-${modelId}`);
        finishFlowExecution = jest.fn().mockResolvedValue(undefined);
        modelContext = jest.fn(async () => ({ caller: "alice", outputs: MODEL_OUTPUTS }));
        buildModelTask = jest.fn(async (body) => ({
            execution_id: "exec-model",
            configuration_id: body.model_id,
            required_secrets: [{ name: "key", env: "KEY", source: "user" }],
            output_uri: `tapis://sys/mint-workflow-output/run/model/${body.output_name}`,
            output_name: body.output_name,
            output_format: "directory",
            job_definition: { name: "mint-workflow-model-exec-model" }
        }));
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
                recordFlowEdit: jest.fn(),
                modelContext
            },
            buildModelTask,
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
                saveGraph(deps, THREAD, { nodes: [{ ...NODES[0], kind: "flow" }], links: [] }, AUTH)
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

        it("sends a shared setting unprefixed, once, and keeps it out of the defaults", async () => {
            const dated = (id: string, date: string) => ({
                parameters: [
                    ...CONTEXTS[id === "a" ? "cfg-ingest" : "cfg-report"].parameters,
                    { id: `p-${id}`, name: "start_date", value: date }
                ]
            });
            CONTEXTS["cfg-ingest"] = context({ ...CONTEXTS["cfg-ingest"], ...dated("a", "2020") });
            CONTEXTS["cfg-report"] = context({ ...CONTEXTS["cfg-report"], ...dated("b", "2020") });
            const base = adapterPlanJson();
            const withDate = {
                ...base,
                parameters: [
                    ...base.parameters,
                    { name: "start_date", default: "1999", default_source: "flow" }
                ],
                graph: {
                    ...base.graph,
                    nodes: [
                        { key: "a", settings: ["na__top_n", "na__style", "start_date"] },
                        { key: "b", settings: ["nb__top_n", "nb__title"] }
                    ]
                }
            };
            adapterRequest.mockImplementation(async (path: string) =>
                path === "/data-objects"
                    ? { id: "do" }
                    : {
                          plan_id: "adapter-plan-1",
                          plan_json: withDate,
                          graph: { digest: "digest-1", nodes: [] }
                      }
            );
            const planned = await planGraph(deps, THREAD, AUTH);

            expect(planned.parameter_values).toMatchObject({
                start_date: "2020",
                nb__top_n: "3"
            });
            expect(planned.parameter_values).not.toHaveProperty("na__start_date");
            expect(planned.parameter_values).not.toHaveProperty("nb__start_date");
            // The thread has a value for start_date, so it is not offered as a default.
            expect(planned.nodes[0].settings.defaults).toEqual({ na__style: "plain" });
            expect(planned.graph.shared_arguments).toEqual(["start_date", "end_date"]);
            expect(planned.graph.links).toEqual(LINKS);
        });

        it("falls back to the dates as shared when an older adapter lists none", async () => {
            CONTEXTS["cfg-ingest"] = context({
                ...CONTEXTS["cfg-ingest"],
                parameters: [{ id: "p-d", name: "end_date", value: "2021" }]
            });
            const base = adapterPlanJson();
            adapterRequest.mockImplementation(async (path: string) =>
                path === "/data-objects"
                    ? { id: "do" }
                    : {
                          plan_id: "adapter-plan-1",
                          plan_json: { ...base, graph: { nodes: base.graph.nodes } },
                          graph: { digest: "digest-1", nodes: [] }
                      }
            );
            const planned = await planGraph(deps, THREAD, AUTH);
            expect(planned.parameter_values).toMatchObject({ end_date: "2021" });
            expect(planned.graph.shared_arguments).toEqual(["start_date", "end_date"]);
        });

        it("refuses a saved graph that is malformed", async () => {
            saved = {
                nodes: [{ key: "A!", model_id: "x" }],
                links: []
            } as unknown as GraphSnapshot;
            await expect(planGraph(deps, THREAD, AUTH)).rejects.toMatchObject({
                statusCode: 422,
                code: "GRAPH_INVALID"
            });
            saved = { nodes: "nope", links: [] } as unknown as GraphSnapshot;
            await expect(planGraph(deps, THREAD, AUTH)).rejects.toMatchObject({
                code: "GRAPH_INVALID"
            });
            expect(adapterRequest).not.toHaveBeenCalled();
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
                links: LINKS,
                shared_arguments: ["start_date", "end_date"],
                ...over
            }
        });
        beforeEach(() => {
            saved = { nodes: NODES, links: LINKS, updated_by: "alice", updated_at: "now" };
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

        it("passes force_fresh to the adapter and omits it when empty", async () => {
            await submitGraph(
                deps,
                plan(),
                "em_plan",
                "hash",
                { ...body, force_fresh: ["b"] },
                AUTH
            );
            expect(calls("/workflows/submit")[0][1].body.force_fresh).toEqual(["b"]);
            records.clear();
            await submitGraph(deps, plan(), "em_plan2", "hash", { ...body, force_fresh: [] }, AUTH);
            expect(calls("/workflows/submit")[1][1].body).not.toHaveProperty("force_fresh");
        });

        it("refuses force_fresh naming a key outside the plan, before anything starts", async () => {
            for (const force_fresh of [["zzz"], "a", [1]]) {
                await expect(
                    submitGraph(deps, plan(), "em_plan", "hash", { ...body, force_fresh }, AUTH)
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_FORCE_FRESH_INVALID" });
            }
            expect(adapterRequest).not.toHaveBeenCalled();
            expect(startFlowExecution).not.toHaveBeenCalled();
        });

        it("passes GRAPH_NOTHING_TO_RUN through with the adapter's detail", async () => {
            const detail = { nodes: ["a", "b"], reused_from: { a: { run_id: "r1" } } };
            adapterRequest.mockRejectedValueOnce(
                new UnifiedExecutionError(409, "nothing to run", "GRAPH_NOTHING_TO_RUN", detail)
            );
            await expect(submit()).rejects.toMatchObject({
                statusCode: 409,
                code: "GRAPH_NOTHING_TO_RUN",
                details: detail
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

    describe("submitting a graph that changed or was refused", () => {
        const plan = {
            thread_id: THREAD,
            execution_engine: "tapis",
            graph: {
                adapter_plan_id: "adapter-plan-1",
                graph_digest: "digest-1",
                planned_by: "alice",
                nodes: NODES,
                links: LINKS,
                shared_arguments: ["start_date", "end_date"]
            }
        };
        const body = { graph_digest: "digest-1", accepted_nodes: ["a", "b"] };
        const submit = (over: Record<string, unknown> = {}) =>
            submitGraph(deps, plan, "em_plan", "hash", { ...body, ...over }, AUTH);
        beforeEach(() => {
            saved = { nodes: NODES, links: LINKS, updated_by: "alice", updated_at: "now" };
        });

        it("refuses when the saved graph was changed after the plan, and runs nothing", async () => {
            saved = {
                ...saved,
                nodes: [...NODES, { key: "c", model_id: "cfg-extra" }]
            } as GraphSnapshot;
            await expect(submit()).rejects.toMatchObject({
                statusCode: 409,
                code: "GRAPH_CHANGED_SINCE_PLAN",
                details: { nodes: { current: ["a=cfg-ingest", "b=cfg-report", "c=cfg-extra"] } }
            });
            saved = { ...saved, nodes: NODES, links: [] } as GraphSnapshot;
            await expect(submit()).rejects.toMatchObject({
                code: "GRAPH_CHANGED_SINCE_PLAN",
                details: { links: { current: [] } }
            });
            expect(adapterRequest).not.toHaveBeenCalled();
            expect(startFlowExecution).not.toHaveBeenCalled();
        });

        it("runs when the saved graph is the one planned, whatever the order", async () => {
            saved = { ...saved, nodes: [...NODES].reverse() } as GraphSnapshot;
            await expect(submit()).resolves.toMatchObject({ status: "adapter_running" });
        });

        it("refuses a saved graph that is malformed", async () => {
            saved = {
                nodes: [{ key: "A!", model_id: "x" }],
                links: []
            } as unknown as GraphSnapshot;
            await expect(submit()).rejects.toMatchObject({
                statusCode: 422,
                code: "GRAPH_INVALID"
            });
        });

        it("leaves the plan resubmittable after the adapter refuses it before dispatch", async () => {
            adapterRequest.mockRejectedValueOnce(
                new UnifiedExecutionError(409, "accept", "GRAPH_SETTINGS_NOT_ACCEPTED")
            );
            await expect(submit({ accepted_nodes: [] })).rejects.toMatchObject({
                code: "GRAPH_SETTINGS_NOT_ACCEPTED"
            });
            expect([...records.values()][0].status).toBe("failed");
            startFlowExecution.mockClear();

            const second = await submit();

            expect(calls("/workflows/submit")).toHaveLength(2);
            expect(calls("/workflows/submit")[1][1].body.accepted_nodes).toEqual(["a", "b"]);
            expect(records.size).toBe(1);
            expect(second).toMatchObject({
                status: "adapter_running",
                failure_code: null,
                error_message: null
            });
            // Fresh node executions: the refused attempt's were closed as failed.
            expect(startFlowExecution).toHaveBeenCalledTimes(2);
            expect(second.output_handoff).toMatchObject({
                graph: {
                    nodes: [
                        { execution_id: "exec-cfg-ingest" },
                        { execution_id: "exec-cfg-report" }
                    ]
                }
            });
        });

        it("hands back the record when another retry claimed it first", async () => {
            adapterRequest.mockRejectedValueOnce(new UnifiedExecutionError(422, "no", "X"));
            await expect(submit()).rejects.toBeDefined();
            const record = [...records.values()][0];
            jest.spyOn(deps.store, "compareAndSet").mockResolvedValueOnce(null);
            adapterRequest.mockClear();

            await expect(submit()).resolves.toMatchObject({ id: record.id });
            expect(adapterRequest).not.toHaveBeenCalled();
        });

        it("does not reopen a refused plan while another run holds the thread", async () => {
            adapterRequest.mockRejectedValueOnce(new UnifiedExecutionError(422, "no", "X"));
            await expect(submit()).rejects.toBeDefined();
            records.set("other", {
                id: "other",
                plan_id: "em_other",
                thread_id: THREAD,
                model_id: "graph",
                status: "adapter_running"
            } as UnifiedExecutionRecord);
            await expect(submit()).rejects.toMatchObject({ code: "GRAPH_ALREADY_RUNNING" });
        });

        describe("shared settings", () => {
            const dated = (name: string, value: string) =>
                context({ parameters: [{ id: `p-${name}`, name, value }] });
            const submitted = () => calls("/workflows/submit")[0][1].body.args;

            it("sends start_date unprefixed once, and a non-shared setting prefixed", async () => {
                CONTEXTS["cfg-ingest"] = context({
                    parameters: [
                        { id: "p1", name: "start_date", value: "2020" },
                        { id: "p2", name: "top_n", value: "9" }
                    ]
                });
                CONTEXTS["cfg-report"] = dated("start_date", "2020");
                await submit();
                expect(submitted()).toEqual({ start_date: "2020", na__top_n: "9" });
            });

            it("refuses different values for one shared setting, naming it and the nodes", async () => {
                CONTEXTS["cfg-ingest"] = dated("start_date", "2020");
                CONTEXTS["cfg-report"] = dated("start_date", "2021");
                await expect(submit()).rejects.toMatchObject({
                    statusCode: 422,
                    code: "GRAPH_SHARED_VALUE_CONFLICT",
                    details: { setting: "start_date", nodes: ["a", "b"] }
                });
                expect(adapterRequest).not.toHaveBeenCalled();
            });

            it("lets the caller's own value settle a conflict", async () => {
                CONTEXTS["cfg-ingest"] = dated("start_date", "2020");
                CONTEXTS["cfg-report"] = dated("start_date", "2021");
                await submit({ parameter_values: { start_date: "2022" } });
                expect(submitted()).toEqual({ start_date: "2022" });
            });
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

        it("does not close a node while the run is still going", async () => {
            const record = await running();
            poll("running", [nodeView("a", "running"), nodeView("b", "running")]);

            const open = await reconcileGraph(deps, record, AUTH);

            expect(finishFlowExecution).not.toHaveBeenCalled();
            expect(open.status).toBe("adapter_running");
        });

        it("settles the run as failed when a node failed and its dependant was skipped", async () => {
            const record = await running();
            poll("failed", [
                { ...nodeView("a", "failed"), message: "step 2 exited 1" },
                { ...nodeView("b", "skipped"), message: "ignored" }
            ]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(filed().map((f) => [f.execution, f.status, f.outputs])).toEqual([
                ["exec-a", "failed", []],
                ["exec-b", "failed", []]
            ]);
            expect(done).toMatchObject({
                status: "failed",
                failure_code: "GRAPH_NODE_FAILED",
                error_message: "a: step 2 exited 1; b: upstream node failed"
            });
            expect(graphRunNodes(done).map((n) => [n.status, n.error_message])).toEqual([
                ["failed", "step 2 exited 1"],
                ["failed", "upstream node failed"]
            ]);
        });

        it("files a reused node like a completed one and keeps where it came from", async () => {
            const record = await running();
            const from = { run_id: "run-old", node_key: "a", completed_at: "2026-12-03T10:00:00Z" };
            poll("running", [
                { ...nodeView("a", "reused", "out-a"), reused_from: from },
                nodeView("b", "running")
            ]);

            const open = await reconcileGraph(deps, record, AUTH);

            expect(filed()).toEqual([
                {
                    model: "cfg-a",
                    execution: "exec-a",
                    status: "completed",
                    outputs: [{ model_io_id: "out-a", name: "Out a", url: location("a") }]
                }
            ]);
            expect(graphRunNodes(open)[0]).toMatchObject({ status: "reused", reused_from: from });
            expect(graphRunNodes(open)[1]).not.toHaveProperty("reused_from");

            poll("completed", [
                { ...nodeView("a", "reused", "out-a"), reused_from: from },
                nodeView("b", "completed", "out-b")
            ]);
            const done = await reconcileGraph(deps, open, AUTH);
            expect(done.status).toBe("completed");
            expect(done.model_result).toMatchObject({ reused_from: { a: from } });
        });

        it("closes a node still pending when the adapter run itself is over", async () => {
            const record = await running();
            poll("failed", [nodeView("a", "completed", "out-a"), nodeView("b", "pending")]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(filed().map((f) => [f.execution, f.status])).toEqual([
                ["exec-a", "completed"],
                ["exec-b", "failed"]
            ]);
            expect(done).toMatchObject({
                status: "failed",
                error_message: "b: run ended before this node finished"
            });
        });

        it("closes the nodes of a finished run the adapter reports no graph view for", async () => {
            const record = await running();
            poll("cancelled", []);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(filed().map((f) => f.status)).toEqual(["failed", "failed"]);
            expect(done.status).toBe("failed");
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

    describe("a plain model node", () => {
        const NODES_WITH_MODEL = [MODEL_NODE, NODES[1]];

        beforeEach(() => {
            CONTEXTS["cfg-model"] = context({ is_flow: false });
            CONTEXTS["cfg-model2"] = context({ is_flow: false });
        });

        describe("saving", () => {
            it("keeps a model node, stores each node's kind, and has the adapter check it", async () => {
                const { graph } = await saveGraph(
                    deps,
                    THREAD,
                    { nodes: NODES_WITH_MODEL, links: MODEL_LINKS },
                    AUTH
                );

                expect(graph.nodes).toEqual([
                    MODEL_NODE,
                    { key: "b", model_id: "cfg-report", kind: "flow" }
                ]);
                expect(modelContext.mock.calls[0]).toEqual([
                    { thread_id: THREAD, model_id: "cfg-model" },
                    AUTH,
                    "write"
                ]);
                const [, init] = calls("/plans/graph")[0];
                expect(init.body.check_only).toBe(true);
                expect(init.body.nodes[0]).toEqual({
                    key: "m",
                    kind: "model",
                    configuration_id: "cfg-model"
                });
                expect(saved).toEqual(graph);
            });

            it("takes an undeclared non-flow node as a model", async () => {
                const { graph } = await saveGraph(
                    deps,
                    THREAD,
                    { nodes: [{ key: "m", model_id: "cfg-model" }], links: [] },
                    AUTH
                );
                expect(graph.nodes).toEqual([MODEL_NODE]);
            });

            it("refuses a model node that is not a model of the thread", async () => {
                modelContext.mockRejectedValueOnce(new NotFoundError("Thread model not found"));
                await expect(
                    saveGraph(deps, THREAD, { nodes: [MODEL_NODE], links: [] }, AUTH)
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_NODE_NOT_IN_THREAD" });
            });

            it("refuses a flow declared a model", async () => {
                await expect(
                    saveGraph(
                        deps,
                        THREAD,
                        { nodes: [{ key: "a", model_id: "cfg-ingest", kind: "model" }], links: [] },
                        AUTH
                    )
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_INVALID" });
            });

            it("refuses two model nodes before the adapter is asked", async () => {
                await expect(
                    saveGraph(
                        deps,
                        THREAD,
                        {
                            nodes: [MODEL_NODE, { key: "n", model_id: "cfg-model2" }],
                            links: []
                        },
                        AUTH
                    )
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_TOO_MANY_MODELS" });
                expect(adapterRequest).not.toHaveBeenCalledWith(
                    "/plans/graph",
                    expect.anything(),
                    expect.anything()
                );
                expect(deps.graphs.write).not.toHaveBeenCalled();
            });

            it("refuses a link into a model node", async () => {
                await expect(
                    saveGraph(
                        deps,
                        THREAD,
                        {
                            nodes: [NODES[0], MODEL_NODE],
                            links: [
                                { from: { node: "a", output: 0 }, to: { node: "m", input: "in" } }
                            ]
                        },
                        AUTH
                    )
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_MODEL_LINK_TARGET" });
            });

            it("refuses links from two outputs of the model", async () => {
                await expect(
                    saveGraph(
                        deps,
                        THREAD,
                        {
                            nodes: [MODEL_NODE, NODES[1], { key: "c", model_id: "cfg-ingest" }],
                            links: [
                                ...MODEL_LINKS,
                                {
                                    from: { node: "m", output: 0 },
                                    to: { node: "c", input: "in-docs" }
                                }
                            ]
                        },
                        AUTH
                    )
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_MODEL_ONE_OUTPUT" });
            });
        });

        describe("planning", () => {
            beforeEach(() => {
                saved = {
                    nodes: NODES_WITH_MODEL,
                    links: MODEL_LINKS,
                    updated_by: "alice",
                    updated_at: "now"
                };
                const base = adapterPlanJson();
                adapterRequest.mockImplementation(async (path: string) =>
                    path === "/data-objects"
                        ? { id: "do" }
                        : {
                              plan_id: "adapter-plan-1",
                              plan_json: {
                                  ...base,
                                  graph: {
                                      ...base.graph,
                                      nodes: [
                                          {
                                              key: "m",
                                              kind: "model",
                                              configuration_id: "cfg-model",
                                              output_index: 1,
                                              outputs: [
                                                  { id: "out-log", label: "Log" },
                                                  { id: "out-grid", label: "Grid" }
                                              ],
                                              task_id: "model"
                                          },
                                          { key: "b", settings: ["nb__top_n", "nb__title"] }
                                      ]
                                  }
                              },
                              graph: { digest: "digest-1", nodes: [] }
                          }
                );
            });

            it("sends the model as {key, kind, configuration_id} with no flow binding", async () => {
                await planGraph(deps, THREAD, AUTH);

                const [, init] = calls("/plans/graph")[0];
                expect(init.body.nodes[0]).toEqual({
                    key: "m",
                    kind: "model",
                    configuration_id: "cfg-model"
                });
                expect(init.body.nodes[1]).toMatchObject({ key: "b", kind: "flow" });
                expect(init.body.links).toEqual(MODEL_LINKS);
            });

            it("gives the model no acceptance, offers its run options, and keeps the output it feeds", async () => {
                const planned = await planGraph(deps, THREAD, AUTH);

                expect(planned.nodes[0]).toMatchObject({
                    key: "m",
                    kind: "model",
                    settings: { defaults: {}, links: [] }
                });
                const names = planned.parameters.map((parameter) => parameter.name);
                expect(names).toEqual(
                    expect.arrayContaining(["nm__max_minutes", "nm__queue", "nb__top_n"])
                );
                expect(planned.graph.model).toEqual({ key: "m", output_name: "Grid" });
                expect(planned.graph.nodes[0]).toEqual(MODEL_NODE);
            });

            it("falls back to the model's own declared output when the adapter lists none", async () => {
                const base = adapterPlanJson();
                adapterRequest.mockImplementation(async (path: string) =>
                    path === "/data-objects"
                        ? { id: "do" }
                        : {
                              plan_id: "adapter-plan-1",
                              plan_json: base,
                              graph: { digest: "digest-1", nodes: [] }
                          }
                );
                const planned = await planGraph(deps, THREAD, AUTH);
                expect(planned.graph.model).toEqual({ key: "m", output_name: "Grid" });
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
                    nodes: NODES_WITH_MODEL,
                    links: MODEL_LINKS,
                    shared_arguments: ["start_date", "end_date"],
                    model: { key: "m", output_name: "Grid" },
                    ...over
                }
            });
            beforeEach(() => {
                saved = {
                    nodes: NODES_WITH_MODEL,
                    links: MODEL_LINKS,
                    updated_by: "alice",
                    updated_at: "now"
                };
            });
            const body = { graph_digest: "digest-1", accepted_nodes: ["b"] };
            const submit = (extra = {}, over: Partial<GraphPlan> = {}, planId = "em_plan") =>
                submitGraph(deps, plan(over), planId, "hash", { ...body, ...extra }, AUTH);

            it("builds the composite descriptor for the declared output and sends it with the execution id", async () => {
                const record = await submit({
                    parameter_values: { nm__max_minutes: "90", nm__queue: "vm-small" }
                });

                expect(buildModelTask).toHaveBeenCalledWith(
                    {
                        thread_id: THREAD,
                        model_id: "cfg-model",
                        output_name: "Grid",
                        max_minutes: 90,
                        queue: "vm-small"
                    },
                    `ue_${record.id}`,
                    AUTH
                );
                // The builder records the model's execution; only the flow node is started here.
                expect(startFlowExecution.mock.calls.map((c) => c[1])).toEqual(["cfg-report"]);
                const [, init] = calls("/workflows/submit")[0];
                expect(init.body.execution_id).toBe("exec-model");
                expect(init.body.model_task).toMatchObject({
                    node: "m",
                    stage_id: "model",
                    configuration_id: "cfg-model",
                    output_name: "Grid",
                    output_format: "directory",
                    max_minutes: 90,
                    required_secrets: [{ name: "key", env: "KEY", source: "user" }],
                    job_definition: { name: "mint-workflow-model-exec-model" }
                });
                // The adapter knows no run-option settings.
                expect(init.body.args).not.toHaveProperty("nm__max_minutes");
                expect(init.body.args).not.toHaveProperty("nm__queue");
                expect(record.output_handoff).toMatchObject({
                    graph: {
                        nodes: [
                            { key: "m", kind: "model", execution_id: "exec-model" },
                            { key: "b", kind: "flow", execution_id: "exec-cfg-report" }
                        ]
                    }
                });
            });

            it("leaves max_minutes and queue out when the runner names none", async () => {
                await submit();
                expect(buildModelTask.mock.calls[0][0]).toEqual({
                    thread_id: THREAD,
                    model_id: "cfg-model",
                    output_name: "Grid"
                });
            });

            it("refuses a bad run option before anything is recorded", async () => {
                await expect(
                    submit({ parameter_values: { nm__max_minutes: "soon" } })
                ).rejects.toMatchObject({ statusCode: 422, code: "INVALID_MAX_MINUTES" });
                await expect(
                    submit({ parameter_values: { nm__queue: "no spaces" } })
                ).rejects.toMatchObject({ statusCode: 422, code: "INVALID_QUEUE" });
                expect(records.size).toBe(0);
                expect(buildModelTask).not.toHaveBeenCalled();
            });

            it("asks for a new plan when the plan carries no model output", async () => {
                await expect(submit({}, { model: undefined })).rejects.toMatchObject({
                    statusCode: 409,
                    code: "GRAPH_CHANGED_SINCE_PLAN"
                });
            });

            it("closes the model's execution failed when the adapter refuses", async () => {
                adapterRequest.mockRejectedValueOnce(
                    new UnifiedExecutionError(422, "no", "GRAPH_MODEL_TASK_MISSING")
                );
                await expect(submit()).rejects.toMatchObject({ code: "GRAPH_MODEL_TASK_MISSING" });
                expect(finishFlowExecution.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([
                    ["cfg-model", "exec-model", "failed"],
                    ["cfg-report", "exec-cfg-report", "failed"]
                ]);
            });

            it("is unavailable without a model task builder", async () => {
                delete deps.buildModelTask;
                await expect(submit()).rejects.toMatchObject({
                    statusCode: 503,
                    code: "COMPOSITE_WORKFLOW_UNAVAILABLE"
                });
            });

            it("holds the model's thread model: an open plain run of it refuses the graph", async () => {
                records.set("old", {
                    id: "old",
                    plan_id: "em_old",
                    thread_id: THREAD,
                    model_id: "cfg-model",
                    status: "model_running"
                } as UnifiedExecutionRecord);
                await expect(submit()).rejects.toMatchObject({
                    statusCode: 409,
                    code: "GRAPH_ALREADY_RUNNING"
                });
                expect(buildModelTask).not.toHaveBeenCalled();
            });

            it("is held in turn: an open graph run with the model refuses a plain run of it", async () => {
                const record = await submit();
                await expect(
                    openGraphHolding(deps.store, THREAD, "cfg-model", "em_other")
                ).resolves.toMatchObject({ id: record.id });
                await expect(
                    openGraphHolding(deps.store, THREAD, "cfg-elsewhere", "em_other")
                ).resolves.toBeUndefined();
            });
        });

        describe("following a run", () => {
            const location = "tapis://sys/mint-workflow-output/run/model/Grid";

            async function running() {
                const nodes = [
                    {
                        key: "m",
                        model_id: "cfg-model",
                        kind: "model",
                        execution_id: "exec-model",
                        declared_outputs: MODEL_OUTPUTS,
                        status: "running",
                        steps: [],
                        outputs: [],
                        filed: false
                    }
                ];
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
            const poll = (run: string, node: Record<string, unknown>) =>
                adapterRequest.mockImplementation(async () => ({
                    status: run,
                    graph: { digest: "digest-1", nodes: [{ key: "m", kind: "model", ...node }] }
                }));
            const filed = () =>
                finishFlowExecution.mock.calls.map((c) => ({
                    model: c[1],
                    execution: c[2],
                    status: c[3],
                    outputs: c[4]
                }));

            it("closes a completed model on its own execution with the filed output", async () => {
                const record = await running();
                poll("completed", {
                    status: "completed",
                    job: { uuid: "job-1", verified: true, health: "ok" },
                    // the adapter's list shape: the declared output with the location its task reported
                    outputs: [
                        {
                            node: "m",
                            output: 0,
                            id: "out-grid",
                            output_id: "out-grid",
                            label: "Grid",
                            value: location,
                            location
                        }
                    ]
                });

                const done = await reconcileGraph(deps, record, AUTH);

                expect(filed()).toEqual([
                    {
                        model: "cfg-model",
                        execution: "exec-model",
                        status: "completed",
                        outputs: [{ model_io_id: "out-grid", name: "Grid", url: location }]
                    }
                ]);
                expect(done.status).toBe("completed");
                expect(graphRunNodes(done)[0]).toMatchObject({
                    key: "m",
                    kind: "model",
                    job: { uuid: "job-1", verified: true, health: "ok" }
                });
            });

            it("files a reused model like a completed one and keeps where it came from", async () => {
                const record = await running();
                const from = {
                    run_id: "run-old",
                    node_key: "m",
                    completed_at: "2026-12-03T10:00:00Z"
                };
                poll("completed", {
                    status: "reused",
                    reused_from: from,
                    outputs: [
                        {
                            node: "m",
                            output: 0,
                            id: "out-grid",
                            output_id: "out-grid",
                            label: "Grid",
                            location
                        }
                    ]
                });

                const done = await reconcileGraph(deps, record, AUTH);

                expect(filed()).toEqual([
                    {
                        model: "cfg-model",
                        execution: "exec-model",
                        status: "completed",
                        outputs: [{ model_io_id: "out-grid", name: "Grid", url: location }]
                    }
                ]);
                expect(graphRunNodes(done)[0]).toMatchObject({
                    status: "reused",
                    reused_from: from
                });
                expect(done.model_result).toMatchObject({ reused_from: { m: from } });
            });

            it("fails a completed model that reported no output location", async () => {
                const record = await running();
                poll("completed", { status: "completed", outputs: {} });

                const done = await reconcileGraph(deps, record, AUTH);

                expect(filed()).toEqual([
                    { model: "cfg-model", execution: "exec-model", status: "failed", outputs: [] }
                ]);
                expect(done).toMatchObject({ status: "failed" });
                expect(done.error_message).toContain("did not report where its output is");
            });

            it("closes a failed model as failed", async () => {
                const record = await running();
                poll("failed", { status: "failed", message: "job failed" });

                const done = await reconcileGraph(deps, record, AUTH);

                expect(filed().map((f) => f.status)).toEqual(["failed"]);
                expect(done).toMatchObject({ status: "failed" });
            });
        });
    });
});
