"""Service configuration.

All metadata reads/writes go through Hasura GraphQL — this service does NOT
open its own PostgreSQL connection. The only DB-ish config it needs is the
Hasura endpoint + auth.
"""
from __future__ import annotations

import re
from pathlib import Path

from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# …/modflow-suite (app/ -> svo-adapter-service/ -> monorepo/ -> modflow-suite/)
# In container, file is at /app/app/config.py, so parents[3] would be IndexError
try:
    _REPO = Path(__file__).resolve().parents[3]
except IndexError:
    _REPO = Path("/app")  # Fallback for container environment

# Canonical monorepo root used by sibling modules (ntgam, qaqc, etc.)
REPO_ROOT = _REPO


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="SVO_ADAPTER_", env_file=".env")

    # Hasura GraphQL endpoint (same Hasura that fronts the model catalog).
    hasura_graphql_url: str = "http://localhost:8080/v1/graphql"
    # Admin secret is used ONLY for reads / system writes. User-initiated writes
    # forward the caller's JWT instead (see hasura.HasuraClient).
    hasura_admin_secret: str | None = None
    # Shared server-to-server secret for Ensemble Manager-owned model-output
    # registration and deferred-plan binding. Never expose this to the UI. It is
    # its own credential: it never falls back to the Hasura admin secret. Unset,
    # every route that needs it answers 503.
    internal_service_secret: str | None = None
    # Browser origins allowed to call this service directly (CORS), comma-separated.
    # Empty = none: the web app reaches the adapter through the Ensemble Manager.
    cors_origins: str = ""
    # Front door: user routes are reachable only through the Ensemble Manager or the
    # catalog API, which send internal_service_secret together with the user's own
    # token. Off = today's behaviour. Tapis-task callbacks, operator routes and the
    # public reference reads stay reachable (see main._FRONT_DOOR_OPEN).
    require_front_door: bool = False
    # Dedicated credential for /admin/secrets (never the Hasura or EM secret).
    secrets_admin_secret: str | None = None
    # Operator credential for the other /admin/* routes and POST /transform-specs,
    # which write the shared registry with the Hasura admin secret. Sent as
    # X-Admin-Secret. Unset = those routes answer 503 (demo mode excepted).
    admin_route_secret: str | None = None
    # Read the transform registry with the caller's own Hasura identity, so a
    # caller sees only public pieces, shared pieces and their own. Off = every
    # caller sees every piece (the admin-secret read). Turn on only once Hasura's
    # session user is confirmed to be the Tapis username.
    registry_user_scoped: bool = False
    # Let Python source stored with a piece run as a function task. Off = such
    # pieces are left out of planning and a plan that carries stored source is
    # refused at submit. Built-in pieces are unaffected either way.
    stored_source_enabled: bool = False
    # Time limit for a main function step that runs stored source. Without one
    # Tapis Workflows applies its own default of an hour.
    stored_source_max_exec_seconds: int = 600
    # A flow input that takes a collection: how many resources a plan may name, and
    # the most bytes the gather task copies for one collection (it stops the moment
    # the running total passes this; it does not trust a Content-Length).
    flow_collection_max_resources: int = 500
    flow_collection_max_bytes: int = 5 * 1024 ** 3
    # Tapis systems a collection's files may be read from, comma-separated. Empty:
    # none. A gather task reads with the runner's token, and the list of files
    # comes from a thread that others may be able to edit, so a tapis:// location
    # would let them have the runner's own files copied into a run.
    flow_collection_tapis_systems: str = ""
    # The longest one file of a collection may take to arrive, in seconds.
    flow_collection_resource_seconds: int = 1800
    # What a flow's author may raise a collection's limits to, per input, in the flow
    # row's ``thread_bindings.collection_limits`` (design:
    # docs/design/2026-12-02-transcription-flow-step.md, 2c). A flow that asks for more
    # is refused when it is planned. A runner cannot set either limit.
    flow_collection_max_bytes_cap: int = 20 * 1024 ** 3
    # Per try, and never above half the gather task's own 6 h limit (a retry must still fit).
    flow_collection_resource_seconds_cap: int = 2 * 3600
    # One file is fetched up to this many times (a 429, a 5xx or a network error is
    # tried again), waiting ``backoff`` seconds, doubled each time and never more than
    # the cap. A file the server can resume (an ETag or Last-Modified, and Range) is
    # carried on from what arrived rather than fetched again from the start.
    flow_collection_resource_tries: int = 5
    flow_collection_retry_backoff_seconds: float = 2
    flow_collection_retry_backoff_cap_seconds: float = 60
    flow_collection_resume_enabled: bool = True
    # A run's files and bytes, over all its collections (the sum of each collection's
    # byte limit is what is counted, since a gather stops at it). A run above either is
    # refused when it is planned and again when it is submitted: it needs approval. 0 = no cap.
    # A Tapis app step's per-run ``maxMinutes`` (a piece that maps one of its settings to it) may not
    # exceed this; the app's own limit still applies on top.
    app_piece_max_minutes_cap: int = 2880
    flow_run_max_files: int = 500
    flow_run_max_bytes: int = 20 * 1024 ** 3
    # Hold each collection to the dataset the thread bound to it: the plan names the
    # catalog dataset, and every file must be one of that dataset's resources. Off: a
    # plan's list is taken as it comes (checked for form only).
    flow_collection_bind_to_dataset: bool = False
    # The catalog's host name (e.g. ckan.tacc.utexas.edu). A gather task sends the
    # runner's token, as a bearer credential, to this host and no other, so it can
    # read private catalog files. Empty disables it.
    flow_collection_catalog_host: str = ""
    # A flow may stop after a step for the user to edit a file (design:
    # docs/design/2026-11-20-flow-pause-for-edit.md). Off by default: with it off a
    # flow runs through its pause as it always did, and no run can be resumed.
    flow_pause_enabled: bool = False
    # A graph of flows is planned as one pipeline: the most steps all its nodes may have together,
    # and how long a run whose nodes have all finished may stay "running" before the poller closes it.
    graph_max_steps: int = 48
    graph_finish_grace_seconds: int = 300
    # Tapis systems a node of a graph run may report an output location on (comma list; empty: any).
    graph_output_tapis_systems: str = ""
    # Write each node's identity at submit and reuse a node an earlier run completed (graph_reuse).
    # Off: every node runs and no identity is written.
    graph_reuse_enabled: bool = True
    # Edits of node outputs a graph plan may carry (the files that stand in for an output), and the
    # most seconds all their fingerprints together may take at plan (a slow answer counts as unknown).
    graph_max_edits: int = 8
    graph_edit_fingerprint_timeout_seconds: float = 20.0
    # The largest edited file a resume accepts, in bytes. The gather step that
    # fetches it holds to this, and counts the bytes itself.
    flow_edit_max_bytes: int = 5 * 1024 * 1024
    # A run left paused this long is cancelled by the sweep, in days.
    flow_pause_max_days: int = 14

    # Tapis Workflows. Submission emulates SUBSIDE's manager so adapter-generated
    # pipelines are interchangeable with SUBSIDE's: same pipeline shape, registered
    # into a Workflows group, run via client.workflows.runPipeline(...).
    tapis_base_url: str = "https://portals.tapis.io"
    tapis_tenant: str | None = None
    # Bearer token used to register + run pipelines. Per-request callers should
    # forward their own token instead (see main.submit_workflow); this is the
    # service-level fallback for unattended runs.
    tapis_token: str | None = None
    # Swap the caller's token in workflow args for a bounded per-run token so a
    # long run survives UI-token expiry. Off by default; TTL is clamped to min/max.
    run_token_enabled: bool = False
    run_token_ttl_seconds: int = 43200
    run_token_ttl_min_seconds: int = 900
    run_token_ttl_max_seconds: int = 172800
    run_token_target_prefix: str = "svo-adapter-run"
    # Token keeper (design: docs/design/2026-10-28-svo-adapter-workflow-token-lifecycle.md,
    # rev 2). The per-run token is also stored encrypted on the run row so a
    # model task that the Workflows engine starts hours late (after the token
    # in its args has expired) can fetch a live one from POST /runs/{id}/token,
    # authenticated by a per-run HMAC credential. Off by default; requires
    # run_token_enabled, run signals and at least one Fernet key.
    run_token_keeper_enabled: bool = False
    # Comma-separated Fernet keys; the first encrypts, every key decrypts, so a
    # rotation keeps in-flight runs readable. Generate with Fernet.generate_key().
    run_token_encryption_keys: str = ""
    # Optional background renewal: mint a successor before the stored token
    # expires so the keeper covers waits longer than one TTL. Off by default;
    # the fetch endpoint already mints on demand when the stored token is close
    # to expiry.
    run_token_keeper_sweep_enabled: bool = False
    # Hard stop, measured from dispatch: after this the keeper neither serves nor
    # renews and the stored token is cleared. Bounds a run the poller never sees
    # end. 72 h = the model task's 48 h ceiling plus a day of engine delay.
    run_token_keeper_deadline_seconds: int = 259200
    # Successor mints per run (fetch + sweep), a second bound on a stuck run.
    run_token_keeper_max_renewals: int = 12
    # Fetches per run per 10 minutes; a task fetches once at start and once per 401.
    run_token_fetch_rate_limit: int = 10
    # Ceiling on the composite model task's pipeline max_exec_time. The task polls
    # until the Tapis job is terminal (renewing its token as it goes), so this only
    # needs to exceed the longest expected queue wait plus runtime.
    model_task_max_exec_seconds: int = 172800
    model_task_max_retries: int = 2
    # Workflows group the generated pipeline is registered into + run from.
    tapis_workflow_group: str = "adapter-ops"
    # Owner placeholder Tapis fills in at registration (matches SUBSIDE's YAML).
    tapis_workflow_owner: str = "${apiUserId}"
    # Default Tapis execution system for tapis_job tasks (override per registry).
    tapis_exec_system: str = "ls6"
    # Keep adapter workflows aligned with Ensemble Manager's Tapis job runs.
    # Deployments may override this without changing the plan contract.
    tapis_allocation: str = "PT2050-DataX"
    # Who a user asks for access to the allocation and the execution system; shown
    # by GET /run-prerequisites when the system refuses their login.
    support_contact: str = "dso@tacc.utexas.edu"

    # Workspace setup (#524 part 2): POST /run-prerequisites/scratch-folder submits the
    # app below as the user on tapis_exec_system, reads their scratch folder off the job
    # and cancels it. Off until a deployment turns it on (a dev deploy is image-only, so
    # the switch is set on the pod by hand). The app's owner, image and queue are checked
    # against these before every submit; see deploy/tapis/apps/dynamo-scratch-setup.json.
    scratch_setup_enabled: bool = False
    scratch_setup_app_id: str = "dynamo-scratch-setup"
    scratch_setup_app_version: str = "0.1.0"
    scratch_setup_app_owner: str = "tasclient_dsso"
    scratch_setup_image: str = (
        "docker://busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662")
    scratch_setup_queue: str = "development"
    # One budget for the submit and reading the folder off the job, below the request
    # timeouts in front of the adapter.
    scratch_setup_deadline_seconds: float = 20.0
    # How long a user waits to try again after a setup that failed or was refused.
    scratch_setup_cooldown_seconds: int = 600
    # How long a learned scratch folder is trusted before the job search runs again.
    scratch_root_ttl_seconds: int = 86400

    request_timeout_seconds: float = 30.0

    # Background polling: how often (seconds) to check Tapis run status for
    # adapter_workflow_run rows in "running"/"submitting" state.
    # Set to 0 to disable polling even when tapis_token is configured.
    poll_interval_seconds: int = 60
    # Also sync status for Ensemble-Manager-owned runs (those with an
    # execution_id), so a run no one is viewing still reaches a terminal state.
    # The service token must be able to read the run in the Workflows group
    # (add its account to the group); when it cannot, the run is left untouched.
    # Status only: output registration stays with Ensemble Manager.
    # Set SVO_ADAPTER_POLL_COORDINATOR_RUNS=0 to restore the old skip.
    poll_coordinator_runs: bool = True

    # Run signals (see run_state.py): the composite model task posts
    # started / job_submitted / finished back to POST /runs/{id}/signal,
    # authenticated by a per-run HMAC token derived from these secrets.
    # Comma-separated so a rotation keeps the previous secret valid while
    # in-flight pipelines (up to ~48 h) still carry tokens made from it.
    # Empty disables signalling, arming and the staleness sweep.
    run_signal_secrets: str = ""
    # Public base URL of this service as the Workflows executor reaches it.
    # Built from config only, never from a plan or a request, so a signal
    # token can never be sent to a caller-chosen host. The deploy tooling and
    # docs call it SVO_ADAPTER_PUBLIC_URL; the field name would otherwise map
    # to SVO_ADAPTER_PUBLIC_BASE_URL, so accept both (the first wins).
    public_base_url: str = Field(
        "", validation_alias=AliasChoices("SVO_ADAPTER_PUBLIC_URL", "SVO_ADAPTER_PUBLIC_BASE_URL"))
    # Staleness sweep: an armed run with no signal this long after dispatch,
    # or with `started` but no `job_submitted` this long after it started,
    # gets health=stalled. Status is never changed by the sweep. 0 disables.
    stall_after_seconds: int = 900
    stall_after_started_seconds: int = 300
    # Tapis usernames allowed to cancel runs they did not submit.
    cancel_admins: str = ""

    # Secrets store (app/secrets.py): comma-separated Fernet keys for adapter.secret.
    # A dedicated ring, independent of the run-token keeper's; the first key
    # encrypts, every key decrypts. Empty makes the feature fail closed (503).
    secrets_encryption_keys: str = ""
    # Key for the per-step fetch credential of a flow step bound to a runner's own
    # secret (app/step_secrets.py): an HMAC over the run, the step and the secrets
    # bound to it. Required when a run binds any secret (503 STEP_SECRETS_NOT_CONFIGURED
    # otherwise), together with public_base_url, which tells the step where to fetch.
    step_secret_key: str = ""

    # Output-side publication (design 2026-11-05-output-publish-etl.md): a run may
    # publish its outputs to CKAN + STAC through a registered catalog_register
    # piece. Off until enabled; when off the piece fails closed. The collection and
    # organisation allow-lists are comma-separated and checked at plan time and again
    # at submit (plans are immutable, args are not). Dev defaults only; production
    # sets subsidence-rates and stac-datasets explicitly.
    publish_enabled: bool = False
    publish_allowed_collections: str = "subsidence-rates-dev"
    # Production allows "stac-datasets" (where the existing subsidence-rates datasets live).
    publish_allowed_orgs: str = "dso-internal"
    publish_default_org: str = "dso-internal"
    publish_default_collection: str = "subsidence-rates-dev"
    # CKAN the publish task writes to and the can_publish precheck reads. Kept apart
    # from ckan_url (the NTGAM sampling CKAN, a localhost default). The STAC API is
    # stac_api_url.
    publish_ckan_url: str = "https://ckan.tacc.utexas.edu"
    # Ceiling on the publish task's max_exec_time; it downloads, uploads and
    # upserts the whole product set.
    publish_max_exec_seconds: int = 1800
    # stac-platform is installed by the task at this exact commit; never a branch.
    stac_platform_ref: str = "9e61fce6e534c84062cc0e742310a30d83cab4d7"

    @property
    def run_signal_secret_list(self) -> list[str]:
        return [s.strip() for s in self.run_signal_secrets.split(",") if s.strip()]

    @field_validator("stac_platform_ref")
    @classmethod
    def _stac_platform_ref_is_a_commit(cls, value: str) -> str:
        # A branch or short ref can move; the publish task installs exactly one commit.
        if not re.fullmatch(r"[0-9a-f]{40}", value):
            raise ValueError("SVO_ADAPTER_STAC_PLATFORM_REF must be a full 40-character commit SHA")
        return value

    @property
    def publish_allowed_collection_list(self) -> list[str]:
        return [s.strip() for s in self.publish_allowed_collections.split(",") if s.strip()]

    @property
    def publish_allowed_org_list(self) -> list[str]:
        return [s.strip() for s in self.publish_allowed_orgs.split(",") if s.strip()]

    @property
    def cancel_admin_list(self) -> list[str]:
        return [s.strip() for s in self.cancel_admins.split(",") if s.strip()]

    @property
    def cors_origin_list(self) -> list[str]:
        return [s.strip() for s in self.cors_origins.split(",") if s.strip()]

    @property
    def secrets_encryption_key_list(self) -> list[str]:
        return [s.strip() for s in self.secrets_encryption_keys.split(",") if s.strip()]

    @property
    def run_token_encryption_key_list(self) -> list[str]:
        return [s.strip() for s in self.run_token_encryption_keys.split(",") if s.strip()]

    # Demo mode: serve the bundled standalone UI and back every Hasura call with an
    # in-process in-memory store, so the whole flow (register pieces -> readiness ->
    # plan -> generate -> submit dry-run) runs with NO Hasura/Postgres/Tapis. Never
    # enable in production. Set SVO_ADAPTER_DEMO_MODE=1.
    demo_mode: bool = False

    # MINT catalog sync: pull ModelConfiguration entries from the MINT model-catalog
    # REST API and upsert them into adapter.transform_spec. MINT is the sole source
    # of truth — no hand-created specs coexist.
    mint_catalog_base_url: str = "http://localhost:3000"
    # Run one sync at startup (non-blocking, background). Set to True in prod once
    # common transforms are registered in MINT.
    mint_sync_on_startup: bool = False
    # CKAN → data_object sync: pull resources with mint_standard_variables from CKAN
    # and upsert them as adapter data objects. Runs once at startup when True.
    ckan_sync_on_startup: bool = False
    # Limit CKAN sync to a specific organization slug (empty = all orgs).
    ckan_sync_org: str = ""

    # Tapis Abaco actor ID for the dso-geo GDAL/MODFLOW actor (mcp-suite/servers/geo).
    # Register with mcp-suite/servers/geo/register-actor.sh; set via SVO_ADAPTER_GEO_ACTOR_ID.
    geo_actor_id: str = ""
    # The geo_toolkit built-in step (design: docs/design/2026-12-12-geospatial-toolkit.md).
    # It calls the toolkit actor with the same helper the DFC steps use, but the actor
    # works on whole files, so the step may wait longer. A step's own WAIT_SECONDS constant
    # is held to the ceiling; its task is given the wait plus a margin as its time limit.
    # The toolkit has its own actor (not geo_actor_id's): SVO_ADAPTER_GEO_TOOLKIT_ACTOR_ID.
    geo_toolkit_actor_id: str = ""
    geo_toolkit_wait_ceiling_seconds: int = 1800
    geo_toolkit_poll_seconds: int = 10
    geo_toolkit_exec_margin_seconds: int = 300

    # Default spatial layers surfaced to the local ETL UI so users can pick from
    # known monorepo-backed references without pasting raw URLs.
    gma_boundary_layer_uri: str = (
        "https://services1.arcgis.com/7DRakJXKPEhwv0fM/arcgis/rest/services/"
        "Z_Statewide_gdb/FeatureServer/4"
    )
    gcd_boundary_layer_uri: str = (
        "https://services.twdb.texas.gov/arcgis/rest/services/Base/"
        "GroundWaterConservationDistricts/MapServer/0"
    )
    county_boundary_layer_uri: str = (
        "https://services.twdb.texas.gov/arcgis/rest/services/PWS/"
        "Texas_Counties_FIPS/FeatureServer/0"
    )

    # --- NTGAM location->forecast tab (Phase 2/3) ----------------------------
    # Local CKAN holding the registered NTGAM resources (heads sampled for water
    # levels). Token is needed to download private (mint_dataset) resources.
    ckan_url: str = "http://localhost:5001"
    ckan_token: str | None = None
    # MINT model catalog Hasura: the forecast ModelConfiguration + its parameter
    # *defaults* live here. The scenario's scalar config is read from these defaults
    # (overridable) so NO values are hardcoded in the service or the UI.
    mint_hasura_url: str = "http://localhost:8080/v1/graphql"
    mint_admin_secret: str = "localdev"
    # The registered forecast config whose parameter defaults seed the scenario.
    forecast_config_id: str = "subside-forecast-cfg"
    # CKAN dataset holding the NTGAM head rasters.
    ntgam_waterlevels_dataset: str = "ntgam-water-levels"
    # SUBSIDE STAC API: the subside-context collection catalogs the authoritative
    # context services (TWDB well-reports + aquifer FeatureServers, …) that the
    # forecast queries on-demand by location (aquifer detect, nearest well).
    stac_api_url: str = "https://stacapi.pods.portals.tapis.io/api/v1"
    # To RUN the forecast we shell out to the SUBSIDE venv (which vendors the
    # screening model + numpy/pandas); the adapter venv stays light on purpose.
    subside_python: str = str(_REPO / "subside" / ".venv" / "bin" / "python")
    subside_dir: str = str(_REPO / "subside")


settings = Settings()
