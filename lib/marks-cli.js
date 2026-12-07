const { authHeaders } = require('./wbkey');
// wb marks / wb clearmarks – markup (pen) strokes only: objects with markup === true. Never touches anything else.
//   wb marks [author]                                    count markup strokes (by author)
//   wb clearmarks [--all | --by NAME | --key BROWSERKEY] [--dry]
//       default: strokes whose author (by / createdBy) is this actor (WB_ACTOR, default Bot)
//       before deleting, the strokes' JSON is saved to data/markup-clear-log/<ts>-<n>.json (restore: wb add @file's .objects)
const fs = require('fs'), path = require('path');
const WB = process.env.WB_URL || 'http://127.0.0.1:4310', ACTOR = process.env.WB_ACTOR || 'Bot';
const [cmd, ...args] = process.argv.slice(2);
(async () => {
  const board = await (await fetch(WB + '/api/board', { headers: authHeaders(WB) })).json();
  const marks = board.objects.filter((o) => o.markup === true);
  const author = (o) => o.by || o.createdBy || '?';
  if (cmd === 'marks') {
    const list = args[0] ? marks.filter((o) => author(o) === args[0]) : marks;
    const by = {}; list.forEach((o) => (by[author(o)] = (by[author(o)] || 0) + 1));
    return console.log(JSON.stringify({ count: list.length, byAuthor: by, ids: list.map((o) => o.id) }, null, 1));
  }
  const o = { all: false, by: null, key: null, dry: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--all') o.all = true; else if (args[i] === '--by') o.by = args[++i]; else if (args[i] === '--key') o.key = args[++i];
    else if (args[i] === '--dry' || args[i] === '-n') o.dry = true;
    else { console.error('usage: wb clearmarks [--all | --by NAME | --key BROWSERKEY] [--dry]'); process.exit(2); }
  }
  const who = o.all ? 'all markup' : o.key ? 'browser key ' + o.key : 'author ' + (o.by || ACTOR);
  const list = marks.filter((m) => o.all || (o.key ? m.byKey === o.key : author(m) === (o.by || ACTOR)));
  if (o.dry || !list.length) return console.log(JSON.stringify({ dry: o.dry, scope: who, count: list.length, ids: list.map((m) => m.id) }, null, 1));
  const dir = path.join(__dirname, '..', 'data', 'markup-clear-log'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date().toISOString().replace(/[:.]/g, '-') + `-${list.length}.json`);
  fs.writeFileSync(file, JSON.stringify({ ts: new Date().toISOString(), actor: ACTOR, scope: who, count: list.length, objects: list }, null, 1));
  const ids = list.map((m) => m.id); let removed = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const r = await fetch(`${WB}/api/objects?ids=${encodeURIComponent(ids.slice(i, i + 200).join(','))}`, { method: 'DELETE', headers: { 'X-Actor': ACTOR, ...authHeaders(WB) } });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(JSON.stringify(j)); removed += (j.ids || j.deleted || ids.slice(i, i + 200)).length;
  }
  console.log(JSON.stringify({ ok: true, scope: who, removed, ids, backup: file }, null, 1));
})().catch((e) => { console.error('error:', e.message); process.exit(1); });
