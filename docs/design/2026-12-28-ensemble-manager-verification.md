# Ensemble Manager verification

Date: 2026-12-28. Branch: `mosoriob/ensemble-manager-verification-review`, from `develop` at `e51971ba`.

## Result

The generic checks now catch 5 of 6 past production bugs. Before, they caught 2 of 6.
The work also found and fixed 2 production bugs that no test had seen.

Measure: `mint-ensemble-manager/scripts/replay-fixes.sh <ref>`. It puts each past bug
back in a scratch worktree. It also removes the test written for that one bug. Then it runs
`tsc` and `jest`.

One exception: the ec69eacd case keeps `responseStatuses.test.ts`, although ec69eacd added
it. It is a guard over every route file, not a test of one route. Without it, nothing catches
that case, and the count is 4 of 6. Both counts keep it, so the change from 2 to 5 stands.

| Past bug | Before (`bd18f388`) | After (`5881045b`) | Check that catches it |
|---|---|---|---|
| #570 submit by plan id drops `accept_flow_settings` | missed | caught | pass-through table for `SubmitWorkflowIn` |
| #555 bare token where a `Bearer` header goes | missed | caught | `tsc`: `RawToken` is not a `BearerHeader` |
| adapter routes missing from the allowlist (2025cbb4, 3a6105f7) | missed | caught | adapter route decision table |
| graph submit sends an undeclared 202 (ec69eacd) | caught | caught | `responseStatuses.test.ts` |
| route comment is not YAML, `POST /regions` drops (05576b3c) | caught | caught | spec build fails, validated route tests |
| graph routes send undeclared 403/404/422/502 (6b75a6c8) | missed | missed | none: no test drives those statuses |

## Why the old checks missed

The services had 81-100 % line coverage. The bugs were at boundaries that the tests faked:

- Route tests did not mount the OpenAPI validator. The server validates every request and
  response, so a test passed where production answered 404, 405 or 500.
- Tests faked the SVO adapter. Nothing compared the fake with the adapter's real contract.
- No CI ran the adapter's own tests. 22 of 2370 had failed unseen.
- A bare token and a header were both `string`.

## Changes, one commit each

1. `bd18f388` A Jest setup binds test servers to 127.0.0.1. Before, 2 of 3 full runs failed at
   random: supertest connected to 127.0.0.1 while the server listened on `::`, and another
   local process on the same port answered. Also adds the replay script.
2. `e27a6c8a` Route tests run through the server's validator (`src/test/validatedApp.ts`).
   This found two production bugs:
   - `DELETE /piece-secrets/...?revoke=true` never revoked. The validator converts the query
     to a boolean, and the route compared it with `"true"`.
   - `POST .../executions/{id}/outputs` sent undeclared 401/403/404, and
     `DELETE /executionQueue` sent an undeclared 406. Production answered 500 for each.
3. `6b2102b6` The adapter writes `svo-adapter-service/openapi.json`, and an adapter test keeps
   it current. Ensemble Manager tests check each adapter request body against it, the
   allowlist against it, and each submit field against it.
4. `d59285b1` Branded `BearerHeader` and `RawToken` types.
5. `60dff2f8` CI workflow for the adapter tests, and repair of the 22 drifted tests.
6. `3f13bd75` `npm run test:integration`. The old script ran 0 tests and reported success.
   The CKAN token is gone from the test source.
7. `5881045b` Read-only smoke test after each dev deploy. `dd099789` keeps its Tapis token
   out of stdout and argv.
8. Fixes from an adversarial review (`interrogate`, two reviewers, each finding rerun):
   - The server checks its spec before it listens and stops on a refused spec. Before, the
     validator read the spec on the first request, and every route answered 500.
   - `logsService` and `runHistoryService` call the adapter through `adapterFetch`, so the
     contract check sees their requests too.
   - The contract check refuses a missing required query parameter and an undeclared one.
   - The graph entry points refuse a token without `Bearer ` with 401. Before, any string
     became a `BearerHeader`.
   - `smoke.sh` empties the body before each request.
   - `fastapi` and `pydantic` are pinned, because the snapshot is their exact render.

## Decisions

- I kept `responseStatuses.test.ts`, although the proposal said to delete it. The validator
  checks only routes that have a test, and the guard reads every route file. A wider guard
  (4xx, `default:` as cover) was too coarse to trust, so I did not keep that version.
- Tests that stated behaviour production never had now state what production does: a 400
  from the validator, a 405 for an unlisted method, a numeric `limit`.
- 4 adapter demo tests are strict xfails. They predate `UNKNOWN_PARAMETERS`. A rewrite needs
  someone who knows the DFC demo.
- The body check runs only in tests, through one hook in `adapterConfig.ts`. Production sets
  no hook.

## Open

- Resolved the same day: 6b75a6c8 is now harmless in the replay. Each operation without a
  `default` response gets one, so an unlisted 4xx no longer becomes 500 on any route. Trail:
  `2026-12-28-undeclared-error-statuses.decisions.tsv`.
- Routes with no route test still have no check of their declared bodies. A declared status
  with a wrongly shaped body still becomes 500 there.
- The `default` response also covers an unlisted 2xx, and its schema is loose. Tighten it if
  the team wants the old strictness for success statuses.
- `POST /regions` answers some bad bodies with 422 `REGION_INVALID` and others with a 400 that
  has no `code`.
- `through_step` does not pass through a submit by plan id. This is a product decision.
- The smoke test's token checks have not run yet. The first deploy after merge runs them.
- The CKAN token in `TACC_CKAN_Datacatalog.integration.test.ts` is still in git history. Rotate it.
