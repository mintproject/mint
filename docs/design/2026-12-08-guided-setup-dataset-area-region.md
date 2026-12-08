# Guided setup: use the dataset's own area as the region

Status: In Review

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
- Boxes that cross the antimeridian. The UI already reduces coverage to one min/max box, so such
  a dataset gets a box around the whole globe band, as it does today for the overlap check.
- The region picker on `ProblemStatementsList` and the dataset upload page.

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

- Anonymous and `user` may read every region and geometry (`filter: {}`). No ordinary role may
  insert. [2026-09-24-region-import-api.md](2026-09-24-region-import-api.md) removed user inserts
  on purpose: "Ordinary authenticated users should be able to browse and use regions but not
  modify the shared region catalog."
- The only write path is `POST /v2.0.0/regions/import` in `model-catalog-api`
  ([region-import.ts](../../model-catalog-api/src/region-import.ts)). It verifies the Tapis JWT
  itself (signature, issuer, expiry, tenant, username), checks the `region_curator` table, validates
  the GeoJSON and does one nested insert with the admin secret.

**Places that list regions to everyone** (a new kind of region would show up in each):

| Query | File | Shown in |
|---|---|---|
| `LIST_TOP_REGIONS` | `ui-react/src/graphql/queries/regions.ts` | Guided setup and problem statement region pickers |
| `ListTopRegions`, `ListRegionCategories` | `ui-react/src/graphql/queries/regions.graphql` | Regions pages, region picker dialog, dataset upload |
| `LIST_BOUNDARY_SETS` and its counts | `ui-react/src/lib/boundary-sets.ts` | Sub-task spatial scope map: one layer per distinct (parent, category) pair |
| `region_aggregate` | `ui-react/src/graphql/queries/catalog-counts.ts` | Home page region count |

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

### 1. A `dataset_area` region category

A migration adds one row: `region_category (id 'dataset_area', name 'Dataset area')`. Every
region made from a dataset's box carries it. The category is how the shared lists leave these
regions out (section 4) and how the recommender recognises them (section 5).

### 2. `POST /v2.0.0/regions/dataset-area` in model-catalog-api

A new handler in `model-catalog-api/src/dataset-area-region.ts`, operationId
`custom_regions_dataset_area_post`, registered in `custom-handlers.ts` and `openapi.yaml`.

- **Who:** any caller with a valid Tapis JWT. It reuses `verifyTapisToken` and `bearerToken`
  from `region-import.ts`, exported for this. There is no curator check.
- **Request:** `{ "bbox": { "xmin": -73.31, "ymin": -31.59, "xmax": -29.75, "ymax": 0.77 } }`.
  It takes a box only: no name, id, parent, category or free GeoJSON.
- **Validation (400 on failure):** four finite numbers, longitudes in [−180, 180], latitudes in
  [−90, 90], `xmin ≤ xmax` and `ymin ≤ ymax`.
- **Normalisation:** round outward to 0.01° (floor the minimums, ceil the maximums) so the box
  still covers the data. If the width or height is then zero (a point dataset on a grid line),
  widen it to 0.01°. Clamp to the valid range.
- **Identity:** `id = 'dataset-area-' + first 16 hex digits of sha256("xmin,ymin,xmax,ymax")`,
  using the normalised values. `name = 'Dataset area (W −73.31, S −31.59, E −29.75, N 0.77)'`.
  The name holds coordinates only, never the dataset's title, which may be private.
- **Write:** if a region with that id exists and has category `dataset_area`, return it with
  `200 { id, name, created: false }`. Otherwise insert it with the admin client: top level,
  category `dataset_area`, one Polygon geometry. Return `201 { id, name, created: true }`. A
  unique-key conflict from a concurrent insert is read back and answered with 200. An existing
  row with that id but another category returns 409. That should never happen, but it must not
  be overwritten.
- **Errors:** 401 for a missing or invalid token, 503 when the key endpoint or Hasura cannot be
  reached, 502 when the write fails, and 503 with a clear message when the `dataset_area`
  category is missing (migration not applied).

Because ids are deterministic, two users with the same box share one row, and repeated
confirms add no rows.

### 3. Hasura metadata

- `region`, anonymous select: filter
  `_or: [{category_id: {_is_null: true}}, {category_id: {_neq: dataset_area}}]`.
- `region_geometry`, anonymous select: the same filter through the `region` relationship.
- The `user` role is unchanged. Signed-in users must still read the dataset area behind a
  problem statement or thread someone shared with them. Problem statements have no anonymous
  read, so nothing anonymous loses a region it needs.

The `_or` with `_is_null` is needed: `_neq` alone drops rows whose category is null.

### 4. Shared region lists leave dataset areas out

One exported `where` fragment, `SHARED_REGION_WHERE`, lives in
`ui-react/src/graphql/queries/regions.ts`. Every query in the table above uses it, and
`ListRegionCategories` skips the `dataset_area` category. After this, dataset areas do not appear
in the region pickers, the Regions pages, the boundary-set layers or the home page count. Each
one is reached only through the problem statement and thread that use it.

### 5. Recommender ignores dataset areas for filtering and text

In `recommendation_response`, look up the request's region. If its category is `dataset_area`,
send no region filter and leave its name out of the embedded text. The name holds coordinates,
not a place, and no model is linked to the region. This covers both the draft (`POST`) and the
saved-statement (`GET`) paths. Other regions keep today's behaviour.

### 6. Guided setup

- When the selected datasets have a coverage box, the Region list gets one extra first item,
  "Area of the selected dataset (W …, S …, E …, N …)", with a sentinel value that cannot collide
  with a region id.
- **Prefill:** if a listed region overlaps, it is still prefilled, as today. If none overlaps,
  the dataset area is prefilled and the note says so: "No listed region overlaps the area of the
  selected dataset, so its own area was selected."
- **Find recommendations** with the dataset area sends `region_id: null`, `region_name: null`
  and `spatial_conditions { spatial_scope_type: 'bbox', bbox: [xmin, ymin, xmax, ymax] }`. The
  recommender treats `spatial_conditions` as metadata it echoes back. The dataset search uses
  the box as a Polygon.
- **Confirm** first calls `ensureDatasetAreaRegion(box)`, a new function in
  `ui-react/src/lib/region-import-api.ts`. It then writes the returned id to the problem
  statement, task and thread. If the call fails, the error is shown and nothing is written.
- The region row is made only at confirm. An abandoned form leaves nothing behind, and
  recommendations do not depend on model-catalog-api being up.

## Files likely affected

- `graphql_engine/migrations/<timestamp>_dataset_area_region_category/{up,down}.sql` (new)
- `graphql_engine/metadata/tables.yaml` (anonymous filters on `region`, `region_geometry`)
- `model-catalog-api/src/dataset-area-region.ts` (new), `src/region-import.ts` (export two
  helpers), `src/custom-handlers.ts`, `openapi.yaml`, `README.md`,
  `src/__tests__/dataset-area-region.test.ts` (new)
- `semantic-search-service/main.py`, `semantic-search-service/test_main.py`
- `ui-react/src/graphql/queries/regions.ts`, `regions.graphql`, `catalog-counts.ts`,
  `ui-react/src/lib/boundary-sets.ts`, `ui-react/src/lib/region-import-api.ts`,
  `ui-react/src/pages/modeling/GuidedModelSetup.tsx`, and their tests
- Generated GraphQL types if `regions.graphql` changes (`npm run codegen`)

## API/schema changes

- New endpoint `POST /v2.0.0/regions/dataset-area` (section 2).
- New `region_category` row `dataset_area`. No column or table changes.
- Anonymous read of `region` and `region_geometry` narrows to exclude `dataset_area`.
- Recommender response shape is unchanged.

## Data flow

```
Guided setup (dataset box, no overlap)
  -> Find recommendations: semantic-search  (region_id null, bbox in spatial_conditions)
  -> Confirm:
       POST model-catalog-api /regions/dataset-area  {bbox}
         -> verify Tapis JWT -> normalise -> id = hash(box)
         -> exists? return it : admin insert region + geometry (category dataset_area)
       <- {id}
     -> Hasura (user JWT): insert problem_statement / task / thread with region_id = id
Sub-task framing -> thread.region = the box -> spatial boundary = the box
```

## Risks and tradeoffs

- **A new write path open to every signed-in user.** It can only add axis-aligned rectangles in
  one hidden category. It cannot rename, edit or delete regions, and cannot write the shared
  catalog. A user could still add many rows by sending many different boxes; there is no
  per-user quota or audit column. See open question 3.
- **A private dataset's extent becomes a readable row.** Any signed-in user can read a dataset
  area by id, and the boundary-set and category lists will no longer list them. The row names no
  dataset, and anonymous reads are cut off (section 3).
- **Every future region list must use `SHARED_REGION_WHERE`.** A new query that forgets it would
  list dataset areas. Hasura permissions cannot express "only regions behind a problem statement
  you can see" without copying the sharing rules, so the filter lives in the UI. The REST
  `/regions` list in model-catalog-api and any MCP tool that lists regions will still show them.
- **Coordinates make a poor label.** A place name would read better. Reverse geocoding is a
  possible follow-up; it is not part of this change.
- **Rounding.** Outward rounding to 0.01° can grow a box by up to about 1 km on each side.

## Alternatives considered

- **Give the `user` role insert on `region` again.** Rejected: it reverses the 2026-09-24
  decision and lets any user write the shared catalog with arbitrary names and shapes.
- **Have the server read the box from the dataset id.** More tied to real data, but
  model-catalog-api would need a data-catalog client and the user's token for private CKAN
  datasets. A user can upload a dataset with any extent anyway, so little is gained.
- **An owner column on `region` with per-user visibility.** Breaks shared problem statements
  unless the permission copies the sharing rules. More schema for little gain over section 3.
- **Create the region as soon as the dataset area is picked.** Rejected: abandoned forms would
  leave rows behind, and recommendations would fail when model-catalog-api is down.
- **Make the region optional (fix 3).** It solves the no-coverage case and non-spatial models,
  but needs `problem_statement.region_id` to become nullable and other code checked. It is
  separate work.

## Test plan

- **model-catalog-api (Vitest):**
  - validation: non-numbers, out of range, `xmin > xmax`;
  - outward rounding, minimum size and clamping;
  - the same box gives the same id;
  - 201 then 200 for a repeat, 200 when a concurrent insert conflicts, 409 for an id with
    another category;
  - 401 without a token, 503 when the category is missing;
  - no mutation is issued when validation or authentication fails.
- **semantic-search (pytest):** a `dataset_area` region adds no region filter and no name to the
  query text, on both paths. A listed region still filters as before.
- **ui-react (Vitest):**
  - the dataset-area option appears only when the datasets have a box;
  - it is prefilled when no region overlaps, and a listed region still wins when one does;
  - recommendations are requested with `region_id: null` and the bbox;
  - confirm calls `ensureDatasetAreaRegion` and writes its id to the statement, task and
    thread;
  - a failed call writes nothing and shows the error;
  - `SHARED_REGION_WHERE` appears in each list query.
- **Fix 1** (already on this branch): only the filled fields are named; the no-overlap and
  no-coverage notes.
- **Metadata:** after `hasura metadata apply` locally, an anonymous query does not return a
  `dataset_area` region; a `user` query by id does.
- **Dev check after deploy:** repeat the walkthrough with the Brazil dataset. The dataset area is
  prefilled, the recommendations are not Texas-framed, and the sub-task boundary is the box.

## Documentation plan

- `model-catalog-api/README.md`: the new endpoint, who may call it, limits, and why it is
  separate from curator imports.
- `openapi.yaml`: the endpoint contract.
- DSO-Architecture `docs/services/mint-platform.md`: add the endpoint to the model catalog API
  section.
- A short addendum in `2026-09-24-region-import-api.md` pointing here, since this narrows its
  "no user region writes" rule.

## Rollout/rollback plan

1. One branch and one draft PR for fixes 1 and 4 together.
2. No merge to `develop` (which deploys dev) until you say so for this PR.
3. The dev deploy's migration stage applies the migration and metadata before restarting the
   dependent pods. Until it has run, confirming with a dataset area fails with the "category
   missing" 503 and writes nothing. Listed regions keep working.
4. Run the dev check in the test plan, then close #523.

**Rollback:** revert the PR. Existing dataset-area regions stay, because problem statements
point at them, and they remain readable. The down migration removes the category only when no
region uses it.

## Open questions

1. **Default when a listed region overlaps.** Proposed: keep the listed region as the default
   and offer the dataset area as an option. The alternative is to always default to the dataset
   area when the data has a box.
2. **Label.** Proposed: coordinates only. The alternatives are the dataset title (may be private)
   or a reverse-geocoded place name (follow-up).
3. **Limits on the new write path.** Is deterministic ids plus validation enough, or should it
   have a per-user rate limit or a `created_by` audit column? Security review to advise.
4. **Curator visibility.** Should the Regions editor show the `dataset_area` category to
   curators for cleanup? Proposed: no for now.

## Decisions

- 2026-12-08: the user chose issue fixes 1 and 4; fixes 2 and 3 are out of scope.
- 2026-12-08: fix 1 implemented on `fix/guided-setup-dataset-area` ahead of this spec, since it
  stands alone and was approved.

## User feedback / decisions

(pending review)
