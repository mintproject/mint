# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Development Commands

### Building and Running
- `npm run build` - Build the application using webpack
- `npm start` - Build and start the server (production mode)
- `npm run start:watch` - Start with nodemon for development

### Testing
- `npm test` - Run tests using Jest
- Jest configuration includes support for GraphQL file imports and TypeScript transforms
- Set `ENSEMBLE_MANAGER_CONFIG_FILE=src/config/config.json` for test configuration
- Test files follow pattern `*.test.ts` and use babel-jest transformer
- `npm run test:integration` - Run `*.integration.test.ts` against real services; each needs credentials in the environment and fails without them

### Contract checks (what the tests enforce)
- Route tests mount routers with `validatedApp` (`src/test/validatedApp.ts`): the server's OpenAPI validator and error handler, so a test fails where production answers 404, 405 or 500. Mount new route tests the same way.
- Every request to the SVO adapter in a test is checked against `svo-adapter-service/openapi.json` (route, query parameters, JSON body). Call the adapter through `adapterRequest`, `adapterForward` or `adapterFetch` (`adapterConfig.ts`), never a bare `fetch`, or the check does not see the request. After changing an adapter route or request model, run `python scripts/export_openapi.py` in `svo-adapter-service/`.
- The server checks its OpenAPI spec before it listens (`assertValidOpenApiSpec`) and stops on a spec the validator refuses.
- `buildOpenApiSpec` gives each operation without a `default` response a generic error one, so a 4xx a route does not list reaches the client and does not become 500. List the error statuses you document anyway.
- Every adapter route is in `ALLOWED_ADAPTER_ROUTES` or in `NOT_FORWARDED_ADAPTER_ROUTES` with a reason (`adapterAllowlist.ts`).
- A bare token and a `Bearer` header are different types (`src/utils/credentials.ts`).
- `scripts/replay-fixes.sh` puts six past bugs back and reports how many the generic checks catch, and how many they make harmless. Run nothing else beside it: a jest timeout under load reads as INCONCLUSIVE.

### Code Quality
- `npm run lint` - Run ESLint over `src` and `scripts` (what CI runs; any error fails)
- `npm run format:check` - Check Prettier formatting of `src` and `scripts` (what CI runs)
- `npm run eslint:fix` - Run ESLint and fix issues
- `npm run prettier:fix` - Format code with Prettier
- Codegen output (`src/classes/graphql/graphql.ts`, `gql.ts`, `fragment-masking.ts`, `index.ts`, `types.ts`) is excluded from both; never hand-edit it

### GraphQL Code Generation
- `npm run codegen` - Generate TypeScript types from GraphQL schema and operations
- Uses `@graphql-codegen/cli` with client preset for type-safe document nodes
- Generates types in `src/classes/graphql/types.ts` from schema at `http://graphql.mint.local/v1/graphql`

## Architecture Overview

This is a **MINT Ensemble Manager** - a Node.js/Express API server for managing scientific modeling ensemble workflows. It provides REST APIs for problem statements, tasks, subtasks, and execution management.

### Core Architecture Components

**API Structure:**
- Express.js server with OpenAPI/Swagger documentation
- Layered architecture: Routes → Services → GraphQL adapters
- API versioning under `/v1` namespace
- Bull.js queues for background job processing

**Key Domain Concepts:**
- **Problem Statements**: High-level research questions and scope
- **Tasks**: Specific modeling objectives within problem statements
- **Subtasks**: Model configurations, parameters, and data inputs (formerly called "Threads")
- **Executions**: Job execution management across different backends

**Execution Backends:**
- **Tapis**: Primary execution backend for HPC job submission
- **Local**: Local Docker/Kubernetes execution
- **Queue Management**: Redis-backed Bull queues for job processing

**Data Layer:**
- GraphQL client for data persistence (Hasura backend)
- Model Catalog integration for scientific model metadata
- Data Catalog integration (CKAN) for dataset management

### Key File Structure

**Configuration:**
- `src/config/config.json` - Main configuration file with API endpoints, auth settings
- `src/config/app.ts` - Application configuration loader
- `src/config/redis.ts` - Redis queue configuration

**API Layers:**
- `src/api/api-v1/paths/` - Route handlers for each API endpoint
- `src/api/api-v1/services/` - Business logic services
- `src/classes/graphql/` - GraphQL queries and type definitions

**Core Classes:**
- `src/classes/mint/` - MINT platform integration (model catalog, data catalog)
- `src/classes/tapis/` - Tapis HPC backend integration
- `src/classes/localex/` - Local execution backend
- `src/classes/common/` - Shared execution logic

**GraphQL Integration:**
- `src/classes/graphql/queries/` - GraphQL queries organized by domain
- `codegen.ts` - GraphQL code generation configuration
- Auto-generated types in `src/classes/graphql/types.ts`

### Development Notes

**Path Aliases:**
- `@/api/*` maps to `src/api/*`
- `@/classes/*` maps to `src/classes/*`
- `@/config/*` maps to `src/config/*`
- `@/utils/*` maps to `src/utils/*`
- `@/interfaces/*` maps to `src/interfaces/*`

**Authentication:**
- JWT-based authentication with RS256 algorithm
- Keycloak integration for production environments
- Security enabled by default in v6.0.0+

**API Documentation:**
- Swagger UI available at `/{version}/ui` (e.g., `/v1/ui`)
- OpenAPI spec auto-generated from JSDoc comments in route files

**Background Processing:**
- Bull.js queues for execution management
- Bull Board dashboard at `/admin/queues`
- Redis backend for queue persistence

**Docker Support:**
- Dockerfile for containerized deployment
- `compose.yaml` at the repository root runs the whole MINT stack on a laptop. See `compose/README.md`
- Kubernetes manifests for cluster deployment