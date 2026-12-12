"""CKAN variable names resolve through STDVAR_TO_SVO first, then the catalog."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.ckan_sync import (  # noqa: E402
    STDVAR_TO_SVO,
    SVO_NS,
    _catalog_variables,
    _resource_to_data_object,
    sync_ckan_to_adapter,
)

DEBRIS_URI = f"{SVO_NS}wmobley-standard-variable-building-debris-volume"


def resource(stdvars: str, resource_id: str = "resource-id") -> dict:
    return {
        "id": resource_id,
        "name": "Resource",
        "url": "https://example.test/resource.tif",
        "format": "GeoTIFF",
        "mint_standard_variables": stdvars,
    }


class FakeHasura:
    def __init__(self, catalog_rows=None, *, catalog_error=False, existing=()):
        self.catalog_rows = catalog_rows or []
        self.catalog_error = catalog_error
        self.existing = list(existing)
        self.operations: list[str] = []

    async def execute(self, query, variables):
        operation = query.split()[1].split("(")[0]
        self.operations.append(operation)
        if operation == "CatalogStandardVariables":
            if self.catalog_error:
                raise RuntimeError("catalog unavailable")
            return {"modelcatalog_standard_variable": self.catalog_rows}
        if operation == "ExistingCkanDataObjects":
            return {"adapter_data_object": [{"id": i} for i in self.existing]}
        if operation == "ReconcileCkanDataObject":
            return {"insert_adapter_data_object_one": {"id": variables["id"]}}
        if operation == "DeleteCkanDataObject":
            return {"delete_adapter_data_object_by_pk": {"id": variables["id"]}}
        raise AssertionError(operation)


def test_catalog_name_not_in_table_maps_to_catalog_uri():
    assert "building__debris_volume" not in STDVAR_TO_SVO
    warnings: list[str] = []
    obj = _resource_to_data_object(
        resource("building__debris_volume"),
        warnings,
        catalog={"building__debris_volume": DEBRIS_URI},
    )

    assert warnings == []
    assert obj is not None
    assert obj["variables"]["data"][0]["standard_variable_uri"] == DEBRIS_URI
    assert obj["variables"]["data"][0]["local_name"] == "building__debris_volume"


def test_table_wins_over_a_different_catalog_uri_and_warns_once():
    name, table_uri = "groundwater__drawdown", STDVAR_TO_SVO["groundwater__drawdown"]
    other_uri = f"{SVO_NS}some-other-drawdown-id"
    warnings: list[str] = []
    for resource_id in ("one", "two"):
        obj = _resource_to_data_object(
            resource(name, resource_id), warnings, catalog={name: other_uri},
        )
        assert obj["variables"]["data"][0]["standard_variable_uri"] == table_uri

    assert len(warnings) == 1
    assert table_uri in warnings[0] and other_uri in warnings[0]


def test_name_in_neither_table_nor_catalog_is_skipped():
    warnings: list[str] = []
    obj = _resource_to_data_object(
        resource("not_a__variable"), warnings, catalog={"other__name": DEBRIS_URI},
    )

    assert obj is None
    assert len(warnings) == 1
    assert "not a catalog standard variable" in warnings[0]


@pytest.mark.asyncio
async def test_catalog_labels_are_matched_case_insensitively_and_ambiguous_ones_dropped():
    warnings: list[str] = []
    catalog = await _catalog_variables(FakeHasura([
        {"id": DEBRIS_URI, "label": " Building__Debris_Volume "},
        {"id": f"{SVO_NS}a", "label": "shared__label"},
        {"id": f"{SVO_NS}b", "label": "shared__label"},
        {"id": f"{SVO_NS}c", "label": None},
    ]), warnings)

    assert catalog == {"building__debris_volume": DEBRIS_URI}
    assert len(warnings) == 1 and "shared__label" in warnings[0]


@pytest.mark.asyncio
async def test_sync_uses_catalog_names(monkeypatch):
    async def fake_fetch(*args, **kwargs):
        return [resource("building__debris_volume", "debris")]

    monkeypatch.setattr("app.ckan_sync._fetch_all_resources", fake_fetch)
    hasura = FakeHasura([{"id": DEBRIS_URI, "label": "building__debris_volume"}])
    result = await sync_ckan_to_adapter(hasura, ckan_url="https://ckan.example.test")

    assert result.upserted == 1
    assert result.skipped == 0
    assert result.warnings == []


@pytest.mark.asyncio
async def test_sync_falls_back_to_table_and_keeps_objects_when_catalog_fails(monkeypatch):
    async def fake_fetch(*args, **kwargs):
        return [
            resource("groundwater__hydraulic_head", "table-name"),
            resource("building__debris_volume", "catalog-only"),
        ]

    monkeypatch.setattr("app.ckan_sync._fetch_all_resources", fake_fetch)
    hasura = FakeHasura(catalog_error=True, existing=["ckan-catalog-only"])
    result = await sync_ckan_to_adapter(hasura, ckan_url="https://ckan.example.test")

    assert result.upserted == 1
    assert result.skipped == 1
    assert result.deleted == 0
    assert "DeleteCkanDataObject" not in hasura.operations
    assert any("could not read catalog standard variables" in w for w in result.warnings)
