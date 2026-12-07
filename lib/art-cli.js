#!/usr/bin/env node
'use strict';
const { authHeaders } = require('./wbkey');
// CLI side of the art tools (used by `wb pencil|stipple|watercolor|hatch|spray|ascii`).
// Renders with the SAME renderer as the browser (public/js/arttools.js) via node-canvas and POSTs the
// resulting objects to the board API: raster tools -> one image object, ascii -> monospace text objects.
const path = require('path');
const A = require(path.join(__dirname, '..', 'public', 'js', 'arttools.js'));
const WB = process.env.WB_URL || 'http://127.0.0.1:4310';
const ACTOR = process.env.WB_ACTOR || 'Bot';

const USAGE = `usage:
  wb pencil     '<points>' [--color #hex] [--width 3] [--grain 60] [--opacity 1]
  wb stipple    '<points>' [--density 40] [--spread 30] [--width 3]    (or --rect x,y,w,h to fill a region)
  wb watercolor '<points>' [--size 40] [--wetness 50] [--opacity 0.9]  (or --rect x,y,w,h)
  wb hatch      '<points>' [--spacing 8] [--size 24] [--mode auto|band|fill] [--width 2]  (or --rect x,y,w,h = fill that box)
  wb spray      '<points>' [--density 50] [--spread 30] [--width 3]    (or --rect x,y,w,h)
  wb ascii      '<points>' [--char '*'] [--font 24] [--spacing 100]     paint chars along the path (cycles through --char)
  wb ascii      --at x,y --text 'hello\\nworld' [--font 24]               place a monospace text block
common: --color --opacity --seed N --name NAME --tags a,b --dry (print JSON, don't post)
<points>: JSON [[x,y],...] or flat [x,y,x,y,...] in board units (absolute); optional 3rd value = time in ms (pencil pressure).`;

function parse(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s.startsWith('--')) { const k = s.slice(2); const n = argv[i + 1]; if (n == null || n.startsWith('--')) a[k] = true; else { a[k] = n; i++; } }
    else a._.push(s);
  }
  return a;
}
const nums = (s) => String(s).split(/[ ,]+/).filter(Boolean).map(Number);
async function post(list) {
  const res = await fetch(WB + '/api/objects', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Actor': ACTOR, ...authHeaders(WB) }, body: JSON.stringify(list) });
  const txt = await res.text();
  if (!res.ok) { console.error(txt); process.exit(1); }
  const j = JSON.parse(txt); console.log(JSON.stringify({ ids: j.ids }));
}

(async () => {
  const tool = process.argv[2];
  const a = parse(process.argv.slice(3));
  if (!A.TOOLS.includes(tool) || a.help) { console.error(USAGE); process.exit(2); }
  const o = { color: a.color || '#222222', width: a.width != null ? +a.width : (tool === 'hatch' ? 2 : 3), seed: a.seed != null ? +a.seed : (Math.random() * 4294967295) >>> 0 };
  if (a.opacity != null) o.opacity = +a.opacity; else if (tool === 'watercolor') o.opacity = 0.9;
  for (const k of ['grain', 'density', 'spread', 'size', 'wetness', 'spacing']) if (a[k] != null) o[k] = +a[k];
  if (a.mode) o.mode = a.mode;
  let pts = a._[0] ? JSON.parse(a._[0]) : a.points ? JSON.parse(a.points) : null;
  if (a.rect) {
    const [x, y, w, h] = nums(a.rect);
    if (tool === 'hatch') { pts = A.rectPolygon({ x, y, w, h }); o.mode = 'fill'; }
    else {
      const row = tool === 'watercolor' ? (o.size || 40) * 0.9 : tool === 'pencil' ? Math.max(4, o.width * 2) : (o.spread || 30) * 1.2;
      pts = A.regionPath({ x, y, w, h }, row);
    }
  }
  let list;
  if (tool === 'ascii') {
    const fontSize = a.font != null ? +a.font : 24;
    const ao = { color: a.color || '#222222', fontSize, opacity: o.opacity, char: a.char || '*', spacing: a.spacing != null ? +a.spacing : 100 };
    if (a.text != null) {
      const [x, y] = a.at ? nums(a.at) : (pts && pts[0]) || [0, 0];
      list = [A.asciiTextObject({ x, y }, String(a.text).replace(/\\n/g, '\n'), ao)];
    } else {
      if (!pts) { console.error(USAGE); process.exit(2); }
      list = A.asciiObjects(pts, ao);
    }
  } else {
    if (!pts) { console.error(USAGE); process.exit(2); }
    let createCanvas;
    for (const m of ['@napi-rs/canvas', 'canvas']) { try { ({ createCanvas } = require(path.join(__dirname, '..', 'node_modules', m))); break; } catch (e) { /* try next */ } }
    if (!createCanvas) { console.error('raster art tools need an optional dependency: npm install @napi-rs/canvas  (ascii works without it)'); process.exit(1); }
    const res = A.render(tool, pts, o, (w, h) => createCanvas(w, h));
    if (!res) { console.error('no points'); process.exit(2); }
    list = [A.imageObject(tool, res, o)];
  }
  if (a.name) list.forEach((x, i) => (x.name = list.length > 1 ? `${a.name}-${i}` : a.name));
  if (a.tags) list.forEach((x) => (x.tags = x.tags.concat(String(a.tags).split(',').filter(Boolean))));
  if (a.dry) { console.log(JSON.stringify(list.map((x) => (x.src ? Object.assign({}, x, { src: x.src.slice(0, 60) + '…' }) : x)), null, 1)); return; }
  await post(list);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
