'use strict';
// Server-side rendering via headless Chrome running the SAME Fabric renderer as the UI.
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const CHROME = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
let internalKey = '';   // access key, handed to the headless page as a cookie so it can load /uploads when viewing requires the key
let browser = null, page = null, launching = null, queue = Promise.resolve();

async function getPage(port) {
  if (page && !page.isClosed() && browser && browser.connected) return page;
  if (launching) return launching;
  launching = (async () => {
    try { if (browser) await browser.close(); } catch (e) { }
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', '--font-render-hinting=none', '--force-device-scale-factor=1'] });
    page = await browser.newPage();
    if (internalKey) await page.setCookie({ name: 'wb_key', value: encodeURIComponent(internalKey), url: `http://127.0.0.1:${port}` });
    page.on('pageerror', (e) => console.error('[render page error]', e.message));
    await page.goto(`http://127.0.0.1:${port}/render.html`, { waitUntil: 'load' });
    await page.waitForFunction('window.WB && window.WB.renderBoard', { timeout: 15000 });
    return page;
  })();
  try { return await launching; } finally { launching = null; }
}
function render(port, objects, opts) {
  const job = queue.then(async () => {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const p = await getPage(port);
        const out = await p.evaluate((o, op) => window.WB.renderBoard(o, op).then((r) => ({ dataUrl: r.dataUrl, region: r.region, scale: r.scale })), objects, opts);
        return { buffer: Buffer.from(out.dataUrl.split(',')[1], 'base64'), region: out.region, scale: out.scale };
      } catch (e) { lastErr = e; page = null; }
    }
    throw lastErr;
  });
  queue = job.catch(() => { });
  return job;
}
module.exports = { render, warm: (port, key) => { if (key) internalKey = key; return getPage(port); }, close: async () => { try { if (browser) await browser.close(); } catch (e) { } } };
