BEGIN;

-- An approval of a Tapis app piece, tied to the app it was given for: the app id and version, the
-- app's owner and container image as Tapis showed them, the image's registry digest, and a hash of
-- the piece's job-shaping fields. Written only by the adapter's approval route, which runs for a
-- signed-in member of modelcatalog_admin and writes the audit event in the same request. role user
-- has no write permission on adapter.transform_spec.
ALTER TABLE adapter.transform_spec
    ADD COLUMN approved_app_id TEXT,
    ADD COLUMN approved_app_version TEXT,
    ADD COLUMN approved_app_owner TEXT,
    ADD COLUMN approved_app_image TEXT,
    ADD COLUMN approved_app_digest TEXT,
    ADD COLUMN approved_spec_sha256 TEXT,
    ADD COLUMN approved_by TEXT,
    ADD COLUMN approved_at TIMESTAMPTZ,
    ADD COLUMN approved_reason TEXT;

COMMENT ON COLUMN adapter.transform_spec.approved_app_id IS
    'Tapis app id an admin approved this piece to run for any user. The approval counts only while it equals the piece''s current tapis_app_id.';
COMMENT ON COLUMN adapter.transform_spec.approved_app_version IS
    'Tapis app version approved with approved_app_id. A piece with no pinned version cannot be approved.';
COMMENT ON COLUMN adapter.transform_spec.approved_app_owner IS
    'Owner of the Tapis app when it was approved. A run refuses if the app now has another owner.';
COMMENT ON COLUMN adapter.transform_spec.approved_app_image IS
    'containerImage of the Tapis app when it was approved (a commit tag). A run refuses if it changed.';
COMMENT ON COLUMN adapter.transform_spec.approved_app_digest IS
    'Registry digest the approved image tag resolved to. Checked again when a run is submitted.';
COMMENT ON COLUMN adapter.transform_spec.approved_spec_sha256 IS
    'SHA-256 over the piece''s job-shaping fields when it was approved. Any change lapses the approval.';

ALTER TABLE adapter.transform_spec
    ADD CONSTRAINT transform_spec_app_approval_pinned_check
        CHECK (approved_app_id IS NULL OR (
            approved_app_version IS NOT NULL AND approved_app_version <> ''
            AND approved_app_owner IS NOT NULL AND approved_app_image IS NOT NULL
            AND approved_app_digest IS NOT NULL AND approved_spec_sha256 IS NOT NULL
            AND approved_by IS NOT NULL AND approved_at IS NOT NULL));

COMMIT;
