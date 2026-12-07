/* Bot View: viewport-anchored, non-interactive overlay showing the bot's screen mirror, a status strip and
   staged (in-progress) images. Ephemeral: lives outside the canvas, never creates board objects / undo entries.
   Fed by {t:'botview'} websocket messages (each frame/status is its own small message) + one GET on load. */
(function () {
  const app = window.WBApp; if (!app) return;
  const qs = window.WB_BOARD_QS || '';
  const pref = Object.assign({ on: false, scr: false, txt: true, size: 'S' }, JSON.parse(localStorage.getItem('wbBotView_v2') || '{}'));   // v2 key: everyone starts closed, screen mirror off
  const SIZES = ['S', 'M', 'L'], width = (z) => z === 'L' ? Math.min(960, Math.round(innerWidth * .6)) : z === 'M' ? 640 : 400;
  const save = () => localStorage.setItem('wbBotView_v2', JSON.stringify(pref));
  const css = document.createElement('style');
  css.textContent = `
#bv{position:fixed;right:12px;bottom:44px;width:400px;box-sizing:border-box;max-width:calc(100vw - 24px);max-height:70vh;display:flex;flex-direction:column;z-index:40;pointer-events:none;background:rgba(20,20,24,.82);border-radius:8px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.35);font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;color:#d8f5d0}
#bv *{box-sizing:border-box}#bv.off{display:none}#bv .hd{flex:none;padding:3px 7px;color:#9ab;display:flex;justify-content:space-between;gap:8px;white-space:nowrap}#bv .hd span{min-width:0;overflow:hidden;text-overflow:ellipsis}#bv .hd span:first-child{flex:none}
#bv .vw{position:relative;flex:none;width:100%;aspect-ratio:16/10;max-height:calc(70vh - 10em);background:#0c0c10;overflow:hidden}#bv .vw .ph{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#567}#bv img.main{display:block;width:100%;height:100%;object-fit:contain}#bv img.pip{position:absolute;right:6px;top:6px;width:120px;height:75px;object-fit:cover;border:1px solid #567;border-radius:3px;background:#000}
#bv .tx{flex:none;padding:4px 7px 6px;height:calc(5 * 1.35em + 10px);overflow:hidden}#bv .tx div{height:1.35em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#bv .tx b{color:#fff}
#bvt{position:fixed;right:12px;bottom:14px;z-index:41;display:flex;gap:2px;font:11px system-ui,sans-serif}
#bvt button{border:1px solid #889;background:#fff;color:#333;border-radius:4px;padding:2px 6px;cursor:pointer;opacity:.85}#bvt button.x{opacity:.4;text-decoration:line-through}#bvt.closed button:not([data-k=on]){display:none}#bvt.closed button{opacity:.85;text-decoration:none}#bvt .dot{color:#2c2;margin-left:3px}`;
  document.head.appendChild(css);
  const box = document.createElement('div'); box.id = 'bv';
  box.innerHTML = '<div class="hd"><span>🤖 Bot View</span><span class="st">idle</span></div><div class="vw"><div class="ph">nothing staged</div><img class="main" alt=""><img class="pip" alt=""></div><div class="tx"></div>';
  const tg = document.createElement('div'); tg.id = 'bvt';
  tg.innerHTML = '<button data-k="on" title="Bot View on/off">Bot View</button><button data-k="scr" title="screen mirror">scr</button><button data-k="txt" title="text strip">txt</button><button data-k="size" title="Bot View size: S / M / L">S</button>';
  document.body.append(box, tg);
  const $ = (s) => box.querySelector(s), main = $('img.main'), pip = $('img.pip'), pre = $('.tx'), ph = $('.ph'), st = $('.st');
  const bv = {}; let idleT = 0, boxW = width(pref.size);   // width only recomputed on S/M/L click (or page load)
  function render() {
    tg.querySelectorAll('button').forEach((b) => b.classList.toggle('x', !pref[b.dataset.k]));
    tg.querySelector('[data-k=size]').textContent = pref.size; box.style.width = boxW + 'px';
    box.style.fontSize = pref.size === 'S' ? '11px' : '13px';
    box.classList.toggle('off', !pref.on); tg.classList.toggle('closed', !pref.on);
    const live = bv.state !== 'idle' && bv.state !== 'off' && Date.now() - (bv.at || 0) < 90000;
    st.textContent = bv.stage ? 'staging' + (bv.stageLabel ? ': ' + bv.stageLabel : '') : live ? 'live' : 'Bot View idle';
    // staged work takes the main slot; the screen mirror drops to picture-in-picture
    const big = bv.stage || (pref.scr ? bv.frame : null), small = bv.stage && pref.scr ? bv.frame : null;
    if (big) { if (main.getAttribute('src') !== big) main.src = big; main.style.display = ''; ph.style.display = 'none'; } else { main.style.display = 'none'; ph.style.display = ''; }
    if (small) { if (pip.getAttribute('src') !== small) pip.src = small; pip.style.display = ''; } else pip.style.display = 'none';
    const lines = (bv.lines || []).slice(-4);
    pre.style.display = pref.txt ? '' : 'none';
    pre.innerHTML = '';
    const row = (t, bold) => { const d = document.createElement('div'); if (bold) { const b = document.createElement('b'); b.textContent = t; d.append(b); } else d.textContent = t; d.title = t; pre.append(d); };
    row(bv.step ? '▶ ' + bv.step : '', true); lines.forEach((l) => row(String(l)));
    tg.querySelector('[data-k=on]').innerHTML = 'Bot View' + (live || bv.stage ? '<span class="dot" title="Bot View active">●</span>' : '');
    clearTimeout(idleT); if (live) idleT = setTimeout(render, 91000);
  }
  tg.addEventListener('click', (e) => { const btn = e.target.closest && e.target.closest('button'), k = btn && btn.dataset.k; if (!k) return; if (k === 'size') { pref.size = SIZES[(SIZES.indexOf(pref.size) + 1) % 3]; boxW = width(pref.size); } else pref[k] = !pref[k]; save(); render(); });
  app.onMessage((m) => { if (m.t !== 'botview') return; for (const k in m) if (k !== 't') { if (m[k] == null) delete bv[k]; else bv[k] = m[k]; } render(); });
  fetch('/api/botview' + qs).then((r) => r.json()).then((d) => { Object.assign(bv, d); render(); }).catch(() => render());
})();
