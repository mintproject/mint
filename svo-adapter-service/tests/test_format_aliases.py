"""Format strings reach the planner spelled three ways (adapter short names,
MINT MIME types, CKAN resource formats); comparisons use one canonical name.
Found live on 2026-11-05: the synced WERC output contract said
`image/tiff;application=geotiff` and the STAC publish piece's input said
`geotiff`, so `GET /publishers` planned no path."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402

from app.models import DataObjectContract  # noqa: E402
from app.planner import _check_format, find_path, normalize_format  # noqa: E402

SVO = "https://w3id.org/okn/i/mint/land_surface__displacement_rate"


@pytest.mark.parametrize("spelling", [
    "geotiff", "GeoTIFF", "image/tiff", "image/tiff;application=geotiff",
    "image/tiff; application=geotiff", "tif", "COG",
])
def test_geotiff_spellings_are_one_format(spelling):
    assert normalize_format(spelling) == "geotiff"
    src = DataObjectContract(standard_variable_uri=SVO, format=spelling, resource_uri="x")
    tgt = DataObjectContract(standard_variable_uri=SVO, format="geotiff")
    assert _check_format(src, tgt).compatible


def test_unknown_formats_still_compare_case_insensitively():
    assert normalize_format(" Shapefile ") == "shapefile"
    assert normalize_format(None) is None
    src = DataObjectContract(standard_variable_uri=SVO, format="cbc-mf6", resource_uri="x")
    assert not _check_format(src, DataObjectContract(standard_variable_uri=SVO, format="geotiff")).compatible


def test_mime_typed_model_output_reaches_the_publish_piece():
    """The live case: a MIME-typed synced output must plan the STAC piece."""
    registry = [{
        "id": "ts-subside-stac-publish", "name": "stac-publish",
        "transform_type": "catalog_register", "method": "tapis_function",
        "contracts": [
            {"role": "input", "format": "geotiff"},
            {"role": "output", "catalog": "ckan+stac"},
        ],
    }]
    source = DataObjectContract(standard_variable_uri=SVO, unit="mm/yr",
                                format="image/tiff;application=geotiff",
                                resource_uri="deferred-model-output")
    target = source.model_copy(update={"catalog": "ckan+stac"})
    path = find_path(source, target, registry)
    assert path is not None and [s["id"] for s in path] == ["ts-subside-stac-publish"]


@pytest.mark.parametrize("spelling", ["folder", "Folder", "directory", "dir"])
def test_a_folder_and_a_directory_are_the_same_format(spelling):
    assert normalize_format(spelling) == "directory"


def test_a_folder_output_fits_a_directory_input():
    src = DataObjectContract(standard_variable_uri=SVO, format="folder")
    tgt = DataObjectContract(standard_variable_uri=SVO, format="directory")
    assert _check_format(src, tgt).compatible


def test_known_formats_are_the_canonical_names():
    from app.planner import is_known_format, known_formats
    assert known_formats() == ["csv", "directory", "geojson", "geotiff", "json", "netcdf", "png"]
    assert is_known_format("Folder") and is_known_format("image/tiff")
    assert not is_known_format("xyz")


def test_refusal_names_both_words():
    src = DataObjectContract(standard_variable_uri=SVO, format="folder", resource_uri="x")
    tgt = DataObjectContract(standard_variable_uri=SVO, format="xyz")
    detail = _check_format(src, tgt).detail
    assert detail.startswith("format conversion required")
    assert "'folder'" in detail and "'xyz'" in detail
    undeclared = DataObjectContract(standard_variable_uri=SVO, resource_uri="x")
    assert "source 'none'" in _check_format(undeclared, tgt).detail


def test_registration_stores_the_canonical_format_and_warns_on_unknown():
    from app.main import _contract_insert_obj
    from app.planner import format_warning
    stored = _contract_insert_obj({"role": "input", "standard_variable_uri": SVO, "format": "Folder"})
    assert stored["format"] == "directory"
    assert _contract_insert_obj({"role": "input", "standard_variable_uri": SVO})["format"] is None
    assert format_warning("Folder", "input") is None
    warning = format_warning("XYZ", "output")
    assert "'XYZ' on output contract is not a known format" in warning
    assert "csv, directory, geojson, geotiff, json, netcdf, png" in warning
