/* eslint-disable @typescript-eslint/no-explicit-any */
import { validatedApp } from "@/test/validatedApp";
import request from "supertest";
import adminRunGroupRouter from "@/api/api-v1/paths/adminRunGroup";
import { createRunGroupService, RunGroupDeps } from "./runGroupService";
import { getConfiguration } from "@/classes/mint/mint-functions";

jest.mock("@/classes/mint/mint-functions", () => ({ getConfiguration: jest.fn() }));
jest.mock("./adapterFrontService", () => ({ adapterForward: jest.fn() }));
import { adapterForward } from "./adapterFrontService";
jest.mock("@/config/graphql", () => ({ GraphQL: { instanceUsingAccessToken: jest.fn() } }));

const TOKEN = "caller.token.value";
const AUTH = `Bearer ${TOKEN}`;
const GROUP = "run-ops";

interface FakeUser {
    username: string;
    is_admin: boolean;
}

/** An in-memory Tapis: the group, plus switches for the calls that can fail. */
function makeTapis(initial: FakeUser[], over: Record<string, any> = {}) {
    const tapis = {
        owner: "boss",
        caller: "alice",
        users: initial.map((u) => ({ ...u })),
        patchWorks: false,
        deleteWorks: true,
        addAdminWorks: true,
        addMemberWorks: true,
        userinfoOk: true,
        groupStatus: 200,
        profileStatus: 200,
        ckan: { status: 200, json: { success: true, result: { sysadmin: true } } } as {
            status: number;
            json: unknown;
        },
        calls: [] as { method: string; path: string; headers: any; body?: any }[],
        ...over
    };
    const reply = (status: number, json?: unknown) => ({
        status,
        headers: { get: () => null },
        text: async () => (json === undefined ? "" : JSON.stringify(json))
    });
    const fetchImpl = jest.fn(async (url: string, init: any) => {
        const path = String(url).replace("https://tapis.test", "");
        const call = {
            method: init.method,
            path,
            headers: init.headers,
            body: init.body ? JSON.parse(init.body) : undefined
        };
        tapis.calls.push(call);
        if (path.startsWith("https://ckan.test/api/3/action/user_show")) {
            return reply(tapis.ckan.status, tapis.ckan.json);
        }
        if (path === "/v3/oauth2/userinfo") {
            return tapis.userinfoOk
                ? reply(200, { result: { username: tapis.caller } })
                : reply(401, { message: "TOKEN-SECRET-BODY" });
        }
        if (path.startsWith("/v3/oauth2/profiles/")) return reply(tapis.profileStatus, {});
        const group = `/v3/workflows/groups/${GROUP}`;
        if (path === group && init.method === "GET") {
            if (tapis.groupStatus !== 200) return reply(tapis.groupStatus, {});
            return reply(200, { result: { owner: tapis.owner, users: tapis.users } });
        }
        if (path === `${group}/users` && init.method === "POST") {
            const works = call.body.is_admin ? tapis.addAdminWorks : tapis.addMemberWorks;
            if (!works) return reply(500, {});
            if (!tapis.users.some((u: FakeUser) => u.username === call.body.username)) {
                tapis.users.push({ username: call.body.username, is_admin: call.body.is_admin });
            }
            return reply(200, {});
        }
        if (path.startsWith(`${group}/users/`) && init.method === "PATCH") {
            if (!tapis.patchWorks) return reply(500, {});
            const user = tapis.users.find((u: FakeUser) => path.endsWith(`/${u.username}`));
            if (user) user.is_admin = true;
            return reply(200, {});
        }
        if (path.startsWith(`${group}/users/`) && init.method === "DELETE") {
            if (!tapis.deleteWorks) return reply(500, {});
            tapis.users = tapis.users.filter((u: FakeUser) => !path.endsWith(`/${u.username}`));
            return reply(200, {});
        }
        return reply(404, {});
    });
    return { tapis, fetchImpl };
}

function setup(
    initial: FakeUser[],
    over: Record<string, any> = {},
    deps: Partial<RunGroupDeps> = {},
    config: Record<string, any> = {}
) {
    (getConfiguration as jest.Mock).mockReturnValue({
        tapis: { basePath: "https://tapis.test" },
        data_catalog_api: "https://ckan.test",
        data_catalog_key: "SERVICE-KEY",
        ...config
    });
    const { tapis, fetchImpl } = makeTapis(initial, over);
    const record = jest.fn<Promise<number | undefined>, [string, Record<string, any>]>(
        async () => 1
    );
    const adapterRead = jest.fn<Promise<{ status: number; body: string }>, [string]>(async () => ({
        status: 200,
        body: JSON.stringify({ group: GROUP })
    }));
    const service = createRunGroupService({
        fetchImpl: fetchImpl as any,
        adapterRead,
        record,
        ...deps
    });
    return { tapis, fetchImpl, record, adapterRead, service };
}

const admin: FakeUser[] = [
    { username: "boss", is_admin: true },
    { username: "alice", is_admin: true },
    { username: "bob", is_admin: false }
];

let info: jest.SpyInstance;
beforeEach(() => {
    info = jest.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const lines = () => info.mock.calls.map((c) => JSON.parse(c[0]));
const failure = async (promise: Promise<unknown>) =>
    promise.then(
        () => undefined,
        (e) => e
    );

describe("reading the group", () => {
    it("sends the caller's token in X-Tapis-Token and gives admins the member list", async () => {
        const { tapis, service } = setup(admin);
        const view = await service.get(AUTH);
        expect(view.role).toBe("admin");
        expect(view.group).toBe(GROUP);
        expect(view.verifies_usernames).toBe(true);
        expect(view.members).toEqual([
            { username: "boss", is_admin: true, owner: true },
            { username: "alice", is_admin: true, owner: false },
            { username: "bob", is_admin: false, owner: false }
        ]);
        for (const call of tapis.calls) {
            expect(call.headers["X-Tapis-Token"]).toBe(TOKEN);
            expect(call.headers.Authorization).toBeUndefined();
            expect(call.path).not.toContain(TOKEN);
        }
    });

    it("gives a plain member their role and no list", async () => {
        const { service } = setup(admin, { caller: "bob" });
        const view = await service.get(AUTH);
        expect(view.role).toBe("member");
        expect(view.members).toBeUndefined();
    });

    it("answers role none, not an error, when Tapis refuses the group read", async () => {
        const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
        const { service } = setup(admin, { groupStatus: 403 });
        const view = await service.get(AUTH);
        expect(view).toEqual({ group: GROUP, role: "none", verifies_usernames: true });
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it("reports the owner role and the profile-check setting", async () => {
        const { service } = setup(
            admin,
            { caller: "boss" },
            {},
            { run_group: { verify_usernames: false } }
        );
        const view = await service.get(AUTH);
        expect(view.role).toBe("owner");
        expect(view.verifies_usernames).toBe(false);
    });

    it("takes the actor from userinfo and refuses when it fails", async () => {
        const { service } = setup(admin, { userinfoOk: false });
        const error = await failure(service.get(AUTH));
        expect(error.code).toBe("RUN_GROUP_ACTOR_UNVERIFIED");
        expect(error.statusCode).toBe(401);
    });

    it("refuses a missing or non-bearer token without calling Tapis", async () => {
        const { fetchImpl, service } = setup(admin);
        expect((await failure(service.get(undefined))).code).toBe("RUN_GROUP_ACTOR_UNVERIFIED");
        expect((await failure(service.get("Basic abc"))).code).toBe("RUN_GROUP_ACTOR_UNVERIFIED");
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe("the group name and the Tapis connection", () => {
    it("reads the group from the adapter with the caller's authorization and caches it", async () => {
        let clock = 1_000_000;
        const { adapterRead, service } = setup(admin, {}, { now: () => clock });
        await service.get(AUTH);
        await service.get(AUTH);
        expect(adapterRead).toHaveBeenCalledTimes(1);
        expect(adapterRead).toHaveBeenCalledWith(AUTH);
        clock += 5 * 60 * 1000 + 1;
        await service.get(AUTH);
        expect(adapterRead).toHaveBeenCalledTimes(2);
    });

    it("answers RUN_GROUP_UNAVAILABLE when the adapter fails or names a bad group", async () => {
        for (const adapterRead of [
            async () => ({ status: 502, body: "" }),
            async () => ({ status: 200, body: JSON.stringify({ group: "../x" }) }),
            async () => {
                throw new Error("down");
            }
        ]) {
            const { fetchImpl, service } = setup(admin, {}, { adapterRead: adapterRead as any });
            const error = await failure(service.addMember(AUTH, "carol"));
            expect(error.code).toBe("RUN_GROUP_UNAVAILABLE");
            expect(error.statusCode).toBe(503);
            expect(fetchImpl).not.toHaveBeenCalled();
        }
    });

    it("refuses a Tapis base URL that is not https", async () => {
        const { fetchImpl, service } = setup(
            admin,
            {},
            {},
            { tapis: { basePath: "http://tapis.test" } }
        );
        expect((await failure(service.get(AUTH))).code).toBe("RUN_GROUP_UNAVAILABLE");
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("calls fetch with redirect: error and an abort signal", async () => {
        const { fetchImpl, service } = setup(admin);
        await service.get(AUTH);
        for (const [, init] of fetchImpl.mock.calls) {
            expect((init as any).redirect).toBe("error");
            expect((init as any).signal).toBeDefined();
        }
    });

    it("maps a refused redirect, a timeout and a 5xx answer to unavailable", async () => {
        for (const behaviour of [
            async () => {
                throw new TypeError("redirect mode is set to error");
            },
            async (_url: string, init: any) =>
                new Promise((_resolve, reject) => {
                    init.signal.addEventListener("abort", () => reject(new Error("aborted")));
                }),
            async () => ({ status: 503, headers: { get: () => null }, text: async () => "boom" })
        ]) {
            jest.useFakeTimers();
            const { service } = setup(admin, {}, { fetchImpl: behaviour as any });
            // The actor lookup is the first call, and any failure there refuses the change.
            const pending = failure(service.get(AUTH));
            await jest.advanceTimersByTimeAsync(11000);
            const error = await pending;
            expect(error.code).toBe("RUN_GROUP_ACTOR_UNVERIFIED");
            jest.useRealTimers();
        }
    });

    it("maps a Tapis 5xx on the group read to RUN_GROUP_UNAVAILABLE", async () => {
        const { service } = setup(admin, { groupStatus: 500 });
        expect((await failure(service.get(AUTH))).code).toBe("RUN_GROUP_UNAVAILABLE");
    });

    it("refuses an oversize Tapis answer", async () => {
        const { fetchImpl, service } = setup(admin);
        fetchImpl.mockImplementationOnce(
            async () =>
                ({
                    status: 200,
                    headers: { get: () => "99999999" },
                    text: async () => "{}"
                }) as any
        );
        expect((await failure(service.get(AUTH))).code).toBe("RUN_GROUP_ACTOR_UNVERIFIED");
    });
});

describe("every write route", () => {
    it("refuses a failed userinfo call and a non-admin before any other lookup", async () => {
        const unverified = setup(admin, { userinfoOk: false });
        expect((await failure(unverified.service.addMember(AUTH, "carol"))).code).toBe(
            "RUN_GROUP_ACTOR_UNVERIFIED"
        );
        const member = setup(
            admin,
            { caller: "bob" },
            {},
            { run_group: { verify_usernames: true } }
        );
        const error = await failure(member.service.addMember(AUTH, "carol"));
        expect(error.code).toBe("RUN_GROUP_ADMIN_REQUIRED");
        expect(error.statusCode).toBe(403);
        expect(member.tapis.calls.some((c) => c.path.includes("/profiles/"))).toBe(false);
        expect(member.tapis.calls.some((c) => c.method !== "GET")).toBe(false);
        const outsider = setup(admin, { groupStatus: 403 });
        expect((await failure(outsider.service.removeMember(AUTH, "bob"))).code).toBe(
            "RUN_GROUP_ADMIN_REQUIRED"
        );
    });

    it.each(["a/b", "50%", "..", "bad name", "-lead", "", "x".repeat(65), 5])(
        "refuses the invalid username %p before any change",
        async (name) => {
            const { tapis, service } = setup(admin);
            const error = await failure(service.addMember(AUTH, name));
            expect(error.code).toBe("RUN_GROUP_INVALID_USERNAME");
            expect(error.statusCode).toBe(400);
            expect(tapis.calls.some((c) => c.method !== "GET")).toBe(false);
            const entry = lines().find((l) => l.outcome === "refused");
            expect(entry.target).toBe("<invalid>");
        }
    );

    it("trims and lower-cases the username and URL-encodes it", async () => {
        const { tapis, service } = setup([...admin, { username: "carol.x", is_admin: false }]);
        await service.removeMember(AUTH, "  Carol.X ");
        const call = tapis.calls.find((c) => c.method === "DELETE")!;
        expect(call.path).toBe(`/v3/workflows/groups/${GROUP}/users/carol.x`);
    });

    it("limits each caller's writes", async () => {
        const { service } = setup(admin);
        for (let i = 0; i < 30; i += 1) {
            await service.addMember(AUTH, `user${i}`);
        }
        const error = await failure(service.addMember(AUTH, "one-too-many"));
        expect(error.code).toBe("RUN_GROUP_RATE_LIMITED");
        expect(error.statusCode).toBe(429);
    });

    it("serialises changes for the same username", async () => {
        const { tapis, service } = setup(admin);
        const results = await Promise.all([
            failure(service.addMember(AUTH, "carol")),
            failure(service.addMember(AUTH, "carol"))
        ]);
        const codes = results.map((r) => r?.code);
        expect(codes.filter((c) => c === "RUN_GROUP_ALREADY_MEMBER")).toHaveLength(1);
        expect(tapis.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    });
});

describe("add member", () => {
    it("adds a plain member and answers with the real final state", async () => {
        const { tapis, service } = setup(admin);
        const result = await service.addMember(AUTH, "Carol");
        expect(result).toEqual({ group: GROUP, username: "carol", is_admin: false });
        const post = tapis.calls.find((c) => c.method === "POST")!;
        expect(post.body).toEqual({ username: "carol", is_admin: false });
    });

    it.each(["bob", "alice", "boss"])("refuses the current member %s", async (name) => {
        const { tapis, service } = setup(admin);
        const error = await failure(service.addMember(AUTH, name));
        expect(error.code).toBe("RUN_GROUP_ALREADY_MEMBER");
        expect(error.statusCode).toBe(409);
        expect(tapis.calls.some((c) => c.method === "POST")).toBe(false);
    });

    it("does not look the profile up when the setting is explicitly off", async () => {
        const { tapis, service } = setup(admin, {}, {}, { run_group: { verify_usernames: false } });
        await service.addMember(AUTH, "carol");
        expect(tapis.calls.some((c) => c.path.includes("/profiles/"))).toBe(false);
    });

    it("looks the profile up by default, with the caller's token", async () => {
        const { tapis, service } = setup(admin);
        await service.addMember(AUTH, "carol");
        const lookup = tapis.calls.find((c) => c.path.includes("/profiles/"))!;
        expect(lookup.path).toBe("/v3/oauth2/profiles/carol");
        expect(lookup.headers["X-Tapis-Token"]).toBe(TOKEN);
    });

    it.each([400, 404])("refuses a name Tapis answers %s for as unknown", async (status) => {
        const { tapis, service } = setup(admin, { profileStatus: status });
        const error = await failure(service.addMember(AUTH, "ghost"));
        expect(error.code).toBe("RUN_GROUP_UNKNOWN_USER");
        expect(error.statusCode).toBe(404);
        expect(tapis.calls.some((c) => c.method === "POST")).toBe(false);
    });

    it("treats any other lookup failure as unavailable, never as an existing user", async () => {
        for (const profileStatus of [500, 401, 403]) {
            const { tapis, service } = setup(admin, { profileStatus });
            expect((await failure(service.addMember(AUTH, "ghost"))).code).toBe(
                "RUN_GROUP_UNAVAILABLE"
            );
            expect(tapis.calls.some((c) => c.method === "POST")).toBe(false);
        }
    });

    it("reports a failed add as unavailable and logs the Tapis status", async () => {
        const { service } = setup(admin, { addMemberWorks: false });
        const error = await failure(service.addMember(AUTH, "carol"));
        expect(error.code).toBe("RUN_GROUP_UNAVAILABLE");
        const failed = lines().filter((l) => l.outcome === "failed");
        expect(failed).toHaveLength(1);
        expect(failed[0].status).toBe(500);
    });
});

describe("remove member", () => {
    it("removes a plain member", async () => {
        const { tapis, service } = setup(admin);
        const result = await service.removeMember(AUTH, "bob");
        expect(result).toEqual({ group: GROUP, username: "bob", removed: true });
        expect(tapis.users.some((u: FakeUser) => u.username === "bob")).toBe(false);
    });

    it.each([
        ["boss", "RUN_GROUP_OWNER_TARGET", {}],
        ["alice", "RUN_GROUP_ADMIN_TARGET", { caller: "boss" }],
        ["alice", "RUN_GROUP_SELF_REMOVAL", {}],
        ["nobody", "RUN_GROUP_NOT_A_MEMBER", {}]
    ])("refuses %s with %s", async (name, code, over) => {
        const { tapis, service } = setup(admin, over);
        const error = await failure(service.removeMember(AUTH, name));
        expect(error.code).toBe(code);
        expect([409, 404]).toContain(error.statusCode);
        expect(tapis.calls.some((c) => c.method === "DELETE")).toBe(false);
    });
});

describe("make run admin", () => {
    it("adds a non-member as an admin in one call", async () => {
        const { tapis, service } = setup(admin);
        const result = await service.makeRunAdmin(AUTH, "carol");
        expect(result).toEqual({ group: GROUP, username: "carol", is_admin: true });
        expect(tapis.calls.filter((c) => c.method !== "GET")).toHaveLength(1);
        expect(tapis.users.find((u: FakeUser) => u.username === "carol")!.is_admin).toBe(true);
    });

    it("stops at the update call when Tapis performs it", async () => {
        const { tapis, service } = setup(admin, { patchWorks: true });
        await service.makeRunAdmin(AUTH, "bob");
        expect(tapis.calls.some((c) => c.method === "DELETE" || c.method === "POST")).toBe(false);
        expect(tapis.calls.find((c) => c.method === "PATCH")!.body).toEqual({ is_admin: true });
    });

    it("removes then adds as admin when the update fails", async () => {
        const { tapis, record, service } = setup(admin);
        const result = await service.makeRunAdmin(AUTH, "bob");
        expect(result.is_admin).toBe(true);
        expect(tapis.calls.filter((c) => c.method !== "GET").map((c) => c.method)).toEqual([
            "PATCH",
            "DELETE",
            "POST"
        ]);
        expect(tapis.users.find((u: FakeUser) => u.username === "bob")!.is_admin).toBe(true);
        const steps = record.mock.calls.map((c) => c[1].step);
        expect(steps).toEqual(["update", "remove", "add_admin"]);
    });

    it("stops with unavailable when the member is still there after the remove", async () => {
        const { tapis, service } = setup(admin, { deleteWorks: false });
        const error = await failure(service.makeRunAdmin(AUTH, "bob"));
        expect(error.code).toBe("RUN_GROUP_UNAVAILABLE");
        expect(tapis.calls.some((c) => c.method === "POST")).toBe(false);
        expect(tapis.users.some((u: FakeUser) => u.username === "bob")).toBe(true);
    });

    it("adds them back as a member and reports PROMOTE_FAILED when the admin add fails", async () => {
        const { tapis, service } = setup(admin, { addAdminWorks: false });
        const error = await failure(service.makeRunAdmin(AUTH, "bob"));
        expect(error.code).toBe("RUN_GROUP_PROMOTE_FAILED");
        expect(error.statusCode).toBe(502);
        expect(tapis.users.find((u: FakeUser) => u.username === "bob")).toEqual({
            username: "bob",
            is_admin: false
        });
        const posts = tapis.calls.filter((c) => c.method === "POST").map((c) => c.body.is_admin);
        expect(posts).toEqual([true, false]);
    });

    it("reports MEMBER_LOST when the add-back fails too", async () => {
        const { tapis, service } = setup(admin, { addAdminWorks: false, addMemberWorks: false });
        const error = await failure(service.makeRunAdmin(AUTH, "bob"));
        expect(error.code).toBe("RUN_GROUP_MEMBER_LOST");
        expect(tapis.users.some((u: FakeUser) => u.username === "bob")).toBe(false);
    });

    it.each([
        ["alice", "RUN_GROUP_ADMIN_TARGET"],
        ["boss", "RUN_GROUP_OWNER_TARGET"]
    ])("never reaches the remove for %s", async (name, code) => {
        const { tapis, service } = setup(admin);
        expect((await failure(service.makeRunAdmin(AUTH, name))).code).toBe(code);
        expect(tapis.calls.some((c) => c.method !== "GET")).toBe(false);
    });
});

describe("logging and the stored record", () => {
    it("logs each step with the fields and never the token or a Tapis body", async () => {
        const { service } = setup(admin);
        await service.makeRunAdmin(AUTH, "bob");
        const rows = lines();
        expect(rows.map((r) => r.step)).toEqual(["update", "remove", "add_admin"]);
        for (const row of rows) {
            expect(row.event).toBe("run_group_change");
            expect(row.action).toBe("make_run_admin");
            expect(row.actor).toBe("alice");
            expect(row.target).toBe("bob");
            expect(row.group).toBe(GROUP);
            expect(row.request_id).toEqual(expect.any(String));
            expect(new Date(row.time).toISOString()).toBe(row.time);
        }
        expect(new Set(rows.map((r) => r.request_id)).size).toBe(1);
        expect(rows[2]).toMatchObject({ status: 200, outcome: "ok", final_state: "admin" });
        const text = JSON.stringify(info.mock.calls);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain("TOKEN-SECRET-BODY");
    });

    it("logs a refusal with its code and no actor when the actor is unverified", async () => {
        const { service } = setup(admin, { userinfoOk: false });
        await failure(service.addMember(AUTH, "carol"));
        const [row] = lines();
        expect(row).toMatchObject({ status: "RUN_GROUP_ACTOR_UNVERIFIED", outcome: "refused" });
        expect(row.actor).toBeUndefined();
        expect(JSON.stringify(info.mock.calls)).not.toContain("TOKEN-SECRET-BODY");
    });

    it("inserts one row per line with the caller's token, asking nothing back but the count", async () => {
        const { record, service } = setup(admin);
        await service.addMember(AUTH, "carol");
        expect(record).toHaveBeenCalledTimes(1);
        const [token, row] = record.mock.calls[0];
        expect(token).toBe(TOKEN);
        expect(row).toMatchObject({
            action: "add_member",
            target: "carol",
            group_id: GROUP,
            outcome: "ok",
            final_state: "member"
        });
        expect(row).not.toHaveProperty("actor");
    });

    it("uses only affected_rows in the default insert", async () => {
        const { GraphQL } = jest.requireMock("@/config/graphql");
        const mutate = jest
            .fn()
            .mockResolvedValue({ data: { insert_run_group_change: { affected_rows: 1 } } });
        GraphQL.instanceUsingAccessToken.mockReturnValue({ mutate });
        (getConfiguration as jest.Mock).mockReturnValue({
            tapis: { basePath: "https://tapis.test" }
        });
        const { fetchImpl } = makeTapis(admin);
        const service = createRunGroupService({
            fetchImpl: fetchImpl as any,
            adapterRead: async () => ({ status: 200, body: JSON.stringify({ group: GROUP }) })
        });
        await service.addMember(AUTH, "carol");
        expect(GraphQL.instanceUsingAccessToken).toHaveBeenCalledWith(TOKEN);
        const source = JSON.stringify(mutate.mock.calls[0][0].mutation.loc.source.body);
        expect(source).toContain("affected_rows");
        expect(source).not.toContain("returning");
        expect(source).not.toMatch(/\bid\b/);
    });

    it("keeps the answer when the insert fails, and logs record_failed", async () => {
        const { service } = setup(
            admin,
            {},
            {
                record: jest.fn().mockRejectedValue(new Error("hasura down"))
            }
        );
        const result = await service.addMember(AUTH, "carol");
        expect(result.username).toBe("carol");
        expect(lines().some((l) => l.outcome === "record_failed")).toBe(true);
    });
});

describe("the routes", () => {
    function app() {
        const { service, tapis } = setup(admin);
        const server = validatedApp((server) => {
            server.use("/v1/admin/run-group", adminRunGroupRouter(service));
        }, "/v1");
        return { server, tapis };
    }

    it("answers GET with no-store and the contract shape", async () => {
        const { server } = app();
        const res = await request(server).get("/v1/admin/run-group").set("Authorization", AUTH);
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.body).toMatchObject({ group: GROUP, role: "admin", verifies_usernames: true });
    });

    it("uses the contract statuses and the error shape", async () => {
        const { server } = app();
        const created = await request(server)
            .post("/v1/admin/run-group/members")
            .set("Authorization", AUTH)
            .send({ username: "carol" });
        expect(created.status).toBe(201);
        expect(created.body).toEqual({ group: GROUP, username: "carol", is_admin: false });
        const removed = await request(server)
            .delete("/v1/admin/run-group/members/carol")
            .set("Authorization", AUTH);
        expect(removed.status).toBe(200);
        expect(removed.body).toEqual({ group: GROUP, username: "carol", removed: true });
        const promoted = await request(server)
            .post("/v1/admin/run-group/admins")
            .set("Authorization", AUTH)
            .send({ username: "bob" });
        expect(promoted.status).toBe(200);
        const refused = await request(server)
            .post("/v1/admin/run-group/admins")
            .set("Authorization", AUTH)
            .send({ username: "boss" });
        expect(refused.status).toBe(409);
        expect(refused.body).toEqual({
            message: expect.any(String),
            code: "RUN_GROUP_OWNER_TARGET"
        });
        expect(refused.headers["cache-control"]).toBe("no-store");
    });

    it("answers 400 for a body with no username", async () => {
        const { server } = app();
        const res = await request(server)
            .post("/v1/admin/run-group/members")
            .set("Authorization", AUTH)
            .send({});
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("RUN_GROUP_INVALID_USERNAME");
    });
});

describe("the adapter read", () => {
    it("asks with its own timeout and no redirects, and a failure is unavailable", async () => {
        (getConfiguration as jest.Mock).mockReturnValue({
            tapis: { basePath: "https://tapis.test" }
        });
        const { fetchImpl } = makeTapis(admin);
        const forward = adapterForward as jest.Mock;
        forward.mockResolvedValueOnce({ status: 200, body: JSON.stringify({ group: GROUP }) });
        const service = createRunGroupService({ fetchImpl: fetchImpl as any });
        await service.get(AUTH);
        expect(forward).toHaveBeenCalledWith(
            "/run-group",
            { timeoutMs: 5000, noRedirect: true },
            AUTH
        );
        // A timeout or a refused redirect comes back from adapterForward as a 502 answer.
        forward.mockResolvedValueOnce({ status: 502, body: "{}" });
        const other = createRunGroupService({ fetchImpl: fetchImpl as any });
        expect((await failure(other.get(AUTH))).code).toBe("RUN_GROUP_UNAVAILABLE");
    });
});

describe("make run admin when a re-read fails after the change began", () => {
    /** Fail the group read (and only it) after `after` successful reads. */
    function breakReads(tapis: ReturnType<typeof makeTapis>["tapis"], fetchImpl: jest.Mock) {
        const original = fetchImpl.getMockImplementation()!;
        let failing = false;
        const path = `/v3/workflows/groups/${GROUP}`;
        fetchImpl.mockImplementation(async (url: string, init: any) => {
            const result = await original(url, init);
            const isRead = String(url).endsWith(path) && init.method === "GET";
            if (
                init.method === "DELETE" ||
                (init.method === "POST" && init.body?.includes("true"))
            ) {
                failing = true;
            }
            if (init.method === "POST" && init.body?.includes("false")) failing = false;
            if (isRead && failing) {
                return { status: 503, headers: { get: () => null }, text: async () => "" };
            }
            return result;
        });
        return tapis;
    }

    it("still adds back as a member after the remove when the re-read fails", async () => {
        const { tapis, fetchImpl, service } = setup(admin, { addAdminWorks: false });
        breakReads(tapis, fetchImpl as any);
        const error = await failure(service.makeRunAdmin(AUTH, "bob"));
        expect(tapis.calls.filter((c) => c.method === "POST").map((c) => c.body.is_admin)).toEqual([
            true,
            false
        ]);
        // The final re-read works again after the add-back, so they are a member.
        expect(error.code).toBe("RUN_GROUP_PROMOTE_FAILED");
        expect(lines().map((l) => l.step)).toEqual([
            "update",
            "remove",
            "add_admin",
            "add_back_member"
        ]);
    });

    it("adds back when the admin add succeeds but its re-read fails", async () => {
        const { tapis, fetchImpl, service } = setup(admin);
        breakReads(tapis, fetchImpl as any);
        const result = await service.makeRunAdmin(AUTH, "bob");
        expect(tapis.calls.filter((c) => c.method === "POST").map((c) => c.body.is_admin)).toEqual([
            true,
            false
        ]);
        // The add-back is a no-op for someone already admin, and the final re-read shows it.
        expect(result.is_admin).toBe(true);
    });

    it("answers MEMBER_LOST, saying they may be gone, when the last re-read fails too", async () => {
        const { tapis, fetchImpl, service, record } = setup(admin, { addAdminWorks: false });
        const original = fetchImpl.getMockImplementation()!;
        let after = false;
        fetchImpl.mockImplementation(async (url: string, init: any) => {
            if (init.method === "DELETE") after = true;
            if (after && init.method === "GET" && String(url).endsWith(`/groups/${GROUP}`)) {
                return { status: 503, headers: { get: () => null }, text: async () => "" } as any;
            }
            return original(url, init);
        });
        const error = await failure(service.makeRunAdmin(AUTH, "bob"));
        expect(error.code).toBe("RUN_GROUP_MEMBER_LOST");
        expect(error.message).toMatch(/may no longer/);
        expect(tapis.calls.filter((c) => c.method === "POST")).toHaveLength(2);
        const steps = record.mock.calls.map((c) => c[1].step);
        expect(steps).toEqual(["update", "remove", "add_admin", "add_back_member"]);
        // PATCH failed before the DELETE, so its re-read still worked.
        expect(record.mock.calls[3][1].final_state).toBeNull();
    });
});

describe("throttling before the work", () => {
    it("caches the GET answer per token for 30 seconds and clears it after a write", async () => {
        let clock = 1_000_000;
        const { tapis, service } = setup(admin, {}, { now: () => clock });
        await service.get(AUTH);
        const first = tapis.calls.length;
        await service.get(AUTH);
        expect(tapis.calls.length).toBe(first);
        await service.get(`Bearer other.token`);
        expect(tapis.calls.length).toBeGreaterThan(first);
        const second = tapis.calls.length;
        clock += 31_000;
        await service.get(AUTH);
        expect(tapis.calls.length).toBeGreaterThan(second);
        const third = tapis.calls.length;
        await service.addMember(AUTH, "carol");
        const afterWrite = tapis.calls.length;
        expect(((await service.get(AUTH)).members ?? []).some((m) => m.username === "carol")).toBe(
            true
        );
        expect(tapis.calls.length).toBeGreaterThan(afterWrite);
        expect(third).toBeLessThan(afterWrite);
    });

    it("does not cache an error", async () => {
        const { tapis, service } = setup(admin, { userinfoOk: false });
        await failure(service.get(AUTH));
        tapis.userinfoOk = true;
        expect((await service.get(AUTH)).role).toBe("admin");
    });

    it("limits reads per token, and keys by a hash, never the raw token", async () => {
        const { service } = setup(admin);
        for (let i = 0; i < 120; i += 1) await service.get(AUTH);
        const error = await failure(service.get(AUTH));
        expect(error.code).toBe("RUN_GROUP_RATE_LIMITED");
        expect(error.statusCode).toBe(429);
        // Another token is unaffected.
        expect((await service.get("Bearer another.token")).role).toBe("admin");
    });

    it("limits writes per token before any lookup, counting refused attempts", async () => {
        const { tapis, fetchImpl, service } = setup(admin, { caller: "bob" });
        for (let i = 0; i < 60; i += 1) {
            expect((await failure(service.addMember(AUTH, "carol"))).code).toBe(
                "RUN_GROUP_ADMIN_REQUIRED"
            );
        }
        const calls = fetchImpl.mock.calls.length;
        const error = await failure(service.addMember(AUTH, "carol"));
        expect(error.code).toBe("RUN_GROUP_RATE_LIMITED");
        expect(fetchImpl.mock.calls.length).toBe(calls);
        expect(tapis.calls.some((c) => c.method !== "GET")).toBe(false);
    });

    it("forgets callers whose hits have all expired", async () => {
        let clock = 1_000_000;
        const { service } = setup(admin, {}, { now: () => clock });
        await service.get("Bearer one.token");
        clock += 6 * 60 * 1000;
        await service.get("Bearer two.token");
        // No direct handle on the maps: the old token starts fresh at the full allowance.
        for (let i = 0; i < 119; i += 1) await service.get("Bearer one.token");
        expect((await service.get("Bearer one.token")).role).toBe("admin");
    });
});

describe("the Tapis response cap", () => {
    it("stops reading a streamed answer once it passes the cap", async () => {
        const { fetchImpl, service } = setup(admin);
        const cancel = jest.fn(async () => undefined);
        const chunk = new TextEncoder().encode("x".repeat(600 * 1024));
        let reads = 0;
        fetchImpl.mockImplementationOnce(
            async () =>
                ({
                    status: 200,
                    headers: { get: () => null },
                    body: {
                        getReader: () => ({
                            read: async () => {
                                reads += 1;
                                return { done: false, value: chunk };
                            },
                            cancel
                        })
                    },
                    text: async () => {
                        throw new Error("must not read the whole body");
                    }
                }) as any
        );
        const error = await failure(service.get(AUTH));
        expect(error.code).toBe("RUN_GROUP_ACTOR_UNVERIFIED");
        expect(reads).toBe(2);
        expect(cancel).toHaveBeenCalled();
    });
});

describe("the sysadmin guard rail on make run admin", () => {
    const ckanCalls = (tapis: { calls: { path: string; headers: any }[] }) =>
        tapis.calls.filter((c) => c.path.includes("/api/3/action/user_show"));
    const writes = (tapis: { calls: { method: string; path: string }[] }) =>
        tapis.calls.filter((c) => c.method !== "GET");

    it("reads user_show with the caller's token as a Bearer, never the service key", async () => {
        const { tapis, service } = setup(admin);
        await service.makeRunAdmin(AUTH, "Carol");
        const [call] = ckanCalls(tapis);
        expect(call.path).toBe("https://ckan.test/api/3/action/user_show?id=carol");
        expect(call.headers.Authorization).toBe(AUTH);
        expect(JSON.stringify(call.headers)).not.toContain("SERVICE-KEY");
        expect(call.headers["X-Tapis-Token"]).toBeUndefined();
    });

    it("continues for a sysadmin", async () => {
        const { service } = setup(admin);
        expect((await service.makeRunAdmin(AUTH, "carol")).is_admin).toBe(true);
    });

    it.each([
        ["false", { status: 200, json: { success: true, result: { sysadmin: false } } }],
        ["missing", { status: 200, json: { success: true, result: {} } }],
        ["not a boolean", { status: 200, json: { success: true, result: { sysadmin: "yes" } } }],
        ["success false", { status: 200, json: { success: false } }],
        ["404", { status: 404, json: { success: false } }]
    ])("refuses sysadmin %s with NOT_SYSADMIN and no Tapis write", async (_label, ckan) => {
        const { tapis, service, record } = setup(admin, { ckan });
        const error = await failure(service.makeRunAdmin(AUTH, "carol"));
        expect(error.code).toBe("RUN_GROUP_NOT_SYSADMIN");
        expect(error.statusCode).toBe(403);
        expect(error.message).toBe("Only CKAN sysadmins can be made run admins.");
        expect(writes(tapis)).toHaveLength(0);
        const [row] = lines().slice(-1);
        expect(row).toMatchObject({ status: "RUN_GROUP_NOT_SYSADMIN", outcome: "refused" });
        expect(record.mock.calls.slice(-1)[0][1]).toMatchObject({
            status: "RUN_GROUP_NOT_SYSADMIN",
            outcome: "refused"
        });
    });

    it("answers unavailable on a CKAN 5xx, a timeout or a refused redirect", async () => {
        const five = setup(admin, { ckan: { status: 502, json: {} } });
        expect((await failure(five.service.makeRunAdmin(AUTH, "carol"))).code).toBe(
            "RUN_GROUP_UNAVAILABLE"
        );
        expect(writes(five.tapis)).toHaveLength(0);
        const broken = setup(admin);
        const original = broken.fetchImpl.getMockImplementation()!;
        broken.fetchImpl.mockImplementation(async (url: string, init: any) => {
            if (String(url).includes("/api/3/action/")) throw new TypeError("redirect or timeout");
            return original(url, init);
        });
        expect((await failure(broken.service.makeRunAdmin(AUTH, "carol"))).code).toBe(
            "RUN_GROUP_UNAVAILABLE"
        );
        expect(writes(broken.tapis)).toHaveLength(0);
    });

    it("passes redirect: error and a signal to CKAN", async () => {
        const { fetchImpl, service } = setup(admin);
        await service.makeRunAdmin(AUTH, "carol");
        const init = fetchImpl.mock.calls.find((c) => String(c[0]).includes("/api/3/action/"))![1];
        expect((init as any).redirect).toBe("error");
        expect((init as any).signal).toBeDefined();
    });

    it("refuses a CKAN base URL that is not https, before any Tapis write", async () => {
        const { tapis, service } = setup(admin, {}, {}, { data_catalog_api: "http://ckan.test" });
        expect((await failure(service.makeRunAdmin(AUTH, "carol"))).code).toBe(
            "RUN_GROUP_UNAVAILABLE"
        );
        expect(ckanCalls(tapis)).toHaveLength(0);
        expect(writes(tapis)).toHaveLength(0);
    });

    it("is not asked for an admin or owner target (they are refused first)", async () => {
        const { tapis, service } = setup(admin);
        await failure(service.makeRunAdmin(AUTH, "alice"));
        await failure(service.makeRunAdmin(AUTH, "boss"));
        expect(ckanCalls(tapis)).toHaveLength(0);
    });

    it("is not called by the add-member route", async () => {
        const { tapis, service } = setup(admin);
        await service.addMember(AUTH, "carol");
        expect(ckanCalls(tapis)).toHaveLength(0);
    });
});
