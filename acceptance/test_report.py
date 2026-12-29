"""Unit tests for report.py. They need no Docker."""

from __future__ import annotations

import json

from report import MARKER, render


def write(tmp_path, run_id, **fields):
    result = {
        "run_id": run_id,
        "commit": "af2f66995f78aaaa",
        "scenarios": ["catalog/model-ownership"],
        "pytest_exit": 0,
        "verified": True,
        "cleanup": {"ok": True},
        "error": None,
        "results": [
            {"behaviour": "Alice registers a model and anyone can read it", "outcome": "passed", "duration_s": 0.2},
        ],
    }
    result.update(fields)
    (tmp_path / run_id).mkdir()
    (tmp_path / run_id / "result.json").write_text(json.dumps(result))


def test_a_pass_shows_each_behaviour_and_the_marker(tmp_path):
    write(tmp_path, "r1")
    out = render(tmp_path, "https://example.test/run/1")
    assert out.startswith(MARKER)
    assert "✅ passed" in out
    assert "| ✅ | Alice registers a model and anyone can read it | 0.20 s |" in out
    assert "commit `af2f66995f78`" in out
    assert "[job artifacts](https://example.test/run/1)" in out


def test_a_failed_test_marks_the_run_failed(tmp_path):
    write(tmp_path, "r1", pytest_exit=1, results=[
        {"behaviour": "Bob cannot change Alice's model", "outcome": "failed", "duration_s": 0.1},
    ])
    out = render(tmp_path)
    assert "❌ failed" in out
    assert "| ❌ | Bob cannot change Alice's model |" in out


def test_a_pass_that_is_not_verified_or_not_cleaned_is_a_failure(tmp_path):
    write(tmp_path, "r1", verified=False)
    write(tmp_path, "r2", cleanup={"ok": False})
    assert render(tmp_path).count("❌ failed") == 2


def test_a_run_stopped_before_pytest_shows_its_error(tmp_path):
    write(tmp_path, "r1", pytest_exit=None, results=[], error="RunError: compose up exited 1")
    out = render(tmp_path)
    assert "❌ failed" in out
    assert "RunError: compose up exited 1" in out


def test_no_result_says_so(tmp_path):
    assert "No run wrote a result.json" in render(tmp_path)


def test_a_pipe_in_a_behaviour_does_not_break_the_table(tmp_path):
    write(tmp_path, "r1", results=[{"behaviour": "a | b", "outcome": "passed", "duration_s": 0}])
    assert "a \\| b" in render(tmp_path)
