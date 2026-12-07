#!/usr/bin/env bash
# npm test: starts a throwaway server (temp data dir, random key) and runs the access-key, websocket and wb smoke tests against it.
cd "$(dirname "$0")/.." || exit 1
PORT="${TEST_PORT:-45$((RANDOM % 90 + 10))}"; D="$(mktemp -d)"; K="test-key-$(head -c9 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')"
PORT=$PORT WB_DATA_DIR="$D" WB_KEY="$K" node server.js > "$D/server.log" 2>&1 & SP=$!
trap 'kill $SP 2>/dev/null; wait $SP 2>/dev/null; rm -rf "$D"' EXIT
for i in $(seq 1 60); do curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null && break; sleep 0.25; done
U="http://127.0.0.1:$PORT"; rc=0
echo "== access key"; WS_TEST=1 bash test/auth_test.sh "$U" "$K" || rc=1
echo "== wb smoke"
export WB_URL="$U" WB_KEY="$K" WB_ACTOR=Test
./wb clear >/dev/null || rc=1
printf '%s\n' '{"op":"add","type":"rect","name":"a","x":0,"y":0,"w":50,"h":50}' '{"op":"add","type":"rect","name":"b","x":200,"y":0,"w":50,"h":50}' '{"op":"add","type":"arrow","from":"a","to":"b"}' '{"op":"move","id":"a","x":10,"y":10}' | ./wb --fast ops - | grep -q '"count":4' && echo "ok   - wb --fast ops (4 ops, 1 request)" || { echo "FAIL - wb ops"; rc=1; }
[ "$(./wb ls | head -1 | grep -o '3 objects')" = "3 objects" ] && echo "ok   - wb ls sees 3 objects" || { echo "FAIL - wb ls"; rc=1; }
env -u WB_KEY WB_KEY_FILE=/nonexistent ./wb add '{"type":"rect"}' 2>&1 | grep -q "access key required" && echo "ok   - wb without key is rejected" || { echo "FAIL - wb without key"; rc=1; }
echo "== regression script (no errors expected)"; bash test/regress.sh ./wb "$U" > "$D/regress.out" 2>&1; grep -c '^### ' "$D/regress.out" | sed 's/^/   commands run: /'
grep -q "access key" "$D/regress.out" && { echo "FAIL - regress hit auth errors"; rc=1; }
echo "== name= filter (no ReDoS, wildcards)"
./wb --fast ops - <<'OPS' >/dev/null
{"op":"add","type":"rect","name":"alpha-1","x":0,"y":0,"w":10,"h":10}
{"op":"add","type":"rect","name":"beta-2","x":20,"y":0,"w":10,"h":10}
OPS
n=$(curl -s -H "X-WB-Key: $K" "$U/api/board?format=ls&name=^alpha")
echo "$n" | grep -q 'alpha-1' && echo "$n" | grep -qv 'beta-2' && echo "ok   - name=^alpha matches only alpha-1" || { echo "FAIL - name= filter"; rc=1; }
# a classic ReDoS pattern must be treated as a literal, not compiled as regex, and must return quickly
t0=$(date +%s%N)
curl -s -o /dev/null -w '' --max-time 2 -H "X-WB-Key: $K" "$U/api/board?name=$(python3 -c 'print("(a+)+"+ "a"*40)')" || { echo "FAIL - name= ReDoS probe timed out"; rc=1; }
t1=$(date +%s%N)
ms=$(( (t1-t0)/1000000 ))
[ "$ms" -lt 1500 ] && echo "ok   - name= ReDoS probe returned in ${ms}ms" || { echo "FAIL - name= ReDoS probe took ${ms}ms"; rc=1; }

echo "== view-key mode"
D2="$(mktemp -d)"; PORT2="${TEST_PORT2:-45$((RANDOM % 90 + 10))}"
# avoid colliding with the first port
while [ "$PORT2" = "$PORT" ]; do PORT2="45$((RANDOM % 90 + 10))"; done
PORT=$PORT2 WB_DATA_DIR="$D2" WB_KEY="$K" WB_REQUIRE_KEY_FOR_VIEW=1 node server.js > "$D2/server.log" 2>&1 & SP2=$!
trap 'kill $SP $SP2 2>/dev/null; wait $SP $SP2 2>/dev/null; rm -rf "$D" "$D2"' EXIT
for i in $(seq 1 60); do curl -sf "http://127.0.0.1:$PORT2/api/health" >/dev/null && break; sleep 0.25; done
bash test/viewkey_test.sh "http://127.0.0.1:$PORT2" "$K" || rc=1

[ $rc = 0 ] && echo "ALL PASSED" || echo "SOME TESTS FAILED"; exit $rc
