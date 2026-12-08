import { createHash, randomBytes } from "crypto";
import { gql } from "@apollo/client";
import { UnifiedExecutionError } from "@/classes/common/errors";
import { GraphQL } from "@/config/graphql";
import { getConfiguration } from "@/classes/mint/mint-functions";
import { getTokenFromAuthorizationHeader } from "@/utils/authUtils";
import { adapterForward } from "./adapterFrontService";
import type { AdapterAnswer } from "./adapterFrontService";

/**
 * Who may run workflows: membership of the Tapis Workflows group the SVO adapter
 * submits under. Every Tapis call carries the caller's own token, so Tapis decides
 * what the caller may do. The rules added here (no removing admins, serialised
 * changes, a rate limit) are guard rails for the admin page, not access controls.
 * Design: docs/design/2026-12-08-admin-access-page.md.
 */

export type RunGroupRole = "owner" | "admin" | "member" | "none";
export type RunGroupAction = "add_member" | "remove_member" | "make_run_admin";
type RunGroupStep = "update" | "remove" | "add_admin" | "add_back_member";

export interface RunGroupMember {
    username: string;
    is_admin: boolean;
    owner: boolean;
}

export interface RunGroupView {
    group: string;
    role: RunGroupRole;
    verifies_usernames: boolean;
    members?: RunGroupMember[];
}

/** One stored/logged change. */
interface ChangeEntry {
    request_id: string;
    actor?: string;
    action: RunGroupAction;
    step?: RunGroupStep;
    target: string;
    group?: string;
    status?: string | number;
    outcome: "ok" | "refused" | "failed";
    final_state?: RunGroupRole;
}

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const GROUP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GROUP_CACHE_MS = 5 * 60 * 1000;
const TAPIS_TIMEOUT_MS = 10000;
const MAX_TAPIS_RESPONSE_CHARS = 1024 * 1024;
const ADAPTER_TIMEOUT_MS = 5000;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
/** Per signed-in actor, counted once the caller is known to manage the group. */
const RATE_LIMIT_WRITES = 30;
/** Per token, counted at the start of every write (refused attempts too). */
const RATE_LIMIT_TOKEN_WRITES = 60;
/** Per token, for the page's read of the group. */
const RATE_LIMIT_TOKEN_READS = 120;
const VIEW_CACHE_MS = 30 * 1000;

const INSERT_CHANGE = gql`
    mutation InsertRunGroupChange($object: run_group_change_insert_input!) {
        insert_run_group_change(objects: [$object]) {
            affected_rows
        }
    }
`;

const STATUS_BY_CODE: Record<string, [number, string]> = {
    RUN_GROUP_INVALID_USERNAME: [400, "Enter a valid username."],
    RUN_GROUP_ACTOR_UNVERIFIED: [401, "Your account could not be verified. Sign in again."],
    RUN_GROUP_ADMIN_REQUIRED: [403, "Only run group admins can do this."],
    RUN_GROUP_ADMIN_TARGET: [409, "That person is already a run admin."],
    RUN_GROUP_OWNER_TARGET: [409, "That person owns the run group."],
    RUN_GROUP_SELF_REMOVAL: [409, "You cannot remove yourself from the run group."],
    RUN_GROUP_ALREADY_MEMBER: [409, "That person is already in the run group."],
    RUN_GROUP_NOT_A_MEMBER: [404, "That person is not in the run group."],
    RUN_GROUP_UNKNOWN_USER: [404, "No Tapis account with that username."],
    RUN_GROUP_NOT_SYSADMIN: [403, "Only CKAN sysadmins can be made run admins."],
    RUN_GROUP_PROMOTE_FAILED: [
        502,
        "Could not make them a run admin; they are still a member of the run group."
    ],
    RUN_GROUP_MEMBER_LOST: [502, "They are no longer in the run group. Add them again."],
    RUN_GROUP_RATE_LIMITED: [429, "Too many changes. Try again in a few minutes."],
    RUN_GROUP_UNAVAILABLE: [503, "Run access is not available right now. Try again later."]
};

export class RunGroupError extends UnifiedExecutionError {
    constructor(code: keyof typeof STATUS_BY_CODE | string, message?: string) {
        const [status, text] = STATUS_BY_CODE[code];
        super(status, message ?? text, code);
        this.name = "RunGroupError";
    }
}

/** The parts of a Tapis answer read here. Anything else is ignored, never logged. */
interface TapisBody {
    success?: unknown;
    result?: { username?: unknown; owner?: unknown; users?: unknown; sysadmin?: unknown };
}

interface TapisAnswer {
    status: number;
    json: TapisBody | undefined;
}

interface GroupState {
    owner: string;
    users: { username: string; is_admin: boolean }[];
}

export interface RunGroupDeps {
    fetchImpl?: typeof fetch;
    /** The group name, asked of the adapter with the caller's authorization. */
    adapterRead?: (authorization: string) => Promise<AdapterAnswer>;
    /** Store one change row, as the caller. Resolves with the affected row count. */
    record?: (token: string, row: Record<string, unknown>) => Promise<number | undefined>;
    now?: () => number;
}

/** Errors whose step already wrote its own log line and row, so the wrapper skips them. */
const loggedErrors = new WeakSet<Error>();
const logged = (error: RunGroupError): RunGroupError => {
    loggedErrors.add(error);
    return error;
};

const roleIn = (state: GroupState, username: string): RunGroupRole => {
    if (state.owner && state.owner === username) return "owner";
    const user = state.users.find((u) => u.username === username);
    if (!user) return "none";
    return user.is_admin ? "admin" : "member";
};

const isManager = (role: RunGroupRole) => role === "owner" || role === "admin";

export function createRunGroupService(deps: RunGroupDeps = {}) {
    const doFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    const adapterRead =
        deps.adapterRead ??
        ((authorization) =>
            // Its own short timeout, and no redirects: the answer is one small JSON object.
            adapterForward(
                "/run-group",
                { timeoutMs: ADAPTER_TIMEOUT_MS, noRedirect: true },
                authorization
            ));
    const now = deps.now ?? (() => Date.now());
    const record =
        deps.record ??
        (async (token: string, row: Record<string, unknown>) => {
            // The `user` role may insert only, so ask for nothing but the row count.
            const result = await GraphQL.instanceUsingAccessToken(token).mutate({
                mutation: INSERT_CHANGE,
                variables: { object: row }
            });
            if (result.errors?.length) throw new Error("run_group_change insert refused");
            return result.data?.insert_run_group_change?.affected_rows as number | undefined;
        });

    let groupCache: { name: string; at: number } | undefined;
    const locks = new Map<string, Promise<void>>();
    const writes = new Map<string, number[]>();
    const tokenWrites = new Map<string, number[]>();
    const tokenReads = new Map<string, number[]>();
    const views = new Map<string, { view: RunGroupView; at: number }>();

    /** Only a hash of the token is ever a key. */
    const tokenKey = (token: string) => createHash("sha256").update(token).digest("hex");

    /** Count one hit for `key`; true when it is over `limit`. Drops keys with no recent hit. */
    function overLimit(map: Map<string, number[]>, key: string, limit: number): boolean {
        const cutoff = now() - RATE_LIMIT_WINDOW_MS;
        for (const [other, times] of map) {
            if (other !== key && times[times.length - 1] <= cutoff) map.delete(other);
        }
        const recent = (map.get(key) ?? []).filter((t) => t > cutoff);
        const over = recent.length >= limit;
        if (!over) recent.push(now());
        if (recent.length === 0) map.delete(key);
        else map.set(key, recent);
        return over;
    }

    function pruneViews() {
        for (const [key, entry] of views) {
            if (now() - entry.at >= VIEW_CACHE_MS) views.delete(key);
        }
    }

    async function groupName(authorization: string): Promise<string> {
        if (groupCache && now() - groupCache.at < GROUP_CACHE_MS) return groupCache.name;
        let name: unknown;
        try {
            const answer = await adapterRead(authorization);
            if (answer.status === 200) name = JSON.parse(answer.body)?.group;
        } catch {
            name = undefined;
        }
        if (typeof name !== "string" || !GROUP_PATTERN.test(name)) {
            throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
        }
        groupCache = { name, at: now() };
        return name;
    }

    function tapisBase(): string {
        const base = String(getConfiguration().tapis?.basePath || "").replace(/\/+$/, "");
        if (!/^https:\/\//i.test(base)) throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
        return base;
    }

    /**
     * One outbound call. Throws RUN_GROUP_UNAVAILABLE for anything that is not an answer
     * (timeout, redirect, network, oversize). The body is parsed, never returned or logged.
     */
    async function guardedFetch(
        url: string,
        method: string,
        headers: Record<string, string>,
        body?: unknown
    ): Promise<TapisAnswer> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TAPIS_TIMEOUT_MS);
        try {
            const response = await doFetch(url, {
                method,
                redirect: "error",
                signal: controller.signal,
                headers: {
                    ...headers,
                    Accept: "application/json",
                    ...(body === undefined ? {} : { "Content-Type": "application/json" })
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) })
            });
            const declared = Number(response.headers?.get?.("content-length"));
            if (Number.isFinite(declared) && declared > MAX_TAPIS_RESPONSE_CHARS) {
                throw new Error("response too large");
            }
            const text = await readCapped(response);
            let json: TapisBody | undefined;
            try {
                const parsed = JSON.parse(text);
                json = parsed && typeof parsed === "object" ? parsed : undefined;
            } catch {
                json = undefined;
            }
            return { status: response.status, json };
        } catch (error) {
            if (error instanceof RunGroupError) throw error;
            throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
        } finally {
            clearTimeout(timer);
        }
    }

    /** The body as text, abandoning the read as soon as it passes the cap. */
    async function readCapped(response: Response): Promise<string> {
        const reader = response.body?.getReader?.();
        if (!reader) {
            const whole = await response.text();
            if (whole.length > MAX_TAPIS_RESPONSE_CHARS) throw new Error("response too large");
            return whole;
        }
        const decoder = new TextDecoder();
        let text = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            if (text.length > MAX_TAPIS_RESPONSE_CHARS) {
                await reader.cancel().catch(() => undefined);
                throw new Error("response too large");
            }
        }
        return text + decoder.decode();
    }

    /** One Tapis call as the caller (token in X-Tapis-Token, never a service token). */
    function tapis(
        method: string,
        path: string,
        token: string,
        body?: unknown
    ): Promise<TapisAnswer> {
        return guardedFetch(`${tapisBase()}${path}`, method, { "X-Tapis-Token": token }, body);
    }

    const enc = encodeURIComponent;

    /** A Tapis status that is not a success, as the code to answer with. */
    const failureCode = (status: number): string =>
        status === 401
            ? "RUN_GROUP_ACTOR_UNVERIFIED"
            : status === 403
              ? "RUN_GROUP_ADMIN_REQUIRED"
              : status === 429
                ? "RUN_GROUP_RATE_LIMITED"
                : "RUN_GROUP_UNAVAILABLE";

    async function actorOf(token: string): Promise<string> {
        tapisBase(); // a bad Tapis base URL is unavailable, not an unverified caller
        let answer: TapisAnswer;
        try {
            answer = await tapis("GET", "/v3/oauth2/userinfo", token);
        } catch {
            throw new RunGroupError("RUN_GROUP_ACTOR_UNVERIFIED");
        }
        const username = answer.json?.result?.username;
        if (answer.status !== 200 || typeof username !== "string" || !username.trim()) {
            throw new RunGroupError("RUN_GROUP_ACTOR_UNVERIFIED");
        }
        return username.trim().toLowerCase();
    }

    /** The group as the caller sees it, or "forbidden" when Tapis says the caller is not a member. */
    async function readGroup(token: string, group: string): Promise<GroupState | "forbidden"> {
        const answer = await tapis("GET", `/v3/workflows/groups/${enc(group)}`, token);
        if (answer.status === 403) return "forbidden";
        const result = answer.json?.result;
        if (answer.status !== 200 || !result || typeof result !== "object") {
            throw new RunGroupError(
                answer.status === 401 ? "RUN_GROUP_ACTOR_UNVERIFIED" : "RUN_GROUP_UNAVAILABLE"
            );
        }
        const rows: { username?: unknown; is_admin?: unknown }[] = Array.isArray(result.users)
            ? result.users
            : [];
        return {
            owner: typeof result.owner === "string" ? result.owner.toLowerCase() : "",
            users: rows
                .filter((u) => u && typeof u.username === "string")
                .map((u) => ({
                    username: (u.username as string).toLowerCase(),
                    is_admin: u.is_admin === true
                }))
        };
    }

    /** On unless the configuration explicitly turns it off. */
    const verifiesUsernames = () => getConfiguration().run_group?.verify_usernames !== false;

    function validUsername(raw: unknown): string | undefined {
        if (typeof raw !== "string") return undefined;
        const name = raw.trim().toLowerCase();
        return USERNAME_PATTERN.test(name) ? name : undefined;
    }

    /** Serialise work per username (an in-process promise chain; one EM replica). */
    async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
        const previous = locks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const tail = previous.then(() => gate);
        locks.set(key, tail);
        await previous;
        try {
            return await work();
        } finally {
            release();
            if (locks.get(key) === tail) locks.delete(key);
        }
    }

    /** One log line, and one stored row. Never the token, headers or Tapis bodies. */
    async function emit(token: string | undefined, entry: ChangeEntry): Promise<void> {
        const line = {
            event: "run_group_change",
            request_id: entry.request_id,
            actor: entry.actor,
            action: entry.action,
            step: entry.step,
            target: entry.target,
            group: entry.group,
            status: entry.status,
            outcome: entry.outcome,
            final_state: entry.final_state,
            time: new Date(now()).toISOString()
        };
        console.info(JSON.stringify(line));
        if (!token || !entry.group) return;
        try {
            const affected = await record(token, {
                request_id: entry.request_id,
                action: entry.action,
                step: entry.step ?? null,
                target: entry.target,
                group_id: entry.group,
                status: entry.status === undefined ? null : String(entry.status),
                outcome: entry.outcome,
                final_state: entry.final_state ?? null
            });
            if (affected === 0) throw new Error("no row stored");
        } catch {
            console.info(JSON.stringify({ ...line, outcome: "record_failed", time: line.time }));
        }
    }

    interface Context {
        token: string;
        group: string;
        actor: string;
        target: string;
        requestId: string;
        log: (
            fields: Partial<Pick<ChangeEntry, "step" | "status" | "outcome" | "final_state">>
        ) => Promise<void>;
    }

    /**
     * The steps every write route shares: actor from Tapis, caller must manage the group,
     * username validated, rate limit, then the work under the per-username lock.
     */
    async function write<T>(
        action: RunGroupAction,
        authorization: string | undefined,
        rawUsername: unknown,
        work: (ctx: Context) => Promise<T>
    ): Promise<T> {
        const requestId = randomBytes(16).toString("hex");
        let token: string | undefined;
        let group: string | undefined;
        let actor: string | undefined;
        let target = "<invalid>";
        const entry = (fields: Partial<ChangeEntry>): ChangeEntry => ({
            request_id: requestId,
            actor,
            action,
            target,
            group,
            outcome: "ok",
            ...fields
        });
        try {
            try {
                token = getTokenFromAuthorizationHeader(authorization as string);
            } catch {
                throw new RunGroupError("RUN_GROUP_ACTOR_UNVERIFIED");
            }
            // Before any lookup: refused attempts count too.
            if (overLimit(tokenWrites, tokenKey(token), RATE_LIMIT_TOKEN_WRITES)) {
                throw new RunGroupError("RUN_GROUP_RATE_LIMITED");
            }
            group = await groupName(authorization as string);
            actor = await actorOf(token);
            const caller = await readGroup(token, group);
            if (caller === "forbidden" || !isManager(roleIn(caller, actor))) {
                throw new RunGroupError("RUN_GROUP_ADMIN_REQUIRED");
            }
            if (overLimit(writes, actor, RATE_LIMIT_WRITES))
                throw new RunGroupError("RUN_GROUP_RATE_LIMITED");
            const username = validUsername(rawUsername);
            if (!username) throw new RunGroupError("RUN_GROUP_INVALID_USERNAME");
            target = username;
            const context: Context = {
                token,
                group,
                actor,
                target,
                requestId,
                log: (fields) => emit(token, entry(fields))
            };
            const result = await withLock(username, () => work(context));
            views.clear(); // the group changed: no cached page answer is right any more
            return result;
        } catch (error) {
            if (error instanceof RunGroupError && !loggedErrors.has(error)) {
                await emit(
                    token,
                    entry({
                        status: error.code,
                        outcome: error.statusCode >= 500 ? "failed" : "refused"
                    })
                );
            }
            throw error;
        }
    }

    /** Re-read the group (as the caller) for the state of `target`. */
    async function stateOf(ctx: Context): Promise<{ state: GroupState; role: RunGroupRole }> {
        const state = await readGroup(ctx.token, ctx.group);
        if (state === "forbidden") throw new RunGroupError("RUN_GROUP_ADMIN_REQUIRED");
        return { state, role: roleIn(state, ctx.target) };
    }

    /** Like stateOf, but a failed read is "unknown" instead of an error (used once a change has begun). */
    async function peek(ctx: Context): Promise<{ role: RunGroupRole | "unknown" }> {
        try {
            return await stateOf(ctx);
        } catch {
            return { role: "unknown" };
        }
    }

    const knownRole = (seen: { role: RunGroupRole | "unknown" }): RunGroupRole | undefined =>
        seen.role === "unknown" ? undefined : seen.role;

    /** Refuse a name Tapis has no account for, when that check is switched on. */
    async function checkAccount(ctx: Context): Promise<void> {
        if (!verifiesUsernames()) return;
        let status: number;
        try {
            status = (await tapis("GET", `/v3/oauth2/profiles/${enc(ctx.target)}`, ctx.token))
                .status;
        } catch {
            throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
        }
        // Tapis answers 400 for a name with no account (never surface its message).
        if (status === 400 || status === 404) throw new RunGroupError("RUN_GROUP_UNKNOWN_USER");
        if (status < 200 || status >= 300) throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
    }

    /**
     * Guard rail for "Make run admin": the target must be a CKAN sysadmin, read with the
     * caller's own token as a Bearer (never a service key). It is not an access control:
     * Tapis decides who may add admins, and any run admin can call it directly.
     */
    async function requireSysadmin(ctx: Context): Promise<void> {
        const base = String(getConfiguration().data_catalog_api || "").replace(/\/+$/, "");
        if (!/^https:\/\//i.test(base)) throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
        const answer = await guardedFetch(
            `${base}/api/3/action/user_show?id=${enc(ctx.target)}`,
            "GET",
            { Authorization: `Bearer ${ctx.token}` }
        );
        if (answer.status === 404 || answer.status === 400) {
            throw new RunGroupError("RUN_GROUP_NOT_SYSADMIN");
        }
        if (answer.status < 200 || answer.status >= 300) {
            throw new RunGroupError("RUN_GROUP_UNAVAILABLE");
        }
        if (answer.json?.success !== true || answer.json?.result?.sysadmin !== true) {
            throw new RunGroupError("RUN_GROUP_NOT_SYSADMIN");
        }
    }

    /** POST the user into the group. Returns the Tapis status (0 when there was no answer). */
    async function addUser(ctx: Context, isAdmin: boolean): Promise<number> {
        try {
            return (
                await tapis("POST", `/v3/workflows/groups/${enc(ctx.group)}/users`, ctx.token, {
                    username: ctx.target,
                    is_admin: isAdmin
                })
            ).status;
        } catch {
            return 0;
        }
    }

    const ok = (status: number) => status >= 200 && status < 300;

    /** Log an unexpected Tapis refusal of a single-step change, then raise its code. */
    async function failStep(ctx: Context, status: number, step?: RunGroupStep): Promise<never> {
        const code = status === 0 ? "RUN_GROUP_UNAVAILABLE" : failureCode(status);
        await ctx.log({ step, status: status || "no_answer", outcome: "failed" });
        throw logged(new RunGroupError(code));
    }

    return {
        /** The group name and the caller's role; the member list only for owners and admins. */
        async get(authorization: string | undefined): Promise<RunGroupView> {
            let token: string;
            try {
                token = getTokenFromAuthorizationHeader(authorization as string);
            } catch {
                throw new RunGroupError("RUN_GROUP_ACTOR_UNVERIFIED");
            }
            const key = tokenKey(token);
            if (overLimit(tokenReads, key, RATE_LIMIT_TOKEN_READS)) {
                throw new RunGroupError("RUN_GROUP_RATE_LIMITED");
            }
            pruneViews();
            const cached = views.get(key);
            if (cached) return cached.view;
            const group = await groupName(authorization as string);
            const actor = await actorOf(token);
            const state = await readGroup(token, group);
            const view: RunGroupView = {
                group,
                role: state === "forbidden" ? "none" : roleIn(state, actor),
                verifies_usernames: verifiesUsernames()
            };
            if (state !== "forbidden" && isManager(view.role)) {
                const members = state.users.map((u) => ({
                    username: u.username,
                    is_admin: u.is_admin || u.username === state.owner,
                    owner: u.username === state.owner
                }));
                if (state.owner && !members.some((m) => m.owner)) {
                    members.unshift({ username: state.owner, is_admin: true, owner: true });
                }
                view.members = members;
            }
            views.set(key, { view, at: now() });
            return view;
        },

        async addMember(authorization: string | undefined, username: unknown) {
            return write("add_member", authorization, username, async (ctx) => {
                const before = await stateOf(ctx);
                if (before.role !== "none") throw new RunGroupError("RUN_GROUP_ALREADY_MEMBER");
                await checkAccount(ctx);
                const status = await addUser(ctx, false);
                if (!ok(status)) await failStep(ctx, status);
                const after = await stateOf(ctx);
                await ctx.log({ status, outcome: "ok", final_state: after.role });
                if (after.role === "none") throw logged(new RunGroupError("RUN_GROUP_UNAVAILABLE"));
                return { group: ctx.group, username: ctx.target, is_admin: false };
            });
        },

        async removeMember(authorization: string | undefined, username: unknown) {
            return write("remove_member", authorization, username, async (ctx) => {
                const before = await stateOf(ctx);
                if (ctx.target === ctx.actor) throw new RunGroupError("RUN_GROUP_SELF_REMOVAL");
                if (before.role === "owner") throw new RunGroupError("RUN_GROUP_OWNER_TARGET");
                if (before.role === "admin") throw new RunGroupError("RUN_GROUP_ADMIN_TARGET");
                if (before.role === "none") throw new RunGroupError("RUN_GROUP_NOT_A_MEMBER");
                let status = 0;
                try {
                    status = (
                        await tapis(
                            "DELETE",
                            `/v3/workflows/groups/${enc(ctx.group)}/users/${enc(ctx.target)}`,
                            ctx.token
                        )
                    ).status;
                } catch {
                    status = 0;
                }
                if (!ok(status)) await failStep(ctx, status);
                const after = await stateOf(ctx);
                await ctx.log({ status, outcome: "ok", final_state: after.role });
                if (after.role !== "none") throw logged(new RunGroupError("RUN_GROUP_UNAVAILABLE"));
                return { group: ctx.group, username: ctx.target, removed: true };
            });
        },

        /**
         * Make a run admin. Never demotes. The target must be a CKAN sysadmin (a guard
         * rail, see requireSysadmin).
         */
        async makeRunAdmin(authorization: string | undefined, username: unknown) {
            return write("make_run_admin", authorization, username, async (ctx) => {
                const result = { group: ctx.group, username: ctx.target, is_admin: true };
                const before = await stateOf(ctx);
                if (before.role === "owner") throw new RunGroupError("RUN_GROUP_OWNER_TARGET");
                if (before.role === "admin") throw new RunGroupError("RUN_GROUP_ADMIN_TARGET");
                await requireSysadmin(ctx);

                if (before.role === "none") {
                    await checkAccount(ctx);
                    const status = await addUser(ctx, true);
                    if (!ok(status)) await failStep(ctx, status, "add_admin");
                    const after = await stateOf(ctx);
                    await ctx.log({
                        step: "add_admin",
                        status,
                        outcome: after.role === "admin" ? "ok" : "failed",
                        final_state: after.role
                    });
                    if (after.role !== "admin")
                        throw logged(new RunGroupError("RUN_GROUP_UNAVAILABLE"));
                    return result;
                }

                // An existing member. Tapis's update call fails in every current release, so
                // the chain is: update; else remove then add as admin; else add back as member.
                let status = 0;
                try {
                    status = (
                        await tapis(
                            "PATCH",
                            `/v3/workflows/groups/${enc(ctx.group)}/users/${enc(ctx.target)}`,
                            ctx.token,
                            { is_admin: true }
                        )
                    ).status;
                } catch {
                    status = 0;
                }
                let seen: { role: RunGroupRole | "unknown" } = await stateOf(ctx);
                await ctx.log({
                    step: "update",
                    status: status || "no_answer",
                    outcome: seen.role === "admin" ? "ok" : "failed",
                    final_state: knownRole(seen)
                });
                if (seen.role === "admin") return result;
                if (seen.role !== "member")
                    throw logged(new RunGroupError("RUN_GROUP_UNAVAILABLE"));

                status = 0;
                try {
                    status = (
                        await tapis(
                            "DELETE",
                            `/v3/workflows/groups/${enc(ctx.group)}/users/${enc(ctx.target)}`,
                            ctx.token
                        )
                    ).status;
                } catch {
                    status = 0;
                }
                // From here the member may be out of the group. A re-read that fails is not a
                // reason to stop: the add-back below is what puts them right.
                seen = await peek(ctx);
                const removed = seen.role === "none" || seen.role === "unknown";
                await ctx.log({
                    step: "remove",
                    status: status || "no_answer",
                    outcome: removed ? "ok" : "failed",
                    final_state: knownRole(seen)
                });
                if (!removed) throw logged(new RunGroupError("RUN_GROUP_UNAVAILABLE"));

                status = await addUser(ctx, true);
                seen = await peek(ctx);
                await ctx.log({
                    step: "add_admin",
                    status: status || "no_answer",
                    outcome: seen.role === "admin" ? "ok" : "failed",
                    final_state: knownRole(seen)
                });
                if (seen.role === "admin") return result;

                status = await addUser(ctx, false);
                seen = await peek(ctx);
                const back = seen.role === "member" || seen.role === "admin";
                await ctx.log({
                    step: "add_back_member",
                    status: status || "no_answer",
                    outcome: back ? "ok" : "failed",
                    final_state: knownRole(seen)
                });
                if (seen.role === "admin") return result;
                throw logged(
                    seen.role === "member"
                        ? new RunGroupError("RUN_GROUP_PROMOTE_FAILED")
                        : new RunGroupError(
                              "RUN_GROUP_MEMBER_LOST",
                              seen.role === "unknown"
                                  ? "They may no longer be in the run group. Check the list and add them again if needed."
                                  : undefined
                          )
                );
            });
        }
    };
}

export type RunGroupService = ReturnType<typeof createRunGroupService>;

export default createRunGroupService();
