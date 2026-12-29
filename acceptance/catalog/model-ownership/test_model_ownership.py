"""Only the owner of a model can change it.

Writes go through model-catalog-api with the user's own JWT, so Hasura applies the row
permissions on `modelcatalog_software`. Each test makes its own ids and checks each write
with a new GET.
"""

from __future__ import annotations

from urllib.parse import quote


def auth(jwt: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {jwt}"}


def path(model_id: str) -> str:
    return f"/softwares/{quote(model_id, safe='')}"


def body(model_id: str, label: str) -> dict:
    return {"id": model_id, "label": [label], "type": ["Software"]}


def read(catalog, model_id: str):
    """GET a model with no token. Return the model, or None on 404."""
    response = catalog.get(path(model_id))
    if response.status_code == 404:
        return None
    assert response.status_code == 200, response.text
    data = response.json()
    if isinstance(data, list):
        assert len(data) == 1, data
        data = data[0]
    return data


def label_of(model: dict) -> str:
    label = model.get("label")
    return label[0] if isinstance(label, list) else label


def test_alice_registers_a_model_and_anyone_can_read_it(catalog, token, unique_id):
    """Alice registers a model and anyone can read it"""
    response = catalog.post("/softwares", json=body(unique_id, "Alice's model"), headers=auth(token("alice")))
    assert response.status_code == 201, response.text

    model = read(catalog, unique_id)
    assert model is not None
    assert label_of(model) == "Alice's model"
