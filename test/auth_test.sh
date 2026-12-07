#!/usr/bin/env bash
# Access-key tests. usage: auth_test.sh <base-url> <key> [viewkey-url]   (run against a TEST instance only: it clears the board)
U="${1:?base url}"; K="${2:?key}"; fail=0
ok()  { echo "ok   - $1"; }
bad() { echo "FAIL - $1 (got: $2)"; fail=1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
expect() { local want="$1" name="$2"; shift 2; local got; got=$(code "$@"); [ "$got" = "$want" ] && ok "$name" || bad "$name" "$got want $want"; }
J=(-H 'Content-Type: application/json')
expect 200 "GET /api/health open"                       "$U/api/health"
expect 200 "GET /api/board open (view is open)"         "$U/api/board"
expect 200 "GET / viewer page loads"                    "$U/"
expect 200 "GET /AGENT_GUIDE.md"                        "$U/AGENT_GUIDE.md"
expect 401 "POST /api/objects without key"              -X POST "${J[@]}" "$U/api/objects" -d '{"type":"rect","x":1,"y":1,"w":5,"h":5}'
expect 401 "POST /api/ops without key"                  -X POST "${J[@]}" "$U/api/ops" -d '[{"op":"add","type":"rect","x":1,"y":1,"w":5,"h":5}]'
expect 401 "POST /api/ops wrong key"                    -X POST "${J[@]}" -H 'X-WB-Key: wrong-key-value' "$U/api/ops" -d '[]'
expect 401 "PATCH /api/objects without key"             -X PATCH "${J[@]}" "$U/api/objects" -d '[]'
expect 401 "DELETE /api/objects/x without key"          -X DELETE "$U/api/objects/x"
expect 401 "POST /api/clear without key"                -X POST "$U/api/clear"
expect 401 "POST /api/upload without key"               -X POST -H 'Content-Type: image/png' "$U/api/upload" --data-binary 'x'
expect 401 "POST /api/boards without key"               -X POST "${J[@]}" "$U/api/boards" -d '{"name":"x"}'
expect 401 "POST /api/save without key"                 -X POST "${J[@]}" "$U/api/save" -d '{}'
expect 401 "POST /api/botview without key"              -X POST "${J[@]}" "$U/api/botview" -d '{}'
expect 401 "POST /api/flipbook without key"             -X POST "${J[@]}" "$U/api/flipbook" -d '{}'
expect 401 "POST /api/video without key"                -X POST "${J[@]}" "$U/api/video" -d '{}'
expect 401 "POST /api/removebg without key"             -X POST "${J[@]}" "$U/api/removebg" -d '{}'
expect 401 "board-scoped POST /b/x/api/ops without key" -X POST "${J[@]}" "$U/b/x/api/ops" -d '[]'
expect 401 "?key= in query is NOT accepted on the API"  -X POST "${J[@]}" "$U/api/ops?key=$K" -d '[]'
expect 200 "POST /api/ops with X-WB-Key"                -X POST "${J[@]}" -H "X-WB-Key: $K" "$U/api/ops" -d '[{"op":"add","type":"rect","name":"auth-r","x":1,"y":1,"w":5,"h":5}]'
expect 200 "POST /api/ops with Bearer"                  -X POST "${J[@]}" -H "Authorization: Bearer $K" "$U/api/ops" -d '[{"op":"set","id":"auth-r","x":2}]'
expect 200 "DELETE with key"                            -X DELETE -H "X-WB-Key: $K" "$U/api/objects/auth-r"
# cookie flow: /?key= sets a cookie + redirects; cookie then authorises writes from the same origin only
hdr=$(curl -s -D - -o /dev/null "$U/?key=$K"); echo "$hdr" | head -1 | grep -q 302 && ok "GET /?key=<key> redirects (302)" || bad "/?key redirect" "$(echo "$hdr" | head -1)"
echo "$hdr" | grep -qi '^set-cookie: wb_key=.*HttpOnly.*SameSite=Strict' && ok "cookie is HttpOnly + SameSite=Strict" || bad "cookie flags" "$hdr"
echo "$hdr" | tr -d '\r' | grep -qi "^location: /$" && ok "key stripped from redirect URL" || bad "redirect location" "$(echo "$hdr" | grep -i location)"
ck=$(echo "$hdr" | sed -n 's/^[Ss]et-[Cc]ookie: \(wb_key=[^;]*\).*/\1/p')
expect 200 "cookie authorises same-origin write"        -X POST "${J[@]}" -H "Cookie: $ck" "$U/api/ops" -d '[]'
expect 403 "cookie + foreign Origin is refused (CSRF)"  -X POST "${J[@]}" -H "Cookie: $ck" -H 'Origin: http://evil.example' "$U/api/ops" -d '[]'
expect 401 "/?key=wrong shows key page (401)"           "$U/?key=nope"
# websocket
if [ -n "${WS_TEST:-}" ]; then node "$(dirname "$0")/ws_test.js" "$U" "$K" || fail=1; fi
# SSRF guard
r=$(curl -s "${J[@]}" -H "X-WB-Key: $K" -X POST "$U/api/objects" -d '{"type":"image","src":"http://127.0.0.1:1/x.png","x":0,"y":0}')
echo "$r" | grep -q "private/loopback" && ok "image URL to loopback refused (SSRF guard)" || bad "ssrf guard" "$r"
exit $fail
