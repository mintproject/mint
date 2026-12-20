# SVO Adapter API reference

The service is a FastAPI application. When running locally, the machine-readable
OpenAPI document is available at `/openapi.json` and the interactive reference at
`/docs` (ReDoc is at `/redoc`). The lists below are the maintained human index, with
endpoints grouped by scope.

Most endpoints accept an optional `Authorization: Bearer <tapis-token>` header. The
token is forwarded to Hasura/Tapis where the operation needs caller authorization.
Use the generated OpenAPI document for the exact Pydantic request and response
schemas.

With `SVO_ADAPTER_REGISTRY_USER_SCOPED=1`, every endpoint that reads the transform
registry (listing, readiness, planning, discovery) reads it as the caller: the bearer
token is sent to Hasura without the adapter's admin secret, and Hasura returns only
public pieces, shared pieces and the caller's own. A request with no token is anonymous
and sees public pieces only. The setting is off by default, in which case every caller
sees every piece. The step-secret fetch (`GET /runs/{run_id}/steps/{step}/secrets`) is
called by a running task, not with a token the adapter reads Hasura with: it takes the
runner Tapis names for the task's token and keeps the pieces that runner may see by the
same rule (public, shared, their own), whatever the setting.

### Run parameters and framing

A stored plan lists its run parameters under `plan_json.parameters`. Each entry says
whether a run must supply it (`required`), whether the adapter fills it in itself
(`managed`), and, for the arguments that say what a run is *about*, a `framing` kind:

| Parameter | `framing` |
|---|---|
| `start_date`, `end_date` | `time_period` |
| `aoi_geojson_uri`, `lat`, `lon` | `area` |

Framing parameters are always listed. They are required only when a piece in the plan
reads them (`used_by_plan: true`); the generated pipeline marks the same ones required,
so a plan whose pieces need neither a period nor an area can be submitted without
inventing values. Framing a caller does supply is recorded in the run's
`workflow_submit_requested` provenance event under `framing`.

### Naming the pieces of a plan

`POST /plans` normally searches the registry for the shortest chain from the data object
to the target. When two pieces fit the same step, the search cannot tell them apart and
returns whichever it meets first.

Pass `piece_ids`, an ordered list of catalog piece ids, to plan exactly that chain. The
adapter does not search. It checks that the chain fits and stores the plan, which records
`piece_ids`.

- A piece is found by its catalog id or its registry id.
- Fit is the same rule the search uses: a step is accepted when one of its inputs matches
  what the previous step hands on, and a step hands on its first output only.
- The caller's right to run each piece is checked at plan time with the same rule as at
  submit, and again at submit. `allow_unapproved_piece_ids` applies as it does to a
  searched plan.

| Refusal | Status | `detail.code` |
|---|---|---|
| A named piece is not in the registry: it does not exist, is not visible to the caller, or was registered after the last catalog sync | 422 | `PIECE_NOT_IN_REGISTRY` (`piece_ids` lists them) |
| A step does not accept what the previous step hands on, or the last step does not meet the target | 422 | `PIECE_DOES_NOT_FIT` (`position`, `piece_id`; `position` equal to the number of pieces means the target was not met) |
| The caller may not run a named piece's stored code | 403 | `STORED_SOURCE_REFUSED` (`problems`) |

### Running a plan again

Every generated pipeline sets `execution_profile.duplicate_submission_policy` to `allow`.
Tapis Workflows' default is `terminate`: a second run of a pipeline ends the first. A plan
can therefore be submitted again while an earlier run of it is in flight, and both finish.
A pipeline registered before this change keeps the policy it was registered with.

To make a repeated request return the first run instead of starting another, send the same
`Idempotency-Key` header (or `idempotency_key`) on both.

### Flows

A flow is a graph of pieces stored on a model configuration (catalog tables
`modelcatalog_configuration_flow` and `modelcatalog_configuration_step`). It holds no
code and grants nothing: every piece is still checked for whoever plans and submits.

**Steps and links.** Steps are numbered from 1 in an order they can run in. A step
receives what its links say. A link is `{"to": ..., "from": ...}`:

| `to` | `from` | Meaning |
|---|---|---|
| `{"input": k}` | `{"flow_input": id}` | input `k` of the piece reads a dataset the flow takes |
| `{"input": k}` | `{"step": n, "output": j}` | it reads output `j` of step `n` |
| `{"setting": name}` | `{"step": n, "value": v}` | a setting reads a value step `n` returned |
| `{"setting": name}` | `{"step": n, "output": j}` | a setting is handed the location of that output |
| `{}` | `{"step": n}` | nothing is passed; the step runs after step `n` |

A step may read only from steps before it, so a flow cannot contain a loop. Every input
of a piece is linked exactly once.

**`POST /flows/check`** checks a flow before it is registered. The body names pieces by
catalog id, read with the caller's token:

```json
{"inputs": [{"id": "in:corpus", "contract": {"standard_variable_uri": "..."}}],
 "steps": [{"position": 1, "etl_process_id": "...", "settings": {}, "wires": [...]}],
 "outputs": [{"step": 1, "output": 1}], "thread_bindings": {}}
```

Both flow routes need a signed-in caller (401 `TAPIS_AUTH_REQUIRED` otherwise).

It returns `ok`, `problems` (each with `code`, `message`, and the `step` and `wire` it is
on), `depends_on`, and for each piece its input and output positions, the settings a flow
may give it, and the values it returns. Nothing is stored.

**`POST /flows/propose`** says what fits in a flow as far as it is built. It is exact and
never ranked: a proposal passes the same fit rule as `/flows/check`
(`planner.compatibility` is `ready`). It needs a signed-in caller and uses only the pieces
that caller may see (another user's private piece is never used or named). Nothing is stored.

```json
{"inputs": [...], "steps": [{"position": 1, "etl_process_id": "...", "wires": [...]}],
 "purpose": {"step": 2, "input": 1} | {"step": 2, "output": 1} | {"contract": {...}} | null,
 "max_chain": 3, "max_results": 20}
```

- `{"step": n, "input": k}`: `direct` lists each flow input and earlier output that fits,
  with the `wire` to add. If none fits, `chains` lists the shortest chains of single-input
  pieces that carry a source to a fit (`from`, `pieces`, `length`, `lossy`).
- `{"step": n, "output": j}`: `next` lists the pieces that can take it, with the `input`.
- `{"contract": {...}}` (registry-style, like a flow input's): `produces` lists the pieces
  that make it, and for each of their inputs the `direct` sources or `chains`, and `met`.
  `complete` is true when every input is met.

An input nothing meets (`met` false, or `direct` and `chains` empty for `{"step", "input"}`)
also carries `providers`, found with the same exact fit rule:
`{"models": [{"configuration_id", "label", "output", "format"}], "datasets": [{"data_object_id", "label", "format"}]}`.
`models` are model configurations whose declared output fits the input ("run model X first");
`datasets` are data objects the caller may use, shared or their own and never another user's
("use dataset Y as a flow input"). Providers are suggestions: a model is not a flow step, so a
provider never makes a need `met` or a piece `complete`. A met input has both lists empty.
For `{"step", "input"}` they are top-level `providers`. They share `max_results` and `cut`, and
at most 1000 models and 1000 datasets are searched per request (`cut` is true past that).

Every piece carries `label` and the caller's `approval` (`builtin`, `own`, `approved`,
`opt_in`, `denied`, or null when the adapter has no registry row for it). `warnings` holds
`BLANK_CONTRACT` for a matched input that leaves its standard variable or format blank,
which fits anything. The search is bounded: chains of at most 3 pieces (`max_chain`),
2000 pieces tried against a state in all, and at most 20 results per list (`max_results`).
When a bound stopped it, `cut` is true. A malformed purpose, or a step the caller cannot see,
is a 422 (`FLOW_PROPOSE_PURPOSE`, `FLOW_PROPOSE_STEP`, `FLOW_MALFORMED`).

**`GET /flows/{configuration_id}/availability`** says whether the caller could run each
step of a stored flow, without planning it. It needs a signed-in caller, reads the flow and
the registry as `POST /plans/flow` does, and never plans or stores anything:

```json
{"flow_id": "...", "available": false, "retired": false, "replaced_by": null,
 "steps": [{"position": 1, "runnable": true, "reason": null},
           {"position": 2, "runnable": false, "reason": "not_approved"}]}
```

`retired` is true when the catalog has retired the flow: its `valid_until` date has passed
(a blank value, or one that does not start with a date, is not retired). `replaced_by` is
then the configuration its owner named as the successor, or null. A retired flow is still
available and can still be planned, because a thread that already uses one keeps it; the
two fields are there so a caller choosing a flow afresh can pick the successor instead.

`reason` is `piece_missing` (the piece was deleted, or is another user's private piece;
nothing else about it is reported), `not_approved` (a stored-code piece an admin has not
approved, and the caller does not own), or `stored_source_disabled` (the deployment does not
run stored code). Opting in to an unapproved piece is chosen when planning, so it is not
counted here. An unknown or non-flow configuration answers 422 `FLOW_NOT_FOUND`.

**`GET /flows/{configuration_id}/settings`** gives the settings of a stored flow as a runner
meets them. Each entry has the piece's own description (`title`, `description`, `type`,
`choices` as `[{"value", "title", "description"}]`, `minimum`, `maximum`, `advanced`), the
value a run starts from (`default`: the author's fixed value, else the author's default, else
the piece's), `fixed`, `visibility` (`shown`, `advanced` or `hidden`) and the flow parameter's
`parameter_id`. `thread_bound` names the settings the thread fills in itself (the dates). The
order of precedence at run time is: the author's fixed value, the runner's value, the author's
default, the piece's default.

The author's choices are kept on the flow as `settings_json`
(`{"<setting>": {"visibility": "...", "fixed": true}}`) and sent to `POST /flows/check` as
`settings`. The check adds `FLOW_SETTING_INVALID` (a malformed choice, or a setting no piece has),
`FLOW_SETTING_HIDDEN_WITHOUT_VALUE` (hidden, required by the piece, and nothing gives it a
value), `FLOW_SETTING_FIXED_WITHOUT_VALUE` (fixed to nothing), `FLOW_SETTING_LOOKS_SECRET`,
`FLOW_THREAD_BINDING_FIXED` and `FLOW_SETTING_CONFLICT`. `setting_details` in the check's
piece summary carries the same description keys as the settings route.

**Hidden means not shown, not secret.** A hidden setting is left off the run form, but its
value is stored with the flow and can be read by anyone who can read the flow, and the run
dialog lists it before the runner accepts. So the check refuses (`FLOW_SETTING_LOOKS_SECRET`)
any value, default or fixed, for a setting whose name contains `token`, `secret`, `password`,
`api_key`/`apikey`, `authorization` or `credential` (any letter case): a piece declares a
stored credential instead. A setting the thread fills in (the dates) cannot also be fixed or
hidden (`FLOW_THREAD_BINDING_FIXED`; the check body's `thread_settings` names them when the
flow is not saved yet). Pieces that share a setting name must agree on its type, choices and
limits (`FLOW_SETTING_CONFLICT`).

**`POST /plans/flow`** plans a stored flow: `{"flow_id": "<configuration id>", "inputs":
{"<flow input id>": "<data object id>"}}`. The response is a plan like any other, to
submit with `/workflows/submit`. It also carries `retired` and `replaced_by`, as
`/flows/{id}/availability` does: planning a retired flow is allowed, and says so. Neither
is written into `plan_json` or counted in the flow's row hash.

- Each flow input becomes a managed argument filled in from its data object: `source_uri`
  for the first input the steps read, `source_uri_2`, `source_uri_3` for the rest.
- `region` fills the input the flow marks as its region when no dataset is bound to it:
  `{"input": "<flow input id>", "source": {"kind": "geojson", "geometry": ...}}` or
  `{"kind": "bbox", "bbox": [minx, miny, maxx, maxy]}`, held to the limits a model's
  region input has. The piece receives it as GeoJSON text on that input, not as a
  location. 422 `FLOW_REGION_REFUSED` for any other input, or one with a dataset.
- A step's `settings` become the defaults of the plan's parameters. A value sent at
  submit still wins, unless the author fixed or hid the setting (the plan parameter carries
  `fixed` or `visibility: "hidden"`; see `FLOW_SETTING_REFUSED` below). Steps that declare the
  same setting name share it.
- The plan records the flow under `plan_json.flow`: the configuration, the bound inputs,
  the flow's outputs, its region and date bindings, and the steps to pause after.

| Code | Status | When |
|---|---|---|
| `FLOW_NOT_FOUND` | 422 | no such configuration, or it is a model and not a flow |
| `FLOW_INPUT_NOT_BOUND` | 422 | an input the flow reads has no data object |
| `DATA_OBJECT_NOT_FOUND` | 404 | a bound data object does not exist |
| `FLOW_DOES_NOT_CHECK_OUT` | 422 | the graph does not fit its pieces or the bound data; `problems` lists why |
| `FLOW_SETTING_CONFLICT` | 422 | two steps give different defaults for a setting they share |
| `FLOW_NOT_SUPPORTED` | 422 | the flow links a setting from a flow parameter, which is not built yet |
| `FLOW_DOES_NOT_BUILD` | 422 | the flow checks out but cannot be made into a pipeline, for example a linked setting the piece reads through no task input |
| `FLOW_COLLECTION_REFUSED` | 422 | a collection for an input the flow does not mark, that no step reads, that also has a data object, or that the thread's region fills; or too many resources. Names the `input` and the reason |
| `FLOW_COLLECTION_RESOURCE_REFUSED` | 422 | a resource link the gather task would not fetch. Names the resource `index` and the reason, never the link |
| `FLOW_COLLECTION_LIMIT_REFUSED` | 422 | the flow's `collection_limits` name an input that is not a collection input, are not whole numbers above 0, or ask for more than the server's cap. Names the `input` |
| `FLOW_RUN_TOO_LARGE` | 422 | the run would gather more files than `flow_run_max_files`, or declare more bytes (in `collection_limits`) than `flow_run_max_bytes`; an administrator has to raise the limit. Also at submit. Gives the `size` and the `limit` |
| `INVALID_ALLOCATION` | 422 | at submit: the `allocation` holds anything but letters, digits, `-` and `_` (it is sent to the scheduler as `-A <allocation>`) |
| `APP_STEP_TOKEN_MISSING` | 422 | at submit or resume: the flow has a Tapis app step and the run has no Tapis token for the keeper to keep |
| `FLOW_COLLECTION_DATASET_REQUIRED`, `FLOW_COLLECTION_DATASET_UNREADABLE`, `FLOW_COLLECTION_NOT_IN_DATASET`, `FLOW_COLLECTION_BINDING_UNAVAILABLE` | 422 | with `flow_collection_bind_to_dataset` on: the collection names no dataset, the runner cannot read it in the catalog, a file is not one of its resources (`indexes`), or the service has no catalog host to check against |
| `APP_STEP_RENEWAL_UNAVAILABLE` | 422 | the flow has a Tapis app step and the token keeper is not configured. At plan, at every submit (a dry run too) and at a resume |
| `APP_STEP_NOT_APPROVED` | 403 | a Tapis app step that is neither the runner's own piece nor an approved one, checked at the same four places. Its token is renewed for as long as its job runs, so only those may be given that |
| `STORED_SOURCE_REFUSED` | 403 | the caller may not run one of the pieces |

**An input that takes a collection.** A flow's `thread_bindings` may carry
`"collections": ["<flow input id>", ...]`, the inputs that each take a collection of
files. `POST /flows/check` reports `FLOW_THREAD_BINDING` for an entry that is not an input
of the flow, or is repeated. `collections` is not a role like `region`.

The flow's author may also set limits for such an input, in the same object:
`"collection_limits": {"<flow input id>": {"max_bytes": 15032385536, "resource_seconds": 7200}}`.
Either key is optional. They are read from the flow row only (a runner cannot send them), checked
when the flow is planned, and copied into `plan_json.flow.collections[]` and the gather spec.
A limit is refused (422 `FLOW_COLLECTION_LIMIT_REFUSED`) for an input that is not marked as a
collection, a value that is not a whole number above 0, or a value above the server's cap:
`flow_collection_max_bytes_cap` (default 20 GiB) and `flow_collection_resource_seconds_cap`
(default 2 h, and never more than half the gather task's own 6 h limit, so a retry still fits). Without a limit, `flow_collection_max_bytes` and `flow_collection_resource_seconds`
apply. `plan_json.flow.row_sha256` is a sha256 of what the flow's row held when the plan was made
(steps, outputs, parameters, thread bindings, settings) and of the pieces its steps resolved to
(`plan_json.flow.pieces`: catalog piece, spec id and version, and for an app its id, version and image
where the piece names them). It is also written to the `plan_generated` and
`workflow_submit_requested` events. **It is recorded for audit only: it is not compared with anything
and blocks nothing.** A piece that names no app version runs the app's `${LATEST}`, which only Tapis
can resolve, when the job is submitted.

For such an input `POST /plans/flow` takes the files in a new field instead of a data
object:

```json
{"flow_id": "...", "inputs": {},
 "collections": {"<flow input id>": {"label": "Documents",
   "resources": [{"name": "a.csv", "url": "https://host/a.csv"},
                 {"name": "b.txt", "url": "tapis://system/path/b.txt"}]}}}
```

- A collection is allowed only for an input the flow marks, that a step reads, and that
  is not also in `inputs` and is not the region input (422 `FLOW_COLLECTION_REFUSED`).
  A marked input may still be bound the ordinary way with one data object: there is then
  no gather task.
- `resources` holds 1 to `flow_collection_max_resources` entries (default 500; a
  `name` of at most 255 characters and a `url` of at most 2,000). A malformed body is a
  422. Each `url` is `https://host/path` (port 443 only) or `tapis://system/path`, with
  no user name or password, fragment, control character or `..` segment. `http://` is
  refused (422 `FLOW_COLLECTION_RESOURCE_REFUSED`). The address a name resolves to is
  checked when the task fetches it, not here.
- **A run's size.** All the collections of one run total at most `flow_run_max_files` files
  (default 500) and `flow_run_max_bytes` bytes (default 20 GiB), counted as the sum of the
  `max_bytes` that flow authors declared in `collection_limits`. An input with no declared limit
  adds no bytes: the gather's own running budget (`flow_collection_max_bytes`) holds it, as before,
  so a flow with many collection inputs is not refused for limits nobody set. One file given to an
  ordinary input counts as a file. Above either the plan, and again the submit, is refused with 422
  `FLOW_RUN_TOO_LARGE`, and an administrator has to raise the limit. The author limits are held to
  their caps again at submit. `0` removes a cap. Each plan's
  size is logged and recorded as `plan_json.flow.size`, and at submit as `gather_size` in the
  `workflow_submit_requested` event.
- **Binding to the thread's dataset** (setting `flow_collection_bind_to_dataset`, default off).
  `POST /plans/flow` then also takes `"collection_datasets": {"<flow input id>": "<catalog
  dataset id or name>"}`. The adapter reads that dataset (`package_show` on
  `flow_collection_catalog_host`, with the runner's own token, so a dataset the runner cannot
  read is refused here as it would be at the gather) and refuses a list with any file that is
  not one of its resources. The list may be a selection of them. The dataset and the size the
  catalog declares are recorded in the plan.
- For the fit check the files are taken as what the first piece input linked to the
  marked input asks for, as the region is.
- The plan gets one gather task per collection, `gather-1`, `gather-2`, ... in the order
  the steps first read the inputs, recorded under `plan_json.flow.collections`:
  `[{"input": <flow input id>, "label", "gather": "gather-1", "resources": [{"name", "url"}]}]`.
  A step that reads the input is wired `{"gather": "gather-1"}` instead of `{"arg": ...}`;
  no `source_uri...` argument is filled for it. The plan also declares the managed
  parameter `flow_staging_uri` (`managed_source: "run_folder"`, not required).

**The gather task.** A Tapis Workflows function task written by the adapter
(`app/gather_piece.py`, rules in `app/gather_fetch.py`), standard library only. Its inputs
are `TAPIS_TOKEN`, `TAPIS_BASE_URL` and `STAGING_URI` (from `flow_staging_uri`). It copies
every resource into `<flow_staging_uri>/inputs/<gather id>/` through the Tapis Files API,
sets its `result` output to `tapis://<system>/<that folder>` and prints, last,
`{"status":"ok","svo_flow_outputs":{"result":"tapis://..."}}`. The steps that read the
input take `SOURCE_<k>` from that `result` and wait for the task.

- **A `tapis://` resource is refused unless its system is listed** in the setting
  `flow_collection_tapis_systems` (comma-separated; empty by default, so none). The files
  of a collection come from a thread that others may be able to edit, and the gather task
  reads with the runner's token: a Tapis location would let them have the runner's own
  files copied into a run. An `https` link is fetched with no credential at all.
- **The Tapis address is the adapter's own.** A submission that sends `tapis_base_url`
  for a flow is refused (`FLOW_ARGUMENT_FIXED`); the adapter sets it from its setting, and
  the gather task refuses to start if it was handed any other host.
- One file may take at most `flow_collection_resource_seconds` (default 1800, or the input's
  own `resource_seconds`) to arrive. A body shorter than the length the server declared is
  tried again.
- The Tapis token is sent only to the Tapis address (to read a `tapis://` resource and to
  store the files), never to an `https` resource, on any host or redirect.
- An `https` host is resolved and refused unless every address is public unicast (not
  private, loopback, link-local, multicast, reserved, unspecified, or such an address
  inside an IPv6 form). The connection is made to an address that was checked, with the
  host name kept for certificate verification, SNI and the `Host` header. Redirects are
  followed by hand, at most 5, `https` only, each target checked again.
- A collection totals at most `flow_collection_max_bytes` (default 5 GiB), counted as
  bytes arrive, not from `Content-Length`; the input's own `max_bytes` replaces it. Every
  request has a timeout; a download is tried up to `flow_collection_resource_tries` times
  (default 5) on a 5xx, 408, 429 or network error, waiting `flow_collection_retry_backoff_seconds`
  (default 2), doubled each time and at most `flow_collection_retry_backoff_cap_seconds`
  (default 60). A broken transfer of an `https` file whose first answer had an `ETag` or
  `Last-Modified` carries on from the bytes that arrived (`Range` with `If-Range`, setting
  `flow_collection_resume_enabled`, default on). A weak ETag (`W/`) is never resumed on. A server
  that answers the whole file again, a part that starts in the wrong place, a part whose ETag or
  Last-Modified is not the first answer's, or whose `Content-Range` total is not the first size, has
  the file fetched again from the start. An upload is
  tried once more only when no answer came back.
- A file is named for the resource's `name` if that is a plain base name, else the last
  path segment of its link, else `resource-<index>`; characters outside `A-Za-z0-9._-`
  become `_`, at most 200 characters, and repeats get `-2`, `-3` before the extension.
- Failures print one JSON line with `code`, a `message`, the resource `index` and `host`
  (never the query, the token or a response body): `GATHER_RESOURCE_NEEDS_LOGIN` (401 or
  403), `GATHER_RESOURCE_FAILED` (with `http_status` where there is one),
  `GATHER_ADDRESS_REFUSED`, `GATHER_TOO_LARGE`, `GATHER_STAGING_FAILED`.
- **The catalog is the one `https` host that gets the runner's token.** With the setting
  `flow_collection_catalog_host` (a host name such as `ckan.tacc.utexas.edu`; empty by
  default, so off), a request to exactly that host carries `Authorization: Bearer <the
  runner's token>`, so a private catalog file the runner may read can be gathered. The
  host is compared lower-cased and whole (not a suffix, not a path, not a host with a user
  name or another port, not `host.evil.example`); the port is always 443. The host is in the
  task's spec and the task never reads it from an input. Redirects are followed by hand and
  the header is decided again on every hop: a hop to any other host carries none, and a
  later hop back to the catalog host carries it again. Address vetting applies to the
  catalog host as to any other. Nothing printed holds the token.
- **An ordinary input bound to an `https` file is gathered too.** At `POST /plans/flow`, an
  input that is not a collection, not the region, and whose bound data object's
  `resource_uri` is an `https` link the task would fetch gets a gather task of one resource
  (`plan_json.flow.collections[]` entry with `"single": true`, label the input id). Its steps
  read the gather output, and no `source_uri...` argument is made for it. For such a task the
  `result` is the staged **file** (`tapis://<system>/<folder>/<file>`), not the folder; a
  collection's `result` stays its folder. Gathers are numbered `gather-1`, `gather-2`, ... in
  the order the steps first read the inputs, collections and single files together. A
  `tapis://` data object is read in place, with no gather, as before. The catalog-host token
  rule above applies to the single file as to any resource.
- A link that needs another login (Earthdata, a PTDataX project) fails; a login for the
  gather task is the secret store's job.

**The run's staging folder.** At `POST /workflows/submit` for a plan with a collection,
the adapter chooses the run's id first, finds the caller's scratch root on
`tapis_exec_system`, and passes `flow_staging_uri` =
`tapis://<exec system>/<scratch root>/dynamo-runs/<run id>`. If the scratch root cannot be
found: 422 `FLOW_STAGING_UNRESOLVED` ("could not find your scratch folder on <system>: run
any job there once"), and no run is recorded. The refusal carries `reason`
(`no_job_history`, or `not_signed_in` when no token Tapis accepts was sent; a client should
treat any other value as unexplained), `system` and `system_label`; `INPUT_STAGING_UNRESOLVED` carries the same fields. A dry run does not look
for it and says it would (`flow_staging`); `GET /run-prerequisites` checks it now, and `POST /run-prerequisites/scratch-folder` can find it for a user with no job history ("Workspace setup" below). `flow_staging_uri` is never the caller's to send
(`FLOW_ARGUMENT_FIXED`). A required setting named exactly `output_uri` that has no flow
default is, in a plan with a collection, marked `required: false`,
`default_source: "run_folder"`, and defaults at submit to `<flow_staging_uri>/outputs`
when the caller sends none. Files in scratch are cleaned up by the system: publish a
result worth keeping.

**Following a run of a flow.** `POST /runs/{run_id}/poll` adds `flow` for a plan made
from a flow:

- `steps`: one entry per step with `step`, `name`, `task_id`, `depends_on`, `status`
  (`pending`, `running`, `completed`, `failed`, `cancelled`, `skipped`) and `message`.
  A gather task is listed first, before the flow's own steps, as `{"step": "gather-1",
  "name": "Gather <label>", "task_id": "gather-1", "depends_on": []}`; each step that
  reads the collection lists `"gather-1"` in `depends_on` ahead of its numbered ones.
- `outputs`: the flow's outputs as registered, each with `value` (what the step reported)
  and `location` (where the output is). Both are null until the step has finished, and
  for a published record. A piece written for a flow reports each output's location, and
  `location` is that. A piece written for a chain reports one JSON summary of everything
  it wrote; `location` is then the summary's `output_uri`, the folder it wrote to.

- `status`: the run's status in the adapter's words (`running`, `completed`, `failed`,
  `cancelled`). The top-level `status` of a poll is Tapis's own and is not mapped.

Tapis Workflows does not report a task's named outputs, so every flow step prints them as
its last line of output, `{"svo_flow_outputs": {...}}`, and the adapter reads that back.
A report line over 100,000 characters, or one that cannot be read as JSON, is skipped. A
reported value over 20,000 characters, or a location over 2,000, is not given.

**A piece that runs as a Tapis app.** A Tapis Workflows job task returns nothing a later
task can read. In a flow, an app piece therefore runs through a function that submits the
job, waits for it, and finds the piece's outputs in the job's archive on storage.

- An output contract names its file with `schema_requirement_json.archived_file`, a file
  name or a glob in the archive's top folder. It must match exactly one file. An output
  with no file name is the archive folder itself.
- An output contract may instead name a folder with `schema_requirement_json.archived_directory`:
  one plain folder name in the archive's top folder (`A-Za-z0-9._-`, no `/`, no glob). The
  output is `tapis://<system>/<archive>/<folder>`, and only that folder is handed on. A name that
  is not a folder in the archive fails the step with `APP_PIECE_OUTPUT_MISSING`. An output is a
  file or a folder, not both. The plan records the folders as `flow_outputs.directories`.
- A file input of the app is filled from a linked input: `{"name": ..., "from_input": k}`,
  or the piece's existing `{"from_arg": "source_uri"}`, which is the step's first linked
  input.
- A piece that declares the value `job_uuid` returns the job's id.
- The job is submitted once and never resubmitted. The step fails with `APP_PIECE_JOB_FAILED`,
  `APP_PIECE_OUTPUT_MISSING` or `APP_PIECE_OUTPUT_AMBIGUOUS`, each with the job id.
- **The token is renewed.** A job may queue for hours, so the step renews the runner's token
  the way the model stage does. It is given `TOKEN_URL`, `TOKEN_FETCH_TOKEN` and
  `TOKEN_FETCH_EXPIRES` as inputs of its own function task, never as the job's environment
  (an app piece may not bind them, `TAPIS_TOKEN`, `TAPIS_BASE_URL`, `ALLOCATION` and these three
  are never sent to the job, and neither is any env bound to a credential argument, whatever its name:
  `MY_TOKEN: tapis_token` is dropped; a chain's job env follows the same rule). On a 401 it fetches the run's live token from `POST /runs/{id}/token`
  and tries again once, the job submit included (a 401 means Tapis did not process the request); a
  second 401 ends the step with `APP_PIECE_AUTH_FAILED`, and so does a 403 at once. A token that is
  within 5 minutes of expiry is replaced before the job is submitted. A submit that fails any other way
  is never repeated.
- **There is no setting that turns this off, and it fails closed.** The planner refuses a flow with
  a Tapis app step when the token keeper is not configured (`APP_STEP_RENEWAL_UNAVAILABLE`, at plan
  and at submit), and the step refuses to start without the keeper's address
  (`APP_PIECE_TOKEN_RENEWAL_REQUIRED`). Submit refuses an app step that is not the runner's own piece
  or an approved one (`APP_STEP_NOT_APPROVED`). The keeper serves only a run that is `running`
  or `submitting`, inside its deadline and renewal cap (`SVO_ADAPTER_RUN_TOKEN_KEEPER_*`), and records
  `run.token.fetched` and `run.token.refused` events. A flow that pauses stores a token for its
  second segment as well when that has an app step.
- In a chain, an app piece is still a plain job task, as before.

**Accepting a flow's settings.** A piece runs with the submitter's token, and approval
covers a piece's code, not the arguments it is given. So what a flow's author chose is
used only when the submitter says so.

- A parameter whose default came from the flow carries `"default_source": "flow"`.
  `plan_json.flow.linked_settings` lists the settings the flow links from earlier steps.
- `POST /workflows/submit` refuses a flow plan with 422 `FLOW_SETTINGS_NOT_ACCEPTED`,
  listing those `defaults` and `links`, unless the body has `"accept_flow_settings": true`.
- A value the submitter sends replaces the flow's default and needs no acceptance. A dry
  run needs none.
- `POST /workflows/submit` refuses a flow plan with 422 `FLOW_ARGUMENT_FIXED` when `args`
  names something the plan fixed: a dataset or region bound when the flow was planned,
  `execution_id`, `source_uri`, `flow_staging_uri` or `tapis_token`. Plan again to change a dataset.
- `POST /workflows/submit` refuses a flow plan with 422 `FLOW_SETTING_REFUSED` when `args`
  holds a value for a setting the author fixed or hid (`fixed` and `hidden` list which). The
  form hides them, and this refusal means the API cannot be used around it. Names are compared
  trimmed, without case and through the adapter's aliases, so a variant spelling is refused too
  (the run reads arguments by exact name, so a variant would be an unknown parameter anyway).
  Settings the thread fills in are not refused; the check keeps those from being fixed or hidden.

**What a flow's author cannot do.**

- Set or link an argument the adapter manages or one that carries a credential, in any
  letter case.
- Link a setting the piece reads through no task input, or one whose task input is named
  `SOURCE_*` or `TAPIS_*`.
- Name a piece the caller cannot see: it is an empty step, and nothing about it is
  reported.

A flow's steps, links and settings are readable by everyone, signed in or not. Never put
a credential in a setting.

**What a piece receives and returns in a flow.**

- Each linked input `k` arrives as the task input `SOURCE_<k>`. The first one is also
  given under the names a chain uses: the input the piece bound to `source_uri`, and
  `SOURCE_RESULT` when it comes from an earlier step. A piece written for a chain runs in
  a flow unchanged.
- A step with no linked input is handed no dataset: the input it bound to `source_uri`
  is not set.
- A stored-code piece returns its first output as before. To return more, its entrypoint
  returns `{"svo_flow": {"outputs": {<position>: <value>}, "values": {<name>: <value>}}}`.
  A piece declares the values it returns in its runtime metadata as `value_outputs`.
  A value name is a plain identifier of at most 64 characters.

### A graph of flows

**`POST /plans/graph`** plans several flows as ONE plan, which runs as one Tapis Workflows
pipeline. Each node is a flow, planned exactly as `POST /plans/flow` plans it; a link makes
an input of one node read an output of another.

```json
{"thread_id": "optional, recorded only",
 "check_only": false,
 "nodes": [{"key": "a", "kind": "flow", "flow_id": "<configuration id>",
            "inputs": {}, "collections": {}, "collection_datasets": {},
            "region": null, "allow_unapproved_piece_ids": []}],
 "links": [{"from": {"node": "a", "output": 0}, "to": {"node": "b", "input": "<flow input id>"}}]}
```

- A node's `key` matches `^[a-z][a-z0-9]{0,15}$`. `kind` is `flow` or `model` (see "A model node");
  another kind is refused (`GRAPH_NODE_KIND_UNSUPPORTED`). A flow node's other fields are those of
  `POST /plans/flow`, and it names its `flow_id` (`GRAPH_NODE_FLOW_ID_REQUIRED`). At most 16
  nodes and 64 links.
- `from.output` is the index of an entry of the source flow's declared `outputs`. Only a data
  output links, not a value or a published record. `to.input` is a flow input id of the target
  flow. A linked input is not bound to a data object (binding one too is
  `GRAPH_INPUT_TWO_SOURCES`) and declares no argument.
- A link is checked with the comparison a flow's own link gets: the contract of the source
  piece's output against the contract of each piece input the flow input feeds. `to` names an
  input (`{"node", "input"}`) or, instead, a setting of the target flow (`{"node", "setting"}`; exactly
  one of the two): see "A link into a setting".
- Nodes are planned in an order they can run in. Steps are numbered across the graph (the first
  node's 1..n, the next node's n+1..); each step keeps its `node_key` and `node_step` (its
  number in its own flow), and its Tapis task is `n<key>__step-<n>-<type>`. A node's gather tasks
  are `n<key>__gather-<i>`.
- Every pipeline argument of a node is named `n<key>__<name>`, so two nodes never share one,
  except the arguments that belong to the whole run: the standard and publish arguments, the
  ones the adapter fills in, `flow_staging_uri` and the credentials (the response lists them as
  `graph.shared_arguments`, so a caller leaves a value for one of those names unprefixed). A flow
  author's default on one of them belongs to the node whose flow gave it; two nodes giving
  different defaults for the same name is refused (`GRAPH_SHARED_SETTING_CONFLICT`). A flow input's argument is
  `n<key>__source_uri_<i>` (from 1). A node's `output_uri` setting, when its flow gives none,
  defaults to `<run folder>/n<key>/outputs`, filled in at submit. A graph always has a run
  folder.

The response is `{"status": "ok", "plan_id", "plan_json", "graph"}`. `graph` is
`{"digest", "nodes", "links", "shared_arguments", "problems": []}` (`shared_arguments` is the sorted
list of run-wide argument names above; `plan_json.graph` carries it too): each node is `{"key",
"flow_id", "name"?, "row_sha256",
"step_range": [first, last], "settings": {"defaults": {<argument>: <value>}, "links": [...]},
"inputs", "pieces"}` (`name` is the flow's name or label when its configuration has one;
`settings` is what the flow's author chose, including its defaults for run-wide arguments, which
the submitter accepts by node), and each link `{"from": {"node", "output", "step", "output_position"}, "to": {"node",
"input"}}`. `plan_json` holds the same under `graph`, and a merged `flow` record
(`configuration_id: null`, `pause_after: []`, `outputs`, `collections`, `inputs`, `linked_settings`
and `pieces` each tagged with their `node`), so what reads `plan_json["flow"]` also reads a
graph. With `check_only`, nothing is stored and `plan_id` is null.

**Gaps.** A graph may be checked before every dataset is bound. With `check_only`, a flow input
that has no data object and no link does not stop the check. It is taken as what the flow's
author declared for it, the rest of the graph is still checked (its links, edits, settings and
build), and the answer lists it under `gaps`: `[{"node", "input"}]`. A graph whose only issues
are gaps answers `200` with `plan_id` null. When anything else is wrong, the answer is `422` as
below, and each gap is reported in it too, as `FLOW_INPUT_NOT_BOUND` with its `node` and
`detail.inputs`. Without `check_only` a gap is refused as before, so no stored plan has one.
`gaps` is always present, and empty when nothing is missing.

Everything wrong is reported together: `422 {"code": "GRAPH_DOES_NOT_CHECK_OUT", "problems":
[{"code", "message", "node"?, "link"?}]}`. The codes: `GRAPH_DUPLICATE_NODE_KEY`,
`GRAPH_NODE_KIND_UNSUPPORTED`, `FLOW_NOT_FOUND`, `GRAPH_NODE_PAUSES` (a flow that pauses, while
pausing is enabled), `GRAPH_TOO_LARGE` (more steps than `SVO_ADAPTER_GRAPH_MAX_STEPS`, default
48), `GRAPH_LINK_UNKNOWN` (a node, an output or an input that is not there),
`GRAPH_LINK_INCOMPATIBLE` (with the reason), `GRAPH_INPUT_TWO_SOURCES`, `GRAPH_HAS_LOOP`,
`GRAPH_SHARED_SETTING_CONFLICT` (`name`, `nodes`), `GRAPH_DOES_NOT_BUILD`, `GRAPH_LINK_SETTING_UNKNOWN` and
`GRAPH_LINK_SETTING_NOT_LINKABLE` (see "A link into a setting"), and the edit codes (see "Editing an
output"). A refusal made while planning one node (for example
`FLOW_INPUT_NOT_BOUND`) is reported with its own code, the `node`, and the rest of it under
`detail`.

**A link into a setting.** `"to": {"node": "b", "setting": "lexicon_uri"}` makes a setting of the target
flow read the location of the source's output (the way a flow's own `{"to": {"setting": ...}, "from":
{"step", "output"}}` link does) instead of a value. The setting must be one a piece of the target flow
declares in its `parameters_schema_json` (`GRAPH_LINK_SETTING_UNKNOWN`, `422` problem with `node` and `link`)
and be linkable (`GRAPH_LINK_SETTING_NOT_LINKABLE`). The rule is: plain text (`type: "string"`, no `enum` or
`oneOf`, in every piece that declares it, since a link hands it a location); not an argument the adapter fills
in, one shared by the whole run (`graph.shared_arguments`) or one whose name looks like a credential; not
fixed or hidden by the flow's author; not one the thread fills in (the dates); not already linked from a step
of the flow itself; and read by at least one step through its task environment (`env_from_args`) and by none
only as an app argument, a time limit or a file input, which a link cannot replace. The source must be a
declared data output, as for an input link. A setting has one source (`GRAPH_INPUT_TWO_SOURCES`). The link
is shown as `{"from": {...}, "to": {"node", "setting"}}`.

At compile, every step of the target node that takes the setting gets a setting wire from the source's
output (or from the model, or from an edit's gather), and waits for the source step. The setting's
argument (`n<key>__<setting>`) becomes managed (`managed_source: "graph_link"`, not required, with no
default), so a submit that sends it is `422 FLOW_ARGUMENT_FIXED`, and each wire is recorded in the
node's `settings.links` (`{"step", "setting", "from", "node"}`), so the submitter accepts it by node
(`GRAPH_SETTINGS_NOT_ACCEPTED`) like a flow's own linked settings. The digest covers where a link
ends. A node's identity holds, for such a link, an `upstream` entry with `setting` in place of `input`.
When the source is reused, the setting reads the reused argument `n<source>__reused_<i>`.

**A model node** (phase 2a) puts a plain model in the graph as the source of links:

```json
{"key": "m", "kind": "model", "configuration_id": "<model configuration id>"}
```

It takes `configuration_id` and none of the flow fields (`flow_id`, `inputs`, `collections`,
`collection_datasets`, `region`, `allow_unapproved_piece_ids`: `GRAPH_MODEL_NODE_FLOW_FIELDS`
names the ones sent). The model's job, its datasets and settings arrive at submit as `model_task`,
as for any composite run. Limits of 2a:

- **One model node per graph** (`GRAPH_TOO_MANY_MODELS`): the run's signals, stall sweep and cancel
  key on one model job.
- **A source only.** A link into a model node is `GRAPH_MODEL_LINK_TARGET`: a composite model cannot
  take another task's output location.
- **One output.** `from.output` is the index of an entry of the configuration's declared outputs,
  as listed by `plan_json.graph.nodes[].outputs`, read from the catalog configuration in `position`
  order (ties by id), as the Ensemble Manager reads them. An entry is `{"index", "id", "name", "label",
  "contract", "presentations"?}`: `id` is the output's dataset specification id, `name` its label (else its
  id: the string the Ensemble Manager sends back as `model_task.output_name`), `contract` is
  `{standard_variable_uri, format, unit}` from the first presentation, and `presentations` lists
  `{standard_variable_uri, unit}` for all of them when there are several (the output is still one entry). A
  configuration the catalog lacks, or that declares no output, is `GRAPH_MODEL_UNKNOWN`. A run files one model output, so every link from
  the model uses the same index (`GRAPH_MODEL_ONE_OUTPUT`). The link is checked like a flow's
  (`GRAPH_LINK_INCOMPATIBLE`; an index the model lacks is `GRAPH_LINK_UNKNOWN`).

The node's record in `plan_json.graph.nodes` is `{"key", "kind": "model", "configuration_id",
"task_id": "model", "output_index", "outputs"}` (no `step_range`; `output_index` is null when nothing
links from it), and a link from it is `{"from": {"node", "output", "task_id": "model"}, "to": {...}}`.
A model is no step: steps are numbered over the flow nodes only, and a step that reads the model
has the wire `{"model": "<key>"}`. In the pipeline the model node is the run's one model task
(task id `model`, the run's signals, keeper and cancel as for a composite run). A step that reads it
waits for it and takes its `result` (the filed output's `tapis://` URI); the steps after it take the
token it ends with. The model task follows the outcome protocol (below): it declares an `outcome`
output and on its own failure signals `finished`, then reports `outcome: error` and exits 0, so the
steps that read it skip themselves. Its last stdout line is the report
`{"status", "svo_flow_outputs": {"result": <uri>}}`.

**Submitting a graph plan** (`POST /workflows/submit`) takes three more fields:

- `graph_digest`: the digest the plan returned. A different one is `409 GRAPH_DIGEST_MISMATCH`
  (which does not say what the right one is).
  The digest is a SHA-256 over the canonical JSON of the nodes (flow id, the flow row's hash,
  the data object ids and resource URIs, the collection files, the region), the links and the
  settings defaults.
- `accepted_nodes`: the keys of the nodes whose flow author's defaults and linked settings the
  submitter accepts. A node with defaults the submitter does not replace by sending a value, or
  with linked settings, that is not listed is `409 GRAPH_SETTINGS_NOT_ACCEPTED`, with
  `nodes: {<key>: {"defaults", "links"}}`.
  A node whose pieces send data to an outside service must be listed too (below).
- `force_fresh`: keys of nodes to run even when an earlier run completed them with the same identity
  (see "Reusing completed nodes"). A key that is not a node of the graph is
  `422 GRAPH_FORCE_FRESH_UNKNOWN`.

A graph plan is run only by the person who planned it (`403 GRAPH_PLAN_NOT_YOURS` otherwise).
Submit also reads each node's flow again, and resolves its pieces again from the registry, and
refuses a node whose flow row or pieces (code, approval, pin, version) differ from the plan's
(`409 GRAPH_CHANGED_SINCE_PLAN`, `nodes: [...]`). A value sent as `""` or `null` counts as not
sent: the default still has to be accepted (this holds for a single flow's submit too). `accept_flow_settings` is refused for a graph
(`422 GRAPH_ACCEPTANCE_REQUIRED`). A graph with a model node needs its job as `model_task`
(`422 GRAPH_MODEL_TASK_MISSING`), with `model_task.node` the node's key; a `model_task` for another node,
or for a graph with no model node, is `422 GRAPH_MODEL_TASK_UNSUPPORTED`, and a `configuration_id` that is
not the node's is `422 GRAPH_MODEL_TASK_MISMATCH`. The rest is as for a composite run: the
Ensemble Manager's secret, `execution_id`, arming of signals with the descriptor's `max_minutes`, and the
token keeper. Submit also compares the model's declared outputs with those recorded at plan
(`409 GRAPH_CHANGED_SINCE_PLAN`). Arguments the model's chains own (`in<k>_*`, `input_staging_dir`,
and any `<name>__n<key>`) are the server's, and a flow node's `n<key>__<name>` arguments are not. The fixed, hidden and managed argument checks apply to the
prefixed names. `accepted_nodes` and `graph_digest` are recorded in the
`workflow_submit_requested` provenance event.

**The run.** `POST /runs/{run_id}/poll` returns `graph` beside `flow`: `{"digest", "nodes",
"links"}`, where each node is `{"key", "flow_id", "status", "steps", "outputs", "message"?}`. A model node is
`{"key", "kind": "model", "configuration_id", "status", "steps", "outputs", "job", "message"?}`: its one
step is the model task (`step: "model"`, which the steps that read it list in `depends_on`), `outputs`
holds the declared output the links read (the model's first output when nothing links from it), as
`{"node", "output", "id", "output_id", "label", "value", "location"}` with the location the task reported
under `result`, and `job` is `{"uuid", "verified", "health"}` from the run row (a model that signalled its
own failure shows `failed` before its task ends).
`status` is `pending`, `running`, `completed`, `failed`, `cancelled`, `skipped` (a node that never
ran because a task it waits for failed or was skipped) or `reused` (see below; such a node has
`reused_from: {"run_id", "node_key", "completed_at", "reason", "age_seconds"}` and no steps). `steps` are the node's own steps and gathers,
as in `flow`, plus `inferred: true` on a step taken as completed (below). `outputs` are the node's
declared outputs with `value` and `location`. A reported location is taken only when it is a
`tapis://<system>/...` URI (no `..`), on one of the systems in `SVO_ADAPTER_GRAPH_OUTPUT_TAPIS_SYSTEMS`
(comma list; empty, the default, means any system); otherwise `location` and `value` are null.
Confining a location to the node's own folder is not possible for an app piece, whose outputs live
in the Tapis job archive, so whatever reuses an output later verifies it with the runner's token.

**Node outcomes.** Tapis Workflows stops a whole pipeline at the first task that exits non-zero, so a
failed node could not leave its siblings running. Every task of a graph plan (each step, app step and
gather) therefore declares one more output, `outcome`, and exits 0 even when its piece fails. Its
values are `ok`, `error` and `skipped_upstream`. A task also takes an input `UPSTREAM_<n>` for each
task it waits for, the outcome of the n-th entry (from 0) of its `depends_on`; unless all are `ok`
it does no work, sets `outcome` to `skipped_upstream` and exits 0. A failure anywhere upstream skips
exactly the tasks downstream of it (through the node's own steps and through links), and nothing else.
Tapis Workflows refuses to start a task whose input reads an output that was never set ("No output
found for task ..."), and that refusal stops the pipeline. A task that fails or skips sets `outcome`
and not its data outputs, so when a task of a graph plan reports an outcome other than `ok`, every
output it declares and has not set is set to an empty value (one it sets afterwards, such as the token
a failed model hands on, keeps its value). A task reading an output of a failed or skipped task then
starts, receives no value for that input, and skips on its `UPSTREAM_<n>`. A task that reports `ok`
without setting a declared output is not filled in: its reader is refused and the pipeline stops, so
a missing value is never handed on as an empty one.
The last stdout line stays the report line and gains `status`:
`{"status": "ok"|"error"|"skipped_upstream", "svo_flow_outputs": {...}}`; an error also carries
`message` (the exception type and message, no traceback, the run's tokens masked) or `code`. A piece
with no entrypoint, and built-in code, run inside the same wrapper, and so does an entrypoint piece's
own source: an error at import time, an exception in the entrypoint, or `sys.exit` with a non-zero
code is reported as `error` with exit 0 (`sys.exit(0)` before the entrypoint is called is `ok` with
no outputs). What still exits non-zero, and so stops the pipeline: a bug in the wrapper's own
generated code, an error before the piece's source is run (the wrapper's imports, or the
`UPSTREAM_<n>` inputs), a process killed from outside (out of memory, a walltime limit), and an app
step outside its declared failure paths. Single flows and chains are unchanged: none of this applies to a plan without
nodes.

Tapis records a task's status unreliably, so a node's status is read from what its tasks reported
(the `svo_flow_outputs` line each step prints last) before the status Tapis recorded:

- a step that reported `error` is failed, with the report's message (a node's `message`), and one
  that reported `skipped_upstream` is skipped, whatever Tapis recorded; a node with a skipped step
  is `skipped` unless one of its steps failed;
- a step that reported `ok` (or reported without a status) is completed, unless Tapis recorded it failed or cancelled (a report never
  turns those into success; it does override active, pending and a task Tapis has no record of);
- a step that did not report, but that a completed step depends on, in its node or through a
  link in another node, is completed (`inferred`);
- once the run is over (its Tapis status is terminal), a step Tapis still has active that never
  reported is failed with the message `task status lost`; a run Tapis reports completed with such
  a node, or with a node that reported an error, is closed as `failed`, naming the nodes
  (`node a: ValueError: ...`).

`adapter.graph_run_node` has one row per node of a graph run: `run_id` (cascades from
`adapter.workflow_run`), `node_key`, `node_kind` (`flow`), `configuration_id` (the node's flow),
`status`, `identity_hash`, `reused_from_run_id`, `reused_from_node_key` (written at submit, see below),
`outputs_json` and `updated_at`; the key is `(run_id, node_key)`. Submit inserts the
rows with status `queued`. The poller reads the task detail of every active graph run on each
pass, and writes each node's status and outputs. When every node of a run has ended (completed,
failed, cancelled or skipped) but Tapis has not closed the run, the poller closes it after
`SVO_ADAPTER_GRAPH_FINISH_GRACE_SECONDS` (default 300) of seeing it so: `completed`, or `failed`
naming the nodes that failed. The wait is kept in memory, so a restart starts it again.

### Reusing completed nodes

After a graph run fails part way, running the same graph again does not repeat what already
worked (design: `docs/design/2026-12-03-thread-model-graphs.md`, sections 3, 4 and 7). Off with
`SVO_ADAPTER_GRAPH_REUSE_ENABLED=false`: then no identity is written and every node runs. A dry run
neither writes identities nor reuses.

**Identity.** At submit (not at plan: values are resolved then) the server computes each node's
identity, the SHA-256 of a canonical JSON (sorted keys, no whitespace) of: the node's flow row hash
and its pieces list; for each flow input bound to a data object, its resource URI and
a content fingerprint; for a collection input, the ordered resource names and URLs, each with a
fingerprint; the region text; the node's resolved settings (its `n<key>__` arguments after
defaults, and the run-wide framing arguments its steps read: `start_date`, `end_date`,
`aoi_geojson_uri`, `lat`, `lon`; never credentials, keeper or signal arguments, the run's folder or
the arguments the adapter fills in); and the identities of the nodes linked into it. The data
object id is not part of it (the Ensemble Manager registers a new data object for every plan); the
resource URI and its fingerprint identify an input. A step's stored source (its SHA-256) is part of
it, and a node with an app step that pins neither a version nor an approved digest is `incomplete`
and always runs. It is stored in `graph_run_node.identity_hash` and in the `workflow_submit_requested`
event (`node_identities`). A client cannot send one: the request has no such field (an extra field is
ignored).

**Fingerprints** (read with the runner's token, never a body; each is one replaceable function in
`graph_reuse.py`):

- an `https` resource on `SVO_ADAPTER_FLOW_COLLECTION_CATALOG_HOST`: the catalog's resource
  metadata (`id`, `last_modified`, `size`, `hash`) when it has a `last_modified` or a `hash`; else the
  strong ETag of a HEAD request. A weak ETag (`W/`), no ETag or a failed read: unknown;
- a `tapis://` file: path, size and last-modified time from Tapis Files. A folder or a failed read:
  unknown;
- anything else (an `https` resource on another host, a local path): unknown.

**A model node's identity** is made from the `model_task` the run is submitted with: the configuration
id, the job's `appId` and `appVersion` (and `approved_app_digest` when the descriptor has one), each
file input's `sourceUrl` with its fingerprint (not the system's `earthdata-netrc`), the `parameterSet`
without `schedulerOptions` and without environment variables whose names look like credentials, and
`output_name`, `output_file`, `output_format`. `max_minutes`, queue and allocation are left out. A model
with no pinned app version, a file input that has no fingerprint, `input_sources` (inputs the run
produces), a non-empty `required_secrets` or a secret the catalog declares for the configuration is
`incomplete`.

**Fail closed, and why.** A node with any unknown fingerprint, a secret binding, or a publishing step, or
linked from such a node, has identity `incomplete:<hash>` and always runs. So does a node named
in `force_fresh`, one with no declared outputs, and one that declares a published record. Each identity
comes with its **reasons** (`graph_reuse.node_identity_details`: `{key: (identity, reasons)}`), a subset of
`secret` (a step with a secret, or a model that binds one), `publishes`, `unpinned_app`,
`unfingerprinted_input` (an input, collection file or edited copy nobody can vouch for) and
`upstream_incomplete` (linked from an incomplete node). The stored identity string is unchanged:
`<hash>`, or `incomplete:<hash>` for any reason that is not waived.

**Reuse policy.** A node input may carry `reuse_policy`: `if_identical` or `always_rerun` (anything else is
the plan problem `GRAPH_REUSE_POLICY_INVALID`). The node's record in the plan carries it when set, and the
digest covers it (a plan with no policy hashes as before). Unset, the policy is the **default**:
`always_rerun` when `secret` is among the reasons (a flow step declares a secret, or a model node binds
one) and `if_identical` otherwise. The plan response shows each node's `reuse: {"policy", "default",
"reasons"}` in `graph.nodes[]`. At plan the reasons are the static ones (`secret`, `publishes`,
`unpinned_app`); the fingerprint reasons depend on the run's arguments and are known at submit.

At submit `always_rerun` runs the node as `force_fresh` does (its identity is still computed and written),
and so runs every node linked from it. An explicit `if_identical` on a node whose **only** reason is `secret`
waives it: the identity is complete, and its hash input holds `waived: ["secret"]` and the sorted
`secret_names` (names only, never a value), so a later run with the same inputs takes that run's result.
Nothing else is waived: a node that also publishes, has an unpinned app or an input without a fingerprint
(or is linked from such a node) stays `incomplete:` whatever its policy. Wording shown to the person:
"reused by your policy: this node calls an external service with your secret, so its result is not
guaranteed reproducible; the earlier result with the same inputs is taken as the accepted one."

First run after the switch: earlier runs wrote an `incomplete:` identity for the node, which never matches,
so the first run with `if_identical` runs the node and writes the complete identity; the next identical run
can reuse it. A node reused this way records `reason: "policy"`; any other reuse is `identical`.

**Decision.** A node is taken from an earlier run when that run is of this adapter, was planned by
the same person for the same `thread_id` (never another user's: cross-user reuse is off), has
ended, and has a `graph_run_node` row for the same node key with status `completed`, the same
(complete) identity, and `outputs_json` giving a `tapis://` location for every declared output. Each
location is checked with a Tapis Files read under the runner's token; any failure runs the node.
A node linked from a node that runs always runs. The newest match wins.

**E5, another person's runs.** There is no switch: the candidate query filters on the caller's runs of this
thread (`plan_json _contains {planned_by: <caller>, graph: {thread_id}}`), and the result is checked again
in Python (`planned_by` and `thread_id` of each row). Another user's completed node with an equal identity
is never a candidate, and a policy-waived identity matches across people no more than any other.

**What a reused node does.** It adds no task. Its outputs enter the pipeline as declared, managed
arguments `n<key>__reused_<i>` (`i` from 1: the position of the output among the node's declared
outputs, `managed_source: "reused_output"`, not required), whose default is the earlier location; each
consumer wire that read the dropped step reads that argument, and `depends_on` entries on dropped
steps are removed. A reused model node adds no model task: the descriptor is dropped (nothing is
armed, no model job is recorded), its one output enters as `n<key>__reused_0`, and a `{"model": key}`
wire reads it. A client value for one of these names is `422 FLOW_ARGUMENT_FIXED`. The node's row
is written with status `reused`, `reused_from_run_id`, `reused_from_node_key`, `identity_hash` and
the earlier `outputs_json`; a `graph.node.reused` provenance event records `{node, reason: "identity
match", reuse_reason: "identical" | "policy", identity_hash, reused_from_run_id, reused_from_node_key,
age_seconds}`. The poll view shows the node as `reused` with `reused_from` (`run_id`, `node_key`,
`completed_at`, and `reason` and `age_seconds` read from that event) and its outputs. If every node would be reused, submit is
`409 GRAPH_NOTHING_TO_RUN` (with `reused_from: {node: run_id}`): look at that run, or name a node in
`force_fresh`.

### What a node sends out (E6)

The plan response's `graph.sends_data` is a flat list `[{"node", "service", "what", "step"}]` from the
`sends_data_to` each piece declares (`step` is the step's number in the graph). Each node of
`graph.nodes[]` also carries `unaccepted: {"sends_data": [{"service", "what", "step"}]}` (empty when it sends
nothing), and `reuse` (above); both exist in the plan response only, not in the stored plan. A node with
`sends_data` must be in `accepted_nodes` at submit, or the submit is `409 GRAPH_SETTINGS_NOT_ACCEPTED` with
`nodes: {<key>: {"defaults": {}, "links": [], "sends_data": [...]}}`. A node taken from an earlier run in
this same run needs no acceptance, since it sends nothing now: the check runs after the reuse decision, so
a refusal for it is a second round after any refusal of defaults, links or edits. A dry run accepts nothing.

### Editing an output

Design: `docs/design/2026-12-03-thread-model-graphs.md`, section 5. An edit is a file in the data catalog
(an upload) that stands in for one output of one node: every link from that output reads the file, and
the node that made the output still runs, or is reused, as it did. It is how a person reviews a result
inside a graph: edit it, then run again, and only what reads the edit is run again.

`POST /plans/graph` takes `edits` beside `nodes` and `links` (at most `SVO_ADAPTER_GRAPH_MAX_EDITS`,
default 8, one per node and output):

```json
{"edits": [{"node": "a", "output": 0, "output_id": "draft",
            "url": "https://<catalog>/dataset/<dataset>/resource/<resource>/download/<file>",
            "dataset_id": "<dataset>", "resource_id": "<resource>", "from_run_id": "<graph run id>",
            "recorded_by": "<who>", "recorded_at": "<when>"}]}
```

`output` is the index of the node's declared output (as in a link's `from.output`) and `output_id` the id
the flow declares for it now (the entry's `output_id`, `id` or `name`, else `<step>:<output>`; a model
node's output id). `from_run_id`, `recorded_by` and `recorded_at` are advisory: `recorded_by` and
`recorded_at` are what the Ensemble Manager stamped and are shown and asked about, never used to decide
who may do anything; `from_run_id` only looks up `original` (below). Other fields are ignored.

Plan problems (all reported together, each with `node` and `edit`, the index in `edits`):

| Code | When |
|---|---|
| `GRAPH_EDIT_UNKNOWN_OUTPUT` | the node is not in the graph, or declares no data output with that index (a value or a published record is not a file) |
| `GRAPH_EDIT_UNREAD` | no link reads that output: "no node reads this output; to review an output inside a flow, split the flow at that step". A model node's output may be edited only if it is the linked one |
| `GRAPH_EDIT_DUPLICATE` | a second edit of the same node and output |
| `GRAPH_TOO_MANY_EDITS` | more than `graph_max_edits` |
| `GRAPH_EDIT_OUTPUT_MOVED` | `output_id` is not what the flow declares at that index now |
| `GRAPH_EDIT_REFUSED` | the address fails the catalog rules of a resume's replacement, with the same messages: an https address on the catalog host, `/dataset/<dataset>/resource/<resource>/download/<file>`, no query or fragment, `resource_id` given and the one in the address, and now `dataset_id`, when given, the dataset in the address (compared when both are ids or both are names). The same tightening applies to `POST /runs/{id}/resume` |
| `GRAPH_EDIT_UNSUPPORTED` | the output declares no `editable.check` and its contract format does not normalise to `json`, `csv` or `text` |
| `GRAPH_EDIT_UNREADABLE` | the catalog answers 401, 403 or 404 to the planner's token: one message for all, which does not say whether the file exists |

The file is fingerprinted at plan with the planner's token, in the thread pool, all together within
`SVO_ADAPTER_GRAPH_EDIT_FINGERPRINT_TIMEOUT_SECONDS` (default 20; a late or failed read is unknown, not a
refusal). Only a sha256 content `hash` the catalog records for the resource is a fingerprint, because
that is what the edit task can hold the fetched file to; any other hash, an ETag or a modification time
is not: `fingerprint_known` says which. A file with none is allowed, but its readers' identities are
`incomplete` (they always run).

`graph.edits` (and `plan_json.graph.edits`) carries, per edit: `{node, output, output_id, url, dataset_id,
resource_id, recorded_by?, recorded_at?, check, fingerprint_known, fingerprint, expected_sha256?, step,
output_position, original?, stale?}`. `check` is the edit's own check or `json` for a json output ("" for
csv or text). `step` and `output_position` say which output of the compiled plan it replaces (`step` is
null for a model node). `original` is `{run_id, location}`, set only when `from_run_id` is a graph run
of this thread, planned by the caller, whose row for that node holds a location for that output (the
server's record; nothing the client sends as `original` is read), and `stale: true` when the node's
identity now differs from the identity on that row (the edit was made against an older result).
`graph.unaccepted` is `{"edits": [{node, output, recorded_by}]}`: an edit whose `recorded_by` is not the
planner (or is missing) is fetched with the planner's token, so the submitter accepts it by node, naming
the **source** node in `accepted_nodes` (`409 GRAPH_SETTINGS_NOT_ACCEPTED`, the node's entry gaining
`edits`).

**Compile.** Each edit adds one collection to `plan_json.flow.collections`: `{"input": "edit", "gather":
"n<key>__edit-<output>", "node": <source key>, "single": true, "max_bytes": SVO_ADAPTER_FLOW_EDIT_MAX_BYTES,
"check", "url_arg": "n<key>__edit_<output>_url", "expected_sha256"?}`, built into a gather task like a
resume's edit task, with the node outcome protocol on. Every link from that output, to an input or to a
setting, reads `{"gather": <id>, "gather_output": "result"}`, so its reader waits for the gather and no
longer for the source step. The source node's steps are unchanged, and a source whose only readers read
the edit is still reusable.

**The address is a managed argument.** `n<key>__edit_<output>_url` is declared in `plan_json.parameters`
(`managed: true`, `managed_source: "edit"`, not required, **no default**): the file's address is never in
the registered pipeline. A submit that sends it is `422 FLOW_ARGUMENT_FIXED`; before the run's arguments are
validated the server also drops any value under a name of that form, re-checks the stored address with the
rules above (`422 GRAPH_EDIT_REFUSED` if it fails), and sets it last from the plan. The address is among the
run's arguments, which the run's owner can see.

**The edit task** fetches the file with the runner's token (to the catalog host only, as every gather does),
checks it (`check`), stores it in the run folder and reports `{"result": <location>, "sha256", "bytes"}` on its
report line. When the plan recorded a content hash that is a sha256, a fetched file with another is refused.
A failure is an `error` outcome (exit 0, its readers are skipped) whose message is `the edited copy was
refused: <reason>` and holds no address, file name, dataset, host or token.

**At submit** every edit is fingerprinted again with the submitter's token: a different fingerprint, or a
resource that can no longer be read, is `409 GRAPH_EDIT_CHANGED` (`{"edits": [{node, output}]}`; plan the
graph again). The digest covers each edit's node, output, output id, address, resource id and fingerprint
(not who recorded it), so a changed edit also needs a new plan.

**Identity.** In a reader's identity, the `upstream` entry for a link from an edited output is
`edit:<fingerprint>` in place of the source node's identity; no fingerprint makes the reader
`incomplete`. The source's identity is unchanged, so a run after an edit takes the source and every
sibling from the earlier run and runs only the readers; changing the file changes only their identities,
and taking the edit away makes a reader's earlier unedited result a match again. "All sources reused" no
longer applies to an edited link. When every reader of an edit is itself reused, the edit's gather task and
address argument are left out of the run's pipeline.

**The run view.** A node's `steps` gain, under the **source** node, `{"step": "edit:<output index>",
"name", "task_id": "n<key>__edit-<i>", "depends_on": [], "status", "message"}` (not counted in the source
node's own status; the steps that read the edit list `edit:<i>` in `depends_on`; shown for a reused source
too, unless every reader was reused). The edited output gains `edited: {recorded_by, recorded_at,
dataset_id, resource_id, url, sha256?, original_location}`: `sha256` is the hash the edit task reported once
it ran, and `original_location` where this run's own copy of the output is (taken from the run, written to
the node's row with the other outputs; the earlier run's rows are never touched). A failed edit step fails
the run, with `node <key>: edit of output <i>: <message>`, since its readers were skipped.

### A flow that pauses for an edit

Design: `docs/design/2026-11-20-flow-pause-for-edit.md`. Off unless
`SVO_ADAPTER_FLOW_PAUSE_ENABLED` is set. With it off, a flow runs whole as it always
did, a `through_step` is refused (422 `FLOW_PAUSE_DISABLED`), and `resume` answers the
same.

**Marking the pause.** A flow step with `pause_after` stops the run after that step. One
output of that step, a file output, carries `editable` in the flow's `outputs`:
`{"step": 2, "output": 1, "editable": {"file": "lexicon_draft.json", "check": "lexicon",
"key": "lexicon_uri"}}`. `file` is the plain name of the file to edit. `check` (`json` or
`lexicon`) is the test the edited file must pass before the run continues. `key` is the
name under which the step's reported summary holds the file's address. `POST
/flows/check` and `POST /plans/flow` refuse (`FLOW_PAUSE`) a flow that pauses more than
once, pauses with no editable output, marks an output of another step editable, or has no
step after the pause that reads the editable output. A flow whose plan pauses needs a
staging folder, so it is planned with the managed `flow_staging_uri` argument whether or
not it gathers anything; a plan made before that must be made again
(`FLOW_PLAN_PREDATES_PAUSE`).

**Segments.** The run is two Tapis pipelines. `POST /workflows/submit` with pausing on
builds segment 1 from the paused step and every step it follows (`through_step` may be
sent, and may only be the pause step; `FLOW_THROUGH_STEP_INVALID` otherwise; sending
nothing runs to the pause anyway, so no caller can skip it). The pipeline id is
`<plan id>-seg1`. Its run row has `paused_after_step`, and `segment_json.args` holds the
arguments segment 2 will start with, less every token and credential. When it ends it is
`completed` in the adapter's words; it is paused while nothing has resumed it (or what
resumed it failed). No Tapis run is open during the pause.

**Poll.** `flow.status` is `awaiting_edit`; `flow.steps` after the pause are `waiting`;
`flow.paused_after_step`, `flow.paused_at` and, after a failed continuation,
`flow.resume_error` say where and why. The editable output carries `key`
(`<step>:<output>`) and `file_location` (where to download the file). `completed_at` is
set when the run first ends and kept: a poll never moves it.

**Resume.** `POST /runs/{run_id}/resume` with
`{"replacements": {"<key>": {"url", "dataset_id"?, "resource_id"?}}}` and nothing else.
The file is the user's own upload to the data catalog (a private dataset in an
organisation they chose). Refusals: 401 no token; 403 `RUN_RESUME_FORBIDDEN` (the
submitter only, not a cancel admin); 409 `RUN_NOT_AWAITING_EDIT`; 422
`FLOW_REPLACEMENT_NOT_EDITABLE` (the one key of the paused step, one entry);
422 `FLOW_REPLACEMENT_REFUSED` (not exactly `https://<catalog host>/dataset/<d>/resource/<resource_id>/download/<file>`;
`resource_id` is required and must match, and so must `dataset_id` when given (when both it and the
address's dataset are ids, or both names); no query, fragment, or encoded `/`, `\`, `.`); the
address reaches the gather task as the run argument `resume_edit_url`, never in the pipeline;
409 `FLOW_RESUME_VALUE_REFUSED` (a value segment 1 printed is not an allowed location or looks
like a credential); 409 `FLOW_RESUME_ARGUMENT_CLASH`; a flow that pauses may not have a setting
named `resume_*` (`FLOW_PARAMETER_RESERVED` at plan time); 409 `FLOW_RESUME_VALUE_MISSING` (the first
segment reported nothing the rest needs); 409 `RUN_STATUS_CHANGED` (lost the claim: of two
resumes one wins, by a compare-and-set on `resumed_run_id`). Then segment 2 is built from
the other steps, as its own run (`parent_run_id`) and pipeline (`<plan id>-seg2`,
registered afresh every time) under a token minted for the resumer. Every check of a
submit runs again on its steps: the stored-source check, the secret trust rule, the
secret conflict rule, `FLOW_PLAN_NOT_YOURS`, `FLOW_SECRET_MISSING` and
`FLOW_SECRET_CHANGED`; each segment binds the secrets of its own steps when it is
submitted, with a credential made for its own run and step. Links from segment 2 into
segment 1 become pipeline arguments (`resume_*`) filled from what segment 1 printed; the
link to the edited output becomes a link to a gather task, `gather-edit`, that fetches
the file as the runner (the catalog host is the one host that receives the token),
refuses it above `SVO_ADAPTER_FLOW_EDIT_MAX_BYTES`, and refuses with
`GATHER_FILE_INVALID` a file the library's loader would refuse (a `lexicon` check follows
`semantic_sensemaking.lexicon.io`). It stores the file in the run's own folder, and when
the step reported a summary naming the file under `key`, hands on the summary with `key`
pointing at the edit. The original is never overwritten.

A resume that fails before its segment is handed to Tapis gives its claim back (and a claim
naming a run that was never recorded counts as still paused). A poll of a run that was
resumed answers `flow.status` `resumed` with `flow.resumed_run_id`, so a client that missed
the resume can follow the new run. The 14 days count from the later of the pause and the last
failed continuation; the sweep's `run.cancelled` event and the run's `cancelled` status are
how the Ensemble Manager learns (its next poll of the run closes the thread's execution).

**A failed continuation** (a refused edit, most often) leaves segment 1 paused again with
the reason, and `resume` may be sent again; the failed segment 2 stays on record.

**Provenance.** `run.paused` and `run.resumed` on segment 1; on segment 2 `run.input.replaced`
with the output key, the original file's location, the catalog dataset and resource, who
replaced it and when, and the SHA-256 and size of the file the gather step fetched (recorded
at the first poll after it ran). The same record is `flow.replacement` on a poll of
segment 2. A run left paused for `SVO_ADAPTER_FLOW_PAUSE_MAX_DAYS` (14) is cancelled by the
poller's sweep (`run.cancelled`, reason `paused_too_long`).

### Pieces that carry stored Python source

A piece may carry its own Python source instead of running one of the adapter's
built-in transforms. Such code runs with the submitting user's Tapis token, so it is
controlled separately. `SVO_ADAPTER_STORED_SOURCE_ENABLED` is off by default; while it
is off these pieces are left out of planning and a plan that carries stored source is
refused at submit. Built-in pieces are unaffected.

With it on, a caller may run a stored-source piece when:

| Case | Chosen by the planner automatically? |
|---|---|
| The caller owns the piece | Yes |
| The piece is shared or public and an admin approved it as it is now: its source, the function called, the run arguments it is handed and the arguments it declares (`PUT /transform-specs/{id}/approval` by a catalog administrator, or `PUT /admin/transform-spec-approval` by the operator) | Yes |
| The piece is shared or public and unapproved, and the caller named it (`allow_unapproved_piece_ids` on `POST /plans`, `allow_unapproved` on `POST /transform-specs/{id}/test`) | No |
| Anything else, including another user's private piece | Not runnable |

Each plan step that carries stored source records the piece id, owner and the SHA-256
of the source under `stored_source`. `POST /workflows/submit` checks every such step
again, against the submitter and against the piece as it is now, and answers 403
`STORED_SOURCE_REFUSED` with a `problems` list (`STORED_SOURCE_DISABLED`,
`STORED_SOURCE_PIECE_NOT_VISIBLE`, `STORED_SOURCE_CHANGED`,
`STORED_SOURCE_NOT_PERMITTED`). An opt-in belongs to the user who gave it and does not
carry over to another submitter. Each real run writes a `stored_source_run` provenance
event against the run, naming the submitter and each piece's owner and source hash. Stored code may bind only `tapis_token`, `source_uri` and the run arguments the
piece declares.

**How stored code is called.** Tapis Workflows runs a function task's code as a script
and ignores a task-level `entrypoint`, so the adapter makes the call itself. Source can
take two forms:

- *A function.* If the piece names an entrypoint (`runtime_json.entrypoint`, or
  `source.entrypoint`) and the source defines a top-level function of that name, the
  adapter appends a call to it. The function receives one dict of its task inputs, keyed
  by input name, or nothing if it takes no parameters. Its return value becomes the
  task's `result` output: a string as is, anything else as JSON. Returning `None` sets no
  output. `async` functions are rejected.
- *A script.* Otherwise the source is run unchanged and must call
  `ctx.set_output("result", ...)` itself (`from owe_python_sdk.runtime import
  execution_context as ctx`).

Inputs are the pipeline arguments the piece maps in `env_from_args`, plus
`SOURCE_RESULT`, the previous function step's `result`, when there is one. A main step
that runs stored source is limited to `SVO_ADAPTER_STORED_SOURCE_MAX_EXEC_SECONDS`
(default 600) with no retries. The plan step records the hash of the author's source,
not of the code with the call appended.

Ensemble Manager-owned model-output handoffs additionally require the server-only
`X-Ensemble-Manager-Secret` header. Configure the same value as
`SVO_ADAPTER_INTERNAL_SERVICE_SECRET` on the adapter, on the Model Catalog API and
on Ensemble Manager (there also as `svo_adapter_internal_secret`). Do not expose this
value to the browser. It is a credential of its own: neither side falls back to the
Hasura admin secret, and an adapter with no value set answers 503 on every route that
needs it (`POST /plans/deferred/{id}/bind`, `POST /runs/{id}/register-output`,
owned `POST /data-objects`, bound and composite `POST /workflows/submit`).

Other settings for the adapter as an internal engine behind the Ensemble Manager and
the catalog API:

- `SVO_ADAPTER_CORS_ORIGINS` lists the browser origins that may call the adapter
  directly, comma-separated. Default: none.
- `SVO_ADAPTER_REQUIRE_FRONT_DOOR` (default off). When on, every route refuses a call
  that lacks the secret above (403 `FRONT_DOOR_REQUIRED`) or that comes from a browser
  origin, and answers 503 if no secret is configured. The secret only proves the call
  came through the front door: each route still verifies the user's own token with
  Tapis. Still reachable without the secret: the three Tapis-task callbacks
  (`POST /runs/{id}/signal`, `GET /runs/{id}/credentials`, `POST /runs/{id}/token`,
  each with its own per-run credential), the operator routes (their own secrets),
  the public reference reads (`/health`, `/objectives`, `/objectives/{id}`,
  `/runtime-defaults`, `/spatial/layers`, `/etl/common-variables`, `/dfc-targets`,
  `/forecast/ntgam/options`), and `GET /`, `/docs` and `/openapi.json`. The old bundled
  browser console is removed; the DYNAMO web app replaces it.
  A user's call forwarded by the Ensemble Manager (`/v1/adapter/...`, `/v1/etl-pieces/...`)
  carries the secret as `X-Front-Door-Secret`, which opens the door and nothing more: the
  route still verifies the user's token, and only `X-Ensemble-Manager-Secret` grants the
  Ensemble Manager's own powers (reading every run, owned model outputs, bound plans).
- `POST /data-objects` needs a signed-in user and records them as the owner
  (`owner_username`). A data object is usable by a user, by id and in the planner's
  lists, when it is shared or they own it: `GET /data-objects`, `GET /data-objects/{id}`,
  `/plans`, `/readiness/check`, `/reachable/{id}`, `/plans/dfc-fanout`, flow inputs and
  the discovery paths all apply that one rule. `shared` is set only by the CKAN sync, on
  rows from public datasets (it reads with `include_private: false`); it cannot be sent
  in a request body, and no registration may overwrite a shared row. An unshared row
  with no owner (made before owners were recorded) is usable by no user. The deferred-
  plan bind, which has proved the shared secret, may use any row. `owner_execution_id`
  alone grants a user nothing. The first sync after the migration marks the existing
  catalog rows shared.
- `POST /forecast/run` needs a signed-in user. `GET /transform-specs` shows an
  anonymous caller only public pieces, and a signed-in caller public and shared
  pieces plus their own.

Operator routes require the `X-Admin-Secret` header, matching
`SVO_ADAPTER_ADMIN_ROUTE_SECRET`. These are every `/admin/*` route except
`/admin/secrets` (which has its own `X-Secrets-Admin-Secret`), and
`POST /transform-specs`. They act on the registry shared by all users, with the
adapter's own Hasura credential, so a Tapis token does not open them. Without the
header they answer 403 `ADMIN_AUTH_REQUIRED`; when no secret is configured they answer
503 `ADMIN_ROUTES_NOT_CONFIGURED`. Demo mode (`SVO_ADAPTER_DEMO_MODE=1`) does not
enforce this. Do not expose the value to the browser.

## Core API — reusable across SVO Adapter deployments

Swagger UI splits the Core API into five task-oriented groups: Registry, Planning,
Workflows, Runs, and Catalog/objectives.

The OpenAPI document also groups integration and use-case routes under
`Integrations`, `DFC/GAM`, and `NTGAM forecast`. These tags match the route
organization shown in `/docs`; the fixture-backed DFC/objective routes are
read-only lookups except for plan-evaluation/fan-out operations, which persist
plans through the existing adapter workflow tables.

### Service and registry

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Service health. |
| POST | `/data-objects` | Register a data object and its variable contracts. |
| GET | `/data-objects` | List registered data objects. |
| GET | `/transform-specs` | List registered transform specs and contracts. |
| POST | `/transform-specs` | Register one transform spec and its contracts. Operator route (`X-Admin-Secret`). |
| POST | `/pieces/from-repository` | Register a piece whose code is one `.py` file of a PUBLIC GitHub repository at a pinned commit (`{label, repository, commit, path, entrypoint, inputs, outputs, arguments, secrets, sends_data_to, visibility, dry_run}`). `commit` is the full 40-character SHA; a branch, tag or short SHA is refused. The adapter fetches the file from `raw.githubusercontent.com` over https (public addresses only, no redirect followed, 64 kB limit) and stores it as fetched with its SHA-256. The commit must also be in the history of the repository's default branch (checked with GitHub's REST API, no token, by comparing `default_branch...commit`; a fork-only commit is refused with `PIECE_COMMIT_NOT_ON_BRANCH`, a GitHub rate limit gives `PIECE_PROVENANCE_RATE_LIMITED`), and the branch is recorded as `origin.verified_on_branch`. The piece id is always chosen by the adapter. At most 30 calls per user per hour (previews included, 429 `PIECE_RATE_LIMITED`) and 200 pieces per owner. `dry_run` (default true) returns what would be stored and writes nothing; a live call writes the catalog row with the caller's token (the caller owns it, `private` unless `visibility` says otherwise) and puts it in the registry so it can be approved at once. Bearer token required. |
| GET | `/pieces/approvals` | Pieces with stored source the caller may see, each with its hash, whether it is approved as it is now (`lapsed` when an approval no longer matches), and who approved it and when. `is_admin` says whether the caller may approve. Bearer token required. |
| GET | `/transform-specs/{id}/approval` | What an approver is shown for one piece: source and its SHA-256, function called, `env_from_args`, declared arguments, `secrets`, `sends_data_to`, origin (repository, commit, path), contracts, and the approval history. Bearer token required. |
| PUT | `/transform-specs/{id}/approval` | Approve or withdraw (`{approved, reviewed_sha256}`) as a member of `modelcatalog_admin`, checked by reading that table with the caller's own token (403 `ADMIN_REQUIRED`; 503 `ADMIN_CHECK_UNAVAILABLE` if it cannot be read). Approving needs the `approval_sha256` the page showed (409 `APPROVAL_STALE` if the piece changed). Writes the same record as the operator route plus `approved_by` and `approved_at`. |
| PUT | `/transform-specs/{id}/app-approval` | Approve, or withdraw approval of, a piece that runs a Tapis app, so that a user who does not own it can run it in a flow (`{approved, tapis_app_id, app_version, reason?}`), as a signed-in member of `modelcatalog_admin` (a Tapis token; the check is made with the caller's own token). Approving must name the app id and version the piece names now (409 `APP_APPROVAL_MISMATCH`), the piece must pin an `app_version` (400 `APP_VERSION_REQUIRED`) and run an app (400 `NO_TAPIS_APP`). The Tapis app must exist at that id and version (422 `APP_NOT_FOUND`). The approval records the app's owner and `containerImage` as Tapis shows them, the registry digest the image tag resolves to (anonymous ghcr.io token, then `HEAD /v2/<repo>/manifests/<tag>`; 503 `IMAGE_DIGEST_UNAVAILABLE` when that cannot be read, and then nothing is approved; any other registry is 422 `UNSUPPORTED_REGISTRY`), a SHA-256 over the piece's job-shaping fields (app id and version, `env_from_args`, `file_inputs`, `stage`, app arguments, secrets, `sends_data_to`, `container_image`, input and output contracts, declared arguments), who approved, when and why. A piece that is in the catalog but not yet in the adapter's registry is read from the catalog with the approver's token and copied into the registry first (that one piece; 404 `PIECE_NOT_FOUND` when the catalog has no such piece either). The approval and its `transform_spec_app_approval_set` event are one Hasura request. A step is then trusted only while the registry row still has that app, version and hash, and the plan step's own `app_version` is the approved one. Before a job is submitted the Tapis app's owner and `containerImage` are read again with the runner's token: at plan, submit and resume (409 `APP_CHANGED_SINCE_APPROVAL`), with the image digest checked at submit and resume, and by the generated task itself right before it posts the job. Withdrawing (`approved: false`) clears the approval; **it does not stop runs already started**, which keep the trust they were submitted with. Without an approval a catalog-registered app piece runs only for its owner (`APP_STEP_NOT_APPROVED`, 403). The approval also lets the step count as trusted where a run binds secrets. A piece may map settings to the app's own arguments (`parameters_schema_json.tapis.app_args`, app argument name to setting name) and one setting to the job's `maxMinutes` (`max_minutes_arg`, held to `SVO_ADAPTER_APP_PIECE_MAX_MINUTES_CAP`, default 2880). |
| POST | `/transform-specs/{id}/test` | Generate a one-piece Tapis workflow for dry-run inspection, or submit it when `dry_run` is false. Requires a valid Tapis bearer token (401 `TAPIS_AUTH_REQUIRED`), except in demo mode. |
| GET | `/standard-variables` | List standard variables known by the registry. |
| GET | `/reachable/{data_object_id}` | List SVO variables reachable from a registered source. |

#### Contract formats

A contract's `format` is stored as a canonical name, whichever way the author spelled it: `POST /transform-specs`, the catalog sync and `POST /pieces/from-repository` all normalize it (`folder` and `dir` become `directory`; `tif`, `tiff`, `cog` and `image/tiff` become `geotiff`; MIME types and CKAN spellings map the same way). The vocabulary is `csv`, `directory`, `geojson`, `geotiff`, `json`, `netcdf`, `png`. An unknown format is not refused: it is stored lower-cased, and `POST /transform-specs` and `POST /pieces/from-repository` return a `warnings` entry naming it and the known formats. A piece whose input says an unknown word links only to an output that says exactly that word. A refusal for a format mismatch names both declared words, for example `format conversion required (source 'folder', target 'xyz')`.

### Readiness, planning, and discovery

| Method | Path | Purpose |
|---|---|---|
| POST | `/readiness/check` | Check a source data object against a model-input requirement. |
| POST | `/plans` | Find and persist an ETL plan that closes compatibility gaps. With `piece_ids`, plan exactly the named chain instead of searching (see "Naming the pieces of a plan"). |
| POST | `/plans/graph` | Plan a graph of flows, linked output to input, as one plan and one pipeline (see "A graph of flows"). |
| POST | `/plans/deferred` | Create a server-owned adapter plan whose source contract will be supplied by a later model output. |
| POST | `/plans/deferred/{plan_id}/bind` | Bind one Ensemble Manager-owned model-output data object to a deferred plan and return an opaque bound plan token. |
| GET | `/plans/{plan_id}` | Retrieve a stored plan. |
| POST | `/plans/discover` | Discover reachable target variables from a source. |
| POST | `/plans/discover-sources` | Discover sources that can reach a target. |
| POST | `/plans/model-run` | Build a multi-input model-run plan. |

### Workflow execution and provenance

| Method | Path | Purpose |
|---|---|---|
| GET | `/run-prerequisites` | What the caller needs before a run can execute on the default execution system (`tapis_exec_system`), checked as the caller. `system_access`: Tapis can sign in to the system as them (`ok`; `rejected` when the system refuses their own login, as for a new TACC account not yet set up there; `unknown` when the check could not tell, such as a 401 on the token itself; read from Tapis's message, since Files answers a missing login with a 401 too). `ok` proves the login only, not a usable allocation or queue. `scratch_folder`: their scratch folder there is known, learned from an earlier job (`ok`, `missing`, or `not_checked` after a rejected login). `run_group`: they are in the Tapis Workflows group runs are submitted under (`ok`; `not_member`; `no_access` for an account that cannot use Tapis Workflows; `unknown` when the check could not tell, such as a 401, 404, 5xx or timeout, and then no message is shown). It is read as the caller, at the same time as the other checks, with a short timeout. A `not_member` or `no_access` answer is logged as one `run_group_check` JSON line (user, group, status, reason, time; never the token). Also returns `run_group` (the group's name, from `tapis_workflow_group`, never from Tapis), `system`, `system_label` (such as Lonestar6), `allocation` (the deployment setting runs are charged to, stated and not checked; per-user allocations are #177), `contact` (who to ask for access, `support_contact`) and `ready` (every check `ok`; about the account, not one run, since a run with no flow needs no scratch folder). A model that executes on another system is not covered. `scratch_setup`: `available` when `POST /run-prerequisites/scratch-folder` is turned on, else `off` (not a check; not part of `ready`). Records nothing, but on a TMS_KEYS system the login check may be what makes Tapis create the user's keys, as a first job would. `no-store`; 401 without a token Tapis accepts. Reached through the Ensemble Manager forward. |
| GET | `/run-group` | The Tapis Workflows group runs are submitted under, `{"group": "..."}`, from the `tapis_workflow_group` setting. Needs no caller token. Read by the Ensemble Manager, which manages membership of it; like other service routes it needs the front-door secret when the front door is on. `no-store`. |
| POST | `/run-prerequisites/scratch-folder` | Workspace setup: find the caller's scratch folder on `tapis_exec_system` by submitting a do-nothing setup job as them, then cancelling it. Off by default. See "Workspace setup" below. Reached through the Ensemble Manager forward. |
| POST | `/workflows/generate` | Generate and persist a Tapis Workflows definition for a plan. |
| POST | `/workflows/submit` | Register/run a generated adapter workflow, or return a dry-run. Deferred plans require a coordinator-owned `execution_id` and a concrete, already-resolved `source_uri`; mismatches return `DEFERRED_EXECUTION_ID_MISMATCH`. Internal Ensemble Manager composite submissions may include a server-generated `model_task`; the adapter then submits/polls that model job, discovers the declared output, and hands its URI to the first transform task. Composite descriptors require Ensemble Manager authentication, an `execution_id`, and contain no bearer credentials. Tapis submission failures are persisted and returned with `TAPIS_WORKFLOW_SUBMISSION_FAILED` plus a run ID. Accepts `Idempotency-Key` (or the equivalent `idempotency_key` body field) for replay-safe submissions. |
| GET | `/runs` | List recent adapter workflow runs. |
| GET | `/runs/{run_id}` | Retrieve one run. See "Who can read a run" below. |
| POST | `/runs/{run_id}/poll` | Poll Tapis and persist the run status transition. Also verifies a signalled model job uuid against Tapis (by job name) and clears a `stalled` health verdict when the job exists. Never reverts `cancelled`. |
| POST | `/runs/{run_id}/signal` | Liveness report from the composite model task (`started`, `job_submitted`, `finished`). Authenticated by `X-Run-Signal-Token` / `X-Run-Signal-Expires`, a per-run HMAC derived from `SVO_ADAPTER_RUN_SIGNAL_SECRETS`. Updates `health`, `started_at`, `last_signal_at` and the job identity; never moves `status` to a terminal value. 503 when signals are not configured; uniform 401 for a bad token or unknown run. |
| POST | `/runs/{run_id}/token` | Hand the composite model task the run's current per-run Tapis token (token keeper, `SVO_ADAPTER_RUN_TOKEN_KEEPER_ENABLED`). Authenticated by `X-Run-Token-Credential` / `X-Run-Token-Expires`, a per-run HMAC in its own domain derived from `SVO_ADAPTER_RUN_SIGNAL_SECRETS`; uniform 401 for a bad credential or unknown run; 404 `RUN_TOKEN_UNAVAILABLE` when the keeper is off, the run is not `running`/`submitting`, nothing is stored, or the keeper deadline has passed; 429 per-run rate limit. Mints and stores a successor when the stored token is within the renewal margin. Response is `no-store`; the token appears nowhere else. |
| POST | `/runs/{run_id}/cancel` | Terminate the Workflows run and, when the job uuid has been verified, cancel the Tapis job. Bearer token required; the caller (resolved through Tapis `userinfo`) must be the submitter or in `SVO_ADAPTER_CANCEL_ADMINS`. Moves `cancelling` → `cancelled`; a partial failure stays `cancelling` with the error recorded and returns 502. No-op on terminal runs. A run stopped at its pause (see below) has no Tapis run to terminate: it is set `cancelled` with no Tapis call. |
| POST | `/runs/{run_id}/resume` | Continue a flow run stopped at its pause, on the user's edited file. See "A flow that pauses for an edit". Submitter only. |
| GET | `/runs/{run_id}/provenance` | Retrieve provenance events for a run. |

#### Run group refusals

Every run is submitted under one Tapis Workflows group (`tapis_workflow_group`), as the
caller. When Tapis refuses the caller that group, `POST /workflows/submit` and the retry
of a paused flow's second part (`POST /runs/{run_id}/resume`) answer **403** instead of 502:

```json
{"detail": {"code": "RUN_GROUP_NOT_MEMBER", "message": "You are not in the run group adapter-ops. Ask a DYNAMO admin to add you.",
            "group": "adapter-ops", "contact": "<support_contact>", "run_id": "..."}}
```

- `RUN_GROUP_NOT_MEMBER`: Tapis Workflows said the caller has no access to the group.
- `RUN_GROUP_NO_ACCESS`: any other 403 from Tapis Workflows. Its message covers both causes
  (not in the group, or an account that cannot use Tapis Workflows) and names
  `support_contact`, since only Tapis's wording tells them apart.

The run is marked failed and its `workflow_submit_failed` provenance event carries the same
code and message. One `run_group_refused` JSON line is logged (user, group, status, reason,
run_id, time; never the token, a header or Tapis's own text). The group is never created on
a 403, nor on any answer other than 404: a 401 or 5xx fails with "Tapis Workflows did not
answer (HTTP n) while checking the run group ... Try again." and the other submit paths
(piece test, QA/QC, forecast) answer 502 with that message.

#### Workspace setup

A run of a flow stages its files in the caller's scratch folder on `tapis_exec_system`
(ls6), and the adapter learns where that is from the caller's earlier jobs there
(`resolve_scratch_root`). A user who has never run a job there gets `no_job_history`.
`POST /run-prerequisites/scratch-folder` (the UI's "Set up my Lonestar6 workspace"
button) removes that dead end. Design: `docs/design/2026-12-08-scratch-folder-setup-job.md`
at the repository root.

What it does, as the caller and with their own token:

1. Returns the folder with `outcome: known`, and submits nothing, when the cache or the
   job search already knows it.
2. Reads the setup app (`scratch_setup_app_id` at `scratch_setup_app_version`) and checks
   it against the code's expectations: the owner, the digest-pinned image, the runtime and
   its options, the system and queue, every job folder and the archive, the limits and
   memory, and no arguments, environment variables, file inputs, extra scheduler options
   or notification subscriptions. Any difference, or a shape it cannot read: 503, nothing
   submitted.
3. Submits the app with a fixed body charged to `tapis_allocation`. No field of the request
   reaches Tapis.
4. Reads `execSystemExecDir` (`<scratch root>/tapis/<uuid>`) from the submit response,
   where Tapis puts it, or from the job within `scratch_setup_deadline_seconds`.
5. Checks the root: a plain absolute path, each segment letters, digits, `.`, `_` and `-`,
   ending in the caller's username, under the job just submitted. The same check applies
   to roots learned from earlier jobs; a root that fails is never used or cached.
6. Cancels the job (once, best effort), and caches the root for
   `scratch_root_ttl_seconds`.

The caller's Tapis job history keeps one cancelled `dynamo-scratch-setup` job; the UI
says so before the button is pressed. If the cancel misses, the container exits at once
and the app's limit is one minute on one node.

| Status | `code` (`reason`) | When |
|---|---|---|
| 200 | `outcome: ok` or `known` | The folder was found, or already known: `{system, system_label, root, outcome}`. |
| 401 | `TAPIS_AUTH_REQUIRED` | No token Tapis accepts. |
| 403 | `SYSTEM_ACCESS_REJECTED` (`system_access_rejected`) | The system refused the caller's login. |
| 404 | `SCRATCH_SETUP_OFF` | `scratch_setup_enabled` is false. |
| 429 | `SCRATCH_SETUP_COOLING_DOWN` | A setup by this caller did not succeed within `scratch_setup_cooldown_seconds`; `retry_after_seconds` and `Retry-After` say how long to wait. |
| 502 | `SCRATCH_SETUP_FAILED` (`scratch_setup_failed`) | Anything else, such as no folder by the deadline. |
| 503 | `SCRATCH_SETUP_UNAVAILABLE` (`scratch_setup_unavailable`) | The app is missing, not shared with the caller, or not the one expected: a deployment problem. |

Refusals carry `system`, `system_label`, `job` (the setup job's uuid, when one was
created) and a fixed `message`; Tapis's own text is never passed on. One request per user
and system runs at a time in a process, and at most four in all. The lock and the
cool-down are per process: N adapter processes allow up to N setup jobs at once for one
user (Tapis caps the app at two per user). The app is read and then submitted in two
calls, so an edit to the app between them is not seen; the owner never edits a
published version. A request normally ends within `scratch_setup_deadline_seconds`, but
the submit and the cancel each get a few seconds more, so allow about 40 s in any proxy
in front of the adapter. Each attempt writes one `scratch_setup` log record (user,
system, app and version, allocation, job, outcome, whether the cancel was accepted, and
the time taken), never the token.

Settings (`SVO_ADAPTER_` + the upper-cased name): `scratch_setup_enabled` (default
false), `scratch_setup_app_id`, `scratch_setup_app_version`, `scratch_setup_app_owner`
(`tasclient_dsso`), `scratch_setup_image`, `scratch_setup_queue` (`development`),
`scratch_setup_deadline_seconds` (20), `scratch_setup_cooldown_seconds` (600) and
`scratch_root_ttl_seconds` (86400).

Turning it on:

1. Register the app as its owner and share it publicly:
   `deploy/tapis/register_scratch_setup_app.py --apply --share-public`, with
   `TAPIS_USERNAME`/`TAPIS_PASSWORD` set for `tasclient_dsso`. Without `--apply` it only
   reads. It refuses to touch a registered version that differs from the file: a change
   means a new version, and `scratch_setup_app_version` with it.
2. Set `SVO_ADAPTER_SCRATCH_SETUP_ENABLED=true` on the adapter pod. A dev deploy applies
   images only, so set it by hand on a running pod, or export it before a full
   `register_mint_stack.py --pods` run, which carries it only when it is set.

Rollback: set the switch to false (the button goes, and the "run any job" advice comes
back), and `register_scratch_setup_app.py --apply --unshare-public`.

#### Run health and staleness

`health` is a liveness verdict beside the lifecycle `status`: `ok`, `stalled`
or `reported_failed`. A background sweep (same loop as the Tapis poller, on
whenever `SVO_ADAPTER_RUN_SIGNAL_SECRETS` is set and
`SVO_ADAPTER_STALL_AFTER_SECONDS` > 0) marks an armed run `stalled` when no
signal has arrived `STALL_AFTER_SECONDS` (default 900) after dispatch, or when
`started` arrived but no `job_submitted` within `STALL_AFTER_STARTED_SECONDS`
(default 300). After `job_submitted` there is no cutoff: ls6 queue waits of
many hours are normal and the task itself enforces `max_minutes`. The sweep
never changes `status`; any later signal, or a `/poll` that sees the job in
Tapis, clears the verdict. `reported_failed` means the task said it failed;
`/poll` confirms it from Tapis before `status` becomes `failed`. Only runs
submitted while signals were configured are armed, so pre-existing rows are
never flagged. Provenance events use the `run.signal.*`, `run.stalled`,
`run.cancelled` namespace.
| POST | `/runs/{run_id}/register-output` | Register a workflow output as a data object. |

When a completed hosted function task emits a scalar JSON result instead of a
URL, `/runs/{run_id}/poll` exposes the Tapis Workflows archived `.stdout` file
as `output_uri` and exposes a bounded `result` object containing the numeric
`value` plus optional `unit`/`operation`, so Ensemble Manager can register the
result as a downstream data object while the facilitator view displays the
scalar answer separately from the artifact.

The background poller also moves Ensemble-Manager-owned runs (those with an
`execution_id`) to a terminal status, so a run no one is viewing does not stay
`running`. It reads them with the service token, which must belong to a member
of the Workflows group (`adapter-ops`); a run it cannot read is left unchanged.
For these runs it updates status only. Output registration stays with Ensemble
Manager. Set `SVO_ADAPTER_POLL_COORDINATOR_RUNS=0` to skip them.

If a task exits with a JSON payload whose `status` is `error`, the poller
marks the adapter run failed even when the workflow wrapper reports
`COMPLETED`; the response includes the bounded task error in `error_message`.

Hosted transforms remain modular: each function task declares a named `result`
output, and scalar consumers such as `unit_convert` bind their
`SOURCE_RESULT` from the preceding task with a Workflows `task_output` reference.
`depends_on` controls ordering only; it is not treated as a data handoff.

Terminal provider failures always populate `error_message`, including when
Tapis returns no failed-task details. Provider diagnostics are bounded and
sanitized before persistence; credentials and signed URL parameters are not
included.

### Your own secrets

A credential that belongs to the person running a flow (a model server key, a data
provider login) is stored with the adapter once, with the runner's own Tapis token. The
adapter asks Tapis who the token belongs to; a user can only store, list or delete their
own. No route returns a stored value. The routes are tagged `Integrations`.

| Method | Path | Purpose |
|---|---|---|
| PUT | `/secrets/{name}` | Store or replace your secret `name`. Body `{"fields": {"<field>": "<value>", ...}}`; extra keys are refused and values must be strings. Answers `{name, fields, version, created_at, updated_at}`, field names only. |
| GET | `/secrets` | List your secrets, sorted by name: `[{name, fields, version, created_at, updated_at, last_used_at}]`. Never values. A secret a model's owner stored for a model is not listed. |
| DELETE | `/secrets/{name}` | Delete your secret. 404 `SECRET_NOT_FOUND` when you have none by that name. |

Limits: `name` matches `[a-z0-9_-]{1,64}`, field names `[a-z0-9_]{1,32}`, at most 16
fields, 4096 bytes in total (422 otherwise; the answer never repeats a value).

Refusals, on all three routes unless noted:

- 401 `TAPIS_AUTH_REQUIRED` when the token is missing or not valid.
- 503 `SECRETS_NOT_CONFIGURED` when the adapter has no encryption key
  (`SVO_ADAPTER_SECRETS_ENCRYPTION_KEYS`).
- `PUT` and `DELETE` only: 409 `SECRET_LOCKED_BY_RUN` while you have a run in progress
  (`submitting` or `running`). Every step of your run holds your token, so a stored secret
  cannot be changed until the run has finished. Listing is never locked.
  A run stored as active may already have finished in Tapis, so before refusing the adapter
  checks your open runs against Tapis with your token (at most 10 runs, 20 seconds in
  total) and closes the ones Tapis reports finished. Only a run still active, or one that
  could not be checked, blocks the change. The refusal carries `run_id` and names the run
  in its message.
- `PUT` and `DELETE` only: 429 `SECRET_RATE_LIMITED` beyond 20 changes per user in 10
  minutes.

Every change is recorded with who made it and when (`created`, `replaced`, `deleted`
events); `updated_at` in the list is the last change. Responses carry
`Cache-Control: no-store`.

Store a secret without typing the value into your shell history. Put it in an
environment variable first (for example with `read -rs MODEL_API_KEY`), then:

```bash
read -rs MODEL_API_KEY            # type the key; it is not echoed or recorded
jq -n --arg key "$MODEL_API_KEY" --arg url "https://models.example.org/v1" \
    '{fields: {api_key: $key, base_url: $url}}' |
  curl -sS -X PUT "$SVO_ADAPTER_URL/secrets/model_server" \
    -H "Authorization: Bearer $TAPIS_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary @-
unset MODEL_API_KEY
```

#### Using your secrets in a flow

A piece asks for the secrets it needs in its catalog row, in `runtime_json`:

```json
"secrets": [{"name": "model_server", "label": "Model server",
             "env": {"MODEL_API_KEY": "api_key", "CHAT_BASE_URL": "chat_base_url"}}],
"sends_data_to": [{"service": "The model server in your 'model_server' credential",
                   "what": "Passages of your documents, to embed and label them"}]
```

- `secrets` has 1 to 16 entries. `name` is the name the runner stored the secret under
  (`[a-z0-9_-]{1,64}`). `env` maps a **task input** (`[A-Z][A-Z0-9_]{0,63}`) to a **field**
  of the stored secret (`[a-z0-9_]{1,32}`). A piece may declare several secrets, but one
  task input is filled by one secret.
- `optional` (optional) lists field names, each a value of that entry's `env`, that the
  piece can run without (`"optional": ["embedding_base_url"]`). They are not needed to plan
  or submit, and the step fetch returns an optional field only when the stored secret has
  it (no empty strings), so the task input is simply absent. Not a list of field-name
  strings, a name that is not an `env` value, or a repeat is refused as
  `SECRET_DECLARATION_INVALID`. A secret whose fields are all optional still has to be
  stored (any credential by that name satisfies it). If two steps use one secret, a field
  either of them requires is required. A declaration without `optional` behaves as before.
- `sends_data_to` is a plain statement shown to the runner before a run: `service` up to
  200 characters, `what` up to 300.
- An invalid declaration is refused where a plan reads it (422
  `SECRET_DECLARATION_INVALID`) and is not synced from the catalog.
- **Approval covers both.** Adding or changing either on an approved piece withdraws its
  approval (a piece that declares neither keeps an earlier approval).
- **The destination rule.** A task input a secret fills may not also be bound to a run
  argument (`env_from_args`), given a flow setting, linked by a flow wire, or be a
  `SOURCE_*`, `TAPIS_*` or `SVO_*` input. Names are compared without regard to case, on
  what the step finally receives, at `POST /flows/check` (a problem), at plan, at submit
  and at the fetch. Refusal: 422 `FLOW_SECRET_INPUT_TAKEN` (`step`, `input`). The secret
  carries its own destination (for example the server address), so a flow's author cannot
  choose where a key is sent.
- **Only a stored-source function piece with an entrypoint** can be given a secret. A
  built-in, a script-style piece (no entrypoint function) or a piece that runs as a Tapis
  app is refused: 422 `SECRET_PIECE_UNSUPPORTED` (`step`, `reason`).
- **The catalog sync.** The catalog's declarations travel in the piece's copied runtime
  (`parameters_schema_json.metadata.runtime`); a piece registered straight into the adapter
  sends top-level `secrets` and `sends_data_to`. If the catalog row declares something
  different from the adapter's copy, planning refuses: 409 `PIECE_REGISTRY_STALE`
  (`piece_id`). A piece never runs without the key it declared.

**Plan.** `POST /plans/flow` adds to `plan_json`:

| Field | Meaning |
|---|---|
| `secrets` | `[{name, label, fields, optional?, steps, stored}]`: each secret the flow needs, the sorted field names the steps require, the sorted optional field names (`optional` is left out when there are none), the step positions, and whether the caller has stored it (with all the required fields). |
| `secrets_ready` | `true` when every one is stored, or there are none. |
| `sends_data_to` | `[{step, piece, service, what}]`: what each step says it sends, and to whom. |
| `planned_by` | the Tapis username that made the plan (every flow plan). A run that binds a secret is submitted only by that user: anyone else gets 403 `FLOW_PLAN_NOT_YOURS`. |
| `secret_bindings` | the id and version of each stored row the plan found (for the check at submit). Ids and versions only. |

A flow whose secret is not stored is planned (200) with `secrets_ready: false`. No value is
in a plan.

**Submit.** `POST /workflows/submit` binds the submitter's secrets to the run (the run's
`bound_secrets`: per step the secret ids, versions, names, env map and optional fields, never a value; a
`bound` event is recorded). Refusals:

| Refusal | Status | `detail.code` |
|---|---|---|
| A secret is not stored, or lacks a needed field | 422 | `FLOW_SECRET_MISSING` (`secrets`: `[{name, fields}]`) |
| The stored secret is not the one the plan found, or the plan found none (stored after planning) | 409 | `FLOW_SECRET_CHANGED` (`name`); plan again |
| The plan was made by another user | 403 | `FLOW_PLAN_NOT_YOURS` |
| The user has another active run that holds unissued secret credentials and this run has an untrusted step, or the reverse | 409 | `SECRET_RUN_CONFLICT` |
| A secret is declared by a piece that is not an entrypoint function piece | 422 | `SECRET_PIECE_UNSUPPORTED` (`step`, `reason`) |
| A run that binds a secret has a step whose piece is not built-in, approved as it is, or the runner's own (an opted-in unapproved piece counts) | 403 | `SECRET_PIECE_NOT_TRUSTED` (`step`) |
| The piece declares different secrets than when the plan was made | 409 | `STEP_SECRET_DECLARATION_CHANGED` (`step`) |
| No `SVO_ADAPTER_STEP_SECRET_KEY` of at least 32 bytes (shorter is logged at startup, never the key), `SVO_ADAPTER_PUBLIC_URL` or encryption key | 503 | `STEP_SECRETS_NOT_CONFIGURED` |

Nothing about a secret travels in `args`. `svo_run_id`, `svo_adapter_url` and
`step_secret_token_<position>` are managed by the adapter: sending any is 422
`FLOW_ARGUMENT_FIXED`. A dry run binds nothing and returns no credential.

**The per-step fetch credential.** For each bound step the adapter makes
`<expiry>.<hmac>`, an HMAC-SHA256 (key `SVO_ADAPTER_STEP_SECRET_KEY`) over the run id, the
step position, the sorted ids and versions of the secrets bound to the step, and the expiry
(the sum of the pipeline's task time limits, plus an hour). It is a pipeline argument,
`step_secret_token_<position>`, mapped to the step's task input `SVO_STEP_SECRET_TOKEN`; no
other step is given it. `SVO_RUN_ID` and `SVO_ADAPTER_URL` (from `SVO_ADAPTER_PUBLIC_URL`)
are the other adapter-managed task inputs. The credential opens nothing without the
runner's own token.

**`GET /runs/{run_id}/steps/{step}/secrets`** needs `Authorization: Bearer <runner token>`
(Tapis says whose it is; it must be the run's submitter) **and** `X-Step-Secret-Token`.
It answers `{"inputs": {"MODEL_API_KEY": "...", ...}}` with `Cache-Control: no-store` only
while all of this holds, and refuses otherwise with a code and nothing else:

| Check | Refusal |
|---|---|
| configuration present | 503 `STEP_SECRETS_NOT_CONFIGURED` |
| runner token valid and credential sent | 401 `STEP_SECRET_AUTH_REQUIRED` |
| run exists and is the caller's (same answer for both) | 403 `STEP_SECRET_REFUSED` |
| run is `submitting` or `running` | 409 `RUN_NOT_ACTIVE` |
| step is bound | 404 `STEP_SECRET_NOT_BOUND` |
| credential is for exactly this run and step, and not expired | 401 `STEP_SECRET_CREDENTIAL_REJECTED` |
| credential not used before (once, claimed atomically) | 409 `STEP_SECRET_ALREADY_ISSUED` |
| every piece of the run still passes the trust rule; the piece's declaration and the destination rule still hold | 403 `SECRET_PIECE_NOT_TRUSTED`, 409 `STEP_SECRET_DECLARATION_CHANGED`, 403/422 `FLOW_SECRET_INPUT_TAKEN` |
| each secret still exists, is the submitter's, at the bound version, with the fields | 409 `SECRET_REMOVED`, `FLOW_SECRET_CHANGED`, `SECRET_FIELDS_INCOMPLETE` |
| the user has no other active run holding an untrusted step | 409 `SECRET_RUN_CONFLICT` |
| rate limit per (caller, run), checked after the run is known to be the caller's | 429 `RUN_CREDENTIALS_RATE_LIMITED` |

An `issued` event records the run, step and secret id (no value). This route never reads a
model owner's secret, and `GET /runs/{id}/credentials` never returns a runner's own.

**Residual race.** Run arguments are taken to be readable by the run's owner, and an
untrusted (opted-in, unapproved) piece runs with the owner's token. The adapter therefore
refuses (`SECRET_RUN_CONFLICT`) to start an untrusted run while the user's other run holds
unissued credentials, to start a secret run while another active run holds an untrusted
step, and to serve a fetch while one does. Two runs submitted at the same moment can each
pass the check before the other exists; that window is not closed. An app step receives
the runner's token too, so it is held to the same rule (the runner's own, or a seeded
piece with no owner and no catalog author). A fetch whose response is lost has spent its
credential: the step fails, and submitting the flow again is the recovery. The `issued`
audit event is written before the credential is spent.

**For piece authors.** Declare the secret and read its values from the dict your entrypoint
receives (`inputs["MODEL_API_KEY"]`); do not take a key as a run argument. Before your
function is called, the wrapper fetches the values with the runner's token and the step's
credential, and fails the step with one line,
`{"status": "error", "code": "STEP_SECRET_FETCH_FAILED", "http_status": N}`, when it cannot.
When the adapter refused the fetch, the line also carries its refusal code as `reason`
(`SECRET_PIECE_NOT_TRUSTED`, say), and a graph step's `message` names it; nothing else from
the response is printed, and a code that is not a short upper-case name is left out.
As a best-effort guard, the wrapper replaces each fetched value found in what you print or
return with `***`; it cannot find a value you split or transform, so never print or return a
key. Approval is a person reading your code: send a key only to the address in the same
secret.

**Limits, plainly.** Any code running with the runner's token can act as the runner (store
or delete secrets, start runs), which is why a run that binds a secret may hold only
trusted pieces. Pipeline arguments, including the per-step credential and the runner's
token, are readable through the Workflows API by whoever Tapis lets read the run; the
credential alone opens nothing and is spent by the step's one fetch. A task's output is
readable by the run's submitter.

### A credential the piece owner provides

A piece whose code is in a private GitHub repository needs a read credential that every
person who runs it cannot be expected to have. The people who run the piece store nothing
and are not shown the value, but they are not prevented from obtaining it: a run's pipeline
arguments, including the per-step fetch credential, are readable by the run's submitter,
who also holds their own Tapis token. Anyone who runs the owner's approved pieces could
obtain the token, so it must be read-only, fine-grained and limited to that one repository.
The owner acknowledges this on first store. The piece declares the secret with
`"source": "owner"`; the key is absent for the runner's own (the default), and is never
written into a declaration as a default, so approvals already given do not change:

```json
"secrets": [{"name": "github_read", "label": "GitHub read token",
             "env": {"SSM_GITHUB_TOKEN": "token"}, "source": "owner"}]
```

The owner stores the credential once, with their own Tapis token, for one repository
(`owner/name`) and the name the piece declares. It is stored with scope `piece_owner`; no
route returns the value. A step of any approved run of the owner's pieces whose source names
that repository receives it the way a runner's secret arrives: merged into the task inputs by
the step's wrapper.

| Method | Path | Purpose |
|---|---|---|
| PUT | `/piece-secrets/{github_owner}/{repo}/{name}` | Store or replace. Body `{"fields": {"token": "..."}, "read_only_confirmed": true, "acknowledged": true}`. The token is checked against GitHub (it must read the repository) and its expiry recorded when GitHub reports one. A classic GitHub token is refused with 422 `PIECE_OWNER_TOKEN_CLASSIC` (by prefix, and when GitHub's answer carries scopes). `read_only_confirmed` is required every time; `acknowledged` (that anyone who runs your approved pieces could obtain the token) on first store. Refused with 409 `SECRET_LOCKED_BY_RUN` while you have a run of your own in progress. |
| GET | `/piece-secrets` | Your credentials: repository, name, field names, dates, `expires_at`, `expires_in_days`, `expiry_warning` (`expires_soon` within 14 days, `expires_today`, `expired`) and `active_runs`. |
| GET | `/piece-secrets/{github_owner}/{repo}/{name}` | One credential and its use: `issued` (run id, time and version), `issued_count`. Never who ran them. |
| DELETE | `/piece-secrets/{github_owner}/{repo}/{name}` | Delete. 409 `SECRET_LOCKED_BY_RUN` while you have a run of your own in progress; 409 `PIECE_OWNER_CREDENTIAL_IN_USE` (with `active_runs`) while any run, by anyone, is bound to it (open runs are reconciled with Tapis first). `?revoke=true` deletes the credential and its retained versions even while runs are bound; their steps then fail closed with `SECRET_REMOVED`. Owner only. |

Rules:

- A replacement is never blocked by other people's runs (only by the owner's own run in progress). Runs already planned keep the version they bound;
  the previous version stays encrypted in `adapter.secret_version` until no active run is bound
  to it, and the poller purges it then.
- At submit the piece must be approved as it is now, the runner may run it, its stored source
  must name exactly one GitHub repository and the owner's row must be for that repository.
  Refusals: 422 `PIECE_OWNER_CREDENTIAL_MISSING` (the owner has not provided it; the runner
  can do nothing), `PIECE_OWNER_CREDENTIAL_EXPIRED`, `PIECE_OWNER_PIECE_NOT_APPROVED`,
  `PIECE_OWNER_REPOSITORY_MISMATCH`; 409 `PIECE_OWNER_CREDENTIAL_CHANGED` (replaced or the piece
  changed since the plan, or the owner replaced or deleted it while the submit ran: that run is
  recorded as failed and never reaches Tapis).
- At the step's fetch the same facts are checked again against the approval hash the plan
  recorded: 409 `PIECE_OWNER_APPROVAL_CHANGED`, `PIECE_OWNER_CREDENTIAL_CHANGED`,
  `PIECE_OWNER_REPOSITORY_MISMATCH`.
- A plan may not use one name as both a runner's and an owner's credential: 422
  `SECRET_NAME_BOTH_SOURCES`.
- Resuming a paused flow binds the credential version current at the resume (the owner may have
  replaced it while the flow was paused); the credential's owner and the piece's approval hash
  must still be the ones the plan recorded, and a deleted credential fails as
  `PIECE_OWNER_CREDENTIAL_MISSING`.
- The step wrapper removes the token from the task's `inputs` and environment before the piece's
  code runs, and keeps the value in its own memory so that it can mask it in output. It is not
  cleared from the process.
- When the library loader cannot download with the token, the step's error text carries the
  loader's code: `SSM_LIBRARY_AUTH_REJECTED` (GitHub refused the token; the owner must replace
  it), `SSM_GITHUB_TOKEN_MISSING`, `SSM_LIBRARY_DOWNLOAD_REFUSED`, `SSM_LIBRARY_DOWNLOAD_FAILED`,
  `SSM_LIBRARY_HASH_MISMATCH`, `SSM_LIBRARY_ARCHIVE_LAYOUT`. The adapter emits no run-level code
  for these.
- A flow plan lists `owner_credentials` (`piece`, `steps`, `provided`) and
  `owner_credentials_ready`; the runner is not told the name.
- Registering a piece from a private repository (`POST /pieces/from-repository`) reads the file
  with the owner's stored credential, only after the unauthenticated read finds nothing and only
  when the request declares a `source: owner` secret stored for that repository. The credential
  goes to the GitHub API host only; a redirect is refused.


### Who can read a run

`GET /runs`, `GET /runs/{run_id}`, `GET /runs/{run_id}/provenance` and
`POST /runs/{run_id}/poll` answer only for a run the caller may read:

| Caller | Sees |
|---|---|
| A signed-in user (bearer token, resolved through Tapis `userinfo`) | the runs they submitted |
| A user in `SVO_ADAPTER_CANCEL_ADMINS` | every run |
| The Ensemble Manager (`X-Ensemble-Manager-Secret`) | every run |

- No token, or a token Tapis does not confirm, gets 401 `TAPIS_AUTH_REQUIRED`.
- Another user's run is answered with 404, the same as a run that does not exist.
- A run with no recorded submitter is readable only by an admin and the Ensemble Manager.
- In demo mode, with no token, every run is listed. Demo mode has no accounts.

### Generic catalog/objective helpers

| Method | Path | Purpose |
|---|---|---|
| GET | `/objectives` | List bundled objective definitions. |
| GET | `/objectives/{objective_id}` | Retrieve one objective definition. |
| GET | `/runtime-defaults` | Return runtime defaults used by the service. |
| GET | `/spatial/layers` | List backend-owned reusable spatial source layers, including the MINT region category used when a source is registered. |
| GET | `/etl/common-variables` | Canonical ETL/UI variable contract + legacy aliases. |
| POST | `/objectives/{objective_id}/evaluate-plan` | Evaluate an objective plan. |
| POST | `/datasets/find` | Find catalog datasets for a request. |
| POST | `/datasets/dataset_resources` | List resources for a catalog dataset. |

## Integration API — optional shared deployment plumbing

These endpoints support synchronizing or operating the shared adapter services. They
are not specific to one scientific use case, although the records they load may be.

| Method | Path | Purpose |
|---|---|---|
| POST | `/admin/sync-from-mint` | Dry-run or apply MINT model-configuration and ETL-process to transform-registry sync. An ETL process's owner and visibility are copied to the registry row, and rows for processes no longer in the catalog are deleted. |
| GET | `/admin/sync-status` | Report synchronization state, including unresolved Tapis apps. |
| PUT | `/admin/transform-spec-approval` | Approve, or withdraw approval of, a piece that carries Python source (`{spec_id, approved}`). Records one SHA-256 over the source, the function called in it, the run arguments it is handed (`env_from_args`) and the arguments it declares, in `approved_source_sha256`. Approval lapses when any of them changes. An approval recorded over the source alone, as before 2026-11-19, no longer counts |
| POST | `/admin/sync-from-ckan` | Dry-run or apply CKAN resource-to-data-object sync. |
| POST | `/admin/recompute-edges` | Rebuild the registry compatibility edge cache. |
| POST | `/admin/validate-tapis` | Probe Tapis authentication, Workflows, group, and registration access. |
| POST | `/admin/poll` | Trigger one background Tapis run-status polling pass. |

## Use case: DFC/GAM

This surface exists for the Texas GMA/GAM DFC workflow and should not be presented as
required for a general SVO Adapter installation.

| Method | Path | Purpose |
|---|---|---|
| GET | `/dfc-targets` | List adopted DFC target records/contracts. |
| POST | `/plans/dfc-fanout` | Build a DFC fan-out plan for multiple targets. |
| GET | `/qaqc/modflow6` | Produce the MODFLOW 6/NTGAM DFC QA/QC report. |
| POST | `/qaqc/modflow6/tapis` | Submit or dry-run the QA/QC report as a Tapis workflow. |
| GET | `/qaqc/modflow6/tapis/{run_uuid}` | Fetch QA/QC Tapis run details. |

## Use case: NTGAM forecast

These endpoints implement the NTGAM location-to-subsidence-forecast flow. They use
the shared registry/planner, but their scenario fields, spatial source selection, and
forecast execution are bespoke to NTGAM.

| Method | Path | Purpose |
|---|---|---|
| GET | `/forecast/ntgam/options` | Return NTGAM layers, extents, defaults, and available inputs. |
| POST | `/forecast/plan` | Resolve NTGAM forecast inputs and ETL branches for a location. |
| POST | `/forecast/scenario` | Assemble an NTGAM scenario from resolved registry branches. |
| POST | `/forecast/run-tapis` | Generate or submit the NTGAM forecast as a Tapis workflow. |
| GET | `/forecast/run-tapis/{run_uuid}` | Fetch NTGAM forecast Tapis run details. |

## Related implementation references

- Generic request models and contracts: `app/models.py`
- Generic planner: `app/planner.py`
- Workflow generation and submission: `app/tapis.py`
- MINT/CKAN synchronization: `app/mint_sync.py`, `app/ckan_sync.py`
- NTGAM profile: `app/ntgam.py`
- DFC/GAM and QA/QC profile: `app/qaqc.py` and the DFC sections in `app/main.py`

### Deferred model-output handoff

The deferred endpoints remain available for older coordinator-managed
post-model plans. New MINT post-model runs use the internal composite form of
`/workflows/submit`: Ensemble Manager supplies a server-generated model job
descriptor, and the adapter owns model submission, polling, exact output-file
matching, and the subsequent modular transform tasks in one workflow. The
adapter captures the provider UUID returned by Tapis Jobs and never correlates
the output by job name, guessed archive path, or a generic workflow environment
variable. The model task emits a named `result` URI, which hosted transforms
consume through a Workflows `task_output` reference.
