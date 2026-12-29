-- Problem statements, tasks and threads get an owner column.
--
-- Until now the owner was whoever a CREATE provenance row named, and any signed-in user could
-- insert such a row. The column is preset from the session on insert (metadata), so nobody
-- chooses it, and provenance becomes history only.
-- Design: docs/design/2026-12-07-problem-statement-sharing.md.
BEGIN;

ALTER TABLE problem_statement ADD COLUMN owner_username TEXT;
ALTER TABLE task ADD COLUMN owner_username TEXT;
ALTER TABLE thread ADD COLUMN owner_username TEXT;

CREATE INDEX idx_problem_statement_owner ON problem_statement(owner_username);
CREATE INDEX idx_task_owner ON task(owner_username);
CREATE INDEX idx_thread_owner ON thread(owner_username);

-- Backfill. An item gets an owner only when it has exactly one CREATE row, and that row names
-- neither 'system' nor an email (the legacy POST /threads wrote emails). Timestamps are written
-- by clients, so they never break a tie. The unified run API's standing statements (id 'ps-'
-- followed by 16 hex digits; ids made anywhere else have no hyphen) and their per-region tasks
-- never get an owner: the service now writes both with its own credentials. Threads under them
-- keep their single creator, the user who submitted the run. The runbook
-- (docs/runbook-modeling-ownership.md) lists every assignment and every item left out.
UPDATE problem_statement p
SET owner_username = c.userid
FROM (
    SELECT problem_statement_id, min(userid) AS userid
    FROM problem_statement_provenance
    WHERE event = 'CREATE'
    GROUP BY problem_statement_id
    HAVING count(*) = 1
) c
WHERE c.problem_statement_id = p.id
  AND c.userid <> 'system'
  AND c.userid NOT LIKE '%@%'
  AND p.id !~ '^ps-[0-9a-f]{16}$';

UPDATE task t
SET owner_username = c.userid
FROM (
    SELECT task_id, min(userid) AS userid
    FROM task_provenance
    WHERE event = 'CREATE'
    GROUP BY task_id
    HAVING count(*) = 1
) c
WHERE c.task_id = t.id
  AND c.userid <> 'system'
  AND c.userid NOT LIKE '%@%'
  AND t.problem_statement_id !~ '^ps-[0-9a-f]{16}$';

UPDATE thread th
SET owner_username = c.userid
FROM (
    SELECT thread_id, min(userid) AS userid
    FROM thread_provenance
    WHERE event = 'CREATE'
    GROUP BY thread_id
    HAVING count(*) = 1
) c
WHERE c.thread_id = th.id
  AND c.userid <> 'system'
  AND c.userid NOT LIKE '%@%';

-- Every-signed-in-user grants with write become read-only, except on the standing statements,
-- whose purpose is that every user adds runs under them (their tasks and threads keep write
-- access through them). Until now every '*' row was written with write = true. The rows changed
-- are recorded so the down migration restores exactly these. Not tracked in Hasura.
CREATE TABLE modeling_star_write_downgraded (
    level TEXT NOT NULL CHECK (level IN ('problem_statement', 'task', 'thread')),
    item_id TEXT NOT NULL,
    PRIMARY KEY (level, item_id)
);

WITH changed AS (
    UPDATE problem_statement_permission
    SET write = false
    WHERE user_id = '*' AND write AND problem_statement_id !~ '^ps-[0-9a-f]{16}$'
    RETURNING problem_statement_id
)
INSERT INTO modeling_star_write_downgraded (level, item_id)
SELECT 'problem_statement', problem_statement_id FROM changed;

WITH changed AS (
    UPDATE task_permission
    SET write = false
    WHERE user_id = '*' AND write
    RETURNING task_id
)
INSERT INTO modeling_star_write_downgraded (level, item_id)
SELECT 'task', task_id FROM changed;

WITH changed AS (
    UPDATE thread_permission
    SET write = false
    WHERE user_id = '*' AND write
    RETURNING thread_id
)
INSERT INTO modeling_star_write_downgraded (level, item_id)
SELECT 'thread', thread_id FROM changed;

COMMIT;
