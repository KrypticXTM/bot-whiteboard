#!/usr/bin/env bash
# regression: run the same wb command script with a given wb + url, print normalized outputs (ids / timestamps masked). usage: regress.sh <wb> <url>
WBX="$1"; export WB_URL="$2" WB_ACTOR=Bot
n() { sed -E 's/o_[0-9a-f]{10}/ID/g; s/20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/TS/g; s/"(updatedAt|createdAt|t|ts|time)": ?[0-9.]+/"\1":N/g; s/f_[0-9a-f]{6,}/FID/g; s/v_[0-9a-zA-Z_-]+/VER/g; s/b_[0-9a-f]+/BID/g; s/regress-board-[0-9a-f]{6}/RBID/g'; }
run() { echo "### wb $*"; "$WBX" "$@" 2>&1 | n; echo "[rc=${PIPESTATUS[0]}]"; }
runin() { local inp="$1"; shift; echo "### wb $* <<< stdin"; printf '%s' "$inp" | "$WBX" "$@" 2>&1 | n; echo "[rc=${PIPESTATUS[0]}]"; }
run clear
run health
run add '{"type":"rect","name":"r1","x":10,"y":20,"w":100,"h":60,"fill":"#ff0"}'
runin '{"type":"text","name":"t1","text":"hello","x":5,"y":5}' add
run add '[{"type":"ellipse","name":"e1","x":300,"y":10,"w":50,"h":50},{"type":"arrow","name":"a1","from":"r1","to":"e1"}]'
run get r1
run set r1 '{"fill":"red","text":"x"}'
runin '{"stroke":"#00f"}' set e1
run move r1 50 60
run move r1 70 80 400
run batch '[{"id":"r1","x":1,"y":2},{"id":"e1","x":3,"y":4}]'
runin '[{"id":"t1","x":9,"y":9}]' batch
run board
run board 'compact=1'
run board 'type=rect'
run ls
run get nosuchthing
run set nosuchthing '{"x":1}'
run add 'not json'
run events 0
run viewers
run versions
run del t1
run del nosuchthing
run ls
run --board nope health
run newboard regress-board
run --board regress-board add '{"type":"rect","name":"rb1","x":1,"y":1,"w":5,"h":5}'
run --board regress-board ls
run boards
run save
run fbadd '{"name":"fb1","x":0,"y":400,"frames":[],"fps":10}'
run fbstate
run link
run bogus-command
run clear
