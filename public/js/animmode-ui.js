/* Animation mode: a dedicated studio view for ONE flip book (board mode keeps the plain player + a 🎬 Animate button).
   Deep links: /animate/<flipbookId> (main board) · /b/<board>/animate/<flipbookId> · or ?animate=<flipbookId>.
   The stage IS the live board canvas, zoomed onto the current frame (everything else is dimmed by a mask), so the
   pen (markup layer, as on the board) and the art tools draw straight onto that frame; wheel/pinch/space-drag zoom
   and pan the stage, and the stage follows the frame as it changes (keeping your zoom). Under the frame (multiply
   blend, DOM only – never on the board, in snapshots or in exports): the reference layer and onion skins.
   Everything edited here is the same flip book object + frame rects as on the board (WebSocket-synced, undoable):
     frames[i].hold, speed, fps, loop, onion {on,before,after,opacity}, ref {on,opacity,offset,kind,src|images}, notes []
   Uses window.WBFlip (frame cache, tint, drawRef, act) and window.WBApp (ops, undo, viewport). */
(function () {
  'use strict';
  const app = window.WBApp, FL = window.WBFlip;
  if (!app || !FL || !window.WB || !app.record || !app.setView) { console.warn('animmode: app hooks missing'); return; }
  const canvas = app.canvas, objs = app.objs, $ = (s, r) => (r || document).querySelector(s);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const now = () => (app.serverNow ? app.serverNow() : Date.now());
  const dpr = () => window.devicePixelRatio || 1;
  const mk = (tag, cls, txt, title) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; if (title) e.title = title; return e; };
  const U = 50;   // timeline pixels per tick
  const ONION_DEF = { on: false, before: 1, after: 1, opacity: 0.5 }, REF_DEF = { on: true, opacity: 0.3, offset: 0 };
  const BOARD = window.WB_BOARD || 'default';
  const boardPath = () => (BOARD === 'default' ? '/' : '/b/' + encodeURIComponent(BOARD));
  const animPath = (id) => (BOARD === 'default' ? '' : '/b/' + encodeURIComponent(BOARD)) + '/animate/' + encodeURIComponent(id);
  function idFromUrl() {
    const m = /\/animate\/([^/]+)\/?$/.exec(location.pathname);
    try { if (m) return decodeURIComponent(m[1]); return new URLSearchParams(location.search).get('animate') || null; } catch (e) { return null; }
  }
  let active = null;

  /* ================= studio DOM ================= */
  const S = mk('div', 'wbs'); S.id = 'animStudio'; S.hidden = true;
  // top bar: back · title · undo/redo · transport · fps · fit · (pen/art style controls are moved in here while open)
  const top = mk('div', 'wbs-top');
  const bBack = mk('button', 'wbs-back', '← Back to board', 'Back to the board (Esc)');
  const title = mk('span', 'wbs-title', 'Flip book');
  const bUndo = mk('button', 'wbs-undo', '↶', 'Undo (Ctrl+Z)'), bRedo = mk('button', 'wbs-redo', '↷', 'Redo (Ctrl+Y)');
  const bPrev = mk('button', 'wbs-prev', '⏮', 'Previous frame ( , )'), bPlay = mk('button', 'wbs-play', '▶ Play', 'Play / pause (Space) – synced'), bNext = mk('button', 'wbs-next', '⏭', 'Next frame ( . )');
  const bLoop = mk('button', 'wbs-loop wbs-tog', '🔁', 'Loop on/off');
  const selSpeed = mk('select', 'wbs-speed', null, 'Playback speed (× fps)');
  for (const s of WB.FLIP_SPEEDS) { const op = mk('option', null, s + '×'); op.value = String(s); selSpeed.appendChild(op); }
  const bSlow = mk('button', 'wbs-slow', '−', 'Slower (fps)'), fpsLbl = mk('span', 'wbs-fps', '10 fps'), bFast = mk('button', 'wbs-fast', '+', 'Faster (fps)');
  const bFit = mk('button', 'wbs-fit', '⤢ Fit', 'Fit the frame to the stage');
  const styleSlot = mk('span', 'wbs-style');
  const info = mk('span', 'wbs-info', '');
  const sep = () => mk('span', 'wbs-sep');
  top.append(bBack, title, sep(), bUndo, bRedo, sep(), bPrev, bPlay, bNext, bLoop, selSpeed, sep(), bSlow, fpsLbl, bFast, sep(), bFit, sep(), styleSlot, mk('span', 'wbs-flex'), info);
  // side panel: frame info · onion · reference · notes
  const side = mk('div', 'wbs-side');
  const sec = (h) => { const d = mk('div', 'wbs-sec'); d.appendChild(mk('div', 'wbs-h', h)); side.appendChild(d); return d; };
  const sFrame = sec('🖼 Frame'); const finfo = mk('div', 'wbs-finfo'); sFrame.appendChild(finfo);
  const sOnion = sec('🧅 Onion skin');
  const bOnion = mk('button', 'wbs-onion wbs-tog', 'Onion skin off', 'Toggle onion skin (O): previous frames red, next frames green');
  const selBefore = mk('select', 'wbs-ob', null, 'Previous frames shown (red)'), selAfter = mk('select', 'wbs-oa', null, 'Next frames shown (green)');
  for (const s of [selBefore, selAfter]) for (let k = 0; k <= 3; k++) { const op = mk('option', null, String(k)); op.value = String(k); s.appendChild(op); }
  const rngOnion = mk('input', 'wbs-oop', null, 'Onion skin opacity'); rngOnion.type = 'range'; rngOnion.min = 5; rngOnion.max = 100;
  const row = (...els) => { const r = mk('div', 'wbs-row'); r.append(...els); return r; };
  const lab = (t, el) => { const l = mk('label', 'wbs-l'); l.append(document.createTextNode(t + ' '), el); return l; };
  sOnion.append(row(bOnion), row(lab('◀ before', selBefore), lab('after ▶', selAfter)), row(lab('Opacity', rngOnion)));
  const sRef = sec('🎞 Reference layer');
  const bRef = mk('button', 'wbs-ref wbs-tog', 'Reference off', 'Toggle the reference layer (R) – shown faintly under the frame, never exported');
  const rngRef = mk('input', 'wbs-rop', null, 'Reference opacity'); rngRef.type = 'range'; rngRef.min = 5; rngRef.max = 100;
  const refStat = mk('div', 'wbs-dim wbs-refstat', 'Nothing attached.');
  const refOff = mk('input', 'wbs-roff', null, 'Start offset'); refOff.type = 'number'; refOff.step = '0.1';
  const offLab = lab('Start offset', refOff);
  const bUpV = mk('button', 'wbs-upv', '⬆ Video…', 'Upload a reference video'), bUpI = mk('button', 'wbs-upi', '⬆ Images…', 'Upload an image sequence (one image per frame tick, sorted by file name)');
  const bUrl = mk('button', 'wbs-url', '🔗 URL…', 'A video URL, or image URLs (one per tick)'), bRefDel = mk('button', 'wbs-refdel', '✕ Remove', 'Remove the reference');
  sRef.append(row(bRef), row(lab('Opacity', rngRef)), refStat, row(offLab), row(bUpV, bUpI, bUrl), row(bRefDel));
  // 🔊 audio track (timeline v1): o.audio = {src, name, offset (s), volume 0–1, muted, dur}; audio time = tick / fps − offset
  const sAud = sec('🔊 Audio track');
  const bAudMute = mk('button', 'wbs-amute wbs-tog', 'No audio', 'Mute / unmute the audio track (synced for everyone)');
  const rngVol = mk('input', 'wbs-avol', null, 'Audio volume (synced)'); rngVol.type = 'range'; rngVol.min = 0; rngVol.max = 100;
  const audStat = mk('div', 'wbs-dim wbs-astat', '');
  const audOff = mk('input', 'wbs-aoff', null, 'Where the audio starts on the timeline, in seconds (negative = trim its beginning). Or drag the waveform.'); audOff.type = 'number'; audOff.step = '0.01';
  const audOffLab = lab('Starts at (s)', audOff);
  const bAudUp = mk('button', 'wbs-aup', '⬆ Audio…', 'Import an audio file (mp3 / wav / m4a) – or drop one on the timeline');
  const bAudUrl = mk('button', 'wbs-aurl', '🔗 URL…', 'An audio URL (.mp3 / .wav / .m4a) or /uploads/...'), bAudDel = mk('button', 'wbs-adel', '✕ Remove', 'Remove the audio track');
  sAud.append(row(bAudMute), row(lab('Volume', rngVol)), audStat, row(audOffLab), row(bAudUp, bAudUrl), row(bAudDel));
  const sNotes = sec('📝 Notes');
  side.appendChild(sAud);   // audio section goes last so the existing sections (incl. Notes) keep their place
  const noteIn = mk('textarea', 'wbs-note-in'); noteIn.rows = 2; noteIn.placeholder = 'Note for this frame… (N)';
  const bNoteAdd = mk('button', 'wbs-note-add', 'Pin note to frame 1');
  const notesList = mk('div', 'wbs-notes');
  sNotes.append(noteIn, row(bNoteAdd), notesList);
  // bottom: timeline header (add / duplicate / remove / hold) + strip (ruler scrub, thumbnails, playhead)
  const bottom = mk('div', 'wbs-bottom');
  const th = mk('div', 'wbs-row wbs-tlh');
  const bAdd = mk('button', 'wbs-add', '＋ Frame', 'Add an empty frame after the current one (new rect in free board space)');
  const bDup = mk('button', 'wbs-dup', '⧉ Duplicate', 'Duplicate the current frame (its drawing is copied next to it)');
  const bDel = mk('button', 'wbs-del', '🗑 Remove', 'Remove the current frame from the timeline (the drawing stays on the board)');
  const bHoldM = mk('button', 'wbs-holdm', '−', 'Shorter hold'), holdLbl = mk('span', 'wbs-hold', 'Hold 1', 'How many ticks this drawing is shown – or drag a thumbnail’s right edge'), bHoldP = mk('button', 'wbs-holdp', '+', 'Longer hold');
  const holdIn = mk('input', 'wbs-hold-in', null, 'Type a hold length in frames (ticks), Enter to apply – applies to every selected frame'); holdIn.type = 'number'; holdIn.min = 1; holdIn.max = 99; holdIn.step = 1;
  const selInfo = mk('span', 'wbs-dim wbs-selinfo', '', 'Shift+click a thumbnail = select a range · Ctrl/⌘+click = add/remove · drag a selected thumbnail to move them all · Esc clears');
  const tlInfo = mk('span', 'wbs-dim wbs-total', '');
  th.append(bAdd, bDup, bDel, sep(), bHoldM, holdLbl, bHoldP, holdIn, sep(), selInfo, mk('span', 'wbs-flex'), tlInfo);
  const strip = mk('div', 'wbs-strip');
  const ruler = mk('div', 'wbs-ruler', null, 'Drag to scrub'), thumbs = mk('div', 'wbs-thumbs'), head = mk('div', 'wbs-head');
  const lane = mk('div', 'wbs-alane', null, 'Audio track – drag to slide its start (Shift = fine, no snapping) · drop an audio file here');
  const laneCv = mk('canvas', 'wbs-awave'), laneHint = mk('span', 'wbs-ahint', '🔊 Drop an mp3 / wav / m4a here (or ⬆ Audio… in the side panel)');
  lane.append(laneCv, laneHint);
  strip.append(ruler, thumbs, lane, head);
  bottom.append(th, strip);
  S.append(top, side, bottom);
  document.body.appendChild(S);
  for (const ev of ['mousedown', 'pointerdown', 'touchstart', 'dblclick', 'contextmenu']) S.addEventListener(ev, (e) => e.stopPropagation());
  S.addEventListener('keydown', (e) => { const inp = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName); if (inp && e.key === 'Escape') { e.target.blur(); e.stopPropagation(); e.preventDefault(); return; } if (inp && !(e.ctrlKey || e.metaKey)) e.stopPropagation(); });
  const blurSoon = (el) => setTimeout(() => el.blur(), 0);
  // stage layers: dim mask around the frame (above the canvas) + onion/reference overlay (between lower and upper canvas)
  const stageEl = $('#stage');
  const mask = mk('div', 'wbs-mask'); mask.hidden = true; stageEl.insertBefore(mask, $('#cursors'));
  const ov = mk('canvas', 'wbs-layers'); ov.hidden = true; canvas.wrapperEl.insertBefore(ov, canvas.upperCanvasEl);

  /* ================= helpers ================= */
  const O = () => (active && objs[active] && objs[active].type === 'flipbook' ? objs[active] : null);
  const ctl = () => FL.ctls[active];
  const onionOf = (o) => Object.assign({}, ONION_DEF, o.onion || {});
  const refOf = (o) => (o.ref ? Object.assign({}, REF_DEF, o.ref) : null);
  let scrub = null, drag = null, key = '', notesKey = '', editing = null;
  const curIdx = (o) => (scrub ? scrub.frame : WB.flipbookFrame(o, now()));
  const curTick = (o) => (scrub ? scrub.tick : WB.flipbookTick(o, now()));
  function patchFor(o, frames, extra) {   // frames edits also update the active sequence so it stays matched
    const p = Object.assign({ id: o.id }, extra || {});
    if (frames) {
      p.frames = frames;
      const si = WB.flipbookSeqIndex(o), seqs = WB.flipbookSeqs(o);
      if (si >= 0 && Array.isArray(o.sequences)) { const raw = o.sequences.indexOf(seqs[si]); if (raw >= 0) { p.sequences = clone(o.sequences); p.sequences[raw] = Object.assign({}, p.sequences[raw], { frames: clone(frames) }); } }
    }
    return p;
  }
  function commit(p) { app.commitUpdate([p]); const c = ctl(); if (c) c.refreshCache(false); key = ''; notesKey = ''; }
  function setProp(k, v) { const o = O(); if (o) commit({ id: o.id, [k]: v }); }
  const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  function freeSpot(fr) {   // a free board spot for a new frame: right of `fr` on its row, then rows below; never overlaps anything
    const gap = 12, list = Object.values(objs).map((o) => WB.box(o));
    const free = (r) => !list.some((b) => hit(b, { x: r.x - 4, y: r.y - 4, w: r.w + 8, h: r.h + 8 }));
    for (let rw = 0; rw < 40; rw++) for (let k = 1; k <= 60; k++) { const r = { x: Math.round(fr.x + k * (fr.w + gap)), y: Math.round(fr.y + rw * (fr.h + gap)), w: fr.w, h: fr.h }; if (free(r)) return r; }
    return { x: Math.round(fr.x), y: Math.round(fr.y + 60 * (fr.h + gap)), w: fr.w, h: fr.h };
  }
  const frameRectObj = (f) => Object.values(objs).find((x) => x.type === 'rect' && Math.abs(x.x - f.x) < 1 && Math.abs(x.y - f.y) < 1 && Math.abs(x.w - f.w) < 1 && Math.abs(x.h - f.h) < 1);

  /* ================= timeline edits (each = one undo step) ================= */
  function multi(created, p) {   // create objects + update the flip book as ONE undo step
    const o = objs[p.id];
    const before = { id: p.id }; for (const k of Object.keys(p)) if (k !== 'id') before[k] = o[k] === undefined ? null : clone(o[k]);
    if (created.length) app.doOp({ kind: 'create', objects: clone(created) });
    app.doOp({ kind: 'update', patches: [clone(p)] });
    const undo = [{ kind: 'update', patches: [before] }]; if (created.length) undo.push({ kind: 'delete', ids: created.map((x) => x.id) });
    const redo = []; if (created.length) redo.push({ kind: 'create', objects: clone(created) }); redo.push({ kind: 'update', patches: [clone(p)] });
    app.record({ undo, redo });
    key = ''; const c = ctl(); if (c) setTimeout(() => c.refreshCache(false), 50);
  }
  function addFrame() {
    const o = O(); if (!o) return;
    const i = o.frames.length ? curIdx(o) : -1, src = o.frames[i] || { x: o.x + o.w + 40, y: o.y, w: 220, h: 170 };
    const r = o.frames.length ? freeSpot(src) : freeSpot({ x: src.x - src.w - 12, y: src.y, w: src.w, h: src.h });
    const so = o.frames.length && frameRectObj(src);
    const rect = app.base('rect', { x: r.x, y: r.y, w: r.w, h: r.h, opacity: 1, stroke: so ? so.stroke : '#333333', strokeWidth: so ? so.strokeWidth : 2, fill: so ? so.fill : '#ffffff', tags: ['fb-frame'] });
    const frames = clone(o.frames); frames.splice(i + 1, 0, { x: r.x, y: r.y, w: r.w, h: r.h });
    multi([rect], patchFor(o, frames, { frame: i + 1, playing: false }));
    app.toast(`＋ Frame ${i + 2} added`, 1200);
  }
  function duplicateFrame() {
    const o = O(); if (!o || !o.frames.length) return;
    const i = curIdx(o), src = o.frames[i], r = freeSpot(src), dx = r.x - src.x, dy = r.y - src.y;
    const inside = Object.values(objs).filter((x) => {
      if (x.type === 'flipbook' || x.type === 'video' || x.markup === true) return false;   // pen markup stays on its own layer
      const b = WB.box(x), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      return cx >= src.x && cx <= src.x + src.w && cy >= src.y && cy <= src.y + src.h;
    }).sort((a, b) => (a.z || 0) - (b.z || 0));
    const map = {}; inside.forEach((x) => (map[x.id] = app.rid()));
    let z = app.nextZ();
    const copies = inside.map((x) => {
      const c = clone(x); c.id = map[x.id]; c.z = z++; c.locked = false; delete c.name;
      if (x.name) c.name = x.name + '-copy';
      if (!(c.tags || []).length) c.tags = ['fb-dup'];
      if (WB.isLine(c)) { c.x1 += dx; c.y1 += dy; c.x2 += dx; c.y2 += dy; Object.assign(c, WB.lineBox(c)); c.fromId = map[x.fromId] || null; c.toId = map[x.toId] || null; }
      else { c.x += dx; c.y += dy; }
      return c;
    });
    const frames = clone(o.frames), nf = { x: r.x, y: r.y, w: src.w, h: src.h }; if (src.hold > 1) nf.hold = src.hold;
    frames.splice(i + 1, 0, nf);
    multi(copies, patchFor(o, frames, { frame: i + 1, playing: false }));
    app.toast(`⧉ Frame ${i + 1} duplicated → frame ${i + 2}`, 1400);
  }
  function deleteFrame() {
    const o = O(); if (!o) return;
    if (o.frames.length <= 1) { app.toast('A flip book needs at least one frame', 1500); return; }
    const i = curIdx(o), frames = clone(o.frames); frames.splice(i, 1);
    commit(patchFor(o, frames, { frame: Math.min(i, frames.length - 1), playing: false }));
    app.toast(`🗑 Frame ${i + 1} removed from the timeline (drawing kept on the board)`, 1600);
  }
  function moveFrame(from, to) { moveFrames([from], to); }
  // timeline v1: move a set of frames (multi-selection) as one block so it starts at index `to` of the result – one undo step
  function moveFrames(idxs, to) {
    const o = O(); if (!o) return false;
    idxs = [...new Set(idxs)].filter((i) => i >= 0 && i < o.frames.length).sort((a, b) => a - b); if (!idxs.length) return false;
    const set = new Set(idxs), block = idxs.map((i) => o.frames[i]), rest = o.frames.filter((_, i) => !set.has(i));
    to = Math.max(0, Math.min(rest.length, Math.round(to)));
    const frames = clone(rest); frames.splice(to, 0, ...clone(block));
    if (JSON.stringify(frames) === JSON.stringify(o.frames)) return false;
    commit(patchFor(o, frames, { frame: to, playing: false }));
    app.toast(idxs.length > 1 ? `↔ ${idxs.length} frames moved to ${to + 1}–${to + idxs.length} · Ctrl+Z undoes` : `↔ Frame ${idxs[0] + 1} → ${to + 1} · Ctrl+Z undoes`, 1400);
    return true;
  }
  function setHold(i, h) { setHolds([i], h); }
  function setHolds(idxs, h) {   // one undo step for every frame in idxs
    const o = O(); if (!o) return false;
    h = Math.max(1, Math.min(WB.FLIP_HOLD_MAX, Math.round(+h || 1)));
    idxs = idxs.filter((i) => o.frames[i] && WB.flipHold(o.frames[i]) !== h); if (!idxs.length) return false;
    const frames = clone(o.frames); for (const i of idxs) { if (h > 1) frames[i].hold = h; else delete frames[i].hold; }
    commit(patchFor(o, frames));
    return true;
  }
  /* timeline v1: multi-selection (local to this browser, kept by frame rect so it follows reorders) */
  const fkey = (f) => [f.x, f.y, f.w, f.h].map((v) => Math.round(v * 10) / 10).join(',');
  let selKeys = new Set(), selAnchor = null;
  function selIdx(o) { o = o || O(); if (!o || selKeys.size < 2) return []; const out = []; o.frames.forEach((f, i) => { if (selKeys.has(fkey(f))) out.push(i); }); return out; }
  const targets = (o) => { const s = selIdx(o); return s.length ? s : [curIdx(o)]; };
  function select(idxs) { const o = O(); if (!o) return; selKeys = new Set(idxs.filter((i) => o.frames[i]).map((i) => fkey(o.frames[i]))); if (idxs.length) selAnchor = fkey(o.frames[idxs[0]] || {}); }
  function clickSelect(o, i, e) {
    const k = fkey(o.frames[i]);
    if (e.shiftKey) {
      let a = selAnchor ? o.frames.findIndex((f) => fkey(f) === selAnchor) : -1; if (a < 0) a = curIdx(o);
      const lo = Math.min(a, i), hi = Math.max(a, i); selKeys = new Set(); for (let j = lo; j <= hi; j++) selKeys.add(fkey(o.frames[j]));
      return false;
    }
    if (e.ctrlKey || e.metaKey) {
      if (selKeys.size < 2) { selKeys = new Set([fkey(o.frames[curIdx(o)])]); }
      if (selKeys.has(k)) selKeys.delete(k); else selKeys.add(k); selAnchor = k;
      return false;
    }
    selKeys = new Set([k]); selAnchor = k; return true;   // plain click: go to the frame
  }

  /* ================= notes ================= */
  function addNote(i, text) {
    const o = O(); text = String(text || '').trim().slice(0, 2000); if (!o || !text || !o.frames[i]) return false;
    const f = o.frames[i];
    commit({ id: o.id, notes: (o.notes || []).concat([{ id: 'n' + app.rid().slice(0, 8), fr: { x: f.x, y: f.y, w: f.w, h: f.h }, text, by: app.getMe(), at: new Date(now()).toISOString() }]) });
    return true;
  }
  function editNote(nid, text) {
    const o = O(); text = String(text || '').trim().slice(0, 2000); if (!o || !text) return;
    commit({ id: o.id, notes: (o.notes || []).map((n) => (n.id === nid ? Object.assign({}, n, { text }) : n)) });
  }
  function delNote(nid) { const o = O(); if (o) commit({ id: o.id, notes: (o.notes || []).filter((n) => n.id !== nid) }); }
  function buildNotes(o, i) {
    const all = WB.flipbookNotes(o).slice().sort((a, b) => (a.n < 0) - (b.n < 0) || a.n - b.n);
    notesList.textContent = '';
    if (!all.length) notesList.appendChild(mk('div', 'wbs-dim', 'No notes yet. Notes are pinned to a frame and follow it when frames are reordered.'));
    for (const n of all) {
      const r = mk('div', 'wbs-note' + (n.n === i ? ' cur' : '')); r.dataset.id = n.id;
      const chip = mk('span', 'wbs-note-f', n.n >= 0 ? 'F' + (n.n + 1) : '—', n.n >= 0 ? 'Go to frame ' + (n.n + 1) : 'Its frame was removed');
      if (editing === n.id) {
        const ta = mk('textarea', 'wbs-note-edit-in'); ta.rows = 2; ta.value = n.text;
        const bs = mk('button', 'wbs-note-save', 'Save'), bc = mk('button', 'wbs-note-cancel', 'Cancel');
        bs.onclick = (e) => { e.stopPropagation(); editing = null; editNote(n.id, ta.value); };
        bc.onclick = (e) => { e.stopPropagation(); editing = null; notesKey = ''; };
        ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) bs.onclick(e); });
        const box = mk('div', 'wbs-note-body'); box.append(ta, row(bs, bc)); r.append(chip, box); notesList.appendChild(r);
        setTimeout(() => ta.focus(), 0); continue;
      }
      const body = mk('div', 'wbs-note-body'); body.append(mk('div', 'wbs-note-t', n.text), mk('div', 'wbs-dim', `${n.by || '?'}${n.at ? ' · ' + new Date(n.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}`));
      const be = mk('button', 'wbs-note-edit', '✎', 'Edit note'), bd = mk('button', 'wbs-note-del', '✕', 'Delete note');
      be.onclick = (e) => { e.stopPropagation(); editing = n.id; notesKey = ''; };
      bd.onclick = (e) => { e.stopPropagation(); delNote(n.id); };
      r.append(chip, body, be, bd);
      if (n.n >= 0) r.onclick = () => FL.act(o.id, 'seek', { frame: n.n, playing: false });
      notesList.appendChild(r);
    }
  }
  bNoteAdd.onclick = () => { const o = O(); if (o && addNote(curIdx(o), noteIn.value)) { noteIn.value = ''; noteIn.blur(); } };
  noteIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); bNoteAdd.onclick(); } });

  /* ================= reference ================= */
  const fileIn = mk('input'); fileIn.type = 'file'; fileIn.hidden = true; document.body.appendChild(fileIn);
  async function upload(file) {
    const r = await fetch('/api/upload', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
    const j = await r.json(); if (!r.ok || !j.src) throw new Error(j.error || 'upload failed'); return j.src;
  }
  const pickFiles = (accept, multiple) => new Promise((res) => { fileIn.accept = accept; fileIn.multiple = multiple; fileIn.value = ''; fileIn.onchange = () => res([...fileIn.files]); fileIn.click(); });
  async function attach(kind) {
    const o = O(); if (!o) return; const id = o.id;
    const files = await pickFiles(kind === 'video' ? 'video/*' : 'image/*', kind !== 'video'); if (!files.length) return;
    app.toast(`Uploading ${files.length} file${files.length > 1 ? 's' : ''}…`, 4000);
    try {
      const srcs = []; for (const f of files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) srcs.push(await upload(f));
      setRef(id, kind === 'video' ? { kind: 'video', src: srcs[0] } : { kind: 'images', images: srcs });
    } catch (e) { app.toast('⚠ ' + e.message, 3000); }
  }
  function setRef(id, r) {
    const o = objs[id]; if (!o) return; const cur = refOf(o) || {};
    app.commitUpdate([{ id, ref: Object.assign({ on: true, opacity: cur.opacity || REF_DEF.opacity, offset: 0 }, r) }]);
    key = ''; app.toast(r.kind === 'video' ? '🎞 Reference video attached' : `🎞 Reference: ${r.images.length} image${r.images.length > 1 ? 's' : ''}`, 1500);
  }
  bUpV.onclick = () => attach('video'); bUpI.onclick = () => attach('images');
  bUrl.onclick = () => {
    const o = O(); if (!o) return; const r = refOf(o);
    const s = window.prompt('Reference: a video URL (.mp4/.webm or /uploads/...)\n— or — image URLs, one per frame tick, separated by spaces or new lines:', r ? (r.kind === 'video' ? r.src : (r.images || []).join(' ')) : '');
    if (s == null) return; const list = s.split(/\s+/).filter(Boolean); if (!list.length) return;
    if (list.length === 1 && /\.(mp4|webm|ogv|ogg|mov|m4v)(\?|$)/i.test(list[0])) setRef(o.id, { kind: 'video', src: list[0] }); else setRef(o.id, { kind: 'images', images: list });
  };
  bRefDel.onclick = () => setProp('ref', null);
  refOff.onchange = () => { const o = O(); if (o && o.ref) setProp('ref', Object.assign({}, o.ref, { offset: +refOff.value || 0 })); blurSoon(refOff); };
  function toggleRef() { const o = O(); if (!o) return; const r = refOf(o); if (!r) { app.toast('🎞 Attach a reference video or images in the side panel first', 2000); return; } setProp('ref', Object.assign({}, o.ref, { on: !r.on })); }
  function toggleOnion() { const o = O(); if (!o) return; const on = onionOf(o); setProp('onion', Object.assign(on, { on: !on.on })); }

  /* ================= transport ================= */
  const act = (a, x) => { if (O()) FL.act(active, a, x); };
  const togglePlay = () => { const o = O(); if (o) act(o.playing && !WB.flipbookEnded(o, now()) ? 'pause' : 'play'); };
  bPrev.onclick = () => { AUD.localNav = Date.now(); act('step', { delta: -1 }); }; bNext.onclick = () => { AUD.localNav = Date.now(); act('step', { delta: 1 }); }; bPlay.onclick = togglePlay;
  bLoop.onclick = () => { const o = O(); if (o) act('loop', { loop: o.loop === false }); };
  selSpeed.onchange = () => { act('speed', { speed: +selSpeed.value }); blurSoon(selSpeed); };
  bSlow.onclick = () => { const o = O(); if (o) act('fps', { fps: (o.fps || 10) - 1 }); };
  bFast.onclick = () => { const o = O(); if (o) act('fps', { fps: (o.fps || 10) + 1 }); };
  bUndo.onclick = () => { const b = $('[data-act="undo"]'); if (b) b.click(); };
  bRedo.onclick = () => { const b = $('[data-act="redo"]'); if (b) b.click(); };
  bFit.onclick = () => fitStage();
  bBack.onclick = () => exit();
  bOnion.onclick = toggleOnion; bRef.onclick = toggleRef;
  selBefore.onchange = () => { const o = O(); if (o) setProp('onion', Object.assign(onionOf(o), { on: true, before: +selBefore.value })); blurSoon(selBefore); };
  selAfter.onchange = () => { const o = O(); if (o) setProp('onion', Object.assign(onionOf(o), { on: true, after: +selAfter.value })); blurSoon(selAfter); };
  rngOnion.oninput = () => { const c = ctl(); if (c) c.localOnionOpacity = +rngOnion.value / 100; };
  rngOnion.onchange = () => { const o = O(), c = ctl(); if (c) c.localOnionOpacity = null; if (o) setProp('onion', Object.assign(onionOf(o), { opacity: +rngOnion.value / 100 })); blurSoon(rngOnion); };
  rngRef.oninput = () => { const c = ctl(); if (c) c.localRefOpacity = +rngRef.value / 100; };
  rngRef.onchange = () => { const o = O(), c = ctl(); if (c) c.localRefOpacity = null; if (o && o.ref) setProp('ref', Object.assign({}, o.ref, { opacity: +rngRef.value / 100 })); blurSoon(rngRef); };
  bAdd.onclick = addFrame; bDup.onclick = duplicateFrame; bDel.onclick = deleteFrame;
  bHoldM.onclick = () => { const o = O(); if (o && o.frames.length) { const i = curIdx(o); setHolds(targets(o), WB.flipHold(o.frames[i]) - 1); } };
  bHoldP.onclick = () => { const o = O(); if (o && o.frames.length) { const i = curIdx(o); setHolds(targets(o), WB.flipHold(o.frames[i]) + 1); } };
  const applyHoldIn = () => { const o = O(); const v = Math.round(+holdIn.value); if (o && o.frames.length && v >= 1) setHolds(targets(o), Math.min(WB.FLIP_HOLD_MAX, v)); };
  holdIn.addEventListener('change', () => { applyHoldIn(); });
  holdIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyHoldIn(); holdIn.blur(); } });

  /* ================= scrub ruler + thumbnails ================= */
  function tickAtX(clientX) { const o = O(), b = thumbs.getBoundingClientRect(), tl = WB.flipbookTimeline(o); return Math.max(0, Math.min(tl.total - 1, Math.floor((clientX - b.left) / U))); }
  function scrubTo(t) { const o = O(); if (!o || !o.frames.length) return; if (!scrub) scrub = { id: o.id }; scrub.tick = t; scrub.frame = WB.flipbookFrameAtTick(o, t); }
  function endScrub(seek) { const s = scrub; scrub = null; if (s && seek !== false && s.frame != null && objs[s.id]) FL.act(s.id, 'seek', { frame: s.frame, playing: false }); }
  ruler.addEventListener('pointerdown', (e) => { const o = O(); if (!o || !o.frames.length) return; e.preventDefault(); ruler.setPointerCapture(e.pointerId); scrubTo(tickAtX(e.clientX)); });
  ruler.addEventListener('pointermove', (e) => { if (scrub) scrubTo(tickAtX(e.clientX)); });
  for (const ev of ['pointerup', 'pointercancel']) ruler.addEventListener(ev, () => { if (scrub) endScrub(true); });
  thumbs.addEventListener('pointerdown', (e) => {
    const o = O(); if (!o) return; const t = e.target.closest('.wbs-th'); if (!t) return; e.preventDefault();
    const i = +t.dataset.i; thumbs.setPointerCapture(e.pointerId);
    drag = e.target.classList.contains('wbs-th-hold') ? { mode: 'hold', i, x0: e.clientX, h0: WB.flipHold(o.frames[i]), th: t } : { mode: 'click', i, x0: e.clientX, th: t, ev: { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey } };
  });
  thumbs.addEventListener('pointermove', (e) => {
    if (!drag) return; const dx = e.clientX - drag.x0;
    if (drag.mode === 'hold') {
      drag.h = Math.max(1, Math.min(WB.FLIP_HOLD_MAX, drag.h0 + Math.round(dx / U))); drag.th.style.width = (drag.h * U - 4) + 'px'; holdLbl.textContent = 'Hold ' + drag.h; holdIn.value = drag.h;
      const o = O(); if (o) { const tl = WB.flipbookTimeline(o); tlInfo.textContent = totalText(o, tl.total + drag.h - drag.h0) + ' (preview)'; }
      return;
    }
    if (drag.mode === 'click' && Math.abs(dx) > 6) {
      const o = O(), si = selIdx(o); drag.mode = 'move';
      drag.block = si.includes(drag.i) ? si : [drag.i];
      drag.els = [...thumbs.children].filter((c) => drag.block.includes(+c.dataset.i));
      for (const c of drag.els) c.classList.add('dragging');
    }
    if (drag.mode === 'move') {
      for (const c of drag.els) c.style.transform = `translateX(${dx}px)`;
      const to = dropIndex(e.clientX); drag.to = to;
      const rest = [...thumbs.children].filter((c) => !drag.block.includes(+c.dataset.i));
      rest.forEach((c, k) => { c.classList.toggle('drop-before', k === to); c.classList.toggle('drop-after', k === rest.length - 1 && to >= rest.length); });
    }
  });
  function dropIndex(clientX) {   // count the frames outside the dragged block whose centre is left of the dragged thumb's centre
    const o = O(), tl = WB.flipbookTimeline(o), i = drag.i, blk = new Set(drag.block || [i]);
    const cx = (tl.starts[i] + WB.flipHold(o.frames[i]) / 2) * U + (clientX - drag.x0);
    let to = 0; for (let k = 0; k < o.frames.length; k++) if (!blk.has(k) && (tl.starts[k] + WB.flipHold(o.frames[k]) / 2) * U < cx) to++;
    return to;
  }
  thumbs.addEventListener('pointerup', () => {
    const d = drag; drag = null; if (!d) return;
    const o = O();
    if (d.mode === 'click') { if (o && o.frames[d.i] && clickSelect(o, d.i, d.ev || {})) { AUD.localNav = Date.now(); FL.act(active, 'seek', { frame: d.i }); } }
    else if (d.mode === 'hold') { if (d.h != null) setHold(d.i, d.h); }
    else if (d.mode === 'move' && d.to != null) moveFrames(d.block || [d.i], d.to);
    key = '';
  });
  thumbs.addEventListener('pointercancel', () => { drag = null; key = ''; });
  function buildStrip(o, tl, imgs, notes) {
    thumbs.textContent = ''; ruler.textContent = '';
    thumbs.style.width = ruler.style.width = (tl.total * U) + 'px';
    for (let t = 0; t < tl.total; t++) { const m = mk('span', 'wbs-tick' + (t % 5 === 4 ? ' maj' : '')); m.style.left = (t * U) + 'px'; if (t % 5 === 4 || t === 0) m.textContent = String(t + 1); ruler.appendChild(m); }
    o.frames.forEach((f, i) => {
      const h = WB.flipHold(f), t = mk('div', 'wbs-th', null, `Frame ${i + 1}${h > 1 ? ` · hold ${h}` : ''} – click to go, drag to reorder, drag the right edge to hold`);
      t.dataset.i = i; t.dataset.k = fkey(f); t.style.width = (h * U - 4) + 'px';
      const cv = mk('canvas', 'wbs-th-img'), im = imgs[i], H = 52, ar = f.w / f.h; cv.width = Math.round(H * ar * 2); cv.height = H * 2;
      const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); if (im) try { g.drawImage(im, 0, 0, cv.width, cv.height); } catch (e) { }
      t.appendChild(cv); t.appendChild(mk('span', 'wbs-th-n', String(i + 1)));
      if (h > 1) t.appendChild(mk('span', 'wbs-th-x', '×' + h));
      const nn = notes.filter((q) => q.n === i); if (nn.length) t.appendChild(mk('span', 'wbs-th-note', '📝' + (nn.length > 1 ? nn.length : ''), nn.map((q) => q.text).join('\n')));
      t.appendChild(mk('div', 'wbs-th-hold', null, 'Drag to change how long this drawing is held'));
      thumbs.appendChild(t);
    });
  }

  /* ================= audio track (timeline v1) =================
     o.audio = {src, name, offset, volume, muted, dur?} – synced like every other flip book prop; each browser plays it locally on the
     shared flip book clock: audio time = tick(now) / fps − offset (fractional tick, holds included), playbackRate = speed. Drift > 120 ms
     is corrected; looping wraps. Paused + local scrub/step plays a one-tick snippet. Waveform peaks are decoded in the browser (WebAudio). */
  const AUD = { el: new Audio(), src: '', peaks: {}, blocked: false, pending: false, snipUntil: 0, lastTick: -1, localNav: 0, drag: null, waveKey: '', target: null, localVol: null };
  AUD.el.preload = 'auto';
  const audioOf = (o) => (o && o.audio && o.audio.src ? Object.assign({ offset: 0, volume: 1, muted: false }, o.audio) : null);
  const fmtS = (x) => (!isFinite(x) ? '?' : x < 60 ? x.toFixed(2) + ' s' : Math.floor(x / 60) + ':' + (x % 60).toFixed(1).padStart(4, '0'));
  function totalText(o, total) {
    const fps = o.fps || 10, sp = WB.flipbookSpeed(o), a = audioOf(o), P = a && AUD.peaks[a.src], ad = a && (a.dur || (P && P.dur) || AUD.el.duration);
    return `${o.frames.length} frames · ${total} ticks · ${fmtS(total / fps)} @ ${fps} fps` + (sp !== 1 ? ` (${fmtS(total / fps / sp)} at ${sp}×)` : '') + (a && isFinite(ad) ? ` · 🔊 ${fmtS(ad)}` : '');
  }
  let decCtx = null;
  function loadPeaks(src) {
    if (AUD.peaks[src]) return AUD.peaks[src];
    const P = AUD.peaks[src] = { state: 'loading' };
    (async () => {
      try {
        const r = await fetch(src); if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = await r.arrayBuffer();
        decCtx = decCtx || new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 2, 44100);
        const ab = await new Promise((res, rej) => { const pr = decCtx.decodeAudioData(buf, res, rej); if (pr && pr.then) pr.then(res, rej); });
        const rate = 200, cnt = Math.max(1, Math.ceil(ab.duration * rate)), pk = new Float32Array(cnt), per = ab.sampleRate / rate, chs = [];
        for (let c = 0; c < ab.numberOfChannels; c++) chs.push(ab.getChannelData(c));
        let mx = 0;
        for (let q = 0; q < cnt; q++) { let m = 0; const a = Math.floor(q * per), b = Math.min(ab.length, Math.floor((q + 1) * per)); for (const ch of chs) for (let j = a; j < b; j += 2) { const v = ch[j] < 0 ? -ch[j] : ch[j]; if (v > m) m = v; } pk[q] = m; if (m > mx) mx = m; }
        Object.assign(P, { state: 'ready', dur: ab.duration, rate, pk, norm: mx > 0 ? 0.95 / mx : 1 });
      } catch (e) { P.state = 'error'; P.err = (e && e.message) || 'decode failed'; }
      AUD.waveKey = '';
    })();
    return P;
  }
  function tickF(o, t) {   // fractional playhead (same clock as WB.flipbookTick, without the floor)
    const n = o.frames.length; if (!n) return 0;
    const tl = WB.flipbookTimeline(o), f0 = Math.max(0, Math.min(n - 1, Math.round(o.frame || 0))), t0 = tl.starts[f0];
    if (!o.playing) return t0;
    const adv = Math.max(0, t - (o.fbAt || t)) * (o.fps || 10) * WB.flipbookSpeed(o) / 1000;
    return o.loop === false ? Math.min(tl.total, t0 + adv) : (t0 + adv) % tl.total;
  }
  function playEl() {
    if (AUD.pending || AUD.blocked) return; AUD.pending = true;
    const p = AUD.el.play();
    if (p && p.then) p.then(() => { AUD.pending = false; AUD.blocked = false; }, (e) => { AUD.pending = false; if (e && e.name === 'NotAllowedError') AUD.blocked = true; });
    else AUD.pending = false;
  }
  S.addEventListener('pointerdown', () => { if (AUD.blocked) { AUD.blocked = false; } }, true);   // a click in the studio unlocks audio
  function syncAudio(o, t, playing, tick) {
    const a = audioOf(o), el = AUD.el;
    if (!a) { if (!el.paused) el.pause(); if (AUD.src) { el.removeAttribute('src'); el.load(); AUD.src = ''; } AUD.target = null; return; }
    if (AUD.src !== a.src) { AUD.src = a.src; el.src = a.src; }
    const vol = Math.max(0, Math.min(1, AUD.localVol != null ? AUD.localVol : a.volume)); if (Math.abs(el.volume - vol) > 0.001) el.volume = vol;
    if (el.muted !== !!a.muted) el.muted = !!a.muted;
    const sp = WB.flipbookSpeed(o); if (Math.abs(el.playbackRate - sp) > 0.001) el.playbackRate = sp;
    const fps = o.fps || 10, P = AUD.peaks[a.src], dur = (isFinite(el.duration) && el.duration) || (P && P.dur) || Infinity;
    const off = AUD.drag ? AUD.drag.off : a.offset;
    if (playing && !scrub) {
      AUD.lastTick = tick;
      const at = tickF(o, t) / fps - off; AUD.target = at;
      if (at < 0 || at >= dur) { if (!el.paused && performance.now() > AUD.snipUntil) el.pause(); return; }
      if (el.paused) { if (el.readyState >= 1) el.currentTime = at; playEl(); }
      else if (Math.abs(el.currentTime - at) > 0.12 && el.readyState >= 1) el.currentTime = at;
      AUD.snipUntil = 0; return;
    }
    AUD.target = null;
    if (tick !== AUD.lastTick) {   // paused: one-tick snippet while scrubbing / stepping here
      const local = !!scrub || Date.now() - AUD.localNav < 800; AUD.lastTick = tick;
      if (local && el.readyState >= 1) { const at = tick / fps - off; if (at >= 0 && at < dur) { el.currentTime = at; AUD.snipUntil = performance.now() + Math.max(90, 1000 / (fps * sp)); playEl(); } }
    }
    if (!el.paused && performance.now() > AUD.snipUntil) el.pause();
  }
  function drawLane(o, tl) {
    const a = audioOf(o), fps = o.fps || 10, W = Math.max(1, tl.total * U);
    const ws = W + 'px'; if (lane.style.width !== ws) lane.style.width = ws;
    lane.classList.toggle('has', !!a);
    if (!a) { if (AUD.waveKey !== 'none') { AUD.waveKey = 'none'; laneCv.hidden = true; laneHint.hidden = false; laneHint.textContent = '🔊 Drop an mp3 / wav / m4a here (or ⬆ Audio… in the side panel)'; } return; }
    const P = loadPeaks(a.src), off = AUD.drag ? AUD.drag.off : a.offset;
    const k = [a.src, P.state, off, W, fps, a.muted, AUD.blocked].join('|'); if (k === AUD.waveKey) return; AUD.waveKey = k;
    laneHint.hidden = P.state === 'ready' && !AUD.blocked;
    laneHint.textContent = AUD.blocked ? '🔇 Click anywhere in the studio to enable sound' : P.state === 'error' ? '⚠ Could not decode the audio: ' + P.err : 'Loading waveform…';
    if (P.state !== 'ready') { laneCv.hidden = true; return; }
    const H = 30, k2 = Math.min(dpr(), 2), cw = Math.min(Math.round(W * k2), 30000), sx = cw / W;
    laneCv.hidden = false; laneCv.width = cw; laneCv.height = H * k2; laneCv.style.width = W + 'px'; laneCv.style.height = H + 'px';
    const g = laneCv.getContext('2d'); g.setTransform(sx, 0, 0, k2, 0, 0); g.clearRect(0, 0, W, H);
    const pxs = fps * U, x0 = off * pxs, x1 = (off + P.dur) * pxs;
    g.fillStyle = a.muted ? 'rgba(90,100,120,.25)' : 'rgba(47,128,237,.18)'; g.fillRect(Math.max(0, x0), 1, Math.max(0, Math.min(W, x1) - Math.max(0, x0)), H - 2);
    g.strokeStyle = 'rgba(255,255,255,.06)'; g.lineWidth = 1; g.beginPath(); for (let t2 = 1; t2 < tl.total; t2++) { g.moveTo(t2 * U + 0.5, 0); g.lineTo(t2 * U + 0.5, H); } g.stroke();
    g.fillStyle = a.muted ? '#5a6478' : '#56ccf2';
    const step = 1 / sx, mid = H / 2;
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, x1); x += step) {
      const ta = x / pxs - off, tb = (x + step) / pxs - off; let m = 0;
      for (let q = Math.max(0, Math.floor(ta * P.rate)), qe = Math.min(P.pk.length - 1, Math.ceil(tb * P.rate)); q <= qe; q++) if (P.pk[q] > m) m = P.pk[q];
      const hh = Math.max(0.5, m * P.norm * (H / 2 - 2)); g.fillRect(x, mid - hh, step, hh * 2);
    }
    if (x0 >= 0 && x0 <= W) { g.fillStyle = '#f2c94c'; g.fillRect(x0, 0, 2, H); }
    g.fillStyle = '#c9d1e0'; g.font = '10px system-ui, sans-serif'; g.fillText((a.muted ? '🔇 ' : '🔊 ') + (a.name || a.src.split('/').pop()) + (off ? `  @ ${off > 0 ? '+' : ''}${off.toFixed(2)} s` : ''), Math.max(4, x0 + 5), 11);
  }
  function renderAudio(o, tl, t, playing, tick) {
    syncAudio(o, t, playing, tick); drawLane(o, tl);
    const a = audioOf(o), P = a && AUD.peaks[a.src];
    bAudMute.disabled = !a; rngVol.disabled = !a; audOffLab.hidden = !a; bAudDel.hidden = !a;
    const mt = !a ? 'No audio' : a.muted ? '🔇 Muted' : '🔊 Sound on'; if (bAudMute.textContent !== mt) bAudMute.textContent = mt; bAudMute.classList.toggle('on', !!a && !a.muted);
    if (a && document.activeElement !== rngVol && AUD.localVol == null) { const v = Math.round(a.volume * 100); if (+rngVol.value !== v) rngVol.value = v; }
    if (a && document.activeElement !== audOff) { const v = +(AUD.drag ? AUD.drag.off : a.offset).toFixed(3); if (audOff.value === "" || +audOff.value !== v) audOff.value = v; }
    const fps = o.fps || 10, dur = a && (a.dur || (P && P.dur));
    const st = !a ? 'No audio. Import an mp3 / wav / m4a, or drop one on the timeline. It is laid against the frames and plays with the flip book.'
      : `${a.name || a.src.split('/').pop()}${dur ? ' · ' + fmtS(dur) : ''} · starts at tick ${Math.round(a.offset * fps) + 1}${dur ? ` · ${Math.ceil(dur * fps)} ticks long (timeline ${tl.total})` : ''}${AUD.blocked ? ' · 🔇 click to enable sound' : ''}${P && P.state === 'error' ? ' · ⚠ ' + P.err : ''}`;
    if (audStat.textContent !== st) audStat.textContent = st;
  }
  function setAudio(id, a) {
    const o = objs[id]; if (!o) return; const cur = o.audio || {};
    app.commitUpdate([{ id, audio: a ? Object.assign({ offset: 0, volume: cur.volume != null ? cur.volume : 1, muted: false }, a) : null }]);
    AUD.waveKey = ''; if (a && a.src !== cur.src) app.toast('🔊 Audio track attached: ' + (a.name || a.src), 1600);
  }
  const patchAudio = (x) => { const o = O(); if (o && o.audio) setAudio(o.id, Object.assign({}, o.audio, x)); };
  const AUDIO_EXT = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg' };
  async function importAudio(file) {
    const o = O(); if (!o || !file) return; const id = o.id, ext = (file.name.split('.').pop() || '').toLowerCase();
    const type = (file.type && file.type.startsWith('audio/')) ? file.type : AUDIO_EXT[ext];
    if (!type) { app.toast('⚠ Not an audio file (mp3 / wav / m4a)', 2200); return; }
    app.toast('Uploading ' + file.name + '…', 4000);
    try {
      const r = await fetch('/api/upload', { method: 'POST', headers: { 'Content-Type': type }, body: file });
      const j = await r.json(); if (!r.ok || !j.src) throw new Error(j.error || 'upload failed');
      setAudio(id, { src: j.src, name: file.name, offset: 0 });
    } catch (e) { app.toast('⚠ ' + e.message, 3000); }
  }
  bAudUp.onclick = async () => { const f = await pickFiles('audio/*,.mp3,.wav,.m4a', false); if (f.length) importAudio(f[0]); };
  bAudUrl.onclick = () => {
    const o = O(); if (!o) return; const s2 = window.prompt('Audio URL (.mp3 / .wav / .m4a, or /uploads/...):', o.audio ? o.audio.src : ''); if (!s2 || !s2.trim()) return;
    const u = s2.trim();
    if (u.startsWith('/uploads/')) { setAudio(o.id, { src: u, name: u.split('/').pop() }); return; }
    fetch((BOARD === 'default' ? '' : '/b/' + encodeURIComponent(BOARD)) + '/api/flipbook/' + encodeURIComponent(o.id) + '/audio', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Actor': app.getMe(), 'X-Actor-Kind': 'human' }, body: JSON.stringify({ url: u }) })
      .then((r) => r.json().then((j) => { if (!r.ok) throw new Error(j.error || 'failed'); app.toast('🔊 Audio track attached', 1500); })).catch((e) => app.toast('⚠ ' + e.message, 3000));
  };
  bAudDel.onclick = () => { const o = O(); if (o && o.audio) setAudio(o.id, null); };
  bAudMute.onclick = () => { const o = O(); if (o && o.audio) patchAudio({ muted: !o.audio.muted }); };
  rngVol.oninput = () => { AUD.localVol = +rngVol.value / 100; };
  rngVol.onchange = () => { AUD.localVol = null; patchAudio({ volume: +rngVol.value / 100 }); blurSoon(rngVol); };
  audOff.onchange = () => { patchAudio({ offset: Math.round((+audOff.value || 0) * 1000) / 1000 }); blurSoon(audOff); };
  // slide the start offset by dragging the waveform (snaps to whole ticks; Shift = 0.01 s)
  lane.addEventListener('pointerdown', (e) => { const o = O(); if (!o || !o.audio) return; e.preventDefault(); lane.setPointerCapture(e.pointerId); AUD.drag = { x0: e.clientX, off0: +o.audio.offset || 0, off: +o.audio.offset || 0 }; lane.classList.add('dragging'); });
  lane.addEventListener('pointermove', (e) => {
    const d = AUD.drag, o = O(); if (!d || !o) return; const fps = o.fps || 10;
    let v = d.off0 + (e.clientX - d.x0) / (U * fps); v = e.shiftKey ? Math.round(v * 100) / 100 : Math.round(v * fps) / fps; d.off = Math.round(v * 1000) / 1000;
  });
  const endLane = (commitIt) => { const d = AUD.drag; AUD.drag = null; lane.classList.remove('dragging'); AUD.waveKey = ''; if (d && commitIt && d.off !== d.off0) patchAudio({ offset: d.off }); };
  lane.addEventListener('pointerup', () => endLane(true)); lane.addEventListener('pointercancel', () => endLane(false));
  // drop an audio file anywhere on the timeline panel
  bottom.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.stopPropagation(); bottom.classList.add('wbs-drop'); } });
  bottom.addEventListener('dragleave', () => bottom.classList.remove('wbs-drop'));
  bottom.addEventListener('drop', (e) => {
    bottom.classList.remove('wbs-drop'); document.body.classList.remove('drop-hover');
    const f = e.dataTransfer && [...e.dataTransfer.files].find((x) => /^audio\//.test(x.type) || /\.(mp3|wav|m4a|aac|ogg|oga)$/i.test(x.name));
    if (!f) return; e.preventDefault(); e.stopPropagation(); importAudio(f);
  });

  /* ================= stage: follow the current frame, mask, onion/reference overlay ================= */
  let anchor = null, stageDown = false, savedVpt = null, ovKey = '';
  stageEl.addEventListener('mousedown', () => { stageDown = true; }, true);
  stageEl.addEventListener('touchstart', () => { stageDown = true; }, true);
  window.addEventListener('mouseup', () => { stageDown = false; }, true);
  window.addEventListener('touchend', () => { stageDown = false; }, true);
  const regionOf = (o, i) => (o.frames[i] ? WB.flipbookRegion(o.frames[i]) : null);
  function fitStage() {
    const o = O(); if (!o) return; const r = regionOf(o, curIdx(o)); if (!r) return;
    const W = canvas.getWidth(), H = canvas.getHeight(), pad = 30, padL = 70;   // the tool palette floats on the left
    const z = Math.max(0.05, Math.min(20, Math.min((W - pad - padL) / r.w, (H - 2 * pad) / r.h)));
    app.setView([z, 0, 0, z, padL + (W - padL - pad - r.w * z) / 2 - r.x * z, (H - r.h * z) / 2 - r.y * z]); canvas.requestRenderAll();
    anchor = { x: r.x, y: r.y };
  }
  function follow(r) {   // the frame changed (step / play / scrub / reorder): move the stage with it, keep zoom + offset
    if (!anchor) { fitStage(); return; }
    if ((r.x === anchor.x && r.y === anchor.y) || stageDown || canvas._currentTransform) return;
    const v = canvas.viewportTransform.slice(), z = v[0];
    v[4] -= (r.x - anchor.x) * z; v[5] -= (r.y - anchor.y) * z; app.setView(v); canvas.requestRenderAll();
    anchor = { x: r.x, y: r.y };
  }
  function screenRect(r) { const v = canvas.viewportTransform, z = v[0]; return { x: r.x * z + v[4], y: r.y * z + v[5], w: r.w * z, h: r.h * z }; }
  const imgId = (im) => (im ? (im._wbsId || (im._wbsId = Math.random().toString(36).slice(2, 8))) : '-');
  function drawLayers(o, i, tick, r) {
    const c = ctl(), on = onionOf(o), ref = refOf(o), refOn = !!(ref && ref.on);
    const held = window.WBLayersUI ? WBLayersUI.heldImages(o, i) : [];   // layers v1: held layers drawn from their source frame
    if (!c || (!on.on && !refOn && !held.length)) { if (!ov.hidden) { ov.hidden = true; ovKey = ''; } return; }
    const s = screenRect(r), k = Math.min(2, dpr(), 4096 / Math.max(1, s.w, s.h));
    const W = Math.max(1, Math.round(s.w * k)), H = Math.max(1, Math.round(s.h * k));
    const nb = []; for (let d = -3; d <= 3; d++) nb.push(imgId(c.cache[i + d]));
    const vd = c.refVideo;
    const kk = [held.map(imgId).join(','), i, refOn ? tick : '', JSON.stringify(on), JSON.stringify(ref), s.x, s.y, W, H, nb.join(','), c.localOnionOpacity, c.localRefOpacity,
      refOn && ref.kind === 'video' && vd ? vd.currentTime + ':' + vd.readyState : '', refOn && ref.kind === 'images' ? Object.values(c.refImgs).filter((im) => im.complete).length : ''].join('|');
    if (kk === ovKey && !ov.hidden) return; ovKey = kk;
    ov.hidden = false;
    ov.style.left = s.x + 'px'; ov.style.top = s.y + 'px'; ov.style.width = s.w + 'px'; ov.style.height = s.h + 'px';
    if (ov.width !== W || ov.height !== H) { ov.width = W; ov.height = H; }
    const g = ov.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, W, H);
    for (const h of held) { g.globalAlpha = h.op; g.drawImage(h.img, 0, 0, W, H); } g.globalAlpha = 1;
    if (refOn) c.drawRef(g, o, ref, i, tick, { x: 0, y: 0, w: W, h: H });
    if (on.on) {
      const op = c.localOnionOpacity != null ? c.localOnionOpacity : on.opacity;
      const sideDraw = (cnt, dir, color) => {
        for (let d = Math.min(3, cnt | 0); d >= 1; d--) {
          const j = i + dir * d, im = c.cache[j]; if (j < 0 || j >= o.frames.length || !im) continue;
          g.globalAlpha = op * (1 - (d - 1) / (Math.min(3, cnt) + 0.5)); g.drawImage(c.tint(im, color), 0, 0, W, H);
        }
      };
      sideDraw(on.before, -1, 'prev'); sideDraw(on.after, 1, 'next'); g.globalAlpha = 1;
    }
  }

  /* ================= enter / exit ================= */
  let moved = null;   // the board's style controls, moved into the studio top bar while it is open
  function enter(id, opts) {
    opts = opts || {};
    const o = objs[id]; if (!o || o.type !== 'flipbook') { app.toast('⚠ Flip book not found', 2000); return false; }
    if (active === id) return true;
    if (!active) savedVpt = opts.noRestore ? null : canvas.viewportTransform.slice();
    if (scrub) endScrub(false);
    active = id; anchor = null; key = ''; notesKey = ''; ovKey = ''; editing = null; selKeys = new Set(); selAnchor = null; AUD.waveKey = ''; AUD.lastTick = -1;
    canvas.discardActiveObject();
    document.body.classList.add('wb-anim');
    const sc = $('#styleCtl'); if (sc && !moved) { moved = { el: sc, parent: sc.parentNode, next: sc.nextSibling }; styleSlot.appendChild(sc); }
    S.hidden = false; mask.hidden = false;
    app.resize(); fitStage();
    const c = ctl(); if (c) { c.minScale = 2; c.refreshCache(false); }
    if (opts.push !== false && idFromUrl() !== id) history.pushState({ wbAnimate: id }, '', animPath(id));
    document.title = `🎬 ${o.title || o.name || 'Flip book'} – Animation mode`;
    render(true);
    modeHooks.forEach((h) => h(id));
    return true;
  }
  function exit(opts) {
    opts = opts || {};
    if (!active) return;
    if (scrub) endScrub(false);
    const id = active, c = ctl(); if (c) c.minScale = 0;
    active = null; drag = null; editing = null; AUD.drag = null;
    try { AUD.el.pause(); } catch (e) { }
    document.body.classList.remove('wb-anim');
    if (moved) { moved.parent.insertBefore(moved.el, moved.next); moved = null; }
    S.hidden = true; mask.hidden = true; ov.hidden = true;
    app.resize();
    if (savedVpt) app.setView(savedVpt);
    else { const o = objs[id]; if (o) { const W = canvas.getWidth(), H = canvas.getHeight(), z = Math.min(1, (W - 120) / Math.max(1, o.w), (H - 80) / Math.max(1, o.h)); app.setView([z, 0, 0, z, W / 2 - (o.x + o.w / 2) * z, H / 2 - (o.y + o.h / 2) * z]); } }
    canvas.requestRenderAll(); savedVpt = null;
    if (opts.push !== false && idFromUrl()) history.pushState({}, '', boardPath());
    document.title = 'Whiteboard';
    modeHooks.forEach((h) => h(null));
  }
  const modeHooks = [];
  window.addEventListener('popstate', () => { const id = idFromUrl(); if (id && id !== active) enter(id, { push: false }); else if (!id && active) exit({ push: false }); });
  // deep link: wait for the board to load, then open the studio
  (function boot() {
    const id = idFromUrl(); if (!id) return;
    const t0 = Date.now();
    const tryOpen = () => {
      if (objs[id] && objs[id].type === 'flipbook' && FL.ctls[id]) { enter(id, { push: false, noRestore: true }); return; }
      const conn = $('#conn'), loaded = conn && conn.classList.contains('on') && Object.keys(objs).length > 0;
      if ((loaded && Date.now() - t0 > 4000) || Date.now() - t0 > 20000) { app.toast(`⚠ Flip book “${id}” not found on this board`, 3000); history.replaceState({}, '', boardPath()); return; }
      setTimeout(tryOpen, 100);
    };
    tryOpen();
  })();

  /* ================= keyboard (studio only; capture so tool keys O / R / N and Space don't reach the board) ================= */
  const typing = () => { const t = document.activeElement; if (t && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) && t.type !== 'range' && t.type !== 'checkbox' && t.type !== 'color' || t.isContentEditable)) return true; const a = canvas.getActiveObject(); return !!(a && a.isEditing); };
  window.addEventListener('keydown', (e) => {
    if (!active || e.ctrlKey || e.metaKey || e.altKey || typing()) return;
    const k = e.key, stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (k === ' ') { stop(); if (!e.repeat) togglePlay(); }
    else if (k === ',' || k === '<') { stop(); bPrev.onclick(); }
    else if (k === '.' || k === '>') { stop(); bNext.onclick(); }
    else if (k === 'o' || k === 'O') { stop(); toggleOnion(); }
    else if (k === 'r' || k === 'R') { stop(); toggleRef(); }
    else if (k === 'n' || k === 'N') { stop(); noteIn.focus(); }
    else if (k === 'Escape') { stop(); if (selKeys.size > 1) { selKeys = new Set(); } else exit(); }
    else if (k === '!') { stop(); fitStage(); }
  }, true);
  window.addEventListener('keyup', (e) => { if (active && e.key === ' ' && !typing()) e.stopImmediatePropagation(); }, true);

  /* ================= render loop ================= */
  function render(force) {
    const o = O();
    if (!o) { if (active) { app.toast('The flip book was removed – back to the board', 2500); exit(); } return; }
    const c = ctl(), t = now(), n = o.frames.length, i = Math.max(0, Math.min(n - 1, curIdx(o))), tick = curTick(o);
    const tl = WB.flipbookTimeline(o), playing = !!o.playing && !WB.flipbookEnded(o, t);
    // stage
    const r = regionOf(o, i);
    if (r) {
      follow(r);
      const s = screenRect(r);
      const css = `left:${s.x}px;top:${s.y}px;width:${s.w}px;height:${s.h}px`; if (mask._css !== css) { mask.style.cssText = css; mask._css = css; }
      drawLayers(o, i, tick, r);
    }
    // top bar
    const nm = (o.title || o.name || 'Flip book'), si = WB.flipbookSeqIndex(o), tt = nm + (si >= 0 ? ' · ' + WB.flipbookSeqs(o)[si].name : '');
    if (title.textContent !== tt) title.textContent = tt;
    const pl = playing ? '⏸ Pause' : '▶ Play'; if (bPlay.textContent !== pl) { bPlay.textContent = pl; bPlay.classList.toggle('on', playing); }
    bLoop.classList.toggle('on', o.loop !== false);
    if (document.activeElement !== selSpeed) { const sv = String(WB.flipbookSpeed(o)); if (selSpeed.value !== sv) selSpeed.value = sv; }
    const fl = `${o.fps || 10} fps`; if (fpsLbl.textContent !== fl) fpsLbl.textContent = fl;
    bSlow.disabled = (o.fps || 10) <= WB.FLIP_FPS_MIN; bFast.disabled = (o.fps || 10) >= WB.FLIP_FPS_MAX;
    const inf = `Frame ${n ? i + 1 : 0}/${n} · tick ${tick + 1}/${tl.total} · ${Math.round(canvas.getZoom() * 100)}%`; if (info.textContent !== inf) info.textContent = inf;
    // side: frame info
    const f = o.frames[i] || {}, h = n ? WB.flipHold(f) : 1, notes = WB.flipbookNotes(o), nHere = notes.filter((q) => q.n === i).length;
    const fi = `Frame ${n ? i + 1 : 0} of ${n}${scrub ? ' (scrubbing)' : ''}\nHold ${h} · ticks ${(tl.starts[i] || 0) + 1}–${(tl.starts[i] || 0) + h} of ${tl.total}\n${o.fps || 10} fps × ${WB.flipbookSpeed(o)} · ${(tl.total / ((o.fps || 10) * WB.flipbookSpeed(o))).toFixed(2)} s\nRect ${Math.round(f.x)}, ${Math.round(f.y)} · ${Math.round(f.w)}×${Math.round(f.h)}\n${nHere} note${nHere === 1 ? '' : 's'} on this frame · ${notes.length} total`;
    if (finfo.textContent !== fi) finfo.textContent = fi;
    // onion + ref controls
    const on = onionOf(o); bOnion.classList.toggle('on', !!on.on); const ot = on.on ? 'Onion skin on' : 'Onion skin off'; if (bOnion.textContent !== ot) bOnion.textContent = ot;
    if (document.activeElement !== selBefore) selBefore.value = String(on.before);
    if (document.activeElement !== selAfter) selAfter.value = String(on.after);
    if (document.activeElement !== rngOnion && !(c && c.localOnionOpacity != null)) rngOnion.value = Math.round(on.opacity * 100);
    const rf = refOf(o); bRef.classList.toggle('on', !!(rf && rf.on)); bRef.disabled = !rf;
    const rt = !rf ? 'No reference' : rf.on ? 'Reference on' : 'Reference off'; if (bRef.textContent !== rt) bRef.textContent = rt;
    rngRef.disabled = !rf; if (rf && document.activeElement !== rngRef && !(c && c.localRefOpacity != null)) rngRef.value = Math.round(rf.opacity * 100);
    const rs = !rf ? 'Nothing attached. A video or image sequence shown faintly under the frame – only here, never exported.' : rf.kind === 'video' ? 'Video: ' + rf.src : `${(rf.images || []).length} images (one per tick)`;
    if (refStat.textContent !== rs) refStat.textContent = rs;
    offLab.hidden = !rf; bRefDel.hidden = !rf; if (rf && document.activeElement !== refOff) { refOff.step = rf.kind === 'video' ? '0.1' : '1'; if (+refOff.value !== (rf.offset || 0)) refOff.value = rf.offset || 0; }
    // notes
    const bl = `Pin note to frame ${i + 1}`; if (bNoteAdd.textContent !== bl) bNoteAdd.textContent = bl;
    const nk = JSON.stringify(o.notes || []) + '|' + i + '|' + editing + '|' + notes.map((q) => q.n).join(',');
    if (nk !== notesKey && !(editing && notesList.contains(document.activeElement))) { notesKey = nk; buildNotes(o, i); }
    // timeline
    if (!drag || drag.mode !== 'hold') { const hl = 'Hold ' + h; if (holdLbl.textContent !== hl) holdLbl.textContent = hl; if (document.activeElement !== holdIn && +holdIn.value !== h) holdIn.value = h; }
    bDel.disabled = n <= 1; bDup.disabled = !n; bHoldM.disabled = !n || h <= 1;
    if (!drag || drag.mode !== 'hold') { const tli = totalText(o, tl.total); if (tlInfo.textContent !== tli) tlInfo.textContent = tli; }
    const sel2 = selIdx(o), sit = sel2.length ? `${sel2.length} selected · ${sel2.reduce((s2, j) => s2 + WB.flipHold(o.frames[j]), 0)} ticks` : ''; if (selInfo.textContent !== sit) selInfo.textContent = sit;
    holdIn.disabled = !n;
    const imgs = c ? c.cache : [];
    const k2 = JSON.stringify(o.frames) + '|' + notes.map((q) => q.n).join(',') + '|' + imgs.map(imgId).join(',');
    if (force || (k2 !== key && !drag)) { key = k2; buildStrip(o, tl, imgs, notes); }
    head.style.left = (tick * U + U / 2) + 'px';
    for (const el of thumbs.children) { el.classList.toggle('cur', +el.dataset.i === i); el.classList.toggle('sel', selKeys.size > 1 && selKeys.has(el.dataset.k)); }
    renderAudio(o, tl, t, playing, tick);
    if (!scrub && playing) { const hx = tick * U, sl = strip.scrollLeft; if (hx < sl || hx > sl + strip.clientWidth - U) strip.scrollLeft = Math.max(0, hx - 40); }
  }
  (function loop() { if (active) try { render(false); } catch (e) { console.error('animmode', e); } requestAnimationFrame(loop); })();

  // 🎬 Animate (main toolbar): the selected flip book → else the most recently edited flip book on this board → else a hint
  function bestFlipbook() {
    const sel = app.selectedIds ? app.selectedIds() : [];
    const fbs = Object.values(objs).filter((o) => o.type === 'flipbook');
    let pick = sel.map((id) => objs[id]).find((o) => o && o.type === 'flipbook');
    if (!pick && sel.length) {   // a drawing inside some flip book's frames is selected → that flip book
      const b = WB.box(objs[sel[0]] || {});
      pick = fbs.find((o) => (o.frames || []).some((f) => { const r = WB.flipbookRegion(f); return b.x < r.x + r.w && b.x + (b.w || 0) > r.x && b.y < r.y + r.h && b.y + (b.h || 0) > r.y; }));
    }
    if (!pick && fbs.length) pick = fbs.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
    return pick || null;
  }
  function openBest() {
    const o = bestFlipbook();
    if (!o) { app.toast('🎬 No flip book on this board yet – ask your agent to make one (wb fbadd), then press Animate', 3500); return false; }
    return enter(o.id);
  }
  window.WBAnimMode = {
    enter, exit, openBest, bestFlipbook, active: () => active, fitStage, addFrame, duplicateFrame, deleteFrame, moveFrame, setHold, addNote, editNote, delNote, setRef,
    moveFrames, setHolds, select, selection: () => selIdx(), setAudio, importAudio, totalText: () => { const o = O(); return o ? totalText(o, WB.flipbookTimeline(o).total) : ''; },
    audio: () => { const el = AUD.el, o = O(), a = audioOf(o), P = a && AUD.peaks[a.src]; return { src: AUD.src, paused: el.paused, currentTime: el.currentTime, target: AUD.target, volume: el.volume, muted: el.muted, rate: el.playbackRate, readyState: el.readyState, blocked: AUD.blocked, peaks: P ? P.state : null, dur: P && P.dur, offset: a ? a.offset : null }; },
    scrubTo: (t) => scrubTo(t), endScrub: (s) => endScrub(s), toggleOnion, toggleRef, studio: S, overlay: ov, mask, U, path: animPath,
    side, sFrame, sec, onMode: (h) => modeHooks.push(h), frame: () => { const o = O(); return o ? Math.max(0, Math.min(o.frames.length - 1, curIdx(o))) : 0; }, redraw: () => { ovKey = ''; },
  };
})();
