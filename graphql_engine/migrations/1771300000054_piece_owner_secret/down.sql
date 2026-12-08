BEGIN;

-- Destroys every piece_owner credential and the retained previous versions.
-- Export the ciphertext first.
DROP TABLE IF EXISTS adapter.secret_version;

DROP INDEX IF EXISTS adapter.secret_piece_owner_key;
DELETE FROM adapter.secret_event WHERE scope = 'piece_owner';
DELETE FROM adapter.secret WHERE scope = 'piece_owner';
DELETE FROM adapter.secret_event WHERE event = 'revoked';
ALTER TABLE adapter.secret_event DROP CONSTRAINT secret_event_event_check;
ALTER TABLE adapter.secret_event
    ADD CONSTRAINT secret_event_event_check
    CHECK (event IN ('created', 'replaced', 'deleted', 'bound', 'issued', 'mismatch'));

ALTER TABLE adapter.secret DROP CONSTRAINT IF EXISTS secret_piece_owner_repository_check;
ALTER TABLE adapter.secret
    DROP COLUMN IF EXISTS expires_at,
    DROP COLUMN IF EXISTS repository;

ALTER TABLE adapter.secret DROP CONSTRAINT secret_scope_check;
ALTER TABLE adapter.secret
    ADD CONSTRAINT secret_scope_check CHECK (scope IN ('model_owner', 'user'));

COMMIT;
