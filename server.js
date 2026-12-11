'use strict';
/**
 * Whim live server.
 *
 * - Serves the site from /public and a small JSON API.
 * - Stores wants and gifts in a libSQL/SQLite database: Turso (free hosted) in production,
 *   or a local file when TURSO_DATABASE_URL is not set.
 * - Takes payments with Stripe Checkout. A gift only counts (and only reaches the
 *   leaderboard) after Stripe's signed webhook confirms the payment.
 * - New wants wait for your approval at /admin before they appear on the site.
 * - Photo uploads are off by default (they need a persistent disk). Set PHOTOS=1 to turn them on.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { renderLegal, businessComplete } = require('./legal');
const pics = require('./pics');
const express = require('express');
const { createClient } = require('@libsql/client');

const CATS = ['Gaming', 'Wheels', 'Travel', 'Home', 'Style', 'Music', 'Outdoors', 'Audio', 'Other'];
const MAX_GIFT = 100000; // dollars, per gift

/**
 * Card processing fee, in cents, added on top of a gift so the want receives the full amount.
 * Solves total - (pct * total + fixed) = gift for total, rounded up to the next cent.
 * Defaults are Stripe's standard US card rate (2.9% + 30 cents). Set FEE_PERCENT=0 and FEE_FIXED=0 to turn fees off.
 */
function feeCents(amountDollars, percent, fixedDollars) {
  const gift = Math.round(amountDollars * 100), pct = percent / 100, fx = Math.round(fixedDollars * 100);
  if (!gift || (!pct && !fx)) return 0;
  return Math.ceil((gift + fx) / (1 - pct) - 1e-9) - gift;
}

/**
 * Splits what a donor pays into: the gift, Whim's service fee (a percent of the gift plus a fixed amount, kept by you),
 * and the card processing fee. The processing fee is grossed up on gift + service fee, so after Stripe takes
 * its cut you keep the gift plus the full service fee. All amounts are in cents.
 */
function splitFees(amountDollars, servicePercent, percent, fixedDollars, serviceFixedDollars) {
  const gift = Math.round(amountDollars * 100);
  if (!gift) return { service: 0, processing: 0, total: 0 };
  const sfx = Math.round((serviceFixedDollars || 0) * 100);
  const service = (servicePercent > 0 || sfx > 0) ? Math.ceil(gift * (servicePercent || 0) / 100 + sfx - 1e-9) : 0;
  const pct = percent / 100, fx = Math.round(fixedDollars * 100), base = gift + service;
  const processing = (!pct && !fx) ? 0 : Math.ceil((base + fx) / (1 - pct) - 1e-9) - base;
  return { service, processing, total: service + processing };
}

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
/* A product link must be a plain https address on a real-looking site. Returns a cleaned string or null. */
function cleanLink(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 300 || /\s/.test(s)) return null;
  let u; try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || /^\d+(\.\d+){3}$/.test(h) || /\.(local|internal|localhost|lan|home|test|invalid)$/.test(h)) return null;
  u.hash = '';
  const out = u.href;
  return out.length <= 500 ? out : null;
}
const DAY_MS = 86400000;

/* Sends mail through Resend (https://resend.com). Returns null when it is not set up, so the site works without it. */
function makeMailer() {
  const key = process.env.RESEND_API_KEY, from = process.env.EMAIL_FROM;
  if (!key || !from) return null;
  return async ({ to, subject, text }) => {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to: [to], subject, text }) });
    if (!r.ok) throw new Error('Resend said ' + r.status + ': ' + (await r.text()).slice(0, 200));
  };
}
const hasLink = (s) => /https?:\/\/|www\.|\.(com|net|org|io|co)\b/i.test(s);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function createApp(opts) {
  const o = Object.assign({
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    dbUrl: process.env.TURSO_DATABASE_URL || '',
    dbToken: process.env.TURSO_AUTH_TOKEN || '',
    baseUrl: (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/$/, ''),
    adminPassword: process.env.ADMIN_PASSWORD || '',
    autoApprove: process.env.AUTO_APPROVE === '1',
    fetchPics: process.env.WHIM_NO_PICS !== '1',
    pexelsKey: (process.env.PEXELS_API_KEY || '').trim(),
    photos: process.env.PHOTOS === '1',
    stripe: null,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    trustProxy: process.env.TRUST_PROXY === '1',
    csp: process.env.DISABLE_CSP !== '1',
    business: { name: (process.env.BUSINESS_NAME || '').trim(), email: (process.env.BUSINESS_EMAIL || '').trim(), address: (process.env.BUSINESS_ADDRESS || '').trim(), state: (process.env.BUSINESS_STATE || '').trim() },
    requireBusiness: false,
    feePercent: process.env.FEE_PERCENT != null && process.env.FEE_PERCENT !== '' ? Number(process.env.FEE_PERCENT) : 2.9,
    maxPrice: Math.max(5, Math.floor(Number(process.env.MAX_PRICE) || 2000)),
    mailer: makeMailer(),
    fundingDays: Math.max(1, Math.floor(Number(process.env.FUNDING_DAYS) || 90)),
    pinPrice: process.env.PIN_PRICE != null && process.env.PIN_PRICE !== '' ? Math.max(0, Math.floor(Number(process.env.PIN_PRICE) || 0)) : 2,
    pinDays: Math.max(1, Math.floor(Number(process.env.PIN_DAYS) || 7)),
    servicePercent: process.env.SERVICE_FEE_PERCENT != null && process.env.SERVICE_FEE_PERCENT !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_PERCENT) || 0) : 3,
    serviceFixed: process.env.SERVICE_FEE_FIXED != null && process.env.SERVICE_FEE_FIXED !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_FIXED) || 0) : 0.2,
    feeFixed: process.env.FEE_FIXED != null && process.env.FEE_FIXED !== '' ? Number(process.env.FEE_FIXED) : 0.3,
  }, opts || {});

  if (o.photos) fs.mkdirSync(path.join(o.dataDir, 'uploads'), { recursive: true });
  if (!o.dbUrl) fs.mkdirSync(o.dataDir, { recursive: true });
  const stripe0 = o.stripe, stripe = stripe0;
  const db = createClient({ url: o.dbUrl || 'file:' + path.join(o.dataDir, 'whim.db'), authToken: o.dbToken || undefined });

  /* tiny query helpers: rows come back as plain objects */
  const all = async (sql, args = []) => {
    const r = await db.execute({ sql, args });
    return r.rows.map((row) => { const x = {}; r.columns.forEach((c) => { x[c] = row[c]; }); return x; });
  };
  const get = async (sql, args = []) => (await all(sql, args))[0];
  const run = (sql, args = []) => db.execute({ sql, args });

  const ready = (async () => {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS wants (
      id TEXT PRIMARY KEY, short TEXT NOT NULL, price INTEGER NOT NULL, cat TEXT NOT NULL, tone INTEGER NOT NULL,
      wanter TEXT NOT NULL, city TEXT NOT NULL, title TEXT NOT NULL, story TEXT NOT NULL, img TEXT,
      status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gifts (
      id TEXT PRIMARY KEY, want_id TEXT NOT NULL, amount INTEGER NOT NULL, patron TEXT NOT NULL, anon INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', fee INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', session_id TEXT, payment_intent TEXT,
      created INTEGER NOT NULL, paid_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, want_id TEXT NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS visit_days (day TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS visit_hashes (day TEXT NOT NULL, h TEXT NOT NULL, PRIMARY KEY (day, h));
    CREATE INDEX IF NOT EXISTS gifts_want ON gifts(want_id, status);
    CREATE INDEX IF NOT EXISTS gifts_pi ON gifts(payment_intent);
  `);
  /* private fulfillment fields; ALTER fails harmlessly if the column already exists */
  for (const col of ["contact TEXT NOT NULL DEFAULT ''", "ship TEXT NOT NULL DEFAULT ''", 'fulfilled INTEGER NOT NULL DEFAULT 0', "img_alt TEXT NOT NULL DEFAULT ''", 'consent_at INTEGER NOT NULL DEFAULT 0', "link TEXT NOT NULL DEFAULT ''", 'approved_at INTEGER NOT NULL DEFAULT 0', "pic_url TEXT NOT NULL DEFAULT ''", 'pic_tried INTEGER NOT NULL DEFAULT 0', 'pic_stock INTEGER NOT NULL DEFAULT 0', "pic_credit TEXT NOT NULL DEFAULT ''", 'stock_tried INTEGER NOT NULL DEFAULT 0', 'pin_paid INTEGER NOT NULL DEFAULT 0', 'pin_until INTEGER NOT NULL DEFAULT 0', 'pin_total INTEGER NOT NULL DEFAULT 0', "pin_pi TEXT NOT NULL DEFAULT ''"]) {
    try { await db.execute('ALTER TABLE wants ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  for (const col of ['consent_at INTEGER NOT NULL DEFAULT 0', 'service_fee INTEGER NOT NULL DEFAULT 0']) {
    try { await db.execute('ALTER TABLE gifts ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  /* wants that were live before the funding-window rule get a fresh window from now */
  try { await db.execute({ sql: "UPDATE wants SET approved_at=? WHERE status='approved' AND approved_at=0", args: [Date.now()] }); } catch (e) { /* ignore */ }
  /* we no longer ask for a postal address, so remove any that were collected earlier */
  try { await db.execute("UPDATE wants SET ship='' WHERE ship <> ''"); } catch (e) { /* ignore */ }
  })();

  const app = express();
  app.disable('x-powered-by');
  if (o.trustProxy) app.set('trust proxy', 1);

  const pinTotal = o.pinPrice > 0 ? o.pinPrice * 100 + feeCents(o.pinPrice, o.feePercent, o.feeFixed) : 0;
  const baseHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace(/<div class="proto" id="proto">[\s\S]*?<\/div>\n?/, '')
    .replace('<!--WHIM_CONFIG-->', '<script>window.WHIM_CONFIG=' + JSON.stringify({ mode: 'live', provider: 'Stripe', baseUrl: o.baseUrl, maxPrice: o.maxPrice, fundingDays: o.fundingDays, pinEnabled: !!(stripe0 && pinTotal), pinPrice: o.pinPrice, pinDays: o.pinDays, pinTotalCents: pinTotal, feePercent: o.feePercent, feeFixed: o.feeFixed, serviceFeePercent: o.servicePercent, serviceFeeFixed: o.serviceFixed, photos: o.photos, business: { name: o.business.name, address: o.business.address } }).replace(/</g, '\\u003c') + ';</script>');
  /* link-preview tags: the default ones, or ones for a single want when someone shares /?want=ID */
  const metaTags = (title, desc, url) => '<meta property="og:type" content="website"><meta property="og:site_name" content="Whim Gifts">' +
    '<meta property="og:title" content="' + escHtml(title) + '"><meta property="og:description" content="' + escHtml(desc) + '"><meta property="og:url" content="' + escHtml(url) + '">' +
    '<meta property="og:image" content="' + escHtml(o.baseUrl) + '/og.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="' + escHtml(o.baseUrl) + '/og.png"><meta name="twitter:title" content="' + escHtml(title) + '"><meta name="twitter:description" content="' + escHtml(desc) + '">';
  const DEF_TITLE = 'Whim Gifts: fund the things nobody needs', DEF_DESC = 'Post what you want, or chip in toward something someone else wants. Gifts from $1.';
  const indexHtml = baseHtml.replace('<!--WHIM_META-->', metaTags(DEF_TITLE, DEF_DESC, o.baseUrl + '/'));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), interest-cohort=()');
    if (o.trustProxy) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (o.csp) {
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    }
    next();
  });

  /* async route errors go to the error handler (Express 4 does not do this itself) */
  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  /* ---------- tiny in-memory rate limiter ---------- */
  const hits = new Map();
  /* Behind Cloudflare every visitor would look like one of its servers, so use the address it passes along. */
  const clientIp = (req) => { const h = req.headers['cf-connecting-ip']; return (o.trustProxy && typeof h === 'string' && require('net').isIP(h.trim())) ? h.trim() : req.ip; };
  /* Counts different visitors per day without cookies. Only a one-way code is kept, and it is thrown away the next day. */
  const visitSalt = crypto.createHash('sha256').update('whim-visits:' + (o.adminPassword || '') + ':' + (o.dataDir || '')).digest('hex');
  let lastPurge = '';
  const countVisit = (req) => {
    const ua = String(req.headers['user-agent'] || '');
    if (req.headers.dnt === '1' || req.headers['sec-gpc'] === '1' || !ua || /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|monitor|uptime|curl|wget|python|node-fetch|headless/i.test(ua)) return;
    const day = new Date().toISOString().slice(0, 10);
    const h = crypto.createHash('sha256').update(visitSalt + day + clientIp(req) + ua).digest('hex').slice(0, 20);
    run('INSERT OR IGNORE INTO visit_hashes (day, h) VALUES (?, ?)', [day, h]).then(async (r) => {
      if (r && r.rowsAffected > 0) await run('INSERT INTO visit_days (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1', [day]);
      if (lastPurge !== day) { lastPurge = day; await run('DELETE FROM visit_hashes WHERE day < ?', [day]); }
    }).catch(() => {});
  };
  const limit = (name, max, windowMs) => (req, res, next) => {
    const key = name + ':' + clientIp(req), t = Date.now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Too many requests. Wait a bit and try again.' });
    arr.push(t); hits.set(key, arr); next();
  };
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some((x) => t - x < 3600000)) hits.delete(k); }, 600000).unref();

  /* ---------- Stripe webhook (needs the raw body, so it goes before express.json) ---------- */
  /* tells the person who posted the want that a gift came in (only when email is set up) */
  const oneLine = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
  async function notifyGift(giftId) {
    if (!o.mailer) return;
    const g = await get("SELECT g.amount, g.patron, g.anon, w.short, w.price, w.wanter, w.contact, w.approved_at, w.id AS wid FROM gifts g JOIN wants w ON w.id = g.want_id WHERE g.id = ?", [giftId]);
    if (!g || !g.contact || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(g.contact)) return;
    const raised = Number((await get("SELECT COALESCE(SUM(amount),0) AS s FROM gifts WHERE want_id = ? AND status='paid'", [g.wid])).s);
    const daysLeft = Math.max(0, Math.ceil((Number(g.approved_at) + DAY_MS * o.fundingDays - Date.now()) / DAY_MS));
    const who = g.anon ? 'Someone' : oneLine(g.patron);
    const lines = ['Hi ' + oneLine(g.wanter) + ',', '',
      who + ' just gave $' + g.amount + ' toward your ' + oneLine(g.short) + ' on Whim Gifts.', '',
      'So far: $' + raised + ' of $' + g.price + ' raised.'];
    if (raised >= g.price) lines.push('It is fully funded. We will email you a gift card for the store in your item link.');
    else lines.push(daysLeft + (daysLeft === 1 ? ' day is' : ' days are') + ' left. If it is not fully funded by then, we will email you a gift card for the amount raised.');
    lines.push('', 'You can share your want here: ' + o.baseUrl + '/', '', 'You are getting this because you posted a want on Whim Gifts.' + (o.business && o.business.email ? ' Questions? Write to ' + o.business.email + '.' : ''));
    await o.mailer({ to: g.contact, subject: 'You just got $' + g.amount + ' toward your ' + oneLine(g.short), text: lines.join('\n') });
  }

  app.post('/api/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    if (!stripe || !o.webhookSecret) return res.status(503).json({ error: 'Webhook not configured.' });
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], o.webhookSecret);
    } catch (e) {
      return res.status(400).json({ error: 'Bad signature.' });
    }
    try {
      const obj = event.data && event.data.object;
      if (!obj) {
        console.warn('Webhook event ' + event.type + ' has no data object. In Stripe, make the destination payload style "Snapshot", not "Thin".');
        return res.json({ received: true, ignored: 'no data object (use Snapshot payload style)' });
      }
      if ((event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') && obj.metadata && obj.metadata.pin_want_id) {
        const pw = await get('SELECT * FROM wants WHERE id = ?', [String(obj.metadata.pin_want_id)]);
        if (pw && obj.payment_status === 'paid' && pw.pin_paid === 0 && Number(pw.pin_total) > 0 && obj.amount_total === Number(pw.pin_total) && String(obj.currency).toLowerCase() === 'usd') {
          const now = Date.now();
          await run("UPDATE wants SET pin_paid=?, pin_pi=?, pin_until=CASE WHEN status='approved' THEN ? ELSE 0 END WHERE id=? AND pin_paid=0",
            [now, typeof obj.payment_intent === 'string' ? obj.payment_intent : '', now + DAY_MS * o.pinDays, pw.id]);
        }
      } else if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        const gift = giftId && await get('SELECT * FROM gifts WHERE id = ?', [giftId]);
        if (gift && obj.payment_status === 'paid' && gift.status === 'pending'
            && obj.amount_total === gift.amount * 100 + gift.fee && String(obj.currency).toLowerCase() === 'usd') {
          const upd = await run("UPDATE gifts SET status='paid', paid_at=?, payment_intent=? WHERE id=? AND status='pending'",
            [Date.now(), typeof obj.payment_intent === 'string' ? obj.payment_intent : null, gift.id]);
          if (upd && upd.rowsAffected > 0) notifyGift(gift.id).catch((e) => console.error('gift email failed', e.message));
        }
      } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        if (giftId) await run("DELETE FROM gifts WHERE id = ? AND status = 'pending'", [giftId]);
      } else if (event.type === 'charge.refunded' && obj.refunded && obj.payment_intent) {
        await run("UPDATE gifts SET status='refunded' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
        await run("UPDATE wants SET pin_until=0, pin_paid=-1 WHERE pin_pi = ? AND pin_pi <> ''", [obj.payment_intent]);
      } else if (event.type === 'charge.dispute.created' && obj.payment_intent) {
        await run("UPDATE gifts SET status='disputed' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
        await run("UPDATE wants SET pin_until=0, pin_paid=-1 WHERE pin_pi = ? AND pin_pi <> ''", [obj.payment_intent]);
      }
    } catch (e) {
      console.error('webhook handling failed', e);
      return res.status(500).json({ error: 'Handler failed.' });
    }
    res.json({ received: true });
  });

  /* ---------- public pages and uploads ---------- */
  app.get(['/', '/index.html'], ah(async (req, res) => {
    countVisit(req);
    const id = String(req.query.want || '');
    if (/^[A-Za-z0-9-]{8,40}$/.test(id)) {
      const w = await get("SELECT short, wanter, price, (SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id = wants.id AND status='paid') AS raised FROM wants WHERE id = ? AND status='approved'", [id]);
      if (w) {
        const title = w.wanter + ' wants a ' + w.short + ' on Whim Gifts';
        const desc = '$' + Number(w.raised) + ' of $' + w.price + ' funded. Chip in from $1.';
        return res.type('html').send(baseHtml.replace('<!--WHIM_META-->', metaTags(title, desc, o.baseUrl + '/?want=' + encodeURIComponent(id))).replace(/<title>[^<]*<\/title>/, '<title>' + escHtml(title) + '</title>'));
      }
    }
    res.type('html').send(indexHtml);
  }));
  /* one plain page per want, with its own address and description. It works without JavaScript. */
  app.get('/want/:id', ah(async (req, res) => {
    countVisit(req);
    const id = String(req.params.id || '');
    const w = /^[A-Za-z0-9-]{8,40}$/.test(id) ? await get("SELECT id, short, price, cat, wanter, city, title, story, link, pic_url, approved_at, fulfilled, (SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id = wants.id AND status='paid') AS raised FROM wants WHERE id = ? AND status='approved'", [id]) : null;
    if (!w) return res.status(404).type('text').send('Not found');
    const raised = Number(w.raised), pct = Math.min(100, Math.round(raised / w.price * 100));
    const left = Math.ceil((Number(w.approved_at) + DAY_MS * o.fundingDays - Date.now()) / DAY_MS);
    const status = w.fulfilled ? 'Gift card sent.' : raised >= w.price ? 'Fully funded.' : left > 0 ? left + (left === 1 ? ' day' : ' days') + ' left.' : 'The funding time is up.';
    const link = cleanLink(w.link), host = link ? new URL(link).hostname.replace(/^www\./, '') : '';
    const url = o.baseUrl + '/want/' + encodeURIComponent(w.id);
    const title = w.wanter + ' wants a ' + w.short + ' | Whim Gifts';
    const desc = '$' + raised + ' of $' + w.price + ' funded toward ' + w.wanter + "'s " + w.short + '. Chip in from $1.';
    const b = o.business || {};
    res.type('html').send('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtml(title) + '</title>' +
      '<meta name="description" content="' + escHtml(desc) + '"><link rel="canonical" href="' + escHtml(url) + '">' + metaTags(title, desc, url) +
      '<style>body{margin:0;background:#F1F4F2;color:#0D2A1F;font:18px/1.6 "DM Sans",system-ui,sans-serif}.w{max-width:720px;margin:0 auto;padding:0 20px}header{border-bottom:2px solid #0D2A1F;padding:18px 0}.brand{font:800 30px "Arial Black",system-ui,sans-serif;letter-spacing:-.04em;color:#0D2A1F;text-decoration:none}h1{font:800 clamp(32px,6vw,48px)/1.05 "Arial Black",system-ui,sans-serif;letter-spacing:-.04em;margin:32px 0 8px}.m{color:#4B6657}.bar{height:14px;border-radius:99px;background:rgba(13,42,31,.14);overflow:hidden;margin:18px 0 8px}.bar span{display:block;height:100%;background:#17583F}.btn{display:inline-block;background:#0D2A1F;color:#fff;font-weight:700;text-decoration:none;border-radius:999px;padding:12px 24px;margin:12px 0}a{color:#0D2A1F}footer{border-top:2px solid #0D2A1F;margin-top:40px;padding:20px 0 40px;font-size:15px;color:#4B6657}</style></head><body>' +
      '<header><div class="w"><a class="brand" href="/">whim<span style="color:#17583F">gifts</span></a></div></header><main class="w">' +
      (w.pic_url ? '<img src="/img/' + escHtml(w.id) + '.jpg" alt="" style="max-width:100%;max-height:360px;border-radius:14px;border:2px solid #0D2A1F;margin-top:24px">' : '') + '<h1>' + escHtml(w.wanter) + ' wants a ' + escHtml(w.short) + '</h1><p class="m">' + escHtml(w.cat) + (w.city ? ', ' + escHtml(w.city) : '') + '</p>' +
      '<p>' + escHtml(w.story) + '</p>' +
      '<p><strong>Price: $' + w.price + '.</strong> Raised so far: <strong>$' + raised + '</strong> (' + pct + '%). ' + escHtml(status) + '</p><div class="bar"><span style="width:' + pct + '%"></span></div>' +
      (link ? '<p><a href="' + escHtml(link) + '" target="_blank" rel="noopener noreferrer nofollow ugc">See the item on ' + escHtml(host) + '</a></p>' : '') +
      '<p><a class="btn" href="/?want=' + encodeURIComponent(w.id) + '">Give to this want</a></p>' +
      '<h2>How it works</h2><p>Gifts are paid to Whim Gifts, not to ' + escHtml(w.wanter) + '. When this want is fully funded, Whim buys a gift card for the store in the item link and emails it to ' + escHtml(w.wanter) + '. If it is not fully funded within ' + o.fundingDays + ' days, Whim emails a gift card for the amount raised. Whim does not pay out cash. Whim Gifts is not a charity, and gifts are not tax-deductible.</p>' +
      '</main><footer><div class="w"><a href="/terms">Terms</a> &middot; <a href="/privacy">Privacy Policy</a> &middot; <a href="/refunds">Refund Policy</a>' + (b.name ? '<br>' + escHtml(b.name) : '') + '</div></footer></body></html>');
  }));
  app.get('/sitemap.xml', ah(async (req, res) => {
    const ws = await all("SELECT id FROM wants WHERE status='approved' ORDER BY created DESC LIMIT 5000");
    const urls = ['/', '/terms', '/privacy', '/refunds', '/cookies'].concat(ws.map((w) => '/want/' + encodeURIComponent(w.id)));
    res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.map((u) => '<url><loc>' + escHtml(o.baseUrl + u) + '</loc></url>').join('') + '</urlset>');
  }));
  app.get('/robots.txt', (req, res) => res.type('text').send('User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: ' + o.baseUrl + '/sitemap.xml\n'));
  app.get('/og.png', (req, res) => res.sendFile(path.join(__dirname, 'public', 'og.png'), { maxAge: '7d' }));
  app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d', index: false, dotfiles: 'ignore' }));
  for (const slug of ['privacy', 'terms', 'cookies', 'refunds']) {
    app.get('/' + slug, (req, res) => res.type('html').send(renderLegal(slug, o.business, { servicePercent: o.servicePercent, serviceFixed: o.serviceFixed, fundingDays: o.fundingDays, pinPrice: stripe0 ? o.pinPrice : 0, pinDays: o.pinDays, stockPhotos: !!o.pexelsKey })));
  }
  if (o.photos) {
    app.use('/uploads', express.static(path.join(o.dataDir, 'uploads'), {
      maxAge: '7d', fallthrough: false, index: false,
      setHeaders: (res) => { res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Content-Security-Policy', "default-src 'none'"); },
    }));
  }
  /* The store's product photo: we keep only its web address and pass the picture through when someone looks. */
  const grabPic = async (id, link, short) => {
    let url = '';
    try { url = link ? await pics.findPic(link) : ''; } catch (e) { /* the store would not let us look; the listing just has no photo */ }
    if (url) { await run("UPDATE wants SET pic_url=?, pic_tried=1, pic_stock=0, pic_credit='' WHERE id=?", [url, id]).catch(() => {}); return; }
    await run('UPDATE wants SET pic_tried=1 WHERE id=?', [id]).catch(() => {});
    if (o.pexelsKey && short) {
      let st = null;
      try { st = await pics.findStock(short, o.pexelsKey); } catch (e) { /* no example photo this time */ }
      await run('UPDATE wants SET stock_tried=1' + (st ? ', pic_url=?, pic_stock=1, pic_credit=?' : '') + ' WHERE id=?', st ? [st.url, st.credit, id] : [id]).catch(() => {});
    }
  };
  if (o.fetchPics) ready.then(async () => {
    const todo = await all("SELECT id, link, short FROM wants WHERE status IN ('approved','pending') AND pic_url = '' AND ((pic_tried=0 AND link <> '') OR (? <> '' AND stock_tried=0)) LIMIT 40", [o.pexelsKey]);
    for (const w of todo) { await grabPic(w.id, w.link, w.short); await new Promise((r) => setTimeout(r, 1500)); }
  }).catch(() => {});
  app.get('/img/:id.jpg', limit('img', 240, 60000), ah(async (req, res) => {
    const w = /^[A-Za-z0-9-]{8,40}$/.test(req.params.id) ? await get("SELECT pic_url FROM wants WHERE id = ? AND status='approved'", [req.params.id]) : null;
    if (!w || !w.pic_url) return res.status(404).type('text').send('Not found');
    let r;
    try { r = await pics.safeGet(w.pic_url, { accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5', timeout: 6000 }); } catch (e) { return res.status(404).type('text').send('Not found'); }
    const type = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const len = Number(r.headers['content-length'] || 0);
    if (r.status !== 200 || !/^image\/(jpeg|png|webp|gif|avif)$/.test(type) || len > 4000000) { r.stream.resume(); return res.status(404).type('text').send('Not found'); }
    res.set({ 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'Content-Security-Policy': "default-src 'none'" });
    let n = 0;
    r.stream.on('data', (c) => { n += c.length; if (n > 4000000) { r.stream.destroy(); res.destroy(); } });
    r.stream.on('error', () => res.destroy());
    r.stream.pipe(res);
  }));
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  /* ---------- API ---------- */
  app.get('/api/state', ah(async (req, res) => {
    const wants = await all("SELECT id, short, price, cat, tone, wanter, city, title, story, img, img_alt AS alt, link, created, approved_at + " + DAY_MS * o.fundingDays + " AS ends, CASE WHEN pin_until > " + Date.now() + " THEN 1 ELSE 0 END AS pinned, CASE WHEN fulfilled > 0 THEN 1 ELSE 0 END AS bought, CASE WHEN pic_url <> '' THEN 1 ELSE 0 END AS haspic, CASE WHEN pic_url <> '' AND pic_stock = 1 THEN pic_credit ELSE '' END AS credit FROM wants WHERE status='approved' ORDER BY created DESC");
    wants.forEach((w) => { w.pic = w.haspic ? '/img/' + w.id + '.jpg' : ''; delete w.haspic; try { w.credit = w.credit ? JSON.parse(w.credit) : null; } catch (e) { w.credit = null; } });
    const gifts = (await all(
      "SELECT g.id, g.want_id AS wantId, g.amount, g.patron, g.anon, g.note, g.paid_at AS created FROM gifts g JOIN wants w ON w.id = g.want_id " +
      "WHERE g.status='paid' AND w.status='approved' ORDER BY g.paid_at DESC LIMIT 5000"))
      .map((g) => ({ id: g.id, wantId: g.wantId, amount: g.amount, patron: g.anon ? 'Anonymous Legend' : g.patron, anon: g.anon ? 1 : 0, note: g.note, created: g.created }));
    res.set('Cache-Control', 'no-store').json({ wants, gifts });
  }));

  app.post('/api/report', limit('report', 5, 3600000), express.json({ limit: '5kb' }), ah(async (req, res) => {
    const b = req.body || {};
    const w = await get("SELECT id FROM wants WHERE id = ? AND status='approved'", [String(b.wantId || '')]);
    const reason = clean(b.reason, 300);
    if (!w) return res.status(404).json({ error: 'That listing could not be found.' });
    if (reason.length < 5) return res.status(400).json({ error: 'Tell us briefly what is wrong with the listing.' });
    await run('INSERT INTO reports (id, want_id, reason, created) VALUES (?,?,?,?)', [crypto.randomUUID(), w.id, reason, Date.now()]);
    res.json({ ok: true });
  }));
  app.post('/api/wants', limit('wants', 5, 3600000), express.json({ limit: '1.5mb' }), ah(async (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 24), city = clean(b.city, 30), short = clean(b.short, 22), story = clean(b.story, 220);
    const price = Number(b.price), cat = String(b.cat || '');
    const contact = clean(b.contact, 80), alt = clean(b.alt, 120);
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and Privacy Policy to post a want.' });
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(contact)) return res.status(400).json({ error: 'Enter an email address we can reach you at.' });
    if (!name || !short || !story) return res.status(400).json({ error: 'Fill in your name, the want and your pitch.' });
    if (!Number.isInteger(price) || price < 5 || price > o.maxPrice) return res.status(400).json({ error: 'Enter a price between $5 and $' + o.maxPrice.toLocaleString('en-US') + '.' });
    if (!CATS.includes(cat)) return res.status(400).json({ error: 'Pick a category from the list.' });
    if ([name, city, short, story, alt].some(hasLink)) return res.status(400).json({ error: 'Please leave links out of your pitch. Put the product link in the link box instead.' });
    const wantPin = b.pin === true;
    if (wantPin && !(stripe && pinTotal)) return res.status(400).json({ error: 'Pinning is not available right now. Post your want without it.' });
    const link = cleanLink(b.link);
    if (!link) return res.status(400).json({ error: 'Add a link to the item on a store or product page, starting with https://. It shows people the price is real.' });
    const tone = Number.isInteger(b.tone) && b.tone >= 0 && b.tone <= 5 ? b.tone : crypto.randomInt(0, 6);
    const id = crypto.randomUUID();
    let img = null;
    if (b.image) {
      if (!o.photos) return res.status(400).json({ error: 'Photos are not turned on yet. Post your want without one.' });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
      if (!m) return res.status(400).json({ error: 'The photo must be a JPG, PNG or WebP image.' });
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length > 700 * 1024) return res.status(400).json({ error: 'That photo is too large. Try a smaller one.' });
      if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return res.status(400).json({ error: 'That file is not a valid photo.' });
      fs.writeFileSync(path.join(o.dataDir, 'uploads', id + '.jpg'), buf);
      img = '/uploads/' + id + '.jpg';
    }
    const status = o.autoApprove ? 'approved' : 'pending';
    await run('INSERT INTO wants (id, short, price, cat, tone, wanter, city, title, story, img, status, created, contact, ship, img_alt, consent_at, link, approved_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, short, price, cat, tone, name, city, 'I want a ' + short, story, img, status, Date.now(), contact, '', img ? alt : '', Date.now(), link, status === 'approved' ? Date.now() : 0]);
    let pinUrl = null, pinError = false;
    if (wantPin) {
      try {
        await run('UPDATE wants SET pin_total=? WHERE id=?', [pinTotal, id]);
        const fee = pinTotal - o.pinPrice * 100;
        const session = await stripe.checkout.sessions.create({
          mode: 'payment',
          line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: o.pinPrice * 100, product_data: { name: 'Pin ' + short + ' to the top of Whim Gifts for ' + o.pinDays + ' days' } } }]
            .concat(fee > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fee, product_data: { name: 'Card processing fee' } } }] : []),
          client_reference_id: id,
          metadata: { pin_want_id: id },
          success_url: o.baseUrl + '/?pinned=1',
          cancel_url: o.baseUrl + '/?pinned=0',
        });
        pinUrl = session.url;
      } catch (e) {
        console.error('stripe pin checkout failed', e && e.message);
        pinError = true;
        await run('UPDATE wants SET pin_total=0 WHERE id=?', [id]);
      }
    }
    if (o.fetchPics) setImmediate(() => grabPic(id, link, short));
    res.json({ ok: true, id, status, pinUrl, pinError });
  }));

  app.post('/api/checkout', limit('checkout', 20, 600000), express.json({ limit: '10kb' }), ah(async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Payments are not set up yet. Check back soon.' });
    if (o.requireBusiness && !businessComplete(o.business)) return res.status(503).json({ error: 'Payments are not available yet. Check back soon.' });
    const b = req.body || {};
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and Privacy Policy.' });
    const want = await get("SELECT * FROM wants WHERE id = ? AND status='approved'", [String(b.wantId || '')]);
    if (!want) return res.status(404).json({ error: 'That want was not found.' });
    if (Date.now() >= Number(want.approved_at) + DAY_MS * o.fundingDays) return res.status(409).json({ error: 'The ' + o.fundingDays + ' days for this want are up, so it is not taking gifts any more.' });
    let amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_GIFT) return res.status(400).json({ error: 'Enter a whole-dollar amount from $1 to $' + MAX_GIFT.toLocaleString('en-US') + '.' });
    const anon = b.anon === true;
    const patron = anon ? 'Anonymous Legend' : clean(b.name, 28);
    const note = clean(b.note, 80);
    if (!patron) return res.status(400).json({ error: 'Add a name for the board, or choose anonymous.' });
    if (hasLink(patron) || hasLink(note)) return res.status(400).json({ error: 'Please leave links out of your name and note.' });
    const raised = Number((await get("SELECT COALESCE(SUM(amount),0) AS s FROM gifts WHERE want_id = ? AND status='paid'", [want.id])).s);
    const remaining = want.price - raised;
    if (remaining <= 0) return res.status(409).json({ error: 'This want is already fully funded.' });
    amount = Math.min(amount, remaining);

    const giftId = crypto.randomUUID();
    const fees = splitFees(amount, o.servicePercent, o.feePercent, o.feeFixed, o.serviceFixed);
    const fee = fees.total; /* stored total of both fees; the webhook checks amount_total = gift + fee */
    await run('INSERT INTO gifts (id, want_id, amount, patron, anon, note, fee, service_fee, status, created, consent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [giftId, want.id, amount, patron, anon ? 1 : 0, note, fee, fees.service, 'pending', Date.now(), Date.now()]);
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amount * 100, product_data: { name: 'Gift toward ' + want.wanter + "'s " + want.short } } }]
          .concat(fees.service > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.service, product_data: { name: 'Whim service fee' } } }] : [])
          .concat(fees.processing > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.processing, product_data: { name: 'Card processing fee' } } }] : []),
        client_reference_id: giftId,
        metadata: { gift_id: giftId, want_id: want.id },
        success_url: o.baseUrl + '/?paid=1',
        cancel_url: o.baseUrl + '/?cancelled=1',
      });
      await run('UPDATE gifts SET session_id = ? WHERE id = ?', [session.id, giftId]);
      res.json({ url: session.url });
    } catch (e) {
      console.error('stripe checkout failed', e && e.message);
      await run("DELETE FROM gifts WHERE id = ? AND status='pending'", [giftId]);
      res.status(502).json({ error: 'Could not start checkout. Try again in a moment.' });
    }
  }));

  /* ---------- admin ---------- */
  const sign = (id, action) => crypto.createHmac('sha256', o.adminPassword).update(id + ':' + action).digest('hex');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const auth = (req, res, next) => {
    if (!o.adminPassword) return res.status(503).type('text').send('Admin is off. Set ADMIN_PASSWORD to turn it on.');
    const h = req.headers.authorization || '';
    const pw = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
    if (!same(pw, o.adminPassword)) { res.set('WWW-Authenticate', 'Basic realm="Whim admin"'); return res.status(401).send('Sign in'); }
    next();
  };
  const btn = (action, id, label, cls) =>
    '<form method="post" action="/admin/' + action + '/' + escHtml(id) + '" style="display:inline"><input type="hidden" name="t" value="' + sign(id, action) + '"><button class="' + cls + '">' + label + '</button></form>';

  app.get('/admin', auth, ah(async (req, res) => {
    const vd = await all('SELECT day, n FROM visit_days ORDER BY day DESC LIMIT 400');
    const vsum = (k) => vd.slice(0, k).reduce((a, r) => a + Number(r.n), 0), vtoday = new Date().toISOString().slice(0, 10);
    const visitsHtml = '<h2>Visitors</h2><p>Different people who opened the site: <b>' + (vd[0] && vd[0].day === vtoday ? vd[0].n : 0) + '</b> today, <b>' + vsum(7) + '</b> over the last 7 days, <b>' + vsum(30) + '</b> over the last 30 days. <small>Counted without cookies, by UTC day. Someone who visits on two days counts twice, and people with Do Not Track on or known bots are not counted.</small></p>' +
      (vd.length ? '<table><tr><th>Day</th><th>Visitors</th></tr>' + vd.slice(0, 14).map((r) => '<tr><td>' + escHtml(r.day) + '</td><td>' + Number(r.n) + '</td></tr>').join('') + '</table>' : '<p>No visits counted yet.</p>');
    const reports = await all('SELECT r.id, r.want_id, r.reason, r.created, w.short FROM reports r LEFT JOIN wants w ON w.id = r.want_id WHERE r.done = 0 ORDER BY r.created DESC LIMIT 100');
    const money = "COALESCE((SELECT SUM(amount) FROM gifts WHERE want_id = wants.id AND status='paid'), 0) AS raised";
    const pending = await all("SELECT *, " + money + " FROM wants WHERE status='pending' ORDER BY created");
    const live = await all("SELECT *, " + money + " FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = await all("SELECT g.*, w.short FROM gifts g JOIN wants w ON w.id=g.want_id WHERE g.status='paid' ORDER BY g.paid_at DESC LIMIT 50");
    const toBuy = live.filter((w) => Number(w.raised) >= w.price && !w.fulfilled);
    const bought = live.filter((w) => w.fulfilled);
    const now = Date.now(), win = DAY_MS * o.fundingDays, endsAt = (w) => Number(w.approved_at) + win, raisedN = (w) => Number(w.raised);
    const timeUp = live.filter((w) => !w.fulfilled && raisedN(w) < w.price && now >= endsAt(w));
    const sendPartial = timeUp.filter((w) => raisedN(w) > 0), endedEmpty = timeUp.filter((w) => raisedN(w) === 0);
    const open = live.filter((w) => !w.fulfilled && raisedN(w) < w.price && now < endsAt(w));
    const daysLeft = (w) => Math.max(0, Math.ceil((endsAt(w) - now) / DAY_MS));
    const todo = toBuy.length + sendPartial.length + endedEmpty.length;
    const reminder = (todo + pending.length) ? '<div class="warn"><b>To do today</b><ul>' +
      (toBuy.length ? '<li>' + toBuy.length + ' fully funded: send the gift card (Ready to buy, below)</li>' : '') +
      (sendPartial.length ? '<li>' + sendPartial.length + ' ran out of time with gifts: send a gift card for the amount raised (Time is up, below)</li>' : '') +
      (endedEmpty.length ? '<li>' + endedEmpty.length + ' ran out of time with nothing raised: take them down</li>' : '') +
      (pending.length ? '<li>' + pending.length + ' waiting for approval</li>' : '') + '</ul></div>' : '<p>Nothing needs you right now.</p>';
    const card = (w, actions, showPrivate, note) => '<div class="c">' + (w.img ? '<img src="' + escHtml(w.img) + '" alt="">' : (w.pic_url ? '<img src="/img/' + escHtml(w.id) + '.jpg" alt=""> ' + (w.pic_stock ? '(example photo) ' : '') + btn('nopic', w.id, 'Remove photo', 'no') : '')) +
      '<div><b>' + escHtml(w.short) + '</b> &middot; $' + w.price + ' &middot; ' + escHtml(w.cat) + ' &middot; raised $' + Number(w.raised) + (note ? ' &middot; ' + note : '') + '<br>' + escHtml(w.wanter) + ', ' + escHtml(w.city) + '<br><i>' + escHtml(w.story) + '</i><br>' +
      (cleanLink(w.link) ? '<b>Item link:</b> <a href="' + escHtml(cleanLink(w.link)) + '" target="_blank" rel="noopener noreferrer nofollow">' + escHtml(new URL(cleanLink(w.link)).hostname) + '</a> <small>(check that the price matches)</small><br>' : '') +
      (showPrivate ? '<div class="pv"><b>Send the gift card to this email:</b> ' + (w.contact ? escHtml(w.contact) : '<em>none on file</em>') + '</div>' : '') +
      '<details style="margin-top:6px"><summary>Edit link, price or pitch</summary><form method="post" action="/admin/edit/' + escHtml(w.id) + '"><input type="hidden" name="t" value="' + sign(w.id, 'edit') + '">' +
        '<label>Item link <input name="link" value="' + escHtml(w.link || '') + '" style="width:100%"></label><label>Price <input name="price" type="number" value="' + Number(w.price) + '" style="width:7em"></label><label>Pitch <textarea name="story" maxlength="220" style="width:100%">' + escHtml(w.story) + '</textarea></label><button>Save</button></form></details>' +
      actions + '</div></div>';
    res.type('html').send('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Whim Gifts admin</title>' +
      '<style>body{font:16px system-ui;max-width:860px;margin:24px auto;padding:0 16px}.c{display:flex;gap:12px;border:1px solid #ccc;border-radius:10px;padding:12px;margin:10px 0}.c img{width:140px;height:105px;object-fit:cover;border-radius:8px}button{padding:6px 12px;border-radius:8px;border:1px solid #333;background:#fff;cursor:pointer;margin-top:6px}.ok{background:#17583f;color:#fff}.no{background:#e5432a;color:#fff;border-color:#e5432a}td,th{padding:4px 10px;text-align:left;border-bottom:1px solid #eee}.warn{background:#ffe1dc;border:2px solid #e5432a;border-radius:10px;padding:10px 14px}.pv{background:#fff8d6;border-radius:8px;padding:8px 10px;margin:8px 0}.buy{border-color:#17583f;border-width:2px}</style>' +
      '<h1>Whim Gifts admin</h1>' + reminder + '<p>Gift emails: <b>' + (o.mailer ? 'on' : 'off (set RESEND_API_KEY and EMAIL_FROM in Render to turn them on)') + '</b></p>' +
      (businessComplete(o.business) ? '' : '<p class="warn"><b>Legal pages are incomplete.</b> Set BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE in Render (Environment). BUSINESS_ADDRESS is optional. With a live Stripe key, payments stay off until you do.</p>') +
      '<h2>Ready to buy (' + toBuy.length + ')</h2><p>These are fully funded. Buy an e-gift card for the store in the item link, for the amount shown, email it to the address below, then press "Mark gift card sent".</p>' +
      (toBuy.map((w) => card(w, btn('bought', w.id, 'Mark gift card sent', 'ok'), true, '<b>gift card: $' + Math.min(raisedN(w), w.price) + '</b>').replace('class="c"', 'class="c buy"')).join('') || '<p>Nothing is fully funded yet.</p>') +
      '<h2>Time is up (' + sendPartial.length + ')</h2><p>These did not reach their goal in ' + o.fundingDays + ' days. Send the person a gift card for the amount raised (it is less than the price), then press "Mark gift card sent".</p>' +
      (sendPartial.map((w) => card(w, btn('bought', w.id, 'Mark gift card sent', 'ok'), true, '<b>gift card: $' + raisedN(w) + '</b>, ended ' + Math.floor((now - endsAt(w)) / DAY_MS) + ' days ago').replace('class="c"', 'class="c buy"')).join('') || '<p>None.</p>') +
      '<h2>Ended with no gifts (' + endedEmpty.length + ')</h2><p>Nothing was raised, so there is nothing to send. Take these down to clear them.</p>' +
      (endedEmpty.map((w) => card(w, btn('remove', w.id, 'Take down', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None.</p>') +
      visitsHtml +
      '<h2>Reported listings (' + reports.length + ')</h2>' + (reports.map((r) => '<div class="c"><b>' + escHtml(r.short || '(removed)') + '</b> reported ' + new Date(Number(r.created)).toISOString().slice(0, 10) + ': ' + escHtml(r.reason) + '<br>' + (r.short ? btn('remove', r.want_id, 'Take the want down', 'no') + ' ' : '') + btn('dismiss', r.id, 'Dismiss report', 'ok') + '</div>').join('') || '<p>None.</p>') +
      '<h2>Waiting for approval (' + pending.length + ')</h2>' +
      (pending.map((w) => card(w, btn('approve', w.id, 'Approve', 'ok') + ' ' + btn('reject', w.id, 'Reject', 'no'), true, Number(w.pin_paid) > 0 ? '<b>paid $' + (Number(w.pin_total) / 100).toFixed(2) + ' to be pinned for ' + o.pinDays + ' days (starts when you approve; if you reject, refund it in Stripe)</b>' : '')).join('') || '<p>Nothing waiting.</p>') +
      '<h2>Still raising (' + open.length + ')</h2><p>If you take down a want that already has paid gifts, refund those gifts in Stripe. See your Refund Policy.</p>' + (open.map((w) => card(w, btn('remove', w.id, 'Take down', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false, daysLeft(w) + ' day' + (daysLeft(w) === 1 ? '' : 's') + ' left')).join('') || '<p>None yet.</p>') +
      '<h2>Gift card sent (' + bought.length + ')</h2>' + (bought.map((w) => card(w, btn('unbought', w.id, 'Undo', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None yet.</p>') +
      '<h2>Recent paid gifts</h2><p>Whim service fees collected on paid gifts (before any refunds you make in Stripe): <b>$' + (Number(((await get("SELECT COALESCE(SUM(service_fee),0) AS s FROM gifts WHERE status='paid'")) || {}).s || 0) / 100).toFixed(2) + '</b></p><table><tr><th>Who</th><th>Amount</th><th>Want</th><th>Note</th><th></th></tr>' +
      gifts.map((g) => '<tr><td>' + escHtml(g.patron) + (g.anon ? ' (anon)' : '') + '</td><td>$' + g.amount + '</td><td>' + escHtml(g.short) + '</td><td>' + escHtml(g.note) + '</td><td>' + btn('hide', g.id, 'Hide', 'no') + ' ' + btn('anon', g.id, 'Make anonymous', 'no') + '</td></tr>').join('') + '</table>');
  }));

  app.post('/admin/:action/:id', auth, express.urlencoded({ extended: false, limit: '5kb' }), ah(async (req, res) => {
    const { action, id } = req.params;
    if (!['approve', 'reject', 'remove', 'hide', 'bought', 'unbought', 'erase', 'anon', 'dismiss', 'nopic', 'edit'].includes(action) || !same(req.body && req.body.t || '', sign(id, action))) return res.status(400).send('Bad request');
    if (action === 'approve') {
      await run("UPDATE wants SET status='approved', approved_at=? WHERE id=? AND status='pending'", [Date.now(), id]);
      await run("UPDATE wants SET pin_until=? WHERE id=? AND status='approved' AND pin_paid > 0 AND pin_until=0", [Date.now() + DAY_MS * o.pinDays, id]);
    }
    if (action === 'remove') await run("UPDATE wants SET status='removed', ship='' WHERE id=?", [id]);
    if (action === 'erase') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("UPDATE wants SET status='removed', ship='', contact='', wanter='Deleted', city='', story='Removed on request.', img=NULL, img_alt='', link='' WHERE id=?", [id]);
    }
    if (action === 'anon') await run("UPDATE gifts SET patron='Anonymous Legend', anon=1, note='' WHERE id=?", [id]);
    if (action === 'bought') await run("UPDATE wants SET fulfilled=?, ship='' WHERE id=? AND status='approved' AND fulfilled=0 AND (SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id=wants.id AND status='paid') > 0 AND ((SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id=wants.id AND status='paid') >= price OR approved_at + ? <= ?)", [Date.now(), id, DAY_MS * o.fundingDays, Date.now()]);
    if (action === 'unbought') await run("UPDATE wants SET fulfilled=0 WHERE id=?", [id]);
    if (action === 'edit') {
      const b = req.body || {};
      const w = await get("SELECT id, link FROM wants WHERE id=? AND status IN ('pending','approved')", [id]);
      const link = cleanLink(b.link), price = Math.floor(Number(b.price)), story = clean(b.story, 220);
      if (w) {
        if (link && link !== w.link) await run("UPDATE wants SET link=?, pic_url='', pic_tried=0, pic_stock=0, pic_credit='', stock_tried=0 WHERE id=?", [link, id]);
        if (price >= 5 && price <= o.maxPrice) await run('UPDATE wants SET price=? WHERE id=?', [price, id]);
        if (story.length >= 3) await run('UPDATE wants SET story=? WHERE id=?', [story, id]);
        if (link && link !== w.link && o.fetchPics) setImmediate(() => grabPic(id, link, ''));
      }
    }
    if (action === 'nopic') await run("UPDATE wants SET pic_url='', pic_tried=1, stock_tried=1, pic_stock=0, pic_credit='' WHERE id=?", [id]);
    if (action === 'dismiss') await run('UPDATE reports SET done=1 WHERE id=?', [id]);
    if (action === 'remove') await run("UPDATE reports SET done=1 WHERE want_id=?", [id]);
    if (action === 'hide') await run("UPDATE gifts SET status='hidden' WHERE id=? AND status='paid'", [id]);
    if (action === 'reject') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("DELETE FROM wants WHERE id=? AND status='pending'", [id]);
    }
    res.redirect(303, '/admin');
  }));

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That upload is too large.' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
    if (err && err.status === 404) return res.status(404).type('text').send('Not found');
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });

  return { app, db, ready, all, get, run, business: o.business };
}

module.exports = { createApp, feeCents, splitFees, cleanLink, pics };

if (require.main === module) {
  const key = process.env.STRIPE_SECRET_KEY || '';
  const stripe = key ? require('stripe')(key) : null;
  const inst = createApp({ stripe, requireBusiness: key.startsWith('sk_live_') });
  if (!businessComplete(inst.business)) console.warn('BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE are not all set: your legal pages show gaps' + (key.startsWith('sk_live_') ? ', and payments are OFF until you set them.' : '.'));
  if (!stripe) console.warn('STRIPE_SECRET_KEY is not set: gifts are disabled until you add it.');
  else if (!process.env.STRIPE_WEBHOOK_SECRET) console.warn('STRIPE_WEBHOOK_SECRET is not set: payments will not be confirmed, so no gift will ever count.');
  if (!process.env.ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set: /admin is off, so new wants cannot be approved (unless AUTO_APPROVE=1).');
  if (!process.env.TURSO_DATABASE_URL) console.warn('TURSO_DATABASE_URL is not set: using a local file database. On a free host this is wiped on every restart.');
  const port = Number(process.env.PORT) || 3000;
  inst.ready.then(() => inst.app.listen(port, () => console.log('Whim is running on port ' + port)))
    .catch((e) => { console.error('Could not open the database:', e.message); process.exit(1); });
}
