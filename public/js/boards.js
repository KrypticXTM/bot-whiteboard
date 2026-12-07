/* Which board this page shows (loaded before app.js).
 *   /            -> 'default' (the main board, data/board.json)
 *   /b/<id>      -> board <id>  (also /?board=<id>)
 *   /animate/<flipbook>, /b/<id>/animate/<flipbook>  -> same board, opened in Animation mode (animmode-ui.js)
 * For non-default boards, same-origin fetches to /api/... get ?board=<id> so every existing UI call targets this board. */
(function () {
  'use strict';
  const m = /^\/b\/([^/]+)(?:\/animate\/[^/]+)?\/?$/.exec(location.pathname);
  let id = 'default';
  try { id = m ? decodeURIComponent(m[1]) : (new URLSearchParams(location.search).get('board') || 'default'); } catch (e) { }
  window.WB_BOARD = id;
  window.WB_BOARD_QS = id === 'default' ? '' : '?board=' + encodeURIComponent(id);
  if (id === 'default' || !window.fetch) return;
  const orig = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : null;
      if (raw != null) {
        const u = new URL(raw, location.href);
        if (u.origin === location.origin && u.pathname.startsWith('/api/') && !u.searchParams.has('board')) { u.searchParams.set('board', id); input = u.pathname + u.search; }
      }
    } catch (e) { }
    return orig(input, init);
  };
})();
