# Owner-provided credentials for flow pieces (private piece source)

## Status

Implemented in this repository (2026-12-08, branch `feat/piece-owner-credentials`): D1-D8 and D10, the API and schema changes, the Ensemble Manager and UI parts. Not built here: D9 (the library loader, a separate repository). Not yet reviewed by security, not applied to any database, nothing deployed. Deviations from the approved design are listed under "Implementation decisions and deviations" in §Decisions. Approved 2026-12-08 (the user took the recommended answer to every open question, §Decisions).

Code references are to this worktree (`develop` as checked on 2026-12-08), except the library, which is the sibling worktree `Semantic-Sensemaking.worktrees/draft-reads-corpus` (not `develop` of the library; its `PINS` may differ from what is deployed). Items marked **UNVERIFIED** were not confirmed in code, docs or live, or could not be checked in this session (no shell was available, so no Python was run). Each inference is marked `**[ASSUMPTION — confirm]:**`.

**Approved:** the declaration shape (§Proposed design D1), the binding rules (D4-D5), the rotation rule (D6), the rollout order (§Rollout), and the answers to Q1-Q14 (§Open questions, §Decisions).

Builds on:
- `2026-11-04-svo-adapter-secrets-store.md` (model-owner scope, `secrets.py`, Phase B user scope)
- `2026-12-03-thread-model-graphs.md` (one pipeline per thread graph; graphs re-point to revisions)
- `2026-11-20-flow-authoring-in-the-ui.md` (piece registration from a GitHub commit, approval)
- `2026-11-19-flows-as-models.md`

Note: `svo-adapter-service/app/step_secrets.py:3` cites `docs/design/2026-11-19-user-secrets-for-flows.md` as the flow-step design. That file is **not** in this worktree's `docs/design/`, and the 2026-11-04 spec has no flow-step design. The flow-step secret design currently exists only in code docstrings. **UNVERIFIED** whether the file exists on another branch. This spec does not depend on it, but the gap should be closed.

## Objective

A flow piece whose code lives in a **private** GitHub repository must run for every user who may run that piece. The piece's owner saves one read-only GitHub token, scoped to that one repository and with an expiry date, once. Every runner's step uses that token to load the piece's code. Runners never store a token and are not shown its value. A runner could still obtain it (R2): this design does not hide the token from the people who run the owner's approved pieces, and the owner is told so.

The design is general: any piece whose code is in a private repository, not only the Semantic Sensemaking library. Flows for SUBSIDE and other projects must fit the same rule. Container-image pieces (Tapis apps) are unaffected: their images must stay public regardless.

Non-goals: making the library repository private (the repository owner's call); creating the token; any deploy, registration or approval performed by this spec; per-runner tokens; a change to model-owner (Tapis app) secrets.

## User need

- **Primary user:** the **piece owner**: the person who registered the piece and whose GitHub-hosted code it runs (`wmobley` for the sensemaking pieces). Knows the science and the flow, is not a security specialist, saves the token once and should not have to think about it again. **[ASSUMPTION — confirm]:** the owner is a single person per piece.
- **Secondary user:** the **runner**: a domain scientist who runs a shared flow or thread graph. Does not write code, has no GitHub access to the repository, must not need to store anything or see a token. **[ASSUMPTION — confirm]:** runners need nothing beyond the normal flow permission.
- **Secondary user:** the **approver** (admin) who approves the piece revision, and must know what credential it uses.
- **Secondary user:** the **token creator** (the `helpfultangent` account holder), who creates the token once and hands it over.
- **Job-to-be-done:** keep a piece whose code is in a private repository runnable by the people it is shared with, without each of them needing GitHub access.
- **Current pain:** the library loader downloads the code with no authentication (`flow_catalog.py:359`, library worktree). Once the repository is private, every revision that downloads that way fails, and registration from GitHub also refuses a private repository (`piece_authoring.py:177-180` answers 404 and sends no credential).
- **Definition of success:** after the repository is private, a runner who has never touched GitHub runs a shared flow and it completes. The owner can see when the credential was used, is warned before it expires, and the runner can see that the piece owner provides the credential; its value is not shown to them (though a runner could obtain it, R2).

**[ASSUMPTION — confirm]:** the roles above. No `requirements-interviewer` profile exists for this task; the user's 2026-12-08 decisions are the only source for the design choices.

## Current code/system summary

Verified in this worktree unless marked otherwise.

1. **Runner-scope secrets (`user`).** A runner stores a secret through `PUT /secrets/{name}` (`svo-adapter-service/app/main.py` ~L7525). Storage is `FernetSecretStore.put` (`app/secrets.py:224-252`), which updates the row in place and bumps `version` (`:234`); the old ciphertext is overwritten (`UPDATE_SECRET`, `:242`). A piece declares what it needs as `runtime_json.secrets` (`app/step_secrets.py:64-105`). The parser accepts only the keys `name, label, env, optional` (`:78`).
2. **Plan-time binding.** `_resolve_flow_secrets` (`main.py` ~L5799-5856) looks up each declaration by `(SCOPE_USER, submitter, name, "")` (`:5830`). It refuses with `FLOW_SECRET_MISSING` (`:5836`), `FLOW_PLAN_NOT_YOURS` (`:5822-5824`), and `FLOW_SECRET_CHANGED` (`:5845-5847`) when the plan's recorded `{owner, id, version}` (`:5839-5844`) disagrees. The plan records these at `main.py:3399`.
3. **Step fetch.** `GET /runs/{run_id}/steps/{step}/secrets` (`main.py:7200-7329`) requires the runner's token (must be the run's submitter, `:7227`) and a per-step HMAC credential (`app/step_secrets.py:322-341`). It re-checks that each row is `SCOPE_USER`, owned by the caller, at the bound version (`:7282-7285`). It writes the `issued` event before claiming the credential (`:7300-7302`), claims it with a compare-and-set (`:7307-7312`), and returns values only in the response (`:7329`).
4. **Model-owner scope (`model_owner`).** Exists for Tapis-app model configurations (`app/secrets.py:33`; `resolve` `:410-430` pins the Tapis app id and version). It is **not** used for flow pieces: `step_secrets.py:11-12` says the model-owner path is separate.
5. **Declarations and names.** `step_secrets.needs()` groups declarations **by name only** (`step_secrets.py:269-293`). Two declarations with one name in a flow merge into one entry. The store lookup is also by name (`main.py:5830`).
6. **Approval.** `approval_sha256` (`app/stored_source.py:349-377`) covers the stored source, entrypoint, `env_from_args` and arguments, and adds `secrets` and `sends_data_to` only when declared (`:372-375`), so an absent key does not change an existing hash. `is_approved` (`:380-383`) requires the current hash to equal the recorded one. `decision()` (`:390`) returns `own`, `approved`, `opt_in`, `denied` or `builtin`.
7. **Guard on changes.** `_guard_secret_change` (`main.py:7492-7513`) refuses a PUT or DELETE while **the caller's own** active runs exist, after reconciling them. It does not consider runs by other users that use the same secret.
8. **Schema.** Migration `1771300000036_adapter_secret/up.sql`: `scope` CHECK allows only `model_owner` and `user` (`:9`); the user unique index is `WHERE scope = 'user'` (`:41-43`); the `configuration_ref` FK and its CHECK are at `:19` and `:32-35`; `bound_secrets` and `credentials_issued` are on `adapter.workflow_run` (`:68-70`). Per the 2026-11-04 spec, the adapter tables have no Hasura permissions (**UNVERIFIED** in this session: `graphql_engine/tests/test_adapter_secret_metadata.py` exists and was not read).
9. **Library loader (sibling worktree, `pieces/flow_catalog.py`).** The stored-source template hard-codes the archive URL under the `helpfultangent` owner (`:339`). It downloads with `urllib.request.urlopen` and no authentication (`:359`), checks the SHA-256 of the **whole archive bytes** (`:361-362`), and extracts to a directory it assumes is `Semantic-Sensemaking-<REF>` (`:371`). `REF` is `6f586c7…` (`:27`). `PINS` in this worktree has `compare-frames` at upstream commit `3100dfd…` (`:244-247`) and `draft-lexicon` as `None` (`:249`, unreleased). Fork pins are never committed (the pieces README says so); the two fork-pinned pieces on dev, `compare-frames` r1 and `draft-lexicon` r5, were registered from local pins. `source()` swaps the archive owner for a fork pin (`:455`). The archive URL is part of the stored source, so it is covered by the approval hash.
10. **Registration from GitHub.** `app/piece_authoring.py`: `source_address` requires an owner/name and a full 40-character commit (`:65-86`). `fetch_source` sends no credential, refuses redirects (`:137-140`), and answers 404 for a private repository (`:177-180`). `verify_commit` calls `api.github.com` unauthenticated (`:218-246`; `_api` `:200-215`). `origin` in `runtime_json` is informational (`:446-449`); what is approved is the stored source and its hash.
11. **UI.** `ui-react/src/lib/user-secrets.ts` calls the Ensemble Manager's `/secrets` routes and maps error codes to sentences (`:39-47`). The flow plan and run screens that show secret readiness are `GraphRunControls.tsx`, `MintThread.tsx` and `lib/flow-errors.ts` (found by search; **UNVERIFIED** what text they show; not read in detail). The approval page is `PieceApprovalPage.tsx` (not read in detail).

## Proposed design

### D1. Declaration: an owner source on a secrets entry

A `runtime_json.secrets` entry may carry `source`:

- `"runner"`: the default, and the only behaviour today. The key is **absent** for every existing piece. The normaliser must not write `source: "runner"` into the stored declaration, because the raw declaration is what the approval hash covers (`stored_source.py:372-375`). An explicit default would change every existing approval.
- `"owner"`: the step uses the piece owner's credential of the same name (D2).

Validation: `source` is one of the two values, else `SECRET_DECLARATION_INVALID` (422). `parse_secrets` must allow the key (`step_secrets.py:78`) and return it when present, so `refuse_stale` (`:180-188`) compares like with like. An owner-source declaration is accepted only when registered by the piece's owner (the author is the owner by construction). The approval page shows `source` for each secret.

### D2. Storage: a new scope `piece_owner`

- **Scope:** a new value `piece_owner`, not `model_owner`. `model_owner` rows must reference a `modelcatalog_configuration` (FK and CHECK, migration `:19`, `:32-35`) and are resolved by Tapis app pin (`secrets.py:410-430`); neither fits a piece.
- **Identity:** `owner_username` = the piece's `owner_username`; `configuration_id` = the piece's stable spec id (not a revision). The approval binding (D4) is what ties a credential to a revision.
- **New column `repository`** (text, `owner/name`): the one repository the credential may read. It is set at store time from the piece's approved source (D9) and checked at plan, fetch and registration (D4, D5, D10). The credential can never be used for another repository, even if an author names one.
- **Unique index:** `(owner_username, name, configuration_id)` `WHERE scope = 'piece_owner'`.
- **Expiry:** `expires_at` (timestamptz, nullable) from the token's expiry, if GitHub reports one (see D6).

### D3. Storing and managing the credential

- The owner stores it with a `PUT` under the owner's own token. The caller must equal the spec's `owner_username`, read through the registry as the caller (the same way `_registry(... seen_by=caller)` is used at `main.py:7253`).
- **Store-time checks** (server side, before encryption): the token reads `repository` (`GET /repos/{owner}/{repo}` answers 200); the expiry header is recorded (**UNVERIFIED**, see D6). The repository's `permissions` field is **not** used as evidence: it likely reports the account's access rather than the token's (**UNVERIFIED**), and the token's creator owns the repository, so a read-only token could still show admin. Instead the owner confirms in the UI, when storing, that the token is fine-grained, read-only on Contents, limited to this one repository, and expires (Q5). The creator's settings remain the real control.
- Values are validated with the existing `validate_fields` (`secrets.py:112-138`), encrypted with the binding tuple (`:164-167`), and never returned. Responses carry names, field names, version and dates only, as today.
- The management routes are `PUT/GET/DELETE` on the adapter, proxied by the Ensemble Manager as `/secrets` is today (2026-11-04 spec, Status).

### D4. Binding at plan (for `source: owner` declarations)

For each owner declaration of each step:

1. The step's piece is **approved as it is now**: `is_approved(spec)` (`stored_source.py:380-383`). An unapproved piece is refused at plan.
2. The runner may run it: `decision()` returns `own`, `approved` or `opt_in` (`:390`).
3. The row is `scope = piece_owner`, `owner_username = spec.owner_username`, `configuration_id = spec.id`, `name` matches, fields cover the env map (as `_resolve_flow_secrets` checks today, `main.py:5831`).
4. The row's `repository` equals the repository of the approved source (the source's constant; see D9).
5. The plan's `secret_bindings` record carries `{scope, owner, id, version, spec_id, approval_sha256}`. The owner check at `main.py:5843` becomes scope-aware: for `piece_owner` the recorded owner is the piece owner, not the submitter.

A missing credential fails at plan with a coded refusal that says the **piece owner** has not provided it. The runner cannot fix it. The message names no secret value and no field values.

### D5. Fetch at step time

The checks at `main.py:7282-7285` become scope-aware. For `piece_owner` rows the step additionally requires:

- the spec is still approved, and its current `approval_sha256` equals the bound one (so a changed or lapsed piece gets no credential);
- the row's `owner_username` still equals the spec's owner (from the plan, not from the caller);
- the version is still the bound version (D6 says which version stays readable);
- the run's submitter may still run the piece (the existing trust rule, `main.py:7258-7260`).

The runner's own identity check (`main.py:7227`) is unchanged. Delivery is authorised only for a run whose submitter may run an approved piece of the credential's owner; a runner could still obtain the value (R2). The fetch returns the owner's values to the step in the same response as runner values, the same way (`main.py:7329`), and registers them with the log scrubber (`secrets.py:440`).

The owner's credential is **never** sent to the library's download host by the adapter. The adapter hands it only to the step's fetch (which the runner could also make, R2), and the library bootstrap (D9) is the one place that uses it.

### D6. Rotation, deletion and expiry

Today a replace updates the row in place and the old value is gone (`secrets.py:234`, `:242`), and the change guard looks only at the caller's own runs (`main.py:7492-7513`). For a credential used by other people's runs, that rule is wrong in both directions.

Rule (Q3):

- **Replace** is allowed while the owner has no run of their own in progress (review fix M2: a step of the owner's own run holds the owner's Tapis token, so it could swap the credential), and never blocked by other people's runs. The new value becomes the version used by **new** plans. Runs already planned keep the version they bound. The previous version stays encrypted until no active run is bound to it (a superseded row or a `secret_version` table; **schema decision**, see Q3). Its purge runs after its last active run ends.
- **Delete** is refused while the owner has a run of their own in progress, and while any active run, by anyone, is bound to any version of that credential (open runs are reconciled with Tapis first, so a run that has ended does not block). Owner-facing, it returns a count and not the runners' identities. **Revoke** (`DELETE ?revoke=true`, owner only) deletes the credential and every retained version at once, whatever is bound; the steps of runs bound to it then fail closed (`SECRET_REMOVED`). It is the way out when the token may have leaked.
- **Expiry:** if GitHub reports a token expiry, store `expires_at` and warn the owner in DYNAMO (the Saved credentials page and the piece page; no e-mail) at 14 days and on the day (Q14). At run time, when the library download is refused with an authentication error, the step fails with the library's own code in its error text (`SSM_LIBRARY_AUTH_REJECTED`; `SSM_GITHUB_TOKEN_MISSING` when the step was given no token) and the UI words it as: the piece owner must replace the token. The adapter emits no run-level code for this, because the loader runs inside the step. There is no silent fallback to unauthenticated code. **UNVERIFIED:** that GitHub sends the expiry in a response header (of the `github-authentication-token-expiration` kind) for fine-grained tokens.

### D7. What the owner and the runner see

- **Owner:** status per credential (stored, version, `repository`, `expires_at`, last used), the count of active runs bound to it, and the list of `issued` events with run id, time and step. Runner identities are **not** shown by default (Q2).
- **Runner:** the plan and run screens say that the step uses a credential the piece owner provides, with a readiness line (`"provided by the piece owner"`, or `"the piece owner has not provided this yet"`). No value, and no secret name, as with `credentials provided by the model owner` for model owners (2026-11-04 spec, Decisions). Error text from D4 and D5 names no value. This is a display rule, not a guarantee: a runner is not shown the value, but could obtain it (R2, and Decisions, 2026-12-08).

### D8. Acknowledgement

**[ASSUMPTION — confirm]:** on first store, the owner acknowledges (as `acknowledged_at` for model owners, `secrets.py` and the 2026-11-04 spec) that anyone who runs the owner's approved pieces could obtain the token (it is also held by every such step process while it runs), and that the token must be read-only and single-repository. Recorded on the row.

### D9. Library side (separate repository; described only)

The stored-source template in the library (`flow_catalog.py`, `_load_library`, `:349-371`) changes as follows when a credential is present (the approval hash covers the template, so the change is approved with the piece):

- Download the **pinned commit** through the GitHub REST tarball endpoint for the repository in the source constant, with `Authorization` only for `api.github.com`. The download never uses an unauthenticated path for an owner-credentialed piece.
- **Redirects are handled explicitly.** The REST tarball endpoint answers with a redirect to a download host. `urllib.request.urlopen` follows redirects by default, and `HTTPRedirectHandler.redirect_request` copies every request header except `Content-Length` and `Content-Type` to the new request, so an `Authorization` header added with `add_header` **would** reach the redirect host (checked in the CPython source, 2026-12-08). A header added with `add_unredirected_header` is not copied. The template therefore installs its own redirect handler that does not carry the credential to any host other than the GitHub API, and refuses any other host.
- **Hash:** keep today's check, the SHA-256 of the downloaded archive bytes (`:361-362`), now of the tarball endpoint's download, recorded in the source and covered by the approval hash (Q9). Two downloads of the same commit's archive gave the same bytes on 2026-12-08; the tarball endpoint's form is checked the same way when a revision is pinned. If a re-download ever fails the check, the run fails with a coded error, and a manifest of extracted files (sorted paths, SHA-256 of each) is the fallback design.
- **Extraction:** detect the single top-level directory instead of assuming `Semantic-Sensemaking-<REF>` (`:371`). The `_pinned` name check (`:430`) stays.
- **Remove the credential** from the step's `inputs` and environment before the library's code runs, and never write it to disk. The step wrapper keeps the value in its own memory (`_svo_fetched`, `_svo_hidden` in `stored_source.py`) so that it can mask it in output; it is not cleared from the process.
- **Pins and README:** a revision that uses owner credentials gets a new revision number (the library's rule, `REVISION`, `flow_catalog.py:232-233`). `PINS` comments say which revisions need a credential. The README states the private-access requirement.
- **Forks:** a fork pin is a different repository and the owner credential is for one repository. Owner-credentialed revisions cannot use a fork pin (Q13).

### D10. Registration from GitHub (`piece_authoring.py`)

When the author names a repository the adapter cannot read without a credential, the adapter reads the file and the commit using the owner's stored credential for that `repository` (D2), sent **only** to `api.github.com`:

- the file comes from the repository's contents API at the full commit (**UNVERIFIED** that the contents endpoint with a raw media type returns the bytes directly without a redirect; if it redirects, the redirect is refused as `_get` refuses redirects today, `:137-140`);
- `verify_commit` (`:218-246`) uses the same credential so that a private repository is not refused as "not found";
- the credential is used only if its `repository` equals the named repository, else refused;
- the owner stores the credential **before** registration (the order is part of the flow).

`build_piece` and `preview` are unchanged: the stored source is still fetched, hashed and shown for approval.

## Files likely affected

Monorepo (this repository):
- `graphql_engine/migrations/<new>_piece_owner_secret/{up,down}.sql`: the `scope` CHECK (currently `:9`), the `piece_owner` unique index, the `repository` and `expires_at` columns; plus the superseded-version table if Q3 chooses it.
- `graphql_engine/tests/test_adapter_secret_metadata.py` and `test_adapter_secret_permission_guard.py`: extend, not changed in intent (no Hasura permissions for adapter tables).
- `svo-adapter-service/app/step_secrets.py`: the `source` key (D1), refuse a declaration set that uses one name under both sources (D1, Q4).
- `svo-adapter-service/app/secrets.py`: `SCOPE_PIECE_OWNER`, the store rules, retention (D2, D6).
- `svo-adapter-service/app/main.py`: `_resolve_flow_secrets` (~L5799-5856), the plan's `secret_bindings` (~L3399), `fetch_step_secrets` (~L7200-7329), owner routes near `put_user_secret` (~L7525), `_guard_secret_change` (~L7492) for owner credentials.
- `svo-adapter-service/app/piece_authoring.py`: credentialed fetch and `verify_commit` (D10).
- `svo-adapter-service/app/hasura.py`: queries by scope, owner events, and active runs bound to a credential.
- `svo-adapter-service/app/stored_source.py`: `check_plan` and `approval_sha256` (no change expected; tests added to prove existing hashes are unchanged).
- `mint-ensemble-manager/`: proxy routes and CORS methods for the owner routes (**UNVERIFIED** file list; the 2026-11-04 spec records that CORS methods were widened before).
- `ui-react/src/lib/user-secrets.ts` (owner routes, messages), `ui-react/src/pages/PieceApprovalPage.tsx` (source, credential status), `GraphRunControls.tsx`, `MintThread.tsx`, `lib/flow-errors.ts` (runner text), and tests.
- `docs/` (per §Documentation plan).

Sibling library repository (separate PR, not in this spec's file list except as "library changes"): the stored-source template and `PINS`/`README` (D9).

## API/schema changes

- **Declaration:** `secrets[].source` = `runner` (default, key absent) or `owner`.
- **Table `adapter.secret`:** `scope` CHECK adds `piece_owner`; new unique index for `piece_owner`; new columns `repository TEXT`, `expires_at TIMESTAMPTZ`. **Migration required.** Hasura: no change if adapter tables keep no permissions (**UNVERIFIED** against the metadata tests).
- **Retention (Q3):** either a `superseded_at` column on `adapter.secret` rows keyed by version, or an `adapter.secret_version` table. **Chosen at implementation and recorded under Decisions.**
- **Plan and run record:** `secret_bindings` and `bound_secrets` step entries gain `scope`, `owner`, `spec_id`, `approval_sha256`. The existing `FLOW_SECRET_CHANGED` check becomes scope-aware.
- **Routes (adapter):** `PUT|GET|DELETE /piece-secrets/{spec_id}/{name}`, `GET /piece-secrets/{spec_id}` (status and usage). The Ensemble Manager proxies them under its own prefix (name to be chosen; the runner routes are `/v1/secrets`).
- **Error codes (to be named):** the piece owner has not provided the credential (plan, 422); the piece's approval changed since planning (409); repository mismatch (422); the credential was rejected at run time (run fails); the credential expired.
- **Env:** none. The library's pins change through the library repository.

## Data flow

```
Owner (token created by the helpfultangent account, saved by the owner)
  -> PUT /piece-secrets/{spec_id}/{name}   [owner = piece owner; repository; read-only checks]
  -> encrypted, bound to (scope, owner, spec_id, name, version, repository)

Author registers piece from GitHub (after the credential is stored)
  -> piece_authoring: file and commit read with the credential, sent to api.github.com only
  -> stored source + archive sha256; approval shown with source=owner

Admin approves the revision -> approved_source_sha256 (covers source, declaration, source=owner)

Runner plans flow
  -> _resolve_flow_secrets: piece approved? runner may run? owner row present, repository matches, fields cover env
  -> plan.secret_bindings = {scope, owner, id, version, spec_id, approval_sha256}

Runner submits -> run row bound_secrets (ids and versions, no values); per-step HMAC credential as today

Step (wrapper) -> GET /runs/{run}/steps/{n}/secrets (runner token + step credential)
  -> checks: submitter, active run, approval unchanged, owner unchanged, version bound, trust rule
  -> values returned (no-store); issued event recorded before the claim
  -> library bootstrap: hash-checked download of the pinned commit, token used only there, removed from inputs and the environment before the piece runs

Rotation: new plans bind the new version; old version kept until its last active run ends
```

## Risks and tradeoffs

- **R1. Approved code holds the token in its step process.** Once a piece is approved, its code (including the library it loads) runs in the same process as the token. The control is the approval, not the platform. The design must hold these properties: the token is used only by the bootstrap; it is removed from the step's inputs and environment before the piece's code runs (the wrapper keeps it in memory for masking); it never reaches a log, an error, a provenance record or a plan (the sentinel test in §Test plan); it is not written to disk. An approved piece can still do harm with the token; the limit is that a read-only, single-repository token reaches only that repository's code. This is the accepted tradeoff (see Decisions).
- **R2. Every runner's step holds the token while it runs, and a runner can obtain it** (larger exposure set than the owner alone). A run's pipeline arguments, including the per-step fetch credential, are readable by the run's submitter, who also holds their own Tapis token, so a runner can fetch the value the step is given. This is accepted (Decisions, 2026-12-08): the owner is told in the acknowledgement. Mitigated by a read-only single-repository token (the limit is that a leak lets someone read code); by revocation at the token's creator (`helpfultangent`) at any time; and by the owner's revoke (D6).
- **R3. Public forks.** When a public repository goes private, its public forks are split off into a new network and stay public, so the code would remain readable there (GitHub docs, "What happens to forks when a repository is deleted or changes visibility", checked 2026-12-08). Pieces pinned to a fork break. Forks must be made private or deleted, and fork-pinned revisions re-pointed, before or with the privatization (Rollout step 5).
- **R4. Who can create the token.** The owner's personal account cannot be assumed to create a fine-grained token for a repository owned by another personal account. GitHub's docs disagree across versions on whether a collaborator's fine-grained token can reach another user's repository (checked 2026-12-08). Either way the token is tied to its creator and stops working if the creator loses access. The user's decision is that `helpfultangent` creates it.
- **R5. Expiry breaks every run at once.** Runs fail when the token expires. Mitigations: warning (D6), a coded error with no silent fallback, and the expiry stored (**UNVERIFIED** header).
- **R6. Rotation versus other people's runs.** Blocking replace while any run is active would stop the owner from rotating whenever anyone is running. Retaining old versions (D6) keeps rotation free at the cost of a retention table and a purge job.
- **R7. Name collisions.** `needs()` and the store lookup are by name (`step_secrets.py:269-293`, `main.py:5830`). A runner's `model_server` and an owner's `model_server` in one flow would merge. Mitigation: refuse a piece, flow or graph plan that uses one name as both a runner and an owner credential (Q4).
- **R8. Redirects and header replay.** The download's redirect target must never receive the token (D9). urllib's default redirect handling forwards the header (D9), so the template must not rely on it.
- **R9. Hash stability.** Hashing archive bytes (`flow_catalog.py:361-362`) may fail on a re-download, which would fail every run. Two downloads matched on 2026-12-08, so the archive hash stays (Q9); a failed check is a coded run error, and a manifest of extracted files is the fallback if GitHub's archive bytes ever change.
- **R10. The adapter holds one more class of secret.** The owner token joins the encrypted store. Compromise of the adapter exposes it, as it exposes every stored secret (2026-11-04 spec, Risks). The same ring and redaction controls apply.
- **R11. Privatization breaks every revision that downloads without a token** (Rollout step 6). Those revisions must be made unplannable, not deleted, so that rollback is possible.
- **R12. Ownership handover.** If the owner leaves, the credential and the piece can be stranded. No handover is designed (Q6).
- **R13. Public-repository disclosure.** Both `mintproject/mint` and the library may be public. This document describes properties, not attack steps, and must not gain host, pod, token or secret names beyond what the code already shows.

## Alternatives considered

- **Option 1 (chosen by the user, 2026-12-08): the step fetches the piece owner's credential at start,** the way `model_server` is fetched today, bound only to the owner's approved revisions. Pros: smallest build (it reuses the step fetch, the HMAC credential and the scrubber); no new download service; no code path that stores archives. Cons: the token is in every approved run's step process (R1, R2).
- **Option 2 (my first recommendation; rejected by the user once the token was read-only): the adapter downloads the library at submit with the owner's token and serves the archive to each step through its per-step credential,** so the steps never see the token. Pros: the token never leaves the adapter; the steps never hold it; one download per submit; a single place to audit. Cons: the adapter becomes a code-fetching service with GitHub egress and must store and size archives (**UNVERIFIED** library size); it adds a new delivery path for code (a second trust channel for bytes that steps then trust by hash); the library loader is redesigned, not patched; a larger build. With a read-only single-repository token, the extra isolation was judged not worth that build.
- **Per-runner tokens:** rejected by the user. Each runner would need GitHub access to the repository and a token created by that runner, which is a collaborator's job that the personal-account model does not support (R4).
- **Classic personal access token:** rejected by the user. It reads and writes every repository the creator can reach.
- **GitHub App installation token:** not evaluated in this session (**[ASSUMPTION — confirm]:** it is a candidate for a later revision, because its tokens are short-lived and scoped by installation; it would need an app owned by an account or organisation).
- **Vendor the library into a container image:** not evaluated in this session. It would move the code into an image that must then be public (or private with a pull credential). Out of scope for this spec.
- **Keep the repository public:** the status quo. Not a choice this spec makes (the repository owner's call).

## Test plan

- **Declaration:** `source` absent normalises exactly as today; `source: owner` accepted; bad values refused (422); a golden test that approval hashes of existing pieces are unchanged (`stored_source.approval_sha256`, `:349-377`).
- **Name collision:** a runner's and an owner's declaration with one name in one flow are refused at plan (Q4).
- **Plan binding:** owner credential present, missing, repository mismatch, fields incomplete, piece unapproved, runner not allowed. A runner's own same-name credential is never used for an owner declaration. The plan records scope and approval hash.
- **Fetch:** approval changed after plan refused (409); owner changed refused; version rotated mid-run serves the bound version; the old version is purged only after its last active run; the single-use claim (`ISSUE_STEP_SECRETS_IF`, `main.py:7307`) still holds; no-store headers; the rate limit.
- **Store:** only the piece owner may PUT or DELETE; storing requires the owner's read-only confirmation (Q5); expiry recorded; delete refused while any run (by anyone) is bound.
- **Sentinel leak test (merge gate):** a known token value must not appear in logs, 4xx and 5xx bodies, error text, plan JSON, run rows, provenance, events or the library's stderr, across the owner, plan, submit and step paths. Mirrors the 2026-11-04 spec's gate.
- **Library (sibling repository):** a local test server (no GitHub) checks that the credential is sent only to the API host, that a redirect to another host gets no credential, that the hash check fails on a changed archive, that the top-level directory is detected, that the credential is cleared before the piece runs, and that a public piece's path is unchanged.
- **Registration:** a private repository read with the owner's credential; the commit check with the credential; refusal when the credential's repository differs; no credential sent to a non-API host; a public repository still works with no credential.
- **EM and UI:** owner routes proxied with the right CORS methods; the runner's readiness text; the approval page shows `source` and credential status; error codes map to sentences; no value in the DOM or the console.
- **Dev end to end:** after rollout step 1, a private test repository with an owner credential; a shared flow run by a second account completes; rotation under an active run; a revoked token fails with the coded error.

**[ASSUMPTION — confirm]:** the dev test uses a private repository owned by a test account, not the library repository.

## Documentation plan

- DYNAMO guide: a section for piece owners (store the token, when it expires, rotate, what runners see), written only for verified behaviour.
- DSO adapter docs (in the DSO repository, not this one): the owner routes, the `source` declaration, the error codes, the retention rule.
- Runbook: rotation, revocation at the token's creator, expiry incident, forks and privatization.
- Library README and `PINS` comments (sibling repository): which revisions need a credential; the private-access requirement.
- No token value, host name or pod name in any document.

## Rollout/rollback plan

The order is fixed, and each step depends on the one before it.

1. **Build and deploy the owner-credential support on dev first.** **Hard gate:** migration `1771300000054` and the Hasura metadata must be applied BEFORE the adapter image is deployed, because `hasura.py` `_SECRET_META` selects the new columns for every secret operation, so an adapter that runs first breaks all secret reads (runner secrets included). Then: (migration with a named applier and a schema dump first, as in the 2026-11-04 rollout; merges only with the user's go-ahead). Existing pieces are unchanged because the default is absent.
2. **`helpfultangent` creates the token** (fine-grained, Contents read-only, that one repository, with an expiry date). The owner (`wmobley`) saves it in DYNAMO as an owner credential for the piece.
3. **Release the library change upstream**, register new piece revisions with `source: owner` and the new template, and re-point the flows and thread graphs (2026-12-03 spec: one pipeline per graph) from the old revisions to the new ones. Approve the new revisions.
4. **Only then make the library repository private.**
5. **Make the owner's public fork private or delete it** (public forks stay public when the parent goes private; GitHub docs). Re-point any fork-pinned revision first.
6. **Retire the old revisions:** every revision that downloads without a token will fail once the repository is private. On dev these are the sensemaking pieces pinned at library commit `6f586c7` (six to nine, per the user's notes), the fork-pinned `compare-frames` r1 and `draft-lexicon` r5, and every flow built on them. Retire by removing their approval, so they are unplannable but not deleted.

**Rollback:** make the library repository public again. Old unauthenticated revisions work again because they were not deleted (step 6 is last and reversible). Owner credentials remain stored; if the token is compromised, revoke it at the creator's account. Code rollback: the `source` key is ignored by older code only if absent, so existing pieces are safe; a down-migration drops `piece_owner` rows, so export them first.

## Open questions

All answered on 2026-12-08 (§Decisions). None open.

## Decisions

Recorded 2026-12-08, from the user's decisions in the requesting session:

- Use a **read-only** token: fine-grained, Contents read-only, one repository only, with an expiry date. Accepted rationale: with a read-only single-repository token, a leak lets someone read that repository's code.
- **One owner-provided token** used by every runner's steps, not per-runner tokens. The piece owner saves it once.
- **`helpfultangent` creates the token; `wmobley` saves it in DYNAMO.** Reason: `helpfultangent` is a personal account, and a fine-grained token may reach only repositories owned by the creator's account or an organisation the creator belongs to (GitHub's docs disagree across versions on whether a collaborator's token can reach it; checked 2026-12-08). A classic token is rejected (it reads and writes every repository the user can reach).
- **Option 1 chosen:** the step fetches the piece owner's credential at start, bound only to the owner's approved revisions. Option 2 recorded as rejected, with its tradeoffs kept above.
- Scope: making the repository private, creating the token, any deploy or registration are out of this spec. Container-image pieces are unaffected.
- The design is general (any piece whose code is in a private repository), not sensemaking-specific.

Answers to the open questions (2026-12-08, the user took every recommendation):

- **Q1 Scope and key:** a new scope `piece_owner`, one stored credential per piece (keyed by the stable spec id), usable by every approved revision; the approval hash binds the revision.
- **Q2 Owner visibility:** the owner sees counts, times and run ids of use, not runner identities.
- **Q3 Rotation:** a replaced version stays (encrypted) until the last run bound to it ends; rotation is never blocked by other people's runs.
- **Q4 Name collisions:** refused. A piece, flow or graph plan may not use one name as both a runner and an owner credential.
- **Q5 Read-only evidence:** the owner confirms in the UI that the token is read-only; the repository `permissions` field is not used (it likely reports the account, not the token).
- **Q6 Handover:** not now; a follow-up.
- **Q7 Acknowledgement:** yes, one confirmation on first store. Reworded 2026-12-08: that anyone who runs the owner's approved pieces could obtain the token.
- **Q8 Public pieces:** one template with an optional token; public repositories still download without one.
- **Q9 Hash:** keep the archive-bytes SHA-256; a manifest only if GitHub's archive bytes ever change.
- **Q10 Option 2:** rejected, as recorded above.
- **Q11 Redirects:** the token is sent so that it is never copied to a redirect host (`add_unredirected_header` or an explicit handler); urllib's default handler copies it (checked in the CPython source).
- **Q12 Approval:** the same admin approval as other pieces.
- **Q13 Forks:** owner-credentialed revisions cannot use a fork pin.
- **Q14 Expiry warning:** 14 days ahead and on the day, shown in DYNAMO only.

### Review fixes and follow-ups (2026-12-08)

Applied after review, in this branch:

- **H1:** registering from a private repository no longer rebinds the caller's Tapis token to the repository credential, so the catalog calls carry the caller's token only; an end-to-end test covers the route.
- **M1:** classic GitHub tokens are refused (`PIECE_OWNER_TOKEN_CLASSIC`), by prefix and by a scopes header on the probe response.
- **M2, M3:** the owner's own active runs block replace and delete; delete reconciles bound runs first; `?revoke=true` is the owner-only override.
- **QA-1:** resuming a paused flow binds the current credential version (owner and approval hash must still match; a deleted credential still fails as missing).
- **QA-6:** the UI words the library's `SSM_LIBRARY_AUTH_REJECTED` and `SSM_GITHUB_TOKEN_MISSING` (and the other `SSM_LIBRARY_*` load failures) from the step's error text. **QA-7:** the graph run controls disable Start run while an owner credential is not provided.
- **H2, L1:** wording only, see the 2026-12-08 entries below and D9, R1, R2.

Follow-ups NOT done here:

- **M4:** include `owner_username` in the approval hash when an owner declaration exists.
- **M5:** `rotate_all` to cover `adapter.secret_version` (retained versions) as well as live rows.
- **L2:** anchor `repository_of_source` with `https://` and a left boundary, so a look-alike address inside other text cannot name a repository.
- **L3:** warn at registration that the file lands in the catalog at the piece's visibility.
- **QA-4:** the narrow race in which a purge runs between a version being retained and its replacement being written. Done 2026-12-20: the purge keeps a version that is still live (migration `1771300000057_piece_owner_atomic_purge`, findings F1 and F2 in `.claude/skills/verify-piece-owner-credentials/SKILL.md`).

### Implementation decisions and deviations (2026-12-08)

Decisions the implementation had to make, and where it departs from the text above.

- **Deviation: the credential is keyed by repository, not by spec id (Q1, D2).** A registered revision gets a new process id every time (`new_process_id`), so a credential keyed by one spec id would not be usable by the next revision, and D10's "stored before registration" cannot hold for a piece whose spec does not exist yet. The row's `configuration_id` and `repository` are the lower-case `owner/name`; the identity key is `(owner, name, repository)`. The binding rules are unchanged: the row's owner must equal the piece's owner, the repository must equal the one repository the piece's stored source names, and the approval hash binds the revision. Routes are `/piece-secrets/{github_owner}/{repo}/{name}` and `/piece-secrets`. Confirmed by the user on 2026-12-08: one saved token serves all the owner's approved pieces whose source names that repository.
- **Repository of a piece.** Derived by the adapter from the piece's stored source: the one repository named by a GitHub API, archive, raw or github.com address. A source naming none or several gets no credential (`PIECE_OWNER_REPOSITORY_MISMATCH`). The library's template must therefore carry the repository as a literal address.
- **Q3 retention shape:** a new table `adapter.secret_version (secret_id, version, ciphertext, fields, superseded_at)`, not a column, because the live row's unique indexes are per identity. On replace the previous version is copied there first. A version is purged when no active run is bound to it (`bound_secrets` contains its id and version); the purge runs after each replace and in the poller loop (`sweep_superseded_secrets`). Delete removes the versions with the credential. Key-ring rotation (`rotate_all`) does not cover retained versions: a retired key would make a retained version unreadable (the run's fetch then fails closed).
- **Replace is never blocked by other people's runs.** Review fix M2: it and delete are refused while the owner has a run of their own in progress (reconciled with Tapis first, the same guard as a runner's own secret), because a step of that run holds the owner's Tapis token. Delete is refused while any run is bound (count only, reconciled first); `?revoke=true` overrides that, owner only.
- **Error codes:** `PIECE_OWNER_CREDENTIAL_MISSING` (422), `_EXPIRED` (422 at submit), `PIECE_OWNER_PIECE_NOT_APPROVED` (422), `PIECE_OWNER_REPOSITORY_MISMATCH` (422/409), `PIECE_OWNER_CREDENTIAL_CHANGED` (409), `PIECE_OWNER_APPROVAL_CHANGED` (409 at fetch), `PIECE_OWNER_CREDENTIAL_IN_USE` (409), `PIECE_OWNER_CONFIRMATION_REQUIRED`, `PIECE_OWNER_ACKNOWLEDGEMENT_REQUIRED`, `PIECE_OWNER_TOKEN_INVALID`, `PIECE_OWNER_TOKEN_REJECTED` (422), `SECRET_NAME_BOTH_SOURCES` (422). Added by review: `PIECE_OWNER_TOKEN_CLASSIC` (422; classic tokens are refused by prefix and by a scopes header on the probe response) and `SECRET_LOCKED_BY_RUN` (409, the existing code, now also on owner credentials). The library's run-time failure is the library's `SSM_LIBRARY_AUTH_REJECTED` in the step's error text (D9); there is no `PIECE_OWNER_CREDENTIAL_REJECTED`, and the UI sentence that waited for it was removed.
- **A missing owner credential is reported at plan (`owner_credentials`, not ready) and refused at submit**, the same split as a runner's own secret, not refused at plan.
- **Plan bindings:** owner bindings share `secret_bindings`, keyed `<spec id>:<name>` (a runner's name has no colon), and carry `scope, id, version, owner, spec_id, repository, approval_sha256`. The run's `bound_secrets` items carry the same, and the `bound` audit event uses scope `piece_owner`.
- **Owner-only declaration check** is by construction (the registering caller owns the piece); the credential is used only when its owner equals the piece's owner.
- **Ensemble Manager:** `/v1/piece-secrets` (list, get, put, delete) relays the adapter's answer unchanged through `adapterForward`. CORS needed no change: the service uses the default `cors()`, which allows PUT and DELETE. The flow plan carries `owner_credentials` and `owner_credentials_ready`.
- **UI:** the owner stores and sees the credential on the Saved credentials page (section "Credentials for your pieces"): every PUT needs the Q5 read-only confirmation, first store needs the Q7 acknowledgement, expiry warnings at 14 days, on the day and after (DYNAMO only), and use as counts, times and run ids. The approval page shows each secret's `source` and whether the owner provided it, with a link to the owner's form. Runners are told in the run dialog, the graph run controls and the error text that the owner provides it, or has not provided it yet; no name, no value.
- **Contract note for the library:** the stored declaration's `env` maps a task input to a secret field (`{"SSM_GITHUB_TOKEN": "token"}`), the existing shape; the credential's token is the field `token`. The example `{"token": "SSM_GITHUB_TOKEN"}` in the hand-over note is the reverse and is refused by the existing parser.
- **UNVERIFIED:** GitHub's expiry header name and format (parsed from `github-authentication-token-expiration`, `YYYY-MM-DD HH:MM:SS UTC`; absent is recorded as no expiry); that the contents API with the raw media type returns the bytes without a redirect (a redirect is refused); a live migration (the SQL was checked only by its text and the metadata tests); nothing was run against GitHub, Hasura or Tapis.

## User feedback / decisions

- 2026-12-08: decisions above recorded from the requesting session.
- 2026-12-08: the user approved the spec with every recommended answer to Q1-Q14 ("take the recommendations"). Status Approved. Remaining `UNVERIFIED` items are checks for implementation, not open decisions.
- 2026-12-08: the token `helpfultangent` created is fine-grained and reads this library's repository, and it also reads a second private repository of theirs. The user confirmed that repository holds code only, no governed data, so the accepted risk stays "a leak lets someone read code" (now two repositories' code). DYNAMO still uses the credential only for the one repository a piece's source names (D2).
- 2026-12-08: the token has no expiry date (GitHub sent no expiry header). The user accepted this: no expiry warning will appear for it, and it is cut off by deleting or regenerating it at its creator's account and replacing it here.
- 2026-12-08: the library contract was reconciled with this implementation: `github_read` declares `{"SSM_GITHUB_TOKEN": "token"}`, and the opted-in template writes the tarball address in full, so `repository_of_source` finds exactly one repository in every opted-in sensemaking piece (checked by running the adapter's own parser and finder on generated sources).
- 2026-12-08: the user confirmed the Q1 deviation (credential keyed by owner, name and repository, not by spec id).
- 2026-12-08: the user reviewed the exposure (H2) and chose "Accept and reword" over the adapter-download option and the active-task window: a runner can obtain the owner's token, because a run's pipeline arguments, including the per-step fetch credential, are readable by the run's submitter, who also holds their own Tapis token. The user's reasoning: "a leak lets someone read code"; now, any runner of the owner's approved pieces could obtain the token. Every claim that runners never see or obtain the value was removed from this spec, the adapter docs and the UI, and the owner's acknowledgement now says that people who run their pieces could obtain the token.
