# Thread wizard: one path to a run, and one visual language

## Status

Approved 2026-12-03. Drafted and revised the same day after a spec-quality review and a skeptic review. Phases 1 and 2 are combined into one phase, the Run path phase (see Decisions).

## Objective

Make the thread wizard a single, ordered path that ends in one reviewed Run, and give it a consistent look built from shared components.

Today:

- a run can start halfway through the wizard;
- the step order cannot be followed by a graph;
- each screen is styled by hand.

### Goals

1. A run can start from exactly one place, after a review page that shows:
   - what runs;
   - on what data;
   - with which settings;
   - what will be reused;
   - what the user must accept.
2. The step order follows the dependencies: each step needs only what came before it.
3. The steps share one layout, one set of components and one colour per meaning, and meet WCAG AA for text contrast.

### Non-goals

- No change to the run API (`POST …/graph/run`), the plan id, or acceptance rules on the server.
- No database or Hasura change.
- No change to how per-model (non-graph) runs execute; only where they are started from.
- No redesign of the problem statement / task / sub-task shell (see open question 4).
- No dark mode work beyond the tokens carrying dark values.

## User need

A person setting up a sub-task should be able to answer three questions without guessing:

- What will run?
- On what data, and with which settings?
- What does it start, and what leaves the system?

They should be able to answer all three before anything starts.

The user reported on 2026-12-03:

- the Models step confuses them;
- parts don't link up;
- "we can skip parts to start a job".

## Terms

- **Flow.** A model whose work is a chain of adapter pieces. Its runs go through the SVO adapter.
- **Plain model.** A model run as one job, for example MODFLOW.
- **Graph.** A sub-task's saved Run map: the nodes (models in the run) and the links (one model's output feeding another's input or setting). The UI calls it the **Run map**.
  - A graph holds any number of flows and at most one plain model.
  - The plain model may only feed links. It cannot be fed.
- **Gap.** A required input of a node in the graph that has neither a link nor a dataset.
- **Plan.** The Ensemble Manager's `planGraph` result.
  - It registers each node's datasets with the adapter as data objects.
  - It has the adapter compile one pipeline.
  - It returns a signed plan id bound to the graph digest, the link and edit digests, and the user who planned it (`planned_by`). It also returns what must be accepted.

## Current code/system summary

This is read from `develop` at abde7da. Every path below is under `ui-react/src/` unless it says otherwise.

### Steps

The steps are defined in `pages/modeling/thread/wizard/types.ts`, gated in `deriveStepStates.ts`, and hosted in `pages/modeling/MintThread.tsx`.

| # | Rail label | Page | Gate to continue | Notes |
|---|---|---|---|---|
| 1 | Framing | `FramingStep` | The goal name is set. | |
| 2 | Variables | `VariablesStep`, titled "Outcome & drivers" | — | Drivers only mean something for plain models. |
| 3 | Models | `ModelsStep`, which renders `ThreadGraphSection` (the Run map) at `ModelsStep.tsx:590` | At least 1 model is picked. | **Run graph is here** (`ThreadGraphSection.tsx:386`, `submitThreadGraph`). |
| 4 | Datasets | `DatasetsStep` | Every unlinked required input has data (#504). | |
| 5 | Parameters | `MintParameters` ("Setup Models", no `StepShell`) | `parametersComplete`. Flows always pass; their required settings are checked when planning. | |
| 6 | Runs | `MintRuns` | — | A per-model Run button for each model, graph nodes included (`onSubmitRuns`). |
| 7 | Results | `MintResults` | Any result exists. | |
| 8 | Summary | `MintSummary` | Always open. | A recap after the run. |

### Ways a run starts

- **Run graph.** It plans, then shows `FlowSettingsDialog` once per node that has something to accept (a sequential queue, `ThreadGraphSection.tsx:301,357,553-569`). It then submits `plan_id` with `accepted_nodes` (`:383-389`).
- **Per-model Run.** `MintRuns`, one model at a time, with its own minutes and publish options.

A graph run reads the sub-task's dataset bindings and any setting the sub-task binds (`bindFlowInputs`, `graphExecution.ts`). So a graph run started in step 3 depends on steps 4 and 5, which the user has not reached yet.

The real guard against running something unready is the server: the run route needs a valid plan and its acceptances. The UI rail is not a guard.

### Order conflict

`saveGraph` in `mint-ensemble-manager/src/api/api-v1/services/graphExecution.ts:808`:

1. Binds leniently (`bindNodes(…, true)`, `:851`). It leaves an input with no dataset out of the request.
2. Calls the adapter's `POST /plans/graph` with `check_only: true` (`:852-866`).

The adapter is `svo-adapter-service/app/main.py`, documented in `svo-adapter-service/docs/api.md:530-540`. It answers:

```json
422 {"code": "GRAPH_DOES_NOT_CHECK_OUT",
     "problems": [{"code": "FLOW_INPUT_NOT_BOUND", "node": "n1", "message": "…", "detail": {"inputs": ["…"]}}, …]}
```

The node check is in `_plan_flow_node`, `main.py:3465-3471`.

**When a node fails, the adapter stops checking past it** (`main.py:4264-4304`):

- The node is left out of `planned`.
- Every link out of it is marked `blocked` and skipped.
- The later checks (edits, shared settings, compile) do not run, because problems already exist.

So the adapter does not report all problems at once when an input has no data. The map in step 3 therefore cannot be saved until step 4 is done.

### Settings and consent

`MintParameters` edits flow setting values. What must be accepted comes from the plan (`graphExecution.ts:1171-1176`):

- the author's defaults;
- data sent to outside services;
- edits made by other users;
- linked settings.

### Shell

The hierarchy is problem statement → task → sub-task (thread), shown in `MintProblemStatement.tsx`. The copy says both "sub-task" and "thread".

### Dead code

These are referenced only by their own files and tests (checked with grep for imports):

- `MintConfigure`
- `ThreadExpansion`, `ThreadExpansionConfigure`, `ThreadExpansionDatasets`, `ThreadExpansionModels`
- `MintModels`
- `MintDatasets`
- `MintVariables`

### Styling

Measured with the script in the Appendix, over 53 non-test `.tsx` files in `pages/modeling` and `components/modeling`.

| Measure | Count |
|---|---|
| Hand-written `<button>` / shared `Button` | 108 / 23 |
| Raw `<input>` / `Input` | 35 / 16 |
| Raw `<select>` / `Select` | 10 / 4 |
| Fixed palette classes / theme tokens | 932 / 104 |
| Hex colours | 16 |
| Inline styles | 20 |
| Hand-built coloured callouts | 38 (no `Alert` component exists) |
| Hand-built badge spans | 28 (`Badge` exists, 0 uses) |
| `text-xs` | 237 |
| 10–11px text | 35 |
| `text-sm` | 181 |
| `text-gray-300/400` or `slate-400` text | 50 |
| `title=` tooltips | 43 (no `Tooltip` component) |
| Emoji used as icons | 21 |
| Files importing lucide | 19 |
| Skeletons / "Loading…" text | 6 / 81 |
| Focus styles, for more than 150 interactive elements | 54 |
| `dark:` | 1 |

**Contrast on white** (WCAG AA for body text is 4.5:1):

| Colour | Hex | Ratio |
|---|---|---|
| `gray-400` | #9ca3af | 2.54:1 |
| `gray-300` | #d1d5db | 1.47:1 |
| `slate-400` | #94a3b8 | 2.56:1 |
| `muted-foreground` | #64748b | 4.75:1 |

`globals.css` defines the shadcn tokens, with dark values. It has no warning, success, info or suggested token.

A dashed line means "suggested, not applied" on the Run map. The #504 linked-input card also uses a dashed border, which clashes.

## Proposed design

### Target flow

| # | Step | What it holds | Gate to continue |
|---|---|---|---|
| 1 | **Framing** | Goal, region, dates. The outcome (response variable) is a field here, optional per open question 1. Drivers show only when a plain model is on the sub-task. | Goal name set. |
| 2 | **Build the run** | The Run map: add models, link outputs to inputs. **No Run button.** It saves with gaps; the gaps are listed under the map. | At least one model in the run, or, with no graph, at least one model picked. |
| 3 | **Inputs** | Today's Datasets step. Only inputs with no link ask for data; linked inputs show where they come from (#504). | Every unlinked required input of a model that will run has data. |
| 4 | **Settings** | Every model's setting values, on the shared shell. | Unchanged from today's `parametersComplete`. |
| 5 | **Review & run** | Described below. The **only** place a run starts. | — |
| 6 | **Monitor & results** | Today's Runs (status, logs, cancel) and Results, merged. Edit-and-rerun starts from a result. | — |

### Review & run

It runs in two stages, so nothing is written just by opening the page.

#### Stage 1: on entry

The page shows a read-only summary built from what is already saved:

- **What runs.** A copy of the map. Models on the sub-task but not in the run are listed as "Not in this run".
- **Data.** Each input with its dataset, or "Comes from <model>".
- **Settings.** Values that differ from the defaults.
- **Gaps.** The gaps from the last save, each linking to the step that fixes it.

Each section has an **Edit** link back to its step. No plan is made.

#### Stage 2: Prepare run

A **Prepare run** button calls the plan. This is the same call Run graph makes today, so it registers datasets as it does today. It then shows:

- **Reuse.** Which nodes will be reused and which will rerun.
- **Accept before running.**
  - One section per node that has something to accept, the same per-node granularity as today's dialog.
  - Data sent to outside services, and edits by other users, are listed first. The author's defaults and linked settings follow.
  - Nothing is pre-ticked.
  - A node with nothing to accept shows "Nothing to accept".
- **What starts.** The jobs the plan will start (GPU jobs, calls to the language model service). Open question 5 asks whether a rough cost should be added.

Plan problems show here, each linking to the step that fixes it.

#### Stage 3: Start run

**Start run** is enabled when the plan succeeded and every node's items are ticked. It submits `plan_id` and `accepted_nodes`, exactly as today.

The prepared plan becomes invalid if any of these happens:

- the user leaves the page;
- an Edit link is used;
- the save returns `409 GRAPH_STALE`;
- the run route refuses the plan (stale digest, another user, expired).

Any of these returns the page to stage 1. Nothing is cached across visits.

#### Variants

| Sub-task holds | Review & run shows | Start run does |
|---|---|---|
| A saved graph | Everything above | Runs the graph |
| No graph, one or more models | What runs, data, settings, and per model the run count and the minutes and publish options from today's `MintRuns`. No reuse or acceptance (no plan exists on this path). | Runs each listed model as `MintRuns` does today |
| A graph plus models off the map | The graph as above. Off-map models listed as "Not in this run". | Runs the graph only |
| A sweep (several values for a setting) | The per-model variant, with the run count | Per model, as today |

Flows take one value per setting, so a sweep only applies to a plain model. It is **not verified** whether a plain model with a sweep can be a graph node. The Run path phase starts by checking this. If it can, the graph variant also shows the run count.

### Running one model alone

**Proposed default for open question 2:** on a sub-task with a graph, Runs keeps a per-model action labelled "Run this model alone (ignores links)". It sits behind a confirm that says the model's linked inputs will have no data unless it has a dataset.

The plain per-model Run button is removed for graph nodes.

Existing per-model runs and results on graph sub-tasks stay visible in Runs and Results. Only the start control changes.

### Locked steps

A locked step says why in the rail, for example "Add a model to the run first", using the existing step ids. It does not just show 🔒.

### Names

**Proposed default for open question 3:** use "sub-task" in all UI copy, because the left panel and dialogs already do.

| Use | Instead of |
|---|---|
| sub-task | "thread" (in UI copy) |
| Run map | "graph" (in UI copy) |
| flow | — (say "flow" only where the difference from a plain model matters) |

The rail labels equal the page titles.

### Visual consistency

**Tokens.** Add `--info`, `--warning`, `--success` and `--suggested`, each with a `-foreground`, light and dark, to `globals.css` and `tailwind.config.ts`.

- Each meaning gets one colour.
- The dashed pattern is reserved for `suggested`.
- Every foreground meets 4.5:1 on its background.

**Shared components.** Add these to `components/ui/`:

- `Alert`: info, warning, error, success.
- `Tooltip`: Radix.
- `Checkbox`: Radix.
- `StatusBadge`: an icon plus text; never colour alone.

Use the existing `Badge`, `Button`, `Input` and `Select`.

**Text.**

- Minimum text size is 12px; body text is 14px.
- Helper text uses `text-muted-foreground` (4.75:1).
- No `gray-300/400` or `slate-400` for text.

**Focus.** Every interactive element has a visible focus ring. The shared components provide it; a hand-written control needs `focus-visible:ring`.

**Step shell.** Every step uses `StepShell`: a title equal to the rail label, a one-line purpose, the content, then Back and Continue in the same place.

**Icons.** Lucide only, each with a label or `aria-label`. No emoji in markup.

**Loading.** Skeletons for content areas; text only for short actions.

**Guardrail.** An ESLint rule (`no-restricted-syntax`) in `pages/` warns on:

- raw `<button>`, `<input>` and `<select>`;
- palette colour classes in `className` strings;
- `text-gray-300/400`, `slate-400` and `text-[10px]/[11px]`.

It is a lint warning only, not a test. It becomes an error in Phase 3.

### Phases

The user's rule is one PR per phase, deployed once.

The Run path PR is built as ordered commits, each passing its own tests, so a regression can be traced to one:

1. Adapter: feasibility test, then `check_only` gaps.
2. Ensemble Manager: `gaps` passed through.
3. UI: Review & run step, acceptance inline, Run graph and plain per-model Run removed for graph nodes, lock reasons.
4. UI: reorder and renames, Framing absorbs the outcome, Monitor & results merge, Summary removed, `StepShell` everywhere.

Phases run in this order: V1, then Run path, then Clean up.

| Phase | Scope |
|---|---|
| **V1: Visual foundations** | Tokens. `Alert`, `Tooltip`, `Checkbox`, `StatusBadge`. Lint rule (warn). Contrast, minimum size, focus and emoji fixed **only in files that survive the Run path phase** (see below). The #504 card moved off the dashed border. |
| **Run path** | Adapter `check_only` reports gaps and keeps checking; the Ensemble Manager saves with gaps. `ReviewRunStep` with its variants. Run graph removed from the map; the map stays. Acceptance moves from the dialog into stage 2. Per-model Run on graph nodes becomes "Run this model alone". Locked-step reasons. Outcome folded into Framing; drivers conditional. Steps renamed (Build the run, Inputs, Settings). Runs and Results merged into Monitor & results. Summary removed. Every step on `StepShell`. |
| **3: Clean up** | Delete the dead components. Lint rule becomes an error in `pages/modeling`. Remaining hand-written controls swapped. |

**Files that survive the Run path phase** are the ones V1 restyles:

- `FramingStep`, `ModelsStep`, `ThreadGraphSection`, `RunMap`, `DatasetsStep`, `UploadFiles`, `CollectionFiles`
- `MintParameters`, `MintRuns`, `MintResults`
- `MintProblemStatement`, `WizardRail`, `StepShell`, `FilteredByBanner`

V1 skips `VariablesStep`, `MintSummary` and the dead components.

### Acceptance criteria

**V1 is done when:**

- the four components exist with tests;
- the lint rule reports no contrast, size or emoji warnings in the surviving files;
- every interactive element in those files shows a focus ring on keyboard focus;
- nothing in the step order or behaviour changes (all existing tests pass unchanged).

**The Run path phase is done when:**

- on the wildfire sub-task (`l8blqe2lmx7lax6u`) on dev, walking the steps in order, the first control that can start a run is **Start run** on Review & run;
- the rail reads Framing, Build the run, Inputs, Settings, Review & run, Monitor & results, and every step uses `StepShell` with a title equal to its rail label;
- the map saves while an input has no dataset, and lists that gap;
- a graph with a gap **and** a bad link reports the bad link at save;
- opening Review & run makes no request to the plan route;
- Start run is disabled until every node's items are ticked;
- a sub-task with no graph runs from Review & run as it did from Runs;
- existing runs and results on graph sub-tasks are still shown;
- a sub-task saved on the old Summary step opens on Review & run.

**Phase 3 is done when:**

- the dead files are gone;
- `npm run lint` passes with the rule as an error in `pages/modeling`.

## Files likely affected

All under `ui-react/src/` unless noted.

**Phase V1:**

- `styles/globals.css`
- `ui-react/tailwind.config.ts`
- `components/ui/{alert,tooltip,checkbox,status-badge}.tsx`, new, with tests
- The surviving files listed above
- `ui-react/eslint.config.js`
- `ui-react/package.json`, adding `@radix-ui/react-tooltip` and `@radix-ui/react-checkbox` if they are not already present

**Run path:**

- `pages/modeling/thread/wizard/ReviewRunStep.tsx`, new
- `wizard/types.ts`
- `deriveStepStates.ts`
- `WizardRail.tsx`
- `MintThread.tsx`
- `ThreadGraphSection.tsx`: the run controls move out, the map stays
- `thread/FlowSettingsDialog.tsx`: becomes an inline per-node section
- `thread/MintRuns.tsx`
- `lib/ensemble-manager.ts`: the `gaps` type
- `mint-ensemble-manager/src/api/api-v1/services/graphExecution.ts`, `paths/threads/graph.ts`, and their tests
- `svo-adapter-service/app/main.py`, `svo-adapter-service/docs/api.md`, `svo-adapter-service/tests/test_graph_plan.py`

Also, for the reorder:

- `FramingStep.tsx`
- `VariablesStep.tsx`, folded into Framing
- `ModelsStep.tsx`
- `DatasetsStep.tsx`
- `MintParameters.tsx`
- `MintRuns.tsx`
- `MintResults.tsx`
- `MintSummary.tsx`, removed
- `MintProblemStatement.tsx`, for copy

**Phase 3:**

- The dead files listed under Current code/system summary
- Their tests

## API/schema changes

These are in the Run path phase only. There is no database change.

### Adapter

`POST /plans/graph` with `check_only: true` stops treating an unbound flow input as a node failure.

- `_plan_flow_node` gets an `allow_unbound` flag, set only for `check_only`.
- An unbound input is recorded and skipped, instead of raising `FLOW_INPUT_NOT_BOUND`. Its declared contract still comes from the flow, so links out of the node are checked.
- The check then runs to the end: links, edits, shared settings and compile.
- A graph whose only issues are unbound inputs answers `200`:

  ```json
  {"plan_id": null, "gaps": [{"node": "n1", "input": "<input id>"}], …}
  ```

- Any other problem still answers `422 GRAPH_DOES_NOT_CHECK_OUT`, with the gaps included as `FLOW_INPUT_NOT_BOUND` problems as today.
- Without `check_only`, nothing changes. A real plan still refuses an unbound input.

### Ensemble Manager

`PUT /v1/threads/{id}/graph` passes the adapter's `gaps` through in its response:

```json
{"graph": {...}, "gaps": [...]}
```

`gaps` is an empty array when there are none. Nothing else changes.

### Feasibility check

Before any Run path code starts, an adapter test plans a graph with one unbound input **and** one incompatible link. It must report the link problem. If the unbound input's contract cannot be known without the dataset, the design falls back to:

- saving with gaps;
- re-checking links when the gap is filled;
- recording that fallback under Decisions.

### Deploy order

All three services build and deploy together from one monorepo merge. A UI that sees no `gaps` field treats the response as today (no gaps), so a skew is harmless in both directions.

## Data flow

```
Build the run --PUT graph--> EM --check_only--> adapter
                                 (200 + gaps, or 422 problems)
Inputs ------- thread_data / thread_model_io (unchanged)
Settings ----- thread_model parameter bindings (unchanged)
Review & run   stage 1: reads only (graph, bindings, settings, last gaps)
               stage 2: Prepare run --POST graph/plan--> EM --> adapter
                        (registers datasets; returns plan id, reuse, acceptance items)
               stage 3: Start run --POST graph/run {plan_id, accepted_nodes}--> EM (unchanged)
```

## Risks and tradeoffs

- **Prepare run writes.** It registers datasets as Run graph does today. That is acceptable because it now happens on an explicit click, not on page entry.
- **Inline consent can be skimmed.** Mitigations:
  - per-node sections;
  - outside sends and others' edits listed first;
  - nothing pre-ticked;
  - Start run disabled until every node's items are ticked.
- **A saved graph with gaps is now normal.** Every reader of the saved graph must tolerate one that cannot run:
  - the Run map;
  - `ThreadGraphRunPanel`;
  - `MintRuns`' graph-run lookup.
  `planGraph` already refuses it with a clear problem.
- **The adapter change may prove harder than it looks** if an unbound input's output contract depends on the dataset. The feasibility check above decides this before any code.
- **Removing the plain Run button on graph nodes removes a habit.** "Run this model alone" keeps the path, made explicit.
- **The Run path PR is large** (about 15 UI files plus the adapter and the Ensemble Manager). Mitigations:
  - ordered commits, each passing its own tests;
  - the adapter feasibility test first;
  - one dev check against the combined criteria.

  Existing tests that target step ids or titles are updated in the same PR. A saved `summary` position maps to `review`.
- **No dev check between the review page and the reorder.** If the review page proves wrong, it is found after the reorder is built. The user accepted this to avoid building an interim step order.
- **Restyle churn.** V1 only touches files that survive the Run path phase.
- **The lint rule could be noisy.** It is a warning until Phase 3.

## Alternatives considered

- **Keep Run graph in Models, but disable it until Datasets and Parameters are done.** Rejected. The order conflict remains, and consent still comes in a pop-up.
- **Filter `FLOW_INPUT_NOT_BOUND` in the Ensemble Manager instead of changing the adapter.** Rejected. The adapter stops checking past a node with an unbound input, so the filter would save graphs whose links were never checked.
- **Plan on entering Review & run.** Rejected. Planning registers datasets and binds the plan to one user and one graph state. Doing it on every visit writes needlessly, and goes stale.
- **Always use a graph, even for one plain model.** Rejected. A graph allows one plain model and no sweeps.
- **Restyle everything first, reorder later.** Rejected. It restyles screens the Run path phase rewrites.

## Test plan

**V1:**

- unit tests for each new component;
- a test that `StatusBadge` always renders text;
- the lint rule run in CI as a warning.

**Run path, adapter:**

- `check_only` with an unbound input returns 200 with `gaps`;
- an unbound input plus a bad link returns 422 with both problems;
- a non-`check_only` plan still refuses an unbound input.

**Run path, Ensemble Manager:**

- `saveGraph` returns `gaps`;
- an existing test confirms the run route refuses a run without a valid plan and acceptances. Add one if missing.

**Run path, UI:**

- `ReviewRunStep` stage 1 makes no plan request;
- Prepare run shows the per-node sections, with nothing pre-ticked;
- Start run is disabled until all are ticked;
- a 409 or refused plan returns to stage 1;
- each variant renders: graph, no graph, graph plus off-map models, sweep;
- `MintRuns`: no plain Run on graph nodes, "Run this model alone" confirms, old runs still listed;
- `deriveStepStates` lock reasons.

**Run path, reorder:** step order and titles, Framing with an optional outcome, the Monitor & results merge, `summary` mapping to `review`.

**Dev check after each phase:** the acceptance criteria above, on the wildfire sub-task.

## Documentation plan

- Update this spec's Decisions as phases land.
- `svo-adapter-service/docs/api.md`: `check_only` gaps (Run path).
- `ui-react/CLAUDE.md`: the token, component and lint rules (V1).
- `knowledge-base`: update the thread workflow page, if one exists, with the new step order (Run path).
- The user guide (`mintproject/MINT_USERGUIDE`) gets a follow-up issue rather than an edit here.

## Rollout/rollback plan

- One PR per phase into `develop`, merged only on the user's go-ahead, since `develop` deploys dev.
- Each phase is a plain revert. V1's revert includes the lint rule and the `package.json` additions.
- The adapter `gaps` answer is additive. An older Ensemble Manager or UI ignores it.
- V1 ships before the Run path phase; the Run path phase ships before Clean up.

## Open questions

Each question has a proposed default; the spec is written to that default.

| # | Question | Blocks | Proposed default |
|---|---|---|---|
| 1 | Should the outcome be optional only on flow-only sub-tasks, or optional everywhere? | Run path | Optional everywhere; models that need it say so. |
| 2 | Keep "Run this model alone" on graph sub-tasks? | Run path | Keep, behind a confirm (above). |
| 3 | Should the UI copy say "sub-task" or "thread"? | V1 copy, Run path | "sub-task". |
| 4 | When a problem statement has a single task, should the left panel collapse it into the problem statement? | None (out of scope) | Leave as is. |
| 5 | Should Review & run show a rough cost, or only the list of what starts? | Run path | Only the list for now. |

## Decisions

**Accepted by the user (2026-12-03):**

- The audit's findings are the basis of this spec.
- Visual consistency is part of this spec, with foundations as an early phase.

**Approved by the user (2026-12-03, "lets do it"):**

- The spec, with the proposed defaults for open questions 1, 2, 3 and 5.
- A single Start run, on a Review & run step, with prepare and start as separate stages.
- Fix gaps in the adapter's `check_only`, not by filtering in the Ensemble Manager.
- Acceptance inline and per node.
- V1 limited to the files that survive the Run path phase.
- Phases 1 and 2 combined into one Run path phase. This avoids building an interim step order, and step ids and tests change once. The cost is no dev check between the review page and the reorder. V1 stays a separate, earlier PR; Clean up stays last.

**Feasibility check passed (2026-12-03):**

- A gap is taken as the type the flow's author declared, as the adapter already does for the region and collections (`_marked_input_contract`).
- `check_only` then checks the rest of the graph.
- Adapter tests:
  - a gap-only graph answers 200 with `gaps`;
  - a gap plus an incompatible link reports both;
  - a real plan still refuses the gap.
- No fallback is needed.

**Changed after review (2026-12-03):**

- The plan is no longer made on page entry. The skeptic found that it registers datasets and binds to a user.
- The gaps filter moved from the Ensemble Manager to the adapter. The adapter's `main.py:4264-4304` stops checking past a node that has an unbound input.
- Added terms, goals and non-goals, the Review & run variants, the Phase 1 step order, acceptance criteria, and the Appendix method.

**Deviations made while building (2026-12-03):**

- `Checkbox` wraps the native input, not Radix, to avoid a new dependency.
- `FlowSettingsDialog` stays, for a per-model flow run on a sub-task without a Run map. Graph runs accept inline.
- The map's reuse select no longer shows the plan's reasons. They appear in Review & run after Prepare run, where a plan exists.
- Nothing stores the wizard's step position (it always opens on Framing), so "a saved `summary` maps to `review`" has nothing to migrate. The `variables`, `results` and `summary` ids are removed outright.
- Settings stays locked until every input has data, as today. Review & run opens once a model is chosen, because it lists what is missing itself.
- After a per-model send from Review & run, the page moves to Monitor & results, as it does for a graph run. A declined acceptance stays on Review & run.
- `MintSummary` is no longer rendered. The file is left for the Clean up phase.

## User feedback / decisions

- 2026-12-03: "I think the UI UX from the part is still really confusing. We can skip parts to start a job. Lets audit the whole problem formulation and identify some best practices that we are missing and the flow."
- 2026-12-03: The user asked for styling best practices, then said "yes" to adding them to this spec with V1 early.

## Appendix: how the styling counts were made

Run from `ui-react/` on `develop` at abde7da.

```python
import os, re
files = [os.path.join(dp, f)
         for d in ("src/pages/modeling", "src/components/modeling")
         for dp, _, fs in os.walk(d) if "__tests__" not in dp
         for f in fs if f.endswith(".tsx")]
text = "\n".join(open(f).read() for f in files)
count = lambda p: len(re.findall(p, text))
print(len(files),
      count(r"<button\b"), count(r"<Button\b"),
      count(r"\b(?:text|bg|border|ring)-(?:gray|slate|zinc|blue|amber|green|red|orange|purple|emerald|yellow|sky|indigo)-\d{2,3}"),
      count(r"\b(?:text|bg|border)-(?:muted|primary|secondary|destructive|accent|foreground|background|card|popover|input|ring)(?:-foreground)?\b"),
      count(r"\btext-(?:gray|slate)-(?:300|400)\b"), count(r"text-\[\d+px\]"))
```

The other rows use the same approach with the obvious pattern. Contrast ratios use the WCAG relative-luminance formula, on white.
