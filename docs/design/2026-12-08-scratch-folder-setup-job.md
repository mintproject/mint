# Learn a new user's scratch folder without job history (#524, part 2)

## Status

**Approved**, 2026-12-08. The user approved the recommended answers to every open
question and asked to start.

- Rollout step 0 (the spike) ran on 2026-12-08: **rule B**, so the design stands (see
  Spike results). Step 1 (the code) is in progress.
- The public share (step 2) and the merge to develop (step 3) each still need their
  own go-ahead.

## Objective

A user who has never run a job on Lonestar6 (ls6) can get ready for their first run of
a flow or graph from inside DYNAMO, with one click. Today they get "could not find your
scratch folder on ls6: run any job there once", and MINT gives them no way to do that.

## User need

A new user's first run is the moment they try DYNAMO. In the usability walkthrough
on 2026-12-07 (issue #524), the user stopped at this point. Following the advice meant
finding a TACC portal and an app with the right queue, and it ended in a raw Tapis
error.

Part 1 (same branch) now warns before the run. That warning still has no way forward
for a user with no job history.

## Current code/system summary

- **Where runs stage their files.** A run of a flow or graph stages files at
  `tapis://ls6/<scratch root>/dynamo-runs/<run id>`. This happens in
  `_resolve_flow_staging`, and in `_resolve_input_staging` for composite input steps,
  whose system is the model's own `execSystemId`. Both are in
  `svo-adapter-service/app/main.py`.
- **How the root is learned.** Tapis Files cannot expand `$SCRATCH`, so
  `tapis.resolve_scratch_root` reads the root off the user's most recent jobs on the
  system. `execSystemExecDir` is `<scratch root>/tapis/<uuid>`.
  - The search filters on system, not status.
  - The root is cached per process with no expiry.
  - `_scratch_root_from_exec_dir` checks only for a leading `/` and a `/tapis/` segment.
- **The ls6 system.** Read with `GET /v3/systems/ls6` on 2026-12-08:
  - `rootDir /`;
  - `defaultAuthnMethod TMS_KEYS`;
  - `effectiveUserId` is the caller;
  - `jobWorkingDir HOST_EVAL($SCRATCH)/tapis/${JobUUID}`;
  - SINGULARITY runtime only;
  - queues include `development` (120 min max) and `vm-small`.
- **What the Tapis Jobs documentation says** about when the job directories exist:
  - "The execution and archive system directories are calculated before the submission
    response is sent".
  - Macros are "replaced by values at submission request time".
  - Validation makes sure "required paths are created on the execution system".
  - It does **not** say whether the submit response carries `execSystemExecDir`, or
    what a cancelled job keeps.
- **Assumption:** the scratch folder exists from the moment TACC creates the account,
  so only its path is unknown. The spike found it exists for wmobley; a fresh account
  is checked in the dev test.
- **Part 1.** `GET /run-prerequisites` reports `scratch_folder: missing` for a user
  with no job history. The UI then shows "Run any job on Lonestar6 once".
- **The Ensemble Manager forward.** The forward that reaches the adapter sets no timeout
  of its own. Any proxy in front of the pods may.

## Spike results (2026-12-08)

The user ran the spike as wmobley, who has ls6 keys, a job history and PT2050-DataX.
`tasclient_dsso` registered `dynamo-scratch-setup` 0.1.0 privately (HTTP 201) and
shared it with wmobley alone (HTTP 200).

- **(e) Systems, rule A:** `GET /v3/systems/ls6`, with and without
  `resolveEffectiveUser=true`, returns `jobWorkingDir` unexpanded
  (`HOST_EVAL($SCRATCH)/tapis/${JobUUID}`). The job stays.
- **(a) Submit, rule B:** the submit took 6.5 s and returned `PENDING` with
  `execSystemExecDir` already set to `/scratch/NNNNN/wmobley/tapis/<uuid>`. Every
  later read (+2, +5 and +10 s) gave the same path. The last segment of the root is
  the username, and the uuid is the submitted job's.
- **(b) The folder:** a Files listing of the root answered 200.
- **(c) Cancel:** the spike cancelled about 10 s after submit, when the job was
  already `RUNNING` (the `development` queue started it within 10 s). The cancel was
  accepted; at +3 s the job was still `RUNNING`, at +10 s `CANCELLED`, and the path
  was unchanged. History: PENDING, PROCESSING_INPUTS, STAGING_INPUTS, STAGING_JOB,
  SUBMITTING_JOB, QUEUED, RUNNING, CANCELLED.
- **(d) Search, rule C:** `/v3/jobs/search`, called as `resolve_scratch_root` calls
  it, returned the cancelled job with its path. No database table is needed.
- **(f)** not run: no account off PT2050-DataX was at hand.

**What follows.**
- The root is read from the submit response. The `get_job` poll stays as a fallback
  within the deadline.
- The adapter cancels straight after the submit, while the job is still `PENDING`,
  so in the normal case it never reaches Slurm. If the cancel misses, the job runs
  for seconds on one `development` node.
- The submit body carries only `-A <tapis_allocation>` in `schedulerOptions`, as the
  spike did. The TACC apptainer profile comes from the app's own FIXED option.
- Not covered by the spike: an account with keys but no job history, and one not on
  the allocation. Both are part of the dev test.

## Proposed design

The user sets up their Lonestar6 workspace **once, by a button** in the part 1 notice.
The adapter then submits a tiny setup job to ls6 as the user. It reads the scratch root
off the job, cancels the job, and caches the root. **Send Runs** does not change; it
finds the root in the cache or by the existing job search.

1. **A Tapis app, `dynamo-scratch-setup`**, in the portals tenant.
   - **Owner:** a service account, not a person (open question 2). It submits nothing
     itself.
   - **Job:**
     - `runtime SINGULARITY`;
     - `jobType BATCH`;
     - `execSystemId ls6`;
     - `dynamicExecSystem false`;
     - queue `development`.
   - **Limits:** `maxMinutes 1`, `nodeCount 1`, `coresPerNode 1`, and the same values
     as the maximums.
   - **Image:** `docker://busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662`
     (busybox 1.36, multi-arch index, read from Docker Hub on 2026-12-08).
   - **Command:** the image's default `sh`, which exits at once with no input in a
     batch job. There are no `appArgs`, no `fileInputs`, no `cmdPrefix` and no archive
     (`archiveOnAppError false`; the archive folder is the output folder on ls6, so
     nothing is copied).
   - **The definition** is `deploy/tapis/apps/dynamo-scratch-setup.json`.
   - **Version and sharing:** each version is published once and never edited; a change
     means a new version.
   - Shared publicly so every user can submit it. `maxJobsPerUser` is 2.
2. **`POST /run-prerequisites/scratch-folder`** on the adapter: the caller's own token,
   forwarded by the Ensemble Manager. It acts only on `settings.tapis_exec_system`. In
   order:
   1. **Off:** if `scratch_setup_enabled` is false, it answers 404 `SCRATCH_SETUP_OFF`.
   2. **Already known:** if the cache or the job search already knows the root, it
      returns that root and submits nothing.
   3. **Cool-down:** if this user failed in the last `scratch_setup_cooldown_seconds`
      (default 600), it answers 429. This counts failures and rejections, not
      successes.
   4. **Lock:** it takes an `asyncio.Lock` per (verified username, system), then
      re-checks the cache and the job search.
   5. **Check the app:** it reads the app at the pinned version. These must equal
      the expected values in code, or it answers 503 `SCRATCH_SETUP_UNAVAILABLE` and
      submits nothing:
      - owner, image, runtime and `jobType`;
      - exec system, queue and `execSystemExecDir`;
      - `cmdPrefix`;
      - limits;
      - no app or container arguments, environment variables or file inputs;
      - no scheduler option other than the TACC apptainer profile.
   6. **Submit:** it submits a fixed, minimal body: app id and version from settings,
      a name, a description naming DYNAMO and its purpose, and
      `parameterSet.schedulerOptions` with `-A <tapis_allocation>`. The TACC apptainer
      profile is the app's own FIXED option. No field comes from the request.
   7. **Read the root:** it reads `execSystemExecDir` from the submit response, or
      polls `get_job` within one total deadline (`scratch_setup_deadline_seconds`,
      default 20, below the request timeout). The spike found the path in the submit
      response, so the poll is a fallback.
   8. **Validate the root** with the rules below, then **cancel** the job (best effort,
      wrapped, never retried; a failed cancel is logged at WARN with the uuid). The
      root is read before the cancel.
   9. **Cache** the root for `scratch_root_ttl_seconds` (default 86400) and return
      `{system, system_label, root}`.
3. **Path validation**, applied to both this route and `resolve_scratch_root`:
   - the path is absolute, with no `..`, no empty segments, no `%`, no whitespace and
     no control characters;
   - the last segment equals the verified username;
   - for the setup job, the uuid after `/tapis/` equals the job the adapter submitted.

   A value that fails is never cached. The failure is logged. A `tapis://` URI built
   from the root percent-encodes each segment.
4. **Failure reasons.** These are 4xx/5xx with fixed-string messages plus the job uuid,
   never raw Tapis text:
   - `system_access_rejected`: the submit was refused for the user's login (the part 1
     pattern, shared as `tapis.login_refused(message)`);
   - `scratch_setup_unavailable`: the app is missing, unshared, disabled or not what
     the code expects, which is a deployment problem;
   - `scratch_setup_failed`: anything else, including the deadline passing with no
     root.
5. **Audit.** Each attempt writes one structured log record with:
   - the verified username, the system, and the app id and version;
   - the job uuid and the allocation;
   - the outcome (`ok`, `known`, `rejected`, `unavailable`, `failed`, `cancel_failed`)
     and the elapsed time.

   It never logs the token or the headers.
6. **Part 1 changes.**
   - `GET /run-prerequisites` adds `scratch_setup: "available" | "off"`. `ready`
     keeps its part 1 meaning (every check `ok`).
   - The UI notice, for `system_access: ok` with `scratch_folder: missing` and setup
     `available`, says:

     > We need to find your Lonestar6 scratch folder. Set it up once: DYNAMO submits a
     > one-minute job named dynamo-scratch-setup as you and cancels it straight away.

     with a **Set up my Lonestar6 workspace** button.
   - On success the notice re-checks and clears. On failure it shows the reason's
     message.
   - `flow-errors.ts` points the submit-time `no_job_history` message at the same
     button.
7. **Settings.** All have code defaults; a deploy changes only the switch:
   - `scratch_setup_enabled` **default false**. It is set true in
     `register_mint_stack.py` and by hand on the dev pod after the dev test, because a
     dev deploy is image-only.
   - `scratch_setup_app_id`, `scratch_setup_app_version` (exact, no "latest"),
     `scratch_setup_app_owner` and `scratch_setup_image`.
   - `scratch_setup_queue`, `scratch_setup_deadline_seconds`,
     `scratch_setup_cooldown_seconds` and `scratch_root_ttl_seconds`.
   - A semaphore caps concurrent setups per process at 4, so setups cannot starve the
     thread pool.

## Files likely affected

- `svo-adapter-service/app/tapis.py`:
  - `set_up_scratch_root`, `validate_scratch_root` and `login_refused`;
  - the TTL and validation in `resolve_scratch_root`;
  - a wrapped cancel.
- `svo-adapter-service/app/main.py`: the new route, its lock, cool-down and semaphore,
  and `scratch_setup` on `/run-prerequisites`.
- `svo-adapter-service/app/config.py`: the settings above.
- `svo-adapter-service/tests/test_scratch_setup.py` (new), plus updates to
  `test_run_prerequisites.py` and `test_input_stage.py`.
- `svo-adapter-service/docs/api.md`.
- `deploy/tapis/apps/dynamo-scratch-setup.json` (new) and a register-and-share step
  beside `deploy/tapis/register_mint_stack.py`, which also sets the switch.
- `mint-ensemble-manager/src/api/api-v1/services/adapterAllowlist.ts`: add
  `POST /run-prerequisites/scratch-folder`, with its test.
- `ui-react/src/lib/run-prerequisites.ts`, `RunPrerequisitesNotice.tsx` and
  `flow-errors.ts`, with their tests.

## API/schema changes

- **New:** `POST /run-prerequisites/scratch-folder`.
  - 200 `{system, system_label, root, outcome: "ok" | "known"}`.
  - 403 `system_access_rejected`.
  - 404 `SCRATCH_SETUP_OFF`.
  - 429 when cooling down.
  - 502 `scratch_setup_failed`.
  - 503 `scratch_setup_unavailable`.
  - 401 without a token Tapis accepts.
- **Changed:** `GET /run-prerequisites` gains `scratch_setup`. When `system_access` is
  `rejected`, the scratch check stays `not_checked`, and `scratch_setup` is reported
  but the UI does not offer the button.
- **Reasons on the staging 422s:** unchanged (`not_signed_in`, `no_job_history`), and
  documented as the full list. Clients treat any other value as unexplained.
- **Database:** no change. The spike confirmed that the job search finds a cancelled
  setup job (rule C did not apply).

When the notice offers the button:

| system_access | scratch_folder | scratch_setup | Notice |
|---|---|---|---|
| rejected | not_checked | any | access warning (part 1), no button |
| ok or unknown | missing | available | setup message and button |
| ok or unknown | missing | off | part 1 "run any job" message |
| any | ok | any | nothing about the folder |

## Data flow

```
Build the run / Review & run: GET /run-prerequisites -> scratch_folder missing, setup available
User presses "Set up my Lonestar6 workspace"
  UI -> EM /v1/adapter/run-prerequisites/scratch-folder -> adapter (user's token)
    cache / job search: nothing -> cool-down ok -> asyncio.Lock(user, ls6) -> re-check: nothing
    GET /v3/apps/dynamo-scratch-setup/<version>         check owner, image, limits
    POST /v3/jobs/submit (fixed body, -A <tapis_allocation>)        [as the user]
      Tapis evaluates HOST_EVAL($SCRATCH)
    <- execSystemExecDir = /scratch/NNNNN/<user>/tapis/<uuid>    (or poll get_job)
    validate -> POST /v3/jobs/<uuid>/cancel (best effort) -> cache root (24 h)
  <- 200 {root}
UI re-checks -> scratch_folder ok -> notice clears
Send Runs -> ... _resolve_flow_staging -> cache or job search -> root   (unchanged)
```

## Risks and tradeoffs

- **The design depends on two Tapis behaviours.** The path must be known before Slurm
  runs anything, and the job search must find a cancelled job. The spike confirmed
  both on 2026-12-08, for an account with a job history. A Tapis change to either
  would bring back `scratch_setup_failed` or `no_job_history`, not a wrong path.
- **Charge.** The setup job is charged to `tapis_allocation` (PT2050-DataX), as the
  user, like their runs. `development` starts jobs within seconds, so a missed cancel
  means the job runs; the most it costs is one node-minute. Some users are not yet on
  the allocation: Slurm refuses the job, and whether the path is still learned is
  checked in the dev test.
- **The user sees a cancelled `dynamo-scratch-setup` job in their Tapis history,**
  visible in other TACC portals. The notice says so before they press the button. The
  job description names DYNAMO.
- **A public app runs as every user who presses the button.** The mitigations: a
  service-account owner, versions never edited, a digest-pinned image, limits capped at
  1, and the adapter checking the definition before every submit.
- **Two adapter pods can each submit a setup job for the same user at the same moment.**
  The lock and cache are per process, so this is accepted: the cost is one extra
  cancelled job.
- **One extra click.** This was chosen over doing it inside Send Runs. That would put
  a Tapis submit, its SSH call to evaluate the path, and a poll inside a request with
  no timeout budget at the Ensemble Manager forward, and would mix with submit retries
  and idempotency keys.
- **A slow first submit** (cold SSH, TMS key creation) can pass the deadline. The user
  then sees `scratch_setup_failed` and can press again after the cool-down. The job is
  still cancelled.

## Alternatives considered

- **Do it automatically inside Send Runs** (the first draft). No click, but it carries
  the timeout, retry and consent problems above. Rejected after review. The backend is
  the same, so the decision can be revisited.
- **Look up the path from TAS** (TACC's accounting system's `homeDirectory`, as TACC
  portals do). It would be instant, with no job and no charge. But it needs a TAS
  service credential (a new secret) and relies on the `/scratch/{tasdir}` convention.
  No repo here uses TAS. This is the fallback if the spike fails.
- **A per-user Tapis system with `rootDir HOST_EVAL($SCRATCH)`.** Tapis allows that only
  when `effectiveUserId` is static. Not possible.
- **Have Tapis Jobs stage a run's inputs into the job's own folder,** so no scratch path
  is needed. It removes the problem completely, but redesigns how flows gather files.
  Deferred.
- **Read the expanded `jobWorkingDir` from the Systems service.** Part of the spike:
  it is a read, and if Tapis returns the macro expanded, it replaces the job.
- **Guess `/scratch/NNNNN/<user>`.** `NNNNN` cannot be known without the user's TACC
  record.

## Test plan

- **Unit tests, with Tapis mocked:**
  - the root is taken from the submit response, or from a poll within the deadline;
  - the deadline passing with no root gives `failed`, and the job is still cancelled;
  - the cancel always runs and an exception in it is caught;
  - a login refusal gives `rejected`;
  - an app that is wrong or missing gives `unavailable` and nothing is submitted;
  - the submit body is fixed;
  - the token appears in no log record.
- **Validation:**
  - traversal, empty segments, `%` and a wrong last segment are refused;
  - a different job uuid is refused;
  - a refused value is never cached;
  - the existing `resolve_scratch_root` refuses the same values.
- **Route:**
  - a known root submits nothing;
  - two concurrent calls in one process submit once (the re-check inside the lock);
  - the cool-down after a failure gives 429;
  - off gives 404;
  - `GET /run-prerequisites`, the dry run and `/workflows/submit` never submit a setup
    job.
- **Ensemble Manager:** the allowlist forwards `POST /run-prerequisites/scratch-folder`
  and still refuses `GET` on it.
- **UI:**
  - the button shows only per the table;
  - a success re-checks and clears the notice;
  - each reason shows its message;
  - `no_job_history` at submit points at the button.
- **Live:** step 0, then on dev with a fresh account that has ls6 keys and no job
  history.

## Documentation plan

`svo-adapter-service/docs/api.md`:
- the new route, its responses and its reasons;
- the settings and the kill switch, and the manual pod step;
- the cancelled job in the user's history.

A note in the app definition says what it is for, and that it must never be edited in
place.

## Rollout/rollback plan

0. **Spike (needs approval: Tapis writes).**
   - Register the app privately (owner as decided in open question 2).
   - As wmobley, who has ls6 keys and is on PT2050-DataX, submit it once and record:
     - (a) `execSystemExecDir` in the submit response, and if absent, at +2 s and
       +10 s;
     - (b) whether the directory exists, using a Files listing of the root;
     - (c) the job's status and exec dir after an immediate cancel, and whether the job
       ran;
     - (d) whether `/v3/jobs/search` (as `resolve_scratch_root` calls it) returns the
       cancelled job with its exec dir, with no cache;
     - (e) whether `GET /v3/systems/ls6` returns `jobWorkingDir` expanded for the
       caller;
     - (f) if an account not on PT2050-DataX is available: whether the path is still
       learned.

   **Rules:**
   - **A.** If (e) expands the path, use that read and drop the job.
   - **B.** If (a) has the path at submit or within the deadline, and (c) keeps it,
     proceed as designed.
   - **C.** If (d) misses the cancelled job, persist the root per user in Hasura. That
     adds a table and a spec update.
   - **D.** If the path appears only after Slurm runs the job, stop. Go to TAS or the
     Jobs-staging redesign.

   The results are recorded in this spec.
1. **Code.** On a branch, with tests, in one draft PR.
2. **Share the app publicly** (needs approval, after the image digest and version are
   pinned).
3. **Merge to develop and deploy to dev** only on your go-ahead. Set the switch on the
   dev pod by hand, then test with a fresh account.

**Rollback:** set `SVO_ADAPTER_SCRATCH_SETUP_ENABLED=false` on the adapter pod (by
hand: a dev deploy does not apply env). The button disappears and the part 1 message
returns. Disable or unshare the app too. A job that ran leaves only
`$SCRATCH/tapis/<uuid>` with a log, which is harmless.

## Open questions

1. **A button (recommended after review), or automatically inside Send Runs?**
   Automatic saves a click. It risks a timeout at the Ensemble Manager forward and
   writes a job the user did not ask for by name.
2. **Who owns the app?** Recommended: a service account such as `tasclient_dsso` (the
   account in `modflow-suite/.env`), so the app does not depend on one person's
   access.
3. **Queue: `development` (recommended) or `vm-small`?** `development` has a short
   limit and starts fast, and cancelling is easy. `vm-small` may charge less per
   minute, but its limits for apptainer jobs are unconfirmed.
4. **Is one cancelled setup job in each new user's history acceptable,** given the
   notice says so before they press the button?

## Decisions

- 2026-12-08: TAS and per-user systems are rejected for now (see Alternatives).
- 2026-12-08, after review: the setup moved from inside Send Runs to an explicit
  route, pending open question 1.
- 2026-12-08, after review: setup is limited to `tapis_exec_system` (ls6); other
  systems keep `no_job_history`.
- 2026-12-08, after review: the app is hardened (service owner, digest-pinned image,
  limits of 1, definition checked before submit). The learned path is validated in
  both paths.
- 2026-12-08, after review: the kill switch defaults to off until the dev test passes.
- 2026-12-08, after review: `ready` keeps its part 1 meaning; the button state comes
  from a new `scratch_setup` field.
- 2026-12-08, spike: rule B applies (path in the submit response, kept after cancel,
  found by the job search). No Hasura table. The submit body carries only `-A`; the
  apptainer profile stays in the app. The app check also covers the queue,
  `execSystemExecDir`, arguments, environment variables, file inputs and scheduler
  options.
- 2026-12-08, while coding:
  - Path validation is an allowlist: each segment is letters, digits, `.`, `_` and `-`.
    That covers every refusal listed above, and leaves nothing to percent-encode in a
    `tapis://` URI.
  - The switch is carried like the front-door switch: `register_mint_stack.py` passes
    `SVO_ADAPTER_SCRATCH_SETUP_ENABLED` only when it is set, so a redeploy never flips
    a hand-set pod. It is not hard-coded to true.
  - A missed cancel is recorded as `cancelled: false` in the `scratch_setup` log
    record, plus a WARN line with the uuid, not as a separate outcome.
  - The register-and-share step is `deploy/tapis/register_scratch_setup_app.py`. It is
    read-only without `--apply`, and refuses a registered version that differs from
    the file.
  - The UI keeps a setup error through the quiet re-check on window focus. It clears
    on a new attempt or when the user presses Check again.
- 2026-12-08, security review of the code (no critical or high findings):
  - The app check now also covers runtime options, the input, output and archive
    folders, the archive filter, MPI command, memory (100 MB at most) and notification
    subscriptions, and fails closed on a record it cannot read. The register script
    compares the same fields, has a fixed owner, and sends the password only to an
    https `*.tapis.io` URL.
  - The per-user cool-down and lock tables, and the root cache, are pruned past a size
    limit.
  - Accepted and documented: the lock and cool-down are per process; the app is read
    and submitted in two calls (an in-place edit between them is not seen); a request
    can take about 40 s in the worst case; a root learned from the user's own job
    history is limited by shape, not by a `/scratch/` prefix (it only affects that
    user's own staging, and Tapis acts as that user).

## User feedback / decisions

- 2026-12-08: the user asked to start part 2 after part 1. Contact for access:
  dso@tacc.utexas.edu (applied to part 1).
- 2026-12-08: the user approved every recommendation:
  1. a button, not automatic inside Send Runs;
  2. a service account owns the app: `tasclient_dsso`;
  3. queue `development`;
  4. one cancelled setup job in each new user's history is acceptable, with the
     notice.

  They also asked to commit and merge part 1 (PR #528) and start part 2.
