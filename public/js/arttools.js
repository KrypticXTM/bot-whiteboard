/* Art tools renderer (pencil, stipple, watercolor, crosshatch, spray, ascii).
   Pure Canvas2D, no Fabric. Used by the browser UI (arttools-ui.js) and the wb CLI (lib/art-cli.js, via node-canvas),
   so browser strokes and agent strokes produce the same kind of objects:
     raster tools -> one `image` object (PNG data URL) per stroke;  ascii -> monospace `text` objects. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WBArt = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const A = {};
  A.RASTER = ['pencil', 'stipple', 'watercolor', 'hatch', 'spray'];
  A.TOOLS = A.RASTER.concat(['ascii']);
  A.MONO = '"Courier New", Courier, monospace';
  A.DEFAULTS = {
    pencil: { grain: 60 },
    stipple: { density: 40, spread: 30 },
    watercolor: { size: 40, wetness: 50 },
    hatch: { spacing: 8, size: 24 },
    spray: { density: 50, spread: 30 },
    ascii: { char: '*', spacing: 100 },
  };
  // default render resolution (pixels per board unit) for committed strokes
  A.SCALE = { pencil: 2, stipple: 2, watercolor: 1, hatch: 2, spray: 2 };

  function rng(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function gauss(r) { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  A.parseColor = function (c) {
    c = String(c || '#222222').trim();
    let m = /^#([0-9a-f]{3})$/i.exec(c);
    if (m) return m[1].split('').map((h) => parseInt(h + h, 16));
    m = /^#([0-9a-f]{6})/i.exec(c);
    if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    m = /rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/i.exec(c);
    if (m) return [+m[1], +m[2], +m[3]].map((v) => clamp(Math.round(v), 0, 255));
    const named = { black: [0, 0, 0], white: [255, 255, 255], red: [220, 30, 30], green: [30, 150, 50], blue: [30, 80, 220], yellow: [250, 210, 0], orange: [245, 130, 20], purple: [120, 40, 170], pink: [240, 120, 170], brown: [120, 70, 30], gray: [128, 128, 128], grey: [128, 128, 128] };
    return named[c.toLowerCase()] || [34, 34, 34];
  };
  const rgba = (c, a) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${clamp(a, 0, 1).toFixed(3)})`;

  // [[x,y(,t)]] | [x,y,x,y] | [{x,y,t}] -> [{x,y,t}]
  A.normPoints = function (pts) {
    if (!Array.isArray(pts) || !pts.length) return [];
    let out = [];
    if (typeof pts[0] === 'number') { for (let i = 0; i + 1 < pts.length; i += 2) out.push({ x: +pts[i], y: +pts[i + 1] }); }
    else out = pts.map((p) => (Array.isArray(p) ? { x: +p[0], y: +p[1], t: p[2] == null ? undefined : +p[2] } : { x: +p.x, y: +p.y, t: p.t == null ? undefined : +p.t }));
    return out.filter((p) => isFinite(p.x) && isFinite(p.y));
  };
  // Catmull-Rom densify, then walk the arc length emitting points exactly `step` apart (attribute p interpolated)
  A.resample = function (P, step) {
    if (P.length < 2) return P.map((q) => Object.assign({ s: 0 }, q));
    const fine = Math.max(0.5, Math.min(step, 2));
    const dense = [Object.assign({}, P[0])];
    for (let i = 0; i < P.length - 1; i++) {
      const p0 = P[i - 1] || P[i], p1 = P[i], p2 = P[i + 1], p3 = P[i + 2] || P[i + 1];
      const L = Math.hypot(p2.x - p1.x, p2.y - p1.y), n = Math.max(1, Math.ceil(L / fine));
      for (let k = 1; k <= n; k++) {
        const t = k / n, t2 = t * t, t3 = t2 * t;
        const cr = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
        dense.push({ x: cr(p0.x, p1.x, p2.x, p3.x), y: cr(p0.y, p1.y, p2.y, p3.y), p: p1.p == null ? undefined : p1.p + (p2.p - p1.p) * t });
      }
    }
    const out = [Object.assign({ s: 0 }, dense[0])];
    let acc = 0, need = step, s = 0;
    for (let i = 1; i < dense.length; i++) {
      const a = dense[i - 1], b = dense[i]; let seg = Math.hypot(b.x - a.x, b.y - a.y); if (seg <= 0) continue;
      let used = 0;
      while (acc + (seg - used) >= need) {
        used += need - acc; const t = used / seg; acc = 0; s = out.length * step;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, p: a.p == null ? undefined : a.p + (b.p - a.p) * t, s });
      }
      acc += seg - used;
    }
    const last = dense[dense.length - 1], lo = out[out.length - 1];
    if (Math.hypot(last.x - lo.x, last.y - lo.y) > step * 0.3) out.push(Object.assign({ s: lo.s + Math.hypot(last.x - lo.x, last.y - lo.y) }, last));
    return out;
  };
  function pathLength(P) { let L = 0; for (let i = 1; i < P.length; i++) L += Math.hypot(P[i].x - P[i - 1].x, P[i].y - P[i - 1].y); return L; }
  // serpentine path covering a rect (lets CLI users "fill a region" with spray / stipple / watercolor)
  A.regionPath = function (r, row) {
    const pts = []; row = Math.max(2, row);
    let flip = false;
    for (let y = r.y + row / 2; y <= r.y + r.h - row / 2 + 0.01 || pts.length === 0; y += row) {
      if (flip) pts.push([r.x + r.w - row / 2, y], [r.x + row / 2, y]); else pts.push([r.x + row / 2, y], [r.x + r.w - row / 2, y]);
      flip = !flip; if (r.h < row) break;
    }
    return pts;
  };
  A.rectPolygon = (r) => [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h], [r.x, r.y]];

  function opt(o, k) { const v = o[k]; return v == null || v === '' || !isFinite(+v) ? A.DEFAULTS[o.tool][k] : +v; }
  function padFor(tool, o) {
    const W = o.width;
    switch (tool) {
      case 'pencil': return W * 1.5 + 4;
      case 'stipple': return opt(o, 'spread') + W + 3;
      case 'spray': return opt(o, 'spread') * 1.2 + W + 3;
      case 'watercolor': return opt(o, 'size') * 1.5 + 6;
      case 'hatch': return opt(o, 'size') + opt(o, 'spacing') + W + 4;
    }
    return 10;
  }

  // simple value noise (1D) for wobble
  function noise1(r, n) { const v = []; for (let i = 0; i < n + 2; i++) v.push(r() * 2 - 1); return (x) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); const a = v[((i % (n + 1)) + n + 1) % (n + 1)], b = v[(((i + 1) % (n + 1)) + n + 1) % (n + 1)]; return a + (b - a) * u; }; }

  // separable box blur on premultiplied RGBA (3 passes ~ gaussian)
  function blurImageData(img, rad, passes) {
    rad = Math.round(rad); if (rad < 1) return;
    const w = img.width, h = img.height, d = img.data, n = w * h;
    const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) { const a = d[i * 4 + 3] / 255; ch[3][i] = a; ch[0][i] = d[i * 4] * a; ch[1][i] = d[i * 4 + 1] * a; ch[2][i] = d[i * 4 + 2] * a; }
    const tmp = new Float32Array(Math.max(w, h)), inv = 1 / (2 * rad + 1);
    for (let p = 0; p < (passes || 3); p++) for (const c of ch) {
      for (let y = 0; y < h; y++) {
        const o = y * w; let s = 0;
        for (let x = -rad; x <= rad; x++) s += c[o + clamp(x, 0, w - 1)];
        for (let x = 0; x < w; x++) { tmp[x] = s * inv; s += c[o + Math.min(w - 1, x + rad + 1)] - c[o + Math.max(0, x - rad)]; }
        for (let x = 0; x < w; x++) c[o + x] = tmp[x];
      }
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let y = -rad; y <= rad; y++) s += c[clamp(y, 0, h - 1) * w + x];
        for (let y = 0; y < h; y++) { tmp[y] = s * inv; s += c[Math.min(h - 1, y + rad + 1) * w + x] - c[Math.max(0, y - rad) * w + x]; }
        for (let y = 0; y < h; y++) c[y * w + x] = tmp[y];
      }
    }
    for (let i = 0; i < n; i++) { const a = ch[3][i]; d[i * 4 + 3] = Math.round(a * 255); if (a > 1e-4) { d[i * 4] = ch[0][i] / a; d[i * 4 + 1] = ch[1][i] / a; d[i * 4 + 2] = ch[2][i] / a; } }
  }

  /* ---------- tools ---------- */
  function drawPencil(g, P, o, r, ctx) {
    const W = Math.max(0.6, o.width), grain = clamp(opt(o, 'grain'), 0, 100) / 100;
    // simulated pressure from stroke speed (needs t per point); slower = heavier
    const hasT = P.length > 1 && P.every((q) => q.t != null && isFinite(q.t));
    let ema = null;
    P.forEach((q, i) => {
      let pr;
      if (hasT && i > 0) { const v = Math.hypot(q.x - P[i - 1].x, q.y - P[i - 1].y) / Math.max(4, q.t - P[i - 1].t); pr = clamp(1.12 - v / 1.0, 0.2, 1); }
      else pr = hasT ? 0.8 : 0.82;
      ema = ema == null ? pr : ema * 0.7 + pr * 0.3; q.p = ema;
    });
    if (!hasT) { const nz = noise1(r, 64); P.forEach((q, i) => (q.p = clamp(0.8 + 0.18 * nz(i * 0.7), 0.4, 1))); }
    const D = A.resample(P, Math.max(0.6, Math.min(1.5, W * 0.4)));
    const L = D.length > 1 ? D[D.length - 1].s : 0, taper = Math.min(L * 0.3, 12 + W * 6);
    const wob = noise1(r, 97), wob2 = noise1(r, 89), amp = 0.3 + W * 0.28;
    const pts = D.map((q, i) => {
      const prev = D[Math.max(0, i - 1)], next = D[Math.min(D.length - 1, i + 1)];
      let nx = -(next.y - prev.y), ny = next.x - prev.x; const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
      const off = wob(q.s / 22) * amp + (r() - 0.5) * W * 0.18;
      const tp = L > 0 && taper > 0 ? clamp(Math.min(q.s, L - q.s) / taper, 0, 1) : 1;
      return { x: q.x + nx * off, y: q.y + ny * off, w: W * (0.3 + 0.7 * (q.p == null ? 0.8 : q.p)) * (0.18 + 0.82 * Math.pow(tp, 0.65)), nx, ny, s: q.s };
    });
    g.lineCap = 'round'; g.lineJoin = 'round';
    const col = o.rgb;
    const seg = (dx, dy, wk, alpha) => {
      g.strokeStyle = rgba(col, alpha);
      if (pts.length === 1) { g.fillStyle = rgba(col, alpha); g.beginPath(); g.arc(pts[0].x, pts[0].y, Math.max(0.4, pts[0].w * wk / 2), 0, 7); g.fill(); return; }
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        g.lineWidth = Math.max(0.35, (a.w + b.w) / 2 * wk);
        g.beginPath(); g.moveTo(a.x + a.nx * dx, a.y + a.ny * dx + dy * 0); g.lineTo(b.x + b.nx * dx, b.y + b.ny * dx); g.stroke();
      }
    };
    seg(0, 0, 1, 1);                               // core (opaque; grain + alpha applied per pixel below)
    // graphite fibres: thin offset hairlines that make the edges ragged
    for (let k = 0; k < 2; k++) { const s = k ? 1 : -1; g.globalAlpha = 0.55; seg(s * W * 0.38 * (0.7 + 0.3 * wob2(k * 5)), 0, 0.35, 1); g.globalAlpha = 1; }
    // paper-tooth grain: knock random pixels' alpha down
    const img = g.getImageData(0, 0, ctx.cw, ctx.ch), d = img.data, w = ctx.cw;
    for (let i = 0, n = d.length / 4; i < n; i++) {
      if (!d[i * 4 + 3]) continue;
      const x = i % w, y = (i / w) | 0;
      const streak = Math.sin(x * 0.37 + y * 1.13 + Math.sin(x * 0.071 + y * 0.05) * 4) * 0.5 + 0.5;
      const t = r() * 0.8 + streak * 0.2;
      d[i * 4 + 3] = Math.round(d[i * 4 + 3] * clamp(1 - grain * Math.pow(t, 1.4) * 0.95, 0, 1) * 0.92);
    }
    g.putImageData(img, 0, 0);
    // light pressure (fast strokes) = lighter graphite
    g.globalCompositeOperation = 'destination-out';
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], pr = D[i].p == null ? 0.8 : D[i].p;
      if (pr > 0.95) continue;
      g.strokeStyle = `rgba(0,0,0,${((1 - pr) * 0.16).toFixed(3)})`; g.lineWidth = Math.max(0.35, (a.w + b.w) / 2 + 1);
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
    }
    g.globalCompositeOperation = 'source-over';
  }

  function drawStipple(g, P, o, r) {
    const spread = Math.max(2, opt(o, 'spread')), dens = clamp(opt(o, 'density'), 1, 200) / 100;
    const dotR = Math.max(0.7, o.width * 0.45);
    const D = A.resample(P, Math.max(2.5, spread * 0.35));
    const per = Math.max(1, dens * 0.012 * spread * spread * (D.length === 1 ? 3 : 1));
    D.forEach(() => {}); // keep shape
    for (const q of D) {
      let n = Math.floor(per) + (r() < per % 1 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        const a = r() * Math.PI * 2, rad = spread * Math.sqrt(r()), rr = dotR * (0.7 + 0.6 * r());
        const v = (r() - 0.5) * 30, c = [clamp(o.rgb[0] + v, 0, 255), clamp(o.rgb[1] + v, 0, 255), clamp(o.rgb[2] + v, 0, 255)];
        g.fillStyle = rgba(c, 0.82 + 0.18 * r());
        g.beginPath(); g.arc(q.x + Math.cos(a) * rad, q.y + Math.sin(a) * rad, rr, 0, Math.PI * 2); g.fill();
      }
    }
  }

  function drawSpray(g, P, o, r) {
    const spread = Math.max(2, opt(o, 'spread')), dens = clamp(opt(o, 'density'), 1, 200) / 100;
    const D = A.resample(P, Math.max(1.5, spread * 0.18));
    const per = Math.max(1, dens * spread * 1.3 * (D.length === 1 ? 4 : 1)), sig = spread / 2;
    const maxR = 0.45 + o.width * 0.12;
    for (const q of D) {
      // soft airbrush haze at the nozzle centre
      if (g.createRadialGradient) {
        const gr = g.createRadialGradient(q.x, q.y, 0, q.x, q.y, spread * 0.8);
        gr.addColorStop(0, rgba(o.rgb, 0.035 * dens + 0.01)); gr.addColorStop(1, rgba(o.rgb, 0));
        g.fillStyle = gr; g.beginPath(); g.arc(q.x, q.y, spread * 0.8, 0, Math.PI * 2); g.fill();
      }
      const n = Math.floor(per) + (r() < per % 1 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        let dx = gauss(r) * sig, dy = gauss(r) * sig; const m = Math.hypot(dx, dy), lim = spread * 1.1;
        if (m > lim) { dx *= lim / m; dy *= lim / m; }
        g.fillStyle = rgba(o.rgb, 0.3 + 0.6 * r());
        const rr = 0.3 + r() * maxR;
        g.fillRect(q.x + dx - rr, q.y + dy - rr, rr * 2, rr * 2);
      }
    }
  }

  function drawWatercolor(g, P, o, r, ctx) {
    const R = Math.max(4, opt(o, 'size')), wet = clamp(opt(o, 'wetness'), 0, 100) / 100;
    const D = A.resample(P, Math.max(2, R * 0.4));
    const blob = (cx, cy, rad, col, a) => {
      const n = 16, ph = r() * 6.28, rs = []; for (let i = 0; i < n; i++) rs.push(1 + (r() - 0.5) * 0.5);
      const sm = rs.map((v, i) => (v * 2 + rs[(i + 1) % n] + rs[(i + n - 1) % n]) / 4);
      g.beginPath();
      for (let i = 0; i <= n; i++) {
        const k = i % n, ang = ph + (k / n) * Math.PI * 2, rr = rad * sm[k];
        const x = cx + Math.cos(ang) * rr, y = cy + Math.sin(ang) * rr;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.closePath();
      g.fillStyle = rgba(col, a); g.fill();
      g.lineWidth = Math.max(1, rad * 0.05); g.strokeStyle = rgba(col, a * 1.6); g.stroke(); // pigment pooling at the edge
    };
    for (const q of D) {
      for (let l = 0; l < 3; l++) {
        const v = (r() - 0.5) * 26, col = [clamp(o.rgb[0] + v, 0, 255), clamp(o.rgb[1] + v * 0.7, 0, 255), clamp(o.rgb[2] - v * 0.5, 0, 255)];
        blob(q.x + gauss(r) * R * 0.12, q.y + gauss(r) * R * 0.12, R * (0.6 + 0.4 * r()), col, 0.06 + 0.05 * r());
      }
      if (r() < 0.35 + wet * 0.5) { const a = r() * 6.28, dd = R * (0.75 + 0.3 * r()); blob(q.x + Math.cos(a) * dd, q.y + Math.sin(a) * dd, R * (0.2 + 0.25 * r()), o.rgb, 0.05); } // blooms / bleeding
    }
    const img = g.getImageData(0, 0, ctx.cw, ctx.ch), W = ctx.cw, H = ctx.ch;
    blurImageData(img, R * ctx.scale * (0.03 + 0.09 * wet), 3);                // wet bleed
    const d = img.data, n = W * H;
    // edge darkening ("coffee ring"): alpha minus a wider-blurred copy of itself
    const wide = { width: W, height: H, data: new Uint8ClampedArray(d) };
    blurImageData(wide, R * ctx.scale * 0.22, 2);
    // low-frequency pigment blotches (2D value noise) + fine granulation
    const cell = Math.max(6, R * ctx.scale * 0.6), gx = Math.ceil(W / cell) + 2, grid = new Float32Array(gx * (Math.ceil(H / cell) + 2));
    for (let i = 0; i < grid.length; i++) grid[i] = r();
    for (let i = 0; i < n; i++) {
      const a = d[i * 4 + 3]; if (!a) continue;
      const x = (i % W) / cell, y = ((i / W) | 0) / cell, xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi;
      const v00 = grid[yi * gx + xi], v10 = grid[yi * gx + xi + 1], v01 = grid[(yi + 1) * gx + xi], v11 = grid[(yi + 1) * gx + xi + 1];
      const nz = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      const edge = Math.max(0, a - wide.data[i * 4 + 3]);
      d[i * 4 + 3] = clamp(Math.round((a * 1.15 + edge * 1.8) * (0.72 + 0.45 * nz) * (0.9 + 0.1 * r())), 0, 255);
    }
    g.putImageData(img, 0, 0);
  }

  function drawHatch(g, P, o, r, ctx, makeCanvas) {
    const sp = Math.max(2, opt(o, 'spacing')), band = Math.max(2, opt(o, 'size'));
    const L = pathLength(P), first = P[0], last = P[P.length - 1];
    const closed = o.mode === 'fill' || (o.mode !== 'band' && P.length > 3 && L > band * 4 && Math.hypot(last.x - first.x, last.y - first.y) < Math.max(band * 1.5, L * 0.3));
    // mask = band around the drag path (+ the enclosed lasso area when the path loops back)
    const m = makeCanvas(ctx.cw, ctx.ch), mg = m.getContext('2d');
    mg.setTransform(ctx.scale, 0, 0, ctx.scale, -ctx.x0 * ctx.scale, -ctx.y0 * ctx.scale);
    mg.fillStyle = mg.strokeStyle = '#000'; mg.lineCap = 'round'; mg.lineJoin = 'round';
    const D = P; // raw points: keeps rect/lasso corners sharp (Catmull-Rom would round and overshoot them)
    if (closed) { mg.beginPath(); D.forEach((q, i) => (i ? mg.lineTo(q.x, q.y) : mg.moveTo(q.x, q.y))); mg.closePath(); mg.fill(); }
    if (o.mode !== 'fill') {
      mg.lineWidth = band * 2; mg.beginPath(); D.forEach((q, i) => (i ? mg.lineTo(q.x, q.y) : mg.moveTo(q.x, q.y)));
      if (D.length === 1) mg.lineTo(D[0].x + 0.01, D[0].y); mg.stroke();
    }
    // two overlapping sets of slightly wobbly diagonal strokes
    const bx = ctx.x0, by = ctx.y0, bw = ctx.cw / ctx.scale, bh = ctx.ch / ctx.scale, cx = bx + bw / 2, cy = by + bh / 2, diag = Math.hypot(bw, bh) / 2 + sp;
    const lw = Math.max(0.6, o.width * 0.45);
    g.lineCap = 'round';
    for (const base of [45, -45]) {
      const ang = (base + (r() - 0.5) * 6) * Math.PI / 180, dx = Math.cos(ang), dy = Math.sin(ang), nx = -dy, ny = dx;
      for (let c = -diag; c <= diag; c += sp * (0.85 + 0.3 * r())) {
        const ox = cx + nx * c, oy = cy + ny * c;
        g.strokeStyle = rgba(o.rgb, 0.7 + 0.3 * r()); g.lineWidth = lw * (0.8 + 0.4 * r());
        g.beginPath();
        const t0 = -diag + r() * sp, t1 = diag - r() * sp;
        for (let t = t0, i = 0; t <= t1; t += 14, i++) {
          const j = (r() - 0.5) * Math.min(1.4, sp * 0.15), x = ox + dx * t + nx * j, y = oy + dy * t + ny * j;
          if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.stroke();
      }
    }
    g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'destination-in'; g.drawImage(m, 0, 0); g.restore();
  }

  const DRAW = { pencil: drawPencil, stipple: drawStipple, spray: drawSpray, watercolor: drawWatercolor, hatch: drawHatch };

  /* Render one raster stroke.  pts: absolute board points; o: {color, width, seed, scale, ...tool options}.
     Returns {canvas, x, y, w, h, scale} (board-space box of the bitmap) or null. */
  A.render = function (tool, pts, o, makeCanvas) {
    if (!DRAW[tool]) throw new Error('unknown art tool ' + tool);
    o = Object.assign({}, A.DEFAULTS[tool], o, { tool });
    o.width = Math.max(0.5, +o.width || 3); o.rgb = A.parseColor(o.color);
    const P = A.normPoints(pts); if (!P.length) return null;
    const pad = padFor(tool, o);
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    P.forEach((q) => { minx = Math.min(minx, q.x); miny = Math.min(miny, q.y); maxx = Math.max(maxx, q.x); maxy = Math.max(maxy, q.y); });
    const x0 = Math.floor(minx - pad), y0 = Math.floor(miny - pad), w = Math.ceil(maxx + pad) - x0, h = Math.ceil(maxy + pad) - y0;
    let scale = +o.scale || A.SCALE[tool] || 1;
    scale = Math.min(scale, 4000 / Math.max(w, h), Math.sqrt(9e6 / (w * h)));
    const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
    scale = cw / w;
    const cv = makeCanvas(cw, ch), g = cv.getContext('2d');
    g.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
    const r = rng(o.seed == null ? 12345 : +o.seed);
    DRAW[tool](g, P, o, r, { cw, ch, scale, x0, y0 }, makeCanvas);
    return { canvas: cv, x: x0, y: y0, w, h, scale };
  };

  // canonical image object for a rendered stroke (same shape from the browser and the CLI)
  A.imageObject = function (tool, res, o) {
    o = o || {};
    const meta = { tool, color: o.color || '#222222', width: +o.width || 3 };
    for (const k of Object.keys(A.DEFAULTS[tool] || {})) if (o[k] != null) meta[k] = isFinite(+o[k]) ? +o[k] : o[k];
    if (o.mode) meta.mode = o.mode;
    return { type: 'image', src: res.canvas.toDataURL('image/png'), x: res.x, y: res.y, w: res.w, h: res.h,
      opacity: o.opacity == null ? 1 : +o.opacity, tags: ['art', 'art-' + tool], art: meta };
  };

  /* ASCII: monospace text objects.  Along a path (paint with chars, cycling through `char`),
     or a single block of typed text at a point. */
  A.asciiObjects = function (pts, o) {
    o = Object.assign({}, A.DEFAULTS.ascii, o);
    const fs = Math.max(4, +o.fontSize || 24), chars = Array.from(String(o.char || '*')).filter((c) => c.trim() !== '' || c === ' ');
    if (!chars.length) chars.push('*');
    const step = fs * 0.6 * clamp(+o.spacing || 100, 20, 500) / 100, cw = Math.round(fs * 0.8 + 4);
    const P = A.normPoints(pts); if (!P.length) return [];
    const D = P.length === 1 ? P : A.resample(P, step);
    const base = { type: 'text', fontSize: fs, fill: o.color || '#222222', fontFamily: A.MONO, textAlign: 'center', opacity: o.opacity == null ? 1 : +o.opacity, tags: ['art', 'art-ascii'], lineHeight: 1 };
    return D.map((q, i) => Object.assign({}, base, { text: chars[i % chars.length], x: Math.round((q.x - cw / 2) * 100) / 100, y: Math.round((q.y - fs * 0.55) * 100) / 100, w: cw, h: Math.round(fs * 1.1 * 100) / 100 }));
  };
  A.asciiTextObject = function (at, text, o) {
    o = o || {};
    const fs = Math.max(4, +o.fontSize || 24), lines = String(text).split('\n'), longest = lines.reduce((m, l) => Math.max(m, Array.from(l).length), 1);
    return { type: 'text', text: String(text), x: Math.round(at.x * 100) / 100, y: Math.round((at.y - fs * 0.55) * 100) / 100, w: Math.round(longest * fs * 0.62 + 10), h: Math.round(lines.length * fs * 1.1 * 100) / 100,
      fontSize: fs, fill: o.color || '#222222', fontFamily: A.MONO, textAlign: 'left', opacity: o.opacity == null ? 1 : +o.opacity, tags: ['art', 'art-ascii'], lineHeight: 1.1 };
  };
  return A;
});
