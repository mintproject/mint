---
name: verify-piece-owner-credentials
description: Model-check (TLA+/TLC) the piece owner credential in svo-adapter-service against the runs that bind it. Use when a change touches the replace, delete, revoke or purge of a piece_owner secret, the submit or resume that binds one, or the step secret fetch (secrets.py, piece_secrets.py, the /piece-secrets routes, INSERT_RUN in submit_workflow or _start_second_segment, poller.sweep_superseded_secrets, the SQL functions of migration 1771300000057).
---

# Verify the piece owner credential

## The promises

A piece owner stores a GitHub token for a private repository (scope `piece_owner`,
design D6 in `docs/design/2026-12-08-owner-credentials-for-flow-pieces.md`). Other
people's flow runs bind one version of it at submit and fetch it at step time. The
owner can replace, delete or revoke it at any time. No lock or transaction joins these
Hasura calls, so they interleave. Only the purge and the plain delete are one call each,
which locks out a new run row while it checks and deletes.

| Invariant | Promise | Harm when broken |
|---|---|---|
| `ReplaceKeepsBoundVersion` | A replacement never takes away the version that another person's run bound. | The run fails with `SECRET_REMOVED`, and the owner did nothing wrong. |
| `DeleteWaitsForRuns` | A plain delete is refused while any run is bound. | A run fails with `SECRET_REMOVED`, and the owner was told nothing used it. |
| `RevokeCutsOff` | After a revoke finishes, no step fetch gets the value. | A leaked token stays in use after the owner stopped it. |

## Run the check

From the repo root:

```sh
.claude/skills/verify-piece-owner-credentials/scripts/check.sh     # TLC, about 30 s
.claude/skills/verify-piece-owner-credentials/scripts/replay.sh    # the bug paths on the real code, about 10 s
```

- `check.sh` runs TLC once per (variant, invariant) and prints `ok` when the verdict
  equals the table in the script. It needs `java` 11 or later on PATH, or `$JAVA`, or a
  running Docker daemon (image `eclipse-temurin:21-jre`). It downloads
  `tla2tools.jar` v1.7.4 once into `~/.cache/mint-tla` and checks its sha256.
- Default bounds: 2 runs, 3 versions. For a wider check, run
  `RUNS='{r1, r2, r3}' MAX_VERSION=4 scripts/check.sh` (about 10 min).
- `replay.sh` runs `replay/test_replay_piece_owner_races.py` with `uv` against the
  in-memory store (`SVO_ADAPTER_DEMO_MODE`). It reuses the helpers of
  `svo-adapter-service/tests/test_piece_owner_secrets.py`.
- Exit 0 means every verdict is as expected. `CHANGED` means a verdict moved. Read the
  trace that the script prints under it.

Read every TLC result with the `/statechart` skill: run it on
`model/PieceOwnerCredential.tla` with `model/PieceOwnerCredential.cfg`. It tells each
violation as its shortest path in plain words. The model has more than 500 states, so
`/statechart` draws the bug paths only. Give it `model/view.mjs` as the view: it tells
each state in words (Alice's run, Bob's token, the purge). The `code` variant has no bug
path; to see the paths of F1 and F2, set `Variant = "before_fix"` in a copy of the
config. After the first break, `/statechart` stops each rerun at 100,000 states and does
not check `RevokeCutsOff`. To check it there, use a copy of the config with only
`TypeOK` and `RevokeCutsOff`. `scripts/check.sh` checks each invariant by itself.

## Closed findings

**F1 (`ReplaceKeepsBoundVersion`) and F2 (`DeleteWaitsForRuns`).** Both failed on the
code before the fix. A submit binds a version in `piece_secrets.resolve`, and
`INSERT_RUN` writes the run row later. In that window the purge, or the plain delete,
checked for bound runs, found none, and deleted the version. The step fetch then got
`409 SECRET_REMOVED`.

The fix has three parts:

1. The purge and the plain delete each check and delete in one call. These are the SQL
   functions `adapter.purge_superseded_secret_versions` and `adapter.delete_unbound_secret`
   (migration `1771300000057_piece_owner_atomic_purge`). Each takes
   `LOCK TABLE adapter.workflow_run IN SHARE MODE` first, so it waits for a run row that
   is being written and holds new ones until it commits.
2. The purge keeps a version that is still live. Between `_retain` and `UPDATE_SECRET`,
   the retained copy is not superseded yet.
3. The submit and the resume read each bound version again right after `INSERT_RUN`. If
   the version is gone, the run fails with `409 PIECE_OWNER_CREDENTIAL_CHANGED` before
   Tapis gets it.

The `before_fix` variant keeps the old code in the model, and both invariants must
still fail on it. `replay.sh` runs both paths, and the order that only part 2 catches.

## Coverage

Sync commit: `e51971bac43d3ce884b0cd56a89bc8269bfc958a` (2026-12-17). At this commit the
model describes the code below. Paths are in `svo-adapter-service/app/`.

| Model action | Code |
|---|---|
| `Resolve` | `main.py` `_bind_flow_secrets_and_check_conflict` -> `_resolve_flow_secrets` -> `piece_secrets.resolve` -> `find_row` -> `secrets.FernetSecretStore.find` |
| `InsertRun` | `main.py` `submit_workflow` (`INSERT_RUN`, status `submitting`); `_start_second_segment` for a resume |
| `Recheck` | right after each `INSERT_RUN`: `piece_secrets.check_still_readable` -> `FernetSecretStore.readable` (`SECRET_VERSION_KEPT`) |
| `FetchLive`, `FetchOld` | `main.py` `fetch_step_secrets` -> `FernetSecretStore.get` (`GET_SECRET`, then `GET_SECRET_VERSION`) |
| `EndRun` | the poller, or `poller.reconcile_open_runs`, moves the status out of `submitting`/`running` |
| `ReplFind`, `ReplRetain`, `ReplUpdate` | `main.py` `put_piece_owner_secret` -> `FernetSecretStore.put` (`find`, `_retain`, `UPDATE_SECRET`) |
| `PurgeList`, `PurgeCheck` | `secrets.purge_superseded`: one call, `PURGE_SUPERSEDED_SECRET_VERSIONS` (SQL function `adapter.purge_superseded_secret_versions`), called by `put_piece_owner_secret` and `poller.sweep_superseded_secrets`. The model checks and deletes one version per step, which allows more orders than the one call. `PurgeDelete` is `before_fix` only. |
| `DelCheck` | `main.py` `delete_piece_owner_secret` (`revoke=false`): after reconcile, `FernetSecretStore.delete_unbound`, one call, `DELETE_UNBOUND_SECRET` (SQL function `adapter.delete_unbound_secret`). `DelRow` and `DelVersions` are `before_fix` only. |
| `RevStart`, `RevRow`, `RevVersions` | the same route with `revoke=true` |
| `Active(r)` | `ACTIVE_RUNS_BOUND` in `hasura.py`: status in `submitting`, `running` |

## Does a change touch this?

Run `git diff <sync commit> -- svo-adapter-service/app/secrets.py
svo-adapter-service/app/piece_secrets.py svo-adapter-service/app/hasura.py` and look at
`main.py` and `poller.py` for the functions in the table. A change touches the model
when it does one of these:

- adds, removes or reorders a Hasura call in a row of the table;
- changes the lock of the two SQL functions of migration `1771300000057`, or what they
  keep;
- puts an await between two calls that the model joins in one action;
- changes which run statuses count as active, or which runs `ACTIVE_RUNS_BOUND` finds;
- changes what `get` reads, or what the purge, delete or revoke deletes;
- adds a new caller of `purge_superseded`, `store.delete` or `INSERT_RUN` with bindings.

A change to the step credential HMAC, the trust rules in `check_at_fetch`, expiry, or
the UI does not touch the model.

## After a change

1. Edit the model action that describes the changed code, so that each action is again
   one Hasura call. Keep the `code` variant equal to the code. Do not weaken an
   invariant to make it pass.
2. Run `scripts/check.sh` and `scripts/replay.sh`.
3. When a verdict changes, decide which case it is:
   - **A real bug.** TLC prints a path. Replay it on the code: add a test to
     `replay/` that injects the steps in the same order, as the existing tests do with
     `_between_resolve_and_insert`. If the test reproduces it, report it with the path
     in the code's words.
   - **A modeling error.** The path has a step that the code cannot take, or the label
     of a result is wrong. Fix the model, and say what you fixed.
   - **An intended fix.** When a change fixes a finding, the `code` variant must now
     pass. Keep the old behaviour as a variant that still fails, as `before_fix` does.
     Change the expected verdicts in `scripts/check.sh` and `scripts/replay.sh`, and add
     the finding to "Closed findings".
4. Move the sync commit forward only after the model describes the code at the new
   commit. Write the new full commit hash and its date above.

## Scope

- Verified: every order of the actions above, for 2 runs and 3 versions (also checked
  once with 3 runs and 4 versions, same verdicts).
- Assumed: each Hasura call is atomic. For the purge and the delete, the lock in the
  SQL functions makes the check and the delete one step against a run's insert. The
  owner's own runs are left out (`_refuse_while_own_run`): the runs in the model belong
  to other people. The plan's recorded version is left out: it only adds refusals. One
  credential row; a new row after a delete is left out. One purger stands for the PUT
  route and the poller.
- Not covered: the trust and approval checks in `check_at_fetch`, expiry, the step
  credential HMAC, the issue claim (`ISSUE_STEP_SECRETS_IF`), the log scrubber, Tapis,
  and two replacements at the same time.
- `RevokeCutsOff` counts a fetch that starts after the revoke finished. A fetch that
  read the row just before the revoke can still return the value.
