# Listing and search leave retired flows out

## Status

Implemented 2026-12-16 on `feat/leave-retired-out` (this repository, from `develop`) and
`feat/leave-retired-out` (`mcp-suite`, from `main`). Approved by the user the same day.
Not yet committed, merged or deployed. Deviations are under Decisions. Revision 2.

Revision 1 proposed a new retired mark. Four reviewers (design, architecture, skeptic,
security) found that the mark already exists on `develop`. This revision replaces that
design with a much smaller one: make the remaining read paths honour the mark that is
there. No schema change.

Base branch: `develop` (checked at 88a66c2b, 2026-12-14) for this repository; `main` for
`mcp-suite`. File references below are to those branches.

## Objective

A person or an agent that lists or searches the catalog gets only the flows and models that
are current, unless they ask for retired ones. A retired flow can still be looked up by its
id, and the answer says it is retired and what replaced it.

## User need

On 2026-12-16 an agent searching the catalog for "find recurring themes in meeting
transcripts" got nine copies of the same sensemaking flow, seven with the same score. It
could not tell which was current. The catalog page does not have this problem, because it
already hides retired entries. The tool server that agents use, and the search service
behind it, do not.

## Current code and system summary

**The mark exists.** A configuration (a model or a flow) is retired by setting
`modelcatalog_configuration.valid_until` to a date. It may also name its successor in
`replaced_by`.

| What | Where |
|---|---|
| `valid_until` column (text, a date) | `graphql_engine/migrations/1771200010000_merge_configuration_tables/up.sql:31` |
| `replaced_by` column, not-self check, same-owner and same-software trigger | `graphql_engine/migrations/1771300000055_configuration_replaced_by/up.sql` |
| Design that added `replaced_by` | `docs/design/2026-12-10-update-retired-thread-models.md` (Implemented) |
| Registering a flow with `replaces` retires the old one in the same write | `model-catalog-api/src/flows.ts:617` |
| The rule for "retired": `valid_until` is before today; a blank or unreadable value is not retired | `ui-react/src/lib/retired-configurations.ts` |
| The page hides retired entries in pickers and shows a "Retired" badge | `ui-react/src/hooks/useRetiredConfigurationIds.ts` |
| Only the owner or a catalog administrator can update a configuration | Hasura metadata `tables.yaml`, update permission near line 4693 (reported by two reviewers; re-check before building) |
| Get-by-id returns `validUntil` and `replacedBy` | checked live, see below |

**Checked against the live catalog (reads only, 2026-12-16).** Looking up the narrative
sensemaking flow `335ba592-…` returns `validUntil: 2026-12-09` and `replacedBy:
53d22d0d-…`. So that old flow is retired in the data. The flow listing returned 31 flows,
28 of them in the "Semantic Sensemaking" family, with no retired field in the answer. The
other 27 were not looked up one by one (open question 3).

**What does not honour the mark.** A search of the code for `valid_until` finds no use in:

| Read path | Where | Today |
|---|---|---|
| Search for configurations, and the evidence query for standard variables | `semantic-search-service/main.py` (queries from line 85 and line 121) | returns retired entries |
| Catalog list of configurations | `model-catalog-api/src/service.ts` (list) | returns retired entries |
| Planner: flow listing, availability, new plan | `svo-adapter-service/app/main.py` | no check, no field |
| Tool server: `list_etl_flows`, `search_models`, `list_models` | `mcp-suite/servers/dynamo/src/dso_dynamo_mcp/tools/flows.py`, `search.py` | return retired entries; the flow listing does not return the two fields |

The plan fingerprint (`_flow_row_sha256`, `svo-adapter-service/app/main.py:3033-3039`)
covers only the flow's id, steps, outputs, parameters, thread bindings and settings. The
two retirement fields never reach it, so nothing here can invalidate an existing plan.

## Proposed design

One rule everywhere, the same as the page's: **retired means `valid_until` is a date before
today**. A blank or unreadable value is not retired.

1. **Search service.** Both queries leave retired configurations out. A new request option
   `include_retired` (default false) brings them back. Each result gains `valid_until` and
   `replaced_by`. Nothing is re-indexed: the text that is embedded does not change.
2. **Catalog list.** The list of configurations takes `include_retired` (default false).
   Get-by-id is unchanged and always answers.
3. **Planner.** The flow listing takes `include_retired` (default false). Availability and
   new-plan answers gain `retired` and `replaced_by`. A new plan on a retired flow is
   **allowed, with the warning in the answer**. It is not refused, because a thread that
   already uses a retired flow is meant to keep working
   (`2026-12-10-update-retired-thread-models.md`).
4. **Tool server.** `list_etl_flows`, `search_models` and `list_models` take
   `include_retired` (default false), pass it on, and return `valid_until` and
   `replaced_by` on every row. The description of the delete tool stops using the word
   "retire" for delete.
5. **No new write tool in this change.** Retiring already happens when a flow is registered
   with `replaces`, and the page can set the fields. A separate retire and bring-back tool
   for agents is left as an open question.

## Files likely affected

This repository (`develop`):

- `semantic-search-service/main.py`, `semantic-search-service/test_main.py`
- `model-catalog-api/src/service.ts` and its list tests; the API description file if the
  list parameters are declared there
- `svo-adapter-service/app/main.py`, `svo-adapter-service/docs/api.md`, tests
- `ui-react`: no change expected

`mcp-suite` (`main`):

- `servers/dynamo/src/dso_dynamo_mcp/tools/flows.py`, `tools/search.py`, the tool that
  lists models, their tests, `servers/dynamo/README.md`

`DSO-Architecture`:

- `docs/services/mcp-servers.md` and the pages for the search service, the catalog API and
  the planner: the new option and fields

Outside these repositories: `agents/idss-agent/src/idss_agent/wildfire/grouping_plan.json`
is pinned to the retired flow `335ba592-…` and should move to its successor.

## API and schema changes

- No database change. No change to permissions.
- New optional request option `include_retired` (default false) on: search for
  configurations, the catalog list of configurations, the planner's flow listing, and the
  three tools.
- New fields in answers: `valid_until` and `replaced_by` on search results and flow rows;
  `retired` and `replaced_by` on availability and new-plan answers.
- **Behaviour change:** callers that list or search without the option stop seeing retired
  entries.

## Data flow

Unchanged. Each read path adds one condition to the query it already runs.

## Risks and tradeoffs

| Risk | Answer |
|---|---|
| A caller relies on seeing retired entries in a list | Default changes; `include_retired` restores it. Name the change in the release notes. |
| The rule is written in several services and drifts | One helper per service, each with the same four test cases: blank, future date, today, past date. |
| `valid_until` is text, so a bad value could hide or show an entry wrongly | Follow the page: only a value starting with a date is compared; anything else is not retired. |
| A successor is itself retired later | Answers return the direct `replaced_by` only. Following the chain stays with the caller; the page already stops after ten hops. |
| Pieces are still cluttered (about 45 entries for nine sensemaking pieces) | Out of scope here. Flows pin their pieces, so an agent that starts from a current flow gets current pieces. |

## Alternatives considered

- **A new retired mark (revision 1).** Rejected: it would be a second mark competing with
  `valid_until` and `replaced_by`.
- **Refuse new plans on a retired flow.** Rejected: it breaks threads that keep a retired
  flow on purpose.
- **Filter once in the database with a view or a row rule.** Rejected for now: get-by-id
  must still answer for retired entries, the catalog API reads with full rights and skips
  row rules, and the page reads retired rows to show its badge.
- **Filter only in the tool server.** Rejected: search ranks before the tool server sees
  anything, so retired copies would still use up the result limit.
- **Delete old versions.** Rejected by the user: old runs must stay traceable.

## Test plan

- Search service: a retired configuration is absent by default and present with the
  option; a blank, future and today's `valid_until` are present; the evidence query follows
  the same rule.
- Catalog list: the same four cases; get-by-id still answers for a retired entry.
- Planner: the listing follows the rule; a new plan on a retired flow succeeds and carries
  `retired: true` and `replaced_by`; the fingerprint of a flow is the same before and after
  it is retired.
- Tool server: each of the three tools passes the option on and returns the two fields.
- After deployment to the development catalog, one read-only check: the search that
  returned nine narrative flows returns one.

## Documentation plan

Service pages in `DSO-Architecture`, the tool server's README, the planner's `docs/api.md`,
and a line in this repository's changelog naming the default change.

## Rollout and rollback

Order: search service, catalog list and planner first (they only add an option and
fields), then the tool server. Rollback is reverting the code; no data changes.

## Open questions

1. Should agents get a tool to retire and bring back a flow, or is "register with
   `replaces`" plus the page enough? Recommended: not in this change.
2. Should pieces get a retired mark? They have the same clutter. Recommended: a separate
   design.
3. Are any of the 28 sensemaking flows not retired when they should be, such as the two
   "fork test" versions? Needs a read-only look at `valid_until` on each before this ships.

## Decisions

- 2026-12-16: reuse `valid_until` and `replaced_by`; no new columns (all four reviewers).
- 2026-12-16: warn, do not refuse, when a new plan uses a retired flow (architecture and
  skeptic reviews).
- 2026-12-16: base branches are `develop` here and `main` in `mcp-suite`.

### Build notes and deviations (2026-12-16)

- **The planner has no flow listing.** The design gave it an `include_retired` option. The
  tool server's `list_etl_flows` reads the catalog's GraphQL directly, so the filter and
  the option are there instead. The planner only gained `retired` and `replaced_by` on
  `GET /flows/{id}/availability` and `POST /plans/flow`.
- **`search_standard_variables` takes the option too.** It shares the search route, and its
  linked models follow the same rule.
- **A value that does not start with a date is never retired** in the search service, the
  catalog list, the planner and the tool server. The page also tries to parse other date
  forms; the services do not. The catalog API writes `YYYY-MM-DD`, so the two agree on
  real data.
- **"Today" is the UTC day** in all four. The page uses the reader's local day.
- **The value is compared as stored.** The page trims spaces first; the services do not,
  so that all four agree with each other.
- **A fourth list route was found in review and filtered too:**
  `/custom/modelconfigurationsetups/variable`. The rule now lives in
  `model-catalog-api/src/retired.ts`, shared by both list handlers.
- **Review found a serious bug before merge.** The first search condition gave NULL for a
  configuration with no `valid_until`, which would have hidden nearly every model and
  flow. It is wrapped in `COALESCE(..., false)` and was then run against a local Postgres
  with eight values (missing, blank, not a date, today, yesterday, a timestamp, a leading
  space, a future date): only yesterday and the past timestamp are retired.
- **Not covered:** a graph plan with a retired flow as one of its nodes carries
  no retired note.
- **The tool server sends `include_retired` only when it is true**, so a call
  without the option is the same request as before. Against a deployment that does not
  have this change yet, retired entries still come back from search and the catalog list.
- **A broken test was repaired.** `test_model_configuration_search_returns_inverse_context`
  in the search service failed on `develop` because its stand-in rows had the wrong shape.
- **The catalog list's GraphQL condition has not been run against Hasura.** Tests read
  the query text and check that it parses.
- **Tests.** Search service 27 pass. Catalog API 270 pass, 38 skipped as before. Planner
  2359 pass; the same 11 fail with and without this change (CKAN sync, demo and pause
  tests). Tool server 203 pass.
- **Left for after merge:** the `DSO-Architecture` pages (they describe what is deployed),
  and moving `agents/idss-agent/.../grouping_plan.json` off the retired flow, which needs a
  fresh plan of the successor to copy its piece versions from.

## User feedback / decisions

- 2026-12-16 (user): "approved, go ahead and build it".

- 2026-12-16 (user): "i thought most were retierd". They were right for the flow that was
  checked; the tool server and search did not show it.
- 2026-12-16 (user): "Add a real retired mark to the catalog, and have listing and search
  leave retired flows out unless asked. Keeps old runs traceable to the flow they used."
  The mark was found to exist; this design does the second half.
