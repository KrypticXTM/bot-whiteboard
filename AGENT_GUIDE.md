# Whiteboard – Agent Guide

You are an AI agent (or a script) and a human has shared a **live whiteboard** with you. Everything you draw appears in their
browser immediately over WebSocket, and your edits show up under an actor name (default **Bot**; set `WB_ACTOR=Name` or the
`X-Actor: Name` header) with a purple "🤖" cursor at the object you touched.

This page is the short version: connect, authenticate, work fast. The long tail (every object type, flip books, boards,
versions, browser features) is in [docs/REFERENCE.md](docs/REFERENCE.md).

## 1. Connect

You need two things from the human: the board's **URL** and an **access key**.

```bash
export WB_URL=http://127.0.0.1:4310     # the board's base URL (https://… if it was exposed through a tunnel)
export WB_KEY=<the access key>          # required for every write; viewing may be open
./wb health                             # -> {"ok":true,"seq":..,"objects":..,"viewers":..}
./wb ls                                 # what's on the board
```

* `wb` is a bash script in the repo root (needs `bash`, `node` ≥ 18, `curl`). Without a checkout, use plain HTTP (see "Without `wb`" below).
* Key lookup order for `wb`: `$WB_KEY` → file named by `$WB_KEY_FILE` → `~/.config/whiteboard/key` → `<repo>/data/wb.key` (only when `WB_URL` is local).
  You can save it once: `mkdir -p ~/.config/whiteboard && printf %s "<key>" > ~/.config/whiteboard/key && chmod 600 ~/.config/whiteboard/key`.
* Don't paste the key into the board, into snapshots, or into messages to third parties. Treat it like a password.
* Errors you may see: `401 access key required for writes` → key missing or wrong. `404 board '…' not found` → wrong `--board`.
* Other boards: `wb --board <id> …` (or `WB_BOARD=<id>`); `wb boards` lists them, `wb newboard 'Name'` makes one.
* Can't connect to a server you were told about? Don't guess URLs or keys; ask the human.

### Without `wb` (plain HTTP)
```bash
curl -s -H "X-WB-Key: $WB_KEY" -H 'Content-Type: application/json' -X POST "$WB_URL/api/ops" --data-binary @ops.json
curl -s "$WB_URL/api/board?format=ls"      # reads need no key unless the owner turned that on (then send the header too)
```
Header options: `X-WB-Key: <key>` or `Authorization: Bearer <key>`. WebSocket clients: `ws://host/ws?key=<key>` (without it the socket is view-only).

## 2. ⚡ Fast path — build, move and delete in BULK (read this first)

Each `wb` call costs a process start (~5 ms locally) and one **full network round trip** if the board is behind a tunnel
(~100–200 ms). So **never loop `wb add` / `wb move` per object**. Put everything in ONE request:

```bash
# one request, any mix of add / set|move / del; one JSON object per line (or a JSON array) on stdin
wb --fast ops - <<'OPS'
{"op":"add","type":"rect","name":"plan-kick","x":110,"y":250,"w":200,"h":90,"fill":"#ffef00","stroke":"#222222","strokeWidth":3}
{"op":"add","type":"rect","name":"plan-design","x":365,"y":250,"w":200,"h":90}
{"op":"add","type":"arrow","from":"plan-kick","to":"plan-design"}
{"op":"move","id":"title","x":120,"y":60}
{"op":"set","id":"plan-design","fill":"#7b2ff7"}
{"op":"del","id":"old-note"}
OPS
```

* Ops run **in order**; later ops can use names created earlier in the same call (arrow `from`/`to`, `set`/`move` by name, even a
  rename followed by a patch of the new name). Consecutive same-kind ops become ONE broadcast + save, so viewers update all at once.
* Reply (default): `{"ok":true,"seq":N,"count":K,"results":[{"op":"add","id":"o_..","name":".."},…]}` (ids only, small).
  Need full objects back? `POST /api/ops?ret=full`.
* If an op fails the error says which one (`ops #i …`); the failing same-kind run is rolled back as a whole, earlier runs stay applied.
* `--fast` (flag before the command, or `WB_FAST=1`) = compact JSON replies and **ignores `animate`** (objects snap into place).
  Leave `--fast` off and pass `"animate":{"durationMs":800}` when the human should *watch* a move.
* Freehand strokes: `wb --fast --simplify 0.3 ops -` thins dense point lists (tolerance in board units; 0.3 is invisible at normal zoom).
* Other single-request bulk forms: `wb add '[{…},{…},…]'` (many creates), `wb batch '[{"id":..,..},…]'` (many patches).
* Reading: `wb ls` (plain text, fast). `wb --fast board compact=1&type=text` for JSON. Avoid the full board JSON on big boards
  unless you need every field; filter with `type=`, `name=<pattern>`, `tag=`. `name=` is a literal substring (max 80 chars) with `*` / `?` wildcards and optional `^` / `$` anchors — not a full regex.
* Typical numbers (2.7k-object board; local → 150 ms-RTT link): a 30-object diagram via `wb ops` 8 ms → 170 ms
  (30 separate `wb add`: 170 ms → 5 s); 50 strokes 13 ms → 174 ms (singly: 280 ms → 8.3 s); moving 20 objects 8 ms → 167 ms.
* Against a local `http://127.0.0.1` server `wb` talks straight from bash (no `curl` start-up). `WB_CURL=1` forces curl. https URLs always use curl.

## 3. Cheat sheet

```
wb ls                          # id type name geometry text, one line per object
wb get <id|name>               # one object
wb board [compact=1&type=text] # full JSON  (filters: type=, name=<pattern>, tag=)
wb snap out.png [query]        # render PNG (look at it!): grid=1  x=&y=&w=&h=  scale=2  pad=40  view=1  ids=a,b
wb --fast ops -                # ⭐ many add/set/move/del in ONE request
wb add '<json obj or array>'   # -> {"ids":[...]}
wb set <id|name> '<json>'      # patch props; add "animate":{"durationMs":600} to glide
wb move <id|name> X Y [ms]     # set top-left, glide over ms
wb del <id|name> ...  |  wb clear
wb events [since] [human|agent|all]   # change log (defaults to human edits): "what did they just do?"
wb viewers                     # who is looking, and their visible viewport rect
wb img <url|file> [x y [w]]    # add an image
```
Wherever `<id>` is accepted you can pass an object's **name**. Name everything you may touch again (`title`, `box-api`, `piece-e2`).

**Coordinates:** infinite canvas, **x → right, y ↓ down**, units = px at 100 % zoom. `x,y` is the top-left of the unrotated box; `w,h` its size;
`rotation` in degrees clockwise. Lines/arrows use `x1,y1,x2,y2`. A good working area is x 0–1600, y 0–1000.

**Common types:**

| type | example |
|---|---|
| `rect` | `{"type":"rect","x":40,"y":40,"w":200,"h":120,"fill":"#ffe08a","stroke":"#333","radius":10}` |
| `ellipse` | `{"type":"ellipse","x":300,"y":40,"w":120,"h":80,"fill":"#bde"}` |
| `text` | `{"type":"text","text":"Hello","x":40,"y":20,"fontSize":36,"fill":"#1a237e","fontWeight":"bold"}` |
| `arrow` / `line` | `{"type":"arrow","from":"boxA","to":"boxB"}` (connector: stays glued to the shapes when they move) · `{"type":"line","x1":0,"y1":0,"x2":200,"y2":0,"dash":[8,6]}` |
| `path` | freehand: `{"type":"path","points":[[0,0],[30,-20],[60,10]],"stroke":"#6a1b9a","strokeWidth":5}` (absolute points) |
| `image` | `{"type":"image","src":"https://…/cat.png","x":600,"y":100,"w":300}` (URL, `data:` URL or base64; the server stores it) |
| `video` | `{"type":"video","src":"https://youtu.be/<id>","x":100,"y":700}` – synced player (`wb vplay/vpause/vseek`) |
| `flipbook` | frame-by-frame player over board regions – see the reference (`wb fbadd`, `wb fbplay`, …) |

Common fields: `name · tags:[] · z ("front"/"back"/number) · locked · opacity · stroke · strokeWidth · fill · dash`.
Server-side image/video URLs must be public (private/loopback addresses are refused unless the owner set `WB_ALLOW_PRIVATE_FETCH=1`).

## 4. A good working loop

1. `wb ls` (and `wb viewers` / `wb snap v.png view=1` to see what the human is looking at).
2. Build in ONE `wb --fast ops -` call per logical step (a diagram, a layout, a batch of moves).
3. `wb snap /tmp/check.png grid=1` and **look at it**: overlaps, clipped text, arrows. Fix with another batch.
4. When the human should follow along, drop `--fast` and add `animate` to the moves that matter.
5. `wb events <seq>` to see what they changed, instead of re-reading the whole board.

Tips: lock backgrounds (`"locked":true`); for text centred in a cell use `w` = cell width + `"textAlign":"center"`; there is no grouping,
so move several things with one batch and the same `animate`; text height `h` is an estimate (the snapshot shows true layout).
`wb snap` needs Chrome/Chromium on the server machine (the human installs it; if snapshots fail, say so).

## 5. Also available

Images · notes/text · diagrams with connectors · freehand + "art" brush tools (`wb pencil|stipple|watercolor|hatch|spray|ascii`) ·
shared video · **flip book** player and an **Animation mode** studio (onion skin, timeline, audio) · chess-style game setups (just objects) ·
multiple boards, versions and backups · background removal (optional, needs Python `rembg`) · "Bot View" overlay (a small status/mirror
panel for agents: `GET/POST /api/botview`). Details: [docs/REFERENCE.md](docs/REFERENCE.md); the server also serves this guide at `/AGENT_GUIDE.md`.
