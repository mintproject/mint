#!/usr/bin/env bash
# Smoke-test a deployed Ensemble Manager. Read-only: it starts no job and writes nothing.
#
# Usage: EM_URL=https://host [EM_TOKEN=<tapis jwt>] [SMOKE_WAIT=300] scripts/smoke.sh
#
# Without EM_TOKEN it checks the server and its OpenAPI validator. With it, it also checks
# that the Ensemble Manager reaches the SVO adapter with the caller's token. Exits non-zero
# on the first check that fails, and prints the status and body it got.
set -uo pipefail

EM_URL="${EM_URL:?set EM_URL to the Ensemble Manager base URL, without /v1}"
EM_URL="${EM_URL%/}"
WAIT="${SMOKE_WAIT:-300}"
BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT

# status METHOD PATH [JSON] [AUTH]: prints the HTTP status; the body goes to $BODY.
status() {
    local args=(-s -o "$BODY" -w "%{http_code}" -X "$1" --max-time 30)
    [ -n "${3:-}" ] && args+=(-H "Content-Type: application/json" --data "$3")
    [ -n "${4:-}" ] && args+=(-H "Authorization: Bearer $4")
    curl "${args[@]}" "$EM_URL$2" || echo "000"
}

failures=0
check() { # check NAME EXPECTED METHOD PATH [JSON] [AUTH]
    local name="$1" expected="$2" got
    got="$(status "$3" "$4" "${5:-}" "${6:-}")"
    if [ "$got" = "$expected" ]; then
        echo "ok    $name ($got)"
    else
        echo "FAIL  $name: expected $expected, got $got"
        head -c 400 "$BODY"
        echo
        failures=$((failures + 1))
    fi
}

# A pod that was just restarted needs a moment.
deadline=$((SECONDS + WAIT))
until [ "$(status GET /v1/ui/)" = "200" ]; do
    if [ "$SECONDS" -ge "$deadline" ]; then
        echo "FAIL  the Ensemble Manager at $EM_URL did not answer within ${WAIT}s"
        exit 1
    fi
    sleep 10
done

check "the API docs load, so the spec built" 200 GET /v1/ui/
check "an unknown route answers 404" 404 GET /v1/no-such-route
check "the OpenAPI validator refuses a bad body before the route runs" 400 \
    POST /v1/regions '{"kind":"not-a-kind","dataset_id":"d"}'

if [ -n "${EM_TOKEN:-}" ]; then
    check "the Ensemble Manager reaches the adapter with the caller's token" 200 \
        GET /v1/adapter/standard-variables "" "$EM_TOKEN"
    check "the caller's run prerequisites come back from the adapter" 200 \
        GET /v1/adapter/run-prerequisites "" "$EM_TOKEN"
else
    echo "skip  the adapter checks: no EM_TOKEN"
fi

[ "$failures" -eq 0 ] || exit 1
