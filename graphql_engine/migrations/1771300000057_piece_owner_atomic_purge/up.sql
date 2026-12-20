BEGIN;

-- The purge of superseded piece_owner versions and the plain delete of a credential,
-- each as one call that checks for bound runs and deletes. As separate Hasura calls,
-- a run inserted between the check and the delete lost the version it bound (findings
-- F1 and F2 in .claude/skills/verify-piece-owner-credentials/SKILL.md).
--
-- "Bound" is the adapter's ACTIVE_RUNS_BOUND: a run still submitting or running whose
-- bound_secrets contains {"steps": [{"secrets": [{"id": ..., "version": ...}]}]}.
-- Tracked as admin-only mutations, like adapter.secret.

-- Deletes every retained version that is not its credential's live version and that no
-- active run binds. Returns the deleted rows.
CREATE FUNCTION adapter.purge_superseded_secret_versions()
RETURNS SETOF adapter.secret_version
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
    -- SHARE waits for a run insert in flight and holds new ones until this commits, so
    -- the check below sees every run that binds a version.
    LOCK TABLE adapter.workflow_run IN SHARE MODE;
    RETURN QUERY
    WITH purged AS (
        DELETE FROM adapter.secret_version AS v
        WHERE NOT EXISTS (
                SELECT 1 FROM adapter.secret AS s
                WHERE s.id = v.secret_id AND s.version = v.version)
          AND NOT EXISTS (
                SELECT 1 FROM adapter.workflow_run AS r
                WHERE r.status IN ('submitting', 'running')
                  AND r.bound_secrets @> jsonb_build_object('steps', jsonb_build_array(
                        jsonb_build_object('secrets', jsonb_build_array(
                            jsonb_build_object('id', v.secret_id::text, 'version', v.version))))))
        RETURNING v.*)
    SELECT * FROM purged;
END;
$$;

-- Deletes the credential and its retained versions, unless an active run binds any
-- version of it. Returns the deleted row, or no row when a run is bound.
CREATE FUNCTION adapter.delete_unbound_secret(secret_id uuid)
RETURNS SETOF adapter.secret
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
    -- The same lock as the purge, for the same reason.
    LOCK TABLE adapter.workflow_run IN SHARE MODE;
    IF EXISTS (
        SELECT 1 FROM adapter.workflow_run AS r
        WHERE r.status IN ('submitting', 'running')
          AND r.bound_secrets @> jsonb_build_object('steps', jsonb_build_array(
                jsonb_build_object('secrets', jsonb_build_array(
                    jsonb_build_object('id', delete_unbound_secret.secret_id::text)))))) THEN
        RETURN;
    END IF;
    DELETE FROM adapter.secret_version AS v WHERE v.secret_id = delete_unbound_secret.secret_id;
    RETURN QUERY
    WITH deleted AS (
        DELETE FROM adapter.secret AS s WHERE s.id = delete_unbound_secret.secret_id
        RETURNING s.*)
    SELECT * FROM deleted;
END;
$$;

COMMIT;
