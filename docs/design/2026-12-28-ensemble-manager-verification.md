# Ensemble Manager verification

Date: 2026-12-28. Branch: `mosoriob/ensemble-manager-verification-review`, from `develop` at `e51971ba`.

## Result

The generic checks now catch 5 of 6 past production bugs. Before, they caught 2 of 6.
The work also found and fixed 2 production bugs that no test had seen.

Measure: `mint-ensemble-manager/scripts/replay-fixes.sh <ref>`. It puts each past bug
back in a scratch worktree. It also removes the test written for that one bug. Then it runs
`tsc` and `jest`.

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
7. `5881045b` Read-only smoke test after each dev deploy.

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

- 6b75a6c8 stays missed. Graph route tests do not drive 403, 404 or 502. Either add those
  tests, or add a check of each operation's statuses against its code.
- Routes with no route test still have no validator check. A coarse scan flagged about 15
  route files that may send undeclared 4xx statuses.
- `POST /regions` answers some bad bodies with 422 `REGION_INVALID` and others with a 400 that
  has no `code`.
- `through_step` does not pass through a submit by plan id. This is a product decision.
- The smoke test's token checks have not run yet. The first deploy after merge runs them.
- The CKAN token in `TACC_CKAN_Datacatalog.integration.test.ts` is still in git history. Rotate it.
