"""Only the owner of a model can change it.

Writes go through model-catalog-api with the user's own JWT, so Hasura applies the row
permissions on `modelcatalog_software`. Each test makes its own ids and checks each write
with a new GET.
"""

from __future__ import annotations

from urllib.parse import quote

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa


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


def register(catalog, token, model_id: str, label: str, user: str = "alice") -> None:
    response = catalog.post("/softwares", json=body(model_id, label), headers=auth(token(user)))
    assert response.status_code == 201, response.text
    model = read(catalog, model_id)
    assert model is not None and label_of(model) == label


def test_a_request_with_no_token_cannot_register_a_model(catalog, unique_id):
    """A request with no token cannot register a model"""
    response = catalog.post("/softwares", json=body(unique_id, "Anonymous model"))
    assert response.status_code == 401, response.text

    assert read(catalog, unique_id) is None


def test_a_token_signed_with_another_key_cannot_register_a_model(catalog, token, unique_id):
    """A token signed with another key cannot register a model"""
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    forged = token("alice", key=other_key)
    response = catalog.post("/softwares", json=body(unique_id, "Forged model"), headers=auth(forged))
    assert not response.is_success, f"{response.status_code} {response.text}"

    assert read(catalog, unique_id) is None


def test_bob_cannot_change_alices_model(catalog, token, unique_id):
    """Bob cannot change Alice's model"""
    register(catalog, token, unique_id, "Alice's model")

    response = catalog.put(path(unique_id), json=body(unique_id, "Bob was here"), headers=auth(token("bob")))
    assert response.status_code == 403, response.text

    assert label_of(read(catalog, unique_id)) == "Alice's model"


def test_bob_cannot_delete_alices_model(catalog, token, unique_id):
    """Bob cannot delete Alice's model"""
    register(catalog, token, unique_id, "Alice's model")

    response = catalog.delete(path(unique_id), headers=auth(token("bob")))
    assert response.status_code == 403, response.text

    assert read(catalog, unique_id) is not None


def test_alice_can_change_and_delete_her_own_model(catalog, token, unique_id):
    """Alice can change and delete her own model"""
    register(catalog, token, unique_id, "Alice's model")

    response = catalog.put(path(unique_id), json=body(unique_id, "Alice's new label"), headers=auth(token("alice")))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert label_of(read(catalog, unique_id)) == "Alice's new label"

    response = catalog.delete(path(unique_id), headers=auth(token("alice")))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert read(catalog, unique_id) is None
