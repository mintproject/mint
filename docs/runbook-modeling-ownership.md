# Runbook: modeling ownership and sharing

Who may see and change a problem statement, its tasks and its threads, and how an operator
assigns owners. Design: `docs/design/2026-12-07-problem-statement-sharing.md`.

## The rules

| | Read | Change, add tasks and threads, run models | Delete | Share |
|---|---|---|---|---|
| Problem statement | owner, View, Edit | owner, Edit | owner | owner |
| Task | as its problem statement | as its problem statement | problem statement owner; its creator while they have Edit | n/a |
| Thread | as its problem statement | as its problem statement | problem statement owner; its creator while they have Edit | n/a |

- The owner is the `owner_username` column on `problem_statement`, `task` and `thread`. The
  database sets it from the caller's session when the row is created. A client cannot name it,
  and only the Hasura admin secret can change it.
- A share is a row in `problem_statement_permission`: View is `read = true, write = false`, Edit
  is `read = true, write = true`. The row's `user_id` is a Tapis username, or `*` for everyone
  signed in. `*` gets View only: the database refuses a `*` row with `write = true` from any user,
  owner included. Only the admin secret can write one (see "After the migration").
- A share covers the whole problem statement: every task and thread under it, including ones
  added later.
- Creating a task or thread gives the creator nothing by itself. A colleague whose share is
  removed loses everything under the problem statement, including the threads they created.
- Only the problem statement's owner adds, changes or removes shares, at every level.
- Provenance (`*_provenance`) is history only. A user can write history only in their own name,
  only on items they may change, and only the owner or creator may write a `CREATE` row.
- Nothing about problem statements, tasks, threads or their run records is readable without
  signing in.
- Older items may carry grants on a task or thread (`task_permission`, `thread_permission`).
  They still count, but only for that task or thread. Nothing creates new ones.
- A link from a thread to a data slice or a run (`thread_data`, `thread_model_io`,
  `thread_model_execution`) is added or removed, never re-pointed. Users cannot change the
  execution a run's bindings or results belong to, or an execution's id.

The rules live in `graphql_engine/metadata/tables.yaml`. The ensemble manager
(`modelingAccess.ts`) and the UI (`src/lib/modeling/access.ts`) each carry a copy, to refuse
early and to decide which controls to show. All three run the cases in
`graphql_engine/tests/fixtures/modeling_access_cases.json`.

### The unified run API

Each app has one standing problem statement (`ps-` followed by 16 hex digits), with one task
per region (`task-` followed by 16 hex digits). The ensemble manager writes both with its own
credentials, so they have no owner, and no user can delete them or change their shares. The
standing statement carries a `*` grant with `read = true, write = true`, so every signed-in user
can add runs. Each run is a thread owned by the user who submitted it; "your runs" are the
threads you own.

No user can create a problem statement whose id starts with `ps-`, or a task whose id starts
with `task-`: the database refuses it. The standing rows can only be created by the ensemble
manager, and only with the Hasura admin secret (`HASURA_GRAPHQL_ADMIN_SECRET`, set by the chart
and by `compose.yaml`). If the secret is missing, the ensemble manager logs in through Keycloak
as an ordinary user, and runs through the unified API fail.

## Before the migration: what it will assign

Migration `1771300000051` sets an owner only where exactly one `CREATE` row names the item, and
that row names neither `system` nor an email address. Standing statements and their tasks never
get one.

Run this query before applying the migration (it is read-only). It lists, per item, the owner
the migration will assign or the reason it assigns none. It reads only provenance, so it gives
the same answer after the migration.

```sql
WITH ps_creates AS (
    SELECT problem_statement_id AS id, count(*) AS n, min(userid) AS userid,
           string_agg(DISTINCT userid, ', ') AS names
      FROM problem_statement_provenance WHERE event = 'CREATE' GROUP BY problem_statement_id
), task_creates AS (
    SELECT task_id AS id, count(*) AS n, min(userid) AS userid,
           string_agg(DISTINCT userid, ', ') AS names
      FROM task_provenance WHERE event = 'CREATE' GROUP BY task_id
), thread_creates AS (
    SELECT thread_id AS id, count(*) AS n, min(userid) AS userid,
           string_agg(DISTINCT userid, ', ') AS names
      FROM thread_provenance WHERE event = 'CREATE' GROUP BY thread_id
), items AS (
    SELECT 'problem_statement' AS level, p.id, p.name, p.id ~ '^ps-[0-9a-f]{16}$' AS standing,
           c.n, c.userid, c.names
      FROM problem_statement p LEFT JOIN ps_creates c ON c.id = p.id
    UNION ALL
    SELECT 'task', t.id, t.name, t.problem_statement_id ~ '^ps-[0-9a-f]{16}$', c.n, c.userid, c.names
      FROM task t LEFT JOIN task_creates c ON c.id = t.id
    UNION ALL
    SELECT 'thread', th.id, th.name, false, c.n, c.userid, c.names
      FROM thread th LEFT JOIN thread_creates c ON c.id = th.id
)
SELECT level, id, name,
       CASE WHEN NOT standing AND n = 1 AND userid <> 'system' AND userid NOT LIKE '%@%'
            THEN userid END AS proposed_owner,
       CASE WHEN standing THEN 'standing statement or its task'
            WHEN n IS NULL THEN 'no CREATE row'
            WHEN n > 1 THEN 'several CREATE rows: ' || names
            WHEN userid = 'system' THEN 'created by system'
            WHEN userid LIKE '%@%' THEN 'created under an email address: ' || userid
       END AS no_owner_because
  FROM items
 ORDER BY level, proposed_owner NULLS LAST, id;
```

The migration also turns every `*` grant with write access into View, except on the standing
statements. List what it will change:

```sql
SELECT 'problem_statement' AS level, problem_statement_id AS item_id FROM problem_statement_permission
 WHERE user_id = '*' AND write AND problem_statement_id !~ '^ps-[0-9a-f]{16}$'
UNION ALL
SELECT 'task', task_id FROM task_permission WHERE user_id = '*' AND write
UNION ALL
SELECT 'thread', thread_id FROM thread_permission WHERE user_id = '*' AND write
 ORDER BY level, item_id;
```

## After the migration

All statements below run with the admin secret, through the Hasura console's SQL tab or `psql`.

Items without an owner (only an admin sees one that also has no share):

```sql
SELECT 'problem_statement' AS level, id, name FROM problem_statement WHERE owner_username IS NULL
UNION ALL
SELECT 'task', id, name FROM task WHERE owner_username IS NULL
UNION ALL
SELECT 'thread', id, name FROM thread WHERE owner_username IS NULL
 ORDER BY level, id;
```

Assign an owner. The username must match the Tapis username exactly, including case. Do not
assign an owner to a standing statement or its tasks.

```sql
UPDATE problem_statement SET owner_username = '<tapis username>' WHERE id = '<problem statement id>';
UPDATE task SET owner_username = '<tapis username>' WHERE id = '<task id>';
UPDATE thread SET owner_username = '<tapis username>' WHERE id = '<thread id>';
```

The `*` grants the migration turned into View are listed in `modeling_star_write_downgraded`.
To give everyone Edit on one problem statement again:

```sql
SELECT level, item_id FROM modeling_star_write_downgraded ORDER BY level, item_id;
UPDATE problem_statement_permission SET write = true
 WHERE problem_statement_id = '<problem statement id>' AND user_id = '*';
```

Share a problem statement for its owner (the owner normally does this with the Share button):

```sql
INSERT INTO problem_statement_permission (problem_statement_id, user_id, read, write)
VALUES ('<problem statement id>', '<tapis username>', true, false)
ON CONFLICT (problem_statement_id, user_id) DO UPDATE SET read = excluded.read, write = excluded.write;
```

### Standing rows

A standing statement or task must have no owner. A run stops with `STANDING_ROW_OWNED` (step
`standing`, HTTP 500) when one does. That can only be a row a user created before the database
refused standing ids. The ensemble manager log names the problem statement and task.

List any standing row that has an owner:

```sql
SELECT 'problem_statement' AS level, id, owner_username FROM problem_statement
 WHERE id ~ '^ps-[0-9a-f]{16}$' AND owner_username IS NOT NULL
UNION ALL
SELECT 'task', id, owner_username FROM task
 WHERE id ~ '^task-[0-9a-f]{16}$' AND owner_username IS NOT NULL;
```

Before clearing the owner, check the shares that user may have added while they owned it. The
standing statement should carry only the `*` grant with `read = true, write = true`:

```sql
SELECT problem_statement_id, user_id, read, write FROM problem_statement_permission
 WHERE problem_statement_id ~ '^ps-[0-9a-f]{16}$' ORDER BY 1, 2;
```

Then clear the owner. This is a database change on the deployment: get it approved first.

```sql
UPDATE problem_statement SET owner_username = NULL
 WHERE id = '<standing problem statement id>';
UPDATE task SET owner_username = NULL WHERE id = '<standing task id>';
```

A `task-` id under a problem statement that is not a standing one is also suspect: nothing in
MINT creates one. List them with:

```sql
SELECT id, problem_statement_id, owner_username FROM task
 WHERE id ~ '^task-[0-9a-f]{16}$' AND problem_statement_id !~ '^ps-[0-9a-f]{16}$';
```

## Rollback

Apply the metadata from the previous commit first, then roll the migration back through Hasura,
then reload:

```bash
cd graphql_engine
git checkout <previous commit> -- metadata/tables.yaml
hasura metadata apply
hasura migrate apply --down 1
hasura metadata reload
```

The order matters: the new metadata sets `owner_username` on every insert, so it must go before
the column does. The down migration gives write access back to exactly the `*` grants recorded
in `modeling_star_write_downgraded`, then drops that table and the owner columns.

Revert the ensemble manager, UI and semantic-search changes in the same revert. Under the old
rules a problem statement's grant does not reach its tasks or threads, so colleagues lose access
to threads they did not create, and the original holes reopen: logged-out reads, self-granted
access, and ownership by a forged `CREATE` row.
