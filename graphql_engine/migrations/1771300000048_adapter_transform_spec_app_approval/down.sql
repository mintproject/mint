BEGIN;

-- Discards every recorded app approval.
ALTER TABLE adapter.transform_spec
    DROP CONSTRAINT IF EXISTS transform_spec_app_approval_pinned_check,
    DROP COLUMN IF EXISTS approved_reason,
    DROP COLUMN IF EXISTS approved_at,
    DROP COLUMN IF EXISTS approved_by,
    DROP COLUMN IF EXISTS approved_spec_sha256,
    DROP COLUMN IF EXISTS approved_app_digest,
    DROP COLUMN IF EXISTS approved_app_image,
    DROP COLUMN IF EXISTS approved_app_owner,
    DROP COLUMN IF EXISTS approved_app_version,
    DROP COLUMN IF EXISTS approved_app_id;

COMMIT;
