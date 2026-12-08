# ADR-0006: Modeling ownership is a column, and access inherits from the problem statement

- **Status:** Accepted
- **Deciders:** MetaLearn engineering
- **Related:** design `docs/design/2026-12-07-problem-statement-sharing.md`; runbook
  `docs/runbook-modeling-ownership.md`; the same owner pattern for the model catalog in
  `docs/runbook-catalog-ownership.md`

---

## Context

A problem statement holds tasks, and a task holds threads, the units a user runs models in.
Until this change, access to each of the three came from two places:

- **Provenance.** The `CREATE` row in `problem_statement_provenance`, `task_provenance` or
  `thread_provenance` named the owner. Any signed-in user could insert such a row with any
  `userid`, so anyone could make themselves the owner of anything.
- **Grant rows** in `problem_statement_permission`, `task_permission` and `thread_permission`,
  one table per level. Any signed-in user could insert one for themselves, and a grant on a
  problem statement did not reach its tasks or threads.

The anonymous role could read every problem statement, task, thread and run record. Clients
worked around all of this: the ensemble manager wrote `*` grants with write access on everything
it created, and named `"system"` as the creator.

Users want to share a piece of modeling work with a colleague, and to keep it private
otherwise. Neither is possible while ownership can be forged and a share does not reach the
threads.

## Decision

### 1. The owner is a column the database sets

`problem_statement`, `task` and `thread` each get `owner_username`. Hasura presets it from
`X-Hasura-User-Id` on insert. No client can set or change it; only the admin secret can. Rows
written with the service's own credentials have no owner. Provenance is history only: a user
writes it in their own name, on items they may change.

### 2. Access is decided on the problem statement and inherited

A problem statement is readable by its owner and by holders of a read grant (their own or `*`),
and writable by its owner and by holders of a write grant. A task or thread inherits from its
parent. Creating a task or thread gives nothing by itself, so removing a share removes
everything, including what the colleague created. Only the problem statement's owner manages
grants. Older task and thread grants still count for their own item; nothing new writes them.
A grant to everyone signed in (`*`) is View only; the database refuses `*` with write from any
user.

### 3. One rule, three copies, one table of cases

The Hasura metadata enforces the rule. The ensemble manager and the UI each keep a copy, to
refuse early and to choose which controls to show. All three run the same cases
(`graphql_engine/tests/fixtures/modeling_access_cases.json`), so a copy that drifts fails its
tests.

### 4. Nothing is readable without signing in

The anonymous role loses every problem statement, task, thread and run record table. Run
records (`execution*`, `dataslice*`) are readable only through a thread the caller may read.

### 5. Services check the caller before they use their own credentials

The ensemble manager reads and writes threads and run records with the admin secret. Every route
that does so first runs `requireThreadAccess` (`services/threadAccess.ts`): a verified token, the
thread read with the caller's token, and the write rule for a change. The unified run API's
standing statements and their per-region tasks (`ps-…`, `task-…`) are written only by the
service. The database refuses those ids from users, and the service refuses a standing row that
has an owner.

## Consequences

- Items made by the API are private to their creator. Before, they were writable by everyone.
  Existing `*` write grants become View on migration, except on the unified run API's standing
  statements.
- A create must run with the caller's token, or the item gets no owner. The ensemble manager's
  create paths, including the legacy `POST /threads`, now do.
- An item whose history names no single real user has no owner. Only an admin assigns one
  (runbook).
- The rules add nested `EXISTS` checks to every modeling query. The tables are small.
- Writes on the run-record tables are still open to any signed-in user who knows the ids. That is
  a follow-up.

## Traps for anyone working here

- Do not derive ownership from provenance again. `CREATE` rows are client-written history.
- A Hasura check passes when a comparison is NULL: every owner test carries
  `_is_null: false`.
- A session variable inside `_in` is compared as a literal. Grant checks use an `_or` of two
  `_eq`.
- A child table's update check must equal its insert check, and its parent column must not be
  updatable, or a row can be moved into an item the caller may not write.
- An upsert that names a column the role may not update fails validation outright. This is why
  the data slice resource upsert sends `update_columns: []`.
- A column that links a row to a data slice or a run is not updatable either
  (`LINK_COLUMNS` in `graphql_engine/tests/modeling_access.py`). Re-pointing it would let a
  thread's readers read someone else's slice or run.
- A new ensemble-manager route that takes a thread id and uses the service credentials must call
  `requireThreadAccess` first. Nothing else stops a caller: the server's `securityHandlers` are not
  wired.
