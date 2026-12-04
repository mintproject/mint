/**
 * The server validates its responses against the OpenAPI spec, so a route that answers a
 * success status its spec does not declare does its work and then reports 500. A route file
 * must declare, in its spec comments, every success status its code sends.
 */
import fs from "fs";
import path from "path";

const PATHS_DIR = path.resolve(__dirname, "..");

function routeFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === "__tests__" ? [] : routeFiles(full);
        return entry.name.endsWith(".ts") ? [full] : [];
    });
}

/** The doc comments of a file: where its routes' specs live, beside or apart from the code. */
function docsOf(source: string): string {
    return (source.match(/\/\*\*[\s\S]*?\*\//g) ?? []).join("\n");
}

describe("route response statuses", () => {
    const cases = routeFiles(PATHS_DIR).flatMap((file) => {
        const source = fs.readFileSync(file, "utf8");
        const docs = docsOf(source);
        const code = source.replace(/\/\*\*[\s\S]*?\*\//g, "");
        const sent = [...code.matchAll(/\.status\((2\d\d)\)/g)].map((m) => m[1]);
        return [...new Set(sent)].map((status) => ({
            where: path.relative(PATHS_DIR, file),
            status,
            declared: new RegExp(`^\\s*\\*\\s*${status}:`, "m").test(docs)
        }));
    });

    it("finds routes to check", () => {
        expect(cases.length).toBeGreaterThan(0);
    });

    it.each(cases)("$where declares the $status it sends", ({ declared }) => {
        expect(declared).toBe(true);
    });
});
