# Sharing problem statements, and closing the modeling access holes

## Status

Implementing (2026-12-07). Approved by the user on 2026-12-07 ("approved go ahead") at
revision 3: revision 2 took in the security, architecture, skeptic and spec reviews; revision 3
records the user's answers to the open questions.

Gate G1 passed on 2026-12-07 (see Decisions, "During implementation"). Implementation complete
and tested locally on 2026-12-07, with the security and QA review findings fixed or recorded
(Decisions, "After the security and QA reviews"). On 2026-12-07 the user said "deploy":
PR #519 carries the change (without this document), and gate G2 moved to after the deploy
(Decisions, "Deploy"). PR #519 merged as `5c471e57` and deployed to dev on 2026-12-08 (UTC):
migration `1771300000051` applied, metadata consistent, logged-out reads of modeling tables refused.

Checked against `origin/develop` at `a641d489`, and against the dev GraphQL endpoint
(`mintdevgraphql`) with one read-only query sent without a token. Paths are relative to the
monorepo root. Items marked **[unverified]** were not confirmed in code or data.

This document describes security holes that are open on dev, and probably on any deployment
running this metadata. It stays on the local branch and is pushed with the fix, not before.

## Objective

1. Let the owner of a problem statement share it from the UI with a named user, or with every
   signed-in user, as **View** or **Edit**. A share covers the problem statement and every task
   and thread under it, including ones added later, and removing the share removes all of it.
2. Close the holes that make sharing meaningless today: anyone can read the modeling data without
   logging in, and any signed-in user can give themselves access to, or ownership of, anyone's
   problem statement, task or thread.

## User need

- **Owner:** a scientist who set up a problem statement, its tasks, threads and runs, and wants a
  colleague to look at the results or help set up runs. Today there is no way to do that in the
  UI.
- **Colleague:** opens the shared problem statement from their own list, sees everything under it,
  and, with Edit, can change settings and start runs with their own login.
- **Everyone else:** must not be able to read the problem statement, its tasks, its threads or
  their run records, with or without a login, and must not be able to grant themselves access.

## Current code/system summary

### How access works now

- `problem_statement`, `task` and `thread` each have a permission table
  (`problem_statement_permission`, `task_permission`, `thread_permission`) with
  `user_id`, `read`, `write` (threads also `execute`). `user_id = '*'` means every signed-in user.
- The **owner** is whoever is named by a `CREATE` row in the item's provenance table
  (`problem_statement_provenance`, `task_provenance`, `thread_provenance`). There is no owner
  column.
- A signed-in user sees an item when they are its owner or hold a `read` grant (their own or `*`).
  Each level is checked on its own: a grant on a problem statement does not show its tasks or
  threads. Child tables (`thread_data`, `thread_model`, `thread_model_*`, `thread_adapter_plan`)
  repeat the thread rule inline (`graphql_engine/metadata/tables.yaml`).
- **UI** (`ui-react`): creating a problem statement inserts the row, then a `CREATE` provenance
  row, then a first task and thread (`ProblemStatementsList.tsx:260`,
  `lib/modeling/provisionTask.ts`). No permission rows are written, so the item is private to its
  creator. There is no share screen. `getUserPermission` in `src/graphql/generated/modeling.ts`
  (hand-written) works out owner/write/read from `events` and `permissions`. It has about 18
  callers: `MintProblemStatement.tsx` (213, 518, 623, 721), `ProblemStatementsList.tsx:526`,
  `MintThread.tsx:1290`, and the thread step pages (`MintConfigure`, `MintDatasets`,
  `MintModels`, `MintSummary`, `MintVariables`, `ThreadExpansion{Configure,Datasets,Models}`,
  `wizard/{DatasetsStep,FramingStep,ModelsStep}`). Each passes only the thread's own grants.
- **Ensemble manager** (`mint-ensemble-manager`):
  - `POST /problemStatements` creates with the **caller's token** (role `user`) as one nested
    insert with `events` and `permissions` (`graphql_adapter.ts:395`). The route ignores the
    request's `permissions` and always writes `userid "*"` read + write (`sharedPermissions`,
    `problemStatementsService.ts:27`; `permissionToGQL`, `graphql_adapter.ts:386`, drops
    `execute`). It names `"system"` in the `CREATE` event unless the caller passes `createdBy`
    (`problemStatementsService.ts:81`, `tasksService.ts:75`, `subTasksService.ts:217`).
    `createTaskWithThread` (`tasksService.ts:125`) hard-codes `"system"` and calls `addTask`
    without a token, so it writes with the service identity.
  - The legacy `POST /threads` (`threadsService.ts:81`) signs in with configured service
    credentials, writes `*` read + write + execute grants at all three levels (lines 100, 123,
    143), and names the user's **email** in the `CREATE` event (`getCreateEvent`,
    `graphql_adapter.ts:1004`).
  - **Run check in code.** Before running a flow, `executionsFlowService.ts:60` (`mayWrite`)
    allows only the thread's creator (by `CREATE` event) or a write grant on the thread itself;
    otherwise 403 "You may not run models in this thread" (line 87). The service then writes run
    records with its own identity, so the database never re-checks.
  - **Unified run API.** `scenarioService.ts` keeps one "standing" problem statement per app
    (`{app_label} runs`) with `*` read + write (`standingPermissions`, line 441); every user's run
    is a thread under it. "Your runs" are the threads whose `CREATE` event names you
    (`createdBy`/`ownedBy`, lines 304-312, 454, 696).
  - Background reads use the admin secret when one is configured (`src/config/graphql.ts`).
- **SVO adapter:** does not query these tables (no match in `svo-adapter-service/app`).

### The holes

Verified on `origin/develop` metadata. Item 1 was also confirmed live on dev.

1. **Logged-out reads.** The auth webhook gives a request with no token the `anonymous` role
   (`compose.yaml`). `anonymous` may select every row of `problem_statement`, `task`, `thread`,
   `thread_model`, `thread_model_io`, `thread_model_parameter`, `thread_model_execution`,
   `thread_model_execution_summary`, `thread_adapter_plan` (including `plan_json` and
   `parameter_values`), `execution`, `execution_data_binding`, `execution_parameter_binding`,
   `execution_result`, `dataslice` and `dataslice_resource`. On dev, a query with no token
   returned the count and names of all 8 problem statements, 39 threads and 99 executions.
2. **Self-grant.** All three permission tables let role `user` insert any row (`check: {}`).
   Anyone who knows an id, for example from a shared URL, can grant themselves read and write.
3. **Grant re-parenting.** Their update permissions let the owner of one item change a grant's
   `problem_statement_id`/`task_id`/`thread_id` and `user_id` with no check on the new row, which
   moves a grant onto someone else's item.
4. **Ownership forging.** All three provenance tables let role `user` insert any row
   (`check: {}`, `userid` is a free column). A `CREATE` row naming yourself makes you an owner,
   in Hasura and in the ensemble manager's run check. The same hole lets anyone write history in
   someone else's name.
5. **Row moving between threads.** `thread_data`, `thread_model`, `thread_model_execution`,
   `thread_model_execution_summary`, `thread_model_io` and `thread_model_parameter` let a user who
   may write one thread change the row's `thread_id`/`thread_model_id` with no check on the new
   row, which moves rows into another person's thread.
6. **Grant listing.** All three permission tables let role `user` select every row
   (`filter: {}`).
7. **Unauthenticated recommendations.** `semantic-search-service` serves
   `GET /problem-statements/{id}/recommendations` with no auth and reads the problem statement,
   its tasks' goals and variables, and its threads' model configurations from Postgres
   (`main.py:982`). The UI calls only the draft endpoint
   (`lib/modeling/problemStatementRecommendations.ts:60`).

8. **Signed-in reads of run records.** Role `user` may select every row of `execution`,
   `execution_*`, `dataslice` and `dataslice_resource` (`filter: {}`), so anyone signed in who has
   the ids can read another person's run inputs, parameters and results.

Out of scope here, by the user's choice: role `user` can insert, update and delete any row of
`execution`, `execution_*`, `dataset`, `resource`, `variable` and `model_io`.

## Proposed design

### 1. An owner column instead of `CREATE` events

Add `owner_username TEXT` to `problem_statement`, `task` and `thread`, as in the catalog
ownership fix (#429, `1771300000040_modelcatalog_software_ownership`).

- On insert, role `user` gets it from the session: `set: {owner_username: X-Hasura-User-Id}`. It
  is never an insertable or updatable column.
- On a **problem statement** it means the owner: the only person who can share it, change access,
  or delete it.
- On a **task or thread** it records who created it. It gives no access of its own (see 2). It is
  used for "your runs" in the unified run API and lets a creator delete their own task or thread
  while they still have Edit.
- Provenance becomes history only. Nothing reads a `CREATE` row to decide access, in Hasura or in
  the ensemble manager.
- **Backfill** (migration): a row gets an owner only when it has exactly one `CREATE` provenance
  row and that row does not name `system`. `timestamp` is a free column, so it is never used as a
  tie-break. The unified run API's standing statements (id `ps-` followed by 16 hex digits,
  `scenarioService.ts:133`; ids made anywhere else have no hyphen) never get an owner. Every other
  row is left without an owner. The runbook's proposal query lists every assignment the migration
  would make and every row it leaves out, so an admin reviews all of them (see Rollout, gate G2).
- **Existing everyone-can-edit grants** (migration, user decision): every `'*'` grant with
  `write = true`, at all three levels, becomes `write = false`. The standing statements keep
  theirs; their tasks and threads keep write access through them. Everyone signed in can still
  read the affected items; only their owner, and people the owner shares with, can change them.

### 2. One access rule, inherited downward

`ME` is `X-Hasura-User-Id`. `GRANT(flag)` is "a permission row whose `user_id` is `ME` or `'*'`,
with `flag = true`", written as an `_or` of two `_eq` (`test_session_variable_filters.py`).
Owner comparisons carry `_is_null: false`, because Hasura lets a check pass when a comparison is
NULL (found in the catalog fix).

| Rule | Passes when |
|---|---|
| `PS_READ` | the problem statement's `owner_username = ME`, or it has `GRANT(read)` |
| `PS_WRITE` | the problem statement's `owner_username = ME`, or it has `GRANT(write)` |
| `TASK_READ` | its problem statement passes `PS_READ`, or the task has a legacy `GRANT(read)` |
| `TASK_WRITE` | its problem statement passes `PS_WRITE`, or the task has a legacy `GRANT(write)` |
| `THREAD_READ` | its task passes `TASK_READ`, or the thread has a legacy `GRANT(read)` |
| `THREAD_WRITE` | its task passes `TASK_WRITE`, or the thread has a legacy `GRANT(write)` |

A task's or thread's own creator gets nothing from that fact alone, so removing a colleague's
share removes their access to everything, including tasks and threads they created.
`task.problem_statement_id` and `thread.task_id` are `NOT NULL`, so every thread reaches a
problem statement. Legacy task and thread grants keep working (API-created rows carry `*` at
every level); nothing new creates them, and their removal is a follow-up.

| Table | select | insert check | update filter and check | delete |
|---|---|---|---|---|
| `problem_statement` | `PS_READ` | any signed-in user (owner preset) | `PS_WRITE` | owner |
| `task` | `TASK_READ` | `problem_statement: PS_WRITE` | `TASK_WRITE` | problem statement owner, or the task's creator while `TASK_WRITE` |
| `thread` | `THREAD_READ` | `task: TASK_WRITE` | `THREAD_WRITE` | problem statement owner, or the thread's creator while `THREAD_WRITE` |
| `thread_data`, `thread_model`, `thread_adapter_plan` | `thread: THREAD_READ` | `thread: THREAD_WRITE` | `thread: THREAD_WRITE` (filter **and** check) | `thread: THREAD_WRITE` |
| `thread_model_io`, `thread_model_parameter`, `thread_model_execution`, `thread_model_execution_summary` | `thread_model.thread: THREAD_READ` | `thread_model.thread: THREAD_WRITE` | same, filter **and** check | same |
| `dataslice` | `DATASLICE_READ`: `thread_data.thread: THREAD_READ` or `thread_model_ios.thread_model.thread: THREAD_READ` | unchanged (follow-up) | via `thread_data.thread: THREAD_WRITE`, filter **and** check | same |
| `dataslice_resource` | `dataslice: DATASLICE_READ` | unchanged (follow-up) | via `dataslice.thread_data.thread: THREAD_WRITE`, filter **and** check | same |
| `execution` | `EXECUTION_READ`: `thread_model_executions.thread_model.thread: THREAD_READ` | unchanged (follow-up) | unchanged (follow-up) | unchanged (follow-up) |
| `execution_data_binding`, `execution_parameter_binding`, `execution_result` | `execution: EXECUTION_READ` | unchanged (follow-up) | unchanged (follow-up) | unchanged (follow-up) |

Setting each update `check` equal to the insert check closes hole 5: a moved row must land in a
thread the caller may write. Today the update `check` is `null`.

The run-record reads (hole 8) follow the same thread rule, as the user chose. An execution reused
by several threads is visible through any of them. The ensemble manager writes executions with
its service credentials, so its writes are not affected. A data slice or execution that no thread
links to is visible to no user.

### 3. Permission tables: only the problem statement's owner grants

For all three tables, the ownership test is the **problem statement's** owner
(`problem_statement.owner_username`, `task.problem_statement.owner_username`,
`thread.task.problem_statement.owner_username`), so a colleague who created a task cannot share it.

- **insert check:** the problem statement's owner is `ME`, `user_id` is not empty, and a row with
  `write` also has `read`.
- **update:** columns `read`, `write` (and `execute` on threads) only, so a grant cannot be moved
  to another item or user. Filter and check both "the problem statement's owner is `ME`", plus
  "write implies read".
- **delete:** the problem statement's owner.
- **select:** every row of problem statements I own; my own row and `'*'` rows only on items I
  can read. Nobody else can list grants, and private items' ids do not leak through `'*'` rows.

### 4. Provenance tables: history in your own name only

- **insert check:** `userid = ME`, the parent passes its `_WRITE` rule, and a `CREATE` row is
  allowed only for the parent's owner (problem statement) or creator (task, thread). The UI
  already sends `userid: user.username`, which equals `X-Hasura-User-Id`.
- **select:** the parent's `_READ` rule. **delete:** the problem statement's owner.

`userid` stays an insertable column rather than a preset, so a client sending another name gets a
permission error instead of having the name replaced silently.

### 5. No logged-out access to modeling data

Remove the `anonymous` select permission from every table in hole 1. Every `/modeling/*` route is
wrapped in `ProtectedRoute` except `/modeling`, which only redirects (`ModelingHome.tsx:18`).
Catalog and region tables keep their anonymous reads.

### 6. Ensemble manager

- **One access helper** (`src/api/api-v1/services/modelingAccess.ts`, new) implements section 2
  from `owner_username` and the grants at each level. `getThread` fetches the thread's task and
  problem statement with their owners and the grants the caller can see.
- **Run check:** `executionsFlowService.mayWrite` uses the helper, so a colleague with Edit can
  run and a creator who lost access cannot. `CREATE` events are no longer read.
- **Creates act as the caller.** Every create of a problem statement, task or thread uses the
  caller's token, so the owner preset applies, and the service derives the event's `userid` from
  the verified token (`usernameFromToken`, `src/utils/authUtils.ts:86`). `createdBy` stops being
  an optional parameter; `"system"` is no longer written. This covers `problemStatementsService`,
  `tasksService` (including `createTaskWithThread`), `subTasksService`, and the legacy
  `threadsService.createThread`, which stops signing in with service credentials and stops writing
  `*` grants and email user ids.
- **Plain creates are private.** `POST /problemStatements` and the task/thread creates no longer
  add a `*` grant. The update path (`problemStatementUpdateToGQL`, `graphql_adapter.ts:416`)
  stops sending nested `permissions`, so a colleague with Edit can save; sharing is done only from
  the UI.
- **Unified run API.** The standing problem statement keeps its `*` read + write grant (its
  purpose), but is created with the service credentials, so it has no owner and no user can
  delete it or change its access. Tasks and threads under it carry no grants of their own; they
  inherit. "Your runs" become the threads whose `owner_username` is you. Every user keeps seeing
  everyone's API runs, as today (user decision).
- **Nested inserts** must keep working: Hasura inserts the parent row first, so the children's
  checks see its owner. This is gate G1.

### 7. Semantic search

`GET /problem-statements/{id}/recommendations` requires a bearer token and first reads
`problem_statement_by_pk(id)` from Hasura with that token, using the same id for the SQL that
follows. No token, or a token Hasura rejects → 401. No row, or any GraphQL error → 404, the same
as a missing id, never 500. The draft `POST` endpoint is unchanged; it reads only catalog data.

### 8. UI: the Share dialog

- **Where:** a "Share" button in the problem statement page header (`MintProblemStatement.tsx`)
  and in the row menu of the problem statement list (`ProblemStatementsList.tsx`). Only the owner
  sees it.
- **Dialog** (`src/components/modeling/ShareProblemStatementDialog.tsx`, new):
  - Lists who has access: the owner first, then each user with a View/Edit selector and a remove
    button.
  - Add a person: Tapis username, View or Edit, Add. Empty input, `*`, and the owner's own name
    are refused. Usernames are not looked up (user decision): a typo creates a grant to nobody,
    which the owner can remove.
  - "Anyone signed in can view": on/off, stored as a `'*'` row with `read = true, write = false`.
  - A note under the list: "People you share with run models with their own login, data access
    and stored credentials. Private pieces and private datasets are not shared."
  - Writes `insert_problem_statement_permission_one` with `on_conflict` (update `read`, `write`)
    and `delete_problem_statement_permission_by_pk`.
- **List and page:** show the owner, and "Shared with you (View/Edit)" on items the user does not
  own.
- **Controls:** one helper (`src/lib/modeling/access.ts`, new) replaces `getUserPermission` at all
  of its callers and applies section 2. The problem statement's owner and the caller's visible
  grants are fetched once at page level and passed down, together with the task's and thread's
  own grants, so a colleague with a problem-statement grant gets the right controls. A colleague
  sees only their own and `'*'` grant rows, so the helper never depends on listing others.
  Hasura enforces; the helper only decides which controls to show.

### 9. One table of cases for the three copies of the rule

The rule lives in the Hasura metadata, the ensemble-manager helper and the UI helper. One JSON
file, `graphql_engine/tests/fixtures/modeling_access_cases.json`, lists cases (actor; owners and
grants at each level; expected read, write, delete, share). Three tests run it:

- Python: a small evaluator applies the `tables.yaml` filters (`_and`, `_or`, `_eq`, `_is_null`,
  relationships) to in-memory rows built from each case.
- Jest: `modelingAccess.ts`. Vitest: `access.ts`.

`tables.yaml` stays hand-written, as elsewhere in the repo. A test-held rule builder (`PS_READ`,
`TASK_READ`, … as Python functions) asserts that every listed table's filters equal the built
expressions, so the ~15 tables cannot drift.

## Files likely affected

| Area | Files |
|---|---|
| Schema | `graphql_engine/migrations/1771300000051_modeling_owner_username/{up,down}.sql` (new; `…050` is the latest) |
| Permissions | `graphql_engine/metadata/tables.yaml` |
| Rule tests | `graphql_engine/tests/test_modeling_access_rules.py` (new), `graphql_engine/tests/fixtures/modeling_access_cases.json` (new) |
| Live permission test | `graphql_engine/tests/live/test_modeling_sharing_live.py` (new; runs only when a local Hasura URL and admin secret are set) |
| Runbook | `docs/runbook-modeling-ownership.md` (new): the proposal query and owner assignment |
| Ensemble manager | `services/modelingAccess.ts` (new), `executionsFlowService.ts`, `scenarioService.ts`, `problemStatementsService.ts`, `tasksService.ts`, `subTasksService.ts`, `threadsService.ts`, `classes/graphql/graphql_adapter.ts`, `classes/graphql/graphql_functions_v2.ts` (`getThread`), their tests (`permissionsOverride.test.ts` and others) |
| Semantic search | `semantic-search-service/main.py`, `test_main.py` |
| UI | `src/lib/modeling/access.ts` (new), `src/components/modeling/ShareProblemStatementDialog.tsx` (new), `src/graphql/generated/modeling.ts` (owner field, grant queries and mutations, ancestor fields on thread queries), every `getUserPermission` caller listed above, `src/__tests__/modeling-utils.test.ts`, new tests |
| Docs | this spec; `docs/adr/0006-modeling-ownership-and-inherited-access.md` (new) |

## API/schema changes

- **Database:** `owner_username TEXT NULL` on `problem_statement`, `task`, `thread`, each
  indexed, backfilled as in section 1.
- **GraphQL, role `user`:** new readable field `owner_username` on the three tables; it cannot be
  set or changed. Narrower rules as in sections 2–4. Clients that send a provenance `userid`
  other than the caller, move a grant or a thread row, or insert task/thread grants without owning
  the problem statement now get a permission error.
- **GraphQL, role `anonymous`:** the tables in hole 1 disappear from the anonymous schema.
- **Ensemble manager REST:** `POST /problemStatements`, task/thread creates and `POST /threads`
  create private items owned by the caller. `POST /threads` now requires the caller's token. Flow
  runs accept a colleague with Edit. No request or response shapes change.
- **Semantic search REST:** `GET /problem-statements/{id}/recommendations` needs
  `Authorization: Bearer <Tapis token>`; 401 without a valid one, 404 when the caller cannot see
  the problem statement.

## Data flow

**Sharing.** Owner opens Share → enters `alice`, Edit → UI inserts
`problem_statement_permission (ps, 'alice', read true, write true)` with the owner's token →
Hasura checks that `ps.owner_username` is the caller → row stored.

**Colleague reading.** Alice's token → Hasura evaluates `PS_READ` on the problem statement
(grant found), `TASK_READ` on each task and `THREAD_READ` on each thread through their parents,
and the thread rule on each thread child table. Tasks and threads added later follow the same
path.

**Colleague running.** Alice starts a flow → the ensemble manager reads the thread with her token,
the helper finds Edit through the problem statement, and the run proceeds with her token. Her own
Tapis access, group memberships, stored secrets, visible pieces and readable datasets apply.
Sharing grants none of these.

**Revoking.** Owner removes Alice → UI deletes the row → Alice's next query returns nothing under
the problem statement, including threads she created there, and the ensemble manager refuses her
runs.

## Risks and tradeoffs

- **Rows left without an owner.** Rows whose history names only `system`, several users, or an
  email get no owner. Without a grant, only an admin sees them. Gate G2 lists them before merge.
- **Old API items stay readable by everyone.** Their `'*'` grants become View, not removed, so
  "private to its creator" holds only for new items.
- **Writes on run records stay open.** Signed-in users can still change or delete `execution*`,
  `dataslice` and `dataslice_resource` rows if they know the ids, until the follow-up.
- **Rows that are not yet linked.** With the run-record reads scoped, a data slice is readable
  only once a thread links to it. A client that inserts a data slice on its own and reads it back
  before linking would get nothing back. The UI saves datasets in one request that creates the
  data slice inside its thread link (`insert_thread_data`, `modeling.ts:1230`); gate G1 runs that
  request as a user. The ensemble manager writes executions and data slice resources with service
  credentials.
- **Deploy window on dev.** The dev deploy applies migrations and metadata before the new
  ensemble manager and UI are running. For those minutes, old ensemble-manager creates that write
  `"system"` fail, old UI pages show controls from the old rule, and old UI dataset saves are
  refused (they ask to update the slice id). New code needs the new
  schema (it reads `owner_username`), so the order cannot be reversed. Accepted for dev, the
  only deployment running this metadata.
- **Clients outside these repos** that write provenance in another name, or read these tables
  without a token, will fail. None found in the monorepo or `mcp-suite`. **[unverified]** beyond
  those.
- **Query cost.** The inherited rules add nested `EXISTS` checks. The tables are small (8 problem
  statements and 39 threads on dev); owner columns are indexed; permission tables have primary keys
  on `(item, user_id)`.
- **Three copies of the rule** (metadata, ensemble manager, UI). The shared case table (section 9)
  is the guard.
- **Disclosure.** The repository is public. The pull request describes the change plainly,
  without a how-to, and merges soon after it opens.
- **Linking at insert.** Users can no longer re-point a link (Decisions, "Links are not
  re-pointed"). They can still insert a new `thread_data`, `thread_model_io` or
  `thread_model_execution` row in their own thread that names someone else's data slice or
  execution, and then read it through that thread. The ids are random UUIDs, so this needs a
  leaked id. A check that the linked row is already readable would also refuse the UI's own save,
  which creates the slice inside the link. This moves to the follow-up on run-record writes.
- **The standing statements are shared for editing.** As decided, every signed-in user can read
  and edit the unified run API's standing statements. Any user can see and change the threads and
  runs that others submitted there. Only a thread's submitter can delete it: the statement has no
  owner.
- **The backfill trusts history written before this change.** It assigns an owner from a single
  non-`system` `CREATE` row. Before this change, anyone could write such a row in someone else's
  name. Gate G2, where an admin reviews every assignment, is the control.
- **An unauthenticated status route.** `PUT /tapis/threads/{threadId}/executions/{executionId}/status`
  takes no token, and increments a thread model's run counter with the service credentials. It
  predates this change and writes run records, so it moves to the follow-up.

## Alternatives considered

- **Keep ownership in `CREATE` events and lock provenance inserts.** Rejected: a check cannot
  express "no earlier `CREATE` row exists" reliably, the UI writes the row in a second request, and
  the ensemble manager trusts those rows in its own code.
- **Creator access on tasks and threads.** Rejected after the security review: a colleague who
  created a thread would keep it after being removed, and could share it onward.
- **Grants at every level (share each thread).** Rejected by the user.
- **A script that rewrites the filters in `tables.yaml`.** Rejected after the architecture review:
  a second source of truth and noisy diffs. A test-held rule builder plus the case table does the
  same job.
- **Hasura computed fields or a SQL view for the rule.** Not used on this repo's Hasura v2.10.2,
  and a new pattern on a security surface.
- **Fall back to the earliest `CREATE` user in the backfill.** Rejected: `timestamp` is
  client-written, and a forged row would win.
- **Remove the unauthenticated recommendations endpoint.** Simpler, but it is a published
  endpoint; requiring a token keeps it.
- **Fix the execution and dataset table writes now.** Deferred by the user; their reads are scoped
  in this change.
- **Remove the existing everyone-can-edit grants, or keep them.** The user chose to downgrade them
  to View: nobody loses sight of an item on deploy, and nobody but the owner can change it.

## Test plan

Expected results for a refused action: an insert or update fails with a Hasura permission error
(check-constraint violation) and writes nothing; a select returns an empty list; an update or
delete matches 0 rows (`by_pk` returns null); a table removed from `anonymous` fails validation
("field not found in type: query_root").

- **Metadata and rule tests** (`test_modeling_access_rules.py`, style of
  `test_etl_process_owner_preset.py`):
  - `owner_username` is preset from the session and is not insertable or updatable on the three
    tables.
  - Every listed table's filters and checks equal the test-held rule builder's output, and every
    update `check` equals its insert check.
  - No role-`user` update column list on these tables contains `problem_statement_id`, `task_id`,
    `thread_id`, `thread_model_id` or (on permission tables) `user_id`.
  - Permission tables check the problem statement's owner; provenance pins `userid` to the session
    and limits `CREATE` rows.
  - No `anonymous` select remains on the tables in hole 1.
  - The case table passes through the small evaluator.
  - The existing `test_session_variable_filters.py` still passes.
- **Backfill test** on fixture rows: one `CREATE` by a user → owner set; only `system` → none;
  `system` plus a user → none; two users → none; an email → listed by the proposal query; a
  standing statement (`ps-` + 16 hex) with one user `CREATE` → none.
- **Grant downgrade test** on fixture rows: `'*'` read + write on a problem statement, task and
  thread → `write = false`; on a standing statement → unchanged; a named user's write grant →
  unchanged.
- **Live permission test** (gate G1) against a local Hasura, with the catalog fix's recipe: images
  `mint/postgres-pgvector:dev` and `mint/graphql-engine:dev`, migrations and metadata applied, then
  GraphQL with the admin secret plus `x-hasura-role: user` / `x-hasura-user-id` as `owner`,
  `alice` and `mallory`:
  - No role header (anonymous): problem statements, threads, executions, plans and dataslices fail
    validation.
  - `mallory` inserting a grant, a `CREATE` row, or a provenance row in `owner`'s name on
    `owner`'s problem statement → permission error; listing its grants → empty; reading it →
    empty.
  - `owner` moving one of their grants onto `mallory`'s problem statement → permission error;
    `alice` (Edit) moving a `thread_model` row into another thread → permission error.
  - `owner` shares View with `alice`: she reads the problem statement, tasks, threads and thread
    models; her updates match 0 rows.
  - Changed to Edit: she updates a thread and adds a task and a thread (her own creations); she
    cannot insert a grant (permission error), delete the problem statement (0 rows), or delete
    `owner`'s thread (0 rows); she can delete the thread she created.
  - A `'*'` View grant makes it readable but not writable by `mallory`.
  - Run records: `mallory` selecting `owner`'s execution, its bindings and results, and the
    thread's data slices by id → empty; `alice` with View reads them.
  - The UI's dataset save (`insert_thread_data` with a nested data slice and resources, plus
    `insert_thread_model_io`) succeeds as `alice` with Edit.
  - Revoke: `alice` reads nothing under the problem statement, including the thread she created,
    and cannot delete it.
  - The ensemble manager's nested create (problem statement + `CREATE` event + no grants) succeeds
    as `owner` and fails when the event names someone else.
- **Ensemble manager tests:** the helper against the case table; `mayWrite` allows a colleague
  with Edit and refuses after revoke; creates add no `*` and name the caller; `POST /threads` acts
  as the caller; the standing statement has no owner; "your runs" uses `owner_username`;
  existing scenario tests pass.
- **Semantic search tests:** 401 without a token and with an expired token; 404 when Hasura returns
  no row or an error; 200 when visible.
- **UI tests** (Vitest): the helper against the case table; the Share dialog adds, changes,
  removes, and refuses empty, `*` and self; the Share button shows for the owner only; a thread
  page gives a problem-statement editor edit controls.
- **Dev check after deploy,** with the two real accounts used for the catalog fix: the live checks
  through the UI, a flow run by the colleague, and a token-less `curl`.

## Documentation plan

- This spec, with Status and Decisions kept current.
- `docs/adr/0006-modeling-ownership-and-inherited-access.md`: ownership moves from provenance to a
  column, and access inherits from the problem statement.
- `docs/runbook-modeling-ownership.md`: the proposal query and how an admin assigns an owner.
- Ensemble-manager API docs (`src/api/api-doc.ts` and route JSDoc): API-created items are private;
  `POST /threads` needs a token.
- DSO-Architecture (local site, staged by path): the MINT auth notes and the semantic-search page.

## Rollout/rollback plan

**Rollout**

1. One branch (`feat/problem-sharing`) and one draft PR with a checklist for the whole change. The
   spec is not pushed before that PR.
2. **Gate G1 (first implementation step):** the live permission test proves the nested insert and
   the rule shape on a local Hasura before the rest is built.
3. **Gate G2 (before merge):** run the runbook's proposal query on dev (read-only, admin secret
   from the `mintdevgraphql` pod settings), record the result in this spec, and get your approval
   for each proposed owner and for the rows left without one.
4. **Gate G3 (before merge):** the remaining open questions answered.
5. Merge on your go-ahead. The merge deploys dev (migrations, metadata, ensemble manager, UI,
   semantic search) through the existing pipeline, with the deploy window described in Risks.
6. After deploy: the dev checks; assign any owners approved in G2.
7. No production MINT runs this metadata (user, 2026-12-07), so there is no production step.
8. Follow-up changes: writes on the execution and dataset tables; removing legacy task and thread
   grants.

**Rollback:** re-apply the previous metadata, then `hasura migrate apply --down 1` (drops the owner
columns), then `hasura metadata reload`, the catalog fix's order. Revert the service and UI commits
with the same revert. Under the old rules a problem-statement grant does not reach tasks or
threads, so colleagues lose access to the threads they did not create; threads they created stay
theirs, because their `CREATE` rows remain.

## Open questions

None. The last two were answered on 2026-12-07 (see Decisions).

## Decisions

From the user, 2026-12-07 (first round):

- Share scope is the whole problem statement, inherited by its tasks and threads, including later
  ones.
- Access levels are View and Edit. Edit includes running models. Only the owner shares, changes
  access, or deletes the problem statement.
- Share targets are named users or every signed-in user. Nothing is public to logged-out visitors.
- This change fixes the sharing and ownership holes and the logged-out reads; writes on the
  execution and dataset tables are a follow-up.

From the user, 2026-12-07 (second round, after the reviews):

- Existing everyone-can-edit grants are downgraded to View on deploy, except on the unified run
  API's standing statements.
- Signed-in reads of run records (`execution*`, `dataslice`, `dataslice_resource`) are scoped
  through the thread rule in this change. Their writes stay in the follow-up.
- The unified run API keeps one shared standing statement per app that every user can read and
  edit.
- Usernames typed in the Share dialog are not checked against Tapis.
- No production MINT runs this metadata; dev is the only deployment to fix.
- "Anyone signed in" is View only; Edit is not offered.

Approved with the spec on 2026-12-07:

- Ownership moves to an `owner_username` column, preset from the session; provenance becomes
  history only.
- A task's or thread's creator gets no access of their own; access always comes through the
  problem statement (or a legacy grant).
- Only the problem statement's owner manages grants at any level. A grant with `write` must have
  `read`.
- The backfill assigns an owner only from a single non-`system` `CREATE` row, never to a standing
  statement; an admin reviews every assignment and every row left out.
- The standing statements have no owner and are created with service credentials.

During implementation, 2026-12-07:

- **Gate G1 passed.** `graphql_engine/tests/live/test_modeling_sharing_live.py` ran 22 checks
  against a local Hasura (`mint/graphql-engine:dev`, migrations through `1771300000051`, this
  branch's metadata). All passed:
  - The ensemble manager's nested creates set the owner from the session at all three levels.
  - A `CREATE` row naming someone else is refused, and `owner_username` cannot be set.
  - The UI's dataset save works as an Edit colleague, and the slice is hidden from strangers.
  - Each refusal was checked to be a permission error or a missing field or column, not some
    other failure.
- **Deviation: the data slice resource upsert.** Three callers sent
  `on_conflict: {constraint: dataslice_resource_pkey, update_columns: ["dataslice_id"]}`:
  `ui-react/src/lib/thread-datasets.ts`, `ui-react/src/pages/modeling/thread/MintDatasets.tsx`
  and `graphql_adapter.ts` (`getDatasliceData`). The slice id is no longer updatable, so Hasura
  rejects that request outright. All three now send `update_columns: []` (do nothing on a
  repeat). Behaviour is unchanged: updating the key to its own value already did nothing. Old UI
  pages cannot save datasets during the deploy window.
- **Deviation: the standing statements' tasks have no owner either.** `taskIdFor` gives every app
  one shared task per region (`task-` + 16 hex). If that task were written as the caller, the
  first user to run in a region would own everyone's task. `scenarioService` writes it with the
  service credentials (`asService`) and no grants, like the statement. The backfill skips tasks
  under a standing statement. Threads under them keep their submitter as owner. Checked on the
  local fixtures: standing task → no owner; its thread → `alice`.
- **Found: `GET /threads/:id` read any thread for anyone.** The legacy route read with the service
  credentials and checked no token, so it was a logged-out read of every thread. It now needs a
  verified token and returns the thread only if the caller can read it (404 otherwise).
- **Found: the ensemble manager's `securityHandlers` are not wired into the server.** Routes whose
  JSDoc says `BearerAuth` are not checked by middleware. Each route checks the token itself. This
  change verifies the token on every create path and on both legacy thread routes
  (`usernameFromToken`). Wiring the handlers for every route is a follow-up.
- **Semantic search: Hasura unreachable → 503.** Section 7 maps every failure to 401 or 404. A
  connection failure says nothing about the id, so it answers 503 ("cannot check access right
  now"), not 404. The service needs `HASURA_GRAPHQL_URL`. It is now set in the chart template
  (`http://<prefix>-hasura/v1/graphql`) and in `compose.yaml`. The semantic-search image tag is
  pinned on its own in `charts/mint/values.yaml` (`components.semantic_search.image.tag`), so the
  new image must be pinned there after CI builds it.
- **UI: history rows named `'anonymous'`.** Three saves (`SELECT_PARAMETERS` in `MintThread.tsx`,
  `SELECT_DATA` in `MintDatasets.tsx` and `DatasetsStep.tsx`) used `'anonymous'` when no user
  was loaded. The new provenance check refuses that, so they now ask the user to sign in.
- **Removed `getCreateEvent`.** It named the service's email as the creator. Nothing calls it
  now.

After the security and QA reviews, 2026-12-07:

- **Every ensemble-manager route that touches a thread with the service credentials checks the
  caller first.** One guard does it, `requireThreadAccess` (`services/threadAccess.ts`):
  - It verifies the token (401).
  - It reads the thread with the caller's token (404 if the caller cannot see it).
  - For a change, it applies the inherited write rule (403).

  It now runs on legacy run submission (`/executions`, `/executionsLocal`, `/monitors`,
  `/registration`), the Tapis run and composite paths, and the six subtask routes that change a
  thread or read its blueprint. The flow service had its own copy of the check and now uses the
  guard. Before, these routes read and wrote any thread with the service credentials. They only
  checked that a `Bearer` header was present.
- **Publishing outputs needs Edit.** `POST .../subtasks/{id}/outputs` and
  `.../executions/{executionId}/outputs` register results in CKAN and write execution results with
  the service credentials. Both now need Edit. The per-execution route also refuses an execution
  that is not the subtask's own (404). Without this, a View colleague could publish.
- **Execution files follow the logs' rule.** `GET /executions/{id}/files` returned results read
  with the service credentials. It now answers only a caller who can read one of the execution's
  threads, as `/logs` already did (#471).
- **Tasks are read as the caller.** Listing or creating subtasks, and `POST /threads`, now read the
  task with the caller's token (`getTask` takes it). A hidden task is 404, the same as a missing
  one, so these routes no longer reveal which task ids exist.
- **Standing ids belong to the service.** Role `user` may not insert a problem statement whose id
  starts with `ps-`, or a task whose id starts with `task-` (`_nlike`). Before, a user who created
  `ps-<hash>` first would have owned the app's shared statement, and with it every user's runs.
  Ordinary ids have no hyphen (`generateModelingId` in the UI, `getAutoID` in the ensemble
  manager). After creating or finding the two standing rows, the scenario service reads them back.
  It stops with `STANDING_ROW_OWNED`, before writing anything under them, if either has an owner
  (runbook, "Standing rows").
- **The database refuses Edit for everyone, not only the dialog.** A grant with `user_id = '*'` and
  `write = true` fails the insert and update checks of all three permission tables. The standing
  statements' `'*'` write grant is written with the admin secret, which the check does not bind.
- **Links are not re-pointed.** Role `user` no longer updates these columns:
  - `thread_data.dataslice_id` and `thread_model_io.dataslice_id`
  - `thread_model_execution.execution_id` and `execution.id`
  - `execution_id` on `execution_data_binding`, `execution_parameter_binding` and
    `execution_result`

  `thread_data` and `thread_model_execution` have no other column, so they lose their user update
  permission. A user could have pointed a link in their own thread at someone else's slice or run,
  and then read it. Re-pointing bindings or results would forge a run's record. No client updates
  these columns: the UI sends no such update, and the ensemble manager writes them with the admin
  secret.
- **The ensemble manager must run with the Hasura admin secret.** Without one, its service client
  logs in through Keycloak as role `user`. Standing rows would then get an owner, or be refused by
  the standing-id check. The chart (`HASURA_GRAPHQL_ADMIN_SECRET`) and `compose.yaml` both set it.
- **Semantic search logs unexpected Hasura answers**: an HTTP error other than 401 or 403, or a
  GraphQL error that is not a token refusal. The caller still gets 404.
- **Removed** `addTaskWithThread`, which nothing called and which wrote with the service
  credentials. Also removed the ignored `events` and `permissions` from the create example in
  `api-doc.ts`.
- **Live checks: 31, all passed** against the local Hasura. They are G1's 22, plus:
  - the standing-id refusals;
  - Edit for `'*'` refused on insert and on update;
  - the seven link columns refused.

### Deploy, 2026-12-07

- **Gate G2 moved to after the merge.** The user answered "deploy" to the request for G2 and the
  PR. The proposal query reads the provenance tables, which are not readable without signing in,
  so it needs the admin secret and therefore a Tapis token, which the user had not approved
  minting. Running G2 after the deploy leaves no greater exposure than before it: any signed-in
  user could already make themselves the owner by inserting a `CREATE` row, and every item was
  readable without signing in. The runbook's "After the migration" queries list the owners the
  migration assigned. An admin corrects any wrong one with the runbook's update.
- **The dev semantic-search pod gets `HASURA_GRAPHQL_URL`**
  (`deploy/tapis/register_mint_stack.py`, the public `mintdevgraphql` route). Without it the
  recommendations check would call `http://hasura:8080`, which does not resolve between Tapis pods.
  The pipeline's image step (`--update-images-only`) changes only the image, so the deploy did not
  set it: the pod needs it set by hand, or a full spec update (`register_mint_stack.py --pods
  semantic_search`). Until then the route answers 401 without a token and 503 with one (Hasura
  unreachable). The UI does not call it.
- **The chart change left PR #519.** Chart-testing refuses a template change without a chart
  version bump, and release-please owns the chart version. `HASURA_GRAPHQL_URL` in
  `charts/mint/templates/semantic-search.yaml` goes in with the semantic-search image tag bump.
- **This document is left out of PR #519.** It goes in a docs-only PR once the deploy is live.

### After the deploy, 2026-12-08

- **Gate G2, run after the deploy** (read-only, admin secret from the `mintdevgraphql` pod, with a
  token the user approved). The migration gave owners to 7 problem statements, 20 tasks and 39
  threads (users `wmobley`, `mosorio`, `sawp33`, `glm2649`). Each came from exactly one `CREATE`
  row; none looked forged. No standing row has an owner, and no `task-` id sits under another
  statement. Left without an owner: the standing statement `ps-0a184e3c0db3c860` and its 4
  tasks (correct), and the Rio Grande Valley oral-histories problem (statement
  `8K3c6FXXxhXJZxV7c6tX`, task `qrNNXbsZhaSiX0NP6Y5f`, thread `nZU7zKm9ODvnwFXXMNb5`), which the
  ensemble manager's REST create had recorded as `system`. `*` write grants downgraded to View:
  1 problem statement, 5 tasks, 6 threads.
- **The user assigned the Rio Grande Valley problem to `sawp33`**, and the three rows were updated
  on dev. No problem statement apart from the standing one is left without an owner.
- **The semantic-search setting reached dev by hand, then by the deploy.** `HASURA_GRAPHQL_URL`
  was added to the `mintdevsemanticsearch` pod by hand on 2026-12-08. Checked with a token for
  another account: 200 for the two statements shared with everyone, 404 for a private one, an
  unshared one and a missing id. A follow-up change syncs the semantic-search pod's plain settings
  on every deploy that restarts it (`--sync-semantic-search-runtime`), and puts the setting in the
  chart with the semantic-search image tag. Chart-testing no longer requires a version bump,
  because release-please sets the chart version.

## User feedback / decisions

- 2026-12-07: "we need to fix those holes, and setup a share button for problems in the ui."
- 2026-12-07, first scoping questions and answers:
  - "When you share a problem statement, what should the other person see?" → **Whole problem**
    (tasks and threads inherit, including later ones).
  - "Which access levels should the Share dialog offer?" → **View / Edit** (Edit includes running;
    only the owner shares or deletes).
  - "Besides named users, should the owner be able to share with everyone?" → **Named user or
    signed-in users.**
  - "How much of the security fix goes in this change?" → **Sharing + reads** (self-grant, owner
    forging, grant listing, logged-out reads; execution/dataset writes later).
- 2026-12-07, second round after the reviews:
  - "What should happen to the existing everyone-can-edit grants?" → **Downgrade to View.**
  - "Scope signed-in reads of run records in this change too?" → **Yes, scope reads now.**
  - "Keep the unified run API's shared statement per app?" → **Keep shared.**
  - "Check typed usernames against Tapis?" → **No check.**
- 2026-12-07: "Is a production MINT running this same setup?" → **No.** "Offer Edit to anyone
  signed in?" → **No.**
- 2026-12-07: spec approved ("approved go ahead").
- 2026-12-07: "deploy" (answer to the request for gate G2 and the PR).
- 2026-12-08: "merge 520 and continue"; "yes mint a tapis token from the monorepo/.env" (G2 and the
  semantic-search pod setting); Rio Grande Valley owner → "sawp33"; chart follow-up → "do this";
  semantic-search settings sync → "can you do this?".
