/* Flip book player: DOM overlay (frame view + controls) for every `flipbook` object, tracking pan/zoom like the
   shared video player. Playback is driven by shared server state {frame, playing, fps, loop, fbAt}: every viewer
   computes frame(now) = frame + floor((serverNow - fbAt) * fps / 1000), so all screens flip in lockstep.
   Frames are board regions (the existing frame rects); each is rendered from the live canvas with
   canvas.toCanvasElement (players hidden) and cached until something inside that region changes. */
(function () {
  'use strict';
  const app = window.WBApp;
  if (!app || !app.onMessage || !window.WB) { console.warn('flipbook: app hooks missing'); return; }
  const canvas = app.canvas, objs = app.objs, fab = app.fab, $ = (s) => document.querySelector(s);
  const BAR = WB.FLIP_BAR, CTRL = WB.FLIP_CTRL;
  const layer = document.createElement('div'); layer.id = 'flipbooks';
  $('#stage').insertBefore(layer, $('#cursors'));
  const ctls = {};
  const now = () => (app.serverNow ? app.serverNow() : Date.now());
  const dpr = () => window.devicePixelRatio || 1;
  const mk = (tag, cls, txt, title) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; if (title) e.title = title; return e; };

  function act(id, action, extra) {
    const o = objs[id]; if (!o) return;
    // optimistic local update (the server broadcast re-anchors everyone, including us)
    const t = now(), n = o.frames.length, loop = o.loop !== false;
    let cur = WB.flipbookFrame(o, t), playing = !!o.playing && !WB.flipbookEnded(o, t), fps = o.fps || 10, speed = WB.flipbookSpeed(o);
    const wrap = (i) => (n ? (loop ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i))) : 0);
    if (action === 'play') { playing = true; if (!loop && cur >= n - 1) cur = 0; }
    else if (action === 'pause') playing = false;
    else if (action === 'step') { cur = wrap(cur + extra.delta); playing = false; }
    else if (action === 'seek') cur = Math.max(0, Math.min(n - 1, extra.frame));
    else if (action === 'fps') fps = Math.max(WB.FLIP_FPS_MIN, Math.min(WB.FLIP_FPS_MAX, extra.fps));
    else if (action === 'speed') speed = Math.max(0.25, Math.min(2, +extra.speed || 1));
    if (action === 'seek' && extra.playing != null) playing = !!extra.playing;
    objs[id] = Object.assign({}, o, { frame: cur, playing, fps, speed, loop: action === 'loop' ? !!extra.loop : loop, fbAt: t });
    app.send(Object.assign({ t: 'flipbook', id, action }, extra || {}));
  }

  class FlipCtl {
    constructor(id) {
      this.id = id; this.cache = []; this.sigs = []; this.rkeys = []; this.tints = new WeakMap(); this.refImgs = {}; this.scale = 0; this.shown = -1; this.scrubbing = false;
      const el = this.el = mk('div', 'wbf'); el.dataset.id = id;
      this.view = mk('canvas', 'wbf-view'); el.appendChild(this.view);
      const c = mk('div', 'wbf-ctrl'); el.appendChild(c);
      const r1 = mk('div', 'wbf-row');
      this.bPrev = mk('button', 'wbf-prev', '⏮', 'Step back one frame');
      this.bPlay = mk('button', 'wbf-play', '▶ Play', 'Play / pause (synced for everyone)');
      this.bNext = mk('button', 'wbf-next', '⏭', 'Step forward one frame');
      const sp = mk('span', 'wbf-sp');
      this.bSlow = mk('button', 'wbf-slow', '−', 'Slower (fps)');
      this.fpsLbl = mk('span', 'wbf-fps', '10 fps', 'Playback speed, 1–24 frames per second');
      this.bFast = mk('button', 'wbf-fast', '+', 'Faster (fps)');
      // 🎬 Animate: open this flip book in the Animation mode studio (animmode-ui.js)
      this.bAnim = mk('button', 'wbf-animate', '🎬 Animate', 'Open this flip book in Animation mode (timeline, onion skin, reference, notes, draw on frames)');
      r1.append(this.bPrev, this.bPlay, this.bNext, sp, this.bSlow, this.fpsLbl, this.bFast);
      const r2 = mk('div', 'wbf-row');
      this.scrub = mk('input', 'wbf-scrub'); this.scrub.type = 'range'; this.scrub.min = 1; this.scrub.max = 1; this.scrub.value = 1; this.scrub.title = 'Scrub to a frame';
      r2.append(this.scrub, this.bAnim);
      const r3 = mk('div', 'wbf-row');
      this.lbl = mk('span', 'wbf-lbl', 'Frame 1 of 1');
      const sp2 = mk('span', 'wbf-sp');
      const ll = mk('label', 'wbf-loop', null, 'Loop at the end'); this.cLoop = mk('input'); this.cLoop.type = 'checkbox'; ll.append(this.cLoop, document.createTextNode(' 🔁 Loop'));
      this.selSeq = mk('select', 'wbf-seq', null, 'Sequence – switches the player for everyone (resets to frame 1, paused)');
      r3.append(this.lbl, this.selSeq, sp2, ll);
      c.append(r1, r2, r3);
      layer.appendChild(el);
      const o = () => objs[id];
      this.bPrev.onclick = () => act(id, 'step', { delta: -1 });
      this.bNext.onclick = () => act(id, 'step', { delta: 1 });
      this.bPlay.onclick = () => { const x = o(); act(id, x.playing && !WB.flipbookEnded(x, now()) ? 'pause' : 'play'); };
      this.bSlow.onclick = () => act(id, 'fps', { fps: (o().fps || 10) - 1 });
      this.bFast.onclick = () => act(id, 'fps', { fps: (o().fps || 10) + 1 });
      this.cLoop.onchange = () => act(id, 'loop', { loop: this.cLoop.checked });
      this.bAnim.onclick = () => { if (window.WBAnimMode) window.WBAnimMode.enter(id); };
      this.selSeq.addEventListener('change', () => {
        const v = this.selSeq.value; this._seqKey = null; this.selSeq.blur();   // rebuild from the object state on the next update
        if (v === 'add') addSequence(id); else if (v !== 'custom') switchSeq(id, +v);
      });
      this.scrub.addEventListener('input', () => { this.scrubbing = true; this.draw(+this.scrub.value - 1); this.lbl.textContent = `Frame ${this.scrub.value} of ${o().frames.length}`; });
      this.scrub.addEventListener('change', () => { this.scrubbing = false; act(id, 'seek', { frame: +this.scrub.value - 1 }); });
      // keep clicks/keys inside the player away from the canvas; forward the wheel so pan/zoom still works over it
      for (const ev of ['mousedown', 'pointerdown', 'touchstart', 'dblclick']) el.addEventListener(ev, (e) => e.stopPropagation());
      // zoom keys (+ = - _ 0) still reach the board when a player button has focus
      el.addEventListener('keydown', (e) => { if (!(['+', '=', '-', '_', '0'].includes(e.key) && !e.ctrlKey && !e.metaKey && e.target.tagName !== 'SELECT')) e.stopPropagation(); else if (document.activeElement && el.contains(document.activeElement)) document.activeElement.blur(); });
      // resize grip (bottom-right corner): drag to make the player bigger/smaller; synced for everyone on release
      const grip = this.grip = mk('div', 'wbf-grip', null, 'Drag to resize the player');
      grip.style.cssText = 'position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;z-index:3;background:linear-gradient(135deg,transparent 50%,#2f80ed 50%,#2f80ed 60%,transparent 60%,transparent 70%,#2f80ed 70%,#2f80ed 80%,transparent 80%);pointer-events:auto';
      el.appendChild(grip);
      grip.addEventListener('pointerdown', (e) => {
        e.stopPropagation(); e.preventDefault(); const x = o(); if (!x || x.locked) return;
        grip.setPointerCapture(e.pointerId);
        const st = { cx: e.clientX, cy: e.clientY, w: x.w, h: x.h, z: canvas.getZoom() };
        const mv = (ev) => { this.resizeTo = { w: Math.max(160, Math.round(st.w + (ev.clientX - st.cx) / st.z)), h: Math.max(WB.FLIP_BAR + WB.FLIP_CTRL + 60, Math.round(st.h + (ev.clientY - st.cy) / st.z)) }; };
        const up = () => { grip.removeEventListener('pointermove', mv); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up);
          const r = this.resizeTo; this.resizeTo = null; if (r && (r.w !== st.w || r.h !== st.h)) app.doOp({ kind: 'update', patches: [{ id, w: r.w, h: r.h }] }); };
        grip.addEventListener('pointermove', mv); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
      });
      el.addEventListener('wheel', (e) => { e.preventDefault(); canvas.wrapperEl.dispatchEvent(new WheelEvent('wheel', e)); }, { passive: false });
    }
    // signature of what is drawn inside a frame region (ids + versions of overlapping objects)
    sig(r) {
      let s = '';
      for (const x of Object.values(objs)) {
        if (x.type === 'flipbook') continue;
        const b = WB.box(x), h = x.type === 'text' && fab[x.id] ? fab[x.id].height : b.h;
        if (b.x > r.x + r.w || b.x + b.w < r.x || b.y > r.y + r.h || b.y + h < r.y) continue;
        const f = fab[x.id]; s += x.id + ':' + (x.updatedAt || '') + ':' + (f ? (f._wbSrc ? 2 : 1) : 0) + ';';
      }
      return s;
    }
    refreshCache(force) {
      const o = objs[this.id]; if (!o) return;
      const a = canvas.getActiveObject();
      if (canvas._currentTransform || (a && (a.type === 'activeSelection' || a.isEditing))) return; // render when the user is not mid-edit
      const v = WB.flipbookView(o), z = canvas.getZoom();
      let want = 1;
      for (const f0 of o.frames) { const fr = WB.flipbookRegion(f0); want = Math.max(want, Math.min(v.w / fr.w, v.h / fr.h)); }
      want = Math.max(1, this.minScale || 0, Math.min(4, Math.ceil(want * Math.max(0.5, z) * dpr() * 2) / 2));   // minScale: Animation mode stage wants sharper onion skins
      const rescale = !this.scale || want / this.scale > 1.4 || this.scale / want > 2;
      if (rescale) { this.scale = want; force = true; }
      const hide = Object.values(fab).filter((f) => f && f.wbType === 'flipbook');
      let n = 0;
      o.frames.forEach((f0, i) => {
        const fr = WB.flipbookRegion(f0);
        let s = this.sig(fr);
        if (WB.fbLayers(o)) {   // layers v1: layer settings + the source frames of held layers are part of the signature
          s += '|L' + JSON.stringify(o.layers);
          o.layers.forEach((l) => { if (l.hold) { const hf = o.frames[WB.fbHoldFrame(o, l)]; if (hf) s += '|H' + this.sig(WB.flipbookRegion(hf)); } });
        }
        const rk = fr.x + ',' + fr.y + ',' + fr.w + ',' + fr.h;
        if (!force && this.sigs[i] === s && this.rkeys[i] === rk && this.cache[i]) return;
        try { this.cache[i] = WB.renderFlipFrame(canvas, o, i, this.scale, hide, (id) => objs[id]); this.sigs[i] = s; this.rkeys[i] = rk; n++; } catch (e) { console.error('flipbook frame render', e); }
      });
      this.cache.length = o.frames.length; this.sigs.length = o.frames.length; this.rkeys.length = o.frames.length;
      if (n) { this.shown = -1; this._dk = null; canvas.requestRenderAll(); }   // the main canvas re-renders with the real viewport
    }
    // draw frame i into the player. The board player is plain (just the frame); the onion-skin / reference helpers
    // below (tint, drawRef) are used by the Animation mode stage (animmode-ui.js). If this.layers is set the player
    // view also draws them, bottom to top: reference → onion skins → the frame. Never on the board / snapshots / export.
    draw(i, tick) {
      const o = objs[this.id]; if (!o) return;
      const v = WB.flipbookView(o), z = canvas.getZoom(), k = Math.min(3, Math.max(0.5, z) * dpr());
      const W = Math.max(1, Math.round(v.w * k)), H = Math.max(1, Math.round(v.h * k)), cv = this.view;
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      const g = cv.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
      if (tick == null) tick = WB.flipbookTimeline(o).starts[i] || 0;
      const fit = (j) => { const f = o.frames[j] && WB.flipbookRegion(o.frames[j]); if (!f) return null; const s = Math.min(W / f.w, H / f.h), dw = f.w * s, dh = f.h * s; return { x: (W - dw) / 2, y: (H - dh) / 2, w: dw, h: dh }; };
      const img = this.cache[i], box = fit(i);   // whole frame incl. border, aspect kept, letterboxed
      const on = this.layers && o.onion && o.onion.on, ref = this.layers && o.ref && o.ref.on !== false ? o.ref : null;
      let layered = false;
      if (ref && box) layered = this.drawRef(g, o, ref, i, tick, box) || layered;
      if (on && box) {
        const op = this.localOnionOpacity != null ? this.localOnionOpacity : (o.onion.opacity || 0.5);
        const side = (cnt, dir, color) => {
          for (let d = Math.min(3, cnt | 0); d >= 1; d--) {
            const j = i + dir * d, im = this.cache[j], b = fit(j); if (j < 0 || j >= o.frames.length || !im || !b) continue;
            g.globalAlpha = op * (1 - (d - 1) / (Math.min(3, cnt) + 0.5)); g.drawImage(this.tint(im, color), b.x, b.y, b.w, b.h); layered = true;
          }
        };
        side(o.onion.before == null ? 1 : o.onion.before, -1, 'prev'); side(o.onion.after == null ? 1 : o.onion.after, 1, 'next');
        g.globalAlpha = 1;
      }
      if (img && box) {
        g.imageSmoothingQuality = 'high';
        if (layered) g.globalCompositeOperation = 'multiply';   // white paper lets the layers below show through
        g.drawImage(img, box.x, box.y, box.w, box.h);
        g.globalCompositeOperation = 'source-over';
      } else if (!o.frames.length) { g.fillStyle = '#888'; g.font = `${14 * k}px sans-serif`; g.textAlign = 'center'; g.fillText('no frames', W / 2, H / 2); }
      this.shown = i; this.shownKey = W + 'x' + H;
    }
    // onion-skin copy of a cached frame: ink becomes red (previous) / green (next), paper becomes transparent
    tint(im, which) {
      let t = this.tints.get(im); if (!t) { t = {}; this.tints.set(im, t); }
      if (t[which]) return t[which];
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      const g = c.getContext('2d'); g.drawImage(im, 0, 0);
      try {
        const d = g.getImageData(0, 0, c.width, c.height), p = d.data, rgb = which === 'prev' ? [229, 57, 53] : [30, 170, 80];
        for (let q = 0; q < p.length; q += 4) {
          const ink = 255 - (p[q] * 0.3 + p[q + 1] * 0.59 + p[q + 2] * 0.11);
          p[q] = rgb[0]; p[q + 1] = rgb[1]; p[q + 2] = rgb[2]; p[q + 3] = Math.min(255, ink * 1.4) * p[q + 3] / 255;
        }
        g.putImageData(d, 0, 0);
      } catch (e) { /* tainted canvas: fall back to the plain frame */ }
      return (t[which] = c);
    }
    // reference layer: o.ref = {kind:'video', src, offset (s)} | {kind:'images', images:[src per tick], offset (frames)}, opacity
    drawRef(g, o, ref, i, tick, box) {
      const op = this.localRefOpacity != null ? this.localRefOpacity : (ref.opacity || 0.3);
      let el = null, ew = 0, eh = 0;
      if (ref.kind === 'images') {
        const list = ref.images || [], j = Math.round(tick + (+ref.offset || 0)); const src = list[j]; if (!src) return false;
        let im = this.refImgs[src];
        if (!im) { im = this.refImgs[src] = new Image(); im.onload = () => { this._dk = null; }; im.src = src; }
        if (!im.complete || !im.naturalWidth) return false; el = im; ew = im.naturalWidth; eh = im.naturalHeight;
      } else if (ref.src) {
        let vd = this.refVideo;
        if (!vd || vd._src !== ref.src) {
          if (vd) vd.removeAttribute('src');
          vd = this.refVideo = document.createElement('video'); vd._src = ref.src; vd.muted = true; vd.preload = 'auto'; vd.playsInline = true;
          vd.addEventListener('seeked', () => { this._dk = null; }); vd.addEventListener('loadeddata', () => { this._dk = null; });
          vd.src = ref.src;
        }
        const t = Math.max(0, tick / ((o.fps || 10)) + (+ref.offset || 0));
        if (vd.readyState >= 1 && isFinite(vd.duration)) { const tt = Math.min(t, Math.max(0, vd.duration - 0.05)); if (Math.abs(vd.currentTime - tt) > 0.02 && !vd.seeking) vd.currentTime = tt; }
        if (vd.readyState < 2 || !vd.videoWidth) return false; el = vd; ew = vd.videoWidth; eh = vd.videoHeight;
      }
      if (!el) return false;
      const s = Math.min(box.w / ew, box.h / eh), dw = ew * s, dh = eh * s;
      g.globalAlpha = op; g.drawImage(el, box.x + (box.w - dw) / 2, box.y + (box.h - dh) / 2, dw, dh); g.globalAlpha = 1;
      return true;
    }
    update() {
      const o = objs[this.id]; if (!o) return;
      const t = now(), n = o.frames.length, i = WB.flipbookFrame(o, t), playing = !!o.playing && !WB.flipbookEnded(o, t);
      const W = Math.round(WB.flipbookView(o).w * Math.min(3, Math.max(0.5, canvas.getZoom()) * dpr()));
      // redraw when the frame, size or layer settings change (and every tick while a reference layer is on)
      const refOn = !!(this.layers && o.ref && o.ref.on !== false), tick = refOn ? WB.flipbookTick(o, t) : '';
      const dk = i + '|' + tick + '|' + (this.layers ? JSON.stringify(o.onion || '') + JSON.stringify(o.ref || '') : '') + '|' + (o.frames[i] ? o.frames[i].x + ',' + o.frames[i].y : '');
      if (!this.scrubbing && (i !== this.shown || dk !== this._dk || !this.shownKey || !this.shownKey.startsWith(W + 'x'))) { this._dk = dk; this.draw(i, refOn ? tick : null); }
      const lbl = `Frame ${i + 1} of ${n}`;
      if (!this.scrubbing && this.lbl.textContent !== lbl) this.lbl.textContent = lbl;
      const pl = playing ? '⏸ Pause' : '▶ Play';
      if (this.bPlay.textContent !== pl) { this.bPlay.textContent = pl; this.bPlay.classList.toggle('playing', playing); }
      const fl = `${o.fps || 10} fps`; if (this.fpsLbl.textContent !== fl) this.fpsLbl.textContent = fl;
      this.bSlow.disabled = (o.fps || 10) <= WB.FLIP_FPS_MIN; this.bFast.disabled = (o.fps || 10) >= WB.FLIP_FPS_MAX;
      if (String(this.scrub.max) !== String(Math.max(1, n))) this.scrub.max = Math.max(1, n);
      if (!this.scrubbing && +this.scrub.value !== i + 1) this.scrub.value = i + 1;
      if (this.cLoop.checked !== (o.loop !== false)) this.cLoop.checked = o.loop !== false;
      // sequence dropdown: one option per sequence ("Name · N"), "Custom frames" when frames match none, then "+ Add sequence…"
      const seqs = WB.flipbookSeqs(o), si = WB.flipbookSeqIndex(o);
      const key = JSON.stringify(seqs.map((q) => [q.name, q.frames.length])) + '|' + si + '|' + n;
      if (this._seqKey !== key && document.activeElement !== this.selSeq) {
        this._seqKey = key; const sel = this.selSeq; sel.textContent = '';
        seqs.forEach((q, i) => { const op = mk('option', null, `${q.name || 'Sequence ' + (i + 1)} · ${q.frames.length}`); op.value = String(i); sel.appendChild(op); });
        if (si < 0) { const op = mk('option', null, seqs.length ? `Custom frames · ${n}` : `Frames · ${n}`); op.value = 'custom'; sel.appendChild(op); }
        const add = mk('option', null, '+ Add sequence…'); add.value = 'add'; sel.appendChild(add);
        sel.value = si >= 0 ? String(si) : 'custom';
      }
    }
    destroy() { this.el.remove(); }
  }

  /* ---- sequences ---- */
  // switching = one ordinary object update (synced + persisted like any edit); the server re-anchors the clock
  function switchSeq(id, i, extraSeqs) {
    const o = objs[id]; if (!o) return;
    const seqs = extraSeqs || WB.flipbookSeqs(o), q = seqs[i]; if (!q) return;
    const patch = { id, seq: i, frames: q.frames.map((f) => (f.hold > 1 ? { x: f.x, y: f.y, w: f.w, h: f.h, hold: f.hold } : { x: f.x, y: f.y, w: f.w, h: f.h })), frame: 0, playing: false, fbAt: now() };
    if (extraSeqs) patch.sequences = extraSeqs;
    app.doOp({ kind: 'update', patches: [patch] });
    const c = ctls[id]; if (c) { c._seqKey = null; c.refreshCache(true); }
    app.toast(`📖 ${q.name} · ${q.frames.length} frames`, 1500);
  }
  const r2 = (v) => Math.round(v * 100) / 100;
  // frame rects fully inside a board region: the most common size wins, ordered top->bottom, left->right
  function rectsIn(r) {
    const c = Object.values(objs).filter((x) => x.type === 'rect' && x.w >= 10 && x.h >= 10 && x.x >= r.x && x.y >= r.y && x.x + x.w <= r.x + r.w && x.y + x.h <= r.y + r.h);
    const cnt = {}; for (const x of c) { const k = Math.round(x.w) + 'x' + Math.round(x.h); cnt[k] = (cnt[k] || 0) + 1; }
    const best = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0]; if (!best) return [];
    return c.filter((x) => Math.round(x.w) + 'x' + Math.round(x.h) === best).sort((a, b) => (Math.abs(a.y - b.y) > 20 ? a.y - b.y : a.x - b.x))
      .map((x) => ({ x: r2(x.x), y: r2(x.y), w: r2(x.w), h: r2(x.h) }));
  }
  function rowFrames(str) {   // "x0,y0,w,h,n[,gap]"
    const v = String(str || '').split(/[\s,]+/).filter(Boolean).map(Number);
    if (v.length < 5 || v.some((x) => !isFinite(x)) || v[2] <= 0 || v[3] <= 0 || v[4] < 1 || v[4] > 500) return null;
    const gap = v.length > 5 ? v[5] : 12;
    return Array.from({ length: Math.round(v[4]) }, (_, i) => ({ x: r2(v[0] + i * (v[2] + gap)), y: v[1], w: v[2], h: v[3] }));
  }
  function askRow(id, name) {
    const s = window.prompt(`Frames for “${name}” as a row: x0, y0, w, h, n, gap\n(e.g. 100, 2140, 150, 210, 20, 12)`, '');
    if (s == null) return;
    const fr = rowFrames(s); if (!fr) { app.toast('⚠ Row needs x0,y0,w,h,n[,gap] numbers'); return; }
    commitSeq(id, name, fr);
  }
  function commitSeq(id, name, frames) {
    const o = objs[id]; if (!o || !frames.length) return;
    const seqs = WB.flipbookSeqs(o).map((q) => ({ name: q.name, frames: q.frames }));
    // keep the frames that are loaded now, if they aren't a sequence yet
    if (WB.flipbookSeqIndex(o) < 0 && (o.frames || []).length) seqs.push({ name: seqs.length ? 'Custom frames' : 'Original', frames: o.frames });
    const at = seqs.findIndex((q) => q.name === name);
    if (at >= 0) seqs[at] = { name, frames }; else seqs.push({ name, frames });
    switchSeq(id, at >= 0 ? at : seqs.length - 1, seqs);
  }
  function addSequence(id) {
    const o = objs[id]; if (!o) return;
    const name = (window.prompt('Name for the new sequence:', `Sequence ${WB.flipbookSeqs(o).length + 1}`) || '').trim().slice(0, 60);
    if (!name) return;
    // drag-select a box around the frame rects; or type the row numbers
    const host = canvas.upperCanvasEl.getBoundingClientRect();
    const ov = mk('div', 'wbf-pick'); ov.style.cssText = `position:fixed;left:${host.left}px;top:${host.top}px;width:${host.width}px;height:${host.height}px;z-index:50;cursor:crosshair;background:rgba(47,128,237,.06)`;
    const hint = mk('div', 'wbf-pick-hint', `Drag a box around the frames for “${name}” · `);
    const bRow = mk('button', null, 'Enter row numbers'), bCancel = mk('button', null, 'Cancel');
    hint.append(bRow, document.createTextNode(' '), bCancel); ov.appendChild(hint);
    const box = mk('div', 'wbf-pick-box'); box.style.display = 'none'; ov.appendChild(box);
    document.body.appendChild(ov);
    const done = () => { ov.remove(); window.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); done(); app.toast('Add sequence cancelled'); } };
    window.addEventListener('keydown', onKey, true);
    bCancel.onclick = (e) => { e.stopPropagation(); done(); };
    bRow.onclick = (e) => { e.stopPropagation(); done(); askRow(id, name); };
    for (const b of [bRow, bCancel]) b.addEventListener('pointerdown', (e) => e.stopPropagation());
    let st = null;
    ov.addEventListener('pointerdown', (e) => { st = { x: e.clientX, y: e.clientY }; ov.setPointerCapture(e.pointerId); box.style.display = 'block'; move(e); });
    const move = (e) => { if (!st) return; const x = Math.min(st.x, e.clientX) - host.left, y = Math.min(st.y, e.clientY) - host.top; box.style.cssText = `display:block;position:absolute;left:${x}px;top:${y}px;width:${Math.abs(e.clientX - st.x)}px;height:${Math.abs(e.clientY - st.y)}px;border:2px dashed #2f80ed;background:rgba(47,128,237,.08)`; };
    ov.addEventListener('pointermove', move);
    ov.addEventListener('pointerup', (e) => {
      if (!st) return;
      const v = canvas.viewportTransform, z = v[0];
      const toB = (cx, cy) => ({ x: (cx - host.left - v[4]) / z, y: (cy - host.top - v[5]) / z });
      const a = toB(Math.min(st.x, e.clientX), Math.min(st.y, e.clientY)), b = toB(Math.max(st.x, e.clientX), Math.max(st.y, e.clientY));
      st = null; done();
      const fr = rectsIn({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y });
      if (!fr.length) { app.toast('No frame rects inside that box – enter the row numbers instead', 2500); askRow(id, name); return; }
      commitSeq(id, name, fr);
    });
  }

  function position() {
    const v = canvas.viewportTransform, z = v[0], tool = app.getTool();
    const sel = new Set(app.selectedIds());
    const pass = (tool !== 'select' && tool !== 'hybrid') || app.isPanning() || canvas._currentTransform || canvas._groupSelector;
    for (const [id, c] of Object.entries(ctls)) {
      const f = fab[id], o = objs[id]; if (!f || !o) continue;
      let g = f.group || app.inTransform(f) ? WB.fromFabric(f, o) : app.dispOf(id) || o;
      if (c.resizeTo) g = Object.assign({}, g, c.resizeTo);
      const w = Math.max(80, g.w), h = Math.max(BAR + CTRL + 20, g.h) - BAR;
      const css = `matrix(${z},0,0,${z},${Math.round((g.x * z + v[4]) * 100) / 100},${Math.round(((g.y + BAR) * z + v[5]) * 100) / 100})`;
      if (c._css !== css) { c.el.style.transform = css; c._css = css; }
      const dim = w + 'x' + h; if (c._dim !== dim) { c.el.style.width = w + 'px'; c.el.style.height = h + 'px'; c._dim = dim; }
      const vis = f.visible !== false ? '' : 'none'; if (c.el.style.display !== vis) c.el.style.display = vis;
      const op = String(o.opacity == null ? 1 : o.opacity); if (c.el.style.opacity !== op) c.el.style.opacity = op;
      const pe = pass || sel.has(id) ? 'none' : 'auto'; if (c.el.style.pointerEvents !== pe) c.el.style.pointerEvents = pe;
      c.el.classList.toggle('selected', sel.has(id));
    }
  }
  function sync() {
    for (const id of Object.keys(ctls)) if (!objs[id] || objs[id].type !== 'flipbook' || !fab[id]) { ctls[id].destroy(); delete ctls[id]; }
    for (const o of Object.values(objs)) if (o.type === 'flipbook' && fab[o.id] && !ctls[o.id]) { ctls[o.id] = new FlipCtl(o.id); ctls[o.id].refreshCache(true); }
  }
  let lastSync = 0;
  function frame() {
    const t = performance.now(); if (t - lastSync > 250) { lastSync = t; sync(); }   // O(objects) scan 4x/s, not every frame
    position();
    for (const c of Object.values(ctls)) c.update();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  setInterval(() => { for (const c of Object.values(ctls)) c.refreshCache(false); }, 500);

  app.onMessage((m) => {
    if (m.t !== 'flipbook') return;
    const o = objs[m.id]; if (!o) return;
    objs[m.id] = Object.assign({}, o, m.state);
    if (m.origin === 'api' && m.actor) {
      const s = m.state || {}, verb = { speed: `set speed ${s.speed}×`, play: '▶ played', pause: '⏸ paused', step: `stepped to frame ${s.frame + 1}`, seek: `jumped to frame ${s.frame + 1}`, fps: `set ${s.fps} fps`, loop: s.loop ? 'turned loop on' : 'turned loop off', stop: '⏹ stopped' }[m.action] || 'changed';
      app.toast(`${m.actor.kind === 'agent' ? '🤖 ' : ''}${m.actor.name} ${verb} the flip book`, 1600);
    }
  });
  window.WBFlip = { ctls, act, switchSeq, commitSeq, rectsIn, rowFrames, addSequence };
})();
