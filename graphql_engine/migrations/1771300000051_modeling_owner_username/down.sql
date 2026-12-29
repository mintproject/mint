-- Apply only after the previous metadata is back in place: it still reads CREATE provenance rows
-- for ownership and does not reference owner_username.
BEGIN;

UPDATE problem_statement_permission p
SET write = true
FROM modeling_star_write_downgraded d
WHERE d.level = 'problem_statement' AND d.item_id = p.problem_statement_id AND p.user_id = '*';

UPDATE task_permission p
SET write = true
FROM modeling_star_write_downgraded d
WHERE d.level = 'task' AND d.item_id = p.task_id AND p.user_id = '*';

UPDATE thread_permission p
SET write = true
FROM modeling_star_write_downgraded d
WHERE d.level = 'thread' AND d.item_id = p.thread_id AND p.user_id = '*';

DROP TABLE IF EXISTS modeling_star_write_downgraded;

DROP INDEX IF EXISTS idx_thread_owner;
DROP INDEX IF EXISTS idx_task_owner;
DROP INDEX IF EXISTS idx_problem_statement_owner;

ALTER TABLE thread DROP COLUMN IF EXISTS owner_username;
ALTER TABLE task DROP COLUMN IF EXISTS owner_username;
ALTER TABLE problem_statement DROP COLUMN IF EXISTS owner_username;

COMMIT;
