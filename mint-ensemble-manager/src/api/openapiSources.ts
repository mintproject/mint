/**
 * The files swagger-jsdoc reads to build the OpenAPI spec (relative to the
 * package root, where the server runs). The request validator rejects any path
 * missing from that spec with 404 "not found", so a route whose comment fails
 * to parse silently disappears. openapiSources.test.ts builds the spec from
 * this list and fails on any parse error.
 */
export const OPENAPI_SOURCES = [
    "./src/api/api-v1/paths/*.ts",
    "./src/api/api-v1/paths/**/*.ts",
    "./src/api/api-doc.ts"
];
