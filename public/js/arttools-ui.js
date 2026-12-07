/* Art tools UI: pencil, stipple, watercolor, crosshatch, spray, ascii.
   Add-on to app.js: listens to the same Fabric canvas, previews on the top context, and commits ordinary
   board objects (raster strokes -> one `image` PNG per stroke, ascii -> monospace `text`) through
   WBApp.commitCreate, so they sync, persist, undo and snapshot like everything else. */
(function () {
  'use strict';
  const app = window.WBApp, A = window.WBArt;
  if (!app || !A || !app.commitCreate) { console.warn('art tools: app hooks missing'); return; }
  const canvas = app.canvas;
  const $ = (s) => document.querySelector(s);
  const SPEC = {
    pencil: { title: '✏️ Pencil', sliders: [['grain', 'Grain', 0, 100]], note: 'Stroke color · W = lead size · draw slower for heavier lines' },
    stipple: { title: '⁘ Stipple', sliders: [['density', 'Density', 5, 100], ['spread', 'Spread', 4, 120]], note: 'Stroke color · W = dot size' },
    watercolor: { title: '🎨 Watercolor', sliders: [['size', 'Brush', 8, 160], ['wetness', 'Bleed', 0, 100]], note: 'Stroke color · α = opacity' },
    hatch: { title: '▦ Crosshatch', sliders: [['spacing', 'Spacing', 3, 40], ['size', 'Brush', 4, 120]], note: 'Drag a band, or loop back to the start to fill the enclosed area · W = line weight' },
    spray: { title: '💨 Spray', sliders: [['density', 'Density', 5, 100], ['spread', 'Spread', 5, 150]], note: 'Stroke color · W = particle size' },
    ascii: { title: '# ASCII', text: ['char', 'Chars'], sliders: [['spacing', 'Spacing %', 40, 300]], note: 'Font = size · click stamps · drag paints (cycles the chars) · Shift+click types text', button: 'Type text…' },
  };
  let store = {};
  try { store = JSON.parse(localStorage.getItem('wb-art-opts') || '{}') || {}; } catch (e) { store = {}; }
  const opts = {};
  for (const t of A.TOOLS) opts[t] = Object.assign({}, A.DEFAULTS[t], store[t] || {});
  const save = () => { try { localStorage.setItem('wb-art-opts', JSON.stringify(opts)); } catch (e) { } };
  const isArt = (t) => !!SPEC[t];
  const makeCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  /* ---------- options panel ---------- */
  const panel = $('#artOpts');
  let shownFor = null;
  function buildPanel(t) {
    const sp = SPEC[t], o = opts[t];
    panel.innerHTML = '';
    const ttl = document.createElement('div'); ttl.className = 'ttl'; ttl.textContent = sp.title; panel.appendChild(ttl);
    if (sp.text) {
      const lb = document.createElement('label'); lb.textContent = sp.text[1];
      const inp = document.createElement('input'); inp.type = 'text'; inp.maxLength = 16; inp.value = o[sp.text[0]]; inp.id = 'art-' + sp.text[0];
      inp.addEventListener('input', () => { o[sp.text[0]] = inp.value || '*'; save(); });
      inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') inp.blur(); });
      lb.appendChild(inp); panel.appendChild(lb);
    }
    for (const [k, name, mn, mx] of sp.sliders) {
      const lb = document.createElement('label'); lb.title = name;
      const span = document.createElement('span'); span.textContent = name;
      const inp = document.createElement('input'); inp.type = 'range'; inp.min = mn; inp.max = mx; inp.value = o[k]; inp.id = 'art-' + t + '-' + k;
      const val = document.createElement('span'); val.className = 'val'; val.textContent = o[k];
      inp.addEventListener('input', () => { o[k] = +inp.value; val.textContent = inp.value; save(); });
      lb.append(span, inp, val); panel.appendChild(lb);
    }
    if (sp.button) {
      const b = document.createElement('button'); b.textContent = sp.button; b.id = 'art-type';
      b.addEventListener('click', () => promptAscii(app.getLastPointer() || app.viewCenter())); panel.appendChild(b);
    }
    if (sp.note) { const n = document.createElement('div'); n.className = 'note'; n.textContent = sp.note; panel.appendChild(n); }
  }
  function syncPanel() {
    const t = app.getTool();
    if (!isArt(t)) { panel.hidden = true; shownFor = null; return; }
    if (shownFor !== t) { buildPanel(t); shownFor = t; }
    panel.hidden = false;
    const btn = document.querySelector(`#toolbar [data-tool="${t}"]`), tb = $('#toolbar').getBoundingClientRect();
    panel.style.left = Math.round(tb.right + 6) + 'px';
    if (btn) {
      const r = btn.getBoundingClientRect(), ph = panel.offsetHeight || 120;
      panel.style.top = Math.round(Math.max(52, Math.min(window.innerHeight - ph - 8, r.top - 4))) + 'px';
    }
  }
  new MutationObserver(syncPanel).observe($('#toolbar'), { subtree: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', syncPanel);
  syncPanel();

  /* ---------- gestures ---------- */
  let drag = null, raf = 0, clearT = 0, pScale = 1;
  function strokeOpts(t, d) {
    const s = d.style;
    return Object.assign({}, opts[t], { color: s.stroke, width: s.strokeWidth, opacity: s.opacity, seed: d.seed, fontSize: s.fontSize });
  }
  function schedule() { if (!raf) raf = requestAnimationFrame(preview); }
  function preview() {
    raf = 0; if (!drag) return;
    const ctx = canvas.contextTop; app.clearTop(); ctx.save(); app.topTransform(ctx);
    const o = strokeOpts(drag.tool, drag);
    if (drag.tool === 'ascii') {
      const list = A.asciiObjects(drag.pts, o);
      ctx.globalAlpha = o.opacity; ctx.fillStyle = o.color; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.font = `${o.fontSize}px ${A.MONO}`;
      for (const t of list) ctx.fillText(t.text, t.x + t.w / 2, t.y + t.fontSize * 0.05);
    } else {
      const t0 = performance.now();
      const res = A.render(drag.tool, drag.pts, Object.assign(o, { scale: pScale }), makeCanvas);
      const dt = performance.now() - t0;
      if (dt > 35 && pScale > 0.3) pScale *= 0.75; // keep the preview responsive on big strokes
      if (res) { ctx.globalAlpha = o.opacity; ctx.drawImage(res.canvas, res.x, res.y, res.w, res.h); }
    }
    ctx.restore();
  }
  function cancel() { if (!drag) return; drag = null; app.clearTop(); canvas.requestRenderAll(); }

  canvas.on('mouse:down', (opt) => {
    const t = app.getTool();
    if (!isArt(t) || app.isPanning()) return;
    const e = opt.e; if (e && e.button != null && e.button !== 0 && e.type && e.type.startsWith('mouse')) return;
    const p = canvas.getPointer(e);
    clearTimeout(clearT);
    drag = { tool: t, pts: [[p.x, p.y, performance.now()]], style: app.style(), seed: (Math.random() * 4294967295) >>> 0, shift: !!(e && e.shiftKey), screen: 0 };
    pScale = Math.max(0.35, Math.min(A.SCALE[t] || 1, app.zoom() * (window.devicePixelRatio || 1)));
    if (t === 'ascii' && drag.shift) return;  // shift+click -> prompt on release
    schedule();
  });
  canvas.on('mouse:move', (opt) => {
    if (!drag) return;
    const p = canvas.getPointer(opt.e), l = drag.pts[drag.pts.length - 1];
    const dd = Math.hypot(p.x - l[0], p.y - l[1]) * app.zoom();
    if (dd < 1.5) return;
    drag.screen += dd;
    drag.pts.push([p.x, p.y, performance.now()]);
    if (drag.pts.length > 6000) drag.pts.splice(1, 1);
    if (!(drag.tool === 'ascii' && drag.shift)) schedule();
  });
  canvas.on('mouse:up', () => {
    if (!drag) return;
    const d = drag; drag = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    const o = strokeOpts(d.tool, d), click = d.screen < 4;
    try {
      if (d.tool === 'ascii') {
        app.clearTop();
        if (d.shift) { promptAscii({ x: d.pts[0][0], y: d.pts[0][1] }); return; }
        const list = A.asciiObjects(click ? [d.pts[0]] : d.pts, o);
        let z = app.nextZ();
        if (list.length) app.commitCreate(list.map((x) => app.base('text', Object.assign(x, { z: z++ }))));
      } else {
        const res = A.render(d.tool, d.pts, o, makeCanvas);
        if (res) app.commitCreate([app.base('image', A.imageObject(d.tool, res, o))]);
        clearT = setTimeout(() => { if (!drag) { app.clearTop(); canvas.requestRenderAll(); } }, 350); // keep preview until the image is up
      }
    } catch (err) { console.error(err); app.clearTop(); app.toast('Art tool failed: ' + err.message); }
    canvas.requestRenderAll();
  });
  window.addEventListener('touchstart', (e) => { if (drag && e.touches.length >= 2) cancel(); }, { capture: true, passive: true });

  let lastTyped = '';
  function promptAscii(at) {
    const txt = prompt('ASCII text to place (monospace). Use \\n for a new line:', lastTyped || opts.ascii.char || '');
    if (txt == null || txt === '') return;
    lastTyped = txt;
    const s = app.style();
    const o = A.asciiTextObject(at, txt.replace(/\\n/g, '\n'), { color: s.stroke, fontSize: s.fontSize, opacity: s.opacity });
    app.commitCreate([app.base('text', o)]);
  }
  window.WBArtUI = { opts, syncPanel, cancel };
})();
