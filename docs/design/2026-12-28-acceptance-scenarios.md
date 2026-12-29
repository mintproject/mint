# Acceptance scenarios on a disposable stack

Date: 2026-12-28. Status: ready to build. Base: `develop` at `805be19`.

This spec is self-contained. A person or a coding agent can run it from a clone of
`mintproject/mint` with no other context. Save it as
`docs/design/2026-12-28-acceptance-scenarios.md` in the repository.

## Goal

One command starts a new MINT stack from an exact commit, runs tests against the real
services with real JWTs, and deletes the stack.

```sh
uv run --project acceptance acceptance/run.py list
uv run --project acceptance acceptance/run.py run catalog
uv run --project acceptance acceptance/run.py run catalog model-ownership
```

## Why

- `model-catalog-api`'s `npm run test:e2e` uses a shared Hasura at `graphql.mint.local`. It is
  not in CI, and its cleanup can leave rows behind.
- That suite sets `MINT_E2E_MODE=1`, so writes use the admin secret. Hasura then skips the
  row permissions. No test there can see a broken ownership rule.
- `compose.yaml` starts the platform, but it fixes host ports and image tags, so two stacks
  cannot run at the same time.

PR #575 already checks the contracts between Ensemble Manager and the SVO adapter. This work
does not repeat those checks.

## Definition of done

Every line must be true, with the command output as evidence.

1. `run catalog` passes from a clean clone, with no `.env` and no Tapis account.
2. Two runs started at the same time both pass.
3. After a pass, a failure and a Ctrl+C, no container, network, volume or image of the run
   remains. A developer's own `mint` Compose project is not changed.
4. The ownership scenario fails when the ownership rule is removed (see step 4).
5. `run` refuses a checkout with uncommitted changes.
6. Each run leaves `result.json`, `junit.xml` and `stack.log`.

## Facts already checked

| Fact | Evidence |
|---|---|
| The auth webhook accepts our own key | Ran `hasura-tapis-auth-webhook:1.0.0` against an nginx that serves a generated public key. Valid token: 200, role `user`, user id `alice`. Wrong key, expired and wrong issuer: 401 each. No token: 200, role `anonymous`. |
| `model-catalog-api` reads the same key format | `src/region-import.ts` accepts `result.public_key`. It uses `TAPIS_JWKS_URI` and `TAPIS_TOKEN_ISSUER`. |
| Ensemble Manager can use the same key | `src/utils/authUtils.ts`: with an empty `auth.public_key`, it gets the key from `{tapis.basePath}/v3/tenants/{tenant}`. |
| Catalog writes carry the user's JWT | `src/hasura/client.ts`, `getWriteClient`, when `MINT_E2E_MODE` is not `1`. |
| Hasura sets the owner from the session | `graphql_engine/metadata/tables.yaml`, `modelcatalog_software`: `owner_username: x-hasura-User-Id`. Update and delete require the owner or an admin. |
| A write with no token gets 401. A write to another user's row gets 403 | Read in `src/service.ts`. Not run yet. |

The full stack was not run for this spec. Only the first row was tested live.

## Layout

```text
acceptance/
  README.md
  pyproject.toml            pytest, httpx, pyjwt[crypto], pyyaml
  run.py                    list, run
  isolate.py                Compose config -> isolated Compose config
  conftest.py               fixtures: catalog, token
  test_isolate.py           unit tests, no Docker
  catalog/
    model-ownership/
      scenario.yml
      test_model_ownership.py
```

Add `/.acceptance/` to `.gitignore`. Evidence goes to `.acceptance/runs/<run-id>/`.

`scenario.yml`:

```yaml
title: Only the owner of a model can change it
services: [model-catalog-api]   # Compose starts what these depend on
```

`services` lists only what the tests call. `model-catalog-api` does not need
`semantic-search`, so the run does not build its PyTorch image.

## How a run works

1. Refuse the run if `git status --porcelain` is not empty.
2. Make a run id. Clone the repository to a temporary directory and check out the current
   commit, detached. An unpushed commit is allowed.
3. Generate an RSA key pair for this run. Write
   `{"result": {"tenant_id": "portals", "public_key": "<PEM>"}}` to
   `www/v3/tenants/portals`.
4. Run `docker compose config --format json` in the clone. Pass only `PATH`, `HOME`,
   `DOCKER_*` and the run's own variables, so no developer secret enters the stack.
5. Isolate that configuration (next section). Write it to a file.
6. Build, then `docker compose -p mint-acceptance-<run-id> -f <file> up -d --wait <services>`.
7. Read the published ports with `docker compose port`. Pass the URLs and the private key
   path to pytest in environment variables.
8. Run pytest with `--junitxml`.
9. Compare the container ids and the clone's commit with their values before pytest. If they
   changed, set `verified: false`.
10. In a `finally` block, save `stack.log` and delete the stack. Handle SIGINT and SIGTERM.
11. Write `result.json`. Exit with pytest's code, or non-zero if the run is not verified or
    the cleanup failed.

`result.json` holds: `run_id`, `commit`, `scenarios`, `started_at`, `finished_at`, `images`,
`pytest_exit`, `results`, `verified`, `cleanup`, `error`.

### Isolation rules

`isolate.py` is a pure function, so unit tests cover it without Docker.

- Set the project name. Rename each volume and network to include it.
- Give each built image the tag `mint-acceptance-<run-id>-<service>`. `compose.yaml` uses
  fixed tags such as `mint/graphql-engine:dev`, which two runs would overwrite.
- Publish ports only for the scenario's `services`, on `127.0.0.1`, with a host port that
  Docker selects. Remove every other port.
- Remove `platform: linux/arm64` from `redis`. The image supports both architectures, and
  CI runs on amd64.
- Refuse a bind mount outside the temporary directory.
- Add the service `fake-tapis`: `nginx:1.27-alpine`, with `www` mounted read-only at
  `/usr/share/nginx/html`.
- Set `TAPIS_JWKS_URI=http://fake-tapis/v3/tenants/portals` and
  `TAPIS_TOKEN_ISSUER=http://fake-tapis/v3/tokens` on `auth-webhook` and
  `model-catalog-api`. Make both depend on `fake-tapis`.
- Fail if any service sets `MINT_E2E_MODE`.

`docker compose down --rmi local` does not delete images that have an explicit tag. Delete the
run's image tags by name after `down -v`. Never run a global prune.

### Test tokens

The `token(username, **overrides)` fixture signs an RS256 JWT with the run's private key:

```json
{
  "iss": "http://fake-tapis/v3/tokens",
  "sub": "alice@portals",
  "tapis/tenant_id": "portals",
  "tapis/username": "alice",
  "tapis/token_type": "access",
  "tapis/account_type": "user",
  "iat": 0,
  "exp": 0
}
```

`iat` is now, and `exp` is one hour later. Keep the private key in the temporary directory.
Never commit it.

## First scenario: `catalog/model-ownership`

Each test makes its own ids and calls the API over HTTP. The first line of each docstring is
the behaviour that the report shows. Check each write with a new GET.

| Test | Expected |
|---|---|
| Alice registers a model and anyone can read it | POST `/v2.0.0/softwares` gives 201. GET with no token returns the label. |
| A request with no token cannot register a model | 401. A GET of that id gives 404. |
| A token signed with another key cannot register a model | Not 2xx. A GET of that id gives 404. |
| Bob cannot change Alice's model | PUT gives 403. The label is the same. |
| Bob cannot delete Alice's model | DELETE gives 403. The model still exists. |
| Alice can change and delete her own model | Both give 2xx. The GET shows each effect. |

POST body: `{"id": "https://w3id.org/okn/i/mint/<unique>", "label": ["..."], "type": ["Software"]}`.
URL-encode the id in paths. The GET may return an object or a list with one object.

If a status differs from this table, find out why before you change the test. A real defect gets
its own issue. Do not weaken the test to make it pass.

## Steps

Make one commit for each step. Do not start a step before the check of the last one passes.

1. **Isolation.** Write `isolate.py` and its unit tests.
   Check: the tests cover each isolation rule.
2. **Runner with one test.** Write `run.py`, the fixtures, and the first test in the table.
   Check: `run catalog` passes from a clean clone, and nothing of the run remains.
3. **Full scenario.** Add the other tests.
   Check: all pass. Two runs started at the same time also pass.
4. **Prove that the scenario finds the bug.** In a throwaway worktree, commit a change to
   `modelcatalog_software` that sets the update permission's `filter` and `check` to `{}`.
   Run the scenario there.
   Check: "Bob cannot change Alice's model" fails. Delete the worktree. Record both results in
   this document.
5. **Failure cleanup.** Force a test failure, then press Ctrl+C in another run.
   Check: nothing of either run remains, and both have a `result.json`.
6. **README.** Explain how to run and how to add a scenario, in one page.

Stop here and show the results. CI is a separate decision.

## Later, not now

- A CI job on pull requests, after the run time is known. It uploads
  `.acceptance/runs/` as an artifact.
- A PR comment with the results table. CI logs may be enough.
- Ensemble Manager scenarios. They need a generated configuration file with
  `auth.public_key: ""`, `tapis.basePath: http://fake-tapis`, `data_catalog_key: ""` and a
  `data_catalog_api` that does not resolve. Check the SVO adapter for other calls to Tapis
  first.
- Browser tests of `ui-react`.

Real Tapis jobs stay out of scope. Tapis cannot call a webhook on `localhost`.

## Rules

- Branch from `develop`: `feat/acceptance-scenarios`. A pull request goes to `develop`.
- Do not push or open a pull request until the owner approves.
- Follow the repository's `CLAUDE.md`: simple commit messages, no AI attribution.
- Do not change service code or `compose.yaml` in this work. If a step needs it, stop and ask.
- Use no real Tapis or CKAN credential.

## Prerequisites

Docker with Compose v2, Git and `uv`. On Apple Silicon, Postgres and the auth webhook run as
amd64 under emulation, so the first start is slow.

## Prompt for a coding agent

```text
Read docs/design/2026-12-28-acceptance-scenarios.md and build it, steps 1 to 6 in order.
Run each step's check and show its output before the next step. Commit locally. Do not push.
Stop and ask if a fact in the spec is wrong.
```

## Results

### Step 4: the scenario finds a broken ownership rule

Date: 2026-12-29 (UTC). Docker 29.8.2 on OrbStack, Apple Silicon.

| Commit | Change | "Bob cannot change Alice's model" | Other five tests | Run id |
|---|---|---|---|---|
| `8ba000a7` | none | passed | passed | `20261229-005344-8eee9f` |
| `4dcd98b3` (throwaway) | update `filter` and `check` on `modelcatalog_software` set to `{}` | **failed**: `assert 200 == 403` | passed | `20261229-005537-f9d2c9` |

Both runs ended with `verified: true` and `cleanup.ok: true`. The throwaway worktree is deleted.

### Step 5: cleanup after a failure and after Ctrl+C

| Case | Run id | Exit | `result.json` | Left on the Docker host |
|---|---|---|---|---|
| A test fails (the step 4 run) | `20261229-005537-f9d2c9` | 1 | yes, `pytest_exit: 1` | nothing |
| SIGINT to the run's process group while 5 containers start | `20261229-005730-1589ab` | 130 | yes, `error: interrupted by SIGINT` | nothing |

"Nothing" means no container, network, volume or image with the run's name, and no temporary
directory. The cleanup after SIGINT took 13 s.

### Notes

- The first live run found that `docker/postgres-pgvector` did not build: `apt.postgresql.org` no
  longer serves `bullseye-pgdg`. Fixed in this branch. Issue: mintproject/mint#576.
- A token signed with another key gets 500 from `model-catalog-api`, not 401. Hasura refuses the
  request, and the catalog reports that as an internal error. The test asks for "not 2xx", so it
  passes.
