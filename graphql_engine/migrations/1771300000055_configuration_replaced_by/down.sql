BEGIN;

DROP TRIGGER IF EXISTS modelcatalog_configuration_replaced_by_check ON modelcatalog_configuration;
DROP FUNCTION IF EXISTS modelcatalog_configuration_check_replaced_by();
DROP INDEX IF EXISTS idx_mc_configuration_replaced_by;
ALTER TABLE modelcatalog_configuration
    DROP CONSTRAINT IF EXISTS modelcatalog_configuration_replaced_by_not_self,
    DROP COLUMN IF EXISTS replaced_by;

COMMIT;
