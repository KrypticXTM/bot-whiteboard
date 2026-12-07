'use strict';
// WebSocket auth: a socket without the key is view-only (edits rejected), with ?key= edits go through. usage: node ws_test.js <http-base> <key>
const WebSocket = require('ws');
const [base, key] = process.argv.slice(2); const ws0 = base.replace(/^http/, 'ws') + '/ws';
const run = (url, label) => new Promise((resolve) => {
  const ws = new WebSocket(url); let canWrite, err = null, applied = false;
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.t === 'init') { canWrite = m.canWrite; ws.send(JSON.stringify({ t: 'op', ref: 1, op: { kind: 'create', objects: [{ type: 'rect', name: 'ws-test-' + label, x: 5, y: 5, w: 10, h: 10 }] } })); }
    else if (m.t === 'error') err = m.error; else if (m.t === 'op') applied = true; });
  setTimeout(() => { ws.close(); resolve({ canWrite, err, applied }); }, 800);
});
(async () => {
  let bad = 0; const chk = (c, n, extra) => { console.log((c ? 'ok   - ' : 'FAIL - ') + n + (c ? '' : ' ' + JSON.stringify(extra))); if (!c) bad = 1; };
  const a = await run(ws0, 'nokey'); chk(a.canWrite === false && /read-only/.test(a.err || '') && !a.applied, 'ws without key is view-only; edit rejected', a);
  const b = await run(ws0 + '?key=' + encodeURIComponent(key), 'key'); chk(b.canWrite === true && !b.err && b.applied, 'ws with ?key= can edit', b);
  const c = await run(ws0 + '?key=wrong-wrong', 'bad'); chk(c.canWrite === false, 'ws with wrong key is view-only', c);
  process.exit(bad);
})();
