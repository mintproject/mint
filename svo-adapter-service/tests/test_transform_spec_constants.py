"""POST /transform-specs keeps a built-in step's constants (and refuses bad ones)."""
from __future__ import annotations

import os

os.environ["SVO_ADAPTER_DEMO_MODE"] = "1"  # MUST precede importing app.config

from app.store import STORE  # noqa: E402
from test_flow_routes import V, client  # noqa: E402

CONSTANTS = {"OPERATION": "cut_to_area", "INPUT_ROLES": '["source"]', "OUTPUT_FORMAT": "geojson"}


def _body(**over):
    return {"name": "cut census blocks", "method": "tapis_function", "transform_type": "geo_toolkit",
            "env_from_args": {"SOURCE_URI": "source_uri", "TAPIS_TOKEN": "tapis_token"},
            "contracts": [{"role": "input", "standard_variable_uri": V + "census_block__boundary", "format": "parquet"},
                          {"role": "output", "standard_variable_uri": V + "census_block__boundary", "format": "geojson"}],
            **over}


def test_constants_are_stored_with_the_step():
    response = client.post("/transform-specs", json=_body(constants=CONSTANTS))
    assert response.status_code == 200, response.text
    row = STORE.transform_spec[response.json()["id"]]
    assert row["parameters_schema_json"]["tapis"]["constants"] == CONSTANTS


def test_bad_constants_are_refused():
    response = client.post("/transform-specs", json=_body(constants={"TAPIS_TOKEN": "x"}))
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "INVALID_CONSTANTS"
    response = client.post("/transform-specs", json=_body(constants={"OPERATION": 3}))
    assert response.status_code == 422


def test_a_step_without_constants_is_unchanged():
    response = client.post("/transform-specs", json=_body())
    assert response.status_code == 200, response.text
    assert "constants" not in STORE.transform_spec[response.json()["id"]]["parameters_schema_json"]["tapis"]
