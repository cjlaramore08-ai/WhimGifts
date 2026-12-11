'use strict';
/* Finds the store's product photo from an item link, and fetches photos safely.
   We keep only the photo's web address. The picture itself is passed through when someone views the page; it is never saved. */
const https = require('https');
const dns = require('dns');
const net = require('net');

const UA = 'Mozilla/5.0 (compatible; WhimGiftsBot/1.0; +https://whimgifts.com)';

function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    const m = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return isPrivateIp(m[1]);
    return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || s.startsWith('ff') || s.startsWith('64:ff9b');
  }
  return true;
}

/* Runs at connect time, so a site cannot swap in a private address after we have checked it. */
function safeLookup(hostname, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  dns.lookup(hostname, { all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some((a) => isPrivateIp(a.address))) return cb(new Error('blocked address'));
    if (opts && opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

function okUrl(u) {
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) && !/^\d+(\.\d+){3}$/.test(h) && !/\.(local|internal|localhost|lan|home|test|invalid)$/.test(h);
}

/* GET a public https address. Resolves { status, headers, stream }. The caller reads the stream; use readLimited() for pages. */
function safeGet(urlStr, { accept = '*/*', timeout = 5000, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(urlStr); } catch (e) { return reject(new Error('bad url')); }
    if (!okUrl(u)) return reject(new Error('url not allowed'));
    const req = https.request({
      protocol: 'https:', hostname: u.hostname, path: u.pathname + u.search, method: 'GET', lookup: safeLookup, timeout,
      headers: { 'User-Agent': UA, Accept: accept, 'Accept-Encoding': 'identity' },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        let next; try { next = new URL(res.headers.location, u).href; } catch (e) { return reject(new Error('bad redirect')); }
        return safeGet(next, { accept, timeout, redirects: redirects - 1 }).then(resolve, reject);
      }
      resolve({ status: res.statusCode, headers: res.headers, stream: res, finalUrl: u.href });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function readLimited(stream, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    stream.on('data', (c) => { n += c.length; chunks.push(c); if (n > max) { stream.destroy(); resolve(Buffer.concat(chunks).subarray(0, max)); } });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function cleanImageUrl(v, base) {
  let u; try { u = new URL(String(v || '').trim(), base); } catch (e) { return ''; }
  if (!okUrl(u)) return '';
  u.hash = '';
  return u.href.length <= 500 ? u.href : '';
}

/* Reads og:image (or twitter:image) out of a page's HTML. */
function extractPicUrl(html, base) {
  const metas = String(html).match(/<meta\b[^>]*>/gi) || [];
  const found = {};
  for (const m of metas) {
    const key = (m.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const val = (m.match(/\bcontent\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (key && val) found[key.toLowerCase()] = val.replace(/&amp;/g, '&');
  }
  for (const k of ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']) {
    if (found[k]) { const c = cleanImageUrl(found[k], base); if (c) return c; }
  }
  return '';
}

async function findPic(link) {
  const r = await safeGet(link, { accept: 'text/html,application/xhtml+xml', timeout: 5000 });
  if (r.status !== 200 || !/html/i.test(String(r.headers['content-type'] || ''))) { r.stream.resume(); return ''; }
  const body = await readLimited(r.stream, 400000);
  return extractPicUrl(body.toString('utf8'), r.finalUrl);
}

module.exports = { isPrivateIp, safeLookup, safeGet, readLimited, extractPicUrl, cleanImageUrl, findPic };
