import { ForbiddenError, NotFoundError, UnifiedExecutionError } from "@/classes/common/errors";
import { FlowThreadContext } from "./flowExecution";
import {
    getGraph,
    GraphDeps,
    GraphEdit,
    GraphPlan,
    GraphSnapshot,
    graphRunNodes,
    graphStages,
    openGraphHolding,
    planGraph,
    reconcileGraph,
    saveGraph,
    signStamp,
    submitGraph
} from "./graphExecution";
import { UnifiedExecutionRecord, UnifiedExecutionStore } from "./unifiedExecutionStore";

// No shared secret is configured here: stamps are signed with the process's own random key.
jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({})
}));

const AUTH = "Bearer user-token";
const withoutRun = <T extends { from_run_id?: string }>(edit: T) => {
    const rest = { ...edit };
    delete rest.from_run_id;
    return rest;
};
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

        it("saves a graph the check finds gaps in, and answers them", async () => {
            adapterRequest.mockImplementation(async (path: string) => {
                if (path === "/data-objects") return { id: "do-1" };
                if (path === "/plans/graph") {
                    return {
                        status: "ok",
                        plan_id: null,
                        gaps: [{ node: "a", input: "in-docs" }, { node: 7 }]
                    };
                }
                throw new Error(`unexpected adapter call ${path}`);
            });
            const { graph, gaps } = await saveGraph(
                deps,
                THREAD,
                { nodes: NODES, links: LINKS },
                AUTH
            );
            expect(gaps).toEqual([{ node: "a", input: "in-docs" }]);
            expect(saved).toEqual(graph);
        });

        it("answers no gaps when the adapter lists none", async () => {
            const { gaps } = await saveGraph(deps, THREAD, { nodes: NODES, links: LINKS }, AUTH);
            expect(gaps).toEqual([]);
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
            // The plan carries digests, not the lists: it is encoded into a size-limited id.
            expect(planned.graph.links).toBeUndefined();
            expect(planned.graph.links_digest).toMatch(/^[0-9a-f]{32}$/);
            expect(planned.graph.edits_digest).toMatch(/^[0-9a-f]{32}$/);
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

        it("settles a node whose model was removed from the thread", async () => {
            const record = await running();
            finishFlowExecution.mockImplementation(async (_t: string, model: string) => {
                if (model === "cfg-b") throw new NotFoundError("Thread model not found");
            });
            poll("completed", [
                nodeView("a", "completed", "out-a"),
                nodeView("b", "completed", "out-b")
            ]);

            const done = await reconcileGraph(deps, record, AUTH);

            expect(done.status).toBe("completed");
            expect(graphRunNodes(done)[1]).toMatchObject({
                error_message:
                    "this model was removed from the thread, so its result was not recorded"
            });
        });

        it("still fails the read on any other error while filing a node", async () => {
            const record = await running(["a"]);
            finishFlowExecution.mockRejectedValue(new Error("hasura down"));
            poll("completed", [nodeView("a", "completed", "out-a")]);

            await expect(reconcileGraph(deps, record, AUTH)).rejects.toThrow("hasura down");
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

    describe("edits, setting links and reuse policy", () => {
        const EDIT = {
            node: "a",
            output: 0,
            output_id: "out-text",
            url: "https://ckan.example/dataset/ds1/resource/r9/download/lexicon.json",
            dataset_id: "ds1",
            resource_id: "r9",
            from_run_id: "ue_run-1"
        };
        const SETTING_LINK = {
            from: { node: "a", output: 0 },
            to: { node: "b", setting: "lexicon_uri" }
        };
        const put = (extra: Record<string, unknown> = {}, links: unknown[] = LINKS) =>
            saveGraph(deps, THREAD, { nodes: NODES, links, ...extra }, AUTH);

        describe("saving", () => {
            it("refuses an edit that is malformed, with GRAPH_EDIT_INVALID", async () => {
                const bad: unknown[] = [
                    "nope",
                    { ...EDIT, node: "zzz" },
                    { ...EDIT, output: -1 },
                    { ...EDIT, output: 0.5 },
                    { ...EDIT, output_id: "" },
                    { ...EDIT, url: undefined },
                    { ...EDIT, dataset_id: 3 },
                    { ...EDIT, resource_id: undefined },
                    { ...EDIT, from_run_id: 4 }
                ];
                for (const edit of bad) {
                    await expect(put({ edits: [edit] })).rejects.toMatchObject({
                        statusCode: 422,
                        code: "GRAPH_EDIT_INVALID"
                    });
                }
                await expect(put({ edits: "x" })).rejects.toMatchObject({
                    code: "GRAPH_EDIT_INVALID"
                });
                expect(adapterRequest).not.toHaveBeenCalled();
                expect(deps.graphs.write).not.toHaveBeenCalled();
            });

            it("holds at most 8 edits and one per (node, output)", async () => {
                const many = Array.from({ length: 9 }, (_, output) => ({ ...EDIT, output }));
                await expect(put({ edits: many })).rejects.toMatchObject({
                    code: "GRAPH_EDIT_INVALID",
                    details: { max: 8 }
                });
                await expect(put({ edits: many.slice(0, 8) })).resolves.toBeDefined();
                await expect(
                    put({ edits: [EDIT, { ...EDIT, url: "https://x/y" }] })
                ).rejects.toMatchObject({
                    code: "GRAPH_EDIT_INVALID",
                    details: { node: "a", output: 0 }
                });
            });

            it("refuses a body over 64 KB", async () => {
                await expect(put({ pad: "x".repeat(70 * 1024) })).rejects.toMatchObject({
                    statusCode: 413,
                    code: "GRAPH_TOO_LARGE"
                });
                expect(adapterRequest).not.toHaveBeenCalled();
            });

            it("refuses a link that is not input or setting, exactly one, with GRAPH_LINK_INVALID", async () => {
                const to = (extra: object) => [
                    { from: LINKS[0].from, to: { node: "b", ...extra } }
                ];
                for (const links of [
                    to({}),
                    to({ input: "in-text", setting: "lexicon_uri" }),
                    to({ input: "" }),
                    to({ setting: 4 }),
                    [{ from: { node: "a" }, to: { node: "b", input: "in-text" } }]
                ]) {
                    await expect(put({}, links)).rejects.toMatchObject({
                        statusCode: 422,
                        code: "GRAPH_LINK_INVALID"
                    });
                }
            });

            it("refuses a reuse policy that is neither value, with GRAPH_REUSE_POLICY_INVALID", async () => {
                await expect(
                    saveGraph(
                        deps,
                        THREAD,
                        {
                            nodes: [{ ...NODES[0], reuse_policy: "sometimes" }, NODES[1]],
                            links: []
                        },
                        AUTH
                    )
                ).rejects.toMatchObject({ statusCode: 422, code: "GRAPH_REUSE_POLICY_INVALID" });
            });

            it("saves a setting link, a reuse policy and an edit, and sends them to the adapter", async () => {
                const nodes = [{ ...NODES[0], reuse_policy: "always_rerun" }, NODES[1]];
                const { graph } = await saveGraph(
                    deps,
                    THREAD,
                    { nodes, links: [SETTING_LINK], edits: [EDIT] },
                    AUTH
                );

                const [, init] = calls("/plans/graph")[0];
                expect(init.body.links).toEqual([SETTING_LINK]);
                expect(init.body.nodes[0]).toMatchObject({ reuse_policy: "always_rerun" });
                expect(init.body.nodes[1]).not.toHaveProperty("reuse_policy");
                // A linked setting is no dataset: the input stays bound.
                expect(init.body.nodes[1].inputs).toEqual({ "in-text": "do-2" });
                // The adapter gets no signature, and no run id it does not know (none is recorded here).
                expect(init.body.edits).toEqual(graph.edits!.map((edit) => withoutRun(edit)));
                expect(graph.nodes[0]).toMatchObject({ reuse_policy: "always_rerun" });
                // The saved copy is signed; the answer is not.
                expect(saved).toEqual({
                    ...graph,
                    edits: [{ ...graph.edits![0], recorded_sig: expect.any(String) }]
                });
            });

            it("stamps a new edit from the caller and ignores the client's stamps", async () => {
                const { graph } = await put({
                    edits: [
                        { ...EDIT, recorded_by: "mallory", recorded_at: "1999-01-01T00:00:00Z" }
                    ]
                });
                expect(graph.edits).toHaveLength(1);
                expect(graph.edits![0].recorded_by).toBe("alice");
                expect(graph.edits![0].recorded_at).not.toBe("1999-01-01T00:00:00Z");
                expect(Number.isNaN(Date.parse(graph.edits![0].recorded_at as string))).toBe(false);
            });

            it("keeps the stamps of an unchanged edit and restamps a changed one", async () => {
                const first = (await put({ edits: [EDIT] })).graph;
                const stamped = first.edits![0];
                // Another caller saves the same edit (with forged stamps) and a second one.
                CONTEXTS["cfg-ingest"] = context({ ...CONTEXTS["cfg-ingest"], caller: "bob" });
                CONTEXTS["cfg-report"] = context({ ...CONTEXTS["cfg-report"], caller: "bob" });
                const second = (
                    await put({
                        edits: [
                            { ...EDIT, recorded_by: "bob", recorded_at: "2000-01-01T00:00:00Z" },
                            { ...EDIT, node: "b", output: 0, output_id: "out-report" }
                        ]
                    })
                ).graph;
                expect(second.edits![0]).toMatchObject({
                    recorded_by: "alice",
                    recorded_at: stamped.recorded_at
                });
                expect(second.edits![1]).toMatchObject({ node: "b", recorded_by: "bob" });

                // A changed file is stamped from the caller again; dataset_id alone is not a change.
                const third = (
                    await put({
                        edits: [
                            {
                                ...EDIT,
                                url: "https://ckan.example/dataset/ds1/resource/r10/x.json"
                            },
                            { ...EDIT, node: "b", output_id: "out-report", dataset_id: "ds2" }
                        ]
                    })
                ).graph;
                expect(third.edits![0].recorded_by).toBe("bob");
                expect(third.edits![1].recorded_at).toBe(second.edits![1].recorded_at);
            });

            it("needs write access: a reader is refused 403 and nothing is checked or saved", async () => {
                flowContext.mockRejectedValueOnce(new ForbiddenError("no write"));
                await expect(put({ edits: [EDIT] })).rejects.toMatchObject({ statusCode: 403 });
                expect(flowContext.mock.calls[0][2]).toBe("write");
                expect(adapterRequest).not.toHaveBeenCalled();
                expect(deps.graphs.write).not.toHaveBeenCalled();
            });

            it("answers 409 GRAPH_STALE when the saved graph is newer than base_updated_at", async () => {
                saved = {
                    nodes: NODES,
                    links: LINKS,
                    edits: [],
                    updated_by: "bob",
                    updated_at: "2026-12-03T10:00:00.000Z"
                };
                await expect(
                    put({ base_updated_at: "2026-12-03T09:00:00.000Z" })
                ).rejects.toMatchObject({
                    statusCode: 409,
                    code: "GRAPH_STALE",
                    details: { updated_by: "bob" }
                });
                expect(adapterRequest).not.toHaveBeenCalled();
                expect(deps.graphs.write).not.toHaveBeenCalled();

                // The same stamp, or none, is not stale.
                await expect(
                    put({ base_updated_at: "2026-12-03T10:00:00.000Z" })
                ).resolves.toBeDefined();
                await expect(put()).resolves.toBeDefined();
                await expect(put({ base_updated_at: "yesterday" })).rejects.toMatchObject({
                    code: "GRAPH_INVALID"
                });
            });

            it("refuses a bare token with 401 and never passes it to the store (#555)", async () => {
                await expect(getGraph(deps, THREAD, "user-token")).rejects.toMatchObject({
                    statusCode: 401,
                    code: "AUTH_REQUIRED"
                });
                expect(deps.graphs.read).not.toHaveBeenCalled();
            });

            it("gives a snapshot saved before edits existed an empty list on read, and saved edits their stamps", async () => {
                saved = { nodes: NODES, links: LINKS, updated_by: "alice", updated_at: "now" };
                expect((await getGraph(deps, THREAD, AUTH)).graph?.edits).toEqual([]);
                const stamped = {
                    ...EDIT,
                    recorded_by: "alice",
                    recorded_at: "2026-12-03T00:00:00Z"
                };
                const sig = signStamp(THREAD, stamped);
                saved = { ...saved, edits: [{ ...stamped, recorded_sig: sig }] };
                // The signature checks the stamp and is never shown.
                expect((await getGraph(deps, THREAD, AUTH)).graph?.edits).toEqual([stamped]);
                // A stamp with no signature, or one that does not verify, is shown as no recorder.
                const bare: Record<string, unknown> = { ...stamped };
                delete bare.recorded_by;
                delete bare.recorded_at;
                saved = { ...saved, edits: [stamped] };
                expect((await getGraph(deps, THREAD, AUTH)).graph?.edits).toEqual([bare]);
                saved = {
                    ...saved,
                    edits: [{ ...stamped, recorded_by: "bob", recorded_sig: sig }]
                };
                expect((await getGraph(deps, THREAD, AUTH)).graph?.edits).toEqual([bare]);
                saved = null;
                expect((await getGraph(deps, THREAD, AUTH)).graph).toBeNull();
            });
        });

        describe("planning, submitting and following", () => {
            const STAMPED = { ...EDIT, recorded_by: "bob", recorded_at: "2026-12-03T00:00:00Z" };
            const SIGNED = { ...STAMPED, recorded_sig: signStamp(THREAD, STAMPED) };
            // What the adapter is sent: no signature, and the unified run id is not one it knows.
            const SENT = withoutRun(STAMPED);
            const ADAPTER_EDIT = {
                node: "a",
                output: 0,
                output_id: "out-text",
                url: EDIT.url,
                dataset_id: "ds1",
                resource_id: "r9",
                recorded_by: "bob",
                recorded_at: "2026-12-03T00:00:00Z",
                check: "lexicon",
                fingerprint_known: true,
                stale: true,
                original: { run_id: "ue_run-1", location: "tapis://sys/run/a" }
            };
            const SENDS = { node: "b", service: "OpenAI", what: "the report text", step: 2 };
            const snapshot = (over: Partial<GraphSnapshot> = {}): GraphSnapshot => ({
                nodes: [{ ...NODES[0], reuse_policy: "always_rerun" }, NODES[1]],
                links: [LINKS[0], SETTING_LINK],
                edits: [SIGNED],
                updated_by: "alice",
                updated_at: "now",
                ...over
            });
            const adapterPlan = (graph: Record<string, unknown> = {}) => ({
                plan_id: "adapter-plan-1",
                plan_json: adapterPlanJson(),
                graph: {
                    digest: "digest-1",
                    nodes: [
                        {
                            key: "a",
                            reuse: { policy: "always_rerun", default: "if_identical", reasons: [] }
                        },
                        {
                            key: "b",
                            reuse: {
                                policy: "if_identical",
                                default: "always_rerun",
                                reasons: ["secret"]
                            },
                            unaccepted: {
                                sends_data: [{ service: SENDS.service, what: SENDS.what, step: 2 }],
                                edits: []
                            }
                        }
                    ],
                    edits: [ADAPTER_EDIT],
                    sends_data: [SENDS],
                    ...graph
                }
            });
            beforeEach(() => {
                saved = snapshot();
                adapterRequest.mockImplementation(async (path: string) => {
                    if (path === "/data-objects") return { id: "do" };
                    if (path === "/plans/graph") return adapterPlan();
                    if (path === "/workflows/submit") return { run_id: "run-x", status: "running" };
                    throw new Error(`unexpected adapter call ${path}`);
                });
            });

            it("sends edits with their stamps, reuse policies and setting links to the adapter", async () => {
                await planGraph(deps, THREAD, AUTH);
                const [, init] = calls("/plans/graph")[0];
                expect(init.body.edits).toEqual([SENT]);
                expect(init.body.links).toEqual([LINKS[0], SETTING_LINK]);
                expect(init.body.nodes[0].reuse_policy).toBe("always_rerun");
                expect(init.body.nodes[1]).not.toHaveProperty("reuse_policy");
            });

            describe("who recorded an edit", () => {
                // The adapter echoes the edits it was sent, as it would with the recorder absent.
                beforeEach(() => {
                    adapterRequest.mockImplementation(
                        async (path: string, init: { body: { edits: unknown } }) => {
                            if (path === "/data-objects") return { id: "do" };
                            if (path === "/plans/graph") {
                                return adapterPlan({ edits: init.body.edits, sends_data: [] });
                            }
                            throw new Error(`unexpected adapter call ${path}`);
                        }
                    );
                });

                it.each([
                    ["no signature", STAMPED],
                    ["an invalid signature", { ...STAMPED, recorded_sig: "ab12" }],
                    [
                        "a signature of other stamps",
                        { ...STAMPED, recorded_by: "alice", recorded_sig: SIGNED.recorded_sig }
                    ]
                ])("plans an edit with %s as foreign", async (_name, edit) => {
                    saved = snapshot({ edits: [edit] });
                    const planned = await planGraph(deps, THREAD, AUTH);
                    const sent = calls("/plans/graph")[0][1].body.edits[0];
                    expect(sent).not.toHaveProperty("recorded_by");
                    expect(sent).not.toHaveProperty("recorded_at");
                    expect(sent).not.toHaveProperty("recorded_sig");
                    expect(planned.nodes[0].settings.edits).toHaveLength(1);
                    expect(planned.nodes[0].settings.edits[0].recorded_by).toBeUndefined();
                });

                it("keeps a signed stamp, without the signature", async () => {
                    const planned = await planGraph(deps, THREAD, AUTH);
                    expect(calls("/plans/graph")[0][1].body.edits).toEqual([SENT]);
                    expect(planned.edits).toEqual([SENT]);
                    expect(planned.nodes[0].settings.edits).toEqual([
                        { node: "a", output: 0, recorded_by: "bob" }
                    ]);
                });

                it("takes a signed stamp of the planner as their own edit", async () => {
                    const own = { ...STAMPED, recorded_by: "alice" };
                    saved = snapshot({
                        edits: [{ ...own, recorded_sig: signStamp(THREAD, own) }]
                    });
                    const planned = await planGraph(deps, THREAD, AUTH);
                    expect(planned.nodes[0].settings.edits).toEqual([]);
                });

                it("survives an unchanged PUT, signed and not shown", async () => {
                    saved = null;
                    const first = (await put({ edits: [EDIT] })).graph;
                    const written = saved!.edits![0];
                    expect(written.recorded_sig).toBe(signStamp(THREAD, written));
                    expect(first.edits![0]).not.toHaveProperty("recorded_sig");
                    const again = (await put({ edits: [EDIT] })).graph;
                    expect(saved!.edits![0]).toEqual(written);
                    expect(again.edits![0].recorded_by).toBe("alice");
                });
            });

            describe("from_run_id", () => {
                const insertRun = (thread: string, adapterRunId: string) =>
                    deps.store.insert({
                        plan_id: `plan-${thread}`,
                        thread_id: thread,
                        model_id: "graph",
                        execution_engine: "tapis",
                        status: "adapter_running",
                        idempotency_key: "k",
                        plan_hash: "h",
                        adapter_steps: [],
                        adapter_run_ids: [{ run_id: adapterRunId, status: "running" }],
                        parameter_values: {}
                    });
                const sentFrom = async (from_run_id: string) => {
                    saved = snapshot({ edits: [{ ...SIGNED, from_run_id }] });
                    await planGraph(deps, THREAD, AUTH);
                    return calls("/plans/graph")[0][1].body.edits[0];
                };

                it("maps a unified run id of this thread to the adapter's run id", async () => {
                    const run = await insertRun(THREAD, "adapter-uuid");
                    expect((await sentFrom(`ue_${run.id}`)).from_run_id).toBe("adapter-uuid");
                });

                it("drops the id of another thread's run, or of none", async () => {
                    const other = await insertRun("other-thread", "adapter-other");
                    expect(await sentFrom(`ue_${other.id}`)).not.toHaveProperty("from_run_id");
                });

                it("keeps an id that is already the adapter's", async () => {
                    expect((await sentFrom("adapter-uuid-2")).from_run_id).toBe("adapter-uuid-2");
                });
            });

            it("sends no edits key when there are none", async () => {
                saved = snapshot({ edits: undefined });
                await planGraph(deps, THREAD, AUTH);
                expect(calls("/plans/graph")[0][1].body).not.toHaveProperty("edits");
            });

            it("returns the adapter's edits, sends_data and per-node reuse, and the acceptance extras", async () => {
                const planned = await planGraph(deps, THREAD, AUTH);

                expect(planned.edits).toEqual([ADAPTER_EDIT]);
                expect(planned.sends_data).toEqual([SENDS]);
                expect(planned.nodes[0].reuse).toEqual({
                    policy: "always_rerun",
                    default: "if_identical",
                    reasons: []
                });
                expect(planned.nodes[1].reuse).toEqual({
                    policy: "if_identical",
                    default: "always_rerun",
                    reasons: ["secret"]
                });
                // The adapter's per-node unaccepted lists decide what is shown for acceptance.
                expect(planned.nodes[1].settings).toMatchObject({
                    defaults: { nb__title: "Report" },
                    sends_data: [{ service: "OpenAI", what: "the report text", step: 2 }],
                    edits: []
                });
                // Node a is bob's edit, planned by alice: not given by the adapter, so derived.
                expect(planned.nodes[0].settings.edits).toEqual([
                    { node: "a", output: 0, recorded_by: "bob" }
                ]);
                expect(planned.nodes[0].settings.sends_data).toEqual([]);
            });

            it("freezes edits and setting links in the plan", async () => {
                const planned = await planGraph(deps, THREAD, AUTH);
                // Frozen as digests: the lists would push the encoded plan id past its limit.
                const withEdits = saved;
                saved = snapshot({ edits: [], links: [LINKS[0]] });
                const empty = (await planGraph(deps, THREAD, AUTH)).graph;
                saved = withEdits;
                expect(planned.graph.edits_digest).toMatch(/^[0-9a-f]{32}$/);
                expect(planned.graph.links_digest).toMatch(/^[0-9a-f]{32}$/);
                expect(planned.graph.edits_digest).not.toBe(empty.edits_digest);
                expect(planned.graph.links_digest).not.toBe(empty.links_digest);
                expect(planned.graph.nodes[0]).toMatchObject({ reuse_policy: "always_rerun" });
            });

            describe("a change after the plan", () => {
                const submit = async () => {
                    const planned = await planGraph(deps, THREAD, AUTH);
                    const run = (over: Partial<GraphSnapshot>) => {
                        saved = snapshot(over);
                        return submitGraph(
                            deps,
                            { thread_id: THREAD, execution_engine: "tapis", graph: planned.graph },
                            "em_plan",
                            "hash",
                            { graph_digest: "digest-1", accepted_nodes: ["a", "b"] },
                            AUTH
                        );
                    };
                    return run;
                };

                it("runs when nothing changed (stamps are not part of the plan)", async () => {
                    const run = await submit();
                    await expect(
                        run({ edits: [{ ...STAMPED, recorded_at: "2027-01-01T00:00:00Z" }] })
                    ).resolves.toMatchObject({ status: "adapter_running" });
                });

                it("refuses a changed, added or removed edit with GRAPH_CHANGED_SINCE_PLAN", async () => {
                    for (const [edits, key] of [
                        [[{ ...STAMPED, url: "https://ckan.example/other" }], "url"],
                        [[{ ...STAMPED, resource_id: "r10" }], "resource"],
                        [[], "removed"],
                        [[STAMPED, { ...STAMPED, output: 1 }], "added"]
                    ] as [GraphEdit[], string][]) {
                        records.clear();
                        const run = await submit();
                        await expect(run({ edits })).rejects.toMatchObject({
                            statusCode: 409,
                            code: "GRAPH_CHANGED_SINCE_PLAN",
                            details: { edits: { current: expect.any(Array) } }
                        });
                        expect(key).toBeTruthy();
                    }
                    expect(calls("/workflows/submit")).toHaveLength(0);
                    expect(startFlowExecution).not.toHaveBeenCalled();
                });

                it("refuses a changed setting link", async () => {
                    const run = await submit();
                    await expect(
                        run({
                            links: [
                                LINKS[0],
                                { ...SETTING_LINK, to: { node: "b", setting: "taxonomy_uri" } }
                            ]
                        })
                    ).rejects.toMatchObject({
                        code: "GRAPH_CHANGED_SINCE_PLAN",
                        details: { links: { current: expect.any(Array) } }
                    });
                });

                it("refuses a changed reuse policy", async () => {
                    const run = await submit();
                    await expect(
                        run({ nodes: [{ ...NODES[0], reuse_policy: "if_identical" }, NODES[1]] })
                    ).rejects.toMatchObject({
                        code: "GRAPH_CHANGED_SINCE_PLAN",
                        details: { nodes: { current: expect.any(Array) } }
                    });
                });

                it("treats a plan made before edits existed as having none", async () => {
                    const planned = await planGraph(deps, THREAD, AUTH);
                    // A plan from before digests and edits: it lists its links and has no edits.
                    const older: Partial<GraphPlan> = {
                        ...planned.graph,
                        links: [LINKS[0], SETTING_LINK]
                    };
                    delete older.links_digest;
                    delete older.edits_digest;
                    delete older.edits;
                    saved = snapshot();
                    await expect(
                        submitGraph(
                            deps,
                            {
                                thread_id: THREAD,
                                execution_engine: "tapis",
                                graph: older as GraphPlan
                            },
                            "em_plan",
                            "hash",
                            { graph_digest: "digest-1", accepted_nodes: ["a", "b"] },
                            AUTH
                        )
                    ).rejects.toMatchObject({ code: "GRAPH_CHANGED_SINCE_PLAN" });
                });
            });

            it("passes the adapter's GRAPH_EDIT_CHANGED through and sends accepted nodes as asked", async () => {
                const planned = await planGraph(deps, THREAD, AUTH);
                adapterRequest.mockRejectedValueOnce(
                    new UnifiedExecutionError(409, "the edit changed", "GRAPH_EDIT_CHANGED", {
                        edits: [{ node: "a", output: 0 }]
                    })
                );
                await expect(
                    submitGraph(
                        deps,
                        { thread_id: THREAD, execution_engine: "tapis", graph: planned.graph },
                        "em_plan",
                        "hash",
                        { graph_digest: "digest-1", accepted_nodes: ["a"] },
                        AUTH
                    )
                ).rejects.toMatchObject({
                    statusCode: 409,
                    code: "GRAPH_EDIT_CHANGED",
                    details: { edits: [{ node: "a", output: 0 }] }
                });
                expect([...records.values()][0]).toMatchObject({
                    status: "failed",
                    failure_code: "GRAPH_EDIT_CHANGED"
                });
                expect(calls("/workflows/submit")[0][1].body.accepted_nodes).toEqual(["a"]);
            });

            describe("the run view", () => {
                const location = (name: string) => `tapis://sys/run/${name}`;
                async function running() {
                    const nodes = ["a", "b"].map((key) => ({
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

                it("carries edited on an output, reused_from's reason and age, and the edit step", async () => {
                    const record = await running();
                    const edited = {
                        recorded_by: "bob",
                        recorded_at: "2026-12-03T00:00:00Z",
                        dataset_id: "ds1",
                        resource_id: "r9",
                        url: EDIT.url,
                        sha256: "ab12",
                        internal: "dropped"
                    };
                    const from = {
                        run_id: "run-old",
                        node_key: "a",
                        completed_at: "2026-12-03T10:00:00Z",
                        reason: "policy",
                        age_seconds: 3600
                    };
                    adapterRequest.mockImplementation(async () => ({
                        status: "running",
                        graph: {
                            digest: "digest-1",
                            nodes: [
                                {
                                    key: "a",
                                    status: "reused",
                                    reused_from: from,
                                    steps: [
                                        {
                                            step: "edit:0",
                                            task_id: "t1",
                                            status: "completed",
                                            message: ""
                                        }
                                    ],
                                    outputs: [
                                        { output_id: "out-a", location: location("a"), edited }
                                    ]
                                },
                                { key: "b", status: "running", steps: [], outputs: [] }
                            ]
                        }
                    }));

                    const open = await reconcileGraph(deps, record, AUTH);

                    const [first, second] = graphRunNodes(open);
                    expect(first.reused_from).toEqual(from);
                    expect(first.steps).toEqual([
                        { step: "edit:0", task_id: "t1", status: "completed", message: "" }
                    ]);
                    const kept: Record<string, string> = { ...edited };
                    delete kept.internal;
                    expect(first.outputs).toEqual([
                        { output_id: "out-a", location: location("a"), edited: kept }
                    ]);
                    expect(second.outputs).toEqual([]);
                    // The output is still filed on the node's execution, the edit field aside.
                    expect(finishFlowExecution.mock.calls[0][4]).toEqual([
                        { model_io_id: "out-a", name: "Out a", url: location("a") }
                    ]);
                    expect(graphStages(open)[0]).toMatchObject({
                        stage_id: "a-step-edit:0",
                        status: "completed"
                    });
                });

                it("follows a filed node's edit step: it fails, and the run says why", async () => {
                    const record = await running();
                    const view = (aStep: Record<string, unknown>, bStatus: string) => ({
                        status: "running",
                        graph: {
                            nodes: [
                                {
                                    key: "a",
                                    status: "reused",
                                    reused_from: {
                                        run_id: "r",
                                        node_key: "a",
                                        completed_at: "t"
                                    },
                                    steps: [aStep],
                                    outputs: [{ output_id: "out-a", location: location("a") }]
                                },
                                { key: "b", status: bStatus, steps: [], outputs: [] }
                            ]
                        }
                    });
                    adapterRequest.mockImplementationOnce(async () =>
                        view(
                            { step: "edit:0", task_id: "t1", status: "pending", message: "" },
                            "pending"
                        )
                    );
                    const first = await reconcileGraph(deps, record, AUTH);
                    expect(graphRunNodes(first)[0].steps).toEqual([
                        { step: "edit:0", task_id: "t1", status: "pending", message: "" }
                    ]);
                    expect(finishFlowExecution).toHaveBeenCalledTimes(1);

                    const refusal = "the edited copy was refused: not a lexicon";
                    adapterRequest.mockImplementationOnce(async () =>
                        view(
                            { step: "edit:0", task_id: "t1", status: "failed", message: refusal },
                            "skipped"
                        )
                    );
                    const second = await reconcileGraph(deps, first, AUTH);
                    expect(graphRunNodes(second)[0].steps).toEqual([
                        { step: "edit:0", task_id: "t1", status: "failed", message: refusal }
                    ]);
                    // The node is not filed twice.
                    expect(finishFlowExecution).toHaveBeenCalledTimes(2);
                    expect(second.status).toBe("failed");
                    expect(second.error_message).toContain(`a: edit:0: ${refusal}`);
                    expect(second.error_message).toContain("b: upstream node failed");
                });

                it("fills a filed node's edited sha256 on a later poll", async () => {
                    const record = await running();
                    const poll = (edited?: Record<string, string>) => async () => ({
                        status: "running",
                        graph: {
                            nodes: [
                                {
                                    key: "a",
                                    status: "completed",
                                    outputs: [
                                        {
                                            output_id: "out-a",
                                            location: location("a"),
                                            ...(edited ? { edited } : {})
                                        }
                                    ]
                                },
                                { key: "b", status: "running", steps: [], outputs: [] }
                            ]
                        }
                    });
                    adapterRequest.mockImplementationOnce(poll({ recorded_by: "bob" }));
                    const first = await reconcileGraph(deps, record, AUTH);
                    adapterRequest.mockImplementationOnce(
                        poll({ recorded_by: "bob", sha256: "ab12" })
                    );
                    const second = await reconcileGraph(deps, first, AUTH);
                    expect(graphRunNodes(second)[0].outputs).toEqual([
                        {
                            output_id: "out-a",
                            location: location("a"),
                            edited: { recorded_by: "bob", sha256: "ab12" }
                        }
                    ]);
                });

                it("leaves reason and age out when the adapter gives none", async () => {
                    const record = await running();
                    adapterRequest.mockImplementation(async () => ({
                        status: "running",
                        graph: {
                            nodes: [
                                {
                                    key: "a",
                                    status: "reused",
                                    reused_from: { run_id: "r", node_key: "a", completed_at: "t" },
                                    outputs: [{ output_id: "out-a", location: location("a") }]
                                }
                            ]
                        }
                    }));
                    const open = await reconcileGraph(deps, record, AUTH);
                    expect(graphRunNodes(open)[0].reused_from).toEqual({
                        run_id: "r",
                        node_key: "a",
                        completed_at: "t"
                    });
                });
            });
        });
    });
});
