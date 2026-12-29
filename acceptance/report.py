#!/usr/bin/env python3
"""Render the result.json of acceptance runs as Markdown, for a PR comment or a job summary.

    python acceptance/report.py .acceptance/runs [--run-url URL] > comment.md

It reads every `<run-id>/result.json` under the directory. It needs only the standard library.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

MARKER = "<!-- mint-acceptance -->"
ICONS = {"passed": "✅", "failed": "❌", "error": "❌", "skipped": "⏭️"}


def render_run(result: dict) -> str:
    passed = result.get("pytest_exit") == 0 and result.get("verified") and (result.get("cleanup") or {}).get("ok")
    head = "✅ passed" if passed else "❌ failed"
    lines = [
        f"**{head}** · run `{result.get('run_id')}` · commit `{(result.get('commit') or '')[:12]}` · "
        f"{', '.join(result.get('scenarios') or [])}",
        "",
    ]
    results = result.get("results") or []
    if results:
        lines += ["| | Behaviour | Time |", "|---|---|---|"]
        for r in results:
            behaviour = str(r.get("behaviour", "")).replace("|", "\\|")
            lines.append(f"| {ICONS.get(r.get('outcome'), '❔')} | {behaviour} | {r.get('duration_s', 0):.2f} s |")
        lines.append("")
    cleanup = result.get("cleanup") or {}
    lines.append(
        f"pytest exit: `{result.get('pytest_exit')}` · verified: `{result.get('verified')}` · "
        f"cleanup: `{'ok' if cleanup.get('ok') else 'FAILED'}`"
    )
    if result.get("error"):
        lines += ["", "```", str(result["error"]).strip()[:1500], "```"]
    return "\n".join(lines)


def render(runs_dir: Path, run_url: str | None = None) -> str:
    results = [json.loads(p.read_text()) for p in sorted(runs_dir.glob("*/result.json"))]
    parts = [MARKER, "### Acceptance scenarios", ""]
    if not results:
        parts.append("❌ No run wrote a result.json. Read the job log.")
    parts += [render_run(r) + "\n" for r in results]
    if run_url:
        parts.append(f"Evidence (`result.json`, `junit.xml`, `stack.log`): [job artifacts]({run_url})")
    return "\n".join(parts).rstrip() + "\n"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("runs_dir", type=Path)
    parser.add_argument("--run-url")
    args = parser.parse_args(argv)
    print(render(args.runs_dir, args.run_url), end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
