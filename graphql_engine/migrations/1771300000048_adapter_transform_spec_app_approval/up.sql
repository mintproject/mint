BEGIN;

-- An admin's approval of a Tapis app piece, tied to the exact app and version it was
-- given for. Written only by the adapter's admin route (PUT /admin/transform-spec-app-approval);
-- role user has no write permission on adapter.transform_spec.
ALTER TABLE adapter.transform_spec
    ADD COLUMN approved_app_id TEXT,
    ADD COLUMN approved_app_version TEXT;

COMMENT ON COLUMN adapter.transform_spec.approved_app_id IS
    'Tapis app id an admin approved this piece to run for any user. The approval counts only while it equals the piece''s current tapis_app_id.';
COMMENT ON COLUMN adapter.transform_spec.approved_app_version IS
    'Tapis app version approved with approved_app_id. Never empty when approved_app_id is set: a piece with no pinned version cannot be approved.';

ALTER TABLE adapter.transform_spec
    ADD CONSTRAINT transform_spec_app_approval_pinned_check
        CHECK (approved_app_id IS NULL OR (approved_app_version IS NOT NULL AND approved_app_version <> ''));

COMMIT;
