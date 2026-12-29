/**
 * supertest calls `app.listen(0)` and then connects to 127.0.0.1. `listen(0)` with no host
 * binds the IPv6 wildcard, so another process that holds the same port on 127.0.0.1 answers
 * the test instead. On a laptop with many local servers that happens about once in 200
 * requests, as a 400 or a 404 from a stranger.
 *
 * Bind an ephemeral listen to 127.0.0.1, where the client connects. supertest reads the
 * address on the next line, so the bind must be synchronous, and `listen(0, "127.0.0.1")`
 * is not: it resolves the host first. Node's own server-handle factory binds at once. If it
 * is missing or fails, the listen falls back to the default.
 */
import net from "net";

type HandleFactory = (address: string, port: number, addressType: number) => object | number;
const createHandle = (net as unknown as { _createServerHandle?: HandleFactory })
    ._createServerHandle;

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    const ephemeral = args[0] === 0 && (args.length === 1 || typeof args[1] === "function");
    const handle = ephemeral && createHandle ? createHandle("127.0.0.1", 0, 4) : undefined;
    if (handle && typeof handle === "object") {
        return listen.call(this, handle, ...(args.slice(1) as []));
    }
    return listen.apply(this, args as Parameters<typeof listen>);
} as typeof listen;
