BEGIN;

-- The configuration that replaces a retired one
-- (docs/design/2026-12-10-update-retired-thread-models.md). valid_until stays the
-- retirement switch; replaced_by only names where a thread can move to. A deleted
-- successor leaves the link empty rather than removing the retired row.
ALTER TABLE modelcatalog_configuration
    ADD COLUMN replaced_by TEXT
        REFERENCES modelcatalog_configuration(id) ON DELETE SET NULL,
    ADD CONSTRAINT modelcatalog_configuration_replaced_by_not_self
        CHECK (replaced_by <> id);

CREATE INDEX idx_mc_configuration_replaced_by
    ON modelcatalog_configuration(replaced_by)
    WHERE replaced_by IS NOT NULL;

-- A successor must have the same owner and belong to the same software, so a direct
-- GraphQL write cannot point a retired model at someone else's code. Owners compare
-- with IS DISTINCT FROM: two ownerless legacy rows may be linked (only a catalog
-- admin can write them), but an owned row and an ownerless one may not.
-- A setup resolves its software through its parent configuration.
CREATE OR REPLACE FUNCTION modelcatalog_configuration_check_replaced_by()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    successor_owner TEXT;
    old_software TEXT;
    new_software TEXT;
BEGIN
    IF NEW.replaced_by IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT c.owner_username INTO successor_owner
      FROM modelcatalog_configuration c WHERE c.id = NEW.replaced_by;
    IF NEW.owner_username IS DISTINCT FROM successor_owner THEN
        RAISE EXCEPTION 'replaced_by must have the same owner as the configuration it replaces'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Resolve the row's own software from NEW: on INSERT the row is not in the table yet.
    SELECT sv.software_id INTO old_software
      FROM modelcatalog_software_version sv
     WHERE sv.id = COALESCE(
               NEW.software_version_id,
               (SELECT p.software_version_id FROM modelcatalog_configuration p
                 WHERE p.id = NEW.model_configuration_id));

    SELECT sv.software_id INTO new_software
      FROM modelcatalog_configuration c
      LEFT JOIN modelcatalog_configuration p ON p.id = c.model_configuration_id
      JOIN modelcatalog_software_version sv ON sv.id = COALESCE(c.software_version_id, p.software_version_id)
     WHERE c.id = NEW.replaced_by;

    IF old_software IS NULL OR new_software IS NULL OR old_software <> new_software THEN
        RAISE EXCEPTION 'replaced_by must belong to the same software as the configuration it replaces'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER modelcatalog_configuration_replaced_by_check
    BEFORE INSERT OR UPDATE OF replaced_by ON modelcatalog_configuration
    FOR EACH ROW EXECUTE FUNCTION modelcatalog_configuration_check_replaced_by();

COMMIT;
