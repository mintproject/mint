"""Problem statements, tasks, threads and what hangs off them follow one access rule.

docs/design/2026-12-07-problem-statement-sharing.md. The rule is defined once, in
modeling_access.py; these tests hold metadata/tables.yaml to it, and run the shared case table
(fixtures/modeling_access_cases.json) through a small evaluator of Hasura's boolean expressions.
"""
import json
import re
from pathlib import Path

import pytest
import yaml

import modeling_access as M

ROOT = Path(__file__).resolve().parents[1]
TABLES = ROOT / "metadata" / "tables.yaml"
CASES = Path(__file__).resolve().parent / "fixtures" / "modeling_access_cases.json"
MIGRATION = ROOT / "migrations" / "1771300000051_modeling_owner_username"

KINDS = {
    "select": ("select_permissions", "filter"),
    "insert": ("insert_permissions", "check"),
    "update_filter": ("update_permissions", "filter"),
    "update_check": ("update_permissions", "check"),
    "delete": ("delete_permissions", "filter"),
}


def _tables():
    return {e["table"]["name"]: e for e in yaml.safe_load(TABLES.read_text())
            if e["table"].get("schema") == "public"}


def _permission(entry, kind, role="user"):
    found = [p["permission"] for p in entry.get(kind) or [] if p["role"] == role]
    return found[0] if found else None


# --- structure --------------------------------------------------------------------------------

@pytest.mark.parametrize("table,kind", [(t, k) for t, kinds in M.EXPECTED.items() for k in kinds])
def test_each_rule_is_the_one_defined_in_modeling_access(table, kind):
    section, key = KINDS[kind]
    perm = _permission(_tables()[table], section)
    assert perm is not None, f"{table} has no user {section}"
    assert perm.get(key) == M.EXPECTED[table][kind]


@pytest.mark.parametrize("table", sorted(t for t, k in M.EXPECTED.items() if "update_filter" in k))
def test_an_update_must_leave_the_row_where_the_caller_may_write(table):
    assert M.EXPECTED[table]["update_check"] is not None
    perm = _permission(_tables()[table], "update_permissions")
    assert perm.get("check") is not None


@pytest.mark.parametrize("table", M.OWNED)
def test_the_owner_comes_from_the_session_and_cannot_be_chosen_or_changed(table):
    entry = _tables()[table]
    insert = _permission(entry, "insert_permissions")
    assert insert["set"] == {"owner_username": M.ME}
    assert "owner_username" not in insert["columns"]
    assert "owner_username" not in (_permission(entry, "update_permissions") or {}).get("columns", [])
    assert "owner_username" in _permission(entry, "select_permissions")["columns"]


@pytest.mark.parametrize("table,columns", sorted(M.GRANT_UPDATE_COLUMNS.items()))
def test_a_grant_can_change_its_level_but_not_its_item_or_user(table, columns):
    assert sorted(_permission(_tables()[table], "update_permissions")["columns"]) == columns


@pytest.mark.parametrize("table,column", sorted(M.HIERARCHY_COLUMNS.items()))
def test_a_row_cannot_be_moved_to_another_thread(table, column):
    perm = _permission(_tables()[table], "update_permissions")
    if perm is not None:
        assert column not in perm["columns"]


@pytest.mark.parametrize("table,column", sorted(M.LINK_COLUMNS.items()))
def test_a_row_cannot_be_pointed_at_another_slice_or_run(table, column):
    perm = _permission(_tables()[table], "update_permissions")
    if perm is not None:
        assert column not in perm["columns"]


@pytest.mark.parametrize("table", M.NO_USER_UPDATE)
def test_a_row_made_only_of_links_is_replaced_never_changed(table):
    assert _permission(_tables()[table], "update_permissions") is None
    assert "update_filter" not in M.EXPECTED[table]


def test_no_user_update_on_the_hierarchy_moves_a_task_or_thread():
    tables = _tables()
    for table, column in (("task", "problem_statement_id"), ("thread", "task_id")):
        assert column not in _permission(tables[table], "update_permissions")["columns"]


@pytest.mark.parametrize("table", M.NO_ANONYMOUS)
def test_nothing_here_is_readable_without_a_login(table):
    assert _permission(_tables()[table], "select_permissions", role="anonymous") is None


def test_catalog_tables_stay_readable_without_a_login():
    tables = _tables()
    for table in ("region", "variable", "model_io"):
        assert _permission(tables[table], "select_permissions", role="anonymous") is not None


@pytest.mark.parametrize("table", ["problem_statement_provenance", "task_provenance", "thread_provenance"])
def test_history_is_written_in_your_own_name(table):
    check = _permission(_tables()[table], "insert_permissions")["check"]
    assert {"userid": {"_eq": M.ME}} in check["_and"]


# --- behaviour: the shared case table ---------------------------------------------------------

# (table, relationship) -> (kind, target table, local column, remote column)
RELATIONSHIPS = {
    ("problem_statement", "permissions"): ("array", "problem_statement_permission", "id", "problem_statement_id"),
    ("task", "problem_statement"): ("object", "problem_statement", "problem_statement_id", "id"),
    ("task", "permissions"): ("array", "task_permission", "id", "task_id"),
    ("thread", "task"): ("object", "task", "task_id", "id"),
    ("thread", "permissions"): ("array", "thread_permission", "id", "thread_id"),
    ("problem_statement_permission", "problem_statement"): ("object", "problem_statement", "problem_statement_id", "id"),
    ("task_permission", "task"): ("object", "task", "task_id", "id"),
    ("thread_permission", "thread"): ("object", "thread", "thread_id", "id"),
}


def _value(value, session):
    if isinstance(value, str) and value.lower().startswith("x-hasura-"):
        return session[value.lower()]
    return value


def evaluate(expr, table, row, store, session):
    """Hasura's boolean expressions over in-memory rows, with SQL NULL semantics.

    Only what the modeling rules use; anything else raises, so a new operator cannot pass
    unnoticed.
    """
    results = []
    for key, sub in expr.items():
        if key == "_and":
            results.append(all(evaluate(e, table, row, store, session) for e in sub))
        elif key == "_or":
            results.append(any(evaluate(e, table, row, store, session) for e in sub))
        elif key == "_not":
            results.append(not evaluate(sub, table, row, store, session))
        elif (table, key) in RELATIONSHIPS:
            kind, target, local, remote = RELATIONSHIPS[(table, key)]
            related = [r for r in store[target] if r.get(remote) == row.get(local)]
            results.append(any(evaluate(sub, target, r, store, session) for r in related))
        else:
            column = row.get(key)
            for op, raw in sub.items():
                value = _value(raw, session)
                if op == "_eq":
                    results.append(column is not None and column == value)
                elif op == "_neq":
                    results.append(column is not None and column != value)
                elif op == "_is_null":
                    results.append((column is None) == value)
                elif op == "_nlike":
                    # SQL LIKE: % is any run of characters, _ is one character.
                    pattern = "".join(
                        ".*" if c == "%" else "." if c == "_" else re.escape(c) for c in value)
                    results.append(column is not None and not re.fullmatch(pattern, column, re.S))
                else:
                    raise AssertionError(f"evaluator does not know {op}")
    return all(results)


def _store(case):
    def grants(level, item_id, key):
        return [{key: item_id, "user_id": g["user_id"], "read": g["read"], "write": g["write"]}
                for g in case[level]["grants"]]
    return {
        "problem_statement": [{"id": "ps", "owner_username": case["problem_statement"]["owner"]}],
        "task": [{"id": "t", "problem_statement_id": "ps", "owner_username": case["task"]["owner"]}],
        "thread": [{"id": "th", "task_id": "t", "owner_username": case["thread"]["owner"]}],
        "problem_statement_permission": grants("problem_statement", "ps", "problem_statement_id"),
        "task_permission": grants("task", "t", "task_id"),
        "thread_permission": grants("thread", "th", "thread_id"),
    }


def _cases():
    return json.loads(CASES.read_text())["cases"]


@pytest.mark.parametrize("case", _cases(), ids=lambda c: c["name"])
def test_the_metadata_gives_each_case_its_expected_access(case):
    tables = _tables()
    store = _store(case)
    session = {"x-hasura-user-id": case["actor"]}
    rows = {"problem_statement": store["problem_statement"][0], "task": store["task"][0],
            "thread": store["thread"][0]}
    got = {}
    for level, row in rows.items():
        entry = tables[level]
        got[level] = {
            "read": evaluate(_permission(entry, "select_permissions")["filter"], level, row, store, session),
            "write": evaluate(_permission(entry, "update_permissions")["filter"], level, row, store, session),
            "delete": evaluate(_permission(entry, "delete_permissions")["filter"], level, row, store, session),
        }
    candidate = {"problem_statement_id": "ps", "user_id": "bob", "read": True, "write": False}
    got["problem_statement"]["share"] = evaluate(
        _permission(tables["problem_statement_permission"], "insert_permissions")["check"],
        "problem_statement_permission", candidate, store, session)
    assert got == case["expect"]


def test_a_grant_with_write_but_not_read_is_refused():
    tables = _tables()
    store = _store({"problem_statement": {"owner": "olive", "grants": []},
                    "task": {"owner": "olive", "grants": []}, "thread": {"owner": "olive", "grants": []}})
    check = _permission(tables["problem_statement_permission"], "insert_permissions")["check"]
    session = {"x-hasura-user-id": "olive"}
    bad = {"problem_statement_id": "ps", "user_id": "bob", "read": False, "write": True}
    empty = {"problem_statement_id": "ps", "user_id": "", "read": True, "write": False}
    assert not evaluate(check, "problem_statement_permission", bad, store, session)
    assert not evaluate(check, "problem_statement_permission", empty, store, session)


def test_no_user_creates_a_row_with_a_standing_id():
    tables = _tables()
    store = _store({"problem_statement": {"owner": "olive", "grants": []},
                    "task": {"owner": "olive", "grants": []}, "thread": {"owner": "olive", "grants": []}})
    session = {"x-hasura-user-id": "olive"}
    ps_check = _permission(tables["problem_statement"], "insert_permissions")["check"]
    task_check = _permission(tables["task"], "insert_permissions")["check"]
    standing_ps, standing_task = "ps-0123456789abcdef", "task-0123456789abcdef"
    assert re.fullmatch(M.STANDING_PROBLEM_STATEMENT, standing_ps)
    assert re.fullmatch(M.STANDING_TASK, standing_task)
    # Ids the UI and the ensemble manager generate.
    for ordinary in ("k3j9x2lqlx4m1z0a", "Ab3dEf6hIj9kLm2nOp5q"):
        assert evaluate(ps_check, "problem_statement", {"id": ordinary}, store, session)
        assert evaluate(task_check, "task", {"id": ordinary, "problem_statement_id": "ps"}, store, session)
    assert not evaluate(ps_check, "problem_statement", {"id": standing_ps}, store, session)
    assert not evaluate(task_check, "task", {"id": standing_task, "problem_statement_id": "ps"},
                        store, session)


@pytest.mark.parametrize("table,item", [("problem_statement_permission", "problem_statement_id"),
                                        ("task_permission", "task_id"),
                                        ("thread_permission", "thread_id")])
def test_everyone_signed_in_may_be_given_view_never_edit(table, item):
    tables = _tables()
    store = _store({"problem_statement": {"owner": "olive", "grants": []},
                    "task": {"owner": "olive", "grants": []}, "thread": {"owner": "olive", "grants": []}})
    ids = {"problem_statement_id": "ps", "task_id": "t", "thread_id": "th"}
    perm_insert = _permission(tables[table], "insert_permissions")["check"]
    perm_update = _permission(tables[table], "update_permissions")["check"]
    session = {"x-hasura-user-id": "olive"}

    def ok(check, user_id, write):
        row = {item: ids[item], "user_id": user_id, "read": True, "write": write}
        return evaluate(check, table, row, store, session)
    for check in (perm_insert, perm_update):
        assert ok(check, "*", False)
        assert ok(check, "bob", True)
        assert not ok(check, "*", True)


def test_only_the_owner_may_write_a_create_row():
    tables = _tables()
    case = {"problem_statement": {"owner": "olive", "grants": [{"user_id": "alice", "read": True, "write": True}]},
            "task": {"owner": "olive", "grants": []}, "thread": {"owner": "olive", "grants": []}}
    store = _store(case)
    check = _permission(tables["problem_statement_provenance"], "insert_permissions")["check"]
    RELATIONSHIPS[("problem_statement_provenance", "problem_statement")] = (
        "object", "problem_statement", "problem_statement_id", "id")
    try:
        def ok(actor, event, userid):
            row = {"problem_statement_id": "ps", "event": event, "userid": userid}
            return evaluate(check, "problem_statement_provenance", row, store, {"x-hasura-user-id": actor})
        assert ok("olive", "CREATE", "olive")
        assert ok("alice", "UPDATE", "alice")
        assert not ok("alice", "CREATE", "alice")
        assert not ok("alice", "UPDATE", "olive")
        assert not ok("mallory", "UPDATE", "mallory")
    finally:
        del RELATIONSHIPS[("problem_statement_provenance", "problem_statement")]


# --- migration --------------------------------------------------------------------------------

def test_the_backfill_trusts_only_a_single_named_create_row():
    up = (MIGRATION / "up.sql").read_text()
    assert up.count("HAVING count(*) = 1") == 3
    assert up.count("c.userid <> 'system'") == 3
    assert up.count("c.userid NOT LIKE '%@%'") == 3
    assert "timestamp" not in up.split("CREATE TABLE modeling_star_write_downgraded")[0].lower().replace(
        "timestamps are written", "")
    assert M.STANDING_PROBLEM_STATEMENT.strip("^$") in up
    # The standing statements' per-region tasks get no owner either; their threads do.
    task_backfill = up.split("UPDATE task t")[1].split("UPDATE thread th")[0]
    assert "t.problem_statement_id !~ '^ps-[0-9a-f]{16}$'" in task_backfill


def test_the_downgrade_spares_the_standing_statements_and_can_be_undone():
    up = (MIGRATION / "up.sql").read_text()
    down = (MIGRATION / "down.sql").read_text()
    assert "problem_statement_id !~ '^ps-[0-9a-f]{16}$'" in up
    assert "modeling_star_write_downgraded" in down
    assert down.index("UPDATE problem_statement_permission") < down.index("DROP TABLE")
