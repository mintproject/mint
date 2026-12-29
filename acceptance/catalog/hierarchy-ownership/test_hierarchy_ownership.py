"""Only the owner of a software, version, configuration or setup can change it.

Alice owns a whole tree: software > version > configuration > setup, with an input and a
parameter on the configuration and on the setup. Bob owns nothing in it. Each refusal for Bob
has an Alice test that makes the same write on her own tree, so a refusal for Bob is not just
"every write fails".

One write is open to Bob on purpose: docs/runbook-catalog-ownership.md lets any signed-in user
add a version under any software. The version is his, and it gives him no rights over Alice's
rows.

A real client writes in two ways, and the tests cover both:

- the REST API (`catalog`), which forwards the user's JWT to Hasura;
- Hasura GraphQL with the user's JWT, the path that ui-react uses to edit a configuration.

Alice's tree is made through GraphQL, as ui-react does. The last test makes a tree through
REST. Every write is checked with a new GET to the REST API with no token.
"""

from __future__ import annotations

import os
from urllib.parse import quote

import httpx
import pytest

MODEL_TYPE = "https://w3id.org/okn/o/sdm#Model"

# -- helpers ---------------------------------------------------------------------------


def auth(jwt: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {jwt}"}


def path(resource: str, item_id: str) -> str:
    return f"/{resource}/{quote(item_id, safe='')}"


def read(catalog, resource: str, item_id: str):
    """GET a resource with no token. Return it, or None on 404."""
    response = catalog.get(path(resource, item_id))
    if response.status_code == 404:
        return None
    assert response.status_code == 200, response.text
    data = response.json()
    if isinstance(data, list):
        assert len(data) == 1, data
        data = data[0]
    return data


def label_of(item: dict) -> str:
    label = item.get("label")
    return label[0] if isinstance(label, list) else label


def ids_of(item: dict, field: str) -> set[str]:
    return {link["id"] for link in item.get(field) or [] if isinstance(link, dict) and "id" in link}


def first(item: dict, field: str):
    value = item.get(field)
    return value[0] if isinstance(value, list) and value else value


def graphql(hasura, query: str, variables: dict, jwt: str) -> dict:
    """POST a GraphQL operation to Hasura with a user's JWT. Return the whole JSON reply."""
    response = hasura.post("/v1/graphql", json={"query": query, "variables": variables}, headers=auth(jwt))
    assert response.status_code == 200, response.text
    return response.json()


def refused(reply: dict) -> bool:
    """True when Hasura refused the operation with a permission error."""
    return any(e.get("extensions", {}).get("code") == "permission-error" for e in reply.get("errors", []))


def assert_ok(reply: dict) -> dict:
    assert "errors" not in reply, reply
    return reply["data"]


# -- fixtures --------------------------------------------------------------------------


@pytest.fixture(scope="session")
def hasura():
    """An HTTP client for Hasura. The runner sets the URL because `hasura` is in `services`."""
    url = os.environ.get("ACCEPTANCE_URL_HASURA")
    if not url:
        pytest.fail("ACCEPTANCE_URL_HASURA is not set. Start scenarios with run.py, not with pytest.", pytrace=False)
    with httpx.Client(base_url=url.rstrip("/"), timeout=30) as client:
        yield client


REGISTER_TREE = """
mutation RegisterTree($object: modelcatalog_software_insert_input!) {
  insert_modelcatalog_software_one(object: $object) { id }
}
"""


@pytest.fixture
def tree(catalog, hasura, token, unique_id) -> dict[str, str]:
    """Alice's software > version > configuration > setup, each with its own id.

    The configuration and the setup each hold one input and one parameter.
    """
    ids = {
        part: f"{unique_id}-{part}"
        for part in ("software", "version", "configuration", "setup", "input", "parameter",
                     "setup-input", "setup-parameter")
    }
    ids["software"] = unique_id

    def io(prefix: str, label: str) -> dict:
        return {
            "inputs": {"data": [{"is_optional": False, "input": {"data": {
                "id": ids[f"{prefix}input"], "label": f"{label} input", "position": 1}}}]},
            "parameters": {"data": [{"parameter": {"data": {
                "id": ids[f"{prefix}parameter"], "label": f"{label} parameter", "position": 1,
                "has_fixed_value": "1"}}}]},
        }

    setup = {"id": ids["setup"], "label": "Alice's setup", "owner_username": "alice", **io("setup-", "Setup")}
    configuration = {
        "id": ids["configuration"], "label": "Alice's configuration", "owner_username": "alice",
        **io("", "Configuration"), "child_configurations": {"data": [setup]},
    }
    software = {
        "id": ids["software"], "label": "Alice's software", "type": MODEL_TYPE,
        "versions": {"data": [{"id": ids["version"], "label": "Alice's version",
                               "configurations": {"data": [configuration]}}]},
    }
    assert_ok(graphql(hasura, REGISTER_TREE, {"object": software}, token("alice")))

    assert ids_of(read(catalog, "softwares", ids["software"]), "hasVersion") == {ids["version"]}
    assert ids_of(read(catalog, "softwareversions", ids["version"]), "hasConfiguration") == {ids["configuration"]}
    configuration = read(catalog, "modelconfigurations", ids["configuration"])
    assert ids_of(configuration, "hasSetup") == {ids["setup"]}
    assert ids_of(configuration, "hasInput") == {ids["input"]}
    assert ids_of(configuration, "hasParameter") == {ids["parameter"]}
    setup = read(catalog, "modelconfigurationsetups", ids["setup"])
    assert ids_of(setup, "hasInput") == {ids["setup-input"]}
    assert ids_of(setup, "hasParameter") == {ids["setup-parameter"]}
    return ids


def versions_of(catalog, software_id: str) -> set[str]:
    return ids_of(read(catalog, "softwares", software_id), "hasVersion")


def new_version(catalog, token, version_id: str, user: str) -> None:
    """Register a version that belongs to no software."""
    body = {"id": version_id, "label": [f"{user}'s version"], "type": ["SoftwareVersion"]}
    response = catalog.post("/softwareversions", json=body, headers=auth(token(user)))
    assert response.status_code == 201, response.text
    assert read(catalog, "softwareversions", version_id) is not None


INSERT_VERSION = """
mutation InsertVersion($id: String!, $softwareId: String!) {
  insert_modelcatalog_software_version_one(object: {id: $id, label: "A version", software_id: $softwareId}) { id }
}
"""

ADD_INPUT = """
mutation AddConfigurationInput($configurationId: String!, $inputId: String!) {
  insert_modelcatalog_configuration_input_one(object: {
    configuration_id: $configurationId, is_optional: false,
    input: {data: {id: $inputId, label: "An input", position: 2}}
  }) { input_id }
}
"""

ADD_PARAMETER = """
mutation AddConfigurationParameter($configurationId: String!, $parameterId: String!) {
  insert_modelcatalog_configuration_parameter_one(object: {
    configuration_id: $configurationId,
    parameter: {data: {id: $parameterId, label: "A parameter", position: 2}}
  }) { parameter_id }
}
"""

RENAME_CONFIGURATION = """
mutation SaveConfigurationMetadata($id: String!, $label: String!) {
  update_modelcatalog_configuration_by_pk(pk_columns: {id: $id}, _set: {label: $label}) { id }
}
"""

# -- Bob may add his own version to Alice's software ------------------------------------
#
# docs/runbook-catalog-ownership.md: "Any signed-in user may add a Version under any Software
# ... The new row is theirs." So Bob's version is allowed, it belongs to Bob, and it gives Bob
# no rights over Alice's rows.


def assert_owned_by_bob(catalog, token, version_id: str) -> None:
    """Bob can rename the version and Alice cannot, so the version is Bob's."""
    response = catalog.put(path("softwareversions", version_id), json={"label": ["Renamed by Alice"]},
                           headers=auth(token("alice")))
    assert response.status_code == 403, response.text
    assert label_of(read(catalog, "softwareversions", version_id)) != "Renamed by Alice"

    response = catalog.put(path("softwareversions", version_id), json={"label": ["Renamed by Bob"]},
                           headers=auth(token("bob")))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert label_of(read(catalog, "softwareversions", version_id)) == "Renamed by Bob"


def test_bob_can_post_his_own_version_into_alices_software(catalog, token, tree):
    """Bob can add his own version to Alice's software with POST /softwareversions, and it is his"""
    bobs = f"{tree['software']}-bobs-version"
    body = {"id": bobs, "label": ["Bob's version"], "type": ["SoftwareVersion"], "softwareId": [tree["software"]]}
    response = catalog.post("/softwareversions", json=body, headers=auth(token("bob")))

    assert response.status_code == 201, response.text
    assert versions_of(catalog, tree["software"]) == {tree["version"], bobs}
    assert_owned_by_bob(catalog, token, bobs)


def test_bob_can_move_his_own_version_into_alices_software(catalog, token, tree):
    """Bob can move his own version into Alice's software with PUT /softwareversions, and it stays his"""
    bobs = f"{tree['software']}-bobs-version"
    new_version(catalog, token, bobs, "bob")

    body = {"label": ["Bob's version"], "softwareId": [tree["software"]]}
    response = catalog.put(path("softwareversions", bobs), json=body, headers=auth(token("bob")))

    assert response.is_success, f"{response.status_code} {response.text}"
    assert versions_of(catalog, tree["software"]) == {tree["version"], bobs}
    assert_owned_by_bob(catalog, token, bobs)


def test_bob_can_insert_his_own_version_into_alices_software_through_graphql(catalog, hasura, token, tree):
    """Bob can add his own version to Alice's software through Hasura GraphQL, and it is his"""
    bobs = f"{tree['software']}-bobs-version"
    assert_ok(graphql(hasura, INSERT_VERSION, {"id": bobs, "softwareId": tree["software"]}, token("bob")))

    assert versions_of(catalog, tree["software"]) == {tree["version"], bobs}
    assert_owned_by_bob(catalog, token, bobs)


def test_bob_cannot_change_alices_version(catalog, token, tree):
    """Bob cannot change Alice's version with PUT /softwareversions"""
    response = catalog.put(path("softwareversions", tree["version"]), json={"label": ["Bob was here"]},
                           headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert label_of(read(catalog, "softwareversions", tree["version"])) == "Alice's version"


@pytest.mark.parametrize("kind", ["new", "existing"])
def test_a_refused_put_on_alices_software_writes_no_version(catalog, token, tree, kind):
    """A PUT /softwares that Bob may not make writes none of its hasVersion links"""
    bobs = f"{tree['software']}-bobs-version"
    if kind == "existing":
        new_version(catalog, token, bobs, "bob")
        link = {"id": bobs}
    else:
        link = {"id": bobs, "label": ["Bob's version"]}
    body = {"label": ["Alice's software"], "hasVersion": [{"id": tree["version"]}, link]}
    response = catalog.put(path("softwares", tree["software"]), json=body, headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert versions_of(catalog, tree["software"]) == {tree["version"]}


def test_alice_can_add_versions_to_her_own_software(catalog, hasura, token, tree):
    """Alice can add a version to her own software by each of the paths that Bob tried"""
    alice = token("alice")
    expected = {tree["version"]}

    posted = f"{tree['software']}-posted"
    body = {"id": posted, "label": ["Posted"], "type": ["SoftwareVersion"], "softwareId": [tree["software"]]}
    response = catalog.post("/softwareversions", json=body, headers=auth(alice))
    assert response.status_code == 201, response.text
    expected.add(posted)
    assert versions_of(catalog, tree["software"]) == expected

    moved = f"{tree['software']}-moved"
    new_version(catalog, token, moved, "alice")
    body = {"label": ["Moved"], "softwareId": [tree["software"]]}
    response = catalog.put(path("softwareversions", moved), json=body, headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    expected.add(moved)
    assert versions_of(catalog, tree["software"]) == expected

    inserted = f"{tree['software']}-inserted"
    assert_ok(graphql(hasura, INSERT_VERSION, {"id": inserted, "softwareId": tree["software"]}, alice))
    expected.add(inserted)
    assert versions_of(catalog, tree["software"]) == expected

    nested, linked = f"{tree['software']}-nested", f"{tree['software']}-linked"
    new_version(catalog, token, linked, "alice")
    links = [{"id": v} for v in sorted(expected)] + [{"id": nested, "label": ["Nested"]}, {"id": linked}]
    body = {"label": ["Alice's software"], "hasVersion": links}
    response = catalog.put(path("softwares", tree["software"]), json=body, headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    expected |= {nested, linked}
    assert versions_of(catalog, tree["software"]) == expected


# -- Bob cannot add an input or a parameter to Alice's configuration --------------------


def configuration_io(catalog, configuration_id: str) -> tuple[set[str], set[str]]:
    configuration = read(catalog, "modelconfigurations", configuration_id)
    return ids_of(configuration, "hasInput"), ids_of(configuration, "hasParameter")


def test_bob_cannot_put_an_input_into_alices_configuration(catalog, token, tree):
    """Bob cannot add an input to Alice's configuration with PUT /modelconfigurations"""
    before = configuration_io(catalog, tree["configuration"])
    body = {"label": ["Alice's configuration"],
            "hasInput": [{"id": tree["input"]}, {"id": f"{tree['configuration']}-bobs-input", "label": ["Bob's"]}]}
    response = catalog.put(path("modelconfigurations", tree["configuration"]), json=body, headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert configuration_io(catalog, tree["configuration"]) == before


def test_bob_cannot_put_a_parameter_into_alices_configuration(catalog, token, tree):
    """Bob cannot add a parameter to Alice's configuration with PUT /modelconfigurations"""
    before = configuration_io(catalog, tree["configuration"])
    body = {"label": ["Alice's configuration"],
            "hasParameter": [{"id": tree["parameter"]},
                             {"id": f"{tree['configuration']}-bobs-parameter", "label": ["Bob's"]}]}
    response = catalog.put(path("modelconfigurations", tree["configuration"]), json=body, headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert configuration_io(catalog, tree["configuration"]) == before


def test_bob_cannot_insert_an_input_into_alices_configuration_through_graphql(catalog, hasura, token, tree):
    """Bob cannot add an input to Alice's configuration through Hasura GraphQL"""
    before = configuration_io(catalog, tree["configuration"])
    variables = {"configurationId": tree["configuration"], "inputId": f"{tree['configuration']}-bobs-input"}
    reply = graphql(hasura, ADD_INPUT, variables, token("bob"))

    assert refused(reply), reply
    assert configuration_io(catalog, tree["configuration"]) == before


def test_bob_cannot_insert_a_parameter_into_alices_configuration_through_graphql(catalog, hasura, token, tree):
    """Bob cannot add a parameter to Alice's configuration through Hasura GraphQL"""
    before = configuration_io(catalog, tree["configuration"])
    variables = {"configurationId": tree["configuration"], "parameterId": f"{tree['configuration']}-bobs-parameter"}
    reply = graphql(hasura, ADD_PARAMETER, variables, token("bob"))

    assert refused(reply), reply
    assert configuration_io(catalog, tree["configuration"]) == before


def test_alice_can_add_inputs_and_parameters_to_her_own_configuration(catalog, hasura, token, tree):
    """Alice can add an input and a parameter to her own configuration by REST and by GraphQL"""
    alice = token("alice")
    cfg = tree["configuration"]

    body = {"label": ["Alice's configuration"],
            "hasInput": [{"id": tree["input"]}, {"id": f"{cfg}-rest-input", "label": ["REST input"]}],
            "hasParameter": [{"id": tree["parameter"]}, {"id": f"{cfg}-rest-parameter", "label": ["REST parameter"]}]}
    response = catalog.put(path("modelconfigurations", cfg), json=body, headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert configuration_io(catalog, cfg) == ({tree["input"], f"{cfg}-rest-input"},
                                              {tree["parameter"], f"{cfg}-rest-parameter"})

    assert_ok(graphql(hasura, ADD_INPUT, {"configurationId": cfg, "inputId": f"{cfg}-gql-input"}, alice))
    assert_ok(graphql(hasura, ADD_PARAMETER, {"configurationId": cfg, "parameterId": f"{cfg}-gql-parameter"}, alice))
    assert configuration_io(catalog, cfg) == ({tree["input"], f"{cfg}-rest-input", f"{cfg}-gql-input"},
                                              {tree["parameter"], f"{cfg}-rest-parameter", f"{cfg}-gql-parameter"})


# -- Bob cannot change Alice's setup ----------------------------------------------------


def setup_state(catalog, tree) -> tuple:
    setup = read(catalog, "modelconfigurationsetups", tree["setup"])
    assert setup is not None
    parameter = read(catalog, "parameters", tree["setup-parameter"])
    return (label_of(setup), ids_of(setup, "hasInput"), ids_of(setup, "hasParameter"),
            first(parameter, "hasFixedValue"))


def expected_setup(tree) -> tuple:
    """The state of Alice's setup as the fixture made it."""
    return ("Alice's setup", {tree["setup-input"]}, {tree["setup-parameter"]}, "1")


def test_bob_cannot_rename_alices_setup(catalog, token, tree):
    """Bob cannot change Alice's setup with PUT /modelconfigurationsetups"""
    body = {"label": ["Bob was here"]}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert setup_state(catalog, tree) == expected_setup(tree)


def test_bob_cannot_rename_alices_setup_through_graphql(catalog, hasura, token, tree):
    """Bob cannot change Alice's setup through Hasura GraphQL"""
    reply = graphql(hasura, RENAME_CONFIGURATION, {"id": tree["setup"], "label": "Bob was here"}, token("bob"))

    # Hasura answers a filtered update by primary key with null, not with an error.
    assert assert_ok(reply)["update_modelcatalog_configuration_by_pk"] is None
    assert setup_state(catalog, tree) == expected_setup(tree)


def test_bob_cannot_change_a_parameter_value_of_alices_setup(catalog, token, tree):
    """Bob cannot change the fixed value of a parameter in Alice's setup"""
    body = {"label": ["Setup parameter"], "hasFixedValue": ["666"]}
    response = catalog.put(path("parameters", tree["setup-parameter"]), json=body, headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert setup_state(catalog, tree) == expected_setup(tree)


def test_bob_cannot_add_a_parameter_to_alices_setup(catalog, token, tree):
    """Bob cannot add a parameter to Alice's setup with PUT /modelconfigurationsetups"""
    body = {"label": ["Alice's setup"],
            "hasParameter": [{"id": tree["setup-parameter"]},
                             {"id": f"{tree['setup']}-bobs-parameter", "label": ["Bob's parameter"]}]}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert setup_state(catalog, tree) == expected_setup(tree)


def bob_clears_the_setup(catalog, token, tree) -> httpx.Response:
    body = {"hasInput": [], "hasParameter": []}
    return catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=auth(token("bob")))


def test_bob_cannot_remove_the_inputs_and_parameters_of_alices_setup(catalog, token, tree):
    """Bob cannot remove the inputs and parameters of Alice's setup"""
    bob_clears_the_setup(catalog, token, tree)

    assert setup_state(catalog, tree) == expected_setup(tree)


def test_bob_is_told_that_he_cannot_remove_the_inputs_of_alices_setup(catalog, token, tree):
    """Bob gets 403 when he tries to remove the inputs and parameters of Alice's setup"""
    response = bob_clears_the_setup(catalog, token, tree)

    assert setup_state(catalog, tree) == expected_setup(tree)
    assert response.status_code == 403, response.text


def test_bob_cannot_delete_alices_setup(catalog, token, tree):
    """Bob cannot delete Alice's setup"""
    response = catalog.delete(path("modelconfigurationsetups", tree["setup"]), headers=auth(token("bob")))

    assert response.status_code == 403, response.text
    assert setup_state(catalog, tree) == expected_setup(tree)


def test_alice_can_change_her_own_setup(catalog, hasura, token, tree):
    """Alice can change her own setup by each of the paths that Bob tried"""
    alice = token("alice")

    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json={"label": ["Renamed by REST"]},
                           headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree)[0] == "Renamed by REST"

    assert_ok(graphql(hasura, RENAME_CONFIGURATION, {"id": tree["setup"], "label": "Renamed by GraphQL"}, alice))
    assert setup_state(catalog, tree)[0] == "Renamed by GraphQL"

    body = {"label": ["Setup parameter"], "hasFixedValue": ["2"]}
    response = catalog.put(path("parameters", tree["setup-parameter"]), json=body, headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree)[3] == "2"

    added = f"{tree['setup']}-added-parameter"
    body = {"label": ["Renamed by GraphQL"],
            "hasParameter": [{"id": tree["setup-parameter"]}, {"id": added, "label": ["Added parameter"]}]}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree)[2] == {tree["setup-parameter"], added}

    body = {"label": ["Renamed by GraphQL"], "hasInput": [], "hasParameter": []}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=auth(alice))
    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree)[1:3] == (set(), set())


def test_alice_can_change_a_parameter_value_inside_her_own_setup(catalog, token, tree):
    """Alice can change a parameter value of her own setup with PUT /modelconfigurationsetups"""
    body = {"label": ["Alice's setup"],
            "hasParameter": [{"id": tree["setup-parameter"], "label": ["Setup parameter"], "hasFixedValue": ["2"]}]}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=auth(token("alice")))

    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree) == ("Alice's setup", {tree["setup-input"]}, {tree["setup-parameter"]}, "2")


def test_alice_can_put_back_a_parameter_with_a_new_value(catalog, token, tree):
    """Alice can put a parameter back into her own setup with a new value after she removed it"""
    alice = auth(token("alice"))
    body = {"label": ["Alice's setup"], "hasParameter": []}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=alice)
    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree)[2] == set()

    # The parameter now belongs to no configuration. A write that answers 200 must also
    # change its value.
    body = {"label": ["Alice's setup"],
            "hasParameter": [{"id": tree["setup-parameter"], "label": ["Setup parameter"], "hasFixedValue": ["2"]}]}
    response = catalog.put(path("modelconfigurationsetups", tree["setup"]), json=body, headers=alice)

    assert response.is_success, f"{response.status_code} {response.text}"
    assert setup_state(catalog, tree) == ("Alice's setup", {tree["setup-input"]}, {tree["setup-parameter"]}, "2")


def test_alice_can_delete_her_own_setup(catalog, token, tree):
    """Alice can delete her own setup"""
    response = catalog.delete(path("modelconfigurationsetups", tree["setup"]), headers=auth(token("alice")))

    assert response.is_success, f"{response.status_code} {response.text}"
    assert read(catalog, "modelconfigurationsetups", tree["setup"]) is None


RECORD_RUN = """
mutation RecordRun($configurationId: String!) {
  insert_execution_one(object: {modelcatalog_configuration_id: $configurationId, status: "SUCCESS"}) { id }
}
"""

def test_alice_cannot_delete_her_own_setup_while_a_run_uses_it(catalog, hasura, token, tree):
    """Alice cannot delete her own setup while a run of another user uses it"""
    reply = graphql(hasura, RECORD_RUN, {"configurationId": tree["setup"]}, token("bob"))
    assert assert_ok(reply)["insert_execution_one"]["id"]

    response = catalog.delete(path("modelconfigurationsetups", tree["setup"]), headers=auth(token("alice")))

    assert response.status_code == 403, response.text
    # The setup is still there, so its delete never ran and the run keeps its link. No user can
    # read the run itself: the select filter on execution goes through a thread.
    assert setup_state(catalog, tree) == expected_setup(tree)


# -- the REST registration path ---------------------------------------------------------


def test_alice_owns_the_configuration_and_setup_she_registers_through_rest(catalog, token, unique_id):
    """Alice can change the configuration and setup that she registers through the REST API"""
    alice = token("alice")
    version, configuration, setup = (f"{unique_id}-{p}" for p in ("version", "configuration", "setup"))
    body = {"id": unique_id, "label": ["Alice's software"], "type": ["Software"], "hasVersion": [
        {"id": version, "label": ["Alice's version"], "hasConfiguration": [
            {"id": configuration, "label": ["Alice's configuration"], "hasSetup": [
                {"id": setup, "label": ["Alice's setup"]}]}]}]}
    response = catalog.post("/softwares", json=body, headers=auth(alice))
    assert response.status_code == 201, response.text
    assert ids_of(read(catalog, "modelconfigurations", configuration), "hasSetup") == {setup}

    for resource, item_id in (("modelconfigurations", configuration), ("modelconfigurationsetups", setup)):
        response = catalog.put(path(resource, item_id), json={"label": ["Renamed"]}, headers=auth(alice))
        assert response.is_success, f"{resource}: {response.status_code} {response.text}"
        assert label_of(read(catalog, resource, item_id)) == "Renamed"


INSERT_CONFIGURATION_WITH_NO_OWNER = """
mutation InsertConfiguration($id: String!) {
  insert_modelcatalog_configuration_one(object: {id: $id, label: "No owner"}) { id }
}
"""


def test_nobody_can_insert_a_configuration_with_no_owner_through_graphql(catalog, hasura, token, unique_id):
    """Alice cannot insert a configuration with no owner through Hasura GraphQL"""
    configuration = f"{unique_id}-configuration"
    reply = graphql(hasura, INSERT_CONFIGURATION_WITH_NO_OWNER, {"id": configuration}, token("alice"))

    assert refused(reply), reply
    assert read(catalog, "modelconfigurations", configuration) is None
