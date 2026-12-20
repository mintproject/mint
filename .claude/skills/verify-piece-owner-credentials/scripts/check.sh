#!/usr/bin/env bash
# Model-check PieceOwnerCredential.tla with TLC, one run per (variant, invariant),
# and compare each verdict with the expected one in the table below.
#
# Bounds: two runs and three versions. Override with RUNS='{r1, r2, r3}' MAX_VERSION=4.
#
# Exit 0: every verdict is as expected. Exit 1: a verdict changed (read the trace
# printed for it). Exit 2: the tools could not run.
#
# Java: a `java` (11 or later) on PATH, or $JAVA; else Docker with eclipse-temurin:21-jre.
# TLC: tla2tools.jar v1.7.4, downloaded once and checked by sha256.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL="$HERE/model"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/mint-tla"
JAR="$CACHE/tla2tools-1.7.4.jar"
JAR_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
JAR_SHA="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
IMAGE="eclipse-temurin:21-jre"

# variant invariant expected. The "fail" rows are broken variants: they prove that the
# check still catches the bug (see SKILL.md, "Closed findings").
EXPECTED="
code ReplaceKeepsBoundVersion pass
code DeleteWaitsForRuns pass
code RevokeCutsOff pass
before_fix ReplaceKeepsBoundVersion fail
before_fix DeleteWaitsForRuns fail
revoke_skips_row RevokeCutsOff fail
"

mkdir -p "$CACHE"
if [[ ! -f "$JAR" ]]; then
  curl -fsSL "$JAR_URL" -o "$JAR.part" || { echo "cannot download $JAR_URL" >&2; exit 2; }
  mv "$JAR.part" "$JAR"
fi
sum="$(shasum -a 256 "$JAR" | cut -d' ' -f1)"
if [[ "$sum" != "$JAR_SHA" ]]; then
  echo "tla2tools.jar checksum mismatch: $sum" >&2; rm -f "$JAR"; exit 2
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/piece-owner-tlc.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
cp "$MODEL/PieceOwnerCredential.tla" "$WORK/"
cp "$JAR" "$WORK/tla2tools.jar"

JAVA_BIN="${JAVA:-}"
if [[ -z "$JAVA_BIN" ]] && java -version >/dev/null 2>&1; then JAVA_BIN=java; fi
tlc() { # cfg file name, run inside $WORK
  if [[ -n "$JAVA_BIN" ]]; then
    (cd "$WORK" && "$JAVA_BIN" -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC \
      -workers auto -deadlock -cleanup -config "$1" PieceOwnerCredential.tla)
  else
    docker run --rm -v "$WORK:/m" -w /m "$IMAGE" java -XX:+UseParallelGC -cp tla2tools.jar \
      tlc2.TLC -workers auto -deadlock -cleanup -config "$1" PieceOwnerCredential.tla
  fi
}
if [[ -z "$JAVA_BIN" ]] && ! docker info >/dev/null 2>&1; then
  echo "no java on PATH and no Docker daemon: start Docker or set JAVA" >&2; exit 2
fi

RUNS_SET="${RUNS:-}"; [[ -n "$RUNS_SET" ]] || RUNS_SET='{r1, r2}'
MAX_SET="${MAX_VERSION:-3}"
status=0
while read -r variant inv want; do
  [[ -z "$variant" ]] && continue
  cfg="$variant-$inv.cfg"
  cat > "$WORK/$cfg" <<EOF
CONSTANTS
  Runs = $RUNS_SET
  MaxVersion = $MAX_SET
  Variant = "$variant"
SPECIFICATION Spec
INVARIANT TypeOK
INVARIANT $inv
EOF
  out="$WORK/$variant-$inv.out"
  set +e; tlc "$cfg" > "$out" 2>&1; set -e
  if grep -q "Invariant $inv is violated" "$out"; then got=fail
  elif grep -q "Model checking completed. No error has been found" "$out"; then got=pass
  else echo "ERROR  $variant $inv: TLC did not finish" >&2; cat "$out" >&2; exit 2
  fi
  states="$(grep -Eo '[0-9,]+ distinct states found' "$out" | tail -1 || true)"
  if [[ "$got" == "$want" ]]; then
    printf 'ok     %-17s %-25s %s  (%s)\n' "$variant" "$inv" "$got" "$states"
  else
    printf 'CHANGED %-16s %-25s got %s, expected %s\n' "$variant" "$inv" "$got" "$want"
    sed -n '/is violated/,$p' "$out" | head -200
    status=1
  fi
  if [[ "${SHOW_TRACES:-}" == 1 && "$got" == fail ]]; then
    sed -n '/is violated/,/^Finished\|distinct states found/p' "$out"
  fi
done <<< "$EXPECTED"
exit $status
