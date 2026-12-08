# One admin page for catalog access and run access

## Status

**Implemented**, 2026-12-08, on `feat/admin-access-page` (not yet merged or deployed).
Approved by the user on 2026-12-08 ("ok build it"). Deviations are listed under
Decisions ("after implementation").

- Step 0 read-only checks ran on 2026-12-08 (results in the Step 0 table). The Tapis
  group-user endpoints and rules are now confirmed from the Tapis Workflows API
  description and its source, and live on 2026-12-08 (S5, S10, S11; S12 in part).
- Reviewed 2026-12-08 by an architect, a security reviewer and a skeptic. Their changes
  are folded in (see Decisions). The user answered the open choices the same day.
- Builds on #530 (catalog access) and #524 (run checks). The catalog part moves here
  unchanged in behaviour.

## Objective

One admin page in DYNAMO, at `/admin/access`, where the people who can manage access
do it without curl or CKAN's own pages. It has two sections:

- **Catalog access**: the existing Datasets → Catalog access page, moved here. Its
  behaviour does not change.
- **Run access**: who may run workflows. That is membership of the Tapis Workflows
  group the SVO adapter submits under (`adapter-ops`), and who may manage that group.

A user who cannot run is told what to do and whom to ask, and every refusal and every
access change is logged, so an admin can trace it instead of guessing.

## User need

- **Primary user:** a DYNAMO user who wants to start a workflow and is not yet in the
  run group. Domain scientists, not Tapis administrators. In the 2026-12-08 case, a new
  account could not run at all.
- **Secondary users:**
  - *Run-group admins*: the people who can add members. Today this is one person, the
    group's owner.
  - *CKAN sysadmins*: they decide who should be a run admin.
  - *CKAN organisation admins*: they manage catalog access (#530).
- **Job-to-be-done:** get a run to start without waiting for someone to edit a Tapis
  group by hand. For admins: grant or remove access in one place, and see afterwards
  who did what.
- **Current pain:**
  - A user who is not in the group gets "could not ensure Workflows group adapter-ops:
    HTTP 409 … A Group already exists". That message is misleading: the group exists,
    the user is only not a member.
  - Only the group owner can add people, by hand with curl.
  - Catalog access sits under Datasets, and the sidebar shows it to everyone.
- **Definition of success** (what a user can observe):
  1. A user who is not in the run group sees "You are not in the run group adapter-ops.
     Ask a DYNAMO admin to add you." before they submit, and at submit, not a 409.
  2. A run admin adds or removes a member, or makes a CKAN sysadmin a run admin, from
     `/admin/access`, with no curl.
  3. An admin can find in the logs who made each run-access change, and each refused run.
  4. A person with nothing to manage does not see the link to the page.

  The user need above comes from the 2026-12-08 request. No part of it is inferred.

## Current code/system summary

- **Adapter submit path.** `svo-adapter-service/app/tapis.py` `_ensure_group(client,
  group_id)` (~line 2014) does `GET /v3/workflows/groups/{id}` with the caller's own
  token. Any non-2xx answer is treated as "missing", and the code then tries
  `POST /v3/workflows/groups`. A non-member's GET returns 403, the create then returns
  409 (the group exists), and the error becomes `RuntimeError("could not ensure Workflows
  group …")`. It is called on submit (~line 2877) with `pipeline.get("group_id") or
  settings.tapis_workflow_group`.
- **Adapter config.** `svo-adapter-service/app/config.py`: `tapis_workflow_group =
  "adapter-ops"` (line 176). `support_contact` (line 186) already exists and is returned
  as `contact` by `GET /run-prerequisites`.
- **Adapter run checks (#524).** `GET /run-prerequisites` (`app/main.py` ~line 5144)
  runs two checks as the caller: `system_access` and `scratch_folder`. It returns
  `system`, `system_label`, `allocation`, `contact`, `ready`, `checks` and
  `scratch_setup`. It does not check group membership.
- **UI run checks (#524).** `ui-react/src/lib/run-prerequisites.ts`:
  `runPrerequisiteProblem` turns known check ids into messages. Unknown ids are ignored.
  `useRunPrerequisites` re-checks on window focus, and one answer is shared for 30
  seconds per token.
- **Ensemble Manager (EM) forward.** `mint-ensemble-manager/src/api/api-v1/paths/adapterFront.ts`
  and `services/adapterFrontService.ts` forward allowlisted adapter routes
  (`services/adapterAllowlist.ts`) with the caller's token. The EM's
  `express-openapi-validator` answers 404 for any path missing from the swagger-jsdoc
  spec, so every new route needs a valid `@openapi` block (`src/server.ts`,
  `src/api/openapiSources.ts`).
- **Catalog access (#530).** `ui-react/src/pages/datasets/CatalogAccessPage.tsx`, route
  `/datasets/access` (`App.tsx` ~line 220), sidebar item `Sidebar.tsx:62` under
  Datasets, shown to everyone. The logic is in `hooks/useCatalogAccess.ts`,
  `lib/ckan-admin.ts` and `lib/ckan-api.ts`. The browser calls CKAN with the user's own
  token, and CKAN decides.
- **Runtime config.** `SUPPORT_CONTACT` already exists (`ui-react/src/lib/config.ts`,
  default `dso@tacc.utexas.edu`). No new runtime key is needed.
- **Current run-group state.** One owner, one admin (the owner), and several members.
  Names are kept out of this public document.
- **Tapis Workflows group rules.** Confirmed 2026-12-08 from the Workflows API
  description (tapipy's bundled spec, Workflows 1.6.0) and the service's source
  (`views/Groups.py`, `views/Users.py`; identical on the `prod`, `staging`/`release-26Q3.0`
  and `dev` branches):
  - `GET /v3/workflows/groups/{group}`: 404 if the group does not exist, 403 if the
    caller is not a member, 200 for a member. The 200 body lists every user with
    `is_admin`, and names the `owner`.
  - `GET /v3/workflows/groups/{group}/users`: members only (403 otherwise).
  - `POST /v3/workflows/groups/{group}/users` `{username, is_admin}`: admins only. Any
    admin may add a user with `is_admin: true`. If the user is already a member, nothing
    changes (their role stays as it was). Tapis does **not** check that the username is a
    real Tapis account: any name of 1 to 64 characters is stored.
  - `PATCH /v3/workflows/groups/{group}/users/{username}` `{is_admin}`: admins only, but it
    **fails in every current release** (the handler errors before it changes anything).
    So an existing member cannot be promoted in place today.
  - `DELETE /v3/workflows/groups/{group}/users/{username}`: admins only. The owner cannot
    be removed. Only the owner may remove an admin.
  - `GET /v3/workflows/groups/{group}/users/{username}` errors for a name that is not in
    the group. The design does not use it.
  - The groups documentation page's two statements on admins are settled by the source:
    any admin may *add* an admin; only the owner may *remove* one.
- **EM caller identity.** `usernameFromToken` (`src/utils/authUtils.ts`) verifies the
  token's signature before it reads the username. For run-group changes the design asks
  Tapis itself who the caller is (section 4). The EM logs with `console.*`.
- **Adapter submit errors.** Five places call `submit_tapis_workflow`. All five catch any
  exception and answer 502. The two DYNAMO run paths (start a run, retry a segment) also
  mark the run failed and write a `workflow_submit_failed` provenance event with code
  `TAPIS_WORKFLOW_SUBMISSION_FAILED`. So a refused run is already in the run's
  provenance today, but with the misleading 409 text.

## Proposed design

Visibility on the page is a convenience. Tapis and CKAN are what enforce access, and the
rules the EM adds on top (section 4) are guard rails, not security controls: a run admin
can already call Tapis directly.

### 1. The page and who sees it

- Route `/admin/access`, behind `ProtectedRoute`. Sidebar label **Access** (see Open
  questions on the name). The old `/datasets/access` route becomes a redirect to
  `/admin/access`. The Datasets sidebar item moves here. (The EM's own `/admin/queues`
  is on the EM host, not the UI host, so the paths do not meet.)
- The sidebar item shows only if the person can manage something. Two checks, run
  lazily after sign-in, in one hook that follows `useCatalogAccess`'s caching:
  - CKAN: `organization_list_for_user?permission=membership` is not empty. This covers
    organisation admins and sysadmins (a sysadmin is listed in every organisation);
  - the EM: `GET /v1/admin/run-group` says the caller is a run-group admin.

  The checks run in the background and never block a page. A "yes" is cached for 5
  minutes, keyed by token, and cleared on sign-out. An error is never cached as "no": the
  check runs again on the next window focus. A non-member's answer from the EM is
  `role: none`, which the EM does not log as an error.
- The page shows only the sections the person can act on:
  - **Catalog access**: the current page, unchanged (CKAN directly, the person's token).
  - **Run access**: shown to run-group admins.
  - A person with neither sees: "You do not manage catalog access or run access. If you
    expected to, sign in again."

### 2. Catalog access (moved)

No behaviour change. The page, hook, CKAN calls and rules move from
`pages/datasets/` to `pages/admin/`. The #530 tests move with it.

### 3. Run access

Shown to run-group admins. The list is the Tapis group's members, each with a role
(Owner, Run admin, or Member). Plain members get their own role from the EM, not the list.

- **Owner and admin rows are read-only.** The page never removes or demotes an admin.
  The EM refuses to remove an admin or the owner. (Tapis lets only the owner remove an
  admin anyway.)
- **The person's own row is read-only.** The EM refuses self-removal too.
- **Add member.** A username field: trimmed, lower-cased and checked against the pattern
  in section 4 before anything is sent. Then a confirmation ("Add jdoe to the run group
  as a member?"). Adds as a member, not admin. Refused if they are already a member.
- **Remove member** (member rows only). Confirms first.
- **Make run admin.** Offered only for CKAN sysadmins (section 3, Candidates). Confirms
  first. This is the only promotion the page offers, and any run admin may do it (Step 0
  S3).
  - **Not yet a member:** one Tapis call, add with `is_admin: true`. This is the
    common case.
  - **Already a member** (user decision, 2026-12-08: automatic). One confirmed action;
    the EM holds the per-username lock throughout, and reads the group again after every
    step:
    1. re-read: the target is a member, not an admin, not the owner. Otherwise stop;
    2. try Tapis's update call. If it works (when Tapis fixes it), stop: done;
    3. remove the member. If the re-read still shows them, stop and report;
    4. add them back with `is_admin: true`. If the re-read shows an admin: done;
    5. if step 4 failed, add them back as a plain member, and answer
       `RUN_GROUP_PROMOTE_FAILED` ("Could not make them a run admin; they are still a
       member");
    6. if step 5 also failed, answer `RUN_GROUP_MEMBER_LOST` ("They are no longer in the
       run group. Add them again.").

    Every step is logged and recorded (section 7). The member is out of the group only
    between steps 3 and 4, within one request. Runs they already submitted are expected
    to be unaffected (not yet tested live). A submit of theirs in that instant would be refused
    with the clear error, and can be retried.
- **Candidates.** The section lists CKAN sysadmins who are not run admins yet, each with
  "Make run admin". The list comes from CKAN as the caller (Step 0, S5). Run admins
  today are CKAN sysadmins, so they can read it.
- **Unknown usernames.** Tapis stores any name it is given (Current code). The EM looks
  each new name up in Tapis first (Step 0, S10) and refuses one with no Tapis account
  ("No Tapis account with that username"), for Add member and for Make run admin on a
  candidate who is not in the group. The check can be switched off
  (`run_group.verify_usernames: false`); the page then warns before the add ("DYNAMO
  cannot confirm this account exists; check the spelling"), and a wrong name is a
  harmless extra row that an admin can remove.
- **Before each change** the EM reads the group again and refuses if the target is now an
  admin or the owner. It reads again after the change and returns the real final state.
  The list reloads after each change.
- **Errors** come from Tapis's status and the EM's own codes, in plain words. The EM
  never passes Tapis's raw text to the page.
- **Unavailable.** Until the EM routes are deployed, the section shows "Run access is not
  available on this deployment yet". That is what a 404 from the EM means.

### 4. The run-group routes (in the EM)

The user decided (2026-12-08) that run-group changes go through the EM, which forwards
the admin's own Tapis token to Tapis and logs each change.

**One source for the group name: the adapter.** The adapter's `tapis_workflow_group`
setting stays the only place the name is set. The EM asks the adapter for it through its
existing adapter client, with the caller's token, from a new small adapter route
`GET /run-group` (`{"group": "..."}`, from settings). It caches the answer for 5 minutes.
If the adapter does not answer, run-group changes are refused with
`RUN_GROUP_UNAVAILABLE`. The EM gets no new config key, so the two cannot drift. The
adapter can also submit under a pipeline's own `group_id`. Those other groups are out of
scope; this page manages the default group only.

Routes (all under `/v1/admin/run-group`, each with an `@openapi` block):

| Method | Path | Body | Does |
|---|---|---|---|
| GET | `/v1/admin/run-group` | none | The group name and the caller's role (owner, admin, member, none) from Tapis's group read; the member list for admins only |
| POST | `/v1/admin/run-group/members` | `{username}` | Add as a member (refused if already a member, or if there is no Tapis account with that name) |
| DELETE | `/v1/admin/run-group/members/{username}` | none | Remove a member (not an admin, not self, not the owner) |
| POST | `/v1/admin/run-group/admins` | `{username}` | Make a run admin: add as admin, or try Tapis's update for a member (section 3). Never demotes |

Every write route:
- **resolves the actor from Tapis** (`/v3/oauth2/userinfo` with the caller's token), and
  refuses the change if that call fails. The actor in the log is that answer;
- requires the caller to be a run-group admin by Tapis's own group read, before any
  other lookup (the profile lookup included);
- reads the group again before the change, and refuses if the target is an admin or the
  owner;
- serialises changes for the same username, so two admins cannot interleave. This uses an
  in-process lock, which covers one EM replica; dev and production run one;
- is rate-limited per caller.

Every route:
- forwards the caller's own bearer token, from the `Authorization` header only, to
  Tapis, never a service token;
- calls only the EM's existing Tapis base URL (`tapis.basePath` in EM config, which must
  be https), with the group name from the adapter, never from the request;
- validates `username` before it goes into a path: trimmed, lower-cased, 1 to 64
  characters of `a-z 0-9 . _ -`, starting with a letter or digit, so no `/`, `%` or
  `..`. It is then URL-encoded;
- makes outbound calls with `redirect: 'error'`, a timeout and a response-size cap;
- returns a fixed shape, never Tapis's raw body;
- logs the change or refusal (section 7);
- sends `Cache-Control: no-store`.

**"Make run admin only for CKAN sysadmins"** is a guard rail on the page and in the EM.
The EM reads the target's CKAN `user_show` with the caller's token as a Bearer (Step 0,
S5; never a service key) and refuses anyone who is not a sysadmin
(`RUN_GROUP_NOT_SYSADMIN`), before any Tapis write. It is not an access control: any run
admin can add an admin through Tapis directly.

### 5. The run check (user side)

- New check id `run_group`, added to `GET /run-prerequisites`. The adapter reads
  `/v3/workflows/groups/{group}` as the caller, alongside the existing checks rather than
  after them, with a short timeout:
  - 2xx → `ok` (a member);
  - 403 with Tapis Workflows' own "no access to this group" answer → `not_member`;
  - any other 403 (for example an account without Workflows access) → `no_access`;
  - 401, 404, 5xx, a timeout or a network error → `unknown`.

  Confirmed from source (Step 0 S2): a member gets 200 and a non-member gets 403.
- `ready` stays "every check is ok". `unknown` never blocks a run, and no message is
  shown for it, as with `system_access` today. `run_group` in the answer carries the group
  name, from settings, never from Tapis. A UI talking to an older adapter, without the
  check or the field, shows nothing.
- The UI (`lib/run-prerequisites.ts`) adds a `run_group` branch:
  - `not_member`: title "You cannot run workflows yet", lines "You are not in the run
    group adapter-ops. Ask a DYNAMO admin to add you." and "Or write to {contact}.";
  - `no_access`: the same title, the line "Your account cannot use Tapis Workflows. Write
    to {contact}.".

  The check is not gated on `needsRunFolder`: every run submits under the group, so every
  run needs membership.
- This is the "member of the run group" check (decision 6b), added to the #524 checks.

### 6. The clear error on submit (adapter)

- `_ensure_group`, on **403** with Workflows' not-member answer: raise
  `RunGroupAccessError` (new; a `RuntimeError` subclass whose text is the clear message).
  On any other 403, raise it with the "no Workflows access" text. Do not try to create in
  either case.
- On **404**, keep the existing create path.
- On **any other** non-2xx, raise a plain error saying Tapis Workflows did not answer and
  to try again, and do not create. Today the code tries to create here, but that create
  cannot succeed when the group exists: it gives the misleading 409, or fails in the same
  outage. So nothing that works today stops working.
- The two DYNAMO run paths (start a run, retry a segment) catch `RunGroupAccessError`
  before their general handler. They still mark the run failed, but the provenance event
  carries code `RUN_GROUP_NOT_MEMBER` (or `RUN_GROUP_NO_ACCESS`). The answer is HTTP 403
  with `{"detail": {"code": "RUN_GROUP_NOT_MEMBER", "message": "You are not in the run
  group adapter-ops. Ask a DYNAMO admin to add you.", "group": "...", "contact": "...",
  "run_id": "..."}}`. No Tapis response text goes in it.
- The other three callers (piece test, QA/QC, forecast) keep their 502. Their text becomes
  the clear message, because the exception's text is.
- The UI shows the `message` and `contact` from this error, through the existing run
  error path.

### 7. Logging and tracing

- **Refused runs: the run's provenance is the primary trace.** It is kept in the database
  with the run (code `RUN_GROUP_NOT_MEMBER` or `RUN_GROUP_NO_ACCESS`, user, run id).
  An admin finds it from the run, not from pod logs.
- **Admin changes: a stored record** (user decision, 2026-12-08). Pod logs go to stdout
  and a restart (every dev deploy) loses them, so each run-group change, step and refusal
  is also written to a new append-only table, `run_group_change`:
  - columns: `id`, `created_at`, `request_id`, `actor`, `action`, `step`, `target`,
    `group_id`, `status`, `outcome`, `final_state`;
  - the EM inserts the row with the caller's own token, as it writes everything else to
    Hasura. Hasura sets `actor` from the token's verified user id
    (`x-hasura-User-Id`, as `owner_username` is set elsewhere), so a row cannot name
    someone else;
  - the `user` role may insert only. It cannot read, change or delete rows. Admins read
    the table in the Hasura console. There is no page for it in this work;
  - a failed insert does not undo the Tapis change. It is logged as `record_failed`;
  - a signed-in user could insert a row directly, but only under their own name. The
    record says who did what through DYNAMO; the Tapis group is the truth about who is in
    it.
- **EM, each run-group change, step and refusal:** one JSON line with `event`
  (`run_group_change`), `request_id`, `actor` (from Tapis userinfo), `action`
  (`add_member`, `remove_member`, `make_run_admin`), `target`, `group`, `status` (Tapis's
  status or the EM's refusal code), `outcome` (`ok`, `refused`, `failed`), the final state
  read after the change, and `time` (UTC, ISO 8601). Only validated usernames are logged.
  A name that fails validation is logged as `"<invalid>"`.
- **Adapter, each refused run:** `event` (`run_group_refused`), `user`, `group`, `status`,
  `reason` (`not_member`, `no_access`), `run_id`, `time`. The run paths know the user and
  the run, so they write this line, not `_ensure_group`.
- **Adapter, each run-check answer that is `not_member` or `no_access`:** the same fields,
  as `run_group_check`.
- Never: the token, a header, or a Tapis response body.

### 8. Frame protection and other site-wide items

Out of scope here. The catalog spec's frame headers (#530) apply to this page as to
every page.

## Files likely affected

Paths are from reading the code on the worktree (Step 0 S8).

**UI (`ui-react/`)**
- `src/App.tsx`: the `/admin/access` route; the `/datasets/access` redirect.
- `src/pages/admin/AccessAdminPage.tsx` (new): the two sections and the states.
- `src/pages/datasets/CatalogAccessPage.tsx`: moved to `src/pages/admin/` (its tests too).
- `src/hooks/useAccessAdminVisibility.ts` (new): the two lazy checks, cached as
  `useCatalogAccess` caches.
- `src/hooks/useRunGroupAccess.ts` (new): the run-group state, as `useCatalogAccess` does.
- `src/lib/run-group.ts` (new): the client for the EM routes (token, `no-store`,
  `redirect: 'error'`, errors).
- `src/lib/run-prerequisites.ts`: the `run_group` branch and its copy.
- `src/components/layout/Sidebar.tsx`: the Access item, shown by visibility; Datasets item
  removed.
- Tests: `components/layout/__tests__/Sidebar.test.tsx`, the moved page tests, new tests
  next to each new file.
- `ui-react/CLAUDE.md` (routing table), `ui-react/README.md`.

**Ensemble Manager (`mint-ensemble-manager/`)**
- `src/api/api-v1/paths/adminRunGroup.ts` (new): the routes and their `@openapi` blocks.
- `src/api/api-v1/services/runGroupService.ts` (new): the Tapis calls as the caller, the
  actor lookup, the checks, the per-username lock, the logging.
- `src/server.ts`: mount the router, with a per-caller rate limit on the write routes.
- `src/api/openapiSources.ts` and `src/api/api-doc.ts`: the new file and any shared
  schemas (test: `openapiSources.test.ts`).
- `src/api/api-v1/services/adapterFrontService.ts` (or its client): the call that reads the
  adapter's run group.
- The `run_group_change` insert (a GraphQL mutation with the caller's token; codegen
  after the table exists).
- Tests next to each new file. No new config key.

**Hasura (`graphql_engine/`)**
- `migrations/1771300000053_run_group_change/` (new, `up.sql` and `down.sql`): the table,
  with checks on `action` and `outcome`.
- `metadata/tables.yaml`: track the table; `user` insert only, `actor` preset from
  `x-hasura-User-Id`; no select, update or delete for `user`.

**Adapter (`svo-adapter-service/`)**
- `app/tapis.py`: `_ensure_group` (403 raises, no create on other non-2xx except 404);
  `RunGroupAccessError`.
- `app/main.py`: `GET /run-group`; the `run_group` check and field in
  `GET /run-prerequisites`, run alongside the other checks; the submit error mapping in
  the two DYNAMO run paths.
- `app/config.py`: no new key (`tapis_workflow_group` and `support_contact` exist).
- Tests: `tests/test_run_prerequisites.py` (the new check), a new test file for
  `_ensure_group` (403 both kinds, 404, 5xx), the run paths' mapping, the log lines; the
  existing monkeypatches of `_ensure_group` stay compatible.
- `docs/api.md`: `GET /run-group`, the `run_group` check, the 403 codes.

No change to CKAN or `generate-env-config.mjs`.

## API/schema changes

**New EM routes** (section 4). Request and response shapes:

- `GET /v1/admin/run-group` → `{ "group": "adapter-ops", "role": "owner" | "admin" |
  "member" | "none", "members": [{ "username": "...", "is_admin": true | false,
  "owner": true | false }] }`. `members` only for owners and admins.
- `POST /v1/admin/run-group/members` `{ "username" }` → `{ "group", "username", "is_admin": false }`.
- `DELETE /v1/admin/run-group/members/{username}` → `{ "group", "username", "removed": true }`.
- `POST /v1/admin/run-group/admins` `{ "username" }` → `{ "group", "username", "is_admin": true }`,
  or `RUN_GROUP_PROMOTE_FAILED` / `RUN_GROUP_MEMBER_LOST` when the steps for an existing
  member do not complete (section 3).

Errors use the EM's `UnifiedExecutionError` shape, as `adapterFront` and `regions` do,
with a code such as `RUN_GROUP_ADMIN_REQUIRED`, `RUN_GROUP_ADMIN_TARGET`,
`RUN_GROUP_OWNER_TARGET`, `RUN_GROUP_SELF_REMOVAL`, `RUN_GROUP_INVALID_USERNAME`,
`RUN_GROUP_UNKNOWN_USER`, `RUN_GROUP_ALREADY_MEMBER`, `RUN_GROUP_NOT_SYSADMIN`,
`RUN_GROUP_PROMOTE_FAILED`, `RUN_GROUP_MEMBER_LOST`, `RUN_GROUP_ACTOR_UNVERIFIED`,
`RUN_GROUP_UNAVAILABLE`.
Codes are proposals.

**Adapter:**
- `GET /run-group` (new) → `{ "group": "adapter-ops" }` from settings. Reached by the EM.
- `GET /run-prerequisites`: a new check `{id: "run_group", status: "ok" | "not_member" |
  "no_access" | "unknown"}`, and a new field `run_group` (the group name). Existing
  clients ignore both.
- The two DYNAMO run paths: a 403 `RUN_GROUP_NOT_MEMBER` or `RUN_GROUP_NO_ACCESS` answer,
  and the same code in the run's provenance event.

**Tapis (called, not ours):** confirmed in Step 0 S1 (rules in Current code):
- read the group and its users: `GET /v3/workflows/groups/{group}`;
- add: `POST /v3/workflows/groups/{group}/users` with `{username, is_admin}`;
- remove: `DELETE /v3/workflows/groups/{group}/users/{username}`;
- set admin: `PATCH /v3/workflows/groups/{group}/users/{username}` with `{is_admin: true}`
  (fails today; section 3);
- the actor: `GET /v3/oauth2/userinfo`;
- profile lookup for unknown names: `GET /v3/oauth2/profiles/{username}` (Step 0 S10).

**CKAN:** existing actions only. Step 0 S5 confirms what `user_show` and `user_list`
return about sysadmins with the caller's token.

**Schema:** one new table, `run_group_change` (section 7), append-only, insert-only for
the `user` role.

## Data flow

```
Access page (run access, admin's Tapis token, browser -> EM):
  GET  /v1/admin/run-group          -> EM: group from adapter (cached) -> Tapis group read -> role (+ members for admins)
  POST /v1/admin/run-group/members  -> EM: actor via userinfo, admin?, validate, re-read, [profile]
                                       -> Tapis add -> re-read -> log -> reload
  DELETE .../members/{u}            -> EM: actor, admin?, validate, re-read, refuse admin/owner/self
                                       -> Tapis remove -> re-read -> log
  POST /v1/admin/run-group/admins   -> EM: actor, admin?, validate, re-read, [sysadmin rule], [profile]
                                       not a member: Tapis add as admin
                                       a member: Tapis update; on failure remove -> add as admin
                                       (-> add back as member if that fails), re-read after each step
                                       -> log + run_group_change row per step

Access page (catalog access, unchanged): browser -> CKAN (person's token), no DYNAMO server.

Run (user): submit -> adapter: _ensure_group as the user
  GET group -> 2xx: run continues
             -> 403: no create; run failed, provenance RUN_GROUP_NOT_MEMBER / _NO_ACCESS;
                     log run_group_refused; 403 to the UI
             -> 404: create (existing path)
             -> other: "try again" error, no create; logged
Run check (user, before submit): UI -> EM -> adapter GET /run-prerequisites
  -> run_group read alongside the other checks, short timeout
  -> UI problem card for not_member / no_access; nothing for ok or unknown

Visibility (sidebar): CKAN organization_list_for_user; EM GET /v1/admin/run-group
  -> any "yes": show Access; "yes" cached 5 min per token; errors retried, never cached as "no"
```

## Step 0: checks before building

Read-only checks ran on 2026-12-08, from the code, the Workflows API description bundled
with tapipy (Workflows 1.6.0), and the Tapis Workflows source on GitHub. Anything marked
**write** needs explicit approval and goes on a throwaway group. The tester will not run
writes.

| # | Check | Result |
|---|---|---|
| S1 | **Tapis group-user endpoints.** | **Done.** Read group (with users), list users, add, update `is_admin` (PATCH), remove. Bodies and rules in Current code. |
| S2 | **Group read for a non-member and a member.** | **Done (source).** Missing group 404, non-member 403, member 200 with every user's `is_admin` and the owner. The run check works as designed. |
| S3 | **Who may make someone an admin.** | **Done (source).** Any admin may add a user as admin. Only the owner may remove an admin. The update call fails in every current release (section 3). Decision 2 holds. |
| S4 | **Submit error mapping.** | **Done.** Five callers, all 502; the two DYNAMO run paths also mark the run failed and write provenance. Section 6 updated. |
| S5 | **CKAN sysadmin visibility.** | **Done live, 2026-12-08** (read only, with an ordinary Tapis account's token). `user_show` of another user returns a boolean `sysadmin`, and `user_list` returns it for every user. The EM now enforces the sysadmin guard rail (section 4). |
| S6 | **Current CKAN sysadmins.** | **Known** to the team. Not written here (public repository). |
| S7 | **EM actor.** | **Done; design changed after review.** The EM resolves the actor from Tapis userinfo before every write (section 4). |
| S8 | **File paths and test hooks.** | **Done.** `openapiSources.ts` and its test exist (#534); routers mount in `src/server.ts`; `adapterFront` and `regions` use `UnifiedExecutionError`. |
| S9 | **Username for the adapter's log line.** | **Done.** `_ensure_group` has only the client; the run paths know the user and run, so they log (section 7). |
| S10 | **Usernames.** | **Done live, 2026-12-08** (read only). `GET /v3/oauth2/profiles/{username}` works with an ordinary account's token: a real user answers 200; a name with no account answers 400. The EM's check is on by default and refuses both 400 and 404 as `RUN_GROUP_UNKNOWN_USER`. |
| S11 | **Promotion steps, live.** | **Done live, 2026-12-08**, on a throwaway group created and then deleted by one account (its owner). Confirmed: any name is stored; re-adding a member as admin changes nothing; the update call answers 500 and changes nothing; remove then add as admin makes them an admin; the owner can remove an admin. Not tested: a non-owner admin doing the same (needs a second account; the source allows it), and a removed member's earlier runs. |
| S12 | **Where the 403 text comes from.** | **Partly done, 2026-12-08.** Workflows error bodies carry `message` (confirmed live on a 404). The non-member 403 text is from the source; a live non-member check is still owed. The combined wording for `no_access` keeps the message correct either way. |

Still owed: S12 with a non-member account (the next new user's run check shows it; the
adapter logs `run_group_check` with the reason).

## Risks and tradeoffs

- **Promoting an existing member takes two Tapis writes** (user decision: automatic).
  The member is out of the group between them. If the add-back fails, the EM adds them
  back as a member; if that fails too, they are out and the page says so. Every step is
  logged and recorded, the lock stops two admins interleaving, and the re-reads mean the
  answer is the real final state. When Tapis fixes its update call, the first step
  succeeds and the rest is skipped.
- **Run admins cannot undo a promotion.** Only the group owner can remove an admin (a
  Tapis rule), and the page offers no demotion. A wrong "Make run admin" needs the owner
  to fix it. Hence the confirm step, and the action is offered only for CKAN sysadmins.
- **Unknown usernames (S10).** Tapis stores any name. The EM refuses a name with no Tapis
  account. If that lookup stops working (Tapis answers something other than 200, 400 or
  404), adds stop with "try again" rather than going ahead unchecked.
- **A 403 is not always "not a member".** An account without Workflows access also gets a
  403. The `not_member` and `no_access` split depends on Tapis's answer text (S12). If the
  two cannot be told apart, both show "not a member, or no Workflows access".
- **The run check adds a Tapis call to every run check.** It runs alongside the others
  with a short timeout, and any doubt is `unknown`, which never blocks.
- **A hidden link has no reason (carried over from #530).** A person whose checks fail
  does not see the Access link. Errors are retried, not cached as "no", and a direct URL
  still works and explains itself. Open question 9 asks whether to accept this.
- **The EM is a new place that changes Tapis membership.** Each change runs through the
  EM, which is a new failure point. The benefit is one place that checks, logs and uses
  the caller's own token.
- **The EM depends on the adapter for the group name.** If the adapter is down, the page
  cannot make changes (`RUN_GROUP_UNAVAILABLE`). Runs cannot start then either, so this
  adds no new outage.
- **Pod logs do not last.** A restart loses them. Refused runs are traced through run
  provenance, and admin changes through `run_group_change`. Both are kept in the database.
- **The change record is attributable, not proof.** Any signed-in user could insert a row,
  but only under their own name, and could not read the table. Its rows show what was
  done through DYNAMO; the Tapis group is the source of truth.
- **One EM replica.** The per-username lock is in process. A second EM replica would need
  a shared lock. Dev and production run one replica.
- **Public repository.** Usernames, the group's member list and CKAN sysadmins are kept
  out of this document. Security detail, if any, goes to the private security notes, not
  here.

## Alternatives considered

- **Adapter routes through the existing forward** (instead of EM routes). Rejected: the
  user decided that run-group changes go through the EM.
- **Page calls Tapis directly from the browser** (as catalog access calls CKAN). Rejected:
  the group-user API may not allow a browser origin, the change would not be logged
  centrally, and the user decided on the EM.
- **A person removes, then makes run admin, as two clicks** (no automatic chain).
  Reviewers preferred it for its visible half-steps. The user chose the automatic chain,
  with the safeguards in section 3.
- **A group-name key in EM config.** Rejected after review: two places to set one name can
  drift. The EM reads it from the adapter.
- **Logs only** for admin changes. Rejected by the user after review: pod logs do not
  survive restarts. A stored record was chosen instead.
- **Two stacked PRs** (user-side fix first, promotion second). Rejected by the user: one
  PR.
- **Auto-sync CKAN sysadmins into the run group** (a job). Rejected by the user: no
  automatic sync, no new secret.
- **One combined "give access" action** (catalog and run together). Rejected by the user
  (decision 5).
- **Run check only on flows.** Rejected: every run submits under the group.
- **Keep the 409 and add only a message.** Rejected: the 409 is the misleading part.

## Test plan

**UI (Vitest, Testing Library, MSW):**
- Visibility: the Access item shows when either check says yes, and not when both say no;
  an error is retried and not cached as no; a yes is cached per token and cleared on
  sign-out; nothing blocks render.
- The page: each section shows only for the people who can act on it; the "nothing here"
  state; the redirect from `/datasets/access`.
- Run access, each state: unavailable (404), not a run admin, run admin, owner, loading,
  failure, and the `RUN_GROUP_PROMOTE_FAILED` and `RUN_GROUP_MEMBER_LOST` messages.
- Safety rules, each with a test: owner and admin rows have no actions; the person's own
  row has no actions; add and remove confirm first; the username is trimmed, lower-cased
  and checked before sending (with `/`, `%`, `..` and a mixed-case name); a refused change
  shows its message; the unknown-name warning shows when the EM cannot check.
- `run-group.ts`: the token goes to the EM only, with `no-store`; `redirect: 'error'`;
  the error shape is mapped; Tapis's raw text is never shown.
- `run-prerequisites.ts`: `not_member` and `no_access` show their lines with the contact;
  `ok` and `unknown` show nothing; an answer without the check or the field shows nothing;
  the check is not gated on `needsRunFolder`.
- Catalog access: the existing #530 tests move with the page and still pass.

**Ensemble Manager (Jest):**
- Each route forwards the caller's token from the header only, never a service token or
  a query string (asserted on the outgoing request).
- The actor comes from userinfo; a failed userinfo call refuses the write
  (`RUN_GROUP_ACTOR_UNVERIFIED`).
- A non-admin is refused before any profile lookup or change; plain members get their
  role and no member list.
- Validation: a bad username is refused before any call; the username is URL-encoded.
- Refusals: removing an admin, the owner or self; adding a current member; an unknown
  Tapis account (when the profile check is on); the sysadmin guard rail (when on).
- Make run admin: a non-member is added as admin in one call. For a member: update
  succeeding skips the rest; update failing runs remove then add as admin; a remove whose
  re-read still shows the member stops; a failed add runs the add-back as member and
  answers `RUN_GROUP_PROMOTE_FAILED`; a failed add-back answers `RUN_GROUP_MEMBER_LOST`;
  an admin or owner target never reaches the remove.
- `run_group_change`: one row per change, step and refusal, inserted with the caller's
  token; a failed insert does not undo the change and logs `record_failed`.
- Two concurrent changes for the same username are serialised.
- The group name comes from the adapter, never from the request; the adapter not
  answering gives `RUN_GROUP_UNAVAILABLE`; only the configured https Tapis base URL is
  called; redirects are refused; timeouts and Tapis 5xx map to codes.
- Each change and refusal logs the fields in section 7, with a request id, and no token,
  header, body or unvalidated name.
- `openapiSources.test.ts`: the new routes are in the spec; an unlisted path still 404s.

**Hasura:** the migration applies and rolls back; the `user` role can insert (with
`actor` set from the session, whatever the request sends) and cannot select, update or
delete.

**Adapter (pytest):**
- `_ensure_group`: 2xx returns; 404 creates; a not-member 403 and another 403 raise
  `RunGroupAccessError` with their texts and make no create call; a 5xx raises "try
  again" and makes no create call.
- Both DYNAMO run paths: `RunGroupAccessError` becomes 403 with the code, message, group,
  contact and run id; the run is marked failed and its provenance event carries the code.
  The other three callers' 502 text is the clear message.
- `GET /run-prerequisites`: `run_group` is `ok`, `not_member`, `no_access` or `unknown`;
  401, 404, 5xx and a timeout give `unknown`; `ready` follows it; the `run_group` field
  comes from settings; existing checks are unchanged.
- `GET /run-group` returns the setting.
- Log lines: `run_group_refused` and `run_group_check` carry the fields; no token.

**Live, after dev deploy (owed):** a non-member account sees the run check message and
the clear error; a run admin adds a member, and the member then sees the run check go
clear; a change appears in the EM log with the actor; the EM and adapter name the same
group.

## Documentation plan

- `ui-react/README.md`: a short "Access" note: who sees it, what each section does, and
  that Tapis and CKAN enforce the rules.
- `ui-react/CLAUDE.md`: the new route, and the redirect from `/datasets/access`.
- `svo-adapter-service/docs/api.md`: `GET /run-group`, the `run_group` check and field,
  and the 403 codes.
- EM API docs: the four routes, with their codes.
- A short runbook note for run admins: how to add a member, how to promote an existing
  member (remove, then Make run admin), where a refused run is traced (its provenance),
  and what the message to a user says. Only what the page actually does.

## Rollout/rollback plan

0. **Step 0** (above). Done on 2026-12-08, except S12's live non-member text; the
   combined wording covers either answer.
1. **Code** on `feat/admin-access-page`. One draft PR for the whole feature (user
   decision), merged once.
2. **Merge to `develop`** only when the user says "merge it" (dev deploys on merge).
3. **Dev deploy.** The deploy applies migrations and metadata, so the new table arrives
   with the merge. Images are image-only; no new env var or config key is needed. The
   EM's `data_catalog_api` and `tapis.basePath` must be https (they are on dev), or the
   run-group writes answer "try again".
4. **Interim state.** Until the EM routes are deployed, the Run access section shows
   "not available on this deployment yet". Until the adapter change is deployed, users
   keep the old 409.
5. **First use.** The group owner makes the other CKAN sysadmins run admins from the
   page: one action each, whether or not they are already members.
6. **Dev test** with two accounts: a non-member, and a run admin.

**Rollback:** revert the PR. The migration's `down.sql` drops `run_group_change` (its
rows are lost; export them first if they matter). Group memberships made through the page stay valid Tapis
memberships, and an owner can list and remove them in Tapis. Reverting the adapter
restores the old 409 message.

## Open questions

1. **Resolved by Step 0 (S3).** Any run admin may make someone a run admin; only the
   owner may remove one. Decision 2 holds.
2. **Resolved by review and Step 0 (S5).** "Sysadmins only" is a guard rail on the page
   and in the EM. It is not an access control.
3. **Page name and sidebar label.** Proposed: route `/admin/access`, sidebar "Access",
   page title "Access". Taken as the default unless the user says otherwise.
4. **Resolved by review.** Other non-2xx answers stop with "try again" and do not create.
5. **Resolved by Step 0 (S1, S3).** A non-member is added as admin in one call.
6. **Resolved by Step 0 (S10).** The EM refuses unknown names. The page warns only when
   the check is switched off.
7. **Resolved by the user.** A stored record, `run_group_change` (section 7).
8. **Resolved.** The run check runs before every run.
9. **Resolved by the user.** Hide the link unless a check confirms; errors are retried.
10. **Resolved by review.** The EM resolves the actor from Tapis before every write.
11. **Resolved by the user.** Automatic remove and re-add for existing members, with the
    safeguards in section 3. Still open: report the update bug to the Tapis Workflows
    project? That is an outside write and needs approval.
12. **Resolved by the user.** One PR.

## Decisions

- 2026-12-08 (user): CKAN sysadmins should be run-group admins. Sysadmins only, not
  organisation admins.
- 2026-12-08 (user): CKAN sysadmins become run-group admins from the admin page: the run
  access part lists CKAN sysadmins who are not run admins, with "Make run admin". A current
  run-group admin does it with their own token. No new secret, no automatic sync job.
  Step 0 S3 confirmed that any run admin may do this.
- 2026-12-08 (user): Catalog access and run access are on a separate admin page, not
  under Datasets. The page is shown only to people who can manage something: CKAN
  sysadmins, CKAN organisation admins, and run-group admins. Each person sees only the
  parts they can act on. The existing Catalog access page moves here with its behaviour
  unchanged (browser to CKAN with the admin's own token; CKAN decides; DYNAMO stores
  nothing).
- 2026-12-08 (user): Run-group changes (add member, remove member, make run admin) go
  through the Ensemble Manager, which forwards the admin's own Tapis token to the Tapis
  Workflows API (Tapis decides) and logs each change: actor, action, target, group, result
  status, time. Never the token. Catalog changes stay browser to CKAN.
- 2026-12-08 (user): Catalog roles and run-group membership are separate controls. No
  combined "give access" action.
- 2026-12-08 (user): For users, (a) a clear run error when not in the run group ("You are
  not in the run group adapter-ops. Ask a DYNAMO admin to add you.", with the support
  contact) instead of the 409; (b) a "member of the run group" check before a run, added
  to the #524 checks; (c) both failures logged, with username, run id where there is one,
  group and HTTP status.
- 2026-12-08 (user constraint): `mintproject/mint` is a public repository. No exploitable
  security detail, no individual usernames, no member or sysadmin lists in this document.
- 2026-12-08 (Step 0 findings): Tapis group rules confirmed from source (Current code).
  "Make run admin" is one route that adds as admin; the run check treats 404 as unknown;
  refused runs carry their code in run provenance.
- 2026-12-08 (review: architect, security, skeptic): the group name comes from the
  adapter only (no EM key); the actor is resolved from Tapis before every write; member
  lists go to admins only; the EM rules are guard rails, not access controls; a 403 is
  split into not a member and no Workflows access; the run check runs alongside the
  others with a timeout, and 401 or any doubt is unknown; outbound calls refuse
  redirects, time out and cap size; writes are serialised per username and rate-limited
  per caller; logs carry a request id and only validated names; run provenance is the
  primary trace for refused runs.
- 2026-12-08 (user, after review):
  - existing members are promoted automatically (update, else remove and add as admin,
    else add back as member), with the lock and re-reads;
  - admin changes are kept in a stored, append-only record (`run_group_change`), not only
    in logs;
  - one PR for the whole feature;
  - the Access link is hidden unless a check confirms.

- 2026-12-08 (implementation detail, within the approved design):
  - the EM's profile lookup for unknown names sits behind an EM config switch
    (`run_group.verify_usernames`, off by default). The GET answer carries
    `verifies_usernames`, so the page knows whether to show the spelling warning. It is
    switched on only if Step 0 S10 passes;
  - the "CKAN sysadmins only" guard rail is on the page only in this build. It moves into
    the EM only if Step 0 S5 passes (both points superseded after Step 0, below);
  - error codes added during build: `RUN_GROUP_NOT_A_MEMBER` (removing someone not in
    the group) and `RUN_GROUP_RATE_LIMITED`.

- 2026-12-08 (after implementation, from the code review and QA):
  - the "no Workflows access" message covers both causes ("You are not in the run group …,
    or your account cannot use Tapis Workflows. Ask a DYNAMO admin, or write to …"), in the
    adapter, the run check and the run error. Until Step 0 S12 confirms Tapis's wording, a
    non-member whose refusal is worded differently still gets a correct message;
  - a refused run shows the group and the support contact for every model, not only flows
    (`runGroupRefusal` in `ui-react/src/lib/flow-errors.ts`);
  - in Make run admin, a failed re-read after the remove or the add counts as "unknown",
    and the add-back as member still runs. If the add-back's re-read shows an admin (the
    admin add had worked), the answer is success;
  - the EM caches the GET answer for 30 seconds per token (keyed by a hash, cleared after
    any change) and limits reads and writes per token before any other work, besides the
    per-actor write limit;
  - the EM's read of the adapter's group name has its own timeout and refuses redirects
    (`adapterForward` gained opt-in options; other callers are unchanged);
  - `run_group_change` gained length checks on its text columns and a value check on
    `final_state`;
  - the adapter no longer puts Tapis's text in the error when creating a missing group
    fails; it goes to the server log instead;
  - runbook added: `docs/runbook-run-group-access.md`.

- 2026-12-08 (after the live Step 0 checks): the EM's unknown-username check is on by
  default (a 400 or 404 from the profile lookup is `RUN_GROUP_UNKNOWN_USER`), and the EM
  enforces the CKAN sysadmin guard rail for Make run admin (`RUN_GROUP_NOT_SYSADMIN`), reading
  `user_show` with the caller's token. On dev the EM's config comes from the deploy
  variable, not `config.json`, so the check's default lives in code.

## User feedback / decisions

- 2026-12-08: the user answered the review's open choices (above), then approved the
  spec ("ok build it"). Still open: whether to report the Tapis update bug upstream.
- Step 0: done 2026-12-08. The code and source checks, then S5, S10 and S11 live (S11 on
  a throwaway group, approved by the user: "you can do 1-3"). S12's live non-member text
  is still owed.
