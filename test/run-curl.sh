#!/usr/bin/env bash
# §12.1 scripted lifecycle. Run against a local instance.
# Model up:   BASE=http://127.0.0.1:8787 EXPECT_MODEL=up   ./test/run-curl.sh
# Model down: BASE=http://127.0.0.1:8787 EXPECT_MODEL=down ./test/run-curl.sh
set -euo pipefail

BASE="${BASE:-http://127.0.0.1:8787}"
SUF="${SUF:-$RANDOM}"
A="alice$SUF"
B="bob$SUF"
J=(-H 'content-type: application/json')
JAR_A="$(mktemp)"
JAR_B="$(mktemp)"
BODY="$(mktemp)"
HEADERS="$(mktemp)"
trap 'rm -f "$JAR_A" "$JAR_B" "$BODY" "$HEADERS"' EXIT

pass=0
fail=0

ok() { pass=$((pass + 1)); printf 'PASS  %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL  %s\n' "$1"; exit 1; }

request() {
  local method="$1"
  local path="$2"
  local jar="$3"
  shift 3
  local args=(-s -o "$BODY" -D "$HEADERS" -w '%{http_code}' -X "$method")
  if [ -n "$jar" ]; then args+=(-b "$jar" -c "$jar"); fi
  curl "${args[@]}" "$@" "$BASE$path"
}

expect_status() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [ "$actual" = "$expected" ]; then ok "$label"; else bad "$label (expected $expected, got $actual)"; fi
}

expect_json() {
  local filter="$1"
  local label="$2"
  if jq -e "$filter" "$BODY" >/dev/null 2>&1; then ok "$label"; else bad "$label (body: $(cat "$BODY"))"; fi
}

# health
status=$(request GET /api/health "" "${J[@]}")
expect_status 200 "$status" "health responds"
if [ -n "${EXPECT_MODEL:-}" ]; then
  expect_json ".model == \"$EXPECT_MODEL\"" "health model is $EXPECT_MODEL"
fi

# signup alice
status=$(request POST /api/signup "$JAR_A" "${J[@]}" \
  -d "{\"username\":\"$A\",\"passphrase\":\"test-pass-123\",\"ageAttested\":true}")
expect_status 201 "$status" "signup alice"
expect_json '.ok == true and (.recoveryCode | test("^[0-9a-f]{4}(-[0-9a-f]{4}){3}$"))' "recovery code shown once"
grep -qi '^set-cookie: theta_session=' "$HEADERS" || bad "signup set the session cookie"

status=$(request GET /api/me "$JAR_A")
expect_status 200 "$status" "me alice"
expect_json '.memoryOn == true and .historyOn == true' "defaults are memory and history on"

# unauthenticated chat
status=$(request POST /api/chat "" "${J[@]}" -d '{"turns":[{"role":"user","text":"hi"}]}')
expect_status 401 "$status" "chat rejects no cookie"

# chat
status=$(request POST /api/chat "$JAR_A" "${J[@]}" -d '{"turns":[{"role":"user","text":"School was hard"}]}')
expect_status 200 "$status" "chat responds"
if [ "${EXPECT_MODEL:-}" = "down" ]; then
  expect_json '.mode == "fallback"' "model down returns fallback"
else
  expect_json '.mode == "model" or .mode == "fallback"' "chat returns model or fallback"
fi

status=$(request GET "/api/history?limit=10" "$JAR_A")
expect_status 200 "$status" "history lists the turn"
expect_json '(.messages | length) >= 2' "history stored the turn and reply"

status=$(request GET /api/soul "$JAR_A")
expect_status 200 "$status" "soul readable"
expect_json '.soul == null' "soul is null before the first refresh"

status=$(request PUT /api/soul "$JAR_A" "${J[@]}" -d '{"markdown":"# About\ntest"}')
expect_status 200 "$status" "soul writable"
expect_json '.ok == true and (.updatedAt | type == "string")' "soul save returns updatedAt"

status=$(request POST /api/settings "$JAR_A" "${J[@]}" -d '{"memoryOn":false}')
expect_status 200 "$status" "settings update"
expect_json '.memoryOn == false' "memory toggle applied"

status=$(request GET /api/export "$JAR_A")
expect_status 200 "$status" "export responds"
grep -qi '^content-disposition: attachment; filename="theta-export-' "$HEADERS" || bad "export has Content-Disposition"
grep -q '^# Export — ' "$BODY" || bad "export has the fixed header"

status=$(request DELETE /api/history "$JAR_A" "${J[@]}" -d '{}')
expect_status 200 "$status" "history wipe responds"
expect_json '.ok == true and .deleted >= 2' "history wipe deleted the rows"

status=$(request GET /api/history "$JAR_A")
expect_status 200 "$status" "history after wipe"
expect_json '(.messages | length) == 0' "history is empty after wipe"

# second user: isolation
status=$(request POST /api/signup "$JAR_B" "${J[@]}" \
  -d "{\"username\":\"$B\",\"passphrase\":\"test-pass-456\",\"ageAttested\":true}")
expect_status 201 "$status" "signup bob"

status=$(request GET /api/soul "$JAR_B")
expect_status 200 "$status" "bob soul readable"
expect_json '.soul == null' "alice's memory file is invisible to bob"

status=$(request GET /api/history "$JAR_B")
expect_status 200 "$status" "bob history readable"
expect_json '(.messages | length) == 0' "bob history is empty"

status=$(request DELETE /api/account "$JAR_B" "${J[@]}" -d '{"passphrase":"wrong"}')
expect_status 401 "$status" "wrong passphrase is rejected"

status=$(request DELETE /api/account "$JAR_B" "${J[@]}" -d '{"passphrase":"test-pass-456"}')
expect_status 200 "$status" "account delete succeeds"

status=$(request GET /api/me "$JAR_B")
expect_status 401 "$status" "session gone with the account"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
