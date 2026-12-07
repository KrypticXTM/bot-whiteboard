/* Shared whiteboard model + Fabric mapping. Used by: browser UI, headless snapshot renderer, and (geometry only) the Node server. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(null);
  else root.WB = factory(root.fabric);
})(typeof self !== 'undefined' ? self : this, function (fabric) {
  const WB = {};
  WB.TYPES = ['rect', 'ellipse', 'line', 'arrow', 'path', 'text', 'image', 'video', 'flipbook'];
  WB.ANIM_PROPS = ['x', 'y', 'w', 'h', 'rotation', 'x1', 'y1', 'x2', 'y2', 'opacity', 'fontSize', 'strokeWidth'];
  WB.DEFAULT_FONT = 'Arial, "Liberation Sans", "DejaVu Sans", Helvetica, sans-serif';

  WB.estimateTextHeight = function (o) {
    const fs = o.fontSize || 24, lh = o.lineHeight || 1.16;
    const cpl = Math.max(1, Math.floor((o.w || 200) / (fs * 0.55)));
    let lines = 0;
    for (const l of String(o.text == null ? '' : o.text).split('\n')) lines += Math.max(1, Math.ceil(l.length / cpl));
    return Math.round(lines * fs * lh * 100) / 100;
  };
  WB.isLine = (o) => o && (o.type === 'line' || o.type === 'arrow');
  WB.lineBox = function (o) {
    const x = Math.min(o.x1, o.x2), y = Math.min(o.y1, o.y2);
    return { x, y, w: Math.abs(o.x2 - o.x1), h: Math.abs(o.y2 - o.y1) };
  };
  WB.box = function (o) { return WB.isLine(o) ? WB.lineBox(o) : { x: o.x, y: o.y, w: o.w || 0, h: o.h || 0 }; };
  WB.center = function (o) { const b = WB.box(o); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; };

  // clip ray from box center toward point p to the box (or ellipse) boundary, plus gap
  function clip(o, p, gap) {
    const b = WB.box(o), c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const dx = p.x - c.x, dy = p.y - c.y;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return c;
    const a = b.w / 2 + gap, bb = b.h / 2 + gap;
    let t;
    if (o.type === 'ellipse') t = 1 / Math.sqrt((dx / a) ** 2 + (dy / bb) ** 2);
    else t = Math.min(Math.abs(dx) > 1e-6 ? a / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-6 ? bb / Math.abs(dy) : Infinity);
    t = Math.min(t, 1);
    return { x: c.x + dx * t, y: c.y + dy * t };
  }
  // returns updated endpoints for a connector (line/arrow with fromId/toId), or null
  WB.resolveConnector = function (o, get) {
    if (!WB.isLine(o) || (!o.fromId && !o.toId)) return null;
    const A = o.fromId && get(o.fromId), B = o.toId && get(o.toId);
    if (!A && !B) return null;
    const gap = 4;
    const pa = A ? WB.center(A) : { x: o.x1, y: o.y1 };
    const pb = B ? WB.center(B) : { x: o.x2, y: o.y2 };
    const s = A ? clip(A, pb, gap) : pa;
    const e = B ? clip(B, pa, gap + (o.headEnd ? 0 : 0)) : pb;
    const r = (v) => Math.round(v * 100) / 100;
    return { x1: r(s.x), y1: r(s.y), x2: r(e.x), y2: r(e.y) };
  };

  /* ---------------- video (shared player) ---------------- */
  WB.VIDEO_BAR = 28; // drag-handle bar height (board units) at the top of a video object; the player fills the rest
  WB.VIDEO_EXT = /\.(mp4|m4v|webm|ogv|ogg|mov)(?:[?#].*)?$/i;
  function parseStart(v) {
    if (v == null || v === '') return 0;
    if (/^\d+(\.\d+)?$/.test(v)) return +v;
    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(v);
    return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
  }
  // -> {provider:'youtube'|'vimeo'|'file', videoId?, hash?, start} or null
  WB.parseVideo = function (url) {
    if (!url || typeof url !== 'string') return null;
    url = url.trim();
    let q = {};
    try { const u = new URL(url, 'http://local'); u.searchParams.forEach((v, k) => (q[k] = v)); if (u.hash && /t=/.test(u.hash)) q.t = /t=([^&]+)/.exec(u.hash)[1]; } catch (e) { }
    let m = /(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i.exec(url);
    if (m) return { provider: 'youtube', videoId: m[1], start: parseStart(q.t || q.start) };
    m = /vimeo\.com\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d+)(?:\/([0-9a-f]{6,}))?/i.exec(url);
    if (m) return { provider: 'vimeo', videoId: m[1], hash: m[2] || q.h || null, start: parseStart(q.t || (q['#t'])) };
    if (/^\/uploads\/[\w.-]+$/.test(url) || (/^https?:\/\//i.test(url) && WB.VIDEO_EXT.test(url))) return { provider: 'file', start: parseStart(q.t) };
    return null;
  };
  WB.videoLabel = function (o) {
    const p = o.provider === 'youtube' ? 'YouTube' : o.provider === 'vimeo' ? 'Vimeo' : 'Video';
    return o.title ? `${p} · ${o.title}` : o.provider === 'file' ? `${p} · ${String(o.src || '').split('/').pop().split('?')[0]}` : `${p} · ${o.videoId || ''}`;
  };
  // playback position (seconds) of a server-held {playing,t,rate,updatedAt} state at time `now` (ms)
  WB.videoTime = function (pb, now) {
    if (!pb) return 0;
    return Math.max(0, (pb.t || 0) + (pb.playing ? ((now - (pb.updatedAt || now)) / 1000) * (pb.rate || 1) : 0));
  };

  /* ---------------- flip book player (shared frame clock) ---------------- */
  WB.FLIP_BAR = 28;    // drag-handle bar at the top (board units)
  WB.FLIP_CTRL = 96;   // controls strip at the bottom (board units)
  WB.FLIP_FPS_MIN = 1; WB.FLIP_FPS_MAX = 24;
  // Timeline clock. Each drawing (frame) can be held for several ticks: frames[i].hold (1–99, default 1). One tick lasts
  // 1/(fps*speed) s; speed (0.25–2, default 1) is a shared multiplier. The clock is anchored at {frame, fbAt}: while playing,
  // tick(now) = start(frame) + floor((now - fbAt) * fps * speed / 1000) (wrapping when looping), and the drawing shown is the
  // one whose hold covers that tick. Without holds and at speed 1 this is exactly frame + floor((now-fbAt)*fps/1000).
  WB.FLIP_HOLD_MAX = 99;
  WB.FLIP_SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2];
  WB.flipHold = function (f) { const h = Math.round(Number(f && f.hold) || 1); return Math.max(1, Math.min(WB.FLIP_HOLD_MAX, h)); };
  WB.flipbookSpeed = function (o) { const v = Number(o && o.speed); return isFinite(v) && v > 0 ? Math.max(0.25, Math.min(2, v)) : 1; };
  // {starts:[tick where drawing i starts], total ticks}
  WB.flipbookTimeline = function (o) {
    const fr = (o && o.frames) || [], starts = new Array(fr.length); let t = 0;
    for (let i = 0; i < fr.length; i++) { starts[i] = t; t += WB.flipHold(fr[i]); }
    return { starts, total: t };
  };
  WB.flipbookFrameAtTick = function (o, tick) {
    const fr = (o && o.frames) || []; let t = 0;
    for (let i = 0; i < fr.length; i++) { t += WB.flipHold(fr[i]); if (tick < t) return i; }
    return Math.max(0, fr.length - 1);
  };
  WB.flipbookTick = function (o, now) {
    const n = (o && o.frames && o.frames.length) || 0;
    if (!n) return 0;
    const tl = WB.flipbookTimeline(o), f0 = Math.max(0, Math.min(n - 1, Math.round(o.frame || 0))), t0 = tl.starts[f0];
    if (!o.playing) return t0;
    const adv = Math.floor(Math.max(0, (now - (o.fbAt || now))) * (o.fps || 10) * WB.flipbookSpeed(o) / 1000);
    return o.loop === false ? Math.min(tl.total - 1, t0 + adv) : (t0 + adv) % tl.total;
  };
  // current frame index (0-based) of a flipbook at server time `now` (ms)
  WB.flipbookFrame = function (o, now) {
    const n = (o && o.frames && o.frames.length) || 0;
    if (!n) return 0;
    if (!o.playing) return Math.max(0, Math.min(n - 1, Math.round(o.frame || 0)));
    return WB.flipbookFrameAtTick(o, WB.flipbookTick(o, now));
  };
  // true when a non-looping flipbook has run off its last tick
  WB.flipbookEnded = function (o, now) {
    const n = (o && o.frames && o.frames.length) || 0;
    if (!(n && o.playing && o.loop === false)) return false;
    const tl = WB.flipbookTimeline(o), f0 = Math.max(0, Math.min(n - 1, Math.round(o.frame || 0)));
    return tl.starts[f0] + Math.floor(Math.max(0, now - (o.fbAt || now)) * (o.fps || 10) * WB.flipbookSpeed(o) / 1000) >= tl.total - 1;
  };
  // frame notes: o.notes = [{id, fr:{x,y,w,h}, text, by, at}] pinned to a frame rect (so they follow reordering);
  // returns them with n = current 0-based frame index (-1 when that frame is no longer in the timeline)
  WB.flipbookNotes = function (o) {
    const fr = (o && o.frames) || [];
    return (Array.isArray(o && o.notes) ? o.notes : []).filter((q) => q && q.fr).map((q) => {
      let n = fr.findIndex((f) => Math.abs(f.x - q.fr.x) < 0.6 && Math.abs(f.y - q.fr.y) < 0.6 && Math.abs(f.w - q.fr.w) < 0.6 && Math.abs(f.h - q.fr.h) < 0.6);
      return Object.assign({}, q, { n });
    });
  };
  // frame region actually rendered: the frame rect grown by a small margin so its whole border (stroke) is included
  WB.FLIP_PAD = 3;
  // sequences: o.sequences = [{name, frames:[{x,y,w,h}]}], o.seq = active index (or name). o.frames always holds the
  // active sequence's frames (plain-`frames` flip books without sequences keep working unchanged).
  WB.flipbookSeqs = function (o) { return Array.isArray(o && o.sequences) ? o.sequences.filter((q) => q && Array.isArray(q.frames)) : []; };
  WB.sameFrames = function (a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) { const p = a[i], q = b[i]; if (Math.abs(p.x - q.x) > 0.5 || Math.abs(p.y - q.y) > 0.5 || Math.abs(p.w - q.w) > 0.5 || Math.abs(p.h - q.h) > 0.5) return false; }
    return true;
  };
  // index of the active sequence, or -1 when `frames` doesn't match any (custom frames)
  WB.flipbookSeqIndex = function (o) {
    const seqs = WB.flipbookSeqs(o); if (!seqs.length) return -1;
    let i = typeof o.seq === 'string' ? seqs.findIndex((q) => q.name === o.seq) : Number.isInteger(o.seq) ? o.seq : -1;
    if (i >= 0 && i < seqs.length && WB.sameFrames(seqs[i].frames, o.frames)) return i;
    return seqs.findIndex((q) => WB.sameFrames(q.frames, o.frames));
  };
  WB.flipbookRegion = function (fr) { const p = WB.FLIP_PAD; return { x: fr.x - p, y: fr.y - p, w: fr.w + 2 * p, h: fr.h + 2 * p }; };
  WB.flipbookView = function (o) { const top = WB.FLIP_BAR, h = Math.max(20, (o.h || 0) - WB.FLIP_BAR - WB.FLIP_CTRL); return { x: o.x, y: o.y + top, w: o.w, h }; };
  // render board region r={x,y,w,h} of a (Static)Canvas at `scale` px per board unit, hiding `hide` objects; returns a canvas element
  WB.renderRegion = function (cv, r, scale, hide) {
    const z = cv.getZoom(), v = cv.viewportTransform;
    const hidden = (hide || []).filter((f) => f && f.visible !== false); hidden.forEach((f) => (f.visible = false));
    try {
      return cv.toCanvasElement(scale / z, { left: r.x * z + v[4], top: r.y * z + v[5], width: r.w * z, height: r.h * z });
    } finally { hidden.forEach((f) => (f.visible = true)); }
  };

  /* ---- flip book layers (layers v1) ----
   * o.layers = [{id, name, base?, visible?:false, locked?:true, opacity?:<1, hold?:true, holdFrom?:'x,y,w,h'}] bottom → top; o.layerActive = id.
   * Board objects join a layer with obj.layer = <layer id>. Untagged objects (and tags this flip book does not know) belong to the
   * base layer, so a flip book without `layers` (every existing one) renders exactly as before. Frame rects are "paper" (always
   * at the bottom, in no layer); pen markup (markup:true) is never tagged and renders with the base layer. A held layer
   * (hold:true) is drawn from its source frame (holdFrom, default frame 1) into every frame. */
  WB.FB_LAYER_NAMES = ['Background', 'Character', 'Effects', 'Text'];
  WB.fbLayers = (o) => (o && Array.isArray(o.layers) && o.layers.length ? o.layers : null);
  WB.fbBaseIndex = (o) => { const L = WB.fbLayers(o); if (!L) return -1; const b = L.findIndex((l) => l.base); return b >= 0 ? b : 0; };
  WB.fbLayerIndex = (o, x) => { const L = WB.fbLayers(o); if (!L) return -1; if (x && x.layer) { const i = L.findIndex((l) => l.id === x.layer); if (i >= 0) return i; } return WB.fbBaseIndex(o); };
  WB.fbFrameKey = (f) => (f ? [f.x, f.y, f.w, f.h].join(',') : '');
  WB.fbHoldFrame = (o, l) => { const fr = (o && o.frames) || []; const k = l && l.holdFrom; const i = k ? fr.findIndex((f) => WB.fbFrameKey(f) === k) : -1; return i >= 0 ? i : 0; };
  WB.fbLayerOpacity = (l) => (l && l.opacity != null ? Math.max(0, Math.min(1, +l.opacity)) : 1);
  WB.fbIsPaper = (o, x) => !!(x && x.type === 'rect' && o && (o.frames || []).some((f) => Math.abs(f.x - x.x) < 1 && Math.abs(f.y - x.y) < 1 && Math.abs(f.w - x.w) < 1 && Math.abs(f.h - x.h) < 1));
  WB.fbLayerable = (x) => !!(x && x.type !== 'flipbook' && x.type !== 'video');
  const hitB = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  WB.fbInFrames = (o, b) => (o.frames || []).some((f) => hitB(b, WB.flipbookRegion(f)));
  // rendering class of a board object for flip book o: -2 = not part of it, -1 = paper, else layer index (markup → base)
  WB.fbClass = (o, x, b) => {
    if (!WB.fbLayerable(x)) return -2;
    if (b && !WB.fbInFrames(o, b)) return -2;
    if (WB.fbIsPaper(o, x)) return -1;
    if (!WB.fbLayers(o)) return 0;   // no layers: everything is the one implicit layer
    if (x.markup === true) return WB.fbBaseIndex(o);
    return WB.fbLayerIndex(o, x);
  };
  // stable order for one layered flip book: keep the slots its objects occupy, refill them as paper → layer 0 → layer 1 … (z inside)
  WB.fbSlotSort = (list, o, objOf, boxOf) => {
    const slots = [], items = [];
    list.forEach((f, k) => { const x = objOf(f); if (!x) return; const c = WB.fbClass(o, x, boxOf(f, x)); if (c === -2) return; slots.push(k); items.push({ f, c, k }); });
    if (items.length < 2) return list;
    items.sort((a, b) => a.c - b.c || a.k - b.k);
    slots.forEach((k, j) => { list[k] = items[j].f; });
    return list;
  };
  // render a set of layer classes of region r: everything else hidden
  function renderClasses(cv, r, scale, hide, want, o, objOf) {
    const hid = [], raw = [];
    for (const f of cv.getObjects()) {
      if (!f.wbId) continue; const x = objOf(f.wbId); if (!x) continue;
      const c = WB.fbClass(o, x, null);
      if (c === -2 || !want.has(c)) { if (f.visible !== false) { f.visible = false; hid.push(f); } }
      else if (f._wbLayerK != null) { raw.push([f, f.opacity]); f.opacity = f._wbRawOp; }   // Animation mode stage preview multiplies opacity locally
    }
    try { return WB.renderRegion(cv, r, scale, hide); }
    finally { hid.forEach((f) => (f.visible = true)); raw.forEach(([f, v]) => (f.opacity = v)); }
  }
  // frame i of flip book o, all visible layers composited (falls back to the plain region render when there are no layers)
  WB.renderFlipFrame = function (cv, o, i, scale, hide, objOf) {
    const fr = o.frames[i], region = WB.flipbookRegion(fr), L = WB.fbLayers(o);
    if (!L) return WB.renderRegion(cv, region, scale, hide);
    // passes bottom → top: neighbouring plain layers (visible, opacity 1, not held) share one pass so a migrated flip book renders
    // pixel-identical to the single-layer render; held / translucent layers get their own pass
    const passes = []; let cur = null;   // (pen markup follows the base layer: hidden with it)
    L.forEach((l, li) => {
      if (l.visible === false) return;
      const plain = !l.hold && WB.fbLayerOpacity(l) === 1;
      if (plain) { if (!cur) { cur = { want: new Set(), op: 1, region }; passes.push(cur); } cur.want.add(li); }
      else { cur = null; passes.push({ want: new Set([li]), op: WB.fbLayerOpacity(l), region: l.hold ? WB.flipbookRegion(o.frames[WB.fbHoldFrame(o, l)] || fr) : region }); }
    });
    if (passes[0] && passes[0].op === 1 && passes[0].region === region) passes[0].want.add(-1); else passes.unshift({ want: new Set([-1]), op: 1, region });
    const imgs = passes.map((p) => ({ p, im: renderClasses(cv, p.region, scale, hide, p.want, o, objOf) }));
    if (imgs.length === 1 && imgs[0].p.op === 1) return imgs[0].im;
    const W = imgs[0].im.width, H = imgs[0].im.height;
    const out = (typeof document !== 'undefined' ? document.createElement('canvas') : null); out.width = W; out.height = H;
    const g = out.getContext('2d');
    for (const { p, im } of imgs) { g.globalAlpha = p.op; g.drawImage(im, 0, 0, W, H); }
    g.globalAlpha = 1;
    return out;
  };
  // one layer of a region (Animation mode held-layer overlay)
  WB.renderFlipLayer = (cv, o, li, r, scale, hide, objOf) => renderClasses(cv, r, scale, hide, new Set([li]), o, objOf);

  // smooth path data string from local points
  WB.pathData = function (pts) {
    if (!pts || !pts.length) return 'M 0 0 L 0.01 0';
    if (pts.length === 1) return `M ${pts[0][0]} ${pts[0][1]} L ${pts[0][0] + 0.01} ${pts[0][1]}`;
    if (pts.length === 2) return `M ${pts[0][0]} ${pts[0][1]} L ${pts[1][0]} ${pts[1][1]}`;
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      d += ` Q ${pts[i][0]} ${pts[i][1]} ${mx} ${my}`;
    }
    const l = pts[pts.length - 1];
    d += ` L ${l[0]} ${l[1]}`;
    return d;
  };

  if (!fabric) return WB;

  /* ---------------- Fabric side ---------------- */
  fabric.Object.prototype.objectCaching = true;
  // fabric's default 256px minimum cache side gives every tiny (zoomed-out) object a >=256x256 cache bitmap:
  // ~400 MB of canvases and ~0.2 ms per object per frame on a 2.4k-object board. Size caches to what is drawn.
  fabric.minCacheSideLimit = 8;
  // fabric 5.3 sets the invalid textBaseline 'alphabetical' (console spam); use the valid 'alphabetic'
  const _sts = fabric.Text.prototype._setTextStyles;
  fabric.Text.prototype._setTextStyles = function (ctx, charStyle, forMeasuring) { _sts.call(this, ctx, charStyle, forMeasuring); ctx.textBaseline = 'alphabetic'; };

  WB.ARROW_MIN_PX = 12; WB.ARROW_MAX_FRAC = 0.45;
  fabric.WbLine = fabric.util.createClass(fabric.Line, {
    type: 'wbline',
    headEnd: false,
    headStart: false,
    objectCaching: false,
    padding: 6,
    _render: function (ctx) {
      const p = this.calcLinePoints();
      const sw = this.strokeWidth || 1;
      const ha = 0.45;
      const ang = Math.atan2(p.y2 - p.y1, p.x2 - p.x1), len = Math.hypot(p.x2 - p.x1, p.y2 - p.y1);
      // arrowhead length (board units): bigger default, at least WB.ARROW_MIN_PX on screen at the current zoom (so arrows stay arrows when
      // zoomed out), never more than 45% of the line. Exports at scale 1 = the 100% view. Visual only – no data change.
      const zm = (this.canvas && this.canvas.getZoom && this.canvas.getZoom()) || 1;
      const hl = Math.min(Math.max(18, sw * 4.5, WB.ARROW_MIN_PX / Math.max(1e-3, zm)), len * WB.ARROW_MAX_FRAC);
      let sx = p.x1, sy = p.y1, ex = p.x2, ey = p.y2;
      const sh = Math.min(hl * 0.8, len / 2);   // the line stops under the head (head is ≤45% of the line, so both heads fit)
      if (this.headEnd) { ex -= Math.cos(ang) * sh; ey -= Math.sin(ang) * sh; }
      if (this.headStart) { sx += Math.cos(ang) * sh; sy += Math.sin(ang) * sh; }
      ctx.save();
      ctx.lineWidth = sw; ctx.strokeStyle = this.stroke || '#000'; ctx.fillStyle = this.stroke || '#000';
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      if (this.strokeDashArray && this.strokeDashArray.length) ctx.setLineDash(this.strokeDashArray);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
      ctx.setLineDash([]);
      const head = (tx, ty, a) => {
        ctx.beginPath(); ctx.moveTo(tx, ty);
        ctx.lineTo(tx - hl * Math.cos(a - ha), ty - hl * Math.sin(a - ha));
        ctx.lineTo(tx - hl * Math.cos(a + ha), ty - hl * Math.sin(a + ha));
        ctx.closePath(); ctx.fill();
      };
      if (this.headEnd && len > 0) head(p.x2, p.y2, ang);
      if (this.headStart && len > 0) head(p.x1, p.y1, ang + Math.PI);
      ctx.restore();
    },
  });

  // video placeholder: dark box with a drag-handle bar on top. The UI lays a live player (DOM overlay) over the area below the bar.
  fabric.WbVideo = fabric.util.createClass(fabric.Rect, {
    type: 'wbvideo',
    objectCaching: false,
    wbLabel: 'Video',
    _render: function (ctx) {
      const w = this.width, h = this.height, x = -w / 2, y = -h / 2, bar = Math.min(WB.VIDEO_BAR, h);
      ctx.save();
      ctx.fillStyle = '#111318'; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#2b3140'; ctx.fillRect(x, y, w, bar);
      ctx.fillStyle = '#8a93a6';
      for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) { ctx.beginPath(); ctx.arc(x + 10 + j * 5, y + bar / 2 - 5 + i * 5, 1.3, 0, 2 * Math.PI); ctx.fill(); }
      ctx.beginPath(); ctx.rect(x + 22, y, Math.max(0, w - 28), bar); ctx.clip();
      ctx.fillStyle = '#e8ecf3'; ctx.font = 'bold 13px Arial, "DejaVu Sans", sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
      ctx.fillText('\u25B6 ' + (this.wbLabel || 'Video') + '  \u00B7  shared player', x + 24, y + bar / 2 + 0.5);
      ctx.restore();
      ctx.save();
      const by = y + bar, bh = h - bar, r = Math.max(4, Math.min(34, bh / 5, w / 8));
      if (bh > 12) {
        ctx.fillStyle = 'rgba(255,255,255,0.14)'; ctx.beginPath(); ctx.arc(0, by + bh / 2, r * 1.4, 0, 2 * Math.PI); ctx.fill();
        ctx.fillStyle = '#e8ecf3'; ctx.beginPath(); ctx.moveTo(-r * 0.5, by + bh / 2 - r * 0.7); ctx.lineTo(r * 0.8, by + bh / 2); ctx.lineTo(-r * 0.5, by + bh / 2 + r * 0.7); ctx.closePath(); ctx.fill();
      }
      if (this.stroke && this.strokeWidth) { ctx.lineWidth = this.strokeWidth; ctx.strokeStyle = this.stroke; ctx.strokeRect(x, y, w, h); }
      ctx.restore();
    },
  });

  // flip book player: drag bar + view area (shows the current frame bitmap if one is attached) + controls strip.
  // In the live UI a DOM overlay with the real controls sits over everything below the bar.
  fabric.WbFlipbook = fabric.util.createClass(fabric.Rect, {
    type: 'wbflipbook',
    objectCaching: false,
    wbLabel: 'Flip book',
    wbFrameImg: null,
    _render: function (ctx) {
      const w = this.width, h = this.height, x = -w / 2, y = -h / 2, bar = Math.min(WB.FLIP_BAR, h), ctl = Math.min(WB.FLIP_CTRL, Math.max(0, h - bar));
      const vh = Math.max(0, h - bar - ctl);
      ctx.save();
      ctx.fillStyle = '#1d2230'; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#2b3140'; ctx.fillRect(x, y, w, bar);
      ctx.fillStyle = '#8a93a6';
      for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) { ctx.beginPath(); ctx.arc(x + 10 + j * 5, y + bar / 2 - 5 + i * 5, 1.3, 0, 2 * Math.PI); ctx.fill(); }
      ctx.save(); ctx.beginPath(); ctx.rect(x + 22, y, Math.max(0, w - 28), bar); ctx.clip();
      ctx.fillStyle = '#e8ecf3'; ctx.font = 'bold 13px Arial, "DejaVu Sans", sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
      ctx.fillText('\uD83D\uDCD6 ' + (this.wbLabel || 'Flip book'), x + 24, y + bar / 2 + 0.5);
      ctx.restore();
      ctx.fillStyle = '#ffffff'; ctx.fillRect(x, y + bar, w, vh);
      const img = this.wbFrameImg;
      if (img && img.width && vh > 4) {
        const k = Math.min(w / img.width, vh / img.height), dw = img.width * k, dh = img.height * k;
        ctx.drawImage(img, x + (w - dw) / 2, y + bar + (vh - dh) / 2, dw, dh);
      }
      if (ctl > 10) {
        ctx.fillStyle = '#e8ecf3'; ctx.font = '14px Arial, "DejaVu Sans", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(this.wbStatus || '', 0, y + bar + vh + ctl / 2);
      }
      if (this.stroke && this.strokeWidth) { ctx.lineWidth = this.strokeWidth; ctx.strokeStyle = this.stroke; ctx.strokeRect(x, y, w, h); }
      ctx.restore();
    },
  });

  function common(o) {
    const locked = !!o.locked;
    return {
      originX: 'center', originY: 'center',
      angle: o.rotation || 0,
      opacity: o.opacity == null ? 1 : o.opacity,
      strokeUniform: true,
      lockMovementX: locked, lockMovementY: locked, lockRotation: locked,
      lockScalingX: locked, lockScalingY: locked, lockScalingFlip: true,
      hasControls: !locked,
      borderColor: locked ? '#e53935' : '#2f80ed',
      borderDashArray: locked ? [5, 4] : null,
      cornerColor: '#2f80ed', cornerStyle: 'circle', transparentCorners: false, cornerSize: 10,
      strokeDashArray: o.dash || null,
    };
  }
  const nofill = (f) => (!f || f === 'none' ? 'transparent' : f);

  // sync fabric object to canonical. returns false if a rebuild is required
  WB.applyToFabric = function (f, o) {
    if (!f || f.wbType !== o.type) return false;
    const c = common(o);
    switch (o.type) {
      case 'rect':
        f.set(Object.assign(c, { width: Math.max(0.5, o.w), height: Math.max(0.5, o.h), scaleX: 1, scaleY: 1,
          left: o.x + o.w / 2, top: o.y + o.h / 2, rx: o.radius || 0, ry: o.radius || 0,
          fill: nofill(o.fill), stroke: o.stroke || null, strokeWidth: o.strokeWidth == null ? 2 : o.strokeWidth }));
        break;
      case 'ellipse':
        f.set(Object.assign(c, { rx: Math.max(0.25, o.w / 2), ry: Math.max(0.25, o.h / 2), width: Math.max(0.5, o.w), height: Math.max(0.5, o.h),
          scaleX: 1, scaleY: 1, left: o.x + o.w / 2, top: o.y + o.h / 2,
          fill: nofill(o.fill), stroke: o.stroke || null, strokeWidth: o.strokeWidth == null ? 2 : o.strokeWidth }));
        break;
      case 'path': {
        const key = JSON.stringify(o.points) + '|' + o.baseW + '|' + o.baseH;
        if (f._wbKey !== key) return false;
        f.set(Object.assign(c, { scaleX: o.w / o.baseW, scaleY: o.h / o.baseH, left: o.x + o.w / 2, top: o.y + o.h / 2,
          stroke: o.stroke || '#222', strokeWidth: o.strokeWidth || 3, fill: nofill(o.fill),
          strokeLineCap: 'round', strokeLineJoin: 'round' }));
        f.pathOffset = { x: o.baseW / 2, y: o.baseH / 2 }; f.width = o.baseW; f.height = o.baseH;
        break;
      }
      case 'line': case 'arrow':
        c.angle = 0;
        f.set(Object.assign(c, { scaleX: 1, scaleY: 1, stroke: o.stroke || '#222', strokeWidth: o.strokeWidth || 3,
          headEnd: o.type === 'arrow' ? o.headEnd !== false : !!o.headEnd, headStart: !!o.headStart }));
        f.set({ x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2 });
        break;
      case 'text':
        if (!f.isEditing && f.text !== String(o.text == null ? '' : o.text)) f.set({ text: String(o.text == null ? '' : o.text) });
        f.set(Object.assign(c, { width: Math.max(10, o.w), scaleX: 1, scaleY: 1, fontSize: o.fontSize || 24,
          fontFamily: o.fontFamily || WB.DEFAULT_FONT, fill: o.fill || '#222', textAlign: o.textAlign || 'left',
          fontWeight: o.fontWeight || 'normal', fontStyle: o.fontStyle || 'normal', underline: !!o.underline,
          backgroundColor: o.bg || '', lineHeight: o.lineHeight || 1.16,
          stroke: o.stroke || null, strokeWidth: o.stroke ? (o.strokeWidth || 1) : 0, strokeUniform: false,
          splitByGrapheme: false }));
        f.initDimensions && f.initDimensions();
        f.set({ left: o.x + o.w / 2, top: o.y + f.height / 2 });
        break;
      case 'image':
        if (f._wbSrc !== o.src) return false;
        f.set(Object.assign(c, { scaleX: o.w / (f.width || 1), scaleY: o.h / (f.height || 1), left: o.x + o.w / 2, top: o.y + o.h / 2,
          stroke: o.stroke || null, strokeWidth: o.stroke ? (o.strokeWidth || 2) : 0 }));
        break;
      case 'video':
        c.angle = 0; c.lockRotation = true;
        f.set(Object.assign(c, { width: Math.max(20, o.w), height: Math.max(WB.VIDEO_BAR + 1, o.h), scaleX: 1, scaleY: 1,
          left: o.x + Math.max(20, o.w) / 2, top: o.y + Math.max(WB.VIDEO_BAR + 1, o.h) / 2, fill: '#111318',
          stroke: o.stroke || null, strokeWidth: o.stroke ? (o.strokeWidth || 2) : 0, wbLabel: WB.videoLabel(o) }));
        break;
      case 'flipbook': {
        c.angle = 0; c.lockRotation = true;
        const fw = Math.max(80, o.w), fh = Math.max(WB.FLIP_BAR + WB.FLIP_CTRL + 20, o.h), n = (o.frames || []).length;
        const cur = WB.flipbookFrame(o, Date.now());
        f.set(Object.assign(c, { width: fw, height: fh, scaleX: 1, scaleY: 1, left: o.x + fw / 2, top: o.y + fh / 2, fill: '#1d2230',
          stroke: o.stroke || null, strokeWidth: o.stroke ? (o.strokeWidth || 2) : 0,
          wbLabel: (o.title || o.name || 'Flip book') + (WB.flipbookSeqIndex(o) >= 0 ? ' \u00B7 ' + WB.flipbookSeqs(o)[WB.flipbookSeqIndex(o)].name : '') + ' \u00B7 ' + n + ' frames', wbStatus: n ? `${o.playing ? '\u25B6' : '\u23F8'}  Frame ${cur + 1} of ${n}  \u00B7  ${o.fps || 10} fps` : 'no frames' }));
        break;
      }
      default: return false;
    }
    f.wbId = o.id; f.setCoords();
    return true;
  };

  function loadImage(src) {
    return new Promise((resolve) => {
      fabric.util.loadImage(src, (img, isError) => resolve(isError || !img ? null : img), null, 'anonymous');
    });
  }
  function placeholder(o) {
    const r = new fabric.Rect({ width: 10, height: 10, fill: '#eee', stroke: '#c00', strokeWidth: 1 });
    return r;
  }

  WB.createFabric = async function (o) {
    let f;
    switch (o.type) {
      case 'rect': f = new fabric.Rect({}); break;
      case 'ellipse': f = new fabric.Ellipse({}); break;
      case 'path': f = new fabric.Path(WB.pathData(o.points), { fill: '' }); f._wbKey = JSON.stringify(o.points) + '|' + o.baseW + '|' + o.baseH; break;
      case 'line': case 'arrow': f = new fabric.WbLine([o.x1, o.y1, o.x2, o.y2], { originX: 'center', originY: 'center' }); break;
      case 'text': f = new fabric.Textbox(String(o.text == null ? '' : o.text), { width: o.w, fontSize: o.fontSize || 24, fontFamily: o.fontFamily || WB.DEFAULT_FONT }); break;
      case 'image': {
        const img = await loadImage(o.src);
        if (img) { f = new fabric.Image(img); f._wbSrc = o.src; }
        else {
          // broken image: show a labeled placeholder box but keep type mapping
          f = new fabric.Image(document.createElement('canvas')); f._wbSrc = o.src;
          const cv = f.getElement(); cv.width = 200; cv.height = 150; const g = cv.getContext('2d');
          g.fillStyle = '#f3f3f3'; g.fillRect(0, 0, 200, 150); g.strokeStyle = '#c33'; g.strokeRect(1, 1, 198, 148);
          g.fillStyle = '#c33'; g.font = '14px sans-serif'; g.fillText('image failed to load', 30, 80);
          f.width = 200; f.height = 150;
        }
        break;
      }
      case 'video': f = new fabric.WbVideo({}); f.setControlsVisibility({ mtr: false }); break;
      case 'flipbook': f = new fabric.WbFlipbook({}); f.setControlsVisibility({ mtr: false }); break;
      default: f = placeholder(o);
    }
    f.wbType = o.type;
    WB.applyToFabric(f, o);
    return f;
  };

  // canonical patch from a fabric object's ABSOLUTE transform (works inside ActiveSelection too)
  WB.fromFabric = function (f, o) {
    const m = f.calcTransformMatrix();
    const d = fabric.util.qrDecompose(m);
    const r = (v) => Math.round(v * 100) / 100;
    const sx = Math.abs(d.scaleX), sy = Math.abs(d.scaleY);
    let rot = ((d.angle % 360) + 360) % 360; if (rot > 180) rot -= 360; rot = r(rot);
    if (o.type === 'line' || o.type === 'arrow') {
      const p = f.calcLinePoints();
      const a = fabric.util.transformPoint({ x: p.x1, y: p.y1 }, m), b = fabric.util.transformPoint({ x: p.x2, y: p.y2 }, m);
      const out = { x1: r(a.x), y1: r(a.y), x2: r(b.x), y2: r(b.y) };
      Object.assign(out, WB.lineBox(out)); out.rotation = 0; return out;
    }
    if (o.type === 'text') {
      const w = f.width * sx, h = f.height * sy;
      const out = { w: r(w), h: r(h), x: r(d.translateX - w / 2), y: r(d.translateY - h / 2), rotation: rot };
      if (Math.abs(sy - 1) > 0.001) out.fontSize = r((f.fontSize || 24) * sy);
      if (f.text !== o.text) out.text = f.text;
      return out;
    }
    const w = f.width * sx, h = f.height * sy;
    return { x: r(d.translateX - w / 2), y: r(d.translateY - h / 2), w: r(w), h: r(h), rotation: rot };
  };

  // absolute board points of a path object (handles scale + rotation)
  WB.pathAbsPoints = function (o) {
    const sx = o.w / o.baseW, sy = o.h / o.baseH, cx = o.x + o.w / 2, cy = o.y + o.h / 2;
    const a = (o.rotation || 0) * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
    return o.points.map(([px, py]) => {
      const lx = (px - o.baseW / 2) * sx, ly = (py - o.baseH / 2) * sy;
      return [cx + lx * cs - ly * sn, cy + lx * sn + ly * cs];
    });
  };

  // Render a whole board into a PNG data URL (used by headless snapshot + export)
  WB.renderBoard = async function (objects, opts) {
    opts = opts || {};
    const map = {}; objects.forEach((o) => (map[o.id] = o));
    const list = objects.slice().sort((a, b) => (a.z || 0) - (b.z || 0)).map((o) => {
      const e = WB.resolveConnector(o, (id) => map[id]);
      return e ? Object.assign({}, o, e, WB.lineBox(e)) : o;
    });
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const fobjs = await Promise.all(list.map((o) => WB.createFabric(o).catch(() => null)));
    const sc = new fabric.StaticCanvas(null, { enableRetinaScaling: false, renderOnAddRemove: false });
    fobjs.forEach((f) => f && sc.add(f));
    for (const o of list) if (o.type === 'flipbook' && WB.fbLayers(o)) WB.fbSlotSort(sc._objects, o, (f) => map[f.wbId], (f, x) => WB.box(x));   // layer order
    let region = opts.region;
    if (!region) {
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      fobjs.forEach((f) => { if (!f) return; f.setCoords(); const b = f.getBoundingRect(true, true);
        minx = Math.min(minx, b.left); miny = Math.min(miny, b.top); maxx = Math.max(maxx, b.left + b.width); maxy = Math.max(maxy, b.top + b.height); });
      const pad = opts.pad == null ? 40 : opts.pad;
      if (!isFinite(minx)) region = { x: 0, y: 0, w: 800, h: 600 };
      else region = { x: minx - pad, y: miny - pad, w: maxx - minx + 2 * pad, h: maxy - miny + 2 * pad };
    }
    let scale = opts.scale || 1;
    const maxDim = opts.maxDim || 4000;
    if (region.w * scale > maxDim || region.h * scale > maxDim) scale = Math.min(maxDim / region.w, maxDim / region.h);
    const W = Math.max(1, Math.round(region.w * scale)), H = Math.max(1, Math.round(region.h * scale));
    sc.setWidth(W); sc.setHeight(H);
    sc.setViewportTransform([scale, 0, 0, scale, -region.x * scale, -region.y * scale]);
    sc.backgroundColor = null;
    sc.renderAll();
    // flip book players show their current frame: render each one's frame region (players hidden) and attach it
    const fbs = fobjs.filter((f) => f && f.wbType === 'flipbook');
    if (fbs.length) {
      for (const f of fbs) {
        const o = map[f.wbId], fr = o && o.frames && o.frames[WB.flipbookFrame(o, Date.now())];
        if (fr && fr.w > 0 && fr.h > 0) { try { f.wbFrameImg = WB.renderFlipFrame(sc, o, WB.flipbookFrame(o, Date.now()), Math.max(1, scale) * 2, fbs, (id) => map[id]); } catch (e) { f.wbFrameImg = null; } }
      }
      sc.renderAll();
    }
    const ctx = sc.getContext();
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'destination-over';
    if (opts.grid) {
      const step = opts.grid > 1 ? +opts.grid : 100;
      ctx.lineWidth = 1; ctx.font = '11px sans-serif'; ctx.fillStyle = '#8a9bb0'; ctx.strokeStyle = '#d5dde8';
      const gx0 = Math.ceil(region.x / step) * step, gy0 = Math.ceil(region.y / step) * step;
      for (let gx = gx0; gx <= region.x + region.w; gx += step) { const px = Math.round((gx - region.x) * scale) + 0.5;
        ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke(); ctx.fillText(String(gx), px + 2, 11); }
      for (let gy = gy0; gy <= region.y + region.h; gy += step) { const py = Math.round((gy - region.y) * scale) + 0.5;
        ctx.beginPath(); ctx.moveTo(0, py); ctx.lineTo(W, py); ctx.stroke(); ctx.fillText(String(gy), 2, py - 2); }
    }
    if (opts.bg !== 'transparent') { ctx.fillStyle = opts.bg || '#ffffff'; ctx.fillRect(0, 0, W, H); }
    ctx.restore();
    const url = sc.lowerCanvasEl.toDataURL('image/png');
    sc.dispose();
    return { dataUrl: url, region, scale, width: W, height: H };
  };

  return WB;
});
