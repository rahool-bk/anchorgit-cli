#!/usr/bin/env bash
# AnchorGit CLI <-> backend end-to-end check.
# Run from the CLI repo root after `npm run build`:
#   ANCHORGIT_E2E_KEY=<test-account-api-key> ANCHORGIT_API_URL=http://127.0.0.1:3000 ./scripts/e2e.sh
# Uses temp ANCHOR_HOME dirs and a temp git repo. Never touches your real ~/.anchor.
set -u

API_URL="${ANCHORGIT_API_URL:-http://127.0.0.1:3000}"
API_KEY="${ANCHORGIT_E2E_KEY:-}"
CLI_DIR="$(pwd)"

if [ -z "$API_KEY" ]; then echo "Set ANCHORGIT_E2E_KEY to a test account API key"; exit 2; fi
if [ ! -f "$CLI_DIR/bin/anchor.js" ]; then echo "Run from the CLI repo root"; exit 2; fi
for c in node git curl grep sed; do
  command -v "$c" >/dev/null || { echo "Missing tool: $c"; exit 2; }
done

export ANCHOR_NO_BACKGROUND_SYNC=1   # keep the run deterministic: only explicit `anchor sync`
export ANCHORGIT_API_URL="$API_URL"

PASS=0
FAIL=0
ok()  { echo "  PASS  $1"; PASS=$((PASS + 1)); }
bad() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
HOME_A="$TMP/home_a"; HOME_B="$TMP/home_b"; HOME_C="$TMP/home_c"; HOME_S="$TMP/home_s"
WORK="$TMP/work"
mkdir -p "$WORK"

git -C "$WORK" init -q
git -C "$WORK" config user.email e2e@example.com
git -C "$WORK" config user.name e2e
echo base > "$WORK/a.txt"
git -C "$WORK" add -A
git -C "$WORK" commit -qm base

# run <anchor-home> <anchor args...>   (executes inside the temp git repo)
run() {
  local h="$1"; shift
  ( cd "$WORK" && ANCHOR_HOME="$h" node "$CLI_DIR/bin/anchor.js" "$@" )
}
change() { echo "change $RANDOM $(date +%s%N)" >> "$WORK/a.txt"; }

# check <name> <expected-exit> <command...>
check() {
  local name="$1" want="$2"; shift 2
  local out; out="$("$@" 2>&1)"; local got=$?
  if [ "$got" -eq "$want" ]; then ok "$name"; else
    bad "$name (exit $got, wanted $want)"; echo "$out" | head -8 | sed 's/^/          /'
  fi
}

# has <name> <egrep-pattern> <command...>
has() {
  local name="$1" pat="$2"; shift 2
  local out; out="$("$@" 2>&1)"
  if echo "$out" | grep -Eq "$pat"; then ok "$name"; else
    bad "$name (output lacked /$pat/)"; echo "$out" | head -8 | sed 's/^/          /'
  fi
}

# http_code <expected-regex> <name> <curl args...>
http_is() {
  local want="$1" name="$2"; shift 2
  local code; code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@")"
  if echo "$code" | grep -Eq "^($want)$"; then ok "$name (HTTP $code)"; else bad "$name (HTTP $code, wanted $want)"; fi
}

echo "== 0. Backend contract (curl) =="
http_is "401" "chain_head without key is rejected" "$API_URL/api/v1/chain_head?workstation_guid=x"
http_is "401" "API key in query string is rejected" "$API_URL/api/v1/chain_head?workstation_guid=x&api_key=$API_KEY"
http_is "401" "wrong bearer key is rejected" -H "Authorization: Bearer ag_live_wrong" "$API_URL/api/v1/chain_head?workstation_guid=x"
http_is "426" "HMAC-era payload is told to upgrade" -X POST -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" -d '{"decision":{"hmac_signature":"x"}}' "$API_URL/api/v1/decide"
http_is "(200|201|400|403|409|422)" "chain_stubs endpoint exists" -X POST -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" -d '{}' "$API_URL/api/v1/chain_stubs"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' -d '{}' "$API_URL/api/v1/chain_stubs")"
if [ "$code" = "404" ]; then bad "chain_stubs endpoint is missing on the backend (404 means route absent)"; fi

echo "== 1. Pair, decide, sync =="
mkdir -p "$HOME_A"
check "pair with API key" 0 run "$HOME_A" pair "$API_KEY" --no-history
change; check "decide one" 0 run "$HOME_A" decide "e2e decision one"
check "sync exits 0" 0 run "$HOME_A" sync
has "nothing pending after sync" "Pending: 0" run "$HOME_A" sync --status
has "not blocked" "Blocked: none" run "$HOME_A" sync --status
has "second sync is a no-op (duplicate safe)" "Nothing to sync" run "$HOME_A" sync

echo "== 2. Commit link =="
git -C "$WORK" add -A; git -C "$WORK" commit -qm "e2e change"
run "$HOME_A" log >/dev/null 2>&1
if grep -q '"commit_link"' "$HOME_A/ledger.json" 2>/dev/null; then ok "commit_link record created locally"; else bad "commit_link record not created"; fi
check "sync after link exits 0" 0 run "$HOME_A" sync
has "nothing pending after link sync" "Pending: 0" run "$HOME_A" sync --status
change; check "decide two (chain continues past the link)" 0 run "$HOME_A" decide "e2e decision two"
check "sync after decide two" 0 run "$HOME_A" sync
has "still nothing pending" "Pending: 0" run "$HOME_A" sync --status

echo "== 3. Hash links for records made before pairing =="
mkdir -p "$HOME_S"
check "local-only pairing" 0 run "$HOME_S" pair
change; check "decide before pairing (1)" 0 run "$HOME_S" decide "e2e local one"
change; check "decide before pairing (2)" 0 run "$HOME_S" decide "e2e local two"
check "pair with token, hash links only" 0 run "$HOME_S" pair "$API_KEY" --no-history
check "sync sends hash links" 0 run "$HOME_S" sync
has "local-only records counted" "Local-only: [1-9]" run "$HOME_S" sync --status
has "nothing pending after hash links" "Pending: 0" run "$HOME_S" sync --status
has "not blocked after hash links" "Blocked: none" run "$HOME_S" sync --status
change; check "decide after hash links" 0 run "$HOME_S" decide "e2e after stubs"
check "full record accepted after hash links" 0 run "$HOME_S" sync
has "pending 0 after full record" "Pending: 0" run "$HOME_S" sync --status

echo "== 4. Fork detection =="
cp -r "$HOME_A" "$HOME_B"
change; check "decide on A" 0 run "$HOME_A" decide "e2e fork A"
change; check "decide on B" 0 run "$HOME_B" decide "e2e fork B"
check "A syncs" 0 run "$HOME_A" sync
check "B is blocked (exit 1)" 1 run "$HOME_B" sync
has "B reports chain divergence" "Blocked: chain_divergence" run "$HOME_B" sync --status

echo "== 5. Offline behavior =="
cp -r "$HOME_A" "$HOME_C"
run_offline() { ANCHORGIT_API_URL="http://127.0.0.1:9" run "$HOME_C" "$@"; }
before=$(grep -o '"record_hash"' "$HOME_C/ledger.json" | wc -l)
change
start=$(date +%s%N)
run_offline decide "e2e offline" >/dev/null 2>&1; rc=$?
end=$(date +%s%N)
ms=$(( (end - start) / 1000000 ))
if [ "$rc" -eq 0 ]; then ok "decide exits 0 while backend is unreachable (${ms} ms)"; else bad "decide failed while offline (exit $rc)"; fi
if [ "$ms" -gt 300 ]; then echo "  WARN  decide took ${ms} ms (budget 300 ms; includes Node start-up)"; fi
after=$(grep -o '"record_hash"' "$HOME_C/ledger.json" | wc -l)
if [ "$after" -gt "$before" ]; then ok "ledger kept the offline record"; else bad "offline record missing from ledger"; fi
check "offline sync reports retry (exit 1)" 1 run_offline sync
if grep -rq '"next_attempt_at": *"' "$HOME_C"; then ok "backoff scheduled"; else bad "backoff not scheduled"; fi
has "status shows cached server head offline" "\(cached\)" run_offline sync --status

echo
echo "Result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]