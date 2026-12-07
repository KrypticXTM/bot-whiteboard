/* File ▾ menu: New board / Open (boards, versions, backups) / Save (Ctrl+S) / Save as version / Recent / Copy link / Rename,
 * PNG export of a selection (File menu + right-click on the canvas).
 * The live board is never overwritten from here: backups and versions only open as a NEW board copy (or a read-only preview). */
(function () {
  'use strict';
  const A = window.WBApp, WB = window.WB;
  if (!A) return;
  const BOARD = window.WB_BOARD || 'default';
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (m, ms) => (A.toast ? A.toast(m, ms) : alert(m));
  const linkFor = (id) => location.origin + (id === 'default' ? '/' : '/b/' + encodeURIComponent(id));
  let boardName = BOARD === 'default' ? 'Main board' : BOARD;
  async function api(path, opts) {
    const r = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json', 'X-Actor': A.getMe ? A.getMe() : 'Guest' } }, opts || {}));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  }
  const bq = (p) => p + (p.includes('?') ? '&' : '?') + 'board=' + encodeURIComponent(BOARD);
  function when(iso) {
    if (!iso) return '–';
    const d = new Date(iso), now = new Date(), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const dd = Math.round((day(now) - day(d)) / 864e5), mins = Math.round((now - d) / 6e4);
    const rel = mins < 1 ? 'just now' : mins < 60 ? mins + ' min ago' : mins < 24 * 60 ? Math.round(mins / 60) + ' h ago' : '';
    const base = dd === 0 ? 'Today ' + t : dd === 1 ? 'Yesterday ' + t : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + t;
    return rel ? `${base} · ${rel}` : base;
  }
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; } catch (e) { }
    const ta = document.createElement('textarea'); ta.value = t; ta.style.cssText = 'position:fixed;left:-9999px'; document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (e) { } ta.remove(); return ok;
  }

  /* ---------- recent boards (localStorage + server names) ---------- */
  const RKEY = 'wb-recent-boards';
  const getRecent = () => { try { return JSON.parse(localStorage.getItem(RKEY) || '[]').filter((x) => x && x.id); } catch (e) { return []; } };
  const setRecent = (l) => { try { localStorage.setItem(RKEY, JSON.stringify(l.slice(0, 8))); } catch (e) { } };
  function touchRecent(id, name) { setRecent([{ id, name, at: Date.now() }].concat(getRecent().filter((x) => x.id !== id))); }

  /* ---------- toolbar label ---------- */
  const btn = $('#fileBtn'), nameEl = $('#boardName');
  function showName() {
    if (nameEl) { nameEl.textContent = boardName; nameEl.title = 'Current board: ' + boardName + (BOARD === 'default' ? ' (main board)' : ' · ' + linkFor(BOARD)); }
    if (btn) btn.title = 'File – board: ' + boardName;
    if (BOARD !== 'default') document.title = boardName + ' – Whiteboard';
  }
  showName(); touchRecent(BOARD, boardName);
  api('/api/boards/' + encodeURIComponent(BOARD)).then((b) => { boardName = b.name; showName(); touchRecent(BOARD, boardName); }).catch(() => { });

  /* ---------- dropdown menu ---------- */
  const menu = document.createElement('div'); menu.id = 'fileMenu'; menu.className = 'fm-pop'; menu.hidden = true; document.body.appendChild(menu);
  function item(label, key, fn, opts) { return { label, key, fn, disabled: opts && opts.disabled, title: opts && opts.title }; }
  function renderMenu(boardsById) {
    const sel = A.selectedIds();
    const rec = getRecent().filter((r) => !boardsById || boardsById[r.id]).slice(0, 6);
    const items = [
      item('New board…', '', newBoardDialog),
      item('Open…', '', openDialog),
      'sep',
      item('Save', 'Ctrl+S', () => doSave()),
      item('Save as version…', '', () => saveAsVersion()),
      'sep',
      { head: 'Recent boards' },
      ...(rec.length ? rec.map((r) => item((r.id === BOARD ? '✓ ' : '') + ((boardsById && boardsById[r.id] && boardsById[r.id].name) || r.name || r.id), '', () => goBoard(r.id), { title: linkFor(r.id) })) : [{ note: 'No recent boards yet' }]),
      'sep',
      item('Copy board link', '', copyLink),
      item('Rename board…', '', renameBoard),
      item('Delete this board…', '', () => confirmDeleteBoard(BOARD, boardName), {
        disabled: BOARD === 'default',
        title: BOARD === 'default' ? 'The main board cannot be deleted' : 'Move this board to trash (can be restored)'
      }),
      'sep',
      item('Select connected drawing', '', () => {
        const ids = A.selectedIds(); if (!ids.length) return toast('Select an object first', 1500);
        if (!A.selectConnected) return toast('Connected select unavailable', 1500);
        A.selectConnected(ids[0]);
      }, { disabled: !sel.length, title: sel.length ? 'Grow selection to every unlocked neighbour within ~10 units' : 'Select an object first' }),
      item('Export selection as PNG', '', () => exportSelection(false), { disabled: !sel.length, title: sel.length ? '' : 'Select objects first' }),
      item('Export selection as PNG (transparent)', '', () => exportSelection(true), { disabled: !sel.length }),
    ];
    menu.innerHTML = '';
    for (const it of items) {
      if (it === 'sep') { menu.appendChild(document.createElement('hr')); continue; }
      if (it.head) { const h = document.createElement('div'); h.className = 'fm-head'; h.textContent = it.head; menu.appendChild(h); continue; }
      if (it.note) { const h = document.createElement('div'); h.className = 'fm-note'; h.textContent = it.note; menu.appendChild(h); continue; }
      const b = document.createElement('button'); b.className = 'fm-item'; b.disabled = !!it.disabled; if (it.title) b.title = it.title;
      if (it.label && String(it.label).startsWith('Delete this board')) b.classList.add('fm-del');
      b.innerHTML = `<span>${esc(it.label)}</span>${it.key ? `<kbd>${esc(it.key)}</kbd>` : ''}`;
      b.addEventListener('click', () => { closeMenus(); it.fn(); });
      menu.appendChild(b);
    }
  }
  function placeUnder(el, pop) { const r = el.getBoundingClientRect(); pop.style.left = Math.round(r.left) + 'px'; pop.style.top = Math.round(r.bottom + 4) + 'px'; }
  async function openMenu() {
    renderMenu(null); menu.hidden = false; placeUnder(btn, menu); btn.classList.add('on');
    try {   // refresh names / drop deleted boards
      const j = await api('/api/boards'); const by = {}; j.boards.forEach((b) => (by[b.id] = b));
      setRecent(getRecent().filter((r) => by[r.id]).map((r) => Object.assign(r, { name: by[r.id].name })));
      if (!menu.hidden) renderMenu(by);
    } catch (e) { }
  }
  function closeMenus() { menu.hidden = true; ctx.hidden = true; if (btn) btn.classList.remove('on'); }
  if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden ? openMenu() : closeMenus(); });
  document.addEventListener('mousedown', (e) => { if (!menu.contains(e.target) && !ctx.contains(e.target) && e.target !== btn) closeMenus(); }, true);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && (!menu.hidden || !ctx.hidden)) { closeMenus(); e.stopPropagation(); } }, true);
  window.addEventListener('resize', closeMenus);

  /* ---------- modal dialog ---------- */
  let modal = null;
  function dialog(title, bodyHtml, wide) {
    closeDialog();
    modal = document.createElement('div'); modal.className = 'fm-modal';
    modal.innerHTML = `<div class="fm-dlg${wide ? ' wide' : ''}" role="dialog" aria-label="${esc(title)}"><div class="fm-dlg-h"><b>${esc(title)}</b><button class="fm-x" title="Close (Esc)">✕</button></div><div class="fm-dlg-b">${bodyHtml}</div></div>`;
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) closeDialog(); });
    modal.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') closeDialog(); });   // keep board shortcuts out of the dialog
    ['keyup', 'paste', 'copy', 'cut'].forEach((ev) => modal.addEventListener(ev, (e) => e.stopPropagation()));
    $('.fm-x', modal).addEventListener('click', closeDialog);
    document.body.appendChild(modal);
    return modal;
  }
  function closeDialog() { if (modal) { modal.remove(); modal = null; } }
  function linkBlock(b) {
    const url = linkFor(b.id);
    return `<div class="fm-link"><input readonly value="${esc(url)}"><button class="fm-btn fm-copy">Copy</button></div>
      <div class="fm-row"><button class="fm-btn primary fm-open">Open board</button><button class="fm-btn fm-open-tab">Open in new tab</button></div>`;
  }
  function wireLink(root, b) {
    const url = linkFor(b.id);
    $('.fm-copy', root).addEventListener('click', async (e) => { const ok = await copyText(url); e.target.textContent = ok ? 'Copied ✓' : 'Copy failed'; });
    $('.fm-open', root).addEventListener('click', () => goBoard(b.id));
    $('.fm-open-tab', root).addEventListener('click', () => { touchRecent(b.id, b.name); window.open(url, '_blank'); });
  }
  function goBoard(id) { if (id === BOARD) { closeDialog(); return; } location.href = linkFor(id); }

  /* ---------- New board ---------- */
  function newBoardDialog() {
    const m = dialog('New board', `<label class="fm-lbl">Board name <input id="fmNewName" type="text" maxlength="120" placeholder="Untitled board" autocomplete="off"></label>
      <div class="fm-row"><button class="fm-btn primary" id="fmCreate">Create</button><button class="fm-btn fm-cancel">Cancel</button></div><div id="fmNewOut"></div>`);
    const inp = $('#fmNewName', m); setTimeout(() => inp.focus(), 0);
    $('.fm-cancel', m).addEventListener('click', closeDialog);
    const go = async () => {
      const name = inp.value.trim() || 'Untitled board';
      $('#fmCreate', m).disabled = true;
      try {
        const j = await api('/api/boards', { method: 'POST', body: JSON.stringify({ name }) });
        touchRecent(j.board.id, j.board.name);
        const out = $('#fmNewOut', m); out.innerHTML = `<p class="fm-ok">✓ Created “${esc(j.board.name)}” – empty board with its own link:</p>` + linkBlock(j.board);
        wireLink(out, j.board); $('.fm-open', out).focus();
      } catch (e) { toast('⚠ Could not create board: ' + e.message, 4000); $('#fmCreate', m).disabled = false; }
    };
    $('#fmCreate', m).addEventListener('click', go);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }

  /* ---------- Open ---------- */
  async function openDialog() {
    const m = dialog('Open', `<div class="fm-open-wrap"><div class="fm-lists"><div id="fmBoards"><div class="fm-note">Loading boards…</div></div><div id="fmHist"><div class="fm-note">Loading versions & backups…</div></div></div>
      <div class="fm-preview" id="fmPrev"><div class="fm-note">Select “Preview” on a version or backup to see it here (read-only).</div></div></div>`, true);
    try {
      const j = await api('/api/boards');
      const rows = j.boards.sort((a, b) => (a.default ? -1 : b.default ? 1 : a.updated < b.updated ? 1 : -1)).map((b) => `<tr data-id="${esc(b.id)}" data-name="${esc(b.name)}" class="fm-board${b.id === BOARD ? ' cur' : ''}${b.default ? ' fm-main' : ''}">
        <td><a href="${esc(linkFor(b.id))}" class="fm-bname">${esc(b.name)}</a>${b.default ? ' <span class="fm-tag">main</span>' : ''}${b.id === BOARD ? ' <span class="fm-tag cur">open</span>' : ''}</td>
        <td>${esc(when(b.updated))}</td><td class="num">${b.objects}</td><td class="fm-acts"><button class="fm-btn sm fm-tab" title="Open in a new tab">↗</button>${b.default ? '' : '<button class="fm-btn sm danger fm-bdel" title="Delete board (moves to trash)">🗑</button>'}</td></tr>`).join('');
      $('#fmBoards', m).innerHTML = `<h4>Boards</h4><table class="fm-tbl"><thead><tr><th>Name</th><th>Last modified</th><th class="num">Objects</th><th></th></tr></thead><tbody>${rows}</tbody></table>
        <p class="fm-sub">Deleting a board moves it to server trash (data/trash/) — it can be restored. The main board cannot be deleted.</p>`;
      m.querySelectorAll('tr.fm-board').forEach((tr) => {
        const id = tr.dataset.id, name = tr.dataset.name;
        $('.fm-bname', tr).addEventListener('click', (e) => { e.preventDefault(); goBoard(id); });
        $('.fm-tab', tr).addEventListener('click', () => window.open(linkFor(id), '_blank'));
        const del = $('.fm-bdel', tr); if (del) del.addEventListener('click', () => confirmDeleteBoard(id, name, () => openDialog()));
      });
    } catch (e) { $('#fmBoards', m).innerHTML = `<div class="fm-note">⚠ ${esc(e.message)}</div>`; }
    try {
      const [v, bk] = await Promise.all([api('/api/versions?all=1'), api('/api/backups')]);
      const row = (h, title, sub) => `<tr data-id="${esc(h.id)}" data-kind="${h.kind}" data-name="${esc(title)}"><td><div class="fm-htitle">${esc(title)}</div><div class="fm-sub">${esc(sub)}</div></td>
        <td>${esc(when(h.savedAt))}</td><td class="num">${h.objects}</td><td class="fm-acts"><button class="fm-btn sm fm-prev">Preview</button><button class="fm-btn sm primary fm-asnew">Open as new board</button></td></tr>`;
      const vr = v.versions.map((x) => row(x, x.label || 'Saved version', `${x.boardName}${x.board === BOARD ? ' (this board)' : ''} · ${x.file}`)).join('');
      const br = bk.backups.map((x) => row(x, x.name, `${x.source} · ${x.path}`)).join('');
      $('#fmHist', m).innerHTML = `<h4>Versions &amp; backups <span class="fm-sub">read-only – opening makes a new board copy; the live board is never overwritten</span></h4>
        <table class="fm-tbl"><thead><tr><th>Version / backup</th><th>Saved</th><th class="num">Objects</th><th></th></tr></thead>
        <tbody><tr class="fm-sect"><td colspan="4">Saved versions (${v.count})</td></tr>${vr || '<tr><td colspan="4" class="fm-note">No saved versions yet – use File ▸ Save (Ctrl+S).</td></tr>'}
        <tr class="fm-sect"><td colspan="4">Backups (${bk.count})</td></tr>${br || '<tr><td colspan="4" class="fm-note">No backups found.</td></tr>'}</tbody></table>`;
      m.querySelectorAll('#fmHist tr[data-id]').forEach((tr) => {
        $('.fm-prev', tr).addEventListener('click', () => {
          m.querySelectorAll('#fmHist tr.sel').forEach((x) => x.classList.remove('sel')); tr.classList.add('sel');
          $('#fmPrev', m).innerHTML = `<div class="fm-htitle">${esc(tr.dataset.name)}</div><div class="fm-note">Rendering preview…</div><img alt="preview" src="/api/history/${encodeURIComponent(tr.dataset.id)}/snapshot.png?max=520">`;
          const img = $('#fmPrev img', m); img.onload = () => { const n = $('#fmPrev .fm-note', m); if (n) n.remove(); }; img.onerror = () => { const n = $('#fmPrev .fm-note', m); if (n) n.textContent = '⚠ Preview failed'; };
        });
        $('.fm-asnew', tr).addEventListener('click', () => openAsNew(tr.dataset.kind, tr.dataset.id, tr.dataset.name));
      });
    } catch (e) { $('#fmHist', m).innerHTML = `<div class="fm-note">⚠ ${esc(e.message)}</div>`; }
  }
  function openAsNew(kind, id, label) {
    const m = dialog('Open as new board', `<p class="fm-sub">Copies the ${kind === 'version' ? 'saved version' : 'backup'} <b>${esc(label)}</b> into a NEW board. The current board and the ${kind} stay unchanged.</p>
      <label class="fm-lbl">New board name <input id="fmCopyName" type="text" maxlength="120" value="${esc(label + ' (copy)')}"></label>
      <div class="fm-row"><button class="fm-btn primary" id="fmCopyGo">Create copy</button><button class="fm-btn fm-cancel">Cancel</button></div><div id="fmCopyOut"></div>`);
    const inp = $('#fmCopyName', m); setTimeout(() => { inp.focus(); inp.select(); }, 0);
    $('.fm-cancel', m).addEventListener('click', closeDialog);
    const go = async () => {
      $('#fmCopyGo', m).disabled = true;
      try {
        const j = await api('/api/boards', { method: 'POST', body: JSON.stringify({ name: inp.value.trim() || label, from: { type: kind, id } }) });
        touchRecent(j.board.id, j.board.name);
        const out = $('#fmCopyOut', m); out.innerHTML = `<p class="fm-ok">✓ Created “${esc(j.board.name)}” with ${j.board.objects} objects:</p>` + linkBlock(j.board); wireLink(out, j.board);
      } catch (e) { toast('⚠ ' + e.message, 4000); $('#fmCopyGo', m).disabled = false; }
    };
    $('#fmCopyGo', m).addEventListener('click', go);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }

  /* ---------- Save / versions ---------- */
  let saving = false;
  async function doSave(label) {
    if (saving) return; saving = true;
    try {
      const j = await api(bq('/api/save'), { method: 'POST', body: JSON.stringify(label ? { label } : {}) });
      toast(`Saved ✓ ${new Date(j.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${label ? ' · “' + label + '”' : ''} · ${j.objects} objects`, 2600);
      return j;
    } catch (e) { toast('⚠ Save failed: ' + e.message, 5000); } finally { saving = false; }
  }
  function saveAsVersion() {
    const m = dialog('Save as version', `<label class="fm-lbl">Version name <input id="fmVerName" type="text" maxlength="120" placeholder="e.g. before blanket changes"></label>
      <div class="fm-row"><button class="fm-btn primary" id="fmVerGo">Save version</button><button class="fm-btn fm-cancel">Cancel</button></div>`);
    const inp = $('#fmVerName', m); setTimeout(() => inp.focus(), 0);
    $('.fm-cancel', m).addEventListener('click', closeDialog);
    const go = () => { const l = inp.value.trim(); closeDialog(); doSave(l || 'Named version'); };
    $('#fmVerGo', m).addEventListener('click', go);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey) saveAsVersion(); else doSave();
    }
  }, true);
  async function copyLink() { const ok = await copyText(linkFor(BOARD)); toast(ok ? '🔗 Board link copied: ' + linkFor(BOARD) : linkFor(BOARD), 3500); }
  function confirmDeleteBoard(id, name, after) {
    id = id || BOARD; name = name || boardName || id;
    if (id === 'default') return toast('The main board cannot be deleted', 2500);
    const m = dialog('Delete board?', `<p>Move <b>“${esc(name)}”</b> to trash?</p>
      <p class="fm-sub">Board id: <code>${esc(id)}</code>. This does not permanently erase it — files go to <code>data/trash/</code> and can be restored. The main board is protected.</p>
      <div class="fm-row"><button class="fm-btn danger" id="fmDelGo">Delete “${esc(name)}”</button><button class="fm-btn fm-cancel">Cancel</button></div>`);
    $('.fm-cancel', m).addEventListener('click', closeDialog);
    $('#fmDelGo', m).addEventListener('click', async () => {
      $('#fmDelGo', m).disabled = true;
      try {
        const j = await api('/api/boards/' + encodeURIComponent(id), { method: 'DELETE' });
        setRecent(getRecent().filter((r) => r.id !== id));
        closeDialog();
        toast(`🗑 “${name}” moved to trash`, 2800);
        if (id === BOARD) { location.href = '/'; return; }
        if (typeof after === 'function') after();
      } catch (e) { toast('⚠ Delete failed: ' + e.message, 5000); $('#fmDelGo', m).disabled = false; }
    });
  }
  function renameBoard() {
    const m = dialog('Rename board', `<label class="fm-lbl">Board name <input id="fmRen" type="text" maxlength="120" value="${esc(boardName)}"></label>
      <div class="fm-row"><button class="fm-btn primary" id="fmRenGo">Rename</button><button class="fm-btn fm-cancel">Cancel</button></div>`);
    const inp = $('#fmRen', m); setTimeout(() => { inp.focus(); inp.select(); }, 0);
    $('.fm-cancel', m).addEventListener('click', closeDialog);
    const go = async () => {
      try { const j = await api('/api/boards/' + encodeURIComponent(BOARD), { method: 'PATCH', body: JSON.stringify({ name: inp.value.trim() }) }); boardName = j.board.name; showName(); touchRecent(BOARD, boardName); closeDialog(); toast('Renamed to “' + boardName + '”', 1800); }
      catch (e) { toast('⚠ ' + e.message, 4000); }
    };
    $('#fmRenGo', m).addEventListener('click', go);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }

  /* ---------- PNG export (selection) ---------- */
  const all = () => Object.values(A.objs);
  function download(dataUrl, name) { const a = document.createElement('a'); a.href = dataUrl; a.download = name; document.body.appendChild(a); a.click(); a.remove(); }
  async function exportSelection(transparent, ids) {
    ids = ids || A.selectedIds();
    const list = ids.map((id) => A.objs[id]).filter(Boolean);
    if (!list.length) return toast('Select objects first', 1500);
    const r = await WB.renderBoard(list, { scale: 4, pad: 8, bg: transparent ? 'transparent' : '#ffffff', maxDim: 4000 });
    const name = `selection-${list.length}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${transparent ? '-transparent' : ''}.png`;
    download(r.dataUrl, name); toast(`⬇ ${name}`, 2200);
    return { filename: name, width: r.width, height: r.height, objects: list.length };
  }
  /* ---------- right-click Delete (any object, incl. video / flip book players) ---------- */
  const TYPE_LABEL = { image: 'image', path: 'stroke', text: 'text', rect: 'rectangle', ellipse: 'ellipse', line: 'line', arrow: 'arrow', flipbook: 'flip book player' };
  function objLabel(o) {
    if (!o) return '';
    if (o.name) return '“' + String(o.name).slice(0, 40) + '”';
    if (o.type === 'video') return o.provider === 'youtube' ? 'YouTube video' : o.provider === 'vimeo' ? 'Vimeo video' : 'video player';
    if (o.type === 'text' && o.text) { const t = String(o.text).replace(/\s+/g, ' ').trim(); return 'text “' + (t.length > 24 ? t.slice(0, 24) + '…' : t) + '”'; }
    if (o.type === 'path' && o.markup) return 'pen stroke';
    return TYPE_LABEL[o.type] || o.type;
  }
  // the object under a right-click: a video / flip book overlay (or its shield) first, else the topmost visible object at the board point
  function objectAt(e, p) {
    const el = e.target && e.target.closest && e.target.closest('.wbv, .wbf');
    if (el && el.dataset.id && A.objs[el.dataset.id]) return A.objs[el.dataset.id];
    if (!A.hitTest) return null;
    const r = 3 / ((A.zoom && A.zoom()) || 1);
    return A.hitTest(p, r, (o) => { const f = A.fab[o.id]; return f && f.visible !== false; })[0] || null;
  }
  function deleteItem(e, p, sel) {
    const o = objectAt(e, p); if (!o) return null;
    const selIds = sel.map((x) => x.id);
    if (selIds.length > 1 && selIds.includes(o.id)) {
      const ids = selIds.filter((id) => A.objs[id] && !A.objs[id].locked), nl = selIds.length - ids.length;
      if (!ids.length) return [`🔒 Delete ${selIds.length} selected – all locked`, () => { }, { disabled: true, title: 'Unlock them first (Ctrl+L)' }];
      return [`🗑 Delete ${ids.length} selected${nl ? ` (${nl} locked kept)` : ''}`, () => doDelete(ids, `${ids.length} objects`), { cls: 'fm-del' }];
    }
    const label = objLabel(o);
    if (o.locked) return [`🔒 Locked – ${label}`, () => { }, { disabled: true, title: 'Locked objects can’t be deleted. Select it and press Ctrl+L to unlock.' }];
    return [`🗑 Delete ${label}`, () => doDelete([o.id], label), { cls: 'fm-del' }];
  }
  function doDelete(ids, label) {
    ids = ids.filter((id) => A.objs[id] && !A.objs[id].locked); if (!ids.length) return;
    if (A.selectedIds().some((id) => ids.includes(id))) A.canvas.discardActiveObject();
    A.commitDelete(ids); A.canvas.requestRenderAll();
    toast(`Deleted ${label} · Ctrl+Z undoes`, 2500);
  }
  // right-click context menu on the canvas
  const ctx = document.createElement('div'); ctx.id = 'fmCtx'; ctx.className = 'fm-pop'; ctx.hidden = true; document.body.appendChild(ctx);
  const stage = document.getElementById('stage');
  stage.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const p = A.canvas.getPointer(e);
    const sel = A.selectedIds().map((id) => A.objs[id]).filter(Boolean);
    const objsAll = all();
    const items = [];
    if (sel.length) {
      items.push([`Export selection as PNG (${sel.length})`, () => exportSelection(false)]);
      items.push([`Selection as PNG (transparent)`, () => exportSelection(true)]);
    }
    const hitO = objectAt(e, p), fbO = hitO && hitO.type === 'flipbook' ? hitO : (sel.length === 1 && sel[0].type === 'flipbook' ? sel[0] : null);
    if (fbO && window.WBAnimMode && !window.WBAnimMode.active()) items.push('sep', ['🎬 Open in Animation mode', () => window.WBAnimMode.enter(fbO.id), { cls: 'fm-anim' }]);
    const seed = (hitO && !hitO.locked) ? hitO : (sel.length === 1 && !sel[0].locked ? sel[0] : null);
    if (seed && A.selectConnected) items.push('sep', ['⬡ Select connected drawing', () => A.selectConnected(seed.id), { title: 'Select this object plus every unlocked neighbour within ~10 units (transitive)' }]);
    const del = deleteItem(e, p, sel);
    if (del) items.push('sep', del);
    ctx.innerHTML = '';
    items.forEach((it) => {
      if (it === 'sep') { ctx.appendChild(document.createElement('hr')); return; }
      const [label, fn, opts] = it;
      const b = document.createElement('button'); b.className = 'fm-item'; b.textContent = label;
      if (opts && opts.disabled) b.disabled = true; if (opts && opts.title) b.title = opts.title; if (opts && opts.cls) b.classList.add(opts.cls);
      b.addEventListener('click', () => { closeMenus(); fn(); }); ctx.appendChild(b);
    });
    menu.hidden = true; ctx.hidden = false;
    const w = ctx.offsetWidth, h = ctx.offsetHeight;
    ctx.style.left = Math.min(e.clientX, innerWidth - w - 6) + 'px'; ctx.style.top = Math.min(e.clientY, innerHeight - h - 6) + 'px';
  }, true);   // capture: fabric stops the contextmenu event on its canvas

  window.WBFileMenu = { openMenu, closeMenus, doSave, openDialog, newBoardDialog, confirmDeleteBoard, exportSelection, getRecent, objectAt, deleteItem, board: BOARD, getName: () => boardName };
})();
