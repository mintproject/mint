BEGIN;

DROP FUNCTION IF EXISTS adapter.delete_unbound_secret(uuid);
DROP FUNCTION IF EXISTS adapter.purge_superseded_secret_versions();

COMMIT;
