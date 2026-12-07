#!/usr/bin/env node
const { authHeaders } = require("./wbkey");
// Flip book timeline v1: audio track, block reorder, holds.  (flip book id defaults to `flipbook-player`; --id <id|name> or a leading id)
//   wb fbaudio [id]                                    show the audio track + total duration
//   wb fbaudio [id] <file.mp3|wav|m4a | URL | /uploads/..> [--offset s] [--volume 0-1] [--mute|--unmute]   attach (uploads a local file)
//   wb fbaudio [id] --offset 0.5 | --nudge -0.1 | --volume 0.6 | --mute | --unmute                         change it
//   wb fbaudio [id] off                                remove the audio track (the uploaded file stays)
//   wb fbmove [id] <from|from-to> <to>                 move frame(s) (1-based; a range moves as a block that then starts at <to>)
//   wb fbhold [id] <n|from-to|all> <ticks>             set hold length (exposure, 1-99 ticks) of one frame, a range, or all
const fs = require('fs'), path = require('path');
const WB_URL = process.env.WB_URL || 'http://127.0.0.1:4310';
const ACTOR = process.env.WB_ACTOR || 'Bot';
const [cmd, ...argv] = process.argv.slice(2);
const opts = {}, pos = [];
const FLAGS = new Set(['mute', 'unmute', 'json']);
for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--') && isNaN(+a.slice(2, 3))) { const k = a.slice(2); if (FLAGS.has(k)) opts[k] = true; else opts[k] = argv[++i]; } else pos.push(a); }
const die = (m) => { console.error(m); process.exit(1); };
async function api(p, method = 'GET', body, raw) {
  const headers = { 'X-Actor': ACTOR, ...authHeaders(WB_URL) }; if (!raw) headers['Content-Type'] = 'application/json'; else headers['Content-Type'] = raw;
  const r = await fetch(WB_URL + p, { method, headers, body: raw ? body : body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) die(`HTTP ${r.status}: ${j.error || JSON.stringify(j)}`); return j;
}
const fmt = (x) => (x == null || !isFinite(x) ? '?' : x < 60 ? x.toFixed(2) + ' s' : Math.floor(x / 60) + ':' + (x % 60).toFixed(1).padStart(4, '0'));
function summary(i) {
  const a = i.audio;
  let s = `${i.name || i.id} (${i.id}) · ${i.frames} frames · ${i.ticks} ticks · ${fmt(i.duration)} @ ${i.fps} fps${i.speed !== 1 ? ` (${fmt(i.durationAtSpeed)} at ${i.speed}×)` : ''}`;
  s += a ? `\n  audio: ${a.name || a.src}  src=${a.src}  starts at ${a.offset} s (tick ${Math.round(a.offset * i.fps) + 1})  volume ${a.volume}${a.muted ? '  MUTED' : ''}${a.dur ? '  length ' + fmt(a.dur) : ''}` : '\n  audio: none';
  if (i.holds && i.holds.some((h) => h > 1)) s += `\n  holds: ${i.holds.map((h, k) => (h > 1 ? `${k + 1}×${h}` : null)).filter(Boolean).join(' ')}`;
  return s;
}
const out = (i) => console.log(opts.json ? JSON.stringify(i, null, 1) : summary(i));
const MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg' };
const range = (s, n) => {
  if (s === 'all') return [1, n];
  const m = /^(\d+)(?:\s*[-–:]\s*(\d+))?$/.exec(String(s || '')); if (!m) die(`bad frame "${s}" (use 7 or 3-5 or all)`);
  const a = +m[1], b = m[2] ? +m[2] : a; return [Math.min(a, b), Math.max(a, b)];
};
(async () => {
  let id = opts.id || 'default';
  if (cmd === 'fbaudio') {
    const looksSrc = (x) => x === 'off' || x === 'none' || x === 'remove' || /^(https?:|data:|\/uploads\/)/.test(x) || /\.(mp3|wav|m4a|aac|ogg|oga)$/i.test(x) || fs.existsSync(x);
    let src = null;
    if (pos.length >= 2) { id = pos[0]; src = pos[1]; } else if (pos.length === 1) { if (looksSrc(pos[0])) src = pos[0]; else id = pos[0]; }
    const body = {};
    if (opts.offset != null) body.offset = +opts.offset; if (opts.nudge != null) body.nudge = +opts.nudge;
    if (opts.volume != null) body.volume = +opts.volume; if (opts.mute) body.muted = true; if (opts.unmute) body.muted = false;
    if (src && /^(off|none|remove)$/.test(src)) { out(await api(`/api/flipbook/${encodeURIComponent(id)}/audio`, 'POST', { remove: true })); return; }
    if (src && fs.existsSync(src) && fs.statSync(src).isFile()) {
      const ext = path.extname(src).slice(1).toLowerCase(); if (!MIME[ext]) die('audio file must be .mp3 / .wav / .m4a (/.aac/.ogg)');
      const up = await api('/api/upload', 'POST', fs.readFileSync(src), MIME[ext]);
      body.src = up.src; body.name = path.basename(src);
    } else if (src) body.src = src;
    if (!Object.keys(body).length) { out(await api(`/api/flipbook/${encodeURIComponent(id)}`)); return; }
    out(await api(`/api/flipbook/${encodeURIComponent(id)}/audio`, 'POST', body));
  } else if (cmd === 'fbmove') {
    if (pos.length >= 3) id = pos.shift();
    if (pos.length < 2) die('usage: wb fbmove [id] <from|from-to> <to>   (1-based)');
    const info = await api(`/api/flipbook/${encodeURIComponent(id)}`), [a, b] = range(pos[0], info.frames);
    out(await api(`/api/flipbook/${encodeURIComponent(id)}/move`, 'POST', { from: a, count: b - a + 1, to: +pos[1] }));
  } else if (cmd === 'fbhold') {
    if (pos.length >= 3) id = pos.shift();
    if (pos.length < 2) die('usage: wb fbhold [id] <n|from-to|all> <ticks 1-99>');
    const info = await api(`/api/flipbook/${encodeURIComponent(id)}`), [a, b] = range(pos[0], info.frames);
    out(await api(`/api/flipbook/${encodeURIComponent(id)}/hold`, 'POST', { n: a, count: b - a + 1, hold: +pos[1] }));
  } else die('commands: fbaudio, fbmove, fbhold');
})().catch((e) => die(e.message));
