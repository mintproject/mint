"""Problem-statement sharing against a running Hasura.

Runs only when MINT_LIVE_HASURA_URL and MINT_LIVE_HASURA_ADMIN_SECRET are set, against a
throwaway instance with this branch's migrations and metadata applied. Users are impersonated
with the admin secret plus `x-hasura-role: user` and `x-hasura-user-id`; a request with neither
the secret nor a token gets the `anonymous` role (HASURA_GRAPHQL_UNAUTHORIZED_ROLE locally, the
auth webhook on dev). It needs one row in `region`; it creates everything else under fresh ids.

    MINT_LIVE_HASURA_URL=http://127.0.0.1:18082 MINT_LIVE_HASURA_ADMIN_SECRET=... \
        python -m pytest graphql_engine/tests/live -q

docs/design/2026-12-07-problem-statement-sharing.md, Test plan and gate G1.
"""
import json
import os
import urllib.request
import uuid

import pytest

URL = os.environ.get("MINT_LIVE_HASURA_URL", "").rstrip("/")
SECRET = os.environ.get("MINT_LIVE_HASURA_ADMIN_SECRET", "")
pytestmark = pytest.mark.skipif(not (URL and SECRET), reason="no live Hasura configured")

OWNER, ALICE, MALLORY = "olive", "alice", "mallory"


def gql(query, variables=None, *, user=None, anonymous=False):
    headers = {"Content-Type": "application/json"}
    if not anonymous:
        headers["x-hasura-admin-secret"] = SECRET
        if user:
            headers["x-hasura-role"] = "user"
            headers["x-hasura-user-id"] = user
    body = json.dumps({"query": query, "variables": variables or {}}).encode()
    request = urllib.request.Request(f"{URL}/v1/graphql", data=body, headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def ok(result):
    assert "errors" not in result, result.get("errors")
    return result["data"]


def refused(result):
    assert "errors" in result, f"expected a refusal, got {result.get('data')}"
    return result["errors"][0]["message"]


def sql(statement):
    body = json.dumps({"type": "run_sql", "args": {"source": "default", "sql": statement}}).encode()
    request = urllib.request.Request(f"{URL}/v2/query", data=body, headers={
        "Content-Type": "application/json", "x-hasura-admin-secret": SECRET})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())["result"]


DATES = {"start_date": "2020-01-01", "end_date": "2020-12-31"}


@pytest.fixture(scope="module")
def world():
    """A problem statement owned by olive, with one task and one thread, created the way the
    ensemble manager creates them: one nested insert per level, with a CREATE event and an
    empty list of grants."""
    suffix = uuid.uuid4().hex[:10]
    region = sql("SELECT id FROM region LIMIT 1")[1][0]
    w = {"ps": f"live-ps-{suffix}", "task": f"live-t-{suffix}", "thread": f"live-th-{suffix}",
         "other_ps": f"live-ps2-{suffix}", "other_thread": f"live-th2-{suffix}", "region": region,
         "suffix": suffix}
    for ps_id, owner in ((w["ps"], OWNER), (w["other_ps"], MALLORY)):
        ok(gql("""mutation($o: problem_statement_insert_input!) {
              insert_problem_statement(objects: [$o]) { returning { id } } }""",
               {"o": {"id": ps_id, "name": "live sharing test", "region_id": region, **DATES,
                      "events": {"data": [{"event": "CREATE", "userid": owner}]},
                      "permissions": {"data": [], "on_conflict": {
                          "constraint": "problem_statement_permission_pkey",
                          "update_columns": ["read", "write"]}}}}, user=owner))
    ok(gql("""mutation($o: task_insert_input!) { insert_task(objects: [$o]) { returning { id } } }""",
           {"o": {"id": w["task"], "name": "task", "problem_statement_id": w["ps"], **DATES,
                  "events": {"data": [{"event": "CREATE", "userid": OWNER}]},
                  "permissions": {"data": []}}}, user=OWNER))
    other_task = f"live-t2-{suffix}"
    ok(gql("""mutation($o: task_insert_input!) { insert_task(objects: [$o]) { returning { id } } }""",
           {"o": {"id": other_task, "name": "task", "problem_statement_id": w["other_ps"], **DATES,
                  "events": {"data": [{"event": "CREATE", "userid": MALLORY}]}}}, user=MALLORY))
    for thread_id, task_id, owner in ((w["thread"], w["task"], OWNER),
                                      (w["other_thread"], other_task, MALLORY)):
        ok(gql("""mutation($o: thread_insert_input!) { insert_thread(objects: [$o]) { returning { id } } }""",
               {"o": {"id": thread_id, "name": "thread", "task_id": task_id, **DATES,
                      "events": {"data": [{"event": "CREATE", "userid": owner}]},
                      "permissions": {"data": []}}}, user=owner))
    w["thread_model"] = ok(gql("""mutation($t: String!) {
          insert_thread_model_one(object: {thread_id: $t}) { id } }""",
                               {"t": w["thread"]}, user=OWNER))["insert_thread_model_one"]["id"]
    w["execution"] = str(uuid.uuid4())
    ok(gql("""mutation($e: uuid!, $tm: uuid!) {
          insert_execution_one(object: {id: $e, status: "SUCCESS"}) { id }
          insert_thread_model_execution_one(object: {execution_id: $e, thread_model_id: $tm}) { execution_id } }""",
           {"e": w["execution"], "tm": w["thread_model"]}))
    return w


def set_grant(w, user, read, write):
    sql(f"DELETE FROM problem_statement_permission WHERE problem_statement_id = '{w['ps']}' AND user_id = '{user}'")
    if read or write:
        ok(gql("""mutation($p: String!, $u: String!, $r: Boolean!, $w: Boolean!) {
              insert_problem_statement_permission_one(object: {problem_statement_id: $p, user_id: $u, read: $r, write: $w},
                on_conflict: {constraint: problem_statement_permission_pkey, update_columns: [read, write]}) { user_id } }""",
               {"p": w["ps"], "u": user, "r": read, "w": write}, user=OWNER))


def can_read(w, user):
    data = ok(gql("""query($ps: String!, $t: String!, $th: String!, $e: uuid!) {
          problem_statement_by_pk(id: $ps) { id owner_username }
          task_by_pk(id: $t) { id }
          thread_by_pk(id: $th) { id thread_models { id } }
          execution_by_pk(id: $e) { id } }""",
                  {"ps": w["ps"], "t": w["task"], "th": w["thread"], "e": w["execution"]}, user=user))
    return {k: v is not None for k, v in data.items()}


def rename_thread(w, user, thread=None):
    data = ok(gql("""mutation($th: String!) {
          update_thread(where: {id: {_eq: $th}}, _set: {name: "renamed"}) { affected_rows } }""",
                  {"th": thread or w["thread"]}, user=user))
    return data["update_thread"]["affected_rows"]


# --- nested creates (gate G1) -----------------------------------------------------------------

def test_a_nested_create_sets_the_owner_from_the_session(world):
    rows = sql(f"SELECT owner_username FROM problem_statement WHERE id = '{world['ps']}'"
               f" UNION ALL SELECT owner_username FROM task WHERE id = '{world['task']}'"
               f" UNION ALL SELECT owner_username FROM thread WHERE id = '{world['thread']}'")
    assert [r[0] for r in rows[1:]] == [OWNER, OWNER, OWNER]


def test_a_nested_create_whose_event_names_someone_else_is_refused(world):
    refused(gql("""mutation($o: problem_statement_insert_input!) {
          insert_problem_statement(objects: [$o]) { returning { id } } }""",
                {"o": {"id": f"live-sys-{world['suffix']}", "name": "x", "region_id": world["region"],
                       **DATES, "events": {"data": [{"event": "CREATE", "userid": "system"}]}}},
                user=OWNER))


def test_the_owner_cannot_be_chosen(world):
    refused(gql("""mutation($o: problem_statement_insert_input!) {
          insert_problem_statement(objects: [$o]) { returning { id } } }""",
                {"o": {"id": f"live-own-{world['suffix']}", "name": "x", "region_id": world["region"],
                       **DATES, "owner_username": MALLORY}}, user=OWNER))


# --- logged out -------------------------------------------------------------------------------

@pytest.mark.parametrize("field", ["problem_statement", "task", "thread", "thread_model", "execution",
                                   "thread_adapter_plan", "dataslice", "execution_result"])
def test_nothing_is_readable_without_a_login(field):
    message = refused(gql(f"query {{ {field}(limit: 1) {{ __typename }} }}", anonymous=True))
    assert "not found" in message


# --- strangers --------------------------------------------------------------------------------

def test_a_stranger_cannot_grant_themselves_access(world):
    set_grant(world, ALICE, False, False)
    refused(gql("""mutation($p: String!) {
          insert_problem_statement_permission_one(object: {problem_statement_id: $p, user_id: "mallory", read: true, write: true}) { user_id } }""",
                {"p": world["ps"]}, user=MALLORY))
    assert can_read(world, MALLORY) == {"problem_statement_by_pk": False, "task_by_pk": False,
                                        "thread_by_pk": False, "execution_by_pk": False}


def test_a_stranger_cannot_make_themselves_owner_or_write_history_as_someone_else(world):
    for event, userid in (("CREATE", MALLORY), ("UPDATE", OWNER), ("UPDATE", MALLORY)):
        refused(gql("""mutation($p: String!, $e: problem_statement_events!, $u: String!) {
              insert_problem_statement_provenance_one(object: {problem_statement_id: $p, event: $e, userid: $u}) { userid } }""",
                    {"p": world["ps"], "e": event, "u": userid}, user=MALLORY))


def test_a_stranger_cannot_list_grants(world):
    set_grant(world, ALICE, True, False)
    data = ok(gql("""query($p: String!) { problem_statement_permission(where: {problem_statement_id: {_eq: $p}}) { user_id } }""",
                  {"p": world["ps"]}, user=MALLORY))
    assert data["problem_statement_permission"] == []
    set_grant(world, ALICE, False, False)


def test_a_grant_cannot_be_moved_to_another_problem_statement(world):
    set_grant(world, ALICE, True, False)
    refused(gql("""mutation($p: String!, $q: String!) {
          update_problem_statement_permission(where: {problem_statement_id: {_eq: $p}, user_id: {_eq: "alice"}},
            _set: {problem_statement_id: $q, user_id: "olive"}) { affected_rows } }""",
                {"p": world["ps"], "q": world["other_ps"]}, user=OWNER))
    set_grant(world, ALICE, False, False)


# --- View, Edit, revoke -----------------------------------------------------------------------

def test_a_view_share_reads_everything_and_changes_nothing(world):
    set_grant(world, ALICE, True, False)
    assert all(can_read(world, ALICE).values())
    assert rename_thread(world, ALICE) == 0
    set_grant(world, ALICE, False, False)


def test_an_edit_share_writes_and_adds_but_cannot_share_or_delete_the_owners_work(world):
    set_grant(world, ALICE, True, True)
    assert rename_thread(world, ALICE) == 1
    # Alice adds a thread of her own under olive's task.
    own = f"live-th-alice-{world['suffix']}"
    ok(gql("""mutation($o: thread_insert_input!) { insert_thread(objects: [$o]) { returning { id } } }""",
           {"o": {"id": own, "name": "alice's", "task_id": world["task"], **DATES,
                  "events": {"data": [{"event": "CREATE", "userid": ALICE}]}}}, user=ALICE))
    refused(gql("""mutation($p: String!) {
          insert_problem_statement_permission_one(object: {problem_statement_id: $p, user_id: "mallory", read: true, write: false}) { user_id } }""",
                {"p": world["ps"]}, user=ALICE))
    refused(gql("""mutation($p: String!) {
          insert_problem_statement_provenance_one(object: {problem_statement_id: $p, event: CREATE, userid: "alice"}) { userid } }""",
                {"p": world["ps"]}, user=ALICE))
    deleted = ok(gql("""mutation($p: String!, $th: String!) {
          delete_problem_statement_by_pk(id: $p) { id }
          delete_thread_by_pk(id: $th) { id } }""", {"p": world["ps"], "th": world["thread"]}, user=ALICE))
    assert deleted == {"delete_problem_statement_by_pk": None, "delete_thread_by_pk": None}
    # A row cannot be moved into a thread she may not write.
    refused(gql("""mutation($tm: uuid!, $th: String!) {
          update_thread_model(where: {id: {_eq: $tm}}, _set: {thread_id: $th}) { affected_rows } }""",
                {"tm": world["thread_model"], "th": world["other_thread"]}, user=ALICE))
    # Her own thread she may delete while she has Edit.
    sql(f"DELETE FROM thread_provenance WHERE thread_id = '{own}'")
    assert ok(gql("""mutation($th: String!) { delete_thread_by_pk(id: $th) { id } }""",
                  {"th": own}, user=ALICE))["delete_thread_by_pk"] == {"id": own}
    set_grant(world, ALICE, False, False)


def ui_dataset_save(w, slice_id, resource_update_columns):
    """The shape ui-react/src/lib/thread-datasets.ts sends: the data slice, its dataset and its
    resources nested inside the thread link, in one request."""
    return {"data": [{"thread_id": w["thread"], "dataslice": {
        "data": {"id": slice_id, "name": "slice", "region_id": w["region"], **DATES,
                 "resource_count": 1,
                 "dataset": {"data": {"id": f"live-dataset-{w['suffix']}", "name": "dataset"},
                             "on_conflict": {"constraint": "dataset_pkey", "update_columns": ["name"]}},
                 "resources": {"data": [{"selected": True, "resource": {
                     "data": {"id": f"live-res-{slice_id}", "name": "r", "url": "https://example.org/r"},
                     "on_conflict": {"constraint": "resource_pkey", "update_columns": ["name"]}}}],
                     "on_conflict": {"constraint": "dataslice_resource_pkey",
                                     "update_columns": resource_update_columns}}},
        "on_conflict": {"constraint": "dataslice_pkey", "update_columns": ["id"]}}}]}


SAVE = """mutation($data: [thread_data_insert_input!]!) {
      insert_thread_data(objects: $data) { returning { thread_id } } }"""


def test_the_ui_dataset_save_works_for_an_editor_and_hides_the_slice_from_strangers(world):
    set_grant(world, ALICE, True, True)
    slice_id = str(uuid.uuid4())
    ok(gql(SAVE, ui_dataset_save(world, slice_id, []), user=ALICE))
    query = """query($d: uuid!) { dataslice_by_pk(id: $d) { id resources { selected } } }"""
    assert ok(gql(query, {"d": slice_id}, user=ALICE))["dataslice_by_pk"] == {
        "id": slice_id, "resources": [{"selected": True}]}
    assert ok(gql(query, {"d": slice_id}, user=MALLORY))["dataslice_by_pk"] is None
    # Saving the same link again does nothing.
    again = ok(gql("""mutation($d: uuid!, $r: String!) {
          insert_dataslice_resource(objects: [{dataslice_id: $d, resource_id: $r, selected: false}],
            on_conflict: {constraint: dataslice_resource_pkey, update_columns: []}) { affected_rows } }""",
                   {"d": slice_id, "r": f"live-res-{slice_id}"}, user=ALICE))
    assert again["insert_dataslice_resource"]["affected_rows"] == 0
    set_grant(world, ALICE, False, False)


def test_the_resource_link_can_no_longer_be_moved_to_another_slice(world):
    """The UI used update_columns: ['dataslice_id'] on the resource link; that column is the
    link's parent and is no longer updatable, so the UI now does nothing on a repeat."""
    message = refused(gql(SAVE, ui_dataset_save(world, str(uuid.uuid4()), ["dataslice_id"]), user=OWNER))
    assert "dataslice_id" in message


def test_a_stranger_cannot_link_a_data_slice_to_someone_elses_thread(world):
    refused(gql(SAVE, ui_dataset_save(world, str(uuid.uuid4()), []), user=MALLORY))


def test_everyone_signed_in_may_view_but_not_write(world):
    set_grant(world, "*", True, False)
    assert all(can_read(world, MALLORY).values())
    assert rename_thread(world, MALLORY) == 0
    set_grant(world, "*", False, False)


def test_revoking_removes_everything_including_what_the_colleague_created(world):
    set_grant(world, ALICE, True, True)
    own = f"live-th-alice2-{world['suffix']}"
    ok(gql("""mutation($o: thread_insert_input!) { insert_thread(objects: [$o]) { returning { id } } }""",
           {"o": {"id": own, "name": "alice's", "task_id": world["task"], **DATES}}, user=ALICE))
    set_grant(world, ALICE, False, False)
    assert not any(can_read(world, ALICE).values())
    assert ok(gql("""query($th: String!) { thread_by_pk(id: $th) { id } }""", {"th": own}, user=ALICE))["thread_by_pk"] is None
    assert ok(gql("""mutation($th: String!) { delete_thread_by_pk(id: $th) { id } }""",
                  {"th": own}, user=ALICE))["delete_thread_by_pk"] is None
    # The owner may still delete it.
    assert ok(gql("""mutation($th: String!) { delete_thread_by_pk(id: $th) { id } }""",
                  {"th": own}, user=OWNER))["delete_thread_by_pk"] == {"id": own}


# --- security review follow-ups -----------------------------------------------------------------

def test_no_user_creates_a_row_with_a_standing_id(world):
    """The standing statements and their per-region tasks are the service's: a user who took the
    id first would own every user's runs under it."""
    hex16 = uuid.uuid4().hex[:16]
    refused(gql("""mutation($o: problem_statement_insert_input!) {
          insert_problem_statement(objects: [$o]) { returning { id } } }""",
                {"o": {"id": f"ps-{hex16}", "name": "squat", "region_id": world["region"], **DATES,
                       "events": {"data": [{"event": "CREATE", "userid": MALLORY}]}}}, user=MALLORY))
    refused(gql("""mutation($o: task_insert_input!) { insert_task(objects: [$o]) { returning { id } } }""",
                {"o": {"id": f"task-{hex16}", "name": "squat", "problem_statement_id": world["ps"],
                       **DATES}}, user=OWNER))
    assert sql(f"SELECT count(*) FROM problem_statement WHERE id = 'ps-{hex16}'")[1][0] == "0"


def test_everyone_signed_in_may_be_given_view_but_never_edit(world):
    grant = """mutation($p: String!, $r: Boolean!, $w: Boolean!) {
          insert_problem_statement_permission_one(object: {problem_statement_id: $p, user_id: "*", read: $r, write: $w}) {
            user_id } }"""
    refused(gql(grant, {"p": world["ps"], "r": True, "w": True}, user=OWNER))
    ok(gql(grant, {"p": world["ps"], "r": True, "w": False}, user=OWNER))
    raised = gql("""mutation($p: String!) {
          update_problem_statement_permission(where: {problem_statement_id: {_eq: $p}, user_id: {_eq: "*"}},
            _set: {write: true}) { affected_rows } }""", {"p": world["ps"]}, user=OWNER)
    refused(raised)
    set_grant(world, "*", False, False)


@pytest.mark.parametrize("mutation", [
    'update_thread_model_execution(where: {}, _set: {execution_id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
    'update_thread_data(where: {}, _set: {dataslice_id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
    'update_thread_model_io(where: {}, _set: {dataslice_id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
    'update_execution(where: {}, _set: {id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
    'update_execution_result(where: {}, _set: {execution_id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
    'update_execution_data_binding(where: {}, _set: {execution_id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
    'update_execution_parameter_binding(where: {}, _set: {execution_id: "00000000-0000-0000-0000-000000000000"}) { affected_rows }',
])
def test_a_row_cannot_be_pointed_at_another_slice_or_run(world, mutation):
    message = refused(gql(f"mutation {{ {mutation} }}", user=OWNER))
    assert "not found" in message
