import { ForbiddenError, UnifiedExecutionError } from "@/classes/common/errors";
import {
    applyUpdate,
    buildUpdatePlan,
    ConfigurationShape,
    InputShape,
    OutputShape,
    planHash,
    previewUpdate,
    readTextArray,
    resolveSuccessor,
    SettingShape,
    shapeFromRow,
    ThreadModelRow,
    ThreadModelUpdateDeps,
    ThreadModelUpdateStore,
    UpdateInput,
    UpdateWrite,
    orderMoves,
    writeVariables
} from "./threadModelUpdate";
import { GraphDeps, GraphSnapshot, trustedEdits } from "./graphExecution";

// No shared secret is configured here: stamps are signed with the process's own random key.
jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({})
}));

const TODAY = new Date(2026, 11, 10);

const input = (id: string, label: string, over: Partial<InputShape> = {}): InputShape => ({
    id,
    label,
    format: null,
    variables: [],
    optional: false,
    ...over
});
const setting = (id: string, name: string, over: Partial<SettingShape> = {}): SettingShape => ({
    id,
    name,
    type: "string",
    default: "x",
    fixed: null,
    accepted: [],
    min: null,
    max: null,
    ...over
});
const output = (index: number, id: string, label: string, key: string): OutputShape => ({
    index,
    id,
    label,
    key
});

function config(id: string, over: Partial<ConfigurationShape> = {}): ConfigurationShape {
    return {
        id,
        label: id,
        owner: "alice",
        softwareId: "sw",
        validUntil: null,
        replacedBy: null,
        isFlow: true,
        inputs: [],
        outputs: [],
        settings: [],
        pieces: [],
        regionInput: null,
        dateSettings: [],
        ...over
    };
}

function update(over: Partial<UpdateInput> = {}): UpdateInput {
    return {
        from: config("old"),
        to: config("new"),
        dataBindings: [],
        parameterBindings: [],
        graph: null,
        ...over
    };
}

const names = (items: { name: string; reason?: string }[]) =>
    items.map((item) => `${item.name}${item.reason ? `:${item.reason}` : ""}`).sort();

describe("the update plan: settings", () => {
    const from = config("old", {
        settings: [
            setting("old_top", "top_n", { type: "int" }),
            setting("old_style", "style", { accepted: ["plain", "fancy"] }),
            setting("old_gone", "gone")
        ]
    });
    const to = config("new", {
        settings: [
            setting("new_top", "top_n", { type: "int", min: "1", max: "50" }),
            setting("new_style", "style", { accepted: ["plain", "bold"] }),
            setting("new_extra", "extra")
        ]
    });

    it.each([
        ["keeps a value the new setting takes", "top_n", "9", "kept", "setting"],
        [
            "rejects a value outside the accepted values",
            "style",
            "fancy",
            "defaulted",
            "value_rejected"
        ],
        ["rejects a number above the maximum", "top_n", "99", "defaulted", "value_rejected"],
        ["rejects a value of the wrong type", "top_n", "many", "defaulted", "value_rejected"]
    ])("%s", (_label, name, value, bucket, reason) => {
        const id = name === "top_n" ? "old_top" : "old_style";
        const plan = buildUpdatePlan(
            update({
                from,
                to,
                parameterBindings: [{ model_parameter_id: id, parameter_value: value }]
            })
        );
        if (bucket === "kept") {
            expect(names(plan.preview.kept)).toContain(name);
            expect(plan.parameters.move).toEqual([{ from: id, to: "new_top", value }]);
        } else {
            expect(names(plan.preview.defaulted)).toContain(`${name}:${reason}`);
            expect(plan.parameters.drop).toEqual([{ id, value }]);
            expect(plan.parameters.move).toEqual([]);
        }
    });

    it("lists a setting only the new version has, and drops one it lacks", () => {
        const plan = buildUpdatePlan(
            update({
                from,
                to,
                parameterBindings: [{ model_parameter_id: "old_gone", parameter_value: "v" }]
            })
        );
        expect(names(plan.preview.defaulted)).toContain("extra:new_setting");
        expect(names(plan.preview.dropped)).toEqual(["gone:no_match"]);
        expect(plan.parameters.drop).toEqual([{ id: "old_gone", value: "v" }]);
    });

    it("matches names exactly, with case", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { settings: [setting("o", "Top_N")] }),
                to: config("new", { settings: [setting("n", "top_n")] }),
                parameterBindings: [{ model_parameter_id: "o", parameter_value: "1" }]
            })
        );
        expect(names(plan.preview.dropped)).toEqual(["Top_N:no_match"]);
    });

    it("leaves a setting alone when two settings share the name", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { settings: [setting("o", "a")] }),
                to: config("new", { settings: [setting("n1", "a"), setting("n2", "a")] }),
                parameterBindings: [{ model_parameter_id: "o", parameter_value: "1" }]
            })
        );
        expect(names(plan.preview.dropped)).toEqual(["a:tie"]);
    });

    it("keeps each value of a setting held several times, and only the ones the new setting takes", () => {
        const plan = buildUpdatePlan(
            update({
                from,
                to,
                parameterBindings: [
                    { model_parameter_id: "old_style", parameter_value: "plain" },
                    { model_parameter_id: "old_style", parameter_value: "fancy" }
                ]
            })
        );
        expect(plan.parameters.move).toEqual([
            { from: "old_style", to: "new_style", value: "plain" }
        ]);
        expect(plan.parameters.drop).toEqual([{ id: "old_style", value: "fancy" }]);
        expect(names(plan.preview.kept)).toContain("style");
    });
});

describe("the update plan: inputs", () => {
    const bind = (id: string) => ({ model_io_id: id, dataslice_id: "ds1" });

    it("matches an input by exact label and keeps its binding", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { inputs: [input("o1", "Documents")] }),
                to: config("new", { inputs: [input("n1", "Documents")] }),
                dataBindings: [bind("o1")]
            })
        );
        expect(plan.io.move).toEqual([{ from: "o1", to: "n1" }]);
        expect(names(plan.preview.kept)).toEqual(["Documents"]);
        expect(plan.preview.check).toEqual([]);
        expect(plan.preview.needs).toEqual([]);
    });

    it("asks the user to check a match made only by a unique standard variable", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { inputs: [input("o1", "Docs", { variables: ["sv:docs"] })] }),
                to: config("new", {
                    inputs: [input("n1", "Documents", { variables: ["sv:docs"] })]
                }),
                dataBindings: [bind("o1")]
            })
        );
        expect(plan.preview.check).toEqual([
            { kind: "input", name: "Docs", to_name: "Documents", reason: "matched_by_variable" }
        ]);
        expect(plan.io.move).toEqual([{ from: "o1", to: "n1" }]);
    });

    it("asks the user to check a type change", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { inputs: [input("o1", "Grid", { format: "tif" })] }),
                to: config("new", { inputs: [input("n1", "Grid", { format: "nc" })] }),
                dataBindings: [bind("o1")]
            })
        );
        expect(plan.preview.check).toEqual([
            { kind: "input", name: "Grid", reason: "type_changed" }
        ]);
    });

    it.each([
        [
            "two new inputs have the variable",
            [input("o1", "A", { variables: ["sv"] })],
            [input("n1", "X", { variables: ["sv"] }), input("n2", "Y", { variables: ["sv"] })]
        ],
        [
            "two old inputs have the variable",
            [input("o1", "A", { variables: ["sv"] }), input("o2", "B", { variables: ["sv"] })],
            [input("n1", "X", { variables: ["sv"] })]
        ],
        [
            "two new inputs carry the old label",
            [input("o1", "A")],
            [input("n1", "A"), input("n2", "A")]
        ]
    ])("leaves a tie unmatched when %s", (_label, fromInputs, toInputs) => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { inputs: fromInputs }),
                to: config("new", { inputs: toInputs }),
                dataBindings: [bind("o1")]
            })
        );
        expect(plan.preview.dropped).toContainEqual({ kind: "input", name: "A", reason: "tie" });
        expect(plan.io.drop).toContain("o1");
        expect(plan.io.move).toEqual([]);
    });

    it("drops an input with no match and lists required inputs nothing fills", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { inputs: [input("o1", "Old only")] }),
                to: config("new", {
                    inputs: [
                        input("n1", "New required"),
                        input("n2", "Optional", { optional: true })
                    ]
                }),
                dataBindings: [bind("o1")]
            })
        );
        expect(names(plan.preview.dropped)).toEqual(["Old only:no_match"]);
        expect(plan.preview.needs).toEqual([
            { kind: "input", name: "New required", reason: "required" }
        ]);
    });

    it("does not call the thread's region input missing", () => {
        const plan = buildUpdatePlan(
            update({ to: config("new", { inputs: [input("n1", "Region")], regionInput: "n1" }) })
        );
        expect(plan.preview.needs).toEqual([]);
    });
});

describe("what the update leaves to fill", () => {
    it("does not list a setting the old version also had and the thread left empty", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", {
                    settings: [setting("o_out", "output_uri", { default: null })]
                }),
                to: config("new", { settings: [setting("n_out", "output_uri", { default: null })] })
            })
        );
        expect(plan.preview.needs).toEqual([]);
    });

    it("lists a new setting with no default", () => {
        const plan = buildUpdatePlan(
            update({
                to: config("new", { settings: [setting("n_q", "question", { default: null })] })
            })
        );
        expect(names(plan.preview.needs)).toEqual(["question:required"]);
    });

    it("still lists a required input that nothing fills", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", { inputs: [input("o_in", "Docs")] }),
                to: config("new", { inputs: [input("n_in", "Docs")] })
            })
        );
        expect(names(plan.preview.needs)).toEqual(["Docs:required"]);
    });
});

describe("the update plan: graph", () => {
    const from = config("old", {
        inputs: [input("o_in", "Docs")],
        settings: [setting("o_set", "top_n")],
        outputs: [
            output(0, "o_text", "Text", "1:text"),
            output(1, "o_report", "Report", "2:report"),
            output(2, "o_extra", "Extra", "3:extra")
        ]
    });
    const to = config("new", {
        inputs: [input("n_in", "Docs")],
        settings: [setting("n_set", "top_n")],
        // Reordered, and Extra is gone.
        outputs: [
            output(0, "n_report", "Report", "2:report"),
            output(1, "n_text", "Text", "1:text")
        ]
    });
    const edit = (output_index: number, output_id: string) => ({
        node: "a",
        output: output_index,
        output_id,
        url: "tapis://s/f",
        dataset_id: "d",
        resource_id: "r",
        recorded_by: "bob",
        recorded_at: "2026-01-01T00:00:00.000Z",
        recorded_sig: "sig"
    });
    const graph = (): GraphSnapshot => ({
        nodes: [
            { key: "a", model_id: "old", kind: "flow", reuse_policy: "if_identical" },
            { key: "b", model_id: "other", kind: "flow" }
        ],
        links: [
            { from: { node: "b", output: 0 }, to: { node: "a", input: "o_in" } },
            { from: { node: "b", output: 1 }, to: { node: "a", setting: "top_n" } },
            { from: { node: "a", output: 1 }, to: { node: "b", input: "x" } },
            { from: { node: "a", output: 0 }, to: { node: "b", input: "y" } },
            { from: { node: "a", output: 2 }, to: { node: "b", input: "z" } },
            { from: { node: "b", output: 0 }, to: { node: "a", input: "o_gone" } }
        ],
        edits: [edit(1, "o_report"), edit(2, "o_extra")],
        updated_by: "alice",
        updated_at: "2026-12-09T10:00:00.000Z"
    });

    it("follows an output by its step and name through a reorder, never its position", () => {
        const plan = buildUpdatePlan(update({ from, to, graph: graph() }));
        const links = plan.graph?.links ?? [];
        expect(links).toContainEqual({
            from: { node: "a", output: 0 },
            to: { node: "b", input: "x" }
        });
        expect(links).toContainEqual({
            from: { node: "a", output: 1 },
            to: { node: "b", input: "y" }
        });
        expect(links).toContainEqual({
            from: { node: "b", output: 0 },
            to: { node: "a", input: "n_in" }
        });
        expect(links).toContainEqual({
            from: { node: "b", output: 1 },
            to: { node: "a", setting: "top_n" }
        });
    });

    it("names a link into the model by its input or setting, and one out of it by its output", () => {
        const plan = buildUpdatePlan(update({ from, to, graph: graph() }));
        const kept = plan.preview.kept.filter((item) => item.kind === "link").map((i) => i.name);
        expect(kept).toEqual(
            expect.arrayContaining([
                "b[0] -> a.Docs",
                "b[1] -> a.top_n",
                "a.Report -> b",
                "a.Text -> b"
            ])
        );
        const dropped = plan.preview.dropped.filter((item) => item.kind === "link");
        expect(names(dropped)).toEqual(["a.Extra -> b:no_match", "b[0] -> a.o_gone:no_match"]);
    });

    it("moves the node to the new configuration and keeps its other fields", () => {
        const plan = buildUpdatePlan(update({ from, to, graph: graph() }));
        expect(plan.graph?.nodes[0]).toEqual({
            key: "a",
            model_id: "new",
            kind: "flow",
            reuse_policy: "if_identical"
        });
        expect(plan.graph?.nodes[1]?.model_id).toBe("other");
    });

    it("drops links and edits on an output or input the new version lacks", () => {
        const plan = buildUpdatePlan(update({ from, to, graph: graph() }));
        expect(plan.preview.dropped).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: "link", reason: "no_match" }),
                { kind: "edit", name: "Extra", reason: "no_match" }
            ])
        );
        expect(plan.graph?.links).toHaveLength(4);
        // The edit on Report moves to its new index and output id; the one on Extra is gone.
        expect(plan.graph?.edits).toHaveLength(1);
        expect(plan.graph?.edits[0]).toMatchObject({
            output: 0,
            output_id: "n_report",
            url: "tapis://s/f"
        });
    });

    it("leaves the graph alone when the model is not a node of it", () => {
        const plan = buildUpdatePlan(
            update({ from, to, graph: { ...graph(), nodes: [{ key: "b", model_id: "other" }] } })
        );
        expect(plan.graph).toBeNull();
    });

    it("counts a link into a required input as filling it", () => {
        const plan = buildUpdatePlan(
            update({ from, to: config("new", { inputs: [input("n_in", "Docs")] }), graph: graph() })
        );
        expect(plan.preview.needs).toEqual([]);
    });
});

describe("new saved credentials", () => {
    it("lists names the new version's pieces need that the old one's did not", () => {
        const plan = buildUpdatePlan(
            update({
                from: config("old", {
                    pieces: [{ id: "p1", label: "P1", secrets: [{ name: "twdb" }] }]
                }),
                to: config("new", {
                    pieces: [
                        { id: "p1", label: "P1", secrets: [{ name: "twdb" }] },
                        { id: "p2", label: "P2", secrets: [{ name: "openai", label: "OpenAI" }] }
                    ]
                })
            })
        );
        expect(plan.preview.new_secrets).toEqual([{ name: "openai", label: "OpenAI" }]);
        expect(plan.preview.to.pieces).toEqual([
            { id: "p1", label: "P1" },
            { id: "p2", label: "P2" }
        ]);
    });
});

describe("plan_hash", () => {
    const base = () =>
        update({
            from: config("old", { inputs: [input("o1", "Docs")] }),
            to: config("new", { inputs: [input("n1", "Docs")] }),
            dataBindings: [
                { model_io_id: "o1", dataslice_id: "b" },
                { model_io_id: "o1", dataslice_id: "a" }
            ]
        });
    const hash = (value: UpdateInput) => planHash(buildUpdatePlan(value), value);

    it("is the same for the same state, whatever order rows arrive in", () => {
        const reordered = base();
        reordered.dataBindings = [...reordered.dataBindings].reverse();
        expect(hash(base())).toBe(hash(base()));
        expect(hash(reordered)).toBe(hash(base()));
        expect(hash(base())).toMatch(/^[0-9a-f]{64}$/);
    });

    it("changes with a binding, a setting or the graph's updated_at", () => {
        const changed = base();
        changed.dataBindings = [{ model_io_id: "o1", dataslice_id: "c" }];
        expect(hash(changed)).not.toBe(hash(base()));
        const withValue = base();
        withValue.parameterBindings = [{ model_parameter_id: "p", parameter_value: "1" }];
        expect(hash(withValue)).not.toBe(hash(base()));
        const graphA = { nodes: [], links: [], updated_by: "a", updated_at: "1" } as GraphSnapshot;
        expect(hash({ ...base(), graph: graphA })).not.toBe(
            hash({ ...base(), graph: { ...graphA, updated_at: "2" } })
        );
    });
});

describe("the successor chain", () => {
    type Hop = {
        id: string;
        owner: string | null;
        softwareId: string | null;
        validUntil: string | null;
        replacedBy: string | null;
    };
    const RETIRED = "2026-12-01";
    const hop = (id: string, over: Partial<Hop> = {}): Hop => ({
        id,
        owner: "alice",
        softwareId: "sw",
        validUntil: RETIRED,
        replacedBy: null,
        ...over
    });
    const walk = (hops: Hop[], start = "a") => {
        const byId = new Map(hops.map((item) => [item.id, item]));
        return resolveSuccessor(start, async (id) => byId.get(id) ?? null, TODAY);
    };
    const chain = (length: number) =>
        Array.from({ length: length + 1 }, (_, at) =>
            hop(String.fromCharCode(97 + at), {
                validUntil: at < length ? RETIRED : null,
                replacedBy: at < length ? String.fromCharCode(98 + at) : null
            })
        );

    it("follows to the first configuration that is not retired", async () => {
        expect(
            await walk([
                hop("a", { replacedBy: "b" }),
                hop("b", { replacedBy: "c" }),
                hop("c", { validUntil: null })
            ])
        ).toBe("c");
        expect(await walk([hop("a", { replacedBy: "b" }), hop("b", { validUntil: null })])).toBe(
            "b"
        );
    });

    it("is inclusive on the last valid day", async () => {
        expect(
            await walk([
                hop("a", { replacedBy: "b", validUntil: "2026-12-10" }),
                hop("b", { validUntil: null })
            ])
        ).toBeNull();
        expect(
            await walk([
                hop("a", { replacedBy: "b", validUntil: "2026-12-09" }),
                hop("b", { validUntil: null })
            ])
        ).toBe("b");
    });

    it("offers nothing when the start is not retired or names no successor", async () => {
        expect(
            await walk([
                hop("a", { validUntil: null, replacedBy: "b" }),
                hop("b", { validUntil: null })
            ])
        ).toBeNull();
        expect(await walk([hop("a")])).toBeNull();
    });

    it("stops on a cycle", async () => {
        expect(
            await walk([hop("a", { replacedBy: "b" }), hop("b", { replacedBy: "a" })])
        ).toBeNull();
    });

    it("follows 10 hops and stops at 11", async () => {
        expect(await walk(chain(10))).toBe("k");
        expect(await walk(chain(11))).toBeNull();
    });

    it("stops at a hop the caller cannot read", async () => {
        expect(
            await walk([hop("a", { replacedBy: "b" }), hop("c", { validUntil: null })])
        ).toBeNull();
        expect(
            await walk(
                [
                    hop("a", { replacedBy: "b" }),
                    hop("b", { replacedBy: "c" }),
                    hop("c", { validUntil: null })
                ].filter((item) => item.id !== "b")
            )
        ).toBeNull();
    });

    it.each([
        ["an owner change", { owner: "mallory" }],
        ["a software change", { softwareId: "other" }],
        ["a missing owner", { owner: null }]
    ])("stops at %s", async (_label, change) => {
        expect(
            await walk([hop("a", { replacedBy: "b" }), hop("b", { validUntil: null, ...change })])
        ).toBeNull();
        expect(
            await walk([
                hop("a", { replacedBy: "b" }),
                hop("b", { replacedBy: "c", ...change }),
                hop("c", { validUntil: null })
            ])
        ).toBeNull();
    });
});

describe("ordering renames", () => {
    it("leaves out a rename onto its own id", () => {
        expect(orderMoves([{ from: "a", to: "a" }])).toEqual({ ordered: [], cyclic: [] });
    });

    it("runs a rename onto an id another rename reads from after that one", () => {
        const { ordered, cyclic } = orderMoves([
            { from: "a", to: "b" },
            { from: "b", to: "c" }
        ]);
        expect(ordered).toEqual([
            { from: "b", to: "c" },
            { from: "a", to: "b" }
        ]);
        expect(cyclic).toEqual([]);
    });

    it("hands back a cycle it cannot order", () => {
        const { ordered, cyclic } = orderMoves([
            { from: "a", to: "b" },
            { from: "b", to: "a" },
            { from: "c", to: "d" }
        ]);
        expect(ordered).toEqual([{ from: "c", to: "d" }]);
        expect(cyclic).toHaveLength(2);
    });
});

describe("matching outputs across versions", () => {
    const flowRow = (id: string, steps: string[], outputStep: number) => ({
        id,
        label: id,
        owner_username: "alice",
        software_version: { software_id: "sw" },
        inputs: [],
        outputs: [{ output: { id: `${id}_output_1`, label: "report", position: 1 } }],
        parameters: [],
        flow: {
            outputs_json: [{ step: outputStep, output: "report", output_id: `${id}_output_1` }],
            steps: steps.map((label, index) => ({
                position: index + 1,
                etl_process_id: `${label}-${id}`,
                etl_process: { id: `${label}-${id}`, label, runtime_json: {} }
            }))
        }
    });

    it("keys an output by its piece's label, so an inserted step does not move it", () => {
        const before = shapeFromRow(flowRow("v1", ["Ingest", "Render report"], 2));
        const after = shapeFromRow(flowRow("v2", ["Ingest", "Check", "Render report"], 3));
        expect(before.outputs[0]?.key).toBe("Render report:report");
        expect(after.outputs[0]?.key).toBe(before.outputs[0]?.key);
    });

    it("does not match the output of another piece that took the old step's place", () => {
        const before = shapeFromRow(flowRow("v1", ["Ingest", "Render report"], 2));
        const after = shapeFromRow(flowRow("v2", ["Ingest", "Check", "Render report"], 2));
        expect(after.outputs[0]?.key).toBe("Check:report");
        expect(after.outputs[0]?.key).not.toBe(before.outputs[0]?.key);
    });
});

describe("reading a configuration row", () => {
    it("reads inputs, settings, outputs, pieces and thread bindings", () => {
        const shape = shapeFromRow({
            id: "cfg",
            label: "Flow",
            owner_username: "alice",
            valid_until: null,
            replaced_by: "next",
            software_version: { software_id: "sw" },
            parent_configuration: null,
            inputs: [
                {
                    is_optional: false,
                    input: {
                        id: "i2",
                        label: "B",
                        position: 2,
                        has_format: "tif",
                        presentations: []
                    }
                },
                {
                    is_optional: true,
                    input: {
                        id: "i1",
                        label: "A",
                        position: 1,
                        presentations: [{ presentation: { has_standard_variable: "sv:a" } }]
                    }
                }
            ],
            outputs: [{ output: { id: "cfg_output_1", label: "Result", position: 1 } }],
            parameters: [
                {
                    parameter: {
                        id: "p1",
                        label: "style",
                        position: 1,
                        has_accepted_values: '{"plain","two words"}'
                    }
                }
            ],
            flow: {
                outputs_json: [
                    { step: 2, output: "grid", output_id: "cfg_output_1" },
                    { step: 3, value: 1 }
                ],
                thread_bindings_json: { region: { input: "i2" }, start_date: { parameter: "p1" } },
                steps: [
                    {
                        position: 1,
                        etl_process: {
                            id: "piece",
                            label: "Piece",
                            runtime_json: {
                                secrets: [
                                    { name: "twdb", label: "TWDB" },
                                    { name: "ownerkey", source: "owner" }
                                ]
                            }
                        }
                    }
                ]
            }
        });
        expect(shape.inputs.map((item) => item.id)).toEqual(["i1", "i2"]);
        expect(shape.inputs[0]).toMatchObject({ optional: true, variables: ["sv:a"] });
        expect(shape.settings[0]?.accepted).toEqual(["plain", "two words"]);
        expect(shape.outputs[0]).toEqual({
            index: 0,
            id: "cfg_output_1",
            label: "Result",
            key: "2:grid"
        });
        expect(shape.outputs[1]?.id).toBeNull();
        expect(shape.pieces).toEqual([
            { id: "piece", label: "Piece", secrets: [{ name: "twdb", label: "TWDB" }] }
        ]);
        expect(shape.regionInput).toBe("i2");
        expect(shape.dateSettings).toEqual(["p1"]);
        expect(shape.softwareId).toBe("sw");
        expect(shape.replacedBy).toBe("next");
    });

    it("takes a setup's software from its parent", () => {
        const shape = shapeFromRow({
            id: "setup",
            label: "Setup",
            software_version: null,
            parent_configuration: { software_version: { software_id: "sw" } }
        });
        expect(shape.softwareId).toBe("sw");
        expect(shape.isFlow).toBe(false);
    });

    it("reads a Postgres array", () => {
        expect(readTextArray("{a,b}")).toEqual(["a", "b"]);
        expect(readTextArray(["a"])).toEqual(["a"]);
        expect(readTextArray("{}")).toEqual([]);
        expect(readTextArray(null)).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

describe("previewing and applying an update", () => {
    const THREAD = "thread-1";
    const TM = "tm-1";
    const AUTH = "Bearer user-token";
    const OLD = config("old", {
        validUntil: "2026-12-01",
        replacedBy: "new",
        inputs: [input("o_in", "Docs")],
        settings: [setting("o_set", "top_n", { type: "int" })],
        outputs: [output(0, "o_out", "Text", "1:text")],
        pieces: [{ id: "p1", label: "P1", secrets: [] }]
    });
    const NEW = config("new", {
        inputs: [input("n_in", "Docs")],
        settings: [setting("n_set", "top_n", { type: "int" })],
        outputs: [output(0, "n_out", "Text", "1:text")],
        pieces: [{ id: "p1", label: "P1", secrets: [] }]
    });

    let configs: Record<string, ConfigurationShape>;
    // The real graph store reads the whole `Bearer …` header, as saveGraph hands it over.
    const readGraph = async (_threadId: string, authorization: string) => {
        if (!authorization.startsWith("Bearer ")) throw new Error("Invalid authorization header");
        return graph;
    };
    let rowsInThread: ThreadModelRow[];
    let graph: GraphSnapshot | null;
    let applied: UpdateWrite[];
    let applyResult: { model: number; graph: number | null };
    let accessCalls: string[];
    let accessError: Error | null;
    let openRuns: {
        thread_id: string;
        model_id: string;
        status: string;
        plan_id: string;
        output_handoff?: unknown;
    }[];
    let adapterRequest: jest.Mock;
    let deps: ThreadModelUpdateDeps;

    const row = (over: Partial<ThreadModelRow> = {}): ThreadModelRow => ({
        id: TM,
        thread_id: THREAD,
        model_id: null,
        configuration_id: "old",
        data_bindings: [{ model_io_id: "o_in", dataslice_id: "ds" }],
        parameter_bindings: [{ model_parameter_id: "o_set", parameter_value: "9" }],
        ...over
    });
    const savedGraph = (): GraphSnapshot => ({
        nodes: [{ key: "a", model_id: "old", kind: "flow", reuse_policy: "if_identical" }],
        links: [],
        edits: [],
        updated_by: "alice",
        updated_at: "2026-12-09T10:00:00.000Z"
    });
    const previewHash = async () =>
        (await previewUpdate(deps, THREAD, TM, AUTH)).update?.plan_hash as string;

    beforeEach(() => {
        configs = { old: OLD, new: NEW };
        rowsInThread = [row()];
        graph = savedGraph();
        applied = [];
        applyResult = { model: 1, graph: 1 };
        accessCalls = [];
        accessError = null;
        openRuns = [];
        adapterRequest = jest.fn(async () => ({ gaps: [{ node: "a", input: "n_in" }] }));
        const store: ThreadModelUpdateStore = {
            threadModels: async (threadId) =>
                rowsInThread.filter((item) => item.thread_id === threadId),
            configuration: async (id) => configs[id] ?? null,
            apply: async (write) => {
                applied.push(write);
                return applyResult;
            }
        };
        const graphDeps = {
            store: {
                listByThread: async (threadId: string, modelId?: string) =>
                    openRuns.filter(
                        (run) =>
                            run.thread_id === threadId && (!modelId || run.model_id === modelId)
                    )
            },
            adapterRequest,
            parentRunId: (id: string) => id,
            flows: {
                flowContext: async () => ({
                    is_flow: true,
                    caller: "alice",
                    thread_bindings: {},
                    inputs: [],
                    parameters: [],
                    outputs: []
                }),
                modelContext: async () => ({ caller: "alice", outputs: [] })
            },
            graphs: { read: readGraph, write: async () => undefined }
        } as unknown as GraphDeps;
        deps = {
            store,
            graphs: { read: readGraph, write: async () => undefined },
            access: async (_thread, _auth, access) => {
                accessCalls.push(access);
                if (accessError) throw accessError;
                return { caller: "alice" };
            },
            graphDeps: () => graphDeps,
            today: () => TODAY
        };
    });

    const code = async (promise: Promise<unknown>) => {
        try {
            await promise;
        } catch (error) {
            return error instanceof UnifiedExecutionError
                ? `${error.statusCode} ${error.code}`
                : String(error);
        }
        return "no error";
    };
    const body = async (over: Record<string, unknown> = {}) => ({
        to: "new",
        plan_hash: await previewHash(),
        ...over
    });

    it("previews without writing anything", async () => {
        const result = await previewUpdate(deps, THREAD, TM, AUTH);
        expect(result.update).toMatchObject({
            from: { id: "old" },
            to: { id: "new", owner: "alice" },
            kept: expect.arrayContaining([
                { kind: "input", name: "Docs" },
                { kind: "setting", name: "top_n" }
            ])
        });
        expect(applied).toEqual([]);
        expect(accessCalls).toEqual(["read"]);
    });

    it("answers {update: null} when there is no valid successor", async () => {
        configs.old = { ...OLD, replacedBy: null };
        expect(await previewUpdate(deps, THREAD, TM, AUTH)).toEqual({ update: null });
        configs.old = OLD;
        rowsInThread.push(row({ id: "tm-2", configuration_id: "new" }));
        expect(await previewUpdate(deps, THREAD, TM, AUTH)).toEqual({ update: null });
    });

    it("answers 404 for a thread model of another thread", async () => {
        rowsInThread = [row({ thread_id: "thread-2" })];
        expect(await code(previewUpdate(deps, THREAD, TM, AUTH))).toBe(
            "404 THREAD_MODEL_NOT_FOUND"
        );
        expect(await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: "x" }, AUTH))).toBe(
            "404 THREAD_MODEL_NOT_FOUND"
        );
        expect(applied).toEqual([]);
    });

    it("refuses a caller who may only read, and writes nothing", async () => {
        const hash = await previewHash();
        accessError = new ForbiddenError("You may not change this thread");
        await expect(
            applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH)
        ).rejects.toBeInstanceOf(ForbiddenError);
        expect(applied).toEqual([]);
    });

    it("requires a bearer token", async () => {
        await expect(previewUpdate(deps, THREAD, TM, undefined)).rejects.toMatchObject({
            statusCode: 401
        });
    });

    it("refuses a target that is unreadable or of another owner or software (403)", async () => {
        const hash = await previewHash();
        configs.new = { ...NEW, owner: "mallory" };
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("403 UPDATE_TARGET_FORBIDDEN");
        delete configs.new;
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("403 UPDATE_TARGET_FORBIDDEN");
        expect(applied).toEqual([]);
    });

    it("refuses a target that is no longer the end of the chain (409)", async () => {
        const hash = await previewHash();
        configs.new = { ...NEW, validUntil: "2026-12-05", replacedBy: "newer" };
        configs.newer = config("newer");
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("409 UPDATE_TARGET_CHANGED");
        expect(applied).toEqual([]);
    });

    it.each([
        ["an open single-model run", { model_id: "old", status: "running" }],
        ["a stalled run", { model_id: "old", status: "adapter_dispatching" }],
        ["an open graph run", { model_id: "graph", status: "running" }]
    ])("refuses while there is %s (409)", async (_label, run) => {
        const hash = await previewHash();
        openRuns = [{ thread_id: THREAD, plan_id: "p", ...run }];
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("409 THREAD_RUN_ACTIVE");
        expect(applied).toEqual([]);
    });

    it("ignores a finished run", async () => {
        const hash = await previewHash();
        openRuns = [{ thread_id: THREAD, plan_id: "p", model_id: "graph", status: "completed" }];
        await expect(
            applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH)
        ).resolves.toBeDefined();
    });

    it("refuses a stale plan_hash after a binding, a setting or the graph changed (409)", async () => {
        const hash = await previewHash();
        rowsInThread = [
            row({ parameter_bindings: [{ model_parameter_id: "o_set", parameter_value: "10" }] })
        ];
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("409 PLAN_CHANGED");
        rowsInThread = [row()];
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("no error");
        applied = [];
        graph = { ...savedGraph(), updated_at: "2026-12-10T09:00:00.000Z" };
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("409 PLAN_CHANGED");
        expect(applied).toEqual([]);
    });

    it("refuses with 409 PLAN_CHANGED when the graph was saved while writing", async () => {
        const hash = await previewHash();
        applyResult = { model: 0, graph: 0 };
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("409 PLAN_CHANGED");
    });

    it("requires confirmation for items to check and for new credentials", async () => {
        configs.new = { ...NEW, inputs: [input("n_in", "Documents", { variables: ["sv"] })] };
        configs.old = { ...OLD, inputs: [input("o_in", "Docs", { variables: ["sv"] })] };
        const hash = await previewHash();
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash }, AUTH))
        ).toBe("409 CONFIRMATION_REQUIRED");
        expect(
            await code(
                applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: hash, confirmed: true }, AUTH)
            )
        ).toBe("no error");

        applied = [];
        configs.old = OLD;
        configs.new = {
            ...NEW,
            pieces: [{ id: "p2", label: "P2", secrets: [{ name: "openai" }] }]
        };
        const next = await previewHash();
        expect(
            await code(applyUpdate(deps, THREAD, TM, { to: "new", plan_hash: next }, AUTH))
        ).toBe("409 CONFIRMATION_REQUIRED");
        expect(applied).toHaveLength(0);
    });

    it("writes the move once, re-signs the graph and returns the adapter's gaps", async () => {
        const result = await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        expect(applied).toHaveLength(1);
        const write = applied[0] as UpdateWrite;
        expect(write).toMatchObject({
            threadId: THREAD,
            threadModelId: TM,
            from: "old",
            to: "new",
            caller: "alice"
        });
        expect(write.plan.io.move).toEqual([{ from: "o_in", to: "n_in" }]);
        expect(write.plan.parameters.move).toEqual([{ from: "o_set", to: "n_set", value: "9" }]);
        expect(write.graph?.snapshot.nodes[0]).toMatchObject({
            key: "a",
            model_id: "new",
            reuse_policy: "if_identical"
        });
        expect(result).toMatchObject({
            thread_model_id: TM,
            from: { id: "old" },
            to: { id: "new" },
            gaps: [{ node: "a", input: "n_in" }]
        });
        const checked = adapterRequest.mock.calls.find(([path]) => path === "/plans/graph");
        expect(checked?.[1].body.check_only).toBe(true);
    });

    it("does not reuse an old version's result: the saved node names the new configuration", async () => {
        await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        const write = applied[0] as UpdateWrite;
        expect(write.graph?.snapshot.nodes.map((node) => node.model_id)).toEqual(["new"]);
        // The adapter's reuse identity includes the flow row and the input ids, which are new.
        const sent = adapterRequest.mock.calls.find(([path]) => path === "/plans/graph")?.[1].body
            .nodes[0];
        expect(sent.flow_id).toBe("new");
    });

    it("re-signs an edit whose output changed, so it is still trusted", async () => {
        configs.old = { ...OLD, outputs: [output(0, "o_out", "Text", "1:text")] };
        graph = {
            ...savedGraph(),
            edits: [
                {
                    node: "a",
                    output: 0,
                    output_id: "o_out",
                    url: "tapis://s/f",
                    dataset_id: "d",
                    resource_id: "r"
                }
            ]
        };
        await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        const edit = (applied[0] as UpdateWrite).graph?.snapshot.edits?.[0];
        expect(edit).toMatchObject({ output_id: "n_out", recorded_by: "alice" });
        expect(edit?.recorded_sig).toMatch(/^[0-9a-f]{64}$/);
        // The signature verifies, so the recorder's name survives `trustedEdits`.
        expect(trustedEdits(THREAD, [edit as never])[0]).toMatchObject({ recorded_by: "alice" });
    });

    it("works for a thread with no graph", async () => {
        graph = null;
        applyResult = { model: 1, graph: null };
        const result = await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        expect(applied[0]?.graph).toBeNull();
        expect(result.graph).toBeNull();
        expect(result.gaps).toEqual([]);
    });

    it("still answers when the adapter's check fails after the write", async () => {
        const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
        adapterRequest.mockRejectedValue(new Error("adapter down"));
        const result = await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        expect(result.gaps).toEqual([]);
        consoleError.mockRestore();
    });

    it("rejects a malformed body", async () => {
        expect(await code(applyUpdate(deps, THREAD, TM, { to: "new" }, AUTH))).toBe(
            "400 UPDATE_REQUEST_INVALID"
        );
    });

    it("keeps the legacy model_id column in step only when it held the old configuration id", async () => {
        rowsInThread = [row({ model_id: "old" })];
        await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        expect(writeVariables(applied[0] as UpdateWrite).modelSet).toEqual({
            modelcatalog_configuration_id: "new",
            model_id: "new"
        });
        applied = [];
        rowsInThread = [row({ model_id: "legacy-uuid" })];
        await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        expect(writeVariables(applied[0] as UpdateWrite).modelSet).toEqual({
            modelcatalog_configuration_id: "new"
        });
    });

    it("writes the graph first, and makes every later write wait on it and on the old version", async () => {
        await applyUpdate(deps, THREAD, TM, await body(), AUTH);
        const write = applied[0] as UpdateWrite;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const vars = writeVariables(write) as Record<string, any>;
        const stamp = write.graph?.snapshot.updated_at as string;
        expect(stamp).not.toBe("2026-12-09T10:00:00.000Z");
        // The graph write: the graph the plan was made from, with the model on the old version.
        expect(vars.withGraph).toBe(true);
        expect(vars.threadWhere).toEqual({
            id: { _eq: THREAD },
            graph_json: { _contains: { updated_at: "2026-12-09T10:00:00.000Z" } },
            thread_models: { id: { _eq: TM }, modelcatalog_configuration_id: { _eq: "old" } }
        });
        // Every later write: the old version, and the graph this write just saved.
        const guard = {
            modelcatalog_configuration_id: { _eq: "old" },
            thread: { graph_json: { _contains: { updated_at: stamp } } }
        };
        expect(vars.modelWhere).toEqual({ id: { _eq: TM }, ...guard });
        expect(vars.ioUpdates[0].where.thread_model).toEqual(guard);
        expect(vars.planWhere.thread_model).toEqual(guard);
        expect(vars.summaryWhere.thread_model).toEqual(guard);
        expect(vars.event).toMatchObject({
            event: "UPDATE_MODEL",
            userid: "alice",
            thread_id: THREAD
        });
        expect(JSON.parse(vars.event.notes)).toMatchObject({ from: "old", to: "new" });
        expect(vars.summarySet).toMatchObject({ total_runs: 0, successful_runs: 0 });
    });
});
