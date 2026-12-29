#!/usr/bin/env bash
# Replay past Ensemble Manager bugs against the generic gates.
#
# Each case undoes one past fix, together with the test written for that one bug, in a
# scratch worktree. Then it runs `tsc --noEmit` and `npm test`. A gate that fails has caught
# the bug. The question is: would the generic gates, without the test written after the
# fact, have stopped this bug before it shipped?
#
# Outcomes: CAUGHT (a gate failed), HARMLESS (the gates pass, and the case's probe tests ran
# and show the bug no longer has its effect), MISSED, and INCONCLUSIVE (the undo does not
# apply, or a test timed out: a timeout under load is not a gate that saw the bug).
#
# Usage: scripts/replay-fixes.sh [ref]     (default ref: HEAD)
#        REPLAY_DETAIL=4 scripts/replay-fixes.sh   (also show the first failures of each catch)
# Run it from mint-ensemble-manager/. It needs node_modules in place (npm ci).
set -uo pipefail

REF="${1:-HEAD}"
EM_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(git -C "$EM_DIR" rev-parse --show-toplevel)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/em-replay.XXXXXX")"
EM=mint-ensemble-manager
SVC=$EM/src/api/api-v1/services
PATHS=$EM/src/api/api-v1/paths

# name | commits to undo, newest first | paths to undo (only these; gates stay as they are)
#      | optional: the names of the tests written for that one bug, which the run skips
#        (for a fix whose test file later changes too much to undo)
#      | optional: a probe, the names of tests that must run and pass for HARMLESS
CASES=(
    "570 submit by plan id drops accept_flow_settings|e51971ba|$SVC/unifiedExecutionService.ts|forwards the acceptance of a flow's author settings"
    "adapter routes missing from the allowlist|3a6105f7 2025cbb4|$SVC/adapterAllowlist.ts $SVC/adapterFrontService.test.ts"
    # ec69eacd also added responseStatuses.test.ts, and this case keeps it: it is a guard over
    # every route file, not a test of this one route. Without it, nothing catches this case.
    "graph submit sends a 202 its spec does not declare|ec69eacd|$PATHS/threads/graph.ts"
    # Every operation now has a default error response, so the undo leaves correct routes.
    "graph routes send 403/404/422/502 undeclared|6b75a6c8|$PATHS/threads/graph.ts||the graph plan route answers"
    "a jsdoc block that is not YAML drops POST /regions|05576b3c|$PATHS/regions.ts"
)

# A fix whose lines later changed too much to undo is put back by hand instead:
# name | files | perl code run on each line of them, putting the bug and its test-free fakes back
#      | tests written for the bug, skipped
INJECTIONS=(
    "555 bare token where a Bearer header is expected|$SVC/threadModelUpdate.ts $SVC/threadModelUpdate.test.ts|s/deps\.graphs\.read\(threadId, prepared\.authorization\)/deps.graphs.read(threadId, prepared.token)/g; \$_ = '' if /startsWith\(\"Bearer \"\)\) throw new Error/|"
)

cleanup() {
    git -C "$ROOT" worktree remove --force "$SCRATCH/wt" >/dev/null 2>&1
    rm -rf "$SCRATCH"
}
trap cleanup EXIT

run_gates() {
    local skip="${1:-}"
    local names=()
    [ -n "$skip" ] && names=(--testNamePattern "^(?!.*(${skip})).*$")
    (cd "$SCRATCH/wt/$EM" && npx tsc --noEmit >"$SCRATCH/gate.log" 2>&1 &&
        ENSEMBLE_MANAGER_CONFIG_FILE=src/config/config.json npx jest --silent ${names[@]+"${names[@]}"} >>"$SCRATCH/gate.log" 2>&1)
}

git -C "$ROOT" worktree add --detach "$SCRATCH/wt" "$REF" >/dev/null 2>&1 || {
    echo "cannot check out $REF" >&2
    exit 2
}
ln -s "$EM_DIR/node_modules" "$SCRATCH/wt/$EM/node_modules"

if ! run_gates; then
    echo "INCONCLUSIVE: the gates fail on $REF with no bug put back" >&2
    tail -30 "$SCRATCH/gate.log" >&2
    exit 2
fi

# verdict <name> <exit status of the gates> [probe]
verdict() {
    local name="$1" status="$2" probe="${3:-}"
    if [ "$status" != 0 ]; then
        if grep -q "Exceeded timeout" "$SCRATCH/gate.log"; then
            echo "INCONCLUSIVE  $name (a test timed out)"
            return
        fi
        caught=$((caught + 1))
        echo "CAUGHT        $name"
        if [ "${REPLAY_DETAIL:-0}" -gt 0 ]; then
            grep -E "error TS|●" "$SCRATCH/gate.log" | sed 's/^/                /' | sort -u | head -"$REPLAY_DETAIL"
        fi
    elif [ -n "$probe" ] && (cd "$SCRATCH/wt/$EM" &&
        ENSEMBLE_MANAGER_CONFIG_FILE=src/config/config.json npx jest \
            --testNamePattern "$probe" >"$SCRATCH/probe.log" 2>&1) &&
        grep -qE "^Tests: .* [1-9][0-9]* passed" "$SCRATCH/probe.log"; then
        harmless=$((harmless + 1))
        echo "HARMLESS      $name"
    else
        echo "MISSED        $name"
    fi
}

caught=0
harmless=0
total=0
for entry in "${CASES[@]}"; do
    IFS='|' read -r name commits paths skip probe <<<"$entry"
    total=$((total + 1))
    git -C "$SCRATCH/wt" reset -q --hard && git -C "$SCRATCH/wt" clean -qfd -e node_modules
    applied=1
    for c in $commits; do
        # shellcheck disable=SC2086
        git -C "$ROOT" diff "$c" "$c^" -- $paths | git -C "$SCRATCH/wt" apply -3 >/dev/null 2>&1 || applied=0
    done
    if [ "$applied" = 0 ] || git -C "$SCRATCH/wt" diff --quiet HEAD; then
        echo "INCONCLUSIVE  $name (the undo does not apply on $REF)"
        continue
    fi
    run_gates "$skip"
    verdict "$name" $? "${probe:-}"
done

for entry in "${INJECTIONS[@]}"; do
    IFS='|' read -r name files expr skip probe <<<"$entry"
    total=$((total + 1))
    git -C "$SCRATCH/wt" reset -q --hard && git -C "$SCRATCH/wt" clean -qfd -e node_modules
    for file in $files; do perl -pi -e "$expr" "$SCRATCH/wt/$file"; done
    if git -C "$SCRATCH/wt" diff --quiet HEAD; then
        echo "INCONCLUSIVE  $name (the bug does not fit $REF)"
        continue
    fi
    run_gates "$skip"
    verdict "$name" $? "${probe:-}"
done

echo "$caught of $total past bugs caught and $harmless made harmless by the generic gates at $(git -C "$ROOT" rev-parse --short "$REF")"
