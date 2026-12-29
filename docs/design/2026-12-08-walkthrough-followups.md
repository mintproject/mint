# Walkthrough follow-ups: one batch from the two usability sessions

## Status

**Approved (revision 2); implemented on the branch, not pushed.** Approved by the user on 2026-12-08
with the deferred list as proposed. Branch `feat/walkthrough-followups` (worktree
`monorepo.worktrees/fix-upload-org-access`), rebased on `develop` at `e275a2dc` (after #543).

Implementation state (2026-12-08):

- Done: A copy, B, C' (see the superseded note in C), D, E, F, G (UX-03, -06, -07 world view, -08) and
  the UX-33 username check. The run-group refusals come from #543 through `flowErrorMessage`; the EM
  graph route keeps their `group` and `contact` details.
- Deviations found while building:
  - B: the EM refuses a graph with no nodes (422 `GRAPH_INVALID`), so a deselect that would empty the
    graph keeps it as saved and says so; "Remove missing models" then replaces an all-missing graph
    with the thread's models.
  - B: Review & run names a missing model by its id's last segment; the map and the deselect dialog
    use catalog names.
  - B: a 409 `GRAPH_STALE` on the first edit shows the message and refetches; the edit is not replayed.
  - D: required settings are known only after Prepare run (the flow settings answer has no `required`).
  - E: an unknown error shows its code only when it looks like one (`^[A-Z][A-Z0-9_]{2,63}$`).
- Not built: Phase 4 (A route and button), deferred items 1 to 9.

- Scope approved by the user: this batch, one PR, no new GitHub issues. The unfiled findings (G)
  are listed by number only.
- Revision 2 folds in four reviews (design, architect, skeptic, security). The user confirmed the cuts
  in "Deferred from this PR" on 2026-12-08.
- Overlap with `docs/design/2026-12-08-admin-access-page.md` (Implementing, uncommitted in
  `monorepo.worktrees/guided-dataset-area/`). Sequencing gate in its own section.
- Inferred content is marked `**[ASSUMPTION — confirm]:**` and listed in Open questions.

### What changed in revision 2

1. **E, F and C are narrower.** F is UI-only, using the plan's per-caller secret state. C ships
   offer-only links, with no auto-add and no fallback text. E's detail is allow-listed.
2. **B uses one shared selector**, `effectiveNodes`, so the map and Review cannot disagree. An empty
   saved graph is no longer written on open. The first real edit saves the full set.
3. **D's fill is a manual action**, not a declared-source fill.
4. **A's route and button are deferred** behind a Step 0 spike. Only the copy fix ships in this PR.
5. **Every new check has a "could not check" state** that never blocks Start run.
6. **Gate:** nothing touching `run-prerequisites.ts` or the run-group codes lands before the
   admin-access work is on `develop`.
7. **Public-repo wording** is trimmed to one-line controls. No directory-exposure detail, no
   overwrite detail.

## Objective

Fix the problems a new external user hit in two sessions with DYNAMO (2026-12-07 and 2026-12-08):

- **A.** Make the Lonestar6 access message correct for a user already on the allocation (#524).
  Creating keys is deferred.
- **B.** Make the Run map match the run (#535).
- **C.** Offer, never assume, a link from one flow's output to another flow's setting (#536).
- **D.** Stop a required flow setting being empty while Start run is enabled (#537).
- **E.** Show graph refusals in plain words, naming the step (#538).
- **F.** Name the saved credential a flow needs before Start run (#539).
- **G.** Upload and sharing findings (UX-03, -06, -07, -08, -09, -13, -32, -33). Most are deferred.

## User need

- **Primary user:** a new external DYNAMO user. A domain scientist (subsidence modelling, or
  sense-making of interview transcripts), not a Tapis or CKAN administrator. Has a TACC account, is
  on a project allocation, and has not run a job on Lonestar6 before.
- **Secondary users:**
  - *Facilitator* who runs the walkthrough. Technical; knows Tapis, not the user's domain.
  - *Run-group admin and CKAN sysadmin.* Covered by the admin-access spec.
  - *Credential owner.* Often not the person running the flow.
- **Job-to-be-done:** start a first run of a flow or graph, and understand it, without the
  facilitator reading raw errors, finding a missing setting, or guessing which credential to store.
- **Current pain (from the two sessions):**
  - The Run map says "0 models" while Review runs them all.
  - A flow's output that should feed a later flow is left unlinked, and the later flow silently uses
    a built-in lexicon for another domain.
  - A required setting is empty, Settings still ticks, and Start run is refused with a field name.
  - Refusals show raw adapter text. "Parameters step" names a step that is now called Settings.
  - A flow needs a credential, and the user cannot tell its name or fields before the refusal.
  - Upload: a `#` survives in the tag chip, the date field is unclear, the dataset id is opaque, the
    map opens on the US, and the dataset does not appear on the user's profile.
- **Definition of success** (user-observable):
  1. The Lonestar6 message for a user already on the allocation no longer says "ask to be added".
  2. The Run map lists every model Review will run. Review and the map agree.
  3. A required setting that is empty blocks Start run and names the flow and setting.
  4. Every refusal names the step and gives a next action, with no raw adapter text.
  5. Before Start run, the user sees which saved credentials are missing, by name.
  6. The upload form shows a readable name, a relabelled date, a clean tag, and a world map.

## Verified facts (read-only, this worktree)

Facts from the four reviews and the earlier read. Paths are relative to the worktree root.

- **Graph error body keeps the code.** `mint-ensemble-manager/src/api/api-v1/routes/graph.ts:18-24`
  (`sendError` returns message, code, details). `unifiedExecutionService.ts:405-423` keeps the
  adapter's `detail.code` and `details`. `ui-react/src/lib/ensemble-manager.ts:61-79` keeps `code`
  and `details` on `EnsembleManagerError`. **Q8 is closed.** E needs no EM change to carry the code.
- **Node key format.** The adapter names a node's inputs and settings `n<key>__<name>`
  (`svo-adapter-service/app/graph_plan.py:45` builds the prefix, `:60` splits on `__`). So
  `nn1__problem_statement` is node key `nn1`, setting `problem_statement`.
- **Per-caller secret state is already in the plan.** `svo-adapter-service/app/main.py:3381-3400`
  (`_flow_secret_plan`) returns `secrets` with a per-caller `stored` flag, plus `secrets_ready` and
  `sends_data_to`. The EM surfaces `required_secrets`, `secrets_ready` and `sends_data_to` per planned
  node (`mint-ensemble-manager/src/api/api-v1/routes/graph.ts:244` (docs);
  `unifiedExecutionService.ts:2382`). **Confirm:** the graph accept path (`main.py:4226`) carries the
  same fields per node (Open question 8 is reduced to this).
- **Flow settings are plain JSON Schema.** `svo-adapter-service/app/flow_settings.py:3-7`.
  `x-advanced` is the only extension key. `_PASSED_ON` is `type, default, description, title,
  minimum, maximum` (`flow_settings.py:61`). No standard-variable metadata exists.
- **Setting links execute.** `mint-ensemble-manager/src/api/api-v1/services/graphExecution.ts:70`
  accepts `{node, setting}` targets; unit tests cover them. The adapter's linkable rule is plain text
  (`svo-adapter-service/app/main.py:3875`).
- **Graph save.** `graphExecution.ts:833-843`: `saveGraph` is a whole-graph PUT, with 409
  `GRAPH_STALE`. `graphExecution.ts:852`: a `/plans/graph` `check_only` run.
- **Empty graph in Review.** `ui-react/src/pages/modeling/thread/wizard/ReviewRunStep.tsx:32-38`
  `runningModelIds`: an empty graph means all thread models run.
- **Copy.** "Parameters step" appears at `ui-react/src/lib/flow-errors.ts:279` and `:516`.
- **Settings gate.** `ui-react/src/lib/flow-errors.ts:177-186` `missingFlowSettings` is called only at
  `ui-react/src/pages/modeling/MintThread.tsx:987` (single-flow path).
- **Rejected-login copy.** `ui-react/src/lib/run-prerequisites.ts:149-155` and `:211-215`.
- **Adapter login check.** `svo-adapter-service/app/tapis.py:2195-2206` (narrow pattern),
  `:2209` `check_system_access`.
- **Credentials list.** `svo-adapter-service/app/main.py:7503` `GET /secrets` (names, fields, dates,
  never values).

Not verified: the empty-graph planning path in the EM (how Start run plans a saved graph with zero
nodes). See the Step 0 read-only checks.

## Current code/system summary

**A.** `GET /run-prerequisites` (`main.py:5144-5193`) runs `check_system_access` as the caller and
reports `system_access` (`ok`, `rejected`, `unknown`). `rejected` maps to the copy in
`run-prerequisites.ts:149-155`, which says "If you are not on {allocation}, ask … to add you". It does
not separate "keys missing" from "not on the allocation". The repo has no code that calls Tapis's
`createTmsKeys` (searched).

**B.** `ui-react/src/components/modeling/RunMap.tsx:156` "Missing model"; `:194-219` Add and Remove
buttons; `:245-249` "not linked" text. `ui-react/src/lib/run-map.ts:323-337` `summaryText` counts
`graph.nodes`, so an empty saved graph reads "0 models". `run-map.ts:620-626` names a missing node by
its URI. `ReviewRunStep.tsx:144-158` blocks Review with "A model on the Run map is no longer on this
sub-task. Fix the map first." `ui-react/src/lib/model-map.ts:32-33` carries `retired` on the rows.

**C.** `run-map.ts:246-275` `suggestions()` proposes only output-to-input matches on a shared
standard-variable URI, and never a setting. `run-map.ts:199-234` `linkRefusal` already allows a link
into a setting. `thread-graph.ts:260` says only a linkable text setting accepts a link.

**D.** See Verified facts. The Review text at `ReviewRunStep.tsx:265-278` keeps only bindings with
`values.length > 0`, so an empty required setting prints "Every setting is at its default."

**E.** `ui-react/src/pages/modeling/thread/wizard/graphRun.ts:35-112` `problemFor` switches on
`GRAPH_*` codes only, then falls back to the raw text. `ui-react/src/lib/flow-errors.ts:274`
`flowErrorMessage` already maps `FLOW_SECRET_MISSING` and `INVALID_PARAMETERS`, and is not used by
`problemFor`. `TAPIS_WORKFLOW_SUBMISSION_FAILED` is set at `main.py:6608-6613` and has no message.

**F.** `GraphRunControls.tsx:233-238` lists "Sends data to …" from `sends_data`. It does not list
needed credentials, though the plan carries them (Verified facts).

**G.** Upload: `ui-react/src/lib/ckan-upload.ts:380-421` `createPackage` sends `package_create` with the
user's own token (`:404`), and `private: !isPublic` (`:412`); `DatasetUploadPage.tsx:111` defaults
`isPublic` to false. Name: `ckan-upload.ts:396` `dynamo-upload-<day>-<8 hex>`. Tags:
`ckan-upload.ts:334-349` `tagString` replaces disallowed characters with a space on submit.
`DatasetUploadPage.tsx:629` "Start date". Map: `ui-react/src/components/datasets/DatasetSpatialMap.tsx:147-149`
(`center [25,-95]`, `zoom 3`), no place search in the rendered block. Scope: `useScopedStandardVariables.ts:361-404`
(`indicator` lists every dataset-spec presentation and every adapter transform output). Flow
unavailable: `ui-react/src/lib/flow-availability.ts:26`. Share: `ShareProblemStatementDialog.tsx:182-191`
(free-text Tapis username). `ui-react/src/lib/ckan-admin.ts:106-114` `searchCatalogUsers` (CKAN
`user_list`).

## Proposed design

### A. Lonestar6 access message (#524): copy now; route deferred

**In this PR (after the gate):** the copy at `run-prerequisites.ts:149-155` and `:211-215`. For a
`rejected` check the copy says: "Check that you are on {allocation}. If you are, ask {contact} to set
up your {label} keys. If you are not, ask {contact} to add you." The "access can take a few hours"
line stays only for the not-on-allocation case. It does not change `ready`.

**Deferred (route and button):** see Deferred, item 1. If built, it must meet these controls:

- Build only if the Step 0 spike shows (a) a regular user's token may create keys, and (b) "keys
  missing" is distinguishable from "not on the allocation" by status and error code, not by free text.
- Create only after a server-side re-check, inside a per-user lock, shows the keys are missing. If
  Tapis offers a read-only credential-exists check, it must show none as well.
- The Tapis user name is the verified caller from the token. The system is the configured execution
  system. The route takes no body, query or path parameters; a unit test shows that extra input
  changes nothing.
- At most one create per user per system per cool-down window, success included. State is bounded
  in memory, with a global concurrency cap.
- Audit log: user, system, decision, pre-create state and Tapis status. Never the request or response
  body.
- Fixed client messages. The error code and status must not collide with the admin-access run-group
  403s (use an `ACCESS_KEYS_*` prefix).
- EM allowlist adds only the exact POST path, forwarding the caller's own `Authorization`.
- Switch default off. Hand-set on dev only after the spike.
- One-line control on overwrite: creating keys replaces the user's existing keys for that system, so
  the server-side re-check is mandatory.

### B. Run map shows the run (#535): shared selector

- **One selector.** Move `runningModelIds` out of `ReviewRunStep.tsx` into `ui-react/src/lib/run-map.ts`
  as `effectiveNodes(graph, threadData)`. It returns: the saved nodes when the graph has nodes; every
  thread model with no links when the graph is empty. `summaryText` (`run-map.ts:323-337`), the map
  and Review all read it. Review re-exports the old name for existing imports.
- **Persistence.** An empty saved graph is not written on open (no migration). The first real edit
  (add, remove, or link) saves the full set: every effective node plus the edit, in one whole-graph
  PUT with `base_updated_at` (`graphExecution.ts:833-843`).
- **Deselect in ModelsStep.** Empty graph: nothing to prune; the selector drops the model. Non-empty
  graph: prune the node and its links in the same save as the confirm (the confirm names the links).
- **Missing nodes.** The name is looked up in the full catalog by `model_id`; the URI is the fallback
  (replaces `run-map.ts:620-626`). A missing node's Review message links to the map.
- **Retired.** A Retired badge (`StatusBadge`) on the node, from `model-map.ts:32-33`.
- **Controls.** Add and Remove are real `Button`s with visible labels. The map opens fitted to its nodes.
- **Empty-plan check.** The EM plans from the saved graph (`graphExecution.ts`). Before this item
  ships, confirm (read-only, Step 0) how Start run plans a saved graph with nodes only materialised on
  the first edit. The design assumes the materialised set is always saved before Start run, since
  Start run cannot be pressed on an empty graph without that save. **[ASSUMPTION — confirm]:** this
  holds; see Open question 8.

Files: `ui-react/src/lib/run-map.ts`, `ui-react/src/components/modeling/RunMap.tsx`,
`ui-react/src/pages/modeling/thread/wizard/ModelsStep.tsx`, `ReviewRunStep.tsx`,
`ui-react/src/hooks/useThreadGraph.ts`.

Tests: `ui-react/src/lib/__tests__/run-map.test.ts` (selector: empty graph gives all models; summary
equals Review's set; first edit saves the full set with `base_updated_at`; deselect prunes with links;
name lookup; retired flag), `ui-react/src/components/modeling/__tests__/RunMap.test.tsx` (real buttons;
fit; confirm for a node with links), `ReviewRunStep.test.tsx` (blocked message links to the map).
Failure-state tests: a 409 `GRAPH_STALE` on the first edit shows the stale message and keeps the local
edit; a failed save rolls the selection back and says so.

Risks: a whole-graph PUT on the first edit can hit `GRAPH_STALE` with a concurrent editor. Shown, not
silent. Rollback: see Rollout.

### C. Setting links, offer only (#536)

> **Superseded 2026-12-08 (user decision, Step 0 finding).** A setting link hands the setting the
> source output's *location* (`svo-adapter-service/app/main.py` `_flow_setting_link_problem`: "a link
> hands it a location"), and flow settings carry no standard variable (`flow_settings.py` `_PASSED_ON`).
> So "text-valued output" is not a sound rule: offers would pair every output with every linkable text
> setting (a lexicon file into "problem statement"). This PR ships C' instead:
>
> - **Review & run** lists each linkable setting of a running flow that is empty, has no default and is
>   not linked: "Formulation finish: Lexicon is empty and not linked, so the flow uses its own built-in
>   default." No claim about which default (that needs piece metadata).
> - **Run map**: a flow node says which of its settings can take a link, so the user can link one by
>   hand (picking an output already shows them as targets).
> - **No offers** until settings declare a standard variable (`x-standard-variable`, Open question 4).
>
> The text below is the original proposal, kept for the record.

- **Offer, never add.** In `suggestions()` (or a sibling in `run-map.ts`), offer a link from an
  output to a linkable setting when the output is text-valued. The user confirms each link one by one.
  Nothing is added on the user's behalf.
- **Linkable and text only.** The setting must be linkable (`main.py:3875`, text type). **[ASSUMPTION —
  confirm]:** "text-valued output" is read from the output's declared type or format in the plan. The
  exact field is not yet confirmed.
- **Never match on titles or descriptions.** No name or text matching in any form.
- **No fallback lines in this PR.** Review does not say which built-in lexicon a flow uses. That needs
  metadata (deferred).
- **Tests and fixtures.** A fixture module `ui-react/src/lib/__tests__/fixtures/sensemaking-flows.ts`
  (new) holds four flow shapes for the four sense-making flows, with linkable settings and text
  outputs. Tests: each pair offers a link only when linkable and text; no offer for a plain model;
  confirming adds the link; declining adds nothing; a matrix over every subset of offered links
  checks that the plan and Review text are consistent.
- **Execution.** Setting links execute end to end (Verified facts), so offering one is safe to build.

Files: `run-map.ts`, `RunMap.tsx:247` text, the new fixture, `ReviewRunStep.tsx`.

### D. Required setting gate (#537)

- **Gate per graph node.** Run `missingFlowSettings` (`flow-errors.ts:177-186`) on every node's plan,
  not only the single-flow path (`MintThread.tsx:987`).
- **Linked counts as filled.** A required setting that another node links into is filled. Test name:
  `linked setting counts as filled`.
- **Block.** While a required setting is empty: Settings shows incomplete (`deriveStepStates.ts`),
  Start run is disabled (`GraphRunControls.tsx`, `ReviewRunStep.tsx`), and the block message names the
  flow and setting.
- **Copy.** Fix "Every setting is at its default." (`ReviewRunStep.tsx:278`): it must not show while a
  required setting is empty.
- **Manual fill.** A "Use my problem statement" action fills the problem-statement setting before save.
  It is visible and editable. No automatic fill, and no fill in the EM or the adapter.
- **Help text.** States whether a question or a statement is expected. **[ASSUMPTION — confirm]:** a
  statement, from the setting's description (quoted in the issue).
- **"Could not check."** If the plan read fails, Settings shows "could not check", and Start run is
  not blocked by the infrastructure failure alone. Only a confirmed empty required setting blocks.

Files: `flow-errors.ts`, `ReviewRunStep.tsx`, `GraphRunControls.tsx`, `deriveStepStates.ts`,
`graphRun.ts`, the problem-statement action in the Settings step.

Tests: `flow-errors.test.ts` (per node; `managed` excluded; linked counts as filled), `ReviewRunStep.test.tsx`
(no "every setting" text while empty; Start run disabled; manual fill clears the block),
`GraphRunControls.test.tsx` (names the flow and setting), `deriveStepStates` test (Settings incomplete),
failure test (plan read fails: "could not check", Start run not blocked).

### E. Plain refusals with the step named (#538)

- **Mapping (UI).** `problemFor` (`graphRun.ts:35`) tries `flowErrorMessage` first, then
  `graphCodeMessage`, then a generic line. This covers `FLOW_SECRET_MISSING` and `INVALID_PARAMETERS`.
- **Node name.** From the node key in the field name, `n<key>__<name>` (`graph_plan.py:45,60`). The key
  maps to the flow's name through the thread graph. Message: "Formulation draft: the problem statement
  is required."
- **`TAPIS_WORKFLOW_SUBMISSION_FAILED`.** A plain line: "The computing service did not accept the run.
  Try again; if it fails again, pass the code to your project contact." No upstream text.
- **Credential refusal** links to Saved credentials (see F).
- **Copy.** Both "Parameters step" copies (`flow-errors.ts:279`, `:516`) become "Settings".
- **Details allow-list (server-side).** The details a user sees are an allow-list: error code, field
  names, node key. Never paths, other users, tokens, headers or upstream bodies. The strip happens in
  the EM graph route (`routes/graph.ts:18-24`), not only in the UI. This is a small EM change with a
  Jest test that pins the body shape.
- **Run-group codes.** Wait for the admin-access work (gate). Do not touch them before it lands.

Files: `graphRun.ts`, `flow-errors.ts`, `mint-ensemble-manager/src/api/api-v1/routes/graph.ts` (strip),
the EM graph test.

Tests: `graphRun` tests (new, `pages/modeling/thread/wizard/__tests__/`), `flow-errors.test.ts` (Settings
wording both copies), the EM graph route Jest test (body shape pinned: message, code, details limited to
the allow-list), failure tests (an unknown code falls back to the generic line, not raw text).

### F. Name the missing credential (#539), UI only

- **Source.** The plan's per-node `required_secrets[].stored` and `secrets_ready` (Verified facts). No
  new adapter field, and no comparison with `GET /secrets`.
- **Review & run.** Name each missing credential before Start run, as the #528 check does.
- **Action.** "Add this credential" links to Saved credentials, prefilled with the name and field names.
  This needs `CredentialsPage` to read them from the route (`ui-react/src/pages/account/CredentialsPage.tsx`).
- **Help text.** What the flow sends where (`sends_data_to`).
- **Confirm.** The graph accept path carries the same per-node fields (`main.py:4226`). Open question 8.
- **Could not check.** A failed plan read shows "could not check" and does not block Start run on its own.
- **Policy.** Who holds model-server access is not decided here (Open question 5). Names only.

Files: `GraphRunControls.tsx`, `ReviewRunStep.tsx`, `CredentialsPage.tsx`, a small read helper.

Tests: `GraphRunControls.test.tsx` (missing credential named before Start run; add action prefilled),
`CredentialsPage` test (prefill from the route), failure test (plan read fails: "could not check").

### G. Upload and sharing findings

In this PR (Phase 1):

- **UX-03 (tags).** `tagString` already removes `#` on submit (`ckan-upload.ts:334-349`). `TagInput`
  also strips disallowed characters when a chip is added (`TagInput.tsx`), so the chip matches what is
  saved. Test: new `TagInput` test.
- **UX-06 (date).** Relabel `DatasetUploadPage.tsx:629` to "Data covers from (start of time coverage)",
  with helper text. The field is unchanged.
- **UX-08 (name).** `ckan-upload.ts:396`: a readable slug from the title (lowercase, `[a-z0-9_-]`,
  collapsed hyphens, cut to 80 characters, fallback `dataset`), then `-` and 6 random hex characters
  (today 8). Length stays 2 to 100. A form note says the web address comes from the title. The name is
  never treated as secret.
- **UX-07 (map).** World view only: `center [20, 0]`, `zoom 2`, or fit to the drawn extent
  (`DatasetSpatialMap.tsx:147-149`). No search in this PR.

Tests: `ckan-upload.test.ts` (name rules; a title with symbols; a 6-hex suffix), `TagInput` test,
`DatasetUploadPage.test.tsx` (label; default view).

Deferred (see the list): UX-07 search, UX-33 search, UX-09 "My uploads", UX-13 hiding, UX-32.

## Deferred from this PR (proposed)

Each item needs the user's confirmation (Open question 1). None of these ships in this PR unless the
user says so.

| # | Item | Reason to defer | What would unblock it |
|---|---|---|---|
| 1 | A route and button (create keys) | It writes keys in a real account; the spike is not run; two facts are unknown (user token may create keys; "missing" is distinguishable by status and code) | Step 0 spike with a throwaway fresh account and explicit approval (Open question 3); both facts shown |
| 2 | C fallback lines and auto-add | Needs `x-standard-variable` and `default_source` in the flow schema (`flow_settings.py:61` does not pass them on); the pieces are outside this repo | Piece owner agrees to add the metadata (Open question 4) |
| 3 | D declared-source fill for the problem statement | Needs the same schema metadata; a manual fill covers the need now | Metadata exists (Open question 4) |
| 4 | UX-07 place search | Needs a geocoder choice; an external one sends typed text off-site | User picks the option (Open question 6; the in-repo region list is the preferred option) |
| 5 | UX-33 user search | `user_list` shows the directory to any signed-in user; CKAN and Tapis usernames may differ, so a match may name the wrong account | Username mapping resolved, and the user approves any search (Open question 6). In this PR: free text with a format check and help text |
| 6 | UX-09 "My uploads" | A new feature. Private by default stays; copy explains it | User go-ahead (Open question 7) |
| 7 | UX-13 hiding a flow with a deleted step | Hiding needs one availability request per flow, and can hide a flow already on a thread | User picks show-as-unavailable (kept in this PR, with its reason) or hiding (Open question 7) |
| 8 | UX-32 indicator scope | A judgement call; not tested against adapter-inferred outcomes | Test cases built from adapter-inferred outcomes, then a decision |
| 9 | UX-02 | Skipped: an upload tile has been on the Datasets home page since 2026-11-20 | Not planned |

## Files likely affected

Paths are relative to the worktree root. Phase numbers match Phasing.

- `ui-react/src/lib/run-prerequisites.ts`, `ui-react/src/pages/modeling/thread/wizard/RunPrerequisitesNotice.tsx`:
  A copy (Phase 1, after the gate).
- `ui-react/src/lib/flow-errors.ts`, `ui-react/src/pages/modeling/thread/wizard/graphRun.ts`,
  `GraphRunControls.tsx`, `ReviewRunStep.tsx`, `deriveStepStates.ts`: D, E (Phase 1).
- `mint-ensemble-manager/src/api/api-v1/routes/graph.ts` (+ its Jest test): E allow-list strip (Phase 1).
- `ui-react/src/lib/run-map.ts`, `ui-react/src/components/modeling/RunMap.tsx`,
  `ui-react/src/pages/modeling/thread/wizard/ModelsStep.tsx`, `ReviewRunStep.tsx`,
  `ui-react/src/hooks/useThreadGraph.ts`: B (Phase 2).
- `ui-react/src/lib/run-map.ts`, `RunMap.tsx`, new `ui-react/src/lib/__tests__/fixtures/sensemaking-flows.ts`:
  C offer-only (Phase 3).
- `ui-react/src/pages/account/CredentialsPage.tsx`, a small read helper: F (Phase 3).
- `ui-react/src/lib/ckan-upload.ts`, `ui-react/src/pages/datasets/DatasetUploadPage.tsx`,
  `ui-react/src/components/datasets/TagInput.tsx`, `ui-react/src/components/datasets/DatasetSpatialMap.tsx`:
  G (Phase 1).
- Phase 4 (only if the spike passes): `svo-adapter-service/app/tapis.py` (classifier),
  `svo-adapter-service/app/main.py` (route), `svo-adapter-service/app/config.py` (switch),
  `mint-ensemble-manager/src/api/api-v1/services/adapterAllowlist.ts` (exact POST path),
  `svo-adapter-service/tests/test_access_keys.py` (new).
- Not in this repo: the flow parameter schema and sense-making pieces (C and D follow-ups).

## API/schema changes

- **None in this PR**, except the EM graph route's details allow-list (E). The response shape keeps
  `message`, `code` and `details`; only the content of `details` is limited.
- **Deferred:** the adapter route `POST /run-prerequisites/access-keys` (A). Its responses would use
  `ACCESS_KEYS_*` codes and a fixed client message.
- **Deferred:** flow settings schema metadata (`x-standard-variable`, `default_source`), which would need
  `flow_settings.py:61` `_PASSED_ON` to pass them through.
- **No database change.**

## Data flow

```
B   ModelsStep select/deselect -> effectiveNodes (empty graph = all models) -> map, Review, summary read it
    first real edit -> whole-graph PUT (full set + edit, base_updated_at) -> GRAPH_STALE handled
C   output (text) -> linkable text setting -> offered -> user confirms -> link saved -> EM plans it
D   each node's plan -> missingFlowSettings (linked counts as filled) -> Settings incomplete, Start run disabled
E   graph submit error -> EM route keeps code, strips details to allow-list -> problemFor -> plain line + node name
F   plan (required_secrets[].stored) -> missing named on Review -> Saved credentials, prefilled
A   copy only: check result -> copy per case (route deferred)
```

## Phasing

Each phase is testable on its own. One draft PR, merged once (user decision: one PR per feature).

**Gate:** the admin-access work merges to `develop` first, and this branch rebases on it before this
PR merges. Work on the phases starts now; the A copy (`run-prerequisites.ts`) and the run-group codes in
E are written only after that rebase.

1. **Phase 1:** E (mapping, copy, EM allow-list), D (gate, Settings incomplete, copy, manual fill),
   G: UX-03, UX-06, UX-08, UX-07 (world view), and A copy (after the gate).
2. **Phase 2:** B with the shared selector and the first-edit save.
3. **Phase 3:** F (UI only), and C (offer-only links with the fixtures).
4. **Phase 4 (conditional):** A route and button, only after the Step 0 spike passes and the user
   approves. If the spike fails, Phase 4 is dropped from the PR.

## Overlap with the admin-access-page work

| Shared file | Their change | Our change | Rule |
|---|---|---|---|
| `svo-adapter-service/app/main.py` `GET /run-prerequisites` | adds check `run_group` | none in this PR (A route deferred) | no overlap in this PR |
| `ui-react/src/lib/run-prerequisites.ts` | adds a `run_group` branch | A copy at `:149-155`, `:211-215` | gate: our copy waits for their merge |
| submit error path | 403 `RUN_GROUP_NOT_MEMBER` / `RUN_GROUP_NO_ACCESS` | E maps them | wait for their merge, then add the mapping |
| `flow-errors.ts` | none listed | E, D | no overlap |

Their branch is `feat/admin-access-page`. Their work merges to `develop` first (it is further along,
approved, and it touches the submit path). Our branch rebases before Phase 1 is merged.

## Security notes (for the security reviewer)

Controls only (the repo is public).

- **Keys (deferred A).** Creating keys is a write in the user's own account. The route, if built, uses
  only the caller's token, re-checks state under a lock before any create, is rate-limited to one create
  per user per system per window, and logs without bodies. Off by default.
- **Credentials (F).** Names and field state only, from the caller's own plan. No values.
- **Details (E).** Allow-listed server-side: error code, field names, node key. Nothing else reaches the user.
- **User search (deferred UX-33).** Any search would need a minimum query length, a result cap, and no
  profile fields. Free text with a format check is the only control in this PR.
- **Uploads (G).** Name and tag changes only. The name is a URL slug, never a secret.
- **No new secret and no service token** in this PR.

## Test plan

Existing test files are named unless marked new. Commands: `npm test` in `ui-react/`, `npx jest` in
`mint-ensemble-manager/`, `pytest` in `svo-adapter-service/`.

- **A (copy):** `ui-react/src/lib/__tests__/run-prerequisites.test.ts` (copy per state; a user already on
  the allocation gets the new copy; no "ask to be added" text for them). Failure: check unknown, no
  blocking.
- **B:** `ui-react/src/lib/__tests__/run-map.test.ts` (selector: empty graph gives all models; summary
  matches Review; first edit saves the full set; deselect prunes with links; name lookup; retired badge;
  409 `GRAPH_STALE` keeps the local edit and says so; failed save rolls the selection back),
  `ui-react/src/components/modeling/__tests__/RunMap.test.tsx`, `ReviewRunStep.test.tsx`.
- **C:** fixture module `ui-react/src/lib/__tests__/fixtures/sensemaking-flows.ts` (new). Tests in
  `run-map.test.ts`: offered only when linkable and text; no offer for a plain model; confirm adds;
  decline adds nothing; matrix over every subset of offered links for the four fixture flows. The EM
  side already has `graphExecution.test.ts` coverage for `{node, setting}`.
- **D:** `flow-errors.test.ts` (per node; `managed` excluded; **linked setting counts as filled**),
  `ReviewRunStep.test.tsx` (no "every setting" text while empty; Start run disabled; manual fill clears
  the block), `GraphRunControls.test.tsx` (flow and setting named). Failure: plan read fails gives
  "could not check", and Start run is not blocked by it alone.
- **E:** `graphRun` tests (new), `flow-errors.test.ts` (Settings wording in both copies), the EM graph
  route Jest test (body shape pinned: message, code, details limited to the allow-list; no path, token or
  upstream body). Failure: an unknown code gives the generic line, never raw text.
- **F:** `GraphRunControls.test.tsx` (missing credential named; add action prefilled),
  `CredentialsPage` test (prefill). Failure: plan read fails gives "could not check".
- **G:** `ckan-upload.test.ts` (name rules; 6-hex suffix; symbols stripped), new `TagInput` test (strip
  on entry), `DatasetUploadPage.test.tsx` (label; world view default).
- **Deferred A route (only if built):** `svo-adapter-service/tests/test_access_keys.py` (off gives 404;
  states other than missing keys refuse without calling Tapis; the create uses the caller's token and an
  empty body; re-check under lock; one create per window, success included; extra input changes nothing;
  no body in logs), and the EM allowlist test (exact POST, GET refused).
- **Live (dev, before merge):** the four sense-making flows on one thread (B to F); an upload (G); a
  fresh account for A only if Phase 4 is built.

## Documentation plan

- `svo-adapter-service/docs/api.md`: only if the EM details allow-list changes what the route documents.
- `ui-react` help copy: the upload fields (UX-06, UX-03, the name note) and the Settings gate.
- No new routes or switches are documented in this PR.

## Risks and tradeoffs

- **B's whole-graph save on first edit** can hit `GRAPH_STALE` with a concurrent editor. Shown, not silent.
- **B's empty-plan path** (how the EM plans a graph with no saved nodes) is unverified. Step 0 read-only.
- **C offers, the user confirms.** A wrong offer is ignored, not applied.
- **D can block a run** if a setting is wrongly marked required. Mitigated by `managed` and by the linked rule.
- **E hides raw text.** The allow-list keeps it out of the user's view; the facilitator loses the raw text
  unless it is in logs.
- **G name change** affects only new uploads; existing dataset names do not change.
- **A copy alone** does not give the user a fix; it only stops the wrong instruction.

## Alternatives considered

- **B1 (write on selection).** Rejected in revision 2: it writes on open and migrates every thread. B
  uses the shared selector and the first-edit save instead.
- **C auto-add on one match.** Rejected: it applies an assumption on the user's behalf. Offers replace it.
- **D declared-source fill.** Deferred: needs schema metadata; the manual fill covers the need.
- **F new adapter field and GET /secrets comparison.** Dropped: the plan already carries per-caller state.
- **A route in this PR.** Deferred until the spike; it writes keys.

## Rollout/rollback plan

0. **Step 0 (before Phase 4 and before merge), read-only unless marked.**
   - Confirm the graph accept path carries `required_secrets` per node (`main.py:4226`).
   - Confirm how the EM plans a saved graph with nodes and how an empty graph is handled (B).
   - Confirm the output type or format field that marks text-valued outputs (C).
   - **Spike (write, approval needed, Phase 4 only):** a throwaway fresh account with no keys on the
     system. (a) Confirm "keys missing" by status and code, and that it differs from "not on the
     allocation". (b) Confirm a regular user's token may create keys. Only then build the route.
1. **Code** on `feat/walkthrough-followups`, one draft PR with a checklist.
2. **Merge to `develop`** only on the user's go-ahead ("merge it"). Dev deploys on merge.
3. **Dev test:** the four flows on one thread, and an upload. Phase 4 only with a fresh account.

**Rollback (honest).** Reverting the PR restores the old copy, the old run map, the old refusal text and
the old upload form. Two things persist: (1) a graph saved by the first edit keeps all its nodes; the old
map shows them as nodes, which it did before, so a thread edited under the new code will show the full
set after rollback. (2) A new upload name stays on CKAN. Neither needs a data migration. Phase 4 (if
built) has its own switch, default off, and reverting it is a switch change.

## Open questions

Ordered by what blocks this PR.

1. **Confirm the proposed cuts** in "Deferred from this PR (proposed)": items 1 to 9.
2. **Merge order:** does the admin-access work merge to `develop` first, and does this branch rebase on
   it before Phase 1? (Recommended: yes.)
3. **Step 0 spike approval (Phase 4 only):** may we run it with a throwaway fresh account that is allowed to
   have keys created? This writes keys in a real account. Blocks the A route, not the copy.
4. **Flow schema and pieces (C, D follow-up, non-blocking):** who owns the flow parameter schema and the
   sense-making pieces, and may they add `x-standard-variable` and `default_source`? Needed only for the
   deferred fallback lines and declared-source fill.
5. **Credential policy (non-blocking, F ships names only):** how should users get model-server access:
   (a) a shared or organisation credential, (b) a per-user credential each person stores, or (c) a request
   to the owner who grants it? Decide as a policy, not in this PR.
6. **Search options (deferred items 4 and 5):** for the upload map, which geocoder, if any: none (the
   in-repo region list, preferred), Nominatim, or Google (existing key, browser-visible)? For sharing,
   whether to offer any user search at all, given CKAN and Tapis usernames may differ.
7. **Visibility and unavailable flows (deferred items 6 and 7):** keep uploads private by default with
   copy that explains it, or change the default? And for a flow with a deleted step: show as unavailable
   with its reason (kept in this PR), or hide it from pickers? ("Message still exists" in the findings
   table is a status: the message `flow-availability.ts:26` "A piece of this flow was deleted." is still
   what users see, on the Build the run list at `ModelsStep.tsx:185`.)

Answered since revision 2 (no longer open):

- **Plan read shape (F and B), confirmed in code.** The graph plan path attaches the per-caller secret
  state: `create_graph_plan` (`svo-adapter-service/app/main.py:4262`) calls `_flow_secret_plan` at
  `:4472`, and the EM passes `required_secrets` per node (`graphExecution.ts:1714`). A graph runs only
  from a saved graph with at least one node (`graphExecution.ts:441` "a graph needs at least one node",
  `:1136` `GRAPH_NOT_FOUND`); with no saved graph, Review & run sends each model on its own
  (`ReviewRunStep.tsx:6-8`, `runningModelIds` `:31-38`). So B's rule "no saved graph = every selected
  model, no links" matches what runs, and the first real edit's save switches the thread to the graph path.

## Decisions

The user approved revision 2 on 2026-12-08, so every entry below marked "revision 2" is accepted.

- 2026-12-08 (user): one PR for this batch; no new GitHub issues; unfiled findings listed here by number.
- 2026-12-08 (user): UX-02 skipped.
- 2026-12-08 (accepted, revision 2): E's details are an allow-list, enforced server-side in the EM route.
- 2026-12-08 (accepted, revision 2): B uses one shared selector (`effectiveNodes`); an empty graph is not
  written on open; the first real edit saves the full set.
- 2026-12-08 (accepted, revision 2): C offers links only; the user confirms each one; no name or text matching.
- 2026-12-08 (user, superseding the line above): C' ships instead of offers: Review & run names each
  empty, unlinked linkable setting and says the flow uses its own default; the Run map shows which
  settings can take a link; offers wait for settings to declare a standard variable.
- 2026-12-08 (accepted, revision 2): D's fill is manual; no fill in the EM or the adapter.
- 2026-12-08 (accepted, revision 2): F is UI only, using the plan's `required_secrets[].stored`; the
  `GET /secrets` comparison is dropped.
- 2026-12-08 (accepted, revision 2): A's route and button are deferred behind the Step 0 spike; only the
  copy ships in this PR.
- 2026-12-08 (accepted, revision 2): every new check has a "could not check" state that does not block
  Start run on infrastructure failure.
- 2026-12-08 (accepted, revision 2): the admin-access work merges first; this branch rebases.

## User feedback / decisions

- 2026-12-08: the user approved the scope (this batch, one PR, no new issues, findings listed by number).
- 2026-12-08: the user approved revision 2 as written, including every item in "Deferred from this PR
  (proposed)" (Open question 1).
- 2026-12-08: merge order: the admin-access work merges to `develop` first; this branch rebases on it.
  Until then, the parts that touch `run-prerequisites.ts` (A copy) and the run-group codes in E wait
  (Open question 2).
- 2026-12-08: the Step 0 key spike waits for a fresh account; the A route and button stay out of this
  PR, the A copy ships (Open question 3).
- 2026-12-08: credential policy is decided later; F ships naming and prefill only (Open question 5).
- 2026-12-08: after the Step 0 finding (a link passes a location; settings carry no standard variable),
  the user chose "say it, don't guess" for #536: no link offers in this PR (see C').
