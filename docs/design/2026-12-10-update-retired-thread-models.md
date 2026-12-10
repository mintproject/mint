# Update a retired model on a thread

Status: Implemented 2026-12-10 on feat/update-retired-models (approved revision 2; build deviations under Decisions)
Date: 2026-12-10

## Problem

When a flow (or model) is replaced in the catalog, the old configuration is retired by
setting `modelcatalog_configuration.valid_until`. A thread that already uses it keeps it
(`ui-react/src/lib/retired-configurations.ts`). Pickers hide it, and the Run map, Models step
and MintModels page show a "Retired" badge. Nothing tells the user what replaced it, and
nothing moves the thread over.

Today the only way across is to remove the model and add the new one. That runs
`SetThreadModels` (`ui-react/src/graphql/generated/modeling.ts`), which deletes the old
`thread_model` row together with its executions, execution summary, data bindings
(`thread_model_io`) and settings (`thread_model_parameter`), then inserts a fresh row. The
user redoes every binding, setting and graph link, and the thread view loses the model's run
history. On 2026-12-09 three sensemaking threads needed this after one library release.

## Goal

A thread model that is retired and has a named replacement shows an **Update** button. One
click shows what will change. A second click moves the thread to the replacement. Data
bindings, settings, graph links and run history are kept wherever they still fit.

## Non-goals

- Updating threads automatically, without a click. Automatic updates stay out of scope until
  there is a trust rule for them. The successor link alone is not enough to move someone's
  thread without asking.
- Following piece revisions inside a flow. A flow pins its pieces; a new piece revision
  arrives through a new flow version, which this design then offers.
- Picking an arbitrary replacement for a retired model that names none. See Alternatives.
- Changing how retirement itself works (`valid_until` stays the switch).

## Alternatives considered

- **Make the existing remove-and-add swap keep state, with no catalog change.** The hard part
  of this feature, mapping bindings, settings and links onto the new version, is the same
  either way. The swap still needs the user to know which configuration replaced which, and
  today nothing records that. `replaced_by` costs one column and one permission, and it lets
  the UI offer the update instead of asking the user to find it. The update route below
  *is* the state-preserving swap. A later "Update to…" picker for models with no named
  successor can reuse it unchanged.
- **Infer the successor from sibling configurations.** New flow versions are siblings under
  one software version, so this would work for the sensemaking flows. It is wrong elsewhere:
  one MODFLOW software version holds several unrelated configurations.
- **Publish new flow versions into the same configuration id.** Configuration ids are
  immutable URIs, and executions record the configuration they ran. Rewriting a configuration
  would make old runs claim a version they did not run.

## Design

### 1. The catalog records the successor

New nullable column `modelcatalog_configuration.replaced_by` (text, self-FK to
`modelcatalog_configuration.id`, `ON DELETE SET NULL`, `CHECK (replaced_by <> id)`).

Rules for a valid successor, enforced by the catalog API on every write, and checked again by
the ensemble manager when it resolves a chain:

- The successor has the same owner (`owner_username`) as the retired configuration.
- The successor belongs to the same software as the retired configuration (a setup's software
  is its parent configuration's).
- A database trigger enforces both rules as well, so a direct GraphQL write cannot skip them.

How it gets set:

- `POST /flows` (`model-catalog-api/src/flows.ts`) accepts an optional `replaces:
  <configuration id>`. In the same mutation that inserts the new flow, and with the caller's
  token, it sets the old row's `valid_until` to yesterday and its `replaced_by` to the new id.
- The configuration PUT accepts `replaced_by`, so a plain model can name a successor too, and
  so already-retired rows can be backfilled.
- Hasura: `replaced_by` joins `valid_until` in the `modelcatalog_configuration` update
  permission, which is already limited to the owner or a catalog admin. It is readable by
  every role that can read the table.

Chains: `A → B → C`, where B was retired later. The update target is the first configuration
along the chain that is not retired. The walk stops after 10 hops or on a repeat. It also stops
at a hop the caller cannot read, or that breaks the owner and software rule. In each case no
update is offered.

### 2. How state maps onto the new version

New flow versions get entirely new ids for their inputs, settings and outputs.
`buildRows` in `flows.ts` derives every id from the new configuration id. So nothing matches
by id, and the plan builder matches as follows:

| What | Matched by | On no match |
|---|---|---|
| Settings (`thread_model_parameter`) | Setting name (the parameter label is the setting name) | Dropped and listed. A matched value that the new parameter's type or allowed values reject falls back to the default and is listed. |
| Data inputs (`thread_model_io`) | Exact input label. If the label doesn't match, the standard variable, but only when exactly one input on each side has it. | Dropped and listed. |
| Graph links into the node (`to.input`, `to.setting`) | The same input and setting matches as above | Dropped and listed. |
| Graph links and edits on the node's outputs | The output's `output_id` and step from the flow's `outputs_json`, never its position | Dropped and listed. |

Matching is case-sensitive. Any tie, meaning two candidates for one slot, leaves the slot
unmatched and lists it. A variable-only match, or a change of type, is marked
**check this**. The user must tick each marked item before Update is enabled.

### 3. The ensemble manager performs the update

New routes on the threads router:

```
GET  /v1/threads/{id}/models/{thread_model_id}/update
POST /v1/threads/{id}/models/{thread_model_id}/update
     body: { "to": <configuration id>, "plan_hash": <from the preview> }
```

The GET writes nothing. It returns
`{ from, to, to_owner, to_pieces[], kept[], dropped[], defaulted[], check[], needs[], new_secrets[], plan_hash }`.
It returns `{ update: null }` when there is no readable, valid successor.

- `needs` lists required inputs or settings on the target that nothing fills yet.
- `new_secrets` lists saved-credential names the target asks for that the current version did
  not. The dialog asks the user to confirm these explicitly.

The POST, with the caller's token for every read and write:

1. Loads the `thread_model` row by `id = thread_model_id AND thread_id = id`. It answers 404
   when the row is missing or belongs to another thread, and checks that the caller can write
   the thread.
2. Resolves the chain again and checks that `to` is its end. It also checks that the target
   exists, is readable and passes the successor rules; otherwise it answers 409
   `UPDATE_TARGET_CHANGED` or 403.
3. Refuses with 409 `THREAD_RUN_ACTIVE` when the thread has an open run. It uses the existing
   `openRun` and `openGraphHolding` checks (`graphExecution.ts`), which cover both
   single-flow and graph runs. A stalled run counts as open: the user cancels it first. The
   gap between this check and the write is accepted. A run that starts inside it ran
   against the old version, which its own records already show.
4. Rebuilds the plan from current state and refuses with 409 `PLAN_CHANGED` when its hash
   differs from `plan_hash`. This catches a binding or setting edited in another tab after the
   preview.
5. Writes everything in **one Hasura mutation**:
   - Updates `thread_model.modelcatalog_configuration_id` in place, so `thread_model.id`
     and the thread's past executions stay. The legacy `model_id` column is kept consistent;
     see implementation checks.
   - Deletes and re-inserts the `thread_model_io` and `thread_model_parameter` rows. Their
     keys include the slice or value, so they cannot be updated in place. Their FKs are
     deferrable, so one transaction works.
   - Deletes the model's `thread_adapter_plan` rows; the next plan builds fresh ones.
   - Resets the model's `thread_model_execution_summary` counts, which describe the old
     version's runs. The executions themselves stay.
   - Sets `thread.graph_json` to the rewritten graph: the node's `model_id`, remapped links,
     and edits re-signed with the existing `stampEdits` helper. The `where` clause carries the
     graph's current `updated_at`, so a concurrent graph save makes the mutation affect no row.
     The route then answers 409 `PLAN_CHANGED`. A thread with no saved graph skips the graph
     part.
   - Inserts a `thread_provenance` row with a new `UPDATE_MODEL` event that records the
     actor, the from and to ids, and the dropped list.
6. After the write, runs the adapter's check-only plan, as `saveGraph` does, and returns its
   gaps. A graph with gaps is a valid saved state, so nothing is rolled back. The user sees
   what still needs filling.

All writes are one transaction, so there is no compensation step.

### 4. Run history, reuse and summaries after an update

- Every execution keeps its own `modelcatalog_configuration_id`, and graph run records keep
  the `model_id` they ran with. History therefore names the version that actually ran.
  `runHistoryService.ts` already reads the configuration per execution.
- Reuse (`reuse_policy: if_identical`) compares `node.key=node.model_id`. After an update the
  node's `model_id` is new, so no old-version result is reused. That is intended.
- UI result views must label each execution with its own configuration, not the thread
  model's current one. See implementation checks.

### 5. The UI offers it

- `useRetiredConfigurationIds` also reads `replaced_by`. A helper `updateTargetFor(id)`
  resolves the chain so the badge can say where it leads. The server's resolution is the one
  that counts.
- Where the "Retired" badge shows today (the Models step, MintModels and the Run map card),
  a retired model with a reachable successor shows **Update** next to it.
- The dialog shows "Update <old> to <new>". It names the target's owner and pieces, and has
  these sections: kept, check this (each with a tick box), dropped or reset to default, new
  saved credentials it will use (needs a tick), and still needed.
- When a thread has several updatable models, a banner reads "N models have newer versions"
  with **Review updates**, which opens the dialog once per model in turn.
- After an update the page reloads the graph and models, and the status line says what changed.

### 6. Backfill

`scripts/backfill_replaced_by.py` sets `replaced_by` on the sensemaking flow versions retired
in 2026-12. It runs through the catalog API PUT with the owner's token. The script:

- maps each retired version to its next version explicitly, from the registration results,
  never by guessing from siblings;
- checks the owner and software rule, cycles, and whether a link is already set;
- prints each resolved chain end in `--dry-run`;
- logs every row it changed, so a mistake can be reverted by setting `replaced_by` back to null.

## Files affected

- `graphql_engine/migrations/<ts>_configuration_replaced_by/` (column, check and trigger), a
  migration adding the `UPDATE_MODEL` provenance event, and `graphql_engine/metadata/tables.yaml`
  (`replaced_by` read and update permissions). Confirm the update and delete permissions on
  `thread_model_io`, `thread_model_parameter`, `thread_model_execution_summary` and
  `thread_provenance` use the thread-write rule that `thread_model` already has.
- `model-catalog-api/src/flows.ts` (`replaces`), `src/hasura/field-maps.ts` and the resource
  registry, and the OpenAPI schema for POST /flows and the configuration PUT.
- `mint-ensemble-manager/src/api/api-v1/paths/threads/` (the update routes with `@openapi`
  docs), and a new `services/threadModelUpdate.ts`, split into a pure plan builder and the
  writer.
- `ui-react/src/hooks/useRetiredConfigurationIds.ts`, `src/lib/retired-configurations.ts`,
  `ModelsStep.tsx`, `MintModels.tsx`, `RunMap.tsx`, a new `UpdateModelDialog.tsx`,
  `src/lib/ensemble-manager.ts`, and the regenerated GraphQL types.
- `scripts/backfill_replaced_by.py`.

## Implementation checks (before coding the writer)

- How `thread_model.model_id` relates to `modelcatalog_configuration_id` on current rows,
  given `UNIQUE (thread_id, model_id)`. The update must keep both consistent.
- That the FK from `thread_model` to `modelcatalog_configuration` is gone, which it appears to
  be. If it is, the EM must confirm the target exists, as step 2 does.
- Whether the UI's run lists and result views show an execution's own configuration or the
  thread model's current one.
- That `stampEdits` can re-sign an edit whose output id changed.

## Test plan

- Catalog API: `POST /flows` with `replaces` retires and links the old row in one mutation. A
  caller who may not update the old row writes nothing. A successor with another owner, or in
  another software, is refused by the API and by the trigger. A self-link is refused.
- Plan builder (pure, table-driven):
  - settings kept, rejected by type, and new;
  - inputs matched by label, by a unique variable, and left on a tie;
  - outputs matched by `output_id` and step after a reorder;
  - links and edits dropped;
  - `new_secrets` filled;
  - chain walks with a cycle, more than 10 hops, an unreadable hop and an owner change;
  - the same input always gives the same `plan_hash`.
- EM routes:
  - the preview writes nothing;
  - a `thread_model_id` from another thread gets 404;
  - a read-only caller is refused;
  - a changed target, an open or stalled run, a stale `plan_hash`, and a graph saved between
    preview and POST each get their 409, with nothing written;
  - an `if_identical` rerun after an update does not reuse an old-version result;
  - re-signed edits are still trusted.
- UI: the button shows only with a reachable successor. Marked items and new credentials must
  be ticked. The banner counts updatable models.
- Dev check: update one sensemaking thread, confirm bindings, settings, links and old runs
  survived, then run it.

## Risks

- **A wrong match the user doesn't notice.** This is reduced by exact-label matching, ties
  left unmatched, and required ticks on anything matched only by variable or with a changed
  type.
- **A stalled run blocks updates** until it is cancelled. That is acceptable, and the
  message says so.
- **Execution summaries reset** on update, so the summary counts only runs of the new version.
  Old executions are still listed.

## Rollout

One branch and one draft PR for the whole feature, merged once (migrations, catalog API, EM,
UI). Merging to `develop` deploys dev. After the dev check, run the backfill (dry run first),
then update the three waiting sensemaking threads from the UI. Each of these steps needs the
user's go-ahead.

## Decisions

- 2026-12-10: Writes use the caller's token. `thread_model` already has a thread-write update
  permission, so neither the admin secret nor a new permission is needed (security review).
- 2026-12-10: One Hasura mutation including `thread.graph_json` replaces the two-writer
  compensation design (architect and skeptic).
- 2026-12-10: Output identity is `output_id` and step, never position (architect).
- 2026-12-10: A dedicated `UPDATE_MODEL` provenance event (skeptic and security).
- 2026-12-10: The successor must share the owner (or be linked by an admin) and the software
  (security).
- 2026-12-10: The user approved the spec and chose to reset the execution summary on update.
- 2026-12-10 (build): No admin exception to the same-owner rule. The ensemble manager cannot
  tell who set a link, so an exception would make its re-check meaningless. Admins can still
  fix links with the admin secret.

### Build deviations (2026-12-10)

- **Bindings and settings are renamed in place, not deleted and re-inserted.** A Hasura
  mutation cannot abort on a write that matches no row. So the graph is written first, and
  only while it is the graph the plan was made from and the model still holds the old
  version. Every later write requires the model to still hold the old version and the graph
  to carry this write's own `updated_at`. The model row is renamed last. A graph write that
  matches no row leaves every other write matching none, and the route answers 409
  `PLAN_CHANGED`. Only dropped rows are deleted. Renames run in an order that never renames
  a row twice; a cycle of renames is dropped and listed.
- **The provenance insert cannot be guarded.** On that race a stray `UPDATE_MODEL` row is
  written for an update that did not happen. Its notes name the from and to ids.
- **Output matching.** Output ids, and piece ids, are new in every version. So outputs match
  by the producing piece's label and the output name from `outputs_json`, and by label for
  plain models. An inserted or reordered step does not move a match.
- **Extra rules.** The thread model's current configuration must itself be retired. A
  thread that already holds the target gets no update.
- **A failed check after the write** is logged and returns no gaps. The page's own graph
  read reports the gaps again.
- **Catalog API.** `POST /flows` with `replaces` answers `replaces_retired: false` and a
  warning when Hasura's row filter hid the old configuration from the retire step; the new
  flow is registered either way. The REST API does not expose `owner_username`, so the backfill script
  checks software through the API and leaves the owner rule to the PUT permission and the
  trigger. The generic PUT ignores nulls, so clearing a `replaced_by` link needs an admin
  GraphQL update.
- **UI.** Runs and Results group executions under the thread model's current name. An
  "Earlier version" badge now marks an execution whose configuration differs from the
  model's current one. Executions record the thread model's configuration id, so current
  runs never show it.

## Open questions

None. Question 1 was answered on 2026-12-10, see below.

- 2026-12-10: Retiring a configuration that threads still use, with no replacement named, now
  answers the configuration PUT with a `warning` and a `threads_using` count. The write
  stands. `POST /flows` with `replaces` always names one, so it never warns.
