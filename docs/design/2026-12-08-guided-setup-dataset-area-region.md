# Guided setup: use the dataset's own area as the region

Status: Implemented (revision 3, approved 2026-12-08). Not yet deployed; see Implementation notes.

Issue: [#523](https://github.com/mintproject/monorepo/issues/523) (walkthrough finding UX-10, 2026-12-07)

## Objective

When a dataset lies outside every listed region, Guided setup should offer the dataset's own
area, taken from its CKAN record, as an alternative region. Users should not have to claim a
false one. The note under the form should say only what was actually prefilled.

## User need

A user brought a dataset covering Brazil (W −73.31, S −31.59, E −29.75, N 0.77). Region is
required and no listed region overlaps Brazil, so they picked Texas to get past the form. From
then on the run was framed around Texas: the recommendations listed Cycles (Texas), Elm Fire and
TxDOT Road Elevation, and the sub-task's spatial boundary defaulted to Texas. The note under the
form said "Region and dates were prefilled" when only the dates were.

Regions come from two sources:

- **Official regions:** listed and curated.
- **Dataset areas:** the extent of a CKAN dataset the user can see.

Users do not supply arbitrary shapes in Guided setup.

## Scope

In scope: issue fixes 1 (honest note) and 4 (the dataset's area as an alternative region).

Not in scope:

- Making the region optional (issue fix 3). A dataset with **no** spatial coverage in CKAN still
  needs a listed region after this change. That is the case for many text corpora.
- Choosing the best overlapping listed region rather than the first (issue fix 2).
- User-drawn SUBSIDE AOIs in the shared lists:
  [mintproject/mint#531](https://github.com/mintproject/mint/issues/531).
- Boxes that cross the antimeridian. Such a dataset gets a box around the whole globe band, as it
  does today for the overlap check.
- The region pickers on `ProblemStatementsList` and the dataset upload page.

## Current code/system summary

Line numbers are from `develop` at 46653ea.

**Guided setup** ([GuidedModelSetup.tsx](../../ui-react/src/pages/modeling/GuidedModelSetup.tsx)):

- Regions come from `LIST_TOP_REGIONS` ([regions.ts](../../ui-react/src/graphql/queries/regions.ts)),
  every region with no parent.
- Selected datasets are read from CKAN with the user's token (`fetchDatasetDetail`, which calls
  `package_show`). Their extent is ckanext-spatial's `spatial` field (`packageSpatialValue` in
  [ckan.ts](../../ui-react/src/lib/datasets/ckan.ts)). CKAN accepts the Tapis token as a bearer
  credential.
- `regionForDatasetCoverage` (117) returns the first listed region whose box overlaps the union
  box of the selected datasets (`combinedDatasetCoverage`, 104), or nothing.
- `framingValid` (298) requires `regionId`, so **Find recommendations** stays disabled without one.
- `loadRecommendations` (312) sends `region_id`, `region_name` and `spatial_conditions` to the
  recommender, then searches datasets with the region's geometries.
- `confirmSetup` (386) writes `regionId` to the new problem statement, task and thread.
  `problem_statement.region_id` is `NOT NULL` and a foreign key to `region`; on task and
  thread it is nullable.
- The note (620) claimed the region was prefilled whenever a dataset was selected. **Fixed on
  this branch** (fix 1): it now names only the fields that were filled and says when no listed
  region overlaps or the dataset has no coverage.

**Regions** (`region`, `region_geometry`, `region_category`):

- Anonymous and `user` may read every region and geometry (`filter: {}`). No ordinary Hasura
  role may insert. `region.category_id` is a foreign key to `region_category`.
- Two server-side write paths exist:
  - **Curator imports.** `POST /v2.0.0/regions/import` in model-catalog-api
    ([region-import.ts](../../model-catalog-api/src/region-import.ts)), gated on the
    `region_curator` table ([2026-09-24-region-import-api.md](2026-09-24-region-import-api.md)).
  - **User-drawn SUBSIDE AOIs.** `POST /v1/regions` in the ensemble manager
    ([regionsService.ts](../../mint-ensemble-manager/src/api/api-v1/services/regionsService.ts),
    from [2026-11-05-subside-runs-through-dynamo.md](2026-11-05-subside-runs-through-dynamo.md)).
    - Any verified Tapis user may call it.
    - It canonicalises a Polygon and ids it `aoi-<sha256[:16]>`.
    - It refuses anything over 25° across.
    - It fixes the category to `subsidence_aoi`.
    - It inserts with `on_conflict … update_columns: []` using service credentials.
- The ensemble manager already has a CKAN client (`TACC_CKAN_Datacatalog.ts`). That client uses
  the service key, so it can read every dataset; this design does not use it to read the caller's
  datasets.

**Places that list `region` rows to everyone** (a new kind of region would show up in each):

| Query | File | Shown in |
|---|---|---|
| `LIST_TOP_REGIONS` | `ui-react/src/graphql/queries/regions.ts` | Guided setup and problem statement region pickers |
| `ListTopRegions`, `ListRegionCategories` | `ui-react/src/graphql/queries/regions.graphql` | Regions pages, region picker dialog, dataset upload |
| `LIST_BOUNDARY_SETS` and its counts | `ui-react/src/lib/boundary-sets.ts` | Sub-task spatial scope map: one layer per distinct (parent, category) pair |
| `region_aggregate` | `ui-react/src/graphql/queries/catalog-counts.ts` | Home page region count |

The model-catalog-api REST `/regions` list reads `modelcatalog_region`, a different table. No
mcp-suite tool lists regions.

**Recommender** (`semantic-search-service/main.py`, `recommendation_response`):

- `normalize_context` adds `region_name` to the text that is embedded. This is why "Texas"
  pulled in Texas models.
- `resolve_region_ids` plus `CONFIGURATION_FILTER_SQL` keep **only** model configurations linked
  to the region. A new region is linked to no model, so sending its id would return no models.
- The saved-statement path (`GET /problem-statements/{id}/recommendations`) reads
  `problem_statement.region_id` and the region's name from the database and goes through the
  same function.

**Sub-task** ([FramingStep.tsx](../../ui-react/src/pages/modeling/thread/wizard/FramingStep.tsx)):
the spatial boundary is `thread.region_id` and `thread.region.geometries`. A thread whose
region is a dataset area gets that box as its boundary with no change here.

## Proposed design

### 1. Schema: a `dataset_area` category and `region.source_dataset_id`

One migration:

- inserts `region_category (id 'dataset_area', name 'Dataset area')`;
- adds nullable `region.source_dataset_id text`: the CKAN package id (UUID) the area came from.
  It is set only for dataset areas, and no Hasura role gets it in its select columns.

The column records which dataset each area came from. It lets an operator find areas whose
dataset was deleted, and keeps private dataset ids out of anything users can read.

### 2. A `dataset_area` kind on the ensemble manager's `POST /v1/regions`

The existing endpoint gains an optional `kind`. Requests without it behave exactly as today, and
nothing in the AOI path changes.

- **Request:** `{ "kind": "dataset_area", "dataset_id": "<CKAN id or name>" }`. For this kind,
  the server ignores any `name`, `geojson`, `category_id` or `parent_region_id` in the body.
  `dataset_id` must be a non-empty string of at most 200 characters (422 `REGION_INVALID`).
- **Who:** the caller's token is verified as today (`usernameFromToken`).
- **Read the dataset as the caller:**
  - call CKAN `package_show` at the configured `data_catalog_api`, sending the **caller's**
    bearer token and the URL-encoded `dataset_id`;
  - never use the service key for this read, because it can see every private dataset;
  - if CKAN does not return the dataset to this caller, answer 404 "dataset not found or not
    visible to you", whether it is missing or private to someone else.
- **Extent:** the package's `spatial` field, or the `spatial` extra, parsed as GeoJSON. It is
  reduced to a box over every position, the same structural walk as `geoJsonBoundingBox` in
  `ui-react/src/lib/geo/bbox.ts`. No extent, or one that cannot be parsed, gives 422 "dataset has
  no spatial coverage".
- **Normalisation:**
  - round outward to 0.01°, flooring the minimums and ceiling the maximums;
  - widen a zero-width or zero-height box (a point dataset) to 0.01°;
  - clamp to the valid range;
  - build the rectangle Polygon and pass it through `canonicalizeGeometry` with an `idPrefix` of
    `dataset-area-` and **no 25° span cap**. The cap exists for SUBSIDE processing cost, and the
    Brazil box is about 43° wide.
- **Identity:** `id = 'dataset-area-' + first 16 hex of sha256(package UUID + normalised box)`.
  A CKAN name and its UUID map to the same area. If the dataset's extent is edited later, the
  new extent gets a new area, and statements already made keep the boundary they were made with.
- **Name:** the coordinates, for example `Dataset area (W −73.31, S −31.59, E −29.75, N 0.77)`.
  It is never the dataset title, which may be private. The Guided setup option shows the title
  from the user's own copy of the dataset.
- **Write:** `insertRegionIfAbsent` with these values, all set on the server:
  - category `dataset_area`, parent null;
  - `source_dataset_id` = the package UUID;
  - one geometry.

  After the insert, read the row back:
  - if its category is `dataset_area`, return `{ region_id, created }`;
  - if it is any other category, return a generic 409 ("region id conflict") that does not echo
    the category. Nothing is overwritten. The prefix makes this practically impossible (see
    section 3).
- **No per-user cap.** A caller can only make areas for datasets CKAN shows them, one per dataset
  extent. The number of rows is bounded by the catalog, not by requests.
- **Errors:** messages pass through only for 4xx errors the service raises itself, as today.
  Others are logged and reported generically. The log line records the username and region id,
  never the token.

### 3. Reserve the category and the id prefix in curator imports

`validateRegionImport` in model-catalog-api refuses `category_id: 'dataset_area'` and any region
id starting with `dataset-area-` (400). Only the ensemble manager can create dataset areas.

### 4. Hasura metadata

- `region`, anonymous select: filter
  `_or: [{category_id: {_is_null: true}}, {category_id: {_neq: dataset_area}}]`. Aggregates
  use the same filter.
- `region_geometry`, anonymous select: the same filter through the `region` relationship.
- The `user` role keeps reading every region, because signed-in users must still read the
  dataset area behind a problem statement or thread someone shared with them. Problem statements
  have no anonymous read, so nothing anonymous loses a region it needs.
- `source_dataset_id` is added to no role's columns.

The `_or` with `_is_null` is needed: `_neq` alone drops rows whose category is null.

### 5. Shared region lists leave dataset areas out

One exported `where` fragment, `SHARED_REGION_WHERE`, lives in
`ui-react/src/graphql/queries/regions.ts`. Every query in the table above uses it, and
`ListRegionCategories` skips the `dataset_area` category. Dataset areas then appear only through
the problem statement and thread that use them. The implementation checklist includes a fresh
search for region queries in `ui-react/src`, `mcp-suite` and `scripts`.

### 6. Recommender ignores dataset areas for filtering and text

In `recommendation_response`, read the request's region category on the same database
connection. If it is `dataset_area`, send no region filter and leave its name out of the embedded
text, on both the draft (`POST`) and saved-statement (`GET`) paths. Other regions, and unknown
ids, behave as today.

### 7. Guided setup

- **Options:** each selected dataset whose CKAN record has an extent adds one option at the top
  of the Region list: "Area of <dataset title> (W …, S …, E …, N …)". The option value is a
  sentinel holding the dataset id, which cannot collide with a region id. The listed regions
  follow. The union box of several datasets is no longer offered; each dataset is its own option.
- **Default:**
  - if a listed region overlaps the data, it stays prefilled as today, and the dataset area is
    an alternative;
  - if none overlaps and exactly one dataset has an extent, its area is prefilled. The note
    says: "No listed region overlaps the area of <title>, so its own area was selected.";
  - with several, nothing is prefilled and the note says to choose one.

  A line under the form notes that the area's coordinates are visible to other signed-in users.
- **Find recommendations** with a dataset area sends `region_id: null`, `region_name: null` and
  `spatial_conditions { spatial_scope_type: 'dataset', dataset_id, bbox: [xmin, ymin, xmax, ymax] }`.
  The recommender takes `spatial_conditions` as free-form metadata it echoes back, and nothing
  persists it. The dataset search uses the box as a Polygon.
- **Confirm** first calls `ensureDatasetAreaRegion(datasetId)`. This is a new function in
  `ui-react/src/lib/ensemble-manager.ts` using `ensembleManagerHeaders`. It then writes the
  returned `region_id` to the problem statement, task and thread.
  - If the call fails, the error is shown and nothing else is written.
  - If a later insert fails, the area row stays. That is harmless: the same dataset gives the
    same row next time.
- The area row is made only at confirm. An abandoned form leaves nothing behind, and
  recommendations do not depend on the ensemble manager being up.

## Files likely affected

- `graphql_engine/migrations/<timestamp>_dataset_area_regions/{up,down}.sql` (new)
- `graphql_engine/metadata/tables.yaml` (anonymous filters on `region`, `region_geometry`)
- `mint-ensemble-manager/src/api/api-v1/services/regionsService.ts`, `paths/regions.ts` (OpenAPI
  comment), a small CKAN `package_show` call that uses the caller's token, a region-by-id query,
  and their tests
- `model-catalog-api/src/region-import.ts` and its test (reservation only)
- `semantic-search-service/main.py`, `semantic-search-service/test_main.py`
- `ui-react/src/graphql/queries/regions.ts`, `regions.graphql`, `catalog-counts.ts`,
  `ui-react/src/lib/boundary-sets.ts`, `ui-react/src/lib/ensemble-manager.ts`,
  `ui-react/src/pages/modeling/GuidedModelSetup.tsx`, and their tests
- Generated GraphQL types where `.graphql` documents change (`npm run codegen`)

## API/schema changes

- `POST /v1/regions` (ensemble manager): new optional `kind: 'dataset_area'` with `dataset_id`,
  and 404 and 409 responses. Callers that send no `kind` see no change.
- New `region_category` row `dataset_area`. New nullable column `region.source_dataset_id`,
  not exposed to any Hasura role.
- Anonymous read of `region` and `region_geometry` narrows to exclude `dataset_area`.
- Curator imports refuse the `dataset_area` category and the `dataset-area-` id prefix.
- Recommender response shape is unchanged.

## Data flow

```
Guided setup (CKAN dataset with an extent; no listed region overlaps)
  -> Find recommendations: semantic-search  (region_id null, dataset bbox in spatial_conditions)
  -> Confirm:
       POST ensemble-manager /v1/regions  {kind: dataset_area, dataset_id}
         -> verify Tapis token
         -> CKAN package_show with the caller's token (404 if not visible)
         -> extent -> box -> normalise -> id = dataset-area-<hash(uuid, box)>
         -> insert if absent (category dataset_area, source_dataset_id)
       <- {region_id}
     -> Hasura (user JWT): insert problem_statement / task / thread with region_id
Sub-task framing -> thread.region = the dataset area -> spatial boundary = the box
```

## Risks and tradeoffs

- **What users can now write.** Before: users write only AOIs, through the ensemble manager.
  After: users also cause dataset areas to be written, but only for CKAN datasets they can
  see. The server takes the extent from CKAN, not from the request. Users cannot choose a dataset
  area's shape, name or category, and cannot edit or delete one.
- **Residual exposure.** Any signed-in user can list every `dataset_area` row through GraphQL
  by leaving out the UI filter. That shows the extents of datasets, private ones included, but
  not which dataset they came from or who made them. The repeat answer (`created: false`) also
  shows that someone already used a dataset. Anonymous users see none of this. Narrowing the
  `user` role would need Hasura to copy the problem statement sharing rules, so it is not
  proposed.
- **Every future region list must use `SHARED_REGION_WHERE`.** A new query that forgets it would
  list dataset areas. This is a convention, not a boundary.
- **New dependency.** The ensemble manager now reads CKAN with the caller's token. If CKAN is
  down, confirming with a dataset area fails with an error and writes nothing. Listed regions are
  unaffected.
- **Multi-part extents.** The server uses every position in the dataset's GeoJSON. The UI's
  `packageSpatialCoverage` keeps only the first ring, so for a MultiPolygon extent the box in the
  option label can be smaller than the stored area. The stored name shows the true box. Making
  the UI use the full geometry is a small follow-up.
- **Rounding.** Outward rounding to 0.01° can grow a box by up to about 1 km on each side.

## Alternatives considered

- **Take any box from the request, with a per-user cap and `created_by`** (revision 2).
  Replaced at the user's direction: regions are either official or come from CKAN. Reading the
  extent from CKAN removes arbitrary boxes, and with them the need for a cap.
- **A new endpoint in model-catalog-api** (revision 1). Rejected after architect review: the
  ensemble manager already has the user region path.
- **Store dataset areas as `subsidence_aoi` AOIs.** Rejected: they would show in every shared
  list, the 25° cap refuses large datasets, and SUBSIDE would treat them as its own.
- **Read the dataset with the ensemble manager's CKAN service key.** Rejected: the key can see
  every private dataset, so any user could make an area from anyone's private dataset id.
- **Give the `user` role insert on `region` again.** Rejected: it reverses the 2026-09-24
  decision.
- **Make the region optional (fix 3).** It solves the no-coverage case, but needs
  `problem_statement.region_id` to become nullable. It is separate work.

## Test plan

- **Ensemble manager (Jest)**, with CKAN mocked:
  - `package_show` is called with the caller's token, never the service key;
  - CKAN 403 or 404 gives 404, and nothing is written;
  - missing or unparseable `spatial` gives 422;
  - the extent comes from `spatial` and from the `spatial` extra;
  - outward rounding, minimum size and clamping;
  - a 43° extent is accepted while the 25° cap still applies to AOIs;
  - name and UUID give the same id, and an edited extent gives a new id;
  - category, parent and `source_dataset_id` are set by the server even when the body sends
    others;
  - a generic 409 for an existing id with another category;
  - a request without `kind` behaves exactly as before;
  - 401 without a valid token, and CKAN is not called.
- **model-catalog-api (Vitest):** curator import refuses `dataset_area` and the `dataset-area-`
  prefix.
- **semantic-search (pytest):** a `dataset_area` region adds no region filter and no name to the
  query text, on both paths. A listed region still filters as before.
- **ui-react (Vitest):**
  - one option per dataset with an extent, labelled with its title;
  - prefill when no region overlaps and there is one dataset; a listed region still wins when it
    overlaps; no prefill with several datasets;
  - recommendations are requested with `region_id: null` and the dataset's box;
  - confirm calls `ensureDatasetAreaRegion(datasetId)` and writes its id to the statement, task
    and thread;
  - a failed call writes nothing and shows the error;
  - every list query in the table uses `SHARED_REGION_WHERE`.
- **Fix 1** (already on this branch): only the filled fields are named; the no-overlap and
  no-coverage notes.
- **Metadata:** after `hasura metadata apply` locally, anonymous queries and aggregates return no
  `dataset_area` region; a `user` query by id does; no role can select `source_dataset_id`.
- **Dev check after deploy:** repeat the walkthrough with the Brazil dataset. Its area is
  prefilled, the recommendations are not Texas-framed, and the sub-task boundary is the box.
  Also confirm that another user cannot make an area from that dataset while it is private.

## Documentation plan

- The ensemble manager's OpenAPI comment in `paths/regions.ts`: the `kind`, `dataset_id`, 404
  and 409.
- A short addendum in `2026-09-24-region-import-api.md` and
  `2026-11-05-subside-runs-through-dynamo.md` pointing here.
- DSO-Architecture `docs/services/mint-platform.md`: the ensemble manager regions endpoint and
  its new CKAN read.

## Rollout/rollback plan

1. One branch and one draft PR for fixes 1 and 4 together.
2. No merge to `develop` (which deploys dev) until you say so for this PR. The merge applies
   the migration and metadata through the deploy's migration stage, which is a database change
   on dev.
3. The AOI path does not touch the new column, so SUBSIDE does not depend on the migration.
   Until the migration has run, confirming with a dataset area fails (unknown category), shows
   the error and writes nothing.
4. No new environment variable: the ensemble manager already has `data_catalog_api`.
5. Run the dev check in the test plan, then close #523.

**Rollback:** revert the PR. Existing dataset areas stay, because problem statements point at
them, and they remain readable. The down migration removes the category only when no region uses
it, and drops `source_dataset_id`.

**Cleanup query** (operator, by hand): delete `dataset_area` regions, and their geometries, that
no problem statement, task, thread or data slice references. `source_dataset_id` finds areas
whose dataset is gone.

## Open questions

1. **Ensemble manager tenants.** Dev sets no `MINTDEV_TAPIS_PUBLIC_KEY`, so the ensemble manager
   accepts a token from any of the 44 tenants `portals.tapis.io` lists. It applies to every
   endpoint, not only this one. Dataset areas also need CKAN to accept the token, which narrows
   this path. File a separate issue?

## Decisions

- 2026-12-08: the user chose issue fixes 1 and 4; fixes 2 and 3 are out of scope.
- 2026-12-08: fix 1 implemented on `fix/guided-setup-dataset-area` ahead of this spec, since it
  stands alone and was approved.
- 2026-12-08, architect review: use the ensemble manager's existing `POST /v1/regions`, not a new
  model-catalog-api endpoint. Lift the 25° cap for dataset areas only. Keep the anonymous filter,
  leave the `user` role unchanged, and keep normalisation on the server.
- 2026-12-08, security review, adopted and still applicable:
  - strict input validation;
  - category, parent and provenance hard-coded on the server;
  - a generic 409;
  - the category and id prefix reserved in curator imports;
  - the residual exposure stated;
  - a cleanup query.
- 2026-12-08, user:
  - a listed region that overlaps stays the default, and the dataset area is offered as an
    alternative;
  - regions are official or come from CKAN, so dataset areas are derived from the CKAN dataset;
    the per-user cap and `created_by` from revision 2 are dropped;
  - SUBSIDE AOIs in shared lists go to a separate issue (#531).

## User feedback / decisions

See Decisions (2026-12-08, user). Revision 3 approved by the user on 2026-12-08.

## Implementation notes

Built on `fix/guided-setup-dataset-area`. Migration `1771300000052_dataset_area_regions`.

**Deviations from the design:**

- `canonicalizeGeometry` takes `{ enforceSpanCap }` instead of an `idPrefix`. The dataset-area id
  is computed in the service from the package UUID and the box, as section 2 says, so the
  geometry function never builds it.
- A CKAN 401 (the catalog refused the caller's sign-in) answers 401 "The data catalog did not
  accept your sign-in". The design mapped only 403 and 404 (to 404).
- A `kind` other than `dataset_area`, including `null`, answers 422.
- The `.graphql` documents are unchanged, because changing them needs codegen against a live
  Hasura:
  - `ListTopRegions` has no callers, so it was left alone;
  - `ListRegionCategories` is filtered where it is used, through `withoutDatasetAreaCategory()`,
    in the region picker dialog, the dataset upload page and the Regions pages;
  - `ListSubRegions` and `ListRegionsByCategory` cannot reach a dataset area: dataset areas have
    no parent, and their category is filtered out.
- The dataset search receives the dataset area as a single Polygon. `toBoundingBox` in
  `src/lib/data-catalog.ts` reads it as GeoJSON.
- The dataset-area prefill waits for the region list to load, so an overlapping listed region
  still wins.
- The UI shows the ensemble manager's message with its existing prefix, for example
  "Ensemble manager returned 404: dataset not found or not visible to you".

**Checks run:**

| Area | Result |
|---|---|
| Ensemble manager | Full suite, 881 tests, passes (with `ENSEMBLE_MANAGER_CONFIG_FILE=src/config/config.json`); 55 of them are region tests. `tsc`, eslint and prettier are clean. |
| ui-react | Full suite, 2039 tests, passes on a clean `npm ci`. `tsc -b` is clean, eslint has 0 errors, prettier is clean. |
| model-catalog-api | Region import tests, 17, pass. `tsc` is clean. |
| semantic-search | Contract tests: every new and changed test passes. `test_model_configuration_search_returns_inverse_context` fails the same way on `develop`. |
| Migration | Up and down checked on a throwaway PostGIS 14. Down keeps the category while a dataset area exists. |

**Not yet checked:**

- applying the Hasura metadata (`hasura metadata apply`) to a live server, and the anonymous and
  user queries in the test plan;
- the dev walkthrough.

Both come after the merge, which needs your go-ahead.
