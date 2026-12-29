/**
 * Every test checks what the Ensemble Manager sends the SVO adapter against the adapter's own
 * spec. A violation is recorded, not only thrown: a service may catch the throw and turn it
 * into an answer a test accepts, so the test also fails after it ends.
 *
 * The hook is set in beforeEach, not on import. Importing adapterConfig here would load it
 * before the test file's jest.mock calls take effect, and the test would then run against
 * the real configuration instead of its mock.
 */
import { adapterRequestProblems } from "@/test/adapterContract";

type ConfigModule = {
    setAdapterRequestCheck?: (
        check: ((method: string, path: string, body: unknown) => void) | undefined
    ) => void;
};

let violations: string[] = [];

beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const config = require("@/api/api-v1/services/adapterConfig") as ConfigModule;
    if (typeof config.setAdapterRequestCheck !== "function") return; // mocked by the test
    config.setAdapterRequestCheck((method, path, body) => {
        const problems = adapterRequestProblems(method, path, body);
        if (problems.length === 0) return;
        violations.push(...problems);
        throw new Error(`request breaks the SVO adapter's contract: ${problems.join("; ")}`);
    });
});

afterEach(() => {
    const found = violations;
    violations = [];
    if (found.length > 0) {
        throw new Error(`requests broke the SVO adapter's contract:\n${found.join("\n")}`);
    }
});
