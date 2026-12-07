/* Whiteboard client */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const stage = $('#stage');
  const canvas = new fabric.Canvas('c', {
    preserveObjectStacking: true, fireMiddleClick: true, stopContextMenu: true, selectionColor: 'rgba(47,128,237,0.08)',
    selectionBorderColor: '#2f80ed', selectionLineWidth: 1, targetFindTolerance: 6, perPixelTargetFind: false,
  });
  window.canvas = canvas;
  const objs = {};   // canonical objects by id
  const fab = {};    // fabric objects by id
  const pendingCreate = {};
  const pendingOwn = {};
  const anims = {};  // id -> {from,to,start,dur}
  const live = {};   // id -> display override during remote drags
  let me = { id: null, name: localStorage.getItem('wb-name') || ('Guest-' + Math.random().toString(36).slice(2, 5)) };
  let ws = null, connected = false;
  const DEFAULT_TOOL = 'hybrid';   // ✥ hybrid: drag empty canvas = pan, click/drag objects = select/move
  let tool = DEFAULT_TOOL;
  const rid = () => 'o_' + Math.random().toString(16).slice(2, 12);
  // markup layer: pen/highlighter strokes carry {markup:true, by:<name>, byKey:<this browser>}; everything else is "art".
  // isMarkFlag = explicitly flagged (used by Clear marks / Hide marks); isMarkup() below (hotfix) is what the ✂ scissors may cut.
  const myKey = (() => { let k = null; try { k = localStorage.getItem('wb-client-key'); if (!k) { k = 'k_' + Math.random().toString(36).slice(2, 12); localStorage.setItem('wb-client-key', k); } } catch (e) { k = k || 'k_' + Math.random().toString(36).slice(2, 12); } return k; })();
  const PEN_COLORS = [['#222222', 'Black'], ['#e53935', 'Red'], ['#1e66f5', 'Blue'], ['#2e9d43', 'Green'], ['#d81b9c', 'Magenta']];
  let penColor = (() => { try { return localStorage.getItem('wb-pen-color') || '#222222'; } catch (e) { return '#222222'; } })();
  let hideMarks = false;
  const isMarkFlag = (o) => !!(o && o.markup === true);
  const isMine = (o) => isMarkFlag(o) && (o.byKey ? o.byKey === myKey : (o.by || o.createdBy) === me.name);
  const r2 = (v) => Math.round(v * 100) / 100;
  const clone = (o) => JSON.parse(JSON.stringify(o));

  /* ---------------- toast ---------------- */
  let toastT;
  function toast(msg, ms = 2500) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms); }

  /* ---------------- canvas sizing / viewport ---------------- */
  function resize() { canvas.setWidth(stage.clientWidth); canvas.setHeight(stage.clientHeight); canvas.calcOffset(); canvas.requestRenderAll(); onViewport(); }
  window.addEventListener('resize', resize);
  const zoom = () => canvas.getZoom();
  let vpTimer = null;
  function onViewport() {
    const v = canvas.viewportTransform, z = v[0];
    const g = 24 * z;
    stage.style.backgroundSize = `${g}px ${g}px`;
    stage.style.backgroundPosition = `${v[4]}px ${v[5]}px`;
    syncZoomUi(z);
    positionCursors();
    if (typeof positionVideos === 'function') positionVideos();
    clearTimeout(vpTimer);
    vpTimer = setTimeout(() => send({ t: 'viewport', viewport: viewRect() }), 250);
  }
  function viewRect() { const v = canvas.viewportTransform; return { x: r2(-v[4] / v[0]), y: r2(-v[5] / v[0]), w: r2(canvas.getWidth() / v[0]), h: r2(canvas.getHeight() / v[0]) }; }
  const ZMIN = 0.05, ZMAX = 20, FAST_MIN_OBJECTS = 300;
  let zoomUiZ = null;
  // label + log-scale slider follow the zoom however it changes (buttons, wheel, keys, pinch, fit, scripts)
  function syncZoomUi(z) {
    if (z === zoomUiZ) return; zoomUiZ = z;
    $('#zoomLbl').textContent = Math.round(z * 100) + '%';
    const s = $('#zoomSlider'); if (s && document.activeElement !== s) s.value = Math.log(z).toFixed(3);
  }
  canvas.on('after:render', () => syncZoomUi(canvas.getZoom()));
  // during a continuous zoom (wheel/slider/pinch) draw objects directly instead of rebuilding every object's
  // zoom-sized cache bitmap on each step; caches come back ~250 ms after the zoom settles
  let zoomGestureT = null;
  function zoomGesture() {
    if (canvas.getObjects().length < FAST_MIN_OBJECTS) return;
    if (!zoomGestureT) fabric.Object.prototype.objectCaching = false;
    clearTimeout(zoomGestureT);
    zoomGestureT = setTimeout(() => { zoomGestureT = null; fabric.Object.prototype.objectCaching = true; canvas.requestRenderAll(); }, 250);
  }
  function setZoomAt(z, pt) { z = Math.max(ZMIN, Math.min(ZMAX, z)); zoomGesture(); canvas.zoomToPoint(new fabric.Point(pt.x, pt.y), z); onViewport(); }
  function panBy(dx, dy) { canvas.relativePan(new fabric.Point(dx, dy)); onViewport(); }
  function contentBounds() {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    Object.values(fab).forEach((f) => { const r = f.getBoundingRect(true, true); a = Math.min(a, r.left); b = Math.min(b, r.top); c = Math.max(c, r.left + r.width); d = Math.max(d, r.top + r.height); });
    return isFinite(a) ? { x: a, y: b, w: c - a, h: d - b } : null;
  }
  function fit() {
    // in Animation mode "fit" means fit the frame: the first-load board fit used to override the studio view on /animate/<id> deep links
    if (window.WBAnimMode && WBAnimMode.active && WBAnimMode.active() && WBAnimMode.fitStage) return WBAnimMode.fitStage();
    const bb = contentBounds();
    if (!bb) { canvas.setViewportTransform([1, 0, 0, 1, 70, 20]); onViewport(); return; }
    const W = canvas.getWidth() - 80, H = canvas.getHeight() - 40;
    const z = Math.max(0.05, Math.min(2, W / (bb.w + 40), H / (bb.h + 40)));
    canvas.setViewportTransform([z, 0, 0, z, 60 + (W - bb.w * z) / 2 - bb.x * z, 20 + (H - bb.h * z) / 2 - bb.y * z]);
    onViewport();
  }

  /* ---------------- websocket ---------------- */
  // Ops (create/update/delete/clear) made while the socket is down are queued and sent after the reconnect + resync.
  // Creates carry a `ref`; the server echoes it on {t:'error'} so a failed create is reported and its ghost removed.
  const outbox = [];
  const pendingAck = {};   // ref -> {ids, what, sentAt, size, msg, retried, warned}
  function rawSend(msg) {
    const s = JSON.stringify(msg);
    try { ws.send(s); } catch (e) { return false; }
    if (msg.ref && pendingAck[msg.ref]) { pendingAck[msg.ref].sentAt = Date.now(); pendingAck[msg.ref].size = s.length; }
    return true;
  }
  function send(msg) {
    if (ws && ws.readyState === 1 && rawSend(msg)) return true;
    if (msg.t === 'op') {
      outbox.push(msg);
      if (outbox.length === 1 || outbox.length % 10 === 0) toast(`⚠ Offline – ${outbox.length} change${outbox.length > 1 ? 's' : ''} will sync when the connection is back`, 3500);
    }
    return false;
  }
  let firstInit = true, backoff = 500, reconnectT = null, lastMsgAt = Date.now(), lostToastShown = false;
  function connect() {
    clearTimeout(reconnectT); reconnectT = null;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    let sock;
    try { sock = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws' + (window.WB_BOARD_QS || '')); }
    catch (e) { return scheduleReconnect(); }
    sock.onopen = () => { if (ws !== sock) return; connected = true; backoff = 500; lastMsgAt = Date.now(); $('#conn').className = 'on'; $('#conn').title = 'Connected'; send({ t: 'hello', name: me.name }); send({ t: 'viewport', viewport: viewRect() }); };
    sock.onclose = () => {
      if (ws !== sock) return;
      const was = connected; connected = false; $('#conn').className = 'off';
      if (was && !lostToastShown) { lostToastShown = true; toast('⚠ Connection lost – reconnecting…', 4000); }
      scheduleReconnect();
    };
    sock.onerror = () => { };
    sock.onmessage = (ev) => { if (ws !== sock) return; lastMsgAt = Date.now(); let m; try { m = JSON.parse(ev.data); } catch (e) { return; } handle(m); };
  }
  function scheduleReconnect() {   // exponential backoff 0.5 s -> 5 s, with jitter
    if (reconnectT) return;
    const d = backoff + Math.random() * 300; backoff = Math.min(5000, backoff * 2);
    $('#conn').title = 'Disconnected – retrying in ' + Math.round(d / 1000) + ' s';
    reconnectT = setTimeout(connect, d);
  }
  const reconnectNow = () => { if (!connected && document.visibilityState !== 'hidden') { backoff = 500; connect(); } };
  window.addEventListener('online', reconnectNow);
  document.addEventListener('visibilitychange', reconnectNow);
  // heartbeat: a half-open socket (proxy/tunnel dropped it) gets closed so the reconnect logic takes over
  setInterval(() => {
    if (!connected || !ws || ws.readyState !== 1) return;
    const idle = Date.now() - lastMsgAt;
    if (idle > 70000) { try { ws.close(); } catch (e) { } }
    else if (idle > 25000) rawSend({ t: 'ping', ref: -1 });
  }, 10000);
  // creates the server never confirmed (and didn't reject) -> tell the user instead of failing silently
  setInterval(() => {
    const now = Date.now();
    for (const [ref, a] of Object.entries(pendingAck)) {
      if (a.sentAt && !a.warned && connected && now - a.sentAt > 25000) { a.warned = true; toast(`⚠ ${a.what} hasn't been confirmed by the server yet – it may not have been saved`, 5000); }
      if (now - (a.sentAt || a.queuedAt) > 180000) delete pendingAck[ref];
    }
  }, 5000);
  function ackCreated(ids) {
    const set = new Set(ids);
    for (const [ref, a] of Object.entries(pendingAck)) if (a.ids.some((id) => set.has(id))) delete pendingAck[ref];
  }
  function describe(list) {
    const img = list.filter((o) => o.type === 'image').length;
    return img ? (img > 1 ? img + ' images' : 'Image') : list.length > 1 ? list.length + ' objects' : 'The new ' + (list[0] && list[0].type || 'object');
  }
  function onError(m) {
    const a = m.ref != null && pendingAck[m.ref];
    if (!a) { toast('⚠ ' + m.error, 4000); return; }
    delete pendingAck[m.ref];
    a.ids.forEach((id) => { if (objs[id]) { delete objs[id]; removeFab(id); } });   // remove the local ghost
    canvas.requestRenderAll();
    toast(`⚠ Couldn't add ${a.what.toLowerCase()}: ${m.error}`, 6000);
  }
  // after a (re)connect: the init snapshot is authoritative; keep local objects that are still on their way
  function resyncFromInit(m) {
    const inc = {}; m.objects.forEach((o) => (inc[o.id] = o));
    const keep = new Set();
    outbox.forEach((x) => { if (x.op && x.op.kind === 'create') x.op.objects.forEach((o) => keep.add(o.id)); });
    // creates that were sent but lost with the old socket: resend once (the server never got them if they're not in init)
    for (const a of Object.values(pendingAck)) {
      if (!a.sentAt || a.ids.some((id) => inc[id])) continue;
      if (!a.retried && (a.size || 0) < 50e6) { a.retried = true; a.sentAt = 0; outbox.push(a.msg); a.ids.forEach((id) => keep.add(id)); }
    }
    pendingText.forEach((id) => keep.add(id));
    canvas.discardActiveObject();
    for (const id of Object.keys(objs)) if (!inc[id] && !keep.has(id)) { delete objs[id]; delete anims[id]; removeFab(id); }
    for (const id of Object.keys(fab)) if (!objs[id] && !inc[id]) removeFab(id);
    for (const k of Object.keys(pendingOwn)) delete pendingOwn[k];
    for (const k of Object.keys(live)) delete live[k];
    return Promise.all(m.objects.map((o) => {
      const same = objs[o.id] && fab[o.id] && JSON.stringify(objs[o.id]) === JSON.stringify(o);
      objs[o.id] = o;
      return same ? fab[o.id] : ensure(o.id);
    }));
  }
  function flushOutbox() {
    if (!outbox.length) return 0;
    const q = outbox.splice(0, outbox.length);
    let n = 0; for (const msg of q) { if (ws && ws.readyState === 1 && rawSend(msg)) n++; else outbox.push(msg); }
    return n;
  }
  function handle(m) {
    switch (m.t) {
      case 'init': {
        me.id = m.you.id;
        { let vo = document.getElementById('viewOnly');   // read-only connection (no/wrong access key): say so
          if (m.canWrite === false) { if (!vo) { vo = document.createElement('span'); vo.id = 'viewOnly'; vo.textContent = '👁 View only'; vo.title = 'Edits are rejected. Open this board with ?key=<access key> (printed in the server console) to edit.'; vo.style.cssText = 'margin:0 8px;padding:2px 8px;border-radius:10px;background:#fff3cd;color:#664d03;font-size:12px;white-space:nowrap'; const c = document.getElementById('conn'); c.parentNode.insertBefore(vo, c); } }
          else if (vo) vo.remove(); }
        if (m.now) { clockOffset = m.now - Date.now(); clockPing(); }
        const re = !firstInit;
        resyncFromInit(m).then(() => { refreshAllConnectors(); restack(); if (firstInit) { firstInit = false; fit(); } });
        if (!m.objects.length && firstInit) { firstInit = false; fit(); }
        const synced = flushOutbox();
        if (re && (lostToastShown || synced)) toast('✓ Reconnected – board resynced' + (synced ? ` · ${synced} offline change${synced > 1 ? 's' : ''} sent` : ''), 2200);
        lostToastShown = false;
        break;
      }
      case 'op': if (dragFast) dragFast.dirty = true; applyServerOp(m); break;
      case 'live': if (dragFast) dragFast.dirty = true; (m.patches || []).forEach((p) => { if (!objs[p.id] || !fab[p.id]) return; live[p.id] = p; display(p.id); }); refreshConnectorsFor((m.patches || []).map((p) => p.id)); canvas.requestRenderAll(); break;
      case 'cursor': showCursor(m.origin, m.name, m.kind, m.x, m.y, m.durationMs ? Math.min(m.durationMs, 400) : 200); break;
      case 'presence': renderPresence(m.viewers); break;
      case 'video': onVideoMsg(m); break;
      case 'pong': onPong(m); break;
      case 'error': onError(m); break;
      default: msgHooks.forEach((h) => { try { h(m); } catch (e) { console.error(e); } }); break;   // add-on modules (flipbook-ui.js)
    }
  }
  const msgHooks = [];

  /* ---------------- object display ---------------- */
  function dispOf(id) {
    const a = anims[id];
    if (a && a.cur) return a.cur;
    if (live[id]) return Object.assign({}, objs[id], live[id]);
    return objs[id];
  }
  function inTransform(f) { const t = canvas._currentTransform; if (!t) return false; return t.target === f || (t.target && t.target.type === 'activeSelection' && f.group === t.target); }
  function display(id, o) {
    const f = fab[id]; o = o || dispOf(id);
    if (!f || !o || pendingText.has(id)) return;
    if (inTransform(f) || f.isEditing && o.type !== 'text') return;
    if (f.group) canvas.discardActiveObject();
    if (!WB.applyToFabric(f, o)) rebuild(id);
    if (hideMarks && isMarkFlag(objs[id])) f.visible = false;   // 'Hide marks' is local / view-only
    for (const h of viewHooks) h(f, objs[id]);   // add-on local view filters (layers v1: Animation mode layer visibility / lock / opacity)
  }
  const viewHooks = [], restackHooks = [], createHooks = [];
  function rebuild(id) {
    const old = fab[id]; if (!old || old._rebuilding) return; old._rebuilding = true;
    WB.createFabric(objs[id]).then((f) => {
      if (fab[id] !== old) return;
      const wasActive = canvas.getActiveObject() === old;
      decorate(f); f.wbId = id;
      const idx = canvas.getObjects().indexOf(old);
      canvas.remove(old); canvas.insertAt(f, Math.max(0, idx)); fab[id] = f;
      if (wasActive) canvas.setActiveObject(f);
      display(id); canvas.requestRenderAll();
    });
  }
  function ensure(id) {
    if (fab[id]) { display(id); return Promise.resolve(fab[id]); }
    if (pendingCreate[id]) return pendingCreate[id];
    const o = objs[id];
    pendingCreate[id] = WB.createFabric(o).then((f) => {
      delete pendingCreate[id];
      if (!objs[id]) return null;
      decorate(f); f.wbId = id; fab[id] = f;
      canvas.add(f); display(id); restack();
      return f;
    }).catch((e) => { delete pendingCreate[id]; console.error(e); return null; });
    return pendingCreate[id];
  }
  function removeFab(id) { const f = fab[id]; if (f) { if (f.group) canvas.discardActiveObject(); if (canvas.getActiveObject() === f) canvas.discardActiveObject(); canvas.remove(f); delete fab[id]; } }
  let restackT = null;
  function restack() {
    if (restackT) return;
    restackT = requestAnimationFrame(() => {
      restackT = null;
      const z = (f) => (f.wbId && objs[f.wbId] ? objs[f.wbId].z || 0 : 1e12);
      canvas._objects.sort((a, b) => z(a) - z(b));
      for (const h of restackHooks) h(canvas._objects);   // layers v1: layered flip books keep their layer order
      applyToolInteractivity();
      canvas.requestRenderAll();
    });
  }

  // line endpoint controls (draw.io feel)
  function endpointControl(which) {
    return new fabric.Control({
      cursorStyle: 'crosshair', actionName: which,
      positionHandler: (dim, finalMatrix, f) => {
        const p = f.calcLinePoints();
        const m = fabric.util.multiplyTransformMatrices(f.canvas.viewportTransform, f.calcTransformMatrix());
        return fabric.util.transformPoint(new fabric.Point(which === 'p1' ? p.x1 : p.x2, which === 'p1' ? p.y1 : p.y2), m);
      },
      actionHandler: (e, transform, x, y) => {
        const f = transform.target;
        if (which === 'p1') f.set({ x1: x, y1: y }); else f.set({ x2: x, y2: y });
        f.setCoords();
        sendLive([f]);
        return true;
      },
      render: fabric.controlsUtils.renderCircleControl,
      sizeX: 12, sizeY: 12,
    });
  }
  function decorate(f) {
    if (f.wbType === 'line' || f.wbType === 'arrow') { f.controls = { p1: endpointControl('p1'), p2: endpointControl('p2') }; f.hasBorders = false; }
  }

  /* ---------------- server ops ---------------- */
  function applyServerOp(m) {
    const op = m.op, mine = m.origin === me.id;
    const isAgent = m.actor && m.actor.kind === 'agent';
    if (op.kind === 'create') {
      if (mine) ackCreated(op.objects.map((o) => o.id));
      op.objects.forEach((o) => {
        const had = !!objs[o.id];
        if (mine && had) {
          // keep local display; adopt server canonical (e.g. localized image src)
          const f = fab[o.id]; if (f && o.type === 'image') f._wbSrc = o.src;
          objs[o.id] = o; fixHistorySrc(o);
        } else { objs[o.id] = o; ensure(o.id); }
        if (mine && pendingRecord[o.id]) { delete pendingRecord[o.id]; record({ undo: [{ kind: 'delete', ids: [o.id] }], redo: [{ kind: 'create', objects: [clone(o)] }] }); }
      });
      refreshConnectorsFor(op.objects.map((o) => o.id)); restack();
    } else if (op.kind === 'update') {
      const dur = op.animate && op.animate.durationMs;
      op.objects.forEach((o) => {
        const prev = dispOf(o.id);
        delete live[o.id];
        if (mine) {
          pendingOwn[o.id] = Math.max(0, (pendingOwn[o.id] || 0) - 1);
          objs[o.id] = o;
          if (pendingOwn[o.id] === 0) display(o.id);
          return;
        }
        objs[o.id] = o;
        if (!fab[o.id]) { ensure(o.id); return; }
        if (dur && prev && !canvas._currentTransform) startAnim(o.id, prev, o, dur, op.animate.easing);
        else { delete anims[o.id]; display(o.id); }
      });
      if (isAgent && op.objects[0]) agentFollow(op.objects[0].id, dur || 0);
      refreshConnectorsFor(op.objects.map((o) => o.id)); restack();
    } else if (op.kind === 'delete') {
      op.ids.forEach((id) => { delete objs[id]; delete anims[id]; removeFab(id); });
    } else if (op.kind === 'clear') {
      canvas.discardActiveObject();
      Object.keys(objs).forEach((id) => { delete objs[id]; removeFab(id); });
    }
    canvas.requestRenderAll();
    updateCtlFromSelection();
  }

  /* ---------------- animation ---------------- */
  const EASE = { linear: (t) => t, easeInOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2), easeOut: (t) => 1 - Math.pow(1 - t, 3), easeIn: (t) => t * t * t };
  function startAnim(id, from, to, dur, easing) {
    const base = anims[id] && anims[id].cur ? anims[id].cur : from;
    anims[id] = { from: clone(base), to, start: performance.now(), dur, ease: EASE[easing] || EASE.easeInOut, cur: clone(base) };
    // structural changes cannot be tweened
    if (to.type === 'path' && JSON.stringify(to.points) !== JSON.stringify(base.points)) { delete anims[id]; display(id); return; }
    if (to.type === 'image' && to.src !== base.src) { delete anims[id]; display(id); return; }
    tick();
  }
  let ticking = false;
  function tick() {
    if (ticking) return; ticking = true;
    const step = (now) => {
      const ids = Object.keys(anims);
      for (const id of ids) {
        const a = anims[id];
        if (!objs[id]) { delete anims[id]; continue; }
        const t = Math.min(1, (now - a.start) / a.dur), k = a.ease(t);
        const cur = Object.assign({}, a.to);
        for (const p of WB.ANIM_PROPS) {
          const s = a.from[p], e = a.to[p];
          if (typeof s === 'number' && typeof e === 'number') {
            if (p === 'rotation') { let d = ((e - s + 540) % 360) - 180; cur[p] = s + d * k; } else cur[p] = s + (e - s) * k;
          }
        }
        a.cur = cur;
        display(id, cur);
        if (t >= 1) { delete anims[id]; display(id); }
      }
      refreshConnectorsFor(ids);
      updateFollow();
      canvas.requestRenderAll();
      if (Object.keys(anims).length || follow) requestAnimationFrame(step); else ticking = false;
    };
    requestAnimationFrame(step);
  }

  /* ---------------- connectors ---------------- */
  let connCache = null, objCountV = { at: 0, n: 0 };
  function objCount() { const t = performance.now(); if (t - objCountV.at > 100) objCountV = { at: t, n: Object.keys(objs).length }; return objCountV.n; }
  function refreshConnectorsFor(ids) {
    if (!ids.length) return;
    const set = new Set(ids);
    // attached connectors only (list refreshed at most every 250 ms, instead of scanning every object on every drag event)
    const t = performance.now();
    if (!connCache || t - connCache.at > 250 || connCache.n !== objCount()) connCache = { at: t, n: objCount(), list: Object.values(objs).filter((o) => WB.isLine(o) && (o.fromId || o.toId)).map((o) => o.id) };
    for (const cid of connCache.list) {
      const o = objs[cid]; if (!o) continue;
      if (!WB.isLine(o) || (!o.fromId && !o.toId)) continue;
      if (!(set.has(o.fromId) || set.has(o.toId) || set.has(o.id))) continue;
      if (anims[o.id] && !(set.has(o.fromId) || set.has(o.toId))) continue;
      const base = dispOf(o.id);
      const e = WB.resolveConnector(base, dispOf);
      if (e && fab[o.id] && !inTransform(fab[o.id])) WB.applyToFabric(fab[o.id], Object.assign({}, base, e));
    }
  }
  function refreshAllConnectors() { refreshConnectorsFor(Object.keys(objs)); canvas.requestRenderAll(); }

  /* ---------------- local ops + history ---------------- */
  const hist = { undo: [], redo: [] };
  const pendingRecord = {};
  function record(entry) { hist.undo.push(entry); if (hist.undo.length > 300) hist.undo.shift(); hist.redo = []; }
  function fixHistorySrc(o) {
    for (const st of [hist.undo, hist.redo]) for (const e of st) for (const ops of [e.undo, e.redo]) for (const op of ops)
      if (op.objects) op.objects.forEach((x) => { if (x.id === o.id && x.type === 'image') x.src = o.src; });
  }
  function sendCreate(list) {
    const ref = 'r' + rid();
    const msg = { t: 'op', ref, op: { kind: 'create', objects: list } };
    pendingAck[ref] = { ids: list.map((o) => o.id), what: describe(list), msg, queuedAt: Date.now(), sentAt: 0 };
    send(msg);
  }
  // apply locally + send to server
  function doOp(op) {
    if (op.kind === 'create') {
      op.objects.forEach((o) => { objs[o.id] = clone(o); ensure(o.id); });
      sendCreate(op.objects);
    } else if (op.kind === 'update') {
      const patches = op.patches.filter((p) => objs[p.id]);
      if (!patches.length) return;
      patches.forEach((p) => { objs[p.id] = Object.assign({}, objs[p.id], p); pendingOwn[p.id] = (pendingOwn[p.id] || 0) + 1; display(p.id); });
      refreshConnectorsFor(patches.map((p) => p.id));
      send({ t: 'op', op: { kind: 'update', patches } });
    } else if (op.kind === 'delete') {
      op.ids.forEach((id) => { delete objs[id]; removeFab(id); });
      send({ t: 'op', op: { kind: 'delete', ids: op.ids } });
    } else if (op.kind === 'clear') {
      canvas.discardActiveObject();
      Object.keys(objs).forEach((id) => { delete objs[id]; removeFab(id); });
      send({ t: 'op', op: { kind: 'clear' } });
    }
    restack(); canvas.requestRenderAll();
  }
  function commitCreate(list, opts = {}) {
    list = list.map(clone);
    for (const h of createHooks) list.forEach((o) => h(o));   // layers v1: new art joins the active layer in Animation mode
    doOp({ kind: 'create', objects: list });
    record({ undo: [{ kind: 'delete', ids: list.map((o) => o.id) }], redo: [{ kind: 'create', objects: list.map(clone) }] });
    if (opts.select) Promise.all(list.map((o) => pendingCreate[o.id] || Promise.resolve(fab[o.id]))).then((fs) => selectFabs(fs.filter(Boolean)));
  }
  function commitUpdate(patches) {
    patches = patches.filter((p) => objs[p.id]);
    if (!patches.length) return;
    const before = patches.map((p) => { const b = { id: p.id }; for (const k of Object.keys(p)) if (k !== 'id') b[k] = objs[p.id][k] === undefined ? null : clone(objs[p.id][k]); return b; });
    doOp({ kind: 'update', patches });
    record({ undo: [{ kind: 'update', patches: before }], redo: [{ kind: 'update', patches: clone(patches) }] });
  }
  function commitDelete(ids) {
    ids = ids.filter((id) => objs[id]);
    if (!ids.length) return;
    const saved = ids.map((id) => clone(objs[id]));
    doOp({ kind: 'delete', ids });
    record({ undo: [{ kind: 'create', objects: saved }], redo: [{ kind: 'delete', ids: ids.slice() }] });
  }
  function runOps(ops) {
    for (const op of ops) {
      if (op.kind === 'create') { const fresh = op.objects.filter((o) => !objs[o.id]).map(clone); if (fresh.length) doOp({ kind: 'create', objects: fresh }); }
      else doOp(clone(op));
    }
  }
  function undo() { const e = hist.undo.pop(); if (!e) return toast('Nothing to undo', 1000); canvas.discardActiveObject(); runOps(e.undo); hist.redo.push(e); }
  function redo() { const e = hist.redo.pop(); if (!e) return toast('Nothing to redo', 1000); canvas.discardActiveObject(); runOps(e.redo); hist.undo.push(e); }

  /* ---------------- selection helpers ---------------- */
  function selectedFabs() { const a = canvas.getActiveObject(); if (!a) return []; return a.type === 'activeSelection' ? a.getObjects().slice() : [a]; }
  function selectedIds() { return selectedFabs().map((f) => f.wbId).filter((id) => id && objs[id]); }
  function selectFabs(fs, opts) {
    opts = opts || {};
    fs = (fs || []).filter(Boolean);
    if (!fs.length) { if (!opts.add) { canvas.discardActiveObject(); canvas.requestRenderAll(); } return; }
    if (opts.add) {
      const have = new Set(selectedFabs());
      fs.forEach((f) => have.add(f));
      fs = [...have];
    }
    // keep hybrid if already there; otherwise land on select so ActiveSelection behaves normally
    if (tool !== 'hybrid' && tool !== 'select' && tool !== 'lasso') setTool('select');
    canvas.discardActiveObject();
    if (fs.length === 1) canvas.setActiveObject(fs[0]);
    else canvas.setActiveObject(new fabric.ActiveSelection(fs, { canvas }));
    canvas.requestRenderAll();
  }

  /* ---- lasso + connected-drawing selection ---- */
  const LASSO_GAP = 10;   // board units: auto-outline adjacency tolerance
  function pointInPoly(x, y, pts) {
    // ray casting; pts = [[x,y],...]
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
    }
    return inside;
  }
  function objCorners(o) {
    const b = WB.box(o);
    return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
  }
  function objectInLasso(o, pts) {
    if (!o || o.locked) return false;
    if (fab[o.id] && (fab[o.id]._wbLayerOff || fab[o.id].visible === false)) return false;
    const c = WB.center(o);
    if (pointInPoly(c.x, c.y, pts)) return true;
    const corners = objCorners(o);
    let n = 0; for (const [x, y] of corners) if (pointInPoly(x, y, pts)) n++;
    if (n >= 3) return true;                 // majority of corners
    if (n === 4) return true;                 // fully inside (also covered by majority)
    // tiny shapes: if the whole AABB is smaller than ~12u and any corner/center is inside, count it
    const b = WB.box(o);
    if (b.w <= 12 && b.h <= 12 && (n >= 1 || pointInPoly(c.x, c.y, pts))) return true;
    return false;
  }
  function boxesTouch(a, b, gap) {
    return !(a.x + a.w + gap < b.x || b.x + b.w + gap < a.x || a.y + a.h + gap < b.y || b.y + b.h + gap < a.y);
  }
  function connectedIds(seedId, gap) {
    gap = gap == null ? LASSO_GAP : gap;
    const seed = objs[seedId]; if (!seed) return [];
    const eligible = Object.values(objs).filter((o) => {
      if (!o || o.locked) return false;
      if (fab[o.id] && (fab[o.id]._wbLayerOff || fab[o.id].visible === false)) return false;
      return true;
    });
    const byId = {}; eligible.forEach((o) => (byId[o.id] = o));
    if (!byId[seedId] && !seed.locked) byId[seedId] = seed;   // allow seed even if somehow filtered
    if (!byId[seedId]) return [];   // seed is locked / hidden — nothing
    const boxes = {};
    for (const id of Object.keys(byId)) boxes[id] = WB.box(byId[id]);
    const seen = new Set([seedId]), q = [seedId];
    while (q.length) {
      const id = q.shift(), bi = boxes[id];
      for (const oid of Object.keys(byId)) {
        if (seen.has(oid)) continue;
        if (boxesTouch(bi, boxes[oid], gap)) { seen.add(oid); q.push(oid); }
      }
    }
    return [...seen];
  }
  function selectConnected(seedId, opts) {
    opts = opts || {};
    const ids = connectedIds(seedId, opts.gap);
    const fs = ids.map((id) => fab[id]).filter(Boolean);
    selectFabs(fs, { add: !!opts.add });
    // brief outline flash on the selection bounds
    try {
      const a = canvas.getActiveObject();
      if (a) {
        const prev = a.borderColor; a.borderColor = '#ffef00'; a.cornerColor = '#ffef00';
        canvas.requestRenderAll();
        setTimeout(() => { if (canvas.getActiveObject() === a) { a.borderColor = prev || 'rgba(47,128,237,0.9)'; canvas.requestRenderAll(); } }, 450);
      }
    } catch (e) { }
    toast(`⬡ Selected connected drawing · ${fs.length} object${fs.length === 1 ? '' : 's'}`, 2200);
    return ids;
  }
  function finishLasso(pts, add) {
    if (!pts || pts.length < 3) { clearTop(); return []; }
    // close loop
    const closed = pts.slice();
    const a = closed[0], b = closed[closed.length - 1];
    if (a[0] !== b[0] || a[1] !== b[1]) closed.push([a[0], a[1]]);
    // need some area
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    closed.forEach(([x, y]) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); });
    if ((maxX - minX) * zoom() < 4 && (maxY - minY) * zoom() < 4) { clearTop(); return []; }
    const hits = Object.values(objs).filter((o) => objectInLasso(o, closed));
    const fs = hits.map((o) => fab[o.id]).filter(Boolean);
    selectFabs(fs, { add: !!add });
    toast(fs.length ? `Lassosed ${fs.length} object${fs.length === 1 ? '' : 's'}` : 'Lasso: nothing inside', 1800);
    return hits.map((o) => o.id);
  }
  function drawLassoPreview() {
    if (!drag || drag.kind !== 'lasso') return;
    const ctx = ctxTop(); clearTop(); ctx.save(); topTransform(ctx);
    const p = drag.pts;
    ctx.beginPath(); ctx.moveTo(p[0][0], p[0][1]);
    for (let i = 1; i < p.length; i++) ctx.lineTo(p[i][0], p[i][1]);
    if (p.length > 2) ctx.lineTo(p[0][0], p[0][1]);
    ctx.setLineDash([6 / zoom(), 4 / zoom()]);
    ctx.strokeStyle = 'rgba(47,128,237,0.95)'; ctx.lineWidth = 1.5 / zoom();
    ctx.stroke();
    ctx.fillStyle = 'rgba(47,128,237,0.08)'; ctx.fill();
    ctx.restore();
  }
  function beginLasso(p, add) {
    drag = { kind: 'lasso', pts: [[p.x, p.y]], add: !!add };
    drawLassoPreview();
  }

  /* ---------------- live (drag preview) + modified ---------------- */
  let liveT = 0;
  function sendLive(fs) {
    const now = performance.now();
    const patches = fs.filter((f) => f.wbId && objs[f.wbId]).map((f) => Object.assign({ id: f.wbId }, WB.fromFabric(f, objs[f.wbId])));
    // locally keep connectors attached while dragging
    patches.forEach((p) => (live[p.id] = p));
    refreshConnectorsFor(patches.map((p) => p.id));
    patches.forEach((p) => delete live[p.id]);
    if (now - liveT < 40) return; liveT = now;
    send({ t: 'live', patches });
  }
  /* drag fast path: while something is being moved/scaled/rotated on a big board, everything else is drawn from a
     bitmap snapshot of the lower canvas taken at drag start (refreshed at most ~3x/s if remote changes arrive),
     so each drag frame only re-renders the dragged objects (+ their connectors) instead of all objects. */
  let dragFast = null;
  const origRenderCanvas = canvas.renderCanvas;
  function vptKey() { const v = canvas.viewportTransform; return v.join(',') + '|' + canvas.lowerCanvasEl.width + 'x' + canvas.lowerCanvasEl.height; }
  function buildDragFast(target) {
    const movers = target.type === 'activeSelection' ? target.getObjects() : [target];
    const ids = new Set(movers.map((f) => f.wbId).filter(Boolean));
    const extra = [];
    for (const o of Object.values(objs)) if (WB.isLine(o) && !ids.has(o.id) && (ids.has(o.fromId) || ids.has(o.toId)) && fab[o.id]) extra.push(fab[o.id]);
    const draw = new Set(movers.concat(extra));
    const order = canvas.getObjects().filter((f) => draw.has(f));
    const el = canvas.lowerCanvasEl;
    const bg = (dragFast && dragFast.bg && dragFast.bg.width === el.width && dragFast.bg.height === el.height) ? dragFast.bg : document.createElement('canvas');
    bg.width = el.width; bg.height = el.height;
    const hidden = order.map((f) => [f, f.visible]); hidden.forEach(([f]) => (f.visible = false));
    const inter = canvas.interactive; canvas.interactive = false;
    try { origRenderCanvas.call(canvas, canvas.contextContainer, canvas._chooseObjectsToRender()); } finally { canvas.interactive = inter; hidden.forEach(([f, v]) => (f.visible = v)); }
    const g = bg.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, bg.width, bg.height); g.drawImage(el, 0, 0);
    dragFast = { target, bg, order, key: vptKey(), builtAt: performance.now(), dirty: false };
  }
  canvas.renderCanvas = function (ctx, objects) {
    const d = dragFast;
    if (!d || ctx !== this.contextContainer || !this._currentTransform || d.key !== vptKey()) return origRenderCanvas.call(this, ctx, objects);
    this.cancelRequestedRender(); this.calcViewportBoundaries(); this.clearContext(ctx);
    fabric.util.setImageSmoothing(ctx, this.imageSmoothingEnabled);
    this.fire('before:render', { ctx });
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(d.bg, 0, 0); ctx.restore();
    const v = this.viewportTransform;
    ctx.save(); ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5]); this._renderObjects(ctx, d.order); ctx.restore();
    if (!this.controlsAboveOverlay && this.interactive) this.drawControls(ctx);
    this._renderOverlay(ctx);
    if (this.controlsAboveOverlay && this.interactive) this.drawControls(ctx);
    this.fire('after:render', { ctx });
  };
  function endDragFast() { if (dragFast) { dragFast = null; canvas.requestRenderAll(); } }
  canvas.on('mouse:up', endDragFast);
  canvas.on('selection:cleared', endDragFast);
  ['object:moving', 'object:scaling', 'object:rotating', 'object:skewing', 'object:resizing'].forEach((ev) =>
    canvas.on(ev, (e) => {
      const t = e.target;
      if (canvas.getObjects().length >= FAST_MIN_OBJECTS && canvas._currentTransform) {
        if (!dragFast || dragFast.target !== t || dragFast.key !== vptKey() || (dragFast.dirty && performance.now() - dragFast.builtAt > 300)) buildDragFast(t);
      }
      sendLive(t.type === 'activeSelection' ? t.getObjects() : [t]);
    }));
  canvas.on('object:modified', (e) => {
    const t = e.target;
    if (!e.transform && !e.action && t.type === 'textbox') return; // text typed: handled by textExited
    const fs = t.type === 'activeSelection' ? t.getObjects() : [t];
    const ids = new Set(fs.map((f) => f.wbId));
    const patches = [];
    fs.forEach((f) => {
      const o = objs[f.wbId]; if (!o || pendingText.has(o.id)) return;
      const p = Object.assign({ id: o.id }, WB.fromFabric(f, o));
      if (WB.isLine(o)) {
        const act = e.action;
        if (act === 'p1' || act === 'p2') {
          const pt = act === 'p1' ? { x: p.x1, y: p.y1 } : { x: p.x2, y: p.y2 };
          const hit = hitTest(pt, 2, (x) => !WB.isLine(x) && x.id !== o.id)[0];
          p[act === 'p1' ? 'fromId' : 'toId'] = hit ? hit.id : null;
        } else {
          if (o.fromId && !ids.has(o.fromId)) p.fromId = null;
          if (o.toId && !ids.has(o.toId)) p.toId = null;
        }
      }
      if ((o.tags || []).includes('chesspiece') && e.action === 'drag') snapPiece(p, f);
      patches.push(p);
    });
    commitUpdate(patches);
    if (t.type !== 'activeSelection') display(t.wbId);
  });
  // chess: snap a dropped 'chesspiece' to the centre of the nearest square of the 'chessboard'-tagged grid
  function chessGrid() {
    const sq = Object.values(objs).filter((o) => o.type === 'rect' && (o.tags || []).includes('chessboard') && o.w === o.h);
    if (!sq.length) return { x: 1300, y: 60, s: 70, n: 8 };
    const s = sq[0].w, x = Math.min(...sq.map((o) => o.x)), y = Math.min(...sq.map((o) => o.y));
    return { x, y, s, n: Math.round((Math.max(...sq.map((o) => o.x)) - x) / s) + 1 };
  }
  function snapPiece(p, f) {
    const g = chessGrid(), w = p.w, h = p.h || f.height;
    const cx = p.x + w / 2, cy = p.y + h / 2;
    const c = Math.floor((cx - g.x) / g.s), r = Math.floor((cy - g.y) / g.s);
    if (c < 0 || r < 0 || c >= g.n || r >= g.n) return; // dropped off the board: leave it
    p.x = r2(g.x + c * g.s + (g.s - w) / 2); p.y = r2(g.y + r * g.s + (g.s - h) / 2); p.rotation = 0;
  }
  function normalizeDeselected(list) { (list || []).forEach((f) => { if (f.wbId && objs[f.wbId]) setTimeout(() => display(f.wbId), 0); }); }
  canvas.on('selection:cleared', (e) => { normalizeDeselected(e.deselected); updateCtlFromSelection(); });
  canvas.on('selection:updated', (e) => { normalizeDeselected(e.deselected); updateCtlFromSelection(); });
  canvas.on('selection:created', () => updateCtlFromSelection());

  /* ---------------- text editing ---------------- */
  const pendingText = new Set();
  canvas.on('text:changed', (e) => { const f = e.target; if (f.wbId && !pendingText.has(f.wbId)) send({ t: 'live', patches: [{ id: f.wbId, text: f.text }] }); });
  canvas.on('text:editing:exited', (e) => setTimeout(() => textExited(e.target), 0));
  function textExited(f) {
    const id = f.wbId; if (!id) return;
    const txt = f.text;
    if (pendingText.has(id)) {
      pendingText.delete(id);
      const o = objs[id]; delete objs[id];
      if (!txt.trim()) { removeFab(id); return; }
      canvas.remove(f); delete fab[id];
      const c = Object.assign({}, o, { text: txt, h: r2(f.height) });
      commitCreate([c]);
      return;
    }
    if (!objs[id]) return;
    if (!txt.trim()) { commitDelete([id]); return; }
    if (txt !== objs[id].text) commitUpdate([{ id, text: txt, h: r2(f.height) }]);
  }

  /* ---------------- hit testing ---------------- */
  function distSeg(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let t = l2 ? ((p.x - a[0]) * dx + (p.y - a[1]) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a[0] + t * dx), p.y - (a[1] + t * dy));
  }
  function hitObj(o, p, r) {
    if (o.type === 'path') {
      const pts = WB.pathAbsPoints(o), tol = r + (o.strokeWidth || 3) / 2;
      if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) <= tol;
      for (let i = 1; i < pts.length; i++) if (distSeg(p, pts[i - 1], pts[i]) <= tol) return true;
      return false;
    }
    if (WB.isLine(o)) return distSeg(p, [o.x1, o.y1], [o.x2, o.y2]) <= r + (o.strokeWidth || 3) / 2 + 2;
    const f = fab[o.id];
    const h = o.type === 'text' && f ? f.height : o.h;
    const cx = o.x + o.w / 2, cy = o.y + h / 2, a = -(o.rotation || 0) * Math.PI / 180;
    const dx = p.x - cx, dy = p.y - cy, lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
    if (o.type === 'ellipse') { const A = o.w / 2 + r, B = h / 2 + r; return (lx * lx) / (A * A) + (ly * ly) / (B * B) <= 1; }
    return Math.abs(lx) <= o.w / 2 + r && Math.abs(ly) <= h / 2 + r;
  }
  function hitTest(p, r, filter) {
    return Object.values(objs).filter((o) => (!filter || filter(o)) && !(fab[o.id] && fab[o.id]._wbLayerOff) && hitObj(o, p, r)).sort((a, b) => (b.z || 0) - (a.z || 0));
  }

  /* ---------------- style controls ---------------- */
  const ctl = { stroke: $('#strokeColor'), fill: $('#fillColor'), fillOn: $('#fillOn'), sw: $('#strokeWidth'), fs: $('#fontSize'), op: $('#opacity') };
  const style = () => ({ stroke: ctl.stroke.value, fill: ctl.fillOn.checked ? ctl.fill.value : 'transparent', strokeWidth: +ctl.sw.value, fontSize: +ctl.fs.value, opacity: +ctl.op.value / 100 });
  let ctlSync = false;
  function updateCtlFromSelection() {
    const ids = selectedIds(); if (!ids.length) return;
    const o = objs[ids[0]]; ctlSync = true;
    const hex = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : null);
    if (o.type === 'text') { if (hex(o.fill)) ctl.stroke.value = o.fill; ctl.fs.value = Math.round(o.fontSize); }
    else { if (hex(o.stroke)) ctl.stroke.value = o.stroke; if (o.strokeWidth) { ctl.sw.value = o.strokeWidth; $('#swVal').textContent = o.strokeWidth; } }
    if (o.type === 'rect' || o.type === 'ellipse') { ctl.fillOn.checked = !!(o.fill && o.fill !== 'transparent' && o.fill !== 'none'); if (hex(o.fill)) ctl.fill.value = o.fill; }
    ctl.op.value = Math.round((o.opacity == null ? 1 : o.opacity) * 100);
    ctlSync = false;
  }
  function styleChanged(which) {
    $('#swVal').textContent = ctl.sw.value;
    if (ctlSync) return;
    const s = style();
    const patches = selectedIds().map((id) => {
      const o = objs[id], p = { id };
      if (which === 'stroke') { if (o.type === 'text') p.fill = s.stroke; else p.stroke = s.stroke; }
      if (which === 'fill' && (o.type === 'rect' || o.type === 'ellipse')) p.fill = s.fill;
      if (which === 'fill' && o.type === 'text') p.bg = ctl.fillOn.checked ? ctl.fill.value : '';
      if (which === 'sw' && o.type !== 'text' && o.type !== 'image') p.strokeWidth = s.strokeWidth;
      if (which === 'fs' && o.type === 'text') p.fontSize = s.fontSize;
      if (which === 'op') p.opacity = s.opacity;
      return p;
    }).filter((p) => Object.keys(p).length > 1);
    if (patches.length) { commitUpdate(patches); canvas.requestRenderAll(); }
  }
  ctl.stroke.addEventListener('input', () => styleChanged('stroke'));
  ctl.fill.addEventListener('input', () => { ctl.fillOn.checked = true; styleChanged('fill'); });
  ctl.fillOn.addEventListener('change', () => styleChanged('fill'));
  ctl.sw.addEventListener('change', () => styleChanged('sw'));
  ctl.sw.addEventListener('input', () => ($('#swVal').textContent = ctl.sw.value));
  ctl.fs.addEventListener('change', () => styleChanged('fs'));
  ctl.op.addEventListener('change', () => styleChanged('op'));

  /* ---------------- tools ---------------- */
  function applyToolInteractivity() {
    const sel = tool === 'select' || tool === 'hybrid';   // hybrid: Shift+drag on empty = rubber band (plain empty drags are intercepted as pans)
    const lasso = tool === 'lasso';
    canvas.selection = sel;   // fabric rubber-band only for select/hybrid; lasso draws its own loop
    canvas.skipTargetFind = !(sel || lasso);
    canvas.defaultCursor = tool === 'hand' || tool === 'hybrid' ? 'grab' : lasso ? 'crosshair' : sel ? 'default' : tool === 'text' ? 'text' : 'crosshair';
    canvas.hoverCursor = sel ? 'move' : canvas.defaultCursor;
  }
  function setTool(t) {
    if (t === 'eraser') t = 'strokeEraser'; // whole-object eraser disabled 2026-10-21 (deleted frame art)
    if ((t === 'pen' || t === 'highlighter' || t === 'strokeEraser') && hideMarks) toggleMarks(false);
    if (t !== 'select' && t !== 'hybrid' && t !== 'lasso') canvas.discardActiveObject();
    tool = t;
    document.querySelectorAll('#toolbar [data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
    applyToolInteractivity(); canvas.requestRenderAll(); syncPalette();
    if (t === 'pen') showPalette(); else hidePalette(false);   // palette only while the pen is active (✎ / P reopens it)
  }
  document.querySelectorAll('#toolbar [data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));

  let drag = null; // current tool gesture
  const ctxTop = () => canvas.contextTop;
  function topTransform(ctx) { const v = canvas.viewportTransform, r = canvas.getRetinaScaling(); ctx.setTransform(v[0] * r, 0, 0, v[3] * r, v[4] * r, v[5] * r); }
  function clearTop() { canvas.clearContext(canvas.contextTop); }
  function drawStrokePreview() {
    const ctx = ctxTop(); clearTop(); ctx.save(); topTransform(ctx);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = drag.color; ctx.lineWidth = drag.width; ctx.globalAlpha = drag.alpha;
    ctx.beginPath(); const p = drag.pts; ctx.moveTo(p[0][0], p[0][1]);
    if (p.length === 1) ctx.lineTo(p[0][0] + 0.01, p[0][1]);
    for (let i = 1; i < p.length; i++) ctx.lineTo(p[i][0], p[i][1]);
    ctx.stroke(); ctx.restore();
  }
  function drawEraserPreview() {
    const ctx = ctxTop(); clearTop(); ctx.save(); topTransform(ctx);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = 'rgba(229,57,53,0.35)'; ctx.lineWidth = drag.r * 2;
    ctx.beginPath(); drag.trail.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); if (drag.trail.length === 1) ctx.lineTo(drag.trail[0].x + 0.01, drag.trail[0].y); ctx.stroke(); ctx.restore();
  }
  function pathFromAbs(abs, extra) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    abs.forEach(([x, y]) => { a = Math.min(a, x); b = Math.min(b, y); c = Math.max(c, x); d = Math.max(d, y); });
    const bw = r2(Math.max(1, c - a)), bh = r2(Math.max(1, d - b));
    return Object.assign({ id: rid(), type: 'path', x: r2(a), y: r2(b), w: bw, h: bh, baseW: bw, baseH: bh, rotation: 0, points: abs.map(([x, y]) => [r2(x - a), r2(y - b)]),
      fill: 'none', opacity: 1, locked: false, tags: [], z: nextZ() }, extra);
  }
  function nextZ() { return Object.values(objs).reduce((m, o) => Math.max(m, o.z || 0), 0) + 1; }
  function base(type, extra) { return Object.assign({ id: rid(), type, rotation: 0, opacity: style().opacity, locked: false, tags: [], z: nextZ() }, extra); }

  canvas.on('mouse:down', (opt) => {
    if (panning) return;
    const e = opt.e; const p = canvas.getPointer(e);
    // Alt+drag in select/hybrid = temporary lasso (cheap modifier path)
    if ((tool === 'select' || tool === 'hybrid') && e.altKey && e.button === 0 && !spaceDown) {
      beginLasso(p, !!e.shiftKey);
      return;
    }
    if (tool === 'lasso') { beginLasso(p, !!e.shiftKey); return; }
    if (tool === 'select' || tool === 'hand' || tool === 'hybrid') return;
    const s = style();
    if (tool === 'pen' || tool === 'highlighter') {
      const hl = tool === 'highlighter';
      drag = { kind: 'stroke', pts: [[p.x, p.y]], color: hl ? (ctl.stroke.value === '#222222' ? '#ffd400' : ctl.stroke.value) : penColor, width: hl ? Math.max(12, s.strokeWidth * 4) : s.strokeWidth, alpha: hl ? 0.4 : s.opacity };
      drawStrokePreview();
    } else if (tool === 'eraser' || tool === 'strokeEraser') {
      drag = { kind: tool, r: Math.max(4, 10 / zoom()), trail: [p], hits: new Set() };
      eraserHit(p); drawEraserPreview();
    } else if (['rect', 'ellipse', 'line', 'arrow'].includes(tool)) {
      const from = (tool === 'arrow' || tool === 'line') ? hitTest(p, 2, (x) => !WB.isLine(x))[0] : null;
      drag = { kind: 'shape', type: tool, start: p, cur: p, fromId: from ? from.id : null, temp: null };
    } else if (tool === 'text') {
      const hit = hitTest(p, 0, (x) => x.type === 'text')[0];
      if (hit && fab[hit.id] && !hit.locked) { setTool(DEFAULT_TOOL); canvas.setActiveObject(fab[hit.id]); fab[hit.id].enterEditing(); canvas.requestRenderAll(); return; }
      const fs = s.fontSize;
      const o = base('text', { text: '', x: r2(p.x), y: r2(p.y - fs * 0.58), w: Math.max(200, fs * 8), h: fs * 1.16, fontSize: fs, fill: s.stroke, fontFamily: WB.DEFAULT_FONT, textAlign: 'left' });
      objs[o.id] = o; pendingText.add(o.id);
      ensure(o.id).then((f) => { setTool(DEFAULT_TOOL); canvas.setActiveObject(f); f.enterEditing(); canvas.requestRenderAll(); });
    }
  });
  canvas.on('mouse:move', (opt) => {
    const p = canvas.getPointer(opt.e);
    sendCursor(p);
    // hybrid: locked objects act as background (grab cursor, drag pans); fabric set the hover cursor just before this
    if (tool === 'hybrid' && !panning && !canvas._currentTransform && hybridIsBackground(opt.target)) canvas.setCursor('grab');
    if (!drag) return;
    if (drag.kind === 'lasso') {
      const l = drag.pts[drag.pts.length - 1];
      if (Math.hypot(p.x - l[0], p.y - l[1]) * zoom() >= 1.5) { drag.pts.push([p.x, p.y]); drawLassoPreview(); }
    } else if (drag.kind === 'stroke') {
      const l = drag.pts[drag.pts.length - 1];
      if (Math.hypot(p.x - l[0], p.y - l[1]) * zoom() >= 1.5) { drag.pts.push([p.x, p.y]); drawStrokePreview(); }
    } else if (drag.kind === 'eraser' || drag.kind === 'strokeEraser') {
      const l = drag.trail[drag.trail.length - 1];
      const n = Math.ceil(Math.hypot(p.x - l.x, p.y - l.y) / (drag.r / 2));
      for (let i = 1; i <= n; i++) { const q = { x: l.x + (p.x - l.x) * i / n, y: l.y + (p.y - l.y) * i / n }; drag.trail.push(q); eraserHit(q); }
      drawEraserPreview();
    } else if (drag.kind === 'shape') {
      drag.cur = p; const o = shapeFromDrag(opt.e.shiftKey);
      if (!o) return;
      if (!drag.temp) { WB.createFabric(o).then((f) => { if (!drag || drag.temp) return; f.selectable = false; f.evented = false; drag.temp = f; canvas.add(f); }); }
      else { WB.applyToFabric(drag.temp, o); canvas.requestRenderAll(); }
    }
  });
  canvas.on('mouse:up', (opt) => {
    if (!drag) return;
    const d = drag; drag = null; clearTop();
    if (d.kind === 'lasso') {
      finishLasso(d.pts, d.add || (opt.e && opt.e.shiftKey));
    } else if (d.kind === 'stroke') {
      const o = pathFromAbs(d.pts, { stroke: d.color, strokeWidth: d.width, opacity: d.alpha, tags: tool === 'highlighter' ? ['highlighter'] : [], by: me.name, byKey: myKey });
      o.markup = true;
      commitCreate([o]);
    } else if (d.kind === 'eraser') {
      const ids = [...d.hits]; ids.forEach((id) => fab[id] && (fab[id].visible = true));
      commitDelete(ids);
    } else if (d.kind === 'strokeEraser') {
      strokeErase(d);
    } else if (d.kind === 'shape') {
      if (d.temp) canvas.remove(d.temp);
      let o = shapeFromDrag(opt.e && opt.e.shiftKey, true, d);
      if (!o) return;
      if (WB.isLine(o)) {
        const to = hitTest(d.cur, 2, (x) => !WB.isLine(x) && x.id !== d.fromId)[0];
        o.fromId = d.fromId; o.toId = to ? to.id : null;
        const e = WB.resolveConnector(o, (id) => objs[id]); if (e) Object.assign(o, e, WB.lineBox(e));
      }
      commitCreate([o], { select: true });
    }
    canvas.requestRenderAll();
  });
  function shapeFromDrag(shift, final, dd) {
    const dr = dd || drag; const a = dr.start, b = dr.cur, s = style();
    let dx = b.x - a.x, dy = b.y - a.y;
    const tiny = Math.hypot(dx, dy) * zoom() < 4;
    if (dr.type === 'line' || dr.type === 'arrow') {
      if (tiny) return null;
      if (shift) { const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * (Math.PI / 12), L = Math.hypot(dx, dy); dx = L * Math.cos(ang); dy = L * Math.sin(ang); }
      const o = base(dr.type, { x1: r2(a.x), y1: r2(a.y), x2: r2(a.x + dx), y2: r2(a.y + dy), stroke: s.stroke, strokeWidth: s.strokeWidth, headEnd: dr.type === 'arrow', headStart: false });
      return Object.assign(o, WB.lineBox(o));
    }
    if (tiny) { if (!final) return null; dx = 160; dy = 100; }
    if (shift) { const m = Math.max(Math.abs(dx), Math.abs(dy)); dx = Math.sign(dx || 1) * m; dy = Math.sign(dy || 1) * m; }
    return base(dr.type, { x: r2(Math.min(a.x, a.x + dx)), y: r2(Math.min(a.y, a.y + dy)), w: r2(Math.abs(dx)), h: r2(Math.abs(dy)), stroke: s.stroke, strokeWidth: s.strokeWidth, fill: s.fill });
  }
  function eraserHit(p) {
    if (drag.kind !== 'eraser') return;
    hitTest(p, drag.r, (o) => !o.locked && !drag.hits.has(o.id)).forEach((o) => { drag.hits.add(o.id); if (fab[o.id]) fab[o.id].visible = false; });
    canvas.requestRenderAll();
  }
  /* ---------------- confirm bar (clear marks) ---------------- */
  let barKind = null;
  const barOpen = () => !!barKind;
  function showBar(kind, text, buttons) {
    const bar = $('#confirmBar'); barKind = kind; bar.className = kind; bar.innerHTML = '';
    const t = document.createElement('span'); t.className = 'msg'; t.textContent = text; bar.appendChild(t);
    for (const b of buttons) { const el = document.createElement('button'); el.textContent = b.label; if (b.cls) el.className = b.cls; if (b.id) el.id = b.id; el.disabled = !!b.disabled; el.addEventListener('click', b.fn); bar.appendChild(el); }
    bar.hidden = false;
  }
  function hideBar() { const bar = $('#confirmBar'); bar.hidden = true; bar.innerHTML = ''; barKind = null; }

  /* ---------------- markup: clear / hide (only ever touches objects flagged markup:true) ---------------- */
  function clearMarks() {
    const all = Object.values(objs).filter(isMarkFlag), mine = all.filter(isMine);
    if (!all.length) { hideBar(); return toast('No markup strokes on the board', 1500); }
    const run = (list, what) => {
      const ids = list.filter((o) => objs[o.id] && isMarkFlag(objs[o.id])).map((o) => o.id);
      hideBar(); canvas.discardActiveObject(); commitDelete(ids);
      toast(`🧹 Cleared ${ids.length} ${what} mark${ids.length === 1 ? '' : 's'} · Ctrl+Z undoes`, 2500);
    };
    showBar('marks', '🧹 Clear markup strokes? (art is never touched)', [
      { label: `Mine (${mine.length})`, id: 'clearMine', disabled: !mine.length, fn: () => run(mine, 'of my') },
      { label: `All markup (${all.length})`, id: 'clearAll', cls: 'danger', fn: () => run(all, 'markup') },
      { label: 'Cancel', id: 'clearCancel', fn: hideBar }]);
  }
  function toggleMarks(v) {
    hideMarks = v == null ? !hideMarks : !!v;
    if (hideMarks && selectedIds().some((id) => isMarkFlag(objs[id]))) canvas.discardActiveObject();
    for (const id of Object.keys(fab)) if (isMarkFlag(objs[id])) fab[id].visible = !hideMarks;
    const b = $('#hideMarksBtn'); if (b) { b.classList.toggle('on', hideMarks); b.textContent = hideMarks ? '🙈' : '👁'; }
    canvas.requestRenderAll();
  }

  /* ---------------- pen colour palette (next to ✎) ---------------- */
  function setPenColor(c) {
    penColor = c; try { localStorage.setItem('wb-pen-color', c); } catch (e) { }
    if (tool !== 'pen') setTool('pen'); else syncPalette();
    hidePalette(true);   // picked a colour -> fade the palette out, pen stays active
  }
  let palOpen = false, palFadeT = null;
  function showPalette() {
    const pal = $('#penPalette'); if (!pal) return;
    clearTimeout(palFadeT); palOpen = true; pal.classList.remove('fading'); pal.hidden = false; syncPalette();
  }
  function hidePalette(fade) {
    const pal = $('#penPalette'); if (!pal) return;
    palOpen = false; clearTimeout(palFadeT);
    if (!fade || pal.hidden) { pal.classList.remove('fading'); pal.hidden = true; return; }
    pal.classList.add('fading');
    palFadeT = setTimeout(() => { if (!palOpen) { pal.hidden = true; pal.classList.remove('fading'); } }, 260);
  }
  function buildPalette() {
    const pal = $('#penPalette'); if (!pal) return;
    pal.hidden = tool !== 'pen';
    PEN_COLORS.forEach(([c, name], i) => {
      const b = document.createElement('button'); b.className = 'sw'; b.dataset.color = c; b.style.background = c;
      b.title = `Pen colour: ${name} (key ${i + 1} while the pen is active)`;
      b.addEventListener('click', () => setPenColor(c)); pal.appendChild(b);
    });
    window.addEventListener('resize', syncPalette);
    $('#toolbar').addEventListener('scroll', syncPalette);
  }
  function syncPalette() {
    const pal = $('#penPalette'), btn = document.querySelector('#toolbar [data-tool="pen"]'); if (!pal || !btn) return;
    pal.querySelectorAll('.sw').forEach((b) => b.classList.toggle('on', b.dataset.color.toLowerCase() === penColor.toLowerCase()));
    pal.classList.toggle('active', tool === 'pen');
    btn.style.setProperty('--pen', penColor);
    const r = btn.getBoundingClientRect(), tb = $('#toolbar').getBoundingClientRect();
    pal.style.left = Math.round(tb.right + 4) + 'px'; pal.style.top = Math.round(r.top + r.height / 2 - pal.offsetHeight / 2) + 'px';
  }
  buildPalette();
  ctl.stroke.addEventListener('input', () => { if (tool === 'pen') { penColor = ctl.stroke.value; try { localStorage.setItem('wb-pen-color', penColor); } catch (e) { } syncPalette(); } });

  function densify(pts, step) {
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step);
      for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
    }
    return out;
  }
  function isMarkup(o) {
    if (o.markup === true) return true;
    const tags = o.tags || [];
    if (o.name) return false;
    if (tags.some((t) => t !== 'highlighter')) return false;
    if (o.kind === 'agent') return false;
    return true;
  }
  function strokeErase(d) {
    const delIds = [], created = [];
    const minx = Math.min(...d.trail.map((p) => p.x)) - d.r, maxx = Math.max(...d.trail.map((p) => p.x)) + d.r;
    const miny = Math.min(...d.trail.map((p) => p.y)) - d.r, maxy = Math.max(...d.trail.map((p) => p.y)) + d.r;
    for (const o of Object.values(objs)) {
      if (o.type !== 'path' || o.locked) continue;
      if (!isMarkup(o)) continue; // never cut art
      if (o.x > maxx + o.w || o.x + o.w < minx - o.w || o.y > maxy + o.h || o.y + o.h < miny - o.h) {/* fall through to full check anyway if rotated */ if (!o.rotation) continue; }
      const pts = densify(WB.pathAbsPoints(o), Math.max(1, d.r / 2));
      const rr = d.r + (o.strokeWidth || 3) / 2 * 0.6;
      const keep = pts.map(([x, y]) => !d.trail.some((t) => Math.hypot(t.x - x, t.y - y) <= rr));
      if (keep.every(Boolean)) continue;
      delIds.push(o.id);
      let run = [];
      const flush = () => { if (run.length >= 2) created.push(pathFromAbs(run, { stroke: o.stroke, strokeWidth: o.strokeWidth, opacity: o.opacity, tags: o.tags || [], z: o.z + created.length * 0.001, ...(o.markup === true ? { markup: true, by: o.by || o.createdBy, byKey: o.byKey } : {}), ...(o.layer ? { layer: o.layer } : {}) })); run = []; };
      pts.forEach((p, i) => { if (keep[i]) run.push(p); else flush(); }); flush();
    }
    if (!delIds.length) return;
    const saved = delIds.map((id) => clone(objs[id]));
    doOp({ kind: 'delete', ids: delIds });
    if (created.length) doOp({ kind: 'create', objects: created.map(clone) });
    record({ undo: [{ kind: 'delete', ids: created.map((o) => o.id) }, { kind: 'create', objects: saved }], redo: [{ kind: 'delete', ids: delIds.slice() }, { kind: 'create', objects: created.map(clone) }] });
  }

  /* ---------------- pan / zoom / touch ---------------- */
  let panning = null, spaceDown = false;
  const wrap = canvas.wrapperEl;
  // hybrid tool: the press goes to fabric (select / move / resize / rotate / dbl-click edit / Shift rubber band) only when it
  // lands on an object or a selection handle; otherwise it's a local pan (viewport only, no ops). Locked objects count as background.
  function hybridIsBackground(f) { return !f || (f.wbId && objs[f.wbId] && objs[f.wbId].locked && f !== canvas.getActiveObject()); }
  function hybridHit(e) { try { return canvas.findTarget(e, false) || null; } catch (err) { return null; } }
  function hybridClick(target) {   // press + release without dragging: empty = deselect, locked object = select it
    if (target && fab[target.wbId] === target) canvas.setActiveObject(target); else canvas.discardActiveObject();
    canvas.requestRenderAll();
  }
  wrap.addEventListener('mousedown', (e) => {
    // Alt+drag lasso from the wrap (select/hybrid): stop fabric rubber-band / hybrid pan
    if ((tool === 'select' || tool === 'hybrid') && e.button === 0 && e.altKey && !spaceDown && !pinch) {
      e.stopPropagation(); e.preventDefault();
      const p = canvas.getPointer(e);
      beginLasso(p, !!e.shiftKey);
      return;
    }
    let hy = null;
    if (tool === 'hybrid' && e.button === 0 && !spaceDown && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !pinch) {
      const t = hybridHit(e); if (!hybridIsBackground(t)) return;
      hy = { target: t || null, sx: e.clientX, sy: e.clientY, moved: false };
    }
    if (hy || e.button === 1 || spaceDown || tool === 'hand') {
      e.stopPropagation(); e.preventDefault();
      panning = { x: e.clientX, y: e.clientY, hy }; canvas.setCursor('grabbing');
    }
  }, true);
  // keep Alt-lasso dragging even if the pointer leaves the canvas target
  window.addEventListener('mousemove', (e) => {
    if (!drag || drag.kind !== 'lasso') return;
    const p = canvas.getPointer(e);
    const l = drag.pts[drag.pts.length - 1];
    if (Math.hypot(p.x - l[0], p.y - l[1]) * zoom() >= 1.5) { drag.pts.push([p.x, p.y]); drawLassoPreview(); }
  });
  window.addEventListener('mouseup', (e) => {
    if (!drag || drag.kind !== 'lasso') return;
    const d = drag; drag = null; clearTop();
    finishLasso(d.pts, d.add || e.shiftKey);
  });
  window.addEventListener('mousemove', (e) => {
    if (!panning) return;
    panBy(e.clientX - panning.x, e.clientY - panning.y); panning.x = e.clientX; panning.y = e.clientY;
    if (panning.hy && Math.hypot(e.clientX - panning.hy.sx, e.clientY - panning.hy.sy) > 3) panning.hy.moved = true;
    canvas.setCursor('grabbing');
  });
  window.addEventListener('mouseup', () => {
    if (!panning) return;
    const hy = panning.hy; panning = null; canvas.setCursor(canvas.defaultCursor);
    if (hy && !hy.moved) hybridClick(hy.target);
  });
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = wrap.getBoundingClientRect(); const pt = { x: e.clientX - r.left, y: e.clientY - r.top };
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 800 : 1, dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.ctrlKey || e.metaKey) setZoomAt(zoom() * Math.pow(0.99, dy), pt);                // trackpad pinch (and Ctrl+wheel)
    else if (e.shiftKey || Math.abs(dx) > Math.abs(dy)) panBy(-dx, -dy);                    // Shift+wheel / sideways scroll = pan
    else setZoomAt(zoom() * Math.exp(-Math.max(-300, Math.min(300, dy)) * 0.0015), pt);    // plain wheel = zoom at the cursor (~16% per notch)
  }, { passive: false });
  // touch: 2 fingers = pinch zoom + pan; hand tool 1 finger = pan
  let pinch = null;
  const tpos = (t) => { const r = wrap.getBoundingClientRect(); return { x: t.clientX - r.left, y: t.clientY - r.top }; };
  function pinchState(ts) { const a = tpos(ts[0]), b = tpos(ts[1]); return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dist: Math.hypot(a.x - b.x, a.y - b.y) }; }
  window.addEventListener('touchstart', (e) => {
    if (!wrap.contains(e.target)) return;
    if (e.touches.length >= 2) {
      e.stopPropagation(); e.preventDefault();
      // cancel any in-progress single-finger gesture
      if (drag) { if (drag.temp) canvas.remove(drag.temp); (drag.hits || []).forEach && drag.hits && drag.hits.forEach((id) => fab[id] && (fab[id].visible = true)); drag = null; clearTop(); }
      canvas._currentTransform = null; canvas._groupSelector = null; canvas.requestRenderAll();
      const s = pinchState(e.touches); const v = canvas.viewportTransform;
      pinch = { z0: v[0], d0: s.dist, scene: { x: (s.mid.x - v[4]) / v[0], y: (s.mid.y - v[5]) / v[0] } };
    } else if (tool === 'hand' || spaceDown) {
      e.stopPropagation(); e.preventDefault(); const p = tpos(e.touches[0]); pinch = { pan: p };
    } else if (tool === 'hybrid' && e.touches.length === 1) {   // one finger on empty canvas pans; on an object it selects / moves
      const t = hybridHit(e); if (!hybridIsBackground(t)) return;
      e.stopPropagation(); e.preventDefault(); const p = tpos(e.touches[0]); pinch = { pan: p, hy: { target: t || null, sx: p.x, sy: p.y, moved: false } };
    }
  }, { capture: true, passive: false });
  window.addEventListener('touchmove', (e) => {
    if (!pinch) return;
    e.stopPropagation(); e.preventDefault();
    if (pinch.pan) { const p = tpos(e.touches[0]); panBy(p.x - pinch.pan.x, p.y - pinch.pan.y); pinch.pan = p; if (pinch.hy && Math.hypot(p.x - pinch.hy.sx, p.y - pinch.hy.sy) > 6) pinch.hy.moved = true; return; }
    if (e.touches.length < 2) return;
    const s = pinchState(e.touches);
    const z = Math.max(0.05, Math.min(20, pinch.z0 * s.dist / pinch.d0));
    canvas.setViewportTransform([z, 0, 0, z, s.mid.x - pinch.scene.x * z, s.mid.y - pinch.scene.y * z]); onViewport();
  }, { capture: true, passive: false });
  window.addEventListener('touchend', (e) => { if (pinch && e.touches.length === 0) { const hy = pinch.hy; pinch = null; e.stopPropagation(); if (hy && !hy.moved) hybridClick(hy.target); } }, { capture: true });

  /* ---------------- actions ---------------- */
  const editing = () => { const a = canvas.getActiveObject(); return (a && a.isEditing) || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement && document.activeElement.tagName) && document.activeElement.type !== 'range' && document.activeElement.type !== 'checkbox' && document.activeElement.type !== 'color'; };
  function duplicate(list) {
    list = list || selectedIds().map((id) => objs[id]);
    if (!list.length) return;
    const map = {}; list.forEach((o) => (map[o.id] = rid()));
    let z = nextZ();
    const copies = list.slice().sort((a, b) => a.z - b.z).map((o) => {
      const c = clone(o); c.id = map[o.id]; c.z = z++; c.locked = false; delete c.name;
      if (o.name) c.name = o.name + '-copy';
      if (WB.isLine(c)) { c.x1 += 20; c.y1 += 20; c.x2 += 20; c.y2 += 20; Object.assign(c, WB.lineBox(c)); c.fromId = map[o.fromId] || null; c.toId = map[o.toId] || null; }
      else { c.x += 20; c.y += 20; }
      return c;
    });
    canvas.discardActiveObject();
    commitCreate(copies, { select: true });
  }
  let clipboard = [];
  const actions = {
    undo, redo,
    duplicate: () => duplicate(),
    delete: () => { const ids = selectedIds().filter((id) => !objs[id].locked); canvas.discardActiveObject(); commitDelete(ids); },
    front: () => { let z = nextZ(); const ids = selectedIds().sort((a, b) => objs[a].z - objs[b].z); commitUpdate(ids.map((id) => ({ id, z: z++ }))); restack(); },
    back: () => { const mn = Object.values(objs).reduce((m, o) => Math.min(m, o.z || 0), 0); const ids = selectedIds().sort((a, b) => objs[a].z - objs[b].z); let z = mn - ids.length; commitUpdate(ids.map((id) => ({ id, z: z++ }))); restack(); },
    lock: () => { const ids = selectedIds(); if (!ids.length) return; const v = !ids.every((id) => objs[id].locked); commitUpdate(ids.map((id) => ({ id, locked: v }))); toast(v ? 'Locked' : 'Unlocked', 900); },
    clear: () => {
      if (!Object.keys(objs).length) return;
      if (!confirm('Clear the whole board for everyone? (Undo can restore it.)')) return;
      const saved = Object.values(objs).map(clone);
      doOp({ kind: 'clear' });
      record({ undo: [{ kind: 'create', objects: saved }], redo: [{ kind: 'clear' }] });
    },
    imgFile: () => $('#fileInput').click(),
    imgUrl: () => { const u = prompt('Image URL'); if (u) addImageUrl(u.trim(), viewCenter()); },
    zoomIn: () => setZoomAt(zoom() * 1.25, { x: canvas.getWidth() / 2, y: canvas.getHeight() / 2 }),
    zoomOut: () => setZoomAt(zoom() / 1.25, { x: canvas.getWidth() / 2, y: canvas.getHeight() / 2 }),
    zoomReset: () => setZoomAt(1, { x: canvas.getWidth() / 2, y: canvas.getHeight() / 2 }),
    fit,
    export: async () => {
      const r = await WB.renderBoard(Object.values(objs), { scale: 2, pad: 30 });
      const a = document.createElement('a'); a.href = r.dataUrl; a.download = 'whiteboard-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.png'; a.click();
    },
  };
  const zs = $('#zoomSlider');
  if (zs) {
    zs.min = Math.log(ZMIN).toFixed(3); zs.max = Math.log(ZMAX).toFixed(3);
    zs.addEventListener('input', () => setZoomAt(Math.exp(+zs.value), { x: canvas.getWidth() / 2, y: canvas.getHeight() / 2 }));
    zs.addEventListener('change', () => { zs.blur(); zoomUiZ = null; syncZoomUi(zoom()); });
    for (const ev of ['keydown']) zs.addEventListener(ev, (e) => { if (['+', '=', '-', '_', '0'].includes(e.key)) e.preventDefault(); });
  }
  Object.assign(actions, { clearMarks, toggleMarks: () => toggleMarks() });
  document.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => actions[b.dataset.act]()));

  const KEYTOOLS = { g: 'hybrid', v: 'select', s: 'lasso', h: 'hand', p: 'pen', m: 'highlighter', r: 'rect', o: 'ellipse', l: 'line', a: 'arrow', t: 'text' };
  window.addEventListener('keydown', (e) => {
    if (editing()) return;
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (e.key === ' ') { if (!spaceDown) { spaceDown = true; canvas.setCursor('grab'); } e.preventDefault(); return; }
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); redo(); return; }
    if (mod && k === 'd') { e.preventDefault(); actions.duplicate(); return; }
    if (mod && k === 'l') { e.preventDefault(); actions.lock(); return; }
    if (mod && k === 'a') { e.preventDefault(); if (tool !== 'hybrid') setTool('select'); selectFabs(Object.values(fab).filter((f) => !objs[f.wbId].locked && !f._wbLayerOff)); return; }
    if (mod) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); actions.delete(); return; }
    if (tool === 'pen' && !e.shiftKey && /^[1-5]$/.test(e.key)) { setPenColor(PEN_COLORS[+e.key - 1][0]); return; }
    if (e.key === 'Escape' && barOpen()) { hideBar(); return; }
    if (e.key === 'Escape') { canvas.discardActiveObject(); setTool(DEFAULT_TOOL); canvas.requestRenderAll(); return; }
    if (e.key === ']') return actions.front();
    if (e.key === '[') return actions.back();
    if (e.key === '!' || (e.shiftKey && k === '1')) return fit();
    if (e.key === '+' || e.key === '=') { e.preventDefault(); return actions.zoomIn(); }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); return actions.zoomOut(); }
    if (e.key === '0' && !e.shiftKey) { e.preventDefault(); return actions.zoomReset(); }
    if (k === 'e' && e.shiftKey) return setTool('strokeEraser');
    if (e.key.startsWith('Arrow')) {
      const ids = selectedIds().filter((id) => !objs[id].locked); if (!ids.length) return;
      e.preventDefault(); const st = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0, dy = e.key === 'ArrowUp' ? -st : e.key === 'ArrowDown' ? st : 0;
      canvas.discardActiveObject();
      commitUpdate(ids.map((id) => { const o = objs[id]; return WB.isLine(o) ? { id, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy, x: o.x + dx, y: o.y + dy } : { id, x: o.x + dx, y: o.y + dy }; }));
      selectFabs(ids.map((id) => fab[id]).filter(Boolean));
      return;
    }
    if (KEYTOOLS[k]) setTool(KEYTOOLS[k]);
  });
  window.addEventListener('keyup', (e) => { if (e.key === ' ') { spaceDown = false; canvas.setCursor(canvas.defaultCursor); } });

  /* ---------------- copy / paste / drop / images ---------------- */
  const MARK = '[whiteboard-objects]';
  document.addEventListener('copy', (e) => {
    if (editing()) return; const ids = selectedIds(); if (!ids.length) return;
    clipboard = ids.map((id) => clone(objs[id])); e.clipboardData.setData('text/plain', MARK); e.preventDefault();
  });
  document.addEventListener('cut', (e) => {
    if (editing()) return; const ids = selectedIds(); if (!ids.length) return;
    clipboard = ids.map((id) => clone(objs[id])); e.clipboardData.setData('text/plain', MARK); e.preventDefault(); actions.delete();
  });
  document.addEventListener('paste', (e) => {
    if (editing()) return;
    const dt = e.clipboardData; if (!dt) return;
    const files = [...dt.items].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile());
    e.preventDefault();
    const at = lastPointer || viewCenter();
    if (files.length) { files.forEach((f, i) => addImageFile(f, { x: at.x + i * 30, y: at.y + i * 30 })); return; }
    const text = (dt.getData('text/plain') || '').trim();
    if (text === MARK && clipboard.length) { duplicate(clipboard); clipboard = clipboard.map((o) => { const c = clone(o); if (WB.isLine(c)) { c.x1 += 20; c.y1 += 20; c.x2 += 20; c.y2 += 20; } else { c.x += 20; c.y += 20; } return c; }); return; }
    if (/^https?:\/\/\S+$/i.test(text) && isVideoUrl(text)) { addVideo(text, at); return; }
    if (/^(https?:\/\/\S+|data:image\/\S+)$/i.test(text)) { addImageUrl(text, at); return; }
    if (text) { const s = style(); commitCreate([base('text', { text, x: r2(at.x), y: r2(at.y), w: Math.min(600, Math.max(80, text.split('\n').reduce((m, l) => Math.max(m, l.length), 1) * s.fontSize * 0.6)), h: s.fontSize * 1.16, fontSize: s.fontSize, fill: s.stroke, fontFamily: WB.DEFAULT_FONT })], { select: true }); }
  });
  document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('drop-hover'); });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('drop-hover'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault(); document.body.classList.remove('drop-hover');
    const at = canvas.getPointer(e);
    const vfiles = [...(e.dataTransfer.files || [])].filter((f) => f.type.startsWith('video/'));
    if (vfiles.length) { vfiles.forEach((f, i) => addVideoFile(f, { x: at.x + i * 30, y: at.y + i * 30 })); return; }
    const files = [...(e.dataTransfer.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { files.forEach((f, i) => addImageFile(f, { x: at.x + i * 30, y: at.y + i * 30 })); return; }
    const html = e.dataTransfer.getData('text/html'); const m = html && /<img[^>]+src="([^"]+)"/i.exec(html);
    const url = (m && m[1]) || (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '').split('\n')[0].trim();
    if (/^https?:\/\//i.test(url) && isVideoUrl(url)) addVideo(url, at);
    else if (/^https?:\/\//i.test(url) || /^data:image\//.test(url)) addImageUrl(url, at);
    else if ((e.dataTransfer.files || []).length) toast('⚠ That file type can’t be dropped here – drop an image or a video file', 4000);
  });
  $('#fileInput').addEventListener('change', (e) => { const c = viewCenter(); [...e.target.files].forEach((f, i) => addImageFile(f, { x: c.x + i * 30, y: c.y + i * 30 })); e.target.value = ''; });
  function viewCenter() { const v = viewRect(); return { x: v.x + v.w / 2, y: v.y + v.h / 2 }; }
  function readFile(file) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); }); }
  function loadImg(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; }); }
  async function addImageFile(file, at) {
    try {
      let url = await readFile(file); let img = await loadImg(url);
      const big = Math.max(img.naturalWidth, img.naturalHeight);
      if (file.size > 3e6 || big > 2600) {
        const k = Math.min(1, 2400 / big), cv = document.createElement('canvas');
        cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        url = cv.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.9); img = await loadImg(url);
      }
      const maxW = 520 / zoom(), k = Math.min(1, maxW / Math.max(img.naturalWidth, img.naturalHeight));
      const w = r2(img.naturalWidth * k), h = r2(img.naturalHeight * k);
      commitCreate([base('image', { src: url, x: r2(at.x - w / 2), y: r2(at.y - h / 2), w, h, opacity: 1 })], { select: true });
    } catch (err) { toast('⚠ Could not read that image' + (file && file.name ? ` (${file.name})` : '') + (err && err.message ? ': ' + err.message : ' – the format may not be supported'), 5000); }
  }
  function addImageUrl(url, at) {
    const id = rid();
    pendingRecord[id] = true;
    // server fetches + stores the image (same-origin => exportable); we render when it echoes back
    sendCreate([{ id, type: 'image', src: url, x: r2(at.x - 150), y: r2(at.y - 100), z: nextZ() }]);
    toast('Fetching image…', 1200);
    // recentre once natural size is known
    const iv = setInterval(() => { if (objs[id]) { clearInterval(iv); const o = objs[id]; if (Math.abs(o.x - (at.x - o.w / 2)) > 1) { o.x = r2(at.x - o.w / 2); o.y = r2(at.y - o.h / 2); pendingOwn[id] = (pendingOwn[id] || 0) + 1; display(id); send({ t: 'op', op: { kind: 'update', patches: [{ id, x: o.x, y: o.y }] } }); } } }, 100);
    setTimeout(() => clearInterval(iv), 25000);
  }

  /* ---------------- cursors / presence ---------------- */
  const cursors = {};
  let lastPointer = null, curT = 0;
  function sendCursor(p) { lastPointer = p; const n = performance.now(); if (n - curT < 50) return; curT = n; send({ t: 'cursor', x: r2(p.x), y: r2(p.y) }); }
  const ARROW_SVG = (c) => `<svg width="18" height="18" viewBox="0 0 18 18"><path d="M1 1 L1 15 L5 11 L8 17 L10.5 16 L7.5 10 L13 10 Z" fill="${c}" stroke="#fff" stroke-width="1.2"/></svg>`;
  function showCursor(origin, name, kind, x, y, glide) {
    let c = cursors[origin];
    if (!c) {
      const el = document.createElement('div'); el.className = 'cursor ' + kind;
      el.innerHTML = ARROW_SVG(kind === 'agent' ? '#7b2ff7' : '#0b8f6a') + `<span class="lbl"></span>`;
      $('#cursors').appendChild(el);
      c = cursors[origin] = { el, x, y, kind };
    }
    c.el.querySelector('.lbl').textContent = kind === 'agent' ? '🤖 ' + name : name;
    if (glide && c.el.style.opacity !== '0') { c.from = { x: c.x, y: c.y }; c.to = { x, y }; c.t0 = performance.now(); c.dur = glide; animCursors(); }
    else { c.x = x; c.y = y; c.to = null; }
    c.el.style.opacity = '1'; c.seen = Date.now();
    if (kind === 'agent') { agentSeen[name] = Date.now(); renderPresence(); }
    positionCursors();
  }
  let curAnim = false;
  function animCursors() {
    if (curAnim) return; curAnim = true;
    const f = (now) => {
      let more = false;
      for (const c of Object.values(cursors)) if (c.to) { const t = Math.min(1, (now - c.t0) / c.dur), k = EASE.easeOut(t); c.x = c.from.x + (c.to.x - c.from.x) * k; c.y = c.from.y + (c.to.y - c.from.y) * k; if (t >= 1) c.to = null; else more = true; }
      positionCursors();
      if (more) requestAnimationFrame(f); else curAnim = false;
    };
    requestAnimationFrame(f);
  }
  function positionCursors() { const v = canvas.viewportTransform; for (const c of Object.values(cursors)) c.el.style.transform = `translate(${c.x * v[0] + v[4]}px, ${c.y * v[3] + v[5]}px)`; }
  setInterval(() => { const n = Date.now(); for (const c of Object.values(cursors)) if (n - c.seen > (c.kind === 'agent' ? 6000 : 15000)) c.el.style.opacity = '0'; renderPresence(); }, 1000);
  // agent cursor follows an animating object
  let follow = null;
  function agentFollow(id, dur) { follow = { id, until: performance.now() + dur + 50 }; const c = Object.values(cursors).find((x) => x.kind === 'agent'); if (c) c.to = null; tick(); }
  function updateFollow() {
    if (!follow) return;
    const c = Object.values(cursors).find((x) => x.kind === 'agent');
    const o = dispOf(follow.id);
    if (c && o && !c.to) { const ce = WB.center(o); c.x = ce.x; c.y = ce.y; c.seen = Date.now(); c.el.style.opacity = '1'; positionCursors(); }
    if (performance.now() > follow.until) follow = null;
  }
  const agentSeen = {};
  let lastViewers = [];
  function renderPresence(list) {
    if (list) lastViewers = list;
    const el = $('#presence'); const parts = [];
    lastViewers.forEach((v) => parts.push(`<span class="${v.id === me.id ? 'me' : ''}" title="${v.id === me.id ? 'You – click to rename' : 'viewer'}" data-id="${v.id}">${esc(v.name)}</span>`));
    Object.entries(agentSeen).forEach(([n, t]) => { if (Date.now() - t < 60000) parts.push(`<span class="agent" title="agent active">🤖 ${esc(n)}</span>`); });
    const html = parts.join('');
    if (el.innerHTML !== html) el.innerHTML = html;
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  $('#presence').addEventListener('click', (e) => {
    const s = e.target.closest('span.me'); if (!s) return;
    const n = prompt('Your display name', me.name); if (!n) return;
    me.name = n.slice(0, 40); localStorage.setItem('wb-name', me.name); send({ t: 'hello', name: me.name });
  });

  /* ---------------- shared video players (DOM overlay over the canvas) ---------------- */
  const VBAR = WB.VIDEO_BAR;
  const vids = {};            // id -> controller
  let clockOffset = 0;        // serverTime - localTime (ms)
  const serverNow = () => Date.now() + clockOffset;
  const vlayer = document.createElement('div'); vlayer.id = 'videos';
  stage.insertBefore(vlayer, $('#cursors'));
  function loadScript(src, ready) {
    return new Promise((res, rej) => {
      if (ready()) return res();
      const s = document.createElement('script'); s.src = src; s.async = true;
      s.onload = () => { const t0 = Date.now(); const iv = setInterval(() => { if (ready()) { clearInterval(iv); res(); } else if (Date.now() - t0 > 15000) { clearInterval(iv); rej(new Error('timeout')); } }, 50); };
      s.onerror = () => rej(new Error('could not load ' + src)); document.head.appendChild(s);
    });
  }
  let ytApi = null;
  function loadYT() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (!ytApi) ytApi = new Promise((res, rej) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) try { prev(); } catch (e) { } res(); };
      const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.async = true;
      s.onerror = () => { ytApi = null; rej(new Error('could not load YouTube API')); }; document.head.appendChild(s);
      setTimeout(() => { if (!(window.YT && window.YT.Player)) { ytApi = null; rej(new Error('YouTube API timeout')); } }, 20000);
    });
    return ytApi;
  }
  // a promise that resolves when cond() is true, rejects after ms
  const waitFor = (cond, ms) => new Promise((res, rej) => { const t0 = performance.now(); const f = () => { if (cond()) res(); else if (performance.now() - t0 > ms) rej(new Error('timeout')); else setTimeout(f, 80); }; f(); });

  // ---- adapters: uniform {ready, time, playing, buffering, ended, getRate, play()->Promise, pause, seek, rate, mute, muted, destroy}
  function html5Adapter(box, o, cb) {
    const v = document.createElement('video');
    v.controls = true; v.playsInline = true; v.preload = 'auto'; v.src = o.src;
    box.appendChild(v);
    v.addEventListener('play', () => cb('play'));
    v.addEventListener('pause', () => { if (!v.ended) cb('pause'); });
    v.addEventListener('ratechange', () => cb('rate'));
    v.addEventListener('seeked', () => cb('seeked'));
    v.addEventListener('error', () => cb('error', 'Could not load this video file (unsupported format, or the site blocks hotlinking).'));
    return {
      ready: new Promise((res) => { if (v.readyState >= 1) res(); else { v.addEventListener('loadedmetadata', res, { once: true }); v.addEventListener('error', res, { once: true }); setTimeout(res, 8000); } }),
      time: () => v.currentTime || 0, playing: () => !v.paused && !v.ended, buffering: () => !v.paused && v.readyState < 3, ended: () => v.ended,
      getRate: () => v.playbackRate || 1,
      play: () => Promise.resolve(v.play()),
      pause: () => v.pause(), seek: (t) => { try { v.currentTime = isFinite(v.duration) ? Math.min(t, Math.max(0, v.duration - 0.05)) : t; } catch (e) { } },
      rate: (r) => { v.playbackRate = r; }, mute: (m) => { v.muted = m; }, muted: () => v.muted,
      destroy: () => { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { } v.remove(); },
    };
  }
  function youtubeAdapter(box, o, cb) {
    const host = document.createElement('div'); box.appendChild(host);
    let p = null, st = -1, dead = false;
    const YTERR = { 2: 'Invalid YouTube video id.', 5: 'This video can’t be played in an HTML5 player.', 100: 'Video not found (removed or private).', 101: 'The owner doesn’t allow this video to be embedded.', 150: 'The owner doesn’t allow this video to be embedded.', 153: 'YouTube refused the embed (missing referrer).' };
    const ready = loadYT().then(() => new Promise((res) => {
      if (dead) return res();
      p = new YT.Player(host, {
        width: '100%', height: '100%', videoId: o.videoId, host: 'https://www.youtube.com',
        playerVars: { playsinline: 1, rel: 0, modestbranding: 1, enablejsapi: 1, origin: location.origin, start: Math.floor(o.start || 0) },
        events: {
          onReady: () => res(),
          onStateChange: (e) => { st = e.data; if (st === 1) cb('play'); else if (st === 2) cb('pause'); },
          onPlaybackRateChange: () => cb('rate'),
          onError: (e) => { cb('error', YTERR[e.data] || 'YouTube error ' + e.data); res(); },
        },
      });
      setTimeout(res, 15000);
    })).catch(() => cb('error', 'Could not load the YouTube player API (network / blocked?).'));
    const ok = () => p && typeof p.getPlayerState === 'function';
    return {
      ready,
      time: () => (ok() ? p.getCurrentTime() || 0 : 0), playing: () => ok() && p.getPlayerState() === 1,
      buffering: () => ok() && p.getPlayerState() === 3, ended: () => ok() && p.getPlayerState() === 0,
      getRate: () => (ok() ? p.getPlaybackRate() || 1 : 1),
      play: () => { if (!ok()) return Promise.reject(new Error('not ready')); p.playVideo(); return waitFor(() => p.getPlayerState() === 1, 2500); },
      pause: () => ok() && p.pauseVideo(), seek: (t) => ok() && p.seekTo(t, true),
      rate: (r) => ok() && p.setPlaybackRate(r), mute: (m) => ok() && (m ? p.mute() : p.unMute()), muted: () => ok() && p.isMuted(),
      destroy: () => { dead = true; try { p && p.destroy(); } catch (e) { } box.innerHTML = ''; },
    };
  }
  function vimeoAdapter(box, o, cb) {
    const ifr = document.createElement('iframe');
    ifr.src = `https://player.vimeo.com/video/${o.videoId}?${o.hash ? 'h=' + o.hash + '&' : ''}playsinline=1&dnt=1`;
    ifr.allow = 'autoplay; fullscreen; picture-in-picture'; ifr.setAttribute('allowfullscreen', '');
    box.appendChild(ifr);
    let p = null, cur = o.start || 0, playing = false, rate = 1, muted = false, ended = false, buffering = false;
    const ready = loadScript('https://player.vimeo.com/api/player.js', () => window.Vimeo && window.Vimeo.Player).then(() => {
      p = new Vimeo.Player(ifr);
      p.on('timeupdate', (d) => { cur = d.seconds; });
      p.on('play', () => { playing = true; ended = false; cb('play'); });
      p.on('pause', () => { playing = false; if (!ended) cb('pause'); });
      p.on('ended', () => { ended = true; playing = false; });
      p.on('seeked', (d) => { cur = d.seconds; cb('seeked'); });
      p.on('bufferstart', () => (buffering = true)); p.on('bufferend', () => (buffering = false));
      p.on('playbackratechange', (d) => { rate = d.playbackRate; cb('rate'); });
      p.on('error', (e) => cb('error', 'Vimeo: ' + (e && e.message || 'error')));
      return p.ready();
    }).catch(() => cb('error', 'Could not load the Vimeo player (private video or blocked?).'));
    return {
      ready,
      time: () => cur, playing: () => playing, buffering: () => buffering, ended: () => ended, getRate: () => rate,
      play: () => (p ? p.play().then(() => waitFor(() => playing, 2500)) : Promise.reject(new Error('not ready'))),
      pause: () => p && p.pause().catch(() => { }), seek: (t) => { cur = t; p && p.setCurrentTime(t).catch(() => { }); },
      rate: (r) => p && p.setPlaybackRate(r).then(() => (rate = r)).catch(() => { }),
      mute: (m) => { muted = m; p && p.setMuted(m).catch(() => p.setVolume(m ? 0 : 1)); }, muted: () => muted,
      destroy: () => { try { p && p.destroy(); } catch (e) { } ifr.remove(); },
    };
  }

  function sendVideo(id, action, time, extra) {
    const o = objs[id]; if (!o) return;
    // optimistic local state so our own echo/poll doesn't fight the change
    const pb = Object.assign({}, o.playback || { rate: 1 });
    if (action === 'play') pb.playing = true; else if (action === 'pause') pb.playing = false;
    if (action === 'rate') pb.rate = extra.rate;
    if (extra && extra.playing != null) pb.playing = extra.playing;
    pb.t = time; pb.updatedAt = serverNow();
    objs[id] = Object.assign({}, o, { playback: pb });
    if (vids[id]) vids[id].applied = pb.updatedAt;
    send(Object.assign({ t: 'video', id, action, time: Math.round(time * 1000) / 1000 }, extra || {}));
  }
  class VideoCtl {
    constructor(id) {
      const o = objs[id];
      this.id = id; this.key = videoKey(o); this.ready = false; this.applied = null; this.suppress = 0; this.blocked = false; this.last = null;
      const el = this.el = document.createElement('div'); el.className = 'wbv'; el.dataset.id = id;
      const box = this.box = document.createElement('div'); box.className = 'wbv-player'; el.appendChild(box);
      const join = this.join = document.createElement('div'); join.className = 'wbv-join'; join.hidden = true; el.appendChild(join);
      const err = this.err = document.createElement('div'); err.className = 'wbv-err'; err.hidden = true; el.appendChild(err);
      join.addEventListener('click', (e) => { e.stopPropagation(); this.joinClick(); });
      // YouTube/Vimeo iframes swallow right-clicks (their own menu), so a transparent shield over the picture (not the bottom
      // control strip) catches them for the board's context menu. A left press on it does what a click on the picture does
      // (toggle play/pause) and lets the real player take the pointer for a moment (double-click, overlays), then re-arms.
      if (o.provider === 'youtube' || o.provider === 'vimeo') {
        const sh = this.shield = document.createElement('div'); sh.className = 'wbv-shield'; el.insertBefore(sh, join);
        sh.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault(); sh.classList.add('off'); clearTimeout(this.shT);
          this.shT = setTimeout(() => sh.classList.remove('off'), 1500);
          this.userToggle();
        });
      }
      vlayer.appendChild(el);
      const cb = (ev, msg) => this.local(ev, msg);
      this.a = o.provider === 'youtube' ? youtubeAdapter(box, o, cb) : o.provider === 'vimeo' ? vimeoAdapter(box, o, cb) : html5Adapter(box, o, cb);
      this.a.ready.then(() => { if (this.dead) return; this.ready = true; this.applyRemote(); });
    }
    pb() { return (objs[this.id] && objs[this.id].playback) || { playing: false, t: 0, rate: 1, updatedAt: 0 }; }
    expected() { return WB.videoTime(this.pb(), serverNow()); }
    showJoin(text, mini) { this.join.textContent = text; this.join.classList.toggle('mini', !!mini); this.join.hidden = false; }
    hideJoin() { this.join.hidden = true; }
    applyRemote() {
      if (!this.ready || this.dead) return;
      const p = this.pb(), a = this.a;
      this.applied = p.updatedAt; this.suppress = performance.now() + 1500; this.last = null;
      if (Math.abs((p.rate || 1) - a.getRate()) > 0.001) a.rate(p.rate || 1);
      const exp = this.expected();
      if (Math.abs(a.time() - exp) > 0.75) a.seek(exp);
      if (p.playing) { if (!a.playing()) this.tryPlay(); }
      else { this.blocked = false; if (!this.join.classList.contains('mini')) this.hideJoin(); if (a.playing()) a.pause(); }
    }
    tryPlay() {
      const a = this.a; this.suppress = performance.now() + 3000;
      a.play().then(() => { this.blocked = false; if (a.muted()) this.showJoin('🔇 Playing muted – click to unmute', true); else this.hideJoin(); })
        .catch(() => {
          if (!this.pb().playing || this.dead) return;
          // autoplay with sound blocked by the browser: fall back to muted autoplay, else ask for a click
          a.mute(true); this.suppress = performance.now() + 3000;
          a.play().then(() => { this.blocked = false; this.showJoin('🔇 Playing muted – click to unmute', true); })
            .catch(() => { this.blocked = true; this.showJoin('▶ Click to join playback'); });
        });
    }
    userToggle() {   // same as clicking the picture inside the player; local() broadcasts it like a native click
      if (!this.ready || this.dead) return;
      const a = this.a;
      if (a.playing()) a.pause(); else Promise.resolve(a.play()).catch(() => { });
    }
    joinClick() {
      const a = this.a; this.blocked = false; this.hideJoin();
      a.mute(false);
      if (this.pb().playing) { this.suppress = performance.now() + 2000; a.seek(this.expected()); Promise.resolve(a.play()).catch(() => this.showJoin('▶ Click to join playback')); }
    }
    local(ev, msg) {
      if (ev === 'error') { this.err.textContent = '⚠ ' + msg; this.err.hidden = false; return; }
      if (!this.ready || this.dead) return;
      const p = this.pb(), a = this.a;
      if (ev === 'play' && !this.join.hidden && !this.join.classList.contains('mini')) this.hideJoin();
      if (performance.now() < this.suppress || this.blocked || document.hidden) return;   // our own programmatic change / background tab
      // muted-autoplay fallback: the browser may pause it by itself (e.g. offscreen) – never broadcast that; unmute first to take control
      if (ev === 'pause' && !this.join.hidden && this.join.classList.contains('mini')) return;
      if (ev === 'play' && !p.playing) sendVideo(this.id, 'play', a.time());
      else if (ev === 'pause' && p.playing && !a.ended()) sendVideo(this.id, 'pause', a.time());
      else if (ev === 'rate' && Math.abs(a.getRate() - (p.rate || 1)) > 0.001) sendVideo(this.id, 'rate', a.time(), { rate: a.getRate() });
      else if (ev === 'seeked' && Math.abs(a.time() - this.expected()) > 1) sendVideo(this.id, 'seek', a.time(), { playing: a.playing() || p.playing });
      this.last = null;
    }
    poll() {
      if (!this.ready || this.dead) return;
      const p = this.pb();
      if (p.updatedAt !== this.applied) return this.applyRemote();
      if (document.hidden) { this.last = null; return; }
      const a = this.a, now = performance.now(), cur = a.time(), playing = a.playing();
      if (this.last && now > this.suppress && !this.blocked) {
        const dt = (now - this.last.at) / 1000, pred = this.last.t + (this.last.playing ? dt * a.getRate() : 0);
        if (Math.abs(cur - pred) > 1.5 && !a.buffering() && !a.ended()) sendVideo(this.id, 'seek', cur, { playing: playing || p.playing });  // user scrubbed (YouTube has no seek event)
        else if (p.playing && playing && Math.abs(cur - this.expected()) > 2) { this.suppress = now + 1500; a.seek(this.expected()); }   // drift
        else if (!p.playing && playing) { this.suppress = now + 1500; a.pause(); }
        else if (p.playing && !playing && !a.buffering() && !a.ended() && this.join.hidden) this.tryPlay();
      }
      this.last = { t: cur, at: now, playing };
    }
    destroy() { this.dead = true; clearTimeout(this.shT); try { this.a.destroy(); } catch (e) { } this.el.remove(); }
  }
  const videoKey = (o) => [o.provider, o.videoId, o.hash, o.src].join('|');
  function syncVideos() {
    for (const id of Object.keys(vids)) { const o = objs[id]; if (!o || o.type !== 'video' || !fab[id] || videoKey(o) !== vids[id].key) { vids[id].destroy(); delete vids[id]; } }
    for (const o of Object.values(objs)) if (o.type === 'video' && fab[o.id] && !vids[o.id]) vids[o.id] = new VideoCtl(o.id);
    positionVideos();
  }
  function positionVideos() {
    const v = canvas.viewportTransform, z = v[0];
    const sel = new Set(selectedIds());
    const passThrough = (tool !== 'select' && tool !== 'hybrid') || panning || spaceDown || canvas._currentTransform || canvas._groupSelector || drag || pinch;
    for (const [id, c] of Object.entries(vids)) {
      const f = fab[id], o = objs[id]; if (!f || !o) continue;
      const g = f.group || inTransform(f) ? WB.fromFabric(f, o) : dispOf(id);
      const bar = Math.min(VBAR, g.h), w = Math.max(20, g.w), h = Math.max(1, g.h - bar);
      const css = `matrix(${z},0,0,${z},${r2(g.x * z + v[4])},${r2((g.y + bar) * z + v[5])})`;
      if (c._css !== css) { c.el.style.transform = css; c._css = css; }
      const dim = w + 'x' + h; if (c._dim !== dim) { c.el.style.width = w + 'px'; c.el.style.height = h + 'px'; c._dim = dim; }
      const vis = f.visible !== false ? '' : 'none'; if (c.el.style.display !== vis) c.el.style.display = vis;
      const op = String(o.opacity == null ? 1 : o.opacity); if (c.el.style.opacity !== op) c.el.style.opacity = op;
      const pe = passThrough || sel.has(id) ? 'none' : 'auto'; if (c.el.style.pointerEvents !== pe) c.el.style.pointerEvents = pe;
      c.el.classList.toggle('selected', sel.has(id));
    }
  }
  let lastVidSync = 0;   // full (O(objects)) overlay sync at most 4x/s; positioning stays per frame
  canvas.on('after:render', () => { const t = performance.now(); if (t - lastVidSync > 250) { lastVidSync = t; syncVideos(); } else positionVideos(); });
  setInterval(() => { syncVideos(); Object.values(vids).forEach((c) => c.poll()); }, 500);
  function onVideoMsg(m) {
    if (m.now) clockOffset = m.now - Date.now();
    const o = objs[m.id]; if (!o) return;
    objs[m.id] = Object.assign({}, o, { playback: m.playback });
    if (vids[m.id]) vids[m.id].applyRemote();
    if (m.origin !== me.id && m.actor && m.playback) {
      const s = Math.round(m.playback.t), ts = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      const verb = { play: '▶ played', pause: '⏸ paused', seek: '⏩ jumped to ' + ts, rate: 'set speed ' + m.playback.rate + '×', stop: '⏹ stopped' }[m.playback.action] || 'changed';
      toast(`${m.actor.kind === 'agent' ? '🤖 ' : ''}${m.actor.name} ${verb} the video`, 1800);
    }
  }
  // clock sync: estimate server offset from a ping round-trip
  let pingT = 0;
  function clockPing() { pingT = Date.now(); send({ t: 'ping', ref: pingT }); }
  function onPong(m) { if (m.ref !== pingT || !m.now) return; const rtt = Date.now() - pingT; clockOffset = m.now + rtt / 2 - Date.now(); }
  setInterval(clockPing, 60000);

  // add a video (URL or uploaded /uploads/ path) centred at `at`
  function addVideo(src, at, size) {
    const v = WB.parseVideo(src);
    if (!v) { toast('⚠ Not a supported video link. Use YouTube, Vimeo or a direct .mp4/.webm URL (Netflix etc. block embedding).', 5000); return; }
    const w = (size && size.w) || Math.round(Math.max(320, Math.min(960, 640 / zoom()))), h = (size && size.h) || Math.round(w * 9 / 16) + VBAR;
    const o = base('video', { src, provider: v.provider, x: r2(at.x - w / 2), y: r2(at.y - h / 2), w, h, opacity: 1,
      playback: { playing: false, t: v.start || 0, rate: 1, updatedAt: serverNow() } });
    if (v.videoId) o.videoId = v.videoId; if (v.hash) o.hash = v.hash; if (v.start) o.start = v.start;
    commitCreate([o], { select: true });
  }
  async function addVideoFile(file, at) {
    if (file.size > 1024 * 1024 * 1024) return toast('⚠ Video too large (max 1 GB)');
    toast('Uploading video… ' + Math.round(file.size / 1e6) + ' MB', 60000);
    try {
      const r = await fetch('/api/upload', { method: 'POST', headers: { 'Content-Type': file.type || 'video/mp4' }, body: file });
      const j = await r.json(); if (!r.ok || !j.src) throw new Error(j.error || r.status);
      toast('Video uploaded', 1200); addVideo(j.src, at);
    } catch (e) { toast('⚠ Upload failed: ' + e.message, 4000); }
  }
  const isVideoUrl = (u) => !!WB.parseVideo(u);
  $('#videoFileInput').addEventListener('change', (e) => { const c = viewCenter(); [...e.target.files].forEach((f, i) => addVideoFile(f, { x: c.x + i * 30, y: c.y + i * 30 })); e.target.value = ''; });
  Object.assign(actions, {
    animate: () => (window.WBAnimMode && WBAnimMode.openBest ? WBAnimMode.openBest() : toast('Animation mode is not available', 1600)),   // 🎬 Animate button
    videoUrl: () => {
      const u = prompt('Add a shared video – everyone watches in sync.\nPaste a YouTube / Vimeo link or a direct .mp4/.webm URL.\n(Leave empty and press OK to upload a video file instead.)');
      if (u == null) return;
      if (!u.trim()) return $('#videoFileInput').click();
      addVideo(u.trim(), viewCenter());
    },
  });
  window.WBVideo = { vids, addVideo, serverNow: () => serverNow(), offset: () => clockOffset };

  /* ---------------- Alt+double-click = select connected drawing ---------------- */
  canvas.on('mouse:dblclick', (opt) => {
    const e = opt.e; if (!e || !e.altKey) return;
    const t = opt.target; const id = t && t.wbId;
    if (!id || !objs[id]) return;
    e.preventDefault(); e.stopPropagation();
    selectConnected(id, { add: !!e.shiftKey });
  });

  /* ---------------- boot ---------------- */
  canvas.on('after:render', () => {}); // placeholder
  resize(); setTool(DEFAULT_TOOL); connect();
  window.WBApp = { objs, fab, canvas, setTool, fit, hist, isPaletteOpen: () => palOpen };
  // hooks for add-on tool modules (arttools-ui.js); read-only accessors + existing commit helpers
  Object.assign(window.WBApp, { commitCreate, style, base, rid, nextZ, zoom, topTransform, clearTop, toast, viewCenter, getTool: () => tool, getPenColor: () => penColor, myKey, isMarkFlag, isPanning: () => !!(panning || spaceDown || pinch), getLastPointer: () => lastPointer, selectFabs, selectConnected, connectedIds, finishLasso, objectInLasso,
    send, onMessage: (h) => msgHooks.push(h), dispOf, selectedIds, inTransform, serverNow: () => serverNow(), getMe: () => me.name, doOp,
    commitDelete, hitTest, commitUpdate, record,
    onView: (h) => viewHooks.push(h), onRestack: (h) => restackHooks.push(h), onCreate: (h) => createHooks.push(h),
    redisplay: (ids) => { (ids || Object.keys(fab)).forEach((id) => fab[id] && display(id)); restack(); canvas.requestRenderAll(); },
    setView: (v) => { canvas.setViewportTransform(v); onViewport(); }, resize });
})();
