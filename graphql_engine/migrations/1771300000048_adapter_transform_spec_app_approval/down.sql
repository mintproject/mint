BEGIN;

-- Discards every recorded app approval.
ALTER TABLE adapter.transform_spec
    DROP CONSTRAINT IF EXISTS transform_spec_app_approval_pinned_check,
    DROP COLUMN IF EXISTS approved_app_version,
    DROP COLUMN IF EXISTS approved_app_id;

COMMIT;
