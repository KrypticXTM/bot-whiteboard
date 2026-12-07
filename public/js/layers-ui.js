/* Layers v1 – stacked layers for flip book frames in Animation mode.
 * Data (synced, see shared.js "flip book layers"): fb.layers [{id,name,base?,visible?,locked?,opacity?,hold?,holdFrom?}] bottom→top,
 * fb.layerActive, board objects carry obj.layer. A flip book without layers is untouched ("Art" = one implicit layer).
 * Here: the side-panel Layers section, the local stage view (hidden / locked / opacity / active-layer-only selection),
 * new art joining the active layer, held layers drawn from their source frame, layer stacking order on the canvas. */
(function () {
  const app = window.WBApp, AM = window.WBAnimMode, FL = window.WBFlip;
  if (!app || !AM) return;
  const { objs, fab, canvas } = app;
  const mk = (t, c, txt, title) => { const e = document.createElement(t); if (c) e.className = c; if (txt != null) e.textContent = txt; if (title) e.title = title; return e; };
  const A = () => { const id = AM.active(); return id ? objs[id] : null; };
  const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  const lid = () => 'L' + Math.random().toString(16).slice(2, 10);
  let allMode = false;            // "All layers": select / move across unlocked layers (local)
  const managed = new Set();      // fabrics this module changed (so they can be put back)

  /* ---------- stage view (local, Animation mode only) ---------- */
  function view(f, x) {
    if (f._wbLHid) { f.visible = true; f._wbLHid = false; }
    if (f._wbLayerOff) { f.selectable = true; f.evented = true; f._wbLayerOff = false; }
    if (f._wbLayerK != null) { f._wbLayerK = null; }
    managed.delete(x && x.id);
    const o = A(); if (!o || !x || !WB.fbLayers(o) || !WB.fbLayerable(x)) return;
    const c = WB.fbClass(o, x, WB.box(x)); if (c < 0 || x.markup === true) return;
    const L = o.layers[c], ai = Math.max(0, o.layers.findIndex((l) => l.id === o.layerActive));
    managed.add(x.id);
    let hide = L.visible === false;
    if (!hide && L.hold) { const src = WB.flipbookRegion(o.frames[WB.fbHoldFrame(o, L)]); if (!hit(WB.box(x), src)) hide = true; }   // held: only the source frame's drawing counts
    if (hide && f.visible !== false) { f.visible = false; f._wbLHid = true; }
    const k = WB.fbLayerOpacity(L); if (k < 1) { f._wbRawOp = f.opacity; f._wbLayerK = k; f.opacity = f.opacity * k; }
    if (L.locked || (!allMode && c !== ai)) { f.selectable = false; f.evented = false; f._wbLayerOff = true; }
  }
  app.onView(view);
  function refreshView() {
    const ids = new Set(managed), o = A();
    if (o && WB.fbLayers(o)) for (const x of Object.values(objs)) if (WB.fbLayerable(x) && WB.fbInFrames(o, WB.box(x))) ids.add(x.id);
    const sel = canvas.getActiveObject && canvas.getActiveObject();
    if (sel && (sel.type === 'activeSelection' ? sel.getObjects() : [sel]).some((f) => { const x = objs[f.wbId]; if (!x || !o || !WB.fbLayers(o)) return false; const c = WB.fbClass(o, x, WB.box(x)); return c >= 0 && x.markup !== true && (o.layers[c].locked || (!allMode && o.layers[c].id !== o.layerActive)); })) canvas.discardActiveObject();
    app.redisplay([...ids]);
    AM.redraw && AM.redraw();
  }

  /* ---------- canvas stacking: paper → layer 0 → layer 1 … (only for layered flip books) ---------- */
  app.onRestack((list) => {
    for (const o of Object.values(objs)) if (o.type === 'flipbook' && WB.fbLayers(o)) WB.fbSlotSort(list, o, (f) => objs[f.wbId], (f, x) => WB.box(x));
  });

  /* ---------- new art joins the active layer ---------- */
  app.onCreate((x) => {
    const o = A(); if (!o || !WB.fbLayers(o) || x.layer || x.markup === true || !WB.fbLayerable(x) || WB.fbIsPaper(o, x)) return;
    const i = AM.frame(), fr = o.frames[i]; if (!fr || !hit(WB.box(x), WB.flipbookRegion(fr))) return;
    const L = o.layers.find((l) => l.id === o.layerActive) || o.layers[WB.fbBaseIndex(o)];
    if (!L.base) x.layer = L.id;
    if (L.locked) app.toast(`🔒 “${L.name}” is locked – the drawing went on it anyway (unlock to edit it)`, 2200);
    if (L.visible === false) app.toast(`👁 “${L.name}” is hidden – show it to see this drawing`, 2200);
    if (L.hold) {   // a held layer lives in its source frame: shift the new drawing there
      const s = o.frames[WB.fbHoldFrame(o, L)];
      if (s && s !== fr) { const dx = s.x - fr.x, dy = s.y - fr.y; x.x += dx; x.y += dy; for (const [a, b] of [['x1', 'y1'], ['x2', 'y2']]) if (x[a] != null) { x[a] += dx; x[b] += dy; } }
    }
  });

  /* ---------- held layers on other frames (drawn into the studio overlay) ---------- */
  const holdCache = {};
  function heldImages(o, i) {
    if (!WB.fbLayers(o)) return [];
    const out = [], c = FL && FL.ctls[o.id];
    o.layers.forEach((l, li) => {
      if (!l.hold || l.visible === false) return;
      const si = WB.fbHoldFrame(o, l); if (si === i || !o.frames[si]) return;
      const r = WB.flipbookRegion(o.frames[si]), key = JSON.stringify(l) + '|' + li + '|' + (c ? c.sig(r) : '') + '|' + (c ? c.scale : 1);
      let h = holdCache[o.id + l.id];
      if (!h || h.key !== key) {
        // the real objects of this layer are hidden on the stage when not in their frame: render them shown
        const tmp = []; for (const f of canvas.getObjects()) if (f._wbLHid && objs[f.wbId] && hit(WB.box(objs[f.wbId]), r)) { f.visible = true; tmp.push(f); }
        try { h = holdCache[o.id + l.id] = { key, img: WB.renderFlipLayer(canvas, o, li, r, (c && c.scale) || 1, [], (id) => objs[id]) }; }
        catch (e) { console.error('held layer render', e); return; }
        finally { tmp.forEach((f) => (f.visible = false)); }
      }
      out.push({ img: h.img, op: WB.fbLayerOpacity(l) });
    });
    return out;
  }

  /* ---------- operations (undoable, synced via commitUpdate) ---------- */
  const defaults = () => WB.FB_LAYER_NAMES.map((name) => Object.assign({ id: lid(), name }, name === 'Character' ? { base: true } : {}));
  function setLayers(o, L, active, extra) {
    const p = { id: o.id, layers: L }; p.layerActive = active && L.some((l) => l.id === active) ? active : (o.layerActive && L.some((l) => l.id === o.layerActive) ? o.layerActive : (L.find((l) => l.base) || L[0]).id);
    app.commitUpdate([p].concat(extra || []));
    const c = FL && FL.ctls[o.id]; if (c) c.refreshCache(false);
    refreshView();
  }
  const cur = (o) => JSON.parse(JSON.stringify(o.layers || []));
  const ops = {
    init(o) { if (WB.fbLayers(o)) return; const L = defaults(); setLayers(o, L, L.find((l) => l.base).id); app.toast('Layers: Background · Character (your existing art) · Effects · Text', 2200); },
    add(o, name) { const L = WB.fbLayers(o) ? cur(o) : defaults(); const ai = L.findIndex((l) => l.id === o.layerActive); const l = { id: lid(), name: name || 'Layer ' + (L.length + 1) }; L.splice(ai >= 0 ? ai + 1 : L.length, 0, l); setLayers(o, L, l.id); },
    rename(o, id, name) { const L = cur(o), l = L.find((q) => q.id === id); if (!l || !name) return; l.name = name.slice(0, 60); setLayers(o, L); },
    del(o, id) {
      const L = cur(o), i = L.findIndex((q) => q.id === id); if (i < 0) return;
      if (L[i].base) { app.toast('The base layer holds the existing art – make another layer the base first', 2400); return; }
      if (L.length <= 1) return;
      const n = Object.values(objs).filter((x) => x.layer === id).length;
      if (n && !confirm(`Delete layer “${L[i].name}”? Its ${n} drawing${n === 1 ? '' : 's'} stay on the board and join the base layer.`)) return;
      L.splice(i, 1);
      setLayers(o, L, o.layerActive === id ? L.find((l) => l.base).id : null, Object.values(objs).filter((x) => x.layer === id).map((x) => ({ id: x.id, layer: null })));
    },
    move(o, id, d) { const L = cur(o), i = L.findIndex((q) => q.id === id), j = i + d; if (i < 0 || j < 0 || j >= L.length) return; const [l] = L.splice(i, 1); L.splice(j, 0, l); setLayers(o, L); },
    flag(o, id, k) { const L = cur(o), l = L.find((q) => q.id === id); if (!l) return; if (k === 'visible') { if (l.visible === false) delete l.visible; else l.visible = false; } else if (l[k]) delete l[k]; else l[k] = true; setLayers(o, L); },
    opacity(o, id, v) { const L = cur(o), l = L.find((q) => q.id === id); if (!l) return; if (v >= 1) delete l.opacity; else l.opacity = Math.round(v * 100) / 100; setLayers(o, L); },
    active(o, id) { if (o.layerActive === id) return; app.commitUpdate([{ id: o.id, layerActive: id }]); refreshView(); },
    hold(o, id) {
      const L = cur(o), l = L.find((q) => q.id === id); if (!l) return;
      if (l.hold) { delete l.hold; delete l.holdFrom; app.toast(`“${l.name}” is per-frame again`, 1500); }
      else { const i = AM.frame(); l.hold = true; l.holdFrom = WB.fbFrameKey(o.frames[i]); app.toast(`📌 “${l.name}” held across all frames (from frame ${i + 1})`, 2000); }
      setLayers(o, L);
    },
    assignSel(o) {
      const L = o.layers, l = L.find((q) => q.id === o.layerActive); if (!l) return;
      const ids = app.selectedIds().filter((id) => WB.fbLayerable(objs[id]) && objs[id].markup !== true && !WB.fbIsPaper(o, objs[id]));
      if (!ids.length) { app.toast('Select drawings first (pen markup and frame paper stay out of layers)', 2000); return; }
      app.commitUpdate(ids.map((id) => ({ id, layer: l.base ? null : l.id })));
      const c = FL && FL.ctls[o.id]; if (c) c.refreshCache(false); refreshView();
      app.toast(`${ids.length} → “${l.name}”`, 1400);
    },
  };

  /* ---------- side panel section ---------- */
  const secEl = mk('div', 'wbs-sec wbs-layers-sec'); secEl.appendChild(mk('div', 'wbs-h', '🗂 Layers'));
  const body = mk('div', 'wbs-lay'); secEl.appendChild(body);
  AM.side.insertBefore(secEl, AM.sFrame.nextSibling);
  let pkey = '', counted = 0, counts = {};
  function countFor(o) {
    if (Date.now() - counted < 600) return counts; counted = Date.now(); const cnt = {};
    for (const x of Object.values(objs)) { if (x.markup === true) continue; const c = WB.fbClass(o, x, WB.box(x)); if (c >= 0) cnt[c] = (cnt[c] || 0) + 1; }
    return (counts = cnt);
  }
  function build(o) {
    body.textContent = '';
    if (!WB.fbLayers(o)) {
      const cnt = countFor(o);
      const r = mk('div', 'wbs-lrow act'); r.append(mk('span', 'wbs-lname', 'Art'), mk('span', 'wbs-dim wbs-lcnt', `${Object.values(cnt).reduce((a, b) => a + b, 0)} objects · one layer`));
      const b = mk('button', 'wbs-linit', '＋ Set up layers', 'Background · Character (your existing art) · Effects · Text – the frames look exactly the same');
      b.onclick = () => ops.init(o);
      body.append(r, b);
      return;
    }
    const L = o.layers, cnt = countFor(o);
    for (let li = L.length - 1; li >= 0; li--) {
      const l = L[li], r = mk('div', 'wbs-lrow' + (l.id === o.layerActive ? ' act' : '') + (l.visible === false ? ' off' : ''));
      r.dataset.id = l.id;
      const eye = mk('button', 'wbs-lb wbs-leye' + (l.visible === false ? '' : ' on'), l.visible === false ? '◌' : '👁', l.visible === false ? 'Show layer' : 'Hide layer');
      const lock = mk('button', 'wbs-lb wbs-llock' + (l.locked ? ' on' : ''), l.locked ? '🔒' : '🔓', l.locked ? 'Unlock layer' : 'Lock layer (no select / move)');
      const nm = mk('span', 'wbs-lname', l.name, 'Click = draw on this layer · double-click = rename');
      const cn = mk('span', 'wbs-dim wbs-lcnt', String(cnt[li] || 0) + (l.base ? ' ★' : ''), l.base ? 'Objects · ★ base layer (holds untagged / older art)' : 'Objects on this layer');
      const hold = mk('button', 'wbs-lb wbs-lhold' + (l.hold ? ' on' : ''), '📌', l.hold ? `Held across all frames from frame ${WB.fbHoldFrame(o, l) + 1} – click to make per-frame` : 'Hold across frames: this frame’s drawing on this layer shows in every frame');
      const up = mk('button', 'wbs-lb wbs-lup', '↑', 'Move layer up'), dn = mk('button', 'wbs-lb wbs-ldn', '↓', 'Move layer down');
      const del = mk('button', 'wbs-lb wbs-ldel', '✕', l.base ? 'Base layer – cannot be deleted' : 'Delete layer (drawings stay, they join the base layer)');
      up.disabled = li === L.length - 1; dn.disabled = li === 0; del.disabled = !!l.base || L.length <= 1;
      eye.onclick = (e) => { e.stopPropagation(); ops.flag(o, l.id, 'visible'); };
      lock.onclick = (e) => { e.stopPropagation(); ops.flag(o, l.id, 'locked'); };
      hold.onclick = (e) => { e.stopPropagation(); ops.hold(o, l.id); };
      up.onclick = (e) => { e.stopPropagation(); ops.move(o, l.id, 1); };
      dn.onclick = (e) => { e.stopPropagation(); ops.move(o, l.id, -1); };
      del.onclick = (e) => { e.stopPropagation(); ops.del(o, l.id); };
      r.onclick = () => ops.active(o, l.id);
      nm.ondblclick = (e) => {
        e.stopPropagation(); const inp = mk('input', 'wbs-lren'); inp.value = l.name; nm.replaceWith(inp); inp.focus(); inp.select();
        const done = (ok) => { if (inp._done) return; inp._done = true; if (ok && inp.value.trim() && inp.value.trim() !== l.name) ops.rename(o, l.id, inp.value.trim()); else pkey = ''; };
        inp.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === 'Enter') done(true); if (ev.key === 'Escape') done(false); };
        inp.onblur = () => done(true);
      };
      r.append(eye, lock, nm, cn, hold, up, dn, del);
      body.appendChild(r);
    }
    const al = L.find((l) => l.id === o.layerActive) || L[0];
    const rng = mk('input', 'wbs-lop', null, 'Opacity of the active layer'); rng.type = 'range'; rng.min = 0; rng.max = 100; rng.value = Math.round(WB.fbLayerOpacity(al) * 100);
    const opv = mk('span', 'wbs-dim', rng.value + '%');
    rng.oninput = () => { opv.textContent = rng.value + '%'; };
    rng.onchange = () => ops.opacity(o, al.id, rng.value / 100);
    const r1 = mk('div', 'wbs-row'); const ol = mk('label', 'wbs-l'); ol.append(document.createTextNode('Opacity '), rng, opv); r1.append(ol);
    const bAdd = mk('button', 'wbs-ladd', '＋ Layer', 'Add a layer above the active one');
    bAdd.onclick = () => { const n = prompt('New layer name', 'Layer ' + (L.length + 1)); if (n != null) ops.add(o, n.trim() || undefined); };
    const bAll = mk('button', 'wbs-lall wbs-tog' + (allMode ? ' on' : ''), allMode ? 'All layers' : 'Active layer', 'Selecting / moving: only the active layer, or every unlocked layer (local setting)');
    bAll.onclick = () => { allMode = !allMode; pkey = ''; refreshView(); };
    const bAs = mk('button', 'wbs-lassign', '⇢ Selection here', `Move the selected drawings onto “${al.name}”`);
    bAs.onclick = () => ops.assignSel(o);
    const r2 = mk('div', 'wbs-row'); r2.append(bAdd, bAll, bAs);
    body.append(r1, r2);
  }
  // keep the panel and the stage view in sync with the (synced) layer data
  let vkey = '';
  (function loop() {
    try {
      const o = A();
      if (o) {
        const cnt = countFor(o);
        const k = JSON.stringify([o.id, o.layers || null, o.layerActive, allMode, cnt, (o.frames || []).length, AM.frame()]);
        const ae = document.activeElement, typing = ae && body.contains(ae) && (ae.tagName === 'INPUT' && ae.type !== 'range');
        if (k !== pkey && !typing) { pkey = k; build(o); }
        const v = JSON.stringify([o.id, o.layers || null, o.layerActive, allMode]);
        if (v !== vkey) { vkey = v; refreshView(); }
      } else if (vkey) { vkey = ''; pkey = ''; refreshView(); }
    } catch (e) { console.error('layers ui', e); }
    requestAnimationFrame(loop);
  })();
  AM.onMode(() => { pkey = ''; });

  window.WBLayersUI = { heldImages, ops, refreshView, allMode: (v) => { if (v != null) { allMode = !!v; refreshView(); } return allMode; }, managed };
})();
