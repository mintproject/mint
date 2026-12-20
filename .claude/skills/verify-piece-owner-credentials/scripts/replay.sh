#!/usr/bin/env bash
# Run the replay tests (the TLC bug paths, step by step, on the real adapter code) and
# compare each outcome with the expected one. Exit 0: as expected. Exit 1: changed.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ADAPTER="$(cd "$HERE/../../../svo-adapter-service" && pwd)"

# test expected. "failed" rows are open findings; see SKILL.md.
EXPECTED="
test_replace_keeps_bound_version failed
test_delete_waits_for_runs failed
test_revoke_cuts_off[live_version] passed
test_revoke_cuts_off[retained_version] passed
"

out="$(cd "$ADAPTER" && uv run --python 3.12 --with-requirements requirements.txt --with pytest \
  --with pyyaml python -m pytest -rA -q -p no:cacheprovider "$HERE/replay" 2>&1 || true)"
has() { grep "^$1 " <<< "$out" | grep -qF "::$2"; }  # outcome, test id
status=0
while read -r name want; do
  [[ -z "$name" ]] && continue
  if has PASSED "$name"; then got=passed
  elif has FAILED "$name"; then got=failed
  else echo "ERROR  $name did not run"; echo "$out" | tail -40; exit 2
  fi
  if [[ "$got" == "$want" ]]; then printf 'ok      %-40s %s\n' "$name" "$got"
  else printf 'CHANGED %-40s got %s, expected %s\n' "$name" "$got" "$want"; status=1
  fi
done <<< "$EXPECTED"
[[ $status == 0 ]] || echo "$out" | grep -E "^E |^FAILED" | head -40
exit $status
