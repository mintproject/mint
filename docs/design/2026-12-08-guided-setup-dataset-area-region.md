# Guided setup: use the dataset's own area as the region

Status: In Review (revision 2, after architect and security review)

Issue: [#523](https://github.com/mintproject/monorepo/issues/523) (walkthrough finding UX-10, 2026-12-07)

## Objective

When a dataset lies outside every listed region, Guided setup should offer the dataset's own
bounding box as the region instead of forcing the user to claim a false one. The note under
the form should say only what was actually prefilled.

## User need

A user brought a dataset covering Brazil (W −73.31, S −31.59, E −29.75, N 0.77). Region is
required and no listed region overlaps Brazil, so they picked Texas to get past the form. From
then on the run was framed around Texas: the recommendations listed Cycles (Texas), Elm Fire and
TxDOT Road Elevation, and the sub-task's spatial boundary defaulted to Texas. The note under the
form said "Region and dates were prefilled" when only the dates were.

Any dataset outside the listed regions hits this. The user needs a truthful region they can
choose in one step, without a curator adding a region first.

## Scope

In scope: issue fixes 1 (honest note) and 4 (the dataset's box as the region).

Not in scope:

- Making the region optional (issue fix 3). A dataset with **no** spatial coverage still needs
  a listed region after this change. That is the case for many text corpora.
- Choosing the best overlapping listed region rather than the first (issue fix 2).
- Hiding user-drawn SUBSIDE AOIs from the shared lists. They already appear there; see open
  question 3.
- Boxes that cross the antimeridian. The UI already reduces coverage to one min/max box, so such
  a dataset gets a box around the whole globe band, as it does today for the overlap check.
- The region pickers on `ProblemStatementsList` and the dataset upload page.

## Current code/system summary

Line numbers are from `develop` at 46653ea.

**Guided setup** ([GuidedModelSetup.tsx](../../ui-react/src/pages/modeling/GuidedModelSetup.tsx)):

- Regions come from `LIST_TOP_REGIONS` ([regions.ts](../../ui-react/src/graphql/queries/regions.ts)),
  every region with no parent.
- `regionForDatasetCoverage` (117) returns the first listed region whose box overlaps the union
  box of the selected datasets (`combinedDatasetCoverage`, 104), or nothing.
- `framingValid` (298) requires `regionId`, so **Find recommendations** stays disabled without one.
- `loadRecommendations` (312) sends `region_id`, `region_name` and
  `spatial_conditions { spatial_scope_type: 'custom', spatial_scope_id: regionId }` to the
  recommender, then searches datasets with the region's geometries.
- `confirmSetup` (386) writes `regionId` to the new problem statement, task and thread.
  `problem_statement.region_id` is `NOT NULL` and a foreign key to `region`; on task and
  thread it is nullable.
- The note (620) claimed the region was prefilled whenever a dataset was selected. **Fixed on
  this branch** (fix 1): it now names only the fields that were filled and says when no listed
  region overlaps or the dataset has no coverage.

**Regions** (`region`, `region_geometry`, `region_category`):

- Anonymous and `user` may read every region and geometry (`filter: {}`). No ordinary Hasura
  role may insert.
- Two server-side write paths exist:
  - **Curator imports.** `POST /v2.0.0/regions/import` in model-catalog-api
    ([region-import.ts](../../model-catalog-api/src/region-import.ts)), gated on the
    `region_curator` table ([2026-09-24-region-import-api.md](2026-09-24-region-import-api.md)).
    It takes any category, parent, name and GeoJSON.
  - **User-drawn AOIs.** `POST /v1/regions` in the ensemble manager
    ([regionsService.ts](../../mint-ensemble-manager/src/api/api-v1/services/regionsService.ts),
    from [2026-11-05-subside-runs-through-dynamo.md](2026-11-05-subside-runs-through-dynamo.md)).
    Any caller with a verified Tapis token may use it. It canonicalises a Polygon or
    MultiPolygon, ids it `aoi-<sha256[:16]>`, refuses anything wider than 25°
    (`REGION_MAX_SPAN_DEGREES`), fixes the category to `subsidence_aoi` with no parent, and
    inserts with `on_conflict … update_columns: []` using service credentials. The caller
    chooses the name. The SUBSIDE UI calls it (`subside/ui/src/lib/dynamoApi.js:180`).
- So "no ordinary user writes regions" was already narrowed in November: users write AOIs
  through the ensemble manager. These AOIs are top level and show in the shared lists; the
  walkthrough user saw "the SUBSIDE AOIs" in the Region list.

**Places that list `region` rows to everyone** (a new kind of region would show up in each):

| Query | File | Shown in |
|---|---|---|
| `LIST_TOP_REGIONS` | `ui-react/src/graphql/queries/regions.ts` | Guided setup and problem statement region pickers |
| `ListTopRegions`, `ListRegionCategories` | `ui-react/src/graphql/queries/regions.graphql` | Regions pages, region picker dialog, dataset upload |
| `LIST_BOUNDARY_SETS` and its counts | `ui-react/src/lib/boundary-sets.ts` | Sub-task spatial scope map: one layer per distinct (parent, category) pair |
| `region_aggregate` | `ui-react/src/graphql/queries/catalog-counts.ts` | Home page region count |

The model-catalog-api REST `/regions` list reads `modelcatalog_region`, a different table, so it
is unaffected. No mcp-suite tool lists regions.

**Recommender** (`semantic-search-service/main.py`, `recommendation_response`):

- `normalize_context` adds `region_name` to the text that is embedded. This is why "Texas"
  pulled in Texas models.
- `resolve_region_ids` plus `CONFIGURATION_FILTER_SQL` keep **only** model configurations linked
  to the region (`modelcatalog_configuration_region` or `has_region`). A new region is linked to
  no model, so sending its id would return no models at all.
- The saved-statement path (`GET /problem-statements/{id}/recommendations`) reads
  `problem_statement.region_id` and the region's name from the database and goes through the
  same function.

**Sub-task** ([FramingStep.tsx](../../ui-react/src/pages/modeling/thread/wizard/FramingStep.tsx)):
the spatial boundary is `thread.region_id` and `thread.region.geometries`. A thread whose
region is the dataset's box therefore gets that box as its boundary with no change here.

## Proposed design

### 1. Schema: a `dataset_area` category and `region.created_by`

One migration:

- inserts `region_category (id 'dataset_area', name 'Dataset area')`;
- adds nullable `region.created_by text` and an index on `(created_by, category_id)`.

The ensemble manager sets `created_by` to the verified username on every region it writes,
both AOIs and dataset areas. No Hasura role gets `created_by` in its select columns, so who
drew which area stays private. The column allows abuse attribution, the per-user cap (section 2)
and cleanup.

### 2. A `dataset_area` kind on the ensemble manager's `POST /v1/regions`

The existing endpoint gains an optional `kind`. Without it, the AOI behaviour is unchanged
except that `created_by` is now recorded.

- **Request:** `{ "kind": "dataset_area", "bbox": { "xmin": …, "ymin": …, "xmax": …, "ymax": … } }`.
  For this kind, the server ignores any `name`, `geojson`, `category_id` or `parent_region_id` in
  the body.
- **Validation (422 `REGION_INVALID`):**
  - `bbox` has exactly the four keys, each a finite JSON number (numeric strings are refused);
  - longitudes in [−180, 180], latitudes in [−90, 90];
  - `xmin ≤ xmax`, `ymin ≤ ymax`.

  The existing body-parser limit (100 kB) bounds the request.
- **Normalisation, in one place (the server):**
  - round outward to 0.01°, flooring the minimums and ceiling the maximums;
  - widen a zero-width or zero-height box (a point on a grid line) to 0.01°;
  - clamp to the valid range;
  - build the rectangle Polygon and pass it through `canonicalizeGeometry`. That call gets an
    `idPrefix` of `dataset-area-` and **no 25° span cap**, which exists for SUBSIDE processing
    cost; dataset areas trigger no processing. The Brazil box is about 43° wide.
- **Name:** generated by the server from the normalised box, for example
  `Dataset area (W −73.31, S −31.59, E −29.75, N 0.77)`. It is never the dataset's title,
  which may be private.
- **Write:**
  1. Read `region_by_pk(id)`.
  2. If the row exists with category `dataset_area`, return `{ region_id, created: false }`.
  3. If it exists with any other category, return a generic 409 ("region id conflict"). The
     message does not echo the other category, and nothing is overwritten. The prefix makes this
     practically impossible (see section 3).
  4. If it does not exist, count the caller's existing dataset areas (`created_by` = caller,
     category `dataset_area`). At or above `REGION_DATASET_AREA_MAX_PER_USER` (default 200),
     return 429.
  5. Otherwise call `insertRegionIfAbsent` with category `dataset_area`, parent null,
     `created_by`, one geometry. Category, parent and `created_by` are hard-coded on the server.
     A concurrent insert of the same box makes `affected_rows` 0, which is answered as
     `created: false`.
- **Errors:** 401 for a missing or invalid token (the existing `usernameFromToken`). The
  existing handler passes messages through only for 4xx errors the service raises itself; others
  are logged and reported generically. The log line records the username and region id, never
  the token.

### 3. Reserve the category and the id prefix in curator imports

`validateRegionImport` in model-catalog-api refuses `category_id: 'dataset_area'` and any region
id starting with `dataset-area-` (400). Only the ensemble manager's server path can create them.

### 4. Hasura metadata

- `region`, anonymous select: filter
  `_or: [{category_id: {_is_null: true}}, {category_id: {_neq: dataset_area}}]`. Aggregates
  use the same filter, so the anonymous count drops them too.
- `region_geometry`, anonymous select: the same filter through the `region` relationship.
- The `user` role is unchanged. Signed-in users must still read the dataset area behind a
  problem statement or thread someone shared with them. Problem statements have no anonymous
  read, so nothing anonymous loses a region it needs.

The `_or` with `_is_null` is needed: `_neq` alone drops rows whose category is null.

### 5. Shared region lists leave dataset areas out

One exported `where` fragment, `SHARED_REGION_WHERE`, lives in
`ui-react/src/graphql/queries/regions.ts`. Every query in the table above uses it, and
`ListRegionCategories` skips the `dataset_area` category. After this, dataset areas do not appear
in the region pickers, the Regions pages, the boundary-set layers or the home page count. Each
one is reached only through the problem statement and thread that use it.

The implementation checklist includes a fresh search for region queries in `ui-react/src`,
`mcp-suite` and `scripts`, so none is missed.

### 6. Recommender ignores dataset areas for filtering and text

In `recommendation_response`, read the request's region category on the same database
connection. If it is `dataset_area`, send no region filter and leave its name out of the embedded
text. The name holds coordinates, not a place, and no model is linked to the region. This
covers both the draft (`POST`) and the saved-statement (`GET`) paths. Other regions keep today's
behaviour, and an unknown region id is treated as today.

### 7. Guided setup

- When the selected datasets have a coverage box, the Region list gets one extra first item,
  "Area of the selected dataset (W …, S …, E …, N …)", with a sentinel value that cannot collide
  with a region id. A line under the form notes that the area's coordinates are visible to other
  signed-in users.
- **Prefill:** if a listed region overlaps, it is still prefilled, as today. If none overlaps,
  the dataset area is prefilled and the note says so: "No listed region overlaps the area of the
  selected dataset, so its own area was selected."
- **Find recommendations** with the dataset area sends `region_id: null`, `region_name: null`
  and `spatial_conditions { spatial_scope_type: 'bbox', bbox: [xmin, ymin, xmax, ymax] }`. The
  recommender takes `spatial_conditions` as free-form metadata it echoes back, and nothing
  persists it. The dataset search uses the box as a Polygon.
- **Confirm** first calls `ensureDatasetAreaRegion(box)`. This is a new function in
  `ui-react/src/lib/ensemble-manager.ts` using the existing `ensembleManagerHeaders`. It then
  writes the returned `region_id` to the problem statement, task and thread.
  - If the call fails, the error is shown and nothing else is written.
  - If a later insert fails, the region row stays. That orphan is accepted: it is deduplicated
    by id, attributed by `created_by`, and covered by the cleanup query in the rollback plan.
- The region row is made only at confirm. An abandoned form leaves nothing behind, and
  recommendations do not depend on the ensemble manager being up.

## Files likely affected

- `graphql_engine/migrations/<timestamp>_dataset_area_regions/{up,down}.sql` (new)
- `graphql_engine/metadata/tables.yaml` (anonymous filters on `region`, `region_geometry`)
- `mint-ensemble-manager/src/api/api-v1/services/regionsService.ts`, `paths/regions.ts` (OpenAPI
  comment), `src/classes/graphql/graphql_functions.ts` plus new queries (region by id, count by
  creator), and their tests
- `model-catalog-api/src/region-import.ts` and its test (reservation only)
- `semantic-search-service/main.py`, `semantic-search-service/test_main.py`
- `ui-react/src/graphql/queries/regions.ts`, `regions.graphql`, `catalog-counts.ts`,
  `ui-react/src/lib/boundary-sets.ts`, `ui-react/src/lib/ensemble-manager.ts`,
  `ui-react/src/pages/modeling/GuidedModelSetup.tsx`, and their tests
- Generated GraphQL types where `.graphql` documents change (`npm run codegen`)

## API/schema changes

- `POST /v1/regions` (ensemble manager): new optional `kind: 'dataset_area'` with `bbox`, a
  429 response, and a 409 response. Callers that send no `kind` see no change.
- New `region_category` row `dataset_area`. New nullable column `region.created_by`, not
  exposed to any Hasura role.
- Anonymous read of `region` and `region_geometry` narrows to exclude `dataset_area`.
- Curator imports refuse the `dataset_area` category and the `dataset-area-` id prefix.
- Recommender response shape is unchanged.

## Data flow

```
Guided setup (dataset box, no overlap)
  -> Find recommendations: semantic-search  (region_id null, bbox in spatial_conditions)
  -> Confirm:
       POST ensemble-manager /v1/regions  {kind: dataset_area, bbox}
         -> verify Tapis token -> normalise -> canonicalise -> id = dataset-area-<hash>
         -> exists? return it : per-user cap -> insert (category dataset_area, created_by)
       <- {region_id}
     -> Hasura (user JWT): insert problem_statement / task / thread with region_id
Sub-task framing -> thread.region = the box -> spatial boundary = the box
```

## Risks and tradeoffs

- **Users can write a second kind of region.** The guarantee changes from "users write only
  AOIs, through the ensemble manager" to "users write AOIs and axis-aligned dataset-area
  rectangles, through the ensemble manager". Dataset areas sit in a hidden category with server
  names. They cannot be renamed, edited or deleted by users. Growth is bounded by the per-user
  cap and attributed by `created_by`.
- **Residual exposure.** Any signed-in user can list every `dataset_area` row through GraphQL by
  leaving out the UI filter. That shows the extents of other users' datasets, private ones
  included, but not which dataset or user they belong to. Ids are not secret. The repeat answer
  (`created: false`) also tells a caller that a given box already exists. Anonymous users see
  none of this. Narrowing the `user` role would need Hasura to copy the problem statement
  sharing rules, so it is not proposed.
- **Every future region list must use `SHARED_REGION_WHERE`.** A new query that forgets it would
  list dataset areas. This is a convention, not a boundary.
- **Tenants (unchanged, ensemble-manager-wide).** The ensemble manager verifies a token against
  the key of the tenant named in the token, fetched from its configured Tapis. It does not
  restrict which tenant that is. This applies to every ensemble manager endpoint today, AOI
  creation included. It is not changed here; see open question 4.
- **Coordinates make a poor label.** A place name would read better. Reverse geocoding is a
  possible follow-up.
- **Rounding.** Outward rounding to 0.01° can grow a box by up to about 1 km on each side.

## Alternatives considered

- **A new `POST /v2.0.0/regions/dataset-area` in model-catalog-api** (revision 1 of this spec).
  Rejected after architect review: the ensemble manager already has the user AOI path with token
  verification, canonical ids and insert-if-absent. A second user write path in another service
  would duplicate it.
- **Store dataset areas as ordinary `subsidence_aoi` AOIs.** Rejected: they would show in every
  shared list, the 25° cap refuses large datasets, and SUBSIDE would treat them as its own AOIs.
- **Give the `user` role insert on `region` again.** Rejected: it reverses the 2026-09-24
  decision and allows arbitrary names, shapes and categories.
- **Have the server read the box from the dataset id.** It ties the box to real data, but the
  ensemble manager would need a data-catalog client and the user's token for private CKAN
  datasets. A user can upload a dataset with any extent anyway, so little is gained.
- **Create the region as soon as the dataset area is picked.** Rejected: abandoned forms would
  leave rows behind.
- **Make the region optional (fix 3).** It solves the no-coverage case and non-spatial models,
  but needs `problem_statement.region_id` to become nullable. It is separate work.

## Test plan

- **Ensemble manager (Jest):**
  - bbox validation: missing or extra keys, numeric strings, out of range, `xmin > xmax`;
  - outward rounding, minimum size and clamping;
  - a 43° box is accepted for `dataset_area` while the 25° cap still applies to AOIs;
  - the same box gives the same `dataset-area-` id, and the name comes from the box;
  - a repeat returns `created: false` without counting against the cap;
  - 429 at the cap;
  - a generic 409 for an existing id with another category;
  - category, parent and `created_by` are set by the server even when the body sends others;
  - a request without `kind` behaves as before, plus `created_by`;
  - 401 without a valid token, with no mutation issued.
- **model-catalog-api (Vitest):** curator import refuses `dataset_area` and the `dataset-area-`
  prefix.
- **semantic-search (pytest):** a `dataset_area` region adds no region filter and no name to the
  query text, on both paths. A listed region still filters as before.
- **ui-react (Vitest):**
  - the dataset-area option appears only when the datasets have a box;
  - it is prefilled when no region overlaps, and a listed region still wins when one does;
  - recommendations are requested with `region_id: null` and the bbox;
  - confirm calls `ensureDatasetAreaRegion` and writes its id to the statement, task and thread;
  - a failed call writes nothing and shows the error;
  - every list query in the table uses `SHARED_REGION_WHERE`.
- **Fix 1** (already on this branch): only the filled fields are named; the no-overlap and
  no-coverage notes.
- **Metadata:** after `hasura metadata apply` locally, an anonymous query and an anonymous
  aggregate do not return a `dataset_area` region; a `user` query by id does; no role can select
  `created_by`.
- **Dev check after deploy:** repeat the walkthrough with the Brazil dataset. The dataset area is
  prefilled, the recommendations are not Texas-framed, and the sub-task boundary is the box.

## Documentation plan

- The ensemble manager's OpenAPI comment in `paths/regions.ts`: the `kind`, `bbox`, 409 and 429.
- A short addendum in `2026-09-24-region-import-api.md` and
  `2026-11-05-subside-runs-through-dynamo.md` pointing here, since this adds a second kind of
  user-written region.
- DSO-Architecture `docs/services/mint-platform.md`: the ensemble manager regions endpoint and
  the new environment variable `REGION_DATASET_AREA_MAX_PER_USER`.

## Rollout/rollback plan

1. One branch and one draft PR for fixes 1 and 4 together.
2. No merge to `develop` (which deploys dev) until you say so for this PR. The merge applies
   the migration and metadata through the deploy's migration stage, which is a database change
   on dev.
3. The new ensemble manager writes `created_by` on **every** region insert, so SUBSIDE AOI
   creation also needs the migration. The deploy's migration stage applies migrations and
   metadata before it restarts dependent pods, and a failed stage leaves them untouched (see
   `docs/deploy/mint-dev-pods.md`). If the ensemble manager image ever runs without the
   migration, both AOI and dataset-area creation fail with an error and write nothing.
   `region.category_id` is a foreign key to `region_category`, so a missing category is refused
   too. Listed regions keep working throughout.
4. The per-user cap uses its default unless `REGION_DATASET_AREA_MAX_PER_USER` is set. The dev
   deploy does not apply new pod environment variables, so the default is what dev gets.
5. Run the dev check in the test plan, then close #523.

**Rollback:** revert the PR. Existing dataset-area regions stay, because problem statements
point at them, and they remain readable. The down migration removes the category only when no
region uses it, and drops `created_by`.

**Cleanup query** (operator, by hand): delete `dataset_area` regions, and their geometries, that
no problem statement, task, thread or data slice references. Add `created_by = '<user>'` to
target one account.

## Open questions

1. **Default when a listed region overlaps.** Proposed: keep the listed region as the default
   and offer the dataset area as an option. The alternative is to always default to the dataset
   area when the data has a box.
2. **Per-user cap.** Proposed: 200 dataset areas per user. Is that the right number?
3. **User-drawn SUBSIDE AOIs** already show in the shared lists (the walkthrough user saw them).
   Hide them the same way in a follow-up, or keep them listed?
4. **Ensemble manager tenant allowlist.** File a follow-up issue to restrict which Tapis tenants
   the ensemble manager accepts, for all endpoints?

## Decisions

- 2026-12-08: the user chose issue fixes 1 and 4; fixes 2 and 3 are out of scope.
- 2026-12-08: fix 1 implemented on `fix/guided-setup-dataset-area` ahead of this spec, since it
  stands alone and was approved.
- 2026-12-08, architect review: move the write path from a new model-catalog-api endpoint to the
  ensemble manager's existing `POST /v1/regions`. Lift the 25° cap for dataset areas only. Keep
  the anonymous filter, leave the `user` role unchanged, accept orphans at confirm, and keep
  rounding on the server.
- 2026-12-08, security review:
  - add `region.created_by` and a per-user cap (429);
  - require strict bbox keys and number types;
  - hard-code category, parent and `created_by` on the server;
  - give a generic 409 that does not echo the other category;
  - reserve the category and id prefix in curator imports;
  - state the residual exposure;
  - add a cleanup query.

  Not adopted from that review: a rate-limit plugin. The per-user cap bounds growth, and a
  rate limiter would be the ensemble manager's first. The tenant allowlist is moved to open
  question 4, because it applies to the whole ensemble manager, not only this change. The REST
  `/regions` exclusion is not needed, because that list reads `modelcatalog_region`.
- Label: coordinates only, never the dataset title.

## User feedback / decisions

(pending review)
