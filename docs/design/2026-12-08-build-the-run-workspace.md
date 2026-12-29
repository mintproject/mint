# Build the run as one workspace: add models onto the map, links that make themselves

## Status

Approved (2026-12-09, user: "ok lets implement the design"). Built in draft PR #547 (2026-12-09); the Done-when checks on dev are owed. Architect and skeptic reviews folded in (both
"revise"; see Decisions). Written against `develop` at `e9389770`; built on branch `feat/build-the-run-workspace` from
`e6e16614`, which adds optional flow inputs (#546, D11). Code references are to `e9389770`. Items marked
**UNVERIFIED** were not confirmed in code or live.

**What to approve:** the proposed design (§1–§9), the scope line (UI only: no Ensemble Manager, adapter, catalog or
schema change), and the one-PR rollout.

**Mockup the user approved:** private canvas https://claude.ai/artifact/LqFDVoRYjnVaD99WQGaav9 (two artboards,
Build the run and Monitor & results). This spec follows it except where §Decisions records a deviation (D2, D5, D9).

Builds on:
- `2026-12-03-thread-model-graphs.md`, Phase 3 (the Run map). This spec replaces Phase 3's interaction model; the
  saved graph shape, the PUT route and the run path stay as Phases 1–2b built them.
- `2026-12-03-thread-wizard-redesign.md` (the wizard steps and rail).

## Objective

Make building a run something a domain scientist can do without being taught:

1. Picking a model visibly puts it on the map, and every model on the map runs.
2. Inputs link themselves when the answer is obvious, and say where their data comes from when it is not.
3. Every control in the map looks like a control and says what it does.
4. Monitor shows the same map, read-only, with each model's state and details beside it.

## User need

The user walked through the thread wizard on dev on 2026-12-08 and reported:

- "The graphs are cool but not super intuitive. There are buttons inside the graph but I have no idea they are
  buttons that should have something happen with them."
- "The stacked cards with the models below are hard to find."
- "I don't know if I check one if it's added to the graph. They don't seem like they are connected."

Asked whether a model should ever be on the sub-task but not in the run: "I don't think so." On drag-to-link:
accepted as an option "for those that would recognize it", with the From menu as the main path. On the mockup:
"Yes THAT is amazing!", then "Build the spec."

## Current code/system summary

Traced in code at `e9389770`:

- **Ticks never reach the map.** `ModelsStep` keeps the ticked cards in local state
  (`ui-react/src/pages/modeling/thread/wizard/ModelsStep.tsx:316`). It passes the map `threadRows`, the models
  already saved on the thread (`:348`, `:709-717`). The selection is saved only by Continue, which first PUTs a
  pruned graph, then calls `SetThreadModels`, then leaves the step (`:590-645`).
- **Two "in" states.** With no saved graph, `effectiveNodes` draws every thread model as an unlinked node in the run
  (`ui-react/src/lib/run-map.ts:334-344`), and the section says "each model runs on its own"
  (`ThreadGraphSection.tsx:368-372`). Once a graph is saved, a thread model that is not a node is dimmed with
  *Add to run* (`RunMap.tsx:216-243`). That was Phase 3's approved default; the user now rejects it.
- **The cards sit under the map.** The order is outcome banner, prerequisites notice, Run map, then availability note,
  search and cards (`ModelsStep.tsx:696-860`). The map's canvas is 480–900 px tall (`RunMap.tsx:749`), followed by
  the legend, the details panel, the link list and one reuse dropdown per node (`ThreadGraphSection.tsx:419-486`).
- **Ports are unlabelled buttons.** Every input, setting and output is a `<button>` styled like a label chip
  (`RunMap.tsx:139-140`, `:257-296`, `:311-326`). Input and setting buttons stay disabled until an output is picked,
  and say why only in a tooltip (`:260-262`). Linking is click an output, then click a target
  (`ThreadGraphSection.tsx:264-292`). The xyflow handles are switched off (`isConnectable={false}`,
  `nodesConnectable={false}`); no `onConnect` exists anywhere in `ui-react/src`. The model name is a button that
  opens the details under the canvas.
- **Suggestions need a click.** Dashed edges are drawn where an output and another flow's input share a
  standard-variable URI, never into a plain model, never for a setting, never into an input that already has a link
  (`run-map.ts:253-281`).
- **Monitor reuses the map with the controls inert.** `RunMapMonitor` renders the same port buttons, locked
  (`RunMap.tsx:790-821`). The selected node's details render under the map (`ThreadGraphRunPanel.tsx:519-531`):
  name, steps done/total, status, error, reused info, step list, edit messages, and *Edit this output and continue*
  (`:299-456`). That panel has no logs, file list or publish control; files are listed in `MintResults`.
- **Graph save rules** (Ensemble Manager, `mint-ensemble-manager/src/api/api-v1/services/graphExecution.ts:808-880`,
  route `paths/threads/graph.ts:358`):
  - A graph needs at least one node. Links may be empty, so a single unlinked node is a valid graph.
  - Each node's model must be on the thread (`GRAPH_NODE_NOT_IN_THREAD`). The same model may not appear twice.
  - The graph takes one plain model at most (`GRAPH_TOO_MANY_MODELS`). A plain model cannot take a link
    (`GRAPH_MODEL_LINK_TARGET`) and feeds from one output (`GRAPH_MODEL_ONE_OUTPUT`).
  - A pausing flow is refused (adapter, `GRAPH_NODE_PAUSES`).
  - Concurrency uses `base_updated_at`; a stale save gets `409 GRAPH_STALE`.
  - **An unbound flow input does not refuse the save.** Since `353d9ab7`, the adapter's check-only plan lists it in
    `gaps` and the PUT answers `{graph, gaps}`. Only the plan refuses it (`FLOW_INPUT_UNBOUND`).
  - There is no delete-graph call.
- **Removing a model from the thread is destructive.** `SetThreadModels` deletes the removed rows'
  `thread_model_execution_summary`, `thread_model_execution`, `thread_model_io` (dataset choices) and
  `thread_model_parameter` (settings) (`ui-react/src/graphql/generated/modeling.ts:1397-1420`).
- **Running.** With no saved graph, Review & run shows per-model controls (`MintRuns mode="submit"`,
  `ReviewRunStep.tsx:414-433`). With a saved graph it shows only Run graph (`GraphRunControls.tsx`). Models off the
  graph are listed as "Not in this run" and cannot be run there (`ReviewRunStep.tsx:254-262`).
- **Inputs step.** An input fed by a saved link shows a "Comes from <model>" card and leaves the counts
  (`DatasetsStep.tsx:766-793`, `:889-903`). A dataset bound before the link is ignored (`:849-850`).
- **Rail.** Six flat steps: Framing, Build the run, Inputs, Settings, Review & run, Monitor & results
  (`wizard/types.ts`).

## Non-goals

- No Ensemble Manager, adapter, catalog, Hasura or graph-schema change.
- Plain models (MODFLOW and other non-flow configurations) still cannot take a link, and a graph still takes one.
- Graph runs still take one value per setting (`parameter_values: Record<string, unknown>`,
  `graphExecution.ts:185`, `:1533`); per-model runs keep parameter sweeps.
- No converter (adapter-transform) nodes; they stay hints.
- No change to how a graph runs, reuses or is edited and rerun (Phases 1–2b).
- No change to `MintResults` and no new results table (§8).
- No change to the Framing, Inputs or Settings steps beyond the rail labels (§9).

## Proposed design

### 1. One workspace: catalog left, map right

`ModelsStep` lays out three regions in a wrapping row:

- **Catalog** (left, about 300 px). The outcome-ranked cards and search that sit under the map today. Ranking,
  outcome match, the data-availability filter and the other-regions toggle stay as they are.
  - A card has no checkbox. It has **Add to run**, or, once on the map, "On the map, in the run" and **Remove**. Both
    use the shared `Button`.
  - Under the name, one line says how the model would fit the current map: "Can take Transcripts from Transcribe",
    "Can fill Lexicon on Formulation finish" or "Makes the desired outcome". The line uses the same match as linking
    (§3).
  - On a sub-task with a saved graph, a model the graph cannot take shows its reason in place of the button: "pauses
    for review; a run graph cannot take it" or "a run graph takes one plain model". On a sub-task without a graph the
    button stays, because per-model runs can take it (§2).
- **Map** (centre, the rest of the width).
  - An outcome strip above the canvas replaces the Outcome node: "Desired outcome **X**", then either "✓ <model>
    makes it" or "No model on the map makes it yet".
  - Under the strip sits one status line (§3). It reports each action in words, and carries **Undo** for the last
    link change.
  - An empty map says "Add a model from the list to start."
- **Side panel** (right, about 300 px, only while a model is selected). See §6.

At phone width the three regions stack. The step's Continue no longer saves anything, because every action saves as
it happens. It only moves on to Inputs. Its hint counts what is still open, for example "1 input needs a source" or
"N in the run · M datasets to pick next".

### 2. Add and Remove: on the map means in the run

A model on the sub-task is drawn on the map and runs. The dimmed "not in the run" node, its *Add to run* control, the
legend's "dimmed" entry and the "K models are not in this run" summary all go. The exceptions are the two states the
server or an old thread can force, and they are drawn as what they are (§2a), never offered as a choice.

**One owner.** A new hook, `useRunEditor(thread, catalog)` in `src/hooks/useRunEditor.ts`, owns everything that
writes in this step:

- both writes, `SetThreadModels` and `PUT /threads/{id}/graph`;
- one lock, so every control is busy while a write is in flight and a double click cannot race;
- the graph snapshot, which each PUT's response replaces;
- the compensation on failure.

`ModelsStep` (the cards) and `ThreadGraphSection` (the map) both call it. The pure body builders stay in
`lib/run-map.ts`. The PUT body for a new model is built from its catalog row (needs, output contracts, flow flags),
not from `rows`, because `rows` does not hold the model until the thread is refetched. `onUpdated` (the thread
refetch) runs once, after the last write of an action.

**Add on a sub-task with a saved graph:**

1. `SetThreadModels` inserts the one row, using the UI mutation, never the Ensemble Manager models route, which wipes
   the thread. The mutation returns the new row's id (`insert_thread_model.returning.id`).
2. `PUT` with the node and the automatic links (§3), carrying `base_updated_at`.
3. On `409 GRAPH_STALE`: refetch the graph, rebuild the body on the fresh snapshot, and retry once.
4. On any other refusal, or a second stale answer: remove the inserted row by its id. That row has no runs, inputs or
   settings yet. The map stays as last saved, and the refusal shows through `graphCodeMessage`.
5. If that compensating remove fails too, the row stays on the sub-task outside the graph. §2a's repair banner shows
   it on the spot, and on every later load.

**Add on a sub-task without a saved graph:** `SetThreadModels` only. Every model is drawn in the run, and Review & run
offers per-model runs as today. Links are offered, not made (§3, D3). Accepting the first offered link creates the
graph. The note that confirms it says what changes: "These models will now run together as one graph. A graph run
takes one value per setting; to sweep a setting over several values, run models one by one instead." The note also
names any model the graph leaves out (`editBase`'s `leftOut`: a pausing flow, a second plain model).

**Remove** (the node's ×, the card's Remove, the panel's Remove from run):

- **Blocked while a run is moving.** If any unified run or model execution on the sub-task is not terminal
  (`activeGraphRunId`, `isUnifiedRunTerminal`, `execution_summary`), Remove is disabled. Its reason says: "A run is
  in progress. Remove models after it ends or is cancelled."
- **Confirm when there is something to lose.** Before the dialog opens, the hook refetches the thread's execution
  data. The dialog then names what goes, from that fresh data: runs from `execution_summary[model]`, dataset choices
  and setting values from `model_ensembles[model]`, links from the graph. For example: "Remove Dictionary? Its 2
  runs, its dataset choices and its settings on this sub-task are deleted. 1 link goes with it." A model with nothing
  to lose is removed without a dialog.
- **Order.** First `PUT` the graph without the node, its links and the edits on its outputs (`removeNodeBody`), with
  the same stale retry. Then `SetThreadModels` removes the row. If the second write fails, §2a shows the missing
  node.
- **Last node.** A saved graph needs one node and there is no delete-graph call. Removing the last model skips the
  PUT and leaves the graph's node behind, pointing at a model no longer on the sub-task.
  - The map hides such nodes while no model is left, and shows the empty state.
  - Adding the same model again revives that node as it was.
  - Adding a different model sends a body of the live thread models' nodes plus the new node. The missing node is
    replaced, because `editBase` would otherwise return the saved graph unchanged (`run-map.ts:373`) and
    `addNodeBody` would skip a model it thinks is present (`:461`).
  - While such a node exists, Review & run shows today's missing-model alert.

### 2a. When the sub-task and the graph disagree

These states arise from:
- threads saved under Phase 3, which allowed models outside the graph;
- a failed second write;
- `MintModels.tsx` (`:251`, `:370`) and `GuidedModelSetup.tsx` (`:224`, `:602`), which call `SetThreadModels`
  without touching the graph.

On load the map compares the sub-task with its saved graph, and **writes nothing on open**:

- **A model on the sub-task that is not in the graph** is drawn with an amber border and the line "Not in the run
  graph yet". One banner above the map says: "N models on this sub-task are not in the run graph." Its button,
  **Add them to the run**, sends one PUT with all of them that the graph can take.
- **A model the graph cannot take** (a pausing flow, a second plain model) shows the reason ("pauses for review; a run
  graph cannot take it") and **Remove**, and stays out.
- **A graph node whose model left the sub-task** keeps today's "Missing model" card and the "Remove missing models"
  control.

This is the only place the old two-state picture appears. It shows as a repair, with the reason, never as a choice
the user made.

`MintModels` and `GuidedModelSetup` are not rewired in this round; the banner covers what they leave behind
(§Decisions D7).

### 3. Links: made when obvious on a graph, offered otherwise

**The match.** An input of node A matches an output of node B when B ≠ A and both carry the same standard-variable
URI. Outputs on A itself never count. A link must also pass `linkRefusal`, which refuses a self-link, a loop, a plain
model as target, a second link into an input, and a second output of a plain model. This is today's suggestion rule
(`run-map.ts:253-281`), moved into one shared helper that the cards' fit lines use too. Dashed suggestion edges and
their "Add link" chips go.

**When a model is added:**

- **Into the new model.** Each of its inputs (never settings) with exactly one match gets that link.
- **Out of the new model.** Each unlinked input on the map whose only match is now the new model gets that link,
  unless the input's node already has runs (`execution_summary`) or a reuse policy set. Rewiring a node with history
  is offered, not made.
- **Never** into an input that already has a link, into an input with a dataset chosen, into a plain model, or into a
  setting. "A dataset chosen" means what the Inputs step reads as an assignment for that model and input:
  `assignmentsFromBindings(ensembles, persistedData)` over `execData` (`DatasetsStep.tsx:819`), passed down from
  `MintThread`. On a fresh sub-task almost nothing is chosen yet, so this guard matters mainly for older ones.
- **Two or more matches** are never guessed. The input's From menu says "2 outputs fit: choose one".

**Made or offered:**

- **On a sub-task with a saved graph**, links are made in the same PUT as the node. Each such input shows "Linked
  automatically" with **Undo**, and the status line says it in words: "Formulation finish was added: its Transcripts
  input linked itself to Transcribe."
- **On a sub-task without a graph**, the same matches are offered and nothing is saved. Each such input shows "Link
  from Transcribe?" with **Link**. The first Link creates the graph with the note in §2. Once a graph exists, later
  adds make their links (D3, the user's choice).

**The automatic marker** is kept for the session in the hook, keyed by the link itself (from node and output, to node
and input), never by its index in the list. It is not saved. After a reload, an automatic link reads like any link
and is changed through its From menu (D8).

**A second producer arriving later** never moves an existing link. The status line says so: "Dictionary's
Transcripts could also come from <new model>; it stays on Transcribe."

**Remove, then Add again** brings back only the unique matches. Links made by hand, setting links included, are not
restored. The Remove dialog names the links that go, so the user knows before confirming.

### 4. The node: plain labels, a From menu on every input

The node is split into `BuildNode` and `MonitorNode`, over shared layout and handle code (`RunMapNode` today mixes
both behind `monitoring` flags).

A `BuildNode` card shows:

- **Header.** The name, a button that opens the side panel, underlined so it reads as one. The Flow or Model badge.
  A × button labelled "Remove <name> from the run".
- **Needs.** One row per input, and one per shown setting. The row height is fixed, so the handles can be placed
  before the browser measures anything. Each row has:
  - a dot on the left edge, filled when linked and amber when the input has no source;
  - the label in plain text, with "· setting" after a setting;
  - a **From** menu, a native `<select>` inside `components/`, labelled "Where <input> of <model> comes from", with
    the `nodrag nopan nowheel` classes so the canvas leaves it alone;
  - one line under it: "Linked automatically · Undo", "Link from X? · Link", "You pick the files on Inputs", "Uses
    the flow's default", or "Needs a source" in amber. An optional input with no source reads "Optional: uses the
    flow's default when empty" and is never amber (D11).
- **Makes.** One row per declared output. The label is plain text with a dot on the right edge, and an "Outcome" tag
  when it is the desired outcome.

The From menu lists, in order:

1. "Choose a source…", only while unset.
2. The matching outputs, as "<output> — <model>".
3. Under "Other outputs", every other output on the map. The adapter checks fit on save, as today; a misfit comes
   back as `GRAPH_LINK_INCOMPATIBLE` and shows on the input.
4. "A dataset (pick it on Inputs)" for an input, or "The flow's default" for a setting.
5. For an optional input only, "Leave empty (the flow's default)". Choosing it removes the link, and the Inputs step
   lists the input as optional, as it does today (D11).

Choosing an output replaces any link on that input in one PUT. This changes Phase 3, which refused a second link until
the first was removed. The status line names the old source and offers **Undo**: "Transcripts now comes from X
instead of Y · Undo". Choosing the dataset or default entry removes the link.

**Which settings get a row.** Phase 3 drew a setting port only when it was linked or while picking, because drawing
every flow setting made cards unreadable. This spec keeps that limit. Each flow node gets a disclosure, "Settings a
link can fill (N) ▸", which opens rows for the linkable settings (the set Phase 3 computes from the flow settings
route). A linked setting always has a row.

**Plain models.** A plain model's inputs show their label and "From a dataset (pick it on Inputs)" as fixed text, with
no menu. Once one of its outputs feeds the graph, its other outputs say "a plain model feeds the run from one output"
and offer no handle.

Port buttons, click-then-click linking and the pending-pick banner are removed. The From menu is the keyboard and
screen-reader path.

### 5. Drag to link, for those who expect it

Drag is built after the From menu works, as its own commit in the same PR, so a browser check of handle alignment can
gate it without holding up the rest.

What has to change:

- **Turn connecting on**, writable maps only, so Monitor stays inert. That means `nodesConnectable`
  (`RunMap.tsx:765`), the per-node `connectable` (`:639`) and every `Handle`'s `isConnectable`. The `selectable: true`
  workaround at `:637` stays.
- **Make the dots real handles.** Output handles are `type="source"`; input and shown-setting handles are
  `type="target"`.
  - They are 12 px dots, styled with negative offsets so they sit on the card edge.
  - Their positions in `handlesFor` match the fixed row heights.
- **Check a link the same way everywhere.** One lib function, `connectionToLink(connection, view)`, parses handle ids
  (the inverse of `inputHandleId`, `outputHandleId` and `settingHandleId`) and returns a link or a refusal.
  `isValidConnection`, `onConnect` and the tests all use it; jsdom cannot drag.
- **Reuse the menu's save.** `onConnect` calls the same save path as the From menu. A drop onto a linked input
  replaces the link, with the same Undo.
- **Explain a refused drop.** A refused drop reaches only `onConnectEnd`, with an invalid connection state. That
  handler writes the reason to the status line.
- **Show targets while dragging.** While a drag is in progress (`useConnection`, read inside the node component),
  each target that would accept it gets a blue ring, and the others fade.
- **Keep the view still.** `key={shape}` (`RunMap.tsx:724`, `:756`) remounts the canvas whenever the layout changes,
  which would reset the view after a link reflows the columns. It is dropped, and the viewport is kept across saves.
- Collapsed settings have no handle; opening the disclosure shows their dots.

A one-line hint sits under the map once two models are on it: "Filled dot = linked. Change a source with an input's
From menu, or drag from an output dot to an input dot." Nodes stay non-draggable; layout stays automatic.

### 6. Side panel

Selecting a model's name opens a panel beside the map. It replaces `RunMapDetails` under the canvas and shows:

- the name, kind and description;
- **Needs:** each input and setting with its source in words, such as "From Transcribe · Transcripts (linked
  automatically)", "A dataset you pick on Inputs" or "No source yet";
- **Makes:** each output with what it feeds ("Feeds Dictionary, Formulation draft"), "The desired outcome" or "Not
  used by another model yet";
- **Reuse an earlier result:** the reuse select, moved here from the list under the map;
- **Edits:** an output edit recorded on this model ("reads <dataset>, recorded by <user> <age>" with Remove), moved
  here from the link list;
- **Remove from run**, under the same rules as the node's ×;
- the contract detail Phase 3's panel shows (standard-variable ids, formats), behind "Show variable ids".

The link list and the reuse list under the map go.

### 7. Monitor: the same map, read-only

`RunMapMonitor` draws `MonitorNode` cards in the Build layout, without any control:

- **Node.** Name, badge, and state badge (Waiting, Running, Completed, Failed, Cancelled, Skipped, Reused). A progress
  bar from steps done over total. One detail line, such as "Step 2 of 3". Takes and makes rows as plain text
  ("Transcripts ← Transcribe"). No menus, buttons or connectable handles.
- **Edges.** Solid once the source node has completed or been reused, dashed before.
- **Selection.** Clicking a name opens a side panel beside the map, replacing the details rendered under it.
  - The default selection is today's: the failed node, else the running one, else the first.
  - The panel holds what `renderNode` shows today, unchanged: steps with states, error, reused info, edit messages
    and *Edit this output and continue*.
  - Today's line "What the run made is listed under Results below" stays.

The run controls (Refresh, Cancel run) stay where `MintRuns` puts them today. The mockup's run header, View log
button and per-file Open/Publish are not in this build (D5, D9).

### 8. Results

`MintResults` is unchanged and stays the one results list (D5, D9).

### 9. Rail grouped into three phases

`WizardRail` gets three group headings over the same six step ids. Only labels change:

- **Problem formulation:** Framing
- **Build the run:** Models & links (was "Build the run"), Inputs, Settings, Review & run
- **Monitor results:** Monitor & results

The `models` step's page title stays "Build the run". The rail summary under it reads "N models, M links". This was in
the approved mockup and costs a label change, so it stays in scope.

## Files likely affected

All under `ui-react/src/`:

| File | Change |
| --- | --- |
| `hooks/useRunEditor.ts` (new) | Both writes, one lock, snapshot, stale retry, compensation, session auto-link marker, Remove gating and fresh counts |
| `pages/modeling/thread/wizard/ModelsStep.tsx` | Three-region layout; card Add/Remove through the hook; Continue only navigates; `pruneForSelection`, `GraphPrune` and the prune dialog removed |
| `pages/modeling/thread/wizard/ThreadGraphSection.tsx` | Hosts map, status line, repair banner and side panel through the hook; link list, reuse list and pending banner removed |
| `components/modeling/RunMap.tsx` | `BuildNode` and `MonitorNode` over shared layout; From menus; settings disclosure; xyflow connect on writable maps; drag highlighting; outcome strip replaces the Outcome node; legend reduced; `key={shape}` dropped |
| `components/modeling/RunMapPanel.tsx` (new) | Side panel for Build; Monitor's panel wraps `renderNode` |
| `lib/run-map.ts` | Shared match helper; `autoLinks`, `offeredLinks`, `fromOptions`, replace-link body, `connectionToLink`, card fit lines, last-node replace body, thread–graph diff for §2a; suggestion views removed |
| `pages/modeling/thread/ThreadGraphRunPanel.tsx` | Selected node in a side panel |
| `pages/modeling/thread/wizard/WizardRail.tsx`, `types.ts` | Group headings; `models` label |
| `pages/modeling/MintThread.tsx` | Pass `execData` assignments, execution summary and the active-run flag into `ModelsStep` |
| `pages/modeling/thread/wizard/ReviewRunStep.tsx` | "Not in this run" list reads the §2a reasons |
| Tests in §Test plan | Updated and added |

Not changed, named for review: `pages/modeling/thread/MintModels.tsx` and `pages/modeling/GuidedModelSetup.tsx`
(other `SetThreadModels` callers, D7).

## API/schema changes

None. The UI uses the existing `SetThreadModels` mutation, `GET`/`PUT /threads/{id}/graph`, and the catalog's flow
settings route. The automatic-link marker is not stored.

## Data flow

1. **Add with a graph:** `SetThreadModels` insert, then `PUT` (node plus automatic links) to the Ensemble Manager,
   which runs the adapter's check-only plan and answers `{graph, gaps}`. That becomes the snapshot, then the thread is
   refetched. A stale answer refetches and retries once; any other refusal runs `SetThreadModels` to remove the
   inserted row.
2. **Add without a graph:** `SetThreadModels` insert, then refetch; links are offered. **Link:** `PUT` of `editBase`
   plus the link, then the note.
3. **From menu or drag:** `PUT` with the link replaced; the snapshot updates and the status line offers Undo.
4. **Remove:** active-run check, then a fresh execution-data read, the confirm dialog if anything is lost, `PUT`
   without the node (skipped for the last node), and `SetThreadModels` remove.
5. **Load:** compare the sub-task with the graph and draw §2a states; nothing is written.
6. **Inputs and Monitor:** unchanged data paths.

## Risks and tradeoffs

- **Two writes per Add are not atomic.** Mitigated by one lock, a stale retry, compensation, and §2a's repair banner
  for whatever is left. The banner never writes until clicked.
- **Remove is one click from data loss.** Today the loss happens at Continue behind a prune confirm, so it is just as
  real but less visible. Remove is blocked during a run and confirms from fresh data. Another user could still start
  a run between the dialog and the click; the window is seconds and the same as today's Continue.
- **Automatic links can be wrong.** The evidence is the same URI match today's suggestions use, and the adapter still
  checks fit. Every automatic link says so on the input, has Undo, and appears in the status line. After a reload the
  marker is gone (D8).
- **Order matters.** What links itself depends on what is on the map when a model is added. The status line reports
  later producers rather than moving links.
- **Two run paths remain.** A sub-task without a graph runs models one by one, and the first link changes that. The
  note at the first link says what changes, sweeps included.
- **Models a graph cannot take.** On a sub-task with a graph, a pausing flow or a second plain model cannot be added.
  On a sub-task without one, they can, and the first link's note names what the graph leaves out. This is
  today's rule, now visible on the card.
- **xyflow connect inside custom nodes.** Handle positions and fixed row heights must agree. Phase 3's dev check found
  alignment problems only a browser shows. Drag is a separate commit and a Done-when item.
- **Scope.** This touches the busiest step of the wizard and three large components. It ships as one PR with a
  checklist, as earlier phases did.

## Alternatives considered

- **Keep checkboxes and draw ticked models on the map at once, unsaved.** Rejected: it keeps a pending selection that
  Continue saves, and the map would show what the server has not accepted.
- **Make the first link automatically, with Undo.** Rejected by the user in favour of offering it (D3): the first link
  changes how the sub-task runs.
- **A graph from the first Add.** One run path, but it drops per-model runs and parameter sweeps for new sub-tasks.
  Rejected by the user (D3).
- **Store the automatic-link marker in the graph.** Needs a schema change; rejected for this round (D8).
- **Suggest sources for settings by name.** Settings carry no standard variable, so any match would be a guess.
  Rejected; the mockup's "Use Draft lexicon" button is dropped (D2).
- **Drag as the only way to link.** Rejected by the user; drag is an option beside the From menu (D4).
- **A new results table, run header, log viewer and file actions in Monitor's panel, as the mockup draws.** Deferred:
  no log source in the run panel, publish lives in `MintResults`, and none of it answers the three reported problems
  (D5, D9).
- **An Ensemble Manager delete-graph call for the last node.** Cleaner, but an API change. The explicit replace body
  covers it (§2).
- **Rewire `MintModels` and `GuidedModelSetup` through the hook.** Right eventually; out of scope here, and covered by
  the repair banner (D7).

## Test plan

**Unit** (`lib/__tests__/run-map.test.ts`):
- The match helper: same URI on another node, never the same node, never a setting.
- `autoLinks`:
  - one match links, two do not;
  - an input with a link or a dataset choice is skipped;
  - a plain-model target and a setting are never linked;
  - out-of-new-model links only fill an input whose sole match is the new model, and skip nodes with runs or a reuse
    policy;
  - loops and self-links are refused.
- `offeredLinks`: the same matches on a sub-task without a graph, with nothing saved.
- `fromOptions`: order (matches, others, dataset or default); a plain-model input has none.
- The replace-link body: one link per target; an edit on the old source is dropped when nothing else reads it.
- `connectionToLink`: handle ids parse back to the link or the refusal `linkRefusal` gives.
- The last-node replace body: same model revives, a different model replaces.
- The thread–graph diff: models outside the graph, ineligible models, missing nodes.
- The card fit lines.

**Hook** (`hooks/__tests__/useRunEditor.test.ts`, with `SetThreadModels` and the PUT mocked):
- Add order: insert, then PUT, then refetch.
- A stale PUT retried once on the fresh snapshot.
- A refusal removes the inserted row by its returned id.
- A failed compensation leaves the §2a state.
- A double Add is serialised by the lock.
- Remove order: PUT, then remove; the last node skips the PUT.
- Remove is blocked while a run is active.
- The confirm counts come from the refetched data.
- The marker is keyed by the link tuple, and survives a removal elsewhere.

**Component:**
- `ModelsStep.test.tsx`:
  - cards show Add or Remove, and the reason on a graph sub-task for a pausing flow or a second plain model;
  - Continue makes no write;
  - the prune dialog is gone.
- `ThreadGraphSection.test.tsx`:
  - "Linked automatically" with Undo, and "Link from X?" with Link and the first-link note;
  - the From menu replaces a link with Undo;
  - choosing the dataset entry removes the link;
  - the status line texts;
  - the repair banner sends one PUT and writes nothing on load;
  - `409 GRAPH_STALE`;
  - the side panel and its reuse select.
- `RunMap.test.tsx`:
  - no port buttons;
  - labelled selects and the settings disclosure;
  - `isValidConnection` refuses what `connectionToLink` refuses;
  - `onConnect` and `onConnectEnd` call their handlers;
  - Monitor renders no select and no connectable handle.
- `ThreadGraphRunPanel*.test.tsx`: the selected node in the side panel, and the default selection.
- `WizardRail.test.tsx`: three group headings and the new label.
- `ReviewRunStep.test.tsx`: the §2a reasons in "Not in this run".
- Existing tests that use `run-map-add-`, `run-map-in-`, `run-map-accept-`, the pending banner or the prune dialog
  are rewritten or removed.

**Checks:** `npm test`, typecheck, lint and format in `ui-react`. There is no browser end-to-end suite in `ui-react`.

**Done when** (on dev, after the merge deploys):

Happy paths, on the wildfire thread `l8blqe2lmx7lax6u`:
1. Remove Dictionary (the dialog names its runs and link), then add it again. It lands with Transcripts linked
   automatically to Transcribe, and Undo removes that link.
2. Formulation finish's Lexicon input is linked from Formulation draft by dragging, then again through its From
   menu after choosing "Leave empty (the flow's default)", which the map shows as optional, not amber.
3. Choosing "A dataset" on an input sends it to the Inputs step's list.
4. Run graph's plan check passes with no new refusal code.
5. Monitor shows the read-only map with the side panel.
6. Handles line up with their rows in Chrome and Safari.

Paths that change how a sub-task runs, on a fresh sub-task:
7. Two unlinked models offer per-model runs on Review & run.
8. Adding a third model whose input matches shows "Link from X?". Link creates the graph and shows the note.

Failure and repair paths:
9. Remove is disabled while a run on the sub-task is active.
10. A sub-task with a model outside its saved graph (made with the old UI, or through Guided setup) shows the repair
    banner. Open writes nothing; the button adds the model.
11. A refused Add, for example a second plain model forced through a stale tab, leaves the sub-task as it was.
12. Two tabs: a save in one makes the other's next save retry on fresh data without losing either change.
13. An input with two producers on the map is not linked, and its menu says "2 outputs fit: choose one".

## Documentation plan

The user-facing copy lives in the components. No setup or API documentation changes. The thread-model-graphs spec
gets a line under Phase 3 pointing here as its successor interaction model.

## Rollout/rollback plan

- One branch (`feat/build-the-run-workspace`) and one draft PR against `develop` with a checklist, merged once.
  Inside it, drag is its own commit after the From menu.
- Merging to `develop` deploys dev, so the merge waits for the user's go-ahead.
- No migration and no flag. Saved graphs keep their shape.
- Rollback is a revert of the UI commits. Graphs and thread rows written meanwhile stay valid for the old UI, which
  shows every graph node as in the run.

## Open questions

None open. Remove confirms only when there is something to lose (D10); say if you want every Remove to confirm.

## Decisions

- **D1** (user, 2026-12-08): no model is on the sub-task without being in the run, as a choice. §2a's repair states
  are the only exception, shown with their reason.
- **D2** (2026-12-08, deviation from the mockup): no suggested source for settings. The mockup's "Use Draft lexicon"
  had no evidence behind it, because settings carry no standard variable. The From menu lists every output for a
  setting instead.
- **D3** (user, 2026-12-08): on a sub-task without a graph, links are offered with one click, and the first click
  creates the graph with a note on what changes (sweeps included). Once a graph exists, links make themselves.
  Rejected: a link made automatically at first, and a graph from the first Add.
- **D4** (user, 2026-12-08): drag-to-link is built in this round as an option beside the From menu, as a separate
  commit in the PR (skeptic: its alignment needs a browser check).
- **D5** (2026-12-08, deviation from the mockup): no View log and no per-file Open/Publish in Monitor's panel. The run
  panel has no log source, and publishing stays in `MintResults`.
- **D6** (2026-12-08): plain models still take no link, and a graph still takes one. The limit is the Ensemble
  Manager's; lifting it is backend work outside this spec.
- **D7** (2026-12-08, review): `MintModels` and `GuidedModelSetup` keep calling `SetThreadModels` alone. The repair
  banner shows the state they leave.
- **D8** (2026-12-08, review): the automatic-link marker is session-only, keyed by the link. The skeptic asked for a
  persistent summary; that needs a schema change, rejected for this round.
- **D9** (2026-12-08, review): cut from this round: the mockup's Monitor run header, `MintResults` reordering and
  scroll-to. They do not answer the reported problems. The rail grouping stays, as a label change from the approved
  mockup.
- **D11** (2026-12-09): a flow input may be optional (adapter #546, live on dev). An optional input left with no link
  and no dataset is left out of the plan, and the setting it fed keeps its default; it is not a gap. The UI reads the
  catalog's `is_optional` (already carried as `needs[].optional`), offers "Leave empty (the flow's default)" in its
  From menu, and never marks it amber or counts it as open. Flow authors declare data a piece reads as a flow input
  with a variable, wired to the piece's setting, even when the piece takes a location: that is what lets the map link
  it. Formulation finish was re-registered this way (`e22aca1f`, lexicon and backbone optional).
- **D10** (2026-12-08, review): Remove is blocked while any run on the sub-task is moving. It confirms, from freshly
  read data, only when runs, dataset choices, settings or links would be lost.
- **Reviews** (2026-12-08): the architect and the skeptic both said revise. Folded in:
  - one owner hook with one lock (architect);
  - the PUT body from the catalog row, and the refetch after the last write (architect);
  - compensation by the returned row id, and its failure case (both);
  - a stale retry, then rollback (skeptic);
  - the repair states and the banner, with no write on open (skeptic);
  - the `leftOut` models named, and their cards' reasons (both);
  - graph runs confirmed to take single values (architect, `graphExecution.ts:185`, `:1533`), which led to D3;
  - out-of-new-model links skipped into nodes with history, the match on other nodes only, and later producers
    reported rather than moved (skeptic);
  - Undo for replaced links (skeptic);
  - the marker keyed by tuple, `BuildNode` and `MonitorNode`, and `connectionToLink` (architect);
  - the xyflow switches, `nodrag nopan nowheel`, `onConnectEnd`, and dropping `key={shape}` (architect);
  - the explicit last-node replace (architect);
  - the other `SetThreadModels` callers (architect);
  - failure-path Done-when items and hook tests (skeptic);
  - the scope cuts (skeptic).

## User feedback / decisions

- 2026-12-08: reported the three problems quoted under User need.
- 2026-12-08: "I don't think so" to a model on the sub-task but not in the run, and "yes?" to drag, then asked
  whether links are inferred.
- 2026-12-08: approved the mockup ("Yes THAT is amazing!").
- 2026-12-08: "I do like the drag point to point as an option, for those that would recognize it. Build the spec."
- 2026-12-08: for the first link on a sub-task without a graph, chose "Offer it, one click".
- 2026-12-08: the lexicon is an input, not a setting; optional inputs expected to work ("i thought we had optional
  inputs"), which led to #546 and D11.
- 2026-12-09: approved the spec: "ok lets implement the design".
