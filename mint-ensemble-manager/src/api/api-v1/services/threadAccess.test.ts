import { requireThreadAccess, bearerToken } from "./threadAccess";
import { getThread } from "@/classes/graphql/graphql_functions_v2";
import { usernameFromToken } from "@/utils/authUtils";
import { UnauthorizedError } from "@/classes/common/errors";

jest.mock("@/utils/authUtils", () => ({ usernameFromToken: jest.fn() }));
jest.mock("@/classes/graphql/graphql_functions_v2", () => ({ getThread: jest.fn() }));

const TOKEN = "caller-token";
const AUTH = `Bearer ${TOKEN}`;

// A thread under a problem statement owned by "owner", shared with "viewer" (View) and
// "editor" (Edit). The access rule itself is tested in modelingAccess.test.ts.
const sharedThread = {
    id: "thread-1",
    owner_username: "owner",
    permissions: [],
    task: {
        owner_username: "owner",
        permissions: [],
        problem_statement: {
            owner_username: "owner",
            permissions: [
                { user_id: "viewer", read: true, write: false },
                { user_id: "editor", read: true, write: true }
            ]
        }
    }
};

const callerIs = (username: string) => (usernameFromToken as jest.Mock).mockResolvedValue(username);

describe("requireThreadAccess", () => {
    beforeEach(() => {
        (getThread as jest.Mock).mockResolvedValue(sharedThread);
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it("answers 401 without a bearer token, and reads nothing", async () => {
        for (const header of [undefined, "", "Basic abc", "Bearer"]) {
            await expect(requireThreadAccess("thread-1", header, "read")).rejects.toMatchObject({
                statusCode: 401
            });
        }
        expect(getThread).not.toHaveBeenCalled();
    });

    it("answers 401 when the token does not verify, and reads nothing", async () => {
        (usernameFromToken as jest.Mock).mockRejectedValue(new UnauthorizedError("bad token"));

        await expect(requireThreadAccess("thread-1", AUTH, "read")).rejects.toMatchObject({
            statusCode: 401
        });
        expect(getThread).not.toHaveBeenCalled();
    });

    it("reads the thread with the caller's own token", async () => {
        callerIs("viewer");

        await requireThreadAccess("thread-1", AUTH, "read");

        expect(getThread).toHaveBeenCalledWith("thread-1", TOKEN);
    });

    it("answers 404 when the database does not show the thread to the caller", async () => {
        callerIs("stranger");
        (getThread as jest.Mock).mockResolvedValue(null);

        await expect(requireThreadAccess("thread-1", AUTH, "read")).rejects.toMatchObject({
            statusCode: 404
        });
    });

    it("lets a viewer read, and answers the thread, the caller and the token", async () => {
        callerIs("viewer");

        await expect(requireThreadAccess("thread-1", AUTH, "read")).resolves.toEqual({
            thread: sharedThread,
            caller: "viewer",
            token: TOKEN
        });
    });

    it("answers 403 with the given refusal when a viewer asks to write", async () => {
        callerIs("viewer");

        await expect(
            requireThreadAccess("thread-1", AUTH, "write", "You may not run models in this thread")
        ).rejects.toMatchObject({
            statusCode: 403,
            message: "You may not run models in this thread"
        });
    });

    it("lets an editor and the owner write", async () => {
        for (const username of ["editor", "owner"]) {
            callerIs(username);
            await expect(requireThreadAccess("thread-1", AUTH, "write")).resolves.toMatchObject({
                caller: username
            });
        }
    });
});

describe("bearerToken", () => {
    it("answers the token of a Bearer header", () => {
        expect(bearerToken(AUTH)).toBe(TOKEN);
    });
});
