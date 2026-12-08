"""The access rule for problem statements, tasks, threads and what hangs off them.

One definition, used by the metadata tests: every table listed in ``EXPECTED`` must carry
exactly these expressions in `metadata/tables.yaml`, which stays hand-written. The same
behaviour is pinned by `fixtures/modeling_access_cases.json`, which the ensemble manager's and
the UI's own copies of the rule also run.

The rule (docs/design/2026-12-07-problem-statement-sharing.md, section 2):

- A problem statement is readable by its owner and by holders of a read grant (their own or
  ``'*'``), writable by its owner and by holders of a write grant.
- A task or thread inherits from its parent. A legacy grant on the task or thread itself still
  counts; nothing new creates one.
- The creator of a task or thread gets nothing from that alone. They may delete it while they
  can still write it; the problem statement's owner may always delete it.
- Only the problem statement's owner manages grants, at every level. Every signed-in user
  (``'*'``) may be given View, never Edit.
- The standing statements and their per-region tasks are the service's (scenarioService):
  no user creates a row with their ids.
"""

ME = "X-Hasura-User-Id"
STANDING_PROBLEM_STATEMENT = r"^ps-[0-9a-f]{16}$"
STANDING_TASK = r"^task-[0-9a-f]{16}$"


def not_standing(prefix):
    """The id is not one the service keeps for a standing statement or task. A user who took
    it first would own the row every user's runs go under. Ordinary ids carry no hyphen
    (ui-react generateModelingId, the ensemble manager's getAutoID)."""
    return {"id": {"_nlike": f"{prefix}-%"}}


def owner():
    # `_is_null: false`: Hasura lets a check pass when a comparison is NULL.
    return {"owner_username": {"_eq": ME, "_is_null": False}}


def grant(flag):
    """A permission row for the caller or for every signed-in user, with ``flag`` set.

    An `_or` of two `_eq`: a session variable inside `_in` is compared as a literal
    (test_session_variable_filters.py).
    """
    return {"permissions": {"_and": [
        {"_or": [{"user_id": {"_eq": ME}}, {"user_id": {"_eq": "*"}}]},
        {flag: {"_eq": True}},
    ]}}


def ps(flag):
    return {"_or": [owner(), grant(flag)]}


def task(flag):
    return {"_or": [{"problem_statement": ps(flag)}, grant(flag)]}


def thread(flag):
    return {"_or": [{"task": task(flag)}, grant(flag)]}


def task_delete():
    return {"_or": [{"problem_statement": owner()}, {"_and": [owner(), task("write")]}]}


def thread_delete():
    return {"_or": [{"task": {"problem_statement": owner()}}, {"_and": [owner(), thread("write")]}]}


def dataslice_read():
    return {"_or": [
        {"thread_data": {"thread": thread("read")}},
        {"thread_model_ios": {"thread_model": {"thread": thread("read")}}},
    ]}


def execution_read():
    return {"thread_model_executions": {"thread_model": {"thread": thread("read")}}}


WRITE_IMPLIES_READ = {"_or": [{"write": {"_eq": False}}, {"read": {"_eq": True}}]}
# Everyone signed in may be given View, never Edit. The standing statements' '*' write grant is
# written by the service, which the check does not bind.
EVERYONE_VIEW_ONLY = {"_or": [{"user_id": {"_neq": "*"}}, {"write": {"_eq": False}}]}


def grant_table(owner_path, read_path):
    """Permissions of a grant table. ``owner_path(expr)`` wraps ``expr`` so it applies to the
    problem statement that owns the grant's item; ``read_path`` is the item's own read rule."""
    manage = owner_path(owner())
    insert = {"_and": [manage, {"user_id": {"_neq": ""}}, WRITE_IMPLIES_READ, EVERYONE_VIEW_ONLY]}
    return {
        "select": {"_or": [
            manage,
            {"_and": [{"_or": [{"user_id": {"_eq": ME}}, {"user_id": {"_eq": "*"}}]}, read_path]},
        ]},
        "insert": insert,
        "update_filter": manage,
        "update_check": insert,
        "delete": manage,
    }


def provenance_table(parent, parent_write, parent_read, parent_creator, ps_owner_path):
    return {
        "select": {parent: parent_read},
        "insert": {"_and": [
            {"userid": {"_eq": ME}},
            {parent: parent_write},
            {"_or": [{"event": {"_neq": "CREATE"}}, {parent: parent_creator}]},
        ]},
        "delete": ps_owner_path,
    }


def child(path, updatable=True):
    """A table whose rows belong to one thread, reached through ``path`` (a list of
    relationship names ending at the thread). A row of a table that is not ``updatable`` is
    replaced, never changed: all its columns are links (LINK_COLUMNS, HIERARCHY_COLUMNS)."""
    def under(expr):
        for name in reversed(path):
            expr = {name: expr}
        return expr
    rule = {
        "select": under(thread("read")),
        "insert": under(thread("write")),
        "delete": under(thread("write")),
    }
    if updatable:
        rule["update_filter"] = under(thread("write"))
        rule["update_check"] = under(thread("write"))
    return rule


# table -> {kind: expression}. Kinds: select, insert (check), update_filter, update_check,
# delete. A kind that is absent is not owned by this rule.
EXPECTED = {
    "problem_statement": {
        "select": ps("read"),
        "insert": not_standing("ps"),
        "update_filter": ps("write"),
        "update_check": ps("write"),
        "delete": owner(),
    },
    "task": {
        "select": task("read"),
        "insert": {"_and": [{"problem_statement": ps("write")}, not_standing("task")]},
        "update_filter": task("write"),
        "update_check": task("write"),
        "delete": task_delete(),
    },
    "thread": {
        "select": thread("read"),
        "insert": {"task": task("write")},
        "update_filter": thread("write"),
        "update_check": thread("write"),
        "delete": thread_delete(),
    },
    "problem_statement_permission": grant_table(
        lambda e: {"problem_statement": e}, {"problem_statement": ps("read")}),
    "task_permission": grant_table(
        lambda e: {"task": {"problem_statement": e}}, {"task": task("read")}),
    "thread_permission": grant_table(
        lambda e: {"thread": {"task": {"problem_statement": e}}}, {"thread": thread("read")}),
    "problem_statement_provenance": provenance_table(
        "problem_statement", ps("write"), ps("read"), owner(), {"problem_statement": owner()}),
    "task_provenance": provenance_table(
        "task", task("write"), task("read"), owner(), {"task": {"problem_statement": owner()}}),
    "thread_provenance": provenance_table(
        "thread", thread("write"), thread("read"), owner(),
        {"thread": {"task": {"problem_statement": owner()}}}),
    "thread_data": child(["thread"], updatable=False),
    "thread_model": child(["thread"]),
    "thread_model_io": child(["thread_model", "thread"]),
    "thread_model_parameter": child(["thread_model", "thread"]),
    "thread_model_execution": child(["thread_model", "thread"], updatable=False),
    "thread_model_execution_summary": child(["thread_model", "thread"]),
    "thread_adapter_plan": child(["thread_model", "thread"]),
    # Reads only: the writes on these tables are a separate change.
    "dataslice": {
        "select": dataslice_read(),
        "update_filter": {"thread_data": {"thread": thread("write")}},
        "update_check": {"thread_data": {"thread": thread("write")}},
        "delete": {"thread_data": {"thread": thread("write")}},
    },
    "dataslice_resource": {
        "select": {"dataslice": dataslice_read()},
        "update_filter": {"dataslice": {"thread_data": {"thread": thread("write")}}},
        "update_check": {"dataslice": {"thread_data": {"thread": thread("write")}}},
        "delete": {"dataslice": {"thread_data": {"thread": thread("write")}}},
    },
    "execution": {"select": execution_read()},
    "execution_data_binding": {"select": {"execution": execution_read()}},
    "execution_parameter_binding": {"select": {"execution": execution_read()}},
    "execution_result": {"select": {"execution": execution_read()}},
}

# Tables role `anonymous` must not read at all.
NO_ANONYMOUS = sorted(EXPECTED)

# The owner column, preset from the session on insert.
OWNED = ("problem_statement", "task", "thread")

# Columns that tie a row to its place in the hierarchy. Role `user` never updates them, so a row
# cannot be moved; the update check also requires the new row to sit where the caller may write.
HIERARCHY_COLUMNS = {
    "thread_data": "thread_id",
    "thread_model": "thread_id",
    "thread_model_io": "thread_model_id",
    "thread_model_parameter": "thread_model_id",
    "thread_model_execution": "thread_model_id",
    "thread_model_execution_summary": "thread_model_id",
    "thread_adapter_plan": "thread_model_id",
    "dataslice_resource": "dataslice_id",
}

# Columns that point a row at a data slice or an execution. Role `user` never updates them:
# re-pointing a row at someone else's slice or run would let the thread's readers read it, and
# re-pointing a run's bindings or results would forge its record. (Linking at insert is a
# follow-up: docs/design/2026-12-07-problem-statement-sharing.md, Risks.)
LINK_COLUMNS = {
    "thread_data": "dataslice_id",
    "thread_model_io": "dataslice_id",
    "thread_model_execution": "execution_id",
    "execution": "id",
    "execution_data_binding": "execution_id",
    "execution_parameter_binding": "execution_id",
    "execution_result": "execution_id",
}

# Tables role `user` does not update at all: every column is a link.
NO_USER_UPDATE = ("thread_data", "thread_model_execution")

# Columns a grant may change: never the item or the user it names.
GRANT_UPDATE_COLUMNS = {
    "problem_statement_permission": ["read", "write"],
    "task_permission": ["read", "write"],
    "thread_permission": ["execute", "read", "write"],
}
