"""An admin's approval of a Tapis app piece is readable for planning and writable by no role."""
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
TABLES = ROOT / "metadata" / "tables.yaml"
MIGRATION = ROOT / "migrations" / "1771300000048_adapter_transform_spec_app_approval"
COLUMNS = {"approved_app_id", "approved_app_version", "approved_app_owner", "approved_app_image",
           "approved_app_digest", "approved_spec_sha256"}
AUDIT = {"approved_by", "approved_at", "approved_reason"}


def _transform_spec():
    (entry,) = [e for e in yaml.safe_load(TABLES.read_text())
                if e["table"] == {"name": "transform_spec", "schema": "adapter"}]
    return entry


def test_every_role_that_plans_can_read_the_approval():
    roles = {p["role"]: set(p["permission"]["columns"]) for p in _transform_spec()["select_permissions"]}
    assert set(roles) == {"anonymous", "user"}
    assert all(COLUMNS <= columns for columns in roles.values())
    # Who approved and why is read from the audit event, by the adapter's own client.
    assert not any(AUDIT & columns for columns in roles.values())


def test_no_role_can_write_the_table_so_only_the_admin_secret_can_approve():
    entry = _transform_spec()
    for kind in ("insert_permissions", "update_permissions", "delete_permissions"):
        assert not entry.get(kind), kind


def test_the_migration_adds_the_columns_and_refuses_an_approval_with_a_missing_pin():
    up = (MIGRATION / "up.sql").read_text()
    assert all(column in up for column in COLUMNS | AUDIT)
    assert "approved_app_id IS NULL OR (" in up and "approved_app_digest IS NOT NULL" in up
    down = (MIGRATION / "down.sql").read_text()
    assert all(f"DROP COLUMN IF EXISTS {column}" in down for column in COLUMNS | AUDIT)
