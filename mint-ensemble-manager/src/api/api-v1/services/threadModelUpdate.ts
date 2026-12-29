/**
 * Moving a thread's model to the version that replaced it.
 *
 * Design: docs/design/2026-12-10-update-retired-thread-models.md (sections 2 to 4).
 *
 * A retired configuration may name its successor (`replaced_by`). This module follows
 * that chain, works out what of the thread model's state (data bindings, settings,
 * graph links and edits) still fits the new version, and writes the move in one Hasura
 * mutation with the caller's own token. It has two halves:
 *
 *  - pure functions (`resolveSuccessor`, `buildUpdatePlan`, `planHash`, `shapeFromRow`)
 *    that read and write nothing, so every matching rule is table-tested;
 *  - `previewUpdate` and `applyUpdate`, which read through a store, check the caller's
 *    rights, and write.
 */
import { createHash } from "crypto";
import { bearerHeaderFor, type BearerHeader, type RawToken } from "@/utils/credentials";
import { UnifiedExecutionError } from "@/classes/common/errors";
import { bearerToken } from "./threadAccess";
import {
    checkGraphGaps,
    GraphDeps,
    GraphEdit,
    GraphGap,
    GraphLink,
    GraphNode,
    GraphSnapshot,
    openGraphHolding,
    openRun,
    stampEdits,
    ThreadGraphStore,
    trustedEdits
} from "./graphExecution";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export type ItemKind = "input" | "setting" | "link" | "edit" | "output";

/** One line of the preview: what a thing is called and, where it matters, why it is listed. */
export interface Item {
    kind: ItemKind;
    name: string;
    to_name?: string;
    reason?: string;
}

export interface UpdatePreview {
    from: { id: string; label: string };
    to: {
        id: string;
        label: string;
        owner: string | null;
        pieces: { id: string; label: string }[];
    };
    kept: Item[];
    check: Item[];
    dropped: Item[];
    defaulted: Item[];
    needs: Item[];
    new_secrets: { name: string; label?: string }[];
    plan_hash: string;
}

export interface InputShape {
    id: string;
    label: string;
    format: string | null;
    variables: string[];
    optional: boolean;
}

export interface SettingShape {
    id: string;
    name: string;
    type: string | null;
    default: string | null;
    fixed: string | null;
    accepted: string[];
    min: string | null;
    max: string | null;
}

/** One declared output: `index` is its place in the declared list, which a graph link names. */
export interface OutputShape {
    index: number;
    /** The catalog output the entry files its result under; null for a value or a record. */
    id: string | null;
    label: string;
    /** What an output is known by across versions: its step and the piece output it takes. */
    key: string;
}

export interface PieceShape {
    id: string;
    label: string;
    secrets: { name: string; label?: string }[];
}

/** A configuration as the update reads it. */
export interface ConfigurationShape {
    id: string;
    label: string;
    owner: string | null;
    softwareId: string | null;
    validUntil: string | null;
    replacedBy: string | null;
    isFlow: boolean;
    inputs: InputShape[];
    outputs: OutputShape[];
    settings: SettingShape[];
    pieces: PieceShape[];
    /** The input the thread's region fills, and the settings its dates fill (parameter ids). */
    regionInput: string | null;
    dateSettings: string[];
}

export interface ThreadModelRow {
    id: string;
    thread_id: string;
    /** The legacy column; null on a row made since the catalog tables were merged. */
    model_id: string | null;
    configuration_id: string | null;
    data_bindings: { model_io_id: string; dataslice_id: string }[];
    parameter_bindings: { model_parameter_id: string; parameter_value: string }[];
}

// ---------------------------------------------------------------------------
// Reading a configuration
// ---------------------------------------------------------------------------

const text = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;

/** A Postgres text[] as Hasura sends it (a literal such as `{"a","b"}`) or already a list. */
export function readTextArray(value: unknown): string[] {
    if (Array.isArray(value))
        return value.filter((item): item is string => typeof item === "string");
    if (typeof value !== "string") return [];
    const inner = value.trim().replace(/^\{/, "").replace(/\}$/, "");
    if (!inner) return [];
    const out: string[] = [];
    const part = /"((?:[^"\\]|\\.)*)"|([^,]+)/g;
    let match: RegExpExecArray | null;
    while ((match = part.exec(inner))) {
        out.push(
            match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : (match[2] as string).trim()
        );
    }
    return out;
}

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] =>
    Array.isArray(value)
        ? value.filter((item): item is Row => !!item && typeof item === "object")
        : [];

/** The configuration a Hasura row describes (queries/model/get-configuration-for-update.graphql). */
export function shapeFromRow(row: Row): ConfigurationShape {
    const version = row.software_version as Row | null | undefined;
    const parent = row.parent_configuration as Row | null | undefined;
    const softwareId =
        text(version?.software_id) ??
        text((parent?.software_version as Row | null | undefined)?.software_id);
    const flow = row.flow as Row | null | undefined;

    const inputs: InputShape[] = rows(row.inputs)
        .map((link) => ({ link, input: (link.input ?? {}) as Row }))
        .filter(({ input }) => text(input.id))
        .sort((a, b) => Number(a.input.position ?? 0) - Number(b.input.position ?? 0))
        .map(({ link, input }) => ({
            id: input.id as string,
            label: text(input.label) ?? (input.id as string),
            format: text(input.has_format),
            variables: [
                ...new Set(
                    rows(input.presentations)
                        .map((item) =>
                            text((item.presentation as Row | null)?.has_standard_variable)
                        )
                        .filter((item): item is string => item !== null)
                )
            ],
            optional: link.is_optional === true
        }));

    const settings: SettingShape[] = rows(row.parameters)
        .map((link) => (link.parameter ?? {}) as Row)
        .filter((parameter) => text(parameter.id))
        .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
        .map((parameter) => ({
            id: parameter.id as string,
            name: text(parameter.label) ?? (parameter.id as string),
            type: text(parameter.has_data_type),
            default: text(parameter.has_default_value),
            fixed: text(parameter.has_fixed_value),
            accepted: readTextArray(parameter.has_accepted_values),
            min: text(parameter.has_minimum_accepted_value),
            max: text(parameter.has_maximum_accepted_value)
        }));

    const outputRows = rows(row.outputs)
        .map((link) => (link.output ?? {}) as Row)
        .filter((output) => text(output.id))
        .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
    const labelOf = new Map(outputRows.map((output) => [output.id as string, text(output.label)]));

    // A step is named by its piece's label, not its position: a new version that inserts or
    // reorders steps keeps "render report:report" matching the same piece's output. Piece ids
    // change with every revision, so they cannot be the key either.
    const stepName = new Map<string, string>();
    for (const step of rows(flow?.steps)) {
        const piece = step.etl_process as Row | null | undefined;
        const name = text(piece?.label) ?? text(step.etl_process_id);
        if (step.position !== undefined && name) stepName.set(String(step.position), name);
    }

    let outputs: OutputShape[];
    if (flow && Array.isArray(flow.outputs_json)) {
        outputs = (flow.outputs_json as unknown[]).map((entry, index) => {
            const declared = (entry && typeof entry === "object" ? entry : {}) as Row;
            const id = text(declared.output_id);
            const rest = { ...declared };
            delete rest.output_id;
            const key =
                declared.step !== undefined && declared.output !== undefined
                    ? `${stepName.get(String(declared.step)) ?? String(declared.step)}:${String(declared.output)}`
                    : stableStringify(rest);
            return { index, id, label: (id && labelOf.get(id)) || key, key };
        });
    } else {
        outputs = outputRows.map((output, index) => ({
            index,
            id: output.id as string,
            label: text(output.label) ?? (output.id as string),
            key: text(output.label) ?? (output.id as string)
        }));
    }

    const pieces: PieceShape[] = flow
        ? rows(flow.steps)
              .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
              .flatMap((step) => {
                  const piece = step.etl_process as Row | null | undefined;
                  if (!piece || !text(piece.id)) return [];
                  const declared = ((piece.runtime_json as Row | null | undefined)?.secrets ??
                      []) as unknown;
                  const secrets = rows(declared)
                      // A credential the piece's owner stores is no runner's to provide.
                      .filter((secret) => text(secret.name) && secret.source !== "owner")
                      .map((secret) => ({
                          name: secret.name as string,
                          ...(text(secret.label) ? { label: secret.label as string } : {})
                      }));
                  return [
                      {
                          id: piece.id as string,
                          label: text(piece.label) ?? (piece.id as string),
                          secrets
                      }
                  ];
              })
              .filter((piece, at, all) => all.findIndex((other) => other.id === piece.id) === at)
        : [];

    const bindings = (flow?.thread_bindings_json ?? {}) as Row;
    const bound = (role: string) => (bindings[role] ?? {}) as Row;
    return {
        id: row.id as string,
        label: text(row.label) ?? (row.id as string),
        owner: text(row.owner_username),
        softwareId,
        validUntil: text(row.valid_until),
        replacedBy: text(row.replaced_by),
        isFlow: !!flow,
        inputs,
        outputs,
        settings,
        pieces,
        regionInput: text(bound("region").input),
        dateSettings: ["start_date", "end_date"]
            .map((role) => text(bound(role).parameter))
            .filter((id): id is string => id !== null)
    };
}

// ---------------------------------------------------------------------------
// The successor chain
// ---------------------------------------------------------------------------

/** The most successors one chain is followed through. */
export const MAX_HOPS = 10;

const DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

const dayKey = (date: Date) =>
    `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/**
 * Whether `validUntil` is before today. Inclusive: offered through that day, retired from
 * the next. The same rule as the UI's `isRetiredOn` (src/lib/retired-configurations.ts):
 * a blank or unreadable value is never retired.
 */
export function isRetiredOn(validUntil: string | null | undefined, today = new Date()): boolean {
    const value = validUntil?.trim();
    if (!value) return false;
    const prefix = DATE_PREFIX.exec(value);
    if (prefix) return (prefix[1] as string) < dayKey(today);
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) return false;
    return parsed < new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
}

type Hop = Pick<ConfigurationShape, "id" | "owner" | "softwareId" | "validUntil" | "replacedBy">;

/** Whether a successor may stand in for the configuration it replaces: same owner, same software. */
export const sameLineage = (start: Hop, next: Hop) =>
    start.owner !== null &&
    next.owner === start.owner &&
    start.softwareId !== null &&
    next.softwareId === start.softwareId;

/**
 * The first configuration along `replaced_by` that is not retired, or null: the start is
 * not retired or names no successor, the chain loops or runs past `MAX_HOPS`, or a hop
 * cannot be read or is not the start's owner's, in the start's software.
 */
export async function resolveSuccessor(
    startId: string,
    read: (id: string) => Promise<Hop | null>,
    today = new Date()
): Promise<string | null> {
    const start = await read(startId);
    if (!start || !isRetiredOn(start.validUntil, today)) return null;
    const seen = new Set([start.id]);
    let current = start;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const nextId = current.replacedBy;
        if (!nextId || seen.has(nextId)) return null;
        const next = await read(nextId);
        if (!next || !sameLineage(start, next)) return null;
        seen.add(nextId);
        if (!isRetiredOn(next.validUntil, today)) return next.id;
        current = next;
    }
    return null;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

export interface UpdateInput {
    from: ConfigurationShape;
    to: ConfigurationShape;
    dataBindings: ThreadModelRow["data_bindings"];
    parameterBindings: ThreadModelRow["parameter_bindings"];
    /** The saved graph as stored (edits with their stamps), or null. */
    graph: GraphSnapshot | null;
}

/** What the writer does, beside the preview a person reads. */
export interface UpdatePlan {
    preview: Omit<UpdatePreview, "plan_hash">;
    io: { drop: string[]; move: { from: string; to: string }[] };
    parameters: {
        drop: { id: string; value: string }[];
        move: { from: string; to: string; value: string }[];
    };
    /** The rewritten graph (edits not yet re-signed), or null when the graph has no such node. */
    graph: { nodes: GraphNode[]; links: GraphLink[]; edits: GraphEdit[] } | null;
}

/** JSON with sorted keys, so the same value always gives the same text. */
export function stableStringify(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
    if (value && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, entry]) => entry !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const INTEGER = /^[+-]?\d+$/;

/** Whether the target setting would take a value the thread holds for the old one. */
export function settingAccepts(setting: SettingShape, value: string): boolean {
    if (setting.fixed !== null && value !== setting.fixed) return false;
    if (setting.accepted.length > 0 && !setting.accepted.includes(value)) return false;
    const type = (setting.type ?? "").toLowerCase();
    if (/^(int|integer|long|short)$/.test(type) && !INTEGER.test(value)) return false;
    if (/^(float|double|number|decimal|real)$/.test(type) && !NUMBER.test(value)) return false;
    if (/^(bool|boolean)$/.test(type) && !/^(true|false)$/i.test(value)) return false;
    if (NUMBER.test(value)) {
        if (
            setting.min !== null &&
            NUMBER.test(setting.min) &&
            Number(value) < Number(setting.min)
        ) {
            return false;
        }
        if (
            setting.max !== null &&
            NUMBER.test(setting.max) &&
            Number(value) > Number(setting.max)
        ) {
            return false;
        }
    }
    return true;
}

interface InputMatch {
    to?: InputShape;
    reason?: "matched_by_variable" | "type_changed" | "no_match" | "tie";
}

/**
 * Match each wanted old input to one of the target's. By exact label first; otherwise by
 * standard variable, only when exactly one input on each side has it. Two candidates for
 * one slot, on either side, is a tie and matches nothing.
 */
function matchInputs(
    from: InputShape[],
    to: InputShape[],
    wanted: Set<string>
): Map<string, InputMatch> {
    const matches = new Map<string, InputMatch>();
    const claimed = new Map<string, string[]>();
    const claim = (oldId: string, target: InputShape, reason?: InputMatch["reason"]) => {
        matches.set(oldId, { to: target, reason });
        claimed.set(target.id, [...(claimed.get(target.id) ?? []), oldId]);
    };
    const byLabel = new Set<string>();
    for (const old of from.filter((input) => wanted.has(input.id))) {
        const sameOld = from.filter((input) => input.label === old.label);
        const sameNew = to.filter((input) => input.label === old.label);
        if (sameNew.length > 0) {
            if (sameOld.length === 1 && sameNew.length === 1) {
                const [target] = sameNew as [InputShape];
                const changed =
                    old.format !== null && target.format !== null && old.format !== target.format;
                claim(old.id, target, changed ? "type_changed" : undefined);
                byLabel.add(target.id);
            } else {
                matches.set(old.id, { reason: "tie" });
            }
        }
    }
    for (const old of from.filter((input) => wanted.has(input.id) && !matches.has(input.id))) {
        const candidates = new Set<string>();
        let tie = false;
        for (const variable of old.variables) {
            const holdersOld = from.filter((input) => input.variables.includes(variable));
            const holdersNew = to.filter((input) => input.variables.includes(variable));
            if (holdersNew.length === 0) continue;
            if (holdersOld.length !== 1 || holdersNew.length !== 1) tie = true;
            else candidates.add((holdersNew[0] as InputShape).id);
        }
        if (tie || candidates.size > 1) {
            matches.set(old.id, { reason: "tie" });
            continue;
        }
        const [only] = [...candidates];
        const target = to.find((input) => input.id === only);
        // A target another input already matched by label is not free.
        if (!target || byLabel.has(target.id)) matches.set(old.id, { reason: "no_match" });
        else claim(old.id, target, "matched_by_variable");
    }
    // One target wanted by two old inputs belongs to neither.
    for (const owners of claimed.values()) {
        if (owners.length < 2) continue;
        for (const oldId of owners) matches.set(oldId, { reason: "tie" });
    }
    // A binding or link naming an input the old version does not have matches nothing.
    for (const id of wanted) {
        if (!matches.has(id)) matches.set(id, { reason: "no_match" });
    }
    return matches;
}

/** Match old outputs to the target's by their step and piece output, when each is unique. */
/**
 * Renames in an order that is safe to run one after another: a rename onto an id that
 * another rename still reads from runs after that one. A rename onto its own id needs no
 * write and is left out. What is left in a cycle comes back as `cyclic`.
 */
export function orderMoves<T extends { from: string; to: string }>(
    moves: T[]
): { ordered: T[]; cyclic: T[] } {
    const pending = moves.filter((move) => move.from !== move.to);
    const ordered: T[] = [];
    while (pending.length) {
        const sources = new Set(pending.map((move) => move.from));
        const ready = pending.filter((move) => !sources.has(move.to));
        if (!ready.length) break;
        ordered.push(...ready);
        for (const move of ready) pending.splice(pending.indexOf(move), 1);
    }
    return { ordered, cyclic: pending };
}

function matchOutputs(from: OutputShape[], to: OutputShape[]): Map<number, OutputShape> {
    const matches = new Map<number, OutputShape>();
    for (const old of from) {
        const sameOld = from.filter((output) => output.key === old.key);
        const sameNew = to.filter((output) => output.key === old.key);
        if (sameOld.length === 1 && sameNew.length === 1)
            matches.set(old.index, sameNew[0] as OutputShape);
    }
    return matches;
}

/** What would carry over, what would not, and the rewritten rows and graph. Pure. */
export function buildUpdatePlan(input: UpdateInput): UpdatePlan {
    const { from, to } = input;
    const kept: Item[] = [];
    const check: Item[] = [];
    const dropped: Item[] = [];
    const defaulted: Item[] = [];
    const needs: Item[] = [];

    const graph = input.graph;
    const node = graph?.nodes?.find((candidate) => candidate.model_id === from.id) ?? null;
    const links = node && Array.isArray(graph?.links) ? (graph as GraphSnapshot).links : [];
    const edits = node && Array.isArray(graph?.edits) ? ((graph as GraphSnapshot).edits ?? []) : [];

    // --- inputs ---
    const inputLinks = links.filter(
        (link) => link.to.node === node?.key && link.to.input !== undefined
    );
    const wanted = new Set([
        ...input.dataBindings.map((row) => row.model_io_id),
        ...inputLinks.map((link) => link.to.input as string)
    ]);
    const inputMatches = matchInputs(from.inputs, to.inputs, wanted);
    const inputLabel = (id: string) =>
        from.inputs.find((candidate) => candidate.id === id)?.label ?? id;
    const io = { drop: [] as string[], move: [] as { from: string; to: string }[] };
    const mappedInputs = new Map<string, string>();
    for (const oldId of wanted) {
        const match = inputMatches.get(oldId) as InputMatch;
        const name = inputLabel(oldId);
        if (!match.to) {
            dropped.push({ kind: "input", name, reason: match.reason ?? "no_match" });
            if (input.dataBindings.some((row) => row.model_io_id === oldId)) io.drop.push(oldId);
            continue;
        }
        mappedInputs.set(oldId, match.to.id);
        if (input.dataBindings.some((row) => row.model_io_id === oldId)) {
            io.move.push({ from: oldId, to: match.to.id });
        }
        const renamed = match.to.label !== name ? { to_name: match.to.label } : {};
        if (match.reason) check.push({ kind: "input", name, ...renamed, reason: match.reason });
        else kept.push({ kind: "input", name, ...renamed });
    }

    // --- settings ---
    const oldByName = new Map<string, SettingShape[]>();
    for (const setting of from.settings)
        oldByName.set(setting.name, [...(oldByName.get(setting.name) ?? []), setting]);
    const newByName = new Map<string, SettingShape[]>();
    for (const setting of to.settings)
        newByName.set(setting.name, [...(newByName.get(setting.name) ?? []), setting]);
    const parameters = {
        drop: [] as { id: string; value: string }[],
        move: [] as { from: string; to: string; value: string }[]
    };
    const carried = new Set<string>();
    const rowsBySetting = new Map<string, ThreadModelRow["parameter_bindings"]>();
    for (const row of input.parameterBindings) {
        rowsBySetting.set(row.model_parameter_id, [
            ...(rowsBySetting.get(row.model_parameter_id) ?? []),
            row
        ]);
    }
    for (const [oldId, settingRows] of rowsBySetting) {
        const old = from.settings.find((setting) => setting.id === oldId);
        const name = old?.name ?? oldId;
        const sameOld = old ? (oldByName.get(old.name) ?? []) : [];
        const sameNew = old ? (newByName.get(old.name) ?? []) : [];
        if (!old || sameNew.length === 0) {
            dropped.push({ kind: "setting", name, reason: "no_match" });
            for (const row of settingRows)
                parameters.drop.push({ id: oldId, value: row.parameter_value });
            continue;
        }
        if (sameOld.length > 1 || sameNew.length > 1) {
            dropped.push({ kind: "setting", name, reason: "tie" });
            for (const row of settingRows)
                parameters.drop.push({ id: oldId, value: row.parameter_value });
            continue;
        }
        const target = sameNew[0] as SettingShape;
        let keptAny = false;
        for (const row of settingRows) {
            if (settingAccepts(target, row.parameter_value)) {
                parameters.move.push({ from: oldId, to: target.id, value: row.parameter_value });
                keptAny = true;
            } else {
                parameters.drop.push({ id: oldId, value: row.parameter_value });
            }
        }
        if (keptAny) {
            kept.push({ kind: "setting", name });
            carried.add(target.id);
        } else {
            defaulted.push({ kind: "setting", name, reason: "value_rejected" });
        }
    }
    for (const setting of to.settings) {
        if (!oldByName.has(setting.name) && setting.fixed === null) {
            defaulted.push({ kind: "setting", name: setting.name, reason: "new_setting" });
        }
    }

    // --- the order the renames run in ---
    // The mutation renames rows one `where old id` at a time, so a rename onto an id that
    // another rename still reads from must wait for it. A cycle cannot be ordered: those
    // bindings are dropped and listed.
    const removeItem = (list: Item[], kind: ItemKind, name: string) => {
        const at = list.findIndex((item) => item.kind === kind && item.name === name);
        if (at >= 0) list.splice(at, 1);
    };
    const ioOrder = orderMoves(io.move);
    io.move = ioOrder.ordered;
    for (const move of ioOrder.cyclic) {
        const name = inputLabel(move.from);
        io.drop.push(move.from);
        mappedInputs.delete(move.from);
        removeItem(kept, "input", name);
        removeItem(check, "input", name);
        dropped.push({ kind: "input", name, reason: "tie" });
    }
    const parameterOrder = orderMoves(parameters.move);
    parameters.move = parameterOrder.ordered;
    for (const move of parameterOrder.cyclic) {
        const name = from.settings.find((setting) => setting.id === move.from)?.name ?? move.from;
        parameters.drop.push({ id: move.from, value: move.value });
        removeItem(kept, "setting", name);
        if (!dropped.some((item) => item.kind === "setting" && item.name === name))
            dropped.push({ kind: "setting", name, reason: "tie" });
    }

    // --- outputs, graph links and edits ---
    const outputMatches = matchOutputs(from.outputs, to.outputs);
    const outputLabel = (index: number) =>
        from.outputs.find((output) => output.index === index)?.label ?? String(index);
    let rewritten: UpdatePlan["graph"] = null;
    if (graph && node) {
        const newLinks: GraphLink[] = [];
        const keptOutputs = new Set<number>();
        for (const link of links) {
            const next: GraphLink = { from: { ...link.from }, to: { ...link.to } };
            let reason: string | null = null;
            // A link into this model names its input or setting; one out of it names its output.
            const name =
                link.to.node === node.key
                    ? `${link.from.node}[${link.from.output}] -> ${node.key}.${
                          link.to.input !== undefined
                              ? inputLabel(link.to.input)
                              : (link.to.setting as string)
                      }`
                    : `${node.key}.${outputLabel(link.from.output)} -> ${link.to.node}`;
            if (link.to.node === node.key) {
                if (link.to.input !== undefined) {
                    const mapped = mappedInputs.get(link.to.input);
                    if (mapped) next.to.input = mapped;
                    else
                        reason =
                            (inputMatches.get(link.to.input) as InputMatch).reason ?? "no_match";
                } else {
                    const setting = link.to.setting as string;
                    const same = newByName.get(setting) ?? [];
                    const old = oldByName.get(setting) ?? [];
                    if (same.length === 1 && old.length === 1) next.to.setting = setting;
                    else reason = same.length > 1 || old.length > 1 ? "tie" : "no_match";
                }
            }
            if (!reason && link.from.node === node.key) {
                const matched = outputMatches.get(link.from.output);
                if (matched) {
                    next.from.output = matched.index;
                    keptOutputs.add(link.from.output);
                } else {
                    reason = "no_match";
                }
            }
            if (reason) dropped.push({ kind: "link", name, reason });
            else {
                newLinks.push(next);
                if (link.to.node === node.key || link.from.node === node.key) {
                    kept.push({ kind: "link", name });
                }
            }
        }
        const newEdits: GraphEdit[] = [];
        for (const edit of edits) {
            if (edit.node !== node.key) {
                newEdits.push(edit);
                continue;
            }
            const matched = outputMatches.get(edit.output);
            if (matched && matched.id) {
                newEdits.push({ ...edit, output: matched.index, output_id: matched.id });
                keptOutputs.add(edit.output);
                kept.push({
                    kind: "edit",
                    name: outputLabel(edit.output),
                    ...(matched.label !== outputLabel(edit.output)
                        ? { to_name: matched.label }
                        : {})
                });
            } else {
                dropped.push({ kind: "edit", name: outputLabel(edit.output), reason: "no_match" });
            }
        }
        for (const index of keptOutputs) {
            const matched = outputMatches.get(index) as OutputShape;
            kept.push({
                kind: "output",
                name: outputLabel(index),
                ...(matched.label !== outputLabel(index) ? { to_name: matched.label } : {})
            });
        }
        rewritten = {
            nodes: graph.nodes.map((candidate) =>
                candidate.key === node.key
                    ? { ...candidate, model_id: to.id, kind: to.isFlow ? "flow" : "model" }
                    : candidate
            ),
            links: newLinks,
            edits: newEdits
        };
    }

    // --- what the target still wants ---
    const linkedNow = new Set(
        (rewritten?.links ?? [])
            .filter((link) => link.to.node === node?.key)
            .flatMap((link) => [link.to.input, link.to.setting].filter(Boolean) as string[])
    );
    const filledInputs = new Set(
        [...mappedInputs.values()].filter((id) => io.move.some((move) => move.to === id))
    );
    for (const target of to.inputs) {
        if (
            target.optional ||
            filledInputs.has(target.id) ||
            linkedNow.has(target.id) ||
            target.id === to.regionInput
        )
            continue;
        needs.push({ kind: "input", name: target.label, reason: "required" });
    }
    // A setting is only listed when it is new in this version. The catalog does not mark a
    // setting optional, and one the old version also had and the thread left empty (an output
    // folder, a lexicon to use instead of the built-in one) is not something the update leaves
    // undone.
    for (const setting of to.settings) {
        if (
            oldByName.has(setting.name) ||
            setting.default !== null ||
            setting.fixed !== null ||
            carried.has(setting.id) ||
            linkedNow.has(setting.name) ||
            to.dateSettings.includes(setting.id)
        )
            continue;
        needs.push({ kind: "setting", name: setting.name, reason: "required" });
    }

    // --- credentials the new version asks for that the old did not ---
    const had = new Set(from.pieces.flatMap((piece) => piece.secrets.map((secret) => secret.name)));
    const newSecrets = new Map<string, { name: string; label?: string }>();
    for (const piece of to.pieces) {
        for (const secret of piece.secrets)
            if (!had.has(secret.name)) newSecrets.set(secret.name, secret);
    }

    return {
        preview: {
            from: { id: from.id, label: from.label },
            to: {
                id: to.id,
                label: to.label,
                owner: to.owner,
                pieces: to.pieces.map((piece) => ({ id: piece.id, label: piece.label }))
            },
            kept,
            check,
            dropped,
            defaulted,
            needs,
            new_secrets: [...newSecrets.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
        },
        io,
        parameters,
        graph: rewritten
    };
}

/**
 * A stable hash of the plan and of the state it was made from, so a binding, setting or
 * graph changed in between gives another hash.
 */
export function planHash(plan: UpdatePlan, input: UpdateInput): string {
    const sorted = <T>(list: T[]) =>
        [...list].sort((a, b) => (stableStringify(a) < stableStringify(b) ? -1 : 1));
    return createHash("sha256")
        .update(
            stableStringify({
                plan,
                data_bindings: sorted(input.dataBindings),
                parameter_bindings: sorted(input.parameterBindings),
                graph_updated_at: input.graph?.updated_at ?? null
            })
        )
        .digest("hex");
}

// ---------------------------------------------------------------------------
// Reading and writing
// ---------------------------------------------------------------------------

/** What the update writes in its one mutation. Built by `writeVariables`. */
export interface UpdateWrite {
    threadId: string;
    threadModelId: string;
    from: string;
    to: string;
    caller: string;
    plan: UpdatePlan;
    /** The model's legacy id column, kept in step when it held the old configuration id. */
    legacyModelId: boolean;
    /** The graph to save and the `updated_at` of the one it replaces; null: leave the graph. */
    graph: { snapshot: GraphSnapshot; base: GraphSnapshot } | null;
    notes: string;
}

export interface ThreadModelUpdateStore {
    /** Every model of the thread the caller can read. */
    threadModels(threadId: string, token: string): Promise<ThreadModelRow[]>;
    /** A configuration as the caller can read it, or null. */
    configuration(id: string, token: string): Promise<ConfigurationShape | null>;
    /** Run the one mutation. */
    apply(write: UpdateWrite, token: string): Promise<{ model: number; graph: number | null }>;
}

export interface ThreadModelUpdateDeps {
    store: ThreadModelUpdateStore;
    graphs: ThreadGraphStore;
    /** The thread's access rules; resolves with who the caller is. */
    access(
        threadId: string,
        authorization: string | undefined,
        access: "read" | "write"
    ): Promise<{ caller: string }>;
    graphDeps(): GraphDeps;
    today?: () => Date;
}

const refusal = (status: number, code: string, message: string) =>
    new UnifiedExecutionError(status, message, code);

interface Prepared {
    /** The bare token, for this file's own Hasura reads and the write. */
    token: RawToken;
    /** The whole `Bearer …` header, as the graph store and the graph check take it. */
    authorization: BearerHeader;
    row: ThreadModelRow;
    siblings: ThreadModelRow[];
    from: ConfigurationShape;
    graph: GraphSnapshot | null;
    /** A cache over the configurations this request read. */
    read: (id: string) => Promise<ConfigurationShape | null>;
}

async function prepare(
    deps: ThreadModelUpdateDeps,
    threadId: string,
    threadModelId: string,
    authorization: string | undefined
): Promise<Prepared> {
    const token = bearerToken(authorization);
    const siblings = await deps.store.threadModels(threadId, token);
    const row = siblings.find(
        (candidate) => candidate.id === threadModelId && candidate.thread_id === threadId
    );
    if (!row) throw refusal(404, "THREAD_MODEL_NOT_FOUND", "This thread has no such model.");
    const cache = new Map<string, Promise<ConfigurationShape | null>>();
    const read = (id: string) => {
        if (!cache.has(id)) cache.set(id, deps.store.configuration(id, token));
        return cache.get(id) as Promise<ConfigurationShape | null>;
    };
    const from = row.configuration_id ? await read(row.configuration_id) : null;
    if (!from) throw refusal(404, "THREAD_MODEL_NOT_FOUND", "This thread has no such model.");
    return { token, authorization: bearerHeaderFor(token), row, siblings, from, graph: null, read };
}

const plansFor = (
    prepared: Prepared,
    to: ConfigurationShape,
    graph: GraphSnapshot | null
): { input: UpdateInput; plan: UpdatePlan; hash: string } => {
    const input: UpdateInput = {
        from: prepared.from,
        to,
        dataBindings: prepared.row.data_bindings,
        parameterBindings: prepared.row.parameter_bindings,
        graph
    };
    const plan = buildUpdatePlan(input);
    return { input, plan, hash: planHash(plan, input) };
};

/** The thread already holds the target (or would, by the legacy id): an update would collide. */
const alreadyHolds = (prepared: Prepared, toId: string) =>
    prepared.siblings.some((other) => other.configuration_id === toId || other.model_id === toId);

/** The preview: nothing is written. `{update: null}` when there is no readable, valid successor. */
export async function previewUpdate(
    deps: ThreadModelUpdateDeps,
    threadId: string,
    threadModelId: string,
    authorization: string | undefined
): Promise<{ update: UpdatePreview | null }> {
    const prepared = await prepare(deps, threadId, threadModelId, authorization);
    await deps.access(threadId, authorization, "read");
    const targetId = await resolveSuccessor(prepared.from.id, prepared.read, deps.today?.());
    if (!targetId || alreadyHolds(prepared, targetId)) return { update: null };
    const to = await prepared.read(targetId);
    if (!to) return { update: null };
    const graph = await deps.graphs.read(threadId, prepared.authorization);
    const { plan, hash } = plansFor(prepared, to, graph);
    return { update: { ...plan.preview, plan_hash: hash } };
}

export interface UpdateBody {
    to?: unknown;
    plan_hash?: unknown;
    confirmed?: unknown;
}

export interface UpdateResult {
    thread_model_id: string;
    from: { id: string; label: string };
    to: { id: string; label: string };
    graph: (Omit<GraphSnapshot, "edits"> & { edits: GraphEdit[] }) | null;
    gaps: GraphGap[];
}

/** The most the provenance note holds of the dropped list. */
const NOTE_LIMIT = 4000;

export async function applyUpdate(
    deps: ThreadModelUpdateDeps,
    threadId: string,
    threadModelId: string,
    body: UpdateBody,
    authorization: string | undefined
): Promise<UpdateResult> {
    if (
        typeof body?.to !== "string" ||
        !body.to ||
        typeof body.plan_hash !== "string" ||
        !body.plan_hash ||
        (body.confirmed !== undefined && typeof body.confirmed !== "boolean")
    ) {
        throw refusal(
            400,
            "UPDATE_REQUEST_INVALID",
            "The request names the version to move to (`to`) and the preview's `plan_hash`."
        );
    }
    // 1. The row, by id and thread; 2. the caller may change the thread.
    const prepared = await prepare(deps, threadId, threadModelId, authorization);
    const { caller } = await deps.access(threadId, authorization, "write");
    // 3. The target must be the end of the chain and pass the successor rules.
    const to = await prepared.read(body.to);
    if (!to || !sameLineage(prepared.from, to)) {
        throw refusal(
            403,
            "UPDATE_TARGET_FORBIDDEN",
            "That version cannot replace this model: it is unreadable, or has another owner or software."
        );
    }
    const end = await resolveSuccessor(prepared.from.id, prepared.read, deps.today?.());
    if (end !== to.id || alreadyHolds(prepared, to.id)) {
        throw refusal(
            409,
            "UPDATE_TARGET_CHANGED",
            "The version this model moves to has changed. Preview the update again."
        );
    }
    // 4. A run that is open, stalled or not, holds the thread.
    const graphDeps = deps.graphDeps();
    const open =
        (await openRun(graphDeps, threadId, [prepared.from.id], "")) ??
        (await openGraphHolding(graphDeps.store, threadId, prepared.from.id, ""));
    if (open) {
        throw refusal(
            409,
            "THREAD_RUN_ACTIVE",
            "A run of this thread is open. Wait for it, or cancel it, then update."
        );
    }
    // 5. The plan as it is now.
    const base = await deps.graphs.read(threadId, prepared.authorization);
    const { plan, hash } = plansFor(prepared, to, base);
    if (hash !== body.plan_hash) {
        throw refusal(
            409,
            "PLAN_CHANGED",
            "The thread changed since the preview. Preview the update again."
        );
    }
    // 6. Matches made only by variable or type, and new credentials, need a yes.
    if (
        (plan.preview.check.length > 0 || plan.preview.new_secrets.length > 0) &&
        body.confirmed !== true
    ) {
        throw refusal(
            409,
            "CONFIRMATION_REQUIRED",
            "Confirm the items marked for checking and the new saved credentials."
        );
    }
    // 7. One mutation.
    let graphWrite: UpdateWrite["graph"] = null;
    if (base && plan.graph) {
        const previous = Array.isArray(base.edits) ? trustedEdits(threadId, base.edits) : [];
        graphWrite = {
            base,
            snapshot: {
                nodes: plan.graph.nodes,
                links: plan.graph.links,
                edits: stampEdits(threadId, plan.graph.edits, previous, caller),
                updated_by: caller,
                updated_at: new Date().toISOString()
            }
        };
    }
    const notes = JSON.stringify({
        from: prepared.from.id,
        to: to.id,
        dropped: plan.preview.dropped
    });
    const written = await deps.store.apply(
        {
            threadId,
            threadModelId,
            from: prepared.from.id,
            to: to.id,
            caller,
            plan,
            legacyModelId: prepared.row.model_id === prepared.from.id,
            graph: graphWrite,
            notes:
                notes.length > NOTE_LIMIT
                    ? JSON.stringify({
                          from: prepared.from.id,
                          to: to.id,
                          dropped: "truncated",
                          count: plan.preview.dropped.length
                      })
                    : notes
        },
        prepared.token
    );
    if (written.model !== 1 || (graphWrite && written.graph !== 1)) {
        throw refusal(
            409,
            "PLAN_CHANGED",
            "The thread changed while the update was written. Nothing was changed. Preview the update again."
        );
    }
    // 8. The adapter's check-only plan. The move stands whatever it finds.
    const saved = graphWrite?.snapshot ?? base;
    let gaps: GraphGap[] = [];
    if (saved && saved.nodes?.length) {
        try {
            gaps = await checkGraphGaps(graphDeps, threadId, saved, prepared.authorization);
        } catch (error) {
            console.error("Graph check after a model update failed:", error);
        }
    }
    return {
        thread_model_id: threadModelId,
        from: { id: prepared.from.id, label: prepared.from.label },
        to: { id: to.id, label: to.label },
        graph: saved
            ? {
                  ...saved,
                  edits: Array.isArray(saved.edits) ? trustedEdits(threadId, saved.edits) : []
              }
            : null,
        gaps
    };
}

// ---------------------------------------------------------------------------
// The mutation's variables
// ---------------------------------------------------------------------------

/**
 * The variables of `update_thread_model_version`. The graph is written first, and only while
 * it is still the one the plan was made from and the model still holds the old version.
 * Every later write requires the model to still hold the old version and, when the graph is
 * rewritten, the graph to carry this write's own `updated_at`. So when the graph write
 * matches no row, nothing else matches either; the model row is renamed last.
 */
export function writeVariables(write: UpdateWrite): Record<string, unknown> {
    const { plan } = write;
    const stamp = (updatedAt: string | undefined, whole: GraphSnapshot) =>
        updatedAt ? { _contains: { updated_at: updatedAt } } : { _eq: whole };
    const written = write.graph
        ? { thread: { graph_json: stamp(write.graph.snapshot.updated_at, write.graph.snapshot) } }
        : {};
    const modelGuard = { modelcatalog_configuration_id: { _eq: write.from }, ...written };
    const underModel = { thread_model_id: { _eq: write.threadModelId }, thread_model: modelGuard };
    const nothing = { thread_model_id: { _is_null: true } };
    return {
        dropIo: plan.io.drop.length
            ? { ...underModel, model_io_id: { _in: plan.io.drop } }
            : nothing,
        dropParameters: plan.parameters.drop.length
            ? {
                  ...underModel,
                  _or: plan.parameters.drop.map((row) => ({
                      model_parameter_id: { _eq: row.id },
                      parameter_value: { _eq: row.value }
                  }))
              }
            : nothing,
        ioUpdates: plan.io.move.map((move) => ({
            where: { ...underModel, model_io_id: { _eq: move.from } },
            _set: { model_io_id: move.to }
        })),
        parameterUpdates: plan.parameters.move.map((move) => ({
            where: {
                ...underModel,
                model_parameter_id: { _eq: move.from },
                parameter_value: { _eq: move.value }
            },
            _set: { model_parameter_id: move.to }
        })),
        planWhere: underModel,
        summaryWhere: underModel,
        summarySet: {
            total_runs: 0,
            submitted_runs: 0,
            successful_runs: 0,
            failed_runs: 0,
            ingested_runs: 0,
            registered_runs: 0,
            published_runs: 0,
            fetched_run_outputs: 0
        },
        modelWhere: { id: { _eq: write.threadModelId }, ...modelGuard },
        modelSet: {
            modelcatalog_configuration_id: write.to,
            ...(write.legacyModelId ? { model_id: write.to } : {})
        },
        event: {
            thread_id: write.threadId,
            event: "UPDATE_MODEL",
            userid: write.caller,
            notes: write.notes
        },
        withGraph: !!write.graph,
        threadWhere: write.graph
            ? {
                  id: { _eq: write.threadId },
                  graph_json: stamp(write.graph.base.updated_at, write.graph.base),
                  thread_models: {
                      id: { _eq: write.threadModelId },
                      modelcatalog_configuration_id: { _eq: write.from }
                  }
              }
            : { id: { _is_null: true } },
        graph: write.graph?.snapshot ?? null
    };
}
