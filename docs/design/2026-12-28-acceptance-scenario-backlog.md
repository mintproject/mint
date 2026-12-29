# Acceptance scenario backlog, ranked

Date: 2026-12-28. Status: proposal. Base: `feat/acceptance-scenarios` at `2a915e35`.

This list ranks the next acceptance scenarios for the runner in
[`2026-12-28-acceptance-scenarios.md`](2026-12-28-acceptance-scenarios.md). It starts from the
core features of MINT, not from the code.

## The core features of MINT

MINT casts a question as a modeling task, then finds models and data that answer it
([goal-oriented-modeling](../../knowledge-base/wiki/goal-oriented-modeling.md)). The user
journey has six steps. Each scenario below names the step it protects.

| Step | Core feature | Where it lives |
|---|---|---|
| F1 | Describe models: Software > Version > Configuration > Setup | `model-catalog-api`, `modelcatalog_*` |
| F2 | Frame the goal: problem statement > task > thread, private or shared | Hasura `problem_statement`, `task`, `thread` |
| F3 | Find a model that matches the task: variables, region, time | `model-catalog-api` custom routes, SVO tables |
| F4 | Set up an ensemble: model, data, parameter values | Hasura `thread_model*`, Ensemble Manager |
| F5 | Run and monitor | Ensemble Manager, Tapis |
| F6 | Results and provenance | `execution*`, `*_provenance`, CKAN |

## How the rank works

1. **Value.** A defect in an earlier step breaks every later step. F1 and F2 rank above F5.
2. **Risk.** A scenario ranks higher when the metadata or an open issue shows a probable defect.
3. **Cost.** The scenario must run on the disposable stack, with no Tapis and no CKAN. A
   scenario that needs new runner work moves to a later wave.

The "Risk evidence" column comes from `graphql_engine/metadata/tables.yaml` (role `user`) and
from open issues. No scenario in this list was run. Each "probable defect" is a hypothesis.

## Wave 1: catalog and goals, no new service

Each scenario needs `model-catalog-api` or `hasura` only. A `hasura` fixture is the one new
piece of runner work: the `hasura` service already publishes port 8080 in `compose.yaml`.

| # | Scenario | Step | Behaviour to prove | Risk evidence | Needs |
|---|---|---|---|---|---|
| 1 | `catalog/model-hierarchy` | F1 | Alice registers software, version, configuration and setup with inputs, outputs and parameters. Anyone reads the whole tree back. An update replaces the links and leaves no orphan. | Nested writes use delete-then-insert (`buildJunctionInserts`). The current suite tests them only with the admin secret. | `catalog` |
| 2 | `catalog/hierarchy-ownership` | F1 | Bob can add his own version to Alice's software, and the version is his. Bob cannot change Alice's version. Bob cannot add an input or a parameter to Alice's configuration. Bob cannot change Alice's setup. | Not a defect: the open `modelcatalog_software_version` insert check is the rule of `docs/runbook-catalog-ownership.md`. The owner confirmed the rule on 2026-12-29. No test covered it before. | `catalog` |
| 3 | `modeling/problem-statement-sharing` | F2 | Bob cannot see Alice's problem statement, task or thread. Alice gives Bob read access, and Bob can read but not change. Alice gives write access, and Bob can change. Alice removes the access, and Bob sees nothing. | The filters reach through `permissions` on three levels. No test covers them. | `hasura` fixture |
| 4 | `modeling/run-results-integrity` | F6 | Bob cannot change or delete Alice's execution, its bindings or its results. | **Probable defect.** `execution`, `execution_data_binding`, `execution_parameter_binding` and `execution_result` have update and delete filter `{}`. | `hasura` fixture |
| 5 | `catalog/model-discovery` | F3 | A setup that Alice registers with a standard variable and a region appears in the search by that variable and by that region. It does not appear for another variable. | The custom routes (`custom_models_variable_get`, `custom_model_region_get`, `custom_models_standard_variable_get`) have no end-to-end test. Standard variables replaced the legacy `variable` table, and #137 shows one caller that did not follow. | `catalog` |
| 6 | `catalog/shared-vocabulary` | F3 | Bob cannot rename or delete a standard variable, unit or region that he does not own. | **Known defect:** #466. Upd and del filters are `{}` on `standard_variable`, `unit`, `region`, `person`, `dataset_specification` and 8 other tables. Mark the test `xfail(strict=True)` with the issue number, so a fix turns it red. | `catalog` |
| 7 | `auth/token-contract` | all | An expired token, a token with a wrong issuer and a token signed with another key each get 401 on a write. A request with no token can read public catalog rows. | **Known defect:** #577 (500, not 401). Cheap: it extends the fixture that exists. | `catalog`, `hasura` fixture |

## Wave 2: Ensemble Manager on the stack

These need the runner change in "Later, not now" of the first design: a generated Ensemble
Manager configuration with `tapis.basePath: http://fake-tapis` and no CKAN. The owner approved
this addition on 2026-12-28.

| # | Scenario | Step | Behaviour to prove | Risk evidence | Needs |
|---|---|---|---|---|---|
| 8 | `modeling/ensemble-expansion` | F4 | Alice adds a setup to a thread and gives two values to each of two parameters. The Ensemble Manager plans four runs, with the correct bindings. The scenario stops before Tapis. | #111: the run count does not match the factors. | `ensemble-manager` |
| 9 | `regions/aoi-privacy` | F3 | An area that Alice draws (`POST /v1/regions`) does not appear in Bob's list of top regions. | **Known defect:** #531. | `ensemble-manager`, `hasura` fixture |
| 10 | `modeling/thread-provenance` | F6 | Each change to a thread writes a provenance row with the user id from the token. Bob cannot write a provenance row with Alice's id. | Insert checks `userid = X-Hasura-User-Id`. No test covers them. | `hasura` fixture |
| 11 | `transform/etl-visibility` | F3 | A private ETL process is visible only to its owner. A public one is visible to all. Only an admin can change one. | `modelcatalog_etl_process` filters on `visibility`. No test covers them. | `hasura` fixture |

## Wave 3: needs a decision first

| # | Scenario | Step | Why it waits |
|---|---|---|---|
| 12 | `execution/local-run` | F5, F6 | Runs a small model end to end with the local executor. It is the most valuable run test. #469 and #470 say the local executor is broken, so fix those first. |
| 13 | `ui/guided-setup` | F2-F4 | A browser test of `ui-react`. It needs a browser in the runner. |
| 14 | Tapis submission and CKAN publication | F5, F6 | Out of scope. Tapis cannot call a webhook on `localhost`. |

## Recommendation

Build scenarios 2 and 4 next. Both are short, both use one Hasura rule each, and both probably
find a defect that lets one user change another user's work. Scenario 1 comes third: it is the
base for scenarios 5 and 8.

Build the `hasura` fixture before scenario 3. It is one fixture in `conftest.py` and one entry in
`services`.

## Definition of done for each scenario

The rules of the first design apply. In addition:

- The scenario fails when its rule is removed, as step 4 of the first design proved for
  ownership.
- A probable defect becomes a confirmed defect only after a run. Then it gets its own issue.
