---
name: verify-piece-owner-credentials
description: Model-check (TLA+/TLC) the piece owner credential in svo-adapter-service against the runs that bind it. Use when a change touches the replace, delete, revoke or purge of a piece_owner secret, the submit or resume that binds one, or the step secret fetch (secrets.py, piece_secrets.py, the /piece-secrets routes, INSERT_RUN in submit_workflow or _start_second_segment, poller.sweep_superseded_secrets).
---

# Verify the piece owner credential

## The promises

A piece owner stores a GitHub token for a private repository (scope `piece_owner`,
design D6 in `docs/design/2026-12-08-owner-credentials-for-flow-pieces.md`). Other
people's flow runs bind one version of it at submit and fetch it at step time. The
owner can replace, delete or revoke it at any time. No lock or transaction joins these
Hasura calls, so they interleave.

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
each state in words (Alice's run, Bob's token, the purge). After the first break,
`/statechart` stops each rerun at 100,000 states and does not check `RevokeCutsOff`.
To check it there, use a copy of the config with only `TypeOK` and `RevokeCutsOff`
(about 137,000 states, it holds). `scripts/check.sh` checks each invariant by itself.

## Open findings (expected to fail)

Both are real. `replay.sh` reproduces each one on the real code as `409 SECRET_REMOVED`.

**F1 – `ReplaceKeepsBoundVersion` fails.** The submit binds a version, and the run row
comes later. A purge in that window deletes the version.

1. Alice submits. `piece_secrets.resolve` binds version 1.
2. Bob replaces the token. `FernetSecretStore.put` retains version 1 and makes version 2 live.
3. `purge_superseded` (the PUT route or the poller) finds no active run bound to
   version 1 and deletes it.
4. `submit_workflow` writes Alice's run with `INSERT_RUN`, bound to version 1.
5. The step fetch reads version 2 live, then finds no version 1: `SECRET_REMOVED`.

A second order also fails: the purge runs between `_retain` and `UPDATE_SECRET`, while
version 1 is still live. A check after `INSERT_RUN` alone does not catch that order.

**F2 – `DeleteWaitsForRuns` fails.** Same window. Alice submits and binds version 1.
Bob's delete finds no active run and passes its check. `INSERT_RUN` writes Alice's run.
`DELETE_SECRET` removes the row. The step fetch gets `SECRET_REMOVED`.

The `fixed` variant is a candidate fix, and all three invariants hold on it. It needs
three changes together: the purge checks and deletes in one SQL statement, the purge
keeps a version that is still live, and the submit reads the bound version again after
`INSERT_RUN` (and fails the run before Tapis when it is gone). The delete also checks
and deletes in one statement. The model does not prove that a real fix is atomic; it
assumes so.

## Coverage

Sync commit: `e51971bac43d3ce884b0cd56a89bc8269bfc958a` (2026-12-17). At this commit the
model describes the code below. Paths are in `svo-adapter-service/app/`.

| Model action | Code |
|---|---|
| `Resolve` | `main.py` `_bind_flow_secrets_and_check_conflict` -> `_resolve_flow_secrets` -> `piece_secrets.resolve` -> `find_row` -> `secrets.FernetSecretStore.find` |
| `InsertRun` | `main.py` `submit_workflow` (`INSERT_RUN`, status `submitting`); `_start_second_segment` for a resume |
| `FetchLive`, `FetchOld` | `main.py` `fetch_step_secrets` -> `FernetSecretStore.get` (`GET_SECRET`, then `GET_SECRET_VERSION`) |
| `EndRun` | the poller, or `poller.reconcile_open_runs`, moves the status out of `submitting`/`running` |
| `ReplFind`, `ReplRetain`, `ReplUpdate` | `main.py` `put_piece_owner_secret` -> `FernetSecretStore.put` (`find`, `_retain`, `UPDATE_SECRET`) |
| `PurgeList`, `PurgeCheck`, `PurgeDelete` | `secrets.purge_superseded` (`LIST_SECRET_VERSIONS`, `active_runs_bound`, `DELETE_SECRET_VERSION`), called by `put_piece_owner_secret` and `poller.sweep_superseded_secrets` |
| `DelCheck`, `DelRow`, `DelVersions` | `main.py` `delete_piece_owner_secret` (`revoke=false`): `active_run_rows_bound` after reconcile, then `FernetSecretStore.delete` |
| `RevStart`, `RevRow`, `RevVersions` | the same route with `revoke=true` |
| `Active(r)` | `ACTIVE_RUNS_BOUND` in `hasura.py`: status in `submitting`, `running` |

## Does a change touch this?

Run `git diff <sync commit> -- svo-adapter-service/app/secrets.py
svo-adapter-service/app/piece_secrets.py svo-adapter-service/app/hasura.py` and look at
`main.py` and `poller.py` for the functions in the table. A change touches the model
when it does one of these:

- adds, removes or reorders a Hasura call in a row of the table;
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
   - **An intended fix.** When a change fixes F1 or F2, the `code` variant must now pass.
     Change the expected verdict in `scripts/check.sh` and `scripts/replay.sh`, and
     update "Open findings".
4. Move the sync commit forward only after the model describes the code at the new
   commit. Write the new full commit hash and its date above.

## Scope

- Verified: every order of the actions above, for 2 runs and 3 versions (also checked
  once with 3 runs and 4 versions, same verdicts).
- Assumed: each Hasura call is atomic. The owner's own runs are left out
  (`_refuse_while_own_run`): the runs in the model belong to other people. The plan's
  recorded version is left out: it only adds refusals. One credential row; a new row
  after a delete is left out. One purger stands for the PUT route and the poller.
- Not covered: the trust and approval checks in `check_at_fetch`, expiry, the step
  credential HMAC, the issue claim (`ISSUE_STEP_SECRETS_IF`), the log scrubber, Tapis,
  and two replacements at the same time.
- `RevokeCutsOff` counts a fetch that starts after the revoke finished. A fetch that
  read the row just before the revoke can still return the value.
