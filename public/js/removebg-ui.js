/* ✂ Remove BG – toolbar button: enabled when exactly one image is selected; calls POST /api/removebg {id}.
   The server runs rembg (first run loads the model, ~30–60 s) and creates a NEW cut-out image to the right; the original is untouched. */
(function () {
  const A = window.WBApp; if (!A) return;
  const btn = document.getElementById('removeBgBtn'); if (!btn) return;
  const small = btn.querySelector('small');
  const working = new Set();
  const selImage = () => { const ids = A.selectedIds(); if (ids.length !== 1) return null; const o = A.objs.get ? A.objs.get(ids[0]) : A.objs[ids[0]]; return o && o.type === 'image' ? o : null; };
  function refresh() {
    const o = selImage(), busy = working.size > 0;
    btn.disabled = !o && !busy;
    btn.classList.toggle('ready', !!o && !busy);
    if (o && !btn._shown) { try { btn.scrollIntoView({ block: 'nearest' }); } catch (e) { } }
    btn._shown = !!o;
    btn.classList.toggle('working', busy);
    small.textContent = busy ? 'working…' : 'BG';
    btn.title = busy ? '✂ Removing background… (first run loads the model, ~30–60 s)'
      : o ? `✂ Remove BG – make a cut-out copy of “${o.name || o.id}” to its right (original unchanged)` : '✂ Remove BG – select one image first; makes a cut-out copy to its right (original unchanged)';
  }
  ['selection:created', 'selection:updated', 'selection:cleared', 'object:removed'].forEach((e) => A.canvas.on(e, () => setTimeout(refresh, 0)));
  btn.addEventListener('click', async () => {
    const o = selImage(); if (!o) { A.toast('Select one image first'); return; }
    if (working.has(o.id)) { A.toast('Already removing the background of this image…'); return; }
    working.add(o.id); refresh();
    A.toast('✂ Removing background… (first run can take ~30–60 s)', 4000);
    try {
      const r = await fetch('/api/removebg', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Actor': A.getMe ? A.getMe() : 'Guest', 'X-Actor-Kind': 'human' },
        body: JSON.stringify({ id: o.id }), signal: AbortSignal.timeout ? AbortSignal.timeout(300000) : undefined });
      let j = null; try { j = await r.json(); } catch (e) { }
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || `HTTP ${r.status}`);
      A.toast('✓ Background removed – cut-out added to the right', 2500);
    } catch (e) {
      A.toast('⚠ Remove BG failed: ' + (e.name === 'TimeoutError' ? 'timed out' : e.message), 6000);
    } finally { working.delete(o.id); refresh(); }
  });
  refresh();
})();
