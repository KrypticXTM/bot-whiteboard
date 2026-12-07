'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const sizeOf = require('image-size');
const dns = require('dns').promises;
const net = require('net');
const WB = require('./public/js/shared.js');
const snapshot = require('./lib/snapshot.js');
const { AsyncLocalStorage } = require('async_hooks');
const zlib = require('zlib');

const PORT = +process.env.PORT || 4310;
const ROOT = __dirname;
const DATA = process.env.WB_DATA_DIR ? path.resolve(process.env.WB_DATA_DIR) : path.join(ROOT, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const BOARD_FILE = path.join(DATA, 'board.json');
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const HOST = process.env.HOST || '127.0.0.1';   // loopback by default; set HOST=0.0.0.0 only if you know why (see README "Exposing it")
const REQUIRE_VIEW_KEY = /^(1|true|yes|on)$/i.test(process.env.WB_REQUIRE_KEY_FOR_VIEW || '');   // also require the key to look at the board
fs.mkdirSync(DATA, { recursive: true });

/* ---------------- access key ----------------
 * Every write (REST POST/PATCH/PUT/DELETE, /api/ops, WebSocket edits) needs the key. Viewing is open unless WB_REQUIRE_KEY_FOR_VIEW=1.
 * Key = $WB_KEY, else the contents of $WB_KEY_FILE (default data/wb.key), else a random one generated on first run and saved there (mode 0600).
 * A client presents it as   X-WB-Key: <key>   or   Authorization: Bearer <key>   (REST),  ?key=<key> (page + WebSocket),  or the wb_key cookie
 * (set by opening  /?key=<key>  once in a browser). */
const KEY_FILE = process.env.WB_KEY_FILE || path.join(DATA, 'wb.key');
const { WB_KEY, KEY_SOURCE } = (() => {
  const fromEnv = String(process.env.WB_KEY || '').trim();
  if (fromEnv) {
    if (fromEnv.length < 8) { console.error('WB_KEY must be at least 8 characters.'); process.exit(1); }
    return { WB_KEY: fromEnv, KEY_SOURCE: 'WB_KEY environment variable' };
  }
  try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (k.length >= 8) return { WB_KEY: k, KEY_SOURCE: KEY_FILE }; } catch (e) { /* none yet */ }
  const k = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, k + '\n', { mode: 0o600 });
  return { WB_KEY: k, KEY_SOURCE: KEY_FILE + ' (generated on first run)' };
})();
const keyEq = (k) => { const a = Buffer.from(String(k || '')), b = Buffer.from(WB_KEY); return a.length === b.length && crypto.timingSafeEqual(a, b); };
function parseCookies(h) { const o = {}; String(h || '').split(';').forEach((c) => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
// -> { ok, via: 'header'|'bearer'|'query'|'cookie'|null }
function authOf(req, url, { allowQuery = false } = {}) {
  const h = req.headers;
  if (h['x-wb-key'] && keyEq(h['x-wb-key'])) return { ok: true, via: 'header' };
  const m = /^Bearer\s+(.+)$/i.exec(h['authorization'] || ''); if (m && keyEq(m[1].trim())) return { ok: true, via: 'bearer' };
  if (allowQuery && url && keyEq(url.searchParams.get('key'))) return { ok: true, via: 'query' };
  const c = parseCookies(h.cookie).wb_key; if (c && keyEq(c)) return { ok: true, via: 'cookie' };
  return { ok: false, via: null };
}
// cookie-authenticated requests must come from this site (CSRF / cross-site WebSocket hijack guard; the cookie is also SameSite=Strict)
function sameOrigin(req) { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch (e) { return false; } }
const keyCookie = (req) => `wb_key=${encodeURIComponent(WB_KEY)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
const KEY_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Whiteboard – key required</title>
<body style="font:16px system-ui;max-width:420px;margin:15vh auto;padding:0 20px"><h2>Whiteboard</h2><p>This board requires an access key to view.</p>
<form method="get" action="/"><input name="key" type="password" autofocus placeholder="access key" style="width:100%;padding:10px;font-size:16px;box-sizing:border-box"><button style="margin-top:10px;padding:10px 16px;font-size:16px">Open</button></form>
<p style="color:#666;font-size:13px">The key is printed in the server console and saved in data/wb.key.</p></body>`;
const MAX_EVENTS = 2000;
fs.mkdirSync(UPLOADS, { recursive: true });

/* ---------------- boards (multi-board) ----------------
 * 'default' = the original board, stored at data/board.json and served at '/' (unchanged).
 * Other boards: data/boards/<id>/board.json (+ meta.json), served at /b/<id>, API at /b/<id>/api/... (or ?board=<id> / X-Board header).
 * Every request / socket runs inside boardCtx with its board, and `state` below is a proxy to that board's state,
 * so all the existing board code works unchanged per board. */
const BOARDS_DIR = path.join(DATA, 'boards');
const VERSIONS_DIR = path.join(DATA, 'versions');
const TRASH_DIR = path.join(DATA, 'trash');
fs.mkdirSync(TRASH_DIR, { recursive: true });
const MAX_VERSIONS = +process.env.MAX_VERSIONS || 50;
const DEFAULT_BOARD = 'default';
const DEFAULT_BOARD_NAME = process.env.WB_MAIN_BOARD_NAME || 'Main board';
const BOARD_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const boardCtx = new AsyncLocalStorage();
const boards = new Map();   // id -> { id, file, state, saveTimer, webhookBuf, webhookTimer }
const boardFile = (id) => (id === DEFAULT_BOARD ? BOARD_FILE : path.join(BOARDS_DIR, id, 'board.json'));
const metaFile = (id) => path.join(BOARDS_DIR, id, 'meta.json');
function boardExists(id) { return id === DEFAULT_BOARD || (BOARD_ID_RE.test(String(id)) && fs.existsSync(metaFile(id))); }
function loadBoard(id) {
  if (boards.has(id)) return boards.get(id);
  if (!boardExists(id)) return null;
  const b = { id, file: boardFile(id), state: { objects: {}, seq: 0, events: [] }, saveTimer: null, webhookBuf: [], webhookTimer: null };
  try { const s = JSON.parse(fs.readFileSync(b.file, 'utf8')); b.state = Object.assign(b.state, s); } catch (e) { /* fresh */ }
  boards.set(id, b);
  return b;
}
const curBoard = () => boardCtx.getStore() || boards.get(DEFAULT_BOARD);
loadBoard(DEFAULT_BOARD);
const state = new Proxy({}, {
  get: (_, k) => curBoard().state[k],
  set: (_, k, v) => { curBoard().state[k] = v; return true; },
  has: (_, k) => k in curBoard().state,
  ownKeys: () => Reflect.ownKeys(curBoard().state),
  getOwnPropertyDescriptor: (_, k) => Object.getOwnPropertyDescriptor(curBoard().state, k),
});
function writeBoard(b) {
  clearTimeout(b.saveTimer); b.saveTimer = null; b.dirtySince = 0;
  fs.mkdirSync(path.dirname(b.file), { recursive: true });
  const tmp = b.file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ objects: b.state.objects, seq: b.state.seq, events: b.state.events.slice(-MAX_EVENTS) }));
  fs.renameSync(tmp, b.file);
}
// Debounced persistence: write 300 ms after the last change, but never later than MAX_SAVE_WAIT after the FIRST unsaved change
// (before: every op reset the 300 ms timer, so a continuous stream of ops could postpone the write indefinitely).
const MAX_SAVE_WAIT = +process.env.WB_MAX_SAVE_WAIT_MS || 1000;
function save() {
  const b = curBoard();
  clearTimeout(b.saveTimer);
  const now = Date.now();
  b.changedAt = now;
  if (!b.dirtySince) b.dirtySince = now;
  b.saveTimer = setTimeout(() => writeBoard(b), Math.max(0, Math.min(300, b.dirtySince + MAX_SAVE_WAIT - now)));
}
const allObjects = () => Object.values(state.objects).sort((a, b) => (a.z || 0) - (b.z || 0));
const genId = () => 'o_' + crypto.randomBytes(5).toString('hex');
const r2 = (v) => Math.round(v * 100) / 100;
/* Per-board lookup index (name -> ids, z extrema). Profiling showed maxZ() and resolveKey() (both O(n) scans through the state proxy)
 * were ~80% of server CPU, i.e. every create/patch cost O(board size). The index is rebuilt lazily when state.objects is replaced
 * (load / clear) and maintained incrementally at the only 4 mutation sites (opCreate, opUpdate, opDelete, opClear).
 * WB_IDX_CHECK=1 re-verifies it against a brute-force scan after every op (used by the tests). */
function idxOf() {
  const b = curBoard(), objs = b.state.objects;
  if (b.idx && b.idx.objs === objs) return b.idx;
  const idx = { objs, byName: new Map(), deps: new Map(), max: 0, min: 0, maxDirty: false, minDirty: false };
  for (const o of Object.values(objs)) idxAdd(idx, o);
  return (b.idx = idx);
}
function depAdd(idx, k, id) { if (k == null) return; let s = idx.deps.get(k); if (!s) idx.deps.set(k, (s = new Set())); s.add(id); }
function depDel(idx, k, id) { if (k == null) return; const s = idx.deps.get(k); if (s) { s.delete(id); if (!s.size) idx.deps.delete(k); } }
function idxAdd(idx, o) {
  depAdd(idx, o.fromId, o.id); depAdd(idx, o.toId, o.id);   // endpoint -> connectors bound to it
  if (o.name != null) { const a = idx.byName.get(o.name); if (a) a.push(o.id); else idx.byName.set(o.name, [o.id]); }
  const z = o.z || 0; if (z > idx.max) idx.max = z; if (z < idx.min) idx.min = z;
}
function idxRemove(idx, o) {
  depDel(idx, o.fromId, o.id); depDel(idx, o.toId, o.id);
  if (o.name != null) { const a = idx.byName.get(o.name); if (a) { const i = a.indexOf(o.id); if (i >= 0) a.splice(i, 1); if (!a.length) idx.byName.delete(o.name); } }
  const z = o.z || 0; if (z >= idx.max) idx.maxDirty = true; if (z <= idx.min) idx.minDirty = true;
}
function idxReplace(idx, old, nw) { if (old && old.name === nw.name && (old.z || 0) === (nw.z || 0) && old.fromId === nw.fromId && old.toId === nw.toId) return; if (old) idxRemove(idx, old); idxAdd(idx, nw); }
function idxCheck(where) {
  if (!process.env.WB_IDX_CHECK) return;
  const objs = curBoard().state.objects, idx = idxOf();
  let mx = 0, mn = 0, names = 0; const names2 = new Map();
  for (const o of Object.values(objs)) { mx = Math.max(mx, o.z || 0); mn = Math.min(mn, o.z || 0); if (o.name != null) { names++; (names2.get(o.name) || names2.set(o.name, []).get(o.name)).push(o.id); } }
  let n1 = 0; for (const a of idx.byName.values()) n1 += a.length;
  const bad = [];
  if (maxZ() !== mx) bad.push(`maxZ ${maxZ()} != ${mx}`); if (minZ() !== mn) bad.push(`minZ ${minZ()} != ${mn}`);
  if (n1 !== names) bad.push(`name count ${n1} != ${names}`);
  for (const [nm, ids] of names2) { const a = idx.byName.get(nm) || []; if (a.slice().sort().join() !== ids.slice().sort().join()) bad.push('name ' + nm); }
  { let d1 = 0; for (const s of idx.deps.values()) d1 += s.size; let d2 = 0; for (const o of Object.values(objs)) { if (o.fromId != null) d2++; if (o.toId != null) d2++; }
    let dd = 0; for (const o of Object.values(objs)) { if (o.fromId != null && !(idx.deps.get(o.fromId) || new Set()).has(o.id)) dd++; if (o.toId != null && !(idx.deps.get(o.toId) || new Set()).has(o.id)) dd++; }
    if (dd) bad.push('deps missing ' + dd); if (d1 > d2) bad.push(`deps extra ${d1} > ${d2}`); }
  if (bad.length) { console.error('IDX MISMATCH after', where, bad.slice(0, 5)); process.exitCode = 3; }
}
const maxZ = () => { const idx = idxOf(); if (idx.maxDirty) { let m = 0; for (const o of Object.values(idx.objs)) if ((o.z || 0) > m) m = o.z || 0; idx.max = m; idx.maxDirty = false; } return idx.max; };
const minZ = () => { const idx = idxOf(); if (idx.minDirty) { let m = 0; for (const o of Object.values(idx.objs)) if ((o.z || 0) < m) m = o.z || 0; idx.min = m; idx.minDirty = false; } return idx.min; };
function resolveKey(key) {
  const objs = state.objects;
  if (objs[key]) return objs[key];
  const ids = idxOf().byName.get(key);
  if (!ids || !ids.length) return null;
  if (ids.length === 1) return objs[ids[0]] || null;
  return Object.values(objs).find((o) => o.name === key) || null;   // duplicate names: keep the original "first in board order" rule
}
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

/* ---------------- images ---------------- */
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/avif': 'avif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v',
  // flip book audio track (timeline v1)
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'oga', 'audio/webm': 'weba' };
function storeImage(buf, mime) {
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
  let ext = EXT[mime];
  if (!ext) { try { ext = sizeOf(buf).type; } catch (e) { ext = 'png'; } }
  if (ext === 'jpeg') ext = 'jpg';
  const name = `${hash}.${ext}`;
  const p = path.join(UPLOADS, name);
  if (!fs.existsSync(p)) fs.writeFileSync(p, buf);
  return '/uploads/' + name;
}
/* Server-side URL fetches (image/video `src` given as a URL) refuse private / loopback / link-local targets, so a client holding the key can't use the
 * server to poke at your LAN or cloud-metadata endpoints. Set WB_ALLOW_PRIVATE_FETCH=1 to allow them. Redirects are followed manually and re-checked. */
const ALLOW_PRIVATE_FETCH = /^(1|true|yes|on)$/i.test(process.env.WB_ALLOW_PRIVATE_FETCH || '');
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) { const [a, b] = ip.split('.').map(Number); return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  if (net.isIPv6(ip)) { const l = ip.toLowerCase(); if (l === '::1' || l === '::') return true; const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l); if (m) return isPrivateIp(m[1]); return /^f[cd]/.test(l) || /^fe[89ab]/.test(l); }
  return true;
}
async function guardedFetch(u, opts) {
  for (let hop = 0; hop < 6; hop++) {
    const url = new URL(u);
    if (!/^https?:$/.test(url.protocol)) throw new Error('only http(s) URLs are allowed');
    if (!ALLOW_PRIVATE_FETCH) {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
      if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('URL points at a private/loopback address (set WB_ALLOW_PRIVATE_FETCH=1 to allow)');
    }
    const r = await fetch(url, Object.assign({}, opts, { redirect: 'manual' }));
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), url).href; continue; }
    return r;
  }
  throw new Error('too many redirects');
}
async function localizeSrc(src) {
  if (!src || typeof src !== 'string') throw new HttpErr(400, 'image needs src (http(s) URL, data: URL, or base64)');
  if (src.startsWith('/uploads/')) return { src, file: path.join(UPLOADS, path.basename(src)) };
  if (src.startsWith('data:')) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(src);
    if (!m) throw new HttpErr(400, 'bad data URL');
    const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
    const s = storeImage(buf, m[1]); return { src: s, file: path.join(UPLOADS, path.basename(s)) };
  }
  if (/^https?:\/\//i.test(src)) {
    let res;
    try {
      res = await guardedFetch(src, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', Accept: 'image/*,*/*' }, signal: AbortSignal.timeout(20000) });
    } catch (e) { throw new HttpErr(400, 'could not fetch image URL: ' + e.message); }
    if (!res.ok) throw new HttpErr(400, `image URL returned HTTP ${res.status}`);
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim();
    const buf = Buffer.from(await res.arrayBuffer());
    if (!mime.startsWith('image/')) { try { sizeOf(buf); } catch (e) { throw new HttpErr(400, `URL is not an image (content-type ${mime})`); } }
    const s = storeImage(buf, mime); return { src: s, file: path.join(UPLOADS, path.basename(s)) };
  }
  // bare base64
  if (/^[A-Za-z0-9+/=\s]+$/.test(src) && src.length > 100) { const s = storeImage(Buffer.from(src, 'base64')); return { src: s, file: path.join(UPLOADS, path.basename(s)) }; }
  throw new HttpErr(400, 'unsupported image src');
}

/* ---------------- normalization ---------------- */
const TYPE_ALIAS = { rectangle: 'rect', square: 'rect', box: 'rect', circle: 'ellipse', oval: 'ellipse', textbox: 'text', label: 'text',
  freehand: 'path', pen: 'path', stroke: 'path', polyline: 'path', connector: 'arrow', img: 'image', picture: 'image', youtube: 'video', movie: 'video', player: 'video', flipbookplayer: 'flipbook', flip: 'flipbook' };
function aliases(p, type) {
  const map = { width: 'w', height: 'h', angle: 'rotation', left: 'x', top: 'y', strokeColor: 'stroke', fillColor: 'fill', from: 'fromId', to: 'toId', url: 'src', backgroundColor: 'bg' };
  for (const [a, b] of Object.entries(map)) if (p[a] !== undefined && p[b] === undefined) { p[b] = p[a]; delete p[a]; }
  if (p.color !== undefined) { if (type === 'text') { if (p.fill === undefined) p.fill = p.color; } else if (p.stroke === undefined) p.stroke = p.color; delete p.color; }
  if (p.base64 !== undefined && p.src === undefined) { p.src = p.base64; delete p.base64; }
  if (p.tags !== undefined && !Array.isArray(p.tags)) p.tags = String(p.tags).split(',').map((s) => s.trim()).filter(Boolean);
  for (const k of ['x', 'y', 'w', 'h', 'rotation', 'x1', 'y1', 'x2', 'y2', 'fontSize', 'strokeWidth', 'opacity', 'radius', 'dx', 'dy']) if (p[k] !== undefined && p[k] !== null) {
    const n = Number(p[k]); if (!isFinite(n)) throw new HttpErr(400, `${k} must be a number`); p[k] = n;
  }
  return p;
}
function normPoints(pts) {
  if (!Array.isArray(pts) || !pts.length) throw new HttpErr(400, 'path needs points: [[x,y],...]');
  let flat = pts;
  if (typeof pts[0] === 'number') { flat = []; for (let i = 0; i + 1 < pts.length; i += 2) flat.push([pts[i], pts[i + 1]]); }
  return flat.map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p.x), Number(p.y)])).filter((p) => isFinite(p[0]) && isFinite(p[1]));
}
// optional freehand simplification (Ramer–Douglas–Peucker). tol = max deviation in board units; endpoints always kept. Opt-in: {simplify: 0.3}
function simplifyPts(pts, tol) {
  tol = +tol;
  if (!(tol > 0) || pts.length < 3) return pts;
  const t2 = tol * tol, keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]];
  keep[0] = keep[pts.length - 1] = 1;
  while (stack.length) {
    const [a, b] = stack.pop(); const ax = pts[a][0], ay = pts[a][1], dx = pts[b][0] - ax, dy = pts[b][1] - ay, l2 = dx * dx + dy * dy;
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0], py = pts[i][1];
      let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = px - (ax + t * dx), ey = py - (ay + t * dy), d2 = ex * ex + ey * ey;
      if (d2 > md) { md = d2; mi = i; }
    }
    if (mi > 0 && md > t2) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
function setPathFromAbsPoints(o, abs) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const [x, y] of abs) { minx = Math.min(minx, x); miny = Math.min(miny, y); maxx = Math.max(maxx, x); maxy = Math.max(maxy, y); }
  o.baseW = r2(Math.max(1, maxx - minx)); o.baseH = r2(Math.max(1, maxy - miny));
  o.points = abs.map(([x, y]) => [r2(x - minx), r2(y - miny)]);
  o.x = r2(minx); o.y = r2(miny); o.w = o.baseW; o.h = o.baseH; o.rotation = o.rotation || 0;
}
function setLineBox(o) { Object.assign(o, WB.lineBox(o)); o.rotation = 0; }
function textBox(o) {
  if (o.w == null) {
    const longest = String(o.text).split('\n').reduce((m, l) => Math.max(m, l.length), 1);
    o.w = r2(Math.max(20, longest * (o.fontSize || 24) * 0.62 + 8));
  }
  if (o.h == null) o.h = WB.estimateTextHeight(o);
}

function setVideoSource(o, src) {
  if (src && typeof src === 'object') src = src.url || src.src;
  const v = WB.parseVideo(src);
  if (!v) throw new HttpErr(400, `unsupported video URL '${String(src || '').slice(0, 200)}'. Use a YouTube (watch / youtu.be / shorts) or Vimeo link, a direct .mp4/.webm/.ogg/.mov URL, or an uploaded file (/uploads/...). Sites like Netflix/Disney+/Prime don't allow embedding.`);
  o.src = String(src).trim(); o.provider = v.provider;
  if (v.videoId) o.videoId = v.videoId; else delete o.videoId;
  if (v.hash) o.hash = v.hash; else delete o.hash;
  if (v.start) o.start = v.start; else delete o.start;
}
// flip book frames: [{x,y,w,h}] | ids/names of objects (their box is used) ; or input.framesFromTag = tag (rects with that tag, left->right, top->bottom)
function normFrames(input) {
  let fr = input.frames;
  if ((!Array.isArray(fr) || !fr.length) && input.framesFromTag) {
    fr = Object.values(state.objects).filter((o) => o.type === 'rect' && (o.tags || []).includes(String(input.framesFromTag)))
      .sort((a, b) => (Math.abs(a.y - b.y) > 20 ? a.y - b.y : a.x - b.x));
  }
  if (!Array.isArray(fr)) throw new HttpErr(400, 'flipbook needs frames: [{x,y,w,h},...] (or ids/names of frame rects, or framesFromTag)');
  return fr.map((f) => {
    if (typeof f === 'string') { const o = resolveKey(f); if (!o) throw new HttpErr(400, `frame '${f}' not found`); f = WB.box(o); }
    const r = { x: Number(f.x), y: Number(f.y), w: Number(f.w ?? f.width), h: Number(f.h ?? f.height) };
    if (![r.x, r.y, r.w, r.h].every(isFinite) || r.w <= 0 || r.h <= 0) throw new HttpErr(400, 'each flipbook frame needs numeric x,y,w,h (w,h > 0)');
    const out = { x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h) };
    if (typeof f === 'object' && f.hold != null && WB.flipHold(f) > 1) out.hold = WB.flipHold(f);   // exposure length (ticks)
    return out;
  });
}
const clampSpeed = (v) => { const x = Number(v); return isFinite(x) && x > 0 ? Math.round(Math.max(0.25, Math.min(2, x)) * 100) / 100 : 1; };
// animation-tool props on a flip book (onion skin, reference layer, frame notes); sanitized, never required
function normAnimProps(n) {
  if (n.speed != null) { n.speed = clampSpeed(n.speed); if (n.speed === 1) delete n.speed; }
  if (n.onion != null) {
    const q = typeof n.onion === 'object' ? n.onion : {}, k = (v, d) => Math.max(0, Math.min(3, Math.round(v == null ? d : Number(v) || 0)));
    n.onion = { on: !!q.on, before: k(q.before, 1), after: k(q.after, 1), opacity: Math.max(0.05, Math.min(1, Number(q.opacity) || 0.5)) };
  }
  if (n.ref != null) {
    const q = typeof n.ref === 'object' ? n.ref : null;
    if (!q || !(q.src || (Array.isArray(q.images) && q.images.length))) delete n.ref;
    else {
      const r = { on: q.on !== false, opacity: Math.max(0.05, Math.min(1, Number(q.opacity) || 0.3)), offset: Number(q.offset) || 0 };
      if (q.kind === 'images' || (!q.src && Array.isArray(q.images))) { r.kind = 'images'; r.images = q.images.map((x) => String(x).slice(0, 2000)).filter(Boolean).slice(0, 2000); }
      else { r.kind = 'video'; r.src = String(q.src).slice(0, 2000); }
      n.ref = r;
    }
  }
  if (n.audio != null) {   // audio track laid against the timeline: audio time = tick / fps - offset (s); played at speed×
    const q = typeof n.audio === 'object' ? n.audio : null;
    if (!q || !q.src) delete n.audio;
    else {
      const a = { src: String(q.src).slice(0, 2000), offset: Math.round(Math.max(-3600, Math.min(3600, Number(q.offset) || 0)) * 1000) / 1000,
        volume: Math.round(Math.max(0, Math.min(1, q.volume == null ? 1 : Number(q.volume) || 0)) * 100) / 100, muted: !!q.muted };
      if (q.name) a.name = String(q.name).slice(0, 200);
      if (q.dur != null && isFinite(+q.dur) && +q.dur > 0) a.dur = Math.round(+q.dur * 1000) / 1000;
      n.audio = a;
    }
  }
  if (n.layers != null) {   // layers v1: [{id, name, base?, visible?, locked?, opacity?, hold?, holdFrom?}] bottom → top
    const seen = new Set(), L = (Array.isArray(n.layers) ? n.layers : []).filter((q) => q && typeof q === 'object').slice(0, 32).map((q) => {
      let id = String(q.id || ('L' + crypto.randomBytes(4).toString('hex'))).replace(/[^\w-]/g, '').slice(0, 40) || 'L' + crypto.randomBytes(4).toString('hex');
      while (seen.has(id)) id += 'x'; seen.add(id);
      const l = { id, name: String(q.name || 'Layer').trim().slice(0, 60) || 'Layer' };
      if (q.base) l.base = true;
      if (q.visible === false) l.visible = false;
      if (q.locked) l.locked = true;
      if (q.opacity != null && isFinite(+q.opacity) && +q.opacity < 1) l.opacity = Math.round(Math.max(0, +q.opacity) * 100) / 100;
      if (q.hold) { l.hold = true; if (q.holdFrom) l.holdFrom = String(q.holdFrom).slice(0, 80); }
      return l;
    });
    if (!L.length) { delete n.layers; delete n.layerActive; }
    else {
      const b = L.filter((l) => l.base); if (b.length !== 1) { L.forEach((l) => delete l.base); L[0].base = true; }
      n.layers = L;
      if (!L.some((l) => l.id === n.layerActive)) n.layerActive = (L.find((l) => l.base) || L[0]).id;
    }
  } else if (n.layerActive != null) delete n.layerActive;
  if (n.notes != null) {
    n.notes = (Array.isArray(n.notes) ? n.notes : []).filter((q) => q && q.fr && String(q.text || '').trim()).slice(0, 500).map((q) => ({
      id: String(q.id || ('n' + crypto.randomBytes(4).toString('hex'))).slice(0, 40), fr: { x: r2(+q.fr.x || 0), y: r2(+q.fr.y || 0), w: r2(+q.fr.w || 0), h: r2(+q.fr.h || 0) },
      text: String(q.text).trim().slice(0, 2000), by: String(q.by || '').slice(0, 80), at: String(q.at || new Date().toISOString()).slice(0, 40) }));
  }
}
const clampFps = (v) => Math.max(WB.FLIP_FPS_MIN, Math.min(WB.FLIP_FPS_MAX, Math.round(Number(v) || 10)));
async function normalizeNew(input, actor) {
  if (!input || typeof input !== 'object') throw new HttpErr(400, 'object expected');
  const o = Object.assign({}, input); delete o.animate;
  const simplifyTol = +o.simplify || 0; delete o.simplify;   // request option, never stored
  o.type = TYPE_ALIAS[o.type] || o.type;
  if (!WB.TYPES.includes(o.type)) throw new HttpErr(400, `unknown type '${input.type}'. types: ${WB.TYPES.join(', ')}`);
  aliases(o, o.type);
  o.id = o.id != null ? String(o.id) : genId();
  if (state.objects[o.id]) throw new HttpErr(409, `id '${o.id}' already exists`);
  o.rotation = o.rotation || 0;
  o.opacity = o.opacity == null ? 1 : o.opacity;
  o.locked = !!o.locked;
  o.tags = o.tags || [];
  if (o.z == null || typeof o.z !== 'number') o.z = maxZ() + 1;
  switch (o.type) {
    case 'rect': case 'ellipse':
      if (o.type === 'ellipse' && input.cx != null && input.rx != null) { o.w = 2 * input.rx; o.h = 2 * (input.ry ?? input.rx); o.x = input.cx - o.w / 2; o.y = input.cy - o.h / 2; delete o.cx; delete o.cy; delete o.rx; delete o.ry; }
      o.x = o.x || 0; o.y = o.y || 0; o.w = o.w ?? 100; o.h = o.h ?? 100;
      o.stroke = o.stroke === undefined ? '#222222' : o.stroke; o.strokeWidth = o.strokeWidth ?? 2; o.fill = o.fill ?? 'transparent';
      break;
    case 'path': {
      let pts = normPoints(o.points);
      if (o.baseW > 0 && o.baseH > 0 && !o.relative) {
        // already canonical (local points + base size), e.g. from the UI / undo / duplicate
        o.points = pts; o.x = o.x || 0; o.y = o.y || 0; o.w = o.w ?? o.baseW; o.h = o.h ?? o.baseH;
      } else {
        if (o.relative) pts = pts.map(([x, y]) => [x + (o.x || 0), y + (o.y || 0)]);
        delete o.relative; delete o.w; delete o.h; delete o.baseW; delete o.baseH;
        setPathFromAbsPoints(o, simplifyTol ? simplifyPts(pts, simplifyTol) : pts);
      }
      o.stroke = o.stroke || '#222222'; o.strokeWidth = o.strokeWidth ?? 3; o.fill = o.fill ?? 'none';
      break;
    }
    case 'line': case 'arrow': {
      if (Array.isArray(o.points) && o.points.length >= 2) { const p = normPoints(o.points); [o.x1, o.y1] = p[0]; [o.x2, o.y2] = p[p.length - 1]; delete o.points; }
      o.stroke = o.stroke || '#222222'; o.strokeWidth = o.strokeWidth ?? 3;
      if (o.type === 'arrow') o.headEnd = o.headEnd !== false; else o.headEnd = !!o.headEnd;
      o.headStart = !!o.headStart;
      o.fromId = o.fromId ? (resolveKey(o.fromId) || {}).id || o.fromId : null;
      o.toId = o.toId ? (resolveKey(o.toId) || {}).id || o.toId : null;
      if (o.x1 == null) o.x1 = o.x || 0; if (o.y1 == null) o.y1 = o.y || 0;
      if (o.x2 == null) o.x2 = o.x1 + (o.w || 100); if (o.y2 == null) o.y2 = o.y1 + (o.h || 0);
      const e = WB.resolveConnector(o, (id) => state.objects[id]); if (e) Object.assign(o, e);
      setLineBox(o);
      break;
    }
    case 'text':
      o.text = o.text == null ? 'Text' : String(o.text);
      o.fontSize = o.fontSize || 24; o.fill = o.fill || '#222222'; o.fontFamily = o.fontFamily || WB.DEFAULT_FONT;
      o.textAlign = o.textAlign || 'left'; o.x = o.x || 0; o.y = o.y || 0;
      textBox(o);
      break;
    case 'image': {
      const { src, file } = await localizeSrc(o.src);
      if (o.src !== src && /^https?:/.test(o.src)) o.origSrc = o.src;
      o.src = src;
      let nat = { width: 200, height: 150 };
      try { nat = sizeOf(fs.readFileSync(file)); } catch (e) { }
      o.naturalW = nat.width; o.naturalH = nat.height;
      if (o.w == null && o.h == null) { const k = Math.min(1, 600 / Math.max(nat.width, nat.height)); o.w = r2(nat.width * k); o.h = r2(nat.height * k); }
      else if (o.w == null) o.w = r2(o.h * nat.width / nat.height);
      else if (o.h == null) o.h = r2(o.w * nat.height / nat.width);
      o.x = o.x || 0; o.y = o.y || 0;
      break;
    }
    case 'flipbook': {
      o.frames = normFrames(input); delete o.framesFromTag;
      o.w = o.w ?? 360; o.h = o.h ?? 520; o.x = o.x || 0; o.y = o.y || 0; o.rotation = 0;
      o.fps = clampFps(o.fps ?? 10); o.loop = o.loop !== false; normAnimProps(o);
      // keep a supplied state (undo / duplicate), re-anchored to the server clock
      const cur = o.frames.length ? WB.flipbookFrame(Object.assign({}, o, { fbAt: +input.fbAt || Date.now() }), Date.now()) : 0;
      o.frame = Math.max(0, Math.min(Math.max(0, o.frames.length - 1), cur)); o.playing = !!o.playing && o.frames.length > 0; o.fbAt = Date.now();
      break;
    }
    case 'video': {
      setVideoSource(o, o.src);
      o.w = o.w ?? 640; o.h = o.h ?? Math.round(o.w * 9 / 16) + WB.VIDEO_BAR;
      o.x = o.x || 0; o.y = o.y || 0; o.rotation = 0;
      // keep a supplied playback state (undo / duplicate), re-anchored to the server clock
      const pb = input.playback && typeof input.playback === 'object' ? input.playback : null;
      o.playback = pb ? { playing: !!pb.playing, t: r2(WB.videoTime(pb, Date.now())), rate: +pb.rate || 1, updatedAt: Date.now() }
        : { playing: false, t: o.start || 0, rate: 1, updatedAt: Date.now() };
      break;
    }
  }
  const now = new Date().toISOString();
  o.createdBy = actor.name; o.createdAt = now; o.updatedBy = actor.name; o.updatedAt = now;
  return o;
}

const IMMUTABLE = new Set(['id', 'type', 'createdAt', 'createdBy', 'animate', 'baseW', 'baseH', 'naturalW', 'naturalH']);
async function applyPatch(o, patchIn, actor) {
  const p = aliases(Object.assign({}, patchIn), o.type);
  const simplifyTol = +p.simplify || 0; delete p.simplify;
  for (const k of IMMUTABLE) delete p[k];
  const n = Object.assign({}, o);
  if (p.dx != null || p.dy != null) {
    if (WB.isLine(o)) { p.x = (p.x ?? o.x) + (p.dx || 0); p.y = (p.y ?? o.y) + (p.dy || 0); }
    else { p.x = (p.x ?? o.x) + (p.dx || 0); p.y = (p.y ?? o.y) + (p.dy || 0); }
  }
  delete p.dx; delete p.dy;
  if (p.z === 'front' || p.z === 'top') p.z = maxZ() + 1;
  else if (p.z === 'back' || p.z === 'bottom') p.z = minZ() - 1;
  else if (p.z != null) p.z = Number(p.z);
  if (WB.isLine(o)) {
    const hasEnds = ['x1', 'y1', 'x2', 'y2'].some((k) => p[k] != null);
    if (Array.isArray(p.points) && p.points.length >= 2) { const q = normPoints(p.points); [p.x1, p.y1] = q[0]; [p.x2, p.y2] = q[q.length - 1]; }
    delete p.points;
    if (!hasEnds && (p.x != null || p.y != null)) {
      const ddx = (p.x ?? o.x) - o.x, ddy = (p.y ?? o.y) - o.y;
      p.x1 = o.x1 + ddx; p.x2 = o.x2 + ddx; p.y1 = o.y1 + ddy; p.y2 = o.y2 + ddy;
      // moving a connector by hand detaches it
      if (p.fromId === undefined) p.fromId = null; if (p.toId === undefined) p.toId = null;
    }
    delete p.x; delete p.y; delete p.w; delete p.h; delete p.rotation;
    for (const k of ['fromId', 'toId']) if (p[k]) p[k] = (resolveKey(p[k]) || {}).id || p[k];
  }
  if (o.type === 'path' && p.points) {
    let pts = normPoints(p.points);
    if (p.relative) pts = pts.map(([x, y]) => [x + (p.x ?? o.x), y + (p.y ?? o.y)]);
    delete p.relative; Object.assign(n, p); setPathFromAbsPoints(n, simplifyTol ? simplifyPts(pts, simplifyTol) : pts);
  } else Object.assign(n, p);
  if (p.layer === null || p.layer === '') delete n.layer;   // layers v1: back to the base layer
  if (o.type === 'image' && p.src && p.src !== o.src) {
    const { src, file } = await localizeSrc(p.src);
    if (/^https?:/.test(p.src)) n.origSrc = p.src;
    n.src = src;
    try { const nat = sizeOf(fs.readFileSync(file)); n.naturalW = nat.width; n.naturalH = nat.height; if (p.h == null && p.w == null) n.h = r2(n.w * nat.height / nat.width); } catch (e) { }
  }
  if (o.type === 'flipbook') {
    n.rotation = 0;
    if (p.frames !== undefined) n.frames = normFrames({ frames: p.frames });
    for (const k of ['speed', 'onion', 'ref', 'notes', 'audio', 'layers']) if (p[k] === null) delete n[k];
    normAnimProps(n);
    const touch = ['frame', 'playing', 'fps', 'loop', 'frames', 'speed'].some((k) => p[k] !== undefined);
    n.fbAt = o.fbAt;
    if (touch) {   // re-anchor the shared clock at "now"
      const now = Date.now(), cur = WB.flipbookFrame(o, now), len = n.frames.length;
      n.fps = clampFps(n.fps); n.loop = n.loop !== false; n.playing = !!n.playing && len > 0;
      n.frame = Math.max(0, Math.min(Math.max(0, len - 1), Math.round(p.frame !== undefined ? Number(p.frame) || 0 : cur)));
      n.fbAt = now;
    }
  }
  if (o.type === 'video') {
    n.playback = o.playback; n.rotation = 0;   // playback only changes via the video controls (POST /api/video/:id/...)
    if (p.src && p.src !== o.src) { setVideoSource(n, p.src); n.playback = { playing: false, t: n.start || 0, rate: 1, updatedAt: Date.now() }; }
  }
  if (WB.isLine(n)) { const e = WB.resolveConnector(n, (id) => state.objects[id]); if (e) Object.assign(n, e); setLineBox(n); }
  if (o.type === 'text' && p.h == null && (p.text != null || p.fontSize != null || p.w != null)) { n.text = String(n.text); n.h = WB.estimateTextHeight(n); }
  if (n.tags && !Array.isArray(n.tags)) n.tags = [];
  n.updatedBy = actor.name; n.updatedAt = new Date().toISOString();
  return n;
}
// recompute connectors attached to changed ids
function dependentConnectors(changedIds) {
  const out = [], seen = new Set(), idx = idxOf();
  for (const cid of changedIds) {
    const ds = idx.deps.get(cid); if (!ds) continue;
    for (const id of ds) {
      if (seen.has(id)) continue; seen.add(id);
      const o = state.objects[id];
      if (!o || !WB.isLine(o)) continue;
      const e = WB.resolveConnector(o, (i) => state.objects[i]);
      if (e) { Object.assign(o, e); setLineBox(o); out.push(o); }
    }
  }
  return out;
}

/* ---------------- events / broadcast ---------------- */
const clients = new Map(); // ws -> {id,name,kind,viewport,cursor}
function broadcast(msg, exceptWs) {
  const s = JSON.stringify(msg), bid = curBoard().id;
  for (const [ws, info] of clients) if (info.board === bid && ws !== exceptWs && ws.readyState === 1) ws.send(s);
}
function summarize(o) {
  const s = { id: o.id, type: o.type };
  if (o.name) s.name = o.name;
  return s;
}
function trimVal(k, v) {
  if (k === 'points') return `[${(v || []).length} points]`;
  if (k === 'src' && typeof v === 'string' && v.length > 200) return v.slice(0, 200) + '…';
  return v;
}
function logEvent(actor, action, o, changes) {
  const ev = { seq: state.seq, ts: new Date().toISOString(), actor: actor.name, kind: actor.kind, action };
  if (o) Object.assign(ev, summarize(o));
  if (changes) { ev.changes = {}; for (const [k, v] of Object.entries(changes)) ev.changes[k] = trimVal(k, v); }
  if (action === 'create' && o) { ev.geom = { x: o.x, y: o.y, w: o.w, h: o.h }; if (o.text != null) ev.text = String(o.text).slice(0, 200); }
  state.events.push(ev);
  if (state.events.length > MAX_EVENTS * 1.2) state.events = state.events.slice(-MAX_EVENTS);
  if (WEBHOOK_URL && actor.kind === 'human') {
    const b = curBoard();
    b.webhookBuf.push(ev); clearTimeout(b.webhookTimer);
    b.webhookTimer = setTimeout(() => flushWebhook(b), 1500);
  }
}
function flushWebhook(b) {
  const evs = b.webhookBuf; b.webhookBuf = [];
  if (!evs.length) return;
  const counts = {}; evs.forEach((e) => (counts[e.action] = (counts[e.action] || 0) + 1));
  const body = { board: b.id === DEFAULT_BOARD ? 'whiteboard' : 'whiteboard:' + b.id, seq: b.state.seq, fromSeq: evs[0].seq, toSeq: evs[evs.length - 1].seq, actors: [...new Set(evs.map((e) => e.actor))], counts,
    summary: Object.entries(counts).map(([a, c]) => `${c} ${a}`).join(', '), events: evs.slice(-50) };
  fetch(WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })
    .catch((e) => console.error('webhook failed', e.message));
}

/* ---------------- operations (shared by REST + WS) ---------------- */
async function opCreate(inputs, actor, origin) {
  const created = [];
  try {
    for (const inp of inputs) {
      const o = await normalizeNew(inp, actor);
      state.objects[o.id] = o; idxAdd(idxOf(), o); created.push(o);   // added one by one so later items (connectors) can reference earlier names
    }
  } catch (e) {   // all-or-nothing: previously a failure half-way left the earlier objects in state but never broadcast / saved
    const idx = idxOf(); for (const o of created) { delete state.objects[o.id]; idxRemove(idx, o); }
    throw e;
  }
  state.seq++;
  created.forEach((o) => logEvent(actor, 'create', o));
  broadcast({ t: 'op', seq: state.seq, origin, actor, op: { kind: 'create', objects: created } });
  save(); idxCheck('create');
  return created;
}
async function opUpdate(patches, actor, origin, animate) {
  // Patches apply strictly in order and each is committed before the next is read (same result as N separate PATCH calls:
  // a later patch sees earlier moves/renames, and a connector patched after its endpoint moved is resolved against the new position).
  // All-or-nothing: if any patch fails, everything applied so far in this call is rolled back.
  const updated = [];
  const changes = [];
  const undo = [], depIds = new Set();
  const idx = idxOf();
  try {
    for (const pt of patches) {
      const key = pt.id; const o = key != null && resolveKey(String(key));
      if (!o) throw new HttpErr(404, `object '${key}' not found`);
      const n = await applyPatch(o, pt, actor);
      const diff = {};
      for (const k of Object.keys(n)) if (!['updatedAt', 'updatedBy'].includes(k) && JSON.stringify(n[k]) !== JSON.stringify(o[k])) diff[k] = n[k];
      state.objects[n.id] = n; idxReplace(idx, o, n); undo.push([o, n]);
      for (const d of dependentConnectors([n.id])) depIds.add(d.id);   // connectors follow their endpoint immediately (a later patch in this call sees the new geometry)
      updated.push(n); changes.push(diff);
    }
  } catch (e) {
    for (let i = undo.length - 1; i >= 0; i--) { const [o, n] = undo[i]; state.objects[o.id] = o; idxReplace(idx, n, o); }
    dependentConnectors(undo.map(([o]) => o.id));   // connectors back to the restored endpoints
    throw e;
  }
  const ids = [...new Set(updated.map((o) => o.id))];
  const idSet = new Set(ids); const deps = [...depIds].filter((id) => !idSet.has(id)).map((id) => state.objects[id]).filter(Boolean);
  const finalOf = ids.map((id) => state.objects[id]);   // last state of each touched object (one entry per id in the broadcast)
  state.seq++;
  updated.forEach((n, i) => { if (Object.keys(changes[i]).length) logEvent(actor, 'update', n, changes[i]); });
  const anim = animate && animate.durationMs ? { durationMs: Math.min(30000, Math.max(0, +animate.durationMs || 0)), easing: animate.easing || 'easeInOut' } : null;
  broadcast({ t: 'op', seq: state.seq, origin, actor, op: { kind: 'update', objects: finalOf.concat(deps), animate: anim } });
  save(); idxCheck('update');
  return updated.map((o) => state.objects[o.id]);   // one entry per patch, in order, showing the final state
}
function opDelete(keys, actor, origin) {
  const ids = [], gone = [];
  const idx = idxOf();
  for (const k of keys) { const o = resolveKey(String(k)); if (o) { ids.push(o.id); gone.push(o); delete state.objects[o.id]; idxRemove(idx, o); } }
  if (!ids.length) return [];
  state.seq++;
  gone.forEach((o) => logEvent(actor, 'delete', o));
  broadcast({ t: 'op', seq: state.seq, origin, actor, op: { kind: 'delete', ids } });
  save(); idxCheck('delete');
  return ids;
}
function opClear(actor, origin) {
  const n = Object.keys(state.objects).length;
  state.objects = {};
  state.seq++;
  logEvent(actor, 'clear', null, { removed: n });
  broadcast({ t: 'op', seq: state.seq, origin, actor, op: { kind: 'clear' } });
  save(); idxCheck('clear');
  return n;
}
// shared video playback: server holds {playing, t, rate, updatedAt(ms)} per video; everyone gets {t:'video'} broadcasts
const VIDEO_ACTIONS = { play: 1, pause: 1, seek: 1, rate: 1, toggle: 1, stop: 1 };
function opVideo(key, action, args, actor, origin) {
  const o = key != null && resolveKey(String(key));
  if (!o) throw new HttpErr(404, `object '${key}' not found`);
  if (o.type !== 'video') throw new HttpErr(400, `object '${key}' is a ${o.type}, not a video`);
  if (!VIDEO_ACTIONS[action]) throw new HttpErr(400, `unknown video action '${action}' (play, pause, toggle, seek, rate, stop)`);
  args = args || {};
  const now = Date.now();
  const pb = o.playback || { playing: false, t: 0, rate: 1, updatedAt: now };
  const cur = WB.videoTime(pb, now);
  const num = (v) => (v == null || v === '' ? null : Number(v));
  let t = num(args.time ?? args.seconds ?? args.t);
  if (t != null && !isFinite(t)) throw new HttpErr(400, 'time must be a number of seconds');
  let playing = pb.playing, rate = pb.rate || 1;
  if (action === 'toggle') action = pb.playing ? 'pause' : 'play';
  if (action === 'play') playing = true;
  else if (action === 'pause') playing = false;
  else if (action === 'stop') { playing = false; t = 0; }
  else if (action === 'seek') { if (t == null) throw new HttpErr(400, 'seek needs time (seconds)'); if (args.playing != null) playing = !!args.playing; }
  else if (action === 'rate') { const r = num(args.rate); if (!(r > 0 && r <= 16)) throw new HttpErr(400, 'rate must be > 0 (e.g. 0.5, 1, 1.5, 2)'); rate = r; }
  if (t == null) t = cur;
  o.playback = { playing, t: Math.round(Math.max(0, t) * 1000) / 1000, rate, updatedAt: now, by: actor.name, action };
  state.seq++;
  logEvent(actor, 'video', o, { action, t: o.playback.t, playing, rate });
  broadcast({ t: 'video', seq: state.seq, id: o.id, playback: o.playback, now, origin, actor });
  save();
  return o;
}
// shared flip book playback: server holds {frame, playing, fps, loop, fbAt(ms)}; frame(now) = frame + floor((now - fbAt) * fps / 1000)
const FLIP_ACTIONS = { play: 1, pause: 1, toggle: 1, step: 1, seek: 1, fps: 1, loop: 1, stop: 1, speed: 1 };
function resolveFlip(key) {
  if (key == null || key === '' || key === 'default' || key === '_') {
    const all = Object.values(state.objects).filter((o) => o.type === 'flipbook');
    return all.find((o) => o.name === 'flipbook-player') || all[0] || null;
  }
  return resolveKey(String(key));
}
function flipInfo(o, now) {
  now = now || Date.now();
  const tl = WB.flipbookTimeline(o), holds = o.frames.map((f) => WB.flipHold(f)), notes = WB.flipbookNotes(o);
  const info = { id: o.id, name: o.name, x: o.x, y: o.y, w: o.w, h: o.h, frames: o.frames.length, frame: WB.flipbookFrame(o, now), playing: !!o.playing && !WB.flipbookEnded(o, now),
    fps: o.fps, speed: WB.flipbookSpeed(o), loop: o.loop !== false, anchor: { frame: o.frame, fbAt: o.fbAt }, label: `Frame ${WB.flipbookFrame(o, now) + 1} of ${o.frames.length}` };
  if (holds.some((h) => h > 1)) { info.holds = holds; info.ticks = tl.total; }
  info.tick = WB.flipbookTick(o, now);
  info.notes = notes.length;
  if (o.onion) info.onion = o.onion;
  if (o.ref) info.ref = { on: o.ref.on !== false, kind: o.ref.kind, opacity: o.ref.opacity, count: o.ref.kind === 'images' ? (o.ref.images || []).length : 1 };
  info.ticks = tl.total;
  info.duration = Math.round(tl.total / (o.fps || 10) * 1000) / 1000;                              // seconds at 1× speed
  info.durationAtSpeed = Math.round(tl.total / ((o.fps || 10) * WB.flipbookSpeed(o)) * 1000) / 1000;
  if (o.audio) info.audio = o.audio;
  if (WB.fbLayers(o)) {
    const cnt = {}; for (const x of allObjects()) { const c = WB.fbClass(o, x, WB.box(x)); if (c >= 0) cnt[c] = (cnt[c] || 0) + 1; }
    info.layers = o.layers.map((l, i) => Object.assign({}, l, { objects: cnt[i] || 0, active: l.id === o.layerActive, holdFrame: l.hold ? WB.fbHoldFrame(o, l) + 1 : undefined }));
    info.layerActive = o.layerActive;
  }
  return info;
}
// ---- layers v1 ----
function flipLayersInfo(o) {
  const i = flipInfo(o);
  return { id: o.id, name: o.name, frames: i.frames, layered: !!WB.fbLayers(o), layerActive: o.layerActive || null,
    layers: i.layers || [{ id: null, name: 'Art (single layer – every existing drawing)', base: true, objects: allObjects().filter((x) => WB.fbClass(o, x, WB.box(x)) >= 0).length, active: true, implicit: true }] };
}
function defaultLayers() {
  return WB.FB_LAYER_NAMES.map((name) => Object.assign({ id: 'L' + crypto.randomBytes(4).toString('hex'), name }, name === 'Character' ? { base: true } : {}));
}
// returns the patches for one layer operation (flip book + any re-tagged board objects)
function flipLayersOp(o, b) {
  const op = String(b.op || b.action || '').toLowerCase();
  let L = WB.fbLayers(o) ? JSON.parse(JSON.stringify(o.layers)) : null;
  if (op === 'off' || op === 'remove-all') {   // back to a plain flip book: layer tags are dropped (art is never deleted or moved)
    if (!L) return [];
    const ids = new Set(L.map((l) => l.id));
    return [{ id: o.id, layers: null }].concat(allObjects().filter((x) => x.layer && ids.has(x.layer)).map((x) => ({ id: x.id, layer: null })));
  }
  if (!L) { if (op === 'init' || op === '') { L = defaultLayers(); return [{ id: o.id, layers: L, layerActive: L.find((l) => l.base).id }]; } L = defaultLayers(); }
  else if (op === 'init') return [];
  const find = (ref) => {
    if (ref == null || ref === '') return -1;
    const s = String(ref); let i = L.findIndex((l) => l.id === s); if (i >= 0) return i;
    i = L.findIndex((l) => l.name.toLowerCase() === s.toLowerCase()); if (i >= 0) return i;
    if (/^\d+$/.test(s)) { const k = +s; if (k >= 1 && k <= L.length) return L.length - k; }   // number = position as listed, 1 = top
    return -1;
  };
  const need = () => { const i = find(b.layer != null ? b.layer : b.name); if (i < 0) throw new HttpErr(404, `layer '${b.layer != null ? b.layer : b.name}' not found (layers: ${L.slice().reverse().map((l) => l.name).join(', ')})`); return i; };
  let active = o.layerActive && L.some((l) => l.id === o.layerActive) ? o.layerActive : (L.find((l) => l.base) || L[0]).id;
  const extra = [];
  if (op === 'add') {
    const name = String(b.name || b.newName || 'Layer ' + (L.length + 1)).trim().slice(0, 60);
    const l = { id: 'L' + crypto.randomBytes(4).toString('hex'), name };
    let at = L.length;   // default: on top
    if (b.above != null) at = (() => { const i = find(b.above); if (i < 0) throw new HttpErr(404, `layer '${b.above}' not found`); return i + 1; })();
    else if (b.below != null) at = (() => { const i = find(b.below); if (i < 0) throw new HttpErr(404, `layer '${b.below}' not found`); return i; })();
    L.splice(at, 0, l); if (b.activate !== false) active = l.id;
  } else if (op === 'rename') { const i = need(); const nn = String(b.to || b.newName || '').trim(); if (!nn) throw new HttpErr(400, 'rename needs {to}'); L[i].name = nn.slice(0, 60); }
  else if (op === 'del' || op === 'delete') {
    const i = need(); if (L[i].base) throw new HttpErr(400, `'${L[i].name}' is the base layer (holds the existing art) – make another layer the base first, or use op:'off'`);
    if (L.length <= 1) throw new HttpErr(400, 'cannot delete the last layer');
    const gone = L[i]; L.splice(i, 1); const base = L.find((l) => l.base);
    // its drawings are kept and join the base layer (art is never deleted)
    allObjects().filter((x) => x.layer === gone.id).forEach((x) => extra.push({ id: x.id, layer: null }));
    if (active === gone.id) active = base.id;
  } else if (op === 'move') {
    const i = need(); let to;
    if (b.dir === 'up' || b.to === 'up') to = i + 1; else if (b.dir === 'down' || b.to === 'down') to = i - 1;
    else if (b.to === 'top') to = L.length - 1; else if (b.to === 'bottom') to = 0;
    else { const k = Math.round(Number(b.to)); if (!(k >= 1 && k <= L.length)) throw new HttpErr(400, `to = 1-${L.length} (1 = top), up, down, top or bottom`); to = L.length - k; }
    to = Math.max(0, Math.min(L.length - 1, to)); const [l] = L.splice(i, 1); L.splice(to, 0, l);
  } else if (op === 'show' || op === 'hide') { const i = need(); if (op === 'hide') L[i].visible = false; else delete L[i].visible; }
  else if (op === 'lock' || op === 'unlock') { const i = need(); if (op === 'lock') L[i].locked = true; else delete L[i].locked; }
  else if (op === 'opacity') { const i = need(); let v = Number(b.value != null ? b.value : b.opacity); if (v > 1) v /= 100; if (!(v >= 0 && v <= 1)) throw new HttpErr(400, 'opacity 0-1 (or 0-100)'); if (v >= 1) delete L[i].opacity; else L[i].opacity = v; }
  else if (op === 'active' || op === 'select') { active = L[need()].id; }
  else if (op === 'base') { const i = need(); L.forEach((l) => delete l.base); L[i].base = true; }
  else if (op === 'hold' || op === 'unhold') {
    const i = need(), on = op === 'hold' && b.on !== false;
    if (!on) { delete L[i].hold; delete L[i].holdFrom; }
    else {
      const n = b.from != null ? Math.round(Number(b.from)) - 1 : 0;
      if (!(n >= 0 && n < o.frames.length)) throw new HttpErr(400, `from = source frame 1-${o.frames.length}`);
      L[i].hold = true; L[i].holdFrom = WB.fbFrameKey(o.frames[n]);
    }
  } else if (op === 'assign') {   // put board objects on a layer: {layer, ids:[...]} (ids or names)
    const i = need(), ids = (Array.isArray(b.ids) ? b.ids : String(b.ids || '').split(',')).map((k) => String(k).trim()).filter(Boolean);
    if (!ids.length) throw new HttpErr(400, 'assign needs {ids:[...]}');
    for (const k of ids) { const x = resolveKey(k); if (!x) throw new HttpErr(404, `object '${k}' not found`); if (x.type === 'flipbook' || x.type === 'video' || x.markup === true) throw new HttpErr(400, `'${k}' (${x.markup ? 'pen markup' : x.type}) cannot join a layer`); extra.push({ id: x.id, layer: L[i].base ? null : L[i].id }); }
  } else throw new HttpErr(400, `unknown layer op '${op}'. ops: init, add, rename, del, move, show, hide, lock, unlock, opacity, active, base, hold, unhold, assign, off`);
  return [{ id: o.id, layers: L, layerActive: active }].concat(extra);
}
// timeline v1: audio src -> /uploads/<hash>.<ext> (http(s) downloaded, data: stored) so every client can decode it (same origin)
async function localizeAudio(src) {
  let buf, mime = '';
  if (src.startsWith('data:')) { const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(src); if (!m) throw new HttpErr(400, 'bad data URL'); mime = m[1] || ''; buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3])); }
  else if (/^https?:\/\//i.test(src)) {
    let r; try { r = await guardedFetch(src, { signal: AbortSignal.timeout(30000) }); } catch (e) { throw new HttpErr(400, 'could not fetch audio URL: ' + e.message); }
    if (!r.ok) throw new HttpErr(400, `audio URL returned HTTP ${r.status}`);
    mime = (r.headers.get('content-type') || '').split(';')[0].trim(); buf = Buffer.from(await r.arrayBuffer());
  } else throw new HttpErr(400, 'audio src must be /uploads/..., an http(s) URL or a data: URL');
  if (!EXT[mime] || !mime.startsWith('audio/')) {
    const ext = (/\.(mp3|wav|m4a|aac|ogg|oga|weba)(\?|#|$)/i.exec(src) || [])[1];
    mime = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', weba: 'audio/webm' }[(ext || '').toLowerCase()] || '';
    if (!mime) throw new HttpErr(400, 'not an audio file (mp3 / wav / m4a / aac / ogg)');
  }
  return storeImage(buf, mime);
}
// timeline v1: frames edits from the API keep the active sequence matched (same rule as the Animation mode UI)
function flipFramesPatch(o, frames, extra) {
  const p = Object.assign({ id: o.id, frames }, extra || {});
  const si = WB.flipbookSeqIndex(o), seqs = WB.flipbookSeqs(o);
  if (si >= 0 && Array.isArray(o.sequences)) { const raw = o.sequences.indexOf(seqs[si]); if (raw >= 0) { p.sequences = JSON.parse(JSON.stringify(o.sequences)); p.sequences[raw] = Object.assign({}, p.sequences[raw], { frames: JSON.parse(JSON.stringify(frames)) }); } }
  return p;
}
// move a block of frames: `from` (0-based) .. from+count-1 so the block starts at index `to` (0-based) of the result
function flipMoveFrames(frames, idxs, to) {
  const set = new Set(idxs), block = idxs.map((i) => frames[i]), rest = frames.filter((_, i) => !set.has(i));
  to = Math.max(0, Math.min(rest.length, to)); rest.splice(to, 0, ...block); return { frames: rest, to };
}
const noteOut = (q) => ({ id: q.id, frame: q.n >= 0 ? q.n + 1 : null, n: q.n, text: q.text, by: q.by, at: q.at, rect: q.fr });
function flipNotes(o) { return { id: o.id, name: o.name, frames: o.frames.length, notes: WB.flipbookNotes(o).sort((a, b) => (a.n < 0) - (b.n < 0) || a.n - b.n).map(noteOut) }; }
function opFlip(key, action, args, actor, origin) {
  const o = resolveFlip(key);
  if (!o) throw new HttpErr(404, `flipbook '${key}' not found`);
  if (o.type !== 'flipbook') throw new HttpErr(400, `object '${key}' is a ${o.type}, not a flipbook`);
  if (!FLIP_ACTIONS[action]) throw new HttpErr(400, `unknown flipbook action '${action}' (play, pause, toggle, step, seek, fps, loop, stop)`);
  args = args || {};
  const now = Date.now(), n = o.frames.length, num = (v) => (v == null || v === '' ? null : Number(v));
  let cur = WB.flipbookFrame(o, now), playing = !!o.playing && !WB.flipbookEnded(o, now), fps = o.fps || 10, loop = o.loop !== false, speed = WB.flipbookSpeed(o);
  const wrap = (i) => (n ? (loop ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i))) : 0);
  if (action === 'toggle') action = playing ? 'pause' : 'play';
  if (action === 'play') { playing = n > 0; if (!loop && cur >= n - 1) cur = 0; }
  else if (action === 'pause') playing = false;
  else if (action === 'stop') { playing = false; cur = 0; }
  else if (action === 'step') { const d = num(args.delta ?? args.by ?? args.n) ?? 1; if (!isFinite(d)) throw new HttpErr(400, 'step needs delta (e.g. 1 or -1)'); cur = wrap(cur + Math.round(d)); playing = false; }
  else if (action === 'seek') {
    let f = num(args.frame);                                     // 0-based index
    if (f == null && num(args.n) != null) f = num(args.n) - 1;   // 1-based frame number
    if (f == null || !isFinite(f)) throw new HttpErr(400, 'seek needs frame (0-based) or n (1-based frame number)');
    cur = Math.max(0, Math.min(Math.max(0, n - 1), Math.round(f))); if (args.playing != null) playing = !!args.playing;
  }
  else if (action === 'fps') { const f = num(args.fps); if (f == null || !isFinite(f)) throw new HttpErr(400, `fps must be a number ${WB.FLIP_FPS_MIN}-${WB.FLIP_FPS_MAX}`); fps = clampFps(f); }
  else if (action === 'speed') { const f = num(args.speed ?? args.x); if (f == null || !isFinite(f) || f <= 0) throw new HttpErr(400, 'speed must be a number 0.25-2 (e.g. 0.5, 1, 2)'); speed = clampSpeed(f); }
  else if (action === 'loop') { loop = args.loop == null ? !loop : !(args.loop === false || args.loop === 'false' || args.loop === 'off' || args.loop === 0 || args.loop === '0'); }
  Object.assign(o, { frame: cur, playing, fps, loop, fbAt: now, updatedBy: actor.name, updatedAt: new Date(now).toISOString() });
  if (speed !== 1) o.speed = speed; else delete o.speed;
  state.seq++;
  logEvent(actor, 'flipbook', o, { action, frame: cur, playing, fps, loop, speed });
  broadcast({ t: 'flipbook', seq: state.seq, id: o.id, action, state: { frame: cur, playing, fps, loop, speed, fbAt: now }, now, origin, actor });
  save();
  return o;
}
/* ---------------- background removal (rembg child process, one job at a time) ---------------- */
const { spawn } = require('child_process');
const REMBG_PY = process.env.REMBG_PYTHON || 'python3';
const REMBG_SCRIPT = path.join(ROOT, 'lib', 'removebg.py');
let rembgQueue = Promise.resolve();
const rembgJobs = new Map();   // output file -> promise (dedupes concurrent requests for the same image)
function runRembg(inFile, outFile) {
  const job = rembgQueue.then(() => new Promise((resolve, reject) => {
    if (fs.existsSync(outFile)) { try { const d = sizeOf(fs.readFileSync(outFile)); return resolve({ ok: true, w: d.width, h: d.height, cached: true }); } catch (e) { } }
    const env = Object.assign({}, process.env, { U2NET_HOME: process.env.U2NET_HOME || path.join(process.env.HOME || '.', '.rembg/models/bria-rmbg') });
    const ch = spawn(REMBG_PY, [REMBG_SCRIPT, inFile, outFile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { ch.kill('SIGKILL'); reject(new HttpErr(504, 'background removal timed out (240 s)')); }, 240000);
    ch.stdout.on('data', (d) => (out += d)); ch.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    ch.on('error', (e) => { clearTimeout(timer); reject(new HttpErr(500, 'could not start rembg: ' + e.message)); });
    ch.on('close', (code) => {
      clearTimeout(timer);
      let j = null; try { j = JSON.parse(out.trim().split('\n').pop()); } catch (e) { }
      if (j && j.ok && fs.existsSync(outFile)) return resolve(j);
      const msg = (j && j.error) || (err.trim().split('\n').pop() || `rembg exited with code ${code}`);
      if (err) console.error('[removebg]', err.slice(-1500));
      reject(new HttpErr(code === 3 ? 422 : 500, 'background removal failed: ' + msg));
    });
  }));
  rembgQueue = job.catch(() => { });
  return job;
}
function overlapsAny(r, skipId) {
  return Object.values(state.objects).find((o) => { if (o.id === skipId) return false; const b = WB.box(o); return !(b.x >= r.x + r.w || b.x + b.w <= r.x || b.y >= r.y + r.h || b.y + b.h <= r.y); });
}
async function removeBg(key, actor, origin) {
  const o = key != null && resolveKey(String(key));
  if (!o) throw new HttpErr(404, `object '${key}' not found`);
  if (o.type !== 'image') throw new HttpErr(400, `object '${key}' is a ${o.type}, not an image`);
  const { file } = await localizeSrc(o.src);   // /uploads/... as is; http(s) / data: get downloaded + stored first
  if (!file || !fs.existsSync(file)) throw new HttpErr(404, 'image file not found on the server');
  const base = path.basename(file).replace(/\.[^.]+$/, '').replace(/-nobg$/, '');
  const outFile = path.join(UPLOADS, `${base}-nobg.png`);
  if (!rembgJobs.has(outFile)) { const p = runRembg(file, outFile); rembgJobs.set(outFile, p); p.finally(() => rembgJobs.delete(outFile)).catch(() => { }); }
  const res = await rembgJobs.get(outFile);
  const src = '/uploads/' + path.basename(outFile);
  // same board scale as the source; placed just right of it (subject-aligned), nudged right until nothing overlaps
  const k = o.w / (o.naturalW || res.src_w || o.w);
  const w = r2(res.w * k), h = r2(res.h * k);
  const cur = resolveKey(o.id) || o;
  let r = { x: r2(cur.x + cur.w + 24), y: r2(cur.y + (res.bbox ? res.bbox[1] * k : 0)), w, h };
  for (let i = 0; i < 60; i++) { const hit = overlapsAny(r); if (!hit) break; const b = WB.box(hit); r.x = r2(b.x + b.w + 24); }
  const created = await opCreate([{ type: 'image', src, x: r.x, y: r.y, w: r.w, h: r.h, opacity: cur.opacity == null ? 1 : cur.opacity,
    name: cur.name ? cur.name + '-nobg' : undefined, tags: ['nobg'], nobgOf: cur.id }], actor, origin);
  return created[0];
}
function agentCursor(actor, objs, animate) {
  if (actor.kind !== 'agent' || !objs.length) return;
  const c = WB.center(objs[0]);
  broadcast({ t: 'cursor', origin: 'agent:' + actor.name, name: actor.name, kind: 'agent', x: c.x, y: c.y, durationMs: animate && animate.durationMs || 0 });
}

/* ---------------- File menu: board metadata, save + versions, backups ---------------- */
const BACKUP_ROOTS = (process.env.WB_BACKUP_DIRS ? process.env.WB_BACKUP_DIRS.split(':') : [path.join(ROOT, 'backups')]).filter(Boolean);
const metaPath = (id) => (id === DEFAULT_BOARD ? path.join(BOARDS_DIR, '_default.meta.json') : metaFile(id));
const boardUrl = (id) => (id === DEFAULT_BOARD ? '/' : '/b/' + encodeURIComponent(id));
const fileInfoCache = new Map();   // abs path -> { mtimeMs, size, info }
function readJsonFile(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function objectsMap(o) {   // board JSON objects as {id: obj} (accepts the array form too)
  const src = o && o.objects;
  if (Array.isArray(src)) { const m = {}; src.forEach((x) => { if (x && x.id != null) m[x.id] = x; }); return m; }
  return src && typeof src === 'object' ? src : null;
}
// cheap cached info about a board-shaped JSON file: { valid, objects, seq, version }
function boardFileInfo(file) {
  let st; try { st = fs.statSync(file); } catch (e) { return null; }
  const c = fileInfoCache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return Object.assign({ mtimeMs: st.mtimeMs, size: st.size }, c.info);
  let info = { valid: false };
  try { const j = readJsonFile(file); const m = objectsMap(j); if (m) info = { valid: true, objects: Object.keys(m).length, seq: j.seq || 0, version: j.version || null }; } catch (e) { }
  fileInfoCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
  return Object.assign({ mtimeMs: st.mtimeMs, size: st.size }, info);
}
function readMeta(id) {
  let m = {}; try { m = readJsonFile(metaPath(id)); } catch (e) { }
  if (!m.name) m.name = id === DEFAULT_BOARD ? DEFAULT_BOARD_NAME : id;
  if (!m.created) { try { m.created = fs.statSync(boardFile(id)).birthtime.toISOString(); } catch (e) { m.created = null; } }
  m.id = id;
  return m;
}
function writeMeta(id, m) {
  fs.mkdirSync(path.dirname(metaPath(id)), { recursive: true });
  const tmp = metaPath(id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Object.assign({}, m, { id }), null, 1)); fs.renameSync(tmp, metaPath(id));
}
function boardSummary(id) {
  const m = readMeta(id), b = boards.get(id);
  let mtime = null; try { mtime = fs.statSync(boardFile(id)).mtimeMs; } catch (e) { }
  const updated = Math.max(mtime || 0, (b && b.changedAt) || 0, m.updated ? Date.parse(m.updated) || 0 : 0);
  const objects = b ? Object.keys(b.state.objects).length : ((boardFileInfo(boardFile(id)) || {}).objects || 0);
  return { id, name: m.name, created: m.created, updated: updated ? new Date(updated).toISOString() : m.created, objects, url: boardUrl(id), default: id === DEFAULT_BOARD, source: m.source || undefined };
}
function listBoardIds() {
  const ids = [DEFAULT_BOARD];
  try { for (const d of fs.readdirSync(BOARDS_DIR, { withFileTypes: true })) if (d.isDirectory() && BOARD_ID_RE.test(d.name) && d.name !== DEFAULT_BOARD && fs.existsSync(metaFile(d.name))) ids.push(d.name); } catch (e) { }
  return ids;
}
function slug(name) { return String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '') || 'board'; }
function newBoardId(name) { let id; do { id = slug(name) + '-' + crypto.randomBytes(3).toString('hex'); } while (boardExists(id) || boards.has(id)); return id; }
const tsName = (d) => { const p = (n, w = 2) => String(n).padStart(w, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`; };
// versions: data/versions/<board>/<ts>.json = { version: {...meta}, objects, seq }
const VERSION_ID_RE = /^v:([a-z0-9][a-z0-9-]{0,63}):(\d{8}-\d{6}-\d{3})$/;
function versionFile(vid) { const m = VERSION_ID_RE.exec(String(vid)); return m ? path.join(VERSIONS_DIR, m[1], m[2] + '.json') : null; }
function writeVersion(b, label, actor) {
  const d = new Date(), ts = tsName(d), dir = path.join(VERSIONS_DIR, b.id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = { board: b.id, boardName: readMeta(b.id).name, label: label ? String(label).slice(0, 120) : '', savedAt: d.toISOString(), by: actor && actor.name, objects: Object.keys(b.state.objects).length, seq: b.state.seq };
  const file = path.join(dir, ts + '.json'), tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: meta, objects: b.state.objects, seq: b.state.seq })); fs.renameSync(tmp, file);
  // retention: keep the newest MAX_VERSIONS saves of this board (only touches data/versions/<board>/)
  const all = fs.readdirSync(dir).filter((f) => /^\d{8}-\d{6}-\d{3}\.json$/.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - MAX_VERSIONS))) { try { fs.unlinkSync(path.join(dir, f)); fileInfoCache.delete(path.join(dir, f)); } catch (e) { } }
  return Object.assign({ id: `v:${b.id}:${ts}`, kind: 'version', file: path.relative(ROOT, file) }, meta);
}
function listVersions(boardId) {
  const out = [];
  const ids = boardId ? [boardId] : (() => { try { return fs.readdirSync(VERSIONS_DIR).filter((f) => BOARD_ID_RE.test(f)); } catch (e) { return []; } })();
  for (const bid of ids) {
    let files = []; try { files = fs.readdirSync(path.join(VERSIONS_DIR, bid)).filter((f) => /^\d{8}-\d{6}-\d{3}\.json$/.test(f)); } catch (e) { }
    for (const f of files) {
      const file = path.join(VERSIONS_DIR, bid, f), info = boardFileInfo(file); if (!info || !info.valid) continue;
      const v = info.version || {};
      out.push({ id: `v:${bid}:${f.slice(0, -5)}`, kind: 'version', board: bid, boardName: v.boardName || readMeta(bid).name, label: v.label || '', savedAt: v.savedAt || new Date(info.mtimeMs).toISOString(), objects: info.objects, size: info.size, file: path.relative(ROOT, file) });
    }
  }
  return out.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
}
// existing backups (read-only): <root>/<dir>/board.json, <root>/<dir>/data/board.json, <root>/*.json
function listBackups() {
  const out = [];
  for (const root of BACKUP_ROOTS) {
    let ents = []; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    const source = path.basename(path.dirname(root)) + '/' + path.basename(root);
    for (const d of ents) {
      const cands = d.isDirectory() ? [path.join(root, d.name, 'board.json'), path.join(root, d.name, 'data', 'board.json')] : (d.name.endsWith('.json') ? [path.join(root, d.name)] : []);
      for (const file of cands) {
        const info = boardFileInfo(file); if (!info || !info.valid) continue;
        const id = 'bk-' + crypto.createHash('sha1').update(path.resolve(file)).digest('hex').slice(0, 12);
        // time: the name's timestamp (local time) unless the file's mtime agrees with it (or with it read as UTC)
        const tm = /(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(d.name);
        let at = info.mtimeMs;
        if (tm) {
          const a = tm.slice(1).map(Number), loc = new Date(a[0], a[1] - 1, a[2], a[3], a[4], a[5]).getTime(), utc = Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4], a[5]);
          if (Math.abs(loc - at) > 120000 && Math.abs(utc - at) > 120000) at = loc;
        }
        out.push({ id, kind: 'backup', source, name: d.isDirectory() ? d.name : d.name.replace(/\.json$/, ''), path: file, savedAt: new Date(at).toISOString(), objects: info.objects, size: info.size });
      }
    }
  }
  return out.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
}
// resolve a history entry (version id 'v:<board>:<ts>' or backup id 'bk-…') to its file — only files from the listings above
function historyFile(hid) {
  hid = String(hid || '');
  if (hid.startsWith('v:')) { const f = versionFile(hid); return f && fs.existsSync(f) ? { file: f, label: hid } : null; }
  if (hid.startsWith('bk-')) { const e = listBackups().find((x) => x.id === hid); return e ? { file: e.path, label: `${e.source}/${e.name}` } : null; }
  return null;
}

function collectUploadNames(objects) {
  const names = new Set();
  const walk = (v) => {
    if (!v) return;
    if (typeof v === 'string') {
      if (v.startsWith('/uploads/')) names.add(path.basename(v));
      return;
    }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(objects);
  return [...names];
}
function trashIdFor(boardId) {
  return boardId + '-' + tsName(new Date());
}
function trashDir(tid) { return path.join(TRASH_DIR, tid); }
function listTrashEntries() {
  const out = [];
  let ents = []; try { ents = fs.readdirSync(TRASH_DIR, { withFileTypes: true }); } catch (e) { return out; }
  for (const d of ents) {
    if (!d.isDirectory()) continue;
    const dir = path.join(TRASH_DIR, d.name);
    let meta = null; try { meta = readJsonFile(path.join(dir, 'trash.json')); } catch (e) { }
    if (!meta || !meta.boardId) continue;
    out.push(Object.assign({}, meta, { trashId: d.name, path: path.relative(ROOT, dir) }));
  }
  return out.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1));
}
function notifyBoardDeleted(boardId, payload) {
  const msg = JSON.stringify(Object.assign({ t: 'board-deleted', id: boardId }, payload || {}));
  for (const [ws, info] of clients) {
    if (info.board !== boardId) continue;
    try { if (ws.readyState === 1) ws.send(msg); } catch (e) { }
    try { ws.close(4000, 'board deleted'); } catch (e) { }
  }
}
function softDeleteBoard(id, actor) {
  id = String(id || '');
  if (id === DEFAULT_BOARD) throw new HttpErr(403, "the main board ('default') cannot be deleted");
  if (!BOARD_ID_RE.test(id)) throw new HttpErr(400, `invalid board id '${id}'`);
  if (!boardExists(id)) throw new HttpErr(404, `board '${id}' not found`);
  const summary = boardSummary(id);
  const b = loadBoard(id);
  if (b) { try { writeBoard(b); } catch (e) { } clearTimeout(b.saveTimer); b.saveTimer = null; }
  const objects = b ? b.state.objects : ((() => { try { return objectsMap(readJsonFile(boardFile(id))) || {}; } catch (e) { return {}; } })());
  const uploadNames = collectUploadNames(objects);
  const tid = trashIdFor(id);
  const dest = trashDir(tid);
  fs.mkdirSync(dest, { recursive: true });
  // move board folder (board.json + meta.json + any per-board assets)
  const boardSrc = path.join(BOARDS_DIR, id);
  if (fs.existsSync(boardSrc)) fs.renameSync(boardSrc, path.join(dest, 'board'));
  // move versions for this board
  const verSrc = path.join(VERSIONS_DIR, id);
  if (fs.existsSync(verSrc)) fs.renameSync(verSrc, path.join(dest, 'versions'));
  // copy referenced shared uploads into trash (do not remove from shared pool — hashes may be reused)
  if (uploadNames.length) {
    const upDest = path.join(dest, 'uploads');
    fs.mkdirSync(upDest, { recursive: true });
    for (const name of uploadNames) {
      const srcFile = path.join(UPLOADS, name);
      if (fs.existsSync(srcFile)) {
        try { fs.copyFileSync(srcFile, path.join(upDest, name)); } catch (e) { }
      }
    }
  }
  const trashMeta = {
    boardId: id, name: summary.name, deletedAt: new Date().toISOString(),
    by: actor && actor.name, objects: summary.objects, uploads: uploadNames,
    created: summary.created, updated: summary.updated, source: summary.source || undefined,
  };
  fs.writeFileSync(path.join(dest, 'trash.json'), JSON.stringify(trashMeta, null, 1));
  boards.delete(id);
  notifyBoardDeleted(id, { name: summary.name, trashId: tid, deletedAt: trashMeta.deletedAt });
  return Object.assign({ ok: true, trashId: tid, trashPath: path.relative(ROOT, dest) }, trashMeta, { url: boardUrl(id) });
}
function restoreBoardFromTrash(trashId, actor) {
  trashId = String(trashId || '');
  const dest = trashDir(trashId);
  if (!fs.existsSync(dest)) throw new HttpErr(404, `trash entry '${trashId}' not found`);
  let meta; try { meta = readJsonFile(path.join(dest, 'trash.json')); } catch (e) { throw new HttpErr(400, `trash entry '${trashId}' is missing trash.json`); }
  const id = meta.boardId;
  if (!id || !BOARD_ID_RE.test(id)) throw new HttpErr(400, 'trash entry has invalid boardId');
  if (id === DEFAULT_BOARD) throw new HttpErr(403, 'cannot restore over the main board via trash');
  if (boardExists(id) || boards.has(id)) throw new HttpErr(409, `board '${id}' already exists — rename or delete it before restoring`);
  const boardTrash = path.join(dest, 'board');
  if (!fs.existsSync(boardTrash)) throw new HttpErr(400, `trash entry '${trashId}' has no board data`);
  fs.mkdirSync(BOARDS_DIR, { recursive: true });
  fs.renameSync(boardTrash, path.join(BOARDS_DIR, id));
  const verTrash = path.join(dest, 'versions');
  if (fs.existsSync(verTrash)) {
    fs.mkdirSync(VERSIONS_DIR, { recursive: true });
    if (fs.existsSync(path.join(VERSIONS_DIR, id))) throw new HttpErr(409, `versions for '${id}' already exist`);
    fs.renameSync(verTrash, path.join(VERSIONS_DIR, id));
  }
  // restore any missing shared uploads from the trash copy
  const upTrash = path.join(dest, 'uploads');
  if (fs.existsSync(upTrash)) {
    for (const name of fs.readdirSync(upTrash)) {
      const srcFile = path.join(upTrash, name), dstFile = path.join(UPLOADS, name);
      if (fs.existsSync(srcFile) && !fs.existsSync(dstFile)) {
        try { fs.copyFileSync(srcFile, dstFile); } catch (e) { }
      }
    }
  }
  // leave a restored marker then remove the trash folder
  try { fs.writeFileSync(path.join(dest, 'restored.json'), JSON.stringify({ restoredAt: new Date().toISOString(), by: actor && actor.name, boardId: id }, null, 1)); } catch (e) { }
  try { fs.rmSync(dest, { recursive: true, force: true }); } catch (e) { }
  const b = loadBoard(id);
  if (!b) throw new HttpErr(500, `restored board '${id}' failed to load`);
  return { ok: true, board: boardSummary(id), restoredFrom: trashId };
}

function createBoard(name, objects, seq, source) {
  const id = newBoardId(name), now = new Date().toISOString();
  const b = { id, file: boardFile(id), state: { objects: objects || {}, seq: seq || 0, events: [] }, saveTimer: null, webhookBuf: [], webhookTimer: null };
  writeBoard(b);
  writeMeta(id, { name: String(name).slice(0, 120), created: now, updated: now, source: source || undefined });
  boards.set(id, b);
  return boardSummary(id);
}
const previewCache = new Map();   // key -> png buffer (small LRU)
async function renderPreview(key, objects, q) {
  if (previewCache.has(key)) return previewCache.get(key);
  const list = Object.values(objects).sort((a, b) => (a.z || 0) - (b.z || 0));
  const max = Math.max(64, Math.min(1600, +(q.get('max') || 480)));
  const out = await snapshot.render(PORT, list, { scale: 1, pad: 40, bg: '#ffffff', grid: 0, maxDim: max });
  previewCache.set(key, out.buffer);
  if (previewCache.size > 60) previewCache.delete(previewCache.keys().next().value);
  return out.buffer;
}
const sendT = (...a) => { send(...a); return true; };
async function handleFileApi(req, res, parts, q, actor) {
  const m = req.method;
  if (parts[0] === 'boards') {
    const id = parts[1] ? decodeURIComponent(parts[1]) : null;
    if (!id && m === 'GET') {
      const list = listBoardIds().map(boardSummary);
      return sendT(res, 200, { current: curBoard().id, count: list.length, boards: list });
    }
    if (!id && m === 'POST') {   // {name, from?: {type:'backup'|'version'|'board', id}}
      const body = await readJson(req);
      const name = String(body.name || '').trim() || 'Untitled board';
      let objects = {}, seq = 0, source;
      if (body.from) {
        const t = body.from.type, sid = String(body.from.id || '');
        if (t === 'board') {
          const sb = loadBoard(sid); if (!sb) throw new HttpErr(404, `board '${sid}' not found`);
          objects = JSON.parse(JSON.stringify(sb.state.objects)); seq = sb.state.seq; source = { type: 'board', id: sid, name: readMeta(sid).name };
        } else if (t === 'version' || t === 'backup') {
          const h = historyFile(sid); if (!h) throw new HttpErr(404, `${t} '${sid}' not found`);
          const j = readJsonFile(h.file), om = objectsMap(j); if (!om) throw new HttpErr(400, `${t} '${sid}' is not a board file`);
          objects = om; seq = j.seq || 0; source = { type: t, id: sid, label: h.label };
        } else throw new HttpErr(400, "from.type must be 'board', 'version' or 'backup'");
      }
      const s = createBoard(name, objects, seq, source);
      return sendT(res, 201, { ok: true, board: s });
    }
    if (id === 'trash' || id === '_trash') {
      if (m === 'GET') {
        const list = listTrashEntries();
        return sendT(res, 200, { count: list.length, trash: list });
      }
      if (m === 'POST') {   // restore: {trashId} or {id: trashId}
        const body = await readJson(req);
        const tid = String(body.trashId || body.id || '').trim();
        if (!tid) throw new HttpErr(400, 'restore needs {trashId}');
        const out = restoreBoardFromTrash(tid, actor);
        return sendT(res, 200, out);
      }
      throw new HttpErr(405, 'trash: GET list, POST {trashId} to restore');
    }
    if (id) {
      if (m === 'DELETE') {
        const out = softDeleteBoard(id, actor);
        return sendT(res, 200, out);
      }
      if (!boardExists(id)) return sendT(res, 404, { error: `board '${id}' not found` });
      if (m === 'GET') return sendT(res, 200, boardSummary(id));
      if (m === 'PATCH' || m === 'POST') {
        const body = await readJson(req), meta = readMeta(id);
        if (body.name != null && String(body.name).trim()) meta.name = String(body.name).trim().slice(0, 120);
        meta.updated = new Date().toISOString(); writeMeta(id, meta);
        return sendT(res, 200, { ok: true, board: boardSummary(id) });
      }
      // POST /api/boards/:id/restore is not used — restore goes through /api/boards/trash
    }
  }
  if (parts[0] === 'save' && m === 'POST') {   // flush this board to disk now + write a version snapshot
    const body = await readJson(req), b = curBoard();
    writeBoard(b);
    const v = writeVersion(b, body.label || body.name, actor);
    return sendT(res, 200, { ok: true, board: b.id, name: readMeta(b.id).name, savedAt: v.savedAt, file: path.relative(ROOT, b.file), objects: v.objects, seq: b.state.seq, version: v });
  }
  if (parts[0] === 'versions' && m === 'GET' && !parts[1]) {
    const all = q.get('all') === '1' || q.get('all') === 'true';
    const list = listVersions(all ? null : curBoard().id);
    return sendT(res, 200, { board: all ? null : curBoard().id, count: list.length, versions: list });
  }
  if (parts[0] === 'backups' && m === 'GET' && !parts[1]) {
    const list = listBackups().map((e) => Object.assign({}, e, { path: path.relative(ROOT, e.path) }));
    return sendT(res, 200, { roots: BACKUP_ROOTS, count: list.length, backups: list });
  }
  if (parts[0] === 'history' && parts[1] && m === 'GET') {   // read-only: meta or a preview PNG of a version / backup
    const hid = decodeURIComponent(parts[1]), h = historyFile(hid);
    if (!h) return sendT(res, 404, { error: `version/backup '${hid}' not found` });
    const st = fs.statSync(h.file);
    if (parts[2] === 'snapshot.png' || parts[2] === 'snapshot') {
      const j = readJsonFile(h.file), om = objectsMap(j) || {};
      const png = await renderPreview(`${h.file}:${st.mtimeMs}:${q.get('max') || 480}`, om, q);
      return sendT(res, 200, png, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=600' });
    }
    const info = boardFileInfo(h.file);
    return sendT(res, 200, { id: hid, label: h.label, objects: info.objects, seq: info.seq, savedAt: new Date(st.mtimeMs).toISOString(), version: info.version || undefined });
  }
  return undefined;
}

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.avif': 'image/avif', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.ogg': 'video/ogg', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.oga': 'audio/ogg', '.weba': 'audio/webm' };
function send(res, code, body, headers) {
  const isBuf = Buffer.isBuffer(body);
  let data = isBuf || typeof body === 'string' ? body : (res._fast ? JSON.stringify(body) : JSON.stringify(body, null, 1));   // ?fast=1 -> compact JSON (the indent-1 form is ~3x bigger)
  const h = Object.assign({ 'Content-Type': isBuf ? 'application/octet-stream' : (typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json'), 'Cache-Control': 'no-store' }, headers || {});
  if (res._t0) h['Server-Timing'] = `app;dur=${(Number(process.hrtime.bigint() - res._t0) / 1e6).toFixed(2)}`;
  if (!isBuf && res._ae && (res._fast || res._remote) && data.length > 2048) { data = zlib.gzipSync(data, { level: 1 }); h['Content-Encoding'] = 'gzip'; h['Vary'] = 'Accept-Encoding'; }   // only when the client sent Accept-Encoding: gzip
  res.writeHead(code, h);
  res.end(data);
}
function servePage(req, res) {
  if (REQUIRE_VIEW_KEY && !authOf(req, null).ok) { res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(KEY_PAGE); }
  return serveFile(res, path.join(ROOT, 'public', 'index.html'));
}
function serveFile(res, file, cache, req) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    if (type.startsWith('video/')) {   // byte ranges so <video> can seek
      const m = req && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && (m[1] || m[2])) {
        let start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]), end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
        if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
        res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': cache || 'no-cache' });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': cache || 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache || 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}
function readBody(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new HttpErr(413, 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const b = Buffer.concat(chunks);
      if (/\bgzip\b/i.test(req.headers['content-encoding'] || '')) { try { return resolve(zlib.gunzipSync(b, { maxOutputLength: limit })); } catch (e) { return reject(new HttpErr(400, 'bad gzip body: ' + e.message)); } }
      resolve(b);
    });
    req.on('error', reject);
  });
}
async function readJson(req, ndjson) {
  const b = await readBody(req);
  if (!b.length) return {};
  const txt = b.toString('utf8');
  try { return JSON.parse(txt); } catch (e) {
    if (ndjson) {   // one JSON value per line (newline-delimited) -> array
      const out = []; const lines = txt.split('\n');
      for (let i = 0; i < lines.length; i++) { const l = lines[i].trim(); if (!l) continue; try { out.push(JSON.parse(l)); } catch (e2) { throw new HttpErr(400, `invalid JSON on line ${i + 1}: ${e2.message}`); } }
      if (out.length) return out;
    }
    throw new HttpErr(400, 'invalid JSON: ' + e.message);
  }
}
function actorOf(req, url) {
  const name = req.headers['x-actor'] || url.searchParams.get('actor') || 'Bot';
  return { name: String(name).slice(0, 40), kind: 'agent' };
}
function videoInfo(o) { return { id: o.id, name: o.name, provider: o.provider, videoId: o.videoId, src: o.src, x: o.x, y: o.y, w: o.w, h: o.h, playback: o.playback, currentTime: Math.round(WB.videoTime(o.playback, Date.now()) * 100) / 100 }; }
function viewers() {
  const bid = curBoard().id;
  return [...clients.values()].filter((c) => c.board === bid).map((c) => ({ id: c.id, name: c.name, kind: c.kind, viewport: c.viewport || null, cursor: c.cursor || null }));
}

// access-key gate for everything under /api/ (runs before the board is even looked up, so unauthenticated callers can't probe board ids)
function apiGate(req, res, url, apiPath) {
  const m = req.method, auth = authOf(req, url), writing = !(m === 'GET' || m === 'HEAD' || m === 'OPTIONS');
  if (auth.via === 'cookie' && writing && !sameOrigin(req)) { send(res, 403, { error: 'cross-site request refused' }); return true; }
  const isHealth = /^\/api\/health\/?$/.test(apiPath);
  if (isHealth && !auth.ok && !writing) { if (REQUIRE_VIEW_KEY) { send(res, 200, { ok: true, keyRequired: true }); return true; } return false; }
  if (!auth.ok && (writing || REQUIRE_VIEW_KEY)) { send(res, 401, { error: writing ? 'access key required for writes' : 'access key required', hint: 'send header "X-WB-Key: <key>" (wb: export WB_KEY=<key>); the key is in the server console and data/wb.key' }); return true; }
  return false;
}
// name= filter: literal substring, with * / ? wildcards and optional ^ / $ anchors. Not a full regex (avoids ReDoS).
function nameFilter(pat) {
  const raw = String(pat || '').slice(0, 80);
  const start = raw.startsWith('^'), end = raw.endsWith('$') && raw.length > (start ? 1 : 0);
  const body = raw.slice(start ? 1 : 0, end ? raw.length - 1 : raw.length);
  let re = '';
  for (const ch of body) {
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp((start ? '^' : '') + re + (end ? '$' : ''));
}
async function handleApi(req, res, url) {
  const m = req.method;
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // after 'api'
  const actor = actorOf(req, url);
  const q = url.searchParams;
  res._fast = q.get('fast') === '1' || q.get('fast') === 'true' || req.headers['x-wb-fast'] === '1';   // opt-in fast path: compact JSON, `animate` ignored
  if (parts[0] === 'botview') {   // Bot View: ephemeral overlay (screen mirror / status strip / staging). Never touches objects, seq, events or undo.
    const b = curBoard(); const bv = b.botview || (b.botview = {});
    if (m === 'GET') return send(res, 200, bv);
    if (m !== 'POST') return send(res, 405, { error: 'GET or POST' });
    const d = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
    const delta = {};
    for (const k of ['frame', 'stage', 'stageLabel', 'step', 'lines', 'state']) if (k in d) { delta[k] = d[k]; if (d[k] == null) delete bv[k]; else bv[k] = d[k]; }
    delta.at = bv.at = Date.now();
    broadcast({ t: 'botview', ...delta });
    return send(res, 200, { ok: true, bytes: JSON.stringify(delta).length });
  }
  if (parts[0] === 'health') {
    if (curBoard().id === DEFAULT_BOARD) return send(res, 200, { ok: true, seq: state.seq, objects: Object.keys(state.objects).length, viewers: viewers().length });
    return send(res, 200, { ok: true, board: curBoard().id, seq: state.seq, objects: Object.keys(state.objects).length, viewers: viewers().length });
  }
  const fm = await handleFileApi(req, res, parts, q, actor);
  if (fm !== undefined) return fm;
  if (parts[0] === 'board' && m === 'GET') {
    let list = allObjects();
    if (q.get('type')) list = list.filter((o) => o.type === q.get('type'));
    if (q.get('name')) { const re = nameFilter(q.get('name')); list = list.filter((o) => o.name && re.test(o.name)); }
    if (q.get('tag')) list = list.filter((o) => (o.tags || []).includes(q.get('tag')));
    if (q.get('format') === 'ls') {   // plain-text one-liners (what `wb ls` prints) – avoids shipping the full JSON and parsing it with node
      const lines = [`seq ${state.seq}, ${list.length} objects, viewers: ${viewers().map((v) => v.name).join(', ') || 'none'}`];
      for (const o of list) {
        const g = o.type === 'line' || o.type === 'arrow' ? `(${o.x1},${o.y1})->(${o.x2},${o.y2})` : `x=${o.x} y=${o.y} w=${o.w} h=${o.h}${o.rotation ? ' rot=' + o.rotation : ''}`;
        lines.push([o.id.padEnd(14), o.type.padEnd(7), (o.name || '').padEnd(12), g, o.text != null ? JSON.stringify(o.text).slice(0, 40) : '', o.locked ? '[locked]' : ''].join(' '));
      }
      return send(res, 200, lines.join('\n') + '\n');
    }
    if (q.get('compact')) list = list.map((o) => { const c = Object.assign({}, o); if (c.points) c.points = `[${c.points.length} pts]`; if (c.src && c.src.length > 120) c.src = c.src.slice(0, 120); delete c.createdAt; delete c.updatedAt; delete c.createdBy; delete c.fontFamily; return c; });
    return send(res, 200, { seq: state.seq, count: list.length, objects: list, viewers: viewers() });
  }
  if (parts[0] === 'viewers') return send(res, 200, viewers());
  if (parts[0] === 'events' && m === 'GET') {
    const since = +(q.get('since') || 0), limit = Math.min(2000, +(q.get('limit') || 500));
    const kind = q.get('kind') || q.get('actor') || 'human';
    let evs = state.events.filter((e) => e.seq > since);
    if (kind !== 'all') evs = evs.filter((e) => e.kind === kind || e.actor === kind);
    return send(res, 200, { seq: state.seq, since, count: evs.length, events: evs.slice(-limit) });
  }
  if (parts[0] === 'clear' && m === 'POST') { const n = opClear(actor, 'api'); return send(res, 200, { ok: true, removed: n, seq: state.seq }); }
  if (parts[0] === 'upload' && m === 'POST') {
    const ct = (req.headers['content-type'] || '').split(';')[0];
    const b = await readBody(req, ct.startsWith('video/') ? 1024 * 1024 * 1024 : ct.startsWith('audio/') ? 300 * 1024 * 1024 : undefined);
    let src;
    if (ct === 'application/json') { const j = JSON.parse(b.toString()); src = (await localizeSrc(j.src || j.url || j.base64)).src; }
    else src = storeImage(b, ct);
    return send(res, 200, { ok: true, src });
  }
  if (parts[0] === 'snapshot.png' || parts[0] === 'snapshot') {
    const opts = { scale: q.get('scale') ? +q.get('scale') : 1, pad: q.get('pad') != null ? +q.get('pad') : 40, bg: q.get('bg') || '#ffffff', grid: q.get('grid') ? (+q.get('grid') || 1) : 0, maxDim: q.get('max') ? +q.get('max') : 4000 };
    if (q.get('x') != null && q.get('w') != null) opts.region = { x: +q.get('x'), y: +q.get('y') || 0, w: +q.get('w'), h: +(q.get('h') || q.get('w')) };
    if (q.get('view')) {
      const v = viewers().filter((c) => c.kind === 'human' && c.viewport);
      const pick = v.find((c) => c.name === q.get('view') || c.id === q.get('view')) || v[0];
      if (pick) opts.region = pick.viewport;
    }
    if (q.get('ids')) { const set = new Set(q.get('ids').split(',')); opts.only = set; }
    let objs = allObjects();
    if (opts.only) { objs = objs.filter((o) => opts.only.has(o.id) || opts.only.has(o.name)); delete opts.only; }
    const out = await snapshot.render(PORT, objs, opts);
    return send(res, 200, out.buffer, { 'Content-Type': 'image/png', 'X-Region': JSON.stringify(out.region), 'X-Scale': String(out.scale), 'X-Seq': String(state.seq) });
  }
  if (parts[0] === 'video') {
    // POST /api/video {url,x,y,w,h,...} -> create · GET /api/video/:id -> state · POST /api/video/:id/:action {time|rate}
    const key = parts[1] ? decodeURIComponent(parts[1]) : null;
    if (!key && m === 'GET') return send(res, 200, allObjects().filter((o) => o.type === 'video').map(videoInfo));
    if (!key && m === 'POST') {
      const body = await readJson(req);
      const created = await opCreate([Object.assign({}, body, { type: 'video' })], actor, 'api');
      agentCursor(actor, created);
      return send(res, 201, { ok: true, seq: state.seq, id: created[0].id, ids: [created[0].id], objects: created });
    }
    if (key && m === 'GET') { const o = resolveKey(key); if (!o || o.type !== 'video') return send(res, 404, { error: `video '${key}' not found` }); return send(res, 200, videoInfo(o)); }
    if (key && m === 'POST') {
      const body = await readJson(req);
      const action = parts[2] || body.action;
      for (const k of ['time', 'seconds', 't', 'rate']) if (body[k] == null && q.get(k) != null) body[k] = q.get(k);
      const o = opVideo(key, action, body, actor, 'api');
      agentCursor(actor, [o]);
      return send(res, 200, Object.assign({ ok: true, seq: state.seq }, videoInfo(o)));
    }
  }
  if (parts[0] === 'removebg' && m === 'POST') {
    // POST /api/removebg {id}  -> waits for the job (first run loads the model: ~30-60 s) -> {id, object}; the original is never modified
    const body = await readJson(req);
    const key = body.id || body.name || parts[1] || q.get('id');
    if (!key) throw new HttpErr(400, 'removebg needs {id} of an image object');
    const actor2 = req.headers['x-actor-kind'] === 'human' ? { name: actor.name, kind: 'human' } : actor;
    const o = await removeBg(decodeURIComponent(String(key)), actor2, 'api');
    agentCursor(actor2, [o]);
    return send(res, 201, { ok: true, seq: state.seq, id: o.id, ids: [o.id], object: o });
  }
  if (parts[0] === 'flipbook') {
    // POST /api/flipbook {frames|framesFromTag, x, y, w?, h?, fps?, loop?, name?} -> create · GET /api/flipbook[/:id] -> state
    // POST /api/flipbook/:id/(play|pause|toggle|step|seek|fps|loop|stop)  body {delta} | {frame (0-based) | n (1-based)} | {fps} | {loop}
    const key = parts[1] ? decodeURIComponent(parts[1]) : null;
    if (!key && m === 'GET') return send(res, 200, allObjects().filter((o) => o.type === 'flipbook').map((o) => flipInfo(o)));
    if (!key && m === 'POST') {
      const body = await readJson(req);
      const created = await opCreate([Object.assign({}, body, { type: 'flipbook' })], actor, 'api');
      agentCursor(actor, created);
      return send(res, 201, { ok: true, seq: state.seq, id: created[0].id, ids: [created[0].id], objects: created });
    }
    // frame notes: GET /api/flipbook/:id/notes · POST {n (1-based) | frame (0-based), text} · DELETE /api/flipbook/:id/notes/:noteId
    if (key && parts[2] === 'notes') {
      const o = resolveFlip(key); if (!o || o.type !== 'flipbook') return send(res, 404, { error: `flipbook '${key}' not found` });
      if (m === 'GET') return send(res, 200, flipNotes(o));
      if (m === 'POST') {
        const body = await readJson(req);
        let f = body.frame != null && body.frame !== '' ? Number(body.frame) : (body.n != null ? Number(body.n) - 1 : WB.flipbookFrame(o, Date.now()));
        if (!isFinite(f) || f < 0 || f >= o.frames.length) throw new HttpErr(400, `frame out of range (1-${o.frames.length})`);
        const text = String(body.text || '').trim(); if (!text) throw new HttpErr(400, 'note needs text');
        const fr = o.frames[Math.round(f)], note = { id: 'n' + crypto.randomBytes(4).toString('hex'), fr: { x: fr.x, y: fr.y, w: fr.w, h: fr.h }, text, by: actor.name, at: new Date().toISOString() };
        const [u] = await opUpdate([{ id: o.id, notes: (o.notes || []).concat([note]) }], actor, 'api');
        agentCursor(actor, [u]);
        return send(res, 201, Object.assign({ ok: true, seq: state.seq, note: noteOut(Object.assign({}, note, { n: Math.round(f) })) }, flipNotes(u)));
      }
      if (m === 'DELETE' && parts[3]) {
        const nid = decodeURIComponent(parts[3]), list = o.notes || [];
        if (!list.some((q) => q.id === nid)) return send(res, 404, { error: `note '${nid}' not found` });
        const [u] = await opUpdate([{ id: o.id, notes: list.filter((q) => q.id !== nid) }], actor, 'api');
        return send(res, 200, Object.assign({ ok: true, seq: state.seq }, flipNotes(u)));
      }
      throw new HttpErr(405, 'notes: GET, POST {n|frame, text}, DELETE /notes/:noteId');
    }
    // timeline v1: POST /api/flipbook/:id/audio {src|url, offset?, volume?, muted?, name?} | {remove:true}  (partial updates keep the rest)
    //              POST /api/flipbook/:id/move {from (1-based), to (1-based), count?}   ·   POST /api/flipbook/:id/hold {n (1-based), hold, count?}
    if (key && m === 'POST' && (parts[2] === 'audio' || parts[2] === 'move' || parts[2] === 'hold')) {
      const o = resolveFlip(key); if (!o || o.type !== 'flipbook') return send(res, 404, { error: `flipbook '${key}' not found` });
      const body = await readJson(req), N = o.frames.length;
      let patch;
      if (parts[2] === 'audio') {
        if (body.remove || body.src === null || body.off) patch = { id: o.id, audio: null };
        else {
          const cur = o.audio || {}, a = Object.assign({}, cur);
          let src = body.src || body.url;
          if (src) {
            if (!String(src).startsWith('/uploads/')) src = await localizeAudio(String(src));
            if (src !== cur.src) { a.src = src; delete a.dur; if (body.offset == null) a.offset = 0; a.name = body.name || path.basename(String(body.url || body.src).split('?')[0]); }
          }
          if (!a.src) throw new HttpErr(400, 'audio needs {src|url} (an /uploads/... path, http(s) URL or data: URL)');
          if (body.offset != null) a.offset = Number(body.offset) || 0;
          if (body.nudge != null) a.offset = (Number(a.offset) || 0) + (Number(body.nudge) || 0);
          if (body.volume != null) a.volume = Number(body.volume);
          if (body.muted != null) a.muted = body.muted === true || body.muted === 'true' || body.muted === 'on' || body.muted === 1;
          if (body.name) a.name = String(body.name);
          patch = { id: o.id, audio: a };
        }
      } else if (parts[2] === 'move') {
        const from = Math.round(Number(body.from)) - 1, count = Math.max(1, Math.round(Number(body.count) || 1)), to = Math.round(Number(body.to)) - 1;
        if (!(from >= 0 && from + count <= N)) throw new HttpErr(400, `from/count out of range (frames 1-${N})`);
        if (!(to >= 0 && to <= N - count)) throw new HttpErr(400, `to out of range (1-${N - count + 1} for a block of ${count})`);
        const idxs = []; for (let k = 0; k < count; k++) idxs.push(from + k);
        const r = flipMoveFrames(o.frames, idxs, to);
        patch = flipFramesPatch(o, r.frames, { frame: r.to, playing: false });
      } else {
        const n0 = Math.round(Number(body.n != null ? body.n : body.frame + 1)) - 1, count = Math.max(1, Math.round(Number(body.count) || 1)), h = Math.round(Number(body.hold));
        if (!(n0 >= 0 && n0 + count <= N)) throw new HttpErr(400, `frame out of range (1-${N})`);
        if (!(h >= 1 && h <= WB.FLIP_HOLD_MAX)) throw new HttpErr(400, `hold must be 1-${WB.FLIP_HOLD_MAX} ticks`);
        const frames = JSON.parse(JSON.stringify(o.frames));
        for (let k = n0; k < n0 + count; k++) { if (h > 1) frames[k].hold = h; else delete frames[k].hold; }
        patch = flipFramesPatch(o, frames);
      }
      const [u] = await opUpdate([patch], actor, 'api');
      agentCursor(actor, [u]);
      return send(res, 200, Object.assign({ ok: true, seq: state.seq }, flipInfo(u)));
    }
    // layers v1: GET /api/flipbook/:id/layers · POST /api/flipbook/:id/layers {op, layer, ...} (see AGENT_GUIDE "Layers")
    if (key && parts[2] === 'layers') {
      const o = resolveFlip(key); if (!o || o.type !== 'flipbook') return send(res, 404, { error: `flipbook '${key}' not found` });
      if (m === 'GET') return send(res, 200, flipLayersInfo(o));
      if (m !== 'POST') return send(res, 405, { error: 'GET or POST' });
      const body = await readJson(req);
      const patches = flipLayersOp(o, body);
      if (patches.length) { const us = await opUpdate(patches, actor, 'api'); agentCursor(actor, us.slice(0, 1)); }
      return send(res, 200, Object.assign({ ok: true, seq: state.seq }, flipLayersInfo(state.objects[o.id] || o)));
    }
    if (key && m === 'GET') { const o = resolveFlip(key); if (!o || o.type !== 'flipbook') return send(res, 404, { error: `flipbook '${key}' not found` }); return send(res, 200, flipInfo(o)); }
    if (key && m === 'POST') {
      const body = await readJson(req);
      const action = parts[2] || body.action;
      for (const k of ['delta', 'frame', 'n', 'fps', 'loop', 'speed']) if (body[k] == null && q.get(k) != null) body[k] = q.get(k);
      const o = opFlip(key, action, body, actor, 'api');
      agentCursor(actor, [o]);
      return send(res, 200, Object.assign({ ok: true, seq: state.seq }, flipInfo(o)));
    }
  }
  if (parts[0] === 'ops' && (m === 'POST' || m === 'PUT')) {
    /* Batch of mixed operations in ONE request: [{op:'add',...object}, {op:'set'|'move',id,...patch}, {op:'del',id|ids}] or {ops:[...]}.
     * Consecutive ops of the same kind are coalesced into a single create/update/delete (one seq bump, one broadcast, one save),
     * executed strictly in order (so a connector can reference a box added earlier in the same batch).
     * Options (query or body): ret=ids (default) | full ; simplify=<tol> for freehand paths ; fast=1 ignores `animate`.
     * A failing run is rejected as a whole (nothing from it is applied); runs before it stay applied and the error says how many. */
    let body = await readJson(req, true);
    if (body && !Array.isArray(body) && typeof body.op === 'string') body = [body];   // a single op
    const ops = Array.isArray(body) ? body : Array.isArray(body.ops) ? body.ops : null;
    if (!ops) throw new HttpErr(400, 'ops expects [{op:"add"|"set"|"move"|"del", ...}] or {ops:[...]}');
    const ret = q.get('ret') || (body && body.ret) || 'ids';
    const simp = q.get('simplify') != null ? +q.get('simplify') : (body && body.simplify != null ? +body.simplify : null);
    const kindOf = (o) => { const k = String(o && o.op || '').toLowerCase(); return k === 'add' || k === 'create' ? 'add' : k === 'set' || k === 'update' || k === 'patch' || k === 'move' ? 'set' : k === 'del' || k === 'delete' || k === 'rm' ? 'del' : null; };
    const results = new Array(ops.length), touched = []; const full = [];
    let i = 0, applied = 0;
    try {
      while (i < ops.length) {
        const k = kindOf(ops[i]); if (!k) throw new HttpErr(400, `unknown op '${ops[i] && ops[i].op}' (add | set | move | del)`);
        let j = i;
        while (j < ops.length && kindOf(ops[j]) === k) j++;   // a run of same-kind ops = ONE create/update/delete (patches inside a run apply in order)
        const run = ops.slice(i, j).map((o) => { const c = Object.assign({}, o); delete c.op; return c; });
        if (k === 'add') {
          if (simp != null) run.forEach((o) => { if (o.simplify == null) o.simplify = simp; });
          const created = await opCreate(run, actor, 'api');
          created.forEach((o, n) => { results[i + n] = { op: 'add', id: o.id, name: o.name }; }); touched.push(created[created.length - 1]); if (ret === 'full') full.push(...created);
        } else if (k === 'set') {
          let animate = (run.find((p) => p.animate) || {}).animate;
          if (animate && typeof animate === 'number') animate = { durationMs: animate }; if (animate === true) animate = { durationMs: 600 };
          if (res._fast) animate = null;
          run.forEach((p) => { delete p.animate; if (simp != null && p.simplify == null) p.simplify = simp; });
          const updated = await opUpdate(run, actor, 'api', animate);
          updated.forEach((o, n) => { results[i + n] = { op: 'set', id: o.id }; }); touched.push(updated[updated.length - 1]); if (ret === 'full') full.push(...updated);
        } else {
          const keys = run.flatMap((o) => (Array.isArray(o.ids) ? o.ids : [o.id != null ? o.id : o.name]));
          const pre = keys.map((kk) => resolveKey(String(kk))).filter(Boolean);
          if (pre.length) touched.push(pre[pre.length - 1]);
          const ids = opDelete(keys, actor, 'api');
          run.forEach((o, n) => { results[i + n] = { op: 'del', deleted: ids.length }; });
        }
        applied = j; i = j;
      }
    } catch (e) {
      if (e instanceof HttpErr || e.code) e.message = `ops #${i}${applied ? ` (ops 0-${applied - 1} were applied)` : ''}: ${e.message}`;
      throw e;
    }
    if (touched.length) agentCursor(actor, [touched[touched.length - 1]]);   // one cursor update for the whole batch
    return send(res, 200, ret === 'full' ? { ok: true, seq: state.seq, count: ops.length, results, objects: full } : { ok: true, seq: state.seq, count: ops.length, results });
  }
  if (parts[0] === 'objects') {
    const key = parts[1] ? decodeURIComponent(parts.slice(1).join('/')) : null;
    if (m === 'GET') {
      if (!key) return send(res, 200, allObjects());
      const o = resolveKey(key); return o ? send(res, 200, o) : send(res, 404, { error: `object '${key}' not found` });
    }
    if (m === 'POST' && !key) {
      const body = await readJson(req);
      const arr = Array.isArray(body) ? body : Array.isArray(body.objects) ? body.objects : [body];
      if (q.get('simplify') != null) arr.forEach((o) => { if (o && typeof o === 'object' && o.simplify == null) o.simplify = +q.get('simplify'); });   // ?simplify=0.3 for every freehand path in the request
      const created = await opCreate(arr, actor, 'api');
      agentCursor(actor, created);
      const ret = q.get('ret');   // ?ret=ids -> don't echo the created objects back (big for strokes / over a tunnel)
      return send(res, 201, { ok: true, seq: state.seq, ids: created.map((o) => o.id), id: created.length === 1 ? created[0].id : undefined, objects: ret === 'ids' ? undefined : created });
    }
    if (m === 'PATCH' || m === 'PUT' || (m === 'POST' && key)) {
      const body = await readJson(req);
      let patches, animate;
      if (key) { patches = [Object.assign({}, body, { id: key })]; animate = body.animate; }
      else if (Array.isArray(body)) { patches = body; animate = (body.find((b) => b.animate) || {}).animate; }
      else if (Array.isArray(body.patches)) { patches = body.patches; animate = body.animate; }
      else if (Array.isArray(body.ids)) { patches = body.ids.map((id) => Object.assign({}, body.props || {}, { id })); animate = body.animate; }
      else throw new HttpErr(400, 'batch PATCH expects [{id,...}], {patches:[...]}, or {ids:[...], props:{...}}');
      if (animate && typeof animate === 'number') animate = { durationMs: animate };
      if (animate === true) animate = { durationMs: 600 };
      if (res._fast) animate = null;   // ?fast=1: snap instead of gliding ("show my work" = pass animate without fast)
      patches.forEach((p) => delete p.animate);
      if (q.get('simplify') != null) patches.forEach((p) => { if (p && p.simplify == null) p.simplify = +q.get('simplify'); });
      const updated = await opUpdate(patches, actor, 'api', animate);
      agentCursor(actor, updated, animate);
      return send(res, 200, q.get('ret') === 'ids' ? { ok: true, seq: state.seq, ids: updated.map((o) => o.id) } : { ok: true, seq: state.seq, objects: updated });
    }
    if (m === 'DELETE') {
      let keys = key ? [key] : (q.get('ids') || '').split(',').filter(Boolean);
      if (!key && !keys.length) { const b = await readJson(req); keys = Array.isArray(b) ? b : (b.ids || []); }
      const pre = keys.map((k) => resolveKey(String(k))).filter(Boolean);
      agentCursor(actor, pre);
      const ids = opDelete(keys, actor, 'api');
      if (key && !ids.length) return send(res, 404, { error: `object '${key}' not found` });
      return send(res, 200, { ok: true, seq: state.seq, deleted: ids });
    }
  }
  return send(res, 404, { error: 'unknown endpoint', endpoints: ['GET /api/board', 'GET/PATCH/DELETE /api/objects/:id', 'POST/PATCH/DELETE /api/objects', 'POST /api/ops (batch add/set/move/del in one request)', 'POST /api/clear', 'GET /api/snapshot.png', 'GET /api/events?since=', 'GET /api/viewers', 'POST /api/upload', 'POST /api/video', 'GET /api/video/:id', 'POST /api/video/:id/(play|pause|toggle|seek|rate|stop)', 'POST /api/flipbook', 'GET /api/flipbook/:id', 'POST /api/flipbook/:id/(play|pause|toggle|step|seek|fps|loop|stop|speed)', 'GET/POST /api/flipbook/:id/notes', 'POST /api/flipbook/:id/(audio|move|hold)', 'GET/POST /api/flipbook/:id/layers {op}', 'DELETE /api/flipbook/:id/notes/:noteId', 'POST /api/removebg {id}',
    'GET/POST /api/boards', 'GET/PATCH/DELETE /api/boards/:id', 'GET/POST /api/boards/trash', 'POST /api/save {label?}', 'GET /api/versions[?board=|all=1]', 'GET /api/backups', 'GET /api/history/:id/snapshot.png',
    'board-scoped: /b/<board>/api/... | ?board=<id> | X-Board: <id>'] });
}

const server = http.createServer(async (req, res) => {
  res._t0 = process.hrtime.bigint(); res._ae = /\bgzip\b/i.test(req.headers['accept-encoding'] || ''); res._remote = !!(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']);   // gzip big bodies only for tunnelled clients or ?fast=1 (on loopback it costs CPU for nothing)
  const url = new URL(req.url, 'http://x');
  try {
    // opening a page with ?key=<key> stores the key in a cookie and strips it from the URL (so it doesn't stay in history / screenshots)
    if (req.method === 'GET' && !/\/api\//.test(url.pathname) && url.searchParams.has('key') && !url.pathname.startsWith('/uploads/')) {
      const ok = keyEq(url.searchParams.get('key')); url.searchParams.delete('key');
      const loc = url.pathname + (url.search || '');
      if (ok) { res.writeHead(302, { 'Set-Cookie': keyCookie(req), Location: loc, 'Cache-Control': 'no-store' }); return res.end(); }
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(KEY_PAGE.replace('<p>This board', '<p style="color:#b00">Wrong key.</p><p>This board'));
    }
    // board-scoped prefix: /b/<id>  (page)  and  /b/<id>/api/...  (API)
    const bm = /^\/b\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (bm) {
      const id = decodeURIComponent(bm[1]), rest = bm[2] || '/';
      if (rest.startsWith('/api/')) {
        if (apiGate(req, res, url, rest)) return;
        const b = loadBoard(id); if (!b) return send(res, 404, { error: `board '${id}' not found` });
        url.pathname = rest;
        return await boardCtx.run(b, () => handleApi(req, res, url));
      }
      if (rest === '/' || rest === '/index.html' || /^\/animate\/[^/]+\/?$/.test(rest)) {   // board page (or its Animation mode deep link)
        if (!boardExists(id)) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(`<!doctype html><meta charset="utf-8"><title>Board not found</title><p style="font:15px system-ui;margin:40px">Board <b>${String(id).replace(/[<>&"]/g, '')}</b> not found. <a href="/">Open the main board</a></p>`); }
        return servePage(req, res);
      }
      url.pathname = rest;   // static assets under /b/<id>/... resolve like at the root
    }
    if (url.pathname.startsWith('/api/')) {
      if (apiGate(req, res, url, url.pathname)) return;
      const id = url.searchParams.get('board') || req.headers['x-board'] || DEFAULT_BOARD;
      const b = loadBoard(String(id)); if (!b) return send(res, 404, { error: `board '${id}' not found` });
      return await boardCtx.run(b, () => handleApi(req, res, url));
    }
    if (url.pathname === '/' || url.pathname === '/index.html' || /^\/animate\/[^/]+\/?$/.test(url.pathname)) return servePage(req, res);
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (url.pathname === '/vendor/fabric.min.js') return serveFile(res, path.join(ROOT, 'node_modules/fabric/dist/fabric.min.js'), 'public, max-age=86400');
    if (url.pathname === '/AGENT_GUIDE.md') return serveFile(res, path.join(ROOT, 'AGENT_GUIDE.md'));
    if (url.pathname.startsWith('/uploads/')) { if (REQUIRE_VIEW_KEY && !authOf(req, null).ok) return send(res, 401, { error: 'access key required' }); }
    if (url.pathname.startsWith('/uploads/')) return serveFile(res, path.join(UPLOADS, path.basename(url.pathname)), (REQUIRE_VIEW_KEY ? 'private' : 'public') + ', max-age=31536000, immutable', req);
    const f = path.normalize(path.join(ROOT, 'public', url.pathname));
    if (!f.startsWith(path.join(ROOT, 'public'))) return send(res, 403, 'forbidden');
    return serveFile(res, f);
  } catch (e) {
    const code = e.code && Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) console.error(e);
    return send(res, code, { error: e.message });
  }
});

/* ---------------- WebSocket ---------------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 * 1024, verifyClient: ({ req }, cb) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch (e) { return cb(false, 400); }
  const a = authOf(req, url, { allowQuery: true });
  if (REQUIRE_VIEW_KEY && !a.ok) return cb(false, 401, 'access key required');
  if (a.via === 'cookie' && !sameOrigin(req)) return cb(false, 403, 'cross-site websocket refused');
  req._wbWrite = a.ok; cb(true);
} });
let clientCounter = 0;
function presence() { broadcast({ t: 'presence', viewers: viewers().map(({ id, name, kind }) => ({ id, name, kind })) }); }
wss.on('connection', (ws, req) => {
  let bid = DEFAULT_BOARD;
  try { bid = new URL(req.url, 'http://x').searchParams.get('board') || DEFAULT_BOARD; } catch (e) { }
  const board = loadBoard(bid);
  if (!board) { try { ws.send(JSON.stringify({ t: 'error', error: `board '${bid}' not found` })); } catch (e) { } return ws.close(4404, 'board not found'); }
  boardCtx.run(board, () => onConnection(ws, board, !!req._wbWrite));
});
function onConnection(ws, board, canWrite) {
  const info = { id: 'c' + (++clientCounter) + crypto.randomBytes(2).toString('hex'), name: 'Guest', kind: 'human' };
  Object.defineProperty(info, 'board', { value: board.id, enumerable: false });   // not sent to clients
  clients.set(ws, info);
  ws.isAlive = true; ws.on('pong', () => (ws.isAlive = true));
  ws.send(JSON.stringify({ t: 'init', you: info, canWrite, seq: state.seq, now: Date.now(), objects: allObjects() }));
  ws.on('message', (raw) => boardCtx.run(board, () => onMessage(raw)));
  async function onMessage(raw) {
    let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
    const actor = { name: info.name, kind: 'human' };
    if (!canWrite && ['live', 'video', 'removebg', 'flipbook', 'op'].includes(msg.t)) {   // view-only connection: no edits
      if (msg.t !== 'live') ws.send(JSON.stringify({ t: 'error', error: 'read-only: open the board with ?key=<access key> to edit', code: 'read-only', ref: msg.ref }));
      return;
    }
    try {
      switch (msg.t) {
        case 'hello': info.name = String(msg.name || 'Guest').slice(0, 40); presence(); break;
        case 'viewport': info.viewport = msg.viewport; break;
        case 'cursor': info.cursor = { x: msg.x, y: msg.y }; broadcast({ t: 'cursor', origin: info.id, name: info.name, kind: 'human', x: msg.x, y: msg.y }, ws); break;
        case 'live': broadcast({ t: 'live', origin: info.id, patches: msg.patches }, ws); break;
        case 'video': opVideo(msg.id, msg.action, { time: msg.time, rate: msg.rate, playing: msg.playing }, actor, info.id); break;
        case 'removebg':   // long-running: reply when done, never blocks other messages
          removeBg(msg.id, actor, info.id).then((o) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'removebg', ref: msg.ref, ok: true, id: o.id, src: msg.id })))
            .catch((e) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'removebg', ref: msg.ref, ok: false, error: e.message, src: msg.id })));
          break;
        case 'flipbook': opFlip(msg.id, msg.action, { delta: msg.delta, frame: msg.frame, fps: msg.fps, loop: msg.loop, playing: msg.playing, speed: msg.speed }, actor, info.id); break;
        case 'ping': ws.send(JSON.stringify({ t: 'pong', ref: msg.ref, now: Date.now() })); break;
        case 'op': {
          const op = msg.op || {};
          if (op.kind === 'create') await opCreate(op.objects || [], actor, info.id);
          else if (op.kind === 'update') await opUpdate(op.patches || [], actor, info.id, op.animate);
          else if (op.kind === 'delete') opDelete(op.ids || [], actor, info.id);
          else if (op.kind === 'clear') opClear(actor, info.id);
          break;
        }
      }
    } catch (e) {
      ws.send(JSON.stringify({ t: 'error', error: e.message, ref: msg.ref }));
    }
  }
  ws.on('close', () => boardCtx.run(board, () => { clients.delete(ws); presence(); }));
}
setInterval(() => { for (const ws of clients.keys()) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 30000);

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
  console.log(`whiteboard listening on http://${shown}:${PORT} (bound to ${HOST}; objects: ${Object.keys(state.objects).length}, seq ${state.seq})`);
  console.log(`  access key (${KEY_SOURCE}):\n    ${WB_KEY}`);
  console.log(`  edit in the browser:  http://${shown}:${PORT}/?key=${WB_KEY}`);
  console.log(`  give a bot access:    export WB_URL=http://${shown}:${PORT} WB_KEY=${WB_KEY}   (then ./wb health)`);
  console.log(`  viewing is ${REQUIRE_VIEW_KEY ? 'PROTECTED by the key' : 'open to anyone who can reach this URL (set WB_REQUIRE_KEY_FOR_VIEW=1 to change)'}; writes always need the key.`);
  snapshot.warm(PORT, WB_KEY).catch((e) => console.error('snapshot warmup failed:', e.message));
});
process.on('SIGTERM', () => {
  for (const b of boards.values()) { try { if (b.id === DEFAULT_BOARD || b.saveTimer) writeBoard(b); } catch (e) { console.error('save on exit failed', b.id, e.message); } }
  snapshot.close().finally(() => process.exit(0));
});
