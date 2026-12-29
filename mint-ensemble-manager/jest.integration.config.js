/**
 * Integration tests: they call real services and need their credentials in the environment.
 * Run with `npm run test:integration`. The unit config (jest.config.js) leaves these files out.
 */
const base = require("./jest.config");

/** @type {import('jest').Config} */
module.exports = {
    ...base,
    testRegex: [".*\\.integration\\.test\\.ts$"],
    testPathIgnorePatterns: ["/node_modules/"]
};
