# Acceptance scenarios

One command starts a new MINT stack from the current commit. It runs tests against the real
services with real JWTs, and then deletes the stack.

```sh
uv run --project acceptance acceptance/run.py list
uv run --project acceptance acceptance/run.py run catalog
uv run --project acceptance acceptance/run.py run catalog model-ownership
```

You need Docker with Compose v2, Git and `uv`. You do not need a `.env` file or a Tapis
account. On Apple Silicon, Postgres and the auth webhook run as amd64 under emulation. A
first run builds the images and takes a few minutes. A later run takes about 90 seconds.

The design and its results are in
[`docs/design/2026-12-28-acceptance-scenarios.md`](../docs/design/2026-12-28-acceptance-scenarios.md).

## What a run does

1. It refuses a checkout with uncommitted changes, because a run tests one exact commit.
2. It clones the commit to a temporary directory.
3. It makes an RSA key pair for the run. A `fake-tapis` nginx serves the public key in the
   shape of a Tapis tenant document. The auth webhook and `model-catalog-api` trust that key.
4. `isolate.py` rewrites the Compose configuration. The run gets its own project name,
   volumes, networks, image tags and loopback ports. Your own `mint` project does not change.
5. It starts only the scenario's `services` and what they depend on.
6. It runs pytest. Then it deletes every container, network, volume and image of the run, also
   after a failure or Ctrl+C.

Each run writes `.acceptance/runs/<run-id>/`:

| File | Content |
|---|---|
| `result.json` | commit, scenarios, images, pytest exit code, one line per test, `verified`, cleanup |
| `junit.xml` | pytest's JUnit report |
| `stack.log` | build and start output, and the logs of each service |

The exit code is pytest's code. It is 130 after Ctrl+C. It is also non-zero when the stack or the
clone changed during the tests (`verified: false`), or when the cleanup left something behind.

## Add a scenario

1. Make a directory `acceptance/<group>/<name>/`. The group is the area, such as `catalog`.
2. Add `scenario.yml`:

   ```yaml
   title: Only the owner of a model can change it
   services: [model-catalog-api]   # only what the tests call
   ```

3. Add a `test_*.py` file. Write the behaviour in the first line of each docstring. The report
   shows that line.
4. Use the fixtures in `conftest.py`:
   - `catalog`: an `httpx.Client` for `model-catalog-api`, rooted at `/v2.0.0`.
   - `token(username, **claims)`: a signed Tapis-shaped JWT. `key=` signs with another key.
   - `unique_id`: a model id that no other test or run uses.
5. Run `run.py list`, commit, and run the scenario.

For a service with no fixture yet, read its URL from `ACCEPTANCE_URL_<SERVICE>`, for example
`ACCEPTANCE_URL_MODEL_CATALOG_API`. The runner sets one for each service in `services` that has a
port in `compose.yaml`.

Rules for tests:

- Make your own ids. Do not depend on another test or on fixture data.
- Check each write with a new GET.
- If a status is not what you expect, find out why. Do not weaken a test to make it pass. A real
  defect gets its own issue.

## Unit tests

`test_isolate.py` covers each isolation rule. `test_report.py` covers the Markdown report. They
need no Docker.

```sh
cd acceptance && uv run pytest test_isolate.py test_report.py
```

## CI

`.github/workflows/acceptance.yml` runs every scenario on a pull request to `develop` or `main`
that touches `acceptance/`, `model-catalog-api/`, `graphql_engine/`, `docker/`, `compose/`,
`compose.yaml` or the workflow itself. You can also start it by hand (`workflow_dispatch`).

- The `Scenarios` check is required on `develop` and `main`. Branch protection matches the job
  name, so do not rename the job.
- The workflow has no `paths:` filter, because a required check must always report. A first job,
  `Detect stack changes`, reads the changed files of the pull request. When no stack path
  changed, `Scenarios` is skipped, and GitHub counts a skipped job as a pass. When the first job
  fails, `Scenarios` runs.

- The job uploads `.acceptance/` as the artifact `acceptance-runs` for 14 days.
- `report.py` renders `result.json` as a table. The table goes to the job summary and to one
  comment on the pull request. A new push updates that comment and does not add a new one.
- The test job has a read-only token. A second job posts the comment and runs no code from the
  pull request. A pull request from a fork gets no comment, because its token cannot write.
