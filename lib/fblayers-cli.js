#!/usr/bin/env node
const { authHeaders } = require("./wbkey");
// Flip book layers v1 (flip book id defaults to `default`; give an id/name first or --id).  Layers listed top → bottom; <layer> = name, id or # as listed (1 = top).
//   wb fblayers [id] [--json]                          list layers (★ base = holds untagged / older art, 📌 held across frames, ▶ active)
//   wb fblayer [id] init                               set up Background · Character (existing art) · Effects · Text (render unchanged)
//   wb fblayer [id] add <name> [--above L|--below L]   new layer (default: on top) and make it active
//   wb fblayer [id] rename <L> <new name>   ·  del <L> (drawings stay, they join the base layer)
//   wb fblayer [id] move <L> <up|down|top|bottom|#>    reorder
//   wb fblayer [id] show|hide|lock|unlock|active|base <L>
//   wb fblayer [id] opacity <L> <0-100>
//   wb fblayer [id] hold <L> [--from <frame>]  ·  unhold <L>     hold across frames (source frame, default 1)
//   wb fblayer [id] assign <L> <objId...>             put board objects on a layer
//   wb fblayer [id] off                               drop layers again (back to one plain layer; no art is touched)
const WB_URL = process.env.WB_URL || 'http://127.0.0.1:4310';
const ACTOR = process.env.WB_ACTOR || 'Bot';
const [cmd, ...argv] = process.argv.slice(2);
const opts = {}, pos = [];
for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a === '--json') opts.json = true; else if (a.startsWith('--') && isNaN(+a.slice(2, 3))) opts[a.slice(2)] = argv[++i]; else pos.push(a); }
const die = (m) => { console.error(m); process.exit(1); };
async function api(p, method = 'GET', body) {
  const r = await fetch(WB_URL + p, { method, headers: { 'X-Actor': ACTOR, 'Content-Type': 'application/json', ...authHeaders(WB_URL) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) die(`HTTP ${r.status}: ${j.error || JSON.stringify(j)}`); return j;
}
const OPS = new Set(['init', 'add', 'rename', 'del', 'delete', 'rm', 'move', 'show', 'hide', 'lock', 'unlock', 'opacity', 'active', 'select', 'base', 'hold', 'unhold', 'assign', 'off', 'list']);
function show(j) {
  if (opts.json) return console.log(JSON.stringify(j, null, 1));
  console.log(`${j.name || j.id} (${j.id}) · ${j.frames} frames · ${j.layered ? j.layers.length + ' layers' : 'no layers yet (one implicit layer – `wb fblayer ' + j.id + ' init`)'}`);
  const L = j.layers.slice().reverse();
  L.forEach((l, k) => {
    const flags = [l.visible === false ? 'hidden' : '', l.locked ? 'locked' : '', l.opacity != null && l.opacity < 1 ? Math.round(l.opacity * 100) + '%' : '', l.hold ? `📌 held from frame ${l.holdFrame}` : ''].filter(Boolean).join(', ');
    console.log(`  ${l.active ? '▶' : ' '} ${String(k + 1).padStart(2)}. ${l.name}${l.base ? ' ★' : ''}  ${l.objects} obj${flags ? '  [' + flags + ']' : ''}${l.id ? '  ' + l.id : ''}`);
  });
}
(async () => {
  let id = opts.id;
  if (!id && pos.length && !(cmd === 'fblayer' && OPS.has(pos[0]))) id = pos.shift();
  id = encodeURIComponent(id || 'default');
  if (cmd === 'fblayers' || (cmd === 'fblayer' && (!pos.length || pos[0] === 'list'))) return show(await api(`/api/flipbook/${id}/layers`));
  let op = pos.shift(); const b = {};
  if (op === 'delete' || op === 'rm') op = 'del';
  b.op = op;
  if (!OPS.has(op)) die(`unknown layer op '${op}'. ops: init add rename del move show hide lock unlock opacity active base hold unhold assign off`);
  if (op === 'add') { b.name = pos.join(' ') || undefined; if (opts.above) b.above = opts.above; if (opts.below) b.below = opts.below; }
  else if (op !== 'init' && op !== 'off') {
    b.layer = pos.shift(); if (b.layer == null) die(`${op} needs a layer (name, id, or # from \`wb fblayers\`)`);
    if (op === 'rename') { b.to = pos.join(' '); if (!b.to) die('rename <layer> <new name>'); }
    if (op === 'move') { b.to = pos.shift(); if (b.to == null) die('move <layer> <up|down|top|bottom|#>'); }
    if (op === 'opacity') { b.value = Number(pos.shift()); if (!isFinite(b.value)) die('opacity <layer> <0-100>'); if (b.value > 1 || Number.isInteger(b.value)) b.value = b.value / 100; }
    if (op === 'hold' && (opts.from || pos[0])) b.from = Number(opts.from || pos.shift());
    if (op === 'assign') { b.ids = pos; if (!b.ids.length) die('assign <layer> <objId...>'); }
  }
  show(await api(`/api/flipbook/${id}/layers`, 'POST', b));
})().catch((e) => die(String(e && e.message || e)));
