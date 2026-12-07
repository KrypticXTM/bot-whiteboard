#!/usr/bin/env node
const { authHeaders } = require("./wbkey");
// Flip book sequences (stored on the flipbook object: sequences=[{name,frames}], seq=index; frames = active sequence).
//   wb fbseqs [id]                                         list sequences (* = active)
//   wb fbaddseq '<name>' --row x0,y0,w,h,n[,gap] [--id <flipbook>] [--switch]
//   wb fbaddseq '<name>' --tag <tag> | --rects '[{x,y,w,h},..]' | --region x,y,w,h   [--id ..] [--switch]
//   wb fbseq '<name | 1-based index>' [--id <flipbook>]      switch (everyone; resets to frame 1, paused)
//   wb fbdelseq '<name>' [--id <flipbook>]                   remove a sequence entry (no board objects are touched)
const WB_URL = process.env.WB_URL || 'http://127.0.0.1:4310';
const ACTOR = process.env.WB_ACTOR || 'Bot';
const [cmd, ...argv] = process.argv.slice(2);
const opts = {}, pos = [];
for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) { const k = a.slice(2); if (k === 'switch' || k === 'dry') opts[k] = true; else opts[k] = argv[++i]; } else pos.push(a); }
const die = (m) => { console.error(m); process.exit(1); };
const r2 = (v) => Math.round(v * 100) / 100;
async function api(path, method = 'GET', body) {
  const r = await fetch(WB_URL + path, { method, headers: { 'Content-Type': 'application/json', 'X-Actor': ACTOR, ...authHeaders(WB_URL) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) die(`HTTP ${r.status}: ${j.error || JSON.stringify(j)}`); return j;
}
const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((p, i) => ['x', 'y', 'w', 'h'].every((k) => Math.abs(p[k] - b[i][k]) <= 0.5));
const activeIdx = (o, seqs) => { let i = Number.isInteger(o.seq) ? o.seq : typeof o.seq === 'string' ? seqs.findIndex((q) => q.name === o.seq) : -1; if (i >= 0 && seqs[i] && same(seqs[i].frames, o.frames)) return i; return seqs.findIndex((q) => same(q.frames, o.frames)); };
async function getFlip(key) { const info = await api('/api/flipbook/' + encodeURIComponent(key || 'default')); return api('/api/objects/' + info.id); }
const sortRects = (a) => a.sort((p, q) => (Math.abs(p.y - q.y) > 20 ? p.y - q.y : p.x - q.x)).map((o) => ({ x: r2(o.x), y: r2(o.y), w: r2(o.w), h: r2(o.h) }));
async function framesFromOpts() {
  if (opts.row) {
    const v = opts.row.split(/[\s,]+/).filter(Boolean).map(Number);
    if (v.length < 5 || v.some((x) => !isFinite(x)) || v[2] <= 0 || v[3] <= 0 || v[4] < 1) die('--row needs x0,y0,w,h,n[,gap]  (gap defaults to 12)');
    const gap = v.length > 5 ? v[5] : 12;
    return Array.from({ length: Math.round(v[4]) }, (_, i) => ({ x: r2(v[0] + i * (v[2] + gap)), y: v[1], w: v[2], h: v[3] }));
  }
  if (opts.rects) { let a; try { a = JSON.parse(opts.rects); } catch (e) { die('--rects must be JSON [{x,y,w,h},..]'); } return a.map((f) => ({ x: +f.x, y: +f.y, w: +(f.w ?? f.width), h: +(f.h ?? f.height) })); }
  if (opts.tag || opts.region) {
    const b = await api('/api/board' + (opts.tag ? '?tag=' + encodeURIComponent(opts.tag) : ''));
    let rs = b.objects.filter((o) => o.type === 'rect');
    if (opts.region) { const [x, y, w, h] = opts.region.split(',').map(Number); rs = rs.filter((o) => o.x >= x && o.y >= y && o.x + o.w <= x + w && o.y + o.h <= y + h); }
    const cnt = {}; rs.forEach((o) => { const k = Math.round(o.w) + 'x' + Math.round(o.h); cnt[k] = (cnt[k] || 0) + 1; });
    const best = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0]; if (!best) die('no frame rects found');
    return sortRects(rs.filter((o) => Math.round(o.w) + 'x' + Math.round(o.h) === best));
  }
  die('give the frames: --row x0,y0,w,h,n[,gap] | --tag <tag> | --region x,y,w,h | --rects <json>');
}
function show(o) {
  const seqs = o.sequences || [], ai = activeIdx(o, seqs);
  console.log(`${o.id} ${o.name || ''}: ${o.frames.length} frames loaded${ai < 0 ? ' (custom frames, not a sequence)' : ''}`);
  seqs.forEach((q, i) => console.log(`${i === ai ? '*' : ' '} ${i + 1}. ${q.name} · ${q.frames.length} frames · first ${JSON.stringify(q.frames[0])}`));
}
const switchPatch = (seqs, i) => ({ sequences: seqs, seq: i, frames: seqs[i].frames, frame: 0, playing: false });
(async () => {
  if (cmd === 'fbseqs') return show(await getFlip(pos[0] || opts.id));
  const o = await getFlip(opts.id);
  const seqs = (Array.isArray(o.sequences) ? o.sequences : []).map((q) => ({ name: q.name, frames: q.frames }));
  if (cmd === 'fbaddseq') {
    const name = (pos[0] || '').trim(); if (!name) die("usage: wb fbaddseq '<name>' --row x0,y0,w,h,n[,gap] [--switch] [--id flipbook]");
    const frames = await framesFromOpts();
    if (!frames.length || frames.some((f) => ![f.x, f.y, f.w, f.h].every(isFinite) || f.w <= 0 || f.h <= 0)) die('bad frames');
    const at = seqs.findIndex((q) => q.name === name);
    if (at >= 0) seqs[at] = { name, frames }; else seqs.push({ name, frames });
    const i = at >= 0 ? at : seqs.length - 1;
    let patch;
    if (opts.switch) patch = switchPatch(seqs, i);
    else { patch = { sequences: seqs }; const ai = activeIdx(o, seqs); if (ai >= 0) patch.seq = ai; }   // matching what's loaded = active, nothing resets
    if (opts.dry) return console.log(JSON.stringify(patch).slice(0, 400));
    show(await api('/api/objects/' + o.id, 'PATCH', patch).then(() => getFlip(o.id)));
  } else if (cmd === 'fbseq') {
    const k = pos[0]; if (!k) die("usage: wb fbseq '<name | 1-based index>' [--id flipbook]");
    let i = seqs.findIndex((q) => q.name === k); if (i < 0) i = seqs.findIndex((q) => q.name.toLowerCase() === k.toLowerCase());
    if (i < 0 && /^\d+$/.test(k)) i = +k - 1;
    if (!seqs[i]) die(`no sequence '${k}'. Have: ${seqs.map((q) => q.name).join(', ') || 'none'}`);
    await api('/api/objects/' + o.id, 'PATCH', switchPatch(seqs, i));
    show(await getFlip(o.id));
  } else if (cmd === 'fbdelseq') {
    const i = seqs.findIndex((q) => q.name === pos[0]); if (i < 0) die(`no sequence '${pos[0]}'`);
    seqs.splice(i, 1);
    const patch = { sequences: seqs }; const ai = activeIdx(o, seqs); patch.seq = ai >= 0 ? ai : null;
    await api('/api/objects/' + o.id, 'PATCH', patch); show(await getFlip(o.id));
  } else die('unknown command ' + cmd);
})().catch((e) => die(e.stack || e.message));
