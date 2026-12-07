# Whiteboard – Reference

Detailed reference for the HTTP API, object types and browser features. Start with [AGENT_GUIDE.md](../AGENT_GUIDE.md) (connect, auth, fast path); this file is the long tail. `wb` = the CLI in the repo root.

## Coordinates
- The canvas is infinite. **x goes right and y goes down**, in board units (1 unit = 1 px at 100% zoom). (0,0) has no special meaning.
  A good working area is about x 0–1600, y 0–1000. The UI zooms to fit content on load.
- `x,y` is the **top-left corner of the unrotated box** and `w,h` is its size. `rotation` is in degrees, clockwise, around the box center.
- Lines and arrows are the exception: their endpoints `x1,y1,x2,y2` are authoritative, and `x,y,w,h` is just their bounding box.
  Patching only `x`/`y` on a line moves the whole line. A plain move also detaches a connector.
- `z` sets stacking order (higher draws on top). Use `"z":"front"` or `"z":"back"` in a patch.
- To see what a human is looking at, call `wb viewers` (look at `viewport: {x,y,w,h}`) or `wb snap v.png view=1`.

## Object schema (common fields)
`id` (auto `o_xxxxxxxxxx` unless you give one) · `type` · `x y w h rotation` · `z` · `name` · `tags:[]` ·
`locked` (humans can't move it, and erasers skip it) · `opacity` 0–1 · `stroke` · `strokeWidth` · `fill` · `dash:[6,4]` ·
plus read-only fields `createdBy createdAt updatedBy updatedAt`.
Aliases accepted on input: `width/height`, `left/top`, `angle`, `color` (sets the text color for text and the stroke for everything else), `url` (for image src), `from/to`.

| type | key fields | example |
|---|---|---|
| `rect` | `fill`, `stroke`, `strokeWidth`, `radius` (corner) | `{"type":"rect","x":40,"y":40,"w":200,"h":120,"fill":"#ffe08a","stroke":"#333","radius":10}` |
| `ellipse` | like rect (or `cx,cy,rx,ry`) | `{"type":"ellipse","cx":400,"cy":100,"rx":60,"ry":40,"fill":"#bde"}` |
| `line` | `x1 y1 x2 y2`, `headStart/headEnd` | `{"type":"line","x1":0,"y1":0,"x2":200,"y2":0,"dash":[8,6]}` |
| `arrow` | like line with `headEnd` defaulting to true. **Connector**: `fromId`/`toId` (an id or a name) keeps it glued to the shapes' edges as they move | `{"type":"arrow","from":"boxA","to":"boxB","stroke":"#d32f2f","strokeWidth":4}` |
| `path` (freehand) | `points` as **absolute** `[[x,y],...]` (or flat `[x,y,x,y]`). Stored as local points + `baseW/baseH`. Points get smoothed (quadratic) | `{"type":"path","points":[[0,0],[30,-20],[60,10],[90,-15]],"stroke":"#6a1b9a","strokeWidth":5}` |
| `text` | `text` (`\n` for new lines), `fontSize`, `fill` (the color), `w` (wrap width), `textAlign` left/center/right, `fontWeight`, `fontStyle`, `fontFamily`, `bg` | `{"type":"text","text":"Hello","x":40,"y":20,"fontSize":36,"fill":"#1a237e","fontWeight":"bold"}` |
| `video` | `src`: YouTube (`watch?v=`, `youtu.be/`, `shorts/`), Vimeo, a direct `.mp4/.webm/.ogg/.mov` URL, or `/uploads/…`. Defaults `w` 640, `h` = w·9/16 + 28 (28 = drag bar). Read-only: `provider videoId playback` | `{"type":"video","src":"https://youtu.be/aqz-KE-bpKQ","x":100,"y":700}` |
| `flipbook` | flip book player. `frames`: `[{x,y,w,h},…]` board regions (or ids/names of rects, or `framesFromTag`), `frame` (0-based), `playing`, `fps` 1–24 (default 10), `loop` (default true). Defaults `w` 360, `h` 520. Read-only: `fbAt` (server ms anchor) | `{"type":"flipbook","framesFromTag":"flipbook-demo","x":100,"y":2400,"name":"flipbook-player"}` |
| `image` | `src`: http(s) URL (the server downloads it and serves it from `/uploads/…`), `data:` URL, or bare base64. If you leave out `w`/`h`, the image gets its natural size capped at 600 (giving one keeps the aspect ratio) | `{"type":"image","src":"https://…/cat.png","x":600,"y":100,"w":300}` |

For a text object, `h` is an estimate (about lines × fontSize × 1.16). The snapshot shows the true layout.
If you omit `w`, it's estimated from the longest line.

## REST API
```
GET    /api/board                     {seq, count, objects:[…z-ordered…], viewers:[…]}
GET    /api/objects/:idOrName
POST   /api/objects                   body: object | [objects] | {objects:[…]}  -> {ids, objects}
PATCH  /api/objects/:idOrName         body: {props…, animate:{durationMs, easing}}   (dx/dy = relative move)
PATCH  /api/objects                   body: [{id,…}] | {patches:[…], animate} | {ids:[…], props:{…}, animate}
POST   /api/ops[?ret=ids|full&simplify=0.3&fast=1]   body: [{op:'add'|'set'|'move'|'del',…}] | {ops:[…]} | NDJSON (one op per line) — bulk, ordered, one broadcast per same-kind run
GET    /api/board?format=ls[&type=&name=&tag=]   plain-text listing (what `wb ls` prints). name= is a substring filter with * / ? wildcards and optional ^ / $ anchors (not a full regex)
(any request: `?fast=1` / header `X-WB-Fast: 1` = compact JSON, `animate` ignored, gzip if Accept-Encoding; `?simplify=<tol>` on create/patch thins path points)
DELETE /api/objects/:idOrName         DELETE /api/objects?ids=a,b
POST   /api/clear
GET    /api/snapshot.png              ?grid=1|50  ?x=&y=&w=&h=  ?scale=2  ?pad=40  ?bg=transparent  ?view=1  ?ids=a,b
                                      (headers X-Region / X-Seq tell you what was rendered)
GET    /api/events?since=<seq>&kind=human|agent|all&limit=   change log {seq, events:[{seq,ts,actor,kind,action,id,type,name,changes|geom|text}]}
GET    /api/viewers   GET /api/health   POST /api/upload (raw image or video body -> {src})
POST   /api/video                     body: {src|url, x, y, w?, h?, name?}  -> {id, ...}
GET    /api/video  |  /api/video/:id  -> {id, provider, playback:{playing,t,rate,updatedAt}, currentTime}
POST   /api/video/:id/(play|pause|toggle|seek|rate|stop)   body: {time: seconds} (seek; optional for play/pause) | {rate: 1.5}
```
Easing options: `easeInOut` (the default), `linear`, `easeOut`, `easeIn`. During an animated move the board state is already
final; only the viewers' screens tween.

## Shared video (watch together)
A `video` object is a real player (YouTube IFrame API, Vimeo player, or HTML `<video>`) laid over the canvas as a DOM overlay.
It follows pan/zoom and the object's x/y/w/h. Its top 28 units are a dark **drag bar**: click it to select, move, resize (corners), or delete.
While it's selected, the player ignores clicks so you can use every resize handle. Click elsewhere to deselect and use the player again.
- **Sync**: the server keeps `playback {playing, t, rate, updatedAt(ms)}` per video. Every play/pause/seek/rate from anyone (the player's
  own controls, or the API/CLI) is broadcast over the WebSocket as `{t:'video', id, playback, now}`. Clients compute the live position as
  `t + (now - updatedAt)/1000 * rate`, correct drift over 2 s, and late joiners jump straight to the current time.
- **Autoplay**: browsers block autoplay with sound. When a remote "play" arrives and is blocked, the player falls back to muted playback with a
  "🔇 click to unmute" pill. If even muted playback is blocked, it shows "▶ Click to join playback". While a video plays muted, its pauses are
  not broadcast (the browser pauses muted offscreen video on its own), so unmute first if you want to control it.
- Toolbar **🎬 Video** asks for a URL. Leave it empty to upload a file. You can also paste or drop a YouTube/Vimeo/.mp4 link, or drop a video file.
- Changes to `playback` only go through the video endpoints. Patching an object never changes them; patching `src` loads a new video and resets playback.
- Play/pause/seek events show up in `wb events` with `action:"video"`.
- Limits: sites that block embedding (Netflix, Disney+, Prime, most paid streaming, some YouTube videos where embedding is off) won't play.
  An error shows in the player. Wheel-panning doesn't work while the pointer is over a live player (the iframe eats the wheel). Hold Space
  or use the hand tool to pan over it. Other objects can't be drawn on top of a player.
```bash
wb video https://www.youtube.com/watch?v=aqz-KE-bpKQ 100 700 640   # -> {"id":"o_…"}
wb vplay o_…        # everyone starts playing at the shared position;  wb vplay o_… 30  starts at 0:30
wb vseek o_… 95     # jump everyone to 1:35   ·  wb vpause o_…  ·  wb vrate o_… 1.5  ·  wb vstate o_…
```

## Art tools
Six toolbar tools sit below the **T** (text) button: ✏️ Pencil · ⁘ Stipple · 🎨 Watercolor · ▦ Crosshatch · 💨 Spray · # ASCII.
They use the **Stroke** color, **W** (width) and **α** (opacity) controls, and when one is active a small options panel opens next to the toolbar
(sliders remembered per browser). Results are ordinary objects, so they sync, persist, undo, erase and show in snapshots:
- **raster tools** (pencil, stipple, watercolor, hatch, spray) make **one `image` object per stroke** (a PNG rendered on an offscreen canvas,
  stored in `/uploads/`), tagged `["art","art-<tool>"]` with an `art:{tool,color,width,…options}` field.
- **ascii** makes monospace `text` objects (`fontFamily: "Courier New", Courier, monospace`), tagged `["art","art-ascii"]`.

| tool | look | options (CLI flag = slider) |
|---|---|---|
| `pencil` | graphite line with paper-grain texture, slight wobble, tapered ends; slower drawing is wider + darker (simulated pressure) | `--grain 0-100` (60), `--width` = lead size |
| `stipple` | scattered round dots of slightly varying size/shade around the path | `--density 5-100` (40), `--spread` radius (30), `--width` = dot size |
| `watercolor` | translucent layered blobs, soft bleeding edges, darker pigment rim, blotchy granulation | `--size` brush radius (40), `--wetness 0-100` bleed (50); CLI default opacity 0.9 |
| `hatch` | two overlapping sets of slightly wobbly ±45° lines, clipped to a band around the path, or to the enclosed area when the path loops back (or `--rect`) | `--spacing` (8), `--size` band radius (24), `--mode auto\|band\|fill`, `--width` = line weight |
| `spray` | airbrush: gaussian particle cloud + faint haze | `--spread` (30), `--density 5-100` (50), `--width` = particle size |
| `ascii` | characters stamped/painted along a path (cycles through the `--char` string), or a typed text block | `--char '*+.'`, `--font` size (24), `--spacing` % of a char width (100) |

```bash
wb pencil '[[100,100],[160,60],[220,120],[280,80]]' --color '#37474f' --width 5      # optional 3rd value per point = ms (speed -> pressure)
wb stipple '[[100,300],[300,300]]' --color '#c62828' --density 60 --spread 30
wb watercolor '[[100,500],[200,460],[300,520]]' --color '#1e88e5' --size 40
wb hatch --rect 400,100,200,120 --spacing 9          # fill a box  ·  or pass a path (loop back to the start to fill the loop)
wb spray --rect 400,300,200,100 --color '#8e24aa'    # --rect also works for spray / stipple / watercolor (serpentine fill)
wb ascii '[[400,500],[600,540]]' --char '*+.' --font 22 --color '#2e7d32'
wb ascii --at 400,600 --text '(\_/)\n(o.o)' --font 20
```
Common flags: `--color --width --opacity --seed N --name NAME --tags a,b --dry` (print the JSON instead of posting). Points are absolute board
coordinates, `[[x,y],…]` or flat `[x,y,…]`, smoothed with Catmull-Rom. Raster tools render with the same code as the browser
(`public/js/arttools.js`, via node-canvas in `lib/art-cli.js`). REST recipe without the CLI: POST an `image` with a PNG `data:` URL, or `text` objects with
`"fontFamily":"\"Courier New\", Courier, monospace"`.
Browser: drag to draw; ASCII click stamps one char, drag paints, Shift+click (or **Type text…**) asks for text to place.

## Flip book player
A `flipbook` object plays a sequence of board regions (`frames`) like a flip book: it shows exactly one frame at a time, the **whole frame
rect including its border** (+3 units margin), scaled up with the aspect ratio kept and letterboxed, inside its own box. The frames are rendered
live from the board by region, so redrawing what's inside a frame shows up in the player within about 0.5 s (ids don't matter).
Layout: a 28-unit dark **drag bar** on top (select / move / resize there), the frame view, then a 96-unit control strip:
**⏮** step back · **▶ Play / ⏸ Pause** (one toggle; turns blue while playing) · **⏭** step forward · **− N fps +** (1–24) · a **scrubber** · **Frame N of M** · **🔁 Loop**.
- **Sync**: the server keeps `{frame, playing, fps, loop, fbAt}`. Every viewer computes `frame(now) = frame + floor((serverNow − fbAt)·fps/1000)`
  (mod frame count when looping, clamped otherwise), so all screens flip together; late joiners land on the current frame. Every control
  click (from anyone, the CLI or the API) is broadcast as `{t:'flipbook', id, action, state, now}`. Stepping pauses.
- Patching `frame`/`playing`/`fps`/`loop`/`frames` with PATCH re-anchors the clock too, but prefer the endpoints below.
```
POST /api/flipbook                          {frames:[{x,y,w,h}]|framesFromTag, x, y, w?, h?, fps?, loop?, name?}
GET  /api/flipbook  |  /api/flipbook/:id    -> {id, frames, frame (0-based), playing, fps, loop, label:"Frame N of M"}
POST /api/flipbook/:id/(play|pause|toggle|stop|step|seek|fps|loop)   body {delta:±1} | {n: 1-based} or {frame: 0-based} | {fps} | {loop}
```
`:id` may be the name, or `default` (the one named `flipbook-player`, else the first flipbook).
```bash
wb fbstate                 # all players  ·  wb fbstate flipbook-player
wb fbplay   ·  wb fbpause  ·  wb fbtoggle  ·  wb fbstop      # [id] optional
wb fbstep +1  ·  wb fbstep -1  ·  wb fbseek 12 (1-based)  ·  wb fbfps 15  ·  wb fbloop off
wb fbadd '{"framesFromTag":"flipbook-backflip","x":100,"y":2400,"name":"flipbook-player"}'
```
Events show in `wb events` with `action:"flipbook"`.

### Flip book sequences (switcher)

A flip book can hold several named sequences: `sequences: [{name, frames:[{x,y,w,h},..]}]` plus `seq` (the active index). `frames` always holds the active sequence's rects, so plain-`frames` flip books and the REST/CLI controls above work unchanged. When `frames` matches no sequence, the dropdown shows "Custom frames".

- **Dropdown** (bottom row of the player's control bar, between "Frame N of M" and 🔁 Loop): one entry per sequence (`Name · N`) and then **+ Add sequence…**. Picking a sequence switches it for everyone (it's an ordinary synced object update), resets to frame 1 and pauses. The header ("flipbook-player · <sequence> · N frames"), the counter and the scrubber range all follow.
- **+ Add sequence…** asks for a name, then lets you drag a box around the frame rects on the board. The most common rect size inside the box wins, ordered top→bottom, left→right. If no rects are inside, or you click "Enter row numbers", you type `x0, y0, w, h, n, gap` instead. The new sequence becomes active. Esc cancels.
- CLI (the flip book id defaults to the `flipbook-player`; `--id <id|name>` for another):
```
wb fbseqs                                              # list (* = active)
wb fbaddseq 'Walk cycle' --row 100,2140,150,210,20,12   # x0,y0,w,h,n[,gap]  (gap default 12)
wb fbaddseq 'Name' --tag <tag>          # rects carrying a tag (most common size, rows then columns)
wb fbaddseq 'Name' --region x,y,w,h     # rects fully inside a board region
wb fbaddseq 'Name' --rects '[{"x":..,"y":..,"w":..,"h":..},..]'   # explicit, e.g. a 10x5 grid
     # add --switch to make it active now (resets to frame 1, paused); re-using a name replaces that sequence
wb fbseq 'Run cycle'              # switch (name, case-insensitive, or 1-based number)
wb fbdelseq 'Name'                      # remove a sequence entry (board objects are never touched)
```
- Raw API: `PATCH /api/objects/<id> {"sequences":[..], "seq":i, "frames":<seq i frames>, "frame":0, "playing":false}`.

### Animation mode (flip book studio — onion skin, timeline/holds, audio track, reference, notes, scrubbing)
Board mode keeps the **plain flip book player** (play / step / fps / scrub / loop / sequence) plus a small **🎬 Animate** button;
right-click a player → **🎬 Open in Animation mode**. Animation mode is a separate full-screen studio for ONE flip book
(`public/js/animmode-ui.js`), with its own URL: `/animate/<flipbookId>` (main board), `/b/<board>/animate/<flipbookId>`, or
`/?animate=<flipbookId>`. **← Back to board** / Esc / browser Back return to the board (viewport restored). The board chrome is hidden.
- **Stage** = the real board canvas zoomed onto the current frame (rest dimmed); it follows the frame as it changes and keeps your
  zoom/pan (wheel/pinch/space-drag; ⤢ Fit). The pen (markup layer) and art tools draw straight onto the frame; onion skins
  (prev red, next green) and the reference layer are a DOM overlay under the art (multiply), never on the board/exports/snapshots.
- **Top bar**: Back · title · ↶ ↷ · ⏮ ▶ ⏭ · 🔁 · speed · fps − + · ⤢ Fit · stroke/fill/width/font/opacity (moved in from the board top bar).
- **Side panel**: frame info · 🧅 onion (toggle, before/after 0–3, opacity) · 🎞 reference (toggle, opacity, start offset, upload video /
  images, URL, remove) · 📝 notes (all notes; click = jump to frame; ✎ edit; ✕ delete; textarea + "Pin note to frame N").
- **Timeline** (bottom): ＋ Frame (new empty rect in free space) · ⧉ Duplicate (copies the art in the frame; markup stays out) ·
  🗑 Remove (timeline only; art stays) · Hold − / + / typed number (applies to the whole selection); ruler drag = scrub (local preview,
  one seek on release); thumbnails: click = go, **Shift+click = select range, Ctrl/⌘+click = toggle** (selection is per browser,
  Esc clears it), drag = reorder (dragging a selected thumb moves the whole selected block; one undo step), drag right edge = hold
  (live total preview); 📝 = frame has notes. Right of the header: **total readout** `N frames · T ticks · S s @ fps [· 🔊 audio length]`.
- **Audio track** (timeline v1): side panel 🔊 section (⬆ Audio… / 🔗 URL… / ✕ Remove, Sound on/off, volume, "Starts at (s)")
  or drop an mp3/wav/m4a on the timeline. The waveform lane under the thumbnails is aligned to ticks (50 px/tick, like the thumbs);
  drag it sideways to slide the start (snaps to whole ticks; Shift = 0.01 s). Audio follows the shared clock (holds, fps, speed,
  loop; drift > 120 ms is re-seeked) on every client that has the flip book open in Animation mode; when paused, scrubbing / stepping
  plays a one-tick snippet locally. Mute + volume are shared (stored on the flip book). Board-mode players stay silent. If a browser
  blocks autoplay, the panel says so and the first click in the studio unlocks it.
- **Keys (studio only)**: Space play/pause · `,` `.` step · O onion · R reference · N note · Esc back to board (Shift+1 = fit frame).
- Same object + frames as the board: every edit is one undo step (undo works in either mode) and syncs live to all viewers.
- JS: `WBAnimMode.enter(id) / exit() / active()` (+ addFrame, duplicateFrame, deleteFrame, moveFrame, setHold, addNote, editNote, delNote, setRef,
  moveFrames(idxs, to), setHolds(idxs, h), select(idxs) / selection(), setAudio(patch|null), importAudio(file), totalText(), audio() = player state).
| prop | meaning |
|---|---|
| `frames[i].hold` | exposure length of drawing i in ticks (1–99, default 1, omitted when 1). Playback respects holds |
| `speed` | playback speed multiplier 0.25 / 0.5 / 0.75 / 1 / 1.5 / 2 (omitted when 1). 1 tick = 1/(fps·speed) s |
| `onion` | `{on, before 0–3, after 0–3, opacity 0–1}` previous frames tinted red, next frames green (Animation mode stage only) |
| `ref` | `{on, opacity, offset, kind:'video', src}` or `{kind:'images', images:[url per tick]}` — drawn faintly under the frame in the Animation mode stage **only**; never part of the board, frame export, snapshots or renders. Video time = tick/fps + offset (s); image list index = tick + offset |
| `notes` | `[{id, fr:{x,y,w,h}, text, by, at}]` — a note is pinned to its frame's rect, so it follows reorders |
| `audio` | `{src (/uploads/… mp3·wav·m4a), name, offset s (audio starts at tick offset·fps; may be negative = skip the intro), volume 0–1, muted}` — Animation mode only; `null` removes it. Audio time = tick/fps − offset |
```
GET    /api/flipbook/:id/notes                    -> {id, name, frames, notes:[{id, frame (1-based; null if its frame was removed), n (0-based; -1), text, by, at, rect}]}
POST   /api/flipbook/:id/notes  {n:1-based | frame:0-based, text}   -> 201 {note}
DELETE /api/flipbook/:id/notes/:noteId
POST   /api/flipbook/:id/speed  {speed}           (GET /api/flipbook/:id also reports speed, tick, holds/ticks, notes count, onion, ref)
wb fbnotes [id] [--json]  ·  wb fbnote [id] <n> 'text'  ·  wb fbdelnote [id] <noteId>  ·  wb fbspeed [id] 0.5
POST   /api/flipbook/:id/audio {src|url, offset?, nudge?, volume?, muted?, name?} | {remove:true}   (partial updates keep the rest;
                                a URL / data: src is downloaded into /uploads; upload a local file first with POST /api/upload, ≤300 MB)
POST   /api/flipbook/:id/move  {from (1-based), to (1-based), count?}     (block of `count` frames; it then starts at `to`)
POST   /api/flipbook/:id/hold  {n (1-based), hold 1–99, count?}
       (GET /api/flipbook/:id also reports ticks, duration, durationAtSpeed and audio)
wb fbaudio [id]                                     # show audio + total duration (--json)
wb fbaudio [id] beat.mp3 --offset 0.5 --volume 0.7  # attach (local file is uploaded; also URL or /uploads/...)
wb fbaudio [id] --nudge -0.1 | --offset 1.2 | --volume 0.4 | --mute | --unmute     ·  wb fbaudio [id] off
wb fbmove [id] 7 3      ·  wb fbmove [id] 3-5 10    # move frame / block (1-based; the block then starts at frame 10)
wb fbhold [id] 4 3      ·  wb fbhold [id] 3-5 2  ·  wb fbhold [id] all 1
```

### Layers in Animation mode (layers v1)
Each flip book can have a layer stack. The default is **Background, Character, Effects, Text**, ordered bottom → top. Every layer has visibility, lock, opacity and an optional **hold**, and all of it syncs live.
- **Data model:**
  - `fb.layers = [{id, name, base?, visible?:false, locked?, opacity?(<1), hold?, holdFrom:'x,y,w,h'}]` is ordered bottom → top. `fb.layerActive` is the active layer's id.
  - A drawing belongs to a layer through `obj.layer = <layerId>`. Untagged drawings, and tags this flip book doesn't know, belong to the **base** layer (★). There is exactly one base layer and it can't be deleted.
  - Frame rects are the "paper" and always sit under every layer. Pen markup is never tagged; it renders with the base layer and stays separate from art.
- **Migration:** a flip book without `layers` behaves exactly as before. *Set up layers* (or `wb fblayer <id> init`) creates the default stack, with **Character as base**, so every existing drawing lands on Character untouched. Frames render pixel-identically after init, and no object data changes.
- **Rendering:** the board player, snapshots and `WB.renderBoard` exports composite the visible layers bottom → top. Each layer's opacity is applied, and a held layer is drawn from its source frame. Hidden layers are skipped. In board mode they are still visible on the board canvas, because they are ordinary objects there.
- **Hold (📌):** the layer's drawings from one source frame (`holdFrom`, which is the current frame when you click 📌) show on every frame. Use it for a static background or a title card. In the studio, drawing on a held layer from any frame lands in the source frame.
- **Studio panel → 🗂️ Layers** (below Frame):
  - Each row reads `👁 🔒 name count 📌 ↑ ↓ ✕`. Click a row to make it active; double-click to rename.
  - Below the rows are the opacity slider, **＋ Layer**, an **Active layer / All layers** toggle and **⇢ Selection here**, which moves the selection to the active layer.
  - Tools draw on the active layer. Select, move and Ctrl+A only touch the active layer, unless **All layers** is on (unlocked layers only).
  - Drawing on a locked or hidden layer is refused with a toast.
  - Deleting a layer moves its drawings to the base layer.
```
GET  /api/flipbook/:id/layers            -> {id, name, frames, layers:[{id,name,base,visible,locked,opacity,hold,holdFrame,count}], active}
POST /api/flipbook/:id/layers {op, ...}  op = init | add {name, above|below} | rename {layer,to} | del {layer} | move {layer, to: up|down|top|bottom|# (1 = top)}
                                         | show|hide|lock|unlock {layer} | opacity {layer, opacity 0–1 or 0–100} | active {layer} | base {layer}
                                         | hold {layer, from (1-based frame, default current)} | unhold {layer} | assign {layer, ids:[...]} | off (back to a plain flip book; layer tags dropped, art never moved or deleted)
   (`layer` = id or name; GET /api/flipbook/:id also reports layers + layerActive)
wb fblayers [id] [--json]                           # top → bottom, ▶ active, ★ base, 📌 held
wb fblayer [id] init                                # default stack, existing art → Character
wb fblayer [id] add FX --above Character  ·  rename FX Glow  ·  del Glow  ·  move Text top  ·  move Effects 2
wb fblayer [id] hide|show|lock|unlock Character  ·  opacity Effects 60  ·  active Text  ·  base Character
wb fblayer [id] hold Background --from 1  ·  unhold Background  ·  assign Effects o_ab12 o_cd34  ·  off
```
- To draw on a layer from the CLI or API, create the object with `layer: <layerId>`, or assign it afterwards. Patching `layer: null` puts the object back on the base layer.

### 🎬 Animate button (main board toolbar)
The **🎬 Animate** button sits next to **Video** in the top toolbar. It opens Animation mode for:
1. the **selected** flip book, or the one whose frames hold the selected drawing;
2. otherwise the **most recently edited** flip book on the current board (`updatedAt`);
3. on a board with no flip book, it shows a hint toast instead (make one with `wb fbadd`).

### Arrowheads
- Arrow and line heads are bigger: the head length is `max(18, strokeWidth·4.5)` board units (it was `max(10, sw·3.5)`).
- Heads never shrink below **12 screen px**, even when zoomed out (`WB.ARROW_MIN_PX`). They are capped at **45 % of the line length** (`WB.ARROW_MAX_FRAC`), and the line ends under the head.
- This is a pure rendering change: no stored data changes, and existing arrows get the new look. Exports at scale 1 match the 100 % view.

## Background removal

Cuts the subject out of an image (rembg, `bria-rmbg` model; optional: needs Python + `pip install rembg onnxruntime pillow` and `REMBG_PYTHON=/path/to/python`) and adds the result as a **new** image object; the original is never modified.

- CLI: `wb removebg <image id|name>` → prints the new object (`id`, `x/y/w/h`, `src`).
- REST: `POST /api/removebg {"id":"<image id|name>"}` → `201 {ok, id, object}`. The request waits for the job: the first run loads the model (~30–60 s); later runs take ~30 s per new image, and a repeat on the same image file is instant (cached). Use a long client timeout (`curl --max-time 300`). Jobs run one at a time in a child process (`lib/removebg.py`), so the server stays responsive while they run.
- Source: `/uploads/…` files are used directly. http(s)/data: srcs are downloaded or stored first. Output: `data/uploads/<hash>-nobg.png`, cropped to the subject's bounding box plus 10 px padding.
- Placement: same board scale as the source, top aligned with the subject, 24 px to the right of the source, and nudged further right until it overlaps nothing. The new object has `tags:["nobg"]`, `nobgOf:"<source id>"`, and `name:"<source name>-nobg"` when the source has a name.
- Errors: `404` unknown id or missing file, `400` not an image, `500/504` rembg failure or timeout (the error says why).
- Humans: select exactly one image, then click **✂ BG** at the bottom of the left toolbar. While it runs the button shows "working…", and a toast reports success or the error.

## Hybrid cursor tool (browser, default)

The toolbar's first button **✥ Hybrid** (key **G**) is the default tool on load, and Esc / finishing a new text box return to it. It combines pan and select:
- Drag on empty canvas pans (grab → grabbing cursor). This is a local viewport change only and sends no ops. A click on empty canvas without dragging deselects.
- Hovering an object shows the move cursor. Click selects it, drag moves it (synced as usual), handles resize/rotate, and double-click edits text.
- Shift+drag on empty canvas draws the rubber band for multi-select.
- **Locked** objects act as background: a drag pans, and a click selects them (so you can still unlock them).
- ➚ Select (V) and ✋ Hand (H) are unchanged. Wheel, pinch, keys, Space/middle-drag, and the video and flip book overlays behave as with Select.
- Code: `hybrid*` helpers and the `mousedown` capture in `public/js/app.js` (pan/zoom section).

## Markup layer: pen strokes (browser + CLI)

- **Markup** means pen or highlighter strokes, stored as `path` objects with `markup:true`, `by:<viewer name>` and `byKey:<per-browser key>`. Everything else counts as **art**. Markup strokes are ordinary synced objects.
- **Pen palette:** next to ✎ there are 5 swatches: black `#222222`, red `#e53935`, blue `#1e66f5`, green `#2e9d43` and magenta `#d81b9c`. Clicking a swatch picks the pen with that colour. Keys 1–5 change the colour while the pen is active. The colour is remembered per browser (`localStorage wb-pen-color`) and the ✎ button is underlined in it. Press G to go back to ✥ hybrid.
- **Deleting one stroke:** with ✥ hybrid, click a stroke, then press Delete.
- **✂ Markup scissors (Shift+E):** cut or erase parts of markup strokes only. `isMarkup()` in app.js skips every non-markup path (anything carrying a tag other than `highlighter`, anything with a name, anything created by an agent/API call). Pieces of a flagged stroke stay `markup:true`.
- **🧹 Clear marks:** the bar offers "Mine (n)" (this browser's `byKey`, or the author name for strokes without a key), "All markup (n)" or Cancel. It only deletes objects with `markup:true`, and Ctrl+Z undoes it.
- **👁 Hide marks:** a local, view-only toggle that sends no ops. Picking the pen, the highlighter or the scissors shows the marks again.
- **No whole-object eraser.** The ⌫ eraser was removed because it deleted artwork. The E key does nothing, and `setTool('eraser')` redirects to the scissors. Delete art only on purpose: select it and press Delete, or use `wb del`.
- **CLI** (client-side, no server endpoint): `wb marks [author]` lists markup counts. `wb clearmarks [--all | --by NAME | --key K] [--dry]` deletes markup only. With no flag it removes strokes by this actor (`WB_ACTOR`, default Bot). Before deleting, it saves the strokes' JSON to `data/markup-clear-log/`.

## Zoom & performance notes (browser)

- Plain mouse wheel / trackpad scroll zooms at the cursor (~16 % per notch). Shift+wheel, sideways scroll, Space-drag, middle-drag and the ✋ tool pan. Pinch zooms.
- The top bar has − / 100 % (reset) / + and a log-scale zoom slider (5 %–2000 %, zooms around the viewport centre). Keys: `+`/`=` in, `-`/`_` out, `0` = 100 %, Shift+1 = fit. They're ignored while typing.
- Big boards: while you drag, scale or rotate, the rest of the board is drawn from a snapshot, so only the moved objects re-render. Object caches are sized to what is on screen. Drag previews go out at ≤25 Hz, and the final position is sent on drop.

## Reconnect behaviour (browser)

If the server restarts or the network drops, the page stays usable. The status dot turns grey and the browser retries with backoff (0.5 s→5 s, immediately when the tab becomes visible or comes back online). Edits made meanwhile are queued and sent after it reconnects. On reconnect the board is resynced by diffing against the server state. A create the server rejects (e.g. a bad image) shows "⚠ Couldn't add image: …" and the placeholder is removed.

## Seeing the board
The snapshot is rendered server-side in headless Chrome with **the same Fabric.js renderer the UI uses**, so it
matches what humans see, images and freehand included, even when no browser is open. By default it fits to
content with 40 units of padding. Add `grid=1` to get labeled gridlines every 100 units, which helps with picking coordinates.
```
wb snap /tmp/b.png grid=1          # then look at the image
wb snap /tmp/z.png 'x=0&y=0&w=600&h=400&scale=2'
```

## Watching what humans do
Remember the `seq` from your last call, then poll `wb events <seq>` to get human creates, updates (with the changed props), deletes, and clears.
A drag only logs once (on release). Optional: start the server with `WEBHOOK_URL=…` set and it will POST
`{summary, counts, actors, events}` about 1.5 s after a human stops editing.

## Tips
- **Name everything** you plan to touch again: `piece-e2`, `sq-e4`, `label-1`. Tag groups (`"tags":["piece"]`) and query
  them with `wb board tag=piece`. After a chess move, rename it: `wb set piece-e2 '{"name":"piece-e4"}'`.
- To center text in a cell: `w` = cell width, `"textAlign":"center"`, `y = cellY + (cellH - fontSize*1.16)/2`.
- There's no grouping. To move several things together, use one batch PATCH with the same `animate` (they glide in sync).
- Lock background things (board squares, frames) with `"locked":true` so humans don't drag them by accident.
- Batch creates (`wb add '[…]'`) are much faster than one call per object, since a 64-square board is a single request.
- Chess glyphs ♔♕♖♗♘♙ ♚♛♜♝♞♟ render fine (DejaVu Sans on the server). For solid white pieces use the filled glyphs
  with `"fill":"#fff","stroke":"#000","strokeWidth":1.5`.
- Pass `animate` when you want the human to notice a move (try 400–1500 ms). Leave it off for setup — for bulk work use `wb --fast ops -` (see "Fast path").
- Check your work with a snapshot after big edits. It's cheap (~50–300 ms).

## Example: tiny chess setup + move
```bash
S=60; X0=100; Y0=100
# squares (64) in one call: build JSON with node/python, then: wb add @/tmp/board.json
wb add '{"type":"text","name":"piece-e2","text":"♙","x":340,"y":'$((Y0+6*S+2))',"w":60,"fontSize":48,"textAlign":"center"}'
wb move piece-e2 340 $((Y0+4*S+2)) 900      # e2 -> e4, glides
wb set piece-e2 '{"name":"piece-e4"}'
wb snap /tmp/chess.png
```

## Running the server
`npm start` runs the server (`node server.js`). State lives in `data/board.json` (main board), `data/boards/<id>/` (other boards), `data/versions/` and images/videos in `data/uploads/`; the access key is `data/wb.key`.
Environment: `PORT` (4310) · `HOST` (127.0.0.1) · `WB_KEY` · `WB_KEY_FILE` · `WB_REQUIRE_KEY_FOR_VIEW=1` · `WB_ALLOW_PRIVATE_FETCH=1` · `WB_MAIN_BOARD_NAME` · `WEBHOOK_URL` · `REMBG_PYTHON` · `CHROME_PATH` · `WB_BACKUP_DIRS`.

## Boards, File menu, save & versions
- **Main board**: `/` (bare URL) is the main board, stored at `data/board.json`. Every existing route (`/api/board`, `/api/objects…`, `/api/snapshot.png`, …) and every `wb` command without `--board` targets it exactly as before.
- **Other boards** live in `data/boards/<id>/board.json` + `meta.json` (name, created, updated, source). Main-board metadata (its display name) is in `data/boards/_default.meta.json`. Each board has its own realtime room and link: `<base url>/b/<id>`.
- **Board-scoped API**: prefix any route with `/b/<id>` (e.g. `GET /b/<id>/api/board`, `POST /b/<id>/api/objects`), or add `?board=<id>`, or send the header `X-Board: <id>`. WebSocket: `/ws?board=<id>`. Uploads (`/uploads/*`) are shared by all boards.
- **CLI**: `wb --board <id> <cmd> …` or `WB_BOARD=<id> wb <cmd> …` (helper CLIs such as art, fbseq and marks follow automatically). New commands: `wb boards`, `wb newboard '<name>' [--from-version <vid>|--from-backup <bk-id>|--from-board <id>]`, `wb [--board id] rename '<name>'`, `wb [--board id] save ['label']`, `wb [--board id] versions [all]`, `wb backups`, `wb [--board id] link`.
- **Board API**: `GET /api/boards` (list: id, name, updated, objects, url) · `POST /api/boards {name, from?:{type:'board'|'version'|'backup', id}}` creates an empty board or a COPY · `GET/PATCH /api/boards/:id {name}` (rename = metadata only) · `DELETE /api/boards/:id` **soft-deletes** a non-default board (moves `data/boards/<id>/` + `data/versions/<id>/` into `data/trash/<id>-<timestamp>/`, copies referenced `/uploads/` into the trash folder, does **not** `rm` live files; broadcasts `{t:'board-deleted'}` and closes that board's sockets). The main/`default` board always returns **403**. · `GET /api/boards/trash` lists trash · `POST /api/boards/trash {trashId}` restores a trashed board (409 if the live id already exists again).
- **Delete UI (File menu)**: **File ▾ → Delete this board…** (disabled on the main board) and a 🗑 button per row in **File ▾ → Open…**. Both show a confirm dialog that names the board. After deleting the board you're on, the browser goes back to `/`.
- **Trash layout**: `data/trash/<boardId>-<YYYYMMDD-HHMMSS-mmm>/{trash.json, board/, versions?/, uploads?/}`. Restore puts `board/` and `versions/` back and re-copies any missing shared uploads.
- **Save**: `POST [/b/<id>]/api/save {label?}` writes the board to disk now and writes a version snapshot `data/versions/<board>/<YYYYMMDD-HHMMSS-mmm>.json` (`{version:{…}, objects, seq}`). The newest 50 versions per board are kept; only `data/versions/<board>/` is ever pruned. The `backups/` folders are never touched.
- **Versions & backups (read-only)**: `GET /api/versions[?all=1]`, `GET /api/backups` (scans `backups/*/board.json` and `backups/*/data/board.json` under the install dir, plus any dirs in `WB_BACKUP_DIRS`), `GET /api/history/<id>/snapshot.png?max=480` gives a preview. A version or backup can only be opened as a NEW board (`POST /api/boards` with `from`). There is deliberately no "restore over current".
- **UI**: the **File ▾** button at the far left of the top bar has New board…, Open…, Save (Ctrl+S), Save as version… (Ctrl+Shift+S), Recent boards (localStorage `wb-recent-boards`), Copy board link, Rename board…, Delete this board… (non-main only), Export selection as PNG (plain or transparent). **Open…** lists every board with Open ↗ and 🗑 Delete. Right-clicking the canvas offers selection PNG export. The current board's name shows next to the button.
- **Pen palette**: shown only while the pen is active (✎ or P). Picking a colour (click or keys 1–5) fades it out and the pen stays active. Click ✎ again to reopen it. Any other tool hides it. The colour persists in localStorage `wb-pen-color`.

## Lasso select & connected drawing (browser)
- **Lasso tool (◌ / `S`)**: toolbar button next to Select (➚ / `V`). Drag a freehand dashed loop; on release, every **unlocked, visible** object whose **center** is inside the polygon, or a **majority (≥3) of its AABB corners**, is selected (tiny ≤12×12 shapes count if any corner is inside). **Shift+lasso** adds to the current selection. Result is a normal Fabric `ActiveSelection` (Delete/Backspace, move, export-selection, right-click all work).
- **Alt+drag** while in **Select** or **Hybrid** also lassos (no need to switch tools). Hybrid still pans on empty canvas without Alt; Shift+drag stays box-select.
- **Select connected drawing** (auto-outline): **Alt+double-click** an object, or right-click → **⬡ Select connected drawing**, or **File ▾ → Select connected drawing** (needs a current selection). Grows transitively to every unlocked, visible object whose bounding boxes **touch or overlap within ~10 board units**. Locked objects (e.g. chess squares) are never included. Toast shows the count; selection border flashes briefly.
- Hint bar (`#hint`) and Hybrid/Lasso tooltips mention the new shortcuts. Client-only — no server restart required.

## Right-click Delete (browser)
- Right-clicking **any** object (image, stroke, text, shape, video player incl. its picture, flip book player) adds **🗑 Delete <name or type>** under the existing right-click items. If several objects are selected and you right-click one of them, it offers **Delete N selected** (locked ones are kept). A locked object shows a disabled **🔒 Locked – <name>** item instead. Empty canvas shows no Delete item.
- It goes through `commitDelete`, so **Ctrl+Z** brings it back. A toast says "Deleted <name> · Ctrl+Z undoes". A right-click never selects anything or starts or stops playback.
- Target = the video or flip book overlay under the pointer, else the topmost visible object at that board point (`WBApp.hitTest`). Code: `deleteItem`/`objectAt` in `public/js/filemenu.js`.
- YouTube/Vimeo iframes swallow right-clicks, so a transparent `.wbv-shield` covers the picture (not the bottom 48-unit control strip) and catches them. A left press on the shield does what clicking the picture does (toggle play/pause, synced as usual), then lets the real player have the pointer for 1.5 s (double-click, overlays) and re-arms. Seek bar, volume and settings in the bottom strip are untouched. HTML5 `<video>` players and flip books need no shield.
