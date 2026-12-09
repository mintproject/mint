# Thread model graphs: one model's output feeds other models

## Status

Implementing (2026-12-03). The user approved the spec after the four reviews, with all open questions answered by the recommended defaults. Phase 0 (checks and spike S1) is done and recorded under Decisions. Phase 1 (1a, 1b, review fixes, 1c) is built offline on branch `feat/thread-model-graphs-p1` (four commits, not pushed, not deployed); merged as PR #499 and deployed to dev; the dev check found three defects, fixed on PR #500, which also carries Phase 2a (built offline, one model node per graph). Phase 2b (edit-and-rerun, setting links, reuse policy, E6) merged as PR #501 and deployed to dev. Phase 3 (the Run map, UI only) is built on `feat/thread-model-graphs-p3`. Deviations are under Decisions.
Built on `develop` of mintproject/monorepo, in worktree `thread-model-graphs` (branch
`docs/thread-model-graphs`). Code references are to the worktree as checked on 2026-12-03. Items
marked **UNVERIFIED** were not confirmed in code or live, or could not be checked in this session.

**What to approve:** the phase list (§Rollout), the one-pipeline-per-graph shape with its Phase 0
gates, and the security requirements E1–E10 (§Proposed design, §6). Nothing beyond Phase 0 is built
until the spike results are recorded.

**To confirm** (each `[ASSUMPTION — confirm]` below is listed here too):
1. Primary user is a domain scientist; authors and admins are secondary.
2. Localex and Wings are out of scope for this spec.
3. Cross-user reuse is off by default.
4. Secret-using nodes are never reused by default. (Resolved by review; pending user confirmation.)
5. Admin may view and cancel any graph, but may run another user's graph as themselves only with their
   own acceptance. (Resolved by review; pending user confirmation.)
6. Fingerprint-less inputs always rerun.

Builds on:
- `2026-11-19-flows-as-models.md` (flows are graphs of pieces; thread run path; non-goals)
- `2026-11-20-flow-pause-for-edit.md` (pause as segments; one pause per flow; **not used in graphs**)
- `2026-11-20-flow-authoring-in-the-ui.md`
- `2026-10-28-svo-adapter-workflow-token-lifecycle.md` (per-run token and keeper)
- `2026-09-28-svo-owned-composite-model-workflow.md`, `2026-09-24-single-model-workflow-pipeline.md`
- `2026-11-07-output-file-binding.md` (archived file binding for plain model outputs)
- `2026-12-02-transcription-flow-step.md`

## Objective

In a MINT/DYNAMO modeling thread, let the output of one model feed the inputs of other models. The
user builds a graph across models. The thread runs the graph as one unit, and shared upstream work is
done once. When the user edits an intermediate output, a rerun redoes only what depends on that edit.

Driving example: recordings go through the "Transcribe only" flow. Its transcript folder (standard
variable `document_collection__text`) feeds three analysis flows (Dictionary, Narrative, Formulation
sensemaking). Each analysis flow's corpus input takes `document_collection__text`. Transcription runs once;
its output is used three times.

Today the thread runs the selected models side by side, each on the thread's bound datasets. Nothing
links them. A flow's steps can only be pieces; a flow cannot contain a model or another flow. The
workaround (one combined flow per analysis flow, with transcription copied in front) transcribes three
times and ingests three times.

## User need

- **Primary user:** a domain scientist running a modeling thread. Knows the subject and the data at a
  reading level. Does not write code. Runs flows and models from the thread screens. (Source: the driving
  example and the user's decisions of 2026-12-03. No requirements-interviewer profile exists.)
  **[ASSUMPTION — confirm]:** this is the only primary user.
- **Secondary user:** the author of a flow or model, who decides what it takes and produces.
  **[ASSUMPTION — confirm]:** authors do not build thread graphs.
- **Secondary user:** an admin (`modelcatalog_admin`). Can view and cancel any graph. (Review decision; see
  §6.)
- **Job-to-be-done:** get one set of results from several analyses that share a preparation step, without
  paying for that step more than once; and review an intermediate result by editing it and rerunning only
  what it affects.
- **Current pain:** the workaround repeats transcription and ingest per analysis flow. Models cannot be
  chained at all. Results from one model cannot be handed to another. A human review of a draft means
  running the steps by hand.
- **Definition of success:** the user draws one graph in the thread (Transcribe, then Dictionary, Narrative,
  Formulation), runs it once, and sees one run with each node's status and all results. Transcription runs
  once (visible in the run record). A plain model (for example MODFLOW) can sit in the graph. The user edits
  an output (for example Formulation's draft lexicon), saves the edit, and reruns: every node not downstream
  of the edit is shown as "reused", and only the rest runs. **[ASSUMPTION — confirm]:** these are the success
  measures the user cares about.

## Current code/system summary

**Flows are pieces only.** A flow is a graph of pieces, not of models.
- Limits: `MAX_STEPS = 24`, `MAX_LINKS = 64` per step, `MAX_INPUTS = 64` (`svo-adapter-service/app/flow_graph.py`
  L25–27). Position validation hard-codes `MAX_STEPS` (L215–226).
- A step reads only from lower-numbered steps, which rules out loops (L8–9, L273–275). Fan-out is allowed:
  one output can be wired to several later inputs. Each input has at most one source (`wired_inputs`,
  L319–333). The check is per flow; nothing links two flows.
- Links are checked by `compatibility()` against the piece's contracts (L326).
- Pause rules: `_check_pause` (L495–536). One pause per flow: "a flow may pause only once" (L510–511).
- "Runs after" links exist (a link with empty `to`, L304–308). Steps are referenced by integer position
  (`depends_on`, L373).

**Plain models are the run's single backbone, not nodes.** Checked by the architect review against the
code; the line references below are from that review and were re-spot-checked where marked.
- `app/tapis.py` L1246–1325: a run has one `model_task`, with plan-level `source_uri`, `stage_id`,
  `execution_id`, `input_staging_dir`, and `input_steps`.
- `app/main.py` L5001–5073: the single-model request fields.
- `app/main.py` L5238–5248 (re-checked): `signals_armed` is one boolean, set only when the body carries one
  `model_task`, with one `max_minutes` (L5241) and plan-level signal URL and token. The token keeper runs when
  `signals_armed` or a flow has a Tapis app step (L5256). **So arming depends on the singular
  `body.model_task`.** A pipeline with two model tasks has no defined arming.
- `app/main.py` L5739: the stall sweep is keyed on one model job.
- `app/poller.py` L49–50 and L242–343: the run row has singular `execution_id`, `signals_armed`, and
  `model_job_uuid`; output filing is keyed on one `execution_id`.
- Consequence: a plain model cannot be added as a second model node in one pipeline without refactoring
  this. The spike in Phase 0 decides how (§2).

**Plan and pipeline.**
- Flow plans: `POST /plans/flow` (`svo-adapter-service/app/main.py` L3379). Submit: `POST /workflows/submit`
  (main.py L4855). One Tapis Workflows pipeline per submit.
- Pipeline task dependencies come from `depends_on` (`app/tapis.py` L1191, L1324, L1501–1506, L1705–1721).
  Task ids are `step-N` style (L1337). A task's inputs come from pipeline arguments, another task in the same
  pipeline, or a gather task. A link cannot point at a task in another pipeline (`_flow_inputs`, tapis.py
  L999–1009; UNVERIFIED in this session).
- The composite model stage requires the caller's `TAPIS_TOKEN` (tapis.py L386, `MODEL_SUBMISSION_AUTH_REQUIRED`).
- Pipeline arguments are validated before dispatch (tapis.py L1253–1257, review-reported).

**Tokens.**
- Per-run token minted at submit: `_store_run_token` (main.py L4421). Token lifecycle spec (2026-10-28): renewal
  by the adapter's sweep (`poller.renew_run_tokens`), hard deadline `dispatch + 72 h`, renewals capped at 12 per
  run (default).
- **Live values on dev (set by hand on the `mintdevsvo` pod, 2026-12-03):** per-run TTL 14400 s
  (`SVO_ADAPTER_RUN_TOKEN_TTL_SECONDS`) and the keeper sweep on (`SVO_ADAPTER_RUN_TOKEN_KEEPER_SWEEP_ENABLED=true`);
  the pod's startup log reads `token_keeper_sweep=on`. Before that it was 900 s with the sweep off, and the first
  Transcribe-only run failed 15 minutes after submit while its job was queued. Code defaults: TTL 43,200 s clamped
  to 900–172,800 s, sweep off, 12 renewals, 72 h deadline (`app/config.py`). A token is renewed when a quarter of
  its life is left (`run_tokens.renew_margin_seconds`), so at 4 h one run is covered for about 4 h + 12 × 3 h ≈ 40 h,
  inside the 72 h deadline. The repository variables for these settings are unset, so a pod recreate returns to
  the defaults.
- The token keeper covers a run with a **model** task (`signals_armed`, which depends on the singular
  `body.model_task`) or a flow with a **Tapis app step** (`tapis.flow_app_steps`). A flow run with only function
  pieces has neither. The stall sweep judges only armed (model) runs.

**Ensemble Manager (thread side).**
- Flow path (`mint-ensemble-manager/src/api/api-v1/services/flowExecution.ts`): `planFlow` L440, `submitFlow` L632,
  `reconcileFlow` L779. Plan and submit require the caller to be the plan's maker (`FLOW_PLAN_NOT_YOURS`).
  The one-open-run check is `FLOW_ALREADY_RUNNING` (L670–680), keyed on (thread, flow configuration).
- Model path: `unifiedExecutionService.ts` and `ExecutionCreation` build one Tapis job per model;
  `buildCompositeJob` is the composite path (**UNVERIFIED** line numbers in this session).

**Thread UI.**
- `ui-react/src/pages/modeling/thread/wizard/ModelsStep.tsx`: `findAdapterPath` (L315) and `mapNodesForModel`
  (L355) draw each selected model as its own row from its inputs and outputs. This is the "Model map". It has no
  links between rows, so it is the screen that becomes the editable graph. `displayVariable` (L303) falls back to
  an output's id or label when it has no standard variable.
- `ui-react/src/pages/modeling/MintThread.tsx`: run submission for flows and models (**UNVERIFIED** line numbers).

**Thread data (graphql_engine).**
- `graphql_engine/metadata/tables.yaml` exposes `thread_models` (L1428), `thread_data` (L1421), `thread_model_ios`
  (L70), `thread_model_executions` (L284), `thread_model_parameters` (L3374), and related tables. Migrations not
  read. **UNVERIFIED** column shapes. Thread-level links are not stored anywhere today.

**Reuse and identity.** No code identifies an input by content or reuses an earlier run's output. CKAN on
ckan.tacc.utexas.edu returns a strong `ETag` for resource downloads and honours `If-Range` (checked live on the
Marshall Fire recordings, 2026-12-03), but the adapter does not read or store it. **UNVERIFIED** whether Tapis path
checksums are read anywhere, and whether every CKAN resource (links to outside URLs, for one) has an ETag.

**Confirmed 2026-12-03:** `_unaccepted_flow_settings` (`svo-adapter-service/app/main.py` L2722) and
`_fixed_flow_args` (L2741) both return nothing unless `plan_json["flow"]` is a dict, and both are called from
`submit_workflow` (L4890, L4904). A compiled graph plan with no single `flow` object would pass both checks with
nothing to accept, which is why requirement E1 below fails closed on a plan without per-node structure.

## Non-goals

- Pauses inside a graph (replaced by edit-and-rerun, §5).
- Loops, and a node that runs a varying number of times.
- Localex and Wings engines (`ExecutionCreation` local and Wings paths).
- Nested graphs (a graph inside a node). Flows stay pieces-only.
- An in-browser editor for outputs (download, edit offline, upload).
- Changing flow rows (flows stay insert-only).
- Production deploys (each needs its own go-ahead).

## Proposed design

### 1. The graph (what the user builds)

- A **thread graph** has nodes and links.
  - A node is one selected **flow**, one **plain model** (a model configuration on the Tapis job or composite
    model path), or a thread-bound **dataset**.
  - A link goes from an output of one node to an input of another. It is checked by standard variable and
    contract, the same check flow wires use (`compatibility`).
- **Authoring and runtime are stored apart.**
  - *Authoring* (nodes and links the user draws): in Hasura thread tables. Phase 1 may hold a single JSON snapshot
    column on the thread instead.
  - *Runtime* (node status, identity, lineage, reuse provenance): in the adapter, in `graph_run_node` (§2).
  - The Ensemble Manager holds only a reference to the adapter run.
- The Model map (`ModelsStep.tsx`) becomes an editable graph. The user drags a link from an output port to an
  input port. Links that fail the contract check are refused in the UI and by the server.
- **No pauses inside a graph (decision of 2026-12-03).** The graph runs straight through; human review is "edit an
  output and rerun" (§5). Checked 2026-12-03: there is **no per-run pause switch**. A pause comes from `pause_after`
  on the flow's step, and the only off switch is service-wide (`settings.flow_pause_enabled`). So a paused flow in a
  graph is either split into two flows (needs no new code; flows are insert-only, so the split is a new flow), or
  run with its pause off, which needs a new per-run option in the compiler. Open question 8.

### 2. How a graph runs

**Chosen shape (proposal): one Tapis Workflows pipeline per graph run.** The adapter compiles the graph into one
pipeline. The Ensemble Manager stores the graph and hands it to the adapter, which already builds every pipeline.
- one task group per node that is not reused (§4);
- a flow's steps expanded inline, with the flow's own wires, namespaced per node (§C below);
- a plain model as a composite model task (the adapter already runs plain models through `model_task`);
- `depends_on` built from the links, plus cross-flow links resolved by a new layer;
- a node with several consumers is one task, so shared work runs once;
- one run token and one keeper entry for the graph (see the token limit below).

**What is still open about plain models (this is the main unknown).** Today a run has one `model_task` and one
model job, and arming, stall sweep, and output filing all key on that singular model (§Current code/system summary).
Two designs are possible, and **Phase 0 spike S1 decides between them**:
- **(a) Refactor `model_task` into per-node descriptors:** each model node gets its own task id, input stages,
  per-node signal arguments, its own `model_job_uuid`, and its own arming and `max_minutes`. The run row holds a
  list of nodes, not one `execution_id`. Largest change; touches `poller.py` and the stall sweep.
- **(b) Phase 2a limited to one model node per graph.** No refactor of the singular path; a graph may hold at most
  one model node. Smaller, but it does not deliver "plain models in the graph" in full, so (b) is a stepping stone,
  and (a) is needed before a graph with two models.
- The spike: compile one pipeline with **two model tasks and one flow**, submit it on dev, and record whether arming,
  the keeper, the stall sweep and output filing work per task. Outcome picks (a) or (b). Until then, the keeper
  statement is: arming depends on the singular `body.model_task` (main.py L5239), so model nodes are **not** covered
  by the keeper in the current code.

**Namespacing and the compiler (C).**
- Each node gets a key. Task ids are `n<node_key>__<step>` (never bare `step-N`), so two copies of the same flow or
  the same piece in one graph cannot collide. `depends_on` uses these ids, not integer positions.
- Cross-flow link resolution is a new layer. Today `compatibility` and `wired_inputs` (flow_graph.py L319–333)
  handle one flow. The compiler resolves a link from node A's output to node B's input by standard variable, and
  reports the unresolved ones.
- Reused outputs enter as **new declared pipeline arguments per reused node** (a Tapis location each), validated
  before dispatch (tapis.py L1253–1257). A reused node adds no task.
- The checker's size limit is a parameter: `MAX_STEPS` is no longer hard-coded into position validation (L215–226),
  and a graph has its own limit.

**Token and size limits, stated honestly.**
- **One failure surface.** The 2026-11-03 engine stall (runs wedged before ACTIVE, at random) would hold the whole
  graph. Phase 0 gate (a).
- **One token and one deadline for the graph.** On dev a run is covered for about 40 h (TTL 14400 s). A graph
  longer than that fails. Partial failure (G) keeps completed work.
- **Size.** Expanded size is checked against the graph limit (gate (c)).
- **Failure isolation.** Whether sibling tasks keep running when one fails depends on `depends_on` and `can_fail`
  behaviour. **UNVERIFIED.** Phase 0 gate (b). If the whole pipeline stops, the branch-failure rule becomes "the
  graph stops", and recovery relies on G.
- **Pipelines take no human input**, so review happens between runs (§5).

**Fallback (Option B): the Ensemble Manager runs one run per node and waits on dependencies.** Each flow and each
plain model is its own run. A downstream run starts when its upstream run has completed, with the upstream output's
Tapis location as its input. Minimal design:
- a scheduler in the Ensemble Manager: wait, poll, start, skip on upstream failure, cancel the graph;
- one run per node, each with its own token and TTL (the token limit does not apply to the whole graph);
- node identity and reuse as in §4, decided by the Ensemble Manager, with the same frozen-plan digest (D);
- the one-open-run rule rewritten for graphs (a graph-level lock, below).

Its costs: a scheduler in the Ensemble Manager, which has no pipeline builder, and per-node dedup decided outside
the adapter. **Used only if Phase 0 gates (a), (b) or (c) go badly.**

**Recorded disagreement (security vs. architecture).** Security prefers Option B for its smaller token blast radius
(one token per node, not one per graph). The recommendation remains one pipeline, with the safeguards in E7 (approval
pins re-checked, per-node acceptance, token revoked at terminal state). Revisit if Phase 0 shows the whole-graph
token or the failure surface is too wide.

**Option C (Workflows-native nested pipelines):** not pursued.

### 3. Dedup and sharing

- Within one graph, a node with several consumers is one task (one pipeline) and runs once.
- Across runs, a node whose identity is unchanged is not put in the pipeline. Its earlier output enters as a
  declared pipeline argument (§2, C), which is how "reused" is realised without a task that does nothing.

### 4. Identity, reuse and reuse policy

A node's output may be reused from an earlier run **only** when nothing that affects it has changed. Its identity
is the hash of a canonical record containing:

1. **Code identity:** for a flow, each piece's catalog id and pinned code version; for a plain model, the model
   configuration id, its software version, and the **resolved image digest at plan** (a moving tag such as `:main` is
   not identity). A revision of a piece or model must always get a new catalog id. **UNVERIFIED:** that this holds in
   the catalog today.
2. **Input identity:** for each input, the identity of its source. A thread dataset: the CKAN resource id plus its
   **strong** content hash or ETag. A **weak** ETag (`W/`) or a missing ETag counts as unknown. A Tapis path: the path
   plus a checksum. An upstream node's output: that node's identity, recursively.
3. **Settings:** the resolved settings after defaults, including defaults the adapter filled in.
4. **Lineage:** the ordered list of upstream identities.

**Reuse policy (per node).**
- `always rerun` or `reuse if identical`. Default: **`always rerun`** for nondeterministic pieces (LLM calls, random
  seeds) and for any node that uses a **secret** (the secret's use is not captured by identity). **[ASSUMPTION —
  confirm]:** secret-using nodes are never reused by default (review decision; pending user confirmation).
- A **force fresh** control on rerun overrides reuse for any node.
- Fail closed: any missing part of the identity (no strong ETag, no checksum, no digest, unknown source) means the
  node runs.
- The UI shows, for each reused node: the run it came from, the reason it matched, and the age of that output.

**Identity provenance.** Identities and reuse are recorded in the adapter (`graph_run_node`, §API). A client cannot
supply an identity; the server writes it.

**UNVERIFIED:** whether CKAN resources expose a stable hash to the adapter (the strong ETag is verified live), and
whether Tapis file listings give checksums. If neither, reuse can only be keyed on dataset version ids, which must be
confirmed immutable.

### 5. Review by editing an output and rerunning (replaces pauses in graphs)

Decision of 2026-12-03: human review inside a graph is "edit an output and rerun". The earlier design (a pause that
holds only its own branch) is superseded (see Decisions).

- The user opens a finished graph run, picks any node output, downloads it, edits it offline, and saves the edit as
  a new input. The edit is an upload, which goes through CKAN as a private dataset in the user's organisation (the
  rule of 2026-11-20).
- The UI offers "edit this output and continue". It binds the edited dataset in place of that output and starts a
  rerun of the graph.
- The rerun works out identities (§4). The edited output is replaced by the edited dataset, so its consumers see a
  new input identity and run. Nodes upstream of the edit and siblings that do not read it are reused.
- Example: editing Formulation's draft lexicon reruns score, map and report of that branch. Transcription and the
  other two analyses are reused.
- **Formulation's post-review steps must be separable.** Edit-and-rerun works only if score, map and report read only
  their lexicon input and not hidden in-run state. A test (Phase 2b) compares an edited-and-rerun Formulation with a
  paused run on the same inputs. Splitting Formulation into a pre-review flow and a post-review flow is the fallback;
  it needs a new flow, since flows are insert-only.
- **Edited outputs are untrusted inputs (E).** The edit records the editor and time, the original and replacement
  identities. Only the run's submitter or a user with write access to the thread may edit. The edited file is
  re-validated on rerun. A user cannot edit a node's output to make it look unchanged.

### 6. Who can run, edit, approve, and what the runner must accept

- **Run a graph:** the thread's creator, or a user with write access to the thread, and who can see and run every
  node. Flows are public, but private pieces and private models are checked for the runner at plan and again at
  submit.
- **Edit links:** requires run permission on the thread. (Security: links change what runs.) Negative test required.
- **Edit an output and rerun:** same as run, and the editor is recorded.
- **Admin** (`modelcatalog_admin`): may view and cancel any graph. May **run another user's graph as themselves only
  with their own per-node acceptance**. (Review decision; pending user confirmation.)
- **Author of a flow:** does not approve others' runs. **[ASSUMPTION — confirm]:** no author approval is needed.
- **"Owner" (user's words: "owner or admin"):** recommended reading is "the thread's creator, plus thread writers who
  can run, plus admin view and cancel". Open question 1.

**Security requirements (hard, from the security review).** Each is a must-have before Phase 2 ships, and each has a
negative test (§Test plan).

- **E1. Per-node acceptance.** Every inlined flow's defaults and linked settings are accepted per node, keyed by node.
  Shown at plan, recorded at submit. The per-node fixed-args check is also per node. A compiled plan without per-node
  structure fails closed. (The single `plan_json["flow"]` keying is UNVERIFIED in this tree; §Current code.)
- **E2. Approval pin.** Every Tapis app task, including model nodes, has its approval pinned (owner, image, digest).
  Re-checked at submit.
- **E3. Plan snapshot hash.** See D below.
- **E4. Row-level permissions.** New tables carry Hasura row permissions tied to thread membership. No `filter: {}`.
  Who may edit links is stated (§6). Negative tests.
- **E5. Cross-user reuse OFF by default.** When enabled: a submit-time check with the runner's token on the actual
  resource; the reused output must be immutable and checksummed, and verified at reuse; lineage is server-written
  only; identities of secret-dependent or user-specific-source nodes are never reusable.
- **E6. Data path aggregate.** `sends_data_to` is aggregated across the graph with the data path, e.g. "X from node A
  reaches endpoint Z via node C". The runner accepts the aggregate.
- **E7. Token.** Revoked at terminal state. The 72 h hard deadline is kept. The runner sees every author and every
  piece and model before submit.
- **E8. Per-node secret numbering.** Per-node step numbering keeps secret bindings and step credentials unambiguous.
  Per-step secret rules apply per node: one-time issue, rate limit, and the submitter's row at the bound version.
- **E9. Admin.** See §6 (view and cancel; run as self only with own acceptance).
- **E10. Negative tests.** Unaccepted default in a graph; a writer swaps a node after plan; reuse of another user's
  private output; a forged identity. All four are tests (§Test plan).

**D. Frozen plan.** A graph plan is an immutable snapshot: node references and versions, links, resolved settings,
reuse decisions, and the graph editor. It has a digest. Submit runs only the accepted digest. Any graph edit, or any
upstream identity change since plan, makes submit **refused** (fail closed). A reuse decided at plan is revalidated at
submit. The authoring tables are not read at submit.

**Graph lock (C).** `FLOW_ALREADY_RUNNING` (flowExecution.ts L670–680) is keyed on (thread, flow configuration). A graph
needs a thread-level graph lock, and an **identity-claim lock** so two runs cannot both launch the same expensive node.

### 7. Partial failure (G)

- Completed nodes are **filed and reusable** after a failure, a stall, or a token expiry. This uses the same identity
  machinery as §4, and is in **Phase 1**, not later.
- After a mid-graph failure the user can: rerun the graph (completed nodes are reused; failed and downstream nodes
  run), or force fresh on a chosen node.
- Test: kill the token at hour N in a long run; completed nodes are filed and reused by the rerun.

## Generality and limits

Links are made by **standard variable and declared contract**, not by model type. Any model, flow, or piece that
declares input and output contracts can be wired. The check is the one flow wires use (`compatibility`,
`flow_graph.py` L326).

- **(a) Outputs with no declared standard variable.** A plain model output with only a format and a label cannot be
  linked by variable. `displayVariable` (`ModelsStep.tsx` L303) shows it, but the check has nothing to match. These
  need catalog contracts first (an author or admin declares the variable). The graph refuses the link with a reason.
- **(b) Matching variable, wrong unit or form.** Needs an ETL converter. The design reuses `findAdapterPath`
  (`ModelsStep.tsx` L315) to propose converters; the user accepts one and it is inserted as a visible node (§8). A
  converter with `is_lossy: true` shows a warning and needs acceptance. Nothing is inserted silently.
- **(c) Plain model outputs are found by archived file name, not by label.** Relies on the `archived_file` binding
  (output-file-binding, Implemented 2026-11-07). An output with no file binding cannot feed a link and is refused.
- **(d) Engines.** Out of scope: localex and Wings. A graph with a node on another engine is refused at plan.
  **[ASSUMPTION — confirm]:** acceptable for the first release.
- **(e) No loops.** A graph is a DAG, as flows are.
- **(f) One source per input.** Several sources for one input are refused. Several datasets on one flow input are
  refused today (`FLOW_FANOUT_UNSUPPORTED`).
- **(g) Pauses.** A flow with a pause in a graph is split or runs with its pause off (§1). Single flows keep their
  pause.

## 8. Worked example (hypothesis): a plain MODFLOW model feeding SUBSIDE

**This example is a hypothesis until the Phase 0 spike closes.** It tests that the design is not sensemaking-only. It
uses a plain model, a converter, and a flow.

Grounding (read from the repo):
- SUBSIDE forecast contracts: `svo-adapter-service/examples/subside_forecast_transforms.json`. The forecast
  (`ts-subside-forecast`, a function piece with no Tapis job) takes three inputs, each with a declared standard
  variable: water level `groundwater__hydraulic_head` (unit **ft**), storage coefficient `aquifer__storativity`, and
  land surface `land_surface__elevation` (unit **ft**). Output: `land_surface__subsidence` plus a risk value.
- The same file states that a MODFLOW head output carries `groundwater__hydraulic_head`, so it is a valid head source.
  Its unit is metres on the model datum.
- Converter `ts-head-m-to-ft-msl` (`unit_convert`, `is_lossy: false`) takes head in metres and returns feet above mean
  sea level. Its `DATUM_OFFSET_M` is a setting. `ts-elevation-m-to-ft` does the same for land surface.
- MODFLOW output labels in the live catalog are human labels such as "Simulated heads (binary)" (output-file-binding
  spec). The file is found by its archived file name.

```
[Plain model: MODFLOW]  --heads (m)-->  [Converter: head m -> ft MSL] --> [Flow: SUBSIDE forecast]
  output "Simulated heads (binary)"        (inserted from the adapter path)    input: water level
[Dataset: storativity] ------------------------------------------------------> input: storage coefficient
[Dataset: land surface DEM] --(converter ts-elevation-m-to-ft if in m)-------> input: land surface
```

How the same mechanism would handle it:
1. **Link check.** The MODFLOW head output (`groundwater__hydraulic_head`, m) against the forecast's water-level input
   (same variable, ft). The variable matches, the unit does not. The direct link is refused and a converter is offered,
   found by the search `findAdapterPath` (`ModelsStep.tsx` L315) already does. The user accepts it; it becomes a visible
   node.
2. **Plain model node.** MODFLOW runs as a composite model task in the same pipeline (which depends on spike S1). Its
   output is selected by archived file name.
3. **Converter node** runs as a function piece (`tapis_function`). The forecast takes its output as the water-level input.
4. **Flow node.** The forecast runs with its three inputs bound: two from datasets, one from the converter. Missing inputs
   are checked at plan time.
5. **Review.** Editing the converted heads reruns only the forecast. Changing the datum offset reruns the converter and
   the forecast; the MODFLOW node is reused (its identity does not include the converter's settings).

**UNVERIFIED:** that the MODFLOW output's archived file name is recorded for the composite path on dev (not checked
against current catalog rows); how the composite model takes an input location today (decides how the converter output
enters it); and that a converter can be inserted as a node (today it is found only as an adapter path).

## Files likely affected

| Area | Where | Files (expected, not yet confirmed) |
|---|---|---|
| Authoring storage | `graphql_engine` | migration for thread graph nodes and links (or a JSON snapshot column in Phase 1); `metadata/tables.yaml`; row permissions (E4) |
| Graph check and compile | `svo-adapter-service` | `app/flow_graph.py` (model node contracts; parameterised size limit; cross-flow link layer); `app/tapis.py` (compile, namespacing, reused outputs as arguments); `app/main.py` (graph plan and submit, frozen digest, per-node acceptance); `app/models.py` |
| Model refactor (if S1 picks (a)) | `svo-adapter-service` | `app/main.py` L5001–5073, L5238–5262, L5739; `app/poller.py` L49–50, L242–343 |
| Runtime state | `svo-adapter-service` | `graph_run_node` table and migration; `app/poller.py` (fill per node, like `flow_run.py` L120–146) |
| Identity and reuse | `svo-adapter-service` | identity function; CKAN ETag read; Tapis checksum (**UNVERIFIED**) |
| Graph run in EM | `mint-ensemble-manager` | graph service beside `flowExecution.ts`; `unifiedExecutionService.ts`; graph lock; tests |
| Thread UI | `ui-react` | `pages/modeling/thread/wizard/ModelsStep.tsx` (editable graph, read-only view in Phase 1); `pages/modeling/MintThread.tsx`; `pages/modeling/thread/MintRuns.tsx` (node rows, reused, reason, age); edit-and-continue (Phase 2b) |
| Catalog | `model-catalog-api` | none expected |
| Docs | `docs/design`, DSO-Architecture | see Documentation plan |

## API/schema changes

- **Authoring (Hasura):** `thread_graph_node` (thread id, kind flow/model/dataset, reference id, position) and
  `thread_graph_link` (source node and output, target node and input or setting), with foreign keys to the thread and
  row permissions tied to thread membership (E4). Phase 1 may use one JSON snapshot column instead. Links are not stored
  in the flow tables.
- **Runtime (adapter):** `graph_run_node` with `run_id`, `node_key`, `node_kind` (flow, model, dataset, converter),
  `task_id`, `status` (queued, running, reused, completed, failed, skipped, cancelled), `identity_hash`,
  `reused_from_run_id`, `reused_from_node_key`, `model_job_uuid`, and output references. Filled by the poller, as
  `flow_run.py` L120–146 maps flow steps. This is the provenance home for "reused from run X".
- **Frozen plan:** the snapshot and its digest, stored with the plan; submit takes a digest, not a graph.
- **Ensemble Manager:** graph plan and submit (for example `POST /v1/threads/{id}/graph/plan` and `/submit`); an
  edit-and-rerun route; run status with one row per node. Existing flow and model routes unchanged.
- **Adapter:** a graph plan route; flow checks extended to model contracts; a parameterised graph size limit; per-node
  acceptance and fixed-args checks (E1).
- **UNVERIFIED:** how a composite model takes an input location, which may need a new input mapping.
- No change to `modelcatalog_*` tables expected.

## Data flow

1. The user draws the graph. The server checks every link (standard variable and contract; model contracts for model
   nodes) and stores nodes and links (authoring).
2. Plan: the Ensemble Manager sends the graph to the adapter. The adapter checks it, computes each node's identity (§4),
   decides reuse per node policy, and records a frozen snapshot with its digest. The user sees every author, every piece
   and model, per-node acceptance, and the aggregate data path (E6, E7).
3. The user accepts. Submit sends the digest only. The adapter refuses if the digest no longer matches, or if any upstream
   identity has changed (D).
4. The adapter compiles the non-reused nodes into one pipeline (§2): namespaced tasks, plain models as composite tasks
   (per S1 outcome), reused outputs as declared arguments, `depends_on` from links.
5. Submit with the user's token. One run record, one token, one keeper entry (subject to S1 and E7).
6. The adapter fills `graph_run_node` from the poller. The Ensemble Manager polls one run and shows one row per node.
7. A failed node marks its downstream nodes skipped. Whether siblings continue depends on Phase 0 gate (b).
8. Completed nodes are filed as they complete, linked to their node. They are reusable after a failure (G).
9. Review: the user edits an output and reruns (§5). Steps 1–8 repeat with the edited input.

## Risks and tradeoffs

- **Plain models are a singular backbone today (high).** Arming, the stall sweep, and output filing key on one model job.
  Spike S1 must pass before any graph holds two models. Phase 2a is limited to one model node if it does not.
- **One pipeline, one failure surface (high).** The 2026-11-03 engine stall would hold the whole graph. Gate (a).
- **Token lifetime and blast radius (high).** One token covers the graph; on dev about 40 h (TTL 14400 s, set by hand).
  Security prefers per-node tokens (Option B). Mitigated by E7 (revoke at terminal, keep the 72 h deadline). Repository
  variables needed to make the values durable (open question 5).
- **Reuse correctness (high).** Wrong reuse gives silently stale results. Mitigated by fail-closed identity, strong
  ETag only, secret nodes not reusable, server-written identity, and a visible reason and age. Depends on identity sources
  (UNVERIFIED).
- **Cross-user reuse (high).** Off by default (E5). When on, the risk is leaking another user's private output by identity
  match. E5 controls apply.
- **Edited outputs (medium-high).** Untrusted content feeds later nodes and pieces run with the runner's token. Mitigated
  by the editor record, re-validation, and submitter or thread-writer only (E / §5). What the sensemaking loader rejects is
  UNVERIFIED.
- **Failure isolation (medium-high).** Unknown whether siblings survive a failed task in one pipeline. Gate (b).
- **Graph lock and races (medium).** `FLOW_ALREADY_RUNNING` (keyed on thread and flow configuration) must become a graph
  lock with an identity-claim lock. Double close across replicas needs guarded updates.
- **Compiler complexity (medium).** Namespacing, cross-flow resolution, reused-output arguments, and per-node acceptance
  are new. Each needs a negative test.
- **Formulation split or hidden state (medium).** Edit-and-rerun needs separable post-review steps (§5, Phase 2b test).
- **Generality (medium).** Must not be sensemaking-only. The MODFLOW and SUBSIDE hypothesis (§8) is the check.
- **Scope (medium).** Reuse and edit-and-rerun are both needed for review to work. They ship together in Phase 2b.

## Alternatives considered

- **One pipeline per graph (chosen).** Dedup inside the pipeline is free; plain models run as the adapter already runs
  them (subject to S1); one token and one lineage. Costs: one failure surface, one token, a size limit, a model refactor
  if S1 picks (a). Chosen because it fits the existing builder and the review model.
- **One run per node with dependency waits (Option B, fallback, minimal design in §2).** Isolates stalls and tokens per
  node. Costs a scheduler in the Ensemble Manager, which has no pipeline builder. Security's preferred option for blast
  radius. Used only if Phase 0 gates (a), (b) or (c) go badly.
- **Pauses that hold a branch (rejected for graphs).** Superseded by edit-and-rerun. Still used for single flows.
- **Compile everything into one flow plan with models as flow steps.** Rejected as a route: flow plans are pieces-only
  by design, and flows are insert-only. The graph holds flows and models as nodes instead.
- **Copy transcription in front of each analysis flow (today's workaround).** Rejected: transcribes three times.
- **Separate models run by hand.** Rejected: no shared identity and no review path.

## Test plan

Pass criteria are concrete. Each test runs against the adapter or Ensemble Manager test suite unless marked live.

- **Graph check:** a link that does not fit is refused (contract); a model node with no contracts is refused with a
  reason; a loop is refused; two sources to one input are refused; a link into a deleted node is refused; a graph over
  the parameterised limit is refused.
- **Compile and namespacing:** two copies of the same flow in one graph produce distinct task ids and no collision;
  `depends_on` matches the links (assert on the generated pipeline); a node with three consumers is one task; a reused
  node adds no task and its output appears as a declared argument.
- **Spike S1 (Phase 0):** two model tasks and one flow in one pipeline on dev. Pass: each model task arms, its stall sweep
  judges it, and its outputs are filed, or the outcome is recorded as (a) or (b).
- **Dedup (live):** the driving example compiles to one transcription task with three consumers; one transcription run.
- **Identity and reuse:** identical inputs, settings, and code reuse. A changed input checksum or ETag, a changed setting,
  a changed piece version, a changed image digest, a weak or missing ETag, and a missing identity each force a run (fail
  closed). Secret-using nodes never reuse by default. Force fresh overrides reuse.
- **Edit and rerun (Phase 2b):** an edit to an intermediate output reruns only its downstream nodes (exactly those, by
  identity); upstream and sibling nodes show "reused" with the reason and age; the edit records the editor; the original is
  never overwritten; a malformed edit fails its node with a reason.
- **Formulation equivalence (Phase 2b, J):** an edited-and-rerun Formulation and a paused run on the same inputs produce
  identical final results.
- **Partial failure (G, Phase 1):** kill the token at hour N in a long run. Pass: completed nodes are filed and a rerun reuses
  them; the failed and downstream nodes run.
- **Token (Phase 2b):** a task longer than the TTL. Pass: renewals are at least 1 and the node completes; a renewal failure
  fails only the graph with a reason. Live check of the actual TTL.
- **Frozen plan (D):** a graph edit after plan is refused at submit; an upstream identity change after plan is refused at
  submit; a reuse decided at plan is revalidated at submit.
- **Permissions (E4, E10):** a runner without visibility of one private node is refused at plan and at submit; a non-run-
  permitted thread writer cannot edit links (negative); admin can cancel but cannot run as another user without acceptance
  (negative); a second account cannot edit another run's output (negative).
- **Security negative tests (E10):** (1) unaccepted default in a graph is refused at submit; (2) a writer swaps a node after
  plan and submit is refused; (3) reuse of another user's private output is refused (E5, default off); (4) a forged identity
  supplied by a client is ignored and the server's identity is used.
- **Per-node acceptance and fixed args (E1):** a compiled plan without per-node structure fails closed.
- **Pause inside a graph:** a flow with a pause is refused in a graph until split, or runs with pause off if the switch is
  added and verified.
- **Plain model (live):** a MODFLOW node in a graph with a converter and the SUBSIDE forecast, through the composite path.
- **Generality:** the transcription example (sensemaking) and the MODFLOW/SUBSIDE example use the same code path with no
  special case.
- **Live (dev):** the driving example end to end; then edit Formulation's draft lexicon and rerun; expect transcription and
  the other two analyses to show "reused".
- Unit tests (graph check, compile, identity, frozen plan) plus adapter and Ensemble Manager integration. No live external
  writes without approval.

## Documentation plan

- DSO-Architecture: the thread graph, the compile step, the runtime table, the identity rule, reuse policy, and edit-and-rerun.
- User page: building a graph, reading a graph run, reuse reasons and age, and editing an output to rerun.
- Ensemble Manager and adapter API documents for the graph routes.
- `svo-adapter-service/docs/api.md` for the graph plan, the digest, and the identity fields.
- Nothing documented as working until verified in code (repo rule).

## Rollout/rollback plan

Phased. Each phase merges and is checked on dev on its own. No production deploy without a separate go-ahead.

### Phase 0: checks (no feature code)

| Gate | Check | Proposed pass criterion (proposal, not agreed) | Owner |
|---|---|---|---|
| (a) Engine reliability | Re-run the canary (`canary.py`, `diagnose_stalls.py` in svo-adapter-service, if present; UNVERIFIED that they are in this tree) on pipelines of about 20 tasks | At least 20 canary pipelines; at most 5% wedged before ACTIVE. Above that, switch to Option B | implementer + tester |
| (b) Failure isolation | A two-branch test pipeline where one task fails | Record whether siblings keep running. If the whole pipeline stops, the branch rule becomes "graph stops" and recovery relies on G. Check `can_fail` on `depends_on` | implementer |
| (c) Size | Tapis-side limit on tasks per pipeline; expanded size of the driving example | Expanded size is: Dictionary 4 steps + Narrative 4 + Formulation 6 = 14, plus the transcription node (step count UNVERIFIED) counted once. Pass if the total is at most 16 (about 8 below the current 24). The graph limit is set above the measured need | architect |
| S1 (plain models) | Two model tasks and one flow in one pipeline | Pass criterion in the Test plan. Outcome picks (a) or (b) | architect + implementer |
| (d) Composite model inputs | How the composite model takes an input location; whether a model's contract can be declared | Written answer with file:line references | architect |
| (e) Token settings | Live TTL and renewal cap | Recorded; dev values made repository variables (open question 5) | implementer |
| (f) Pause switch | Whether a flow's pause can be switched off per run | Done 2026-12-03: no per-run switch; only the service-wide `flow_pause_enabled` | done |
| (g) Identity sources | CKAN strong ETag readable by the adapter; Tapis checksum | Written answer; reuse for inputs without identity is off | implementer |

If (a), (b), or (c) go badly, switch to Option B and revise this spec. Results go under Decisions.

### Phase 1: graph of two flows, one link, one pipeline

Scope: two flow nodes and one link (`document_collection__text`); the Ensemble Manager stores a snapshot; `graph_run_node`
records status; a read-only graph view and API; frozen plan with digest (D); per-node acceptance (E1); reuse of
completed nodes after a failure (G); graph lock (C). No plain models, no edit-and-rerun, no reuse across runs.
- **Done when:** the two-flow graph runs in one pipeline on dev; a second run after a forced failure reuses the completed
  node; submit refuses a changed snapshot; per-node acceptance is recorded; the security negative tests in E10 for this
  scope pass.
- **Rollback:** flag off; graph routes and UI disappear. Graph rows (or the snapshot column) are kept until a go-ahead to
  drop them. Running graphs are cancelled first (see below).

#### Phase 1 implementation plan (2026-12-03, branch `feat/thread-model-graphs-p1`)

Three pull requests, in order. Each is offline-tested before anything is deployed; the dev check happens once
after 1b, and again after 1c. Grounding below is read from `develop` at f996d6d.

**1a. Adapter: graph plan, compile, submit, run view, `graph_run_node`.**
- `POST /plans/graph` (`GraphPlanIn`): `thread_id` (recorded only), `nodes` (each `key` matching
  `^[a-z][a-z0-9]{0,15}$`, `kind: "flow"`, `flow_id`, and the same `inputs`, `collections`, `collection_datasets`,
  `region`, `allow_unapproved_piece_ids` a `FlowPlanIn` takes), `links` (`from: {node, output}` naming an entry of
  the source flow's declared `outputs` by index, `to: {node, input}` naming a flow input id), `check_only`
  (validate and report, insert nothing). Response: `plan_id`, `plan_json`, and `graph` (digest, per-node settings
  defaults and linked settings for acceptance, resolved links, unresolved problems).
- Compile reuses the single-flow planner: the body of `create_flow_plan` (main.py L3380–3681) is split into a
  per-node function that returns the node's plan fragment and flow record without inserting; the graph route
  calls it once per node and merges. Steps are renumbered globally (node A 1..n, node B n+1..), each step carries
  `node_key` and `node_step`, so the builder's integer `depends_on` and `step` wires (tapis.py L1337,
  `_flow_inputs` L1051) work unchanged. Task ids become `n<key>__step-<n>-<type>` through one shared helper that
  replaces `flow_run.task_id` (L33) and the literal at tapis.py L1337; `in<k>-step-…` input chains are untouched.
- Per-node argument names: every non-standard parameter of a node and the matching `env_from_args` values are
  prefixed `n<key>__` at plan time (precedent: `in<k>_<arg>` for input chains, tapis.py L1152–1175), except
  `STANDARD_PARAMS`, `flow_staging_uri` (one run folder) and the chain convention name `source_uri` inside
  `env_from_args` (it is overridden by the first data wire, `_flow_inputs` L1095–1103, and taken away otherwise).
  Flow-input arguments are `n<key>__source_uri_<i>`; gather ids `n<key>__gather-<i>`; each node's `output_uri`
  default is `<run folder>/n<key>/outputs`. So no two nodes share an argument by accident, and E8 holds.
- A link rewrites the target node's `{"flow_input": X}` wires into `{"step": <source global step>, "output": p}`
  wires and adds the source step to the consuming step's `depends_on`; the target input is then not bound to a
  data object and declares no argument. The link is checked with the same contract comparison a flow wire gets
  (`flow_graph` `compatibility`): source = the piece output's contract, target = the contract of the piece input
  the flow input feeds. Only data outputs (not values) link in Phase 1. A node whose flow pauses (`pause_after`
  with `flow_pause_enabled`) is refused (`GRAPH_NODE_PAUSES`), per (g).
- Size: `flow_graph.check` takes `max_steps` (default `MAX_STEPS`); the graph total is held to a new
  `graph_max_steps` setting (default 48). Hard-coded 24s in position validation (L215–226) use the parameter.
- `plan_json` of a graph plan carries both a merged `flow` record (collections, outputs tagged with `node`,
  `linked_settings` with `node`, `pieces`, `pause_after: []`, `configuration_id: null`) so the 25 `plan_json["flow"]`
  sites in main.py, `flow_app_steps`, staging and token-address paths behave, and `graph` (`digest`, `nodes` with
  `key`, `flow_id`, `row_sha256`, `step_range`, `settings` names, `inputs`, `links`). Each site is listed in the
  PR with how it behaves for a graph plan.
- Digest (D): sha256 of the canonical JSON of nodes (flow id, `row_sha256`, data object ids and resource URIs,
  collection resources, region), links and settings defaults. Submit of a graph plan requires `graph_digest`
  equal to the stored one (`GRAPH_DIGEST_MISMATCH`, 409) and re-reads each flow row to compare `row_sha256`
  (`GRAPH_CHANGED_SINCE_PLAN`, 409). `accept_flow_settings` is refused for a graph plan; `accepted_nodes` (a list
  of keys) must cover every node that has defaults or linked settings (E1, 409 with the missing keys and their
  settings). The `_fixed_flow_args` and refused-settings checks already act on the prefixed names.
- Run view: `graph_run.view(plan_json, detail)` returns one entry per node (key, flow id, status derived from its
  steps, its steps via the `flow_run` logic, its outputs) plus the links; `GET /runs/{id}` returns it as `graph`
  beside `flow`. Hasura: migration `1771300000049_adapter_graph_run_node` creates `adapter.graph_run_node`
  (`run_id` → `workflow_run`, `node_key`, `node_kind`, `configuration_id`, `status`, `identity_hash`,
  `reused_from_run_id`, `reused_from_node_key`, `outputs_json`, `updated_at`; PK `(run_id, node_key)`), tracked
  with the same roles and filters as `workflow_run`. Rows are inserted at submit (`queued`) and upserted by the
  poller from the view on every poll of a graph run.
- Not in 1a: node outcome reporting (tasks exiting 0 with a status output, gate (b) decision) and reuse of
  completed nodes (G). A failed step still fails the pipeline in 1a, which for two chained nodes is the same
  outcome. Both land in 1c.
- Tests: `tests/test_graph_plan.py` and `tests/test_graph_pipeline.py`: two flows and one link compile to one
  pipeline with namespaced task ids, the link's `depends_on` and `task_output`, no shared non-standard argument;
  a mismatched link is refused with the contract reason; a loop, two sources on one input, a link into a missing
  node, a pausing node, and a graph over `graph_max_steps` are refused; the digest changes with each identity
  part; submit refuses a wrong digest, a changed flow row, a missing node acceptance, and `accept_flow_settings`;
  the single-flow plan JSON and pipeline are byte-identical to before (golden).

**1b. Ensemble Manager and UI: snapshot, graph routes, graph lock, read-only view, run.**
- Migration `1771300000050_thread_graph_json`: `thread.graph_json jsonb` (`{nodes: [{key, model_id}], links,
  updated_by, updated_at}`), exposed to `user` under the thread's existing update filter (E4; no `filter: {}`).
- Routes under `/v1/threads/{id}/graph`: `GET` (snapshot), `PUT` (save; write access on the thread, every node a
  flow model of this thread, links checked with the adapter's `check_only` plan), `POST /plan` (registers each
  node's data objects as `planFlow` does, calls `/plans/graph`, returns per-node settings for acceptance and the
  digest), `POST /submit` (`plan_id`, `graph_digest`, `accepted_nodes`, `parameter_values` keyed by the prefixed
  names; the graph lock refuses when any non-terminal run exists for the thread's graph or for any node's flow,
  reusing `listByThread`), `GET /runs/{runId}` (node rows from the adapter's `graph` view).
- One `unified_execution` record per graph run (`model_id` = the sentinel `graph`, the digest and node keys in
  the record), plus one flow execution per node through `startFlowExecution`, so each node's outputs file on its
  own thread model; `reconcileFlow` gains a per-node form that reads the `graph` view.
- UI (`ModelsStep.tsx`): a read-only "Thread graph" section drawn from the snapshot (nodes and links, the same
  `WorkflowCanvas`), and a "Run graph" action: plan, one acceptance dialog per node (the existing
  `FlowSettingsDialog`, titled by node), submit; `MintRuns.tsx` shows one row per node. Links are created through
  the `PUT` route in Phase 1 (no drag-to-link yet; a flag for the user).

**1c. Partial failure: outcome reporting and reuse of completed nodes (G).**
- Node tasks exit 0 and report `status: ok | error | skipped_upstream` as an output (gate (b) decision); a
  dependant reads its upstream's status; `graph_run_node` records it; the poller does not read success from the
  Tapis run status alone.
- Identity v0 per node (flow `row_sha256` and pinned pieces, bound data object resource URIs with the CKAN strong
  ETag where it exists, resolved settings, upstream identities) written by the server at plan; a rerun of the
  same thread graph after a failure reuses a completed node whose identity matches and whose outputs still exist,
  entering its outputs as declared arguments; the UI shows reused, from which run, and the age. Cross-user reuse
  stays off (E5). Negative tests: a forged identity from a client is ignored; a changed ETag, setting, or flow row
  forces a run.

### Phase 2a: plain models (per S1)

Scope: model nodes on the composite path. If S1 picks (a), per-node descriptors (own task id, inputs, signal args, job uuid,
arming, max_minutes). If S1 picks (b), one model node per graph.
- **Done when:** the MODFLOW-style model node runs in a graph on dev with its arming and output filing working; E2 (approval
  pin) and E7 (token revoke at terminal) pass; the model's outputs feed a flow.
- **Rollback:** flag off for model nodes; graphs holding model nodes are cancelled first.

### Phase 2b: reuse across runs, edit-and-rerun, reuse policy

Scope: identity and reuse across runs (§4), reuse policy and force fresh, edit-and-rerun (§5), the Formulation test (J),
E5 (cross-user reuse off by default), and E6 (aggregate data path).
- **Done when:** the driving example's edit of the draft lexicon reruns only the downstream nodes on dev; the Formulation
  equivalence test passes; the identity negative tests pass; cross-user reuse is refused by default.
- **Rollback:** reuse flag off, so every node runs. Identity records stay, unused. Edited CKAN datasets are kept (they are
  user uploads); they are not deleted by rollback.

### Phase 3: one editable Run map (UI only)

Superseded interaction model: see 2026-12-08-build-the-run-workspace.md.

Why: on dev the Models step shows two pictures that disagree. The **Thread graph** (Phase 1) draws only the nodes and
links saved in `thread.graph_json`, read-only, links set through the API. The older **Model map** draws every selected
model on its own row with its adapter path to the outcome; its left-hand input labels and right-hand dangling arrows look
like links but are not, and its adapter stages look runnable but never run. The user (2026-12-03): "Ideally we see the
whole map of what we are asking to run."

Scope: replace both pictures with one **Run map** in the Models step. What is drawn solid is exactly what Run graph
runs. No Ensemble Manager, adapter or catalog change: the map writes through the existing `PUT /threads/{id}/graph`
(check-only plan, stale guard, size limit), reads `GET` and `POST …/plan`, and reads flow settings through the catalog's
existing `GET /flows/{id}/settings` (already called by `ui-react/src/lib/flow-settings.ts`). The UI keeps two things it
already loads and drops today: each input's catalog id (`specToVar` returns it; `ModelRow.needs` drops it) and each flow
step's `pause_after` (one extra field in the Hasura read). Refusals from the server (`GRAPH_*` codes) stay the backstop;
the UI prevents the known ones up front.

1. **Nodes.** Every model saved on the thread (`thread_models`) is a node, including models with no declared outputs. A
   node in the saved graph is "in the run"; one that is not is dimmed and says "not in this run", with an *Add to run*
   control. Default (user-approved): a model joins the saved graph only when the user links it or adds it. A node in the
   run with no links says "runs on its own". A graph node whose model left the thread keeps today's "Missing model" card.
   *Add to run* is disabled with the reason for: a flow with a step that pauses ("pauses for review; not allowed in a
   graph"), and a second plain model while one is in the run ("a graph takes one plain model"). New node keys are `n`
   plus the first free counter (`/^[a-z][a-z0-9]{0,15}$/`); a removed key is not reused in the session.
2. **Ports.** A flow node has a port per input (keyed by the input's catalog id, what `links[].to.input` takes) and per
   linkable setting on the left, and a port per declared output on the right. A linkable setting is one the flow
   settings route reports as a string, not fixed, not hidden, and not filled by the thread; the adapter still decides. A
   plain model node has no input ports (it cannot be a link target) and, once one of its outputs is linked, its other
   outputs are disabled ("a plain model feeds the graph from one output").
3. **Links.** The user links by choosing an output port then an input or setting port (click-click, keyboard reachable:
   Tab to a port, Enter to pick, Escape to cancel; drag is optional polish). An input that already has a link refuses a
   second ("remove the existing link first"). Adding a link adds a dimmed endpoint node to the run in the same save. A
   link is removed from its edge (a remove control on the label). Removing a link also drops an edit on that source
   output when no other link reads it (the adapter refuses an unread edit). Removing a node removes its links and the
   edits on its outputs. Removing a link never removes a node. The last node cannot be removed (a saved graph needs one
   node; there is no delete-graph call): its remove control is disabled with the reason.
4. **Saving.** One snapshot in state, replaced by each PUT's response (no refetch). PUTs are serialised: controls are
   busy while one is in flight, so each carries the latest `base_updated_at`. A refusal leaves the map equal to the last
   saved snapshot and shows `graphCodeMessage`; `409 GRAPH_STALE` reloads the graph and says it changed elsewhere
   (the pending change is not replayed). Nodes keep `reuse_policy` and edits are carried unchanged across saves.
5. **Suggestions.** Where an in-thread model's output and another in-thread flow's input share a standard-variable URI,
   a dashed edge is drawn (no format-only matches: too noisy). No suggestion into a node that could not join (pausing
   flow, plain model target, second plain model) or into an input that already has a link. Clicking a suggestion saves
   it as a link. Setting links are never suggested (settings carry no standard variable): they are made by hand.
6. **Loose ends.** An unlinked input of a node in the run says "not linked: the thread's data supplies it". An output
   whose standard-variable URI is the thread's desired outcome draws a dotted line into one **Outcome** marker at the
   right edge, labelled "would satisfy the outcome (not a link)"; when no in-run output reaches it the marker says so.
7. **Adapter conversions are hints.** `findAdapterPath`'s result is a note on the node naming the stages ("not part of
   this run: can reach the outcome through discover frames, then render report"), not boxes.
8. **Legend and summary.** A legend: solid = in the run, dashed = suggestion, dotted = outcome, dimmed = not in the run.
   Above Run graph: "This run: N models, M links." plus "K selected models are not in this run." when K > 0. Run graph is
   disabled with a reason when the graph is empty. Run graph still plans before it submits, and a plan refusal (missing
   data, settings to accept) is shown as today.
9. **The Model map is removed.** Its per-node detail panel (standard variables, formats, units, ETL contracts) opens on
   clicking a Run map node, including a "Missing model" node. `contractMatches` and `findAdapterPath` move to a `lib/`
   module and stay exported.
10. **Kept from Phase 1/2b.** Reuse select per node, acceptance dialog, edits on links with Remove, run-again offer,
    edit-and-continue on the run panel. The graph section's "Links are set through the API" line goes.

Code layout: pure logic (ports, suggestions, keys, summary text, PUT body builders for add node, add link, remove link,
remove node) in `ui-react/src/lib/run-map.ts`; the model-map helpers moved out of `ModelsStep.tsx` into a `lib/`
module; the canvas as a new `ui-react/src/components/modeling/RunMap.tsx` on the same `@xyflow` primitives, with
per-port handles (`WorkflowCanvas` is not extended; it has one non-connectable handle per side). `ThreadGraphSection`
hosts the Run map.

- **Done when:** on the dev thread, the Run map shows every selected model; the saved Transcribe→Dictionary link is
  solid; Transcribe→Narrative and Transcribe→Formulation draft suggestions are dashed and save on click; Draft's lexicon
  links into Finish's `lexicon_uri` by hand and the graph plans; nothing runs without Run graph. (The pausing-flow refusal
  is covered by tests: no pausing flow is left on dev.)
- **Tests:** unit tests for ports (flow, plain model, setting linkability), suggestions (URI only, no suggestion into a
  refused node or a linked input), keys, summary text, and PUT bodies (add, remove link with and without its edit,
  remove node cascade, last node). Component tests: dimmed nodes and disabled Add with reasons, click-click and keyboard
  linking with focus order, second link to an input refused, suggestion accept, refusal leaves the map as saved,
  serialised saves, `409 GRAPH_STALE` reload, Outcome marker and hint text, legend, detail panel on a node and on a
  missing node, setting ports before any plan. Model map tests replaced.
- **Rollback:** revert the UI commit; saved graphs are untouched (same snapshot shape).

### Later (not in this spec's build)

- Converter suggestions as runnable graph nodes (from `findAdapterPath`, user-accepted). Phase 3 shows them as hints.
- Localex or Wings support, if wanted, as its own spec.

### Rollback of running graphs and data

- **Who cancels:** the graph's submitter, or an admin, cancels in-flight graph runs before a revert. The flag stops new graph
  submits first. The Ensemble Manager refuses new graph submits while the flag is off.
- **Graph rows:** kept on rollback. They are not dropped without a separate go-ahead.
- **Edited CKAN datasets:** kept. They are user uploads in the user's organisation. Rollback does not delete them.

### UNVERIFIED items

| Item | Check | Phase | Owner |
|---|---|---|---|
| Two model tasks plus a flow in one pipeline (arming, stall sweep, output filing) | Spike S1 | 0 | architect + implementer |
| Engine stall rate for ~20-task pipelines | Canary (gate (a)) | 0 | implementer + tester |
| Sibling behaviour on task failure; `can_fail` | Gate (b) | 0 | implementer |
| Tapis-side task limit per pipeline | Gate (c) | 0 | architect |
| How a composite model takes an input location | Gate (d) | 0 | architect |
| Live token TTL and renewal cap | Gate (e) | 0 | implementer |
| CKAN strong ETag readable by the adapter; Tapis checksums | Gate (g) | 0 | implementer |
| Whether a piece or model revision always gets a new catalog id | Catalog check | 1 | implementer |
| `_unaccepted_flow_settings` and `_fixed_flow_args` in this tree | Code check | 1 | implementer |
| Migration column shapes for thread tables | Migration read | 1 | implementer |
| MintThread.tsx and unifiedExecutionService.ts line numbers | Code check | 1 | implementer |
| Whether a flow's pause can be switched off per run | Gate (f) (done: no switch) | 0 | done |
| MODFLOW archived file name on the composite path | Catalog check | 2a | implementer |
| Transcribe-only flow step count (used in gate (c)) | Flow read | 0 | architect |
| Whether the sensemaking loader rejects malformed edits | Code check | 2b | implementer |

## Open questions

**Resolved 2026-12-03:** the user accepted every recommended default below. They are recorded under Decisions;
the list is kept here so a reader sees what was asked. The only item still open is 2 (branch failure), which waits on
Phase 0 gate (b). Item 5's second half (is ~40 h enough for MODFLOW-scale runs) stays a check for Phase 0 gate (e).

1. **Owner.** Recommended: the thread's creator, plus thread writers who can run, plus admin for view and cancel. Confirm.
2. **Branch failure.** Resolved 2026-12-03 by gate (b): the engine stops the pipeline on any failed task, so node tasks
   never fail at the Tapis level; they report an outcome and dependants skip themselves. Siblings continue. See Decisions.
3. **Inputs without a fingerprint.** Recommended: always rerun (fail closed). Confirm.
4. **Converter placement.** Recommended: a visible node the user can remove. Confirm.
5. **Token settings as repository variables.** Done 2026-12-03 for TTL and sweep. Coverage: gate (e) found ~40 h covers
   p90 but not the tail (max 62 h end to end); raise `run_token_keeper_max_renewals` to 23 so coverage meets the 72 h
   deadline (see Decisions).
6. **Formulation: split or per-run pause option.** Recommended: split into a pre-review and post-review flow (no new
   code path; flows stay insert-only).
7. **Localex and Wings.** Recommended: out of scope for this spec. Confirm.
8. **Cross-user reuse.** Recommended: off by default (E5). Confirm.
9. **Secrets and reuse.** Secret-using nodes are never reused by default; resolved by review, pending user confirmation.
10. **Admin.** Admin may view and cancel; may run as another user only with that user's own acceptance. Resolved by review,
    pending user confirmation.

## Decisions

Dated 2026-12-03. Source of each change is named.

- **User (first review):** plain models are in scope and must be included in thread graphs.
- **User (first review):** a pause pauses only its own branch; multiple pauses supported. **Superseded the same day**
  by the decision below.
- **User (second review):** no pauses in graphs. Human review is "edit an output and rerun". The reason as recorded: review
  by editing and rerunning makes a held branch unnecessary. Pauses remain inside single flows. The multi-pause phase is
  removed.
- **User (second review):** reuse moves to Phase 2 with plain models, because it is what makes review work. Fail-closed
  identity rules kept.
- **User (second review):** run shape is one Tapis Workflows pipeline per graph run, compiled by the adapter. Option B is the
  fallback only, used if Phase 0 gates go badly. Phase 0 adds the engine canary, failure isolation, and size checks.
- **User (second review):** who may run is "owner or admin"; owner definition open (open question 1).
- **User (review approval, 2026-12-03):** the four reviews' revisions are applied.
- **From review: architect (high):** plain models are a singular backbone today. A refactor or a one-model-node phase is
  required. Spike S1 added. "No blocker" wording about the keeper for model nodes is removed.
- **From review: architect:** authoring and runtime split. Phase 1 may hold authoring as a JSON snapshot column.
  `graph_run_node` added in the adapter.
- **From review: architect:** compiler namespacing, cross-flow link resolution, reused outputs as declared arguments, and a
  parameterised size limit.
- **From review: architect and skeptic:** completed-node reuse after failure moved into Phase 1 (G). Phase 1 trimmed to two
  flows and one link.
- **From review: skeptic:** the Formulation separability test added (J). Edit-and-rerun depends on it.
- **From review: skeptic:** reuse policy per node, default always rerun for nondeterministic and secret-using nodes (F).
- **From review: security (hard requirements):** E1 to E10 added as must-haves with negative tests. Frozen plan digest (D).
  Cross-user reuse off by default (E5). Admin view and cancel only, unless the user accepts (E9).
- **From review: security vs. architecture (recorded disagreement):** security prefers Option B for token blast radius;
  architecture and this draft prefer one pipeline with the E7 safeguards. Revisit if Phase 0 shows the blast radius is
  too wide.
- **From review: design-review:** section order fixed; Data flow is a real section (the §7 stub removed); Non-goals added;
  Generality and limits moved into Proposed design; Option C conditional removed; "not used in graphs" link text; one
  UNVERIFIED table; §8 labelled a hypothesis; concrete pass criteria; rollback owners named.
- **Proposals moved here from Decisions (not yet confirmed):** a graph is stored as nodes and links on the thread
  (authoring) and in `graph_run_node` (runtime). Flows stay insert-only. See Open questions 1 and 4.

- 2026-12-03 (user, "accept all defaults"): open questions resolved as recommended —
  (1) a graph may be run by the thread's creator and by thread writers; admins view and cancel only;
  (3) an input with no fingerprint is always rerun;
  (4) a converter between mismatched variables is a visible node the user can remove;
  (5) the run-token settings (TTL 14400 s, keeper sweep on) become repository variables; ~40 h per run is accepted
  for the driving example and re-checked for MODFLOW-scale runs in Phase 0;
  (6) Formulation is split into a pre-review flow and a post-review flow rather than given a per-run pause switch;
  (7) localex and Wings are out of scope;
  (8) cross-user reuse is off by default (E5);
  (9) a node that uses a secret is never reused by default;
  (10) an admin may run another user's graph only with that user's own acceptance.
  (2) branch failure stays open until Phase 0 gate (b) reports.

- 2026-12-03, Phase 0 gate (c) size — **PASS.** Read from the dev catalog: Dictionary 4 steps, Formulation 5
  (pause after step 2), Narrative 4, Transcribe only 1; 14 flow steps in all. The driving graph
  (recordings → Transcribe only → the three sensemaking flows) is 14 step tasks plus one gather task = 15 before
  any sharing, under the proposed pass mark of 16. All three sensemaking flows start with the same piece
  (`sensemaking-ingest-corpus-6f586c7-r3`) on the same input, so within-graph sharing brings it to 13; they also
  share `score-lexicon`, `map-and-project` and `render-report` revisions, but those take different upstream inputs
  and stay separate tasks. The 24-step checker limit still needs parameterising (finding C), since a graph of
  larger flows would cross it.

- 2026-12-03, Phase 0 gate (g) identity sources — **checked.** Tapis Files gives no checksum: a listing
  (`/v3/files/ops`) carries `size`, `lastModified`, `mimeType`, `nativePermissions`; stat (`/v3/files/utils/linux`)
  carries `size`, `modifyTime`, `uid`, `gid`, `perms`. CKAN gives a strong `ETag` on resource downloads (checked
  earlier the same day). Consequence for §4 identity: a Tapis-path input is identified by path + size +
  modifyTime, which detects replacement but not an in-place edit that keeps the size; a run that needs a stronger
  guarantee must hash the bytes itself (a gather task can emit a SHA-256 per file at little cost, since it already
  reads them). Flow outputs produced by our own pipelines can be hashed by the producing task and recorded on
  `graph_run_node`, so reuse never depends on Tapis metadata alone. UNVERIFIED: whether an outside URL behind a CKAN
  resource gives an ETag; such inputs rerun.

- 2026-12-03, Phase 0 gate (b) failure isolation — **the engine stops the whole pipeline on the first task failure.**
  Observed on dev (`adapter-ops`, pipeline `tmg-canary-fail`, run 14:53Z): `a_fail` exited 1 at 14:54:01Z; at
  14:54:02Z the run was `failed`; the independent one-second task `b_ok`, already `active`, was abandoned and is
  still `active` ten minutes later; `d_after_b`, `c_after_a` and `e_after_a_canfail` (declared with
  `can_fail: true`) stayed `pending` and never ran. So `can_fail` does not keep a run alive past a failed task, and
  siblings are not isolated by the engine.
  **Consequence for the design (resolves open question 2):** a failing branch must not be a *failed task*. The
  compiler emits every node task so that it exits 0 and reports its outcome as an output (`status: ok | error`,
  with the reason), the way the adapter's app-piece task already prints a `status: error` payload; a downstream
  task reads its upstream's outcome and marks itself `skipped` (exit 0, `status: skipped_upstream`) when an
  upstream failed. `graph_run_node` records ok / error / skipped per node from those outputs, and the run's own
  Tapis status is `completed` whenever the pipeline ran to the end, so the Ensemble Manager must not read success
  from the Tapis run status alone (poller change). Siblings then keep running (the user's preferred answer), the
  run never leaves tasks orphaned `active`, and completed nodes are filed for reuse (G). Trade-off: a genuine
  infrastructure failure (image pull, node loss) that kills a task process still fails the whole run; that is the
  case the retry-with-reuse path (G) covers.
- 2026-12-03, Phase 0 gate (a) engine canary, smoke run: one 20-task graph-shaped pipeline (root → three chains of
  six → fan-in) completed in 91 s, first task terminal at 27 s; 0 wedged.
- 2026-12-03, Phase 0 gate (a) engine canary, 20-run batch — **PASS on the wedge criterion (0 of 20 wedged before
  ACTIVE), with two bookkeeping defects to design around.** Two forms were run on dev (`adapter-ops`):
  1. *Twenty runs of one registered pipeline* (not the adapter's shape): the engine terminated three runs when a
     later run of the same pipeline started, and the remaining seventeen sat `submitted` with no task execution for
     over fifteen minutes until terminated by hand. Submitting a new run of a pipeline while an earlier run is
     initialising is unsafe. The adapter registers one pipeline per run, so this does not apply to it, but it rules
     out any future "re-run the same pipeline" shortcut and it is why the canary tool must use one pipeline per run.
  2. *Twenty pipelines (`tmg-canary-graph-00..19`), one run each, ten seconds apart* (the adapter's shape): every
     run started its first task within 15–27 s (median 21 s); 0 wedged; 17 of 20 completed cleanly in about
     90–115 s. The other three show engine bookkeeping defects, not stalls: runs 04 and 15 reached `completed`
     with one mid-chain task (`t02`, `t14`) still recorded `active` with no stdout although its dependants ran and
     completed; run 12 has all 20 tasks `completed` but the run itself stayed `active` for over ten minutes.
     Consequences for the compiler and poller: (i) a node's status is read from what its tasks *reported* (the
     `svo_flow_outputs` line, and in 1c the outcome output), never from the Tapis task status alone; (ii) a run
     whose tasks are all terminal is treated as finished after a grace period even if its run status has not
     flipped; (iii) the Ensemble Manager's reconcile must tolerate a `completed` run with a task that is not. These
     three are tests in Phase 1. Tooling in the session scratchpad (`phase0_canary2.py`, result
     `canary2_result.json`); the canary pipelines are deleted after this record.

- 2026-12-03, Phase 0 spike S1 (two model tasks and a flow in one pipeline) — **done offline; verdict (b) for
  Phase 2a: one model node per graph, keeping the builder seam.** Worktree `spike/graph-two-model-tasks`,
  uncommitted: `svo-adapter-service/docs/spike-two-model-tasks.md` (inventory with file:line and the gate (d)
  answer), a prototype in `tapis.py` (about 180 lines: `_model_node_tasks` extracts the model block of
  `generate_tapis_workflow`, keyed by an optional node; `plan_json["model_tasks"]` gives per-node task ids
  `n<key>__model`, input chains `n<key>__in<k>-…`, arguments `execution_id__n<key>`, `source_uri__n<key>`,
  `signal_*__n<key>`, `input_staging_dir__n<key>`; a flow step reads a model through a `{"model": key}` wire), 16
  tests, and a golden showing the single-model pipeline byte-identical. Adapter suite: 1711 → 1728 passed, the same
  9 pre-existing failures before and after (test_demo_api ×4, test_gather ×2, test_run_token_keeper trio ×3).
  Why (b): the run row, the signals, the stall sweep and cancel all key on one model job: `SIGNAL_TASK_ID` is the
  constant `model` and the signal dedupe key is `task:attempt:event`, so a second node's `started` is dropped as a
  duplicate; `model_job_uuid`, `model_job_verified`, `health`, `last_signal_at` are singular on
  `adapter.workflow_run` (migration 1771300000034), so one node's signals mask the other's silence; cancel
  (main.py L6353–6364) cancels one Tapis job, leaving a second running on the allocation. Each fails silently.
  Estimated cost of (a): 450–600 non-test lines across six files plus a migration and about 400 test lines.
  **Gate (d):** a model cannot take another task's output location today: bound datasets are static
  `fileInputs` from the Ensemble Manager; produced inputs are chains reading the argument `in<k>_source`, whose
  content the model task writes to Tapis Files. Chaining a model onto a task result needs one new "input is a
  task result URI" stage. Also found: `_RESERVED_INPUT_ARGS` (main.py L4246) would not match the prototype's
  names, so adopting them as they are would let a caller pre-set server-owned arguments (fix before any of this
  ships); `_app_piece_task` does not accept `{"model": …}` wires yet. Not verified: that Tapis Workflows accepts
  `__` in argument names and the new task ids, and any live arming, keeper, sweep or filing per task.
- 2026-12-03 (user: "continue through the phases while we wait"): Phase 1 implementation started on branch
  `feat/thread-model-graphs-p1` per the plan recorded under Rollout; nothing pushed, merged or deployed without a
  further go-ahead. Status moved to **Implementing**.
- 2026-12-03, Phase 1a and 1b built offline (adapter 1711 → 1757 tests passing with the same 9 pre-existing
  failures; Ensemble Manager 646 → 668; UI 1766 → 1783; lint, format and type checks clean in all three). Not run
  against Tapis or Hasura yet. **Deviations from the 1a/1b plan, recorded:**
  - The per-node run view is returned by `POST /runs/{id}/poll` beside `flow`, not by `GET /runs/{id}`: that route
    returns only the run row, and the `flow` view has always been built on poll. The Ensemble Manager reads it from
    the poll response.
  - The set of arguments left unprefixed is wider than `STANDARD_PARAMS`: also the publish parameters, the
    planner's managed parameters (`execution_id`, `geo_actor_id`, …), the credential and keeper arguments and
    `flow_staging_uri`, because the adapter fills those by their plain name at submit. A node parameter named
    `source_uri` is dropped unless it is the node's first flow input (renamed `n<key>__source_uri_1`).
  - `POST /plans/graph` answers `status: "ok"` (also for `check_only`, with `plan_id: null`), not the flow route's
    `transform_required`.
  - The per-node flow check still uses the 24-step `MAX_STEPS` per node; `graph_max_steps` (48) holds the total.
    The parameter is plumbed; raising it per node is a later decision.
  - The grace wait before closing an all-terminal graph run (`graph_finish_grace_seconds`, 300) is in memory, so a
    poller restart restarts it.
  - Ensemble Manager: the plan id carries only `{adapter_plan_id, graph_digest, planned_by, nodes: [{key,
    model_id}]}`, not per-node settings (the plan id has a 2400-character limit); the adapter enforces acceptance.
    Node executions are started without provenance (the provenance builder reads one flow's plan). Graph state
    lives on the run record's `output_handoff` (`{graph: {digest, nodes: [...]}}`) and `adapter_run_ids`; no column
    was added. The graph lock is symmetric (a single-flow submit is refused while an open graph run holds that flow).
  - UI: the Runs step finds a graph run by the remembered key `graph` (set when the run is started in the session or
    carried on the snapshot); run history is not searched for earlier graph runs after a reload.
  - The engine-canary consequences (i)–(iii) are implemented in `graph_run.view` and the graph poller only; the
    single-flow poll path still trusts Tapis task status and the same defects apply there (small follow-up).
  - Links are created through `PUT /v1/threads/{id}/graph`; the UI draws them and runs the graph but does not edit
    them (as planned for Phase 1).
- 2026-12-03, review of 1a/1b (QA/QC and security, both read-only; adapter 1757 / EM 668 / UI 1783 tests confirmed
  by the reviewer). Verdict: fit for a draft PR after one fix round, not for merge. Findings and what is done about
  each (fix round on the same branch):
  - **Acceptance bypass (security high, also pre-existing for single flows):** a setting counted as "sent" when its
    name was a key in `args`, whatever the value, and an empty or null value was then replaced by the author's
    default, so per-node acceptance could be skipped. Fixed: a name counts as sent only with a non-empty value;
    negative tests for `""`, `None` and `{"value": ""}` on flow and graph plans.
  - **Shared-name arguments (security medium, QA bug):** run-wide names (`start_date`, `end_date`, `allocation`,
    `lat`, `lon`, publish parameters, managed and credential arguments, `flow_staging_uri`) stay unprefixed; a flow
    default on such a name had no node to accept it, two nodes' defaults on one merged silently, and the Ensemble
    Manager prefixed every thread value so a date-bound flow failed with `UNKNOWN_PARAMETERS`. Fixed: the adapter
    records which node gave each shared default, refuses conflicting defaults (`GRAPH_SHARED_SETTING_CONFLICT`),
    shows them under the node for acceptance and in the digest, and publishes `plan_json.graph.shared_arguments`;
    the Ensemble Manager sends thread values for those names unprefixed and refuses conflicting values.
  - **Stored-source pieces could not be graph nodes (QA bug):** the pipeline builder allowed only unprefixed declared
    setting names, so any stored-source piece with a setting failed with `GRAPH_DOES_NOT_BUILD`. Fixed: the prefixed
    form of each declared name is allowed for a node step. Tests add an approved stored-source piece, a secret-using
    piece and an app piece inside graph nodes. Approval hashes, pins and secret checks read the catalog spec, not the
    rewritten step, so no approved piece looked unapproved (verified by the reviewer).
  - **Skipped nodes held the lock forever (QA bug, the main failure path):** the Ensemble Manager closed only
    completed, failed and cancelled nodes, so after an upstream failure the skipped node kept the run open and the
    thread locked. Fixed: skipped nodes close as failed ("upstream node failed"), the node's `message` is kept, and a
    terminal adapter run closes every unfiled node.
  - **Planner must be the submitter at the adapter (security medium):** only the Ensemble Manager enforced it.
    Fixed: `GRAPH_PLAN_NOT_YOURS` at the adapter.
  - **Digest echoed and pieces not re-hashed (security medium):** the mismatch error returned the correct digest, and
    a piece change after plan was not seen by the flow-row check. Fixed: no echo; pieces re-resolved at submit and a
    difference is `GRAPH_CHANGED_SINCE_PLAN`.
  - **Report line could override a Tapis failure (security medium, QA risk):** fixed: a report never overrides
    `failed`/`cancelled`. Confining reported locations to the node's folder is not possible for app pieces (their
    outputs live in the job archive); locations are held to `tapis://` on an allow-listed system
    (`graph_output_tapis_systems`, empty = any, the default) and 2b's reuse verifies them with the runner's token.
  - **Snapshot not compared to the plan at submit (security, QA, spec D):** fixed in the Ensemble Manager
    (`GRAPH_CHANGED_SINCE_PLAN` when the saved nodes or links differ), with the saved snapshot validated at plan and
    submit (a writer can write `thread.graph_json` directly through Hasura).
  - **Resubmit after a refusal was a no-op (QA risk):** the run record inserted before dispatch made a second
    submit of the same plan return the failed record. Fixed: a record that is failed with no adapter run (and not
    cancelled by the user) is claimed by the retry with a compare-and-set on its revision, so of two simultaneous
    retries one wins; the claim re-checks the snapshot and the lock and starts fresh node executions. A dispatched
    plan still returns its existing record. Plan ids made before the fix carry no links and are refused with
    `GRAPH_CHANGED_SINCE_PLAN` (plan again).
  - **Shared-name thread values (Ensemble Manager choices):** a value the caller sends in `parameter_values` for a
    shared name settles a conflict between nodes' thread values instead of refusing it; at plan time a conflicting
    shared value is left out of `parameter_values` so the plan can still be shown; without the adapter's list (an
    older adapter) only `start_date` and `end_date` are treated as shared.
  - **Graph lock is check-then-insert (security medium): accepted as best effort for Phase 1**, documented at the
    lock; a partial unique index on open graph runs per thread is the follow-up.
  - **Not fixed, recorded:** Hasura row-permission tests for `graph_json` and `graph_run_node` (E4 negatives) do not
    exist offline; thread readers can drive reconcile writes through `GET /graph/runs/{id}` as they can for flow
    runs today; `output_handoff` is visible to thread readers as flow run records are; the UI shows catalog output
    labels on links, which may not match the flow's own output names (cosmetic).
- 2026-12-03, Phase 0 gate (e) token coverage — **fits the common case, not the tail; one config change closes the gap.**
  From the last 300 finished Tapis jobs of this account (2026-08-24 to 2026-12-03, ls6, GPU and CPU queues mixed;
  the Jobs list does not carry the queue name): queue wait p50 0.2 h, p90 12 h, max 45 h; created→ended p90 16 h,
  max 62 h (the longest were GPU jobs on the same queues whisper uses). Dev coverage today is TTL 4 h + 12 renewals
  × 3 h ≈ 40 h per run, under a 72 h hard deadline. So a graph with one queued GPU node fits at p90 and fails at
  the tail. Recommendation (to apply in Phase 1): set `run_token_keeper_max_renewals` so that coverage reaches
  the deadline (4 h + 23 × 3 h ≈ 73 h → 23), and state the 72 h deadline as the graph's hard limit in the UI;
  a graph expected to exceed it (several GPU nodes in sequence on a slow week) is split by the user, or waits on
  the retry-with-reuse path (G) after the deadline fails it. The repository variable for the renewal cap is not
  set; add it with the two set today.
- 2026-12-03, Phase 1c built offline (commit `e71f52a` on `feat/thread-model-graphs-p1`) — **outcome reporting and
  reuse of completed nodes are in; deviations from the 1c block above:**
  - **Outcome mode only for graph steps.** Every task of a step that carries a `node_key` declares an `outcome`
    output (`ok | error | skipped_upstream`), exits 0 on its own failure path, and reads `UPSTREAM_<n>` inputs bound
    to the `outcome` of its n-th `depends_on` task, skipping itself unless all are `ok`. Stored-source, app-piece and
    gather tasks all get the variant (app-piece and gather by text substitution of the generated code). Single-flow
    plans and pipelines are byte-identical to before (golden test). A non-zero exit outside the declared failure
    paths (import error, token fetch failure) still stops the pipeline as before, so gate (b) remains the fallback.
  - **Identity is computed at submit, not at plan**, in `app/graph_reuse.py`, because the resolved settings and the
    re-resolved pieces are only final then. Record: flow `row_sha256` + pieces, per input the resource URI and a
    content fingerprint, collection resources and fingerprints, region text, the node's resolved prefixed settings
    minus credential, managed and secret arguments, and the upstream nodes' identities. **The data object id is not
    part of the identity**: the Ensemble Manager registers a new data object for every plan, so the id would never
    match across runs. Fingerprint sources: CKAN `resource_show` (last_modified, size, hash) or a strong ETag from a
    HEAD on the catalog host; Tapis Files listing (path, size, lastModified); anything else is unknown. An unknown
    fingerprint, a secret-bearing step, a publish step, or a node with no declared outputs gives an
    `incomplete:` identity that never matches (fail closed).
  - **Reuse at submit**: candidates are earlier terminal runs of the same `graph.thread_id` planned by the same user
    whose `graph_run_node` row for that key is completed with an equal identity and whose `tapis://` outputs still
    stat with the runner's token. A reused node emits no tasks; its outputs enter as managed arguments
    `n<key>__reused_<i>` where `i` is the declared-output index (a client value for one is
    `FLOW_ARGUMENT_FIXED`); consumers' wires are rewritten and their `depends_on` drops the node. Provenance
    `graph.node.reused` records node, identity hash, source run and node, and age. `force_fresh` (node keys, ≤16)
    overrides; a submit where every node would be reused is refused with `GRAPH_NOTHING_TO_RUN` listing the source
    runs. Setting `graph_reuse_enabled` (default on) turns it off. A dry run neither writes identities nor reuses.
    Cross-user reuse is impossible by construction (same planner); the E5 policy knob is still 2b.
  - **UI**: a reused node shows "Reused from run … (age)"; a "Run everything again" checkbox sends `force_fresh`
    for all keys; `GRAPH_NOTHING_TO_RUN` is shown as a message with the source runs.
  - **Not yet verified live**: task ids containing `__`, the Hasura containment query for candidate runs, the CKAN
    and Tapis fingerprint fields, and the app-piece and gather outcome code (compiled only). Test counts after 1c:
    adapter 1829 passed (same 9 pre-existing failures), Ensemble Manager 687, UI 1787; lint, format and type checks
    clean.

- 2026-12-03, Phase 1c QA pass — **four fixes before the PR, the rest recorded as follow-ups.** Fixed: (1) a reused
  `output` is accepted only when its reported value is its location (a JSON-summary value would hand the consumer a
  bare URI where a fresh run hands the value), otherwise the node runs; (2) an app step with no `app_version` and no
  approved app digest makes the identity `incomplete:` (an unpinned app resolves to the latest version at run time),
  and the sha256 of each stored-source step's `python_source` is part of the code identity; (3) the candidate query
  sends one `$contains: jsonb!` variable (the form the adapter already uses elsewhere), any error while deciding reuse
  is logged and degrades to "every node runs" instead of failing the submit, malformed URIs give an unknown
  fingerprint, and the Tapis stat does not follow redirects; (4) in outcome mode an entrypoint piece's source runs
  inside the wrapper's try, so an import-time error or a `sys.exit(n)` is reported as `outcome: error` with exit 0.
  Also fixed: the UI reads `reused_from` values as run ids (the adapter's shape). Recorded, not fixed: URI-valued
  settings such as `aoi_geojson_uri` enter the identity as strings, not fingerprints; a lost final report line reads
  as completed but can never be reused (no located outputs); the whole-run `flow` view shows a reused step as
  pending (the UI uses `graph`); a `GRAPH_NOTHING_TO_RUN` refusal leaves failed node executions on the thread; no
  index on `graph_run_node(node_key, identity_hash)`; the candidate query and the `plan_json(path:)` alias still
  need the live Hasura check that the dev deploy gives.
- 2026-12-03, user: "ok lets do the dev check after phase 1" and "make sure to merge into the other pr first then
  deploy" — **one PR for code and spec, merged to develop, is the dev check.** The dev pods deploy only from
  `develop` (`deploy-mint-dev-pods.yml` gates on that branch and always uses the `:develop` tags), so a branch
  deploy is not available; the spec branch `docs/thread-model-graphs` is merged into `feat/thread-model-graphs-p1`
  and that branch is the PR. Phase 2a and 2b wait for the dev check.

- 2026-12-03, dev check of Phase 1 (PR #499 merged and deployed to dev) — **three findings, fixed on
  `fix/format-alias-folder-directory`.** (1) Saving a Transcribe only → Dictionary graph was refused
  `GRAPH_LINK_INCOMPATIBLE: format conversion required`: the transcribe piece declares its transcripts output as
  format `folder`, the ingest piece its input as `directory`, same standard variable and the same files (one JSON
  transcript per recording, which the ingest reader already understands). The planner now treats `folder`,
  `directory` and `dir` as one format; no converter piece is needed. (2) The general problem behind (1), raised by
  the user: format is free text, so two authors who never meet can disagree on a word. Formats are now normalized
  to the planner's canonical vocabulary when a piece is registered or synced, an unknown format is stored
  lower-cased with a warning in the registration response, and a refusal names both declared words. A
  controlled format vocabulary in the authoring UI is a follow-up. (3) `POST /graph/submit` with an unknown
  `force_fresh` key answered 500 on dev because the route did not declare a 422 response; the plan, submit and
  runs routes now declare every status they send. Verified on dev before the fixes: migrations 0049 and 0050
  applied with consistent metadata; a one-node graph saved, planned (adapter plan, digest, prefixed settings) and
  refused on a wrong digest as designed. The two-node run waits for the fixes to deploy.

- 2026-12-03, user: "start 2 and add it to the pr" — **Phase 2a built offline on the open PR #500 branch
  (`fix/format-alias-folder-directory`), per spike S1's choice (b): one plain model node per graph.** Deviations
  and choices:
  - **Adapter.** A graph node of kind `model` names a `configuration_id` and no flow fields. At most one per graph
    (`GRAPH_TOO_MANY_MODELS`); it is a link source only (`GRAPH_MODEL_LINK_TARGET`, gate (d)); all its links use one
    output (`GRAPH_MODEL_ONE_OUTPUT`). Its outputs are listed from the catalog configuration in position order
    (`{index, id, name, label, contract}`), so the UI's labels, the Ensemble Manager's `output_name` and the adapter's
    link check index the same list. The model stays the run's singular `model_task` (task id `model`, run row,
    signals, keeper, cancel unchanged); a linked flow input reads the model's `result` through a `{"model": key}`
    wire; in a graph the model task follows the outcome protocol (`outcome` output, exit 0 on handled failures, so
    the engine no longer retries it on transient provider errors). Submit requires `model_task.node` to be the
    model node (`GRAPH_MODEL_TASK_MISSING`, `GRAPH_MODEL_TASK_UNSUPPORTED`, `GRAPH_MODEL_TASK_MISMATCH`);
    `_RESERVED_INPUT_ARGS` covers node-suffixed names. Identity for a model node: configuration, app id and version
    (and approved digest when the descriptor carries one), file inputs with fingerprints, parameters minus credential
    and managed names, output name; `incomplete:` when the descriptor or the catalog declares a secret. A reused model
    node builds no model task, drops the descriptor and arms nothing; its result enters as `n<key>__reused_0`. The
    composite pipeline is pinned byte-identical by a golden.
  - **Ensemble Manager.** A saved node carries `kind` (`flow` or `model`; an older snapshot without it is a flow).
    Save and plan refuse the three model problems before the adapter is asked. The model node has no acceptance;
    `n<key>__max_minutes` and `n<key>__queue` are offered as run options and validated with the composite codes. At
    submit the composite descriptor is built with `buildCompositeWorkflowModelTask` for the linked output's name,
    the model's own execution id is sent as `execution_id` (the composite path sends the parent record id; both are
    execution ids the adapter files against — to confirm on dev), and `model_task.node` is set. No input plan is sent
    for the model node (its datasets are static file inputs). A plain composite run of a model held by an open
    graph is refused `GRAPH_ALREADY_RUNNING`; the legacy plain-model path keeps no record and cannot be locked. A
    completed or reused model node closes through the flow finish path with the view's output URI. That close is
    the only filing path: the adapter's auto-bind skips a graph run (a graph plan has no target dataset
    specification), so the Ensemble Manager files the model node's output itself.
  - **UI.** Model nodes show a Model badge, open no settings dialog, and the Run graph form offers the two run
    options blank (the server default applies). The run panel shows job uuid, verified and health (stalled in
    amber) while running, and outputs by declared label. The Runs step still shows raw output ids for a graph run.
  - **Not verified live:** Tapis accepting the extra `outcome` output on the model task and an empty `token` output on
    failure; which execution id the Runs step reads for the model node's filed output; the whole two-node and
    model-node runs. These join the dev check once #500 deploys. Phase 2b remains.
  - **E2 deviation (open).** The approval pin (owner, image, digest) is not re-checked for the model node at graph
    submit: the adapter's renewal check covers flow app steps only, and the composite path has never carried a pin
    for the model app (the model job runs under the submitter's own token, so Tapis authorization bounds it). The
    Phase 2a done-when names E2 for model nodes; it stays open and is owed before 2a is called done.
- 2026-12-03, Phase 2a QA pass (before merge): three defects fixed on #500. (1) A model node's output entry carried
  `id` but not `output_id`, the key the Ensemble Manager files by, so every model node would have closed failed as
  "did not report where its output is"; the entry now carries both. (2) A model node nothing links from recorded no
  output index, while the Ensemble Manager built its task for output 0, so the node could never file; the adapter
  now records index 0 too. (3) The adapter's `job` was `{health, model_job_uuid, model_job_verified}` while the
  Ensemble Manager, its route docs and the UI read `{uuid, verified, health}`; the adapter now sends the latter.
  The Ensemble Manager's model-node tests now feed the adapter's real list shape (the dict shape they used hid
  defect 1). Also: the Ensemble Manager secret is now required before a graph submit's reuse decision reads the
  descriptor (it was checked after). Known gaps left for later: the auto-bind claim (corrected above), E2 for the
  model node, duplicate output labels resolving to the first output (sending the output id as `output_name` would
  be unambiguous), `SECRET_PIECE_UNSUPPORTED` for a model-plus-secret-piece graph only at submit, and UI messages
  for `COMPOSITE_WORKFLOW_UNAVAILABLE`, `INVALID_MAX_MINUTES`, `INVALID_QUEUE`, `GRAPH_MODEL_UNKNOWN`,
  `GRAPH_MODEL_OUTPUT_UNKNOWN`.

- 2026-12-03, Phase 2b build plan (after architect, security and skeptic reviews of a first draft; the user said "merge it when CI is green and start 2b" after agreeing the dev check of 2a runs in parallel). The plan below is the approved build contract for 2b; it supersedes the Phase 2b block's wording where they differ.


  Spec: `docs/design/2026-12-03-thread-model-graphs.md` §4, §5, §6 (E5, E6, E10), §7, Test plan, Phase 2b.
  Branch `feat/thread-model-graphs-p2b` off `develop` (after #500), worktree `monorepo/.claude/worktrees/p2b`.
  One PR, two commit groups (2b-1 edits and setting links, 2b-2 reuse policy and E6); the dev check needs both.

  Already in place and not rebuilt: identities and candidate query (same planner, same thread), `force_fresh`,
  fail-closed `incomplete:`, `graph_reuse_enabled`, `graph_run_node` rows, `reused_from` in the view, the
  single-flow pause machinery (`flow_segments`, `_gather_task` with `url_arg`/`single`/`check`/`max_bytes`,
  `_check_replacement_url`, `gather_fetch`), UI `UploadFiles` (`forcePrivate`) and `EditedInputNote`.

  ## Decisions taken from the reviews

  1. **The driving example needs Formulation split, not a pause switch.** On dev, Formulation's draft lexicon
     (step 2 output 0, editable key `lexicon_uri`, check `lexicon`) is read by step 3 (`setting lexicon_uri`)
     and its taxonomy (output 1) by step 4 (`setting taxonomy_uri`), inside the same flow. A graph edit rewires
     links between nodes, so with Formulation as one node the edit is never consumed and node-level reuse
     cannot skip the draft. The spec's fallback (§5) is used: two flows, **Formulation draft** (ingest, draft
     lexicon) and **Formulation finish** (ingest, score, map, report; `lexicon_uri` and `taxonomy_uri` as
     flow settings). Registering them on dev is a catalog write (user approval, dev-check step). No "pause off
     in a graph": `GRAPH_NODE_PAUSES` stays a refusal, with its message pointing at a split. This also
     answers security F6 (a dropped pause would remove an author's gate).
  2. **Graph links may target a flow setting** (spec API: "target node and input or setting"). Needed for
     draft → finish. Contract check: the setting must be one the flow exposes, string-typed, and marked
     linkable by the flow (a URI setting); the source must be a declared output. Code `GRAPH_LINK_SETTING_UNKNOWN`,
     `GRAPH_LINK_SETTING_NOT_LINKABLE`. Compile: a setting wire `{"to": {"setting": name}, "from": {task output}}`
     on every step of the target node that takes that setting, as the flow planner already does for in-flow
     setting wires. A linked setting is fixed (`FLOW_ARGUMENT_FIXED` if the run sends it).
  3. **Edits apply to links** (inter-node). An output no link reads cannot be edited (`GRAPH_EDIT_UNREAD`,
     message: "no node reads this output; to review an output inside a flow, split the flow at that step").
  4. **Reuse policy** per the architect's M1: identities carry a *reasons set*; the policy may waive only
     `secret` (and, reserved for later, `nondeterministic`); never `publishes`, `unpinned_app`,
     `unfingerprinted_input`, `upstream_incomplete`. The `nondeterministic` declaration is deferred (name
     reserved). Honest wording per the skeptic and security (below).
  5. **E5**: no switch. Cross-user reuse stays refused by the existing planner filter; a negative test pins it.
  6. **E6**: a flat per-node `sends_data` list (service, what, step) in the plan, gated by the existing per-node
     acceptance (`unaccepted.sends_data`); reused nodes need no acceptance; the `path` aggregate is deferred.
  7. **Scope**: `original` from the client is a hint only; the original location is recorded from the run.
     Fetch-time hash verification in the edit task (security F2). Stale-write guard on the graph PUT.

  ## Wire contract

  ### Graph snapshot (EM `thread.graph_json`) and adapter `POST /plans/graph` body

  ```
  nodes[]: {key, kind, flow_id | configuration_id, reuse_policy?: "if_identical" | "always_rerun"}
  links[]: {from: {node, output}, to: {node, input} | {node, setting}}
  edits[]: {node, output, output_id, url, dataset_id, resource_id, from_run_id?}
  ```
  - EM PUT: validates shape (`GRAPH_EDIT_INVALID`, `GRAPH_LINK_INVALID`), stamps `recorded_by` and
    `recorded_at` on a new or changed edit from the caller (client values ignored; "unchanged" = same node,
    output, output_id, url, resource_id), requires write access (reader → 403, negative test), takes an
    optional `base_updated_at` and answers `409 GRAPH_STALE` when the saved snapshot is newer. Caps: 8 edits,
    one per (node, output), 64 KB snapshot. The EM passes `edits[]` to the adapter with `recorded_by` and
    `recorded_at` (advisory; the adapter re-validates everything).
  - Adapter plan: `url`, `dataset_id`, `resource_id` obey `_check_replacement_url`, tightened so the dataset
    in the URL must match `dataset_id` when comparable (refusal `GRAPH_EDIT_REFUSED`, same messages, also
    applied to the single-flow resume). `output_id` must be the declared output id at `output` of the node's
    flow row now (`GRAPH_EDIT_OUTPUT_MOVED` otherwise). `GRAPH_EDIT_UNKNOWN_OUTPUT`, `GRAPH_EDIT_UNREAD`,
    `GRAPH_EDIT_DUPLICATE`, `GRAPH_TOO_MANY_EDITS`, `GRAPH_REUSE_POLICY_INVALID`. The source output must
    declare `editable.check` or have a contract format that normalises to json, csv or text
    (`GRAPH_EDIT_UNSUPPORTED` otherwise). A model node's output may be edited only if it is the linked one.
  - Readability at plan: the resource is fingerprinted with the planner's token in a threadpool with a bounded
    total timeout; 401, 403 or 404 → `GRAPH_EDIT_UNREADABLE` with one generic message (no existence oracle);
    a resource without a content `hash` or strong ETag → the edit is allowed but `fingerprint_known: false`
    and its consumers' identities are `incomplete:edit`.

  ### Adapter plan response `graph`

  ```
  nodes[]: + reuse: {policy, default, reasons: [..]}      (reasons the default came from: "secret", ...)
           unaccepted: {defaults, links, + sends_data: [{service, what, step}], + edits: [{node, output, recorded_by}]}
  edits[]: {node, output, output_id, url, dataset_id, resource_id, recorded_by?, recorded_at?, check,
            fingerprint_known, stale?: true, original?: {run_id, location}}
  sends_data[]: {node, service, what, step}
  ```
  - `unaccepted.edits` lists an edit whose `recorded_by` differs from the planner (security F3): the planner
    accepts by node that a file another user bound will be fetched with their token.
  - `original` is filled when `from_run_id` is a graph run of this thread planned by the caller whose node row
    holds that output's location. `stale: true` when the source node's identity now differs from the identity
    stored on that row (the edit was made against an older result).
  - `planned_by` stays the only adapter-verified person. The view shows "edit recorded by A on T; run by B".

  ### Compile (adapter)

  - Done after `namespace` and `renumber`, in the compose step that resolves cross-node links. Each edit is a
    collection `{"input": "edit", "gather": "n<key>__edit-<output>", "node": key, "single": true,
    "max_bytes": flow_edit_max_bytes, "check", "url_arg": "n<key>__edit_<output>_url", "expected_sha256"?}`
    built through `_gather_task` as is (outcome protocol on, since `node` is set). Every link from
    `(node, output)` is rewired to `{"gather": that id, "gather_output": "result"}` (input or setting wire).
    The source node still runs or is reused; `_consumers_wired` is evaluated after the rewire (test that a
    source whose only consumers read the edit is still reusable).
  - The URL argument is managed (`managed_source: "edit"`), declared in the plan's parameters, fixed for the
    run. At submit the server strips any caller value for `n*__edit_*_url`, re-runs `_check_replacement_url`
    on the stored URL, and sets the value last (security F1; negative test). The URL is never in the
    registered pipeline. It appears in the run's arguments, which the run's owner can see.
  - The edit task computes the sha256 of what it fetched and prints it on its report line; when the plan
    recorded a content hash it refuses a different file (`outcome: error`, consumers skip). The step shows under
    the source node as `{"step": "edit:<output>", "task_id", "status", "message"}`; a refusal reads "the edited
    copy was refused: <reason>" with no URL, dataset title or token in it.
  - The carried-summary case: the edit task hands on `result` only. Setting wires take the location string,
    which is what the finish flow's `lexicon_uri` takes. No `carried` wiring in 2b (the split flows need none).

  ### Identity and reuse (adapter)

  - `node_identities` returns `(hash, reasons)` per node; `incomplete:` is kept for any reason not waived.
    A consumer of an edited output gets, in its `upstream` entry for that link, `edit:<fingerprint>`; no
    fingerprint → `unfingerprinted_input`. The source node's identity is unchanged. `decide()`'s rule "all
    linked sources reused" excludes edited links (the consumer no longer depends on the source's result).
  - Frozen plan: the digest covers nodes (with `reuse_policy`), links (with setting targets), and edits (node,
    output, output_id, url, resource_id, fingerprint). At submit the edit resource is fingerprinted again;
    a difference or a vanished resource → `409 GRAPH_EDIT_CHANGED`. Everything else unchanged → as today.
  - `reuse_policy`: default `always_rerun` when the node's reasons include `secret` (a flow step with a
    secret, or a model node binding one), else `if_identical`. Explicit `always_rerun` → the server adds
    the node to `force_fresh` (identity still written). Explicit `if_identical` on a `secret` node waives
    that reason: the digest then includes the waived reason names and the secret *names* (never values; test
    asserts no value reaches identity input, logs or view). The first run after switching always runs (earlier
    rows are `incomplete:`); reuse starts the run after. `reused_from` gains `reason` and `age_seconds`:
    reason `identical` ("same inputs, settings and code") or `policy` ("reused by your policy: this node
    calls an external service with your secret, so its result is not guaranteed reproducible; the earlier
    result with the same inputs is taken as the accepted one"). No new columns: computed in the view.
  - E5 negative test: another user's completed node with an equal identity in the same thread is not a
    candidate (query filter and Python check both). Secret-waived identities never match cross-user by
    construction (the filter), asserted.
  - E6: `sends_data` per node from `step_secrets.sends_data_summary` of the node's steps; in `unaccepted`
    unless the node is reused; `GRAPH_SETTINGS_NOT_ACCEPTED` names it as today.

  ### Ensemble Manager

  - Snapshot and PUT as above; `GET` returns edits with stamps; `plan` passes `edits`, `reuse_policy`, setting
    links; returns `edits` (with `original`, `check`, `fingerprint_known`, `stale`), `sends_data`, per-node
    `reuse`, and `settings.sends_data` / `settings.edits` in each node's acceptance block; `submit` unchanged
    in body, new 409 `GRAPH_EDIT_CHANGED` passed through; the stored `GraphPlan` carries `edits` so a changed
    edit after plan is `GRAPH_CHANGED_SINCE_PLAN`; `runs/{id}` passes `edited` on outputs (from the plan
    record: `{recorded_by, recorded_at, dataset_id, resource_id, url, sha256?}`), `reused_from` extras, the
    edit step. Route docs and declared responses for every code.

  ### UI

  - Run panel: a completed or reused node output with a location that some link reads shows **Edit this output
    and continue**; it opens `UploadFiles` (`forcePrivate`, `variableOptional`, one file, notes naming the graph
    run, node and output). On upload: PUT graph with the edit (`from_run_id` = this run, `output_id` from the
    plan's declared outputs) and show "Bound: the next run reads your copy of <label>. Run graph to continue."
    No automatic submit. `GRAPH_STALE` → "the graph changed; reload".
  - Graph section: an edit shows on its link ("reads <dataset>, recorded by <who> <when>", Remove); the link
    editor can target a flow setting (the flow's linkable settings listed beside its inputs); the node dialog
    has a Reuse select: Default (<reasons>), Reuse if identical, Always rerun, with the honest wording for a
    secret node; the Run graph form lists `sends_data` and foreign edits under each node's acceptance.
  - Run panel: reused nodes show reason and age; a refused edit shows its message; an edited output shows an
    `EditedInputNote`-style line naming the recorder and the runner when they differ.

  ## Tests (offline)

  Adapter: every plan code above; setting links compile to setting wires on each taking step and are fixed at
  submit; compile rewires only the links from the edited output, one task per edit, URL only as a managed
  argument (golden); F1 negative (caller-supplied URL argument overridden/refused); outcome protocol on the
  edit task incl. the hash mismatch; identity: edit fingerprint changes only the consumers; after an edit,
  rerun reuses exactly upstream and siblings; original row untouched; `GRAPH_EDIT_CHANGED`; unreadable
  resource at plan; weak fingerprint → `incomplete:edit`; edit removed → consumer reuses the unedited run;
  reuse policy defaults and overrides with reasons, no secret value anywhere, `always_rerun` despite an
  identical run; E5 negative; E6 list and acceptance, reused node exempt; forged `recorded_by`, forged
  `original`, `from_run_id` of another user or thread ignored. EM: snapshot validation, stamps, writer-not-
  reader, `GRAPH_STALE`, pass-through, `GRAPH_CHANGED_SINCE_PLAN` on an edit change, runs view fields. UI:
  the button and upload-then-bind, the link line and remove, setting targets, the reuse select, reasons and age.

  ## Dev check (live, after merge; each external write needs the user's go-ahead)

  Register Formulation draft and finish on dev; graph Transcribe → {Dictionary, Narrative, Draft}, Draft →
  Finish (settings); first run; set Dictionary and Narrative to reuse if identical; edit the draft lexicon
  (upload) and rerun: only Finish runs, the rest reused with reason and age; equivalence test J against the
  paused single-flow run on the same inputs; a task longer than the token TTL.

  ## Not in 2b

  Pause off in a graph; the `nondeterministic` declaration; a cross-user reuse switch; the E6 `path`;
  converter suggestions; an editable canvas; editing a model node's inputs; automatic submit after an edit;
  edits of outputs read only inside their flow.

- 2026-12-03, Phase 2b first half built (commit "edit an output and rerun, links into flow settings"; adapter 1979
  passed with the 9 known environment failures, Ensemble Manager 732, UI 1818; the Phase 1/2a goldens byte-identical).
  Deviations from the build plan, by side:
  - **Adapter.** `graph.unaccepted.edits` is top-level on `graph` (not per node); a foreign edit is accepted by naming
    its *source* node in `accepted_nodes`, and submit refuses `GRAPH_SETTINGS_NOT_ACCEPTED` with `nodes[<source>].edits`.
    Plan `edits[]` carries extras the view and digest need: `fingerprint`, `expected_sha256`, `step`, `output_position`.
    The edit task's generic refusal ("the edited copy was refused: <reason>") covers every failure of a graph edit task,
    not only a hash mismatch; the single-flow resume gather is untouched. A reader of an edited output no longer waits
    for the source step (it depends on the edit task), so the source node is not skipped when only the edit is read.
    A setting is linkable when every piece declaring it has it as a plain string (no enum), it is not managed, secret-
    looking, shared, author-fixed or hidden, thread-bound or already linked inside the flow, and a step reads it through
    `env_from_args`. The declared output id for `GRAPH_EDIT_OUTPUT_MOVED` is the flow output's `output_id`, `id` or
    `name`, else `<step>:<output>`. Only a catalog `hash` or a strong ETag counts as an edit fingerprint (a modification
    time alone does not, unlike the reuse fingerprint); 401, 403 and 404 all read `GRAPH_EDIT_UNREADABLE`; a slow or
    failed read is "unknown", not a refusal. `dataset_id` is compared with the URL's dataset segment only when both are
    UUID-shaped or both are not. Until the second half lands, an incomplete identity is plain `incomplete:<hash>`.
    `original_location` is recorded from this run's own source output and persisted with the node row's outputs.
  - **Ensemble Manager.** Too many edits and a duplicate (node, output) both answer `GRAPH_EDIT_INVALID`; a snapshot over
    64 KB answers `413 GRAPH_TOO_LARGE`; malformed links now answer `GRAPH_LINK_INVALID` (was `GRAPH_INVALID`);
    `GRAPH_CHANGED_SINCE_PLAN` also fires on a `reuse_policy` change; `age_seconds` is frozen at the first reconcile.
    `settings.edits` and `settings.sends_data` per node are taken from the adapter's per-node `unaccepted` when present,
    else derived (edits on that node recorded by someone other than the planner; the node's entries of `sends_data`).
  - **UI.** The graph section is still Phase 1's read-only view, so there is no link editor: a link into a setting is
    saved through the API and displayed, not drawn; the Reuse select sits in a per-node row under the link list (no node
    dialog exists); the default's reasons appear only after a plan has been fetched; the edit button appears on flow-node
    outputs only (a model node's linked output index is known only from the plan). The "Bound" message has no route to
    the graph section from the Runs page. The "edit this output" button needs `canEdit` and the username and loads the
    snapshot itself.
  - **Cross-check fix.** The Ensemble Manager dropped `original_location` from `edited`; it now passes it and the UI
    note shows it, so the spec's "the original is never overwritten" is visible to the user.

- 2026-12-03, Phase 2b second half built (reuse policy, reasons, E5 negatives, E6 acceptance; adapter 1999 passed with
  the 9 known environment failures). Deviations: `node_identities` keeps returning identity strings (the Phase 2a tests
  index it so); the `(hash, reasons)` form is `node_identity_details`, and `model_identity` returns the tuple. A model
  node whose secret declaration cannot be read, or whose `required_secrets` hint is malformed, counts as a secret with no
  names and so cannot be waived (fail closed). The reuse reason and age are not stored on the node row (the poller
  overwrites `outputs_json`); they are read back from the run's `graph.node.reused` provenance event (`reuse_reason`),
  and a failed read shows `identical` with no age. The plan response's per-node `unaccepted` carries only `sends_data`
  (defaults and links stay in `settings`); `unaccepted.edits` stays top-level. Because the E6 acceptance check runs after
  the reuse decision (a reused node sends nothing), a refusal for `sends_data` can arrive as a second round after a
  defaults, links or edits refusal; the UI avoids it by accepting nodes with `settings.sends_data` up front.

- 2026-12-03, Phase 2b QA pass (read-only cross-check of the branch; six findings, all fixed before merge):
  - **Signed edit stamps (Ensemble Manager).** `thread.graph_json` is writable by any thread writer directly, so a
    saved `recorded_by`/`recorded_at` was not evidence of who recorded an edit, and a writer could forge a stamp in the
    planner's name to skip acceptance. The PUT now signs each stamp (HMAC-SHA256 over
    `thread_id|node|output|output_id|url|resource_id|recorded_by|recorded_at`, keyed by the adapter shared secret, else
    a random per-process key) into `recorded_sig`; every read strips the signature and treats a stamp whose signature is
    missing or wrong as recorded by nobody (foreign: the runner must accept it). Consequences: edits saved before this
    change count as foreign until re-saved; without a configured secret every stamp goes untrusted after a restart. The
    signature never reaches a client or the adapter.
  - **`from_run_id` mapping (Ensemble Manager).** The UI records the unified run id (`ue_…`); the adapter needs its own
    run id. At plan and at the PUT's check the Ensemble Manager maps a `ue_` id to the matching graph run's
    `adapter_run_ids[0].run_id`; an id that matches no graph run of this thread is dropped; any other id passes as is.
    The snapshot keeps the `ue_` id.
  - **Filed node freeze (Ensemble Manager).** A filed source node's `steps` and its outputs' `edited` now refresh from
    the adapter's view on every poll while the run is open (status, error and filing untouched), so the edit step and
    the fetched `sha256` appear; a failed `edit:<output>` step is named in the run's `error_message`.
  - **Edit fingerprint (adapter).** Only a 64-hex sha256 catalog `hash` counts as a fingerprint (lower-cased); an ETag
    or any other hash leaves the edit unfingerprinted, so its readers always run and `expected_sha256` is never a
    non-sha256 value. The PR body's "strong ETag" wording is superseded.
  - **UI gates.** The edit button was gated on write rights for the run, not the thread; it now takes `canWrite`. A model
    node with `sends_data` or foreign edits but no settings was skipped by the acceptance dialog; `hasSettings` now
    checks those first.

- 2026-12-03, Phase 3 approved (Run map). After #501 the user found the Models step's Thread graph and Model map
  confusing ("Parts aren't linking up") and asked to "see the whole map of what we are asking to run". Approved ("yes
  this sounds good"): one editable Run map replacing both (see Rollout, Phase 3), UI only; a selected model joins the
  run only when linked or added; suggested links are dashed and need a click; adapter conversions are hints; the Model
  map is removed. Also approved in the same answer: registering Formulation draft and Formulation finish on dev.
  Rejected: relabelling the two pictures only (leaves the user unable to build the graph in the UI).
- 2026-12-03, Phase 3 reviews (architect, skeptic: both "revise") folded into the Phase 3 section: input ports keyed by
  the catalog input id the UI already loads; setting ports from the flow settings route (string, not fixed, not hidden,
  not thread-filled) so no plan is needed; pausing flows and a second plain model cannot be added; plain models have no
  input ports and one linked output; one link per input; serialised PUTs with the response as the new snapshot and a
  reload on `409 GRAPH_STALE`; link and node removal cascade to edits; the last node cannot be removed; suggestions by
  URI only and never for settings; "from the Data step" replaced by "the thread's data supplies it" (the Models step does
  not see the thread's bindings); the Outcome marker is dotted and says it is not a link; a new `RunMap` component
  instead of extending `WorkflowCanvas`; Done-when no longer depends on the Formulation split being registered.

- 2026-12-03, Formulation split registered and the original retired (user: "Retire the original and use the split
  pair everywhere", then "Delete it its fine"). Registered on dev through the catalog `POST /flows`: Formulation draft
  (`a84f4f5e-6474-4fb1-a668-f8f01e3ea807`) and Formulation finish (`a3ea0d7c-ce99-4065-ad5e-d339454ddd8d`); the finish
  body dropped `grounding` (a setting of the draft-lexicon step, which is in the draft flow). The two threads that used
  the original were switched to the pair with the UI's own save, then the original (`73b5d93b-…`) was deleted; its three
  runs of 2026-11-20 keep their rows without a model. **Equivalence test J is dropped** by this decision (nothing left
  to compare against). Outside a graph, Formulation is now draft, edit, finish as separate runs.

- 2026-12-03, Phase 3 built (UI only; ui-react 1887 tests pass, types, lint and format clean). Deviations: drag-to-link
  is not built (click-click and keyboard only, as the spec allowed); the UI also refuses a self-link and a link that would
  make a loop; the `409 GRAPH_STALE` text is the section's own ("changed elsewhere … reloaded"); a plain model is any
  non-flow configuration. **Bug fixed on the way:** `fetchFlowSettings` expected `settings` as an array, but dev's catalog
  route returns an object keyed by setting name, so it returned nothing for every flow; it now reads both shapes. Not
  checked in a browser yet: edge and handle alignment (xyflow measures nodes at runtime); the dev check covers it.

- 2026-12-03, Phase 3 dev check (wildfire thread, after #502 deployed). Found and fixed on `fix/run-map-layout`:
  the map laid nodes out in one column regardless of data flow, drew a port for every flow setting and zoomed to
  unreadable (now: columns by data flow over links and suggestions, setting ports only when linked or while picking,
  minimum zoom 0.7, chips between columns, names on two lines); a refused save showed only `GRAPH_DOES_NOT_CHECK_OUT`
  (now: the model and the adapter's reason, for example an unlinked input); **planning a five-node graph failed with
  `PLAN_TOO_LARGE`** because the graph plan carried its links and edits in full inside the encoded plan id (now: an
  order-free digest of each; older plans still compare their lists). Learned: a flow input with neither a link nor
  thread data refuses the save, so on this thread Transcribe must feed both Formulation flows before the lexicon link.
  The dev graph now saved: Transcribe → Dictionary, Formulation draft, Formulation finish; Draft's lexicon →
  Finish's `lexicon_uri`. Its plan is owed after the fix deploys.

## User feedback / decisions

- 2026-12-03, first review:
  1. Plain models must be included.
  2. A pause pauses only its branch; multiple pauses supported. Superseded later the same day.
  3. Reuse only if nothing changed; define "nothing changed"; fail closed.
  4. Run and approve rights for graphs built from others' flows: owner or admin. Owner definition open.
- 2026-12-03, second review:
  1. One Tapis Workflows pipeline per graph run; plain models and flows as nodes.
  2. No pauses in graphs; edit an output and rerun; "edit this output and continue" may be offered.
  3. Reuse moves into Phase 2 with plain models.
  4. Option B is the fallback only.
  5. Phase 0: engine canary, failure isolation, size.
  6. Revised phases: 0 checks; 1 flows compiled to one pipeline; 2 plain models and reuse with edit-and-rerun.
- 2026-12-03, review approval: the user approved applying the four reviews' revisions (architect, skeptic, security,
  design-review).

- 2026-12-03, after the reviews: the user accepted all recommended defaults for the open questions (see Decisions)
  and asked for the spec to be committed to its branch.

- 2026-12-03: the user approved the spec ("approved"). Status set to Approved. The run-token settings
  (default 5) were set as repository variables the same day.

_Status is Approved. Phase 0 checks are the first work; their results go under Decisions before Phase 1 starts._
