'use strict';
// Shared by the CLI helpers: where the access key comes from, and the header to send it in.
// Order: $WB_KEY  ->  file named by $WB_KEY_FILE  ->  ~/.config/whiteboard/key  ->  <repo>/data/wb.key (only when WB_URL is on this machine).
const fs = require('fs'), os = require('os'), path = require('path');
function loopback(u) { try { const h = new URL(u).hostname; return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'; } catch (e) { return false; } }
function readKey(f) { try { const k = fs.readFileSync(f, 'utf8').trim(); return k || ''; } catch (e) { return ''; } }
function findKey(url) {
  if (process.env.WB_KEY) return process.env.WB_KEY.trim();
  if (process.env.WB_KEY_FILE) return readKey(process.env.WB_KEY_FILE);
  const k = readKey(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'whiteboard', 'key'));
  if (k) return k;
  return loopback(url || process.env.WB_URL || 'http://127.0.0.1') ? readKey(path.join(__dirname, '..', 'data', 'wb.key')) : '';
}
const authHeaders = (url) => { const k = findKey(url); return k ? { 'X-WB-Key': k } : {}; };
module.exports = { findKey, authHeaders };
