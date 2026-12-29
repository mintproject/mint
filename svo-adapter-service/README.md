# svo-adapter-service

FastAPI sidecar that plans SVO-to-SVO ETL pipelines to make data objects
model-ready for MINT. See [`../docs/svo-adapter-service.md`](../docs/svo-adapter-service.md)
for the full architecture.

## How this reuses MINT's existing PostgreSQL + Hasura architecture

- **Same database, new schema.** Tables live in a dedicated `adapter` schema in
  the same PostgreSQL instance as `modelcatalog_*`. No model-catalog table is
  altered. The migration is in `graphql_engine/migrations/` like every other
  MINT migration.
- **Same Hasura.** The 9 `adapter.*` tables are tracked in
  `graphql_engine/metadata/tables.yaml`. They get GraphQL CRUD for free, exactly
  like the model catalog.
- **Same access pattern.** This service reads/writes metadata **through Hasura
  GraphQL**, not via a private Postgres connection. Reads use the admin secret;
  user writes forward the caller's JWT — the `model-catalog-api` convention.
- **Same separation of concerns.** Hasura does CRUD. This service does only what
  Hasura can't: multi-dimensional compatibility, transform-path search, Tapis
  workflow generation, provenance.
- **Same "URI everywhere".** PKs are TEXT (URI-capable); cross-links to the model
  catalog are stored as URIs.

## MINT catalog sync

The bundled GMA DFC registry uses version-specific cell-by-cell budget contracts
(`cbc-mf6`, `cbc-mfusg`, `cbc-mf2000`, `cbc-mf96`, and `cbc-mf2005`). The
model-catalog output specification must carry the matching `has_format` value
for the planner to connect a MODFLOW output to the corresponding drain/spring
extraction transform. A generic display label such as `cbb` is not sufficient.

After deploying a changed fixture, refresh the registry with:

```bash
curl -X POST http://localhost:8090/admin/seed-gma-dfc
```

The adapter can pull ModelConfigurations directly from the MINT catalog (same
Hasura/Postgres) and register them as `adapter.transform_spec` rows.

```bash
# /admin/* needs the operator secret (SVO_ADAPTER_ADMIN_ROUTE_SECRET) outside demo mode.
AUTH="X-Admin-Secret: $SVO_ADAPTER_ADMIN_ROUTE_SECRET"

# Preview what would be created/updated/deleted (no writes):
curl -X POST -H "$AUTH" http://localhost:8090/admin/sync-from-mint?dry_run=true

# Run the sync (also triggers a background edge-recompute):
curl -X POST -H "$AUTH" http://localhost:8090/admin/sync-from-mint

# Check state:
curl -H "$AUTH" http://localhost:8090/admin/sync-status
```

**How it works:**

- Each MINT `ModelConfiguration` with at least one typed I/O presentation becomes
  one `transform_spec` row. Configs with no presentations (standalone models) are
  skipped.
- One contract is created per `(DatasetSpecification, VariablePresentation)` pair.
  Standard variable URIs and units are carried through to the BFS planner.
- `env_from_args` is built from MINT parameter labels following the convention
  table in `mint_sync.py`. Non-standard labels are warned and skipped.
  Spatial labels are normalized onto canonical arg names (`geometry_source_uri`,
  `geometry_filter_value`, `spatial_scope_id`, `spatial_scope_name`,
  `model_layer`) while still accepting legacy aliases.
- If a `ModelConfiguration` has `tapis_app_id` set, the generated Tapis pipeline
  uses a `tapis_job` task (batch HPC job). Without it, a hosted OWE `function`
  task runs using `task_code.get_code(transform_type)`.
- MINT is the sole source of truth: adapter rows whose `mint_model_config_id` no
  longer appears in MINT are deleted on the next sync. Hand-created rows (null
  `mint_model_config_id`) are never touched.
- `POST /admin/sync-from-mint` fires `recompute-edges` in the background whenever
  it creates, updates, or deletes rows, so multi-hop BFS planning is consistent
  immediately after sync.

**Startup sync:** set `SVO_ADAPTER_MINT_SYNC_ON_STARTUP=true` to run the sync
automatically when the service starts.

**Required env vars** (in addition to `SVO_ADAPTER_HASURA_GRAPHQL_URL`):

```
SVO_ADAPTER_HASURA_ADMIN_SECRET=<hasura-admin-secret>
```

The adapter uses the Hasura admin secret for synchronization because this is a
system reconciliation operation and must not depend on the caller's catalog
role or row-level permissions.

**Unresolved Tapis apps:** `GET /admin/sync-status` reports `unresolved_count` —
specs that were synced but have no `tapis_app_id`. These use OWE function tasks
until an admin registers the app in Tapis and sets `tapis_app_id` on the MINT
`ModelConfiguration`, then re-runs the sync.

### ETL contract catalog marker and unit pieces

The ETL contract table has no catalog column. The `catalog` marker therefore
lives in `schema_requirement_json` under the `_svo` key, for example
`{"_svo": {"catalog": "ckan+stac"}}` on the `stac-publish` output contract.
`scripts/register_existing_etl_pieces.py` merges the marker into the existing
schema JSON and never replaces it. `mint_sync.etl_process_to_spec_row` moves
`_svo.catalog` into `metadata_json["catalog"]` and removes `_svo` before the
schema is forwarded, so `schema_json` comparisons are unaffected. The planner
accepts `ckan+stac:<org>` and drops the `:<org>` suffix (`_catalogs` in
`app/planner.py`). A target with no `catalog` imposes no catalog requirement, so
a target that must be cataloged sets `catalog` itself (`_check_catalog`). The
`stac-publish` contract then closes the gap in the plan. This is the convention
until MINT adds a column (revisit 2026-12).

A publish target may ask for a subset of the piece's catalogs: `catalog: "ckan"`
publishes to CKAN only. `GET /publishers` lists the choices as `catalog_options`
(the full set, then the set without each optional catalog; `stac` is optional,
`ckan` is not, because STAC assets are CKAN resource URLs). The adapter binds the
managed `catalogs` argument from the plan's target contract at submit and the
generator wires it into the `catalog_register` task as `CATALOGS`, so a
registered piece that predates it needs no re-registration. A CKAN-only dataset
carries no `stac_collection` extra (the reconcile bridge would otherwise adopt
it into STAC) and a `catalogs=ckan` extra instead. The same endpoint narrows the
`ckan_org` parameter to the caller's allow-listed CKAN organisations (`orgs_ok`).

SUBSIDE displacement uses one standard variable, `land_surface__displacement`,
with different units: H2I in metres, WERC cumulative in millimetres.
`examples/subside_units_transforms.json` adds `ts-displacement-m-to-mm` and
`ts-displacement-mm-to-m` (`unit_convert`, `tapis_function`) so a consumer can
plan from either unit. Factors are in `app/task_code.py` (`_FACTORS`: 1000 and
0.001). The loader picks up every `examples/*_transforms.json` file. Its
`--apply` run is needed for the pieces to exist in MINT.

## Semantic SVO search

The local Compose stack includes `semantic-search` on port `8091`. It uses the
pgvector-backed standard-variable index and embeds each variable together with
the model configurations, software, and model versions linked to that variable.
This means a query such as `wildfire` can return canonical SVO variables from
ELMFIRE and QUIC-Fire configurations, with each result showing whether the
variable is a model input or output. The React SVO selector uses this endpoint
for queries of two or more characters and falls back to the catalog text list
if the service is unavailable.

The service performs an initial full index at startup. Hasura event triggers
normally POST catalog changes to the service immediately; a 60-second fallback
check also catches imports or writes that bypass Hasura. Only variables whose
indexed text changed are re-embedded. Set
`SVO_EMBEDDING_REFRESH_SECONDS` in Compose to change the interval (minimum five
seconds). A restart still forces a full rebuild:

```bash
docker compose up -d --build semantic-search
curl 'http://localhost:8091/search?q=wildfire&limit=20'
```

## Layout

```
app/
  config.py      # settings (Hasura URL/secret, Tapis, geo_actor) via SVO_ADAPTER_*
  hasura.py      # async GraphQL client + all GraphQL queries/mutations
  mint_sync.py   # MINT catalog → adapter.transform_spec sync
  task_code.py   # OWE function task code builders (point_extract, unit_convert, …)
  models.py      # Pydantic models + the DataObjectContract
  planner.py     # six-dimension compatibility + BFS transform-path search
  tapis.py       # plan_json → Tapis Workflows pipeline + register/run
  store.py       # in-memory Hasura stub for demo mode
  main.py        # FastAPI endpoints
examples/        # sample request/response payloads
```

## Run (dev)

```bash
cd svo-adapter-service
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
export SVO_ADAPTER_HASURA_GRAPHQL_URL=http://localhost:8080/v1/graphql
export SVO_ADAPTER_HASURA_ADMIN_SECRET=...   # same Hasura as the model catalog
uvicorn app.main:app --reload --port 8090
```

Apply the schema first (from `graphql_engine/`): `hasura migrate apply && hasura metadata apply`.

### Ensemble Manager post-model adapters

For a model output that needs an SVO transform before it satisfies the selected
response variable, Ensemble Manager creates a deferred adapter plan through
`POST /plans/deferred`. A new post-model run submits one composite Tapis
workflow: its first task is the model job, followed by a server-owned output
handoff and the SVO adapter tasks. The browser never supplies the model output
URI or data-object ID. The deferred bind endpoint remains available for legacy
or recovery runs that were created before composite submission was enabled.
Apply the migrations before testing this path, including the adapter
workflow-run idempotency migration.

For a non-demo deployment, set `SVO_ADAPTER_INTERNAL_SERVICE_SECRET` on both
services, to a value of its own (it never falls back to the Hasura admin secret, and
the adapter answers 503 where it is missing). Ensemble Manager sends it only on its server-to-server adapter calls;
the adapter rejects client attempts to claim an owned model-output object.

Adapter workflows default their Tapis allocation to `PT2050-DataX`, matching
the allocation used by Ensemble Manager's Tapis app runs. Override it with
`SVO_ADAPTER_TAPIS_ALLOCATION` when deploying to a different allocation. The
value is service-managed and is not a user-entered dataset parameter.

### Per-run Tapis tokens for long workflows

The caller's UI token can expire while a workflow is still running (the
composite model stage then fails with `MODEL_PROVIDER_AUTH_FAILED`). Set
`SVO_ADAPTER_RUN_TOKEN_ENABLED=true` and `/workflows/submit` and
`/transform-specs/{id}/test` will swap the `tapis_token` workflow arg for a
separate user-associated token minted via `POST /v3/tokens`. Registration and
the run call still use the caller's token.

- `SVO_ADAPTER_RUN_TOKEN_TTL_SECONDS` (default 43200), clamped to
  `..._TTL_MIN_SECONDS` (900) and `..._TTL_MAX_SECONDS` (172800).
- `SVO_ADAPTER_RUN_TOKEN_TARGET_PREFIX` (default `svo-adapter-run`).
- The token is not stored or logged, and is not revoked early; it expires after
  its TTL. If minting fails the submit returns 502 `RUN_TOKEN_MINT_FAILED` and
  the caller's token is never used for the run.
- The composite model stage renews its own token while it waits (see below), so
  the model wait is not bounded by the TTL. When the model stage finishes it mints
  one last token and publishes it as the task output `token`; hosted stages after
  it bind `TAPIS_TOKEN` to that output instead of the submitted arg, so they get a
  full TTL whatever the wait. A run whose later stages outlast that TTL still needs
  the refresh broker follow-up (see
  `../docs/design/2026-10-28-svo-adapter-workflow-token-lifecycle.md`).
- Off by default. The mint contract is verified only for SUBSIDE on `portals`;
  confirm it against a sandbox run before enabling.

### Token keeper: tasks the engine starts late

Tapis Workflows can hold a dispatched task for hours before launching it (29 h
was observed on 2026-11-03). By then the per-run token in the task's args may
have expired, and the stage's own renewal cannot help because it needs a live
token. With `SVO_ADAPTER_RUN_TOKEN_KEEPER_ENABLED=true` the adapter also keeps
the current per-run token on the run row, encrypted, and the model task fetches
a live one from `POST /runs/{id}/token` when its baked-in token is expired or
close to expiry, and once more on any Tapis 401. The task never retries on 403,
and after a 401 on `/v3/jobs/submit` it looks for a job with its name before
submitting again, so a late start never duplicates a job.

- Requires `SVO_ADAPTER_RUN_TOKEN_ENABLED`, `SVO_ADAPTER_RUN_SIGNAL_SECRETS`,
  an https `SVO_ADAPTER_PUBLIC_URL`, and `SVO_ADAPTER_RUN_TOKEN_ENCRYPTION_KEYS`
  (comma-separated Fernet keys; the first encrypts, all decrypt, so rotate by
  prepending). A keeper that is on but unusable stops the service at startup.
- The fetch endpoint authenticates with a per-run HMAC credential in its own
  domain (`X-Run-Token-Credential` / `X-Run-Token-Expires`, derived from the
  signal secrets), rate-limited per run (`SVO_ADAPTER_RUN_TOKEN_FETCH_RATE_LIMIT`,
  default 10 per 10 min). It serves only `running`/`submitting` runs before
  `run_token_deadline_at` (dispatch + `SVO_ADAPTER_RUN_TOKEN_KEEPER_DEADLINE_SECONDS`,
  default 72 h); a stored token within the renewal margin is replaced by a fresh
  mint on the way out and the predecessor revoked, at most
  `SVO_ADAPTER_RUN_TOKEN_KEEPER_MAX_RENEWALS` (default 12) times per run.
- The stored token is revoked (`POST /v3/tokens/revoke`) and cleared when the
  run ends, is cancelled, passes its deadline, or cannot be decrypted.
- `SVO_ADAPTER_RUN_TOKEN_KEEPER_SWEEP_ENABLED=true` (default off) adds a
  background renewal in the poller loop for waits longer than one TTL.
- Provenance: `run.token.stored`, `run.token.fetched`, `run.token.renewed`,
  `run.token.renew_failed`, `run.token.refused`, `run.token.cleared`,
  `run.token.expired_unrenewed`. None carries a token.
- A flow's Tapis app step uses the keeper too (see `docs/api.md`, "A piece that runs as
  a Tapis app"): a flow with one is refused at plan and submit unless the keeper is
  configured, and there is no setting that turns that off.
- Needs the `1771300000035_adapter_workflow_run_token_keeper` migration. A task
  whose baked token has expired and that cannot fetch fails with
  `RUN_TOKEN_EXPIRED_BEFORE_START`.

### Secrets for model tasks

Design: `docs/design/2026-11-04-svo-adapter-secrets-store.md` (Phase A:
model-owner scope, admin-seeded). Operations (seed, rotate, revoke, incident
response, migration, error codes) are in the runbook
`docs/dev/runbooks/svo-adapter-secrets.md` in the DSO-Architecture repo; the
service reference is `docs/services/svo-adapter.md` in the same repo.

A configuration declares a secret as a catalog parameter with
`parameter_type = "secret"`: `label` is the secret name (`[a-z0-9_-]{1,64}`),
`has_accepted_values` lists one `field=ENV_KEY` entry per field, and
`usage_notes` may carry `source=owner_only` (the only value in Phase A, and the
default when absent). The owner's values are stored encrypted in `adapter.secret`
(migration `1771300000036_adapter_secret`), pinned to the configuration's Tapis
app id and version, and never returned by any API.

```
SVO_ADAPTER_SECRETS_ENCRYPTION_KEYS=<comma-separated Fernet keys; first encrypts>
```

A flow step bound to a runner's own secret also needs a key for its per-step fetch
credential and the address a step fetches from (see `docs/api.md`, "Using your secrets in
a flow"):

```
SVO_ADAPTER_STEP_SECRET_KEY=<random string; signs the per-step fetch credential>
SVO_ADAPTER_PUBLIC_URL=<this service's address as a Workflows task reaches it>
```

This ring is separate from the run-token keeper's. An empty ring fails closed:
seeding returns 503 `SECRETS_NOT_CONFIGURED`, and a composite run that declares
secrets is refused at submit.

- `PUT /admin/secrets` and `DELETE /admin/secrets` (header
  `X-Secrets-Admin-Secret`, checked in constant time against
  `SVO_ADAPTER_SECRETS_ADMIN_SECRET` only; there is no fallback to the Hasura or
  Ensemble Manager secrets, and an unset value answers 503
  `SECRETS_ADMIN_NOT_CONFIGURED`)
  store, replace and remove a model-owner secret and return metadata only. A PUT
  requires `acknowledged: true` and an `owner_username` equal to the
  configuration's owner. Use `scripts/seed_model_owner_secret.py`: values come
  from `SECRET_FIELD_<FIELD>` environment variables or a prompt, never argv.
- `POST /workflows/submit` for a composite run reads `model_task.configuration_id`,
  resolves each declared secret for the configuration's owner, and checks the
  app pin before the run row or run token exists, so a rejected submit queues
  nothing. The submitter's identity is not checked. A dry run reports
  `secrets: {bound, missing}` and never decrypts. Submit-time errors: 422
  `SECRET_REQUIRED` (with `missing`), 422 `SECRET_FIELDS_INCOMPLETE`, 422
  `SECRET_DECLARATION_INVALID`, 422 `SECRET_DECLARATION_MISMATCH`, 403
  `SECRET_APP_MISMATCH`, 503 `SIGNALS_REQUIRED`, 503 `SECRETS_NOT_CONFIGURED`.
  A `model_task` without `configuration_id` skips resolution unless it carries
  `required_secrets`, which is then 422 `SECRET_DECLARATION_MISMATCH`.
- `GET /runs/{run_id}/credentials` returns `{"env": {ENV_KEY: value}}` with
  `Cache-Control: no-store`. It is authorised by the run's signal token, has its
  own rate bucket (10 per run per 10 minutes, 429 `RUN_CREDENTIALS_RATE_LIMITED`),
  and is served only while the run is `running`/`submitting` with signals armed
  (409 `RUN_NOT_ACTIVE`). At most three issue attempts per run: an attempt counts
  once it passes the state checks, and the fourth returns 409
  `CREDENTIALS_EXHAUSTED`. A bound secret that was deleted gives 409
  `SECRET_REMOVED`; a replaced one serves the current version and the
  `issued` event records it. Other errors: 404 `RUN_CREDENTIAL_UNAVAILABLE`
  (no bound secrets), 401 `RUN_SIGNAL_REJECTED`, 503 `RUN_SIGNALS_DISABLED`,
  503 `SECRET_UNREADABLE`, 403 `SECRET_APP_MISMATCH`, 409
  `SECRET_FIELDS_INCOMPLETE`. Events (`adapter.secret_event`) and provenance
  (`run.credential.issued`) carry ids and names only.
- `_model_execution_code` in `app/tapis.py` fetches the env map just before
  `POST /v3/jobs/submit`, retrying 5xx, 429 and transport errors up to three
  times. Any other 4xx, or an empty response, ends the task with
  `SECRET_UNAVAILABLE`; it never continues without the secrets. The fetched
  values replace any `parameterSet.envVariables` entry with the same key, on a
  copy used only for the submit call. A user-supplied `earthdata-netrc` file
  input is dropped from that copy.
- `scripts/rotate_secrets.py` re-encrypts every row under the ring's first key.
  Dry run by default; `--apply` writes. Exits 1 when any row fails to decrypt or
  verify.
- Residual exposure: the Tapis job record contains the values and can be read by
  anyone who can read the job, including the submitting user. Use low-privilege,
  revocable project accounts.
- Not in Phase A: the startup check that every row decrypts (the rotate dry run
  covers it), and a retention job for `adapter.secret_event` (planned 13 months).

### How the model stage waits

Before submitting, the stage looks up a Tapis job with the same name (unique per
execution) and attaches to it if one exists and has not failed or been cancelled.
So when Tapis Workflows fails the task itself (for example a Kubernetes 504 while it
polls the task) the engine can retry it, up to `SVO_ADAPTER_MODEL_TASK_MAX_RETRIES`
(default 2), without submitting a duplicate model job.

The composite model stage submits the Tapis job and polls its status until the
job reaches a terminal state (FINISHED, FAILED, CANCELLED, ...). There is no poll
limit: queue time and runtime are bounded by Tapis, not by the workflow. When
`SVO_ADAPTER_RUN_TOKEN_ENABLED` is on, the stage mints a fresh token from the one
it holds (`POST /v3/tokens`, same TTL as the run token) in the last quarter of the
token's life, so a wait of any length keeps authenticating. A failed renewal is
retried every 30 seconds and the current token is used until Tapis rejects it
(`MODEL_PROVIDER_AUTH_FAILED`). Network errors, timeouts, HTTP 5xx and 429
while polling never end the stage: an outage says nothing about the job, so the
stage keeps asking, waiting 15 s, then 30 s, and so on up to 5 minutes between
tries, and back to the normal poll once Tapis answers. The stage ends only when
the job does (FINISHED, or FAILED/CANCELLED with Tapis's status), when Tapis
refuses the token (401 after a renewal, or 403), or when Tapis does not know the
job. A flow step that runs a Tapis app polls the same way, and also renews its
token from the token keeper when it is within five minutes of expiring. It ends by
handing the keeper's live token on as its `token` output, and every hosted step
after it takes that token instead of the run's starting `tapis_token`, which a
long queue outlives (the steps after a model stage take the model's token the same
way). The pipeline task's `max_exec_time` is
`SVO_ADAPTER_MODEL_TASK_MAX_EXEC_SECONDS` (default 172800).

## Running locally (demo mode)

The old bundled browser console has been removed; the DYNAMO web app replaces it.
`GET /` now returns a small JSON pointer (service name, `/docs`, `/health`).

**Demo mode** backs every Hasura call with an in-memory store so the API runs with
no Hasura/Postgres/Tapis:

```bash
cd svo-adapter-service
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
SVO_ADAPTER_DEMO_MODE=1 uvicorn app.main:app --reload --port 8090
# open http://localhost:8090/docs
```

Seed the SUBSIDE pipeline as `transform_spec`s with `POST /admin/seed-subside-werc`.
"Submit run" defaults to **dry-run** (registers + returns the pipeline definition
without triggering Tapis; no `workflows` grant needed). Headless equivalent:
`python tests/test_demo_api.py`. Without `SVO_ADAPTER_DEMO_MODE` the adapter reads
the registry from a live Hasura.

## Registering reusable ETL pieces

Register a transform through the
`POST /transform-specs` registry flow. A piece may include
Python source and an entrypoint for a lightweight inline Tapis/OWE `function` task,
or a `tapis_app_id`/version for a heavier `tapis_job`. Generated workflows can mix
both task types. The adapter stores the definition and materializes function tasks
inline when registering each generated pipeline; it never executes submitted Python
locally.

The service exposes `GET /etl/common-variables` for the canonical ETL/UI runtime
arg contract and accepted legacy aliases, and `GET /spatial/layers` for the
backend-owned spatial layer catalog. `GET /runtime-defaults` retains a compact
compatibility payload for the standalone UI and never returns `tapis_token`.
The React MINT UI consumes `/spatial/layers` through its `SVO_ADAPTER_API`
runtime setting. That catalog owns reusable ETL source metadata, including the
TWDB GMA, GCD, and county ArcGIS layers. The Framing map first uses geometries
registered in MINT's `/regions` workflow; when a layer has not been registered,
it falls back to querying the catalogued external GeoJSON/ArcGIS source. The
Region Editor accepts remote GeoJSON and ArcGIS FeatureServer/MapServer URLs so
new boundary sources can be registered without adding UI constants.

### Canonical ETL variable contract

New ETLs should declare canonical argument names in `env_from_args` and emit
canonical workflow arguments. Geometry/file mechanics are separate from semantic
scope: use `geometry_source_uri`, `geometry_source_type`, `geometry_layer`,
`geometry_filter_field`, `geometry_filter_value`, `geometry_crs`, and
`geometry_format` for sources, and `spatial_scope_type`, `spatial_scope_id`,
`spatial_scope_name`, and `spatial_resolution` for the meaning of the selected
area. Model inputs use `grid_uri`, `model_layer`, `stress_period`, and `timestep`.

`source_uri` remains the runtime/model input URI; it is not automatically treated
as a geometry source. Existing aliases such as `gma_boundary_uri`,
`location_file_uri`, `boundary_query_field`, `boundary_query_value`, `gma_id`,
`area_type`, `area`, `county_name`, `gcd_name`, `aquifer`, `layer`, and
`time_step` are normalized at ingress. Canonical values win when both forms are
present. `tapis_token` is injected at execution time and is runtime-only. The
default common-variable response omits runtime-only definitions; integrations
that need their metadata may request `?include_runtime=true`, which still never
returns a token value.

The DFC pieces that use both a GMA boundary and a second DFC-area boundary retain
`dfc_area_boundary_uri` as a compatibility-only second input; collapsing those
two URIs into one value would change the transform semantics.

Problem-framing recommendation calls may include an optional `spatial_conditions`
map using the same scope/resolution keys. The map is structured context for
recommendation requests and is kept separate from the free-text problem title.

### Bulk-register the checked-in ETL catalog

The checked-in transform manifests can be registered into the MINT Model Catalog
with the idempotent loader below. It is dry-run by default:

```bash
python3 scripts/register_existing_etl_pieces.py
python3 scripts/register_existing_etl_pieces.py \
  --apply \
  --endpoint https://mintdevgraphql.pods.portals.tapis.io/v1/graphql \
  --admin-secret "$HASURA_GRAPHQL_ADMIN_SECRET"
```

The loader registers one row per stable ETL ID, collapses identical shared
definitions, and fails on conflicting definitions instead of silently letting
one pipeline overwrite another.

## TWDB GAM archive catalog

Use `scripts/reconcile_twdb_gams.py` to audit the complete TWDB groundwater-model
download table against the live `twdb-gams` CKAN organization. It is dry-run by
default and requires `--apply --yes` plus CKAN/Tapis credentials for approved
writes. See [the reconciliation runbook](docs/twdb-gam-ckan-reconciliation.md)
for the evidence files, recovery log, and archive-versus-SVO metadata policy.

Use `scripts/reconcile_ckan_svos.py` for the reviewed TWDB SVO/spatial correction
set. It is also dry-run by default, pins every live package/resource identity and
expected prior value, and requires `--apply --yes` for writes:

```bash
python3 scripts/reconcile_ckan_svos.py --output /tmp/ckan-svo-audit
python3 scripts/reconcile_ckan_svos.py \
  --output /tmp/ckan-svo-apply \
  --credentials-file ../.env \
  --apply --yes
```

CKAN spatial coverage belongs on the dataset. SVO annotations belong on the
resource that provides them, including reviewed complete model archives. The
adapter keeps MODFLOW ZIP/ZIPX/7Z bundles as `zip`; only explicitly identified
shapefile bundles become `shapefile-zip`.

MODFLOW complete simulation archives should also carry the exact version label
for the model contract they support: `groundwater_model_modflow6_simulation_archive`,
`groundwater_model_modflow2000_simulation_archive`,
`groundwater_model_modflow2005_simulation_archive`, or
`groundwater_model_modflow96_simulation_archive`. A multi-version archive may
carry more than one label; retain the archive's reviewed contained-variable
annotations as well.
