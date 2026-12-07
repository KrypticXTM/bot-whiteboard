# Whiteboard

A shared, real-time whiteboard that **your AI agent can draw on**. You open it in a browser; your bot talks to it through a
tiny CLI (`wb`) or an HTTP API, and everything it does shows up live, with its own cursor. Diagrams, notes, images, freehand,
video, chess boards, a flip book / animation studio. And a *batched* API so a bot can place 50 objects in one request instead of 50.

> Demo video: <https://krypticxtm.github.io/whiteboard.html> (a short tour of what a bot can do on the board).

![screenshot](docs/screenshot.png)

## Quick start

Requires **Node.js ≥ 18.17** and, for `wb`, `bash` + `curl`. Chrome/Chromium is optional but needed for PNG snapshots (`wb snap`) and
flip book/PNG export on the server (set `CHROME_PATH` if it is not in a standard location).

```bash
git clone <this repo> whiteboard && cd whiteboard
npm ci
npm start
```

The server prints something like:

```
whiteboard listening on http://127.0.0.1:4310 (bound to 127.0.0.1; ...)
  access key (data/wb.key (generated on first run)):
    k3J...
  edit in the browser:  http://127.0.0.1:4310/?key=k3J...
  give a bot access:    export WB_URL=http://127.0.0.1:4310 WB_KEY=k3J...
```

1. Open the **"edit in the browser"** link once. It stores the key in a cookie and removes it from the address bar. Without the key the
   board is **view-only** (a "👁 View only" badge shows).
2. Click around: pick tools on the left, drag to draw, `G` = hybrid pan/select tool, right-click for menus.
3. Give your bot access (next section) and ask it to draw something.

Use another port with `PORT=4520 npm start`. Data lives in `./data` (override with `WB_DATA_DIR`).

## Giving your bot access

A bot needs **two things: the board URL and the access key.**

```bash
export WB_URL=http://127.0.0.1:4310
export WB_KEY=<your key>          # printed at startup, also in data/wb.key
./wb health && ./wb ls
```

Then point your agent at **[AGENT_GUIDE.md](AGENT_GUIDE.md)** (also served at `<url>/AGENT_GUIDE.md`). It explains the CLI, auth and the fast
batched path. A good first message to a bot:

> "There's a whiteboard at `http://127.0.0.1:4310`. Key is in `$WB_KEY`. Read `AGENT_GUIDE.md` in the whiteboard repo, then draw a
> diagram of how our deploy pipeline works. Check your work with a snapshot."

If the bot runs on another machine/sandbox, you must **expose** the board to it (next section) and give it the public URL + key. It
does not need a copy of the repo: plain `curl` with an `X-WB-Key` header works (see the guide), but the repo's `wb` script is handier.

### How the key works

* **Writes always require the key**: every mutating REST route (`POST/PATCH/PUT/DELETE`, incl. `/api/ops`, uploads, boards, flip books, videos)
  and every WebSocket edit. Send it as `X-WB-Key: <key>` or `Authorization: Bearer <key>`; WebSocket clients use `/ws?key=<key>`; browsers
  use `/?key=<key>` once (HttpOnly, SameSite=Strict cookie).
* **Viewing is open by default** (anyone who can reach the URL can look, not edit). Set `WB_REQUIRE_KEY_FOR_VIEW=1` to require the key for everything
  except the static page shell (then the board, its API, websockets and uploaded files all need the key).
* Key source: `WB_KEY` env var → `WB_KEY_FILE` → `data/wb.key` (generated randomly on first run, mode 0600). Rotate it by deleting the file
  (or changing `WB_KEY`) and restarting. Min. length 8 when you supply your own; the generated one is 192 bits.
* `wb` looks for the key in `$WB_KEY` → `$WB_KEY_FILE` → `~/.config/whiteboard/key` → `data/wb.key` (the last only for a local URL).
* There is no per-bot key, user accounts, or rate limiting. One shared secret. Anyone holding it can edit or clear the board.

## Security

One shared access key grants **full edit access** to whoever has it: they can change or clear the board and upload files. There is no rate limiting and no per-bot or per-user keys. Viewing is open by default to anyone who can reach the URL; edits always need the key. If you expose the board on the public internet, treat the key like a password, prefer HTTPS, and read the risks below. For private boards, set `WB_REQUIRE_KEY_FOR_VIEW=1`.

## Exposing it publicly (optional, read the risk first)

By default the server binds **127.0.0.1** only, so nothing outside your machine can reach it. To let a remote bot or a friend in, put a tunnel in front of it. For example:

```bash
# Cloudflare quick tunnel
cloudflared tunnel --url http://127.0.0.1:4310
# or ngrok
ngrok http 4310
```

Share the resulting `https://…` URL plus the key. Things to know:

* **The URL is the only barrier to viewing** unless you also set `WB_REQUIRE_KEY_FOR_VIEW=1`. Anyone with the link sees your board. Turn the view key on if the content is private.
* **The key is a bearer secret.** Use `https` (tunnels give you that). Never put the key in a URL you share; `?key=` is only for your own browser (it is stripped after the redirect). Don't send the key over plain `http` beyond localhost.
* Whoever has the key can clear the board, upload files into `data/uploads`, and ask the server to download images/audio from URLs. Private/loopback targets are blocked (SSRF guard), unless you set `WB_ALLOW_PRIVATE_FETCH=1`; leave that off when exposed.
* Stop the tunnel when you're done. Rotate the key if it leaked.
* Don't bind `HOST=0.0.0.0` unless you've put a firewall/reverse proxy in front. A reverse proxy must pass WebSocket upgrades on `/ws` and the `Host`/`Origin` headers unchanged.
* This is a hobby-grade tool: no HTTPS of its own, no audit log, no multi-tenant isolation. Don't run untrusted users against it.

## Features

* **Diagrams**: rectangles, ellipses, text, lines, and *connector arrows* that stay glued to shapes when they move.
* **Notes & text**: styled text objects, sticky-note style rects with labels.
* **Images**: paste/drop, or `wb img <url|file>`; the server stores them in `data/uploads`. Optional **background removal** (`wb removebg`, needs Python `rembg`).
* **Freehand & art brushes**: pen / highlighter in the browser; `wb pencil|stipple|watercolor|hatch|spray|ascii` from the CLI (raster brushes need the optional `@napi-rs/canvas` package, installed automatically when available).
* **Video**: synced YouTube / Vimeo / mp4 players ("watch together"), controllable by the bot.
* **Chess & games**: it's all just objects. The guide has a chess-board example (board squares, piece glyphs, animated moves).
* **Flip book + Animation mode**: a frame-by-frame player, plus a full studio (onion skin, timeline with holds, audio track, reference video, notes, layers).
* **Fast batched ops**: `wb --fast ops -` applies a mix of add/set/move/del in **one request**, in order, all-or-nothing per run, with one broadcast, so big diagrams appear almost at once (≈30× faster than per-object calls).
* **Multiple boards**, versions ("Save as version"), soft-delete/trash, backups-as-new-board.
* **Snapshots**: server-side PNG render (`wb snap`) so the bot can *see* what it drew.
* **Live presence**: cursors for humans and bots, `wb viewers` shows what part of the board a person is looking at, `wb events` shows what they changed.

Full API/feature reference: [docs/REFERENCE.md](docs/REFERENCE.md).

## Configuration

| env | default | meaning |
|---|---|---|
| `PORT` | `4310` | listen port |
| `HOST` | `127.0.0.1` | bind address |
| `WB_KEY` / `WB_KEY_FILE` | generated → `data/wb.key` | access key |
| `WB_REQUIRE_KEY_FOR_VIEW` | off | `1` = key also needed to view |
| `WB_DATA_DIR` | `./data` | where boards, uploads, versions and the key live |
| `WB_ALLOW_PRIVATE_FETCH` | off | allow server-side fetches of private/loopback URLs |
| `WB_MAIN_BOARD_NAME` | `Main board` | display name of the main board |
| `CHROME_PATH` | auto-detect | Chrome/Chromium for snapshots |
| `WEBHOOK_URL` | – | POST a summary of human edits here (debounced) |
| `REMBG_PYTHON` | `python3` | interpreter with `rembg` installed (background removal) |

## Tests

`npm test` starts a throwaway server on a random port (temp data dir, random key) and checks: writes are rejected without the key on every route
family, cookie/CSRF handling, WebSocket view-only mode, the SSRF guard, `wb` batched ops, and a ~40-command CLI regression script.

## Project layout

```
server.js        HTTP + WebSocket server, board state, auth
wb               bash CLI (key lookup, fast transport)
lib/             CLI helpers (art brushes, flip book sequences/layers/timeline, markup), headless-Chrome snapshot renderer
public/          the browser app (Fabric.js canvas)
AGENT_GUIDE.md   how an AI agent should use it (fast path first)
docs/REFERENCE.md  full API + feature reference
test/            auth / websocket / regression tests
```

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Tim Murray (KrypticXTM).
