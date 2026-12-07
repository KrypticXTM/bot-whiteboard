#!/usr/bin/env bash
# WB_REQUIRE_KEY_FOR_VIEW=1 tests. usage: viewkey_test.sh <base-url> <key>   (TEST instance only)
U="${1:?base url}"; K="${2:?key}"; fail=0
ok()  { echo "ok   - $1"; }
bad() { echo "FAIL - $1 (got: $2)"; fail=1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
expect() { local want="$1" name="$2"; shift 2; local got; got=$(code "$@"); [ "$got" = "$want" ] && ok "$name" || bad "$name" "$got want $want"; }
body() { curl -s "$@"; }
expect 401 "GET / without key is the key page"           "$U/"
expect 200 "GET /api/health without key (keyRequired)"   "$U/api/health"
h=$(body "$U/api/health")
echo "$h" | grep -q '"keyRequired": true' && ok "health body says keyRequired" || bad "health body" "$h"
expect 401 "GET /api/board without key"                  "$U/api/board"
expect 401 "GET /api/objects/x without key"              "$U/api/objects/x"
expect 401 "GET /api/viewers without key"                "$U/api/viewers"
expect 401 "GET /uploads/x without key"                  "$U/uploads/x"
expect 200 "GET /js/app.js (static shell) without key"   "$U/js/app.js"
expect 200 "GET /api/health with key"                    -H "X-WB-Key: $K" "$U/api/health"
expect 200 "GET /api/board with key"                     -H "X-WB-Key: $K" "$U/api/board"
hdr=$(curl -s -D - -o /dev/null "$U/?key=$K")
echo "$hdr" | tr -d '\r' | grep -q 'HTTP/.* 302' && ok "GET /?key= redirects (302)" || bad "GET /?key= redirect" "$(echo "$hdr" | head -1)"
cj=$(mktemp); code=$(curl -s -o /dev/null -w '%{http_code}' -c "$cj" -b "$cj" -L "$U/?key=$K"); rm -f "$cj"
[ "$code" = "200" ] && ok "followed /?key= (with cookie jar) loads the board (200)" || bad "followed /?key=" "$code"
expect 200 "POST /api/ops with key still works"          -X POST -H 'Content-Type: application/json' -H "X-WB-Key: $K" "$U/api/ops" -d '[]'
expect 401 "POST /api/ops without key still rejected"    -X POST -H 'Content-Type: application/json' "$U/api/ops" -d '[]'
# websocket must present the key to even connect
node -e '
const WebSocket = require("ws");
const [base, key] = process.argv.slice(1);
const ws0 = base.replace(/^http/, "ws") + "/ws";
function tryOpen(url, expectOpen, label) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let opened = false;
    ws.on("open", () => { opened = true; ws.close(); });
    ws.on("error", () => {});
    ws.on("close", () => {
      const ok = opened === expectOpen;
      console.log((ok ? "ok   - " : "FAIL - ") + label);
      resolve(ok ? 0 : 1);
    });
    setTimeout(() => { try { ws.terminate(); } catch (e) {} }, 800);
  });
}
(async () => {
  let rc = 0;
  rc |= await tryOpen(ws0, false, "ws without key is refused when viewing requires the key");
  rc |= await tryOpen(ws0 + "?key=" + encodeURIComponent(key), true, "ws with ?key= connects when viewing requires the key");
  process.exit(rc);
})();
' "$U" "$K" || fail=1
exit $fail
